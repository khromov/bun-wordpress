import type { PHPRequestHandler, PHPResponse } from "@php-wasm/universal";
import { createWordPress } from "./php";
import { ORIGIN, PORT, SITE } from "./paths";

const BODYLESS = new Set(["GET", "HEAD"]);

/**
 * Run tasks strictly one at a time.
 *
 * There is a single PHP instance. Ordinary concurrent requests do queue inside
 * PHPRequestHandler, but one suspended in the message bridge — waiting on a
 * real network round trip — holds the interpreter in a state where the next
 * request fails with a 500 instead of waiting its turn. Serialising out here
 * keeps that impossible. Static files cost about a millisecond each, so the
 * queue is effectively free for them.
 */
function createQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return function enqueue<T>(task: () => Promise<T>): Promise<T> {
    // Both handlers, so one rejection cannot stall everything behind it.
    const result = tail.then(task, task);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}

/** Translate a PHP response into a `Response`, preserving repeated headers. */
function toResponse(php: PHPResponse): Response {
  const headers = new Headers();
  for (const [name, values] of Object.entries(php.headers)) {
    // Multiple Set-Cookie lines must stay separate, so append rather than set.
    for (const value of values) headers.append(name, value);
  }
  // 204/304 must not carry a body.
  const empty = php.httpStatusCode === 204 || php.httpStatusCode === 304;
  return new Response(empty ? null : php.bytes, {
    status: php.httpStatusCode,
    headers,
  });
}

export async function serve(handler: PHPRequestHandler) {
  const enqueue = createQueue();
  return Bun.serve({
    port: PORT,
    // WordPress installs and admin screens can be slow through wasm.
    idleTimeout: 120,
    async fetch(request) {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      for (const [name, value] of request.headers) headers[name] = value;

      // Raw bytes, not a parsed object: re-encoding would corrupt
      // multipart/form-data uploads.
      const body = BODYLESS.has(request.method)
        ? undefined
        : new Uint8Array(await request.arrayBuffer());

      try {
        const response = await enqueue(() =>
          handler.request({
            url: url.pathname + url.search,
            method: request.method as "GET",
            headers,
            body,
          }),
        );

        if (response.errors) {
          // Otherwise a PHP fatal is just a blank page in the browser.
          console.error(`PHP error on ${request.method} ${url.pathname}:\n${response.errors}`);
        }
        return toResponse(response);
      } catch (error) {
        console.error(`Request failed: ${request.method} ${url.pathname}`, error);
        return new Response(`PHP request failed: ${error}`, { status: 500 });
      }
    },
  });
}

if (import.meta.main) {
  const started = Date.now();
  const handler = await createWordPress();
  const server = await serve(handler);
  console.log(`WordPress running at ${server.url} (booted in ${Date.now() - started}ms)`);
  console.log(`Admin: ${ORIGIN}/wp-admin  (${SITE.user} / ${SITE.password})`);
}
