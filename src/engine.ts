// Keeps one person's copy of the data in step with the server. Screens read `view()`, which is the
// last snapshot with the unsent commands on top, so the app works the same offline.
import {
  carryOut,
  prepared,
  Refused,
  type Collections,
  type Commands,
  type Definition,
  type Op,
  type Rows,
} from './define.js';
import { SYNC_API, MAX_OPS, type CommandsBody, type SnapshotBody } from './protocol.js';
import { localDate } from './date.js';
import { addOp, erase, open, replace, type Db, type Stored } from './store.js';

export type Status = {
  /** The last attempt could not reach the server, or it failed. Changes are kept and sent later. */
  offline: boolean;
  /** How many changes the server has not dealt with yet. */
  waiting: number;
  /** Why the server refused the latest change it refused. Cleared by the next change. */
  refused: string | null;
  /** What the person must do before changes can be sent. */
  action: 'sign-in' | 'update' | null;
};

export type EngineOptions = {
  db: Db;
  userId: string;
  /** The address the snapshot and commands are under, such as https://example.com/api/sync. */
  url: string;
  /** The person's token, asked for before every request. Null when there is none. */
  token: () => Promise<string | null>;
  fetch?: typeof fetch;
  /** The date on this device, YYYY-MM-DD. */
  today?: () => string;
  newId: () => string;
  /** Calls `onChange` when the server may have something new. Returns a function that stops. */
  listen?: (onChange: () => void) => () => void;
  timeoutMs?: number;
  /** The first wait after a failure. It doubles each time, up to a minute. */
  retryMs?: number;
};

const TIMEOUT_MS = 15_000;
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 60_000;

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`The server answered ${status}.`);
  }
}

export class SyncEngine<C extends Collections, M extends Commands<C>> {
  private readonly today: () => string;
  private stored: Stored = { rows: null, ops: [] };
  private shown: Rows<C> | null = null;
  private current: Status = { offline: false, waiting: 0, refused: null, action: null };
  private listeners = new Set<() => void>();
  /** Database work, one piece at a time and in order. */
  private last: Promise<unknown>;
  private running: Promise<void> | null = null;
  private again = false;
  private started = false;
  private closed = false;
  private failures = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopListening: (() => void) | null = null;
  /** Settles when the stored copy has been read. Needs no connection. */
  readonly ready: Promise<void>;

