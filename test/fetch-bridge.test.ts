import { afterAll, beforeAll, expect, test } from "bun:test";
import { createInterpreter } from "bun-php";
import { connectIfNeeded, createSpawnHandler } from "../src/db";
import { FETCH_COMMAND } from "../src/fetch-bridge";
import { WP_DIR, WP_VFS } from "../src/paths";

/**
 * A local echo server stands in for wordpress.org: these tests prove the PHP
 * to JavaScript round trip, and must not depend on the internet being up.
 */
let echo: ReturnType<typeof Bun.serve>;
let origin: string;

beforeAll(() => {
  echo = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/binary") {
        // A byte sequence that is not valid UTF-8, standing in for a ZIP.
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0xfe]));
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

/** Run one PHP snippet against a fresh interpreter wired to the bridge. */
async function php(code: string, mount = false): Promise<string> {
  // Booting WordPress needs whatever database it was installed against, so the
  // snippets that mount wp/ get the same handler the real server uses.
  const mysql = mount ? connectIfNeeded() : undefined;
  try {
    const interpreter = createInterpreter({
      phpVersion: "8.5",
      spawn: createSpawnHandler({ mysql }),
    });
    if (mount) await interpreter.mount(WP_DIR, WP_VFS);
    const { stdout, stderr, exitCode } = await interpreter.cli(["php", "-r", code]);
    if (exitCode !== 0) throw new Error(`PHP exited ${exitCode}: ${stderr}\n${stdout}`);
    return stdout;
  } finally {
    await mysql?.end();
  }
}

/** Build the base64 payload the mu-plugin sends, so tests exercise the real protocol. */
function payload(request: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(request)).toString("base64");
}

test("PHP alone cannot reach the network", async () => {
  // The premise of the whole bridge: without it there are no sockets.
  const out = await php(`
    $r = @file_get_contents("${"http://localhost"}:1/");
    echo $r === false ? "no-network" : "unexpected-success";
  `);
  expect(out.trim()).toBe("no-network");
});

test("bridges a GET through to fetch()", async () => {
  const out = await php(`
    $raw = shell_exec("${FETCH_COMMAND} " . ${JSON.stringify(payload({ url: origin + "/hello" }))});
    $res = json_decode(base64_decode(trim($raw)), true);
    echo $res["status"], "|", $res["headers"]["x-echo"], "|";
    echo json_decode(base64_decode($res["body"]), true)["method"];
  `);
  expect(out.trim()).toBe("200|yes|GET");
});

test("bridges a POST body and custom headers", async () => {
  const out = await php(`
    $raw = shell_exec("${FETCH_COMMAND} " . ${JSON.stringify(
      payload({
        url: origin + "/x",
        method: "POST",
        headers: { "x-custom": "abc", "Content-Type": "application/x-www-form-urlencoded" },
        body: Buffer.from("a=1&b=2").toString("base64"),
      }),
    )});
    $res  = json_decode(base64_decode(trim($raw)), true);
    $echo = json_decode(base64_decode($res["body"]), true);
    echo $echo["method"], "|", $echo["custom"], "|", $echo["body"];
  `);
  expect(out.trim()).toBe("POST|abc|a=1&b=2");
});

test("preserves binary bodies", async () => {
  const out = await php(`
    $raw = shell_exec("${FETCH_COMMAND} " . ${JSON.stringify(payload({ url: origin + "/binary" }))});
    $res = json_decode(base64_decode(trim($raw)), true);
    echo bin2hex(base64_decode($res["body"]));
  `);
  // Byte-for-byte, including the invalid UTF-8 sequence.
  expect(out.trim()).toBe("504b0304ff00fe");
});

test("reports fetch failures as an error rather than hanging", async () => {
  const out = await php(`
    $raw = shell_exec("${FETCH_COMMAND} " . ${JSON.stringify(
      payload({ url: "http://127.0.0.1:1/nope", timeout: 2 }),
    )});
    $res = json_decode(base64_decode(trim($raw)), true);
    echo isset($res["error"]) ? "error-reported" : "no-error";
  `);
  expect(out.trim()).toBe("error-reported");
});

test("WordPress wp_remote_get() works through the mu-plugin", async () => {
  // The full path: WP_Http -> pre_http_request -> mu-plugin -> shell_exec -> fetch.
  const out = await php(
    `
    define("WP_USE_THEMES", false);
    require_once "${WP_VFS}/wp-load.php";
    $res = wp_remote_post("${origin}/wp", array("body" => array("k" => "v")));
    if (is_wp_error($res)) { echo "WP_ERROR: ", $res->get_error_message(); exit(1); }
    $echo = json_decode(wp_remote_retrieve_body($res), true);
    echo wp_remote_retrieve_response_code($res), "|", $echo["method"], "|", $echo["body"], "|";
    echo str_contains((string) $echo["contentType"], "urlencoded") ? "typed" : "untyped";
  `,
    true,
  );
  // An array body must arrive form-encoded and typed, or wp.org answers 400.
  expect(out.trim()).toBe("200|POST|k=v|typed");
});

test("an unrecognised spawn is answered rather than left hanging", async () => {
  // A spawn nothing replies to parks the interpreter permanently, so the
  // handler must answer even commands it does not understand.
  const out = await php(`
    $raw = shell_exec("some-other-binary --flag");
    $res = json_decode(base64_decode(trim((string) $raw)), true);
    echo isset($res["error"]) ? "refused" : "unexpected";
  `);
  expect(out.trim()).toBe("refused");
});
