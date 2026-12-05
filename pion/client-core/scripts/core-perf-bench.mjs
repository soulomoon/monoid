// The two cores measured head to head, each a real process of its own: the TypeScript core (`client/core-ts` on Node,
// real `NodeSql` SQLite WAL; `core-perf-ts-host.mjs`) and the Pion core built `--release` (`core_runtime_stdio`:
// `core_runtime` + the real Rust `libstillfail_shell`, rusqlite WAL), against one loopback cloud and station
// (`core-perf-station.mjs`) holding the same workspace, made of one seed. Wall clock and RSS are this machine's and
// Node's V8 (not a phone's Hermes); the bytes each core sends its UI, what it asks of the station and what it keeps on
// the disk are the core's own and hold anywhere.
//
//   node pion/client-core/scripts/core-perf-bench.mjs [--mode=both|ts|pion] [--runs=5] [--json] [--big]
//        [--out=<dir>] [--pion-bin=<core_runtime_stdio>] [--keep] [--small]
//   node pion/client-core/scripts/core-perf-bench.mjs --from=<report.json>   (a `--json` report as Markdown)
//
// Each core first syncs the workspace from cold once (its data directory then the template every run starts from, so
// every run opens a database already holding the workspace: what a phone opening the app again has). Then `--runs`
// rounds, the two cores taking turns (ts, pion, then pion, ts, ...), each run a fresh copy of its template, measure:
//   app.first_page   process start → `chats` with rows; and from the subscription alone
//   chat.open cold   the big chat (long Markdown, code, formulas, edits, links): first value with messages, its bytes
//   chat.open hot    ten other chats one after another, then back to the big one
//   sse.burst        200 station events at once (overview-patch, chat rows, thread entries, sessions, reads) while a
//                    chat is opened cold: that open's latency and how long the burst takes to quiet
//   live/history     the big chat's agent's `history` and `live` first values; 30 replies pushed into the open chat,
//                    each reply's latency to its delta
//   storm            20 rounds of an unchanged `overview-patch` and a `host` reading: messages sent the UI (should be 0),
//                    WAL growth
//   rss              VmRSS / VmHWM after the first page, after 20 opens, after the burst and replies
// and print every figure (none dropped): Markdown, or JSON with `--json`.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { applyKeyed } from "../../../client/core-ts/src/collections.ts";
import { BIG, ST, WS, makeWorkspace, overviewOf, startLoopback } from "./core-perf-station.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const arg = (name, dflt) => {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return dflt;
  return hit.includes("=") ? hit.slice(hit.indexOf("=") + 1) : true;
};
const MODE = arg("mode", "both");
const RUNS = Number(arg("runs", 5));
const BIG_SIZE = arg("big", false) === true;
const JSON_OUT = arg("json", false) === true;
const KEEP = arg("keep", false) === true;
const OUT = arg("out", null);
const SIZE = arg("small", false) === true ? { chats: 60, per: 10, big: 300, transcript: 300 } : BIG_SIZE ? { chats: 1200, per: 30, big: 6000, transcript: 6000 } : { chats: 400, per: 25, big: 3000, transcript: 3000 };
const TOKEN = "acc-pion-bench";
const log = (...a) => process.stderr.write(`${a.join(" ")}\n`);

// ── the Pion core, built --release ──

function pionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

