import type { MessageListener } from "@php-wasm/universal";

export type BridgeRoute = (request: never) => Promise<Record<string, unknown> | Uint8Array>;

/**
 * wasm PHP has no sockets; `post_message_to_js()` hands a string to this
 * listener and suspends PHP until the promise settles, so every route is an
 * awaited function call. Requests are JSON with a `route` field; replies are
 * JSON, or raw bytes when a route returns them.
 */
export function createMessageRouter(routes: Record<string, BridgeRoute>): MessageListener {
  return async (data) => {
    try {
      const { route, ...request } = JSON.parse(data) as { route?: unknown } & Record<string, unknown>;
      const handler = typeof route === "string" ? routes[route] : undefined;
      if (!handler) throw new Error(`no such bridge route: ${String(route).slice(0, 60)}`);
      const reply = await handler(request as never);
      return reply instanceof Uint8Array ? reply : JSON.stringify(reply);
    } catch (error) {
      // Answered, not thrown: a throw reaches PHP as NULL with the stack only on the console.
      return JSON.stringify({ error: String(error) });
    }
  };
}
