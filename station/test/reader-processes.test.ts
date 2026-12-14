// How the station starts, keeps, and lets go of its reader program's processes (`stillfail-pion`), all deterministic
// (no sleeps):
// - `MbProcess.live()` names the executable each runs;
// - `Readers`: an explicit `mbReader` always wins, the station's own looked for with no disk read on the main thread;
//   a program not here fails reads (naming it) and is found once it is; steady reads make no synchronous `node:fs`
//   call and keep their warm process when its file is replaced; a read waits for a busy process when another cannot
//   start;
// - `OwnReader`: first reads share one start, and closing it while it starts rejects them and starts nothing;
// - `Served`: a restart takes the binary resolved again, backs off on a failed resolve or a spawn that throws, and
//   starts nothing once closed;
// - `MeshLive` + `Served`: the station's own reader, an explicit one, or none for a test's reference;
// - a spawn or post that throws (RequestedBuilder, OutflowChatIndex, MinuteReader, MbBackfill, SessionsProgram) fails
//   what was asked, gives back the backfill permit, and makes no unhandled rejection or uncaught exception.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Effect, Fiber, Layer, Stream, SubscriptionRef } from "effect";
import { SessionsProgram } from "../src/agents/mb-program.ts";
import { StationKey } from "../src/cloud/key.ts";
import { Net } from "../src/jobs/load.ts";
import { MeshLive } from "../src/mesh/mesh.ts";
import type { Mesh } from "../src/mesh/native.ts";
import { SERVED_AGAIN_MS, SERVED_STEADY_MS, Served, type ServingProcess } from "../src/mesh/served.ts";
import { timeFiles } from "../src/ops/file-waits.ts";
import { StationParts } from "../src/parts.ts";
import { ArchiveMarkBuilder } from "../src/read/archive-mark-builder.ts";
import { OutflowChatIndex } from "../src/read/chat-index-builder.ts";
import { MbBackfill, MbProcess, resetReaderSelectionStateForTest } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import {
  AdminApi,
  ControlPlane,
  Events,
  Key,
  MeshNative,
  MeshSide,
  Own,
  Parts,
  Paths,
  Peers,
  Previous,
  RigSide,
  ScreenRegistry,
  StationConfig,
  Store,
  Up,
} from "../src/services.ts";
import { OwnReader } from "../src/sessions/live.ts";
import { giveBackfill, takeBackfill } from "../src/store/backfill.ts";
import { Store as DbStore } from "../src/store/store.ts";
import { MinuteReader } from "../src/usage/minute-reader.ts";
import { memoryMesh } from "./memory-mesh.ts";
import { pinnedPion } from "./pion-pinned.ts";

const nextTick = () => new Promise<void>((r) => setImmediate(r));
const NOT_BUILT = /stillfail-pion\) is not built here/;

function makeStubReaderScript(dir: string, name: string, tag: string, opts: { serve?: boolean; holdFifo?: string } = {}): string {
  const script = join(dir, name);
  const body = `#!/usr/bin/env node
const readline = require("node:readline");
const fs = require("node:fs");
const serveIdx = process.argv.indexOf("--serve");
if (${opts.serve ? "true" : "false"} && serveIdx >= 0 && process.argv[serveIdx + 1]) {
  process.stdout.write(JSON.stringify({ listening: process.argv[serveIdx + 1] }) + "\\n");
  process.stdin.resume();
  return;
}
const rl = readline.createInterface({ input: process.stdin });
process.stdout.write(JSON.stringify({ ready: { loadedMs: 1, openedMs: 1 } }) + "\\n");
const answer = (ask) => process.stdout.write(JSON.stringify({ id: ask.id, text: JSON.stringify({ tag: ${JSON.stringify(tag)}, pid: process.pid, op: ask.op }) }) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const ask = JSON.parse(line);
  const hold = ${JSON.stringify(opts.holdFifo ?? null)};
  // (the first thread's read is answered only once the test writes to the FIFO: its process busy till then)
  if (hold !== null && ask.args && ask.args.thread === 1) {
    fs.createReadStream(hold).once("data", () => answer(ask));
    return;
  }
  answer(ask);
});
`;
  writeFileSync(script, body, "utf8");
  chmodSync(script, 0o755);
  return script;
}

