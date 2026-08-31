import { afterAll, beforeAll, expect, test } from "bun:test";
import type { MessageListener } from "@php-wasm/universal";
import { createInterpreter } from "bun-php";
import { createMessageRouter } from "../src/bridge";
import { connectIfNeeded, createBridge } from "../src/db";
import { FETCH_ROUTE } from "../src/fetch-bridge";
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
async function php(
  code: string,
  { mount = false, bridge }: { mount?: boolean; bridge?: MessageListener } = {},
): Promise<string> {
  // Booting WordPress needs whatever database it was installed against, so the
  // snippets that mount wp/ get the same listener the real server uses.
  const mysql = mount ? connectIfNeeded() : undefined;
  try {
    const interpreter = createInterpreter({ phpVersion: "8.5", spawn: "refuse" });
    if (mount) await interpreter.mount(WP_DIR, WP_VFS);
    (await interpreter.php()).onMessage(bridge ?? createBridge({ mysql }));
    const { stdout, stderr, exitCode } = await interpreter.cli(["php", "-r", REPLY + code]);
    if (exitCode !== 0) throw new Error(`PHP exited ${exitCode}: ${stderr}\n${stdout}`);
    return stdout;
  } finally {
    await mysql?.end();
  }
}

/** The message the mu-plugin posts, as a PHP literal so tests speak the real protocol. */
function message(request: Record<string, unknown>): string {
  return `'${JSON.stringify(request).replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Splits a fetch reply the way the mu-plugin does: one JSON line, then the raw body. */
const REPLY = `
  function reply($raw) {
    $nl = strpos($raw, "\\n");
    if ($nl === false) return array(json_decode($raw, true), "");
    return array(json_decode(substr($raw, 0, $nl), true), substr($raw, $nl + 1));
  }
`;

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
    [$head, $body] = reply(post_message_to_js(${message({ route: FETCH_ROUTE, url: origin + "/hello" })}));
    echo $head["status"], "|", $head["headers"]["x-echo"], "|", json_decode($body, true)["method"];
  `);
  expect(out.trim()).toBe("200|yes|GET");
});

test("bridges a POST body and custom headers", async () => {
  const out = await php(`
    [$head, $body] = reply(post_message_to_js(${message({
      route: FETCH_ROUTE,
      url: origin + "/x",
      method: "POST",
      headers: { "x-custom": "abc", "Content-Type": "application/x-www-form-urlencoded" },
      body: Buffer.from("a=1&b=2").toString("base64"),
    })}));
    $echo = json_decode($body, true);
    echo $echo["method"], "|", $echo["custom"], "|", $echo["body"];
  `);
  expect(out.trim()).toBe("POST|abc|a=1&b=2");
});

test("hands the body back as raw bytes", async () => {
  const out = await php(`
    [$head, $body] = reply(post_message_to_js(${message({ route: FETCH_ROUTE, url: origin + "/binary" })}));
    echo bin2hex($body);
  `);
  // Byte-for-byte, including the invalid UTF-8 sequence, with no encoding in between.
  expect(out.trim()).toBe("504b0304ff00fe");
});

test("a HEAD reply carries an empty body through the framing", async () => {
  const out = await php(`
    [$head, $body] = reply(post_message_to_js(${message({ route: FETCH_ROUTE, url: origin + "/h", method: "HEAD" })}));
    echo $head["status"], "|", $body === "" ? "empty" : bin2hex($body);
  `);
  expect(out.trim()).toBe("200|empty");
});

test("reports fetch failures as an error rather than hanging", async () => {
  const out = await php(`
    [$head] = reply(post_message_to_js(${message({ route: FETCH_ROUTE, url: "http://127.0.0.1:1/nope", timeout: 2 })}));
    echo isset($head["error"]) ? "error-reported" : "no-error";
  `);
  expect(out.trim()).toBe("error-reported");
});

test("WordPress wp_remote_post() works through the mu-plugin", async () => {
  // The full path: WP_Http -> pre_http_request -> mu-plugin -> post_message_to_js -> fetch.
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
    { mount: true },
  );
  // An array body must arrive form-encoded and typed, or wp.org answers 400.
  expect(out.trim()).toBe("200|POST|k=v|typed");
});

test("an unknown route or a malformed message is answered, not left hanging", async () => {
  const out = await php(`
    $a = json_decode(post_message_to_js('{"route":"some-other-thing"}'), true);
    $b = json_decode(post_message_to_js('not json at all'), true);
    echo isset($a["error"]) ? "refused" : "unexpected", "|", isset($b["error"]) ? "refused" : "unexpected";
  `);
  expect(out.trim()).toBe("refused|refused");
});

test("a route that throws is answered with the error, not NULL", async () => {
  // Uncaught, a listener exception reaches PHP as NULL with the stack only on
  // the console; the router has to turn it into a reply.
  const bridge = createMessageRouter({
    boom: async () => {
      throw new Error("kaboom");
    },
  });
  const out = await php(
    `
    $reply = post_message_to_js('{"route":"boom"}');
    echo is_string($reply) ? json_decode($reply, true)["error"] : "null-reply";
  `,
    { bridge },
  );
  expect(out.trim()).toContain("kaboom");
});
