// `stillfail cpu-profile [seconds]` (src/ops/cpu-profile.ts): deterministic tests (no wall-clock waits) covering
// argument bounds, real V8 inspector capture (0600, latest-only), single-flight concurrent rejection, guaranteed
// Session.disconnect() on success/error/station-stop, and EMFILE watcher resilience.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
  type FSWatcher,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import type { Profiler } from "node:inspector/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CPU_PROFILE_ALREADY_RUNNING,
  DEFAULT_CPU_PROFILE_SECONDS,
  MAX_CPU_PROFILE_SECONDS,
  MIN_CPU_PROFILE_SECONDS,
  type CpuProfileAnswer,
  type CpuProfileSession,
  answerCpuProfileRequests,
  cpuProfileCommand,
  parseCpuProfileSeconds,
} from "../src/ops/cpu-profile.ts";

const profiles = (dir: string) => readdirSync(dir).filter((n) => n.endsWith(".cpuprofile"));

/// Deterministic yield (no wall-clock timers) used by CLI tests while waiting for the station's answer file.
const yieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/// Deterministic fake clock that advances on every poll without reading wall time.
function makeClock(start = 1_796_200_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/// The station's answer file in `run`, once written atomically via rename.
const answered = (run: string, id: string | null = null) =>
  new Promise<CpuProfileAnswer>((resolve) => {
    const path = join(run, id !== null ? `cpu-profile.answer.${id}` : "cpu-profile.answer");
    const check = () => {
      if (!existsSync(path)) return;
      w.close();
      resolve(JSON.parse(readFileSync(path, "utf8")) as CpuProfileAnswer);
    };
    const w = watch(run, check);
    check();
  });

const stubProfile = (): Profiler.Profile => ({
  nodes: [{ id: 1, callFrame: { functionName: "(root)", scriptId: "0", url: "", lineNumber: -1, columnNumber: -1 } }],
  startTime: 1000,
  endTime: 2000,
  samples: [1, 1],
  timeDeltas: [500, 500],
});

test("parseCpuProfileSeconds validates defaults, bounds, flags, and rejects invalid arguments", () => {
  const valued = ["--data", "--app"];
  assert.equal(parseCpuProfileSeconds(["cpu-profile"], valued), DEFAULT_CPU_PROFILE_SECONDS);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "60"], valued), 60);
  assert.equal(parseCpuProfileSeconds(["--data", "/tmp/d", "cpu-profile", "15", "--json"], valued), 15);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "--app", "/app", "1"], valued), MIN_CPU_PROFILE_SECONDS);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "300"], valued), MAX_CPU_PROFILE_SECONDS);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "0"], valued), null);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "301"], valued), null);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "-5"], valued), null);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "12.5"], valued), null);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "abc"], valued), null);
  assert.equal(parseCpuProfileSeconds(["cpu-profile", "10", "20"], valued), null);
});

test("real V8 inspector session writes a valid 0600 .cpuprofile and keeps only the latest", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-"));
  const clock = makeClock();
  const seenMs: number[] = [];
  const stop = answerCpuProfileRequests(data, {
    now: clock.now,
    wait: async (ms) => {
      seenMs.push(ms);
      clock.advance(ms);
      // Do a tiny bit of synchronous JS work so V8 produces a real profile without waiting on wall clock.
      let acc = 0;
      for (let i = 0; i < 10_000; i++) acc += i;
      assert.ok(acc > 0);
      return true;
    },
  });
  try {
    const run = join(data, "run");
    const code1 = await cpuProfileCommand(data, 60, {
      now: clock.now,
      sleep: yieldTurn,
      waitMs: 120_000,
      requestId: "req-1",
    });
    assert.equal(code1, 0);
    assert.deepEqual(seenMs, [60_000]);
    const [first] = profiles(run);
    assert.ok(first, "a cpuprofile is written");
    const firstPath = join(run, first!);
    assert.equal(statSync(firstPath).mode & 0o777, 0o600);
    const parsed = JSON.parse(readFileSync(firstPath, "utf8")) as {
      nodes?: unknown[];
      startTime?: number;
      endTime?: number;
    };
    assert.ok(Array.isArray(parsed.nodes) && parsed.nodes.length > 0, "cpuprofile contains V8 call nodes");
    assert.equal(typeof parsed.startTime, "number");
    assert.equal(typeof parsed.endTime, "number");
    assert.ok(parsed.endTime! >= parsed.startTime!);

    // Second capture advances clock so filename differs and replaces the previous .cpuprofile.
    clock.advance(5_000);
    const code2 = await cpuProfileCommand(data, 15, {
      now: clock.now,
      sleep: yieldTurn,
      waitMs: 120_000,
      requestId: "req-2",
    });
    assert.equal(code2, 0);
    assert.deepEqual(seenMs, [60_000, 15_000]);
    const kept = profiles(run);
    assert.equal(kept.length, 1, "only the latest cpuprofile is kept");
    assert.notEqual(kept[0], first, "previous cpuprofile was removed");
    assert.ok(!existsSync(join(run, "cpu-profile.request")));
    assert.ok(!existsSync(join(run, "cpu-profile.answer.req-1")));
    assert.ok(!existsSync(join(run, "cpu-profile.answer.req-2")));
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
});

