// Opens the SQLite file through expo-sqlite and presents it as the `Db` the rest is written against.
import * as SQLite from 'expo-sqlite';
import type { Db, Queryable, SqlValue } from './store.js';

type Executor = Pick<SQLite.SQLiteDatabase, 'runAsync' | 'getAllAsync'>;

const queryable = (raw: Executor): Queryable => ({
  runAsync: (sql: string, params: SqlValue[] = []) => raw.runAsync(sql, params),
  getAllAsync: <T>(sql: string, params: SqlValue[] = []) => raw.getAllAsync<T>(sql, params),
});

export async function openDb(name: string): Promise<Db> {
  const raw = await SQLite.openDatabaseAsync(name);
  await raw.execAsync('PRAGMA journal_mode = WAL;');
  return {
    ...queryable(raw),
    execAsync: (sql: string) => raw.execAsync(sql),
    withExclusiveTransactionAsync: (task) =>
      raw.withExclusiveTransactionAsync((tx) => task(queryable(tx))),
  };
}
