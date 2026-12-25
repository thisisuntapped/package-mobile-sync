// Live data between people: real phones' sync code, the real server code and a real local D1.
import fs from 'node:fs';
import type { D1Database } from '@cloudflare/workers-types';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { SyncEngine } from '../src/engine.js';
import type { Db } from '../src/store.js';
import { phoneDb } from '../src/testing.js';
import { collection, defineSync, type Op } from '../src/define.js';
import { wishlistDefinition } from './example/wishlist.js';
import { wishlistOptions, wishlistServer } from './example/wishlist.server.js';
import { SYNC_API, type SnapshotBody } from '../src/protocol.js';
import { serveSync, tableWriter } from '../src/server.js';

const PEOPLE = ['olive', 'gary', 'gina'];
const TABLES = ['claims', 'gifts', 'members', 'lists', 'people', 'sync_ops', 'chores'];

let db: D1Database;
let dispose: () => Promise<void>;
let told: string[][] = [];
/** Stands in for the network: replace it to make requests fail. */
let network: (request: Request, answer: () => Promise<Response>) => Promise<Response>;

const answer = (request: Request) =>
  wishlistServer.respond(request, {
    db,
    userId: request.headers.get('authorization')?.replace('Bearer ', '') ?? null,
    publish: (userIds) => told.push([...userIds].sort()),
  });

const online: typeof network = (_request, reply) => reply();
const offline: typeof network = async () => {
  throw new TypeError('Network request failed');
};
const isPost = (request: Request) => request.method === 'POST';

let n = 0;
const newId = () => `op-${String(++n).padStart(8, '0')}`;

function phone(userId: string, storage: Db = phoneDb(), token: string | null = userId) {
  const engine = new SyncEngine(wishlistDefinition, {
    db: storage,
    userId,
    url: 'http://server/api/sync',
    token: async () => token,
    fetch: async (input, init) => {
      const request = new Request(input as string, init);
      return network(request, () => answer(request));
    },
    today: () => '2026-12-25',
    newId,
    timeoutMs: 300,
    retryMs: 5,
  });
  const gifts = () => engine.view()?.gifts ?? [];
  return {
    engine,
    storage,
    gifts,
    gift: (title: string) => gifts().find((g) => g.title === title),
    send: (command: keyof typeof wishlistDefinition.commands, input: unknown) =>
      engine.send(command, input),
    sync: engine.sync,
    status: engine.status,
  };
}

const post = (userId: string, ops: Op[]) =>
  answer(
    new Request('http://server/api/sync/commands', {
      method: 'POST',
      headers: { authorization: `Bearer ${userId}` },
      body: JSON.stringify({ api: SYNC_API, ops }),
    }),
  );
const get = (userId: string, query = '') =>
  answer(
    new Request(`http://server/api/sync/snapshot?api=${SYNC_API}&today=2026-12-25${query}`, {
      headers: { authorization: `Bearer ${userId}` },
    }),
  );
const op = (command: string, input: unknown): Op => ({
  id: newId(),
  today: '2026-12-25',
  at: '2026-12-25T09:00:00.000Z',
  command,
  input,
});
const count = async (table: string) =>
  (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

/** Olive's list with a teapot on it, shared with Gary and Gina. */
async function shared() {
  const olive = phone('olive');
  await olive.sync();
  await olive.send('createList', { name: 'Birthday' });
  const [list] = olive.engine.view()!.lists;
  await olive.send('addGift', { listId: list.id, title: 'Teapot' });
  await olive.send('invite', { listId: list.id, userId: 'gary' });
  await olive.send('invite', { listId: list.id, userId: 'gina' });
  await olive.sync();
  const gary = phone('gary');
  const gina = phone('gina');
  await Promise.all([gary.sync(), gina.sync()]);
  told = [];
  return { olive, gary, gina, list, id: olive.gift('Teapot')!.id };
}

beforeAll(async () => {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({
    configPath: 'test/example/wrangler.jsonc',
    persist: false,
    envFiles: [],
  });
  db = proxy.env.DB;
  dispose = proxy.dispose;
  const sql = ['migrations/0001_sync_ops.sql', 'test/example/schema.sql']
    .map((file) => fs.readFileSync(file, 'utf8'))
    .join('\n')
    .replace(/--.*$/gm, '');
  for (const statement of sql.split(';').filter((s) => s.trim())) await db.prepare(statement).run();
  await db
    .prepare(
      'CREATE TABLE chores (id TEXT PRIMARY KEY, day TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)',
    )
    .run();
});
afterAll(() => dispose());

beforeEach(async () => {
  network = online;
  told = [];
  await db.batch(TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)));
  await db.batch(PEOPLE.map((id) => db.prepare('INSERT INTO people VALUES (?)').bind(id)));
});