async function withEnv(patch: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetReaderSelectionStateForTest();
  try {
    await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetReaderSelectionStateForTest();
  }
}

test("LiveProgram.binary exposes exact spawned executable path on MbProcess.live()", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-live-bin-"));
  const stub = makeStubReaderScript(dir, "stub-bin", "live-test");
  const proc = new MbProcess(stub, ["--data", dir]);
  try {
    await new Promise<void>((resolveReady, rejectReady) => {
      proc.once("message", () => resolveReady());
      proc.once("error", rejectReady);
      proc.once("exit", (code) => rejectReady(new Error(`unexpected exit ${code}`)));
    });
    const live = MbProcess.live().find((p) => p.binary === stub);
    assert.ok(live !== undefined, `expected MbProcess.live() to contain binary=${stub}`);
    assert.equal(live.binary, stub);
    assert.ok(live.pid > 0);
  } finally {
    await proc.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Readers: an explicit mbReader always wins, and the station's own is named with no disk read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-explicit-"));
  const explicitStub = makeStubReaderScript(dir, "explicit-pion", "explicit");
  const stationStub = makeStubReaderScript(dir, "station-pion", "station");
  try {
    await withEnv({ STILLFAIL_PION_READER: stationStub }, async () => {
      const files = timeFiles();
      try {
        const autoReaders = new Readers(dir, 1);
        assert.equal(autoReaders.mbReader, "auto");
        assert.equal(autoReaders.explicitMbReader, null);
        autoReaders.close();
        assert.equal(files.take().calls, 0, "naming the station's reader reads nothing of the disk");
      } finally {
        files.stop();
      }

      const readers = Object.assign(new Readers(dir, 1), { mbReader: explicitStub });
      try {
        assert.equal(readers.mbReader, explicitStub);
        assert.equal(readers.explicitMbReader, explicitStub);
        const raw = await readers.read("latestMessages", { thread: 1, limit: 1 }, "en");
        assert.equal(JSON.parse(raw).tag, "explicit");
        const live = MbProcess.live().find((p) => p.args.includes(dir));
        assert.equal(live?.binary, explicitStub);
      } finally {
        readers.close();
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Readers: no reader program here fails reads naming it, then one put there is found; steady reads make no sync fs call and keep their process when its file goes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-pool-"));
  try {
    // 1. Not here: reads fail at once (no uncaught throw), warm() does not throw; found once it is there.
    const later = join(dir, "later-pion");
    await withEnv({ STILLFAIL_PION_READER: later }, async () => {
      const readers = new Readers(dir, 1);
      try {
        await assert.rejects(readers.read("latestMessages", { thread: 1, limit: 1 }, "en"), NOT_BUILT);
        readers.warm();
        await assert.rejects(readers.read("latestMessages", { thread: 1, limit: 1 }, "en"), NOT_BUILT);
        makeStubReaderScript(dir, "later-pion", "later");
        const res = JSON.parse(await readers.read("latestMessages", { thread: 1, limit: 1 }, "en"));
        assert.equal(res.tag, "later");
      } finally {
        readers.close();
      }
    });

    // 2. Steady state: no synchronous node:fs on a read; the warm process kept while its file is replaced (an update).
    const swapStub = makeStubReaderScript(dir, "pion-swap-stub.cjs", "pion-swap");
    await withEnv({ STILLFAIL_PION_READER: swapStub }, async () => {
      const readers = new Readers(dir, 1);
      const files = timeFiles();
      try {
        const first = JSON.parse(await readers.read("latestMessages", { thread: 1, limit: 1 }, "en"));
        assert.equal(first.tag, "pion-swap");
        files.take();
        for (let i = 0; i < 10; i++) {
          const res = JSON.parse(await readers.read("latestMessages", { thread: i + 2, limit: 1 }, "en"));
          assert.equal(res.pid, first.pid, "steady-state reads must reuse the warm slot");
        }
        assert.equal(files.take().calls, 0, "steady-state pump must not call sync node:fs on every read");
        unlinkSync(swapStub);
        files.take();
        const duringSwap = JSON.parse(await readers.read("latestMessages", { thread: 99, limit: 1 }, "en"));
        assert.equal(duringSwap.pid, first.pid, "warm idle slot must survive its binary's replacement");
        assert.equal(files.take().calls, 0, "surviving a replacement stays stat-free");
      } finally {
        files.stop();
        readers.close();
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Readers: a read waits for a busy process when a second cannot start, and is answered by it", { skip: process.platform === "win32" ? "needs a FIFO (mkfifo)" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-busy-"));
  const fifo = join(dir, "hold");
  const { execFileSync } = await import("node:child_process");
  execFileSync("mkfifo", [fifo]);
  const stub = makeStubReaderScript(dir, "pion-hold", "pion-a", { holdFifo: fifo });
  try {
    await withEnv({ STILLFAIL_PION_READER: stub }, async () => {
      const readers = new Readers(dir, 2);
      try {
        const p1 = readers.read("latestMessages", { thread: 1, limit: 1 }, "en");
        // The station's reader gone: a second process for p2 cannot start while the first is busy with p1.
        process.env.STILLFAIL_PION_READER = join(dir, "gone");
        resetReaderSelectionStateForTest();
        const p2 = readers.read("latestMessages", { thread: 2, limit: 1 }, "en");
        let p2RejectedEarly = false;
        p2.catch(() => {
          p2RejectedEarly = true;
        });
        await nextTick();
        assert.equal(p2RejectedEarly, false, "queued waiter must not be rejected while a busy slot exists");
        // (blocks until the stub opened the FIFO for p1, then lets it answer)
        writeFileSync(fifo, "go");
        const [r1, r2] = await Promise.all([p1, p2]);
        assert.equal(JSON.parse(r1).tag, "pion-a");
        assert.equal(JSON.parse(r2).tag, "pion-a");
        assert.equal(JSON.parse(r1).pid, JSON.parse(r2).pid);
      } finally {
        readers.close();
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("OwnReader: first reads share one started process; closed while it starts, they reject and nothing starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-own-"));
  const stub = makeStubReaderScript(dir, "own-pion", "own-pion");
  try {
    await withEnv({ STILLFAIL_PION_READER: stub }, async () => {
      const before = new Set(MbProcess.live().map((p) => p.pid));
      const own = new OwnReader();
      try {
        const [r1, r2] = await Promise.all([
          own.tailRead("claude", { path: "/tmp/a.jsonl" }),
          own.tailRead("claude", { path: "/tmp/b.jsonl" }),
        ]);
        const a = r1 as unknown as { tag: string; pid: number };
        const b = r2 as unknown as { tag: string; pid: number };
        assert.equal(a.tag, "own-pion");
        assert.equal(b.tag, "own-pion");
        assert.equal(a.pid, b.pid, "two first reads share one process");
        assert.equal(MbProcess.live().filter((x) => !before.has(x.pid) && x.binary === stub && x.pid !== a.pid).length, 0);
      } finally {
        await own.close();
      }

      const own2 = new OwnReader();
      const before2 = new Set(MbProcess.live().map((p) => p.pid));
      const p = own2.tailRead("claude", { path: "/tmp/d.jsonl" });
      const closing = own2.close();
      await assert.rejects(p, /live view is closed/);
      await closing;
      await nextTick();
      assert.equal(MbProcess.live().filter((x) => !before2.has(x.pid) && x.binary === stub).length, 0, "nothing started for a closed view");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Served: restart async resolveBinary, resolve failure backoff, sync spawn throw (0 unhandledRejection), and close-during-resolve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-served-"));
  class FakeProc extends EventEmitter implements ServingProcess {
    readonly binary: string;
    terminated = false;
    constructor(binary: string) {
      super();
      this.binary = binary;
    }
    postMessage(_msg: unknown) {}
    terminate(): Promise<number> {
      this.terminated = true;
      return Promise.resolve(0);
    }
  }

  const spawned: FakeProc[] = [];
  let nowMs = 10_000;
  const timers: Array<{ ms: number; f: () => void }> = [];
  let resolveNext!: (bin: string) => void;
  let resolveDone = Promise.withResolvers<void>();
  let mode: "ok" | "defer" | "fail" = "ok";
  let throwOnNextSpawn = false;
  const nextBin = "/bin/pion-serve-updated";

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  const served = new Served(
    "/bin/pion-serve",
    dir,
    async () => ({ status: 200, headers: {}, body: Buffer.alloc(0) }),
    () => {},
    undefined,
    {
      spawn: (bin, args) => {
        if (throwOnNextSpawn) {
          throwOnNextSpawn = false;
          throw new Error("simulated sync spawn failure");
        }
        const p = new FakeProc(bin);
        spawned.push(p);
        const sockPath = args[args.indexOf("--serve") + 1]!;
        queueMicrotask(() => p.emit("message", { listening: sockPath }));
        return p;
      },
      now: () => nowMs,
      after: (ms, f) => {
        const item = { ms, f };
        timers.push(item);
        return () => {
          const idx = timers.indexOf(item);
          if (idx >= 0) timers.splice(idx, 1);
        };
      },
      resolveBinary: () => {
        if (mode === "ok") {
          const p = Promise.resolve(nextBin);
          void p.finally(() => resolveDone.resolve());
          return p;
        }
        if (mode === "fail") {
          const p = Promise.reject(new Error("resolve failed"));
          void p.catch(() => {}).finally(() => resolveDone.resolve());
          return p;
        }
        return new Promise<string>((res) => {
          resolveNext = (v) => {
            res(v);
            resolveDone.resolve();
          };
        });
      },
    },
  );

  try {
    const paths = await served.start();
    assert.equal(paths.length, 2);
    assert.equal(spawned.length, 2);
    assert.equal(spawned[0]!.binary, "/bin/pion-serve");

    // 1. A steady process's exit resolves the binary again: the restart runs the updated one.
    resolveDone = Promise.withResolvers<void>();
    nowMs += SERVED_STEADY_MS + 100;
    spawned[0]!.emit("exit", 1);
    await resolveDone.promise;
    await nextTick();
    assert.equal(spawned.length, 3);
    assert.equal(spawned[2]!.binary, nextBin);

    // 2. resolveBinary succeeds but the spawn throws synchronously -> 0 unhandledRejection + SERVED_AGAIN_MS backoff
    resolveDone = Promise.withResolvers<void>();
    throwOnNextSpawn = true;
    nowMs += SERVED_STEADY_MS + 100;
    const timersBeforeSyncThrow = timers.length;
    spawned[2]!.emit("exit", 1);
    await resolveDone.promise;
    await nextTick();
    assert.equal(unhandled.length, 0, "sync throw in Served restart must never cause unhandledRejection");
    assert.equal(timers.length, timersBeforeSyncThrow + 1, "sync spawn throw must schedule backoff retry");
    assert.equal(timers[timers.length - 1]!.ms, SERVED_AGAIN_MS);
    resolveDone = Promise.withResolvers<void>();
    timers.pop()!.f();
    await resolveDone.promise;
    await nextTick();
    assert.equal(spawned.length, 4);
    assert.equal(spawned[3]!.binary, nextBin);

    // 3. A failed resolve backs off SERVED_AGAIN_MS and starts nothing
    resolveDone = Promise.withResolvers<void>();
    mode = "fail";
    nowMs += SERVED_STEADY_MS + 100;
    const timersBefore = timers.length;
    spawned[1]!.emit("exit", 1);
    await resolveDone.promise;
    await nextTick();
    assert.equal(spawned.length, 4, "failed resolve must not spawn");
    assert.equal(timers.length, timersBefore + 1, "failed resolve must schedule backoff timer");
    assert.equal(timers[timers.length - 1]!.ms, SERVED_AGAIN_MS);

    // 4. Closed while resolveBinary is pending: nothing started after
    resolveDone = Promise.withResolvers<void>();
    mode = "defer";
    const retry = timers.pop()!;
    retry.f();
    await served.close();
    resolveNext("/bin/orphan-serve");
    await resolveDone.promise;
    await nextTick();
    assert.equal(spawned.length, 4, "close during resolveBinary must not spawn orphan");
    assert.equal(unhandled.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    await served.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MeshLive + Served: serves with the station's reader, an explicit mbReader, or not at all for a test's reference", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-mesh-served-"));
  const stationStub = makeStubReaderScript(dir, "station-serve", "station", { serve: true });
  const explicitStub = makeStubReaderScript(dir, "explicit-serve", "explicit", { serve: true });

  async function runMeshCase(readers: Readers, expectRouted: boolean): Promise<{ routedCalls: number; serveBinaries: string[] }> {
    const cloudDir = mkdtempSync(join(dir, "cloud-"));
    const mesh = memoryMesh();
    const store = DbStore.open(":memory:");
    const routed = Promise.withResolvers<void>();
    const accepting = Promise.withResolvers<void>();
    let routedCalls = 0;
    const cloud = {
      state: { workspace_name: "ws" },
      data: cloudDir,
      relays: () => [],
      memberships: () => [],
      fullMemberships: () => [],
      rigIn: () => null,
      peersCurrent: false,
      listen: () => () => {},
      toolCalls: null,
      removed: () => false,
    };
    const inputs = Layer.mergeAll(
      Layer.succeed(MeshSide)({ net: new Net(), peers: { route: null }, outside: null, forwarded: () => false, runtimes: () => [], device: null }),
      Layer.succeed(Previous)({ pid: null, gone: Promise.resolve(), exited: Promise.resolve(), mark: `{"pid":${process.pid}}\n` }),
      Layer.succeed(Own)({ paths: () => [] } as never),
      Layer.succeed(Peers)({ attach: () => {}, detach: () => {}, close: () => {} } as never),
      Layer.succeed(Parts)(new StationParts()),
      Layer.succeed(Paths)({ data: dir, app: dir }),
      Layer.succeed(StationConfig)({ raw: () => ({}), listen: () => () => {} } as never),
      Layer.succeed(ControlPlane)({
        state: cloud,
        changes: Stream.never,
        presence: Effect.never,
        spec: () => ({ name: "still.fail cloud", tools: false }),
        credential: () => undefined,
      } as never),
      Layer.succeed(Key)(new StationKey(Buffer.alloc(32))),
      Layer.succeed(MeshNative)({
        bind: async (options: Parameters<Mesh["bind"]>[0]) => {
          const endpoint = await mesh.bind(options);
          endpoint.online = () => new Promise<void>(() => {});
          endpoint.route = async (_alpn: Buffer, _paths: string[], _routes: string[]) => {
            routedCalls++;
            routed.resolve();
            return true;
          };
          const accept = endpoint.accept.bind(endpoint);
          endpoint.accept = () => {
            accepting.resolve();
            return accept();
          };
          return endpoint;
        },
      } as unknown as Mesh),
      Layer.succeed(Store)(store),
      Layer.succeed(AdminApi)({ readers, claimSay: () => Promise.resolve(null), saidElsewhere: () => {} } as never),
      Layer.succeed(Events)({ tell: () => {} } as never),
      Layer.succeed(Up)(Effect.runSync(SubscriptionRef.make(true))),
      Layer.succeed(ScreenRegistry)(null!),
      RigSide.layer,
    );
    const fiber = Effect.runFork(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(MeshLive.pipe(Layer.provide(inputs)));
          yield* Effect.never;
        }),
      ),
    );
    try {
      await accepting.promise;
      if (expectRouted) await routed.promise;
      const serveBinaries = MbProcess.live()
        .filter((p) => p.args.includes("--serve") && p.args.includes(readers.data))
        .map((p) => p.binary);
      return { routedCalls, serveBinaries };
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
      store.close();
      rmSync(cloudDir, { recursive: true, force: true });
    }
  }

  try {
    await withEnv({ STILLFAIL_PION_READER: stationStub }, async () => {
      // A: the station's own reader serves
      const readersA = new Readers(join(dir, "case-a"), 1);
      try {
        const meshA = await runMeshCase(readersA, true);
        assert.ok(meshA.routedCalls >= 1);
        assert.equal(meshA.serveBinaries.length, 2);
        assert.ok(meshA.serveBinaries.every((b) => b === stationStub), `expected the station's reader to serve, got ${meshA.serveBinaries}`);
      } finally {
        readersA.close();
      }

      // B: an explicit mbReader is passed through to Served
      const readersB = Object.assign(new Readers(join(dir, "case-b"), 1), { mbReader: explicitStub });
      try {
        const meshB = await runMeshCase(readersB, true);
        assert.ok(meshB.routedCalls >= 1);
        assert.equal(meshB.serveBinaries.length, 2);
        assert.ok(meshB.serveBinaries.every((b) => b === explicitStub), `expected explicit override passthrough, got ${meshB.serveBinaries}`);
      } finally {
        readersB.close();
      }

      // C: a test's reference (readers.mbReader === null): Served never spawned, route never called
      const readersC = new Readers(join(dir, "case-c"), 1, () => new EventEmitter() as never);
      try {
        assert.equal(readersC.mbReader, null);
        const meshC = await runMeshCase(readersC, false);
        assert.equal(meshC.routedCalls, 0);
        assert.equal(meshC.serveBinaries.length, 0);
      } finally {
        readersC.close();
      }
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a spawn or post that throws fails what was asked (RequestedBuilder, OutflowChatIndex, MinuteReader, MbBackfill, SessionsProgram), gives the backfill permit back, and throws nothing uncaught", { skip: pinnedPion() === undefined ? "no Pion reader given (native.ts run pion-reader)" : false }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "reader-spawn-throws-"));
  const dbPath = join(dir, "stillfail.db");
  const store = DbStore.open(dbPath);
  let unhandled = 0;
  let uncaught = 0;
  const onUnhandled = () => { unhandled++; };
  const onUncaught = () => { uncaught++; };
  process.on("unhandledRejection", onUnhandled);
  process.on("uncaughtException", onUncaught);

  const origPost = MbProcess.prototype.postMessage;
  try {
    await withEnv({ STILLFAIL_PION_READER: pinnedPion() }, async () => {
      // 1. RequestedBuilder (ArchiveMarkBuilder)
      MbProcess.prototype.postMessage = () => { throw new Error("boom-requested"); };
      const arch = new ArchiveMarkBuilder(dbPath);
      await assert.rejects(arch.readyIndex(), /boom-requested/);
      await arch.close();

      // 2. OutflowChatIndex: the first rejects, and the same instance serves the next once posting works
      MbProcess.prototype.postMessage = () => { throw new Error("boom-chatindex"); };
      const chatIdx = new OutflowChatIndex(dbPath);
      await assert.rejects(chatIdx.ready({ workspace: "ws-1", home: true }), /boom-chatindex/);
      MbProcess.prototype.postMessage = origPost;
      await chatIdx.ready({ workspace: "ws-1", home: true });
      await chatIdx.close();

      // 3. MinuteReader
      MbProcess.prototype.postMessage = () => { throw new Error("boom-minute"); };
      const minute = new MinuteReader(dbPath);
      await assert.rejects(minute.readyRemote(), /boom-minute/);
      await minute.close();

      // 4. MbBackfill started by its mode: gives the backfill permit back and ends 1 with no error listener
      MbProcess.prototype.postMessage = () => { throw new Error("boom-backfill"); };
      const bf = new MbBackfill(undefined, ["--builder", "session-counts", "--db", dbPath], store.backfillPriority, 20);
      const exited = new Promise<number>((res) => bf.once("exit", (code: number) => res(code)));
      bf.postMessage({});
      const prio = new Int32Array(store.backfillPriority);
      assert.equal(takeBackfill(prio, 999), false, "the permit is held by MbBackfill for what it was asked");
      assert.equal(await exited, 1);
      assert.equal(takeBackfill(prio, 999), true, "MbBackfill must give the backfill permit back when its post throws");
      giveBackfill(prio, 999);
      MbProcess.prototype.postMessage = origPost;

      // 5. MbBackfill with a missing binary and no error listener: no uncaught ENOENT
      const missingBf = new MbBackfill(join(dir, "nonexistent-binary"), ["--builder", "session-counts"], store.backfillPriority, 20);
      await new Promise<void>((res) => missingBf.once("exit", () => res()));

      // 6. SessionsProgram whose binary cannot start: its user told it ended, once
      const sessProg = SessionsProgram.of(dir, false, { binary: join(dir, "nonexistent-sessions") })!;
      let exitedCalls = 0;
      const exitedDone = new Promise<void>((res) => {
        sessProg.use({ actors: false, said: () => {}, exited: () => { exitedCalls++; res(); } });
      });
      sessProg.post({ op: "ping" });
      await exitedDone;
      await nextTick();
      assert.equal(exitedCalls, 1, "SessionsProgram must tell its user it ended strictly once");
    });
    await nextTick();
    assert.equal(unhandled, 0, "0 unhandledRejection on spawn throws");
    assert.equal(uncaught, 0, "0 uncaughtException on spawn throws");
  } finally {
    MbProcess.prototype.postMessage = origPost;
    process.off("unhandledRejection", onUnhandled);
    process.off("uncaughtException", onUncaught);
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
