// Real-binary `stillfail-pion` subprocess parity suite (zero npm deps; Node built-ins only):
// - `station/test/carry-walk-bounded.test.ts` (counted-look tree fixture via `--builder replica-carry` + exact reference parity)
// - `station/test/backfill-priority.test.ts` (read-only `--builder usage-check` refusal without waiting + permit owner isolation & foreground priority)
// - `station/test/requested-builder-permit.test.ts` (cross-process permit handoff across two live `--builder turn-counts` processes when first exits after second took permit)
// - `station/test/sandbox-name-builder.test.ts` (live `--builder session-backfill` sandbox/sandbox-off under BEGIN IMMEDIATE contention, disable/repair prune, re-enable, and restart)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { keyPart, sandboxName } from "../../../../station/src/agents/sandbox-name.ts";
import { giveBackfill, releaseStoppedBackfill, takeBackfill } from "../../../../station/src/store/backfill.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n";

function hostTarget(): string {
  if (process.platform === "darwin" && process.arch === "arm64") return "darwin-arm64";
  if (process.platform === "linux" && process.arch === "x64") return "linux-x64";
  if (process.platform === "linux" && process.arch === "arm64") return "linux-arm64";
  if (process.platform === "win32" && process.arch === "x64") return "win32-x64";
  if (process.platform === "win32" && process.arch === "arm64") return "win32-arm64";
  return `${process.platform}-${process.arch}`;
}

function resolvePionReader(): string {
  const envBin = process.env.STILLFAIL_PION_READER;
  if (envBin && existsSync(envBin)) return envBin;
  const target = hostTarget();
  const ext = process.platform === "win32" ? ".exe" : "";
  const localBuild = join(REPO, "pion/station/_build", `stillfail-pion-${target}${ext}`);
  if (existsSync(localBuild)) return localBuild;
  const res = spawnSync(process.execPath, [join(REPO, "scripts/native.ts"), "path", "pion-reader", target], {
    cwd: REPO,
    encoding: "utf8",
  });
  if (res.status === 0) {
    const cand = join(res.stdout.trim(), `stillfail-pion${ext}`);
    if (existsSync(cand)) return cand;
  }
  throw new Error(`stillfail-pion binary not found for ${target}`);
}

class LineChild {
  readonly child: ReturnType<typeof spawn>;
  private buf = Buffer.alloc(0);
  private waiters: Array<{ resolve: (v: string | null) => void; timer: ReturnType<typeof setTimeout> }> = [];
  private closed = false;
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
  private stderrChunks: Buffer[] = [];

  constructor(bin: string, args: string[]) {
    this.child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr!.on("data", (c: Buffer) => this.stderrChunks.push(c));
    this.child.stdout!.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      this.pump();
    });
    this.exitPromise = new Promise((resolveExit) => {
      this.child.on("close", (code, signal) => {
        this.closed = true;
        this.pump();
        while (this.waiters.length > 0) {
          const w = this.waiters.shift()!;
          clearTimeout(w.timer);
          w.resolve(null);
        }
        resolveExit({ code, signal, stderr: Buffer.concat(this.stderrChunks).toString("utf8") });
      });
    });
  }

  private pump(): void {
    while (this.waiters.length > 0) {
      const idx = this.buf.indexOf(0x0a);
      if (idx < 0) break;
      const line = this.buf.subarray(0, idx).toString("utf8");
      this.buf = this.buf.subarray(idx + 1);
      const w = this.waiters.shift()!;
      clearTimeout(w.timer);
      w.resolve(line);
    }
  }

  writeJson(obj: unknown): void {
    this.child.stdin!.write(`${JSON.stringify(obj)}\n`);
  }

  nextLine(timeoutMs = 10_000): Promise<string | null> {
    if (this.waiters.length === 0) {
      const idx = this.buf.indexOf(0x0a);
      if (idx >= 0) {
        const line = this.buf.subarray(0, idx).toString("utf8");
        this.buf = this.buf.subarray(idx + 1);
        return Promise.resolve(line);
      }
      if (this.closed) return Promise.resolve(null);
    }
    return new Promise((resolveLine, rejectLine) => {
      const timer = setTimeout(() => rejectLine(new Error("timed out waiting for stdout line")), timeoutMs);
      this.waiters.push({ resolve: resolveLine, timer });
      this.pump();
    });
  }

  async askJson(obj: unknown): Promise<any> {
    this.writeJson(obj);
    const line = await this.nextLine();
    assert.notEqual(line, null, "expected JSON line from child");
    return JSON.parse(line!);
  }

  async finish(): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
    this.child.stdin!.end();
    return this.exitPromise;
  }

  async kill(sig: NodeJS.Signals = "SIGKILL"): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
    if (!this.closed) this.child.kill(sig);
    return this.exitPromise;
  }
}