describe('one phone', () => {
  it('starts with no connection, shows its data and accepts a change', async () => {
    const { olive, id } = await shared();
    network = offline;
    const again = phone('olive', olive.storage);
    await again.engine.ready;
    expect(again.gift('Teapot')).toBeDefined();
    await again.send('editGift', { id, title: 'Blue teapot' });
    expect(again.gift('Blue teapot')).toBeDefined();
    await again.sync();
    expect(again.status()).toMatchObject({ offline: true, waiting: 1 });
  });

  it('keeps unsent changes when killed, and sends them once the server is back', async () => {
    const { olive, id } = await shared();
    network = offline;
    await olive.send('editGift', { id, title: 'Blue teapot' });
    await olive.sync();

    network = online;
    const again = phone('olive', olive.storage);
    await again.sync();
    expect(again.status()).toMatchObject({ offline: false, waiting: 0 });
    expect(await db.prepare('SELECT title FROM gifts').first('title')).toBe('Blue teapot');
  });

  it('retries by itself after a failure', async () => {
    const { olive, id } = await shared();
    network = offline;
    olive.engine.start();
    await olive.send('editGift', { id, title: 'Blue teapot' });
    await vi.waitFor(() => expect(olive.status().offline).toBe(true));
    network = online;
    await vi.waitFor(() => expect(olive.status()).toMatchObject({ offline: false, waiting: 0 }));
    olive.engine.stop();
  });

  it('shows new server data while a change cannot be sent', async () => {
    const { olive, gary, id, list } = await shared();
    // Only snapshots get through.
    network = async (request, reply) =>
      isPost(request) ? new Response('', { status: 500 }) : reply();
    await gary.send('editGift', { id, notes: 'Any colour' });
    await post('olive', [op('addGift', { listId: list.id, title: 'Kettle' })]);
    await gary.sync();
    expect(gary.gifts().map((g) => [g.title, g.notes])).toEqual(
      expect.arrayContaining([
        ['Teapot', 'Any colour'],
        ['Kettle', ''],
      ]),
    );
    expect(gary.gifts()).toHaveLength(2);
    expect(gary.status().waiting).toBe(1);
    expect(olive.gift('Teapot')!.notes).toBe('');
  });

  it('does not repeat a change whose reply was lost', async () => {
    const { olive, list } = await shared();
    // The server carries it out, but the phone never hears.
    network = async (request, reply) => {
      await reply();
      throw new TypeError(`Lost the reply to ${request.url}`);
    };
    await olive.send('addGift', { listId: list.id, title: 'Kettle' });
    await olive.sync();
    expect(olive.status().waiting).toBe(1);
    network = online;
    await olive.sync();
    expect(olive.status().waiting).toBe(0);
    expect(olive.gifts().filter((g) => g.title === 'Kettle')).toHaveLength(1);
    expect(await count('gifts')).toBe(2);
  });

  it('never shows an old value while a change is sent', async () => {
    const { olive, id } = await shared();
    const seen: (string | undefined)[] = [];
    await olive.send('editGift', { id, title: 'Blue teapot' });
    const stop = olive.engine.subscribe(() => seen.push(olive.gifts()[0]?.title));
    await olive.sync();
    stop();
    expect(new Set(seen)).toEqual(new Set(['Blue teapot']));
  });

  it('gives up on a request that never ends, and keeps the change', async () => {
    const { olive, id } = await shared();
    network = () => new Promise(() => {});
    await olive.send('editGift', { id, title: 'Blue teapot' });
    await olive.sync();
    expect(olive.status()).toMatchObject({ offline: true, waiting: 1 });
  });

  it("keeps each person's queue to themselves on a shared phone", async () => {
    const { olive, id } = await shared();
    network = offline;
    await olive.send('editGift', { id, title: 'Blue teapot' });
    await olive.sync();
    network = online;
    const gary = phone('gary');
    await gary.sync();
    expect(gary.gift('Teapot')).toBeDefined();
    expect(olive.status().waiting).toBe(1);
  });

  it('fills in a field that an older version of the app did not store', async () => {
    const { olive } = await shared();
    await olive.storage.runAsync(
      "UPDATE rows SET data = json_remove(data, '$.notes') WHERE collection = 'gifts'",
    );
    const again = phone('olive', olive.storage);
    await again.engine.ready;
    expect(again.gifts()[0].notes).toBe('');
  });
});