  constructor(
    private readonly definition: Definition<C, M>,
    private readonly options: EngineOptions,
  ) {
    this.today = options.today ?? localDate;
    this.ready = open(options.db).then((stored) => {
      this.stored = stored;
      this.changed();
    });
    this.last = this.ready;
    // Reported by whoever awaits `ready`.
    this.ready.catch(() => {});
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  status = (): Status => this.current;

  /** Null until this phone has heard from the server once. */
  view = (): Rows<C> | null => this.shown;

  private changed(next: Partial<Status> = {}) {
    this.shown = this.compute();
    this.current = { ...this.current, ...next, waiting: this.stored.ops.length };
    for (const listener of this.listeners) listener();
  }

  private compute(): Rows<C> | null {
    const { rows: stored, ops } = this.stored;
    if (!stored) return null;
    const { collections } = this.definition;
    const { userId } = this.options;
    let rows = {} as Rows<C>;
    for (const name of Object.keys(collections) as (keyof C & string)[])
      rows[name] = (stored[name] ?? []).map((row) => ({
        ...collections[name].defaults,
        ...row,
      })) as Rows<C>[typeof name];
    for (const op of ops) {
      try {
        rows = carryOut(this.definition, rows, op, userId).rows;
      } catch (error) {
        // It no longer applies (say, the item was deleted elsewhere). The server will refuse it too.
        if (!(error instanceof Refused)) console.warn('A waiting change could not be shown', error);
      }
    }
    return prepared(this.definition, rows, {
      userId,
      today: this.today(),
      now: new Date().toISOString(),
    }).rows;
  }

  private inOrder<T>(task: () => Promise<T>): Promise<T> {
    const result = this.last.then(task);
    this.last = result.catch(() => {});
    return result;
  }

  /**
   * Makes a change: checks it, saves it on the phone and shows it. Resolves once saved, not once
   * sent. Rejects with Refused if the rules do not allow it, and then nothing is kept.
   */
  send(command: string, input: unknown): Promise<void> {
    const saved = this.inOrder(async () => {
      if (this.closed) throw new Error('This has been closed.');
      if (!this.shown) throw new Refused('Your data has not loaded yet.');
      const op: Op = {
        id: this.options.newId(),
        today: this.today(),
        at: new Date().toISOString(),
        command,
        input,
      };
      carryOut(this.definition, this.shown, op, this.options.userId);
      await addOp(this.options.db, op);
      this.stored = { ...this.stored, ops: [...this.stored.ops, op] };
      this.changed({ refused: null });
    });
    void saved.then(
      () => this.sync(),
      () => {},
    );
    return saved;
  }

  /** Sends what is waiting and fetches a new snapshot. Never rejects: see `status`. */
  sync = (): Promise<void> => {
    this.again = true;
    this.running ??= this.exchange().finally(() => {
      this.running = null;
    });
    return this.running;
  };

  /**
   * Syncs now, whenever the server signals a change, and again after a failure, until `stop`. Call
   * when the app comes to the front.
   */
  start = (): void => {
    this.started = true;
    this.failures = 0;
    // The date may have changed since the app was last in front.
    void this.inOrder(async () => this.changed()).catch(() => {});
    void this.sync();
    this.stopListening ??= this.options.listen?.(() => void this.sync()) ?? null;
  };

  stop = (): void => {
    this.started = false;
    this.stopListening?.();
    this.stopListening = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  };

  /** For good: nothing is sent, stored or shown after this. */
  close = (): void => {
    this.closed = true;
    this.stop();
    this.listeners.clear();
    this.stored = { rows: null, ops: [] };
    this.shown = null;
  };

  /** Closes, and removes the stored copy and any unsent changes. */
  erase = async (): Promise<void> => {
    this.close();
    await this.inOrder(() => erase(this.options.db));
  };

  private async exchange() {
    try {
      await this.ready;
    } catch {
      return;
    }
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    let failed = false;
    // A request made while this runs gets another attempt.
    while (this.again && !this.closed) {
      this.again = false;
      try {
        await this.once();
        failed = false;
        this.failures = 0;
        this.changed({ offline: false, action: null });
      } catch (error) {
        failed = true;
        const status = error instanceof HttpError ? error.status : 0;
        this.changed({
          offline: status !== 401 && status !== 426,
          action: status === 401 ? 'sign-in' : status === 426 ? 'update' : null,
        });
      }
    }
    if (failed && this.started) {
      const wait = Math.min((this.options.retryMs ?? RETRY_MS) * 2 ** this.failures, MAX_RETRY_MS);
      this.failures++;
      this.timer = setTimeout(() => void this.sync(), wait);
    }
  }

  private async once() {
    const ops = this.stored.ops.slice(0, MAX_OPS);
    let failure: HttpError | null = null;
    if (ops.length) {
      try {
        const body: CommandsBody = { api: SYNC_API, ops };
        await this.call('/commands', body);
      } catch (error) {
        // The server answered, but not to these: still fetch what others have changed.
        if (!(error instanceof HttpError) || error.status === 401 || error.status === 426)
          throw error;
        failure = error;
      }
    }
    const pending = ops.map((op) => op.id).join(',');
    const snapshot = await this.call<SnapshotBody>(
      `/snapshot?api=${SYNC_API}&today=${this.today()}&pending=${pending}`,
    );
    await this.inOrder(async () => {
      if (this.closed) return;
      await replace(this.options.db, snapshot);
      const done = new Set(snapshot.results.map((r) => r.id));
      this.stored = {
        rows: snapshot.rows,
        ops: this.stored.ops.filter((op) => !done.has(op.id)),
      };
      const refused = snapshot.results.filter((r) => r.refused).pop()?.refused;
      this.changed(refused ? { refused } : {});
    });
    if (failure) throw failure;
    // Without progress, wait before trying again rather than ask without end.
    if (ops.length && !snapshot.results.length)
      throw new Error('The server did not say what became of the changes.');
    if (this.stored.ops.length) this.again = true;
  }

  private async call<T>(path: string, body?: unknown): Promise<T> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Covers the token too: a request that never ends would hold up everything behind it.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error('The server took too long.'));
      }, this.options.timeoutMs ?? TIMEOUT_MS);
    });
    const request = async () => {
      const token = await this.options.token();
      const response = await (this.options.fetch ?? fetch)(`${this.options.url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: abort.signal,
      });
      if (!response.ok) throw new HttpError(response.status);
      return (await response.json()) as T;
    };
    try {
      return await Promise.race([request(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}
