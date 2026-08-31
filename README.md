# bun-wordpress

A real WordPress site served entirely by Bun. PHP runs in-process as WebAssembly via
[`bun-php`](https://github.com/khromov/bun-php), on SQLite or MySQL, and the whole thing is
verified by driving a real browser with `Bun.WebView`.

No Apache, no nginx, no PHP-FPM.

```bash
bun install
bun run setup   # downloads WordPress + the SQLite plugin, installs the site
bun start       # http://localhost:3000
```

Admin is at `/wp-admin` with `admin` / `admin`.

On MySQL instead, in the container from `docker-compose.yml`:

```bash
docker compose up -d
WP_DB=mysql bun run setup
WP_DB=mysql bun start
```

`WP_DB` switches the install in place, so you can go back and forth; each database keeps
its own data.

## How it works

```
Bun.serve()  ──►  queue  ──►  PHPRequestHandler  ──►  PHP 8.5 (php-wasm)
   :3000                      routing, static           NODEFS mount
                              files, permalinks         /wordpress ⇄ ./wp
                                                              │
                                                   socket shim (Bun.connect)
                                                         ├── curl, streams ──► wordpress.org
                                                         └── mysqli ─────────► MySQL :3307
```

`bun-php` exposes the underlying [`@php-wasm/universal`](https://www.npmjs.com/package/@php-wasm/universal)
PHP instance, which `PHPRequestHandler` drives as a web server. Bun owns the socket and
translates `Request` ⇄ `PHPResponse`; anything without a matching file on disk is handed to
`index.php`, exactly as WordPress's `.htaccess` would.

WordPress lives in `wp/` as ordinary files on disk, mounted into the PHP virtual filesystem
through NODEFS — so plugins, uploads and the SQLite database are all real files you can
inspect. The database is readable with `bun:sqlite` without going through PHP at all.

| File | Purpose |
| --- | --- |
| `src/setup.ts` | Downloads, unpacks and installs WordPress. Idempotent. |
| `src/unzip.ts` | Dependency-free ZIP extractor (`Bun.Archive` is tar-only). |
| `src/php.ts` | Boots PHP, mounts `wp/`, configures the request handler. |
| `src/net.ts` | TCP for wasm PHP: the WebSocket-shaped shim Emscripten's socket layer drives, backed by `Bun.connect()`. |
| `src/server.ts` | The `Bun.serve()` ⇄ PHP bridge. |

## Sockets

PHP compiled to WebAssembly has `curl`, `openssl` and `mysqli` built in, but nothing for them
to connect through: Emscripten's socket layer expects every TCP connection to be a WebSocket
to some proxy, and out of the box no proxy exists — so the plugin directory is unreachable
and `mysqli` cannot find a server however it is configured.

The shim in `src/net.ts` is a class shaped like that WebSocket that speaks raw TCP through
`Bun.connect()`. Emscripten's `websocket.decorator` option swaps it in, so `connect()` from
PHP becomes a real connection, no proxy involved. Everything above it is stock WordPress:

- **HTTP** goes through WordPress's own curl transport. Browsing *and installing* plugins from
  wordpress.org both work, with TLS handled by OpenSSL inside wasm against the CA bundle
  WordPress ships (`wp-includes/certificates/ca-bundle.crt`; `openssl.cafile` and
  `curl.cainfo` point raw PHP at the same file).
- **MySQL** goes through stock `wpdb` over `mysqlnd`. No drop-in, no bridge: WordPress opens
  the connection itself, so `set_charset()`, `set_sql_mode()` and column metadata all behave
  exactly as on a conventional host.

bun-php exposes no Emscripten options, so the shim wraps the build module's `init()` through
the `loader` option. `BUN_WP_LOG_NET=1` logs every connection with bytes and timing.

One WordPress-side accommodation, seeded from the generated `wp-config.php`: Emscripten's DNS
answers every hostname with a placeholder `172.29.x.x` address, which `wp_safe_remote_get()` —
the function behind plugin downloads — would reject as a private network. The
`http_request_host_is_external` filter trusts hostnames while literal IPs keep the check.

## Tests

```bash
bun test
```

`test/unzip.test.ts` round-trips the ZIP reader. `test/network.test.ts` and
`test/mysql.test.ts` drive PHP snippets against a local echo server and the MySQL
container — the MySQL ones skip themselves when it is not running. `test/browser.test.ts`
starts the server and drives a real browser through it: loads the homepage, logs into
`wp-admin` with real cookies, publishes a post through the block editor, and confirms it
renders at its pretty permalink — writing screenshots to `screenshots/` along the way.

`WP_DB=mysql bun test` runs the whole suite against MySQL.

## Notes

- Requests are **serialised**. There is one PHP instance, and one suspended on a socket
  awaiting the network holds the interpreter in a state where the next request fails with a
  500. Static files cost about a millisecond each, so the queue is effectively free.
- A **loopback** request from PHP into `http://localhost:3000` is accepted but queues behind
  the request that made it, so it fails only when curl gives up. `DISABLE_WP_CRON` keeps
  WP-Cron from doing exactly that; Site Health's loopback checks report the same failure.
- TLS runs inside wasm, at roughly 400 ms per handshake, and every `WP_Http` call opens a new
  connection — admin screens that poll api.wordpress.org several times feel it.
- A refused port surfaces late: php-wasm's `connect()` reports success before the socket has
  settled, so `fsockopen()` to a dead port hands back a resource that reads EOF and curl waits
  out its connect timeout. Unreachable hosts and DNS failures are fine.
- `cookieStore: false` on the request handler leaves the cookie jar to the browser, so each
  client gets its own session instead of sharing one server-side.
- MySQL runs with `--sql-mode=NO_ENGINE_SUBSTITUTION` and `--tls-version=`. WordPress's schema
  declares datetime columns defaulting to `0000-00-00`, which MySQL 8's default strict mode
  rejects; `wpdb::set_sql_mode()` strips those modes per connection, and setting it server-side
  covers the pool too. TLS is off because mysqlnd would otherwise negotiate it through OpenSSL
  inside wasm on every request, for a loopback hop to a container.
- `wp/` and `.cache/` are gitignored; `bun run setup` recreates them. An install from before
  the socket shim needs `rm -rf wp/ && bun run setup`.