test("concurrent second request is refused immediately while first profile completes cleanly", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const clock = makeClock();
  let releaseFirst!: () => void;
  const firstDone = new Promise<boolean>((resolve) => {
    releaseFirst = () => resolve(true);
  });
  let firstStarted!: () => void;
  const started = new Promise<void>((resolve) => (firstStarted = resolve));
  let sessionsCreated = 0;
  let disconnects = 0;

  const stop = answerCpuProfileRequests(data, {
    now: clock.now,
    createSession: () => {
      sessionsCreated++;
      return {
        connect() {},
        async post(method: string) {
          if (method === "Profiler.stop") return { profile: stubProfile() };
          return undefined as never;
        },
        disconnect() {
          disconnects++;
        },
      } as CpuProfileSession;
    },
    wait: async () => {
      firstStarted();
      return await firstDone;
    },
  });
  try {
    const firstAns = answered(run, "first");
    writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 60, id: "first" }));
    await started;

    // Second request arrives while first is active: refused immediately with explicit error.
    const secondAns = answered(run, "second");
    writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 30, id: "second" }));
    const refused = await secondAns;
    assert.deepEqual(refused, { error: CPU_PROFILE_ALREADY_RUNNING });
    assert.equal(sessionsCreated, 1, "refused request must not open a second inspector session");

    // Release first capture: succeeds cleanly and disconnects its session.
    releaseFirst();
    const ok = await firstAns;
    assert.ok("path" in ok, "first capture should succeed");
    assert.equal(ok.seconds, 60);
    assert.equal(ok.samples, 2);
    assert.equal(disconnects, 1);
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
});

test("inspector Session is always disconnected on normal exit, profiler error, and station stop", async () => {
  // 1) Error during Profiler.start -> disconnect called, no Profiler.stop
  {
    const data = mkdtempSync(join(tmpdir(), "cpu-profile-err-start-"));
    const run = join(data, "run");
    mkdirSync(run, { recursive: true });
    let stops = 0;
    let disconnects = 0;
    const stop = answerCpuProfileRequests(data, {
      now: makeClock().now,
      createSession: () => ({
        connect() {},
        async post(method: string) {
          if (method === "Profiler.start") throw new Error("start boom");
          if (method === "Profiler.stop") {
            stops++;
            return { profile: stubProfile() };
          }
          return undefined as never;
        },
        disconnect() {
          disconnects++;
        },
      }) as CpuProfileSession,
    });
    try {
      const ans = answered(run, "e1");
      writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 10, id: "e1" }));
      assert.deepEqual(await ans, { error: "start boom" });
      assert.equal(stops, 0);
      assert.equal(disconnects, 1);
      assert.deepEqual(profiles(run), []);
    } finally {
      stop();
      rmSync(data, { recursive: true, force: true });
    }
  }

  // 2) Error during wait -> Profiler.stop + disconnect both called
  {
    const data = mkdtempSync(join(tmpdir(), "cpu-profile-err-wait-"));
    const run = join(data, "run");
    mkdirSync(run, { recursive: true });
    let stops = 0;
    let disconnects = 0;
    const stop = answerCpuProfileRequests(data, {
      now: makeClock().now,
      wait: async () => {
        throw new Error("wait boom");
      },
      createSession: () => ({
        connect() {},
        async post(method: string) {
          if (method === "Profiler.stop") {
            stops++;
            return { profile: stubProfile() };
          }
          return undefined as never;
        },
        disconnect() {
          disconnects++;
        },
      }) as CpuProfileSession,
    });
    try {
      const ans = answered(run, "e2");
      writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 10, id: "e2" }));
      assert.deepEqual(await ans, { error: "wait boom" });
      assert.equal(stops, 1, "Profiler.stop must run in finally when started");
      assert.equal(disconnects, 1);
    } finally {
      stop();
      rmSync(data, { recursive: true, force: true });
    }
  }

  // 3) Station stopped mid-capture -> aborts wait, stops profiler, disconnects session, leaves no partial file
  {
    const data = mkdtempSync(join(tmpdir(), "cpu-profile-stop-"));
    const run = join(data, "run");
    mkdirSync(run, { recursive: true });
    let stops = 0;
    let disconnects = 0;
    let onWait!: () => void;
    const waiting = new Promise<void>((resolve) => (onWait = resolve));
    const stop = answerCpuProfileRequests(data, {
      now: makeClock().now,
      wait: (_ms, signal) =>
        new Promise<boolean>((resolve) => {
          onWait();
          if (signal.aborted) return resolve(false);
          signal.addEventListener("abort", () => resolve(false), { once: true });
        }),
      createSession: () => ({
        connect() {},
        async post(method: string) {
          if (method === "Profiler.stop") {
            stops++;
            return { profile: stubProfile() };
          }
          return undefined as never;
        },
        disconnect() {
          disconnects++;
        },
      }) as CpuProfileSession,
    });
    try {
      const ans = answered(run, "s1");
      writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 60, id: "s1" }));
      await waiting;
      stop();
      assert.deepEqual(await ans, { error: "station stopping" });
      assert.equal(stops, 1);
      assert.equal(disconnects, 1);
      assert.deepEqual(profiles(run), []);
    } finally {
      stop();
      rmSync(data, { recursive: true, force: true });
    }
  }
});

