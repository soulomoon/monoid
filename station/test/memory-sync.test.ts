// The agents' memory kept level between the stations of a workspace (src/share/memory.ts, its merges the reader's
// program's: pion/station/packages/memory, test/memory-program.ts): stations
// as directories of their own, a cloud that only lists who is in the workspace, the station transport a direct call.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { readerTelemetry } from "../src/read/reader-telemetry.ts";
import { MemorySync, type Rec } from "../src/share/memory.ts";
import { decideMb, fresh, mb } from "./memory-program.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const NAMES: Record<string, string> = { [A]: "ccvm", [B]: "Studio", [C]: "Mini1" };

type Station = { id: string; data: string; home: string; sync: MemorySync; up: boolean };

/// `live`: stations set going by themselves (`start()`, brought level by `#bring`), their watches none; `asked`: each
/// request between them as it goes, handled once what it answers is done, and `answered` told once it is.
function world(ids: string[], opts: { old?: string[]; live?: string[]; asked?: (from: string, request: any, to: string) => Promise<void>; answered?: (request: any, to: string) => void } = {}) {
  const stations = new Map<string, Station>();
  const inFlight = new Set<Promise<unknown>>();
  let stopped = false;
  const peers = ids.map((id) => ({ id, name: NAMES[id]! }));
  const cloudFor = (station: string) =>
    Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        return { station, name: NAMES[station], workspace: "w", workspace_name: "w", peers, revocations: [], joined: [] } as any;
      },
      listen() {
        return () => {};
      },
    })) as Cloud;
  for (const id of ids) {
    const data = mkdtempSync(join(tmpdir(), "memory-"));
    const home = join(data, "agent");
    mkdirSync(join(home, "skills"), { recursive: true });
    const sync = new MemorySync({
      data,
      cloud: cloudFor(id),
      agentHome: () => home,
      still: !opts.live?.includes(id),
      watch: () => ({ close() {}, on() {} }),
      ask: async (to, ws, request) => {
        await opts.asked?.(id, request, to);
        const other = stations.get(to);
        if (stopped || !other || !other.up) throw new Error("peer unavailable");
        if (opts.old?.includes(to)) throw new Error(`unsupported peer method: ${request.method}`);
        const handling = other.sync.handle(id, request, ws);
        inFlight.add(handling);
        handling.then(
          () => inFlight.delete(handling),
          () => inFlight.delete(handling),
        );
        const answer = JSON.parse(JSON.stringify(await handling));
        opts.answered?.(request, to);
        return answer;
      },
    });
    stations.set(id, { id, data, home, sync, up: true });
  }
  const level = async (...order: string[]) => {
    for (const id of order.length > 0 ? order : ids) if (stations.get(id)!.up) await stations.get(id)!.sync.levelNow();
  };
  const settle = async () => {
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };
  const done = async () => {
    stopped = true;
    for (const s of stations.values()) await s.sync.stop();
    await settle();
    for (const s of stations.values()) rmSync(s.data, { recursive: true, force: true });
  };
  return { stations, level, settle, done, at: (id: string) => stations.get(id)! };
}

const write = (s: Station, path: string, text: string) => {
  mkdirSync(join(s.home, path, ".."), { recursive: true });
  writeFileSync(join(s.home, path), text);
};
const read = (s: Station, path: string) => (existsSync(join(s.home, path)) ? readFileSync(join(s.home, path), "utf8") : null);

test("two stations' memories of before come to one: each line once, a line one alone had marked with its station", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "MEMORY.md", "# 全局记忆\n\n- /tmp 各会话共用。\n- ccvm 盘小，不编译。\n");
    write(w.at(B), "MEMORY.md", "# 全局记忆\n\n- /tmp 各会话共用。\n- UI 改动先出图。\n");
    await w.level(A, B);
    const a = read(w.at(A), "MEMORY.md");
    assert.equal(a, read(w.at(B), "MEMORY.md"));
    assert.match(a!, /^- \/tmp 各会话共用。$/m);
    assert.match(a!, /^- \[ccvm\] ccvm 盘小，不编译。$/m);
    assert.match(a!, /^- \[Studio\] UI 改动先出图。$/m);
    assert.equal(a!.match(/全局记忆/g)!.length, 1);
  } finally {
    await w.done();
  }
});

