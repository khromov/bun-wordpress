import { EventEmitter } from "node:events";
import type { SpawnHandler } from "@php-wasm/universal";

/** The command name the mu-plugin invokes; the payload is a single base64 argument. */
export const BRIDGE_COMMAND = "bun-fetch";

type BridgeRequest = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  /** base64, so binary request bodies survive the round trip. */
  body?: string | null;
  timeout?: number;
  redirection?: number;
};

/**
 * PHP compiled to WebAssembly has no sockets, so `curl` and `file_get_contents`
 * cannot reach the network. This bridges PHP's HTTP layer out to Bun's `fetch`:
 * the mu-plugin shells out to `bun-fetch <base64>`, which never becomes a real
 * process — bun-php routes the spawn here instead.
 *
 * Payloads are base64 in both directions so binary bodies (plugin and theme
 * ZIPs) and arbitrary header values survive without any shell quoting.
 */
export function createFetchBridge(options: { log?: boolean } = {}): SpawnHandler {
  return (command: string) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    child.stdout = stdout;
    child.stderr = stderr;
    child.stdin = { write() {}, end() {} };

    const finish = (payload: unknown, code: number) => {
      // Deferred: PHP attaches its listeners after this function returns the
      // child, so emitting synchronously — as the refusal path would — means
      // emitting into the void and parking the interpreter forever.
      queueMicrotask(() => {
        stdout.emit("data", Buffer.from(Buffer.from(JSON.stringify(payload)).toString("base64")));
        // An unanswered spawn hangs the wasm bridge, so always emit both.
        child.emit("exit", code);
        child.emit("close", code);
      });
    };

    void (async () => {
      try {
        const trimmed = command.trim();
        if (!trimmed.startsWith(BRIDGE_COMMAND)) {
          // Not ours. Answer anyway — an unanswered spawn hangs the interpreter.
          throw new Error(`bun-php spawn refused: ${trimmed.slice(0, 60)}`);
        }
        const encoded = trimmed.slice(BRIDGE_COMMAND.length).trim();
        const request = JSON.parse(
          Buffer.from(encoded, "base64").toString("utf8"),
        ) as BridgeRequest;

        const method = (request.method ?? "GET").toUpperCase();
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
        finish(
          {
            status: response.status,
            statusText: response.statusText || "OK",
            headers: Object.fromEntries(response.headers),
            body: bytes.toString("base64"),
          },
          0,
        );
      } catch (error) {
        if (options.log) console.error(`  fetch bridge failed: ${error}`);
        finish({ error: String(error) }, 1);
      }
    })();

    return child as unknown as ReturnType<SpawnHandler>;
  };
}
