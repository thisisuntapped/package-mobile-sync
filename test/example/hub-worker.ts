// A Worker with only the live signal in it, for hub.test.ts. Its control routes have no sign-in: never deploy it.
import type { DurableObjectNamespace } from '@cloudflare/workers-types';
import { connectSync } from '../../src/hub.js';
import { signalUsers, ticketResponse } from '../../src/signal.js';

export { SyncHub } from '../../src/hub.js';

const worker = {
  async fetch(request: Request, { SYNC_HUB }: { SYNC_HUB: DurableObjectNamespace }) {
    const live = connectSync(request, SYNC_HUB);
    if (live) return live;
    const { pathname, searchParams } = new URL(request.url);
    const users = searchParams.getAll('user');
    if (pathname === '/ticket') return ticketResponse(SYNC_HUB, users[0]);
    if (pathname === '/signal') await signalUsers(SYNC_HUB, users);
    return new Response(null, { status: 204 });
  },
};

export default worker;
