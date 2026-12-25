// For websites: no stored copy and no queue, so it needs a connection. A change is made when the
// server says so. Uses the same endpoints as the phone, and every outcome is a value to show.
import {
  carryOut,
  Refused,
  type Collections,
  type Commands,
  type Definition,
  type InputOf,
  type Loose,
  type Op,
  type Rows,
} from './define.js';
import { localDate } from './date.js';
import { listen, type Ticket } from './listen.js';
import { SYNC_API, type CommandsBody, type OpResult, type SnapshotBody } from './protocol.js';

export type WebOutcome<T = undefined> =
  | { ok: true; value: T }
  /** `fields` says what is wrong with each field, if the rule said so. */
  | { ok: false; message: string; fields?: Record<string, string> };

export type WebClient<C extends Collections, M extends Commands<C>> = {
  /** Everything the person may see. */
  fetchRows: () => Promise<WebOutcome<Rows<C>>>;
  send: <K extends keyof M & string>(
    command: K,
    input: Loose<InputOf<M[K]>>,
  ) => Promise<WebOutcome>;
  /**
   * Calls `onChange` when the data may have changed on the server, however it was changed. Listens
   * only while the tab is showing. Returns a function that stops.
   */
  watch: (onChange: () => void) => () => void;
  /** Call on sign-out, so nothing of one person's stays for the next. */
  forget: () => void;
};

export type WebOptions = {
  /** Where the snapshot, commands and ticket routes are. */
  url?: string;
  /** The person's date, YYYY-MM-DD. */
  today?: () => string;
  fetch?: typeof fetch;
};

/** `crypto.randomUUID` is missing on plain http, such as a phone's browser on Wi-Fi. */
const newId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');

export function createWebClient<C extends Collections, M extends Commands<C>>(
  definition: Definition<C, M>,
  options: WebOptions = {},
): WebClient<C, M> {
  const { url = '/api/sync', today = localDate } = options;
  const request: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  /** The rows last fetched, for checking a change before it is sent. */
  let rows: Rows<C> | null = null;

  async function call<T>(path: string, body?: unknown): Promise<WebOutcome<T>> {
    try {
      const response = await request(`${url}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        cache: 'no-store',
        headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.status === 426)
        return { ok: false, message: 'Reload the page to get the latest version.' };
      const data = (await response.json()) as T & { error?: { message: string } };
      if (response.ok) return { ok: true, value: data };
      return { ok: false, message: data.error?.message ?? 'Something went wrong.' };
    } catch {
      return { ok: false, message: 'Could not reach the server. Check your connection.' };
    }
  }

  async function ticket(): Promise<Ticket | null> {
    const response = await request(`${url}/ticket`, { method: 'POST', cache: 'no-store' });
    if (response.status === 503) return null;
    if (!response.ok) throw new Error(`The server answered ${response.status}.`);
    return (await response.json()) as Ticket;
  }

  return {
    fetchRows: async () => {
      const result = await call<SnapshotBody>(`/snapshot?api=${SYNC_API}&today=${today()}`);
      if (!result.ok) return result;
      rows = result.value.rows as Rows<C>;
      return { ok: true, value: rows };
    },

    send: async (command, input) => {
      const op: Op = { id: newId(), today: today(), at: new Date().toISOString(), command, input };
      try {
        if (rows) carryOut(definition, rows, op, '');
      } catch (error) {
        // Says which fields are wrong. Anything else is the server's to decide: these rows may be old.
        if (error instanceof Refused && error.fields)
          return { ok: false, message: error.message, fields: error.fields };
      }
      const body: CommandsBody = { api: SYNC_API, ops: [op] };
      const result = await call<{ results: OpResult[] }>('/commands', body);
      if (!result.ok) return result;
      const refused = result.value.results[0]?.refused;
      return refused ? { ok: false, message: refused } : { ok: true, value: undefined };
    },

    watch: (onChange) => {
      let stop: (() => void) | null = null;
      const update = () => {
        if (document.visibilityState === 'visible')
          stop ??= listen({ origin: window.location.origin, ticket, onChange });
        else {
          stop?.();
          stop = null;
        }
      };
      document.addEventListener('visibilitychange', update);
      update();
      return () => {
        document.removeEventListener('visibilitychange', update);
        stop?.();
      };
    },

    forget: () => {
      rows = null;
    },
  };
}
