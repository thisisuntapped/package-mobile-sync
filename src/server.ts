// The server's half of live data: gives each user their snapshot and carries out commands on D1.
// Knows nothing about what the data is; a project binds its definition to its tables here.
import type { D1Database } from '@cloudflare/workers-types';
import {
  carryOut,
  prepared,
  Refused,
  type Change,
  type CollectionChange,
  type Collections,
  type Commands,
  type Definition,
  type InputOf,
  type Moment,
  type Op,
  type Outcome,
  type Row,
  type RowOf,
  type Rows,
} from './define.js';
import {
  SYNC_API,
  MAX_OPS,
  type CommandsBody,
  type OpResult,
  type SnapshotBody,
} from './protocol.js';

export { SYNC_API, type CommandsBody, type OpResult, type SnapshotBody } from './protocol.js';
export { signalUsers, ticketResponse } from './signal.js';

export type Statement = { sql: string; params?: unknown[] };

export type CollectionBinding<T extends Row> = {
  /** Selects the rows this user may see. The only place that decides it. */
  read: (userId: string) => Statement;
  /** Turns a database row into the shared type. Leave out what this user must not know. */
  row: (raw: Record<string, unknown>, userId: string) => T;
  /** Saves one change. An update holds only the fields that changed. */
  write: (change: Change<T>, moment: Moment) => Statement[];
};

/** A command that has been carried out, for deciding who to tell. */
export type Done<C extends Collections, M extends Commands<C>> = {
  [K in keyof M]: { command: K; input: InputOf<M[K]> };
}[keyof M] & { userId: string; before: Rows<C>; after: Rows<C> };

export type ServerOptions<C extends Collections, M extends Commands<C>> = {
  collections: { [K in keyof C]: CollectionBinding<RowOf<C[K]>> };
  /**
   * Who else to tell. `before` and `after` are what the person who made the change could see, so
   * someone losing access is found in `before`.
   */
  audience?: (done: Done<C, M>) => string[];
  /**
   * Checks that need something the person cannot see. Return why it is refused, or null. The reason
   * is shown to them, so it must not give away what is hidden.
   */
  checks?: {
    [K in keyof M]?: (
      input: InputOf<M[K]>,
      moment: Moment,
      db: D1Database,
    ) => Promise<string | null>;
  };
};

export type Call = {
  db: D1Database;
  /** From the project's sign-in, never from the request itself. Null when not signed in. */
  userId: string | null;
  /** Tells these users that something changed. Must not throw. */
  publish?: (userIds: string[]) => void;
};

const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(v);

export function parseOps(body: unknown): Op[] | null {
  const ops = (body as Partial<CommandsBody> | null)?.ops;
  if (!Array.isArray(ops) || ops.length > MAX_OPS) return null;
  const valid = ops.every(
    (op: Partial<Op> | null) =>
      !!op &&
      isId(op.id) &&
      isDate(op.today) &&
      typeof op.at === 'string' &&
      op.at.length <= 40 &&
      typeof op.command === 'string',
  );
  return valid ? (ops as Op[]) : null;
}

const isConstraint = (error: unknown) => String(error).includes('SQLITE_CONSTRAINT');
const CLASH = 'Someone else changed that at the same time. Check it and try again.';
const FIND_RESULT = 'SELECT id, refused FROM sync_ops WHERE user_id = ? AND id = ?';

