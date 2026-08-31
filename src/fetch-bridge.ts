import type { BridgeRoute } from "./bridge";

/** The route the mu-plugin posts to. */
export const FETCH_ROUTE = "fetch";

export type FetchRequest = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** base64: the one field that may be bytes, and JSON has to be UTF-8. */
  body?: string | null;
  timeout?: number;
  redirection?: number;
};

/** The first line of a reply; the raw body follows it. */
export type FetchReplyHead = {
  status: number;
  statusText: string;
  headers: Record<string, string>;
};

/**
 * Performs one HTTP request on PHP's behalf. WordPress's `pre_http_request`
 * filter hands us everything it was about to send; we answer with one JSON
 * line of status and headers, then the body byte for byte.
 */
export function createFetchRoute(options: { log?: boolean } = {}): BridgeRoute {
  return (async (request: FetchRequest) => {
    const method = (request.method ?? "GET").toUpperCase();
    // fetch() rejects a GET or HEAD body outright.
    const sendsBody = request.body && method !== "GET" && method !== "HEAD";

    const response = await fetch(request.url, {
      method,
      headers: request.headers ?? {},
      body: sendsBody ? Buffer.from(request.body!, "base64") : undefined,
      redirect: request.redirection === 0 ? "manual" : "follow",
      signal: AbortSignal.timeout(Math.max(1, request.timeout ?? 30) * 1000),
    });

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (options.log) {
      console.log(`  fetch ${method} ${request.url} -> ${response.status} (${bytes.length}B)`);
    }
    const head: FetchReplyHead = {
      status: response.status,
      statusText: response.statusText || "OK",
      headers: Object.fromEntries(response.headers),
    };
    // JSON.stringify never emits a bare newline, so the first one ends the head.
    return Buffer.concat([Buffer.from(JSON.stringify(head) + "\n"), bytes]);
  }) as BridgeRoute;
}
