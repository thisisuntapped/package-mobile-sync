// The website's client: what it does with each kind of answer.
import { afterEach, expect, it, vi } from 'vitest';
import { collection, defineSync, Refused } from '../src/index.js';
import { createWebClient } from '../src/web.js';

type Note = { id: string; text: string };
const definition = defineSync({
  collections: { notes: collection<Note>() },
  commands: ({ command }) => ({
    add: command({
      input: (raw) => {
        const { text } = raw as { text: string };
        if (!text) throw new Refused('Check the note.', { text: 'Enter some text.' });
        return { text };
      },
      run: (data, { text }, ctx) => data.notes.insert({ id: ctx.newId(), text }),
    }),
    remove: command({
      input: (raw) => raw as { id: string },
      run: (data, { id }, ctx) => {
        if (!data.notes.get(id)) ctx.refuse('Not in the copy here.');
        data.notes.delete(id);
      },
    }),
  }),
});

const ROWS = { notes: [{ id: 'n1', text: 'Hello' }] };
function client(answer: (path: string) => Response) {
  const request = vi.fn(async (input: unknown, init?: RequestInit) =>
    init?.method === 'POST' || !String(input).includes('/snapshot')
      ? answer(String(input))
      : Response.json({ api: 1, rows: ROWS, results: [] }),
  );
  const web = createWebClient(definition, { fetch: request as unknown as typeof fetch });
  return { web, request };
}
const accepted = () => Response.json({ results: [{ id: 'x', refused: null }] });

afterEach(() => vi.unstubAllGlobals());

it('fetches rows and sends a command', async () => {
  const { web, request } = client(accepted);
  expect(await web.fetchRows()).toEqual({ ok: true, value: ROWS });
  expect(await web.send('add', { text: 'More' })).toEqual({ ok: true, value: undefined });
  const [url, init] = request.mock.lastCall!;
  expect(url).toBe('/api/sync/commands');
  expect(JSON.parse(init!.body as string)).toMatchObject({
    api: 1,
    ops: [{ command: 'add', input: { text: 'More' }, id: expect.stringMatching(/^[0-9a-f]{32}$/) }],
  });
});

it('says which fields are wrong without asking the server', async () => {
  const { web, request } = client(accepted);
  await web.fetchRows();
  expect(await web.send('add', { text: '' })).toEqual({
    ok: false,
    message: 'Check the note.',
    fields: { text: 'Enter some text.' },
  });
  expect(request).toHaveBeenCalledTimes(1);
});

it('leaves any other refusal to the server, as the rows here may be old', async () => {
  const { web } = client(accepted);
  await web.fetchRows();
  expect(await web.send('remove', { id: 'made-since' })).toEqual({ ok: true, value: undefined });
});

it('reports a refusal, an error, an old page and no connection', async () => {
  const cases: [() => Response, string][] = [
    [() => Response.json({ results: [{ id: 'x', refused: 'Taken.' }] }), 'Taken.'],
    [() => Response.json({ error: { message: 'Sign in.' } }, { status: 401 }), 'Sign in.'],
    [() => new Response(null, { status: 426 }), 'Reload the page to get the latest version.'],
    [
      () => {
        throw new TypeError('offline');
      },
      'Could not reach the server. Check your connection.',
    ],
  ];
  for (const [answer, message] of cases)
    expect(await client(answer).web.send('add', { text: 'x' })).toEqual({ ok: false, message });
});

it('listens only while the tab is showing', async () => {
  const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', page);
  vi.stubGlobal('window', { location: { origin: 'http://site' } });
  const { web, request } = client(() => new Response(null, { status: 503 }));
  const onChange = vi.fn();
  const stop = web.watch(onChange);
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  const show = (visibilityState: string) => {
    page.visibilityState = visibilityState;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  show('hidden');
  show('visible');
  await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
  stop();
  show('visible');
  expect(request).toHaveBeenCalledTimes(2);
});
