// Real-binary Pion subprocess parity suite for `stillfail-pion` (zero npm deps; Node built-ins only):
// - reader-contract-footprint.test.ts (invalid non-UTF-8 raw POSIX filenames + CJK rebuildable)
// - mb-reader-changed.test.ts (client/core-ts SHAPES RuntimeKind walk + live --data changed runtime projection)
// - mb-reader-line-separators.test.ts (live --data U+2028/U+2029 bytes + every-cut-point & byte-by-byte framing)
// - mb-reader.test.ts (live --data ready, unknown op 500 refusal, missing-DB checkpoint error recovery, clean exit)
// - builders-index.test.ts (live --builder search-scope SIGKILL mid-run restart 0-diff)
// - builders-recent.test.ts / mb-recent-chat.test.ts (live --builder recent-chat SIGKILL restart 0-diff + invalid scope)
// - builders-front.test.ts (live OS TCP --builder forward half-close, stdin EOF survival, --listen-fd)
// - packed-builder.test.ts (live --builder packed malformed stdin JSON isolation + workspace.pack/file)
// - builders-usage.test.ts (live --builder usage-counter JSONL counting + append resume)
// - mb-reader-timeline.test.ts (live --data timeline + transcript-marks/<sha1>.json persistence & reload)

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SHAPES } from "../../../../client/core-ts/src/shapes/schema.ts";
import {
  SCHEMA,
  SCHEMA_VERSION,
  addArchiveColumns,
  addAutoTitleColumns,
  addCardOutcomes,
  addClientColumn,
  addConvColumn,
  addDefaultHidden,
  addDeferredFileColumns,
  addEditIndex,
  addJobRanAtColumn,
  addLedColumn,
  addLeftColumn,
  addLetterColumn,
  addLetters,
  addListState,
  addOpenerTitle,
  addPendingCards,
  addPendingSystemCards,
  addProjectColumns,
  addQueueColumns,
  addRuntimeSessionRuntime,
  addSessionTurns,
  addShareThreadColumn,
  addSizeColumn,
  addSmallJobColumn,
  addTellIndexes,
  addThreadIndexes,
  addThreadLinksColumn,
  addUsageColumns,
  addUsageCompactions,
  addUsageTotals,
  addWaitWatchColumn,
  addWatchColumn,
  addWorkspaceColumns,
} from "../../../../station/src/store/schema.ts";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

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

function openSeedDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  db.exec(SCHEMA);
  addWorkspaceColumns(db);
  addArchiveColumns(db);
  addAutoTitleColumns(db);
  addClientColumn(db);
  addConvColumn(db);
  addDefaultHidden(db);
  addDeferredFileColumns(db);
  addEditIndex(db);
  addJobRanAtColumn(db);
  addLedColumn(db);
  addLeftColumn(db);
  addLetterColumn(db);
  addLetters(db);
  addListState(db);
  addOpenerTitle(db);
  addPendingCards(db);
  addPendingSystemCards(db);
  addProjectColumns(db);
  addQueueColumns(db);
  addRuntimeSessionRuntime(db);
  addSessionTurns(db);
  addShareThreadColumn(db);
  addSizeColumn(db);
  addSmallJobColumn(db);
  addTellIndexes(db);
  addThreadIndexes(db);
  addThreadLinksColumn(db);
  addUsageColumns(db);
  addUsageCompactions(db);
  addUsageTotals(db);
  addWaitWatchColumn(db);
  addWatchColumn(db);
  addCardOutcomes(db);
  db.exec(`PRAGMA user_version=${SCHEMA_VERSION};`);
  return db;
}

type Waiter =
  | { kind: "line"; resolve: (v: string | null) => void; timer: ReturnType<typeof setTimeout> }
  | { kind: "bytes"; count: number; resolve: (v: Buffer | null) => void; timer: ReturnType<typeof setTimeout> };

class LineProc {
  readonly child: ReturnType<typeof spawn>;
  private buf = Buffer.alloc(0);
  private waiters: Waiter[] = [];
  private closed = false;
  private exitP: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>;
  private errChunks: Buffer[] = [];

  constructor(bin: string, args: string[], extraFd?: number) {
    const stdio: any = extraFd !== undefined ? ["pipe", "pipe", "pipe", extraFd] : ["pipe", "pipe", "pipe"];
    this.child = spawn(bin, args, { stdio });
    this.child.stderr!.on("data", (c: Buffer) => this.errChunks.push(c));
    this.child.stdout!.on("data", (c: Buffer) => {
      this.buf = Buffer.concat([this.buf, c]);
      this.pump();
    });
    this.exitP = new Promise((res) => {
      this.child.on("close", (code, signal) => {
        this.closed = true;
        this.pump();
        while (this.waiters.length > 0) {
          const w = this.waiters.shift()!;
          clearTimeout(w.timer);
          w.resolve(null);
        }
        res({ code, signal, stderr: Buffer.concat(this.errChunks).toString("utf8") });
      });
    });
  }