test("an edit looked at while its station's memory.put is under way is given next, not counted as given", async () => {
  // #bring once counted as given the records' word read after `memory.put` answered: an edit looked at meanwhile (by a
  // watch, or a peer's `memory.get`) counted as given too, and stayed on its station until the next edit there.
  type Put = { go: () => void; done: Promise<void>; ended: () => void };
  const puts: Put[] = [];
  let gets = 0;
  let answered = 0;
  let heard: (() => void) | null = null;
  const w = world([A, B], {
    live: [A],
    asked: async (_from, request) => {
      if (request?.method === "memory.get") gets++;
      if (request?.method !== "memory.put") return;
      const p = { go: () => {}, ended: () => {} } as Put;
      const go = new Promise<void>((r) => (p.go = r));
      p.done = new Promise<void>((r) => (p.ended = r));
      puts.push(p);
      heard?.();
      await go;
    },
    answered: (request) => {
      if (request?.method === "memory.put") puts[answered++]!.ended();
    },
  });
  const put = async (n: number) => {
    while (puts.length < n) await new Promise<void>((r) => (heard = r));
    heard = null;
    return puts[n - 1]!;
  };
  try {
    write(w.at(A), "MEMORY.md", "- one\n");
    w.at(A).sync.start();
    const first = await put(1);
    // A's edit, looked at while its first memory.put is under way (B asking for A's records looks at them)
    write(w.at(A), "MEMORY.md", "- one\n- two\n");
    await w.at(A).sync.handle(B, { method: "memory.get" }, "w");
    assert.equal(gets, 1);
    first.go();
    await first.done;
    // (what follows the answer is A's alone, no file or program between: settled within a turn of the loop)
    await new Promise((r) => setImmediate(r));
    assert.equal(gets, 2, "A brings B level again once its first memory.put answered");
    const second = await put(2);
    second.go();
    await second.done;
    assert.equal(read(w.at(B), "MEMORY.md"), "- one\n- two\n");
  } finally {
    for (const p of puts) p.go();
    await w.done();
  }
});

test("a station with nothing of its own takes the memory as it is", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "MEMORY.md", "# 全局记忆\n\n- 一条。\n");
    write(w.at(B), "MEMORY.md", "# still.fail memory\n");
    await w.level(B);
    assert.equal(read(w.at(B), "MEMORY.md"), "# 全局记忆\n\n- 一条。\n");
  } finally {
    await w.done();
  }
});

test("an edit, a new skill and a delete reach the other station; what was deleted does not come back", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "MEMORY.md", "- one\n");
    write(w.at(A), "skills/proj/SKILL.md", "---\nname: proj\n---\n- a\n");
    await w.level(A);
    assert.equal(read(w.at(B), "skills/proj/SKILL.md"), "---\nname: proj\n---\n- a\n");
    write(w.at(B), "MEMORY.md", "- one\n- two\n");
    await w.level(B);
    assert.equal(read(w.at(A), "MEMORY.md"), "- one\n- two\n");
    rmSync(join(w.at(A).home, "skills", "proj"), { recursive: true });
    await w.level(A);
    assert.equal(read(w.at(B), "skills/proj/SKILL.md"), null);
    assert.equal(existsSync(join(w.at(B).home, "skills", "proj")), false);
    await w.level(B, A);
    assert.equal(read(w.at(A), "skills/proj/SKILL.md"), null);
  } finally {
    await w.done();
  }
});

test("two stations adding to MEMORY.md at once, one of them off: both lines kept once it is back", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "MEMORY.md", "- one\n- two\n");
    await w.level(A);
    w.at(B).up = false;
    write(w.at(A), "MEMORY.md", "- one\n- two\n- from ccvm\n");
    await w.level(A);
    w.at(B).up = true;
    write(w.at(B), "MEMORY.md", "- one changed\n- two\n- from Studio\n");
    await w.level(B);
    const a = read(w.at(A), "MEMORY.md");
    assert.equal(a, read(w.at(B), "MEMORY.md"));
    assert.deepEqual(a!.split("\n").filter(Boolean).sort(), ["- from Studio", "- from ccvm", "- one changed", "- two"].sort());
  } finally {
    await w.done();
  }
});

test("an edit beside a delete is kept", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "skills/p/SKILL.md", "- a\n");
    await w.level(A);
    w.at(B).up = false;
    rmSync(join(w.at(A).home, "skills", "p"), { recursive: true });
    await w.level(A);
    w.at(B).up = true;
    write(w.at(B), "skills/p/SKILL.md", "- a\n- b\n");
    await w.level(B, A);
    assert.equal(read(w.at(A), "skills/p/SKILL.md"), "- a\n- b\n");
  } finally {
    await w.done();
  }
});

