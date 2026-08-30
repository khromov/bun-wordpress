import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createWordPress } from "../src/php";
import { ORIGIN, ROOT, SITE, WP_DIR } from "../src/paths";
import { serve } from "../src/server";

const SHOTS = join(ROOT, "screenshots");

let server: Awaited<ReturnType<typeof serve>>;
let view: Bun.WebView;

/** Poll a JS expression until it is truthy, so slow admin screens need no fixed sleeps. */
async function waitFor(expression: string, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // A document swapped mid-navigation has no body yet, and reaching into it
    // throws rather than returning false — which is just "not ready".
    const ready = await view
      .evaluate<boolean>(`!!(${expression})`)
      .catch(() => false);
    if (ready) return;
    await Bun.sleep(250);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

/**
 * The page's own location. `view.url` updates asynchronously and lags behind
 * form-driven navigation, so it can still read as the previous page when the
 * new document has already rendered.
 */
const currentUrl = () => view.evaluate<string>("location.href");

/**
 * Navigate and wait for the load to finish. Leaving a page mid-load makes the
 * next navigation fail with "Frame load interrupted", and admin screens now
 * fetch from wp.org through the bridge, so they settle later than they used to.
 */
async function goto(url: string, label: string): Promise<void> {
  await view.navigate(url);
  await waitFor("document.readyState === 'complete'", `${label} to finish loading`);
}

async function shot(name: string): Promise<void> {
  await Bun.write(join(SHOTS, `${name}.png`), await view.screenshot());
}

beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  server = await serve(await createWordPress());
  view = new Bun.WebView({ width: 1440, height: 900 });
});

afterAll(async () => {
  view?.close();
  await server?.stop(true);
});

test("homepage renders the WordPress theme", async () => {
  await goto(`${ORIGIN}/`, "homepage");

  expect(view.title).toBe(SITE.title);
  // A themed page, not a PHP error or an empty body.
  const styled = await view.evaluate<boolean>(
    `!!document.querySelector('link[href*="wp-content/themes"], link[href*="wp-includes"]')`,
  );
  expect(styled).toBe(true);
  expect(await view.evaluate<boolean>(`document.body.textContent.includes('Hello world!')`)).toBe(true);
  await shot("1-homepage");
});

test("admin login works with real browser cookies", async () => {
  await goto(`${ORIGIN}/wp-login.php`, "login page");
  await waitFor("document.querySelector('#user_login')", "login form");
  await shot("2-login");

  await view.click("#user_login");
  await view.type(SITE.user);
  await view.click("#user_pass");
  await view.type(SITE.password);
  await view.click("#wp-submit");

  await waitFor("document.body.classList.contains('wp-admin')", "wp-admin dashboard");
  // The dashboard pulls from wp.org through the fetch bridge; let it settle
  // before the next test navigates away.
  await waitFor("document.readyState === 'complete'", "dashboard to finish loading");
  expect(await currentUrl()).toContain("/wp-admin/");
  const displayName = await view.evaluate<string | null>(
    `document.querySelector('#wp-admin-bar-my-account .display-name')?.textContent ?? null`,
  );
  expect(displayName).toBe(SITE.user);
  await shot("3-dashboard");
});

test("publishes a post through the block editor", async () => {
  await goto(`${ORIGIN}/wp-admin/post-new.php`, "editor page");
  // The editor boots asynchronously and renders its canvas inside an iframe.
  await waitFor("window.wp?.data?.select('core/editor')?.getCurrentPostId()", "block editor");
  await shot("4-editor");

  const title = `Published from Bun ${Date.now()}`;
  // Drive the editor's own data layer instead of clicking into the canvas
  // iframe: this still saves via the REST API with the browser's real cookies
  // and nonce, without depending on Gutenberg's DOM structure.
  const result = JSON.parse(
    await view.evaluate<string>(`(async () => {
      const editor = window.wp.data.dispatch('core/editor');
      editor.editPost({
        title: ${JSON.stringify(title)},
        content: '<!-- wp:paragraph --><p>Served by php-wasm on Bun.</p><!-- /wp:paragraph -->',
        status: 'publish',
      });
      await editor.savePost();
      const select = window.wp.data.select('core/editor');
      return JSON.stringify({
        id: select.getCurrentPostId(),
        status: select.getEditedPostAttribute('status'),
        link: select.getCurrentPost()?.link,
      });
    })()`),
  ) as { id: number; status: string; link: string };

  expect(result.status).toBe("publish");
  expect(result.id).toBeGreaterThan(0);
  expect(result.link).toStartWith(ORIGIN);

  // The post must render on the front end at its pretty permalink.
  await goto(result.link, "published post");
  await waitFor(`document.body.textContent.includes(${JSON.stringify(title)})`, "published post");
  expect(await currentUrl()).toBe(result.link);
  expect(await view.evaluate<boolean>(`document.body.textContent.includes('Served by php-wasm on Bun.')`)).toBe(true);
  await shot("5-published-post");
});

test("static assets all load successfully", async () => {
  await goto(`${ORIGIN}/`, "homepage");

  const failed = JSON.parse(
    await view.evaluate<string>(`JSON.stringify(
      performance.getEntriesByType('resource')
        .filter(e => e.responseStatus >= 400)
        .map(e => e.name + ' -> ' + e.responseStatus)
    )`),
  ) as string[];
  expect(failed).toEqual([]);

  // And directly through the handler's static-file path.
  for (const path of ["/wp-includes/css/dashicons.min.css", "/wp-includes/js/jquery/jquery.min.js"]) {
    const res = await fetch(`${ORIGIN}${path}`);
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(1000);
  }
});

test("unknown paths 404 through index.php", async () => {
  const res = await fetch(`${ORIGIN}/no-such-page-here/`);
  expect(res.status).toBe(404);
  // Still a rendered WordPress page, not a bare server error.
  expect(await res.text()).toContain("</html>");
});

test("a request suspended in the fetch bridge does not 500 the next one", async () => {
  // A slow endpoint keeps PHP parked inside the spawn handler, which is the
  // exact window where a second request used to come back as a 500.
  const slow = Bun.serve({
    port: 0,
    async fetch() {
      await Bun.sleep(700);
      return new Response("slow-response");
    },
  });
  const probe = join(WP_DIR, "bun-bridge-probe.php");
  await Bun.write(
    probe,
    `<?php
    $payload = base64_encode(json_encode(array("url" => "http://localhost:${slow.port}/")));
    $raw = shell_exec("bun-fetch " . $payload);
    $res = json_decode(base64_decode(trim($raw)), true);
    echo "bridge:", base64_decode($res["body"]);
  `,
  );

  try {
    const [blocked, concurrent] = await Promise.all([
      fetch(`${ORIGIN}/bun-bridge-probe.php`),
      // Fired well inside the 700ms the first request spends waiting.
      Bun.sleep(200).then(() => fetch(`${ORIGIN}/wp-login.php`)),
    ]);

    expect(blocked.status).toBe(200);
    expect(await blocked.text()).toContain("bridge:slow-response");
    expect(concurrent.status).toBe(200);
    expect(await concurrent.text()).toContain("</html>");
  } finally {
    rmSync(probe, { force: true });
    slow.stop(true);
  }
});