function shellLib() {
  const target = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const kind = process.platform === "darwin" ? "shell-apple" : "shell";
  const dir = execFileSync(process.execPath, ["scripts/native.ts", "path", kind, target], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").at(-1);
  const lib = path.join(dir, process.platform === "darwin" ? "libstillfail_shell.a" : "libstillfail_shell.so");
  if (!fs.existsSync(lib)) throw new Error(`libstillfail_shell not found in ${dir}`);
  return lib;
}

/// `core_runtime_stdio` linked as `test/sfreplay-core-traces.test.mjs` links it, but `--release`.
function buildPion(dir) {
  const bin = path.join(dir, "core_runtime_stdio");
  const pc = pionc();
  const rt = path.join(path.dirname(path.dirname(pc)), "share/pion/runtime");
  const lib = shellLib();
  const H = [`-I${path.join(repoRoot, "client/hermes-host")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
  const cc = (src, out, flags = []) => execFileSync("cc", ["-O2", ...flags, "-c", path.join(repoRoot, src), "-o", path.join(dir, out)], { cwd: repoRoot, stdio: "pipe" });
  execFileSync(pc, ["build", "--release", "--no-main", "--emit-staticlib", path.join(dir, "libcore_runtime.a"), "pion/client-core/packages/core_runtime"], { cwd: repoRoot, stdio: "pipe" });
  execFileSync("cc", ["-O2", `-I${rt}`, "-c", path.join(rt, "pion_rt.c"), "-o", path.join(dir, "pion_rt.o")], { stdio: "pipe" });
  cc("pion/base/packages/shell/native/shell_pion.c", "shell_pion.o");
  cc("pion/client-core/packages/core_abi/native/core_pion.c", "core_pion.o", [...H, `-I${rt}`]);
  cc("pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", "bridge.o", H);
  cc(`pion/client-core/packages/core_runtime/native/${process.platform === "darwin" ? "core_secure_apple.m" : "core_secure_posix.c"}`, "secure.o", process.platform === "darwin" ? [...H, "-fobjc-arc"] : []);
  cc("pion/client-core/packages/core_runtime/native/core_runtime_stdio.c", "stdio.o", H);
  const apple = process.platform === "darwin" ? ["-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication", "-framework", "CoreFoundation", "-framework", "SystemConfiguration", "-liconv", "-lresolv"] : [];
  execFileSync("cc", ["-O2", ...["stdio.o", "bridge.o", "secure.o", "core_pion.o", "shell_pion.o", "libcore_runtime.a", "pion_rt.o"].map((f) => path.join(dir, f)), lib, ...apple, "-lpthread", "-lm", "-ldl", "-o", bin], { stdio: "pipe" });
  return { bin, libDir: path.dirname(lib) };
}

// ── a core as a process ──

const now = () => performance.now();

class CoreProc {
  constructor(kind, dir, origin, pion) {
    this.kind = kind;
    this.dir = dir;
    const env = { ...process.env, LD_LIBRARY_PATH: `${pion?.libDir ?? ""}:${process.env.LD_LIBRARY_PATH ?? ""}`, DYLD_LIBRARY_PATH: `${pion?.libDir ?? ""}:${process.env.DYLD_LIBRARY_PATH ?? ""}` };
    const [cmd, args] = kind === "pion" ? [pion.bin, [dir, origin]] : [process.execPath, [path.join(repoRoot, "pion/client-core/scripts/core-perf-ts-host.mjs"), dir, origin]];
    this.t0 = now();
    this.proc = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env });
    this.messages = [];
    this.bytes = 0;
    this.lastAt = now();
    this.state = new Map();
    this.waiters = [];
    this.stderr = "";
    this.dead = null;
    this.closing = false;
    let buf = "";
    this.proc.stderr.on("data", (d) => (this.stderr = (this.stderr + d).slice(-4000)));
    // (a core that dies or cannot start fails every wait on it, now and later, with its exit and what it said)
    const die = (why) => {
      if (this.dead || this.closing) return;
      this.dead = new Error(`${kind} core ${why}${this.stderr ? `: ${this.stderr.trim()}` : ""}`);
      for (const w of this.waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(this.dead);
      }
    };
    this.proc.on("error", (e) => die(`failed: ${e.message}`));
    this.proc.on("exit", (code, signal) => die(`exited (code ${code}, signal ${signal})`));
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      buf += chunk;
      for (let nl; (nl = buf.indexOf("\n")) >= 0; ) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        const at = now();
        const size = Buffer.byteLength(line);
        this.bytes += size;
        this.lastAt = at;
        if (typeof m.id === "number") {
          if ("value" in m) this.state.set(m.id, m.value);
          else if ("delta" in m && this.state.has(m.id)) {
            try {
              this.state.set(m.id, applyKeyed(structuredClone(this.state.get(m.id)), m.delta));
            } catch {}
          }
        }
        const rec = { at, size, m };
        this.messages.push(rec);
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          const w = this.waiters[i];
          if (w.pred(rec, this)) {
            this.waiters.splice(i, 1);
            clearTimeout(w.timer);
            w.resolve(rec);
          }
        }
      }
    });
  }

  get pid() {
    return this.proc.pid;
  }

  send(obj) {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  /// The first message from now on (or held, with `past`) that `pred` takes; null after `ms`.
  waitFor(pred, ms = 30_000) {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      const w = { pred, resolve, reject, timer: setTimeout(() => (this.waiters.splice(this.waiters.indexOf(w), 1), resolve(null)), ms) };
      this.waiters.push(w);
    });
  }

  /// Once nothing came for `ms` since the later of the last message and this call (at most `most`): when the last
  /// message came.
  async quiet(ms = 400, most = 30_000) {
    const start = now();
    for (;;) {
      await sleep(Math.min(100, ms / 4));
      if (this.dead) throw this.dead;
      if (now() - Math.max(this.lastAt, start) >= ms || now() - start > most) return this.lastAt;
    }
  }

  memory() {
    try {
      const s = fs.readFileSync(`/proc/${this.pid}/status`, "utf8");
      const kb = (k) => Number((new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(s) ?? [])[1] ?? NaN);
      return { rssMb: kb("VmRSS") / 1024, hwmMb: kb("VmHWM") / 1024 };
    } catch {
      return { rssMb: NaN, hwmMb: NaN };
    }
  }

  async stop() {
    this.closing = true;
    this.proc.stdin.end();
    await new Promise((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      const t = setTimeout(() => (this.proc.kill("SIGKILL"), resolve()), 5000);
      this.proc.once("exit", () => (clearTimeout(t), resolve()));
    });
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rowsOf = (v) => (v?.days ?? []).reduce((n, d) => n + (d.items?.length ?? 0), 0);
const msgsOf = (v) => (Array.isArray(v?.messages) ? v.messages.length : 0);

// How each core names the workspace and its station: the TypeScript core's host wire reaches them as the cloud lists
// them (`ws1/st1`); the Pion core's `station.connect` over its loopback link keeps the station as `st-local` in its
// own `ws-default` (core_runtime's loopback transport), whatever it was asked.
const NAMES = {
  ts: { scope: WS, station: `${WS}/${ST}` },
  pion: { scope: "", station: "st-local" },
};

/// A core started on `dir`: signed in (the TypeScript core by the cloud's sign-in once, its tokens kept after; the
/// Pion core by `accounts`), linked to the station.
async function startCore(kind, dir, origin, pion, { signIn = false } = {}) {
  if (kind === "pion" && !fs.existsSync(path.join(dir, "accounts"))) {
    fs.writeFileSync(path.join(dir, "accounts"), JSON.stringify([{ sub: "u-alice", email: "alice@x.test", name: "Alice", picture: "", access: TOKEN, refresh: `ref-${TOKEN}`, access_expires: 1900000000, session: "01ARZ3NDEKTSV4RRFFQ69G5FAV" }]));
  }
  const core = new CoreProc(kind, dir, origin, pion);
  const names = NAMES[kind];
  core.send({ id: 1, subscribe: { topic: "chats", scope: names.scope, mine: false } });
  core.send({ id: 2, subscribe: { topic: "workspaces" } });
  core.send({ id: 3, subscribe: { topic: "accounts" } });
  if (kind === "ts" && signIn) {
    core.send({ id: 101, call: "auth.begin", params: { redirect_uri: "stillfail://auth/callback", return_to: "/" } });
    const begun = await core.waitFor((r) => r.m.id === 101, 30_000);
    const state = new URL(String(begun?.m?.ok?.url)).searchParams.get("state");
    core.send({ id: 102, call: "auth.complete", params: { query: `?code=code-alice&state=${state}` } });
  }
  if (kind === "pion") core.send({ id: 103, call: "station.connect", params: { station: ST, workspace: WS } });
  return core;
}

/// The core's database in `dir` (the largest `.db` with its WAL), found by its files alone: nothing opened.
function findDbFile(dir) {
  const dbs = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".db")) dbs.push(p);
    }
  };
  walk(dir);
  let best = null;
  for (const f of dbs) {
    const size = fs.statSync(f).size + (fs.existsSync(`${f}-wal`) ? fs.statSync(`${f}-wal`).size : 0);
    if (!best || size > best.size) best = { file: f, size };
  }
  return best;
}

/// What a core's data directory holds once it synced and stopped: its database, its bytes, rows of what was read.
function diskOf(dir) {
  const best = findDbFile(dir);
  if (!best) return { dbBytes: 0, tables: {} };
  const db = new DatabaseSync(best.file, { readOnly: true });
  const tables = {};
  for (const t of ["chat", "entry", "letter", "transcript", "slack_said", "md_kept", "outbox"]) {
    try {
      tables[t] = Number(db.prepare(`SELECT count(*) AS n FROM ${t}`).get().n);
    } catch {
      tables[t] = null;
    }
  }
  db.close();
  return { db: path.relative(dir, best.file), dbBytes: best.size, walBytes: fs.existsSync(`${best.file}-wal`) ? fs.statSync(`${best.file}-wal`).size : 0, tables };
}

/// A core synced from cold: its directory kept as every run's template.
async function seed(kind, data, pion, root) {
  const dir = path.join(root, `template-${kind}`);
  fs.mkdirSync(dir, { recursive: true });
  const lb = await startLoopback(structuredClone(data), { token: TOKEN });
  const t0 = now();
  const core = await startCore(kind, dir, lb.origin, pion, { signIn: true });
  // the station asked nothing for 3 s and the core said nothing: the history it reads in the background is in
  let asked = -1;
  let still = 0;
  while (now() - t0 < 300_000) {
    await sleep(500);
    if (lb.station.asked.length === asked && now() - core.lastAt > 3000) {
      if (++still >= 6) break;
    } else still = 0;
    asked = lb.station.asked.length;
  }
  const allRows = rowsOf(core.state.get(1));
  const syncedMs = core.lastAt - t0;
  const mem = core.memory();
  const sent = core.bytes;
  // (what the core sent its UI while it synced, by kind: a subscription's messages, or each event's name)
  const byKind = {};
  for (const x of core.messages) {
    const kind = typeof x.m.event === "string" ? `event:${x.m.event}` : typeof x.m.id === "number" && x.m.id > 0 ? "subscription" : "other";
    const b = (byKind[kind] ??= { n: 0, kb: 0 });
    b.n++;
    b.kb += x.size / 1024;
  }
  await core.stop();
  await lb.close();
  const disk = diskOf(dir);
  return { dir, syncedMs, allRows, mem, sentKb: sent / 1024, byKind, asked: lb.station.asked.length, stationKb: lb.station.sentBytes / 1024, disk };
}

const stat = (xs) => {
  const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length === 0) return { n: 0, p50: NaN, p90: NaN, max: NaN, failed: xs.length };
  const q = (p) => v[Math.min(v.length - 1, Math.floor(p * (v.length - 1) + 0.5))];
  return { n: v.length, p50: q(0.5), p90: q(0.9), max: v[v.length - 1], failed: xs.length - v.length };
};

/// One run: a fresh copy of the template and of the workspace (`say` adds to its threads), every scenario in turn.
async function run(kind, template_data, pion, root, template, r) {
  const data = structuredClone(template_data);
  const dir = path.join(root, `run-${kind}-${r}`);
  fs.cpSync(template, dir, { recursive: true });
  for (const f of fs.readdirSync(dir)) if (f === ".core.lock") fs.rmSync(path.join(dir, f), { force: true });
  const lb = await startLoopback(data, { token: TOKEN });
  const st = lb.station;
  const names = NAMES[kind];
  const out = { kind, run: r };
  const spawnAt = now();
  const core = await startCore(kind, dir, lb.origin, pion);
  const subAt = core.t0;
  // ── app.first_page ──
  const said = core.waitFor(() => true, 30_000);
  const first = await core.waitFor((m, c) => m.m.id === 1 && rowsOf(c.state.get(1)) > 0, 30_000);
  const firstOut = await said;
  out.bootMs = firstOut ? firstOut.at - spawnAt : NaN;
  out.firstPageMs = first ? first.at - spawnAt : NaN;
  out.firstPageFromSubMs = first ? first.at - subAt : NaN;
  out.firstPageFromBootMs = first && firstOut ? first.at - firstOut.at : NaN;
  await core.quiet(500, 15_000);
  out.memFirst = core.memory();
  out.chatsBytes = Buffer.byteLength(JSON.stringify(core.state.get(1) ?? null));

  let nextId = 1000;
  const openChat = async (thread, ms = 30_000) => {
    const id = nextId++;
    const at = now();
    const got = core.waitFor((m, c) => m.m.id === id && msgsOf(c.state.get(id)) > 0, ms);
    core.send({ id, subscribe: { topic: "chat", station: names.station, thread } });
    const hit = await got;
    const bytes = core.messages.filter((x) => x.m.id === id).reduce((n, x) => n + x.size, 0);
    return { id, ms: hit ? hit.at - at : NaN, bytes, messages: msgsOf(core.state.get(id)) };
  };
  const close = (id) => core.send({ id, unsubscribe: true });

  // ── chat.open: the big chat cold ──
  const bigOpen = await openChat(BIG);
  out.coldOpenMs = bigOpen.ms;
  out.coldOpenKb = bigOpen.bytes / 1024;
  out.coldOpenMessages = bigOpen.messages;
  await core.quiet(300, 10_000);
  close(bigOpen.id);
  // ── chat.open: ten others, then back ──
  const hot = [];
  for (let t = 2; t <= 11; t++) {
    const o = await openChat(t, 15_000);
    hot.push(o.ms);
    close(o.id);
  }
  const back = await openChat(BIG, 15_000);
  out.hotSwitchMs = hot;
  out.backToBigMs = back.ms;
  // (twenty opened in all with the next ten, for RSS)
  for (let t = 12; t <= 21; t++) {
    const o = await openChat(t, 15_000);
    close(o.id);
  }
  await core.quiet(300, 10_000);
  out.memOpened = core.memory();
  close(back.id);

  // ── sse.burst: 200 events while a chat opens cold ──
  const burstChat = 30;
  const burstAt = now();
  const before = core.messages.length;
  let burstBytes = 0;
  for (let i = 0; i < 200; i++) {
    const t = data.threads[(i * 7) % data.threads.length];
    const k = i % 5;
    if (k === 0) burstBytes += st.event("overview-patch", { set: { counts: { sessions: i, running: 0, warm: 0 } } });
    else if (k === 1) burstBytes += st.event("thread", { id: t.id, entries: [t.entries.at(-1)] });
    else if (k === 2) burstBytes += st.event("chat-shared", st.listed()["GET /chats?shared=1"][(i * 7) % data.threads.length]);
    else if (k === 3) burstBytes += st.event("session", st.listed()["GET /sessions"][(i * 7) % data.threads.length]);
    else burstBytes += st.event("read", { viewer: "alice@x.test", thread: t.id, n: t.entries.length });
  }
  const burstOpen = await openChat(burstChat, 30_000);
  const quietAt = await core.quiet(500, 30_000);
  out.burstOpenMs = burstOpen.ms;
  out.burstDigestMs = quietAt - burstAt;
  out.burstStationKb = burstBytes / 1024;
  out.burstUiMessages = core.messages.length - before;
  close(burstOpen.id);

  // ── live / history of the big chat's agent; replies pushed into the open chat ──
  const key = `k${BIG}`;
  const histId = nextId++;
  const liveId = nextId++;
  let at = now();
  // (its first value holding the transcript's items: a value with nothing in it yet is not it)
  const hist = core.waitFor((m, c) => m.m.id === histId && ("error" in m.m || JSON.stringify(c.state.get(histId) ?? null).length > 2048), 30_000);
  core.send({ id: histId, subscribe: { topic: "history", station: names.station, key } });
  const h = await hist;
  out.historyMs = h ? h.at - at : NaN;
  out.historyKb = core.messages.filter((x) => x.m.id === histId).reduce((n, x) => n + x.size, 0) / 1024;
  out.historyError = h?.m?.error?.code ?? null;
  out.historyPeek = JSON.stringify(core.state.get(histId) ?? null).slice(0, 160);
  at = now();
  const live = core.waitFor((m) => m.m.id === liveId && ("value" in m.m || "error" in m.m), 30_000);
  core.send({ id: liveId, subscribe: { topic: "live", station: names.station, key } });
  const lv = await live;
  out.liveMs = lv ? lv.at - at : NaN;
  out.liveError = lv?.m?.error?.code ?? null;
  close(histId);
  close(liveId);
  const open = await openChat(BIG, 15_000);
  await core.quiet(300, 10_000);
  const replies = [];
  for (let i = 0; i < 30; i++) {
    const text = `bench reply ${r}-${i} ${"增量 ".repeat(20)}`;
    const t0 = now();
    const got = core.waitFor((m) => m.m.id === open.id && JSON.stringify(m.m).includes(`bench reply ${r}-${i} `), 10_000);
    st.say(BIG, text);
    const g = await got;
    replies.push(g ? g.at - t0 : NaN);
  }
  out.replyMs = replies;
  await core.quiet(300, 10_000);
  out.memAfter = core.memory();

  // ── storm: an unchanged overview-patch and a host reading, 20 times ──
  const dbFile = findDbFile(dir)?.file ?? path.join(dir, "none");
  const walBefore = fs.existsSync(`${dbFile}-wal`) ? fs.statSync(`${dbFile}-wal`).size : 0;
  const stormFrom = core.messages.length;
  const stormAt = now();
  const ov = overviewOf();
  for (let i = 0; i < 20; i++) {
    st.event("overview-patch", { set: { counts: ov.counts } });
    st.event("host", { os: "linux", cpu: 0.21, mem: 0.4, load: [0.1, 0.1, 0.1], at: 1790000000000 });
  }
  const stormQuiet = await core.quiet(500, 15_000);
  // (nothing at all came of the storm: no time to digest it, `—`, not 0 ms)
  out.stormMs = core.messages.length > stormFrom ? Math.max(0, stormQuiet - stormAt) : NaN;
  out.stormUiMessages = core.messages.slice(stormFrom).filter((x) => typeof x.m.id === "number" && x.m.id > 0).length;
  out.stormWalKb = ((fs.existsSync(`${dbFile}-wal`) ? fs.statSync(`${dbFile}-wal`).size : 0) - walBefore) / 1024;
  out.uiKbTotal = core.bytes / 1024;
  out.uiMessagesTotal = core.messages.length;
  out.stationAsked = st.asked.length;
  out.memEnd = core.memory();
  await core.stop();
  await lb.close();
  if (!KEEP) fs.rmSync(dir, { recursive: true, force: true });
  log(`  ${kind} run ${r}: first ${out.firstPageMs.toFixed(0)} ms, cold open ${out.coldOpenMs.toFixed(1)} ms, burst open ${out.burstOpenMs.toFixed(1)} ms`);
  return out;
}

function summarize(runs) {
  const pick = (f) => runs.flatMap((x) => [].concat(f(x)));
  return {
    bootMs: stat(pick((x) => x.bootMs)),
    firstPageMs: stat(pick((x) => x.firstPageMs)),
    firstPageFromSubMs: stat(pick((x) => x.firstPageFromSubMs)),
    firstPageFromBootMs: stat(pick((x) => x.firstPageFromBootMs)),
    coldOpenMs: stat(pick((x) => x.coldOpenMs)),
    coldOpenKb: stat(pick((x) => x.coldOpenKb)),
    coldOpenMessages: stat(pick((x) => x.coldOpenMessages)),
    hotSwitchMs: stat(pick((x) => x.hotSwitchMs)),
    backToBigMs: stat(pick((x) => x.backToBigMs)),
    burstOpenMs: stat(pick((x) => x.burstOpenMs)),
    burstDigestMs: stat(pick((x) => x.burstDigestMs)),
    burstUiMessages: stat(pick((x) => x.burstUiMessages)),
    historyMs: stat(pick((x) => x.historyMs)),
    historyKb: stat(pick((x) => x.historyKb)),
    liveMs: stat(pick((x) => x.liveMs)),
    replyMs: stat(pick((x) => x.replyMs)),
    stormMs: stat(pick((x) => x.stormMs)),
    stormUiMessages: stat(pick((x) => x.stormUiMessages)),
    stormWalKb: stat(pick((x) => x.stormWalKb)),
    rssFirstMb: stat(pick((x) => x.memFirst.rssMb)),
    rssOpenedMb: stat(pick((x) => x.memOpened.rssMb)),
    rssAfterMb: stat(pick((x) => x.memAfter.rssMb)),
    hwmEndMb: stat(pick((x) => x.memEnd.hwmMb)),
    rssGrowthMb: stat(pick((x) => x.memAfter.rssMb - x.memFirst.rssMb)),
    uiKbTotal: stat(pick((x) => x.uiKbTotal)),
    uiMessagesTotal: stat(pick((x) => x.uiMessagesTotal)),
    stationAsked: stat(pick((x) => x.stationAsked)),
    chatsKb: stat(pick((x) => x.chatsBytes / 1024)),
  };
}

const ROWS = [
  ["process start → first message of any kind (ms)", "bootMs", "ms"],
  ["app.first_page: process start → chats rows (ms)", "firstPageMs", "ms"],
  ["app.first_page: first message → chats rows (ms)", "firstPageFromBootMs", "ms"],
  ["chats value (KB)", "chatsKb", "KB"],
  ["chat.open cold, big chat (ms)", "coldOpenMs", "ms"],
  ["chat.open cold, sent to UI (KB)", "coldOpenKb", "KB"],
  ["chat.open cold, messages shown", "coldOpenMessages", "n"],
  ["chat.open hot switch ×10 (ms)", "hotSwitchMs", "ms"],
  ["chat.open back to big chat (ms)", "backToBigMs", "ms"],
  ["chat.open during 200-event SSE burst (ms)", "burstOpenMs", "ms"],
  ["SSE burst digested, to quiet (ms)", "burstDigestMs", "ms"],
  ["SSE burst: messages sent to UI", "burstUiMessages", "n"],
  ["history first value, 3,000-item transcript (ms)", "historyMs", "ms"],
  ["history sent to UI (KB)", "historyKb", "KB"],
  ["live first value (ms)", "liveMs", "ms"],
  ["reply pushed → chat delta ×30 (ms)", "replyMs", "ms"],
  ["storm ×20 (unchanged overview-patch + host), to quiet (ms)", "stormMs", "ms"],
  ["storm: subscription messages sent to UI", "stormUiMessages", "n"],
  ["storm: WAL growth (KB)", "stormWalKb", "KB"],
  ["RSS after first page (MB)", "rssFirstMb", "MB"],
  ["RSS after 20 chats opened (MB)", "rssOpenedMb", "MB"],
  ["RSS after burst + 30 replies (MB)", "rssAfterMb", "MB"],
  ["RSS growth first page → end (MB)", "rssGrowthMb", "MB"],
  ["VmHWM peak (MB)", "hwmEndMb", "MB"],
  ["all messages sent to UI in a run (KB)", "uiKbTotal", "KB"],
  ["all messages sent to UI in a run", "uiMessagesTotal", "n"],
  ["requests asked of the station in a run", "stationAsked", "n"],
];

const f1 = (x) => (Number.isFinite(x) ? (Math.abs(x) >= 100 ? x.toFixed(0) : x.toFixed(1)) : "—");
const cell = (s, key) => (s.n === 0 ? (key === "stormMs" ? "— (nothing came)" : `— (${s.failed} failed)`) : `${f1(s.p50)} / ${f1(s.p90)} / ${f1(s.max)}${s.failed ? (key === "stormMs" ? ` (${s.failed} with nothing)` : ` (${s.failed} failed)`) : ""}`);

function markdown(report) {
  const lines = [];
  lines.push(`### TS core vs Pion core (${report.runs} runs each, alternating; P50 / P90 / Max)`);
  lines.push("");
  lines.push(`Workspace: ${report.size.chats} chats, ${report.entries} entries (big chat ${report.size.big}), transcript ${report.size.transcript} items. Machine: ${report.machine}.`);
  lines.push("");
  const both = report.ts && report.pion;
  lines.push(both ? "| Measure | TS (Node V8) | Pion (--release) | Pion / TS (P50) |" : "| Measure | Result |");
  lines.push(both ? "| --- | --- | --- | --- |" : "| --- | --- |");
  for (const [label, key] of ROWS) {
    const t = report.ts?.summary[key];
    const p = report.pion?.summary[key];
    if (both) {
      const ratio = t.p50 !== 0 && Number.isFinite(t.p50) && Number.isFinite(p.p50) ? `${(p.p50 / t.p50).toFixed(2)}×` : "—";
      lines.push(`| ${label} | ${cell(t, key)} | ${cell(p, key)} | ${ratio} |`);
    } else lines.push(`| ${label} | ${cell(t ?? p, key)} |`);
  }
  lines.push("");
  lines.push("Cold sync (once, the template each run starts from):");
  lines.push("");
  lines.push("| Core | synced (ms) | chats rows shown | DB + WAL (MB) | chat / entry / transcript / md_kept rows | station requests | station sent (KB) | UI sent (KB) | RSS (MB) |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const k of ["ts", "pion"]) {
    const s = report[k]?.seed;
    if (!s) continue;
    const t = s.disk.tables;
    lines.push(`| ${k} | ${f1(s.syncedMs)} | ${s.allRows} | ${(s.disk.dbBytes / 1048576).toFixed(1)} | ${t.chat} / ${t.entry} / ${t.transcript} / ${t.md_kept} | ${s.asked} | ${f1(s.stationKb)} | ${f1(s.sentKb)} | ${f1(s.mem.rssMb)} |`);
  }
  lines.push("");
  lines.push("What each core sent its UI while it synced, by kind (messages / KB):");
  lines.push("");
  for (const k of ["ts", "pion"]) {
    const b = report[k]?.seed?.byKind;
    if (b) lines.push(`- ${k}: ${Object.entries(b).sort((x, y) => y[1].kb - x[1].kb).map(([n, v]) => `\`${n}\` ${v.n} / ${f1(v.kb)}`).join(", ")}`);
  }
  lines.push("");
  lines.push("Process start includes each runtime's own start: Node loading the TypeScript core's sources (no Hermes bytecode here) against a native binary. `first message → chats rows` leaves that out.");
  return lines.join("\n");
}

async function main() {
  // (`--from=<report.json>`: a report written with `--json`, said again as Markdown)
  const from = arg("from", null);
  if (typeof from === "string") return void process.stdout.write(`${markdown(JSON.parse(fs.readFileSync(from, "utf8")))}\n`);
  const root = OUT ? path.resolve(OUT) : fs.mkdtempSync(path.join(os.tmpdir(), "core-perf-bench-"));
  fs.mkdirSync(root, { recursive: true });
  const kinds = MODE === "both" ? ["ts", "pion"] : [MODE];
  const data = makeWorkspace(SIZE);
  log(`workspace: ${data.threads.length} chats, ${data.entriesTotal} entries; out ${root}`);
  let pion = null;
  if (kinds.includes("pion")) {
    const bin = arg("pion-bin", null);
    if (typeof bin === "string") pion = { bin: path.resolve(bin), libDir: path.dirname(shellLib()) };
    else {
      log("building core_runtime_stdio --release …");
      pion = buildPion(root);
    }
  }
  const report = { runs: RUNS, size: SIZE, entries: data.entriesTotal, machine: `${os.cpus()[0]?.model ?? "?"} ×${os.cpus().length}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB, ${process.platform}-${process.arch}, Node ${process.version}` };
  const seeds = {};
  for (const k of kinds) {
    log(`seeding ${k} (cold sync) …`);
    seeds[k] = await seed(k, data, pion, root);
    log(`  ${k}: synced in ${seeds[k].syncedMs.toFixed(0)} ms, DB ${(seeds[k].disk.dbBytes / 1048576).toFixed(1)} MB, ${JSON.stringify(seeds[k].disk.tables)}`);
  }
  const runs = Object.fromEntries(kinds.map((k) => [k, []]));
  for (let r = 1; r <= RUNS; r++) {
    const order = r % 2 === 1 ? kinds : [...kinds].reverse();
    for (const k of order) runs[k].push(await run(k, data, pion, root, seeds[k].dir, r));
  }
  for (const k of kinds) report[k] = { seed: { ...seeds[k], dir: undefined }, summary: summarize(runs[k]), runs: runs[k] };
  if (!KEEP && !OUT) fs.rmSync(root, { recursive: true, force: true });
  if (JSON_OUT) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${markdown(report)}\n`);
}

await main();
process.exit(0);