test("two skills of one name and nothing alike are kept apart: the smaller under its station's name", async () => {
  const w = world([A, C]);
  try {
    write(w.at(A), "skills/stillfail/SKILL.md", `---\nname: stillfail\ndescription: 项目记忆：still.fail\n---\n${"- 项目的事。\n".repeat(50)}`);
    write(w.at(C), "skills/stillfail/SKILL.md", "---\nname: stillfail\ndescription: 发布机上的本地配置\n---\n本机的发布配置。\n");
    write(w.at(C), "skills/stillfail/notes.md", "本机。\n");
    await w.level(C, A);
    for (const s of [w.at(A), w.at(C)]) {
      assert.match(read(s, "skills/stillfail/SKILL.md")!, /项目记忆/);
      assert.match(read(s, "skills/stillfail-Mini1/SKILL.md")!, /^---\nname: stillfail-Mini1\ndescription: \[Mini1\] 发布机上的本地配置\n---\n本机的发布配置。\n$/);
      assert.equal(read(s, "skills/stillfail-Mini1/notes.md"), "本机。\n");
      assert.equal(read(s, "skills/stillfail/notes.md"), null);
    }
  } finally {
    await w.done();
  }
});

test("what stays on its machine: a file only its owner reads, a built-in skill, a linked one", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "skills/p/SKILL.md", "- a\n");
    write(w.at(A), "skills/p/host", "secret\n");
    chmodSync(join(w.at(A).home, "skills/p/host"), 0o600);
    write(w.at(A), "skills/p/__pycache__/x.pyc", "x");
    write(w.at(A), "skills/stillfail-jobs/SKILL.md", "built in\n");
    const site = mkdtempSync(join(tmpdir(), "site-"));
    writeFileSync(join(site, "SKILL.md"), "the deployment's\n");
    symlinkSync(site, join(w.at(A).home, "skills", "site"));
    await w.level(A);
    assert.equal(read(w.at(B), "skills/p/SKILL.md"), "- a\n");
    assert.equal(read(w.at(B), "skills/p/host"), null);
    assert.equal(read(w.at(B), "skills/p/__pycache__/x.pyc"), null);
    assert.equal(read(w.at(B), "skills/stillfail-jobs/SKILL.md"), null);
    assert.equal(read(w.at(B), "skills/site/SKILL.md"), null);
    rmSync(site, { recursive: true, force: true });
  } finally {
    await w.done();
  }
});

test("a MEMORY.md only its owner reads is shared all the same: taken in, merged and written back 0o644; a key beside a skill stays", async () => {
  const w = world([A, B]);
  try {
    // A station's of before left 0o600 (an atomic rewrite's temporary file): passed over, it held every edit off for good.
    write(w.at(A), "MEMORY.md", "- from ccvm\n");
    chmodSync(join(w.at(A).home, "MEMORY.md"), 0o600);
    write(w.at(A), "skills/p/SKILL.md", "- a\n");
    write(w.at(A), "skills/p/secret", "key\n");
    chmodSync(join(w.at(A).home, "skills/p/secret"), 0o600);
    write(w.at(B), "MEMORY.md", "- from Studio\n");
    await w.level(A, B, A);
    const a = read(w.at(A), "MEMORY.md");
    assert.equal(a, read(w.at(B), "MEMORY.md"));
    // (two memories of before: each line once, marked with its station)
    assert.deepEqual(a!.split("\n").filter(Boolean).sort(), ["- [Studio] from Studio", "- [ccvm] from ccvm"]);
    for (const s of [w.at(A), w.at(B)]) assert.equal(statSync(join(s.home, "MEMORY.md")).mode & 0o777, 0o644, s.id);
    // Another edit comes through as any other, not refused as one made here.
    write(w.at(B), "MEMORY.md", `${a}- later\n`);
    await w.level(B, A);
    assert.equal(read(w.at(A), "MEMORY.md"), `${a}- later\n`);
    assert.equal(read(w.at(B), "skills/p/SKILL.md"), "- a\n");
    assert.equal(read(w.at(B), "skills/p/secret"), null);
    assert.equal(statSync(join(w.at(A).home, "skills/p/secret")).mode & 0o777, 0o600);
  } finally {
    await w.done();
  }
});

