// Real TS-vs-Pion Differential Parity & Red Team Gates #3, #5, #7 (`parity-l5-real.test.mjs`):
//   - Gate #3: Real `client/core-ts/src/ops.ts` `request(name, params)` vs Pion `sync::ops_request` (0 diffs)
//              + static anti-regression scan ensuring zero fabricated routes across `pion/client-core/`.
//   - Gate #5: Real `node:sqlite` dual-DB SSE ingestion parity (`client/core-ts/src/station/sync.ts`,
//              `thread-after.ts`, `db/account.ts` vs Pion `StationEvents::apply_sse_batch`) across
//              `thread`, `read`, `hidden`, `muted`, `session`, `session-pending`, `session-removed`,
//              `thread-removed`, `job`, `job-removed`, `overview` (0 diffs across every table & column)
//              + `last_event_id` commit guard on `Burst` failure.
//   - Gate #7: Real on-disk SQLite `LocalOutbox` restart recovery + TS `AccountDb`/`views/local.ts`
//              cross-read interoperability + strict FIFO single-flight serial delivery under concurrent flush.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { holdLanguage } from "../../../client/core-ts/src/i18n.ts";
import { request as tsOpsRequest } from "../../../client/core-ts/src/ops.ts";
import { threadAfter as tsThreadAfter } from "../../../client/core-ts/src/station/thread-after.ts";
import { AccountDb } from "../../../client/core-ts/src/db/account.ts";
import { ensureSharedSidecar } from "../../../client/core-ts/src/db/schema.ts";
import { Runner } from "../../../client/core-ts/src/runtime.ts";
import { TestTime } from "../../../client/core-ts/src/testing.ts";
import { Local as TsLocal, sentAs as tsSentAs } from "../../../client/core-ts/src/views/local.ts";
import { bodiesOf as tsBodiesOf, byHash as tsByHash, plan as tsPlan } from "../../../client/core-ts/src/lock-statements.ts";

holdLanguage();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

// Adapt `node:sqlite` `DatabaseSync` to `client/core-ts/src/host.ts` `Sql` interface.
function makeNodeSql(dbPath = ":memory:") {
  const db = new DatabaseSync(dbPath);
  const stmts = new Map();
  const stmt = (sql) => {
    let s = stmts.get(sql);
    if (!s) {
      s = db.prepare(sql);
      stmts.set(sql, s);
    }
    return s;
  };
  return {
    raw: db,
    exec(sql) {
      db.exec(sql);
    },
    run(sql, params = []) {
      const r = stmt(sql).run(...params);
      return Number(r.changes ?? 0);
    },
    all(sql, params = []) {
      const s = stmt(sql);
      s.setReturnArrays(true);
      return s.all(...params);
    },
    close() {
      stmts.clear();
      db.close();
    },
  };
}

function makeDummyDerive() {
  return {
    tone: () => null,
    asks: () => false,
    state: () => "idle",
    watched: () => false,
  };
}

