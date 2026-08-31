import { PHPRequestHandler } from "@php-wasm/universal";
import { createInterpreter } from "bun-php";
import { connectIfNeeded, createBridge } from "./db";
import { assertDriverMatches, ORIGIN, WP_DIR, WP_VFS } from "./paths";

/**
 * `bun-php` hands back the underlying `@php-wasm/universal` PHP instance, which
 * `PHPRequestHandler` drives as a web server: static files come straight from
 * the mount, and `.php` goes through the interpreter.
 */
export async function createWordPress(): Promise<PHPRequestHandler> {
  await assertDriverMatches();

  // Nothing spawns any more; "refuse" turns a stray exec() into exit 1 instead of a hang.
  const interpreter = createInterpreter({ phpVersion: "8.5", spawn: "refuse" });
  // NODEFS: a live view of ./wp, so WordPress reads and writes real files.
  await interpreter.mount(WP_DIR, WP_VFS);
  const php = await interpreter.php();
  // wasm PHP has no sockets, so outbound HTTP and, on MySQL, every query leave
  // through this listener.
  php.onMessage(
    createBridge({ log: Boolean(process.env.BUN_WP_LOG_FETCH), mysql: connectIfNeeded() }),
  );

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
