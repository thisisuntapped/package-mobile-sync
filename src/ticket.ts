// The live signal on a phone: asks for a ticket with the person's token, then listens.
import { listen, type Ticket } from './listen.js';

const TIMEOUT_MS = 15_000;

/** `url` is where the sync routes are, such as https://example.com/api/sync. Returns a function that stops. */
export function listenToServer(
  url: string,
  token: () => Promise<string | null>,
  onChange: () => void,
): () => void {
  return listen({
    // Not `new URL(url).origin`, which React Native has not always supported.
    origin: /^https?:\/\/[^/]+/.exec(url)?.[0] ?? url,
    onChange,
    ticket: async () => {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
      try {
        const bearer = await token();
        const response = await fetch(`${url}/ticket`, {
          method: 'POST',
          headers: bearer ? { Authorization: `Bearer ${bearer}` } : {},
          signal: abort.signal,
        });
        if (response.status === 503) return null;
        if (!response.ok) throw new Error(`The server answered ${response.status}.`);
        return (await response.json()) as Ticket;
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