  private pump(): void {
    while (this.waiters.length > 0) {
      const w = this.waiters[0]!;
      if (w.kind === "line") {
        const i = this.buf.indexOf(0x0a);
        if (i < 0) break;
        const line = this.buf.subarray(0, i).toString("utf8");
        this.buf = this.buf.subarray(i + 1);
        this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(line);
      } else {
        if (this.buf.length < w.count) break;
        const slice = Buffer.from(this.buf.subarray(0, w.count));
        this.buf = this.buf.subarray(w.count);
        this.waiters.shift();
        clearTimeout(w.timer);
        w.resolve(slice);
      }
    }
  }

  write(s: string): void {
    this.child.stdin!.write(s);
  }

  endStdin(): void {
    this.child.stdin!.end();
  }

  nextLine(ms = 10_000): Promise<string | null> {
    const i = this.buf.indexOf(0x0a);
    if (i >= 0) {
      const line = this.buf.subarray(0, i).toString("utf8");
      this.buf = this.buf.subarray(i + 1);
      return Promise.resolve(line);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for line (stderr=${Buffer.concat(this.errChunks).toString("utf8")})`)), ms);
      this.waiters.push({ kind: "line", resolve, timer });
    });
  }

  nextBytes(count: number, ms = 10_000): Promise<Buffer | null> {
    if (this.buf.length >= count) {
      const slice = Buffer.from(this.buf.subarray(0, count));
      this.buf = this.buf.subarray(count);
      return Promise.resolve(slice);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${count} bytes`)), ms);
      this.waiters.push({ kind: "bytes", count, resolve, timer });
    });
  }

  async readDataAnswer(): Promise<{ head: any; body: Buffer | null }> {
    const line = await this.nextLine();
    assert.ok(line !== null, "expected reader head line");
    const head = JSON.parse(line);
    if (typeof head.bytes === "number") {
      const body = await this.nextBytes(head.bytes);
      assert.ok(body !== null && body.length === head.bytes, "expected full reader body");
      return { head, body };
    }
    return { head, body: null };
  }

  exit(): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
    return this.exitP;
  }

  async killAndWait(sig: NodeJS.Signals = "SIGKILL"): Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }> {
    if (this.child.exitCode === null) this.child.kill(sig);
    return this.exitP;
  }
}

function readAllSocket(s: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    s.on("data", (c: Buffer) => chunks.push(c));
    s.on("end", () => resolve(Buffer.concat(chunks)));
    s.on("error", reject);
  });
}

function dumpTables(dbPath: string, tables: string[]): Record<string, unknown[]> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const out: Record<string, unknown[]> = {};
    for (const t of tables) {
      out[t] = db.prepare(`SELECT * FROM ${t}`).all().map((r) => ({ ...r }));
    }
    return out;
  } finally {
    db.close();
  }
}