test("a station from before is passed over, and keeps its own", async () => {
  const w = world([A, B], { old: [B] });
  try {
    write(w.at(A), "MEMORY.md", "- one\n");
    write(w.at(B), "MEMORY.md", "- other\n");
    await w.level(A);
    assert.equal(read(w.at(B), "MEMORY.md"), "- other\n");
  } finally {
    await w.done();
  }
});

test("three stations come to one memory whatever the order", async () => {
  for (const order of [[A, B, C], [C, B, A], [B, A, C]]) {
    const w = world([A, B, C]);
    try {
      write(w.at(A), "MEMORY.md", "- shared\n- a\n");
      write(w.at(B), "MEMORY.md", "- shared\n- b\n");
      write(w.at(C), "MEMORY.md", "- shared\n- c\n");
      await w.level(...order);
      await w.level(...order);
      const a = read(w.at(A), "MEMORY.md");
      assert.equal(read(w.at(B), "MEMORY.md"), a);
      assert.equal(read(w.at(C), "MEMORY.md"), a);
      for (const line of ["- shared", "a", "b", "c"]) assert.ok(a!.includes(line), `${line} in ${a}`);
      assert.equal(a!.match(/- shared/g)!.length, 1);
    } finally {
      await w.done();
    }
  }
});

test("merge3: both sides' changes in different places taken, one place changed by both keeps both, the newer first", async () => {
  assert.equal(await mb.merge3("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n"), "A\nb\nC\n");
  assert.equal(await mb.merge3("a\nb\n", "a\nb\nnew\n", "a\nb\nold\n"), "a\nb\nnew\nold\n");
  assert.equal(await mb.merge3("a\nb\n", "a\n", "a\nb\n"), "a\n");
});

test("unionLines: lines both had once and unmarked", async () => {
  assert.equal(await mb.unionLines("- x\n- y\n", "- [ccvm] x\n- z\n", null, "Studio"), "- x\n- y\n- [Studio] z\n");
});

test("decide: a version made after this one's is taken, an older one kept", async () => {
  const r = (hash: string, prev: string[], at: number): Rec => ({ hash, at, by: A, prev, size: 1, mode: 0o644 });
  const h1 = "1".repeat(64);
  const h2 = "2".repeat(64);
  const blobs = fresh();
  assert.equal((await decideMb("MEMORY.md", r(h1, [], 1), r(h2, [h1], 2), new Map(), () => "", blobs)).kind, "take");
  assert.equal((await decideMb("MEMORY.md", r(h2, [h1], 2), r(h1, [], 1), new Map(), () => "", blobs)).kind, "keep");
});

test("one skill each station kept on since it was copied: merged, each line once, not kept apart", async () => {
  const w = world([A, B]);
  try {
    const base = "---\nname: proj\ndescription: 项目记忆：proj\n---\n- one\n- two\n- three\n- four\n";
    write(w.at(A), "skills/proj/SKILL.md", `${base}- only ccvm\n`);
    write(w.at(B), "skills/proj/SKILL.md", base.replace("- two\n", "- two\n- only Studio\n"));
    await w.level(A, B);
    const a = read(w.at(A), "skills/proj/SKILL.md")!;
    assert.equal(read(w.at(B), "skills/proj/SKILL.md"), a);
    assert.equal(existsSync(join(w.at(A).home, "skills", "proj-Studio")), false);
    for (const line of ["- one", "- two", "- only Studio", "- three", "- four", "- only ccvm"]) assert.equal(a.split("\n").filter((l) => l === line).length, 1, line);
  } finally {
    await w.done();
  }
});

