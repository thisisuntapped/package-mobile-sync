// The TanStack Query side: what screens get from `useQuery` and `useMutation`, without React.
import { MutationObserver, onlineManager, QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Op } from '../src/define.js';
import { wishlistDefinition, type Gift } from './example/wishlist.js';
import { createSyncClient, isSyncQuery } from '../src/client.js';
import type { Db } from '../src/store.js';
import { phoneDb } from '../src/testing.js';

const TEAPOT: Gift = { id: 'g1', listId: 'l1', title: 'Teapot', notes: '', claimedBy: null };
let gifts: Gift[];
let online: boolean;
let received: Op[];

/** Enough of a server: it accepts everything and gives back `gifts`. */
const fakeFetch = (async (url: string, init?: RequestInit) => {
  if (!online) throw new TypeError('Network request failed');
  if (init?.method === 'POST') {
    received.push(...(JSON.parse(init.body as string) as { ops: Op[] }).ops);
    return Response.json({ results: [] });
  }
  const pending = new URL(url).searchParams.get('pending')!.split(',').filter(Boolean);
  return Response.json({
    api: 1,
    rows: { lists: [{ id: 'l1', ownerId: 'olive', name: 'Birthday' }], members: [], gifts },
    results: pending.map((id) => ({ id, refused: null })),
  });
}) as typeof fetch;

let n = 0;
function client(db: Db, queryClient = new QueryClient()) {
  const wishlist = createSyncClient(wishlistDefinition, {
    queryClient,
    db,
    userId: 'gary',
    url: 'http://server/api/sync',
    token: async () => 'token',
    fetch: fakeFetch,
    today: () => '2026-12-25',
    newId: () => `op-${String(++n).padStart(8, '0')}`,
  });
  return { wishlist, queryClient };
}

beforeEach(() => {
  gifts = [TEAPOT];
  received = [];
  online = true;
});
afterEach(() => onlineManager.setOnline(true));

function goOffline() {
  online = false;
  onlineManager.setOnline(false);
}

describe('live data through TanStack Query', () => {
  it('fetches on first use, then keeps every screen up to date', async () => {
    const { wishlist, queryClient } = client(phoneDb());
    const query = new QueryObserver(queryClient, wishlist.gifts.queryOptions());
    const stop = query.subscribe(() => {});
    await vi.waitFor(() => expect(query.getCurrentResult().data).toEqual([TEAPOT]));
    gifts = [TEAPOT, { ...TEAPOT, id: 'g2', title: 'Kettle' }];
    await wishlist.sync.now();
    expect(query.getCurrentResult().data).toHaveLength(2);
    stop();
  });

  it('reads and changes with no connection, without pausing', async () => {
    const db = phoneDb();
    await client(db).wishlist.sync.now();
    goOffline();

    const { wishlist, queryClient } = client(db);
    const query = new QueryObserver(queryClient, wishlist.gifts.queryOptions());
    const stop = query.subscribe(() => {});
    await vi.waitFor(() => expect(query.getCurrentResult().data).toEqual([TEAPOT]));

    const edit = new MutationObserver(queryClient, wishlist.editGift.mutationOptions());
    await edit.mutate({ id: 'g1', notes: 'Any colour' });
    expect(edit.getCurrentResult()).toMatchObject({ status: 'success', isPaused: false });
    expect(query.getCurrentResult()).toMatchObject({
      status: 'success',
      data: [{ ...TEAPOT, notes: 'Any colour' }],
    });
    await wishlist.sync.now();
    expect(wishlist.sync.status()).toMatchObject({ offline: true, waiting: 1 });

    online = true;
    onlineManager.setOnline(true);
    gifts = [{ ...TEAPOT, notes: 'Any colour' }];
    await wishlist.sync.now();
    expect(received.map((op) => op.command)).toEqual(['editGift']);
    expect(wishlist.sync.status()).toMatchObject({ offline: false, waiting: 0 });
    stop();
  });

  it('fails a mutation the rules do not allow', async () => {
    const { wishlist, queryClient } = client(phoneDb());
    await wishlist.sync.now();
    const claim = new MutationObserver(queryClient, wishlist.claimGift.mutationOptions());
    await claim.mutate({ id: 'g1' });
    await expect(claim.mutate({ id: 'g1' })).rejects.toThrow('already claimed');
  });

  it('says so when there is nothing stored and no connection, and recovers', async () => {
    goOffline();
    const { wishlist, queryClient } = client(phoneDb());
    const query = new QueryObserver(queryClient, wishlist.gifts.queryOptions());
    const stop = query.subscribe(() => {});
    await vi.waitFor(() => expect(query.getCurrentResult().status).toBe('error'));
    online = true;
    await wishlist.sync.now();
    expect(query.getCurrentResult()).toMatchObject({ status: 'success', data: [TEAPOT] });
    stop();
  });

  it('refreshes from the server when refetched', async () => {
    const { wishlist, queryClient } = client(phoneDb());
    await wishlist.sync.now();
    const query = new QueryObserver(queryClient, wishlist.gifts.queryOptions());
    gifts = [];
    expect((await query.refetch()).data).toEqual([]);
  });

  it('removes the stored copy and unsent changes when erased', async () => {
    const db = phoneDb();
    const { wishlist, queryClient } = client(db);
    await wishlist.sync.now();
    goOffline();
    const edit = new MutationObserver(queryClient, wishlist.editGift.mutationOptions());
    await edit.mutate({ id: 'g1', notes: 'Never sent' });
    // A snapshot already on its way must not put the data back.
    online = true;
    const late = wishlist.sync.now();
    await Promise.all([late, wishlist.sync.erase()]);
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
    for (const table of ['rows', 'outbox', 'meta'])
      expect(await db.getAllAsync(`SELECT * FROM ${table}`), table).toEqual([]);
    await expect(edit.mutate({ id: 'g1', notes: 'Too late' })).rejects.toThrow('closed');
  });

  it('leaves nothing in the cache when closed, and marks its queries', async () => {
    const { wishlist, queryClient } = client(phoneDb());
    await wishlist.sync.now();
    const cached = queryClient.getQueryCache().getAll();
    expect(cached).toHaveLength(3);
    expect(cached.every(isSyncQuery)).toBe(true);
    wishlist.sync.close();
    expect(queryClient.getQueryCache().getAll()).toEqual([]);
  });
});
