// The live signal, inside the Worker: one Durable Object for each user, holding the open WebSockets
// of their phones and browser tabs. It is told when something changed and passes that on, with no
// data: each device then asks the normal API, which decides what the user may see.
//
// Uses the hibernation API, so idle connections cost nothing while the object sleeps.
import type {
  DurableObjectNamespace,
  DurableObjectState,
  WebSocket as CfWebSocket,
} from '@cloudflare/workers-types';
import { DurableObject } from 'cloudflare:workers';
import { CHANGED, PING, PONG } from './listen.js';

// The DOM lib this app is type-checked against has neither of these.
declare const WebSocketPair: { new (): { 0: CfWebSocket; 1: CfWebSocket } };
declare const WebSocketRequestResponsePair: {
  new (request: string, response: string): never;
};

/** How long a ticket can be used to open a connection. */
const TICKET_MS = 60_000;
const TICKET = 'ticket:';

class Hub extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const { storage } = this.ctx;

    // The first two are only ever called by the app's own routes: `connectSync` passes on /connect alone.
    if (url.pathname === '/ticket') {
      const now = Date.now();
      const old = [...(await storage.list<number>({ prefix: TICKET }))]
        .filter(([, expires]) => expires <= now)
        .map(([key]) => key);
      if (old.length) await storage.delete(old.slice(0, 128));
      const ticket = crypto.randomUUID();
      await storage.put(TICKET + ticket, now + TICKET_MS);
      return Response.json({ ticket });
    }

    if (url.pathname === '/changed') {
      for (const socket of this.ctx.getWebSockets()) {
        try {
          socket.send(CHANGED);
        } catch {
          // Already closing; the device asks again when it reconnects.
        }
      }
      return new Response(null, { status: 204 });
    }

    if (url.pathname === '/connect') {
      const key = TICKET + (url.searchParams.get('ticket') ?? '');
      const expires = await storage.get<number>(key);
      if (expires !== undefined) await storage.delete(key); // Works once.
      if (!expires || expires <= Date.now()) return new Response('Unauthorised', { status: 401 });
      const pair = new WebSocketPair();
      this.ctx.acceptWebSocket(pair[1]);
      // Answered without waking the object.
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
      return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
    }

    return new Response('Not found', { status: 404 });
  }

  /** Devices have nothing to say. */
  webSocketMessage() {}

  webSocketClose(socket: CfWebSocket, code: number) {
    try {
      // 1005 and 1006 only describe what happened; they cannot be sent.
      socket.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {
      // Already closed.
    }
  }
}

/** The Durable Object class: export it from the Worker's entry point, bound as `SYNC_HUB`. */
// Typed here, so that using it does not need the types of `cloudflare:workers`.
export const SyncHub: new (
  ctx: DurableObjectState,
  env: unknown,
) => { fetch(request: Request): Promise<Response> } = Hub;

/** For the Worker's `fetch`: opens a live connection, or returns null if the request is not for one. */
export function connectSync(
  request: Request,
  hubs: DurableObjectNamespace,
): Promise<Response> | null {
  const url = new URL(request.url);
  const match = /^\/sync\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
  if (!match || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return null;
  // The ticket proves who it is; nothing else in the request is trusted.
  return hubs.get(hubs.idFromName(match[1])).fetch(`https://hub/connect${url.search}`, {
    headers: request.headers as never,
  }) as unknown as Promise<Response>;
}
