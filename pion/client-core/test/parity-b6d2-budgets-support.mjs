import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
function pionc() {
  if (process.env.PIONC) return process.env.PIONC;
  const pin = fs.readFileSync(path.join(repoRoot, "pion/app/TOOLCHAIN"), "utf8").trim();
  const pinned = path.join(os.homedir(), ".cache/pion-ui-toolchain", pin, "bin/pionc");
  return fs.existsSync(pinned) ? pinned : path.join(os.homedir(), ".pion/bin/pionc");
}

export function buildPion(dir) {
  if (process.env.PION_PARITY_BIN) return new Pion(process.env.PION_PARITY_BIN);
  const bin = path.join(dir, "parity_cli");
  execFileSync(pionc(), ["build", "--release", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  return new Pion(bin);
}

export const spaced = (s) => s.replace(/\s+/g, " ").trim();

export function nodeSql(file) {
  const db = new DatabaseSync(file);
  const extState = { dirty: false };
  return {
    raw: db,
    extState,
    exec: (sql) => { extState.dirty = true; return db.exec(sql); },
    run: (sql, params = []) => { extState.dirty = true; return Number(db.prepare(sql).run(...params).changes ?? 0); },
    all: (sql, params = []) => {
      const s = db.prepare(sql);
      s.setReturnArrays(true);
      return s.all(...params);
    },
    close: () => db.close(),
  };
}

const textBytes = (v) => (typeof v === "string" ? Buffer.byteLength(v) : v instanceof Uint8Array ? v.byteLength : 0);
const writes = (sql) => /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(sql);

/// `parity_cli`, its `sql.*` asks answered by the database of the call, each counted: statements, rows returned, bytes
/// of text in them, statements that write, transactions begun; every statement seen kept for its plan.
export class Pion {
  /// (`env`: the process's environment, the bench's own when none is given)
  constructor(bin, env = undefined) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"], env });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.count = null;
    this.seen = new Map();
    this.log = null;
    this.stderr = "";
    this.dead = null;
    this.closing = false;
    this.proc.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(-4000);
    });
    // (a `parity_cli` that dies or cannot start fails every call waiting on it, and every later one, with what it said)
    const die = (why) => {
      if (this.dead) return;
      this.dead = new Error(`parity_cli ${why}${this.stderr ? `: ${this.stderr.trim()}` : ""}`);
      for (const w of this.waiting.splice(0)) w.reject(this.dead);
    };
    this.proc.on("error", (e) => die(`failed: ${e.message}`));
    this.proc.on("exit", (code, signal) => {
      if (!this.closing) die(`exited (code ${code}, signal ${signal})`);
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#answer(msg.sqlReq);
        else this.waiting.shift()?.resolve(msg);
      }
    });
  }

  #answer({ op, args }) {
    const reply = (o) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
    try {
      if (op === "sql.open") return reply({ ok: { id: 1 } });
      if (op === "sql.close") return reply({ ok: null });
      if (op === "sql.inTransaction") return reply({ ok: this.sql.raw.isTransaction });
      if (op === "sql.begin") {
        if (this.sql.raw.isTransaction) return reply({ err: "refused: in_transaction" });
        this.sql.raw.exec("BEGIN IMMEDIATE");
        return reply({ ok: null });
      }
      if (op === "sql.end") {
        if (this.sql.raw.isTransaction) this.sql.raw.exec(args.commit ? "COMMIT" : "ROLLBACK");
        return reply({ ok: null });
      }
      const c = this.count;
      const sql = args.sql;
      // (every statement asked, in order, with what it was given: for a test that runs them again, `log` set)
      if (this.log) this.log.push({ op, sql, params: args.params ?? [] });
      if (c) {
        c.statements++;
        if (/^\s*BEGIN\b/i.test(sql)) c.transactions++;
        else if (writes(sql)) {
          c.writes++;
          for (const v of args.params ?? []) c.writtenBytes += textBytes(v);
        }
        if (!this.seen.has(sql)) this.seen.set(sql, c.op);
        const k = spaced(sql).slice(0, 90);
        c.by[k] = (c.by[k] ?? 0) + 1;
      }
      if (op === "sql.exec") {
        const prev = this.sql.extState?.dirty;
        this.sql.exec(sql);
        if (this.sql.extState) this.sql.extState.dirty = prev;
        return reply({ ok: null });
      }
      if (op === "sql.run") {
        const prev = this.sql.extState?.dirty;
        const n = this.sql.run(sql, args.params ?? []);
        if (this.sql.extState) this.sql.extState.dirty = prev;
        return reply({ ok: n });
      }
      if (op === "sql.all") {
        const rows = this.sql.all(sql, args.params ?? []);
        if (c) {
          c.rows += rows.length;
          for (const r of rows) for (const v of r) c.bytes += textBytes(v);
        }
        return reply({ ok: rows });
      }
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      reply({ err: String(e?.message ?? e) });
    }
  }

  /// `op` on `sql`, counted: its answer and what it asked of the database.
  async call(sql, op, args, counted = true) {
    if (sql && sql.extState && sql.extState.dirty) {
      sql.extState.dirty = false;
      if (op !== "budget.open" && op !== "budget.clearRowCaches" && op !== "viewwork.open") {
        await this.call(sql, "budget.clearRowCaches", {}, false);
      }
    }
    this.sql = sql;
    this.count = counted ? { op, statements: 0, rows: 0, bytes: 0, writes: 0, writtenBytes: 0, transactions: 0, by: {} } : null;
    const resp = await new Promise((resolve, reject) => {
      if (this.dead) return reject(this.dead);
      this.waiting.push({ resolve, reject });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    }).finally(() => {
      this.sql = null;
    });
    const count = resp.sqlCount ?? this.count;
    this.count = null;
    if ("err" in resp) throw new Error(`${op}: ${resp.err}`);
    return { ok: resp.ok, count };
  }

  close() {
    this.closing = true;
    this.proc.stdin.end();
    this.proc.kill();
  }

  /// Its input ended and its own exit waited for (what it writes as it exits, a profile, written whole): its exit code.
  async finished() {
    this.closing = true;
    if (this.proc.exitCode !== null) return this.proc.exitCode;
    const exited = once(this.proc, "exit");
    this.proc.stdin.end();
    const [code] = await exited;
    return code;
  }
}

