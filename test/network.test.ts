import { afterAll, beforeAll, expect, test } from "bun:test";
import { createInterpreter } from "bun-php";
import { WP_DIR, WP_VFS } from "../src/paths";
import { runtimeOptions } from "../src/php";

/**
 * A local echo server stands in for wordpress.org: these tests prove PHP
 * reaches the network through the socket shim, and must not depend on the
 * internet being up.
 */
let echo: ReturnType<typeof Bun.serve>;
let origin: string;

/** A megabyte with structure, so a dropped or reordered chunk changes the hash. */
const LARGE = Uint8Array.from({ length: 1 << 20 }, (_, i) => (i * 7919) & 0xff);
const LARGE_MD5 = new Bun.CryptoHasher("md5").update(LARGE).digest("hex");

beforeAll(() => {
  echo = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/binary") {
        // A byte sequence that is not valid UTF-8, standing in for a ZIP.
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe]));
      }
      if (url.pathname === "/large") return new Response(LARGE);
      if (url.pathname === "/slow") {
        await Bun.sleep(3000);
        return new Response("late");
      }
      return new Response(
        JSON.stringify({
          method: request.method,
          contentType: request.headers.get("content-type"),
          custom: request.headers.get("x-custom"),
          body: await request.text(),
        }),
        { headers: { "content-type": "application/json", "x-echo": "yes" } },
      );
    },
  });
  origin = `http://localhost:${echo.port}`;
});

afterAll(() => echo?.stop(true));

/** Run one PHP snippet against a fresh interpreter, with or without the socket shim. */
async function php(
  code: string,
  { mount = false, sockets = true }: { mount?: boolean; sockets?: boolean } = {},
): Promise<string> {
  const interpreter = createInterpreter(
    sockets ? runtimeOptions() : { phpVersion: "8.5", spawn: "refuse" },
  );
  if (mount) await interpreter.mount(WP_DIR, WP_VFS);
  const { stdout, stderr, exitCode } = await interpreter.cli(["php", "-r", code]);
  if (exitCode !== 0) throw new Error(`PHP exited ${exitCode}: ${stderr}\n${stdout}`);
  return stdout;
}

test("without the shim PHP has no network", async () => {
  // The premise: Emscripten's socket layer wants a WebSocket, and nothing
  // answers one on a plain HTTP port.
  const out = await php(
    `
    $ctx = stream_context_create(array("http" => array("timeout" => 2)));
    $r = @file_get_contents("${origin}/", false, $ctx);
    echo $r === false ? "no-network" : "unexpected-success";
  `,
    { sockets: false },
  );
  expect(out.trim()).toBe("no-network");
});

test("file_get_contents() reaches a local server", async () => {
  const out = await php(`
    $r = file_get_contents("${origin}/hello");
    $headers = implode("\\n", http_get_last_response_headers());
    echo str_contains($headers, "x-echo: yes") ? "header" : "no-header", "|", json_decode($r, true)["method"];
  `);
  expect(out.trim()).toBe("header|GET");
});

test("curl posts a body with custom headers", async () => {
  const out = await php(`
    $c = curl_init("${origin}/x");
    curl_setopt_array($c, array(
      CURLOPT_RETURNTRANSFER => true,
      CURLOPT_POST => true,
      CURLOPT_POSTFIELDS => "a=1&b=2",
      CURLOPT_HTTPHEADER => array("x-custom: abc", "Content-Type: application/x-www-form-urlencoded"),
    ));
    $echo = json_decode(curl_exec($c), true);
    echo $echo["method"], "|", $echo["custom"], "|", $echo["body"], "|", curl_getinfo($c, CURLINFO_RESPONSE_CODE);
  `);
  expect(out.trim()).toBe("POST|abc|a=1&b=2|200");
});

