import { SQL } from "bun";
import type { SpawnHandler } from "@php-wasm/universal";
import { createFetchRoute, FETCH_COMMAND } from "./fetch-bridge";
import { createMysqlRoute, MYSQL_COMMAND } from "./mysql-bridge";
import { DB_DRIVER, mysqlUrl } from "./paths";
import { createSpawnRouter } from "./spawn";

/**
 * MySQL 8's caching_sha2_password needs the server's public key over a plaintext
 * connection, which is refused by default but fine on loopback to a container.
 */
export function createMysql(url = mysqlUrl()): SQL {
  return new SQL(url, { max: 1, allowPublicKeyRetrieval: true });
}

/** Everything PHP may reach outside the sandbox: HTTP always, MySQL when configured. */
export function createSpawnHandler(options: { log?: boolean; mysql?: SQL } = {}): SpawnHandler {
  const routes: Record<string, ReturnType<typeof createFetchRoute>> = {
    [FETCH_COMMAND]: createFetchRoute({ log: options.log }),
  };
  if (options.mysql) {
    routes[MYSQL_COMMAND] = createMysqlRoute(options.mysql, { log: options.log });
  }
  return createSpawnRouter(routes);
}

export function connectIfNeeded(): SQL | undefined {
  return DB_DRIVER === "mysql" ? createMysql() : undefined;
}