test("a skill kept apart is named for the station that made it, once, wherever it went first; its own files copied beside it", async () => {
  const D = "d".repeat(64);
  NAMES[D] = "MBA";
  const w = world([A, C, D]);
  try {
    write(w.at(A), "skills/stillfail/SKILL.md", `---\nname: stillfail\ndescription: 项目记忆：still.fail\n---\n${"- 项目的事。\n".repeat(50)}`);
    write(w.at(C), "skills/stillfail/SKILL.md", "---\nname: stillfail\ndescription: 发布机\n---\n本机的发布配置在同目录 host。\n");
    write(w.at(C), "skills/stillfail/host", "mini\n");
    chmodSync(join(w.at(C).home, "skills/stillfail/host"), 0o600);
    // MBA has none: it takes Mini1's first, then meets ccvm's.
    await w.level(D, C, A, D, C, A);
    for (const s of [w.at(A), w.at(C), w.at(D)]) {
      assert.match(read(s, "skills/stillfail/SKILL.md")!, /项目记忆/);
      assert.match(read(s, "skills/stillfail-Mini1/SKILL.md")!, /本机的发布配置/);
      assert.equal(existsSync(join(s.home, "skills", "stillfail-MBA")), false);
    }
    assert.equal(read(w.at(C), "skills/stillfail-Mini1/host"), "mini\n");
    // Left where it was too: what is outside the station may read it there.
    assert.equal(read(w.at(C), "skills/stillfail/host"), "mini\n");
    assert.equal(read(w.at(A), "skills/stillfail-Mini1/host"), null);
  } finally {
    await w.done();
  }
});

test("a station from before 0.1.9133, answering as it answers what it does not know, is passed over", async () => {
  const w = world([A, B]);
  try {
    w.at(B).sync.handle = async () => {
      throw new Error("session and task key are required (at most 256 / 128 bytes)");
    };
    write(w.at(A), "MEMORY.md", "- one\n");
    await w.level(A);
    assert.equal(read(w.at(A), "MEMORY.md"), "- one\n");
  } finally {
    await w.done();
  }
});

test("decide: two versions of one history whose common version is not kept here keep every line of both", async () => {
  const h = (t: string) => createHash("sha256").update(t).digest("hex");
  const [base, mine, theirs] = ["- a\n", "- a\n- mine\n", "- theirs\n"];
  const r = (t: string, by: string, at: number): Rec => ({ hash: h(t), at, by, prev: [h(base)], size: t.length, mode: 0o644 });
  const contents = new Map([[h(mine), Buffer.from(mine)], [h(theirs), Buffer.from(theirs)]]);
  const blobs = fresh();
  const out = await decideMb("MEMORY.md", r(mine, A, 2), r(theirs, B, 3), contents, () => "", blobs);
  assert.equal(out.kind, "merge");
  const text = readFileSync(join(blobs, out.rec.hash), "utf8");
  for (const line of ["- a", "- mine", "- theirs"]) assert.ok(text.split("\n").includes(line), `${line} in ${text}`);
});

function memoryOpsCount(): number {
  return readerTelemetry.flushWindow().filter((s) => s.mode === "memory").reduce((sum, s) => sum + s.ops, 0);
}

test("a slow memory.blobs fetch does not hold the workspace lane or stall another peer's memory.get", async () => {
  let blobsArrived: () => void = () => {};
  const blobsStarted = new Promise<void>((r) => (blobsArrived = r));
  let releaseBlobs: () => void = () => {};
  const blobsGate = new Promise<void>((r) => (releaseBlobs = r));
  const w = world([A, B, C], {
    asked: async (from, request) => {
      if (from === A && request?.method === "memory.blobs") {
        blobsArrived();
        await blobsGate;
      }
    },
  });
  try {
    write(w.at(A), "MEMORY.md", "- from A\n");
    write(w.at(B), "skills/alpha/SKILL.md", "---\nname: alpha\n---\n- from B\n");
    const leveling = w.level(A);
    await blobsStarted;
    // While A is blocked waiting for B's memory.blobs over the mesh, C's memory.get must not deadlock behind it.
    const got = await w.at(A).sync.handle(C, { method: "memory.get" }, "w");
    assert.ok(got.files["MEMORY.md"], "C's memory.get completed while B's memory.blobs was still in flight");
    releaseBlobs();
    await leveling;
    assert.equal(read(w.at(A), "skills/alpha/SKILL.md"), "---\nname: alpha\n---\n- from B\n");
  } finally {
    releaseBlobs();
    await w.done();
  }
});

