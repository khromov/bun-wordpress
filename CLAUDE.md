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
bun test -t "bridges a GET"             # one test by name
bunx tsc --noEmit        # typecheck (no lint step in this repo)
```

MySQL instead of SQLite:

```bash
docker compose up -d
WP_DB=mysql bun run setup && WP_DB=mysql bun start
```

Environment: `PORT` (3000), `WP_DB` (`sqlite` | `mysql`), `BUN_WP_LOG_FETCH=1` to log every
bridge call, `MYSQL_HOST`/`MYSQL_PORT`/`MYSQL_USER`/`MYSQL_PASSWORD`/`MYSQL_DATABASE`.
All defaults live in `src/paths.ts` — put new configuration there rather than reading
`process.env` at the point of use.

## Architecture

Request path: `Bun.serve()` → serialising queue → `PHPRequestHandler` → PHP wasm.
`src/server.ts` owns the socket and translates `Request` ⇄ `PHPResponse`; `src/php.ts` boots the
interpreter, mounts `wp/` at `/wordpress` over NODEFS, and configures the handler so any path
without a matching file is internally redirected to `index.php` — WordPress's `.htaccess`, in
TypeScript.

**The message bridge is the central idea.** wasm PHP has no sockets, so anything leaving the
sandbox goes out through `post_message_to_js()`: php-wasm hands the string to the listener
registered with `php.onMessage()` and suspends PHP until its promise settles, so a call from
PHP is an awaited function call in JavaScript.

- `src/bridge.ts` — the generic router. Parses the JSON envelope, dispatches on `route` to a
  `BridgeRoute`, answers with JSON or raw bytes.
- `src/fetch-bridge.ts` — the `fetch` route; one `fetch()` per call. Replies with one JSON line
  of status and headers, then the body byte for byte.
- `src/mysql-bridge.ts` — the `mysql` route; one statement per call through `Bun.SQL`.
- `src/db.ts` — assembles the routes into the single `MessageListener` registered on the
  interpreter's PHP instance.

Each bridge is half TypeScript, half PHP. The PHP halves live in `php/` and are copied into the
install by `bun run setup`: `bun-fetch.php` is a mu-plugin hooking `pre_http_request`,
`bun-mysql-db.php` is a `wpdb` subclass installed as the `wp-content/db.php` drop-in. **Edit
`php/`, never `wp/`** — `wp/` is generated and gitignored, and setup overwrites both files.

`wp/` is real files on disk, so plugins, uploads and the SQLite database can be inspected
directly (`bun:sqlite` reads `wp/wp-content/database/.ht.sqlite` without going through PHP).

## Invariants

These are load-bearing; breaking one produces a hang or an intermittent 500, not a clean error.

- **One listener, and it always answers.** `createMessageRouter` is the only `onMessage` listener
  (php-wasm takes the first truthy reply) and catches everything: a throw reaches PHP as `NULL`
  with the stack only on the console, and no reply at all as `""`; the PHP halves report both as
  bridge errors. Requests are UTF-8 JSON with no raw NUL — the glue reads a C string — which
  `json_encode` guarantees; replies may be bytes.
- **Register the listener on `await interpreter.php()` after `mount()` and before the single
  `cli()`.** `cli()` exits that instance when the command ends, and a second `cli()` boots a
  fresh one with no listener. `spawn: "refuse"` stays on every interpreter so a stray `exec()`
  fails fast instead of hanging.
- **Requests are serialised** by the queue in `src/server.ts`. One PHP instance, and a request
  suspended in the bridge awaiting the network leaves the interpreter in a state where the
  next one fails with a 500. Do not remove the queue to "add concurrency"; add interpreters.
- **`cookieStore: false`** — the browser owns the cookie jar. The default server-side store shares
  one session across every client and swallows `Set-Cookie`.
- **The MySQL bridge is a transport, not a query builder.** `wpdb` has already built and escaped
  the SQL, so it goes through `sql.unsafe()` verbatim. Every column is flattened back to a string
  on the way out because mysqli-backed `wpdb` returns strings and core depends on it.
- **Adding a `define()` to `wp-config.php` means editing the template in `src/setup.ts`** and
  deleting `wp/wp-config.php` (or `rm -rf wp/`) to regenerate. Setup skips files that exist.

Re-running setup after a schema or bridge change: `rm -rf wp/` and `bun run setup`. `.cache/`
holds the downloaded ZIPs and is worth keeping.

## Tests

`bun test` runs four suites, in increasing order of cost. `test/unzip.test.ts` is pure and fast.
`test/fetch-bridge.test.ts` drives PHP snippets against a local echo server — no internet
dependency, and new routes belong here. `test/mysql-bridge.test.ts` does the same against the
container, skipping itself when it is not running. `test/browser.test.ts` boots the real server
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