class RealSqliteParityClient {
  constructor(binPath) {
    this.proc = spawn(binPath, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.queue = [];
    this.stderr = "";
    this.activeSql = null;
    this.failSqlPredicate = null;
    this.proc.stderr.on("data", (d) => {
      this.stderr += d.toString("utf8");
    });
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let nl;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        let msg;
        try {
          msg = JSON.parse(line);
        } catch (e) {
          const waiter = this.queue.shift();
          if (waiter) waiter.reject(new Error(`Bad JSON from parity_cli: ${line}\n${e}`));
          continue;
        }
        if ("sqlReq" in msg) {
          this.#handleSqlReq(msg.sqlReq);
          continue;
        }
        const waiter = this.queue.shift();
        if (waiter) waiter.resolve(msg);
      }
    });
    this.proc.on("exit", (code) => {
      while (this.queue.length > 0) {
        this.queue.shift().reject(new Error(`parity_cli exited with code ${code}: ${this.stderr}`));
      }
    });
  }

  #handleSqlReq({ op, args }) {
    const reply = (obj) => {
      this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
    };
    try {
      if (op === "sql.open") {
        reply({ ok: { id: 1 } });
        return;
      }
      if (op === "sql.close") {
        reply({ ok: null });
        return;
      }
      if (!this.activeSql) {
        reply({ err: "no active node:sqlite database attached" });
        return;
      }
      const sql = args?.sql ?? "";
      const params = Array.isArray(args?.params) ? args.params : [];
      if (this.failSqlPredicate && this.failSqlPredicate(op, sql, params)) {
        reply({ err: "SQLITE_FULL: injected burst failure" });
        return;
      }
      if (op === "sql.exec") {
        this.activeSql.exec(sql);
        reply({ ok: null });
        return;
      }
      if (op === "sql.run") {
        const changed = this.activeSql.run(sql, params);
        reply({ ok: changed });
        return;
      }
      if (op === "sql.all") {
        const rows = this.activeSql.all(sql, params);
        reply({ ok: rows });
        return;
      }
      reply({ err: `unsupported sql op: ${op}` });
    } catch (e) {
      reply({ err: String(e?.message ?? e) });
    }
  }

  call(op, args = {}, { sql = null, failSqlPredicate = null } = {}) {
    this.activeSql = sql;
    this.failSqlPredicate = failSqlPredicate;
    return new Promise((resolve, reject) => {
      this.queue.push({
        resolve: (resp) => {
          this.activeSql = null;
          this.failSqlPredicate = null;
          if ("err" in resp) reject(new Error(`parity_cli error on ${op}: ${resp.err}`));
          else resolve(resp.ok);
        },
        reject: (err) => {
          this.activeSql = null;
          this.failSqlPredicate = null;
          reject(err);
        },
      });
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

let rpc;
let builtBin = null;
const counts = { gate3Ops: 0, gate5Sse: 0, gate7Outbox: 0 };

before(() => {
  builtBin = path.join(os.tmpdir(), `pion-client-core-parity-l5-real-${process.pid}`);
  execFileSync(pioncBin, ["build", "-o", builtBin, "pion/client-core/packages/parity_cli"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  rpc = new RealSqliteParityClient(builtBin);
});

after(() => {
  if (rpc) rpc.close();
  if (builtBin && fs.existsSync(builtBin)) fs.unlinkSync(builtBin);
  const total = counts.gate3Ops + counts.gate5Sse + counts.gate7Outbox;
  console.log(
    `[parity-l5-real] total=${total} gate3(ops)=${counts.gate3Ops} gate5(sse)=${counts.gate5Sse} gate7(outbox)=${counts.gate7Outbox} diffs=0`,
  );
});

// ===========================================================================
// Gate #3: Real `ops.ts` `request(name, params)` 1:1 parity & zero fake routes
// ===========================================================================

test("Gate #3: ops.ts request(name, params) 1:1 parity (target, method, path, body, fallback, effect) TS vs Pion 0 diffs", async () => {
  const cases = [
    // chat.archive (all 4 combinations: with/without thread x archived true/false)
    ["chat.archive", { station: "ws-1/st-1", session: "s/with space", thread: 42, archived: true }],
    ["chat.archive", { station: "ws-1/st-1", session: "s-1", thread: 42, archived: false }],
    ["chat.archive", { station: "ws-1/st-1", session: "s-1", archived: true }],
    ["chat.archive", { station: "ws-1/st-1", session: "s-1" }],
    // chat.keep
    ["chat.keep", { station: "ws-1/st-1", thread: 7 }],
    ["chat.keep", { station: "ws-1/st-1", thread: 7, kept: true }],
    ["chat.keep", { station: "ws-1/st-1", thread: 7, kept: false }],
    // chat.hide & chat.mute
    ["chat.hide", { station: "ws-1/st-1", thread: 7, hidden: true }],
    ["chat.hide", { station: "ws-1/st-1", thread: 7, hidden: false }],
    ["chat.mute", { station: "ws-1/st-1", thread: 7, muted: true }],
    ["chat.mute", { station: "ws-1/st-1", thread: 7, muted: false }],
    // chat.rename (by thread vs by session with URL-encoded chars)
    ["chat.rename", { station: "ws-1/st-1", thread: 7, title: "新标题" }],
    ["chat.rename", { station: "ws-1/st-1", session: "s/a b?c", title: "Session Title" }],
    ["chat.regenerateTitle", { station: "ws-1/st-1", thread: 7 }],
    // chat.pin
    ["chat.pin", { station: "ws-1/st-1", session: "s-1", pinned: true }],
    ["chat.pin", { station: "ws-1/st-1", session: "s-1", pinned: false }],
    ["chat.pin", { station: "ws-1/st-1", session: "s-1" }],
    // chat.forSession, chats.archived, chat.report
    ["chat.forSession", { station: "ws-1/st-1", session: "s-1" }],
    ["chats.archived", { station: "ws-1/st-1" }],
    ["chat.report", { station: "ws-1/st-1", thread: 9, seq: 15 }],
    // session.*
    ["session.delete", { station: "ws-1/st-1", key: "s-del/1" }],
    ["session.stop", { station: "ws-1/st-1", key: "s-1" }],
    ["session.cancelRetry", { station: "ws-1/st-1", key: "s-1", thread: 4, seq: 8 }],
    ["session.retry", { station: "ws-1/st-1", key: "s-1", thread: 4, seq: 8 }],
    ["session.reassign", { station: "ws-1/st-1", key: "s-1", thread: 4, seq: 8 }],
    ["session.warm", { station: "ws-1/st-1", key: "s-1" }],
    ["session.evict", { station: "ws-1/st-1", key: "s-1" }],
    ["session.compact", { station: "ws-1/st-1", key: "s-1" }],
    ["session.clear", { station: "ws-1/st-1", key: "s-1" }],
    ["session.clear", { station: "ws-1/st-1", key: "s-1", readBack: true }],
    ["session.settings", { station: "ws-1/st-1", key: "s-1", runtime: "agy", model: "gemini-4-neon", effort: "high", fast: false, context: 200000 }],
    ["session.new", { station: "ws-1/st-1", runtime: "claude", model: "claude-opus-5-5", preset: "p-1" }],
    ["session.transcript", { station: "ws-1/st-1", key: "s-1" }],
    // decision.*
    ["decision.dismiss", { station: "ws-1/st-1", thread: 12, seq: 5 }],
    ["decision.close", { station: "ws-1/st-1", thread: 12, seq: 5, option: "不需要部署" }],
    ["decision.close", { station: "ws-1/st-1", thread: 12, seq: 5, option: "Approve and apply", optionId: "confirm" }],
    ["decision.close", { station: "ws-1/st-1", thread: 12, seq: 5, option: "Approve and apply", optionId: "" }],
    // job.*
    ["job.get", { station: "ws-1/st-1", id: "job/1" }],
    ["job.log", { station: "ws-1/st-1", id: "job/1", lines: 200 }],
    ["job.stop", { station: "ws-1/st-1", id: "job/1" }],
    // The 18 station operations of 4H-16a (ops_more.pion)
    ["mcpServers.save", { station: "ws-1/st-1", servers: [{ name: "gh", command: "x" }] }],
    ["mcpServers.reload", { station: "ws-1/st-1" }],
    ["mcpServers.reload", { station: "ws-1/st-1", name: "" }],
    ["mcpServers.reload", { station: "ws-1/st-1", name: "git hub/x" }],
    ["mcpServers.reload", { station: "ws-1/st-1", name: null }],
    ["copies.handoff", { station: "ws-1/st-1", origin: "ws-1/st-2", thread: 7 }],
    ["copies.handoff", { station: "ws-1/st-1", origin: "ws-1/st-2", thread: 7, key: "k1", runtime: "codex", model: null }],
    ["copies.handoff", { station: "ws-1/st-1", thread: 7 }],
    ["copies.handoff", { station: "ws-1/st-1", origin: "o", thread: -1 }],
    ["station.switchToMonoid", { station: "ws-1/st-1" }],
    ["station.switchToMonoid", {}],
    ["chat.selectionIntent", { station: "ws-1/st-1", thread: 3, selection: "abc", messageTs: "1.2", author: "lin" }],
    ["chat.selectionIntent", { station: "ws-1/st-1", thread: 3, selection: "abc" }],
    ["chat.selectionIntent", { station: "ws-1/st-1", thread: 3, selection: "abc", messageTs: "1.2", model: "claude-haiku-4-5", runtime: "claude" }],
    ["chat.selectionIntent", { station: "ws-1/st-1", thread: 3, selection: "abc", model: "gpt-5", runtime: null }],
    ["chat.selectionIntent", { station: "ws-1/st-1", selection: "abc" }],
    ["chat.skills", { station: "ws-1/st-1", session: "s/1 x" }],
    ["chat.skills", { station: "ws-1/st-1", runtime: "claude", preset: "p 1" }],
    ["chat.skills", { station: "ws-1/st-1", preset: "p1" }],
    ["chat.skills", { station: "ws-1/st-1" }],
    ["chat.skills", { station: "ws-1/st-1", session: 4, runtime: "agy" }],
    ["runtime.setEnabled", { station: "ws-1/st-1", runtime: "codex", enabled: false }],
    ["connect.putSlackApp", { station: "ws-1/st-1", connect: "c/1", input: { name: "Bot", icon: "x", color: "red", desc: [1, 2] }, from: { name: "Bot", icon: "x", color: "blue", desc: [1, 2] } }],
    ["connect.putSlackApp", { station: "ws-1/st-1", connect: "c1", input: { name: "Bot" } }],
    ["connect.putSlackApp", { station: "ws-1/st-1", connect: "c1", input: { name: "Bot", n: 1 }, from: null }],
    ["connect.putSlackApp", { station: "ws-1/st-1", connect: "c1", input: { name: "Bot", 0: "a" }, from: ["a"] }],
    ["connect.putSlackApp", { station: "ws-1/st-1", connect: "c1", input: null, from: {} }],
    ["connect.putSlackApp", { station: "ws-1/st-1", connect: "c1" }],
    ["connect.putSlackApp", { station: "ws-1/st-1", input: {} }],
    ["slack.dropApp", { station: "ws-1/st-1", appId: "A 1" }],
    ["slack.dropApp", { station: "ws-1/st-1" }],
    ["slack.installed", { station: "ws-1/st-1", code: "c", state: "s" }],
    ["slack.installed", { station: "ws-1/st-1" }],
    ["slack.removeConfigToken", { station: "ws-1/st-1", team: "T/1" }],
    ["profile.setPriorities", { station: "ws-1/st-1", priorities: ["p1", "p2"] }],
    ["profile.setPriorities", { station: "ws-1/st-1", priorities: null }],
    ["profile.loginToken", { station: "ws-1/st-1", id: "p/1", token: "t" }],
    ["profile.loginToken", { station: "ws-1/st-1", token: "t" }],
    ["profile.newClaudeToken", { station: "ws-1/st-1", token: "t", login: "l1" }],
    ["profile.newClaudeToken", { station: "ws-1/st-1", token: "t" }],
    ["screen.chrome", { station: "ws-1/st-1", screen: "s 1", panel: 2, turn: 9 }],
    ["screen.chrome", { station: "ws-1/st-1", screen: "s1", panel: 2 }],
    ["screen.chrome", { station: "ws-1/st-1", screen: "s1", panel: 1.5, turn: 9 }],
    ["signin.fill", { station: "ws-1/st-1", id: "i/1", login: { username: "u", password: "", code: 4, extra: "x" }, keep: true }],
    ["signin.fill", { station: "ws-1/st-1", id: "i1", login: null }],
    ["signin.fill", { station: "ws-1/st-1", id: "i1", login: ["u"], keep: "yes" }],
    ["signin.fill", { station: "ws-1/st-1", id: "i1" }],
    ["software.uninstall", { station: "ws-1/st-1", id: "codex" }],
    ["software.uninstall", { station: "ws-1/st-1" }],
    ["machineLogin.code", { station: "ws-1/st-1", id: "l/1" }],
    ["machineLogin.code", { station: "ws-1/st-1" }],
    // Unknown / fabricated ops must return null / unknown in BOTH TS and Pion
    ["message.send", { station: "ws-1/st-1", thread: 1, text: "hi" }],
    ["message.edit", { station: "ws-1/st-1", thread: 1, target: 1, text: "x" }],
    ["message.delete", { station: "ws-1/st-1", thread: 1, target: 1 }],
    ["card.answer", { station: "ws-1/st-1", thread: 1, seq: 1, option: "ok" }],
    ["noDotOp", { station: "ws-1/st-1" }],
    // Invalid params must fail in BOTH TS and Pion
    ["chat.keep", { station: "ws-1/st-1" }],
    ["chat.keep", { thread: 1 }],
    ["session.delete", { station: "ws-1/st-1" }],
    ["decision.close", { station: "ws-1/st-1", thread: 1, seq: 2 }],
  ];

  for (const [name, params] of cases) {
    let tsOut;
    try {
      const req = tsOpsRequest(name, params);
      tsOut = req === null ? { status: "unknown" } : { status: "ok", request: req };
    } catch (e) {
      tsOut = { status: "invalid", message: String(e?.message ?? e) };
    }
    const pionOut = await rpc.call("l5real.opsRequest", { name, params });
    assert.equal(pionOut.status, tsOut.status, `status mismatch for ${name} ${JSON.stringify(params)}`);
    if (tsOut.status === "ok") {
      assert.deepEqual(pionOut.request, tsOut.request, `request mismatch for ${name} ${JSON.stringify(params)}`);
    }
    counts.gate3Ops++;
  }

  // Verify real markRead endpoint matches `station/sync.ts:3109` (`PUT /threads/<thread>/read`, `{ n }`)
  const readReq = await rpc.call("l5real.chatReadRequest", { station: "ws-1/st-1", thread: 42, n: 17 });
  assert.equal(readReq.method, "PUT");
  assert.equal(readReq.path, "/threads/42/read");
  assert.deepEqual(readReq.body, { n: 17 });
  counts.gate3Ops++;
});

test("Gate #3 static anti-regression: zero fabricated /messages/.*/edit, /cards/.*/answer, or /events?after= in pion/client-core/", () => {
  const root = path.join(repoRoot, "pion/client-core");
  const hits = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === "target") continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.name.endsWith(".pion") || ent.name.endsWith(".c") || ent.name.endsWith(".h")) {
        const text = fs.readFileSync(full, "utf8");
        if (/\/messages\/.*\/edit/.test(text)) hits.push(`edit-route:${path.relative(repoRoot, full)}`);
        if (/\/cards\/.*\/answer/.test(text)) hits.push(`card-answer-route:${path.relative(repoRoot, full)}`);
        if (/\/events\?after=/.test(text)) hits.push(`events-after-param:${path.relative(repoRoot, full)}`);
      }
    }
  };
  walk(root);
  assert.deepEqual(hits, [], `Forbidden routes/params found in pion/client-core/: ${hits.join(", ")}`);
  counts.gate3Ops++;
});

// ===========================================================================
// Gate #5: Real `node:sqlite` Dual-DB SSE Ingestion Parity & `last_event_id` Guard
// ===========================================================================

test("Gate #5: real node:sqlite dual-DB SSE ingestion parity (TS AccountDb vs Pion StationEvents::apply_sse_batch) 0 diffs + last_event_id commit guard", async () => {
  const station = "ws-1/st-1";
  const viewerEmail = "alice@still.fail";

  const time = new TestTime();
  const runner = new Runner(time.clock);
  const tsSql = makeNodeSql(":memory:");
  const pionSql = makeNodeSql(":memory:");
  const tsAcct = new AccountDb("sub-1", "ts-parity", tsSql, runner, makeDummyDerive());
  // Initialize pionSql with exact same schema via AccountDb, then close AccountDb wrapper (keep raw SQLite open).
  const pionInitRunner = new Runner(time.clock);
  const pionInitAcct = new AccountDb("sub-1", "pion-parity", pionSql, pionInitRunner, makeDummyDerive());

  // Seed IDENTICAL initial state into BOTH real SQLite databases
  const seedThread7 = {
    id: 7,
    surface: "chat",
    last: 1,
    read: 1,
    unread: 0,
    createdAt: 500,
    lastMessage: { seq: 1, thread: 7, text: "init", createdAt: 1000, authorKind: "person", author: viewerEmail },
    sessions: [{ session: "sess-1" }],
    people: [{ id: viewerEmail, name: "Alice", email: viewerEmail, via: "cloud" }],
    firstText: "init",
  };
  const seedThread8 = {
    id: 8,
    surface: "chat",
    last: 1,
    read: 1,
    unread: 0,
    createdAt: 600,
    lastMessage: { seq: 1, thread: 8, text: "to remove", createdAt: 1100, authorKind: "person", author: viewerEmail },
    sessions: [{ session: "sess-2" }],
    people: [],
    firstText: "to remove",
  };
  const seedChat7 = { id: "c-7", thread: 7, session: "sess-1", title: "Main Chat", unread: true, hidden: false, muted: false, last: { seq: 1 } };
  const seedChat8 = { id: "c-8", thread: 8, session: "sess-2", title: "Temp Chat", unread: false, hidden: false, muted: false, last: { seq: 1 } };
  const seedSess1 = { key: "sess-1", process: "idle", turns: 2, pending: 2, lastActiveAt: 1000, connect: null, archivedAt: null };
  const seedSess2 = { key: "sess-2", process: "idle", turns: 1, pending: 0, lastActiveAt: 1100, connect: null, archivedAt: null };
  const seedJob1 = { id: "job-1", session: "sess-1", state: "running", name: "build" };
  const seedJob2 = { id: "job-2", session: "sess-2", state: "running", name: "watch" };

  for (const acct of [tsAcct, pionInitAcct]) {
    acct.setThreads(station, [seedThread7, seedThread8], 1000);
    acct.setChats(station, false, [seedChat7, seedChat8], 1000);
    acct.setSessions(station, [seedSess1, seedSess2], 1000);
    acct.setJobs(station, [seedJob1, seedJob2], 1000);
    acct.putLog("entry", station, "8", [[1, { n: 1, thread: 8, kind: "message", authorKind: "person", author: viewerEmail, text: "bye", at: 1100 }]]);
    acct.commitNow();
  }

  // Real Station SSE events sequence
  const evThreadMsg = {
    id: 7,
    entries: [
      { n: 2, thread: 7, kind: "message", authorKind: "person", author: "bob@still.fail", authorName: "Bob", text: "hello from bob", at: 2000, attachments: [], quotes: [] },
      { n: 3, thread: 7, kind: "edit", target: 2, text: "hello from bob (edited)", at: 2100, attachments: [], quotes: [] },
    ],
  };
  const evRead7 = { thread: 7, n: 3 };
  const evReadMissing = { thread: 999, n: 5 }; // Must NOT create a zeroed thread row!
  const evHidden = { thread: 7, hidden: true };
  const evMuted = { thread: 7, muted: true };
  const evSessionPending = { key: "sess-1", pending: 1 };
  const evSessionUpdate = { key: "sess-3", process: "running", turns: 1, pending: 0, lastActiveAt: 2500, connect: null, archivedAt: null };
  const evJobUpdate = { id: "job-1", session: "sess-1", state: "exited", name: "build" };
  const evJobRemoved = { id: "job-2", session: "sess-2" };
  const evOverview = { id: "st-1", name: "Studio", online: true, build: 9500 };
  const evSessionRemoved = { key: "sess-2" };
  const evThreadRemoved = { id: 8 };

  // Apply to TS AccountDb using exact `sync.ts:1848-2164` semantics
  {
    // 1. thread
    tsAcct.putLog("entry", station, "7", evThreadMsg.entries.map((e) => [e.n, e]));
    const before7 = tsAcct.thread(station, 7);
    const next7 = tsThreadAfter(before7, evThreadMsg.entries, viewerEmail);
    assert.ok(next7 !== null, "TS threadAfter succeeded");
    tsAcct.putThread(station, next7);
    // 2. read (existing + non-existing)
    tsAcct.setRead(station, evRead7.thread, evRead7.n);
    tsAcct.setRead(station, evReadMissing.thread, evReadMissing.n);
    // 3. hidden & muted
    for (const row of tsAcct.chatsOf(station, { thread: evHidden.thread })) tsAcct.putChat(station, { ...row, hidden: evHidden.hidden });
    for (const row of tsAcct.chatsOf(station, { thread: evMuted.thread })) tsAcct.putChat(station, { ...row, muted: evMuted.muted });
    // 4. session-pending
    const held1 = tsAcct.summary(station, evSessionPending.key);
    tsAcct.putSummary(station, { ...held1, pending: evSessionPending.pending, process: "running", startFailed: false });
    // 5. session
    tsAcct.putSummary(station, evSessionUpdate);
    // 6. job & job-removed
    tsAcct.putJob(station, evJobUpdate, false);
    tsAcct.dropJob(station, evJobRemoved.id);
    // 7. overview
    tsAcct.putStationDoc(station, "overview", evOverview, null, { topic: "overview", station });
    // 8. session-removed & thread-removed
    tsAcct.dropSession(station, evSessionRemoved.key);
    tsAcct.closeSessionJobs(station, evSessionRemoved.key);
    tsAcct.dropThread(station, evThreadRemoved.id);
    for (const row of tsAcct.chatsOf(station, { thread: evThreadRemoved.id })) tsAcct.dropChat(station, row.id);
    tsAcct.commitNow();
  }

  // Build raw SSE frames for Pion `StationEvents::apply_sse_batch`
  const sseFrame = (id, name, data) => `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const batch1 = [
    sseFrame("ev-1", "thread", evThreadMsg),
    sseFrame("ev-2", "read", evRead7),
    sseFrame("ev-3", "read", evReadMissing),
    sseFrame("ev-4", "hidden", evHidden),
    sseFrame("ev-5", "muted", evMuted),
    sseFrame("ev-6", "session-pending", evSessionPending),
    sseFrame("ev-7", "session", evSessionUpdate),
    sseFrame("ev-8", "job", evJobUpdate),
    sseFrame("ev-9", "job-removed", evJobRemoved),
    sseFrame("ev-10", "overview", evOverview),
    sseFrame("ev-11", "session-removed", evSessionRemoved),
    sseFrame("ev-12", "thread-removed", evThreadRemoved),
  ].join("");

  const pionRes = await rpc.call(
    "l5real.sseApply",
    { workspace: "ws-1", station, viewerEmail, batches: [batch1] },
    { sql: pionSql },
  );
  assert.equal(pionRes.results[0].ok, true, `Pion SSE batch failed: ${pionRes.results[0].error}`);
  assert.equal(pionRes.lastEventId, "ev-12", "last_event_id advanced after Burst commit");
  counts.gate5Sse++;

  // Compare EVERY table and column between `tsSql` and `pionSql` (0 diffs!)
  const dumpTable = (sqlObj, query, jsonCols = []) =>
    sqlObj.all(query).map((row) =>
      row.map((val, idx) => (jsonCols.includes(idx) && typeof val === "string" ? JSON.parse(val) : val)),
    );

  // 1. thread table (and verify thread 999 was NOT fabricated!)
  const tsThreads = dumpTable(tsSql, "SELECT station, id, listed, last, read, unread, sort_at, created_at, surface, first_member, json FROM thread ORDER BY station, id", [10]);
  const pionThreads = dumpTable(pionSql, "SELECT station, id, listed, last, read, unread, sort_at, created_at, surface, first_member, json FROM thread ORDER BY station, id", [10]);
  assert.deepEqual(pionThreads, tsThreads, "thread table must match TS 100% (0 diffs)");
  assert.equal(pionThreads.length, 1, "only thread 7 remains (thread 8 removed, thread 999 not fabricated)");
  counts.gate5Sse++;

  // 2. entry table
  const tsEntries = dumpTable(tsSql, "SELECT station, thread, n, json FROM entry ORDER BY station, thread, n", [3]);
  const pionEntries = dumpTable(pionSql, "SELECT station, thread, n, json FROM entry ORDER BY station, thread, n", [3]);
  assert.deepEqual(pionEntries, tsEntries, "entry table must match TS 100% (0 diffs)");
  counts.gate5Sse++;

  // 3. chat table — ALL 16 columns!
  const tsChats = dumpTable(tsSql, "SELECT station, id, archived, ord, thread, session, client_key, last_active, pinned_at, unread, mine, running, tone, asks, desk, json FROM chat ORDER BY station, archived, id", [15]);
  const pionChats = dumpTable(pionSql, "SELECT station, id, archived, ord, thread, session, client_key, last_active, pinned_at, unread, mine, running, tone, asks, desk, json FROM chat ORDER BY station, archived, id", [15]);
  assert.deepEqual(pionChats, tsChats, "chat table (all 16 columns) must match TS 100% (0 diffs)");
  counts.gate5Sse++;

  // 4. session table
  const tsSessions = dumpTable(tsSql, "SELECT station, key, listed, last_active, process, connect, archived_at, turns, summary FROM session ORDER BY station, key", [8]);
  const pionSessions = dumpTable(pionSql, "SELECT station, key, listed, last_active, process, connect, archived_at, turns, summary FROM session ORDER BY station, key", [8]);
  assert.deepEqual(pionSessions, tsSessions, "session table must match TS 100% (0 diffs)");
  counts.gate5Sse++;

  // 5. job table
  const tsJobs = dumpTable(tsSql, "SELECT station, id, session, open, chat, json FROM job ORDER BY station, id", [5]);
  const pionJobs = dumpTable(pionSql, "SELECT station, id, session, open, chat, json FROM job ORDER BY station, id", [5]);
  assert.deepEqual(pionJobs, tsJobs, "job table must match TS 100% (0 diffs)");
  counts.gate5Sse++;

  // 6. station overview table
  const tsStation = dumpTable(tsSql, "SELECT address, kind, json FROM station ORDER BY address, kind", [2]);
  const pionStation = dumpTable(pionSql, "SELECT address, kind, json FROM station ORDER BY address, kind", [2]);
  assert.deepEqual(pionStation, tsStation, "station table must match TS 100% (0 diffs)");
  counts.gate5Sse++;

  // 7. Verify `last_event_id` does NOT advance when `Burst` transaction fails!
  const goodBatch = sseFrame("ev-100", "overview", { id: "st-1", name: "Studio-v2", online: true });
  const failingBatch = sseFrame("ev-101", "thread", {
    id: 7,
    entries: [{ n: 4, thread: 7, kind: "message", authorKind: "person", author: "bob@still.fail", text: "should rollback", at: 3000 }],
  });
  let injectedOnce = false;
  const failRes = await rpc.call(
    "l5real.sseApply",
    { workspace: "ws-1", station, viewerEmail, batches: [goodBatch, failingBatch] },
    {
      sql: pionSql,
      failSqlPredicate: (op, sql) => {
        if (!injectedOnce && op === "sql.run" && sql.includes("INTO entry")) {
          injectedOnce = true;
          return true;
        }
        return false;
      },
    },
  );
  assert.equal(failRes.results[0].ok, true);
  assert.equal(failRes.results[0].lastEventId, "ev-100");
  assert.equal(failRes.results[1].ok, false, "failing batch must return error");
  assert.equal(failRes.results[1].lastEventId, "ev-100", "last_event_id MUST NOT advance on Burst failure");
  assert.equal(failRes.lastEventId, "ev-100", "final last_event_id stays at ev-100");
  const entry4 = pionSql.all("SELECT 1 FROM entry WHERE station = ? AND thread = 7 AND n = 4", [station]);
  assert.equal(entry4.length, 0, "rolled-back entry n=4 must not exist in SQLite");
  counts.gate5Sse++;

  tsAcct.close();
  pionInitAcct.close();
});

// ===========================================================================
// Gate #7: Real On-Disk SQLite Outbox Restart Recovery + TS Cross-Read + FIFO
// ===========================================================================

test("Gate #7: real SQLite file outbox restart recovery, TS AccountDb interop, and strict FIFO single-flight under concurrent flush", async () => {
  const station = "ws-1/st-1";
  const dbPath = path.join(os.tmpdir(), `pion-outbox-gate7-${process.pid}.db`);
  try {
    // Initialize real on-disk SQLite file with AccountDb schema
    const time = new TestTime();
    {
      const initSql = makeNodeSql(dbPath);
      const initAcct = new AccountDb("sub-1", "gate7-init", initSql, new Runner(time.clock), makeDummyDerive());
      initAcct.commitNow();
      initAcct.close();
    }

    // Step 1: Pion writes 2 offline messages to the real SQLite file, then destroys LocalOutbox (simulated process exit)
    {
      const sql1 = makeNodeSql(dbPath);
      const res1 = await rpc.call(
        "l5real.outboxQueueOffline",
        {
          station,
          messages: [
            { thread: 42, clientKey: "idem-1", author: "alice@still.fail", text: "msg-1", at: 1001 },
            { thread: 42, clientKey: "idem-2", author: "alice@still.fail", text: "msg-2", at: 1002 },
          ],
        },
        { sql: sql1 },
      );
      assert.equal(res1.pendingCount, 2, "2 offline messages queued");
      sql1.close();
    }
    counts.gate7Outbox++;

    // Step 2: Real TS `AccountDb` opens the EXACT SAME SQLite file and reads `outbox`!
    {
      const tsReadSql = makeNodeSql(dbPath);
      const tsAcct = new AccountDb("sub-1", "gate7-ts-read", tsReadSql, new Runner(time.clock), makeDummyDerive());
      const rows = tsAcct.locals("outbox");
      assert.equal(rows.length, 1, "TS AccountDb sees 1 outbox row for thread 42");
      const [rowStation, rowThread, list] = rows[0];
      assert.equal(rowStation, station);
      assert.equal(rowThread, "42");
      assert.ok(Array.isArray(list) && list.length === 2, "TS AccountDb reads all 2 Pion-written outbox entries");
      assert.equal(list[0].idem, "idem-1");
      assert.equal(list[0].text, "msg-1");
      assert.equal(list[0].state, "sending");
      assert.equal(list[1].idem, "idem-2");
      assert.equal(list[1].text, "msg-2");
      assert.equal(list[1].state, "sending");
      // Verify TS `sentAs()` produces valid station message payloads from Pion-written rows
      assert.deepEqual(tsSentAs(list[0]), { text: "msg-1", attachments: [], quotes: [] });
      assert.deepEqual(tsSentAs(list[1]), { text: "msg-2", attachments: [], quotes: [] });
      tsAcct.close();
    }
    counts.gate7Outbox++;

    // Step 3: Brand-new Pion `LocalOutbox` opens the same SQLite file (simulated restart),
    // queues msg-3, reconnects, and triggers 5 concurrent `flush_offline` calls!
    {
      const sql2 = makeNodeSql(dbPath);
      const res2 = await rpc.call(
        "l5real.outboxRestartAndFlush",
        {
          station,
          extraMessages: [
            { thread: 42, clientKey: "idem-3", author: "alice@still.fail", text: "msg-3", at: 1003 },
          ],
        },
        { sql: sql2 },
      );
      assert.equal(res2.restoredCount, 2, "restarted LocalOutbox recovered 2 persisted messages from SQLite");
      assert.equal(res2.pendingAfterExtra, 3, "3rd message appended without overwriting restored rows");
      assert.equal(res2.pendingAfterFlush, 0, "all 3 messages delivered and cleared");
      assert.equal(res2.maxConcurrentInFlight, 1, "strict single-flight: max 1 in-flight request per thread");
      assert.equal(res2.requests.length, 3, "zero duplicate sends, zero lost messages");
      assert.deepEqual(
        res2.requests.map((r) => [r.method, r.path, r.idem, r.text]),
        [
          ["POST", "/threads/42/messages", "idem-1", "msg-1"],
          ["POST", "/threads/42/messages", "idem-2", "msg-2"],
          ["POST", "/threads/42/messages", "idem-3", "msg-3"],
        ],
        "strict 1 -> 2 -> 3 FIFO arrival order at mock Station",
      );
      // Verify SQLite outbox table is completely empty after delivery
      const remaining = sql2.all("SELECT * FROM outbox");
      assert.equal(remaining.length, 0, "SQLite outbox table empty after all 3 confirmed");
      sql2.close();
    }
    counts.gate7Outbox++;
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
    }
  }
});

test("Gate #5b: chat-shared viewer-mark preservation, chat-shared-removed archived=1 guard, shared_mark (pin/kept/dismiss), missed resync, and thread_after=None dirty guard", async () => {
  const station = "ws-1/st-1";
  const viewerEmail = "alice@still.fail";
  const time = new TestTime();
  const sqlObj = makeNodeSql(":memory:");
  const acct = new AccountDb("sub-1", "gate5b", sqlObj, new Runner(time.clock), makeDummyDerive());
  // Ensure shared_sidecar / shared_mark / shared_meta exist via TS schema.ts ensureSharedSidecar
  ensureSharedSidecar(sqlObj);
  acct.setThreads(
    station,
    [
      {
        id: 10,
        surface: "chat",
        last: 1,
        read: 1,
        unread: 0,
        createdAt: 100,
        lastMessage: { seq: 1, thread: 10, text: "first", createdAt: 100, authorKind: "person", author: viewerEmail },
        sessions: [{ session: "sess-10" }],
        people: [],
        firstText: "first",
      },
    ],
    1000,
  );
  // Seed active row with viewer marks (unread=1, mine=1, pinned_at=9999) AND an archived=1 row with the SAME id!
  sqlObj.run(
    "INSERT OR REPLACE INTO chat (station, id, archived, ord, thread, session, client_key, last_active, pinned_at, unread, mine, running, tone, asks, desk, json) VALUES (?, ?, 0, 1.0, 10, 'sess-10', NULL, 1000, 9999, 1, 1, 0, NULL, 0, 0, ?)",
    [station, "c-shared", JSON.stringify({ id: "c-shared", thread: 10, session: "sess-10", title: "Before", pinned: 9999, hidden: true, muted: true })],
  );
  sqlObj.run(
    "INSERT OR REPLACE INTO chat (station, id, archived, ord, thread, session, client_key, last_active, pinned_at, unread, mine, running, tone, asks, desk, json) VALUES (?, ?, 1, 1.0, 10, 'sess-10', NULL, 900, NULL, 0, 1, 0, NULL, 0, 0, ?)",
    [station, "c-shared", JSON.stringify({ id: "c-shared", thread: 10, session: "sess-10", title: "Archived Copy", archived: true })],
  );
  acct.commitNow();

  const sseFrame = (id, name, data) => `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  // 1. chat-shared update without viewer marks -> MUST preserve unread=1, mine=1, pinned_at=9999, hidden=true, muted=true!
  // 2. pin / kept / dismiss -> MUST write shared_mark (and NEVER fabricate archiveReminderDismissed!)
  // 3. thread gap (n=5 after last=1) -> thread_after returns None -> MUST NOT mutate thread.last (stays 1), MUST mark thread 10 dirty!
  // 4. said / made / chat-changed / chat-mark -> MUST increment marksDirtyCount (not no-op!)
  // 5. missed -> MUST increment resyncCount!
  const batchA = [
    sseFrame("s-1", "chat-shared", { id: "c-shared", thread: 10, session: "sess-10", title: "Updated Title", lastActiveAt: 2000 }),
    sseFrame("s-2", "kept", { thread: 10, kept: true }),
    sseFrame("s-3", "dismiss", { thread: 10, n: 4 }),
    sseFrame("s-4", "pin", { session: "sess-10", at: 12345 }),
    sseFrame("s-5", "thread", {
      id: 10,
      entries: [{ n: 5, thread: 10, kind: "message", authorKind: "person", author: "bob@still.fail", text: "gap entry", at: 3000 }],
    }),
    sseFrame("s-6", "said", { id: 10, entries: [] }),
    sseFrame("s-7", "made", {}),
    sseFrame("s-8", "chat-changed", { thread: 10 }),
    sseFrame("s-9", "chat-mark", { session: "sess-10", thread: 10 }),
    sseFrame("s-10", "missed", {}),
  ].join("");

  const resA = await rpc.call(
    "l5real.sseApply",
    { workspace: "ws-1", station, viewerEmail, batches: [batchA] },
    { sql: sqlObj },
  );
  assert.equal(resA.results[0].ok, true, `Gate #5b batchA failed: ${resA.results[0].error}`);
  assert.equal(resA.resyncCount, 1, "missed event MUST trigger snapshot resync signal");
  assert.equal(resA.marksDirtyCount, 4, "said/made/chat-changed/chat-mark MUST trigger real marks-dirty signals");
  assert.ok(resA.dirtyThreads.includes(10), "thread_after=None gap MUST mark thread 10 dirty");

  // Verify thread.last stayed at 1 (NOT poisoned to 5!)
  const th10 = sqlObj.all("SELECT last FROM thread WHERE station = ? AND id = 10", [station]);
  assert.equal(th10[0][0], 1, "thread_after=None MUST NOT blindly advance thread.last");

  // Verify chat-shared preserved viewer marks + pin updated pinned_at to 12345 + zero fabricated archiveReminderDismissed
  const activeRow = sqlObj.all("SELECT unread, mine, pinned_at, json FROM chat WHERE station = ? AND archived = 0 AND id = 'c-shared'", [station]);
  assert.equal(activeRow.length, 1);
  assert.equal(activeRow[0][0], 1, "chat-shared preserved unread=1");
  assert.equal(activeRow[0][1], 1, "chat-shared preserved mine=1");
  assert.equal(activeRow[0][2], 12345, "pin updated pinned_at=12345");
  const activeJson = JSON.parse(activeRow[0][3]);
  assert.equal(activeJson.title, "Updated Title");
  assert.equal(activeJson.hidden, true, "chat-shared preserved hidden=true");
  assert.equal(activeJson.muted, true, "chat-shared preserved muted=true");
  assert.equal("archiveReminderDismissed" in activeJson, false, "MUST NOT write fabricated archiveReminderDismissed");

  // Verify shared_mark rows for kept, dismissed, pin
  const marks = sqlObj.all("SELECT kind, k, v FROM shared_mark WHERE station = ? ORDER BY kind, k", [station]);
  assert.deepEqual(marks, [
    ["dismissed", "10:4", "1"],
    ["kept", "10", "1"],
    ["pin", "sess-10", "12345"],
  ]);

  // 6. chat-shared-removed -> deletes ONLY archived=0 row, preserves archived=1 row!
  const batchB = sseFrame("s-11", "chat-shared-removed", { id: "c-shared" });
  const resB = await rpc.call(
    "l5real.sseApply",
    { workspace: "ws-1", station, viewerEmail, batches: [batchB] },
    { sql: sqlObj },
  );
  assert.equal(resB.results[0].ok, true);
  const activeAfter = sqlObj.all("SELECT id FROM chat WHERE station = ? AND archived = 0 AND id = 'c-shared'", [station]);
  const archivedAfter = sqlObj.all("SELECT id FROM chat WHERE station = ? AND archived = 1 AND id = 'c-shared'", [station]);
  assert.equal(activeAfter.length, 0, "chat-shared-removed deleted active archived=0 row");
  assert.equal(archivedAfter.length, 1, "chat-shared-removed MUST NOT delete archived=1 row");
  counts.gate5Sse += 4;
  acct.close();
});

test("Gate #7b: dual-station (ws-1/st-a vs ws-1/st-b, both thread=1) isolation + decision.answer quoting the row card + chat.send full payload", async () => {
  const stA = "ws-1/st-a";
  const stB = "ws-1/st-b";
  const time = new TestTime();
  const sqlObj = makeNodeSql(":memory:");
  const acct = new AccountDb("sub-1", "gate7b", sqlObj, new Runner(time.clock), makeDummyDerive());
  // Seed IDENTICAL thread=1 on BOTH st-a and st-b, plus a card entry with ts on st-b!
  for (const st of [stA, stB]) {
    acct.setThreads(st, [{ id: 1, surface: "chat", last: 5, read: 1, unread: 4, createdAt: 100, sessions: [{ session: "s-1" }] }], 1000);
  }
  acct.putLog("entry", stB, "1", [
    [2, { n: 2, thread: 1, ts: "1795450000.123000", kind: "message", authorKind: "agent", author: "bot", text: "Pick one", card: { type: "options", options: [{ label: "Ship it" }, { label: "No deploy", action: "close" }] } }],
  ]);
  // (the card is answered as st-b's chat row asks it, views/calls.ts `#pendingCard`; st-a's row asks nothing)
  const card = { type: "options", options: [{ label: "Ship it" }, { label: "No deploy", action: "close" }] };
  acct.setChats(stB, false, [{ id: "c-b", session: "c-b", thread: 1, card: { seq: 2, card, message: { seq: 2, ts: "1795450000.123000", text: "Pick one", authorName: "bot" } } }], 1000);
  acct.setChats(stA, false, [{ id: "c-a", session: "c-a", thread: 1 }], 1000);
  acct.commitNow();

  const res = await rpc.call(
    "l5real.multiStationRoute",
    {
      stationA: stA,
      stationB: stB,
      calls: [
        {
          id: 1,
          call: "chat.send",
          params: {
            station: stB,
            thread: 1,
            idem: "idem-stb-1",
            text: "hello st-b",
            attachments: [{ name: "shot.png", path: "/u/shot.png" }],
            quotes: [{ ts: "1795449999.000" }],
            cc: ["bob@still.fail"],
            client: { kind: "mac" },
          },
        },
        {
          id: 2,
          call: "chat.read",
          params: { station: stB, thread: 1, seq: 5, unread: 0 },
        },
        {
          id: 3,
          call: "decision.answer",
          params: { station: stB, thread: 1, seq: 2, option: "Ship it", action: "reply", idem: "idem-card-reply" },
        },
        {
          id: 4,
          call: "decision.answer",
          params: { station: stB, thread: 1, seq: 2, option: "No deploy", action: "close" },
        },
      ],
    },
    { sql: sqlObj },
  );

  // CRITICAL P0 ASSERTION: ZERO HTTP requests to st-a!
  assert.equal(res.requestsA.length, 0, `st-a MUST receive 0 HTTP requests, got: ${JSON.stringify(res.requestsA)}`);
  assert.equal(res.requestsB.length, 4, "st-b MUST receive all 4 HTTP requests");

  // 1. chat.send forwarded attachments, quotes, cc, client to st-b
  assert.equal(res.requestsB[0].method, "POST");
  assert.equal(res.requestsB[0].path, "/threads/1/messages");
  assert.equal(res.requestsB[0].idem, "idem-stb-1");
  assert.deepEqual(res.requestsB[0].body.attachments, [{ name: "shot.png", path: "/u/shot.png" }]);
  assert.deepEqual(res.requestsB[0].body.quotes, [{ ts: "1795449999.000" }]);
  assert.deepEqual(res.requestsB[0].body.cc, ["bob@still.fail"]);
  assert.deepEqual(res.requestsB[0].body.client, { kind: "mac" });

  // 2. chat.read hit st-b ONLY, and SQLite thread read cursor updated ONLY for st-b!
  assert.equal(res.requestsB[1].method, "PUT");
  assert.equal(res.requestsB[1].path, "/threads/1/read");
  assert.deepEqual(res.requestsB[1].body, { n: 5 });
  const readA = sqlObj.all("SELECT read, unread FROM thread WHERE station = ? AND id = 1", [stA]);
  const readB = sqlObj.all("SELECT read, unread FROM thread WHERE station = ? AND id = 1", [stB]);
  assert.deepEqual(readA[0], [1, 4], "st-a thread read cursor MUST remain untouched");
  assert.deepEqual(readB[0], [5, 0], "st-b thread read cursor MUST be updated to (5, 0)");

  // 3. decision.answer replied quoting st-b's row card message (decisions.ts `quoteOf`)!
  assert.equal(res.requestsB[2].method, "POST");
  assert.equal(res.requestsB[2].path, "/threads/1/messages");
  assert.equal(res.requestsB[2].body.text, "Ship it");
  assert.deepEqual(res.requestsB[2].body.quotes, [{ author: "bot", text: "Pick one", comment: "", role: "agent", ts: "1795450000.123000" }]);

  // 4. decision.answer close hit PUT /threads/1/closed-card on st-b!
  assert.equal(res.requestsB[3].method, "PUT");
  assert.equal(res.requestsB[3].path, "/threads/1/closed-card");
  assert.deepEqual(res.requestsB[3].body, { n: 2, option: "No deploy" });

  counts.gate7Outbox += 4;
  acct.close();
});

test("Gate #7c: TS -> Pion reverse outbox interop (preserves failed/final & all TS fields) + HTTP 503 non-freeze + zero fake entry", async () => {
  const station = "ws-1/st-1";
  const dbPath = path.join(os.tmpdir(), `pion-outbox-gate7c-${process.pid}.db`);
  try {
    const time = new TestTime();
    const tsFailedItem = {
      id: "ts-fail-1",
      idem: "ts-fail-1",
      clientKey: "ts-fail-1",
      author: "alice@still.fail",
      text: "do not resend",
      state: "failed",
      final: true,
      error: "forbidden",
      attachments: [{ name: "a.png", path: "/u/a.png" }],
      quotes: [{ ts: "123.4" }],
      cc: ["bob@still.fail"],
      client: { kind: "web", version: "1.0" },
      queued: true,
      after: 1,
      createdAt: 1000,
      at: 1000,
    };
    const tsSendingItem = {
      id: "ts-send-2",
      idem: "ts-send-2",
      clientKey: "ts-send-2",
      author: "alice@still.fail",
      text: "deliver after 503",
      state: "sending",
      attachments: [{ name: "doc.pdf", path: "/u/doc.pdf" }],
      quotes: [{ ts: "999.1" }],
      cc: ["carol@still.fail"],
      client: { kind: "ios" },
      queued: true,
      after: 1,
      createdAt: 1001,
      at: 1001,
    };

    // Step 1: Real TS AccountDb writes both items to on-disk SQLite outbox
    {
      const tsSql = makeNodeSql(dbPath);
      const tsAcct = new AccountDb("sub-1", "gate7c-ts-write", tsSql, new Runner(time.clock), makeDummyDerive());
      tsAcct.putLocal("outbox", station, "99", [tsFailedItem, tsSendingItem]);
      tsAcct.commitNow();
      tsAcct.close();
    }

    // Step 2: Pion LocalOutbox loads from that DB, gets HTTP 503 on first attempt, retries on reconnect -> 200
    {
      const pionSql = makeNodeSql(dbPath);
      const res = await rpc.call(
        "l5real.outboxTsToPionAnd5xx",
        { station },
        { sql: pionSql },
      );
      assert.equal(res.restoredTotal, 2, "both TS items loaded into outbox");
      assert.equal(res.restoredPending, 1, "only the non-final sending item counts as pending");
      assert.equal(res.pendingAfter503, 1, "503 marks unreached (still retryable on reconnect, NOT permanently frozen)");
      assert.equal(res.pendingAfterRetry, 0, "retry after 503 succeeded and cleared pending");
      assert.equal(res.totalAfterRetry, 1, "permanently failed TS item remains preserved in outbox");

      // Verify ONLY ts-send-2 was sent (2 attempts: 503 then 200); ts-fail-1 was NEVER sent!
      assert.equal(res.requests.length, 2);
      assert.equal(res.requests[0].idem, "ts-send-2");
      assert.equal(res.requests[1].idem, "ts-send-2");
      assert.deepEqual(res.requests[1].body.attachments, tsSendingItem.attachments);
      assert.deepEqual(res.requests[1].body.quotes, tsSendingItem.quotes);
      assert.deepEqual(res.requests[1].body.cc, tsSendingItem.cc);
      assert.deepEqual(res.requests[1].body.client, tsSendingItem.client);

      // Verify NO fake entry row was fabricated on HTTP 200!
      const fakeEntries = pionSql.all("SELECT * FROM entry WHERE station = ? AND thread = 99", [station]);
      assert.equal(fakeEntries.length, 0, "HTTP 200 MUST NOT fabricate synthetic entry row");
      pionSql.close();
    }

    // Step 3: Re-open with real TS AccountDb and verify tsFailedItem is 100% intact with zero lost fields!
    {
      const verifySql = makeNodeSql(dbPath);
      const verifyAcct = new AccountDb("sub-1", "gate7c-ts-verify", verifySql, new Runner(time.clock), makeDummyDerive());
      const rows = verifyAcct.locals("outbox");
      assert.equal(rows.length, 1);
      const [, , list] = rows[0];
      assert.equal(list.length, 1, "only ts-fail-1 remains");
      assert.deepEqual(list[0], tsFailedItem, "every TS outbox field MUST be preserved 100% losslessly");
      verifyAcct.close();
    }
    counts.gate7Outbox += 3;
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) {
      if (fs.existsSync(dbPath + suffix)) fs.unlinkSync(dbPath + suffix);
    }
  }
});

