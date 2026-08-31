import { PHPRequestHandler } from "@php-wasm/universal";
import { createInterpreter, type PhpRuntimeOptions } from "bun-php";
import { socketLoader } from "./net";
import { assertDriverMatches, CA_BUNDLE_VFS, ORIGIN, WP_DIR, WP_VFS } from "./paths";

/** Shared by the server, setup's installer run and the tests. */
export function runtimeOptions(): PhpRuntimeOptions {
  return {
    loader: socketLoader(),
    // WP_Http hands curl this bundle itself; the ini covers raw PHP HTTPS.
    ini: { "openssl.cafile": CA_BUNDLE_VFS, "curl.cainfo": CA_BUNDLE_VFS },
    // Nothing spawns; "refuse" turns a stray exec() into exit 1 instead of a hang.
    spawn: "refuse",
  };
}

/**
 * `bun-php` hands back the underlying `@php-wasm/universal` PHP instance, which
 * `PHPRequestHandler` drives as a web server: static files come straight from
 * the mount, and `.php` goes through the interpreter.
 */
export async function createWordPress(): Promise<PHPRequestHandler> {
  await assertDriverMatches();

  const interpreter = createInterpreter(runtimeOptions());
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