export async function coldRuntime(dir, accounts, files, request, onStarted, storageDir = dir, slowDevice = false) {
  const lib = path.join(dir, "runtime.a");
  const bin = path.join(dir, "startup");
  const compiler = pionc();
  if (!fs.existsSync(bin)) {
    // The station fixture can feed the running session, with no test entry point in the shipped ABI.
    // (CI: `PION_COLD_RUNTIME_WORKSPACE` is a copy of the job's test workspace, core_runtime a member of it, so every
    // package is built from the same place in it as parity_cli's and takes its `--release` objects from the CAS.)
    const workspace = process.env.PION_COLD_RUNTIME_WORKSPACE;
    let runtime;
    if (workspace) {
      runtime = path.join(workspace, "pion/client-core/packages/core_runtime");
    } else {
      const packages = path.join(repoRoot, "pion/client-core/packages");
      const fixtureRoot = path.join(dir, "fixture", "pion");
      const peers = path.join(fixtureRoot, "client-core/packages");
      fs.mkdirSync(peers, { recursive: true });
      for (const name of ["base", "rules", "plugin_registry", "plugin_sdk"]) fs.symlinkSync(path.join(repoRoot, "pion", name), path.join(fixtureRoot, name), "dir");
      for (const name of fs.readdirSync(packages)) {
        if (name !== "core_runtime") fs.symlinkSync(path.join(packages, name), path.join(peers, name), "dir");
      }
      runtime = path.join(peers, "core_runtime");
      fs.cpSync(path.join(packages, "core_runtime"), runtime, { recursive: true });
    }
    fs.copyFileSync(path.join(repoRoot, "pion/client-core/test/b6d1b1b_runtime_entries_test.pion"), path.join(runtime, "src/budget_station_event.pion"));
    execFileSync(compiler, ["build", "--release", "--no-main", "--init-symbol", "budget_runtime_init", "--emit-staticlib", lib, workspace ? path.relative(workspace, runtime) : runtime], { cwd: workspace || repoRoot });
    const rt = process.env.PION_RT_LIB || path.resolve(path.dirname(fs.realpathSync(compiler)), "../lib/libpionrt.a");
    execFileSync("cc", ["-O2", "-Wall", "-Wextra", "-Werror",
      "pion/client-core/test/parity-b6d2-budgets-host.c", "pion/client-core/packages/core_runtime/native/core_runtime_test_host.c",
      lib, rt, "-lpthread", "-lm", "-o", bin], { cwd: repoRoot });
  }
  const requests = Array.isArray(request) ? request : [request];
  const proc = spawn(bin, [storageDir, JSON.stringify(accounts), ...requests.map(r => r === "wake" ? "--wake" : r.stationEvent ? "--station-event=" + JSON.stringify(r.stationEvent) : JSON.stringify(r))], {
    stdio: ["pipe", "pipe", "inherit"],
    env: slowDevice ? { ...process.env, BUDGET_SLOW_DEVICE: "1" } : process.env,
  });
  const exited = once(proc, "exit");
  const handles = new Map();
  const opens = [], reads = [], writes = [], frames = [];
  let started = false;
  let startupReads = 0, startupMs = 0;
  const requestMs = [];
  const requestsAt = [], writesAt = [], messagesMade = [], rowsAt = [], wire = [];
  let requestIndex = -1;
  let entryRows = 0;
  try {
    for await (const line of createInterface({ input: proc.stdout })) {
      const msg = JSON.parse(line);
      if (msg.started) {
        started = true;
        startupReads = reads.length;
        startupMs = msg.startupMs;
        if (onStarted) await onStarted(opens);
        continue;
      }
      if ("requestDoneMs" in msg) { requestMs[requestIndex] = msg.requestDoneMs; continue; }
      if ("messagesMade" in msg) { messagesMade.push(msg.messagesMade); continue; }
      if ("requestIndex" in msg) {
        requestIndex = msg.requestIndex;
        rowsAt[requestIndex] = entryRows;
        requestsAt[requestIndex] = reads.length;
        writesAt[requestIndex] = writes.length;
        continue;
      }
      if (!msg.op) {
        frames.push(msg);
        wire.push({ frame: msg, index: requestIndex, size: Buffer.byteLength(line) });
        continue;
      }
      const { op, args } = msg;
      if (op === "sql.all.bin") {
        // This host only sends JSON. Count the read when the client retries with sql.all.
        proc.stdin.write(JSON.stringify({ error: "no operation sql.all.bin" }) + "\n");
        continue;
      }
      let value;
      if (op === "sql.open") {
        opens.push(args.name);
        // (an account's slot starts signed out on a `:memory:` database of its own before its account's is mounted:
        // core_runtime's account_slots.pion)
        const db = files.get(args.name) ?? (args.name === ":memory:" ? nodeSql(":memory:") : undefined);
        if (!db) throw new Error("unexpected database " + args.name);
        const id = handles.size + 1;
        handles.set(id, db);
        value = { id };
      } else if (op === "sql.turn") {
        // (a turn that held the core asks the shell's meter, which this host keeps none of: held.pion)
        value = { top: [], lost: false };
      } else if (op === "sql.total") {
        // (the shell's statement totals, which a turn that may hold the core marks before its first statement:
        // this host keeps none, so it answers none ran)
        value = { calls: 0, us: 0 };
      } else if (op === "sql.meter") {
        value = { entries: [], other: {} };
      } else {
        const db = handles.get(args.id);
        if (!db) throw new Error("unknown handle " + args.id);
        if (op === "sql.all") {
          reads.push(args.sql);
          value = db.all(args.sql, args.params);
          if (/^SELECT n, json FROM entry WHERE/i.test(args.sql)) entryRows += value.length;
        } else if (op === "sql.run" || op === "sql.exec") {
          if ((op === "sql.run" || /\b(BEGIN|COMMIT|CREATE|ALTER|DROP|INSERT|UPDATE|DELETE)\b/i.test(args.sql))) writes.push({ name: [...files].find(([, f]) => f === db)?.[0] ?? ":memory:", sql: args.sql });
          value = op === "sql.run" ? db.run(args.sql, args.params) : (db.exec(args.sql), null);
        } else if (op === "sql.begin" || op === "sql.end") {
          // (a step under a budget, as a host whose budget never runs out answers it: the database's upkeep,
          // `maint_within`; a budgeted run or read above goes as any)
          const sql = op === "sql.begin" ? "BEGIN IMMEDIATE" : args.commit ? "COMMIT" : "ROLLBACK";
          writes.push({ name: [...files].find(([, f]) => f === db)?.[0] ?? ":memory:", sql });
          db.exec(sql);
          value = null;
        } else if (op === "sql.inTransaction") value = db.raw.isTransaction;
        else if (op === "sql.close") value = null;
        else throw new Error("unexpected shell call " + op);
      }
      proc.stdin.write(JSON.stringify({ value }) + "\n");
    }
    const [code] = await exited;
    if (code !== 0 || !started) throw new Error(`startup exited ${code}`);
    return { opens, reads, requestsAt, writesAt, rowsAt, messagesMade, wire, startupReads, startupMs, requestMs, writes, frames };
  } finally {
    proc.stdin.end();
    proc.kill();
  }
}

