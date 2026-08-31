# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A real WordPress site served entirely by Bun. PHP 8.5 runs in-process as WebAssembly via
[`bun-php`](https://github.com/khromov/bun-php); there is no Apache, nginx, PHP-FPM, or MySQL
client in PHP. Read `README.md` first — it carries the architecture diagram and the reasoning
behind the constraints below.

## Commands

```bash
bun install
bun run setup            # download + unpack + install WordPress into wp/. Idempotent.
bun start                # http://localhost:3000, admin/admin at /wp-admin
bun run dev              # same, with --hot
bun test                 # all tests
bun test test/unzip.test.ts             # one file
bun test -t "reaches a local server"    # one test by name
bunx tsc --noEmit        # typecheck (no lint step in this repo)
```

MySQL instead of SQLite:

```bash
docker compose up -d
WP_DB=mysql bun run setup && WP_DB=mysql bun start
```

Environment: `PORT` (3000), `WP_DB` (`sqlite` | `mysql`), `BUN_WP_LOG_NET=1` to log every
socket PHP opens, `MYSQL_HOST`/`MYSQL_PORT`/`MYSQL_USER`/`MYSQL_PASSWORD`/`MYSQL_DATABASE`.
All defaults live in `src/paths.ts` — put new configuration there rather than reading
`process.env` at the point of use.

## Architecture

Request path: `Bun.serve()` → serialising queue → `PHPRequestHandler` → PHP wasm.
`src/server.ts` owns the socket and translates `Request` ⇄ `PHPResponse`; `src/php.ts` boots the
interpreter, mounts `wp/` at `/wordpress` over NODEFS, and configures the handler so any path
without a matching file is internally redirected to `index.php` — WordPress's `.htaccess`, in
TypeScript.

**The socket shim is the central idea.** wasm PHP has `curl`, `openssl` and `mysqli` compiled
in, and Emscripten's socket layer routes every `connect()` to a WebSocket constructor. `src/net.ts`
supplies `TcpSocket`, a class with that constructor's shape backed by `Bun.connect()`, and
`socketLoader()` injects it through Emscripten's `websocket.decorator` option by wrapping the
build module's `init()` — bun-php's `loader` option is the only way in, since bun-php passes no
Emscripten options of its own. WordPress then runs unmodified: `WP_Http_Curl` for HTTP, stock
`wpdb` over `mysqlnd` for MySQL. `src/php.ts` `runtimeOptions()` is the one place the loader,
the CA ini entries and `spawn: "refuse"` are assembled; the server, setup and tests all use it.

Nothing of ours is installed into `wp/`: it is generated and gitignored, and real files on disk,
so plugins, uploads and the SQLite database can be inspected directly (`bun:sqlite` reads
`wp/wp-content/database/.ht.sqlite` without going through PHP).

## Invariants

These are load-bearing; breaking one produces a hang or an intermittent 500, not a clean error.

- **The shim must settle every socket.** Each failure path sets `readyState` to `CLOSED` and
  emits `error` and `close` — deferred a microtask, because the glue attaches its listeners
  right after construction — or PHP polls the socket until its timeout. `message` events must
  pass `isBinary = true` or the glue drops them.
- **php-wasm's `connect()` never fails.** `__syscall_connect` is not a suspending import in the
  JSPI build, so it returns 0 before the socket settles; refusal is only visible later through
  `poll` and `SO_ERROR`. That is why a dead port costs curl its connect timeout — it is in the
  glue, not the shim.
- **Requests are serialised** by the queue in `src/server.ts`. One PHP instance, and a request
  suspended on a socket awaiting the network leaves the interpreter in a state where the next
  one fails with a 500. Do not remove the queue to "add concurrency"; add interpreters. A
  loopback request into this server queues behind its own caller — keep `DISABLE_WP_CRON`.
- **`cookieStore: false`** — the browser owns the cookie jar. The default server-side store shares
  one session across every client and swallows `Set-Cookie`.
- **HTTPS needs the CA bundle at `wp-includes/certificates/ca-bundle.crt`** — WordPress's own,
  which `WP_Http` hands to curl itself and `runtimeOptions()` points raw PHP at through
  `openssl.cafile`/`curl.cainfo`. Without `wp/` mounted, PHP HTTPS fails on verification.
- **Every hostname resolves to a placeholder `172.29.x.x` inside wasm**, which WordPress's
  `wp_safe_remote_get()` treats as private. The generated `wp-config.php` pre-seeds
  `$wp_filter['http_request_host_is_external']` to trust hostnames (literal IPs keep the
  check); without it plugin downloads fail with "A valid URL was not provided".
- **MySQL runs with TLS off** (`--tls-version=` in `docker-compose.yml`) so mysqlnd does not
  negotiate it inside wasm per request; `caching_sha2_password` then uses the server's RSA key
  exchange over plaintext, which the compiled-in OpenSSL handles.
- **Adding a `define()` to `wp-config.php` means editing the template in `src/setup.ts`** and
  deleting `wp/wp-config.php` (or `rm -rf wp/`) to regenerate. Setup skips files that exist.

Re-running setup after a schema change: `rm -rf wp/` and `bun run setup`. `.cache/` holds the
downloaded ZIPs and is worth keeping.

## Tests

`bun test` runs four suites, in increasing order of cost. `test/unzip.test.ts` is pure and fast.
`test/network.test.ts` drives PHP snippets against a local echo server — no internet
dependency, and anything about the shim belongs here. `test/mysql.test.ts` does the same against
the container over `mysqli`, skipping itself when it is not running. `test/browser.test.ts` boots the real server
and drives `Bun.WebView` through login, the block editor and permalinks, writing to
`screenshots/`; it needs `bun run setup` to have run.

The suite runs against whichever database `wp/` was installed for; `WP_DB=mysql bun test` needs
`WP_DB=mysql bun run setup` first, and a mismatch fails fast with a message saying so.

## Comments

Use code comments sparingly, this is important.

- Comment the **why**, never the **what** — the code already says what it does, and a comment that restates it just rots. Prefer no comment to an obvious one.
- **One sentence.** Allow a second only when the why is genuinely incomprehensible without it (a non-obvious constraint, a bug being worked around, an ordering dependency between two calls); never a third. A comment that keeps growing usually means the code needs a better name or a smaller function, not more prose.
- Do not add comment signatures for new functions unless you need to explain WHY the function is needed.
- Do not add comments for CSS - ever!
- Do not add comments to simple functions.

## Bun

Default to Bun over Node.js: `bun <file>`, `bun test`, `bun install`, `bunx`. Bun loads `.env`
automatically — no `dotenv`. Prefer `Bun.file` over `node:fs` read/write, `Bun.serve()` over
express, `bun:sqlite` over better-sqlite3, `Bun.SQL` over `mysql2`/`pg`, `Bun.$` over execa.
API docs are vendored at `node_modules/bun-types/docs/**.mdx`.
