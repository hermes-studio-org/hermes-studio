/** Shared, loud guard for the agent-owned SQLite files we read read-only.
 *
 * Studio crosses a process boundary here: the table/column names belong to the agent's schema,
 * not ours. A silent `catch {}` used to turn "the agent renamed a column" into "no data", which is
 * indistinguishable from "nothing is running" in the UI. Validate the columns once, at open time,
 * and fail LOUDLY with a message naming both the db path and the missing columns. Callers decide how
 * to degrade; they must never pretend the query succeeded.
 */
import type { DatabaseSync } from "node:sqlite";

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function sqliteSchemaWarning(dbPath: string, table: string, columns: string[]): string {
  return `[hermes-studio] agent SQLite schema drift: ${dbPath} · table ${table} missing column(s): ${columns.join(", ")}`;
}

/** Throw a descriptive error when any of `columns` is absent from `table`. */
export function assertSqliteColumns(db: DatabaseSync, dbPath: string, table: string, columns: string[]): void {
  if (!IDENTIFIER.test(table)) throw new Error(`[hermes-studio] unsafe SQLite table name: ${table}`);
  for (const column of columns) {
    if (!IDENTIFIER.test(column)) throw new Error(`[hermes-studio] unsafe SQLite column name: ${column}`);
  }
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>;
  const present = new Set(rows.map((r) => String(r.name ?? "")));
  const missing = columns.filter((column) => !present.has(column));
  if (missing.length) throw new Error(sqliteSchemaWarning(dbPath, table, missing));
}

/** Read-only caller helper: log the drift once, then take the caller's "unavailable" branch. */
export function warnSqliteUnavailable(where: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  console.warn(`[hermes-studio] ${where}: ${detail}`);
}