export function assertCorpusShape(name, value, { types, shapes: SHAPES, empty }) {
  const fieldName = key => /^[A-Za-z]{1,24}$/.test(key);
  const pathAt = (path, k) => path === "" ? k : `${path}.${k}`;
  const shown = (path) => path === "" ? "(whole)" : path;
  function declared(ty, path, out, within = []) {
    if (typeof ty === "object") {
      if ("opt" in ty) return declared(ty.opt, path, out, within);
      if ("vec" in ty) {
        out.add(path);
        return declared(ty.vec, `${path}[]`, out, within);
      }
      if ("map" in ty) {
        out.add(path);
        return declared(ty.map, `${path}{}`, out, within);
      }
      return ty.tuple.forEach((t, i) => declared(t, `${path}[${i}]`, out, within));
    }
    const shape = SHAPES[ty];
    if (shape === undefined || shape.kind === "enum" || within.includes(ty)) return;
    const inner = [...within, ty];
    if (shape.kind === "tagged") {
      for (const [tag, variant] of Object.entries(shape.variants)) {
        declared(variant, `${pathAt(path, shape.content)}(${tag})`, out, inner);
      }
    } else {
      for (const f of shape.fields) declared(f.ty, pathAt(path, f.name), out, inner);
    }
  }
  function holding(v, ty, path, out) {
    if (v === null || v === undefined) return;
    if (typeof ty === "object") {
      if ("opt" in ty) return holding(v, ty.opt, path, out);
      if ("vec" in ty) {
        if (!Array.isArray(v)) return;
        if (v.length > 0) out.add(path);
        return v.forEach((x) => holding(x, ty.vec, `${path}[]`, out));
      }
      if ("map" in ty) {
        if (typeof v !== "object") return;
        const xs = Object.values(v);
        if (xs.length > 0) out.add(path);
        return xs.forEach((x) => holding(x, ty.map, `${path}{}`, out));
      }
      if (Array.isArray(v)) ty.tuple.forEach((t, i) => holding(v[i], t, `${path}[${i}]`, out));
      return;
    }
    const shape = SHAPES[ty];
    if (shape === undefined || shape.kind === "enum" || typeof v !== "object") return;
    const o = v;
    if (shape.kind === "tagged") {
      const t = shape.variants[String(o[shape.tag])];
      if (t !== undefined) holding(o[shape.content], t, `${pathAt(path, shape.content)}(${String(o[shape.tag])})`, out);
    } else {
      for (const f of shape.fields) holding(o[f.name], f.ty, pathAt(path, f.name), out);
    }
  }
  function found(v, path, all, held) {
    if (v === null || typeof v !== "object") return;
    all.add(path);
    const xs = Array.isArray(v) ? v : Object.values(v);
    if (xs.length > 0) held.add(path);
    if (Array.isArray(v)) v.forEach((x) => found(x, `${path}[]`, all, held));
    else {
      for (const [k, x] of Object.entries(v)) found(x, fieldName(k) ? pathAt(path, k) : `${path}{}`, all, held);
    }
  }
  const under = (path, outer) => path !== outer && (outer === "" || path.startsWith(outer) && "[{.(".includes(path[outer.length]));

  const all = new Set(), held = new Set();
  assert.ok(value != null && value.loading !== true, name);
  if (types[name] === undefined) found(value, "", all, held);
  else {
    declared(types[name], "", all);
    holding(value, types[name], "", held);
  }
  const missing = [...all].filter(p => !held.has(p));
  const roots = missing.filter(p => !missing.some(other => under(p, other))).map(shown);
  assert.deepEqual(roots.sort(), Object.keys(empty[name] ?? {}).sort(), name);
}
