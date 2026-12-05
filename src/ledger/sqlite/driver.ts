/**
 * The least the SQLite ledger needs from a driver. better-sqlite3 sits behind it in one adapter
 * file, so moving to node:sqlite once it's stable on every supported Node line means writing one
 * more adapter, not touching the ledger or its schema.
 */

/** What a statement binds: positional parameters only, so every driver can take them. */
export type SqlValue = string | number | bigint | null;

export type Row = Readonly<Record<string, unknown>>;

export interface Statement {
  run(...params: readonly SqlValue[]): void;
  get(...params: readonly SqlValue[]): Row | undefined;
  all(...params: readonly SqlValue[]): readonly Row[];
}

export interface Driver {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  /**
   * Runs `fn` in one write transaction, taken before its first read so two connections can't
   * both read the same state and then write; commits if it returns, rolls back if it throws.
   */
  transaction<T>(fn: () => T): T;
  close(): void;
}

/**
 * A write the database refused on a constraint: a CHECK, a UNIQUE index, or a trigger's RAISE.
 * Each driver turns its own error into this one, keeping SQLite's message, so the ledger maps
 * refusals the same way whichever driver is underneath.
 */
export class ConstraintError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConstraintError";
  }
}
