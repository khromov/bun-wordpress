import type { BridgeRoute } from "./spawn";

/** The command name the mu-plugin invokes. */
export const FETCH_COMMAND = "bun-fetch";

export type FetchRequest = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** base64, so binary request bodies survive the round trip. */
  body?: string | null;
  timeout?: number;
  redirection?: number;
};

/**
 * Performs one HTTP request on PHP's behalf. WordPress's `pre_http_request`
 * filter hands us everything it was about to send; we answer with the status,
 * headers and a base64 body.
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

    const bytes = Buffer.from(await response.arrayBuffer());
    if (options.log) {
      console.log(`  fetch ${method} ${request.url} -> ${response.status} (${bytes.length}B)`);
    }
    return {
      status: response.status,
      statusText: response.statusText || "OK",
      headers: Object.fromEntries(response.headers),
      body: bytes.toString("base64"),
    };
  }) as BridgeRoute;
}
