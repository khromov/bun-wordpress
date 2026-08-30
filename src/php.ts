import { PHPRequestHandler } from "@php-wasm/universal";
import { createInterpreter } from "bun-php";
import { createFetchBridge } from "./fetch-bridge";
import { ORIGIN, WP_DIR, WP_VFS } from "./paths";

/**
 * Boot PHP and wrap it in a request handler configured for WordPress.
 *
 * `bun-php` hands back the underlying `@php-wasm/universal` PHP instance, which
 * `PHPRequestHandler` drives as a web server: it serves static files straight
 * from the mount and executes `.php` through the interpreter.
 */
export async function createWordPress(): Promise<PHPRequestHandler> {
  if (!(await Bun.file(`${WP_DIR}/wp-config.php`).exists())) {
    throw new Error("WordPress is not set up yet — run `bun run setup` first.");
  }

  const interpreter = createInterpreter({
    phpVersion: "8.5",
    // Gives WordPress outbound HTTP: wasm PHP has no sockets, so the
    // mu-plugin routes wp_remote_* through this handler and out to fetch().
    spawn: createFetchBridge({ log: Boolean(process.env.BUN_WP_LOG_FETCH) }),
  });
  // NODEFS: a live view of ./wp, so WordPress reads and writes real files.
  await interpreter.mount(WP_DIR, WP_VFS);
  const php = await interpreter.php();

  return new PHPRequestHandler({
    php,
    documentRoot: WP_VFS,
    absoluteUrl: ORIGIN,
    // The real browser owns the cookie jar. The default server-side store would
    // share one session across every client and swallow Set-Cookie headers.
    cookieStore: false,
    // What WordPress's .htaccess does: anything without a matching file is a
    // permalink, so hand it to index.php and let the rewrite rules resolve it.
    getFileNotFoundAction: () => ({ type: "internal-redirect", uri: "/index.php" }),
  });
}