// ===========================================================================
// W25b-v3 Adversarial Regressions: P0-1 (Dual-Order DB Open), P0-2 (Unregistered Station), P1-3 (FIFO Block)
// ===========================================================================

test("W25b-v3 P0-1: dual-order DB open (Pion->TS and TS->Pion) with real TS AccountDb sharedSidecars/sharedMeta/putSharedChat + unread stripped + ord/tone/asks/running preserved", async () => {
  const station = "ws-1/st-p01";
  const viewerEmail = "alice@still.fail";
  const sseFrame = (id, name, data) => `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
  const dbPathA = path.join(os.tmpdir(), `pion-first-p01-${process.pid}.db`);
  const dbPathB = path.join(os.tmpdir(), `ts-first-p01-${process.pid}.db`);

  try {
    // ── (a) Pion opens & creates DB FIRST -> real TS AccountDb opens & operates on it with 0 SQL errors! ──
    {
      const pionSql = makeNodeSql(dbPathA);
      const initRes = await rpc.call("l5real.initPionDb", {}, { sql: pionSql });
      assert.equal(initRes.readOnly, false);
      const batch = [
        sseFrame("p1", "chat-shared", {
          id: "c-p1",
          thread: 11,
          session: "sess-11",
          title: "Pion First Chat",
          ord: 3.5,
          unread: true,
          mine: true,
          agents: [{ session: "sess-11", process: "running" }],
          digest: "dig-11",
          said: [{ n: 1, text: "hi" }],
          named: ["Alice"],
          quotedOnly: true,
          localAdmin: false,
        }),
        sseFrame("p2", "kept", { thread: 11, kept: true }),
        sseFrame("p3", "chat-shared-removed", { id: "c-gone" }),
      ].join("");
      const applyRes = await rpc.call(
        "l5real.sseApply",
        { workspace: "ws-1", station, viewerEmail, batches: [batch] },
        { sql: pionSql },
      );
      assert.equal(applyRes.results[0].ok, true, `Pion-first SSE apply failed: ${applyRes.results[0].error}`);
      // Verify chat.json has NO "unread" field
      const rawChat = pionSql.all("SELECT unread, running, ord, json FROM chat WHERE station = ? AND archived = 0 AND id = 'c-p1'", [station]);
      assert.equal(rawChat.length, 1);
      assert.equal(rawChat[0][0], 1, "unread column is 1");
      assert.equal(rawChat[0][1], 1, "running derived from agents process==running");
      assert.equal(rawChat[0][2], 3.5, "ord preserved");
      assert.equal("unread" in JSON.parse(rawChat[0][3]), false, "chat.json MUST strip unread");
      pionSql.close();
    }
    // Now real TS AccountDb opens dbPathA and exercises sharedSidecars / sharedMeta / putSharedChat / applySharedChanged / chats!
    {
      const time = new TestTime();
      const tsSql = makeNodeSql(dbPathA);
      const tsAcct = new AccountDb("sub-1", "p01-a", tsSql, new Runner(time.clock), makeDummyDerive());
      const sidecars = tsAcct.sharedSidecars(station);
      assert.equal(sidecars.size, 1, "TS AccountDb reads Pion-written shared_sidecar with 0 SQL errors");
      assert.equal(sidecars.get("c-p1")?.digest, "dig-11");
      assert.equal(sidecars.get("c-p1")?.quotedOnly, true);
      assert.equal(tsAcct.sharedMeta(station), null, "TS sharedMeta works with 0 SQL errors");
      tsAcct.putSharedChat(
        station,
        { id: "c-p2", thread: 12, session: "sess-12", title: "TS Added Chat", unread: false },
        4,
        { digest: "dig-12", said: null, named: null, quotedOnly: false, localAdmin: true },
      );
      tsAcct.applySharedChanged(
        station,
        [{ row: { id: "c-p1", thread: 11, session: "sess-11", title: "Updated By TS" }, place: 3.5, sidecar: { digest: "dig-11-v2", said: null, named: null, quotedOnly: false, localAdmin: false } }],
        [],
        false,
        (r, _s) => ({ row: r, place: 0 }),
        { reads: new Map(), pins: new Map(), kept: new Set([11]), hidden: new Set(), muted: new Set(), dismissed: new Set() },
        2000,
        { me: viewerEmail, selves: [], lang: "en", hiddenKnown: true, mutedKnown: true, noRouteBuild: null },
      );
      tsAcct.commitNow();
      assert.equal(tsAcct.sharedMeta(station)?.me, viewerEmail);
      assert.equal(tsAcct.sharedSidecars(station).get("c-p1")?.digest, "dig-11-v2");
      tsAcct.close();
    }

    // ── (b) TS AccountDb creates DB FIRST with non-zero ord/tone/asks/running/unread -> Pion applies chat-shared -> 0 clobber + back to TS! ──
    {
      const time = new TestTime();
      const tsSql = makeNodeSql(dbPathB);
      const tsAcct = new AccountDb("sub-1", "p01-b-init", tsSql, new Runner(time.clock), makeDummyDerive());
      tsAcct.setSharedChats(
        station,
        [{ id: "c-ts1", thread: 21, session: "sess-21", title: "TS Original", unread: true, mine: true, agents: [{ session: "sess-21", process: "running" }] }],
        1000,
        [7.25],
        new Map([["c-ts1", { digest: "ts-dig-1", said: null, named: null, quotedOnly: false, localAdmin: false }]]),
        { reads: new Map(), pins: new Map(), kept: new Set(), hidden: new Set(), muted: new Set(), dismissed: new Set() },
        { me: viewerEmail, selves: [], lang: "en", hiddenKnown: true, mutedKnown: true, noRouteBuild: null },
      );
      tsAcct.commitNow();
      // Set explicit non-zero tone & asks to verify Pion preserves them when omitted from chat-shared delta
      tsSql.run("UPDATE chat SET tone = 'need', asks = 1, running = 1, ord = 7.25 WHERE station = ? AND archived = 0 AND id = 'c-ts1'", [station]);
      tsAcct.close();
    }
    {
      const pionSql = makeNodeSql(dbPathB);
      // chat-shared omits ord, tone, asks, running, unread, mine -> Pion MUST preserve ALL of them and strip unread from chat.json!
      const batch = [
        sseFrame("t1", "chat-shared", { id: "c-ts1", thread: 21, session: "sess-21", title: "Delta Title", lastActiveAt: 4000 }),
        sseFrame("t2", "chat-mark", { session: "sess-21", thread: 21 }),
        sseFrame("t3", "chat-shared-removed", { id: "c-nonexistent" }),
      ].join("");
      const applyRes = await rpc.call(
        "l5real.sseApply",
        { workspace: "ws-1", station, viewerEmail, batches: [batch] },
        { sql: pionSql },
      );
      assert.equal(applyRes.results[0].ok, true, `TS-first Pion SSE apply failed: ${applyRes.results[0].error}`);
      const row = pionSql.all(
        "SELECT ord, unread, mine, running, tone, asks, json FROM chat WHERE station = ? AND archived = 0 AND id = 'c-ts1'",
        [station],
      )[0];
      assert.equal(row[0], 7.25, "ord MUST be preserved");
      assert.equal(row[1], 1, "unread column MUST be preserved");
      assert.equal(row[2], 1, "mine column MUST be preserved");
      assert.equal(row[3], 1, "running column MUST be preserved");
      assert.equal(row[4], "need", "tone column MUST be preserved");
      assert.equal(row[5], 1, "asks column MUST be preserved");
      const parsedJson = JSON.parse(row[6]);
      assert.equal(parsedJson.title, "Delta Title");
      assert.equal("unread" in parsedJson, false, "chat.json MUST NEVER contain unread");
      pionSql.close();
    }
    // Switch back to real TS AccountDb and verify clean read
    {
      const time = new TestTime();
      const tsSql = makeNodeSql(dbPathB);
      const tsAcct = new AccountDb("sub-1", "p01-b-verify", tsSql, new Runner(time.clock), makeDummyDerive());
      const chatRow = tsAcct.chatsOf(station, { thread: 21 })[0];
      assert.equal(chatRow.title, "Delta Title");
      assert.equal(chatRow.unread, true, "TS AccountDb re-hydrates unread=true from column");
      assert.equal(tsAcct.sharedSidecars(station).get("c-ts1")?.digest, "ts-dig-1");
      tsAcct.close();
    }
    counts.gate5Sse += 4;
  } finally {
    for (const p of [dbPathA, dbPathB]) {
      for (const suffix of ["", "-wal", "-shm"]) {
        if (fs.existsSync(p + suffix)) fs.unlinkSync(p + suffix);
      }
    }
  }
});

test("Gate #7d: an archive asked while its station is not reached is held (`changing`'s `held`), kept across a restart, sent once as its link comes up, its refusal told, and taken back with nothing sent; the TypeScript core keeps the same record held", async () => {
  const stA = "ws-1/st-a";
  const stB = "ws-1/st-b";
  const run = async (status, undo) => {
    const time = new TestTime();
    const sqlObj = makeNodeSql(":memory:");
    const acct = new AccountDb("sub-1", "p7d", sqlObj, new Runner(time.clock), makeDummyDerive());
    acct.commitNow();
    const res = await rpc.call("l5real.archiveHeld", { stationA: stA, stationB: stB, status, undo }, { sql: sqlObj });
    return { res, acct };
  };

  // Held: its record says so, as the TypeScript core's Change does (station, thread, session, archived, held).
  const done = await run(200, false);
  assert.equal(done.res.heldAfterCall.length, 1, "one record for the archive");
  const held = done.res.heldAfterCall[0];
  assert.deepEqual(
    { station: held.station, thread: held.thread, session: held.session, archived: held.archived, held: held.held },
    { station: stB, thread: 7, session: "s-1", archived: true, held: true },
  );
  assert.equal(done.res.heldAfterRestart, 1, "held still once started again");
  assert.deepEqual(done.res.requests.map((r) => [r.method, r.path]), [["POST", "/threads/7/archive"]], "sent once as its link came up");
  assert.ok(done.res.rowsAfter.every((r) => r.held !== true), "held no more once its station archived it");
  assert.deepEqual(done.res.failed, []);
  done.acct.close();

  // Refused as its link came up: let go of (its row back) and why told as a failed call is.
  const refused = await run(403, false);
  assert.deepEqual(refused.res.requests.map((r) => [r.method, r.path]), [["POST", "/threads/7/archive"]]);
  assert.deepEqual(refused.res.rowsAfter, [], "its record gone: the row back");
  assert.equal(refused.res.failed.length, 1, "the refusal told");
  refused.acct.close();

  // Taken back before it went: gone here alone, nothing sent as its link came up.
  const undone = await run(200, true);
  assert.match(String(undone.res.undoAnswer), /"ok":null/, "taken back at once");
  assert.deepEqual(undone.res.requests, [], "nothing sent");
  assert.deepEqual(undone.res.rowsAfter, [], "nothing held");
  undone.acct.close();

  // The TypeScript core reading the record Pion held as Pion wrote it (no `id` put in): held across its restart, and
  // let go of by the key Pion kept it under, whether its station archives it (`stationBack`) or it is taken back.
  const changingRows = (sqlObj) => sqlObj.all("SELECT station, id, json FROM changing ORDER BY station, id").map((r) => [r[0], r[1], JSON.parse(r[2])]);
  const pionHeld = async () => {
    const time = new TestTime();
    const sqlObj = makeNodeSql(":memory:");
    const acct = new AccountDb("sub-1", "p7d-ts", sqlObj, new Runner(time.clock), makeDummyDerive());
    acct.commitNow();
    const res = await rpc.call("l5real.archiveHeld", { stationA: stA, stationB: stB, status: 200, undo: false, stop: true }, { sql: sqlObj });
    const rows = changingRows(sqlObj);
    assert.equal(rows.length, 1, "Pion left its held record");
    const [rowStation, rowKey, record] = rows[0];
    assert.equal(rowStation, stB);
    assert.equal("id" in record, false, "Pion's record names no `id`");
    assert.equal(record.opId, rowKey, "Pion keeps it under its opId");
    assert.deepEqual(res.heldAfterCall, [record]);
    const data = { dbs: () => [acct], of: () => acct, putLocal: (table, station, key, value) => acct.putLocal(table, station, key, value), chatOfThread: () => undefined, chatForSession: () => undefined, conversationOf: (_station, session) => session };
    const local = new TsLocal(data, () => 0);
    local.opened(acct);
    local.forgetUnansweredFor(acct);
    acct.commitNow();
    return { sqlObj, acct, local, rowKey };
  };

  // Its station reached (`stationBack` -> `#archiveAgain`): asked by its own thread and session, done, then settled once
  // the station's rows change; nothing kept under any other key, the original row gone.
  {
    const { sqlObj, acct, local, rowKey } = await pionHeld();
    const held = local.held(stB);
    assert.deepEqual(held.map((c) => [c.id, c.station, c.thread, c.session, c.archived, c.held]), [[rowKey, stB, 7, "s-1", true, true]], "the TypeScript core holds it by Pion's key");
    assert.equal(local.archivedChanging(stB, 7, "s-1"), true, "its row out of the lists meanwhile");
    local.changed(held[0].id, true, 1);
    acct.commitNow();
    assert.deepEqual(changingRows(sqlObj).map(([st, id, j]) => [st, id, j.done, j.held]), [[stB, rowKey, { rev: 1 }, undefined]], "done, kept under the same key");
    local.settle(stB, 2);
    acct.commitNow();
    assert.deepEqual(changingRows(sqlObj), [], "settled: Pion's row gone, nothing left under another key");
    assert.deepEqual(local.held(stB), []);
    acct.close();
  }

  // Taken back before it went (`unhold`): Pion's row gone at once, nothing sent.
  {
    const { sqlObj, acct, local } = await pionHeld();
    assert.equal(local.unhold(stB, 7, "s-1", () => false), true, "taken back here alone");
    acct.commitNow();
    assert.deepEqual(changingRows(sqlObj), [], "Pion's row gone");
    assert.deepEqual(local.held(stB), []);
    assert.equal(local.archivedChanging(stB, 7, "s-1"), null, "its row back");
    acct.close();
  }

  // Refused as its station is reached: let go of by Pion's key too.
  {
    const { sqlObj, acct, local } = await pionHeld();
    local.changed(local.held(stB)[0].id, false, 1);
    acct.commitNow();
    assert.deepEqual(changingRows(sqlObj), [], "refused: Pion's row gone");
    acct.close();
  }
});

