# @untapped-solutions/mobile-sync

Keeps a phone app, its website and the server in step, online or offline. For small apps on Cloudflare.

- **Offline:** the phone keeps its own copy. Changes show at once, survive the app being killed, and are sent later.
- **Live:** when something changes, everyone it concerns is told, usually within a fraction of a second.
- **Once only:** a change is never applied twice, however often it is sent.
- **Private:** the server decides what each person receives. What they may not see never reaches their device.
- **Familiar:** screens use TanStack Query's own `useQuery` and `useMutation`.

It runs on Cloudflare D1 and one Durable Object for each person. Phones use Expo; websites use a smaller client, which
needs a connection.

## When to use it

**Use it when** people see each other's changes or need to work offline, what each sees depends on who is signed in, and
each person's data is small enough to download whole (up to about 500 KB).

**Do not use it for** published content, several people typing in one text, or large or fast-growing data. It has no
history, search or paging.

## How it works

| Term       | Meaning                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| Collection | A named list of rows of one type, holding only what this person may see. It is a query, not a table   |
| Command    | A named change, such as `renameGift`. The only way to change anything                                 |
| Rule       | What a command does. The phone runs it to show the result at once; the server runs it again to decide |
| Snapshot   | Everything a person may see. It replaces the phone's copy                                             |
| Queue      | Commands made on the phone that the server has not dealt with yet                                     |
| Signal     | "Something changed", with no data in it. The device then fetches a snapshot                           |

## Setting it up

```sh
pnpm add @untapped-solutions/mobile-sync                                                        # website and server
pnpm exec expo install @untapped-solutions/mobile-sync @tanstack/react-query expo-sqlite expo-crypto   # phone app
```

### 1. Define the data (shared)

```ts
import { collection, defineSync, Refused } from '@untapped-solutions/mobile-sync';

export type Gift = { id: string; listId: string; title: string; claimedBy?: string | null };

export const wishlistDefinition = defineSync({
  collections: { gifts: collection<Gift>() },
  commands: ({ command }) => ({
    claimGift: command({
      // Check what was sent. Never trust it.
      input: (raw) => {
        const id = (raw as { id?: unknown } | null)?.id;
        if (typeof id !== 'string') throw new Refused('That could not be read.');
        return { id };
      },
      run: (data, { id }, ctx) => {
        const gift = data.gifts.get(id) ?? ctx.refuse('That gift no longer exists.');
        if (gift.claimedBy) ctx.refuse('Someone has already claimed that.');
        data.gifts.update(id, { claimedBy: ctx.userId });
      },
    }),
  }),
});
```

Rules must be pure: no clock, network or random numbers. Use `ctx.now`, `ctx.today` and `ctx.newId()`, so that the phone
and the server get the same result.

### 2. Bind it to D1 (server)

Copy the files in `@untapped-solutions/mobile-sync/migrations` into the project's own migrations, then:

```ts
import { serveSync, tableWriter } from '@untapped-solutions/mobile-sync/server';

export const wishlistServer = serveSync(wishlistDefinition, {
  collections: {
    gifts: {
      // The only place that decides who sees what.
      read: (userId) => ({ sql: 'SELECT ... WHERE ...', params: [userId] }),
      row: (raw) => ({ id: raw.id, listId: raw.list_id, title: raw.title }) as Gift,
      write: tableWriter<Gift>('gifts', {
        id: 'id',
        listId: 'list_id',
        title: 'title',
        claimedBy: 'claimed_by',
      }),
    },
  },
  // Who else to tell. Extra people do no harm; a missing one stays out of date.
  audience: ({ before }) => before.gifts.map((gift) => gift.listId),
});
```

Commands are checked against what the person can see. If a rule depends on something hidden from them, use `checks`.

### 3. Add the routes (server)

`userId` must come from your sign-in, never from the request.

