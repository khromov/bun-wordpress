import { SQL } from "bun";
import type { MessageListener } from "@php-wasm/universal";
import { type BridgeRoute, createMessageRouter } from "./bridge";
import { createFetchRoute, FETCH_ROUTE } from "./fetch-bridge";
import { createMysqlRoute, MYSQL_ROUTE } from "./mysql-bridge";
import { DB_DRIVER, mysqlUrl } from "./paths";

/**
 * MySQL 8's caching_sha2_password needs the server's public key over a plaintext
 * connection, which is refused by default but fine on loopback to a container.
 */
export function createMysql(url = mysqlUrl()): SQL {
  return new SQL(url, { max: 1, allowPublicKeyRetrieval: true });
}

/** Everything PHP may reach outside the sandbox: HTTP always, MySQL when configured. */
export function createBridge(options: { log?: boolean; mysql?: SQL } = {}): MessageListener {
  const routes: Record<string, BridgeRoute> = {
    [FETCH_ROUTE]: createFetchRoute({ log: options.log }),
  };
  if (options.mysql) {
    routes[MYSQL_ROUTE] = createMysqlRoute(options.mysql, { log: options.log });
  }
  return createMessageRouter(routes);
}

export function connectIfNeeded(): SQL | undefined {
  return DB_DRIVER === "mysql" ? createMysql() : undefined;
}