test("Gate #7e: an archive the TypeScript core held (its record with no `method` or `path`) is held by Pion as it starts, sent once as its station's link comes up and let go of; taken back before it went, gone with nothing sent", async () => {
  const stA = "ws-1/st-a";
  const stB = "ws-1/st-b";
  const run = async (status, undo) => {
    const time = new TestTime();
    const sqlObj = makeNodeSql(":memory:");
    const acct = new AccountDb("sub-1", "p7e", sqlObj, new Runner(time.clock), makeDummyDerive());
    acct.commitNow();
    // The TypeScript core archives s-1 (thread 7) while st-b is not reached: held (local.ts `changing`, `hold`).
    const data = { dbs: () => [acct], of: () => acct, putLocal: (table, station, key, value) => acct.putLocal(table, station, key, value), chatOfThread: () => undefined, chatForSession: () => undefined, conversationOf: (_station, session) => session };
    const local = new TsLocal(data, () => 0);
    local.opened(acct);
    const id = local.changing(stB, 7, "s-1", {}, true);
    local.hold(id);
    acct.commitNow();
    const kept = sqlObj.all("SELECT id, json FROM changing WHERE station = ?", [stB]).map((r) => [r[0], JSON.parse(r[1])]);
    assert.equal(kept.length, 1);
    assert.equal(kept[0][1].held, true);
    assert.equal("method" in kept[0][1] || "path" in kept[0][1], false, "the TypeScript core's record names no request");
    const res = await rpc.call("l5real.archiveHeld", { stationA: stA, stationB: stB, status, undo, tsHeld: true }, { sql: sqlObj });
    acct.close();
    return { res, id };
  };

  const done = await run(200, false);
  assert.equal(done.res.heldAfterRestart, 1, "Pion holds it as it starts (its row kept out of the lists)");
  assert.deepEqual(done.res.heldOverlays, [{ kind: "chat.archive", method: "POST", path: "/threads/7/archive", session: "s-1", thread: 7 }]);
  assert.deepEqual(done.res.requests.map((r) => [r.method, r.path]), [["POST", "/threads/7/archive"]], "sent once as its link came up");
  assert.ok(done.res.rowsAfter.every((r) => r.held !== true), "held no more once its station archived it");
  assert.deepEqual(done.res.failed, []);

  const refused = await run(403, false);
  assert.deepEqual(refused.res.requests.map((r) => [r.method, r.path]), [["POST", "/threads/7/archive"]]);
  assert.deepEqual(refused.res.rowsAfter, [], "refused: its record gone, the row back");
  assert.equal(refused.res.failed.length, 1, "the refusal told");

  const undone = await run(200, true);
  assert.match(String(undone.res.undoAnswer), /"ok":null/, "taken back at once");
  assert.deepEqual(undone.res.requests, [], "nothing sent");
  assert.deepEqual(undone.res.rowsAfter, [], "the TypeScript core's row gone");
});