test("unchanged and superseded files skip decide IPC and clean skills skip repeat asides IPC", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "MEMORY.md", "- shared\n");
    for (let i = 0; i < 30; i++) {
      write(w.at(A), `skills/s${String(i).padStart(2, "0")}/SKILL.md`, `---\nname: s${i}\n---\n- body ${i}\n`);
    }
    await w.level(A, B);
    // Steady-state re-level with 31 unchanged files: zero decide and zero asides IPC calls.
    readerTelemetry.resetForTest();
    await w.level(A);
    const steadyOps = memoryOpsCount();
    assert.ok(steadyOps <= 4, `expected <= 4 memory IPC ops on steady-state 31-file sync (scans only), got ${steadyOps}`);

    // Edit 1 file on A so B holds its older ancestor (superseded by A's prev): A skips decide for all 31 files.
    write(w.at(A), "skills/s00/SKILL.md", "---\nname: s0\n---\n- body 0 updated\n");
    readerTelemetry.resetForTest();
    await w.level(A);
    const deltaOps = memoryOpsCount();
    assert.ok(deltaOps <= 12, `expected <= 12 memory IPC ops when syncing 1 changed file out of 31, got ${deltaOps}`);
    assert.equal(read(w.at(B), "skills/s00/SKILL.md"), "---\nname: s0\n---\n- body 0 updated\n");
  } finally {
    await w.done();
  }
});

test("concurrent memory.get burst coalesces disk scans while sequential edits stay linearizable", async () => {
  const w = world([A, B]);
  try {
    write(w.at(A), "MEMORY.md", "- v1\n");
    for (let i = 0; i < 10; i++) {
      write(w.at(A), `skills/k${i}/SKILL.md`, `---\nname: k${i}\n---\n- k${i}\n`);
    }
    await w.at(A).sync.handle(B, { method: "memory.get" }, "w");

    readerTelemetry.resetForTest();
    const burst = await Promise.all(
      Array.from({ length: 12 }, () => w.at(A).sync.handle(B, { method: "memory.get" }, "w")),
    );
    const burstOps = memoryOpsCount();
    assert.ok(burstOps <= 2, `expected <= 2 memory IPC ops for 12 concurrent memory.get calls, got ${burstOps}`);
    const expectedHash = createHash("sha256").update("- v1\n").digest("hex");
    for (const ans of burst) assert.equal(ans.files["MEMORY.md"]?.hash, expectedHash);

    // Sequential write followed by memory.get must still observe the new edit immediately.
    write(w.at(A), "MEMORY.md", "- v2\n");
    const afterEdit = await w.at(A).sync.handle(B, { method: "memory.get" }, "w");
    assert.equal(afterEdit.files["MEMORY.md"]?.hash, createHash("sha256").update("- v2\n").digest("hex"));
  } finally {
    await w.done();
  }
});

test("inbound memory.put propagates to a third live peer and still delegates revert-cycle records to decide", async () => {
  let propagated: (() => void) | null = null;
  const doneProp = new Promise<void>((r) => (propagated = r));
  const w = world([A, B, C], {
    live: [B],
    answered: (request, to) => {
      if (to === C && request?.method === "memory.put" && request.files?.["MEMORY.md"]) propagated?.();
    },
  });
  try {
    w.at(B).sync.start();
    await w.at(B).sync.written();
    const v1 = "- v1\n";
    const h1 = createHash("sha256").update(v1).digest("hex");
    await w.at(B).sync.handle(
      A,
      {
        method: "memory.put",
        files: { "MEMORY.md": { hash: h1, at: 10, by: A, prev: [], size: v1.length, mode: 0o644 } },
        blobs: { [h1]: Buffer.from(v1).toString("base64") },
      },
      "w",
    );
    await doneProp;
    assert.equal(read(w.at(C), "MEMORY.md"), v1);
    await w.at(B).sync.stop();
    await w.settle();

    // Revert-cycle check: both mine.prev contains rec.hash AND rec.prev contains mine.hash -> decide returns Take.
    const v2 = "- v2\n";
    const h2 = createHash("sha256").update(v2).digest("hex");
    await w.at(A).sync.handle(
      B,
      {
        method: "memory.put",
        files: { "MEMORY.md": { hash: h2, at: 20, by: B, prev: [h1], size: v2.length, mode: 0o644 } },
        blobs: { [h2]: Buffer.from(v2).toString("base64") },
      },
      "w",
    );
    assert.equal(read(w.at(A), "MEMORY.md"), v2);
    // Now B reverts back to h1 with prev: [h2] (so A's prev=[h1] contains rec.hash AND rec.prev=[h2] contains mine.hash).
    await w.at(A).sync.handle(
      B,
      {
        method: "memory.put",
        files: { "MEMORY.md": { hash: h1, at: 30, by: B, prev: [h2], size: v1.length, mode: 0o644 } },
        blobs: { [h1]: Buffer.from(v1).toString("base64") },
      },
      "w",
    );
    assert.equal(read(w.at(A), "MEMORY.md"), v1, "revert cycle must not be skipped as Keep");
  } finally {
    await w.done();
  }
});

