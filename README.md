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
                                                  │
                                     wp-content/database/.ht.sqlite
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
| `src/server.ts` | The `Bun.serve()` ⇄ PHP bridge. |

## Tests

```bash
bun test
```

`test/unzip.test.ts` round-trips the ZIP reader. `test/browser.test.ts` starts the server and
drives a real browser through it: loads the homepage, logs into `wp-admin` with real cookies,
publishes a post through the block editor, and confirms it renders at its pretty permalink —
writing screenshots to `screenshots/` along the way.

## Notes

- PHP has **no outbound networking**, so `wp-config.php` sets `WP_HTTP_BLOCK_EXTERNAL`,
  `DISABLE_WP_CRON` and `AUTOMATIC_UPDATER_DISABLED`. Without them every admin screen stalls
  waiting on `api.wordpress.org`.
- `cookieStore: false` on the request handler leaves the cookie jar to the browser, so each
  client gets its own session instead of sharing one server-side.
- `wp/` and `.cache/` are gitignored; `bun run setup` recreates them.
