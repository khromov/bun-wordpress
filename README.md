# bun-wordpress

A real WordPress site served entirely by Bun. PHP runs in-process as WebAssembly via
[`bun-php`](https://github.com/khromov/bun-php), the database is SQLite, and the whole
thing is verified by driving a real browser with `Bun.WebView`.

No Apache, no nginx, no PHP-FPM, no MySQL.

```bash
bun install
bun run setup   # downloads WordPress + the SQLite plugin, installs the site
bun start       # http://localhost:3000
```

Admin is at `/wp-admin` with `admin` / `admin`.

## How it works

```
Bun.serve()  ──►  PHPRequestHandler  ──►  PHP 8.5 (php-wasm)
   :3000          routing, static           NODEFS mount
                  files, permalinks         /wordpress ⇄ ./wp
                                                  │         │
                        wp-content/database/.ht.sqlite      │
                                                            ▼
                                        spawn handler ──► fetch()
                                        (outbound HTTP for WordPress)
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
| `src/fetch-bridge.ts` | Gives PHP outbound HTTP by routing it through `fetch()`. |
| `src/server.ts` | The `Bun.serve()` ⇄ PHP bridge. |

## Outbound HTTP

PHP compiled to WebAssembly has no sockets, so `curl` and `file_get_contents()` cannot
reach the network — which breaks the plugin and theme directories, and update checks.

`src/fetch-bridge.ts` fixes that. A generated mu-plugin hooks `pre_http_request` and shells
out to `bun-fetch <base64>`; that never becomes a real process, because bun-php routes the
spawn to a JavaScript handler that performs a real `fetch()` and hands the response back.
Payloads are base64 in both directions, so binary ZIPs and arbitrary headers survive
without shell quoting.

The result is that browsing *and installing* plugins from wordpress.org works. Set
`BUN_WP_LOG_FETCH=1` to log every request the bridge makes.

## Tests

```bash
bun test
```

`test/unzip.test.ts` round-trips the ZIP reader. `test/browser.test.ts` starts the server and
drives a real browser through it: loads the homepage, logs into `wp-admin` with real cookies,
publishes a post through the block editor, and confirms it renders at its pretty permalink —
writing screenshots to `screenshots/` along the way.

## Notes

- Requests are **serialised**. There is one PHP instance, and one parked in the fetch bridge
  awaiting the network holds the interpreter in a state where the next request fails with a
  500. Static files cost about a millisecond each, so the queue is effectively free.
- `WP_HTTP_BLOCK_EXTERNAL` is still set, as a backstop rather than a wall: `pre_http_request`
  runs before it, so the bridge answers first. If the mu-plugin ever fails to load, requests
  fail fast instead of hanging.
- `DISABLE_WP_CRON` matters more with the bridge, not less: WP-Cron fires a loopback request
  back into this same server, which would queue behind the request that spawned it.
- `cookieStore: false` on the request handler leaves the cookie jar to the browser, so each
  client gets its own session instead of sharing one server-side.
- `wp/` and `.cache/` are gitignored; `bun run setup` recreates them.
