// Production web-worker bridge that runs compiled `pion/client-core` wasm32 inside `worker.ts`'s
// Web Lock + BroadcastChannel multi-tab leader/follower protocol.
// Zero imports from `client/core-ts/`: all SQLite, IndexedDB, collation, and network IO stay in `web/src/core/`.
import { pionCrypto } from "./pion-crypto.ts";
import { FocusWindowMux } from "./pion-focus-mux.ts";
import { loadAsyncPionCore, type PionMemory } from "./pion-host.ts";
import type { LoadIroh } from "./pion-iroh.ts";
import { pionShell } from "./pion-shell.ts";
import { WorkerSubMux } from "./pion-sub-mux.ts";
import { pionSqliteOwner } from "./pion-sqlite.ts";
import { pionZstd } from "./pion-zstd.ts";
import { WEB_METER } from "./wasm-sql.ts";
import { WebStorage } from "./web-idb.ts";

export type PickedFileEntry = readonly [number, Blob];

export interface PionWebCore {
  connect(): number;
  disconnect(client: number): void;
  receive(client: number, message: unknown, bytes?: Uint8Array, pickedFiles?: ReadonlyArray<PickedFileEntry>): void;
  stop(): Promise<void>;
}

export type PionCoreUrls = {
  wasmUrl: string;
  rtUrl: string;
};

export type StartPionWebOptions = {
  emit: (client: number, message: unknown) => void;
  testChannel: boolean;
  loadIroh?: LoadIroh | undefined;
  onFatal: (reason: string, error: unknown) => void;
  onReport?: ((error: Error) => void) | undefined;
  origin?: string | undefined;
  dir?: string | undefined;
  build?: string | undefined;
  builtAt?: number | undefined;
  userAgent?: string | undefined;
  locale?: string | undefined;
  urls: PionCoreUrls;
};

const PICKED_HASH_MAX = 64 * 1024 * 1024;

const IDB_MESSAGES: Record<string, string> = {
  "core-misc.host.idb.failed": "IndexedDB read failed",
  "core-misc.host.idb.missing": "IndexedDB is unavailable",
  "core-misc.host.idb.unopened": "IndexedDB could not be opened",
  "core-misc.host.idb.unwritten": "IndexedDB write failed",
};

const decode = new TextDecoder("utf-8", { fatal: true });