describe('what the server answers', () => {
  it.each([
    [500, { offline: true, action: null }],
    [429, { offline: true, action: null }],
    [401, { offline: false, action: 'sign-in' }],
    [426, { offline: false, action: 'update' }],
  ])('keeps the change after a %i', async (status, expected) => {
    const { olive, id } = await shared();
    network = async () => new Response('', { status });
    await olive.send('editGift', { id, title: 'Blue teapot' });
    await olive.sync();
    expect(olive.status()).toMatchObject({ ...expected, waiting: 1 });
    expect(olive.gift('Blue teapot')).toBeDefined();
    network = online;
    await olive.sync();
    expect(olive.status()).toMatchObject({ offline: false, action: null, waiting: 0 });
  });

  it('undoes a refused change, says why, and refuses what depended on it', async () => {
    const { olive, gary, id } = await shared();
    network = offline;
    await gary.send('claimGift', { id });
    await gary.send('editGift', { id, notes: 'Got it' });
    await gary.sync();
    network = online;
    await olive.send('removeGift', { id });
    await olive.sync();
    await gary.sync();
    expect(gary.status()).toMatchObject({ waiting: 0, refused: 'That gift no longer exists.' });
    expect(gary.gifts()).toEqual([]);
  });

  it('does not queue what the rules refuse on the phone', async () => {
    const { olive, id } = await shared();
    await expect(olive.send('claimGift', { id })).rejects.toThrow('your own list');
    await expect(olive.send('editGift', { id, title: ' ' })).rejects.toThrow('Enter a title.');
    expect(olive.status().waiting).toBe(0);
  });

  it('tells someone signed out, or on an old app, apart', async () => {
    const nobody = await answer(new Request('http://server/api/sync/snapshot?api=1'));
    expect(nobody.status).toBe(401);
    expect((await get('olive', '&api=0')).status).toBe(200);
    const old = new Request('http://server/x?api=0', {
      headers: { authorization: 'Bearer olive' },
    });
    expect((await answer(old)).status).toBe(426);
  });
});

describe('exactly once', () => {
  it('carries out a command once when it arrives many times at the same moment', async () => {
    const { list } = await shared();
    const add = op('addGift', { listId: list.id, title: 'Kettle' });
    const replies = await Promise.all(Array.from({ length: 5 }, () => post('olive', [add])));
    for (const reply of replies)
      expect(await reply.json()).toEqual({ results: [{ id: add.id, refused: null }] });
    expect(await count('gifts')).toBe(2);
  });

  it('gives a claim sent twice at once the same answer both times', async () => {
    const { id } = await shared();
    const claim = op('claimGift', { id });
    const replies = await Promise.all([post('gary', [claim]), post('gary', [claim])]);
    for (const reply of replies)
      expect(await reply.json()).toEqual({ results: [{ id: claim.id, refused: null }] });
  });

  it('repeats a refusal, even if it would be allowed by now', async () => {
    const { id } = await shared();
    await post('gina', [op('claimGift', { id })]);
    const late = op('claimGift', { id });
    const first = await (await post('gary', [late])).json();
    await db.prepare('DELETE FROM claims').run();
    expect(await (await post('gary', [late])).json()).toEqual(first);
  });

  it('saves nothing of a command that fails part way', async () => {
    const { olive, list } = await shared();
    const broken = serveSync(wishlistDefinition, {
      collections: {
        lists: {
          read: () => ({ sql: 'SELECT id, owner_id AS ownerId, name FROM lists' }),
          row: (r) => r as never,
          write: () => [],
        },
        members: {
          read: () => ({ sql: 'SELECT * FROM members' }),
          row: (r) => r as never,
          write: () => [],
        },
        gifts: {
          read: () => ({ sql: 'SELECT * FROM gifts' }),
          row: (r) => r as never,
          write: () => [{ sql: 'DELETE FROM gifts' }, { sql: 'INSERT INTO nowhere VALUES (1)' }],
        },
      },
    });
    const add = op('addGift', { listId: list.id, title: 'Kettle' });
    const request = new Request('http://server/x', {
      method: 'POST',
      body: JSON.stringify({ api: SYNC_API, ops: [add] }),
    });
    await expect(broken.respond(request, { db, userId: 'olive' })).rejects.toThrow('nowhere');
    expect(await count('gifts')).toBe(1);
    // Not recorded either, so it is carried out when sent again to a working server.
    await post('olive', [add]);
    await olive.sync();
    expect(olive.gift('Kettle')).toBeDefined();
  });
});