export function serveSync<C extends Collections, M extends Commands<C>>(
  definition: Definition<C, M>,
  options: ServerOptions<C, M>,
) {
  const names = Object.keys(definition.collections) as (keyof C)[];
  const bind = (db: D1Database, { sql, params = [] }: Statement) => db.prepare(sql).bind(...params);

  /** Reads a user's rows, and anything in `also`, at one moment. */
  async function read(db: D1Database, userId: string, also: Statement[] = []) {
    const found = await db.batch<Record<string, unknown>>([
      ...names.map((name) => bind(db, options.collections[name].read(userId))),
      ...also.map((statement) => bind(db, statement)),
    ]);
    const rows = {} as Rows<C>;
    names.forEach((name, i) => {
      rows[name] = found[i].results.map((raw) => options.collections[name].row(raw, userId));
    });
    return { rows, also: found.slice(names.length).map((result) => result.results) };
  }

  const save = (changes: CollectionChange<C>[], moment: Moment) =>
    changes.flatMap(({ collection, change }) =>
      options.collections[collection].write(change, moment),
    );

  async function snapshot(call: Call & { userId: string }, today: string, pending: string[]) {
    const { db, userId } = call;
    const results: Statement[] = pending.length
      ? [
          {
            sql: `SELECT id, refused FROM sync_ops
                  WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
            params: [userId, JSON.stringify(pending)],
          },
        ]
      : [];
    let now = await read(db, userId, results);
    const moment = { userId, today, now: new Date().toISOString() };
    const { changes } = prepared(definition, now.rows, moment);
    if (changes.length) {
      try {
        await db.batch(save(changes, moment).map((statement) => bind(db, statement)));
        call.publish?.([userId]);
      } catch (error) {
        // Another request made the same rows first.
        if (!isConstraint(error)) throw error;
      }
      now = await read(db, userId, results);
    }
    return {
      api: SYNC_API,
      rows: now.rows,
      results: (now.also[0] ?? []) as OpResult[],
    } satisfies SnapshotBody;
  }

  /** Records a refusal, and returns what is on record: a copy sent twice may have got there first. */
  async function refuse(db: D1Database, userId: string, op: Op, reason: string): Promise<OpResult> {
    const [, found] = await db.batch<OpResult>([
      bind(db, {
        sql: 'INSERT OR IGNORE INTO sync_ops (user_id, id, refused) VALUES (?, ?, ?)',
        params: [userId, op.id, reason],
      }),
      bind(db, { sql: FIND_RESULT, params: [userId, op.id] }),
    ]);
    return found.results[0];
  }

  async function perform(call: Call & { userId: string }, op: Op): Promise<OpResult> {
    const { db, userId } = call;
    const moment: Moment = { userId, today: op.today, now: op.at };
    for (let attempt = 1; ; attempt++) {
      const { rows, also } = await read(db, userId, [
        { sql: FIND_RESULT, params: [userId, op.id] },
      ]);
      if (also[0].length) return also[0][0] as OpResult;

      let outcome: Outcome<C> & { input: unknown };
      try {
        outcome = carryOut(definition, rows, op, userId);
        const reason = await options.checks?.[op.command]?.(
          outcome.input as InputOf<M[string]>,
          moment,
          db,
        );
        if (reason) throw new Refused(reason);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        return refuse(db, userId, op, error.message);
      }

      try {
        // One batch: the record and the changes are saved together or not at all.
        await db.batch(
          [
            {
              sql: 'INSERT INTO sync_ops (user_id, id) VALUES (?, ?)',
              params: [userId, op.id],
            },
            ...save(outcome.changes, moment),
          ].map((statement) => bind(db, statement)),
        );
      } catch (error) {
        if (!isConstraint(error)) throw error;
        // This command arrived twice at once, or someone else got there first (claimed the same
        // thing, deleted the parent). Look again: the rule then sees it and gives the right reason.
        if (attempt < 3) continue;
        return refuse(db, userId, op, CLASH);
      }

      const done = {
        command: op.command,
        input: outcome.input,
        userId,
        before: rows,
        after: outcome.rows,
      } as Done<C, M>;
      call.publish?.([...new Set([userId, ...(options.audience?.(done) ?? [])])]);
      return { id: op.id, refused: null };
    }
  }

  const fail = (status: number, code: string, message: string) =>
    Response.json({ error: { code, message } }, { status });

  /**
   * Answers both requests: GET gives the snapshot, POST carries out commands in order. Anything
   * unexpected is thrown, so the device keeps its changes and tries again.
   */
  async function respond(request: Request, call: Call): Promise<Response> {
    const { userId } = call;
    if (!userId) return fail(401, 'signed-out', 'Sign in to continue.');
    const mine = { ...call, userId };
    const update = () => fail(426, 'update-needed', 'Update the app to continue.');

    if (request.method === 'GET') {
      const params = new URL(request.url).searchParams;
      if (Number(params.get('api')) !== SYNC_API) return update();
      const today = params.get('today');
      const pending = (params.get('pending') ?? '').split(',').filter(Boolean);
      if (!isDate(today) || pending.length > MAX_OPS || !pending.every(isId))
        return fail(400, 'invalid', 'That request could not be read.');
      return Response.json(await snapshot(mine, today, pending), {
        headers: { 'Cache-Control': 'no-store' },
      });
    }

    const body = (await request.json().catch(() => null)) as Partial<CommandsBody> | null;
    if (body && body.api !== SYNC_API) return update();
    const ops = parseOps(body);
    if (!ops) return fail(400, 'invalid', 'Those changes could not be read.');
    const results: OpResult[] = [];
    for (const op of ops) results.push(await perform(mine, op));
    return Response.json({ results });
  }

  return { respond };
}

/**
 * Writes for a collection that matches one table. `columns` maps each field to its column. `owner`
 * adds a condition to updates and deletes, as a second check on whose row it is.
 */
export function tableWriter<T extends Row>(
  table: string,
  columns: { [K in keyof T]-?: string },
  owner?: (moment: Moment) => { sql: string; params: unknown[] },
) {
  const column = (key: string) => {
    if (!Object.hasOwn(columns, key)) throw new Error(`${table} has no field "${key}".`);
    return columns[key as keyof T];
  };
  // SQLite has no booleans.
  const value = (v: unknown) => (typeof v === 'boolean' ? Number(v) : (v ?? null));
  return (change: Change<T>, moment: Moment): Statement[] => {
    if (change.type === 'insert') {
      const entries = Object.entries(change.row);
      return [
        {
          sql: `INSERT INTO ${table} (${entries.map(([k]) => column(k)).join(', ')})
                VALUES (${entries.map(() => '?').join(', ')})`,
          params: entries.map(([, v]) => value(v)),
        },
      ];
    }
    const guard = owner?.(moment);
    const where = `WHERE ${columns.id} = ?${guard ? ` AND ${guard.sql}` : ''}`;
    const whereParams = [change.id, ...(guard?.params ?? [])];
    if (change.type === 'delete')
      return [{ sql: `DELETE FROM ${table} ${where}`, params: whereParams }];
    const entries = Object.entries(change.fields);
    return [
      {
        sql: `UPDATE ${table} SET ${entries.map(([k]) => `${column(k)} = ?`).join(', ')} ${where}`,
        params: [...entries.map(([, v]) => value(v)), ...whereParams],
      },
    ];
  };
}