```ts
import { signalUsers, ticketResponse } from '@untapped-solutions/mobile-sync/server';

// GET /api/sync/snapshot and POST /api/sync/commands
const publish = (ids: string[]) => ctx.waitUntil(signalUsers(env.SYNC_HUB, ids));
return wishlistServer.respond(request, { db: env.DB, userId, publish });

// POST /api/sync/ticket, for signed-in people only
return ticketResponse(env.SYNC_HUB, userId);
```

Anything else that writes this data must call `signalUsers` too.

### 4. Add the signal (Worker)

```ts
import { connectSync } from '@untapped-solutions/mobile-sync/worker';
export { SyncHub } from '@untapped-solutions/mobile-sync/worker';

export default {
  fetch: (request, env, ctx) => connectSync(request, env.SYNC_HUB) ?? app.fetch(request, env, ctx),
};
```

```jsonc
// wrangler.jsonc
"durable_objects": { "bindings": [{ "name": "SYNC_HUB", "class_name": "SyncHub" }] },
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["SyncHub"] }]
```

Where there is no Durable Object, such as `next dev`, pass `undefined` for the binding: devices then fetch every five
seconds.

### 5. Use it on the phone

```tsx
import { createSyncClient, useSyncStatus } from '@untapped-solutions/mobile-sync/client';
import { openDb } from '@untapped-solutions/mobile-sync/expo';

// Once, at sign-in. One database file for each person.
const wishlist = createSyncClient(wishlistDefinition, {
  queryClient,
  db: await openDb(`sync-${userId}.db`),
  userId,
  url: 'https://example.com/api/sync',
  token: () => getToken(),
  newId: randomUUID, // from expo-crypto
});
wishlist.sync.start(); // when the app comes to the front; stop() when it leaves

// In a screen
const { data: gifts } = useQuery(wishlist.gifts.queryOptions());
const claim = useMutation(wishlist.claimGift.mutationOptions());
const { offline, waiting, refused, action } = useSyncStatus(wishlist);
```

What differs from an ordinary mutation:

- It **succeeds when the change is saved on the phone**, which may be long before it is sent.
- `onError` means the rule refused it on the phone. If the server refuses it later, `refused` says why.
- There is nothing to invalidate, and no `onMutate` to write.

Call `wishlist.sync.close()` when a different person signs in, or `wishlist.sync.erase()` to also remove what is stored,
unsent changes included. Leave these queries out of any saved Query cache with `isSyncQuery`.

### 6. Use it on a website

```ts
import { createWebClient } from '@untapped-solutions/mobile-sync/web';

const wishlist = createWebClient(wishlistDefinition);
const result = await wishlist.fetchRows();
await wishlist.send('claimGift', { id });
const stop = wishlist.watch(() => void refresh());
```

## Things to know

- **Send only what changed.** A form should compare with the item as it was when it opened. Otherwise saving undoes what
  someone else changed meanwhile.
- **New fields need a default** in `collection({ defaults })`: rows already on a phone will not have them.
- **Keep accepting old commands.** One made offline can arrive days later, from an older version of the app.
- **One copy of the package in each app.** If the phone app imports the definition from another folder with its own
  `node_modules`, Metro can bundle two copies, and refusals are then not recognised. Point both at one, in
  `metro.config.js`:

  ```js
  const own = path.resolve(__dirname, 'package.json');
  config.resolver.resolveRequest = (context, name, platform) =>
    context.resolveRequest(
      name.startsWith('@untapped-solutions/mobile-sync')
        ? { ...context, originModulePath: own }
        : context,
      name,
      platform,
    );
  ```

- **Testing:** `@untapped-solutions/mobile-sync/testing` has `phoneDb()`, a phone's database under Node, and `SyncEngine`, the phone's
  sync code without React.

A complete two-person example is in [`test/example`](test/example).

## Releasing

1. Update `version` in `package.json` and `CHANGELOG.md`, and merge to `main`.
2. Tag that commit `v<version>` and push the tag. The release workflow checks, builds and publishes it.

The first version has to be published by hand (`npm login`, `npm publish`, `npm logout`), because npm only allows trusted
publishing to be set up on a package that exists. Then, in the package's settings on npmjs.com, add this repository and
`release.yml` as its trusted publisher.