describe('something else happens between the server reading and saving', () => {
  /** Sends an edit to a server that runs `meanwhile` at that moment, then goes on. */
  async function editDuring(edit: Op, meanwhile: () => Promise<unknown>, refuse?: string) {
    let first = true;
    const server = serveSync(wishlistDefinition, {
      ...wishlistOptions,
      checks: {
        editGift: async () => {
          if (first) await meanwhile();
          first = false;
          return refuse ?? null;
        },
      },
    });
    const request = new Request('http://server/x', {
      method: 'POST',
      body: JSON.stringify({ api: SYNC_API, ops: [edit] }),
    });
    return (await server.respond(request, { db, userId: 'olive' })).json();
  }
  const gift = () => db.prepare('SELECT title, notes FROM gifts').first();

  it('does not undo a later change when a copy of an earlier one is still being handled', async () => {
    const { id } = await shared();
    const edit = op('editGift', { id, title: 'Blue teapot' });
    const reply = await editDuring(edit, async () => {
      await post('olive', [edit]);
      await post('olive', [op('editGift', { id, title: 'Green teapot' })]);
    });
    expect(reply).toEqual({ results: [{ id: edit.id, refused: null }] });
    expect(await gift()).toMatchObject({ title: 'Green teapot' });
  });

  it('answers with what was recorded, not a refusal reached too late', async () => {
    const { id } = await shared();
    const edit = op('editGift', { id, title: 'Blue teapot' });
    const reply = await editDuring(edit, () => post('olive', [edit]), 'No.');
    expect(reply).toEqual({ results: [{ id: edit.id, refused: null }] });
  });

  it("keeps someone else's change to another field", async () => {
    const { id } = await shared();
    await editDuring(op('editGift', { id, title: 'Blue teapot' }), () =>
      post('gary', [op('editGift', { id, notes: 'Any colour' })]),
    );
    expect(await gift()).toEqual({ title: 'Blue teapot', notes: 'Any colour' });
  });
});

describe('two people', () => {
  it('keeps both when they change different fields, one of them offline', async () => {
    const { olive, gary, id } = await shared();
    network = offline;
    await gary.send('editGift', { id, notes: 'Any colour' });
    await gary.sync();
    network = online;
    await olive.send('editGift', { id, title: 'Blue teapot' });
    await olive.sync();
    await gary.sync();
    await olive.sync();
    for (const person of [olive, gary])
      expect(person.gifts()[0]).toMatchObject({ title: 'Blue teapot', notes: 'Any colour' });
  });

  it('gives a gift to the first to claim it, and tells the second', async () => {
    const { gary, gina, id } = await shared();
    network = offline;
    await gary.send('claimGift', { id });
    await gina.send('claimGift', { id });
    await Promise.all([gary.sync(), gina.sync()]);
    network = online;
    await gina.sync();
    await gary.sync();
    expect(gary.status()).toMatchObject({
      waiting: 0,
      refused: 'Someone has already claimed that.',
    });
    expect(gary.gifts()[0].claimedBy).toBe('gina');
  });

  it('allows one claim when both arrive at the same moment', async () => {
    for (let round = 0; round < 10; round++) {
      await db.prepare('DELETE FROM claims').run();
      await db.prepare('DELETE FROM lists').run();
      const { id } = await shared();
      const replies = await Promise.all(
        ['gary', 'gina'].map(async (who) => (await post(who, [op('claimGift', { id })])).json()),
      );
      const reasons = (replies as { results: { refused: string | null }[] }[]).map(
        (r) => r.results[0].refused,
      );
      expect(reasons.sort()).toEqual(['Someone has already claimed that.', null].sort());
      expect(await count('claims')).toBe(1);
    }
  });

  it('never sends the owner who claimed what', async () => {
    const { olive, gary, gina, id } = await shared();
    await gary.send('claimGift', { id });
    await gary.sync();
    await gina.sync();
    expect(gina.gifts()[0].claimedBy).toBe('gary');
    const body = (await (await get('olive')).json()) as SnapshotBody;
    expect(body.rows.gifts).toEqual([
      { id, listId: expect.any(String), title: 'Teapot', notes: '' },
    ]);
    await olive.sync();
    // Nor does changing it.
    await olive.send('editGift', { id, title: 'Blue teapot' });
    await olive.sync();
    expect(await count('claims')).toBe(1);
  });

  it('tells everyone affected, including someone who loses access', async () => {
    const { olive, gary } = await shared();
    const member = olive.engine.view()!.members.find((m) => m.userId === 'gary')!;
    await olive.send('removeMember', { id: member.id });
    await olive.sync();
    expect(told).toEqual([['gary', 'gina', 'olive']]);
    await gary.sync();
    expect(gary.engine.view()).toEqual({ lists: [], members: [], gifts: [] });
    expect(await gary.storage.getAllAsync('SELECT * FROM rows')).toEqual([]);
  });

  it('refuses someone who has lost access, and hides that the thing exists', async () => {
    const { olive, gary, id } = await shared();
    const member = olive.engine.view()!.members.find((m) => m.userId === 'gary')!;
    network = offline;
    await gary.send('editGift', { id, notes: 'Too late' });
    await gary.sync();
    network = online;
    await olive.send('removeMember', { id: member.id });
    await olive.sync();
    await gary.sync();
    expect(gary.status().refused).toBe('That gift no longer exists.');
    expect(await db.prepare('SELECT notes FROM gifts').first('notes')).toBe('');
  });

  it('gives a stranger nothing, and lets them change nothing', async () => {
    const { id, list } = await shared();
    await db.prepare("INSERT INTO people VALUES ('sid')").run();
    const reply = await post('sid', [
      op('editGift', { id, title: 'Mine' }),
      op('removeGift', { id }),
      op('invite', { listId: list.id, userId: 'sid' }),
      op('addGift', { listId: list.id, title: 'For Sid' }),
    ]);
    expect(reply.status).toBe(200);
    expect(((await (await get('sid')).json()) as SnapshotBody).rows).toEqual({
      lists: [],
      members: [],
      gifts: [],
    });
    expect(await db.prepare('SELECT title FROM gifts').all()).toMatchObject({
      results: [{ title: 'Teapot' }],
    });
  });

  it('checks on the server what the person cannot see', async () => {
    const { olive, list } = await shared();
    await olive.send('invite', { listId: list.id, userId: 'nobody' });
    await olive.sync();
    expect(olive.status().refused).toBe('Nobody has that name.');
    expect(olive.engine.view()!.members).toHaveLength(2);
  });
});

