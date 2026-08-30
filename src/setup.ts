import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createInterpreter } from "bun-php";
import { createFetchBridge } from "./fetch-bridge";
import {
  CACHE_DIR, DB_FILE, DOWNLOADS, ORIGIN, SITE, SQLITE_PLUGIN, WP_DIR, WP_VFS,
} from "./paths";
import { unzipTo } from "./unzip";

const log = (msg: string) => console.log(`  ${msg}`);

/** Download once and reuse; the WordPress zip is ~35 MB. */
async function cached(url: string, name: string): Promise<ArrayBuffer> {
  const path = join(CACHE_DIR, name);
  const file = Bun.file(path);
  if (await file.exists()) {
    log(`${name} (cached)`);
    return await file.arrayBuffer();
  }
  log(`downloading ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: ${res.status} ${res.statusText}`);
  const buf = await res.arrayBuffer();
  await Bun.write(path, buf);
  log(`${name} (${(buf.byteLength / 1048576).toFixed(1)} MB)`);
  return buf;
}

async function fetchFiles() {
  if (await Bun.file(join(WP_DIR, "wp-includes/version.php")).exists()) {
    log("WordPress core already unpacked");
  } else {
    const zip = await cached(DOWNLOADS.wordpress, "wordpress.zip");
    // The archive nests everything under `wordpress/`; strip it as we extract.
    log(`unpacked ${await unzipTo(zip, WP_DIR, "wordpress/")} core files`);
  }

  const pluginDir = join(WP_DIR, "wp-content/plugins", SQLITE_PLUGIN);
  if (await Bun.file(join(pluginDir, "db.copy")).exists()) {
    log("SQLite plugin already unpacked");
  } else {
    const zip = await cached(DOWNLOADS.sqlite, "sqlite.zip");
    log(`unpacked ${await unzipTo(zip, join(WP_DIR, "wp-content/plugins"))} plugin files`);
  }
}

/**
 * Install the SQLite drop-in. `db.copy` carries a `{SQLITE_IMPLEMENTATION_FOLDER_PATH}`
 * placeholder but falls back to `__DIR__ . '/plugins/sqlite-database-integration'`,
 * which is exactly where the plugin lives — so a verbatim copy resolves itself.
 */
/**
 * Give WordPress outbound HTTP. PHP compiled to wasm has no sockets, so
 * `wp_remote_get()` and friends always fail; this routes them through
 * `shell_exec('bun-fetch ...')`, which bun-php hands to our spawn handler
 * instead of a real process. See src/fetch-bridge.ts for the other half.
 */
