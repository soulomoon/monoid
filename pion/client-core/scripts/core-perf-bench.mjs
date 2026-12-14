// The two cores measured head to head, each a real process of its own: the TypeScript core (`client/core-ts` on Node,
// real `NodeSql` SQLite WAL; `core-perf-ts-host.mjs`) and the Pion core built `--release` (`core_runtime_stdio`:
// `core_runtime` + the real Rust `libstillfail_shell`, rusqlite WAL), against one loopback cloud and station
// (`core-perf-station.mjs`) holding the same workspace, made of one seed. Wall clock and RSS are this machine's and
// Node's V8 (not a phone's Hermes); the bytes each core sends its UI, what it asks of the station and what it keeps on
// the disk are the core's own and hold anywhere.
//
//   node pion/client-core/scripts/core-perf-bench.mjs [--mode=both|ts|pion] [--runs=5] [--json] [--big]
//        [--out=<dir>] [--pion-bin=<core_runtime_stdio>] [--keep] [--small] [--st]
//   node pion/client-core/scripts/core-perf-bench.mjs --from=<report.json>   (a `--json` report as Markdown)
//   node pion/client-core/scripts/core-perf-bench.mjs --self-test           (its own checks; no core is run)
//
// The Pion core runs as the shipped Android app runs it, its runtime multi-threaded (`core_runtime_stdio --mt`: atomic
// reference counts, the shared slab); `--st` runs it single-threaded instead, to set the two side by side. Every
// report says which.
//
// A figure that could not be measured is never left out quietly: a wait that ran out, an `error` where a value was
// waited for, a line of the core's that is not JSON, a delta that does not apply, a value with no rows or messages
// where they were waited for. Each is listed under the report and the bench exits 1, whatever the medians say.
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

