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
                                                   message bridge (no sockets)
                                                         ├── fetch ──► fetch()
                                                         └── mysql ──► Bun.SQL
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
| `src/bridge.ts` | Routes PHP's `post_message_to_js()` calls to JavaScript. |
| `src/fetch-bridge.ts` | The `fetch` route — outbound HTTP. |
| `src/mysql-bridge.ts` | The `mysql` route — one statement per call. |
| `src/server.ts` | The `Bun.serve()` ⇄ PHP bridge. |
| `php/` | The PHP halves of both bridges, copied into `wp/` by setup. |

## The message bridge

PHP compiled to WebAssembly has no sockets. `curl` and `file_get_contents()` cannot reach
the network — which breaks the plugin and theme directories — and `mysqli` cannot reach a
database server however it is configured.

php-wasm's `post_message_to_js()` is the way out. It hands a string to a JavaScript listener
registered with `php.onMessage()` and suspends PHP until the listener's promise settles, so
from PHP's side it is an ordinary function that returns a string. Two routes are built on that:

- **`fetch`** — a mu-plugin hooks `pre_http_request` and hands over whatever WordPress was
  about to send. Browsing *and installing* plugins from wordpress.org both work.
- **`mysql`** — a `wpdb` subclass installed as the `wp-content/db.php` drop-in forwards each
  statement to `Bun.SQL`. It is a transport, not a translation layer: WordPress's SQL reaches
  MySQL exactly as written.

Requests are JSON with a `route` field. Replies are JSON — or, for `fetch`, one JSON line of
status and headers followed by the raw response body, so a plugin ZIP crosses as bytes. Only an
outbound request body is base64, being the one field that may be binary. A round trip costs
about 0.02 ms. `BUN_WP_LOG_FETCH=1` logs every call either route makes.

## Tests

```bash
bun test
```

`test/unzip.test.ts` round-trips the ZIP reader. `test/fetch-bridge.test.ts` and
`test/mysql-bridge.test.ts` drive PHP snippets against a local echo server and the MySQL
container — the MySQL ones skip themselves when it is not running. `test/browser.test.ts`
starts the server and drives a real browser through it: loads the homepage, logs into
`wp-admin` with real cookies, publishes a post through the block editor, and confirms it
renders at its pretty permalink — writing screenshots to `screenshots/` along the way.

`WP_DB=mysql bun test` runs the whole suite against MySQL.

## Notes

- Requests are **serialised**. There is one PHP instance, and one suspended in the bridge
  awaiting the network holds the interpreter in a state where the next request fails with a
  500. Static files cost about a millisecond each, so the queue is effectively free.
- `WP_HTTP_BLOCK_EXTERNAL` is still set, as a backstop rather than a wall: `pre_http_request`
  runs before it, so the bridge answers first. If the mu-plugin ever fails to load, requests
  fail fast instead of hanging.
- `DISABLE_WP_CRON` matters more with the bridge, not less: WP-Cron fires a loopback request
  back into this same server, which would queue behind the request that spawned it.
- `cookieStore: false` on the request handler leaves the cookie jar to the browser, so each
  client gets its own session instead of sharing one server-side.
- MySQL runs with `--sql-mode=NO_ENGINE_SUBSTITUTION`. WordPress's schema declares datetime
  columns defaulting to `0000-00-00`, which MySQL 8's default strict mode rejects;
  `wpdb::set_sql_mode()` strips those modes per connection, and setting it server-side
  covers the pool too.
- `wp/` and `.cache/` are gitignored; `bun run setup` recreates them. An install from before
  the message bridge needs `rm -rf wp/ && bun run setup`.