async function installFetchBridge() {
  await Bun.write(
    join(WP_DIR, "wp-content/mu-plugins/bun-fetch.php"),
    `<?php
/**
 * Plugin Name: Bun fetch bridge
 * Description: Routes WordPress HTTP requests out through Bun's fetch(); wasm PHP has no sockets.
 */

add_filter(
\t'pre_http_request',
\tfunction ( $preempt, $args, $url ) {
\t\tif ( false !== $preempt ) {
\t\t\treturn $preempt;
\t\t}

\t\t$headers = isset( $args['headers'] ) ? (array) $args['headers'] : array();
\t\t$method  = isset( $args['method'] ) ? strtoupper( $args['method'] ) : 'GET';
\t\t$body    = isset( $args['body'] ) ? $args['body'] : null;

\t\tif ( is_array( $body ) ) {
\t\t\t$body = http_build_query( $body, '', '&' );
\t\t\t// Requests would set this itself, but only after pre_http_request has
\t\t\t// already returned. Without it wp.org answers 400.
\t\t\t$has_type = false;
\t\t\tforeach ( array_keys( $headers ) as $name ) {
\t\t\t\tif ( 0 === strcasecmp( $name, 'content-type' ) ) {
\t\t\t\t\t$has_type = true;
\t\t\t\t}
\t\t\t}
\t\t\tif ( ! $has_type ) {
\t\t\t\t$headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';
\t\t\t}
\t\t}

\t\t// A GET body is meaningless and fetch() rejects it outright.
\t\tif ( 'GET' === $method || 'HEAD' === $method ) {
\t\t\t$body = null;
\t\t}

\t\t// base64 in both directions: binary ZIP payloads and arbitrary header
\t\t// values have to survive a command line without any quoting rules.
\t\t$payload = base64_encode(
\t\t\twp_json_encode(
\t\t\t\tarray(
\t\t\t\t\t'url'         => $url,
\t\t\t\t\t'method'      => $method,
\t\t\t\t\t'headers'     => $headers,
\t\t\t\t\t'body'        => ( is_string( $body ) && '' !== $body ) ? base64_encode( $body ) : null,
\t\t\t\t\t'timeout'     => isset( $args['timeout'] ) ? $args['timeout'] : 30,
\t\t\t\t\t'redirection' => isset( $args['redirection'] ) ? $args['redirection'] : 5,
\t\t\t\t)
\t\t\t)
\t\t);

\t\t$raw = shell_exec( 'bun-fetch ' . $payload );
\t\tif ( ! is_string( $raw ) || '' === trim( $raw ) ) {
\t\t\treturn new WP_Error( 'http_request_failed', 'bun-fetch bridge returned no data' );
\t\t}

\t\t$decoded = json_decode( base64_decode( trim( $raw ) ), true );
\t\tif ( ! is_array( $decoded ) ) {
\t\t\treturn new WP_Error( 'http_request_failed', 'bun-fetch bridge returned malformed data' );
\t\t}
\t\tif ( isset( $decoded['error'] ) ) {
\t\t\treturn new WP_Error( 'http_request_failed', $decoded['error'] );
\t\t}

\t\t$content = base64_decode( $decoded['body'] );

\t\t// download_url() streams plugin and theme ZIPs straight to a temp file.
\t\tif ( ! empty( $args['stream'] ) && ! empty( $args['filename'] ) ) {
\t\t\tfile_put_contents( $args['filename'], $content );
\t\t\t$content = '';
\t\t}

\t\t$headers = $decoded['headers'];
\t\tif ( class_exists( '\\WpOrg\\Requests\\Utility\\CaseInsensitiveDictionary' ) ) {
\t\t\t$headers = new \\WpOrg\\Requests\\Utility\\CaseInsensitiveDictionary( $headers );
\t\t}

\t\treturn array(
\t\t\t'headers'  => $headers,
\t\t\t'body'     => $content,
\t\t\t'response' => array(
\t\t\t\t'code'    => $decoded['status'],
\t\t\t\t'message' => $decoded['statusText'],
\t\t\t),
\t\t\t'cookies'  => array(),
\t\t\t'filename' => isset( $args['filename'] ) ? $args['filename'] : null,
\t\t);
\t},
\t10,
\t3
);
`,
  );
  log("mu-plugins/bun-fetch.php installed");
}

async function installDropIn() {
  mkdirSync(join(WP_DIR, "wp-content/database"), { recursive: true });
  const source = join(WP_DIR, "wp-content/plugins", SQLITE_PLUGIN, "db.copy");
  await Bun.write(join(WP_DIR, "wp-content/db.php"), Bun.file(source));
  log("wp-content/db.php drop-in installed");
}

/** WordPress wants 64-char salts; generate them locally so setup stays offline. */
function salt(): string {
  const alphabet =
    "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789!@#$%^&*()-_[]{}<>~`+=,.;:/?|";
  const bytes = crypto.getRandomValues(new Uint8Array(64));
  return Array.from(bytes, b => alphabet[b % alphabet.length]).join("");
}

