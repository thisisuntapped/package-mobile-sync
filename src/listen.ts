// The device's side of the live signal, for browsers and phones. Holds a WebSocket open and calls
// `onChange` when the server says something changed, and whenever something may have been missed.

export const CHANGED = 'changed';
export const PING = 'ping';
export const PONG = 'pong';

export type Ticket = { ticket: string; path: string };

export type ListenOptions = {
  /** Where the server is, such as https://example.com. */
  origin: string;
  /** Asks the server for a ticket. Null means it has no live signal (`next dev`). Throws if it fails. */
  ticket: () => Promise<Ticket | null>;
  /** Fetch again. Must not throw; may be called when nothing has changed. */
  onChange: () => void;
  /** First wait before reconnecting. It doubles each time, up to 30 seconds. */
  retryMs?: number;
  /** How often to check that a connection is still alive. */
  pingMs?: number;
  /** How often to call `onChange` when the server has no live signal. */
  pollMs?: number;
};

const MAX_RETRY_MS = 30_000;

/** Starts listening. Returns a function that stops; stop while the app or tab is not in front. */
export function listen(options: ListenOptions): () => void {
  const { origin, onChange, retryMs = 1_000, pingMs = 25_000, pollMs = 5_000 } = options;
  let socket: WebSocket | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let failures = 0;
  let stopped = false;

  const again = (ms: number) => {
    if (!stopped) retry = setTimeout(() => void open(), ms);
  };
  const backOff = () => {
    const wait = Math.min(retryMs * 2 ** failures++, MAX_RETRY_MS);
    // Spread out, as a deployment disconnects everyone at once.
    again(wait * (0.5 + Math.random() / 2));
  };

  /** Lets go of the connection without waiting to hear that it closed: a dead one may never say. */
  const drop = () => {
    clearInterval(heartbeat);
    const old = socket;
    socket = null;
    if (!old) return;
    old.onopen = old.onmessage = old.onerror = old.onclose = null;
    try {
      old.close();
    } catch {
      // Not open yet, or already closed.
    }
  };
  const lost = () => {
    drop();
    backOff();
  };

  async function open() {
    let ticket: Ticket | null;
    try {
      ticket = await options.ticket();
    } catch {
      if (stopped) return;
      // So that the app finds out it is offline, and sends what is waiting once it is not.
      onChange();
      return backOff();
    }
    if (stopped) return;
    if (!ticket) {
      onChange();
      return again(pollMs);
    }

    const url = `${origin.replace(/^http/, 'ws')}${ticket.path}?ticket=${encodeURIComponent(ticket.ticket)}`;
    let alive = false;
    try {
      socket = new WebSocket(url);
    } catch {
      return backOff();
    }
    const current = socket;
    current.onopen = () => {
      alive = true;
      failures = 0;
      // Catch up on anything missed while not connected.
      onChange();
    };
    current.onmessage = ({ data }) => {
      alive = true;
      if (data !== PONG) onChange();
    };
    current.onerror = lost;
    current.onclose = lost;
    // Also gives up on a connection that never opens.
    heartbeat = setInterval(() => {
      if (!alive) return lost();
      alive = false;
      try {
        current.send(PING);
      } catch {
        lost();
      }
    }, pingMs);
  }

  void open();
  return () => {
    stopped = true;
    clearTimeout(retry);
    drop();
  };
}