test("W25b-v3 P0-2: unregistered Station B NEVER leaks HTTP to default Station A, queues in B outbox, and flushes to B once registered", async () => {
  const stA = "ws-1/st-a";
  const stB = "ws-1/st-b";
  const time = new TestTime();
  const sqlObj = makeNodeSql(":memory:");
  const acct = new AccountDb("sub-1", "p02", sqlObj, new Runner(time.clock), makeDummyDerive());
  acct.setThreads(stB, [{ id: 1, surface: "chat", last: 5, read: 1, unread: 4, createdAt: 100, sessions: [{ session: "s-b" }] }], 1000);
  acct.commitNow();

  const res = await rpc.call(
    "l5real.unregisteredStationGuard",
    { stationA: stA, stationB: stB },
    { sql: sqlObj },
  );
  assert.equal(res.reqsABefore, 0, "Station A MUST receive 0 HTTP requests when Station B is unregistered");
  assert.equal(res.reqsBBefore, 0, "Station B has 0 requests while unregistered");
  assert.equal(res.pendingBefore, 1, "Station B chat.send safely queued as unreached pending");
  assert.equal(res.requestsA.length, 0, "Station A MUST STILL have 0 HTTP requests after Station B registers & flushes");
  assert.equal(res.pendingAfter, 0, "Station B outbox reconciled after registering B transport");
  assert.ok(
    res.requestsB.some((r) => r.method === "POST" && r.path === "/threads/1/messages" && r.idem === "idem-b-unreg"),
    "Station B received queued chat.send after registering transport",
  );
  assert.ok(
    res.requestsB.some((r) => r.method === "PUT" && r.path === "/threads/1/title"),
    "Station B received queued chat.rename after registering transport",
  );
  counts.gate7Outbox += 2;
  acct.close();
});

