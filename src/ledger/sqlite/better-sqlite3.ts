import Database from "better-sqlite3";
import { ConstraintError, type Driver, type SqlValue } from "./driver.ts";

/** The only file that imports better-sqlite3; everything else talks to the Driver interface. */
export function openBetterSqlite3(path: string): Driver {
  const db = new Database(path);
  const guard = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      throw asConstraintError(error);
    }
  };
  return {
    exec: (sql) => {
      guard(() => db.exec(sql));
    },
    prepare: (sql) => {
      const statement = db.prepare<SqlValue[], Record<string, unknown>>(sql);
      return {
        run: (...params) => {
          guard(() => statement.run(...params));
        },
        get: (...params) => guard(() => statement.get(...params)),
        all: (...params) => guard(() => statement.all(...params)),
      };
    },
    // IMMEDIATE takes the write lock at BEGIN: a deferred transaction that reads first can fail
    // with SQLITE_BUSY when it tries to write after another connection already has.
    transaction: (fn) => guard(() => db.transaction(fn).immediate()),
    close: () => {
      db.close();
    },
  };
}

function asConstraintError(error: unknown): unknown {
  if (error instanceof Database.SqliteError && error.code.startsWith("SQLITE_CONSTRAINT")) {
    return new ConstraintError(error.message, { cause: error });
  }
  return error;
}