import { applyKeyed, keyOf } from "../../../client/core-ts/src/collections.ts";
// (the loopback cloud and station, taken as a bench runs: `--self-test` reads only the TypeScript core's `collections`)
let BIG, ST, WS, makeWorkspace, overviewOf, startLoopback;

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
const PION_MT = arg("st", false) !== true;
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
  const H = [`-I${path.join(repoRoot, "pion/client-core/packages/core_abi/native")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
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

/// How a core is started: its program, arguments and environment. The Pion core is told its runtime's mode both ways
/// (`--mt` / `--st` and `PION_CORE_MT`), so a `PION_CORE_MT` this bench was started under never changes it.
function spawnOf(kind, dir, origin, pion, base = process.env) {
  const env = { ...base, LD_LIBRARY_PATH: `${pion?.libDir ?? ""}:${base.LD_LIBRARY_PATH ?? ""}`, DYLD_LIBRARY_PATH: `${pion?.libDir ?? ""}:${base.DYLD_LIBRARY_PATH ?? ""}` };
  if (kind !== "pion") return { cmd: process.execPath, args: [path.join(repoRoot, "pion/client-core/scripts/core-perf-ts-host.mjs"), dir, origin], env };
  return { cmd: pion.bin, args: [pion.mt ? "--mt" : "--st", dir, origin], env: { ...env, PION_CORE_MT: pion.mt ? "1" : "0" } };
}

class CoreProc {
  constructor(kind, dir, origin, pion) {
    this.kind = kind;
    this.dir = dir;
    const { cmd, args, env } = spawnOf(kind, dir, origin, pion);
    /// The mode the Pion runtime said it runs in (`core_runtime_stdio: runtime MT|ST` on stderr), none before it said.
    this.runtimeMode = null;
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
    /// What came that could not be read: lines that are not JSON, deltas that do not apply.
    this.unreadable = [];
    let buf = "";
    this.proc.stderr.on("data", (d) => {
      this.stderr = (this.stderr + d).slice(-4000);
      this.runtimeMode ??= /core_runtime_stdio: runtime (MT|ST)/.exec(this.stderr)?.[1] ?? null;
    });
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
        ingest(this, line, now());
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

  /// Once nothing came for `ms` since the later of the last message and this call: when the last message came. Where
  /// messages still came after `most`, it is no quiet: `what` is noted in `timedOut` (a failure of the run) and NaN
  /// is answered, never the time of a message that was not the last. (`clock` stands in for the real one in the
  /// self-test, so its waits are steps of a clock it moves itself.)
  async quiet(ms = 400, most = 30_000, what = "quiet", clock = { now, sleep }) {
    const start = clock.now();
    for (;;) {
      await clock.sleep(Math.min(100, ms / 4));
      if (this.dead) throw this.dead;
      if (clock.now() - Math.max(this.lastAt, start) >= ms) return this.lastAt;
      if (clock.now() - start > most) {
        (this.timedOut ??= []).push(`${what}: still not quiet after ${most} ms`);
        return NaN;
      }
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

/// Verify one delta op fits `value` before `applyKeyed` applies it (production `applyKeyed` skips ops that do not fit,
/// so the bench checks applicability explicitly using the same `keyOf` + `JSON.stringify` key encoding).
function checkDeltaOp(value, op) {
  if (!op || typeof op !== "object" || !Array.isArray(op.path)) throw new Error("malformed delta op");
  let node = value;
  for (let d = 0; d < op.path.length; d++) {
    const seg = op.path[d];
    const last = d === op.path.length - 1;
    if (Array.isArray(node)) {
      if (typeof seg !== "number" || !Number.isInteger(seg) || seg < 0 || seg >= node.length) {
        throw new Error(`index ${String(seg)} out of range at depth ${d}`);
      }
      node = node[seg];
      continue;
    }
    if (!node || typeof node !== "object" || typeof seg !== "string") {
      throw new Error(`cannot traverse ${String(seg)} at depth ${d}`);
    }
    if (last && "remove" in op) {
      if (!(seg in node)) throw new Error(`remove missing key ${seg}`);
      return;
    }
    if (last && "set" in op) return;
    if (!(seg in node)) throw new Error(`missing key ${seg} at depth ${d}`);
    node = node[seg];
  }
  if ("key" in op) {
    if (!Array.isArray(node)) throw new Error("keyed op target is not an array");
    if (!Array.isArray(op.key) || op.key.length === 0) throw new Error("keyed op missing key fields");
    const find = (k) => {
      const want = JSON.stringify(k);
      return node.findIndex((item) => JSON.stringify(keyOf(item, op.key)) === want);
    };
    if ("drop" in op) {
      if (find(op.drop) < 0) throw new Error(`keyed drop missing ${JSON.stringify(op.drop)}`);
    } else if ("patch" in op) {
      const idx = find(op.patch);
      if (idx < 0) throw new Error(`keyed patch missing ${JSON.stringify(op.patch)}`);
      applyDeltaStrict(node[idx], op.ops);
    } else if ("move" in op) {
      if (find(op.move) < 0) throw new Error(`keyed move missing ${JSON.stringify(op.move)}`);
    } else if (!("put" in op)) {
      throw new Error("unknown keyed delta op");
    }
  } else if ("append" in op) {
    const arrays = Array.isArray(node) && Array.isArray(op.append);
    const strings = typeof node === "string" && typeof op.append === "string";
    if (!arrays && !strings) throw new Error("append target and payload are not both arrays or both strings");
  } else if (!("set" in op)) {
    throw new Error("unknown delta op");
  }
}

function applyDeltaStrict(value, ops) {
  if (!Array.isArray(ops)) throw new Error("delta is not an array");
  let cur = value;
  for (const op of ops) {
    checkDeltaOp(cur, op);
    cur = applyKeyed(cur, [op]);
  }
  return cur;
}

/// One line the core wrote: kept, its subscription's value made current (a delta applied to the value held), and every
/// wait it ends ended. A line that is not JSON, or a delta that cannot be applied, is noted as unreadable, never dropped.
function ingest(core, line, at) {
  if (!line.trim()) return;
  let m;
  try {
    m = JSON.parse(line);
  } catch (e) {
    core.unreadable.push(`not JSON (${e.message}): ${line.slice(0, 120)}`);
    return;
  }
  const size = Buffer.byteLength(line);
  core.bytes += size;
  core.lastAt = at;
  if (typeof m.id === "number") {
    if ("value" in m) core.state.set(m.id, m.value);
    else if ("delta" in m) {
      if (!core.state.has(m.id)) core.unreadable.push(`delta for ${m.id} with no value before it`);
      else {
        try {
          core.state.set(m.id, applyDeltaStrict(structuredClone(core.state.get(m.id)), m.delta));
        } catch (e) {
          core.unreadable.push(`delta for ${m.id} does not apply (${e.message})`);
        }
      }
    }
  }
  const rec = { at, size, m };
  core.messages.push(rec);
  for (let i = core.waiters.length - 1; i >= 0; i--) {
    const w = core.waiters[i];
    if (w.pred(rec, core)) {
      core.waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(rec);
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rowsOf = (v) => (v?.days ?? []).reduce((n, d) => n + (d.items?.length ?? 0), 0);
const msgsOf = (v) => (Array.isArray(v?.messages) ? v.messages.length : 0);
/// Whether a chat's value, as applied, holds a message whose text has `said` (a delta that was sent but does not apply
/// to the value held brings nothing).
const holdsText = (v, said) => Array.isArray(v?.messages) && v.messages.some((x) => typeof x?.text === "string" && x.text.includes(said));

// How each core names the workspace and its station: the TypeScript core's host wire reaches them as the cloud lists
// them (`ws1/st1`); the Pion core's `station.connect` over its loopback link keeps the station as `st-local` in its
// own `ws-default` (core_runtime's loopback transport), whatever it was asked.
const NAMES = {
  get ts() {
    return { scope: WS, station: `${WS}/${ST}` };
  },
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
  let settled = false;
  while (now() - t0 < 300_000) {
    await sleep(500);
    if (lb.station.asked.length === asked && now() - core.lastAt > 3000) {
      if (++still >= 6) {
        settled = true;
        break;
      }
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
  const failures = core.unreadable.map((u) => `unreadable: ${u}`);
  if (!(allRows > 0)) failures.push("cold sync showed no chats rows");
  if (!settled) failures.push("cold sync never settled in 300 s");
  return { dir, syncedMs, allRows, mem, sentKb: sent / 1024, byKind, asked: lb.station.asked.length, stationKb: lb.station.sentBytes / 1024, disk, failures };
}

/// P50 / P90 / Max of the samples that were measured; `failed` counts the ones that were not (every one of them is also
/// a failure of its run, `failuresOf`).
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
  await core.quiet(500, 15_000, "after the first page");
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
  await core.quiet(300, 10_000, "after the cold open");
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
  // (twenty opened in all with the next ten, for RSS: each must open, or the RSS is not of twenty)
  const more = [];
  for (let t = 12; t <= 21; t++) {
    const o = await openChat(t, 15_000);
    more.push(o.ms);
    close(o.id);
  }
  out.moreOpenMs = more;
  await core.quiet(300, 10_000, "after twenty opened");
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
  const quietAt = await core.quiet(500, 30_000, "the SSE burst");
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
  // (an `error` ended the wait: it is no time of a first value, but a failure)
  out.historyMs = h && !("error" in h.m) ? h.at - at : NaN;
  out.historyKb = core.messages.filter((x) => x.m.id === histId).reduce((n, x) => n + x.size, 0) / 1024;
  out.historyError = h?.m?.error?.code ?? null;
  out.historyPeek = JSON.stringify(core.state.get(histId) ?? null).slice(0, 160);
  at = now();
  const live = core.waitFor((m) => m.m.id === liveId && ("value" in m.m || "error" in m.m), 30_000);
  core.send({ id: liveId, subscribe: { topic: "live", station: names.station, key } });
  const lv = await live;
  out.liveMs = lv && !("error" in lv.m) ? lv.at - at : NaN;
  out.liveError = lv?.m?.error?.code ?? null;
  close(histId);
  close(liveId);
  const open = await openChat(BIG, 15_000);
  out.replyOpenMs = open.ms;
  await core.quiet(300, 10_000, "before the replies");
  const replies = [];
  for (let i = 0; i < 30; i++) {
    const text = `bench reply ${r}-${i} ${"增量 ".repeat(20)}`;
    const t0 = now();
    // (a reply is there once the chat's value, its deltas applied, holds it: never a frame that only names it)
    const got = core.waitFor((m, c) => m.m.id === open.id && holdsText(c.state.get(open.id), `bench reply ${r}-${i} `), 10_000);
    st.say(BIG, text);
    const g = await got;
    replies.push(g ? g.at - t0 : NaN);
  }
  out.replyMs = replies;
  await core.quiet(300, 10_000, "after the replies");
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
  const stormQuiet = await core.quiet(500, 15_000, "the storm");
  // (nothing at all came of the storm: no time to digest it, `—`, not 0 ms)
  out.stormMs = core.messages.length > stormFrom ? Math.max(0, stormQuiet - stormAt) : NaN;
  out.stormUiMessages = core.messages.slice(stormFrom).filter((x) => typeof x.m.id === "number" && x.m.id > 0).length;
  out.stormWalKb = ((fs.existsSync(`${dbFile}-wal`) ? fs.statSync(`${dbFile}-wal`).size : 0) - walBefore) / 1024;
  out.uiKbTotal = core.bytes / 1024;
  out.uiMessagesTotal = core.messages.length;
  out.stationAsked = st.asked.length;
  out.memEnd = core.memory();
  out.unreadable = core.unreadable.slice();
  out.timedOut = (core.timedOut ?? []).slice();
  if (kind === "pion") out.runtimeMode = core.runtimeMode;
  out.runtimeAsked = kind === "pion" ? (pion.mt ? "MT" : "ST") : undefined;
  await core.stop();
  await lb.close();
  if (!KEEP) fs.rmSync(dir, { recursive: true, force: true });
  out.failures = failuresOf(out);
  log(`  ${kind} run ${r}: first ${out.firstPageMs.toFixed(0)} ms, cold open ${out.coldOpenMs.toFixed(1)} ms, burst open ${out.burstOpenMs.toFixed(1)} ms${out.failures.length ? ` — ${out.failures.length} failed` : ""}`);
  return out;
}

/// Every figure of a run that should have been measured and was not, said: a sample that is not a number (a wait that
/// ran out, an error where a value was waited for), an error the core answered, a line it wrote that could not be
/// read, a chat opened with no messages. `stormMs` alone may be none: a storm that made the core say nothing.
/// (RSS is read from `/proc`: on a system without it, it is not measured, and not a failure.) A report written before
/// the bench judged its own runs (no `failures` in its runs, `--from`) is judged `written`: by the figures it has, a
/// figure an older bench never took not counted as one not measured.
const memOf = (m, k) => (m === undefined ? undefined : (m?.[k] ?? NaN));

function failuresOf(out, platform = process.platform, written = false) {
  const fails = [];
  const memory = platform === "linux";
  const samples = {
    bootMs: out.bootMs, firstPageMs: out.firstPageMs, firstPageFromSubMs: out.firstPageFromSubMs, firstPageFromBootMs: out.firstPageFromBootMs,
    coldOpenMs: out.coldOpenMs, coldOpenKb: out.coldOpenKb, coldOpenMessages: out.coldOpenMessages, hotSwitchMs: out.hotSwitchMs,
    backToBigMs: out.backToBigMs, moreOpenMs: out.moreOpenMs, replyOpenMs: out.replyOpenMs, burstOpenMs: out.burstOpenMs, burstDigestMs: out.burstDigestMs, historyMs: out.historyMs,
    historyKb: out.historyKb, liveMs: out.liveMs, replyMs: out.replyMs, stormWalKb: out.stormWalKb, chatsBytes: out.chatsBytes,
    // (a reading kept as none is one not measured; one a report never had is left to `written`)
    ...(memory ? { rssFirstMb: memOf(out.memFirst, "rssMb"), rssOpenedMb: memOf(out.memOpened, "rssMb"), rssAfterMb: memOf(out.memAfter, "rssMb"), hwmEndMb: memOf(out.memEnd, "hwmMb") } : {}),
  };
  for (const [key, v] of Object.entries(samples)) {
    if (written && v === undefined) continue;
    const xs = [].concat(v);
    const bad = xs.filter((x) => !Number.isFinite(x)).length;
    if (bad > 0) fails.push(`${key}: ${bad} of ${xs.length} not measured`);
  }
  if (out.historyError) fails.push(`history answered error ${out.historyError}`);
  if (out.liveError) fails.push(`live answered error ${out.liveError}`);
  if (Number.isFinite(out.coldOpenMessages) && out.coldOpenMessages <= 0) fails.push("chat.open cold showed no messages");
  for (const u of out.unreadable ?? []) fails.push(`unreadable: ${u}`);
  for (const t of out.timedOut ?? []) fails.push(`timed out: ${t}`);
  if (out.runtimeAsked && out.runtimeMode !== out.runtimeAsked) fails.push(`the Pion runtime ran ${out.runtimeMode ?? "in a mode it never said"}, asked ${out.runtimeAsked}`);
  return fails;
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
  if (report.pion) lines.push(`Pion runtime: **${report.pionMode ?? "ST"}** (${report.pionMode === "MT" ? "multi-threaded, as the Android app runs it: `--mt`" : "single-threaded: `--st`"}).`);
  if (report.pion) lines.push("");
  lines.push(`Workspace: ${report.size.chats} chats, ${report.entries} entries (big chat ${report.size.big}), transcript ${report.size.transcript} items. Machine: ${report.machine}.`);
  lines.push("");
  const both = report.ts && report.pion;
  const pionHead = `Pion (--release, ${report.pionMode ?? "ST"})`;
  lines.push(both ? `| Measure | TS (Node V8) | ${pionHead} | Pion / TS (P50) |` : `| Measure | ${report.pion ? pionHead : "Result"} |`);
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
  const fails = reportFailures(report);
  lines.push("");
  if (fails.length === 0) lines.push("Every figure was measured: no wait ran out, no error, nothing unreadable.");
  else {
    lines.push(`**${fails.length} not measured** (the bench fails):`);
    lines.push("");
    for (const f of fails) lines.push(`- ${f}`);
  }
  return lines.join("\n");
}

/// Every failure of a report, by core and run.
/// The platform a report was written on, as its `machine` names it (`…, <platform>-<arch>, Node …`), else this one's.
function platformOf(report) {
  return /, ([a-z0-9]+)-[a-z0-9_]+, Node /.exec(report.machine ?? "")?.[1] ?? process.platform;
}

function reportFailures(report) {
  const out = [];
  const platform = platformOf(report);
  for (const k of ["ts", "pion"]) {
    const r = report[k];
    if (!r) continue;
    for (const f of r.seed?.failures ?? []) out.push(`${k} cold sync: ${f}`);
    for (const x of r.runs ?? []) for (const f of x.failures ?? failuresOf(x, platform, true)) out.push(`${k} run ${x.run}: ${f}`);
  }
  return out;
}

function finishReport(report, { writeJson = false } = {}) {
  if (writeJson) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else process.stdout.write(`${markdown(report)}\n`);
  const fails = reportFailures(report);
  if (fails.length > 0) {
    log(`${fails.length} figure(s) not measured:`);
    for (const f of fails) log(`  ${f}`);
    process.exitCode = 1;
  }
}

async function main() {
  // (`--from=<report.json>`: a report written with `--json`, said again as Markdown)
  const from = arg("from", null);
  if (typeof from === "string") return finishReport(JSON.parse(fs.readFileSync(from, "utf8")));
  ({ BIG, ST, WS, makeWorkspace, overviewOf, startLoopback } = await import("./core-perf-station.mjs"));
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
    pion.mt = PION_MT;
    log(`pion runtime: ${PION_MT ? "MT (--mt)" : "ST (--st)"}`);
  }
  const report = { runs: RUNS, size: SIZE, entries: data.entriesTotal, pionMode: kinds.includes("pion") ? (PION_MT ? "MT" : "ST") : undefined, machine: `${os.cpus()[0]?.model ?? "?"} ×${os.cpus().length}, ${(os.totalmem() / 2 ** 30).toFixed(0)} GB, ${process.platform}-${process.arch}, Node ${process.version}` };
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
  finishReport(report, { writeJson: JSON_OUT });
}

/// The bench's own checks, with no core run: a sample that is not a number, an error frame, an unreadable line, a
/// delta that does not apply, a reply that only a frame names, a wait for quiet that ran out and a runtime in another
/// mode than asked each fail a run, and a run with all of its figures does not.
async function selfTest() {
  const assert = (ok, what) => {
    if (!ok) throw new Error(`self-test: ${what}`);
  };
  const good = {
    run: 1, bootMs: 30, firstPageMs: 40, firstPageFromSubMs: 40, firstPageFromBootMs: 6, coldOpenMs: 6, coldOpenKb: 45, coldOpenMessages: 46,
    hotSwitchMs: [4, 4, 5], backToBigMs: 4, moreOpenMs: [4, 5], replyOpenMs: 4, burstOpenMs: 4, burstDigestMs: 4, historyMs: 10, historyKb: 64, liveMs: 0.3, replyMs: [3, 4],
    stormMs: NaN, stormWalKb: 0, chatsBytes: 22000, historyError: null, liveError: null, unreadable: [], timedOut: [],
    runtimeAsked: "ST", runtimeMode: "ST",
    memFirst: { rssMb: 50, hwmMb: 50 }, memOpened: { rssMb: 55, hwmMb: 55 }, memAfter: { rssMb: 57, hwmMb: 57 }, memEnd: { rssMb: 57, hwmMb: 57 },
  };
  assert(failuresOf(good, "linux").length === 0, `a whole run fails: ${failuresOf(good, "linux")}`);
  assert(failuresOf({ ...good, replyMs: [3, NaN, 4] }, "linux").some((f) => f.startsWith("replyMs: 1 of 3")), "a NaN reply passes");
  assert(failuresOf({ ...good, coldOpenMs: NaN }, "linux").length === 1, "a NaN cold open passes");
  assert(failuresOf({ ...good, memAfter: { rssMb: NaN, hwmMb: NaN } }, "linux").length === 1, "an unread RSS passes on Linux");
  assert(failuresOf({ ...good, memAfter: { rssMb: NaN, hwmMb: NaN } }, "darwin").length === 0, "RSS fails where it is not measured");
  assert(failuresOf({ ...good, coldOpenMessages: 0 }, "linux").length === 1, "a chat with no messages passes");
  const s = stat([1, NaN, 3]);
  assert(s.n === 2 && s.failed === 1 && s.p50 === 3, `stat ${JSON.stringify(s)}`);
  // (frames as a core writes them: an error ends history's wait, and is a failure, never its time)
  const core = { unreadable: [], bytes: 0, lastAt: 0, state: new Map(), messages: [], waiters: [] };
  let ended = null;
  core.waiters.push({ pred: (m) => m.m.id === 7 && ("error" in m.m || "value" in m.m), resolve: (r) => (ended = r), timer: null });
  ingest(core, '{"id":7,"error":{"code":"not_found","message":"x"}}', 5);
  assert(ended && "error" in ended.m, "an error frame does not end the wait");
  const h = ended;
  const historyMs = h && !("error" in h.m) ? h.at : NaN;
  assert(failuresOf({ ...good, historyMs, historyError: h.m.error.code }, "linux").length === 2, "an error frame times history");
  ingest(core, "{not json", 6);
  ingest(core, '{"id":9,"delta":[["patch"]]}', 7);
  ingest(core, '{"id":8,"value":{"a":[1]}}', 8);
  ingest(core, '{"id":8,"delta":"not ops"}', 9);
  assert(core.unreadable.length === 3, `unreadable lines: ${core.unreadable.join(" | ")}`);
  assert(failuresOf({ ...good, unreadable: core.unreadable }, "linux").length === 3, "unreadable lines pass");
  const report = { ts: { runs: [good] }, pion: { seed: { failures: ["cold sync showed no chats rows"] }, runs: [{ ...good, liveMs: NaN }] } };
  assert(reportFailures(report).length === 2, `report failures: ${reportFailures(report)}`);
  assert(failuresOf({ ...good, moreOpenMs: [4, NaN] }, "linux").length === 1, "one of the twenty not opened passes");
  // (a delta naming the reply whose path the value has not: both rejected as unreadable and brings no reply)
  let replied = null;
  const said = "bench reply 1-0 ";
  core.waiters.push({ pred: (m, c) => m.m.id === 11 && holdsText(c.state.get(11), said), resolve: (r) => (replied = r), timer: null });
  ingest(core, '{"id":11,"value":{"messages":[]}}', 10);
  const unreadableBefore = core.unreadable.length;
  ingest(core, JSON.stringify({ id: 11, delta: [{ path: ["absent"], append: [{ text: `${said}x` }] }] }), 11);
  assert(replied === null && msgsOf(core.state.get(11)) === 0, "a reply only a frame names has come");
  assert(core.unreadable.length === unreadableBefore + 1, "a delta for a missing path was accepted silently");
  assert(failuresOf({ ...good, unreadable: core.unreadable.slice(unreadableBefore) }, "linux").length === 1, "a non-applicable delta did not fail the run");
  ingest(core, JSON.stringify({ id: 11, delta: [{ path: ["messages"], append: [{ seq: 1, text: `${said}x` }] }] }), 12);
  assert(replied !== null, "a reply the value holds has not come");
  // (keyed ops use production `keyOf` + `JSON.stringify` matching: compound keys apply cleanly, scalar type mismatch fails)
  const keyedBefore = core.unreadable.length;
  ingest(core, JSON.stringify({ id: 12, value: { messages: [{ seq: 7, outgoing: false, text: "a" }, { seq: 8, outgoing: true, text: "b" }], items: [{ id: 7 }] } }), 13);
  ingest(core, JSON.stringify({ id: 12, delta: [{ path: ["messages"], key: ["seq", "outgoing"], drop: [7, false] }] }), 14);
  assert(core.unreadable.length === keyedBefore && core.state.get(12).messages.length === 1 && core.state.get(12).messages[0].seq === 8, "a valid compound-key drop was rejected");
  ingest(core, JSON.stringify({ id: 12, delta: [{ path: ["items"], key: ["id"], drop: "7" }] }), 15);
  assert(core.unreadable.length === keyedBefore + 1 && core.state.get(12).items.length === 1, "a scalar key type mismatch was accepted");
  // (a core that keeps saying something is never quiet: the wait runs out, is noted, and its time is no number)
  // (on a clock of the test's own: each wait moves it on, a busy core saying something at every step of it)
  const clockOf = (core, busy) => {
    let t = 0;
    return { now: () => t, sleep: async (ms) => { t += ms; if (busy) core.lastAt = t; } };
  };
  const busy = { lastAt: 0, dead: null };
  const q = await CoreProc.prototype.quiet.call(busy, 60, 200, "busy", clockOf(busy, true));
  assert(Number.isNaN(q) && busy.timedOut?.length === 1, `a wait for quiet that ran out answered ${q}`);
  assert(failuresOf({ ...good, timedOut: busy.timedOut }, "linux").length === 1, "a wait for quiet that ran out passes");
  const calm = { lastAt: -1000, dead: null };
  assert(await CoreProc.prototype.quiet.call(calm, 30, 1000, "calm", clockOf(calm, false)) === -1000 && !calm.timedOut, "a quiet core is not quiet");
  // (a report an older bench wrote, `--from`: judged by the figures it took, those it never took not missing)
  const { moreOpenMs, replyOpenMs, timedOut, runtimeAsked, runtimeMode, ...older } = good;
  assert(reportFailures({ pion: { runs: [older] } }).length === 0, `an older report fails: ${reportFailures({ pion: { runs: [older] } })}`);
  assert(reportFailures({ pion: { runs: [{ ...older, coldOpenMs: NaN }] } }).length === 1, "an older report's missing figure passes");
  assert(failuresOf(older, "linux").length === 2, "a run of this bench without its figures passes");
  // (an older report judged by the platform it was written on: RSS is not taken on macOS, and is on Linux)
  const unread = { ...older, memFirst: null, memOpened: null, memAfter: null, memEnd: null };
  const mac = { machine: "Apple M4 ×10, 32 GB, darwin-arm64, Node v24.22.1", pion: { runs: [unread] } };
  assert(reportFailures(mac).length === 0, `an older macOS report fails: ${reportFailures(mac)}`);
  const linux = { machine: "AMD Ryzen ×16, 21 GB, linux-x64, Node v24.22.1", pion: { runs: [unread] } };
  assert(reportFailures(linux).length === 4, `an older Linux report without RSS passes: ${reportFailures(linux)}`);
  // (the Pion runtime's mode: asked both ways whatever the environment says, and one it did not say fails the run)
  const st = spawnOf("pion", "d", "o", { bin: "b", mt: false, libDir: "l" }, { PION_CORE_MT: "1" });
  assert(st.args[0] === "--st" && st.env.PION_CORE_MT === "0", `--st under PION_CORE_MT=1: ${st.args} ${st.env.PION_CORE_MT}`);
  const mt = spawnOf("pion", "d", "o", { bin: "b", mt: true, libDir: "l" }, {});
  assert(mt.args[0] === "--mt" && mt.env.PION_CORE_MT === "1", "--mt not asked");
  assert(failuresOf({ ...good, runtimeMode: "MT" }, "linux").length === 1, "a runtime in another mode passes");
  assert(failuresOf({ ...good, runtimeMode: null }, "linux").length === 1, "a runtime that never said its mode passes");
  // (`--from` exits non-zero when the loaded report has failures and 0 when clean)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "core-perf-bench-selftest-"));
  try {
    const scriptPath = fileURLToPath(import.meta.url);
    const badPath = path.join(tmpDir, "bad.json");
    const okPath = path.join(tmpDir, "ok.json");
    const baseReport = {
      runs: 1,
      size: { chats: 10, big: 100, transcript: 50 },
      entries: 200,
      pionMode: "ST",
      machine: "Test ×4, 16 GB, linux-x64, Node v24.0.0",
    };
    const fakeSeed = {
      syncedMs: 10,
      allRows: 10,
      asked: 2,
      stationKb: 12,
      sentKb: 10,
      mem: { rssMb: 40, hwmMb: 40 },
      disk: { dbBytes: 1024, tables: { chat: 10, entry: 200, transcript: 50, md_kept: 0 } },
      failures: [],
    };
    const badRun = { ...good, coldOpenMs: null };
    fs.writeFileSync(badPath, JSON.stringify({ ...baseReport, pion: { seed: fakeSeed, summary: summarize([badRun]), runs: [badRun] } }));
    fs.writeFileSync(okPath, JSON.stringify({ ...baseReport, pion: { seed: fakeSeed, summary: summarize([good]), runs: [good] } }));
    let badStatus = 0;
    let badErr = "";
    try {
      execFileSync(process.execPath, [scriptPath, `--from=${badPath}`], { stdio: "pipe" });
    } catch (e) {
      badStatus = e.status ?? 1;
      badErr = String(e.stderr ?? "");
    }
    assert(badStatus === 1 && badErr.includes("1 figure(s) not measured"), `--from on a failed report exited ${badStatus}: ${badErr}`);
    execFileSync(process.execPath, [scriptPath, `--from=${okPath}`], { stdio: "pipe" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  log("core-perf-bench self-test: ok");
}

if (arg("self-test", false) === true) await selfTest();
else await main();
process.exit(process.exitCode ?? 0);