describe('rows that time creates', () => {
  type Chore = { id: string; day: string; done: boolean };
  const definition = defineSync({
    collections: { chores: collection<Chore>() },
    commands: ({ command }) => ({
      finish: command({
        input: (raw) => raw as { id: string },
        run: (data, { id }) => data.chores.update(id, { done: true }),
      }),
    }),
    prepare: (data, { today }) => {
      if (!data.chores.get(`chore-${today}`))
        data.chores.insert({ id: `chore-${today}`, day: today, done: false });
    },
  });
  const server = serveSync(definition, {
    collections: {
      chores: {
        read: () => ({ sql: 'SELECT * FROM chores' }),
        row: (raw) => ({ ...raw, done: !!raw.done }) as Chore,
        write: tableWriter<Chore>('chores', { id: 'id', day: 'day', done: 'done' }),
      },
    },
  });
  const ask = (request: Request) => server.respond(request, { db, userId: 'olive' });
  const url = `http://server/x?api=${SYNC_API}&today=2026-12-25`;

  it('are saved once when several devices ask at the same moment', async () => {
    const bodies = await Promise.all(
      [1, 2, 3].map(async () => (await ask(new Request(url))).json() as Promise<SnapshotBody>),
    );
    for (const body of bodies)
      expect(body.rows.chores).toEqual([
        { id: 'chore-2026-12-25', day: '2026-12-25', done: false },
      ]);
    expect(await count('chores')).toBe(1);
  });

  it('can be changed offline before the server has made them', async () => {
    const storage = phoneDb();
    let up = true;
    let today = '2026-12-24';
    const engine = new SyncEngine(definition, {
      db: storage,
      userId: 'olive',
      url: 'http://server/api/sync',
      token: async () => 'olive',
      fetch: async (input, init) => {
        if (!up) throw new TypeError('offline');
        return ask(new Request(input as string, init));
      },
      today: () => today,
      newId,
    });
    await engine.sync();
    up = false;
    today = '2026-12-25';
    engine.start();
    await vi.waitFor(() => expect(engine.view()!.chores).toHaveLength(2));
    await engine.send('finish', { id: 'chore-2026-12-25' });
    up = true;
    await engine.sync();
    engine.stop();
    expect(engine.status()).toMatchObject({ waiting: 0, refused: null });
    expect(engine.view()!.chores.find((c) => c.day === today)!.done).toBe(true);
  });
});
