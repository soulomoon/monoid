// The core in a browser's worker (web/src/core/worker.ts): the Host over the worker's own fetch, WebSocket, IndexedDB,
// SQLite, crypto and clocks. The device's small values (logins, the device key, preferences) stay where the Rust core's
// wasm host kept them — IndexedDB `stillfail-core`, its `values` by key — so a browser moving from the Rust core keeps its logins. Each signed-in account's database is SQLite's
// official WASM build on OPFS (its `opfs-sahpool` VFS: synchronous access handles, which only one worker holds at a
// time — the tab whose worker holds them runs the core, worker.ts); what the former IndexedDB `records` kept is read
// once into them (db/import.ts) and left there. Its iroh is client/iroh-wasm (relay only), loaded while the core
// starts from its database.
import { Effect, Queue, type Scope } from "effect";
import { Core } from "../core.ts";
import { HostError } from "../error.ts";
import type { BindOptions, Iroh } from "../iroh.ts";
import { type BoundEndpoint, wrapIroh } from "../iroh-bindings.ts";
import { SOCKET_PING, SOCKET_PING_MS, type DbRange, type DuplexSocket, type Host, type HttpRequest, type HttpResponse, type Pull, type Sql, type SqlMeterTable, type SqlTurnTop, type StreamResponse, type SqlError } from "../host.ts";
import { type WasmSqlite, type WasmSql, openWasmDb, memoryWasmDb, WEB_METER, setWebSqlStrict, webSqlError } from "./wasm-sql.ts";
export { type WasmSqlite, type WasmCapi, type WasmDb, type WasmStmt, WasmSql, WEB_METER, setWebSqlStrict, wasmCapiOf } from "./wasm-sql.ts";
import { t } from "../i18n.ts";
import type { ClientId, CoreMessage } from "../protocol.ts";
import { service } from "../trace.ts";
import { setOwnBuild, setOwnBuiltAt } from "../station/oldest.ts";
import { WebStorage } from "./web-idb.ts";
import { collate } from "./collate.ts";
import { makeDuplexInbox } from "./duplex-inbox.ts";
import { pictureRelay, relayedPicture } from "../picture-relay.ts";

/// Shared values frozen where they are shared (util.ts `checkShared`): the web's development build turns it on.
export { checkShared } from "../util.ts";

/// What client/iroh-wasm's module gives (web/src/core/iroh-pkg).
export type IrohModule = { bind(options: { secretKey: Uint8Array; relayUrls: string[]; relayEntries?: { entry: string; relay: string }[]; relayAllowlist?: string[]; relayToken?: string; backupKeepAliveMs?: number; backupIdleMs?: number }): Promise<unknown> };

const failed = (e: unknown) => new HostError(e instanceof Error ? e.message : e instanceof DOMException ? e.message : String(e));

export class WebHost implements Host {
  readonly #emit: (client: ClientId, message: unknown) => void;
  readonly #testChannel: boolean;
  readonly #storage = new WebStorage(t);
  readonly #sqlite: () => Promise<WasmSqlite>;
  #loaded: WasmSqlite | null = null;
  #loading: Promise<WasmSqlite> | null = null;
  readonly #open = new Map<string, WasmSql>();
  readonly report?: (error: Error) => void;

  constructor(emit: (client: ClientId, message: unknown) => void, testChannel: boolean, sqlite: () => Promise<WasmSqlite>, report?: (error: Error) => void) {
    this.#emit = emit;
    this.#testChannel = testChannel;
    this.#sqlite = sqlite;
    if (report) this.report = report;
  }

  collate(names: readonly string[]): number[] {
    return collate(names);
  }

  cloudOrigin(): string {
    return (globalThis as { location?: { origin?: string } }).location?.origin ?? "";
  }
  /// Slack's pictures through still.fail cloud: the page may not read them from Slack.
  pictureVia(url: string): string {
    return relayedPicture(url) ? pictureRelay(this.cloudOrigin(), url) : url;
  }
  beta(): boolean {
    return false;
  }
  testChannel(): boolean {
    return this.#testChannel;
  }

