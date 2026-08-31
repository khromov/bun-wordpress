import { EventEmitter } from "node:events";
import type { Socket } from "bun";
import type { PhpLoader } from "bun-php";
import { LOG_NET } from "./paths";

const CONNECTING = 0;
const OPEN = 1;
const CLOSING = 2;
const CLOSED = 3;

/**
 * Stands in for the WebSocket that Emscripten's socket layer expects, but
 * speaks raw TCP through Bun.connect(), so PHP's own curl, streams and mysqlnd
 * run unchanged on top.
 */
export class TcpSocket extends EventEmitter {
  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;
  readyState = CONNECTING;
  binaryType = "arraybuffer";

  readonly host: string;
  readonly port: number;
  #socket?: Socket;
  #pending: Uint8Array[] = [];
  #closeRequested = false;
  #done = false;
  #sent = 0;
  #received = 0;
  readonly #started = performance.now();

  constructor(readonly url: string) {
    super();
    const [, host, port] = /^wss?:\/\/([^:/]+):(\d+)/.exec(url) ?? [];
    if (!host || !port) throw new Error(`Not a host:port socket URL: ${url}`);
    this.host = host;
    this.port = Number(port);
    Bun.connect({
      hostname: host,
      port: this.port,
      socket: {
        open: (socket) => this.#open(socket),
        data: (_socket, data) => {
          this.#received += data.byteLength;
          this.emit("message", data, true);
        },
        drain: () => this.#flush(),
        end: () => this.#finish(),
        close: () => this.#finish(),
        error: (_socket, error) => this.#fail(error),
        connectError: (_socket, error) => this.#fail(error),
      },
    }).catch((error: unknown) => this.#fail(error));
  }

  addEventListener(event: string, listener: (...args: unknown[]) => void): void {
    this.on(event, listener);
  }

  removeEventListener(event: string, listener: (...args: unknown[]) => void): void {
    this.off(event, listener);
  }

  send(data: ArrayBuffer | ArrayBufferView): void {
    this.#pending.push(
      ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data),
    );
    this.#flush();
  }

  close(): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSING;
    if (this.#socket) this.#socket.end();
    else this.#closeRequested = true;
  }

  /** SO_KEEPALIVE and TCP_NODELAY are all the glue forwards; neither matters on loopback. */
  setSocketOpt(): void {}

  #open(socket: Socket): void {
    this.#socket = socket;
    if (this.#closeRequested) {
      socket.end();
      return;
    }
    this.readyState = OPEN;
    this.#log("open");
    this.emit("open");
    this.#flush();
  }

  #flush(): void {
    const socket = this.#socket;
    if (!socket || this.readyState !== OPEN) return;
    while (this.#pending.length > 0) {
      const chunk = this.#pending[0]!;
      const written = socket.write(chunk);
      if (written < 0) return;
      this.#sent += written;
      if (written < chunk.byteLength) {
        // Backpressure: keep the rest for the drain callback.
        this.#pending[0] = chunk.subarray(written);
        return;
      }
      this.#pending.shift();
    }
  }

  /**
   * Deferred a microtask: the glue attaches its listeners right after
   * construction, and a refused loopback connect can report before that.
   */
  #fail(error: unknown): void {
    if (this.#done) return;
    this.#done = true;
    queueMicrotask(() => {
      this.readyState = CLOSED;
      this.#log(`error ${error instanceof Error ? error.message : String(error)}`);
      if (this.listenerCount("error") > 0) this.emit("error", error);
      this.emit("close");
    });
  }

  #finish(): void {
    if (this.#done) return;
    this.#done = true;
    queueMicrotask(() => {
      this.readyState = CLOSED;
      this.#log("close");
      this.emit("close");
    });
  }

  #log(event: string): void {
    if (!LOG_NET) return;
    const ms = (performance.now() - this.#started).toFixed(0);
    console.log(`  net ${event} ${this.host}:${this.port} (sent ${this.#sent} B, received ${this.#received} B, ${ms} ms)`);
  }
}

/**
 * bun-php passes no Emscripten options of its own, so the build module's
 * init() is wrapped to hand the socket layer this class instead of `ws`.
 */
export function socketLoader(): PhpLoader {
  return async () => {
    const { getPHPLoaderModule } = await import("@php-wasm/node-8-5");
    const build = await getPHPLoaderModule();
    return {
      ...build,
      init: (runtime, options) =>
        build.init(runtime, {
          ...options,
          websocket: { ...options.websocket, decorator: () => TcpSocket },
        }),
    };
  };
}

export function tcpReachable(hostname: string, port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      resolve(ok);
    };
    Bun.connect({
      hostname,
      port,
      socket: {
        open: (socket) => {
          socket.end();
          done(true);
        },
        data() {},
        error: () => done(false),
        connectError: () => done(false),
      },
    }).catch(() => done(false));
  });
}
