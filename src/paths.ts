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