function putFile(path: string, text = "x\n"): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

// Pure reference walk for the carry-walk-bounded fixture (mirrors station/test/carry-reference.ts + footprint-reference.ts).
function referenceWalkWorkspace(ws: string): string[] {
  const ANY_NAME_DEPTH = 3;
  const out: string[] = [];
  function isRebuiltOfAnyName(dir: string, entries: Array<{ name: string; isDir: boolean }>): boolean {
    const names = new Set(entries.map((e) => e.name));
    if (names.has("Build") && entries.some((e) => e.name === "Build" && e.isDir)) {
      if (existsSync(join(dir, "Build", "Products")) && existsSync(join(dir, "Build", "Intermediates.noindex"))) return true;
    }
    if (names.has("CACHEDIR.TAG") && names.has(".rustc_info.json")) {
      const head = readFileSync(join(dir, "CACHEDIR.TAG"), "utf8");
      if (head.startsWith("Signature: 8a477f597d28d172789f06886806bc55")) return true;
    }
    if (names.has("pyvenv.cfg") && (names.has("bin") || names.has("Scripts")) && (names.has("lib") || names.has("Lib"))) {
      const head = readFileSync(join(dir, "pyvenv.cfg"), "utf8");
      if (/^\s*home\s*=\s*\S/m.test(head)) return true;
    }
    return false;
  }
  function isRebuiltByName(name: string, siblings: Set<string>): boolean {
    if (name === "_build" && (siblings.has("moon.mod.json") || siblings.has("moon.mod") || siblings.has("moon.pkg") || siblings.has("mix.exs"))) return true;
    if (name === ".mooncakes" && (siblings.has("moon.mod.json") || siblings.has("moon.mod"))) return true;
    if (name === "deps" && siblings.has("mix.exs")) return true;
    return false;
  }
  function walk(dir: string, depth: number): void {
    const ents = readdirSync(dir, { withFileTypes: true }).map((d) => ({ name: d.name, isDir: d.isDirectory() }));
    if (depth > 0 && depth <= ANY_NAME_DEPTH && isRebuiltOfAnyName(dir, ents)) return;
    const siblings = new Set(ents.map((e) => e.name));
    for (const e of ents) {
      const full = join(dir, e.name);
      if (e.isDir) {
        if (!isRebuiltByName(e.name, siblings)) walk(full, depth + 1);
      } else if (lstatSync(full).isFile()) {
        out.push(full.slice(ws.length + 1));
      }
    }
  }
  walk(ws, 0);
  return out.sort();
}