test("coalesced #again updates its look ticket so an edit made during an in-flight look is never missed", async () => {
  const data = mkdtempSync(join(tmpdir(), "memory-again-race-"));
  const home = join(data, "agent");
  mkdirSync(join(home, "skills/s1"), { recursive: true });
  const cloud = Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
    peersCurrent: true,
    lock: null,
    get state() {
      return {
        station: A,
        name: "ccvm",
        workspace: "w",
        workspace_name: "w",
        peers: [{ id: A, name: "ccvm" }, { id: B, name: "Studio" }],
        revocations: [],
        joined: [],
      } as any;
    },
    listen() {
      return () => {};
    },
  })) as Cloud;

  const h = (t: string) => createHash("sha256").update(t).digest("hex");
  const putReq = (text: string, at: number, prev: string[]) => ({
    method: "memory.put",
    files: { "MEMORY.md": { hash: h(text), at, by: B, prev, size: text.length, mode: 0o644 } },
    blobs: { [h(text)]: Buffer.from(text).toString("base64") },
  });

  let projectChangeCount = 0;
  let p1: Promise<any> | null = null;
  let p2: Promise<any> | null = null;
  const sync = new MemorySync({
    data,
    cloud,
    agentHome: () => home,
    still: true,
    watch: () => ({ close() {}, on() {} }),
    ask: async () => ({}),
    onProjectsChanged: () => {
      projectChangeCount++;
      if (projectChangeCount === 1) {
        // p0 is finishing #look (ticket 2, completed still 1). Queue p1 (memory.get) and p2 (memory.put) ahead of the
        // #again #1 that p0's #write will queue next, then dirty MEMORY.md so p0's #write triggers #again #1 with ticket 2.
        p1 = sync.handle(B, { method: "memory.get" }, "w");
        p2 = sync.handle(B, putReq("- remote-p2\n", 200, []), "w");
        writeFileSync(join(home, "MEMORY.md"), "- local-during-p0\n");
        writeFileSync(join(home, "PROJECTS.jsonl"), "{\"name\":\"p1\",\"note\":\"e2\"}\n");
      } else if (projectChangeCount === 2) {
        // p1 has already scanned skills/s1 (ticket 3) while #again #1 is still queued behind p2 with ticket 2.
        // Write Edit 2 to skills/s1 and dirty MEMORY.md so p2's #write triggers #again #2 at ticket 3.
        writeFileSync(join(home, "skills/s1/SKILL.md"), "---\nname: s1\n---\n- edit-2-mid-look\n");
        writeFileSync(join(home, "MEMORY.md"), "- local-during-p1\n");
      }
    },
  });

  try {
    writeFileSync(join(home, "MEMORY.md"), "- v0\n");
    writeFileSync(join(home, "PROJECTS.jsonl"), "{\"name\":\"p1\"}\n");
    writeFileSync(join(home, "skills/s1/SKILL.md"), "---\nname: s1\n---\n- s0\n");
    await sync.handle(B, { method: "memory.get" }, "w");
    assert.equal(projectChangeCount, 0);

    // Edit 1 on PROJECTS.jsonl so p0's #look fires onProjectsChanged #1.
    writeFileSync(join(home, "PROJECTS.jsonl"), "{\"name\":\"p1\",\"note\":\"e1\"}\n");
    const p0 = sync.handle(B, putReq("- remote-p0\n", 100, [h("- v0\n")]), "w");
    await p0;
    assert.ok(p1 && p2, "onProjectsChanged #1 must have queued p1 and p2");
    await Promise.all([p1, p2]);
    await sync.written();
    assert.equal(projectChangeCount, 2);

    // Inspect persisted ws.json directly (without triggering another memory.get scan):
    // #again must have re-scanned at ticket 4 and recorded edit-2-mid-look.
    const kept = JSON.parse(readFileSync(join(data, "share", "memory", "w.json"), "utf8"));
    assert.equal(
      kept.files["skills/s1/SKILL.md"]?.hash,
      h("---\nname: s1\n---\n- edit-2-mid-look\n"),
      "edit made during an in-flight look must be picked up by the coalesced #again scan",
    );
  } finally {
    await sync.stop();
    rmSync(data, { recursive: true, force: true });
  }
});
