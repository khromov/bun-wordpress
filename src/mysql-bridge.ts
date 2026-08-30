import type { SQL } from "bun";
import type { BridgeRoute } from "./spawn";

/** The command name the db.php drop-in invokes. */
export const MYSQL_COMMAND = "bun-mysql";

/** `sql` is base64, so json_encode() cannot choke on bytes inside post content. */
export type MysqlRequest = { sql: string };

export type MysqlResult = {
  rows: Record<string, string | null>[];
  columns: string[];
  rowsAffected: number;
  insertId: number;
};

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/**
 * mysqli-backed `wpdb` hands WordPress every column as a string and core depends
 * on it, but Bun's driver returns real numbers and `Date`s.
 */
function toMysqlString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    // DATETIME carries no zone and the driver reads it as UTC, so the UTC
    // fields are the literal ones that were stored.
    return (
      `${value.getUTCFullYear()}-${pad(value.getUTCMonth() + 1)}-${pad(value.getUTCDate())} ` +
      `${pad(value.getUTCHours())}:${pad(value.getUTCMinutes())}:${pad(value.getUTCSeconds())}`
    );
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** A transport, not a query builder: `wpdb` has already built and escaped the SQL. */
export function createMysqlRoute(sql: SQL, options: { log?: boolean } = {}): BridgeRoute {
  return (async (request: MysqlRequest) => {
    const statement = Buffer.from(request.sql, "base64").toString("utf8");
    if (options.log) console.log(`  mysql ${statement.slice(0, 120).replace(/\s+/g, " ")}`);

    const result = await sql.unsafe(statement);

    // Bun returns rows as an array and hangs the counts off that same array.
    const raw = Array.isArray(result) ? result : [];
    const rows = raw.map(row => {
      const out: Record<string, string | null> = {};
      for (const [key, value] of Object.entries(row as Record<string, unknown>)) {
        out[key] = toMysqlString(value);
      }
      return out;
    });

    const meta = result as unknown as { affectedRows?: number; lastInsertRowid?: number };
    return {
      rows,
      columns: rows.length > 0 ? Object.keys(raw[0] as object) : [],
      rowsAffected: Number(meta.affectedRows ?? 0),
      insertId: Number(meta.lastInsertRowid ?? 0),
    } satisfies MysqlResult;
  }) as BridgeRoute;
}