test("parity(carry-walk-bounded): live --builder replica-carry counted-look tree fixture matches exact disk-look bounds and reference files", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "sf-carry-walk-"));
  try {
    const dbPath = join(dir, "stillfail.db");
    const ws = join(dir, "sessions", "chat", "chat_w", "workspace");
    mkdirSync(ws, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE sessions(key TEXT PRIMARY KEY, connect TEXT NOT NULL, scope TEXT NOT NULL, runtime TEXT NOT NULL, original_runtime TEXT, profile TEXT NOT NULL, workspace TEXT NOT NULL, cwd TEXT, runtime_session_id TEXT, token TEXT NOT NULL, created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, archived_at INTEGER, ws TEXT);
      CREATE TABLE runtime_sessions(session_key TEXT NOT NULL, id TEXT NOT NULL, profile TEXT, at INTEGER NOT NULL, runtime TEXT, PRIMARY KEY(session_key, id));
      INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('chat:w','chat','chat:w','claude','default','${ws.replaceAll("'", "''")}','tok-w',1,1,'wshome');
    `);
    db.close();

    // Ordinary room: 30 directories of 5 files
    for (let d = 0; d < 30; d++) {
      for (let f = 0; f < 5; f++) putFile(join(ws, `d${d}`, "sub", `f${f}.txt`));
    }
    // Xcode DerivedData near top & deep; Cargo target; Python venv & bare pyvenv.cfg; MoonBit & Elixir
    for (const at of ["ios-dd", "a/b/c/d/dd"]) {
      putFile(join(ws, at, "Build", "Products", "app"));
      putFile(join(ws, at, "Build", "Intermediates.noindex", "o"));
    }
    putFile(join(ws, "rs-out", "CACHEDIR.TAG"), TAG);
    putFile(join(ws, "rs-out", ".rustc_info.json"), "{}");
    putFile(join(ws, "rs-out", "debug", "app"));
    putFile(join(ws, "py-venv", "pyvenv.cfg"), "home = /usr/bin\n");
    putFile(join(ws, "py-venv", "bin", "python"), "x");
    putFile(join(ws, "py-venv", "lib", "site.py"), "x");
    putFile(join(ws, "py-cfg-only", "pyvenv.cfg"), "home = /usr/bin\n");
    putFile(join(ws, "mb", "moon.mod.json"), "{}");
    putFile(join(ws, "mb", "_build", "main.wasm"));
    putFile(join(ws, "mb", ".mooncakes", "x.mbt"));
    putFile(join(ws, "mb-new", "moon.mod"), 'name: "demo"\n');
    putFile(join(ws, "mb-new", "_build", "main.wasm"));
    putFile(join(ws, "mb-new", ".mooncakes", "x.mbt"));
    putFile(join(ws, "mb-pkg", "moon.pkg"), "import {}\n");
    putFile(join(ws, "mb-pkg", "_build", "pkg.o"));
    putFile(join(ws, "ex", "mix.exs"));
    putFile(join(ws, "ex", "deps", "jason", "mix.exs"));

    const shellDir = join(dir, "shell");
    mkdirSync(shellDir, { recursive: true });
    const p = new LineChild(bin, ["--builder", "replica-carry", "--shell-dir", shellDir]);
    const resp = await p.askJson({
      op: "gather",
      count: true,
      dataDir: dir,
      db: dbPath,
      ws: "wshome",
      home: true,
      scratch: join(dir, "scratch"),
      agent: null,
      keys: ["chat:w"],
      own: [],
    });
    const ex = await p.finish();
    assert.equal(ex.code, 0, `replica-carry exit code: ${ex.code}, stderr: ${ex.stderr}`);
    assert.equal(resp.error, undefined, `replica-carry error: ${JSON.stringify(resp)}`);
    const g = resp.answer;
    assert.ok(Array.isArray(g.looked), "count:true must return looked array");

    const under: Array<[string, string]> = g.looked.filter(([, fp]: [string, string]) => fp.startsWith(`${ws}/`));
    const by = (k: string) => under.filter(([kind]) => kind === k).map(([, fp]) => fp.slice(ws.length + 1));

    assert.deepEqual(by("fs.stat").sort(), ["ios-dd/Build/Intermediates.noindex", "ios-dd/Build/Products"]);
    assert.deepEqual(by("fs.read").sort(), ["py-venv/pyvenv.cfg", "rs-out/CACHEDIR.TAG"]);

    const index = JSON.parse(readFileSync(g.index, "utf8"));
    const carried: Array<{ path: string; hash?: string }> = [];
    for (const s of index.sessions) {
      for (const line of readFileSync(s.at, "utf8").split("\n").filter(Boolean)) carried.push(JSON.parse(line));
    }
    const files = carried.filter((f) => typeof f.hash === "string").map((f) => f.path.slice(ws.length + 1));
    assert.ok(files.includes("a/b/c/d/dd/Build/Products/app"), "deep under room is carried");
    assert.ok(files.includes("py-cfg-only/pyvenv.cfg"), "bare pyvenv.cfg stays carried without reading it");
    for (const left of [
      "ios-dd/", "rs-out/", "py-venv/",
      "mb/_build/", "mb/.mooncakes/", "mb-new/_build/", "mb-new/.mooncakes/", "mb-pkg/_build/", "ex/deps/",
    ]) {
      assert.ok(!files.some((f) => f.startsWith(left)), `${left} must stay behind`);
    }
    assert.equal(by("fs.hash").length, files.length, "one fs.hash per carried file");
    assert.equal(by("fs.lstat").length, files.length, "one fs.lstat per carried file, none for dirs");
    const listed = by("fs.readdir");
    assert.equal(listed.length, new Set(listed).size, "each directory listed once");
    assert.ok(
      listed.includes("ios-dd") && listed.includes("rs-out") && listed.includes("py-venv") &&
      !listed.includes("ios-dd/Build") && !listed.includes("py-venv/bin") && !listed.includes("mb/_build"),
      "marker dirs listed once, rebuildable children never listed",
    );
    assert.deepEqual(files.sort(), referenceWalkWorkspace(ws), "replica-carry matches reference walk 1:1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parity(backfill-priority & requested-builder-permit): read-only usage-check answers immediately, permit owner isolation, and cross-process turn-counts permit handoff", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "sf-permit-handoff-"));
  try {
    const dbPath = join(dir, "stillfail.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE sessions(key TEXT PRIMARY KEY, connect TEXT NOT NULL, scope TEXT NOT NULL, runtime TEXT NOT NULL, profile TEXT NOT NULL, workspace TEXT NOT NULL, token TEXT NOT NULL, created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, ws TEXT);
      CREATE TABLE session_turns(session TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE session_turns_guard(session TEXT PRIMARY KEY, token TEXT NOT NULL, boundary_at INTEGER NOT NULL, boundary_rowid INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE turns(session_key TEXT NOT NULL, id INTEGER NOT NULL, state TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, PRIMARY KEY(session_key, id));
      CREATE INDEX turns_by_session ON turns(session_key, started_at);
      CREATE TABLE remote_run_progress(id INTEGER PRIMARY KEY CHECK(id=1), done INTEGER NOT NULL);
      INSERT INTO remote_run_progress(id, done) VALUES(1, 1);
      CREATE TABLE usage_chat_progress(id INTEGER PRIMARY KEY CHECK(id=1), done INTEGER NOT NULL);
      INSERT INTO usage_chat_progress(id, done) VALUES(1, 0);
      CREATE TABLE usage_chat_dirty(session TEXT PRIMARY KEY);
      CREATE TABLE usage_chat_dirty_scope(session TEXT NOT NULL, kind INTEGER NOT NULL, ws TEXT NOT NULL);
      INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at,ws) VALUES('a','chat','a','claude','p','/w','ta',1,1,'w'),('b','chat','b','claude','p','/w','tb',2,2,'w'),('c','chat','c','claude','p','/w','tc',3,3,'w');
      INSERT INTO turns(session_key,id,state,started_at,ended_at) VALUES('a',1,'completed',1,1),('b',1,'completed',2,2),('c',1,'completed',3,3);
    `);
    db.close();

    // 1. Read-only --builder usage-check answers immediately when usage_chat_progress.done = 0
    const pCheck = new LineChild(bin, ["--builder", "usage-check", "--db", dbPath]);
    const checkAns = await pCheck.askJson({ id: 1, chats: null });
    assert.deepEqual(checkAns, { id: 1, error: "historical chat and card statistics are unavailable" });
    assert.equal((await pCheck.finish()).code, 0);

    // 2. Shared permit owner isolation + foreground priority
    const priorityBuf = new SharedArrayBuffer(8);
    const permit = new Int32Array(priorityBuf);
    assert.equal(takeBackfill(permit, 1), true);
    assert.equal(takeBackfill(permit, 2), false);
    releaseStoppedBackfill(priorityBuf, 2);
    assert.equal(takeBackfill(permit, 2), false, "stopping non-owner must not clear owner 1 permit");
    releaseStoppedBackfill(priorityBuf, 1);
    assert.equal(takeBackfill(permit, 2), true, "stopping owner 1 releases permit");
    giveBackfill(permit, 2);
    Atomics.store(permit, 0, 1);
    assert.equal(takeBackfill(permit, 1), false, "foreground write takes priority over backfill");
    Atomics.store(permit, 0, 0);

    // Helper to drive one `turn-counts` batch while holding `owner`'s permit slot.
    const stepBatch = async (proc: LineChild, session: string, owner: number): Promise<boolean> => {
      proc.writeJson({ session });
      while (true) {
        const msg = JSON.parse((await proc.nextLine())!);
        if (msg.take === true) {
          assert.equal(takeBackfill(permit, owner), true, `owner ${owner} must acquire permit`);
          proc.writeJson({ permit: true });
          continue;
        }
        if (msg.give === true) {
          giveBackfill(permit, owner);
          continue;
        }
        giveBackfill(permit, owner);
        assert.equal(msg.error, undefined, `unexpected error: ${JSON.stringify(msg)}`);
        return msg.done === true;
      }
    };

    // 3. Two real `--builder turn-counts` processes sharing one permit slot:
    //    first finishes 'a' and is released idle; second starts 'b' and acquires permit (owner=2);
    //    first then exits and runs releaseStoppedBackfill(priorityBuf, 1);
    //    permit[1] MUST remain 2 until second completes 'b' and gives it back, after which 'c' succeeds.
    const first = new LineChild(bin, ["--builder", "turn-counts", "--db", dbPath]);
    let doneA = false;
    for (let i = 0; i < 8 && !doneA; i++) doneA = await stepBatch(first, "a", 1);
    assert.equal(doneA, true, "first builder finished 'a'");
    assert.equal(Atomics.load(permit, 1), 0, "permit released after first batch");

    // Start second builder for 'b' BEFORE first exits (simulating trimIdle + immediate new request)
    const second = new LineChild(bin, ["--builder", "turn-counts", "--db", dbPath]);
    second.writeJson({ session: "b" });
    assert.deepEqual(JSON.parse((await second.nextLine())!), { take: true });
    assert.equal(takeBackfill(permit, 2), true);
    assert.equal(Atomics.load(permit, 1), 2, "second builder holds permit (owner=2)");

    // Now first exits and its exit handler releases owner=1
    assert.equal((await first.finish()).code, 0);
    releaseStoppedBackfill(priorityBuf, 1);
    assert.equal(Atomics.load(permit, 1), 2, "first exit must leave second builder's permit intact");

    // Grant permit to second; second finishes its batch and releases permit (owner=2), then drains 'b'
    second.writeJson({ permit: true });
    let doneB = false;
    while (true) {
      const msg = JSON.parse((await second.nextLine())!);
      if (msg.give === true) { giveBackfill(permit, 2); continue; }
      giveBackfill(permit, 2);
      assert.equal(msg.error, undefined);
      doneB = msg.done === true;
      break;
    }
    assert.equal(Atomics.load(permit, 1), 0, "second builder released permit on answer");
    for (let i = 0; i < 8 && !doneB; i++) doneB = await stepBatch(second, "b", 2);
    assert.equal(doneB, true, "second builder finished 'b'");
    assert.equal(Atomics.load(permit, 1), 0);

    // Follow-up batch 'c' acquires and releases cleanly
    let doneC = false;
    for (let i = 0; i < 8 && !doneC; i++) doneC = await stepBatch(second, "c", 2);
    assert.equal(doneC, true, "second builder finished 'c'");
    assert.equal(Atomics.load(permit, 1), 0);
    assert.equal((await second.finish()).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parity(sandbox-name-builder): live --builder session-backfill sandbox/sandbox-off under BEGIN IMMEDIATE lock, disable/repair prune, and restart", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "sf-sandbox-sub-"));
  try {
    const dbPath = join(dir, "stillfail.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE sessions(key TEXT PRIMARY KEY, connect TEXT NOT NULL, scope TEXT NOT NULL, runtime TEXT NOT NULL, profile TEXT NOT NULL, workspace TEXT NOT NULL, token TEXT NOT NULL, created_at INTEGER NOT NULL, last_active_at INTEGER NOT NULL, archived_at INTEGER, ws TEXT);
    `);
    const insert = db.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES(?,'connected','thread','claude','default','.',?,0,0)");
    insert.run("before", "tok-before");

    // 1. Foreground writer holds BEGIN IMMEDIATE with uncommitted "held": worker yields {done:false} (SQLITE_BUSY), then finishes after COMMIT.
    const writer = new DatabaseSync(dbPath);
    writer.exec("BEGIN IMMEDIATE");
    writer.prepare("INSERT INTO sessions(key,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES(?,'connected','thread','claude','default','.',?,0,0)").run("held", "tok-held");

    const w1 = new LineChild(bin, ["--builder", "session-backfill", "--db", dbPath]);
    const busyAns = await w1.askJson({ kind: "sandbox" });
    assert.deepEqual(busyAns, { done: false }, "sandbox backfill under BEGIN IMMEDIATE must yield {done:false} without error");
    writer.exec("COMMIT");
    writer.close();

    let done = false;
    for (let i = 0; i < 16; i++) {
      const step = await w1.askJson({ kind: "sandbox" });
      assert.equal(step.error, undefined);
      if (step.done === true) { done = true; break; }
    }
    assert.equal(done, true, "sandbox backfill completes after COMMIT");
    const heldRow = db.prepare("SELECT session FROM sandbox_name_rows WHERE name = ?").get(sandboxName(keyPart("held"))) as { session: string } | undefined;
    assert.equal(heldRow?.session, "held");

    // 2. Disable via sandbox-off, mutate sessions while off (delete before, add later), then re-enable to repair & prune.
    assert.deepEqual(await w1.askJson({ kind: "sandbox-off" }), { done: true });
    assert.equal((db.prepare("SELECT enabled FROM sandbox_name_meta WHERE id = 1").get() as { enabled: number }).enabled, 0);
    db.prepare("DELETE FROM sessions WHERE key = ?").run("before");
    insert.run("later", "tok-later");

    // 3. Kill worker and restart a new --builder session-backfill process to verify clean restart & repair.
    await w1.kill("SIGKILL");
    const w2 = new LineChild(bin, ["--builder", "session-backfill", "--db", dbPath]);
    let done2 = false;
    for (let i = 0; i < 16; i++) {
      const step = await w2.askJson({ kind: "sandbox" });
      assert.equal(step.error, undefined);
      if (step.done === true) { done2 = true; break; }
    }
    assert.equal(done2, true, "restarted sandbox worker repairs lookup");
    assert.equal((db.prepare("SELECT enabled FROM sandbox_name_meta WHERE id = 1").get() as { enabled: number }).enabled, 1);
    assert.equal(db.prepare("SELECT session FROM sandbox_name_rows WHERE name = ?").get(sandboxName(keyPart("before"))), undefined, "pruned deleted before");
    assert.equal((db.prepare("SELECT session FROM sandbox_name_rows WHERE name = ?").get(sandboxName(keyPart("later"))) as { session: string } | undefined)?.session, "later");

    assert.equal((await w2.finish()).code, 0);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