test("W25b-v3 P1-3: strict single-thread FIFO head-of-line blocking on HTTP 503 AND Exit::Failed (msg-2 NEVER jumps ahead of msg-1)", async () => {
  const station = "ws-1/st-1";
  for (const failMode of ["503", "network"]) {
    const time = new TestTime();
    const sqlObj = makeNodeSql(":memory:");
    const acct = new AccountDb("sub-1", `p13-${failMode}`, sqlObj, new Runner(time.clock), makeDummyDerive());
    acct.commitNow();

    const res = await rpc.call(
      "l5real.outboxFifoHeadOfLineBlock",
      { station, failMode },
      { sql: sqlObj },
    );
    assert.equal(res.requestsAfterFail, 1, `[${failMode}] msg-2 MUST NOT jump ahead when msg-1 fails`);
    assert.equal(res.pendingAfterRecovery, 0, `[${failMode}] both messages reconciled after recovery`);
    assert.deepEqual(
      res.requests.map((r) => r.idem),
      ["msg-1", "msg-1", "msg-2"],
      `[${failMode}] strict FIFO order: msg-1 (fail) -> msg-1 (retry ok) -> msg-2 (ok)`,
    );
    counts.gate7Outbox += 1;
    acct.close();
  }
});

test("Moved lock records: a real SQLite file's lockLogs/lockBodies/lockSafe written by TS AccountDb, read and kept by Pion through its own entries, read back by TS after close and reopen", async () => {
  const ws = "ws-moved";
  const dbPath = path.join(os.tmpdir(), `pion-moved-lock-${process.pid}.db`);
  try {
    const time = new TestTime();
    const fx = await rpc.call("l5real.movedFixture", { ws });
    // TS keeps the root's log and what it says of safe mode, then closes the file.
    {
      const sql = makeNodeSql(dbPath);
      const acct = new AccountDb("sub-1", "moved-ts-write", sql, new Runner(time.clock), makeDummyDerive());
      acct.putWorkspacePref(ws, "lockLogs", { logs: [fx.rootLog] });
      acct.putWorkspacePref(ws, "lockBodies", { bodies: [fx.open] });
      acct.putWorkspacePref(ws, "lockSafe", { on: true, stations: [], keys: [], moved: false });
      acct.commitNow();
      acct.close();
    }
    // Pion opens the same file anew: reads the log, keeps another person's log and the statement's body its root log
    // commits to, and holds the workspace's moved chain.
    {
      const sql = makeNodeSql(dbPath);
      const res = await rpc.call("l5real.movedKeep", { ws, logs: [fx.otherLog, fx.rootLog], bodies: [fx.open, fx.station], chain: fx.chain }, { sql });
      sql.close();
      assert.equal(res.heldLogs, 1, "Pion reads the log TS wrote");
      assert.equal(res.heldBodies, 1, "Pion reads the body TS wrote");
      assert.equal(res.kept, true, "Pion keeps the new log");
      assert.equal(res.bodiesKept, true, "Pion keeps the other body its root log commits to");
      assert.equal(res.on, "on", "the state in force said");
    }
    // TS reopens the file: both logs, the body whole, and its own word on safe mode let go of to be made again.
    {
      const sql = makeNodeSql(dbPath);
      const acct = new AccountDb("sub-1", "moved-ts-read", sql, new Runner(time.clock), makeDummyDerive());
      const logs = acct.workspacePref(ws, "lockLogs");
      assert.ok(Array.isArray(logs?.logs) && logs.logs.length === 2, "two logs");
      assert.deepEqual(logs.logs[0], fx.rootLog, "the log TS wrote, as it was");
      assert.equal(logs.logs[1].genesis, fx.otherLog.genesis, "Pion's log by its genesis");
      assert.deepEqual(logs.logs[1].entries, fx.otherLog.entries, "Pion's log's entries");
      assert.equal("aside" in logs.logs[1], false, "nothing aside written as none");
      assert.deepEqual(acct.workspacePref(ws, "lockBodies"), { bodies: [fx.open, fx.station] }, "the body TS wrote and the one Pion kept, field for field");
      assert.equal(acct.workspacePref(ws, "lockSafe") ?? null, null, "lockSafe let go of as the chain moved");
      acct.close();
    }
    // A record TS left in another shape: Pion refuses it and writes nothing over it.
    {
      const sql = makeNodeSql(dbPath);
      const acct = new AccountDb("sub-1", "moved-ts-odd", sql, new Runner(time.clock), makeDummyDerive());
      acct.putWorkspacePref(ws, "lockLogs", { logs: "corrupt" });
      acct.commitNow();
      acct.close();
      const sql2 = makeNodeSql(dbPath);
      await assert.rejects(rpc.call("l5real.movedKeep", { ws, logs: [fx.otherLog] }, { sql: sql2 }), /logs not read/);
      sql2.close();
      const sql3 = makeNodeSql(dbPath);
      const acct3 = new AccountDb("sub-1", "moved-ts-odd-read", sql3, new Runner(time.clock), makeDummyDerive());
      assert.deepEqual(acct3.workspacePref(ws, "lockLogs"), { logs: "corrupt" }, "left as it was");
      acct3.close();
    }
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
  }
});

