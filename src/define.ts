// Defines an app's live data once, for the phone, the browser and the server: its collections, and
// the commands that change them. Pure: no database, network or React.

export type Row = { id: string };

export type Collection<T extends Row> = {
  /** Fills fields that a row stored by an older version of the app does not have. */
  defaults?: Partial<T>;
  /** Carries the row type; never set. */
  readonly row?: T;
};

export const collection = <T extends Row>(options: { defaults?: Partial<T> } = {}): Collection<T> =>
  options;

// `any` here only means "a collection of some row type"; the row types themselves are kept.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Collections = Record<string, Collection<any>>;
export type RowOf<C> = C extends Collection<infer T> ? T : never;
export type Rows<C extends Collections> = { [K in keyof C]: RowOf<C[K]>[] };

export type Change<T extends Row = Row> =
  | { type: 'insert'; row: T }
  | { type: 'update'; id: string; fields: Partial<Omit<T, 'id'>> }
  | { type: 'delete'; id: string };
/** A change to one of an app's collections, in the order a command made it. */
export type CollectionChange<C extends Collections> = {
  [K in keyof C]: { collection: K; change: Change<RowOf<C[K]>> };
}[keyof C];

/** One collection as a command sees it. Writing records a change; nothing is saved here. */
export type Table<T extends Row> = {
  get(id: string): T | undefined;
  all(): T[];
  insert(row: T): void;
  /** Only the fields given, and only those that differ, are changed. */
  update(id: string, fields: Partial<Omit<T, 'id'>>): void;
  delete(id: string): void;
};
export type Draft<C extends Collections> = { [K in keyof C]: Table<RowOf<C[K]>> };

/** Thrown when a change is not allowed or makes no sense. The message is shown to the person. */
export class Refused extends Error {
  constructor(
    message: string,
    /** For a form: what is wrong with each field. Only seen on the device that made the change. */
    readonly fields?: Record<string, string>,
  ) {
    super(message);
  }
}

export type Moment = {
  userId: string;
  /** The date on the device (YYYY-MM-DD) and the moment (ISO) the change was made. */
  today: string;
  now: string;
};

export type Context = Moment & {
  /** Follows from the command's own id, so the phone and the server make the same ids. */
  newId: () => string;
  refuse: (message: string) => never;
};

export type Command<C extends Collections, I> = {
  /** Checks what was sent and returns it typed. Throw Refused if it is not acceptable. */
  input: (raw: unknown) => I;
  /** The rule: what the command changes. Must be pure; runs on the phone and on the server. */
  run: (data: Draft<C>, input: I, ctx: Context) => void;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Commands<C extends Collections> = Record<string, Command<C, any>>;
/** What a caller passes: fields that may be undefined may also be left out. */
export type Loose<I> = [I] extends [void]
  ? void
  : { [K in keyof I as undefined extends I[K] ? never : K]: I[K] } & {
      [K in keyof I as undefined extends I[K] ? K : never]?: I[K];
    };
export type InputOf<T> = T extends { input: (raw: unknown) => infer I } ? I : never;

export type Definition<C extends Collections, M extends Commands<C>> = {
  collections: C;
  commands: M;
  /**
   * Makes the rows that time creates, such as a repeating task that is now due. Runs before each
   * command and before data is shown, so the ids it makes must be the same each time.
   */
  prepare?: (data: Draft<C>, moment: Moment) => void;
};

/** Used by the client beside the collections and commands. */
const RESERVED = 'sync';

export function defineSync<C extends Collections, M extends Commands<C>>(options: {
  collections: C;
  commands: (helpers: { command: <I>(command: Command<C, I>) => Command<C, I> }) => M;
  prepare?: Definition<C, M>['prepare'];
}): Definition<C, M> {
  const { collections, prepare } = options;
  const commands = options.commands({ command: (command) => command });
  for (const name of [...Object.keys(collections), ...Object.keys(commands)])
    if (name === RESERVED || (name in collections && name in commands))
      throw new Error(`"${name}" cannot be used: names must be unique, and "sync" is reserved.`);
  return { collections, commands, prepare };
}

/** A command as made on a device. */
export type Op = {
  /** Made by the device. Sending the same id twice carries it out once. */
  id: string;
  today: string;
  at: string;
  command: string;
  input: unknown;
};

export type Outcome<C extends Collections> = { rows: Rows<C>; changes: CollectionChange<C>[] };

function draft<C extends Collections>(collections: C, rows: Rows<C>) {
  const changes: CollectionChange<C>[] = [];
  const tables = new Map<keyof C, Map<string, Row>>();
  const touched = new Set<keyof C>();
  const data = {} as Draft<C>;
  for (const name of Object.keys(collections) as (keyof C)[]) {
    // Built only if used: most commands touch one collection.
    const table = () => {
      let found = tables.get(name);
      if (!found) tables.set(name, (found = new Map(rows[name].map((r) => [r.id, r]))));
      return found;
    };
    const record = (change: Change) => {
      touched.add(name);
      changes.push({ collection: name, change } as unknown as CollectionChange<C>);
    };
    const api: Table<Row> = {
      get: (id) => table().get(id),
      all: () => [...table().values()],
      insert: (row) => {
        if (table().has(row.id)) throw new Refused('That already exists.');
        table().set(row.id, row);
        record({ type: 'insert', row });
      },
      update: (id, fields) => {
        const row = table().get(id) as (Row & Record<string, unknown>) | undefined;
        if (!row) throw new Refused('That no longer exists.');
        const changed = Object.fromEntries(
          Object.entries(fields).filter(([k, v]) => k !== 'id' && v !== undefined && row[k] !== v),
        );
        if (!Object.keys(changed).length) return;
        table().set(id, { ...row, ...changed });
        record({ type: 'update', id, fields: changed });
      },
      delete: (id) => {
        if (table().delete(id)) record({ type: 'delete', id });
      },
    };
    data[name] = api as unknown as Draft<C>[typeof name];
  }
  const finish = (): Outcome<C> => {
    const next = { ...rows };
    // Collections nothing changed keep their identity, so screens showing them do not redraw.
    for (const name of touched) next[name] = [...tables.get(name)!.values()] as Rows<C>[keyof C];
    return { rows: next, changes };
  };
  return { data, finish };
}

/** Carries out a command on `rows`, which are left as they were. Throws Refused. */
export function carryOut<C extends Collections, M extends Commands<C>>(
  definition: Definition<C, M>,
  rows: Rows<C>,
  op: Op,
  userId: string,
): Outcome<C> & { input: unknown } {
  const command = Object.hasOwn(definition.commands, op.command)
    ? definition.commands[op.command]
    : undefined;
  if (!command) throw new Error(`Unknown command "${op.command}".`);
  const input = command.input(op.input);
  const { data, finish } = draft(definition.collections, rows);
  const moment: Moment = { userId, today: op.today, now: op.at };
  definition.prepare?.(data, moment);
  let n = 0;
  command.run(data, input, {
    ...moment,
    newId: () => `${op.id}-${n++}`,
    refuse: (message) => {
      throw new Refused(message);
    },
  });
  return { ...finish(), input };
}

/** Adds the rows that time creates. */
export function prepared<C extends Collections, M extends Commands<C>>(
  definition: Definition<C, M>,
  rows: Rows<C>,
  moment: Moment,
): Outcome<C> {
  if (!definition.prepare) return { rows, changes: [] };
  const { data, finish } = draft(definition.collections, rows);
  definition.prepare(data, moment);
  return finish();
}