test("subprocess(reader-contract-footprint): invalid non-UTF-8 raw POSIX filename and CJK rebuildable parity", async () => {
  const bin = resolvePionReader();
  const root = mkdtempSync(join(tmpdir(), "brp-footprint-"));
  const p = new LineProc(bin, ["--builder", "footprint", "--sep", sep]);
  try {
    mkdirSync(join(root, "中文目录"), { recursive: true });
    writeFileSync(join(root, "中文目录", "测试文件.txt"), Buffer.alloc(8192, 0x41));
    mkdirSync(join(root, "中文项目", "node_modules", "依赖"), { recursive: true });
    writeFileSync(join(root, "中文项目", "node_modules", "依赖", "index.js"), Buffer.alloc(16384, 0x42));
    let createdRaw = false;
    if (process.platform === "linux") {
      const rawDir = Buffer.concat([Buffer.from(root, "utf8"), Buffer.from("/f", "utf8"), Buffer.from([0xff, 0xfe])]);
      mkdirSync(rawDir);
      writeFileSync(Buffer.concat([rawDir, Buffer.from("/data.bin", "utf8")]), Buffer.alloc(32768, 0x43));
      const rawNm = Buffer.concat([rawDir, Buffer.from("/node_modules", "utf8")]);
      mkdirSync(rawNm);
      writeFileSync(Buffer.concat([rawNm, Buffer.from("/dep.js", "utf8")]), Buffer.alloc(16384, 0x44));
      createdRaw = true;
    }
    p.write(JSON.stringify({ path: root, finding: true }) + "\n");
    p.endStdin();
    const line = await p.nextLine();
    assert.ok(line !== null, "expected footprint reply");
    const got = JSON.parse(line);
    const ex = await p.exit();
    assert.equal(ex.code, 0, `footprint exited cleanly: ${ex.stderr}`);
    assert.equal(got.error, undefined);
    assert.equal(got.complete, true, JSON.stringify(got));
    // Compute exact expected bytes via lstatSync (st_blocks * 512 on POSIX, matching footprint.pion across tmpfs/ext4/btrfs/APFS).
    const statBytes = (p: string): number => {
      const st = lstatSync(p);
      return typeof st.blocks === "number" ? st.blocks * 512 : st.size;
    };
    const nmDir = join(root, "中文项目", "node_modules");
    const expectedRebuildBytes =
      statBytes(nmDir) + statBytes(join(nmDir, "依赖")) + statBytes(join(nmDir, "依赖", "index.js"));
    const expectedSize =
      statBytes(root) +
      statBytes(join(root, "中文目录")) +
      statBytes(join(root, "中文目录", "测试文件.txt")) +
      statBytes(join(root, "中文项目")) +
      expectedRebuildBytes;
    assert.equal(got.size, expectedSize, JSON.stringify(got));
    assert.deepEqual(got.rebuild, [[nmDir, expectedRebuildBytes]], JSON.stringify(got));
    if (createdRaw) {
      assert.equal(got.complete, true);
    }
    // Bounded measurement: maxEntries=1 must stop early with complete:false, reason:"entries".
    const pb = new LineProc(bin, ["--builder", "footprint", "--sep", sep]);
    try {
      pb.write(JSON.stringify({ path: root, finding: true, maxEntries: 1 }) + "\n");
      pb.endStdin();
      const bounded = JSON.parse((await pb.nextLine())!);
      assert.equal((await pb.exit()).code, 0);
      assert.equal(bounded.complete, false, JSON.stringify(bounded));
      assert.equal(bounded.reason, "entries", JSON.stringify(bounded));
    } finally {
      await pb.killAndWait("SIGKILL");
    }
  } finally {
    await p.killAndWait("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("subprocess(mb-reader-changed): client/core-ts SHAPES RuntimeKind walk and live --data changed runtime projection", async () => {
  const found: string[] = [];
  const seen = new Set<string>();
  const holds = (ty: unknown, at: string): void => {
    if (ty === "RuntimeKind") return void found.push(at);
    if (typeof ty === "string") {
      if (seen.has(ty)) return;
      seen.add(ty);
      const shape = (SHAPES as Record<string, any>)[ty];
      if (shape?.kind === "struct") for (const f of shape.fields) holds(f.ty, `${ty}.${f.name}`);
      if (shape?.kind === "tagged") for (const [tag, v] of Object.entries(shape.variants)) holds(v, `${ty}<${tag}>`);
      return;
    }
    if (ty !== null && typeof ty === "object") {
      for (const v of Object.values(ty)) (Array.isArray(v) ? v : [v]).forEach((x) => holds(x, at));
    }
  };
  for (const ty of ["Session", "ChatItem", "ChatThread"]) holds(ty, ty);
  assert.deepEqual(found.sort(), ["RowAgent.runtime", "Session.runtime"]);

  const bin = resolvePionReader();
  const data = mkdtempSync(join(tmpdir(), "brp-changed-"));
  const db = openSeedDb(join(data, "stillfail.db"));
  const p = new LineProc(bin, ["--data", data, "--sep", sep]);
  try {
    db.exec(`
      INSERT INTO sessions(key,ws,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES
        ('c1','w','ember','thread','claude','cc','/w','c1',1,500),
        ('g1','w','ember','thread','grok','cc','/w','g1',1,300);
      INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(1,'ember','CHAT','grok','Grok chat',1);
      INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(1,'g1','ember',1);
      INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES
        (1,1,'message','1','person','p@example.com','hi',90),
        (1,2,'message','2','agent','g1','reply',91);
    `);
    const ready = JSON.parse((await p.nextLine())!);
    assert.ok("ready" in ready);
    const viewer = { email: "p@example.com", workspace: "w", home: true };
    p.write(JSON.stringify({ id: 1, op: "changed", args: { op: "sharedChats", args: { viewer, sessions: null, threads: null }, id: "id", held: {}, runtimes: ["claude"] }, lang: "en", names: [], processes: [], clientKeys: [] }) + "\n");
    const ans1 = await p.readDataAnswer();
    const res1 = JSON.parse(ans1.body!.toString("utf8"));
    const grokRow1 = res1.rows.find((r: any) => r.id === "g1");
    assert.ok(grokRow1, JSON.stringify(res1));
    assert.deepEqual(grokRow1?.agents, [], "unsupported grok runtime filtered out of agents");

    p.write(JSON.stringify({ id: 2, op: "changed", args: { op: "sharedChats", args: { viewer, sessions: null, threads: null }, id: "id", held: {}, runtimes: ["claude", "grok"] }, lang: "en", names: [], processes: [], clientKeys: [] }) + "\n");
    const ans2 = await p.readDataAnswer();
    const res2 = JSON.parse(ans2.body!.toString("utf8"));
    const grokRow2 = res2.rows.find((r: any) => r.id === "g1");
    assert.equal(grokRow2?.agents?.length, 1, "grok agent preserved when grok runtime supported");
    assert.equal(grokRow2?.agents?.[0]?.runtime, "grok");
    p.endStdin();
    assert.equal((await p.exit()).code, 0);
  } finally {
    await p.killAndWait("SIGKILL");
    db.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("subprocess(mb-reader-line-separators): live --data U+2028/U+2029 body bytes and exact header bytes framing", async () => {
  const bin = resolvePionReader();
  const data = mkdtempSync(join(tmpdir(), "brp-linesep-"));
  const db = openSeedDb(join(data, "stillfail.db"));
  try {
    db.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(1,'ember','CHAT','c',?,1)").run("Line\u2028separated");
    const texts = ["one\u2028two", "para\u2029graph", "both \u2028\u2029 and \\u2028 written out", "plain"];
    const ins = db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(1,?,'message',?,'person','p@example.com',?,?)");
    texts.forEach((text, i) => ins.run(i + 1, String(i + 1), text, (i + 1) * 10));

    const child = spawn(bin, ["--data", data, "--sep", sep], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout!.on("data", (c: Buffer) => chunks.push(c));
    child.stdin!.write(JSON.stringify({ id: 1, op: "latestMessages", args: { thread: 1, limit: 10 }, lang: "en", names: [], processes: [], clientKeys: [] }) + "\n");
    child.stdin!.end();
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    const raw = Buffer.concat(chunks);
    const firstNl = raw.indexOf(0x0a);
    const secondNl = raw.indexOf(0x0a, firstNl + 1);
    assert.ok(firstNl > 0 && secondNl > firstNl, "expected ready line + answer header line");
    const readyHead = JSON.parse(raw.subarray(0, firstNl).toString("utf8"));
    assert.ok("ready" in readyHead);
    const ansHead = JSON.parse(raw.subarray(firstNl + 1, secondNl).toString("utf8"));
    assert.equal(ansHead.id, 1);
    assert.equal(typeof ansHead.bytes, "number");
    const bodyBuf = raw.subarray(secondNl + 1);
    assert.equal(bodyBuf.length, ansHead.bytes, "body length must match exact header bytes");
    const bodyText = bodyBuf.toString("utf8");
    assert.ok(bodyText.includes("one\u2028two") && bodyText.includes("para\u2029graph"), bodyText);
    const parsedMsgs = JSON.parse(bodyText);
    for (const t of texts) assert.ok(JSON.stringify(parsedMsgs).includes(JSON.stringify(t).slice(1, -1)), t);
  } finally {
    db.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("subprocess(mb-reader): live --data ready handshake, unknown op 500 refusal, missing-DB checkpoint error recovery, clean exit", async () => {
  const bin = resolvePionReader();
  const data = mkdtempSync(join(tmpdir(), "brp-mb-reader-"));
  const p = new LineProc(bin, ["--data", data, "--sep", sep]);
  try {
    const ready = JSON.parse((await p.nextLine())!);
    assert.ok("ready" in ready && typeof ready.ready.loadedMs === "number");
    p.write(JSON.stringify({ id: 7, op: "noSuchRead", args: {}, lang: "en", names: [], processes: [], clientKeys: [] }) + "\n");
    const r1 = JSON.parse((await p.nextLine())!);
    assert.deepEqual(r1, { id: 7, status: 500, error: "no read noSuchRead" });
    p.write(JSON.stringify({ id: 8, op: "checkpoint", args: {}, lang: "en", names: [], processes: [], clientKeys: [] }) + "\n");
    const r2 = JSON.parse((await p.nextLine())!);
    assert.equal(r2.id, 8);
    assert.equal(r2.status, 500);
    assert.equal(typeof r2.error, "string");
    p.endStdin();
    assert.equal((await p.exit()).code, 0);
  } finally {
    await p.killAndWait("SIGKILL");
    rmSync(data, { recursive: true, force: true });
  }
});

test("subprocess(builders-index): live --builder search-scope SIGKILL mid-run restart converges 0-diff", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "brp-search-scope-"));
  const dbRef = join(dir, "ref.db");
  const dbKill = join(dir, "kill.db");
  try {
    const db = openSeedDb(dbRef);
    const insS = db.prepare("INSERT INTO sessions(key,ws,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES(?,?,'ember','thread','claude','cc',?,?,?,?)");
    const insT = db.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(?,'ember','CHAT',?,?,1)");
    const insTS = db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,'ember',1)");
    const insE = db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(?,1,'message',?,'person','p@example.com',?,?)");
    db.exec("BEGIN");
    for (let i = 1; i <= 140; i++) {
      const ws = i % 2 === 0 ? "ws-a" : "ws-b";
      insS.run(`s-${i}`, ws, `/w/${i}`, `s-${i}`, i, i + 10);
      insT.run(i, `t-${i}`, `Chat ${i}`);
      insTS.run(i, `s-${i}`);
      insE.run(i, `ts-${i}`, `hello ${i}`, i + 10);
    }
    db.exec("COMMIT");
    db.close();
    copyFileSync(dbRef, dbKill);

    const runToDone = async (dbPath: string, killAfter?: number): Promise<{ steps: number; sawFalse: boolean; finished: boolean }> => {
      const p = new LineProc(bin, ["--builder", "search-scope", "--db", dbPath]);
      let steps = 0;
      let sawFalse = false;
      let finished = false;
      try {
        while (steps < 200) {
          p.write("{\"scope\":\"all\"}\n");
          const ans = JSON.parse((await p.nextLine())!);
          assert.equal(ans.error, undefined);
          steps++;
          if (ans.done === false) sawFalse = true;
          if (killAfter !== undefined && steps === killAfter) {
            assert.equal(ans.done, false, "SIGKILL must happen mid-run after done:false");
            await p.killAndWait("SIGKILL");
            return { steps, sawFalse, finished };
          }
          if (ans.done === true) {
            finished = true;
            break;
          }
        }
        assert.equal(finished, true, `search-scope must reach done:true within 200 steps (steps=${steps})`);
        p.endStdin();
        assert.equal((await p.exit()).code, 0);
        return { steps, sawFalse, finished };
      } finally {
        await p.killAndWait("SIGKILL");
      }
    };

    const refRes = await runToDone(dbRef);
    assert.ok(refRes.steps >= 3 && refRes.sawFalse && refRes.finished, JSON.stringify(refRes));
    const killRes = await runToDone(dbKill, 1);
    assert.ok(killRes.sawFalse && !killRes.finished);
    const resumeRes = await runToDone(dbKill);
    assert.ok(resumeRes.finished);

    const tables = ["search_scope_meta", "search_scope_members", "search_scope_threads", "search_scope_orphans"];
    assert.deepEqual(dumpTables(dbKill, tables), dumpTables(dbRef, tables), "SIGKILL restart search-scope 0-diff");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(builders-recent & mb-recent-chat): live --builder recent-chat multi-scope SIGKILL restart 0-diff and invalid scope recovery", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "brp-recent-chat-"));
  const dbRef = join(dir, "ref.db");
  const dbKill = join(dir, "kill.db");
  try {
    const db = openSeedDb(dbRef);
    const insS = db.prepare("INSERT INTO sessions(key,ws,connect,scope,runtime,profile,workspace,token,created_at,last_active_at) VALUES(?,?,'ember','thread','claude','cc',?,?,?,?)");
    const insT = db.prepare("INSERT INTO threads(id,surface,channel,thread_ts,title,created_at) VALUES(?,'ember','CHAT',?,?,1)");
    const insTS = db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,?,'ember',1)");
    const insE = db.prepare("INSERT INTO entries(thread,n,kind,ts,author_kind,author,text,at) VALUES(?,1,'message',?,'person','p@example.com',?,?)");
    db.exec("BEGIN");
    for (let i = 1; i <= 90; i++) {
      const ws = i % 3 === 0 ? "A" : i % 3 === 1 ? "B" : null;
      insS.run(`rs-${i}`, ws, `/w/${i}`, `rs-${i}`, i, i + 10);
      insT.run(i, `rt-${i}`, `Recent ${i}`);
      insTS.run(i, `rs-${i}`);
      insE.run(i, `rts-${i}`, `msg ${i}`, i + 20);
    }
    db.exec("COMMIT");
    db.close();
    copyFileSync(dbRef, dbKill);

    const scopes = [JSON.stringify([null, "A"]), JSON.stringify(["B", "A"]), JSON.stringify(["A", "A"])];
    const drive = async (dbPath: string, killAt?: number): Promise<void> => {
      const p = new LineProc(bin, ["--builder", "recent-chat", "--db", dbPath]);
      try {
        if (killAt === undefined) {
          p.write(JSON.stringify({ scope: "[1, 2]" }) + "\n");
          const bad = JSON.parse((await p.nextLine())!);
          assert.deepEqual(bad, { done: false, error: "invalid recent chat scope" });
        }
        let steps = 0;
        let open = [...scopes];
        while (open.length > 0 && steps < 200) {
          const next: string[] = [];
          for (const scope of open) {
            p.write(JSON.stringify({ scope }) + "\n");
            const ans = JSON.parse((await p.nextLine())!);
            assert.equal(ans.error, undefined);
            steps++;
            if (killAt !== undefined && steps === killAt) {
              await p.killAndWait("SIGKILL");
              return;
            }
            if (!ans.done) next.push(scope);
          }
          open = next;
        }
        assert.equal(open.length, 0);
        p.endStdin();
        assert.equal((await p.exit()).code, 0);
      } finally {
        await p.killAndWait("SIGKILL");
      }
    };

    await drive(dbRef);
    await drive(dbKill, 2);
    await drive(dbKill);
    const tables = ["recent_chat_rows", "recent_scope_rows", "recent_home_rows", "recent_scope_tracked"];
    assert.deepEqual(dumpTables(dbKill, tables), dumpTables(dbRef, tables), "SIGKILL restart recent-chat 0-diff");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(builders-front): live OS TCP --builder forward half-close, stdin EOF survival, and --listen-fd", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "brp-fwd-"));
  const echo = createServer({ allowHalfOpen: true }, (s) => {
    void readAllSocket(s).then((got) => s.end(Buffer.concat([Buffer.from(got).reverse(), Buffer.from("|ok")])));
  });
  await new Promise<void>((r) => echo.listen(0, "127.0.0.1", r));
  const echoPort = (echo.address() as AddressInfo).port;
  const fwd = new LineProc(bin, ["--builder", "forward", "--listen-port", "0", "--to", String(echoPort), "--shell-dir", join(dir, "s1")]);
  try {
    const ready = JSON.parse((await fwd.nextLine())!);
    assert.ok(typeof ready.listening === "number" && ready.listening > 0, JSON.stringify(ready));
    fwd.endStdin();
    const payloads = [Buffer.from("hello-half-close"), randomBytes(32 * 1024)];
    const results = await Promise.all(
      payloads.map((pl) => new Promise<Buffer>((res, rej) => {
        const c = connect(ready.listening, "127.0.0.1", () => c.end(pl));
        readAllSocket(c).then(res, rej);
      })),
    );
    for (let i = 0; i < payloads.length; i++) {
      assert.ok(results[i]!.equals(Buffer.concat([Buffer.from(payloads[i]!).reverse(), Buffer.from("|ok")])));
    }
    assert.equal(fwd.child.exitCode, null, "forward survives stdin EOF");
  } finally {
    await fwd.killAndWait("SIGTERM");
    await new Promise<void>((r) => echo.close(() => r()));
  }

  if (process.platform !== "win32") {
    const fdTarget = createServer({ allowHalfOpen: true }, (s) => {
      void readAllSocket(s).then((got) => s.end(Buffer.concat([Buffer.from("fd:"), got])));
    });
    await new Promise<void>((r) => fdTarget.listen(0, "127.0.0.1", r));
    const inherited = createServer();
    await new Promise<void>((r) => inherited.listen(0, "127.0.0.1", r));
    const inheritedPort = (inherited.address() as AddressInfo).port;
    const rawFd = (inherited as any)._handle?.fd;
    assert.ok(typeof rawFd === "number" && rawFd >= 0);
    const fwdFd = new LineProc(
      bin,
      ["--builder", "forward", "--listen-fd", "3", "--to", String((fdTarget.address() as AddressInfo).port), "--shell-dir", join(dir, "s2")],
      rawFd,
    );
    await new Promise<void>((r) => inherited.close(() => r()));
    try {
      const ready = JSON.parse((await fwdFd.nextLine())!);
      assert.equal(ready.listening, inheritedPort);
      const got = await new Promise<Buffer>((res, rej) => {
        const c = connect(ready.listening, "127.0.0.1", () => c.end(Buffer.from("ping")));
        readAllSocket(c).then(res, rej);
      });
      assert.equal(got.toString(), "fd:ping");
    } finally {
      await fwdFd.killAndWait("SIGTERM");
      await new Promise<void>((r) => fdTarget.close(() => r()));
    }
  }
  rmSync(dir, { recursive: true, force: true });
});

test("subprocess(packed-builder): live --builder packed malformed stdin JSON isolation and workspace.pack/file roundtrip", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "brp-packed-"));
  const srcDir = join(dir, "ws");
  const outPack = join(dir, "ws.tar.zst");
  const outFound = join(dir, "found.out");
  const p = new LineProc(bin, ["--builder", "packed", "--shell-dir", join(dir, "shell")]);
  try {
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(join(srcDir, "hello.txt"), "packed-payload-ok");
    p.write("{not valid json\n");
    const bad = JSON.parse((await p.nextLine())!);
    assert.ok(typeof bad.error === "string", "malformed JSON returns error without crashing");

    p.write(JSON.stringify({ id: "wp1", op: "workspace.pack", dir: srcDir, out: outPack }) + "\n");
    const packed = JSON.parse((await p.nextLine())!);
    assert.equal(packed.id, "wp1");
    assert.equal(packed.error, undefined);
    assert.ok(existsSync(outPack));

    p.write(JSON.stringify({ id: "wf1", op: "workspace.file", path: outPack, wanted: ["hello.txt"], out: outFound }) + "\n");
    const read = JSON.parse((await p.nextLine())!);
    assert.deepEqual(read, { id: "wf1", found: true });
    assert.equal(readFileSync(outFound, "utf8"), "packed-payload-ok");
    // >16 MiB valid request line + mid-flight 24 MiB workspace.pack abort (packed-builder.test.ts:189-251).
    p.write(JSON.stringify({ id: "big", op: "table", frames: [[1, 2]], pad: "x".repeat(16 * 1024 * 1024 + 64) }) + "\n");
    const bigAns = JSON.parse((await p.nextLine())!);
    assert.equal(bigAns.id, "big");
    assert.equal(typeof bigAns.table, "string");
    const bigWs = join(dir, "big-ws"), bigOut = join(dir, "aborted.tar.zst"), bigFile = join(bigWs, "data.bin");
    mkdirSync(bigWs, { recursive: true });
    writeFileSync(bigFile, randomBytes(24 << 20));
    const pAbort = new LineProc(bin, ["--builder", "packed", "--shell-dir", join(dir, "shell-abort")]);
    try {
      const writing = new Promise<boolean>((resolve, reject) => { const t = setTimeout(() => { w.close(); reject(new Error("timed out waiting for aborted.tar.zst")); }, 10000); const done = () => { clearTimeout(t); w.close(); resolve(true); }; const w = watch(dir, (_ev, name) => { if (name === "aborted.tar.zst" && existsSync(bigOut) && statSync(bigOut).size > 0) done(); }); pAbort.write(JSON.stringify({ id: "ab1", op: "workspace.pack", dir: bigWs, out: bigOut }) + "\n"); if (existsSync(bigOut) && statSync(bigOut).size > 0) done(); });
      assert.ok(await writing, "expected aborted.tar.zst to begin writing before abort");
    } finally { await pAbort.killAndWait("SIGKILL"); }
    assert.equal(statSync(bigFile).size, 24 << 20, "source file intact after mid-flight abort");
    p.endStdin();
    assert.equal((await p.exit()).code, 0);
  } finally {
    await p.killAndWait("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(builders-usage): live --builder usage-counter JSONL counting, idempotent rerun, and append resume", async () => {
  const bin = resolvePionReader();
  const dir = mkdtempSync(join(tmpdir(), "brp-usage-"));
  const dbPath = join(dir, "stillfail.db");
  const db = openSeedDb(dbPath);
  const p = new LineProc(bin, ["--builder", "usage-counter", "--db", dbPath, "--sep", sep]);
  try {
    const ws = join(dir, "work");
    mkdirSync(ws, { recursive: true });
    db.exec("CREATE TABLE IF NOT EXISTS usage_counter (id INTEGER PRIMARY KEY CHECK (id = 1), since INTEGER NOT NULL, through INTEGER NOT NULL); INSERT OR IGNORE INTO usage_counter (id, since, through) VALUES (1, 0, 0); ALTER TABLE usage_files ADD COLUMN counter_cutoff INTEGER; ALTER TABLE usage_files ADD COLUMN counter_anchor TEXT; ALTER TABLE usage_files ADD COLUMN speed TEXT; ALTER TABLE usage ADD COLUMN gen_ms INTEGER NOT NULL DEFAULT 0; ALTER TABLE usage ADD COLUMN gen_output INTEGER NOT NULL DEFAULT 0; ALTER TABLE usage ADD COLUMN rollup_counted INTEGER NOT NULL DEFAULT 0; ALTER TABLE usage ADD COLUMN compact_counted INTEGER NOT NULL DEFAULT 0;");
    db.prepare("INSERT INTO sessions(key,ws,connect,scope,runtime,profile,workspace,token,runtime_session_id,created_at,last_active_at) VALUES('u1','w','ember','thread','claude','cc',?,'u1','sid-1',1,10)").run(ws);
    db.exec("INSERT INTO turns(id,session_key,kind,started_at) VALUES('t1','u1','input',10);");
    const trDir = join(dir, "transcripts", "claude", ws.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(trDir, { recursive: true });
    const trFile = join(trDir, "sid-1.jsonl");
    const ev = (id: string, inp: number, out: number) =>
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-01T00:00:00Z",
        message: {
          id,
          model: "claude-sonnet-4-5",
          stop_reason: "end_turn",
          usage: { input_tokens: inp, output_tokens: out, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        },
      }) + "\n";
    writeFileSync(trFile, ev("m1", 100, 40));

    const stepReq = JSON.stringify({ id: 1, dataDir: dir, homes: [dir], started: 1, last: 2000000000000 }) + "\n";
    p.write(stepReq);
    let ans = JSON.parse((await p.nextLine())!);
    assert.equal(ans.error, undefined, JSON.stringify(ans));
    const readTotals = () => db.prepare("SELECT input, output FROM usage_totals WHERE session = 'u1'").all().map((r: any) => ({ ...r }));
    assert.deepEqual(readTotals(), [{ input: 100, output: 40 }], JSON.stringify(ans));

    appendFileSync(trFile, ev("m2", 50, 25));
    p.write(JSON.stringify({ id: 2, dataDir: dir, homes: [dir], started: 1, last: 2000000000000 }) + "\n");
    ans = JSON.parse((await p.nextLine())!);
    assert.equal(ans.error, undefined, JSON.stringify(ans));
    assert.deepEqual(readTotals(), [{ input: 150, output: 65 }], JSON.stringify(ans));
    p.endStdin();
    assert.equal((await p.exit()).code, 0);
  } finally {
    await p.killAndWait("SIGKILL");
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("subprocess(mb-reader-timeline): live --data timeline and transcript-marks disk persistence & reload parity", async () => {
  const bin = resolvePionReader();
  const data = mkdtempSync(join(tmpdir(), "brp-timeline-"));
  const db = openSeedDb(join(data, "stillfail.db"));
  try {
    const ws = join(data, "work");
    mkdirSync(ws, { recursive: true });
    db.prepare("INSERT INTO sessions(key,ws,connect,scope,runtime,profile,workspace,token,runtime_session_id,created_at,last_active_at) VALUES('tl1','w','ember','thread','claude','cc',?,'tl1','tsid-1',1,10)").run(ws);
    const trDir = join(data, "transcripts", "claude", ws.replace(/[^a-zA-Z0-9]/g, "-"));
    mkdirSync(trDir, { recursive: true });
    const lines = Array.from({ length: 600 }, (_, i) =>
      JSON.stringify({ type: "assistant", timestamp: "2026-12-01T00:00:00Z", message: { role: "assistant", content: [{ type: "text", text: `tl-entry-${i}` }] } }),
    ).join("\n") + "\n";
    writeFileSync(join(trDir, "tsid-1.jsonl"), lines);

    const readTimeline = async () => {
      const p = new LineProc(bin, ["--data", data, "--sep", sep]);
      try {
        await p.nextLine();
        p.write(JSON.stringify({ id: 1, op: "timeline", args: { key: "tl1", lang: "en", before: "550", limit: "20" }, lang: "en", names: [], processes: [], clientKeys: [] }) + "\n");
        const ans = await p.readDataAnswer();
        p.endStdin();
        assert.equal((await p.exit()).code, 0);
        return JSON.parse(ans.body!.toString("utf8"));
      } finally {
        await p.killAndWait("SIGKILL");
      }
    };

    const first = await readTimeline();
    assert.ok(Array.isArray(first.entries) && first.entries.length === 20, JSON.stringify(first));
    assert.equal(first.end, 600);
    // Unconditionally require transcript-marks/<sha1>.json persistence & valid mark schema (deleting marks must fail RED).
    const marksDir = join(data, "transcript-marks");
    assert.ok(existsSync(marksDir), "transcript-marks directory must be created on disk");
    const markFiles = readdirSync(marksDir).filter((f) => f.endsWith(".json"));
    assert.equal(markFiles.length, 1, `expected 1 transcript-marks file, got ${JSON.stringify(markFiles)}`);
    const markPath = join(marksDir, markFiles[0]!);
    const markContent = JSON.parse(readFileSync(markPath, "utf8"));
    assert.ok(Array.isArray(markContent.marks) && markContent.marks.length >= 1, `expected non-empty marks array: ${JSON.stringify(markContent)}`);
    const second = await readTimeline();
    assert.deepEqual(second, first, "reloaded timeline from disk marks matches cold read");
    // mb-reader-timeline.test.ts:213-230: overwriting line 1 keeping exact byte length proves fresh reader
    // resumes from transcript-marks/<sha1>.json on disk instead of re-reading from byte 0.
    const trPath = join(trDir, "tsid-1.jsonl");
    const trText = readFileSync(trPath, "utf8");
    const firstNl = trText.indexOf("\n");
    writeFileSync(trPath, "x".repeat(Buffer.byteLength(trText.slice(0, firstNl))) + trText.slice(firstNl));
    const third = await readTimeline();
    assert.deepEqual(third, first, "fresh reader reuses persisted disk marks without re-reading overwritten prefix");
  } finally {
    db.close();
    rmSync(data, { recursive: true, force: true });
  }
});