export async function startPionWeb(options: StartPionWebOptions): Promise<PionWebCore> {
  const { emit, testChannel, loadIroh, onFatal, onReport, urls } = options;
  const dir = options.dir ?? "stillfail-core";
  const origin = options.origin ?? (typeof self !== "undefined" && self.location?.origin && self.location.origin !== "null" ? self.location.origin : "");

  const [module, rtMod] = await Promise.all([
    WebAssembly.compileStreaming(fetch(urls.wasmUrl)),
    import(/* @vite-ignore */ urls.rtUrl) as Promise<{ createPionRuntime: Parameters<typeof loadAsyncPionCore>[1] }>,
  ]);

  const storage = new WebStorage(key => IDB_MESSAGES[key] ?? key);
  const meter = WEB_METER;
  const owner = pionSqliteOwner(dir);

  let nextClient = 0;
  let nextPickedId = 0;
  const connected = new Set<number>();
  const subMux = new WorkerSubMux();
  const focusMux = new FocusWindowMux();
  const pickedBlobs = new Map<number, { client: number; localId: number; blob: Blob; composerOwned: boolean }>();
  const clientPicked = new Map<number, Map<number, number>>();
  let lastAuth: unknown = null;
  let closed = false;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;
  let shellShutdown: (() => void) | undefined;
  let core: Awaited<ReturnType<typeof loadAsyncPionCore>>;

  function clearWakeTimer() {
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
  }

  function scheduleWake(delayMs: bigint) {
    clearWakeTimer();
    if (closed || delayMs < 0n) return;
    const ms = Number(delayMs);
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      runWake();
    }, Number.isFinite(ms) && ms > 0 ? ms : 0);
  }

  // A core that threw out of Wasm is never entered again (pion-host.ts): its worker must let the Web Lock go.
  function failed(error: unknown) {
    if (closed) return;
    if (error instanceof WebAssembly.RuntimeError || core?.isTrapped()) fatal(error);
    else onReport?.(error instanceof Error ? error : new Error(String(error)));
  }
  // (a trap before the core is running is startPionWeb's own rejection, said once there)
  let running = false;
  let fatalSaid = false;
  function fatal(error: unknown) {
    if (closed || !running || fatalSaid) return;
    fatalSaid = true;
    clearWakeTimer();
    onFatal(String(error), error);
  }

  function runWake() {
    if (closed || !core) return;
    void core.onWake().then(scheduleWake, failed);
  }

  function releasePicked(workerId: number) {
    const entry = pickedBlobs.get(workerId);
    if (!entry) return;
    pickedBlobs.delete(workerId);
    const byClient = clientPicked.get(entry.client);
    if (byClient?.get(entry.localId) === workerId) byClient.delete(entry.localId);
  }

  function handleEmit(frame: unknown) {
    if (closed || typeof frame !== "object" || frame === null) return;
    const msg = frame as Record<string, unknown>;
    if ("auth" in msg && (msg.id === 0 || msg.id === undefined)) {
      lastAuth = frame;
      for (const client of connected) emit(client, frame);
      return;
    }
    if (typeof msg.id === "number") {
      const out = subMux.outbound(msg);
      if (!out) return;
      if (out.release) for (const pid of out.release) releasePicked(pid);
      if (connected.has(out.client)) emit(out.client, out.msg);
      return;
    }
    for (const client of connected) emit(client, frame);
  }

  core = await loadAsyncPionCore(module, rtMod.createPionRuntime, handleEmit, (view, mem: PionMemory, pendingStorage) => {
    const shell = pionShell(mem, dir, storage, name => owner.open(name), meter, runWake, pendingStorage, {
      ...(loadIroh ? { loadIroh } : {}),
      deleteDatabase: owner.deleteDatabase,
      crypto: pionCrypto,
      zstd: pionZstd,
    });
    shellShutdown = shell.shutdown;
    const directoryImports = owner.imports(mem, storage);
    let secureQueue: Uint8Array[] | undefined;
    let secureGen = 0;

    // Each of these is a call by id answered through the secure queue (core_runtime secure.pion `secure_call`,
    // `secure_drain_one`): picked-file reads/hashes/releases serve host-held browser Blobs asynchronously; the other
    // native-only operations are answered as refused (kind 2) and the core woken to take them, never thrown across
    // the Wasm stack. A call made while no queue is open is dropped, as `secure_close` drops the calls it had.
    const words = new TextEncoder();
    const pushSecure = (gen: number, id: bigint, kind: number, text: string, body?: Uint8Array) => {
      if (closed || !secureQueue || gen !== secureGen) return;
      const textBytes = words.encode(text);
      const bodyLen = body?.length ?? 0;
      const frame = new Uint8Array(13 + textBytes.length + bodyLen);
      const head = new DataView(frame.buffer);
      head.setBigInt64(0, id, true);
      frame[8] = kind;
      head.setUint32(9, textBytes.length, true);
      frame.set(textBytes, 13);
      if (body && bodyLen > 0) frame.set(body, 13 + textBytes.length);
      secureQueue.push(frame);
      queueMicrotask(runWake);
    };
    const unavailable = (name: string) => (id: bigint) => {
      pushSecure(secureGen, id, 2, `Unsupported web host operation: ${name}`);
    };

    return {
      ...shell.imports,
      ...directoryImports,
      pion_core_e2e_device_mode: () => 2,
      pion_core_former_file: () => 0,
      pion_core_secure_open(ptr: bigint, len: bigint) {
        if (secureQueue || decode.decode(view(ptr, len)) !== dir) return 0;
        secureGen++;
        secureQueue = [];
        return 1;
      },
      pion_core_secure_take(out: bigint) {
        return mem.answer(secureQueue?.shift(), out);
      },
      pion_core_secure_close() {
        secureGen++;
        secureQueue = undefined;
      },
      pion_core_secure_get: unavailable("pion_core_secure_get"),
      pion_core_secure_get_many: unavailable("pion_core_secure_get_many"),
      pion_core_secure_set: unavailable("pion_core_secure_set"),
      pion_core_secure_delete: unavailable("pion_core_secure_delete"),
      pion_core_secure_past: unavailable("pion_core_secure_past"),
      pion_core_secure_ask: unavailable("pion_core_secure_ask"),
      pion_core_kept_read: unavailable("pion_core_kept_read"),
      pion_core_kept_stage: unavailable("pion_core_kept_stage"),
      pion_core_listen_open: unavailable("pion_core_listen_open"),
      pion_core_listen_next: unavailable("pion_core_listen_next"),
      pion_core_listen_respond: unavailable("pion_core_listen_respond"),
      pion_core_listen_close: unavailable("pion_core_listen_close"),
      pion_core_picked_hash(id: bigint, file: number) {
        const gen = secureGen;
        const entry = pickedBlobs.get(file);
        if (!entry) {
          pushSecure(gen, id, 2, "picked.hash: not found");
          return;
        }
        if (entry.blob.size > PICKED_HASH_MAX || typeof crypto === "undefined" || !crypto.subtle) {
          pushSecure(gen, id, 0, "{}");
          return;
        }
        void entry.blob.arrayBuffer()
          .then(buf => crypto.subtle.digest("SHA-256", buf))
          .then(digest => {
            const out = new Uint8Array(digest);
            let hex = "";
            for (let i = 0; i < out.length; i++) hex += out[i]!.toString(16).padStart(2, "0");
            pushSecure(gen, id, 0, JSON.stringify({ sha256: hex }));
          }, () => pushSecure(gen, id, 2, "picked.hash: not readable"));
      },
      pion_core_picked_read(id: bigint, file: number, start: bigint, end: bigint) {
        const gen = secureGen;
        if (start < 0n || end < start) {
          pushSecure(gen, id, 2, "picked.read: start and end");
          return;
        }
        const s = Number(start);
        const e = Number(end);
        if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e)) {
          pushSecure(gen, id, 2, "picked.read: invalid range");
          return;
        }
        const entry = pickedBlobs.get(file);
        if (!entry) {
          pushSecure(gen, id, 2, "picked.read: not found");
          return;
        }
        if (s > entry.blob.size) {
          pushSecure(gen, id, 2, "picked.read: out of range");
          return;
        }
        void entry.blob.slice(s, e).arrayBuffer().then(
          buf => pushSecure(gen, id, 1, "{}", new Uint8Array(buf)),
          () => pushSecure(gen, id, 2, "picked.read: not readable"),
        );
      },
      pion_core_picked_release(id: bigint, file: number) {
        releasePicked(file);
        pushSecure(secureGen, id, 0, "{}");
      },
    };
  }, error => queueMicrotask(() => fatal(error)));

  owner.bind(() => core.stop(), () => shellShutdown?.());
  const held = await owner.startHeld();

  async function stop(): Promise<void> {
    if (closed) return;
    closed = true;
    clearWakeTimer();
    connected.clear();
    subMux.clear();
    focusMux.clear();
    pickedBlobs.clear();
    clientPicked.clear();
    try {
      await held.close();
    } finally {
      await storage.close().catch(() => {});
    }
  }

  try {
    const started = await core.start(dir, origin, testChannel);
    if (!started) throw new Error("Pion core failed to start");
    const deviceParams: Record<string, unknown> = { app: "web" };
    if (options.build) deviceParams.build = options.build;
    if (typeof options.builtAt === "number" && options.builtAt > 0) deviceParams.builtAt = options.builtAt;
    if (options.userAgent) deviceParams.userAgent = options.userAgent;
    if (options.locale) deviceParams.locale = options.locale;
    if (Object.keys(deviceParams).length > 1) {
      await core.send(JSON.stringify({ id: subMux.allocate(), call: "client.device", params: deviceParams }));
    }
    running = true;
    runWake();
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }

  function sendToCore(payload: unknown, bytes?: Uint8Array) {
    if (closed) return;
    void core.send(JSON.stringify(payload), bytes).then(() => runWake(), failed);
  }

  function registerPicked(client: number, composerOwned: boolean, pickedFiles?: ReadonlyArray<PickedFileEntry>): number[] {
    if (!pickedFiles || pickedFiles.length === 0) return [];
    let byClient = clientPicked.get(client);
    if (!byClient) {
      byClient = new Map();
      clientPicked.set(client, byClient);
    }
    const added: number[] = [];
    for (const entry of pickedFiles) {
      if (!Array.isArray(entry) || entry.length !== 2) continue;
      const [localId, blob] = entry;
      if (typeof localId !== "number" || !(blob instanceof Blob)) continue;
      const existing = byClient.get(localId);
      if (existing !== undefined && pickedBlobs.has(existing)) {
        const prev = pickedBlobs.get(existing)!;
        pickedBlobs.set(existing, { client, localId, blob, composerOwned: prev.composerOwned || composerOwned });
      } else {
        const workerId = ++nextPickedId;
        byClient.set(localId, workerId);
        pickedBlobs.set(workerId, { client, localId, blob, composerOwned });
        added.push(workerId);
      }
    }
    return added;
  }

  function rewritePickedHostFiles(client: number, msg: Record<string, unknown>, addedIds: number[]): { msg: Record<string, unknown>; composerPickedIds?: number[] } {
    const call = msg.call;
    const params = msg.params;
    if (typeof params !== "object" || params === null) return { msg };
    const byClient = clientPicked.get(client);

    if (call === "composer.add") {
      const files = (params as { files?: unknown }).files;
      if (!Array.isArray(files)) return { msg };
      let nextFiles: unknown[] | null = null;
      for (let i = 0; i < files.length; i++) {
        const file = files[i] as { blob?: { hostBytes?: unknown; hostFile?: unknown } } | null;
        const blob = file?.blob;
        if (!blob || blob.hostBytes !== undefined || typeof blob.hostFile !== "number") continue;
        const workerId = byClient?.get(blob.hostFile) ?? -1;
        nextFiles ??= files.slice();
        nextFiles[i] = { ...file, blob: { ...blob, hostFile: workerId } };
      }
      if (!nextFiles) return { msg, ...(addedIds.length > 0 ? { composerPickedIds: addedIds } : {}) };
      return {
        msg: { ...msg, params: { ...(params as Record<string, unknown>), files: nextFiles } },
        ...(addedIds.length > 0 ? { composerPickedIds: addedIds } : {}),
      };
    }

    if (call === "drive.upload.part" || call === "drive.upload.release") {
      const blob = (params as { blob?: { hostBytes?: unknown; hostFile?: unknown } }).blob;
      if (!blob || blob.hostBytes !== undefined || typeof blob.hostFile !== "number") return { msg };
      const workerId = byClient?.get(blob.hostFile) ?? -1;
      return {
        msg: { ...msg, params: { ...(params as Record<string, unknown>), blob: { ...blob, hostFile: workerId } } },
      };
    }

    return { msg };
  }

  return {
    connect(): number {
      const client = ++nextClient;
      connected.add(client);
      subMux.connect(client);
      if (lastAuth !== null) queueMicrotask(() => { if (!closed && connected.has(client)) emit(client, lastAuth) });
      return client;
    },
    disconnect(client: number): void {
      if (!connected.delete(client)) return;
      const byClient = clientPicked.get(client);
      if (byClient) {
        for (const workerId of byClient.values()) {
          const entry = pickedBlobs.get(workerId);
          if (entry && !entry.composerOwned) pickedBlobs.delete(workerId);
        }
        clientPicked.delete(client);
      }
      for (const unsub of subMux.disconnect(client)) sendToCore(unsub);
      for (const coreWin of focusMux.release(client)) {
        sendToCore({ id: subMux.allocate(), call: "client.focus", params: { window: coreWin, closed: true } });
      }
    },
    receive(client: number, message: unknown, bytes?: Uint8Array, pickedFiles?: ReadonlyArray<PickedFileEntry>): void {
      if (closed || !connected.has(client)) return;
      if (typeof message !== "object" || message === null) {
        sendToCore(message, bytes);
        return;
      }
      const rawMsg = message as Record<string, unknown>;
      const call = rawMsg.call;
      const addedIds = (call === "composer.add" || call === "drive.upload.part")
        ? registerPicked(client, call === "composer.add", pickedFiles)
        : [];
      const rewritten = rewritePickedHostFiles(client, rawMsg, addedIds);
      const msg = focusMux.rewrite(client, rewritten.msg);
      if (typeof msg.id !== "number") {
        sendToCore(msg, bytes);
        return;
      }
      const out = subMux.inbound(client, msg, rewritten.composerPickedIds);
      // (the message itself, last, carries the bytes; a replaced subscription let go of before it does not)
      out.forEach((payload, i) => sendToCore(payload, i === out.length - 1 ? bytes : undefined));
    },
    stop,
  };
}