test("out-of-range request seconds are clamped on the station side", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-clamp-"));
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  const seenMs: number[] = [];
  const stop = answerCpuProfileRequests(data, {
    now: makeClock().now,
    wait: async (ms) => {
      seenMs.push(ms);
      return true;
    },
    createSession: () => ({
      connect() {},
      async post(method: string) {
        if (method === "Profiler.stop") return { profile: stubProfile() };
        return undefined as never;
      },
      disconnect() {},
    }) as CpuProfileSession,
  });
  try {
    const ans = answered(run, "clamp");
    writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 9999, id: "clamp" }));
    const got = await ans;
    assert.ok("seconds" in got && got.seconds === MAX_CPU_PROFILE_SECONDS);
    assert.deepEqual(seenMs, [MAX_CPU_PROFILE_SECONDS * 1000]);
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
});

test("a watcher that cannot be opened (EMFILE) is told, never an unhandled rejection, and a waiting request is taken", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-emfile-"));
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  let opened = 0;
  const emfile = () => {
    opened++;
    throw Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" });
  };
  const run = join(data, "run");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "cpu-profile.request"), JSON.stringify({ pid: process.pid, seconds: 10, id: "e-emfile" }));
  const answer = answered(run, "e-emfile");
  const stop = answerCpuProfileRequests(data, {
    openWatch: emfile,
    now: makeClock().now,
    wait: async () => true,
    createSession: () => ({
      connect() {},
      async post(method: string) {
        if (method === "Profiler.stop") return { profile: stubProfile() };
        return undefined as never;
      },
      disconnect() {},
    }) as CpuProfileSession,
  });
  try {
    const got = await answer;
    assert.ok("path" in got);
    assert.equal(got.seconds, 10);
    assert.equal(opened, 1);
    assert.deepEqual(profiles(run), [got.path.slice(run.length + 1)]);
    assert.ok(!existsSync(join(run, "cpu-profile.request")));
    await yieldTurn();
    assert.deepEqual(rejections, []);
  } finally {
    stop();
    process.off("unhandledRejection", onRejection);
    rmSync(data, { recursive: true, force: true });
  }
});

test("a watcher that fails is told and closed, and not closed again on stop", async () => {
  const data = mkdtempSync(join(tmpdir(), "cpu-profile-watcherr-"));
  class FailingWatcher extends EventEmitter {
    closed = 0;
    close() {
      this.closed++;
    }
  }
  const failing = new FailingWatcher();
  let opened!: () => void;
  const open = new Promise<void>((resolve) => (opened = resolve));
  const stop = answerCpuProfileRequests(data, {
    openWatch: () => {
      opened();
      return failing as unknown as FSWatcher;
    },
  });
  try {
    await open;
    failing.emit("error", Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" }));
    assert.equal(failing.closed, 1);
  } finally {
    stop();
    rmSync(data, { recursive: true, force: true });
  }
  assert.equal(failing.closed, 1, "stop closes no watcher already closed");
});
