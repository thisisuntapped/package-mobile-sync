// The phone's copy of one user's data: the rows as last received, and the commands made here that
// the server has not dealt with. Written against the small `Db` interface, so it also runs under
// Node in tests. Knows nothing about what the data is.
import type { Op, Row } from './define.js';
import type { SnapshotBody } from './protocol.js';

export type SqlValue = string | number | null;

export interface Queryable {
  runAsync(sql: string, params?: SqlValue[]): Promise<unknown>;
  getAllAsync<T>(sql: string, params?: SqlValue[]): Promise<T[]>;
}

export interface Db extends Queryable {
  execAsync(sql: string): Promise<void>;
  /** Runs `task` in one transaction; rolls back if it throws. */
  withExclusiveTransactionAsync(task: (tx: Queryable) => Promise<void>): Promise<void>;
}

export type Stored = {
  /** Null until the first snapshot arrives. */
  rows: Record<string, Row[]> | null;
  ops: Op[];
};

export async function open(db: Db): Promise<Stored> {
  await db.execAsync(`
    CREATE TABLE IF NOT EXISTS rows (
      collection TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (collection, id)
    );
    CREATE TABLE IF NOT EXISTS outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, op TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
  `);
  const [loaded] = await db.getAllAsync("SELECT value FROM meta WHERE key = 'loaded'");
  const ops = await db.getAllAsync<{ op: string }>('SELECT op FROM outbox ORDER BY seq');
  const rows: Record<string, Row[]> = {};
  for (const row of await db.getAllAsync<{ collection: string; data: string }>(
    'SELECT collection, data FROM rows ORDER BY rowid',
  ))
    (rows[row.collection] ??= []).push(JSON.parse(row.data) as Row);
  return { rows: loaded ? rows : null, ops: ops.map((o) => JSON.parse(o.op) as Op) };
}

export async function addOp(db: Queryable, op: Op): Promise<void> {
  await db.runAsync('INSERT INTO outbox (id, op) VALUES (?, ?)', [op.id, JSON.stringify(op)]);
}

/** Removes everything, unsent commands included. */
export async function erase(db: Db): Promise<void> {
  await db.execAsync('DELETE FROM rows; DELETE FROM outbox; DELETE FROM meta;');
}

/**
 * Replaces the copy and drops the commands it already takes account of, in one transaction, so a
 * change never vanishes from the screen between being sent and coming back.
 */
export async function replace(db: Db, snapshot: SnapshotBody): Promise<void> {
  await db.withExclusiveTransactionAsync(async (tx) => {
    await tx.runAsync('DELETE FROM rows');
    for (const [collection, rows] of Object.entries(snapshot.rows))
      for (const row of rows)
        await tx.runAsync('INSERT INTO rows (collection, id, data) VALUES (?, ?, ?)', [
          collection,
          row.id,
          JSON.stringify(row),
        ]);
    for (const { id } of snapshot.results)
      await tx.runAsync('DELETE FROM outbox WHERE id = ?', [id]);
    await tx.runAsync(
      `INSERT INTO meta (key, value) VALUES ('loaded', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      [new Date().toISOString()],
    );
  });
}
