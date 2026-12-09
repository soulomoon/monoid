// A directory's size on disk by the reader (`--builder footprint`, stillfail-pion; the station's
// sessions/footprint.ts) held to the main thread's walk it replaced (test/footprint-reference.ts) on the same trees:
// the same bytes, the same rebuildable directories and sizes in the same order, cut short at the same place and for
// the same reason, stopped past a limit at the same count, failing on the same errors.
import assert from "node:assert/strict";
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { MbProcess, pionBinary } from "../src/read/mb-reader.ts";
import { platform } from "../src/platform/index.ts";
import { FootprintProgram, MEASURE_ROOM, closeFootprintProgram, measureRoom, measured, measuredUpTo } from "../src/sessions/footprint.ts";
import { measureRoomReference, measuredReference, measuredUpToReference } from "./footprint-reference.ts";
import { measuredMounted, noMounts } from "./footprint-mounts.ts";

const binary = pionBinary();
const skip = binary === null ? "stillfail-pion is not built here (pion/station/scripts/build.sh)" : false;

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) {
    try { chmodSync(dir, 0o755); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
const fresh = () => {
  const dir = mkdtempSync(join(tmpdir(), "footprint-"));
  dirs.push(dir);
  return dir;
};
const write = (path: string, bytes: number) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 7));
};