  fetch(request: HttpRequest): Effect.Effect<HttpResponse, HostError> {
    return Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(request.url, { method: request.method, headers: request.headers, body: (request.body ?? undefined) as BodyInit | undefined, signal });
        return { status: response.status, headers: [...response.headers.entries()], body: new Uint8Array(await response.arrayBuffer()) };
      },
      catch: failed,
    });
  }

  fetchStream(request: HttpRequest): Effect.Effect<StreamResponse, HostError, Scope.Scope> {
    return Effect.gen(function* () {
      const abort = new AbortController();
      // An event stream the core lets go of does not stay open.
      yield* Effect.addFinalizer(() => Effect.sync(() => abort.abort()));
      const response = yield* Effect.tryPromise({
        try: () => fetch(request.url, { method: request.method, headers: request.headers, body: (request.body ?? undefined) as BodyInit | undefined, signal: abort.signal }),
        catch: failed,
      });
      const reader = response.body?.getReader();
      const body: Pull<Uint8Array> = {
        take: reader
          ? Effect.tryPromise({
              try: async () => {
                const { done: end, value } = await reader.read();
                return end ? null : value;
              },
              catch: failed,
            })
          : Effect.succeed(null),
      };
      return { status: response.status, headers: [...response.headers.entries()], body };
    });
  }

  websocket(url: string, protocols: string[]): Effect.Effect<Pull<string>, HostError, Scope.Scope> {
    return Effect.gen(function* () {
      const frames = yield* Queue.unbounded<string | null | HostError>();
      const socket = yield* Effect.acquireRelease(
        Effect.callback<WebSocket, HostError>((resume) => {
          const socket = new WebSocket(url, protocols);
          let open = false;
          socket.onopen = () => {
            open = true;
            resume(Effect.succeed(socket));
          };
          socket.onmessage = (event) => {
            if (typeof event.data === "string") Queue.offerUnsafe(frames, event.data);
          };
          // Before it opened, a close is a refusal; after, the end of the frames.
          socket.onclose = (event) => {
            if (!open) resume(Effect.fail(new HostError(`websocket refused (${event.code})`)));
            else Queue.offerUnsafe(frames, null);
          };
          return Effect.sync(() => socket.close());
        }),
        (socket) =>
          Effect.sync(() => {
            socket.onopen = socket.onmessage = socket.onclose = null;
            socket.close();
          }),
      );
      // `ping` every SOCKET_PING_MS while it is open.
      yield* Effect.forkScoped(
        Effect.forever(Effect.sleep(SOCKET_PING_MS).pipe(Effect.andThen(Effect.sync(() => socket.readyState === WebSocket.OPEN && socket.send(SOCKET_PING))))),
      );
      return { take: Effect.flatMap(Queue.take(frames), (v) => (v instanceof HostError ? Effect.fail(v) : Effect.succeed(v))) };
    });
  }

  websocketDuplex(url: string, protocols: string[]): Effect.Effect<DuplexSocket, HostError, Scope.Scope> {
    return Effect.gen(function* () {
      const inbox = yield* makeDuplexInbox;
      const encoder = new TextEncoder();
      const socket = yield* Effect.acquireRelease(
        Effect.callback<WebSocket, HostError>((resume) => {
          const socket = new WebSocket(url, protocols);
          const close = () => socket.close();
          socket.binaryType = "arraybuffer";
          let open = false;
          socket.onopen = () => {
            open = true;
            resume(Effect.succeed(socket));
          };
          socket.onmessage = (event) => {
            const frame = event.data;
            if (typeof frame === "string") inbox.push(frame, encoder.encode(frame).byteLength, close);
            else if (frame instanceof ArrayBuffer) inbox.push(new Uint8Array(frame), frame.byteLength, close);
          };
          socket.onclose = (event) => {
            if (!open) resume(Effect.fail(new HostError(`websocket refused (${event.code})`)));
            else inbox.end();
          };
          return Effect.sync(() => socket.close());
        }),
        (socket) =>
          Effect.sync(() => {
            socket.onopen = socket.onmessage = socket.onclose = null;
              socket.close();
              inbox.end();
          }),
        { interruptible: true },
      );
      return {
        take: inbox.take,
        send: (frame) =>
          Effect.try({
            try: () => {
              if (socket.readyState !== WebSocket.OPEN) throw new Error("websocket not open");
              if (typeof frame === "string") socket.send(frame);
              else if (frame.buffer instanceof ArrayBuffer) socket.send(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength));
              else socket.send(new Uint8Array(frame));
            },
            catch: failed,
          }),
      };
    });
  }

  resetConnections(): void {}

  storageGet(key: string): Effect.Effect<Uint8Array | null, HostError> {
    return Effect.tryPromise({ try: async () => (await this.#storage.get(key)) ?? null, catch: failed });
  }

  storageGetVerified(key: string, sha256: string): Effect.Effect<{ bytes: Uint8Array; verified: boolean } | "damaged" | null, HostError> {
    return Effect.flatMap(
      this.storageGet(key),
      (bytes): Effect.Effect<{ bytes: Uint8Array; verified: boolean } | "damaged" | null, HostError> => {
        if (bytes === null) return Effect.succeed(null);
        const subtle = globalThis.crypto?.subtle;
        if (!subtle || typeof subtle.digest !== "function") return Effect.succeed({ bytes, verified: false });
        return Effect.tryPromise({
          try: async (): Promise<{ bytes: Uint8Array; verified: boolean } | "damaged"> => {
            try {
              const input =
                bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer
                  ? bytes
                  : bytes.slice();
              const digest = new Uint8Array(await subtle.digest("SHA-256", input as Uint8Array<ArrayBuffer>));
              let actual = "";
              for (let i = 0; i < digest.length; i++) actual += digest[i]!.toString(16).padStart(2, "0");
              return actual === sha256 ? { bytes, verified: true } : "damaged";
            } catch {
              return { bytes, verified: false };
            }
          },
          catch: failed,
        });
      },
    );
  }

  storageSet(key: string, value: Uint8Array): Effect.Effect<void, HostError> {
    return Effect.tryPromise({ try: () => this.#storage.set(key, value), catch: failed });
  }

  storageDelete(key: string): Effect.Effect<void, HostError> {
    return Effect.tryPromise({ try: () => this.#storage.delete(key), catch: failed });
  }

  /// The former records store, read once (db/import.ts).
  legacyRead(range: DbRange): Effect.Effect<[string, Uint8Array][], HostError> {
    return Effect.tryPromise({ try: () => this.#storage.legacyRead(range), catch: failed });
  }

  /// An account's database: `/<name>.sqlite3` in the pool of OPFS files (room made for it and its journal).
  /// The worker sees no page message while SQLite runs: a budget that gives way runs to its time (host-of.ts
  /// `sqlYields`).
  readonly sqlYields = false;

  sqlMeter(take = false): SqlMeterTable {
    return WEB_METER.table(take);
  }

  sqlTotal(): { calls: number; us: number } {
    return { calls: WEB_METER.totalCalls, us: WEB_METER.totalUs };
  }

  sqlTurn(ms: number): SqlTurnTop {
    return WEB_METER.turn(performance.now() - ms);
  }

  sqlStrict(steps: number): void {
    setWebSqlStrict(steps);
  }

  openDb(name: string): Effect.Effect<Sql, HostError | SqlError> {
    return Effect.tryPromise({
      try: async () => {
        const sql = await openWasmDb(await this.#load(), name);
        this.#open.get(name)?.close();
        this.#open.set(name, sql);
        return sql as Sql;
      },
      catch: (e) => webSqlError(e),
    });
  }

  /// SQLite's module, loaded once.
  #load(): Promise<WasmSqlite> {
    this.#loading ??= this.#sqlite().then((sqlite) => (this.#loaded = sqlite));
    return this.#loading;
  }

  memoryDb(): Sql | undefined {
    return this.#loaded ? memoryWasmDb(this.#loaded) : undefined;
  }

  deleteDb(name: string): Effect.Effect<void, HostError> {
    return Effect.tryPromise({
      try: async () => {
        this.#open.get(name)?.close();
        this.#open.delete(name);
        const sqlite = await this.#load();
        for (const end of ["", "-journal", "-wal"]) sqlite.unlink(`/${name}.sqlite3${end}`);
      },
      catch: failed,
    });
  }

  nowMs(): number {
    return Date.now();
  }
  /// Sub-millisecond and never set back, unlike Date.now().
  monotonicMs(): number {
    return performance.now();
  }
  utcOffsetMin(atMs: number): number {
    return -new Date(atMs).getTimezoneOffset();
  }
  randomBytes(buf: Uint8Array): void {
    // getRandomValues fills at most 64 KiB per call.
    for (let at = 0; at < buf.length; at += 65536) crypto.getRandomValues(buf.subarray(at, Math.min(at + 65536, buf.length)) as Uint8Array<ArrayBuffer>);
  }

  emit(client: ClientId, message: CoreMessage): void {
    // An error crosses as its JSON (`{code, message, status?}`): a structured clone of it would lose its code.
    this.#emit(client, "error" in message ? { id: message.id, error: message.error.toJSON() } : message);
  }
}

/// client/iroh-wasm as the core's iroh: loaded (`load`) the first time the mesh binds.
export function webIroh(load: () => Promise<IrohModule>): Iroh {
  return wrapIroh(
    async (o: BindOptions) =>
      (await load()).bind({
        secretKey: o.secretKey,
        relayUrls: o.relayUrls,
        ...(o.relayEntries ? { relayEntries: o.relayEntries } : {}),
        ...(o.relayAllowlist !== undefined ? { relayAllowlist: o.relayAllowlist } : {}),
        ...(o.relayToken ? { relayToken: o.relayToken } : {}),
        ...(o.backupKeepAliveMs !== undefined ? { backupKeepAliveMs: o.backupKeepAliveMs } : {}),
        ...(o.backupIdleMs !== undefined ? { backupIdleMs: o.backupIdleMs } : {}),
      }) as Promise<BoundEndpoint>,
    (b) => b,
    { relayControls: true },
  );
}

/// A core in this worker: one client per port.
/// `bytes`: those a page handed over beside a message (still.fail's app on the web, web/src/mbui/core.ts), as a native
/// host's bridge hands them (bridge.ts).
export type WebCore = { connect(): number; disconnect(client: number): void; receive(client: number, message: unknown, bytes?: Uint8Array): void };

/// A core in this worker (as the Rust core's wasm `start` was): `emit(client, message)` gets what it says to each client;
/// `testChannel` the page is the test channel's. A bug that ends a fiber ends it as a panic ended the Rust core's:
/// `onFatal` is told, with the error itself (its stack is the only clue where), and the worker tells the pages and closes;
/// a database found damaged on the way is marked first, to be made again by the core that follows (data.ts).
/// `onReport`: errors the core goes on after, for error tracking. `build`: the web's own build (`0.1.<n>`, its
/// `__BUILD__`), said to the stations with every request from the first (station/oldest.ts): the app tells the core
/// what its device is on every platform but the browser (apps/mbui/src/sfcore/signin.mbt `tell_device`), so a web
/// page's core said no build at all, and a station could not tell it from a core from before builds were said (the
/// stable web refused by every station that held those to its floor, 2026-11-10, #5281).
export function startWeb(emit: (client: ClientId, message: unknown) => void, testChannel: boolean, loadIroh: () => Promise<IrohModule>, onFatal: (reason: string, error: unknown) => void, loadSqlite: () => Promise<WasmSqlite>, onReport?: (error: Error) => void, build = "", builtAt = 0): Promise<WebCore> {
  service.name = "stillfail-web";
  service.os = "browser";
  if (build !== "") {
    setOwnBuild(build);
    // (its traces' `service.version` from the first: the browser's app says no `client.device`)
    service.version = build;
  }
  if (builtAt > 0) setOwnBuiltAt(builtAt);
  const host = new WebHost(emit, testChannel, loadSqlite, onReport);
  return Core.create(host, { iroh: webIroh(loadIroh) }).then((core) => {
    core.inner.runner.onDefect = (error) => void core.inner.data.damageKept().then(() => onFatal(t("core-misc.host.crashed", { reason: error instanceof Error ? error.message : String(error) }), error));
    core.keepTime();
    return {
      connect: (): number => core.connect({ authHandshake: true, requireCallAuth: true }),
      disconnect: (client: number): void => core.disconnect(client),
      receive: (client: number, message: unknown, bytes?: Uint8Array): void => core.receiveRaw(client, message, bytes),
    };
  });
}
