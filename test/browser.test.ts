import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createWordPress } from "../src/php";
import { ORIGIN, ROOT, SITE } from "../src/paths";
import { serve } from "../src/server";

const SHOTS = join(ROOT, "screenshots");

let server: Awaited<ReturnType<typeof serve>>;
let view: Bun.WebView;

/** Poll a JS expression until it is truthy, so slow admin screens need no fixed sleeps. */
async function waitFor(expression: string, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await view.evaluate<boolean>(`!!(${expression})`)) return;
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
  await view.navigate(`${ORIGIN}/`);
  await waitFor("document.readyState === 'complete'", "homepage load");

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
  await view.navigate(`${ORIGIN}/wp-login.php`);
  await waitFor("document.querySelector('#user_login')", "login form");
  await shot("2-login");

  await view.click("#user_login");
  await view.type(SITE.user);
  await view.click("#user_pass");
  await view.type(SITE.password);
  await view.click("#wp-submit");

  await waitFor("document.body.classList.contains('wp-admin')", "wp-admin dashboard");
  expect(await currentUrl()).toContain("/wp-admin/");
  const displayName = await view.evaluate<string | null>(
    `document.querySelector('#wp-admin-bar-my-account .display-name')?.textContent ?? null`,
  );
  expect(displayName).toBe(SITE.user);
  await shot("3-dashboard");
});

test("publishes a post through the block editor", async () => {
  await view.navigate(`${ORIGIN}/wp-admin/post-new.php`);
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
  await view.navigate(result.link);
  await waitFor(`document.body.textContent.includes(${JSON.stringify(title)})`, "published post");
  expect(await currentUrl()).toBe(result.link);
  expect(await view.evaluate<boolean>(`document.body.textContent.includes('Served by php-wasm on Bun.')`)).toBe(true);
  await shot("5-published-post");
});

test("static assets all load successfully", async () => {
  await view.navigate(`${ORIGIN}/`);
  await waitFor("document.readyState === 'complete'", "homepage load");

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