/// A workspace with something of everything a measure tells apart.
function workspace(): string {
  const root = fresh();
  write(join(root, "src/main.ts"), 5_000);
  write(join(root, "src/deep/a/b/c.txt"), 9_000);
  // A file with three names, one of them in what is made again.
  write(join(root, "data/big"), 64_000);
  linkSync(join(root, "data/big"), join(root, "data/big2"));
  mkdirSync(join(root, "app"), { recursive: true });
  // What is made again, each kind, and what only looks it.
  write(join(root, "app/node_modules/pkg/index.js"), 20_000);
  write(join(root, "app/node_modules/pkg/node_modules/inner/x.js"), 3_000);
  linkSync(join(root, "data/big"), join(root, "app/node_modules/pkg/big"));
  write(join(root, "web/.next/cache/x"), 12_000);
  write(join(root, "web/.turbo/log"), 1_000);
  write(join(root, "py/__pycache__/m.pyc"), 2_000);
  write(join(root, "rs/Cargo.toml"), 100);
  write(join(root, "rs/target/debug/bin"), 30_000);
  write(join(root, "notrs/target/out"), 4_000);
  write(join(root, "android/settings.gradle"), 100);
  write(join(root, "android/.gradle/caches/x"), 6_000);
  write(join(root, "kt/build.gradle.kts"), 100);
  write(join(root, "kt/build/classes/A.class"), 7_000);
  write(join(root, "site/build/index.html"), 2_500);
  // Known by what is near or in them (the room a checkout: its .git below): Elixir's build and dependencies, MoonBit's
  // build beside its manifest and below one within the checkout, its packages; Xcode's derived data and a Cargo target
  // of any name by what is in them; and what only looks it.
  write(join(root, "ex/mix.exs"), 100);
  write(join(root, "ex/_build/dev/lib/a.beam"), 3_000);
  write(join(root, "ex/deps/jason/mix.exs"), 800);
  write(join(root, "mb/moon.mod.json"), 100);
  write(join(root, "mb/src/moon.pkg.json"), 100);
  write(join(root, "mb/_build/native/debug/a.o"), 5_000);
  write(join(root, "mb/src/lib/_build/x.o"), 1_200);
  write(join(root, "mb/.mooncakes/core/x.mbt"), 2_200);
  write(join(root, "mb-new/moon.mod"), 100);
  write(join(root, "mb-new/src/moon.pkg"), 100);
  write(join(root, "mb-new/_build/native/debug/a.o"), 5_000);
  write(join(root, "mb-new/src/lib/_build/x.o"), 1_200);
  write(join(root, "mb-new/.mooncakes/core/x.mbt"), 2_200);
  write(join(root, "notmb/_build/out"), 1_100);
  write(join(root, "notex/deps/x"), 900);
  write(join(root, "ios-dd/Build/Products/Debug/App"), 8_000);
  write(join(root, "ios-dd/Build/Intermediates.noindex/x.o"), 3_300);
  write(join(root, "notios/Build/Products/App"), 700);
  write(join(root, "rs-out/debug/deps/libx.rlib"), 9_500);
  writeFileSync(join(root, "rs-out/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\r\n# This file is a cache directory tag created by cargo.\n# For information about cache directory tags see https://bford.info/cachedir/\n");
  write(join(root, "rs-info/.rustc_info.json"), 300);
  writeFileSync(join(root, "rs-info/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.");
  write(join(root, "notrs-tag/debug/deps/x"), 600);
  writeFileSync(join(root, "notrs-tag/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n# made by something else\n");
  // Python virtual environments of any name (PEP 405 pyvenv.cfg + bin/Scripts + lib/Lib), and what only looks like one.
  write(join(root, "py-venv/bin/python"), 2_000);
  write(join(root, "py-venv/lib/python3.12/site-packages/pkg.py"), 4_000);
  writeFileSync(join(root, "py-venv/pyvenv.cfg"), "home = /usr/bin\ninclude-system-site-packages = false\nversion = 3.12.3\n");
  write(join(root, ".venv/bin/activate"), 500);
  write(join(root, ".venv/lib/site-packages/mod.py"), 3_000);
  writeFileSync(join(root, ".venv/pyvenv.cfg"), "include-system-site-packages = false\r\nhome = /opt/py/bin\r\n");
  write(join(root, "win-venv/Scripts/python.exe"), 1_000);
  write(join(root, "win-venv/Lib/site-packages/mod.py"), 1_500);
  writeFileSync(join(root, "win-venv/pyvenv.cfg"), "home = C:\\Python312\r\n");
  write(join(root, "notpy-no-home/bin/x"), 500);
  write(join(root, "notpy-no-home/lib/y"), 500);
  writeFileSync(join(root, "notpy-no-home/pyvenv.cfg"), "version = 3.12\n");
  write(join(root, "notpy-empty-home/bin/x"), 500);
  write(join(root, "notpy-empty-home/lib/y"), 500);
  writeFileSync(join(root, "notpy-empty-home/pyvenv.cfg"), "home =   \n");
  write(join(root, "notpy-no-lib/bin/x"), 500);
  writeFileSync(join(root, "notpy-no-lib/pyvenv.cfg"), "home = /usr/bin\n");
  // Never found in a repository's metadata or the attachments, but counted.
  write(join(root, ".git/objects/pack/p"), 40_000);
  write(join(root, ".git/node_modules/meta"), 1_000);
  write(join(root, "uploads/node_modules/evidence.js"), 1_500);
  // Links: one back up (a loop if followed), one out of the tree, one dangling.
  const outside = fresh();
  write(join(outside, "node_modules/huge"), 200_000);
  symlinkSync(root, join(root, "src/up"));
  symlinkSync(outside, join(root, "out"));
  symlinkSync(join(root, "nowhere"), join(root, "dangling"));
  return root;
}

const roomOfBoth = async (root: string, budget?: { maxEntries?: number }) => {
  const [program, reference] = [await measureRoom(root, budget), await measureRoomReference(root, budget)];
  return { program, reference };
};

test("a room's size and what is made again in it are the walk's, each kind of it, hard links once, links not followed", { skip }, async () => {
  const root = workspace();
  const { program, reference } = await roomOfBoth(root);
  assert.deepEqual(program, reference);
  assert.deepEqual(program.rebuild.map(([p]) => p.slice(root.length + 1)).sort(),
    [".venv", "android/.gradle", "app/node_modules", "ex/_build", "ex/deps", "ios-dd", "kt/build", "mb-new/.mooncakes", "mb-new/_build", "mb-new/src/lib/_build", "mb/.mooncakes", "mb/_build", "mb/src/lib/_build", "py-venv", "py/__pycache__",
      "rs-info", "rs-out", "rs/target", "web/.next", "web/.turbo", "win-venv"]);
  assert.equal(await measured(root), await measuredReference(root));
  assert.deepEqual(await measuredUpTo(root, Number.MAX_SAFE_INTEGER), await measuredUpToReference(root, Number.MAX_SAFE_INTEGER));
  // (the file of three names counted once: a measure of where it is alone is as much)
  assert.ok(await measured(join(root, "data")) >= 64_000);
  // A room that is not there is nothing.
  assert.deepEqual(await measureRoom(join(root, "none")), { bytes: 0, rebuild: [], complete: true });
});

test("cut short at every count of entries as the walk is, what is made again included", { skip }, async () => {
  const root = workspace();
  for (let most = 0; most <= 120; most++) {
    const { program, reference } = await roomOfBoth(root, { maxEntries: most });
    assert.deepEqual(program, reference, `maxEntries ${most}`);
    const [p, r] = [await measuredUpTo(root, Number.MAX_SAFE_INTEGER, undefined, { maxEntries: most }), await measuredUpToReference(root, Number.MAX_SAFE_INTEGER, undefined, { maxEntries: most })];
    assert.deepEqual(p, { bytes: r.bytes, complete: r.complete, ...(r.truncated ? { truncated: true } : {}) }, `maxEntries ${most}`);
  }
});

test("stopped as it counts past its limit at the same count, not truncated", { skip }, async () => {
  const root = workspace();
  const whole = await measured(root);
  for (const limit of [0, 1, 4096, 10_000, 50_000, 100_000, 200_000, whole - 1, whole]) {
    const [p, r] = [await measuredUpTo(root, limit), await measuredUpToReference(root, limit)];
    assert.deepEqual(p, r, `limit ${limit}`);
    assert.equal(p.truncated, undefined);
  }
});

test("no deeper than 32 below a root, each found directory's walk its own", { skip }, async () => {
  const root = fresh();
  let deep = root;
  for (let i = 0; i < 40; i++) deep = join(deep, `d${i}`);
  write(join(deep, "bottom"), 10_000);
  let found = join(root, "x");
  for (let i = 0; i < 20; i++) found = join(found, `e${i}`);
  write(join(found, "node_modules", ...Array.from({ length: 35 }, (_, i) => `n${i}`), "f"), 10_000);
  const up = await measuredUpTo(root, Number.MAX_SAFE_INTEGER);
  const ref = await measuredUpToReference(root, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(up, { bytes: ref.bytes, complete: false, truncated: true });
  assert.equal(ref.reason, "depth");
  const { program, reference } = await roomOfBoth(root);
  assert.deepEqual(program, reference);
  assert.equal(program.rebuild.length, 1);
});

// (no mount is made here: the walk's lstat says these directories and all in them are of another device)
test("another file system mounted in a room, whatever its name, is counted as itself, never looked into nor found", async () => {
  const root = fresh();
  write(join(root, "web/node_modules/y.js"), 3_000);
  const mounts = ["mnt", "app/node_modules", "uploads", ".git"].map((m) => join(root, m));
  for (const m of mounts) {
    write(join(m, "node_modules/x.js"), 20_000);
    write(join(m, "a/b/c"), 9_000);
  }
  const plain = await measureRoomReference(root);
  const inside = (await Promise.all(mounts.map(async (m) => await measuredReference(m) - Number(lstatSync(m, { bigint: true }).blocks) * 512))).reduce((a, b) => a + b, 0);
  const lstat = fsp.lstat;
  const mounted = (p: string) => mounts.some((m) => p === m || p.startsWith(m + sep));
  fsp.lstat = (async (p: string, o?: { bigint?: boolean }) => {
    const s = await lstat(p, o as { bigint: true });
    return mounted(String(p)) ? Object.assign(Object.create(Object.getPrototypeOf(s)), s, { dev: s.dev + 1n }) : s;
  }) as typeof fsp.lstat;
  syncBuiltinESMExports();
  try {
    const room = await measureRoomReference(root);
    assert.deepEqual(room.rebuild.map(([p]) => p.slice(root.length + 1)), [join("web", "node_modules")]);
    assert.equal(room.bytes, plain.bytes - inside);
    assert.equal(room.complete, true);
  } finally {
    fsp.lstat = lstat;
    syncBuiltinESMExports();
  }
});

test("the program as the walk: a file system really mounted in a room, whatever its name, counted as itself, never looked into nor found", { skip: skip || noMounts() }, () => {
  const root = fresh();
  write(join(root, "web/node_modules/y.js"), 3_000);
  const { got, reference, visible } = measuredMounted(root);
  assert.deepEqual(got, reference);
  assert.deepEqual(got.rebuild.map(([p]) => p.slice(root.length + 1)), [join("web", "node_modules")]);
  assert.equal(got.bytes, visible);
  assert.equal(got.complete, true);
});

const unreadable = platform.os === "windows" || process.getuid?.() === 0 ? "a directory this user cannot read (not on Windows, nor as root)" : false;

test("strict, an error of the disk fails it as the walk's did; else what cannot be read is passed over", { skip: skip || unreadable }, async () => {
  const root = workspace();
  const locked = join(root, "locked");
  write(join(locked, "secret"), 10_000);
  chmodSync(locked, 0);
  try {
    const failed = (p: Promise<unknown>) => p.then(() => null, (e: NodeJS.ErrnoException) => ({ code: e.code, message: e.message }));
    const [p, r] = [await failed(measuredUpTo(root, Number.MAX_SAFE_INTEGER)), await failed(measuredUpToReference(root, Number.MAX_SAFE_INTEGER))];
    assert.deepEqual(p, r);
    assert.equal(p?.code, "EACCES");
    assert.equal(await measured(root), await measuredReference(root));
    const { program, reference } = await roomOfBoth(root);
    assert.deepEqual(program, reference);
    // A path gone is nothing, strict or not.
    assert.deepEqual(await measuredUpTo(join(root, "gone"), 1), { bytes: 0, complete: true });
  } finally {
    chmodSync(locked, 0o755);
  }
});

test("an abort ends the program at once and fails the measure with its reason", { skip }, async () => {
  await closeFootprintProgram();
  const root = fresh();
  for (let d = 0; d < 20; d++) for (let f = 0; f < 200; f++) write(join(root, `d${d}`, `f${f}`), 10);
  const before = new AbortController();
  before.abort(new Error("called off"));
  await assert.rejects(measuredUpTo(root, Number.MAX_SAFE_INTEGER, before.signal), /called off/);
  const during = new AbortController();
  const programs = () => MbProcess.live().filter((p) => p.args.includes("footprint"));
  const was = programs().length;
  const measuring = measuredUpTo(root, Number.MAX_SAFE_INTEGER, during.signal);
  const running = programs();
  assert.equal(running.length, was + 1);
  assert.equal(running.at(-1)!.background, true, "the system's background work");
  during.abort();
  await assert.rejects(measuring, { name: "AbortError" });
  // A subsequent measure starts a fresh worker and completes normally.
  const afterAbort = await measuredUpTo(root, Number.MAX_SAFE_INTEGER);
  assert.equal(afterAbort.complete, true);
  assert.ok(afterAbort.bytes > 0);
});

test("FootprintProgram reuses one idle worker sequentially, isolates concurrent aborts, and trims idle", { skip }, async () => {
  const root = fresh();
  write(join(root, "a/one.txt"), 4_096);
  write(join(root, "b/node_modules/pkg/index.js"), 8_192);
  let fireIdle: (() => void) | null = null;
  let idleArmed = 0;
  const program = new FootprintProgram({
    binary: binary!,
    after: (_ms, fn) => {
      idleArmed++;
      fireIdle = fn;
      return () => { if (fireIdle === fn) fireIdle = null; };
    },
  });
  try {
    const first = await program.measure(root, { finding: true, strict: false }, MEASURE_ROOM);
    assert.equal(program.started, 1);
    assert.equal(program.hasIdle, true);
    const liveAfterFirst = MbProcess.live().filter((p) => p.args.includes("--keep-open"));
    assert.equal(liveAfterFirst.length >= 1, true);
    const pid = liveAfterFirst.at(-1)!.pid;

    // 5 sequential measures (including a structured EINVAL error) reuse the same process.
    for (let i = 0; i < 4; i++) {
      const again = await program.measure(root, { finding: false, strict: true, stopAfter: Number.MAX_SAFE_INTEGER }, MEASURE_ROOM);
      assert.equal(again.bytes, first.bytes);
      assert.equal(again.complete, true);
    }
    await assert.rejects(
      program.measure(`${root}\0bad`, { finding: false, strict: true }, MEASURE_ROOM),
      (e: NodeJS.ErrnoException) => e.code === "EINVAL",
    );
    const afterError = await program.measure(root, { finding: false, strict: false }, MEASURE_ROOM);
    assert.equal(afterError.bytes, first.bytes);
    assert.equal(program.started, 1, "sequential measures including structured errors reuse one worker");
    assert.ok(MbProcess.live().some((p) => p.pid === pid), "same worker PID remained alive");

    // Concurrent calls: aborting one kills only its child; the other completes and at most 1 idle worker remains.
    const big = fresh();
    for (let d = 0; d < 12; d++) for (let f = 0; f < 100; f++) write(join(big, `d${d}`, `f${f}`), 16);
    const ac = new AbortController();
    const p1 = program.measure(big, { finding: false, strict: true }, MEASURE_ROOM, ac.signal);
    const p2 = program.measure(root, { finding: true, strict: false }, MEASURE_ROOM);
    ac.abort(new Error("cancel-one"));
    await assert.rejects(p1, /cancel-one/);
    const res2 = await p2;
    assert.deepEqual(res2, first);
    assert.equal(program.started, 2, "concurrent call spawned an isolated second worker");
    assert.equal(program.hasIdle, true);

    // Idle timer cleanly releases the parked worker.
    assert.ok(idleArmed > 0 && fireIdle !== null);
    (fireIdle as () => void)();
    assert.equal(program.hasIdle, false);
    assert.equal(program.trimIdle(), 0);

    // Next call after idle release spawns fresh, and trimIdle() drops it returning 1.
    const third = await program.measure(root, { finding: false, strict: false }, MEASURE_ROOM);
    assert.equal(third.bytes, first.bytes);
    assert.equal(program.started, 3);
    assert.equal(program.trimIdle(), 1);
    assert.equal(program.hasIdle, false);
  } finally {
    await program.close();
  }
});

test("FootprintProgram retries once when a parked worker exits before answering (one-shot compatibility) and drops idle on binary switch", { skip: platform.os === "windows" ? "POSIX shell fake binary" : false }, async () => {
  const dir = fresh();
  const makeScript = (name: string, size: number) => {
    const script = join(dir, name);
    writeFileSync(script, `#!/bin/sh\nread _line\nprintf '{"size":${size},"complete":true}\\n'\nexit 0\n`, { mode: 0o755 });
    return script;
  };
  const oneShotA = makeScript("one-shot-a.sh", 123);
  const oneShotB = makeScript("one-shot-b.sh", 456);
  let activeBin = oneShotA;
  const program = new FootprintProgram({ binary: () => activeBin });
  try {
    const r1 = await program.measure(dir, { finding: false, strict: false }, MEASURE_ROOM);
    assert.equal(r1.bytes, 123);
    // Immediately ask again before/as the one-shot script exits: must transparently succeed.
    const r2 = await program.measure(dir, { finding: false, strict: false }, MEASURE_ROOM);
    assert.equal(r2.bytes, 123);
    assert.ok(program.started >= 2);
    // Switching binary must use the new binary, never the old parked worker.
    activeBin = oneShotB;
    const r3 = await program.measure(dir, { finding: false, strict: false }, MEASURE_ROOM);
    assert.equal(r3.bytes, 456);
  } finally {
    await program.close();
  }
});

test("FootprintProgram handles direct-spawn ENOENT racing with abort or close() without unhandled error or hang", async () => {
  const dir = fresh();
  const missing = join(dir, "definitely-missing-footprint-bin");
  const origBackgrounded = platform.backgrounded;
  // Simulate direct spawn (e.g. Windows / systems without wrapper) where spawn emits async ENOENT with pid === undefined.
  (platform as { backgrounded: typeof platform.backgrounded }).backgrounded = (cmd, args) => [cmd, args];
  try {
    // 1. Race: spawn ENOENT + immediate AbortSignal abort
    const p1 = new FootprintProgram({ binary: missing });
    const ac = new AbortController();
    const m1 = p1.measure(dir, { finding: false, strict: false }, MEASURE_ROOM, ac.signal);
    ac.abort(new Error("aborted-before-enoent"));
    await assert.rejects(m1, /aborted-before-enoent/);
    await p1.close();

    // 2. Race: spawn ENOENT + immediate close()
    const p2 = new FootprintProgram({ binary: missing });
    const m2 = p2.measure(dir, { finding: false, strict: false }, MEASURE_ROOM);
    const closing = p2.close();
    await assert.rejects(m2, /station stopping|ENOENT/);
    // Both close() calls deterministically settle only after the async ENOENT 'error' event ran (pid === null).
    await closing;
  } finally {
    (platform as { backgrounded: typeof platform.backgrounded }).backgrounded = origBackgrounded;
  }
});

test("FootprintProgram rejects and kills persistent workers on malformed non-JSON, empty, binary-header lookalike, or capped lines while accepting large valid JSON", { skip: platform.os === "windows" ? "POSIX shell fake binary" : false }, async () => {
  const dir = fresh();
  const makeHangingBadHelper = (name: string, body: string) => {
    const script = join(dir, name);
    // Stays open reading stdin after emitting bad stdout so any parser skip/hang would deadlock forever.
    writeFileSync(script, `#!/bin/sh\nread _line\n${body}\nwhile read _rest; do :; done\n`, { mode: 0o755 });
    return script;
  };
  const nonJson = makeHangingBadHelper("bad-nonjson.sh", `printf 'not valid json\\n'`);
  const emptyLine = makeHangingBadHelper("bad-empty.sh", `printf '\\n'`);
  const bytesHeader = makeHangingBadHelper("bad-bytes.sh", `printf '{"bytes":999999}\\n'`);
  const oversized = makeHangingBadHelper("bad-oversized.sh", `printf '{"size":1,"rebuild":[["%0300d",1]],"complete":true}\\n' 0`);

  const withDeadline = <T>(promise: Promise<T>, label: string): Promise<T> => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`deadline exceeded (${label})`)), 5_000);
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });

  for (const [label, script, opts] of [
    ["non-JSON", nonJson, {}],
    ["empty line", emptyLine, {}],
    ["bytes frame lookalike", bytesHeader, {}],
    ["explicit maxLineBytes", oversized, { maxLineBytes: 128 }],
  ] as const) {
    const program = new FootprintProgram({ binary: script, ...opts });
    try {
      await withDeadline(
        assert.rejects(
          program.measure(dir, { finding: false, strict: false }, MEASURE_ROOM),
          /non-JSON|empty line|malformed|exceeding/,
          `expected immediate rejection for ${label}`,
        ),
        label,
      );
      assert.equal(program.hasIdle, false, `${label} worker must not be parked idle`);
    } finally {
      await program.close();
    }
    assert.equal(
      MbProcess.live().filter((p) => p.binary === script).length,
      0,
      `close() must wait until killed ${label} worker exits`,
    );
  }

  // Without an explicit cap, valid JSON responses exceeding a small cap (e.g. long rebuild path lists) still succeed.
  const largeOk = new FootprintProgram({ binary: oversized });
  try {
    const res = await withDeadline(largeOk.measure(dir, { finding: true, strict: false }, MEASURE_ROOM), "uncapped valid JSON");
    assert.equal(res.bytes, 1);
    assert.equal(res.complete, true);
    assert.equal(res.rebuild?.length, 1);
  } finally {
    await largeOk.close();
  }
});

test("FootprintProgram close() waits until concurrent extra workers have fully exited", { skip }, async () => {
  const root = fresh();
  for (let d = 0; d < 8; d++) for (let f = 0; f < 50; f++) write(join(root, `d${d}`, `f${f}`), 16);
  const program = new FootprintProgram({ binary: binary! });
  const beforePids = new Set(MbProcess.live().map((p) => p.pid));
  const [r1, r2] = await Promise.all([
    program.measure(root, { finding: false, strict: false }, MEASURE_ROOM),
    program.measure(root, { finding: false, strict: false }, MEASURE_ROOM),
  ]);
  assert.equal(r1.bytes, r2.bytes);
  assert.equal(program.started, 2);
  await program.close();
  const leftover = MbProcess.live().filter((p) => !beforePids.has(p.pid) && p.args.includes("--keep-open"));
  assert.equal(leftover.length, 0, "close() must not return while any spawned worker is still in MbProcess.live()");
});
