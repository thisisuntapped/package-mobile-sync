// A phone's database under Node, for tests only: the app never imports this.
/// <reference types="node" />
import { DatabaseSync } from 'node:sqlite';
import type { Db, Queryable } from './store.js';

export function phoneDb(): Db {
  const db = new DatabaseSync(':memory:');
  const queryable: Queryable = {
    runAsync: async (sql, params = []) => db.prepare(sql).run(...params),
    getAllAsync: async <T>(sql: string, params: (string | number | null)[] = []) =>
      db.prepare(sql).all(...params) as T[],
  };
  return {
    ...queryable,
    execAsync: async (sql) => db.exec(sql),
    withExclusiveTransactionAsync: async (task) => {
      db.exec('BEGIN EXCLUSIVE');
      try {
        await task(queryable);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

/** The phone's sync code without React, for testing an app's own rules from phone to database. */
export { SyncEngine } from './engine.js';