test("preserves binary bodies", async () => {
  const out = await php(`echo bin2hex(file_get_contents("${origin}/binary"));`);
  // Byte-for-byte, including the invalid UTF-8 sequence.
  expect(out.trim()).toBe("504b0304ff00fe");
});

test("a large response arrives intact", async () => {
  const out = await php(`
    $r = file_get_contents("${origin}/large");
    echo strlen($r), "|", md5($r);
  `);
  expect(out.trim()).toBe(`${LARGE.length}|${LARGE_MD5}`);
});

test("a refused port is reported, not hung on", async () => {
  const out = await php(`
    $r = @file_get_contents("http://127.0.0.1:1/");
    $c = curl_init("http://127.0.0.1:1/");
    curl_setopt_array($c, array(CURLOPT_RETURNTRANSFER => true, CURLOPT_CONNECTTIMEOUT => 1));
    $curl = curl_exec($c);
    echo $r === false ? "streams-failed" : "streams-unexpected", "|";
    echo $curl === false && curl_errno($c) !== 0 ? "curl-failed" : "curl-unexpected";
  `);
  expect(out.trim()).toBe("streams-failed|curl-failed");
});

test("a read timeout is honoured", async () => {
  const out = await php(`
    $start = microtime(true);
    $ctx = stream_context_create(array("http" => array("timeout" => 1)));
    $r = @file_get_contents("${origin}/slow", false, $ctx);
    echo $r === false ? "timed-out" : "unexpected", "|", microtime(true) - $start < 2.5 ? "prompt" : "late";
  `);
  expect(out.trim()).toBe("timed-out|prompt");
});

test("many requests on one interpreter", async () => {
  // Every request opens and closes a socket; a leak would show up here.
  const out = await php(`
    $ok = 0;
    for ($i = 0; $i < 50; $i++) {
      if (json_decode(file_get_contents("${origin}/n"), true)["method"] === "GET") $ok++;
    }
    echo $ok;
  `);
  expect(out.trim()).toBe("50");
});

test("WordPress uses its own curl transport", async () => {
  // The full path, unmodified: WP_Http -> Requests -> WP_Http_Curl -> curl -> socket shim.
  const out = await php(
    `
    define("WP_USE_THEMES", false);
    require_once "${WP_VFS}/wp-load.php";
    $res = wp_remote_post("${origin}/wp", array("body" => array("k" => "v")));
    if (is_wp_error($res)) { echo "WP_ERROR: ", $res->get_error_message(); exit(1); }
    $echo = json_decode(wp_remote_retrieve_body($res), true);
    echo wp_remote_retrieve_response_code($res), "|", $echo["method"], "|", $echo["body"], "|";
    echo str_contains((string) $echo["contentType"], "urlencoded") ? "typed" : "untyped", "|";
    echo (new WP_Http())->_get_first_available_transport(array()), "|";
    echo file_exists(WP_CONTENT_DIR . "/mu-plugins/bun-fetch.php") ? "stale-bridge" : "no-bridge";
  `,
    { mount: true },
  );
  // An array body must arrive form-encoded and typed, or wp.org answers 400.
  expect(out.trim()).toBe("200|POST|k=v|typed|WP_Http_Curl|no-bridge");
});

test("wp_safe_remote_get() trusts hostnames despite the placeholder DNS", async () => {
  // gethostbyname() answers 172.29.x.x for everything inside wasm, a private
  // range WordPress would refuse to download plugins from. No network needed:
  // validation stops before any connection.
  const out = await php(
    `
    define("WP_USE_THEMES", false);
    require_once "${WP_VFS}/wp-load.php";
    echo wp_http_validate_url("https://downloads.wordpress.org/plugin/x.zip") ? "hostname-ok" : "hostname-rejected", "|";
    echo wp_http_validate_url("http://127.0.0.1:1/") ? "ip-allowed" : "ip-rejected";
  `,
    { mount: true },
  );
  expect(out.trim()).toBe("hostname-ok|ip-rejected");
});