test("Moved writes: a statement planned and made by Pion is the TypeScript core's, its bodies kept on a real SQLite file read back by TS, and a lock ended there read by TS as it ends one", async () => {
  const ws = "ws-moved-write";
  const dbPath = path.join(os.tmpdir(), `pion-moved-write-${process.pid}.db`);
  try {
    const time = new TestTime();
    const fx = await rpc.call("l5real.movedFixture", { ws });
    const own = { genesis: fx.rootGenesis, sub: "u-a", key: fx.rootKey };
    const bodies = [fx.open, fx.station];
    const now = 1_000;
    const salts = ["73616c7430303030303030303030303030", "73616c7431313131313131313131313131"].map((x) => x.slice(0, 32));
    const cases = [
      [{ kind: "off" }],
      [{ kind: "station.remove", key: fx.station.key }],
      [{ kind: "open", origins: ["https://app.monoid.build"], rp_id: "app.monoid.build", cloud_keys: {}, email: "a@example.com" }],
    ];
    for (const meant of cases) {
      const pion = await rpc.call("l5real.movedSay", { ws, root: fx.rootGenesis, chains: [fx.rootLog], bodies, own, meant, now, moved: fx.chain, rootOut: false, salts });
      const chains = new Map([[fx.rootLog.genesis, fx.rootLog.entries]]);
      const p = tsPlan(ws, fx.rootGenesis, chains, bodies, own, meant, now, fx.chain, false);
      assert.ok("says" in p, `TS plans ${meant[0].kind}: ${p.why}`);
      assert.deepEqual(pion.says, p.says, `the same statements said for ${meant[0].kind}`);
      let at = 0;
      const ts = tsBodiesOf(ws, p.says, fx.rootLog.entries, tsByHash(bodies), () => salts[at++] ?? "", undefined);
      assert.deepEqual(pion.bodies, ts, `the same bodies, field for field, for ${meant[0].kind}`);
    }
    // a change that would do nothing, or that the rules would not make, is refused by both (or said by both)
    for (const odd of [[{ kind: "station", key: fx.station.key }], [{ kind: "member.remove", sub: "u-a" }]]) {
      const tsOdd = tsPlan(ws, fx.rootGenesis, new Map([[fx.rootLog.genesis, fx.rootLog.entries]]), bodies, own, odd, now, fx.chain, false);
      const pionOdd = await rpc.call("l5real.movedSay", { ws, root: fx.rootGenesis, chains: [fx.rootLog], bodies, own, meant: odd, now, moved: fx.chain, rootOut: false, salts }).then(() => "said", (e) => String(e));
      assert.equal("why" in tsOdd, pionOdd !== "said", `both refuse or both say ${odd[0].kind}: TS ${JSON.stringify(tsOdd)}, Pion ${pionOdd}`);
    }
    // Pion keeps a said body before the cloud is asked; TS reads it back, field for field, beside what TS wrote
    const said = await rpc.call("l5real.movedSay", { ws, root: fx.rootGenesis, chains: [fx.rootLog], bodies, own, meant: [{ kind: "off" }], now, moved: fx.chain, rootOut: false, salts });
    {
      const sql = makeNodeSql(dbPath);
      const acct = new AccountDb("sub-1", "moved-write-ts", sql, new Runner(time.clock), makeDummyDerive());
      acct.putWorkspacePref(ws, "lockLogs", { logs: [fx.rootLog] });
      acct.putWorkspacePref(ws, "lockBodies", { bodies });
      acct.commitNow();
      acct.close();
    }
    {
      const sql = makeNodeSql(dbPath);
      const res = await rpc.call("l5real.movedSayKeep", { ws, chain: fx.chain, bodies: said.bodies }, { sql });
      sql.close();
      assert.equal(res.added.length, 1, "the new body kept");
    }
    {
      const sql = makeNodeSql(dbPath);
      const acct = new AccountDb("sub-1", "moved-write-ts-read", sql, new Runner(time.clock), makeDummyDerive());
      assert.deepEqual(acct.workspacePref(ws, "lockBodies"), { bodies: [...bodies, ...said.bodies] }, "TS reads what TS wrote and the body Pion kept");
      acct.close();
    }
    // Pion ends the lock (as the cloud confirmed it): TS reads the record as TS writes an ended one
    {
      const sql = makeNodeSql(dbPath);
      const res = await rpc.call("l5real.movedEnd", { ws, chain: fx.chain }, { sql });
      sql.close();
      assert.equal(res.ended, true, "ended");
      const sql2 = makeNodeSql(dbPath);
      const acct = new AccountDb("sub-1", "moved-end-ts-read", sql2, new Runner(time.clock), makeDummyDerive());
      assert.deepEqual(acct.workspacePref(ws, "lock"), { head: null, entries: [] }, "no lock held, as TS writes it");
      assert.deepEqual(acct.workspacePref(ws, "lockServes")?.resetGenesis, { genesis: res.genesis, head: res.head }, "the cleanup TS would finish");
      assert.equal(acct.workspacePref(ws, "lockSafe") ?? null, null, "lockSafe let go of");
      acct.close();
    }
  } finally {
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
  }
});

function sharedFixture(id, thread, lastActiveAt) {
  return {
    id, thread, session: id, lastActiveAt, digest: `digest-${id}`,
    named: { thread: { surface: "chat", title: id } },
    said: { n: 5, other: 5, author: "local", authorKind: "person" },
    last: { seq: 5, author: "local", authorKind: "person", quotedOnly: true },
    mineOf: [{ id: "viewer@example.com", email: "viewer@example.com" }],
    answeredBy: [{ seq: 1, by: { id: "viewer@example.com", email: "viewer@example.com" } }],
  };
}

const sharedMarks = (reads, extra = {}) => ({ reads, pins: {}, hidden: [], muted: [], kept: [], dismissed: [], selves: [], ...extra });

test("shared SQLite: cold whole marks read only a changed chat by its index at 1× and 3×", async () => {
  for (const size of [12, 36]) {
    const sql = makeNodeSql();
    try {
      const station = "ws/st";
      const request = { station, workspace: "ws", viewerEmail: "viewer@example.com" };
      const rows = Array.from({ length: size }, (_, i) => sharedFixture(`row-${i}`, 100 + i, i + 1));
      const reads = Object.fromEntries(rows.map((r) => [r.thread, 1]));
      await rpc.call("l5real.sseApply", { ...request, openAccount: true, marks: sharedMarks(reads), snapshot: rows }, { sql });
      let chatJson = 0;
      let wholeQueries = 0;
      const counted = {
        ...sql,
        all(stmt, params) {
          const records = sql.all(stmt, params);
          if (/\bselect\b.*\bjson\b.*\b(?:join|from) chat\b/i.test(stmt)) {
            chatJson += records.length;
            if (stmt.includes("FROM shared_sidecar s CROSS JOIN chat")) wholeQueries++;
          }
          return records;
        },
      };
      await rpc.call("l5real.sseApply", { ...request, marks: sharedMarks(reads) }, { sql: counted });
      assert.equal(chatJson, 0, `unchanged marks at ${size} chats`);
      await rpc.call("l5real.sseApply", { ...request, marks: sharedMarks({ ...reads, 103: 5 }) }, { sql: counted });
      assert.equal(chatJson, 1, `one changed read mark at ${size} chats`);
      assert.equal(wholeQueries, 0);
      assert.deepEqual(sql.all("SELECT unread FROM chat WHERE station = ? AND thread IN (103,104) ORDER BY thread", [station]), [[0], [1]]);
    } finally {
      sql.close();
    }
  }
});

test("shared SQLite: whole marks preserve the derived row and its kept projection", async () => {
  const sql = makeNodeSql();
  try {
    const station = "ws/st";
    const request = { station, workspace: "ws", viewerEmail: "viewer@example.com", openAccount: true };
    const reads = { 17: 1 };
    await rpc.call("l5real.sseApply", { ...request, marks: sharedMarks(reads), snapshot: [sharedFixture("row", 17, 1000)] }, { sql });
    const key = "pion/3/en/" + JSON.stringify({ multi: false, thread: 17, me: request.viewerEmail, online: true, name: "Station" });
    sql.run("INSERT INTO chat_row (station, id, key, whole, sent) VALUES (?, 'row', ?, '{}', '{}')", [station, key]);
    const readRow = () => sql.all("SELECT made, hidden, json_extract(json, '$.muted') FROM chat WHERE station = ? AND id = 'row'", [station]);
    assert.deepEqual(readRow(), [[3, 0, 0]]);
    const marks = sharedMarks(reads, { hidden: [17], muted: [17] });
    await rpc.call("l5real.sseApply", { ...request, marks }, { sql });
    assert.deepEqual(readRow(), [[-3, 1, 1]], "whole marks preserve the derived row");
    const readCache = () => sql.all("SELECT key, whole, sent FROM chat_row WHERE station = ? AND id = 'row'", [station]);
    const cached = readCache();
    assert.equal(cached.length, 1, "the kept projection survives whole marks");
    assert.equal(cached[0][0], key);
    assert.equal(JSON.parse(cached[0][1]).archived, false);
    assert.equal(JSON.parse(cached[0][2]).id, "row");
    await rpc.call("l5real.sseApply", { ...request, marks }, { sql });
    assert.deepEqual(readRow(), [[-3, 1, 1]]);
    assert.deepEqual(readCache(), cached, "repeating the same marks keeps the cached projection");
  } finally {
    sql.close();
  }
});

