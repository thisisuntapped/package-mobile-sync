// The live signal end to end: the real Durable Object in the Workers runtime, over real WebSockets.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { unstable_dev } from 'wrangler';
import { listen, PING, PONG, type ListenOptions, type Ticket } from '../src/listen.js';

let worker: Awaited<ReturnType<typeof unstable_dev>>;
let origin: string;
const stops: (() => void)[] = [];

beforeAll(async () => {
  worker = await unstable_dev('test/example/hub-worker.ts', {
    config: 'test/example/hub.wrangler.jsonc',
    persist: false,
    logLevel: 'error',
    experimental: { disableExperimentalWarning: true },
  });
  origin = `http://${worker.address}:${worker.port}`;
}, 30_000);
afterAll(() => worker?.stop());
afterEach(() => {
  stops.splice(0).forEach((stop) => stop());
  vi.unstubAllGlobals();
});

const ticketFor = async (user: string) =>
  (await (await fetch(`${origin}/ticket?user=${user}`)).json()) as Ticket;
const signal = (...users: string[]) =>
  fetch(`${origin}/signal?${users.map((user) => `user=${user}`).join('&')}`);

/** A device listening as `user`. */
function device(user: string, options: Partial<ListenOptions> = {}) {
  const onChange = vi.fn();
  const stop = listen({
    origin,
    ticket: () => ticketFor(user),
    onChange,
    retryMs: 20,
    ...options,
  });
  stops.push(stop);
  return { onChange, stop };
}
/** Once, on connecting, a device is told to catch up. */
const connected = (...devices: { onChange: ReturnType<typeof vi.fn> }[]) =>
  vi.waitFor(() => devices.forEach((d) => expect(d.onChange).toHaveBeenCalledTimes(1)));

/** Tries to connect; says whether it was let in. */
const attempt = (path: string) =>
  new Promise<boolean>((resolve) => {
    const socket = new WebSocket(origin.replace('http', 'ws') + path);
    socket.onopen = () => {
      socket.close();
      resolve(true);
    };
    socket.onerror = () => resolve(false);
  });

const quiet = () => new Promise((resolve) => setTimeout(resolve, 200));

describe('the live signal', () => {
  it("reaches every one of a user's devices, and nobody else's", async () => {
    const [phone, tab, other] = [device('sam'), device('sam'), device('kim')];
    await connected(phone, tab, other);
    await signal('sam');
    await vi.waitFor(() => {
      expect(phone.onChange).toHaveBeenCalledTimes(2);
      expect(tab.onChange).toHaveBeenCalledTimes(2);
    });
    await quiet();
    expect(other.onChange).toHaveBeenCalledTimes(1);
    await signal('sam', 'kim');
    await vi.waitFor(() => expect(other.onChange).toHaveBeenCalledTimes(2));
  });

  it('lets a ticket in once, and only to its own user', async () => {
    const { ticket, path } = await ticketFor('sam');
    expect(await attempt(`/sync/kim?ticket=${ticket}`)).toBe(false);
    expect(await attempt(`${path}?ticket=${ticket}`)).toBe(true);
    expect(await attempt(`${path}?ticket=${ticket}`)).toBe(false);
    expect(await attempt(`${path}?ticket=made-up`)).toBe(false);
    expect(await attempt(path)).toBe(false);
  });

  it('answers a check that the connection is alive', async () => {
    const { ticket, path } = await ticketFor('sam');
    const socket = new WebSocket(`${origin.replace('http', 'ws')}${path}?ticket=${ticket}`);
    const reply = await new Promise((resolve) => {
      socket.onopen = () => socket.send(PING);
      socket.onmessage = ({ data }) => resolve(data);
    });
    socket.close();
    expect(reply).toBe(PONG);
  });

  it('stays connected, without calling for a fetch, while nothing changes', async () => {
    const phone = device('sam', { pingMs: 30 });
    await connected(phone);
    await quiet();
    expect(phone.onChange).toHaveBeenCalledTimes(1);
  });

  it('says nothing after it is stopped', async () => {
    const phone = device('sam');
    await connected(phone);
    phone.stop();
    await signal('sam');
    await quiet();
    expect(phone.onChange).toHaveBeenCalledTimes(1);
  });
});

describe('when the connection fails', () => {
  /** Collects the sockets the listener opens. */
  function spySockets() {
    const Real = WebSocket;
    const opened: WebSocket[] = [];
    vi.stubGlobal(
      'WebSocket',
      class extends Real {
        constructor(url: string) {
          super(url);
          opened.push(this);
        }
      },
    );
    return opened;
  }

  it('reconnects and catches up', async () => {
    const opened = spySockets();
    const phone = device('sam');
    await connected(phone);
    opened[0].close();
    await vi.waitFor(() => expect(phone.onChange).toHaveBeenCalledTimes(2));
    await signal('sam');
    await vi.waitFor(() => expect(phone.onChange).toHaveBeenCalledTimes(3));
  });

  it('notices a connection that has gone quiet without closing', async () => {
    const opened = spySockets();
    const phone = device('sam', { pingMs: 40 });
    await connected(phone);
    // From here the network swallows everything on the first connection.
    opened[0].send = () => {};
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    await vi.waitFor(() => expect(phone.onChange).toHaveBeenCalledTimes(2));
  });

  it('lets the app find out it is offline, then recovers', async () => {
    let up = false;
    const phone = device('sam', {
      ticket: async () => {
        if (!up) throw new TypeError('Network request failed');
        return ticketFor('sam');
      },
    });
    await vi.waitFor(() => expect(phone.onChange.mock.calls.length).toBeGreaterThan(1));
    up = true;
    await vi.waitFor(async () => {
      const before = phone.onChange.mock.calls.length;
      await signal('sam');
      await quiet();
      expect(phone.onChange.mock.calls.length).toBe(before + 1);
    }, 5000);
  });

  it('checks now and then where the server has no live signal', async () => {
    const phone = device('sam', { ticket: async () => null, pollMs: 20 });
    await vi.waitFor(() => expect(phone.onChange.mock.calls.length).toBeGreaterThan(2));
  });
});
