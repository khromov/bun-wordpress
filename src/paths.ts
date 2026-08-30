import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo root, resolved from this file so scripts work from any cwd. */
export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** Downloaded archives live here; gitignored, reused across setups. */
export const CACHE_DIR = join(ROOT, ".cache");

/** WordPress core on the host filesystem. */
export const WP_DIR = join(ROOT, "wp");

/** Where WP_DIR is mounted inside the PHP virtual filesystem. */
export const WP_VFS = "/wordpress";

export const PORT = Number(process.env.PORT ?? 3000);
export const ORIGIN = `http://localhost:${PORT}`;

export const SQLITE_PLUGIN = "sqlite-database-integration";
export const DB_FILE = join(WP_DIR, "wp-content", "database", ".ht.sqlite");

/** PHP sources copied into the install by `bun run setup`. */
export const PHP_DIR = join(ROOT, "php");

/**
 * Which database WordPress runs on. SQLite is the default because it needs
 * nothing installed; MySQL runs in the container from docker-compose.yml.
 */
export type DbDriver = "sqlite" | "mysql";

export const DB_DRIVER: DbDriver = process.env.WP_DB === "mysql" ? "mysql" : "sqlite";

/** Matches docker-compose.yml. Port 3307 to stay clear of a local MySQL. */
export const MYSQL = {
  host: process.env.MYSQL_HOST ?? "127.0.0.1",
  port: Number(process.env.MYSQL_PORT ?? 3307),
  user: process.env.MYSQL_USER ?? "wordpress",
  password: process.env.MYSQL_PASSWORD ?? "wordpress",
  database: process.env.MYSQL_DATABASE ?? "wordpress",
} as const;

export function mysqlUrl(database: string = MYSQL.database): string {
  const { user, password, host, port } = MYSQL;
  return `mysql://${user}:${encodeURIComponent(password)}@${host}:${port}/${database}`;
}

/** Records in wp-config.php which database it was generated for. */
export const driverMarker = (driver: DbDriver) => `/* bun-wordpress:driver=${driver} */`;

/**
 * Booting WordPress against a config written for the other database fails deep
 * inside wpdb, so check the marker and say so plainly instead.
 */
export async function assertDriverMatches(): Promise<void> {
  const config = Bun.file(join(WP_DIR, "wp-config.php"));
  if (!(await config.exists())) {
    throw new Error("WordPress is not set up yet — run `bun run setup` first.");
  }
  if (!(await config.text()).includes(driverMarker(DB_DRIVER))) {
    const other = DB_DRIVER === "mysql" ? "sqlite" : "mysql";
    throw new Error(
      `wp/ is installed for ${other}, but WP_DB is ${DB_DRIVER}. ` +
        `Run \`${DB_DRIVER === "mysql" ? "WP_DB=mysql " : ""}bun run setup\` to switch it over.`,
    );
  }
}

export const SITE = {
  title: "Bun WordPress",
  user: "admin",
  password: "admin",
  email: "admin@example.com",
} as const;

export const DOWNLOADS = {
  wordpress: "https://wordpress.org/latest.zip",
  sqlite: `https://downloads.wordpress.org/plugin/${SQLITE_PLUGIN}.zip`,
} as const;