async function writeConfig() {
  const path = join(WP_DIR, "wp-config.php");
  if (await Bun.file(path).exists()) {
    log("wp-config.php already present");
    return;
  }
  const keys = [
    "AUTH_KEY", "SECURE_AUTH_KEY", "LOGGED_IN_KEY", "NONCE_KEY",
    "AUTH_SALT", "SECURE_AUTH_SALT", "LOGGED_IN_SALT", "NONCE_SALT",
  ].map(k => `define( '${k}', '${salt()}' );`).join("\n");

  await Bun.write(path, `<?php
/**
 * Generated by bun-wordpress. The database is SQLite, served through the
 * sqlite-database-integration drop-in at wp-content/db.php.
 */

// Unused by SQLite, but WordPress refuses to boot without them defined.
define( 'DB_NAME', 'wordpress' );
define( 'DB_USER', '' );
define( 'DB_PASSWORD', '' );
define( 'DB_HOST', 'localhost' );
define( 'DB_CHARSET', 'utf8mb4' );
define( 'DB_COLLATE', '' );

${keys}

$table_prefix = 'wp_';

define( 'WP_HOME', '${ORIGIN}' );
define( 'WP_SITEURL', '${ORIGIN}' );

// WP-Cron fires a loopback HTTP request back into this same server. The fetch
// bridge makes that reachable, which is exactly the problem: there is one PHP
// instance, so the loopback would queue behind the request that spawned it.
define( 'DISABLE_WP_CRON', true );

// A backstop, not a wall: mu-plugins/bun-fetch.php answers on pre_http_request,
// which WP_Http checks before this. If that plugin ever fails to load, requests
// fail fast here instead of hanging on a socket that cannot connect.
define( 'WP_HTTP_BLOCK_EXTERNAL', true );

// Core updates would rewrite the install underneath the running server.
define( 'AUTOMATIC_UPDATER_DISABLED', true );

// Errors are reported to the server through PHPResponse.errors rather than
// rendered into the page: inline warnings emit output before headers are sent,
// which breaks every redirect and cookie on the admin screens.
define( 'WP_DEBUG', true );
define( 'WP_DEBUG_DISPLAY', false );
define( 'WP_DEBUG_LOG', false );

if ( ! defined( 'ABSPATH' ) ) {
\tdefine( 'ABSPATH', __DIR__ . '/' );
}

require_once ABSPATH . 'wp-settings.php';
`);
  log("wp-config.php written");
}

/**
 * Run WordPress's own installer in-process. `cli()` exits the interpreter when
 * it finishes, which is fine here — setup is a one-shot script.
 */
async function install() {
  if (await Bun.file(DB_FILE).exists()) {
    log("database already installed");
    return;
  }

  const script = join(WP_DIR, "bun-install.php");
  await Bun.write(script, `<?php
define( 'WP_INSTALLING', true );
require_once '${WP_VFS}/wp-load.php';
require_once '${WP_VFS}/wp-admin/includes/upgrade.php';

if ( is_blog_installed() ) {
\techo "already-installed\\n";
\treturn;
}

$result = wp_install(
\t${JSON.stringify(SITE.title)},
\t${JSON.stringify(SITE.user)},
\t${JSON.stringify(SITE.email)},
\ttrue,
\t'',
\t${JSON.stringify(SITE.password)}
);
if ( is_wp_error( $result ) ) {
\tfwrite( STDERR, 'install failed: ' . $result->get_error_message() );
\texit( 1 );
}

// Pretty permalinks, so the browser test exercises the rewrite path.
global $wp_rewrite;
$wp_rewrite->set_permalink_structure( '/%postname%/' );
$wp_rewrite->flush_rules( true );

echo "installed user_id=" . $result['user_id'] . "\\n";
`);

  try {
    // The bridge has to be here too: bun-fetch.php is already installed by this
    // point, and a spawn nothing answers hangs the interpreter for good.
    const php = createInterpreter({ phpVersion: "8.5", spawn: createFetchBridge() });
    await php.mount(WP_DIR, WP_VFS);
    const { stdout, stderr, exitCode } = await php.cli(["php", `${WP_VFS}/bun-install.php`]);
    if (exitCode !== 0) {
      throw new Error(`WordPress install failed (exit ${exitCode})\n${stderr}\n${stdout}`);
    }
    log(stdout.trim() || "installer produced no output");
  } finally {
    rmSync(script, { force: true });
  }
}

console.log("Setting up WordPress on Bun\n");
mkdirSync(CACHE_DIR, { recursive: true });
await fetchFiles();
await installFetchBridge();
await installDropIn();
await writeConfig();
await install();
console.log(`\nReady. Run \`bun start\` and open ${ORIGIN}`);
console.log(`Admin: ${ORIGIN}/wp-admin  (${SITE.user} / ${SITE.password})`);
