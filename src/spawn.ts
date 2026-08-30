import { EventEmitter } from "node:events";
import type { SpawnHandler } from "@php-wasm/universal";

export type BridgeRoute = (payload: never) => Promise<unknown>;

/**
 * wasm PHP has no sockets, so `proc_open` is its only way out: bun-php routes
 * spawned commands here instead of running a real process, turning
 * `shell_exec('bun-fetch <base64>')` into a function call. Payloads are base64
 * JSON in both directions so nothing has to survive shell quoting.
 */
export function createSpawnRouter(routes: Record<string, BridgeRoute>): SpawnHandler {
  return (command: string) => {
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    const stdout = new EventEmitter();
    child.stdout = stdout;
    child.stderr = new EventEmitter();
    child.stdin = { write() {}, end() {} };

    const finish = (payload: unknown, code: number) => {
      // Deferred: PHP attaches its listeners after this function returns the
      // child, so emitting synchronously means emitting into the void — and an
      // unanswered spawn parks the interpreter permanently.
      queueMicrotask(() => {
        stdout.emit("data", Buffer.from(Buffer.from(JSON.stringify(payload)).toString("base64")));
        child.emit("exit", code);
        child.emit("close", code);
      });
    };

    void (async () => {
      try {
        const trimmed = command.trim();
        const name = trimmed.split(/\s+/, 1)[0] ?? "";
        const route = routes[name];
        if (!route) {
          // Answered, not ignored: silence would hang PHP forever.
          throw new Error(`spawn refused, no such bridge: ${trimmed.slice(0, 60)}`);
        }
        const encoded = trimmed.slice(name.length).trim();
        const payload = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
        finish(await route(payload as never), 0);
      } catch (error) {
        finish({ error: String(error) }, 1);
      }
    })();

    return child as unknown as ReturnType<SpawnHandler>;
  };
}
