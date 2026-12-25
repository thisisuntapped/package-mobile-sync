// The app's side of the live signal: tells users' devices that something changed, and gives out the
// tickets they connect with. The connections themselves are in hub.ts.
import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import type { Ticket } from './listen.js';

/** Missing where there is no Durable Object, such as `next dev`. */
type Hubs = DurableObjectNamespace | undefined;

const hub = (hubs: DurableObjectNamespace, userId: string) => hubs.get(hubs.idFromName(userId));

/** Never throws: a device that misses a signal catches up when it reconnects or is next opened. */
export async function signalUsers(hubs: Hubs, userIds: string[]): Promise<void> {
  if (!hubs) return;
  const results = await Promise.allSettled(
    userIds.map((userId) => hub(hubs, userId).fetch('https://hub/changed', { method: 'POST' })),
  );
  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length) console.warn('[sync] could not signal', failed.length, failed[0].reason);
}

/** Answers a signed-in user's request for a ticket: one use, within a minute, for their own signal. */
export async function ticketResponse(hubs: Hubs, userId: string): Promise<Response> {
  try {
    if (!hubs) throw new Error('There is no Durable Object here.');
    const response = await hub(hubs, userId).fetch('https://hub/ticket', { method: 'POST' });
    const { ticket } = (await response.json()) as { ticket: string };
    return Response.json({ ticket, path: `/sync/${userId}` } satisfies Ticket, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch {
    return Response.json(
      { error: { code: 'sync-unavailable', message: 'Live updates are not available.' } },
      { status: 503 },
    );
  }
}