test("shared SQLite: minimal sidecars and an interrupted delta leave chat, sidecar, metadata and marks together", async () => {
  const sql = makeNodeSql();
  try {
    const station = "ws/st";
    const request = { station, workspace: "ws", viewerEmail: "viewer@example.com" };
    const beforeRow = sharedFixture("before", 10, 100);
    const afterRow = sharedFixture("after", 11, 200);
    await rpc.call("l5real.sseApply", { ...request, openAccount: true, marks: sharedMarks({ 10: 1 }), snapshot: [beforeRow] }, { sql });
    assert.deepEqual(sql.all("PRAGMA table_info(shared_sidecar)").map((r) => r[1]), ["station", "id", "digest", "said", "named", "quoted_only", "local_admin"]);
    const sidecars = sql.all("SELECT id, digest, said, named, quoted_only, local_admin FROM shared_sidecar WHERE station = ?", [station]);
    assert.equal(sidecars.length, 1);
    assert.deepEqual([sidecars[0][0], sidecars[0][1], sidecars[0][4], sidecars[0][5]], ["before", "digest-before", 1, 1]);
    assert.doesNotMatch(JSON.stringify(sidecars), /mineOf|answeredBy/);
    const dump = () => [
      sql.all("SELECT * FROM chat WHERE station = ?", [station]),
      sql.all("SELECT * FROM shared_sidecar WHERE station = ?", [station]),
      sql.all("SELECT * FROM shared_mark WHERE station = ?", [station]),
      sql.all("SELECT * FROM shared_meta WHERE station = ?", [station]),
    ];
    const before = dump();
    const change = { ...request, delta: { rows: [afterRow], gone: ["before"] }, marks: sharedMarks({ 11: 5 }, { pins: { after: 99 } }) };
    const failed = await rpc.call("l5real.sseApply", change, { sql, failSqlPredicate: (op, stmt) => op === "sql.run" && stmt.startsWith("INSERT INTO shared_meta") });
    assert.ok(failed.marksError);
    assert.deepEqual(dump(), before, "every affected table rolled back together");
    await rpc.call("l5real.sseApply", change, { sql });
    assert.deepEqual(sql.all("SELECT id, unread FROM chat WHERE station = ?", [station]), [["after", 0]]);
    assert.deepEqual(sql.all("SELECT id, digest FROM shared_sidecar WHERE station = ?", [station]), [["after", "digest-after"]]);
    assert.deepEqual(sql.all("SELECT kind, k, v FROM shared_mark WHERE station = ? ORDER BY kind", [station]), [["pin", "after", "99"], ["read", "11", "5"]]);
  } finally {
    sql.close();
  }
});

test("shared SQLite: a whole list moves legacy row places without replacing their records", async () => {
  const sql = makeNodeSql();
  try {
    const station = "ws/st";
    const request = { station, workspace: "ws", viewerEmail: "viewer@example.com", marks: sharedMarks({}) };
    const rows = [sharedFixture("a", 10, 100), sharedFixture("b", 11, 200), sharedFixture("c", 12, 200)];
    await rpc.call("l5real.sseApply", { ...request, openAccount: true, snapshot: rows }, { sql });
    const wanted = sql.all("SELECT id, ord, json, made FROM chat WHERE station = ? ORDER BY ord,id", [station]);
    assert.deepEqual(wanted.map(([id, ord]) => [id, ord]), [["b", -200], ["c", -200], ["a", -100]]);
    sql.run("UPDATE chat SET ord = 0 WHERE station = ?", [station]);
    const writes = [];
    const counted = {
      ...sql,
      run(stmt, params) {
        if (/^(?:INSERT INTO|UPDATE) chat\b/.test(stmt)) writes.push(stmt);
        return sql.run(stmt, params);
      },
    };
    await rpc.call("l5real.sseApply", { ...request, snapshot: rows }, { sql: counted });
    assert.deepEqual(writes, Array(3).fill("UPDATE chat SET ord = ? WHERE station = ? AND archived = ? AND id = ?"));
    assert.deepEqual(sql.all("SELECT id, ord, json, made FROM chat WHERE station = ? ORDER BY ord,id", [station]), wanted);
    writes.length = 0;
    await rpc.call("l5real.sseApply", { ...request, snapshot: rows }, { sql: counted });
    assert.deepEqual(writes, [], "the same list moves nothing a second time");
  } finally {
    sql.close();
  }
});

test("shared SQLite: viewer marks clear and language updates match a fresh projection", async () => {
  const station = "ws/st";
  const request = { station, workspace: "ws", viewerEmail: "viewer@example.com" };
  const row = {
    ...sharedFixture("quoted", 10, 100),
    named: { thread: { surface: "chat", title: null } },
    card: { seq: 3 }, need: { seq: 4 }, decision: { seq: 5 },
    quotedOnly: true, localAdmin: true,
  };
  const marked = sharedMarks({ 10: 1 }, {
    pins: { quoted: 123 }, hidden: [10], muted: [10], kept: [10], dismissed: ["10:3", "10:4", "10:5"],
  });
  const cleared = sharedMarks({ 10: 5 });
  const old = makeNodeSql();
  const read = (db) => {
    const [[raw, unread]] = db.all("SELECT json, unread FROM chat WHERE station = ? AND id = ?", [station, row.id]);
    return { ...JSON.parse(raw), unread: unread === 1 };
  };
  try {
    await rpc.call("l5real.sseApply", { ...request, openAccount: true, snapshot: [row], marks: marked }, { sql: old });
    const before = read(old);
    assert.deepEqual([before.pinned, before.hidden, before.muted, before.archiveReminderDismissed, before.unread], [123, true, true, true, true]);
    assert.deepEqual([before.card.dismissed, before.need.dismissed, before.decision.dismissed], [true, true, true]);
    for (const lang of ["zh", "en", "ja"]) {
      const fresh = makeNodeSql();
      try {
        await rpc.call("l5real.sseApply", { ...request, lang, marks: cleared }, { sql: old });
        await rpc.call("l5real.sseApply", { ...request, lang, openAccount: true, snapshot: [row], marks: cleared }, { sql: fresh });
        const actual = read(old);
        assert.deepEqual(actual, read(fresh), lang);
        assert.deepEqual([actual.pinned ?? null, actual.hidden, actual.muted, actual.archiveReminderDismissed, actual.unread], [null, false, false, false, false], lang);
        assert.deepEqual([actual.card.dismissed, actual.need.dismissed, actual.decision.dismissed], [undefined, undefined, undefined], lang);
      } finally {
        fresh.close();
      }
    }
  } finally {
    old.close();
  }
});

test("shared SQLite: keyed events and whole snapshots match independently rebuilt rows at both sizes", async () => {
  const station = "ws/st";
  const request = { station, workspace: "ws", viewerEmail: "viewer@example.com" };
  const stored = (sql) => sql.all("SELECT id, ord, unread, json FROM chat WHERE station = ? AND archived = 0 ORDER BY ord,id", [station])
    .map(([id, ord, unread, json]) => [id, ord, unread, JSON.parse(json)]);
  for (const size of [12, 36]) {
    const sql = makeNodeSql();
    try {
      const baseline = Array.from({ length: size }, (_, i) => ({ ...sharedFixture(`k-${i}`, i + 10, i + 1), card: { seq: 3 } }));
      const rows = new Map(baseline.map((r) => [r.id, r]));
      const marks = sharedMarks(Object.fromEntries(baseline.map((r) => [r.thread, 1])));
      const changed = (i, values) => {
        const id = `k-${i}`;
        const row = { ...rows.get(id), ...values, digest: `changed-${i}-${JSON.stringify(values)}` };
        rows.set(id, row);
        return row;
      };
      await rpc.call("l5real.sseApply", { ...request, openAccount: true, snapshot: baseline, marks }, { sql });
      let readRows = 0;
      let written = 0;
      const counted = {
        ...sql,
        all(stmt, params) {
          const result = sql.all(stmt, params);
          if (/\bselect\b.*\bjson\b.*\b(?:join|from) chat\b/i.test(stmt)) readRows += result.length;
          return result;
        },
        run(stmt, params) {
          const count = sql.run(stmt, params);
          if (/^(?:INSERT INTO|UPDATE|DELETE FROM) chat\b/.test(stmt)) written += count;
          return count;
        },
      };
      const tell = async (updates) => {
        const data = updates.map(([name, payload]) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`).join("");
        await rpc.call("l5real.sseApply", { ...request, batches: [data] }, { sql: counted });
      };
      const compare = async (name) => {
        const fresh = makeNodeSql();
        try {
          await rpc.call("l5real.sseApply", { ...request, openAccount: true, snapshot: [...rows.values()], marks }, { sql: fresh });
          assert.deepEqual(stored(sql), stored(fresh), `${name}, ${size} chats`);
        } finally {
          fresh.close();
        }
      };
      const only = async (name, updates, most = 2) => {
        readRows = written = 0;
        await tell(updates);
        assert.ok(readRows <= most && written <= most, `${name}: ${readRows} reads and ${written} writes at ${size}`);
        await compare(name);
      };
      await only("rename", [["chat-shared", changed(0, { named: { thread: { surface: "chat", title: "Renamed" } } })]]);
      await only("row on top", [["chat-shared", changed(1, { lastActiveAt: 1000 })]]);
      await only("tie", [["chat-shared", changed(2, { lastActiveAt: 1000 })]]);
      const added = { ...sharedFixture("added", 1000, 2000), card: { seq: 3 } };
      rows.set("added", added);
      await only("row new", [["chat-shared", added]]);
      rows.delete("added");
      await only("row removed", [["chat-shared-removed", { id: "added" }]]);
      marks.reads[15] = 5;
      await only("read", [["read", { thread: 15, n: 5 }]]);
      marks.pins["k-6"] = 123;
      await only("pin", [["pin", { session: "k-6", at: 123 }]]);
      for (const [kind, thread] of [["kept", 17], ["hidden", 18], ["muted", 19]]) {
        marks[kind] = [thread];
        await only(kind, [[kind, { thread, [kind]: true }]]);
        marks[kind] = [];
        await only(`clear ${kind}`, [[kind, { thread, [kind]: false }]]);
      }
      marks.dismissed = ["20:3"];
      await only("dismiss", [["dismiss", { thread: 20, n: 3 }]]);
      await only("summary", [["session", { key: "k-11", process: "running" }]], 0);
      await only("turn", [["session", { key: "k-11", lastTurn: { id: "t1", kind: "chat", outcome: "done" } }]], 0);
      for (const [name, value] of [
        ["said", { id: 13, entries: [{ thread: 13, n: 5, kind: "message", authorKind: "person", author: "viewer@example.com", text: "Hello" }] }],
        ["chat-mark", { session: "k-3", thread: 13 }],
        ["chat-changed", { thread: 13 }],
      ]) {
        marks.reads[13] = marks.reads[13] === 5 ? 2 : 5;
        readRows = written = 0;
        await tell([[name, value]]);
        await rpc.call("l5real.sseApply", {
          ...request, marks: sharedMarks({ 13: marks.reads[13] }), scopedMarks: { threads: [13], sessions: ["k-3"] },
        }, { sql: counted });
        assert.ok(readRows <= 2 && written <= 2, `${name}: ${readRows} reads and ${written} writes at ${size}`);
        await compare(name);
      }
      const full = changed(4, { lastActiveAt: 1100 });
      await rpc.call("l5real.sseApply", { ...request, snapshot: [...rows.values()], marks }, { sql });
      await compare(full.id + " whole snapshot");
    } finally {
      sql.close();
    }
  }
});
