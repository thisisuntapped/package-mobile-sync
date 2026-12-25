// Live data through TanStack Query. The engine stores, queues and sends; this passes what it shows
// into the Query cache, and makes the options screens give to `useQuery` and `useMutation`.
import { notifyManager, type Query, type QueryClient } from '@tanstack/react-query';
import type { Collections, Commands, Definition, InputOf, Loose, RowOf } from './define.js';
import { useSyncExternalStore } from 'react';
import { SyncEngine, type EngineOptions, type Status } from './engine.js';
import { listenToServer } from './ticket.js';

export { SyncEngine, type EngineOptions, type Status } from './engine.js';
export type { Db, Queryable, SqlValue } from './store.js';

const ROOT = 'sync';

type CollectionClient<T> = {
  queryOptions: () => {
    queryKey: readonly [string, string, string];
    queryFn: () => Promise<T[]>;
    networkMode: 'always';
    staleTime: number;
    gcTime: number;
    retry: false;
  };
};

type CommandClient<I> = {
  /** Succeeds when the change is saved on the phone. Fails with Refused if it is not allowed. */
  mutationOptions: () => {
    mutationKey: readonly [string, string, string];
    mutationFn: (input: Loose<I>) => Promise<void>;
    networkMode: 'always';
    retry: false;
  };
};

export type SyncControls = {
  /** Call when the app comes to the front, and `stop` when it leaves. */
  start: () => void;
  stop: () => void;
  /** Syncs once. Never rejects. */
  now: () => Promise<void>;
  status: () => Status;
  subscribe: (listener: () => void) => () => void;
  /** Stops, and removes this person's data from the Query cache. The stored copy is kept. */
  close: () => void;
  /** Closes, and removes the stored copy, unsent changes included. For signing out. */
  erase: () => Promise<void>;
};

export type SyncClient<C extends Collections, M extends Commands<C>> = {
  [K in keyof C]: CollectionClient<RowOf<C[K]>>;
} & { [K in keyof M]: CommandClient<InputOf<M[K]>> } & { sync: SyncControls };

/** True for synced data, which must be left out of a saved Query cache: it is already stored. */
export const isSyncQuery = (query: Pick<Query, 'queryKey'>) => query.queryKey[0] === ROOT;

export type ClientOptions = Omit<EngineOptions, 'listen'> & {
  queryClient: QueryClient;
  /** How to hear of changes. Left out, it is the server's live signal; `false` turns it off. */
  listen?: EngineOptions['listen'] | false;
};

/** Make one when a person signs in, and `sync.close()` it when they leave. */
export function createSyncClient<C extends Collections, M extends Commands<C>>(
  definition: Definition<C, M>,
  options: ClientOptions,
): SyncClient<C, M> {
  const { queryClient, listen, ...engineOptions } = options;
  const { userId, url, token } = options;
  const engine = new SyncEngine(definition, {
    ...engineOptions,
    listen:
      listen === false
        ? undefined
        : (listen ?? ((onChange) => listenToServer(url, token, onChange))),
  });
  const key = (name: string) => [ROOT, userId, name] as const;
  // Nothing pauses offline, and nothing goes out of date by itself: the engine says when it does.
  const always = {
    networkMode: 'always',
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  } as const;
  queryClient.setQueryDefaults([ROOT], always);

  const publish = () => {
    const rows = engine.view();
    if (!rows) return;
    // Together, so no screen sees one collection from before a change and another from after it.
    notifyManager.batch(() => {
      for (const name of Object.keys(definition.collections))
        queryClient.setQueryData(key(name), rows[name]);
    });
  };
  engine.subscribe(publish);

  const collectionClient = (name: string) => ({
    queryOptions: () => ({
      queryKey: key(name),
      queryFn: async () => {
        await engine.ready;
        // First use shows the stored copy at once. After that, being asked means "refresh".
        if (!engine.view() || queryClient.getQueryData(key(name)) !== undefined)
          await engine.sync();
        const rows = engine.view();
        if (!rows) throw new Error('Could not reach the server.');
        return rows[name];
      },
      ...always,
    }),
  });

  const commandClient = (name: string) => ({
    mutationOptions: () => ({
      mutationKey: key(name),
      mutationFn: (input: unknown) => engine.send(name, input),
      networkMode: 'always',
      retry: false,
    }),
  });

  const sync: SyncControls = {
    start: engine.start,
    stop: engine.stop,
    now: engine.sync,
    status: engine.status,
    subscribe: engine.subscribe,
    close: () => {
      engine.close();
      queryClient.removeQueries({ queryKey: [ROOT, userId] });
    },
    erase: async () => {
      await engine.erase();
      queryClient.removeQueries({ queryKey: [ROOT, userId] });
    },
  };

  return Object.fromEntries([
    ...Object.keys(definition.collections).map((name) => [name, collectionClient(name)]),
    ...Object.keys(definition.commands).map((name) => [name, commandClient(name)]),
    ['sync', sync],
  ]) as SyncClient<C, M>;
}

/** Whether changes are getting through: what TanStack Query has no equivalent for. */
export function useSyncStatus(client: { sync: SyncControls }): Status {
  return useSyncExternalStore(client.sync.subscribe, client.sync.status);
}
