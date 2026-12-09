// `chat_tag`, `chat_agent`, `chat.project`, the jobs kept and the stations' cursors on real SQLite (`node:sqlite`), Pion's `store::open_account_db` against
// `client/core-ts/src/db/schema.ts` `ensureChatColumns`: the same table, indexes and triggers whichever core made them
// (neither makes the other's again), an old Pion database migrated once (its rows derived, `chat_tag` filled), nothing
// written at the next open, and the triggers keeping both as records change.
//
//   PIONC=<pionc> node --test pion/client-core/test/schema-chat-tag.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { registerCoreTests } from "./b6d1b2a-core-tests.mjs";
import { checkDeclaredReads } from "./declared-chat-reads.mjs";
import { KEPT_ALL } from "../../../client/core-ts/src/db/kept.ts";
import { CHAT_READS } from "../../../client/core-ts/src/db/chat-reads.ts";
import { CLOSED_JOBS_KEPT, JobsStore } from "../../../client/core-ts/src/db/jobs.ts";
import { PART_COLUMNS, PROFILE_PART_COLUMNS, ensureOverviewParts, LOG_NUMBERS, MIGRATIONS, ensureChatColumns, ensureLetters, ensureLogNumbers, ensureMdKept, ensureLogBytes, ensureSlackSaid, ensureSlackWho, migrate } from "../../../client/core-ts/src/db/schema.ts";
import { makeRng, slackItem } from "./slack-fuzz.mjs";

// `slack-said.ts` reads transcript items with `elsewhere.ts`, which needs `client/core-ts`'s packages installed
// (`pnpm install` there): without them the suites made of it are skipped, the DDL's checked all the same.
let SlackSaidStore = null;
let noSlackStore = false;
try {
  ({ SlackSaidStore } = await import("../../../client/core-ts/src/db/slack-said.ts"));
} catch (e) {
  if (e?.code !== "ERR_MODULE_NOT_FOUND") throw e;
  noSlackStore = `client/core-ts packages not installed: ${e.message.split("\n")[0]}`;
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");

function nodeSql(file) {
  const db = new DatabaseSync(file);
  return {
    raw: db,
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => Number(db.prepare(sql).run(...params).changes ?? 0),
    all: (sql, params = []) => {
      const s = db.prepare(sql);
      s.setReturnArrays(true);
      return s.all(...params);
    },
    close: () => db.close(),
  };
}

// Commit fixture rows together. The tests below exercise the production transactions separately.
function seedRows(db, fill) {
  db.exec("BEGIN");
  try {
    fill();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// `parity_cli`, its `sql.*` asks answered by the database given to `call`.
class Pion {
  constructor(bin, args = []) {
    this.proc = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.ran = [];
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const msg = JSON.parse(this.buf.slice(0, nl));
        this.buf = this.buf.slice(nl + 1);
        if ("sqlReq" in msg) this.#answer(msg.sqlReq);
        else this.waiting.shift()(msg);
      }
    });
  }

  #answer({ op, args }) {
    const reply = (o) => this.proc.stdin.write(`${JSON.stringify(o)}\n`);
    try {
      if (op === "sql.open") return reply({ ok: { id: 1 } });
      if (op === "sql.close") return reply({ ok: null });
      if (op === "sql.inTransaction") return reply({ ok: this.sql.raw.isTransaction });
      this.ran.push(args.sql);
      if (op === "sql.exec") return reply({ ok: (this.sql.exec(args.sql), null) });
      if (op === "sql.run") return reply({ ok: this.sql.run(args.sql, args.params ?? []) });
      if (op === "sql.all") return reply({ ok: this.sql.all(args.sql, args.params ?? []) });
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      reply({ err: String(e?.message ?? e) });
    }
  }

  // `store::open_account_db` on `sql`; the statements it ran.
  async open(sql) {
    this.sql = sql;
    this.ran = [];
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op: "l5real.initPionDb", args: {} })}\n`);
    });
    this.sql = null;
    if ("err" in resp) throw new Error(resp.err);
    assert.equal(resp.ok.readOnly, false);
    return this.ran;
  }

  // Another of `parity_cli`'s ops on `sql`.
  async call(sql, op, args) {
    this.sql = sql;
    const resp = await new Promise((resolve) => {
      this.waiting.push(resolve);
      this.proc.stdin.write(`${JSON.stringify({ op, args })}\n`);
    });
    this.sql = null;
    if ("err" in resp) throw new Error(resp.err);
    return resp.ok;
  }

  close() {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

test("parity stdout preserves a UTF-8 character split across reads", async (t) => {
  const child = new Pion(process.execPath, ["-e", `
    const prefix = Buffer.from('{"ok":"');
    const word = Buffer.from('中文');
    process.stdin.once('data', () => {
      process.stdout.write(Buffer.concat([prefix, word.subarray(0, 1)]));
      process.stdin.once('data', () => {
        process.stdout.write(Buffer.concat([word.subarray(1), Buffer.from('"}\\n')]));
      });
    });
  `]);
  t.after(() => child.close());
  // The child waits for this acknowledgement before sending the rest of the character.
  child.proc.stdout.once("data", () => child.proc.stdin.write("continue\n"));
  assert.equal(await child.call(null, "test", {}), "中文");
});

const num = (v) => (typeof v === "bigint" ? Number(v) : v);
const spaced = (s) => s.replace(/\s+/g, " ").trim();
const NAMES = [
  "chat_tag", "chat_tag_window", "chat_tag_unread", "chat_tag_station", "chat_tag_row", "chat_project", "chat_mine", "chat_group", "chat_unread", "chat_watched", "chat_hidden", "chat_archive", "chat_station_archive", "chat_station_archive_project", "chat_archived_at", "chat_listed", "chat_tag_put", "chat_tag_set", "chat_tag_drop", "chat_made_set",
  "chat_agent", "chat_agent_row", "chat_agent_put", "chat_agent_set", "chat_agent_drop",
];
const madeOf = (sql) =>
  Object.fromEntries(
    sql.all(`SELECT name, sql FROM sqlite_master WHERE name IN (${NAMES.map(() => "?").join(", ")})`, NAMES).map(([n, s]) => [n, spaced(String(s))]),
  );
const columns = (sql, table) => sql.all(`PRAGMA table_info(${table})`).map((r) => String(r[1]));
const agents = (sql) => sql.all("SELECT session, id FROM chat_agent ORDER BY session, id").map((r) => r.map(num));
const tags = (sql) => sql.all("SELECT tag, station, id, project, hidden FROM chat_tag ORDER BY tag, id").map((r) => r.map(num));
const derive = () => ({ state: null, watched: false });
const writes = (ran) => ran.filter((s) => !/^\s*(SELECT|PRAGMA (user_version|table_info)\b)/i.test(s) || /^PRAGMA user_version\s*=/.test(s));

let pion;
let bin;
let dir;
before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-chat-tag-"));
  bin = path.join(dir, "parity_cli");
  execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  pion = new Pion(bin);
});
after(() => {
  pion?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const putChat = (sql, id, json, extra = "") =>
  sql.run(`INSERT OR REPLACE INTO chat (station, id, archived, ord, last_active, mine, json${extra ? ", " + extra : ""}) VALUES ('ws/st', ?, 0, 1, 5, 1, ?${extra ? ", 3" : ""})`, [id, JSON.stringify(json)]);

registerCoreTests((name) => nodeSql(path.join(dir, name)), () => pion, putChat, writes);

test("chat_tag, its indexes and triggers, and chat_project are the same whichever core made them", async () => {
  const ts = nodeSql(path.join(dir, "ts.db"));
  migrate(ts);
  ensureChatColumns(ts, derive);
  const tsMade = madeOf(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...NAMES].sort());

  const pn = nodeSql(path.join(dir, "pion.db"));
  await pion.open(pn);
  assert.deepEqual(madeOf(pn), tsMade, "Pion makes what schema.ts makes");
  for (const c of ["state", "watched", "made", "hidden", "led", "title", "archived_mark", "archived_at", "project"]) assert.ok(columns(pn, "chat").includes(c), `chat.${c}`);
  assert.deepEqual(columns(pn, "chat_tag"), columns(ts, "chat_tag"));

  // Both TS and Pion create the identical per-station archive index, so opening a TS DB in Pion writes nothing.
  const archiveIndex = db => db.all("SELECT sql FROM sqlite_master WHERE name = 'chat_station_archive'");
  assert.deepEqual(archiveIndex(ts), archiveIndex(pn));
  assert.equal(archiveIndex(ts).length, 1);
  const ranOnTs = await pion.open(ts);
  const chatWrites = writes(ranOnTs).flatMap(q => q.split(";")).map(q => q.trim())
    .filter(q => /chat_tag|chat_agent|chat_made_set|ALTER TABLE chat/.test(q));
  assert.deepEqual(chatWrites, [], JSON.stringify(chatWrites));
  assert.deepEqual(writes(await pion.open(ts)), [], "next Pion open writes nothing");
  assert.deepEqual(madeOf(ts), tsMade);
  ensureChatColumns(pn, derive);
  assert.deepEqual(madeOf(pn), tsMade);
  const archPlan = pn.all(
    "EXPLAIN QUERY PLAN SELECT CAST((c.archived_at + ?2) / ?3 AS INTEGER) AS day, count(*) FROM chat AS c WHERE c.station = ?1 AND c.archived = 1 AND c.archived_mark = 1 AND c.archived_at >= ?4 GROUP BY day",
    ["ws/st", 0, 86_400_000, 1],
  ).map((r) => String(r[3])).join(" | ");
  assert.match(archPlan, /USING COVERING INDEX chat_archived_at/, `fleet archived days uses covering index chat_archived_at: ${archPlan}`);
  const ckSqlSrc = fs.readFileSync(path.join(repoRoot, "pion/client-core/packages/store/src/chat_list.pion"), "utf8");
  const ckSql = /pub fn sql_chat_by_client_key\(\) -> String \{\s*"([^"]+)"/.exec(ckSqlSrc)?.[1];
  assert.ok(ckSql, "sql_chat_by_client_key found");
  const ckPlan = pn.all(`EXPLAIN QUERY PLAN ${ckSql}`, ["ws/st", "new:mk-1"]).map((r) => String(r[3])).join(" | ");
  assert.match(ckPlan, /SEARCH chat USING INDEX chat_client/, `get_chat_by_client_key uses partial index chat_client: ${ckPlan}`);
  ts.close();
  pn.close();
});

test("which Markdown trees are kept, many at once: store's md.pion asks what kept-cache.ts hasMdMany asks, a statement each MD_MANY, of the keys alone", () => {
  const ts = fs.readFileSync(path.join(repoRoot, "client/core-ts/src/db/kept-cache.ts"), "utf8");
  const pn = fs.readFileSync(path.join(repoRoot, "pion/client-core/packages/store/src/md.pion"), "utf8");
  const tsSql = /hasMdMany[\s\S]*?sql\.all\("([^"]+)"/.exec(ts)?.[1];
  const pnSql = /fn sql_md_has_many\(\) -> String \{\s*"([^"]+)"/.exec(pn)?.[1];
  assert.ok(tsSql && pnSql, "both statements found");
  assert.equal(pnSql, tsSql);
  assert.equal(/const MD_MANY = (\d+);/.exec(ts)?.[1], /pub let MD_MANY : Int = (\d+)/.exec(pn)?.[1], "MD_MANY");
  const db = nodeSql(path.join(dir, "md-many.db"));
  ensureMdKept(db);
  for (const [station, key] of [["s1", "15.a"], ["s1", "15.b"], ["s2", "15.c"]]) db.run("INSERT INTO md_kept (station, key, of, size, used, json) VALUES (?, ?, 't:1', 2, 1, '[]')", [station, key]);
  const found = db.all(pnSql, [JSON.stringify(["15.a", "15.c", "15.x", "15.b"]), "s1"]).map((r) => r[0]).sort();
  assert.deepEqual(found, ["15.a", "15.b"]);
  const plan = db.all(`EXPLAIN QUERY PLAN ${pnSql}`, [JSON.stringify(["15.a"]), "s1"]).map((r) => r[3]).join(" | ");
  assert.match(plan, /SEARCH m USING PRIMARY KEY \(station=\? AND key=\?\)/, `a lookup by its key, not a scan: ${plan}`);
  db.close();
});

test("an old Pion database migrates once: columns added, rows derived, chat_tag filled; the next open writes nothing", async () => {
  const sql = nodeSql(path.join(dir, "old.db"));
  // What Pion made before: migration 0 (the same as schema.ts's), with `core_runtime`'s typed `hidden`, `led`, `watched`.
  sql.exec(MIGRATIONS[0]);
  sql.exec("PRAGMA user_version = 1");
  for (const c of ["hidden", "led", "watched"]) sql.exec(`ALTER TABLE chat ADD COLUMN ${c} INTEGER NOT NULL DEFAULT 0`);
  putChat(sql, "c1", { tags: ["red", "blue", "red", "", 7], project: "Alpha", hidden: true });
  putChat(sql, "c2", { tags: "red", project: 3 });
  putChat(sql, "c3", { title: "T", archived: { at: 9 }, agents: [{ key: "s-a" }, { key: "s-b" }, { key: 4 }, "s-c"] });

  await pion.open(sql);
  assert.deepEqual(agents(sql), [["s-a", "c3"], ["s-b", "c3"]], "chat_agent of every agent's text key, once");
  const cols = columns(sql, "chat");
  for (const c of ["state", "watched", "made", "hidden", "led", "title", "archived_mark", "archived_at", "project", "origin_thread"]) assert.ok(cols.includes(c), `chat.${c}`);
  assert.equal(cols.filter((c) => c === "hidden").length, 1, "hidden kept, not added twice");
  const rows = sql.all("SELECT id, project, hidden, title, archived_mark, archived_at, made FROM chat ORDER BY id").map((r) => r.map(num));
  assert.deepEqual(rows, [
    ["c1", "Alpha", 1, null, 0, null, 4],
    ["c2", null, 0, null, 0, null, 4],
    ["c3", null, 0, "T", 1, 9, 4],
  ], "derived and marked current as schema.ts does");
  assert.deepEqual(tags(sql), [
    ["blue", "ws/st", "c1", "Alpha", 1],
    ["red", "ws/st", "c1", "Alpha", 1],
  ], "chat_tag of every text tag, once");

  // The next open: no write at all.
  const ran = await pion.open(sql);
  assert.deepEqual(writes(ran).filter((s) => !/^(BEGIN|COMMIT)/.test(s) && !/IF NOT EXISTS/.test(s) && !/^PRAGMA user_version/.test(s)), [], "nothing written at the next open");
  assert.equal(ran.filter((s) => /chat_tag|chat_agent|ALTER TABLE/.test(s) && !/^\s*SELECT|^PRAGMA/.test(s)).length, 0);
  sql.close();
});

test("the triggers keep chat_tag, chat_agent and the columns made of the JSON as Pion and schema.ts write records", async () => {
  const sql = nodeSql(path.join(dir, "live.db"));
  await pion.open(sql);
  // As Pion's station events put a chat (INSERT OR REPLACE, `made` not said).
  putChat(sql, "c1", { tags: ["a"], project: "P" });
  assert.deepEqual(tags(sql), [["a", "ws/st", "c1", null, 0]], "put: tagged (project derived only on update or by schema.ts)");
  // Its JSON changed in place (`made` the same): columns made again of it, chat_tag with them.
  sql.run("UPDATE chat SET json = ? WHERE id = 'c1'", [JSON.stringify({ tags: ["a", "b"], project: "Q", hidden: true })]);
  assert.deepEqual(sql.all("SELECT project, hidden FROM chat WHERE id = 'c1'").map((r) => r.map(num)), [["Q", 1]]);
  assert.deepEqual(tags(sql), [
    ["a", "ws/st", "c1", "Q", 1],
    ["b", "ws/st", "c1", "Q", 1],
  ]);
  // A column alone changed: chat_tag follows.
  sql.run("UPDATE chat SET last_active = 9, unread = 1 WHERE id = 'c1'");
  assert.deepEqual(sql.all("SELECT DISTINCT last_active, unread FROM chat_tag").map((r) => r.map(Number)), [[9, 1]]);
  // Its agents changed: chat_agent follows, those taken out gone.
  sql.run("UPDATE chat SET json = ? WHERE id = 'c1'", [JSON.stringify({ tags: ["a", "b"], project: "Q", hidden: true, agents: [{ key: "s-1" }, { key: "s-2" }] })]);
  assert.deepEqual(agents(sql), [["s-1", "c1"], ["s-2", "c1"]]);
  sql.run("UPDATE chat SET json = ? WHERE id = 'c1'", [JSON.stringify({ tags: ["a", "b"], project: "Q", hidden: true, agents: [{ key: "s-2" }] })]);
  assert.deepEqual(agents(sql), [["s-2", "c1"]]);
  // Deleted: gone from chat_tag and chat_agent.
  sql.run("DELETE FROM chat WHERE id = 'c1'");
  assert.deepEqual(tags(sql), []);
  assert.deepEqual(agents(sql), []);
  // schema.ts opening it after: nothing of chat_tag made again, a row put since derived by it.
  putChat(sql, "c2", { tags: ["z"], project: "R" });
  const before = madeOf(sql);
  ensureChatColumns(sql, derive);
  assert.deepEqual(madeOf(sql), before);
  assert.deepEqual(sql.all("SELECT project, made FROM chat WHERE id = 'c2'").map((r) => r.map(num)), [["R", 4]]);
  sql.close();
});

// The transcripts' room (`store`'s `transcript_room.pion` against `schema.ts` `ensureLogBytes` and `kept-cache.ts` /
// `logs.ts`): `log_bytes`, `log_bytes_done` and their eight triggers the same whichever core made them (neither makes
// the other's again, so neither lets the other's counts go), each station's logs counted once, the triggers keeping the
// counts as rows come, change and go, the least recently used first, and one let go of alone.
const ROOM = ["log_bytes", "log_bytes_done", ...["entry", "transcript"].flatMap((t) => ["was", "put", "set", "drop"].map((w) => `log_bytes_${t}_${w}`))];
const roomOf = (sql) =>
  Object.fromEntries(sql.all(`SELECT name, sql FROM sqlite_master WHERE name IN (${ROOM.map(() => "?").join(", ")})`, ROOM).map(([n, s]) => [n, spaced(String(s))]));
const putT = (sql, st, session, i, json) => sql.run("INSERT OR REPLACE INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [st, session, i, JSON.stringify(json)]);
const counts = (sql) => sql.all("SELECT tbl, station, id, bytes FROM log_bytes ORDER BY tbl, station, id").map((r) => r.map(num));
const summed = (sql) => sql.all("SELECT 'transcript', station, session, sum(length(json)) FROM transcript GROUP BY station, session ORDER BY station, session").map((r) => r.map(num));

test("log_bytes, log_bytes_done and their triggers are the same whichever core made them, and neither lets the other's counts go", async () => {
  const ts = nodeSql(path.join(dir, "room-ts.db"));
  migrate(ts);
  ensureLogBytes(ts);
  const tsMade = roomOf(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...ROOM].sort());
  const pn = nodeSql(path.join(dir, "room-pion.db"));
  await pion.open(pn);
  assert.deepEqual(roomOf(pn), tsMade, "Pion makes what schema.ts makes");
  // (counts kept: each opening the other's leaves them)
  ts.run("INSERT INTO log_bytes_done (tbl, station) VALUES ('transcript', '')");
  const ranOnTs = await pion.open(ts);
  assert.deepEqual(writes(ranOnTs).filter((s) => /log_bytes/.test(s)), [], "nothing of log_bytes written on schema.ts's database");
  assert.equal(ts.all("SELECT count(*) FROM log_bytes_done").map((r) => num(r[0]))[0], 1, "schema.ts's counts kept");
  pn.run("INSERT INTO log_bytes_done (tbl, station) VALUES ('entry', '')");
  ensureLogBytes(pn);
  assert.equal(pn.all("SELECT count(*) FROM log_bytes_done").map((r) => num(r[0]))[0], 1, "Pion's counts kept");
  // A trigger not this core's: made again, every count let go to be counted anew.
  pn.exec("DROP TRIGGER log_bytes_transcript_put; CREATE TRIGGER log_bytes_transcript_put AFTER INSERT ON transcript BEGIN SELECT 1; END");
  await pion.open(pn);
  assert.deepEqual(roomOf(pn), tsMade, "made again as schema.ts makes it");
  assert.equal(pn.all("SELECT count(*) FROM log_bytes_done").map((r) => num(r[0]))[0], 0, "its counts let go");
  ts.close();
  pn.close();
});

test("the logs' numbers' indexes (entry_n, letter_n, transcript_n) are the same whichever core made them, and neither makes the other's again", async () => {
  const names = LOG_NUMBERS.map(([n]) => n);
  const numbersOf = (sql) => Object.fromEntries(sql.all(`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name IN (${names.map(() => "?").join(", ")})`, names).map(([n, s]) => [n, spaced(String(s))]));
  const ts = nodeSql(path.join(dir, "numbers-ts.db"));
  migrate(ts);
  ensureLetters(ts);
  ensureLogNumbers(ts);
  const tsMade = numbersOf(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...names].sort());
  const pn = nodeSql(path.join(dir, "numbers-pion.db"));
  await pion.open(pn);
  assert.deepEqual(numbersOf(pn), tsMade, "Pion makes what schema.ts makes");
  await pion.open(ts);
  assert.deepEqual(numbersOf(ts), tsMade, "schema.ts's kept as they are");
  ensureLogNumbers(pn);
  assert.deepEqual(numbersOf(pn), tsMade, "Pion's kept as they are");
  // Upgrading a populated pre-LOG_NUMBERS DB: empty `letter` builds on open, non-empty `entry` & `transcript` defer.
  const up = nodeSql(path.join(dir, "numbers-upgrade.db"));
  migrate(up);
  ensureLetters(up);
  up.run("INSERT INTO entry (station, thread, n, json) VALUES ('w/a', 1, 1, '{}')", []);
  up.run("INSERT INTO transcript (station, session, i, json) VALUES ('w/a', 's1', 1, '{}')", []);
  const ran = await pion.open(up);
  assert.deepEqual(Object.keys(numbersOf(up)).sort(), ["letter_n"], "only empty table index built synchronously on open");
  assert.equal(ran.some((q) => /CREATE INDEX.*(entry_n|transcript_n)/.test(q)), false, "non-empty tables must not run CREATE INDEX on open");
  up.close();
  ts.close();
  pn.close();
});

test("the transcripts' room: counted once each station, kept by the triggers, least recently used first, one let go of alone", async () => {
  const sql = nodeSql(path.join(dir, "room.db"));
  await pion.open(sql);
  putT(sql, "w/a", "s1", 0, { kind: "assistant", text: "x".repeat(300) });
  putT(sql, "w/a", "s1", 1, { kind: "assistant", text: "早上好" });
  putT(sql, "w/a", "s2", 0, { kind: "user", text: "y".repeat(50) });
  putT(sql, "w/b", "s3", 0, { kind: "user", text: "z" });
  assert.deepEqual(counts(sql), [], "nothing counted before a station is");
  const first = await pion.call(sql, "l5real.room", { what: "count" });
  assert.equal(first.steps, 4, "two tables, each of its stations then all of them: entry once, transcript's two stations and all");
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql), "each transcript's count its rows' JSON");
  assert.equal(first.used, summed(sql).reduce((a, r) => a + r[3], 0), "what they take, of the counts");
  // the triggers keep them: one replaced, one added, one changed, one deleted
  putT(sql, "w/a", "s1", 1, { kind: "assistant", text: "replaced" });
  putT(sql, "w/b", "s3", 1, { kind: "user", text: "more" });
  sql.run("UPDATE transcript SET json = ? WHERE station = 'w/a' AND session = 's2' AND i = 0", [JSON.stringify({ t: 1 })]);
  sql.run("DELETE FROM transcript WHERE station = 'w/b' AND session = 's3' AND i = 0");
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql), "kept by the triggers");
  const again = await pion.call(sql, "l5real.room", { what: "count" });
  assert.equal(again.steps, 0, "counted once");
  // least recently used: last opened here or last active, whichever later
  sql.run("INSERT INTO log_use (kind, station, id, opened, evicted) VALUES ('transcript', 'w/a', 's1', 50, 0)");
  sql.run("INSERT INTO session (station, key, listed, ord, last_active) VALUES ('w/a', 's2', 1, 0, 90)");
  sql.run("INSERT INTO session (station, key, listed, ord, last_active) VALUES ('w/b', 's3', 1, 0, 10)");
  assert.deepEqual(await pion.call(sql, "l5real.room", { what: "byUse", limit: 10 }), [["w/b", "s3"], ["w/a", "s1"], ["w/a", "s2"]]);
  assert.deepEqual(await pion.call(sql, "l5real.room", { what: "byUse", limit: 1 }), [["w/b", "s3"]]);
  // one let go of: its rows and its count gone, marked so, every other kept
  assert.equal(await pion.call(sql, "l5real.room", { what: "evict", station: "w/a", session: "s1" }), 0);
  assert.deepEqual(sql.all("SELECT count(*) FROM transcript WHERE session = 's1'").map((r) => num(r[0])), [0]);
  assert.deepEqual(sql.all("SELECT evicted, opened FROM log_use WHERE id = 's1'").map((r) => r.map(num)), [[1, 50]]);
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql));
  assert.equal(summed(sql).length, 2);
  sql.close();
});

// What a station's history has yet to bring (`store`'s `history_reads.pion` against `client/core-ts/src/db/sessions-threads.ts`
// on the same real database): the threads brought first (its latest, those unread, those pinned) and every other,
// those behind, the sessions at work last and every other, and which of their details are to be read again.
test("the history's reads: the same threads, sessions and details whichever core asks", async () => {
  const { SessionsThreadsStore } = await import("../../../client/core-ts/src/db/sessions-threads.ts");
  const sql = nodeSql(path.join(dir, "history.db"));
  await pion.open(sql);
  const ts = new SessionsThreadsStore({ sql }, {});
  const st = "w/a";
  const thread = (id, sortAt, last, unread, listed = 1) =>
    sql.run("INSERT INTO thread (station, id, listed, last, read, unread, sort_at, created_at, json) VALUES (?, ?, ?, ?, 0, ?, ?, ?, '{}')", [st, id, listed, last, unread, sortAt, sortAt]);
  for (let id = 1; id <= 30; id++) thread(id, 1000 + id, id % 3 === 0 ? 4 : 0, 0);
  thread(31, 10, 2, 5); // old, but unread
  thread(32, 11, 1, 0); // old, but pinned
  thread(33, 5000, 9, 0, 0); // not listed
  putChat(sql, "c32", { id: "c32", thread: 32 });
  sql.run("UPDATE chat SET station = ?, thread = 32, pinned_at = 3 WHERE id = 'c32'", [st]);
  sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, 30, 4, '{}'), (?, 27, 2, '{}')", [st, st]);
  const h = (what, args) => pion.call(sql, "l5real.history", { what, station: st, ...args });
  for (const first of [0, 5, 20, 40]) {
    assert.deepEqual(await h("threadIds", { first, older: false }), ts.threadIds(st, first), `first ${first}`);
    assert.deepEqual(await h("threadIds", { first, older: true }), ts.threadIds(st, first, true), `older ${first}`);
    assert.deepEqual((await h("threadsBehind", { first })).sort((a, b) => a - b), ts.threadsBehind(st, first).sort((a, b) => a - b), `behind ${first}`);
  }
  assert.ok((await h("threadIds", { first: 20, older: false })).includes(31), "an unread one first");
  assert.ok((await h("threadIds", { first: 20, older: false })).includes(32), "a pinned one first");
  assert.ok(!(await h("threadIds", { first: 20, older: true })).includes(33), "one not listed in neither");
  assert.equal(await h("threadLast", { thread: 30 }), ts.threadLast(st, 30));
  assert.equal(await h("threadLast", { thread: 99 }), 0);
  const session = (key, lastActive, ord, summary, detail) =>
    sql.run("INSERT INTO session (station, key, listed, ord, last_active, summary, detail) VALUES (?, ?, 1, ?, ?, ?, ?)", [st, key, ord, lastActive, summary === undefined ? null : JSON.stringify(summary), detail === undefined ? null : JSON.stringify(detail)]);
  const turn = { kind: "chat", outcome: "done", startedAt: 1, endedAt: 2 };
  session("none", 50, 0, { turns: 1, lastTurn: turn });
  session("same", 40, 1, { turns: 1, lastTurn: turn }, { turns: [turn] });
  session("moved", 30, 2, { turns: 2, lastTurn: { ...turn, endedAt: 9 } }, { turns: [turn] });
  session("counted", 20, 3, { turns: 2, workMs: null, lastTurn: { ...turn, endedAt: 9 } }, { turns: [turn] });
  session("empty", null, 4, { turns: 0, lastTurn: null }, { turns: [] });
  session("nolast", 10, 5, { turns: 1 }, { turns: [turn] });
  session("fresh", 8, 6, { turns: 0 });
  session("ended", 7, 7, { turns: 1, lastTurn: { ...turn, endedAt: 9 } }, { turns: [turn] });
  sql.run("INSERT INTO session (station, key, listed, ord, last_active) VALUES (?, 'gone', 0, 9, 99)", [st]);
  for (const first of [0, 2, 20]) {
    assert.deepEqual(await h("sessionKeys", { first, older: false }), ts.sessionKeys(st, first), `sessions first ${first}`);
    assert.deepEqual(await h("sessionKeys", { first, older: true }), ts.sessionKeys(st, first, true), `sessions older ${first}`);
  }
  const keys = ["none", "same", "moved", "counted", "empty", "nolast", "fresh", "ended", "gone"];
  const read = await h("sessionsToRead", { keys });
  assert.deepEqual(read, ts.sessionsToRead(st, keys));
  assert.deepEqual(read, [["none", true], ["same", false], ["moved", true], ["counted", false], ["empty", false], ["nolast", true], ["fresh", true], ["ended", true]]);
  assert.deepEqual(await h("sessionsToRead", { keys: [] }), []);
  sql.close();
});

// ── what agents said in Slack (`slack_said`, `slack_who`): `store`'s `slack_said.pion` against `slack-said.ts` ──

const SLACK_NAMES = ["slack_said", "slack_who", "slack_said_user"];
const slackMade = (sql) => Object.fromEntries(sql.all("SELECT name, sql FROM sqlite_master WHERE name IN (?, ?, ?)", SLACK_NAMES).map(([n, q]) => [n, String(q)]));
const saidRows = (sql) => sql.all("SELECT station, session, i, k, out, call, user, who, at, dest, text, failed, refused, agent_identity FROM slack_said ORDER BY station, session, i, k").map((r) => r.map(num));
const whoRows = (sql) => sql.all("SELECT station, user, first, who, at FROM slack_who ORDER BY station, user").map((r) => r.map(num));
const tsSlack = (sql) => {
  const store = new SlackSaidStore({ sql });
  store.open();
  return store;
};
const saidJson = (s) => ({ ...s });

test("slack_said, slack_who and slack_said_user are made byte for byte as schema.ts makes them, and neither core makes the other's again", async () => {
  const ts = nodeSql(path.join(dir, "slack-ts.db"));
  migrate(ts);
  assert.equal(ensureSlackSaid(ts), true);
  assert.equal(ensureSlackWho(ts), true);
  const tsMade = slackMade(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...SLACK_NAMES].sort());
  const pn = nodeSql(path.join(dir, "slack-pion.db"));
  await pion.open(pn);
  assert.deepEqual(slackMade(pn), tsMade, "Pion makes what schema.ts makes, as written");
  assert.deepEqual(columns(pn, "slack_said"), columns(ts, "slack_said"));
  // Pion opening schema.ts's database makes nothing again; schema.ts opening Pion's neither.
  const ran = await pion.open(ts);
  assert.deepEqual(writes(ran).filter((q) => /slack_/.test(q)), [], "nothing of slack_* made again on schema.ts's database");
  assert.equal(ensureSlackSaid(pn), false);
  assert.equal(ensureSlackWho(pn), false);
  for (const d of [ts, pn]) d.close();
});

test("a slack_said from before `refused`: both cores add it the same way and fill it again", { skip: noSlackStore }, async () => {
  // A database from before `refused`: both add it the same way and fill it again.
  const oldDdl = "CREATE TABLE slack_said (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT, user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session, i, k))";
  const olds = [nodeSql(path.join(dir, "slack-old-ts.db")), nodeSql(path.join(dir, "slack-old-pion.db"))];
  for (const o of olds) {
    migrate(o);
    o.exec(oldDdl);
    o.run("INSERT INTO transcript (station, session, i, json) VALUES ('ws/st', 's1', 1, ?)", [JSON.stringify({ kind: "tool_call", tool: "chat_post", callId: "c1", text: JSON.stringify({ to: "C0OPS/1727000000.000100", text: "hi" }) })]);
    o.run("INSERT INTO transcript (station, session, i, json) VALUES ('ws/st', 's1', 2, ?)", [JSON.stringify({ kind: "tool_result", callId: "c1", ok: false, text: "not yours" })]);
  }
  tsSlack(olds[0]);
  await pion.open(olds[1]);
  assert.deepEqual(columns(olds[1], "slack_said"), columns(olds[0], "slack_said"));
  assert.deepEqual(saidRows(olds[1]), saidRows(olds[0]), "refused added and filled again alike");
  assert.equal(saidRows(olds[1])[0][12], 1, "the tool's refusal said");
  for (const d of olds) d.close();
});

test("a slack_said from before `agent_identity`: both cores add and backfill it atomically without scanning transcript or rebuilding slack_who", { skip: noSlackStore }, async () => {
  const oldDdl = "CREATE TABLE slack_said (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, k INTEGER NOT NULL, out INTEGER NOT NULL, call TEXT, user TEXT, who TEXT, at INTEGER NOT NULL, dest TEXT NOT NULL, text TEXT NOT NULL, failed INTEGER NOT NULL DEFAULT 0, refused INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (station, session, i, k))";
  const olds = [nodeSql(path.join(dir, "slack-old-id-ts.db")), nodeSql(path.join(dir, "slack-old-id-pion.db"))];
  const ident = { model: "claude-opus-5-5", effort: "high", runtime: "claude" };
  for (const o of olds) {
    migrate(o);
    o.exec(oldDdl);
    o.exec("CREATE TABLE slack_who (station TEXT NOT NULL, user TEXT NOT NULL, first INTEGER NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (station, user)) WITHOUT ROWID; CREATE INDEX slack_said_user ON slack_said (station, user)");
    o.run("INSERT INTO slack_who (station, user, first, who, at) VALUES ('ws/st', 'U_KEPT', 1000, 'Kept', 1000)", []);
    o.run("INSERT INTO transcript (station, session, i, json) VALUES ('ws/st', 's1', 1, ?)", [JSON.stringify({ kind: "tool_call", tool: "chat_post", callId: "c1", agentIdentity: ident, text: JSON.stringify({ to: "oc_demo1/om_1", text: "hi" }) })]);
    o.run("INSERT INTO transcript (station, session, i, json) VALUES ('ws/st', 's1', 2, ?)", [JSON.stringify({ kind: "tool_call", tool: "chat_post", callId: "c2", agentIdentity: ["bad"], text: JSON.stringify({ to: "oc_demo1/om_1", text: "arr" }) })]);
    o.run("INSERT INTO transcript (station, session, i, json) VALUES ('ws/st', 's1', 3, '{malformed')", []);
    o.run("INSERT INTO transcript (station, session, i, json) VALUES ('ws/st', 's_other', 1, ?)", [JSON.stringify({ kind: "assistant", text: "unrelated bulk" })]);
    o.run("INSERT INTO slack_said VALUES ('ws/st', 's1', 1, 0, 1, 'c1', NULL, NULL, 0, 'oc_demo1/om_1', 'hi', 0, 0)", []);
    o.run("INSERT INTO slack_said VALUES ('ws/st', 's1', 2, 0, 1, 'c2', NULL, NULL, 0, 'oc_demo1/om_1', 'arr', 0, 0)", []);
    o.run("INSERT INTO slack_said VALUES ('ws/st', 's1', 3, 0, 1, 'c3', NULL, NULL, 0, 'oc_demo1/om_1', 'badjson', 0, 0)", []);
    o.run("INSERT INTO slack_said VALUES ('ws/st', 's1', 4, 0, 1, 'c4', NULL, NULL, 0, 'oc_demo1/om_1', 'evicted', 0, 0)", []);
  }
  const tsStore = tsSlack(olds[0]);
  const ran = await pion.open(olds[1]);
  assert.equal(ran.some((q) => /SELECT DISTINCT station, session FROM transcript/i.test(q)), false, "Pion must not full-scan transcript on agent_identity upgrade");
  assert.deepEqual(columns(olds[1], "slack_said"), columns(olds[0], "slack_said"));
  assert.deepEqual(saidRows(olds[1]), saidRows(olds[0]), "agent_identity added and backfilled alike");
  assert.deepEqual(whoRows(olds[1]), whoRows(olds[0]), "slack_who stays untouched alike");
  assert.deepEqual(whoRows(olds[1]), [["ws/st", "U_KEPT", 1000, "Kept", 1000]]);
  assert.deepEqual(await pion.call(olds[1], "l5slack.said", { station: "ws/st", session: "s1" }), tsStore.slackSaid("ws/st", "s1").map(saidJson));
  assert.deepEqual(tsStore.slackSaid("ws/st", "s1").map((s) => [s.i, s.agentIdentity]), [[1, ident], [2, null], [3, null], [4, null]]);
  for (const d of olds) d.close();
});

test("slack_said and slack_who filled of the transcripts held, written, cut and forgotten as schema.ts does, read alike (8 × 40 + 400 fuzz)", { skip: noSlackStore }, async () => {
  const rng = makeRng(0x5aac5a1d);
  const stations = ["ws/st", "ws/st2"];
  const sessions = ["s1", "s2", "s3"];
  let filled = 0;
  let written = 0;
  let named = 0;
  for (let round = 0; round < 8; round++) {
    const ts = nodeSql(path.join(dir, `slack-f-ts-${round}.db`));
    const pn = nodeSql(path.join(dir, `slack-f-pion-${round}.db`));
    // Transcripts held before the tables were made: filled whole as each core opens.
    for (const d of [ts, pn]) migrate(d);
    const calls = [];
    for (let n = 0; n < 40; n++) {
      const st = rng.pick(stations);
      const se = rng.pick(sessions);
      const i = rng.int(0, 30);
      const json = JSON.stringify(slackItem(rng, calls));
      for (const d of [ts, pn]) d.run("INSERT OR REPLACE INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [st, se, i, json]);
    }
    const store = tsSlack(ts);
    await pion.open(pn);
    assert.deepEqual(saidRows(pn), saidRows(ts), `filled whole, round ${round}`);
    filled += saidRows(ts).length;
    assert.deepEqual(whoRows(pn), whoRows(ts), `slack_who filled, round ${round}`);
    // Then written as transcripts are put (what changed of them), cut, forgotten.
    for (let step = 0; step < 50; step++) {
      const st = rng.pick(stations);
      const se = rng.pick(sessions);
      const r = rng.next();
      let tsSaid;
      let piSaid;
      if (r < 0.8) {
        const items = [];
        for (let k = rng.int(0, 4); k > 0; k--) items.push([rng.int(0, 30), slackItem(rng, calls)]);
        const cutAfter = rng.next() < 0.2 ? rng.int(0, 30) : null;
        tsSaid = false;
        if (cutAfter !== null && store.forgetSaid(st, "session = ? AND i > ?", [se, cutAfter])) tsSaid = true;
        if (items.length > 0 && store.readSlackSaid(st, se, items)) tsSaid = true;
        piSaid = await pion.call(pn, "l5slack.put", { station: st, session: se, items, cutAfter });
      } else if (r < 0.95) {
        tsSaid = store.forgetSaid(st, "session = ?", [se]);
        piSaid = await pion.call(pn, "l5slack.forget", { station: st, session: se });
      } else {
        const told = [];
        store.forgetStation(st, (s) => told.push(s));
        tsSaid = told.sort();
        piSaid = (await pion.call(pn, "l5slack.forgetStation", { station: st })).sort();
      }
      assert.deepEqual(piSaid, tsSaid, `changed, round ${round} step ${step}`);
      assert.deepEqual(saidRows(pn), saidRows(ts), `slack_said, round ${round} step ${step}`);
      assert.deepEqual(whoRows(pn), whoRows(ts), `slack_who, round ${round} step ${step}`);
      written += saidRows(ts).length;
      named += whoRows(ts).length;
      for (const s of stations) {
        assert.deepEqual(await pion.call(pn, "l5slack.names", { station: s }), store.slackNames(s), `slackNames ${s}, round ${round} step ${step}`);
        for (const se2 of sessions) assert.deepEqual(await pion.call(pn, "l5slack.said", { station: s, session: se2 }), store.slackSaid(s, se2).map(saidJson), `slackSaid ${s} ${se2}`);
      }
    }
    ts.close();
    pn.close();
  }
  // (what the fuzz made is no empty table: rows filled, written and people named)
  assert.ok(filled > 50 && written > 2000 && named > 200, `filled ${filled}, written ${written}, named ${named}`);
  console.log(`slack fuzz: filled ${filled}, rows seen ${written}, people seen ${named}`);
});

test("a call's result changing only whether the tool refused it, and a person named twice at one time: both cores alike", { skip: noSlackStore }, async () => {
  const ts = nodeSql(path.join(dir, "slack-edge-ts.db"));
  const pn = nodeSql(path.join(dir, "slack-edge-pion.db"));
  migrate(ts);
  const store = tsSlack(ts);
  await pion.open(pn);
  const at = "2026-11-01T00:00:00.000Z";
  const msg = (name, text) => ({ kind: "user", at, text: `<message from="${name} (U0SAME1)" via="slack" ts="1727000000.000100" thread="C0OPS/1727000000.000100">\n${text}\n</message>` });
  const steps = [
    [[1, { kind: "tool_call", tool: "chat_post", callId: "c1", at, text: JSON.stringify({ to: "C0OPS/1727000000.000100", text: "hi" }) }]],
    [[2, { kind: "tool_result", callId: "c1", ok: false, text: "x" }]],
    [[3, { kind: "tool_result", callId: "c1", text: '{"ok":false}' }]],
    [[4, msg("Ann", "one")]],
    [[5, msg("Ann B", "two")]],
    [[4, msg("Ann C", "one again")]],
  ];
  for (const [n, items] of steps.entries()) {
    const tsSaid = store.readSlackSaid("ws/st", "s", items);
    assert.equal(await pion.call(pn, "l5slack.put", { station: "ws/st", session: "s", items, cutAfter: null }), tsSaid, `changed ${n}`);
    assert.deepEqual(saidRows(pn), saidRows(ts), `slack_said ${n}`);
    assert.deepEqual(whoRows(pn), whoRows(ts), `slack_who ${n}`);
  }
  assert.equal(saidRows(ts)[0][12], 0, "refused no more: Slack's own answer");
  assert.equal(whoRows(ts).length, 1, "one person, named twice at one time");
  ts.close();
  pn.close();
});

test("slackNames read of slack_said where slack_who is not there (made before it), as schema.ts reads it", { skip: noSlackStore }, async () => {
  const ts = nodeSql(path.join(dir, "slack-nowho-ts.db"));
  migrate(ts);
  ensureSlackSaid(ts);
  const rows = [["U1", "Ann", 5], ["<@U2>", "Bot", 3], ["U1", "Ann B", 9], ["U3", "", 1], ["U2", "Bee", 7]];
  rows.forEach(([u, w, at], n) => ts.run("INSERT INTO slack_said (station, session, i, k, out, user, who, at, dest, text) VALUES ('ws/st', 's', ?, 0, 0, ?, ?, ?, 'C1/1', 'x')", [n, u, w, at]));
  const store = new SlackSaidStore({ sql: ts });
  assert.deepEqual(await pion.call(ts, "l5slack.names", { station: "ws/st" }), store.slackNames("ws/st"));
  ts.close();
});

// ── jobs over kept few and where the device is in a station's events (#10013): `store`'s `jobs_kept.pion` against
// `client/core-ts/src/db/jobs.ts` (a job going over written anew, the latest by `rowid`; `pruneClosed` a step at a
// time, those shown spared; one read for its card written over) and `event_cursor.pion`'s record against the TypeScript
// core's `workspace_pref(<ws>, "heard:<address>")`, each core run on its own copy of the same database ──

/// A database with the account's schema, made by `store::open_account_db`.
async function made(name) {
  const sql = nodeSql(path.join(dir, name));
  await pion.open(sql);
  return sql;
}

/// `jobs.ts`' store over a real database: what it writes goes straight in; nothing listens.
function tsJobs(sql) {
  const env = {
    sql,
    readOnly: false,
    cache: new Map(),
    write: (fn) => fn(),
    run: (s, p) => sql.run(s, p),
    tell: () => {},
    listed: () => true,
    loadedList: () => undefined,
  };
  return new JobsStore(env);
}

const jobRows = (sql) => sql.all("SELECT rowid, station, id, open, json FROM job ORDER BY rowid").map((r) => r.map(num));
const putRow = (sql, station, id, open) =>
  sql.run("INSERT OR REPLACE INTO job (station, id, session, open, ord, chat, json) VALUES (?, ?, 's', ?, 0, NULL, ?)", [station, id, open, JSON.stringify({ id, state: open ? "running" : "exited" })]);

test("a job going over is written anew, the latest by rowid, whichever core closes it", async () => {
  const a = await made("close-ts.db");
  const b = await made("close-pion.db");
  for (const sql of [a, b]) {
    putRow(sql, "w/s", "dev", 1); // up for days
    for (let i = 0; i < 5; i++) putRow(sql, "w/s", `j${i}`, 0);
  }
  tsJobs(a).closeSessionJobs("w/s", "s");
  assert.equal(await pion.call(b, "l5real.jobsKept", { what: "close", station: "w/s", id: "dev" }), 1, "counted as one over written");
  assert.deepEqual(jobRows(b), jobRows(a), "the same rows, the same rowids");
  const last = jobRows(b).at(-1);
  assert.equal(last[2], "dev");
  assert.equal(last[3], 0, "over now, the latest");
  a.close();
  b.close();
});

test("letting go of jobs over: the same rows left, those shown spared, a step at a time, open ones never", async () => {
  const a = await made("prune-ts.db");
  const b = await made("prune-pion.db");
  const total = CLOSED_JOBS_KEPT + 730;
  for (const sql of [a, b]) {
    seedRows(sql, () => {
      for (let i = 0; i < total; i++) putRow(sql, i % 2 ? "w/s" : "w/t", `j${i}`, i % 97 === 0 ? 1 : 0);
    });
  }
  const spared = new Set(["w/s\nj3", "w/t\nj10"]);
  const ts = tsJobs(a);
  const tsSteps = [];
  for (let after = 0; ; ) {
    const step = ts.pruneClosed(after, 500, (st, id) => spared.has(`${st}\n${id}`));
    tsSteps.push(step);
    if (step === null) break;
    after = step;
  }
  const pionSteps = [];
  for (let after = 0; ; ) {
    const step = await pion.call(b, "l5real.jobsKept", { what: "prune", after, most: 500, spared: [...spared] });
    pionSteps.push(step);
    if (step === null) break;
    after = step;
  }
  assert.deepEqual(pionSteps, tsSteps, "the same steps, each reaching the same rowid");
  assert.equal(pionSteps.length, 3, "500 at a time: two steps, then none left");
  assert.deepEqual(jobRows(b), jobRows(a), "the same rows left");
  const over = jobRows(b).filter((r) => r[3] === 0);
  assert.equal(over.length, CLOSED_JOBS_KEPT + 2, "the latest kept, and the two shown");
  assert.ok(jobRows(b).some((r) => r[2] === "j3") && jobRows(b).some((r) => r[2] === "j10"), "those shown spared");
  assert.equal(jobRows(b).filter((r) => r[3] === 1).length, jobRows(a).filter((r) => r[3] === 1).length, "every open one kept");
  // again from the start: only those shown are left before the latest kept, the same step either way
  assert.equal(await pion.call(b, "l5real.jobsKept", { what: "prune", after: 0, most: 500, spared: [...spared] }), ts.pruneClosed(0, 500, (st, id) => spared.has(`${st}\n${id}`)));
  assert.deepEqual(jobRows(b), jobRows(a), "nothing more let go of");
  // within what is kept: one short look, nothing let go of
  const c = await made("prune-few.db");
  seedRows(c, () => {
    for (let i = 0; i < CLOSED_JOBS_KEPT; i++) putRow(c, "w/s", `j${i}`, 0);
  });
  assert.equal(await pion.call(c, "l5real.jobsKept", { what: "prune", after: 0, most: 500, spared: [] }), null);
  assert.equal(jobRows(c).length, CLOSED_JOBS_KEPT);
  c.close();
  a.close();
  b.close();
});

test("a job read for its card is written as one over, what was held of it kept, counted once", async () => {
  const a = await made("shown-ts.db");
  const b = await made("shown-pion.db");
  const job = { id: "j7", session: "s", state: "exited", port: null, cmd: "make" };
  tsJobs(a).putJob("w/s", job, false);
  assert.equal(await pion.call(b, "l5real.jobsKept", { what: "putShown", station: "w/s", job }), 1);
  const rows = (sql) => sql.all("SELECT station, id, session, open, ord, chat, json FROM job").map((r) => r.map(num));
  assert.deepEqual(rows(b), rows(a), "the same row");
  assert.deepEqual(await pion.call(b, "l5real.jobsKept", { what: "heldJob", station: "w/s", id: "j7" }), job, "held now");
  assert.equal(await pion.call(b, "l5real.jobsKept", { what: "putShown", station: "w/s", job }), 0, "the same again writes nothing");
  a.close();
  b.close();
});

test("where the device is in a station's events: the TypeScript core's record read, Pion's read by it", async () => {
  const sql = await made("heard.db");
  const ws = "w";
  const address = "w/s";
  // as `data.ts` `put("heard", address, id)` writes it (`workspace_pref`, the value's JSON)
  sql.run("INSERT OR REPLACE INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", [ws, `heard:${address}`, JSON.stringify("0a1b.42")]);
  assert.equal(await pion.call(sql, "l5real.jobsKept", { what: "heardRead", workspace: ws, station: address }), "0a1b.42");
  await pion.call(sql, "l5real.jobsKept", { what: "heardPut", workspace: ws, station: address, id: "0a1b.57" });
  const [[json]] = sql.all("SELECT json FROM workspace_pref WHERE workspace = ? AND key = ?", [ws, `heard:${address}`]);
  assert.equal(JSON.parse(json), "0a1b.57", "written as the TypeScript core reads it");
  await pion.call(sql, "l5real.jobsKept", { what: "heardForget", workspace: ws, station: address });
  assert.equal(await pion.call(sql, "l5real.jobsKept", { what: "heardRead", workspace: ws, station: address }), null, "let go of");
  sql.run("INSERT OR REPLACE INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", [ws, `heard:${address}`, "{\"no\":1}"]);
  assert.equal(await pion.call(sql, "l5real.jobsKept", { what: "heardRead", workspace: ws, station: address }), null, "a record not a string is none");
  sql.close();
});

test("room given back after letting go: auto_vacuum INCREMENTAL, free pages cut off", async () => {
  const sql = await made("room.db");
  const pad = "x".repeat(2000);
  const big = (id) => sql.run("INSERT INTO job (station, id, session, open, ord, chat, json) VALUES ('w/s', ?, 's', 0, 0, NULL, ?)", [id, pad]);
  seedRows(sql, () => {
    for (let i = 0; i < 3000; i++) big(`j${i}`);
  });
  sql.run("DELETE FROM job");
  // a database made before: rewritten once to keep its free pages at the end
  await pion.call(sql, "l5real.jobsKept", { what: "giveBack", pages: 256 });
  assert.equal(num(sql.all("PRAGMA auto_vacuum")[0][0]), 2);
  seedRows(sql, () => {
    for (let i = 0; i < 3000; i++) big(`k${i}`);
  });
  sql.run("DELETE FROM job");
  const free = num(sql.all("PRAGMA freelist_count")[0][0]);
  assert.ok(free > 256, `free pages to give back: ${free}`);
  assert.equal(await pion.call(sql, "l5real.jobsKept", { what: "giveBack", pages: 256 }), true, "more left after one step");
  assert.equal(num(sql.all("PRAGMA freelist_count")[0][0]), free - 256);
  sql.close();
});

// ── what the account's database keeps of each chat and its forgetting (`store`'s `cache_usage.pion` against
// `kept-cache.ts` `cacheUsage` / `forgetChat`), on two databases filled alike, 12 seeds ──

test("cache.usage's chats and cache.clear's forgetting: the same rows, counts, titles' fields and what is left, whichever core", async () => {
  const { KeptCacheStore } = await import("../../../client/core-ts/src/db/kept-cache.ts");
  const { ensureFilesKept, ensureMdKept } = await import("../../../client/core-ts/src/db/schema.ts");
  const tsCache = (sql) => {
    const env = {
      sql,
      readOnly: false,
      full: () => false,
      failed: () => false,
      write: (fn) => {
        sql.exec("BEGIN");
        try {
          fn();
          sql.exec("COMMIT");
        } catch (e) {
          sql.exec("ROLLBACK");
          throw e;
        }
      },
      tellLogChange: () => {},
    };
    const logs = {
      clearLogCache: () => {},
      forgetEntries: (station, thread) => {
        sql.run("DELETE FROM entry WHERE station = ? AND thread = ?", [station, thread]);
        sql.run("DELETE FROM letter WHERE station = ? AND thread = ?", [station, thread]);
      },
      tellLog: () => {},
    };
    const store = new KeptCacheStore(env, logs);
    store.openLogBytes();
    store.openMediaTables();
    return store;
  };
  const dump = (sql) => Object.fromEntries(["entry", "letter", "transcript", "file_kept", "md_kept", "thread_member", "thread"].map((t) => [t, sql.all(`SELECT * FROM ${t} ORDER BY 1, 2, 3`).map((r) => r.map(num))]));
  const TITLES = [{}, { title: "名" }, { autoTitle: 3 }, { surface: "chat", firstText: "x", channelName: null }, { channel: "D1", channelName: "dev" }, null, { title: ["no"] }];
  for (let seed = 1; seed <= 12; seed++) {
    const rng = makeRng(0xcac4e + seed);
    const fill = (sql) => {
      const r = makeRng(0xf111 + seed);
      for (const st of ["w/a", "w/b"]) {
        for (let th = 1; th <= 5; th++) {
          if (r.next() < 0.8) sql.run("INSERT INTO thread (station, id, listed, json) VALUES (?, ?, 1, ?)", [st, th, JSON.stringify(r.pick(TITLES))]);
          for (let n = r.int(0, 4); n > 0; n--) sql.run("INSERT OR REPLACE INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)", [st, th, r.int(1, 30), JSON.stringify({ text: "x".repeat(r.int(1, 90)) })]);
          if (r.next() < 0.4) sql.run("INSERT OR REPLACE INTO letter (station, thread, n, json) VALUES (?, ?, 1, '{}')", [st, th]);
        }
        for (let s = 1; s <= 6; s++) {
          const key = `s${s}`;
          for (let k = r.int(0, 2); k > 0; k--) sql.run("INSERT OR IGNORE INTO thread_member (station, session, thread) VALUES (?, ?, ?)", [st, key, r.int(1, 6)]);
          for (let i = r.int(0, 3); i > 0; i--) sql.run("INSERT OR REPLACE INTO transcript (station, session, i, json) VALUES (?, ?, ?, ?)", [st, key, i, JSON.stringify({ t: "y".repeat(r.int(1, 70)) })]);
          if (r.next() < 0.5) sql.run("INSERT OR REPLACE INTO file_kept (station, session, name, kind, type, size, used, bytes) VALUES (?, ?, ?, 'thumb', 'image/png', ?, 1, '')", [st, key, `f${r.int(1, 3)}`, r.int(1, 500)]);
          if (r.next() < 0.5) sql.run("INSERT OR REPLACE INTO md_kept (station, key, of, size, used, json) VALUES (?, ?, ?, ?, 1, '[]')", [st, `k${r.int(1, 50)}`, r.pick([`s:${key}`, `t:${r.int(1, 6)}`, "t:x", "t:", "s:none"]), r.int(1, 300)]);
        }
      }
      // (a station's counts half made: one counted, the other's to count)
      if (r.next() < 0.5) sql.run("INSERT OR IGNORE INTO log_bytes_done (tbl, station) VALUES ('entry', 'w/a')");
    };
    const a = nodeSql(path.join(dir, `cache-ts-${seed}.db`));
    const b = nodeSql(path.join(dir, `cache-pion-${seed}.db`));
    await pion.open(a);
    await pion.open(b);
    for (const db of [a, b]) {
      ensureFilesKept(db);
      ensureMdKept(db);
      seedRows(db, () => fill(db));
    }
    const ts = tsCache(a);
    const want = ts.cacheUsage().map((c) => ({ station: c.station, thread: c.thread, view: c.view, sessions: c.sessions, bytes: c.bytes }));
    const got = await pion.call(b, "l5real.cache", { what: "usage" });
    assert.deepEqual(got, want, `usage ${seed}`);
    assert.deepEqual(dump(b), dump(a), `counting wrote alike ${seed}`);
    for (let k = 0; k < 3; k++) {
      const station = rng.pick(["w/a", "w/b", "w/z"]);
      const thread = rng.int(1, 6);
      const sessions = a.all("SELECT session FROM thread_member WHERE station = ? AND thread = ? ORDER BY session", [station, thread]).map((r) => r[0]);
      ts.forgetChat(station, thread);
      assert.deepEqual(await pion.call(b, "l5real.cache", { what: "forget", station, thread }), sessions, `sessions ${seed} ${station} ${thread}`);
      assert.deepEqual(dump(b), dump(a), `forgotten alike ${seed} ${station} ${thread}`);
      assert.deepEqual(await pion.call(b, "l5real.cache", { what: "usage" }), ts.cacheUsage().map((c) => ({ station: c.station, thread: c.thread, view: c.view, sessions: c.sessions, bytes: c.bytes })), `usage after ${seed}`);
    }
    a.close();
    b.close();
  }
});

test("a chat_listed from before is made again as schema.ts makes it, and the list's counts read it alone", async () => {
  const ts = nodeSql(path.join(dir, "listed-ts.db"));
  migrate(ts);
  ensureChatColumns(ts, derive);
  const want = madeOf(ts).chat_listed;
  const counts = CHAT_READS.counts.sql;
  const OLD = [
    // (`project` before `state`, as one made before)
    "CREATE INDEX chat_listed ON chat (station, archived, project, state, mine, hidden, led, watched, last_active, thread, session, id, pinned_at, tone, asks, unread) WHERE archived = 0",
    // (no `led`, `project` or `unread` among its columns)
    "CREATE INDEX chat_listed ON chat (station, archived, state, mine, hidden, watched, last_active, thread, session, id) WHERE archived = 0",
  ];
  for (const [i, old] of OLD.entries()) {
    const sql = nodeSql(path.join(dir, `listed-${i}.db`));
    await pion.open(sql);
    sql.exec("DROP INDEX chat_listed");
    sql.exec(old);
    const ran = await pion.open(sql);
    assert.equal(madeOf(sql).chat_listed, want, `made again: ${old}`);
    assert.ok(ran.some((s) => /DROP INDEX chat_listed/.test(s)), "dropped first");
    const plan = sql.all(`EXPLAIN QUERY PLAN ${counts}`, ["ws/st", 0, 0, 0, "", ""]).map((r) => String(r[3]));
    assert.ok(plan.some((l) => /USING COVERING INDEX chat_listed/.test(l)), plan.join("; "));
    // (as it is now: the next open writes nothing of it)
    const again = await pion.open(sql);
    assert.ok(!again.some((s) => /chat_listed/.test(s) && !/^\s*SELECT/.test(s)), "nothing of it the next open");
    sql.close();
  }
  ts.close();
});

test("an old database counts logs on demand, including writes between count transactions", async (t) => {
  const db = await made("lazy-cache.db");
  t.after(() => db.close());
  const put = (station, body) => db.run("INSERT OR REPLACE INTO entry(station,thread,n,json) VALUES (?,1,1,?)", [station, JSON.stringify(body)]);
  const usage = () => pion.call(db, "l5real.cache", { what: "usage" });
  for (const [name] of db.all("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'log_bytes_%'")) db.exec(`DROP TRIGGER ${name}`);
  db.exec("DROP TABLE log_bytes; DROP TABLE log_bytes_done");
  put("w/a", "first");
  put("w/b", "second");
  const opening = await pion.open(db);
  assert.deepEqual(opening.filter((s) => /sum\(length\(json\)\)/i.test(s)), []);
  assert.deepEqual(db.all("SELECT * FROM log_bytes"), []);
  const exec = db.exec;
  let changed = false;
  db.exec = (stmt) => {
    exec(stmt);
    if (!changed && stmt === "COMMIT" && db.all("SELECT 1 FROM log_bytes_done WHERE tbl='entry' AND station='w/a'").length) {
      changed = true;
      put("w/a", "counted station changed");
      db.run("DELETE FROM entry WHERE station='w/b'");
      put("w/c", "new station");
    }
  };
  const expected = () => db.all("SELECT station,sum(length(json)) FROM entry GROUP BY station ORDER BY station");
  const actual = (chats) => chats.map((c) => [c.station, c.bytes]).sort();
  assert.deepEqual(actual(await usage()), expected());
  assert.equal(changed, true);
  assert.deepEqual(db.all("SELECT station,bytes FROM log_bytes WHERE tbl='entry' ORDER BY station"), expected());
  db.exec = exec;
  await pion.open(db);
  pion.ran = [];
  assert.deepEqual(actual(await usage()), expected());
  assert.deepEqual(pion.ran.filter((s) => /\bFROM (entry|transcript)\b/i.test(s)), []);
});

test("cache usage falls back to rows when a count write or its commit fails", async (t) => {
  for (const fault of ["insert", "commit"]) {
    const db = await made(`full-count-${fault}.db`);
    t.after(() => db.close());
    db.run("INSERT INTO entry(station,thread,n,json) VALUES ('w/a',7,1,'{}')");
    db.exec("DELETE FROM log_bytes_done; DELETE FROM log_bytes");
    const method = fault === "insert" ? "run" : "exec";
    const original = db[method];
    let failures = 0;
    db[method] = (stmt, ...args) => {
      if (fault === "insert" ? /^INSERT INTO log_bytes\b/.test(stmt) : stmt === "COMMIT") {
        failures++;
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      return original(stmt, ...args);
    };
    const chats = await pion.call(db, "l5real.cache", { what: "usage" });
    assert.deepEqual(chats.map((c) => [c.station, c.thread, c.bytes]), [["w/a", 7, 2]]);
    assert.equal(failures, 1);
    assert.equal(db.raw.isTransaction, false);
    assert.deepEqual(db.all("SELECT * FROM log_bytes_done"), []);
    assert.deepEqual(db.all("SELECT * FROM log_bytes"), []);
    db[method] = original;
    assert.deepEqual(await pion.call(db, "l5real.cache", { what: "usage" }), chats);
    assert.deepEqual(db.all("SELECT bytes FROM log_bytes WHERE tbl='entry'"), [[2]]);
  }
});

test("upgrade reads old Markdown in unopened historical entries and transcripts over multiple pages", async () => {
  const sql = await made("md-upgrade.db");
  ensureMdKept(sql);
  const texts = ["**older**", "**recent**", "**thought**"];
  for (let n = 1; n <= 52; n++) {
    const text = n === 1 ? texts[0] : n === 52 ? texts[1] : "not kept " + n;
    sql.run("INSERT INTO entry VALUES ('ws/st',7,?,?)", [n, JSON.stringify({ kind: "message", text })]);
  }
  sql.run("INSERT INTO transcript VALUES ('ws/st','session',1,?)", [JSON.stringify({ kind: "thought", text: texts[2] })]);
  const keys = [];
  for (const [i, text] of texts.entries()) {
    const key = await pion.call(sql, "store.mdKey", { text });
    keys.push(key);
    const old = key.replace(/^\d+\./, [1, 4, Number(key.split(".")[0]) - 1][i] + ".");
    sql.run("INSERT INTO md_kept VALUES ('ws/st', ?, ?, 2, 1, '[]')", [old, i === 2 ? "s:session" : "t:7"]);
  }
  await pion.call(sql, "l5real.room", { what: "mdUpgrade" });
  assert.equal(sql.all("SELECT count(*) FROM md_kept")[0][0], 3);
  for (const [i, key] of keys.entries()) {
    const [[tree]] = sql.all("SELECT json FROM md_kept WHERE key=?", [key]);
    assert.deepEqual(JSON.parse(tree), await pion.call(sql, "md.ast", { text: texts[i] }));
  }
  assert.ok(pion.ran.filter(q => q.startsWith("SELECT n, json FROM entry") && q.includes("LIMIT 50")).length >= 2);
  pion.ran = [];
  await pion.call(sql, "l5real.room", { what: "mdUpgrade" });
  assert.ok(!pion.ran.some(q => q.includes("SELECT station, of FROM md_kept")), "completed reading survives restart");
  sql.close();
});

test("giveBackRoomStep stops without checkpoint when no page is returned", async () => {
  const sql = await made("no-pages-returned.db");
  sql.exec("PRAGMA auto_vacuum=INCREMENTAL; VACUUM; CREATE TABLE pad (x); INSERT INTO pad VALUES (zeroblob(32768)); DROP TABLE pad");
  assert.ok(sql.all("PRAGMA freelist_count")[0][0] > 0);
  const exec = sql.exec;
  sql.exec = q => { if (!q.startsWith("PRAGMA incremental_vacuum")) exec(q); };
  pion.ran = [];
  assert.equal(await pion.call(sql, "l5real.jobsKept", { what: "giveBack", pages: 256 }), false);
  assert.equal(pion.ran.filter(q => q === "PRAGMA incremental_vacuum(256)").length, 1);
  assert.ok(!pion.ran.some(q => q.includes("wal_checkpoint")));
  sql.close();
});

test("legacy FTS storage is reclaimed on open and message edits survive backfill and truncation", async () => {
  const sql = await made("said-index.db");
  const put = (n, body) => sql.run("INSERT INTO entry (station,thread,n,json) VALUES ('w/a',7,?,?)", [n, JSON.stringify(body)]);
  const words = () => sql.all("SELECT seq,text,at FROM said ORDER BY seq");
  put(2, { kind: "edit", target: 1, text: "edited" });
  put(1, { kind: "message", text: "original", at: 123 });
  assert.deepEqual(words(), [[1, "edited", 123]]);
  sql.exec("DROP TRIGGER said_put; DROP TRIGGER said_drop; DROP TABLE said");
  await pion.open(sql);
  assert.deepEqual(words(), [[1, "edited", 123]]);
  sql.exec("DELETE FROM entry WHERE n > 1");
  assert.deepEqual(words(), [[1, "original", 123]]);
  sql.exec("CREATE VIRTUAL TABLE said_index USING fts5(text,content='said',content_rowid='id',tokenize='trigram'); CREATE TRIGGER said_index_put AFTER INSERT ON said BEGIN INSERT INTO said_index(rowid,text) VALUES(new.id,new.text); END");
  for (let i = 0; i < 30; i++) put(i + 2, { kind: "message", text: "heavy words ".repeat(128), at: i });
  sql.exec("INSERT INTO log_use(kind,station,id,evicted) VALUES ('entry','w/a','7',1),('transcript','w/a','s',1)");
  const used = () => sql.all("SELECT page_count-freelist_count FROM pragma_page_count, pragma_freelist_count")[0][0];
  const before = used();
  await pion.open(sql);
  await pion.call(sql, "l5real.room", { what: "openEvicted" });
  assert.deepEqual(sql.all("SELECT name FROM sqlite_master WHERE name LIKE 'said_index%'"), []);
  assert.ok(used() < before);
  assert.deepEqual(sql.all("SELECT kind,evicted FROM log_use ORDER BY kind"), [["entry", 0], ["transcript", 1]]);
  assert.deepEqual(words()[0], [1, "original", 123]);
  sql.close();
});

test("repeated db_used reads reuse the measurement until a write, then reuse the page size", async () => {
  const sql = await made("cached-size.db");
  const row = JSON.stringify({ text: "words".repeat(8192) });
  for (let i = 0; i < 50; i++) sql.run("INSERT INTO transcript VALUES ('w/a','s',?,?)", [i, row]);
  pion.ran = [];
  const sizes = await pion.call(sql, "l5real.room", { what: "used", station: "w/a", session: "s" });
  assert.equal(sizes.length, 52);
  assert.ok(sizes.slice(0, 51).every(n => n === sizes[0] && n > 0));
  assert.ok(sizes[51] < sizes[0]);
  assert.deepEqual(pion.ran.filter(q => q.startsWith("PRAGMA ")), ["PRAGMA page_size", "PRAGMA page_count", "PRAGMA freelist_count", "PRAGMA page_count", "PRAGMA freelist_count"]);
  sql.close();
});

test("overview writes tell exactly the projections that changed and retain unchanged profile pages", async () => {
  const db = await made("part-all-columns.db");
  try {
    const old = { profiles: [{ id: "p", name: "Old" }], updates: [{ id: "station", latest: "1" }] };
    const changes = {
      part: { slackUsers: ["U"] }, row: { viewer: { name: "Lin" } }, chat: { context: { afreshAbove: 0.3 } },
      formerly: { copies: { formerly: ["w/old"] } }, profiles: { profiles: [{ id: "p", name: "New" }] },
      profiled: { mesh: { name: "Desk" } }, software: { updates: [{ id: "station", latest: "2" }] },
      connects: { slackApps: [{ appId: "A" }] }, settings: { archiving: { days: 120 } },
      origin: { mesh: { name: "Desk", origin: "https://example.com" } },
    };
    const cols = PART_COLUMNS.map(([name]) => name);
    assert.deepEqual(Object.keys(changes).sort(), [...cols].sort());
    const profile = new Set(PROFILE_PART_COLUMNS.map(([c]) => c));
    const chatListPart = values => {
      const { connects, ...chatList } = JSON.parse(values[cols.indexOf("part")]);
      return chatList;
    };
    const projection = suffix => db.all("SELECT " + cols.map(c => (profile.has(c) ? "p." : "h.") + c + suffix).join(",") +
      " FROM station_part h JOIN station_part_profiles p USING(address) WHERE h.address='w/s'")[0];
    const send = async doc => {
      const reply = await pion.call(db, "l5real.sseApply", { station: "w/s", workspace: "w", batches: ["event: overview\ndata: " + JSON.stringify(doc) + "\n\n"] });
      assert.equal(reply.results[0].ok, true, JSON.stringify(reply));
      return reply.overviewChanged.sort();
    };
    const expectProjection = () => db.all("SELECT " + PART_COLUMNS.map(([, of]) => of("st.json")).join(",") +
      " FROM station st WHERE address='w/s' AND kind='overview'")[0];
    const tsWrites = [];
    ensureOverviewParts({ ...db, exec: q => { tsWrites.push(q); db.exec(q); } });
    assert.deepEqual(tsWrites, []);
    await send(old);
    db.exec("CREATE TEMP TABLE writes (part TEXT); CREATE TEMP TRIGGER hot AFTER UPDATE ON station_part BEGIN INSERT INTO writes VALUES ('hot'); END; CREATE TEMP TRIGGER cold AFTER UPDATE ON station_part_profiles BEGIN INSERT INTO writes VALUES ('cold'); END");
    let doc = old;
    for (const [column, patch] of Object.entries(changes)) {
      const before = projection("");
      const revisions = projection("_rev");
      doc = { ...doc, ...patch };
      db.exec("DELETE FROM writes");
      const told = await send(doc);
      const after = projection("");
      assert.deepEqual(after, expectProjection(), column);
      const changed = cols.filter((_, i) => before[i] !== after[i]);
      assert.ok(changed.includes(column), column);
      const expected = [...changed, "fit", "chatsPartKnown"];
      if (!isDeepStrictEqual(chatListPart(before), chatListPart(after))) expected.push("chatsPart");
      assert.deepEqual(told, expected.sort(), column);
      assert.deepEqual(projection("_rev"), revisions.map((n, i) => n + Number(before[i] !== after[i])), column);
      assert.deepEqual(db.all("SELECT part FROM writes ORDER BY part").flat(),
        [...new Set(changed.map(c => profile.has(c) ? "cold" : "hot"))].sort(), column);
    }
    assert.deepEqual(await send(doc), []);
    assert.deepEqual(await send({...doc, name:"Renamed desk", icon:"laptop"}),["chatsPartKnown", "fit"]);
    db.exec("DROP TRIGGER station_part_set; CREATE TRIGGER station_part_set AFTER UPDATE ON station BEGIN UPDATE station_part SET part_rev=NULL WHERE address=new.address; END");
    db.run("UPDATE station SET json=? WHERE address='w/s'", [JSON.stringify({ ...doc, counts: { running: 11 } })]);
    assert.notDeepEqual(projection(""), expectProjection());
    await pion.open(db);
    assert.deepEqual(projection(""), expectProjection());
    assert.ok(projection("_rev").every(n => Number.isSafeInteger(n)));
  } finally { db.close(); }
});

test("MdAhead prepares a reply again after the account's LRU evicts it from disk and memory", async () => {
  const db = await made("md-evicted.db");
  try {
    ensureMdKept(db);
    const text = "A **cached** reply.";
    const key = await pion.call(db, "store.mdKey", { text });
    const put = (station, thread, text) => db.run("INSERT INTO entry VALUES (?,?,1,?)",
      [station, thread, JSON.stringify({ n: 1, kind: "message", authorKind: "agent", text })]);
    put("w/a", 7, text);
    put("w/b", 8, "Another **reply**");
    db.run("INSERT INTO md_kept VALUES ('w/a',?,'t:7',2,-2,'[]')", [key]);
    const limit = 32 * 1024 * 1024;
    db.run("INSERT INTO md_kept VALUES ('w/b','padding','t:10',?,-1,printf('%*s',?,' '))", [limit - 2, limit - 2]);
    assert.deepEqual(await pion.call(db, "l5real.room", { what: "mdEviction", text }), [false, true, true]);
    const [[tree]] = db.all("SELECT json FROM md_kept WHERE station='w/a' AND key=?", [key]);
    assert.deepEqual(JSON.parse(tree), await pion.call(db, "md.ast", { text }));
  } finally { db.close(); }
});

test("a waiting chat is told once when its last block is ready, including shared blocks and separate stations", async () => {
  const db = await made("md-waiters.db");
  try {
    ensureMdKept(db);
    const reads = Array.from({ length: 18 }, (_, i) => ({ station: "w/a", thread: 1, text: "reply **" + i + "**" }));
    reads.push(reads[0], { ...reads[17], thread: 2 }, { ...reads[17], station: "w/b" });
    for (const { station, thread, text } of reads) {
      const old = (await pion.call(db, "store.mdKey", { text })).replace(/^\d+\./, "1.");
      db.run("INSERT OR IGNORE INTO md_kept VALUES (?,?,?,2,-1,'[]')", [station, old, "t:" + thread]);
    }
    const frames = await pion.call(db, "l5real.room", { what: "mdWaiters", reads });
    assert.deepEqual(frames.slice(0, -1), [[], []]);
    assert.deepEqual(frames.at(-1).sort(), ["w/a:1", "w/a:2", "w/b:1"]);
    assert.equal(db.all("SELECT COUNT(*) FROM md_kept WHERE key LIKE '1.%'")[0][0], 0);
  } finally { db.close(); }
});

test("entry page numbers reuse their tail across arrivals, older reads and a cut below the window", async () => {
  const sql = await made("log-window.db");
  try {
    const seq = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
    const put = (lo, hi) => ({ op: "put", last: hi, entries: seq(lo, hi).map(n => ({ thread: 7, n })) });
    const read = (from, to, tail = true) => ({ op: "read", from, to, tail });
    const rowsRead = [];
    const observed = { ...sql, all(query, args) {
      const rows = sql.all(query, args);
      if (query.startsWith("SELECT n FROM entry")) rowsRead.push(rows.length);
      return rows;
    }};
    const ops = [put(1, 300), read(251, 300), put(301, 301), read(252, 301), read(201, 301),
      read(101, 150, false), read(201, 301), { op: "cut", to: 100 }, put(101, 120),
      read(71, 120), put(121, 121), read(72, 121), read(0, 121)];
    const got = await pion.call(observed, "l5real.room", { what: "logWindow", ops });
    assert.deepEqual(got, ops.filter(op => op.op === "read").map(({ from, to }) => seq(Math.max(1, from), to)));
    assert.deepEqual(rowsRead, [50, 50, 50, 50, 70]);
  } finally { sql.close(); }
});

test("cold topics reuse every kept declaration and an older writer invalidates only its owners", async () => {
  const db = await made("cold-kept.db");
  const cells = new Set();
  const traced = { ...db, all(q, params) {
    const rows = db.all(q, params);
    for (const r of rows) for (const v of r) if (typeof v === "string") cells.add(v);
    return rows;
  } };
  const read = (topic, lang = "en") => pion.call(traced, "l5real.kept", { topic, lang });
  const topics = { chat_row: "chats", station_fit: "stations", profile_row: "profiles" };
  const count = d => Number(db.all("SELECT count(*) FROM " + d.table)[0][0]);
  try {
    assert.deepEqual(Object.keys(topics).sort(), KEPT_ALL.map(d => d.table).sort());
    putChat(db, "7", { id: "7", thread: 7, title: "Kept chat", unused: "raw chat only" });
    const doc = { id: "st", name: "Station", online: true, profiles: [{ id: "p", name: "Kept profile", email: "lin@example.com" }], extra: "raw overview only" };
    db.run("INSERT INTO station(address,kind,json) VALUES ('ws/st','overview',?)", [JSON.stringify(doc)]);
    for (const d of KEPT_ALL) {
      const first = await read(topics[d.table]);
      assert.ok(JSON.stringify(first).includes({chat_row: "Kept chat", station_fit: "Station", profile_row: "Kept profile"}[d.table]), JSON.stringify(first));
      assert.equal(count(d), 1, d.table);
      const source = db.all("SELECT " + (d.source.by ?? "json") + " FROM " + d.source.table)[0][0];
      cells.clear();
      assert.deepEqual(await read(topics[d.table]), first, d.table);
      assert.ok(!cells.has(source), d.name + " returned its original record from SQLite");
    }
    const currentKey = db.all("SELECT key FROM chat_row")[0][0];
    const oldKey = currentKey.replace(/^pion\/\d+\//, "pion/1/");
    assert.notEqual(oldKey, currentKey);
    db.run("UPDATE chat_row SET key=?, sent='{}'", [oldKey]);
    await pion.open(db);
    assert.ok(JSON.stringify(await read("chats")).includes("Kept chat"));
    assert.deepEqual(db.all("SELECT key FROM chat_row"), [[currentKey]], "an old projection is rebuilt in the current format");
    const event = async (name, data) => {
      const reply = await pion.call(db,"l5real.sseApply",{ station:"ws/st", workspace:"ws",openAccount:true,batches:[`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`] });
      assert.ok(reply.results[0].ok,JSON.stringify(reply));
    };
    const updated = {...doc, profiles:[{...doc.profiles[0],name:"Updated profile"}]};
    await event("overview",updated);
    await event("chat-shared",{ id:"7",thread:7,title:"Updated chat" });
    assert.ok(db.all("SELECT sent FROM chat_row")[0]?.[0].includes("Updated chat"));
    assert.ok(db.all("SELECT rows FROM profile_row")[0]?.[0].includes("Updated profile"));
    await event("chat-shared",{ id:"other",thread:88,title:"Cold owner" });
    assert.deepEqual(db.all("SELECT id FROM chat_row"),[["7"]]);
    await pion.open(db);
    for (const d of KEPT_ALL) assert.equal(count(d), 1);
    for (const d of KEPT_ALL) {
      const before = KEPT_ALL.map(count);
      db.run("UPDATE meta SET value=? WHERE key=?", [String(d.making + 1), "kept " + d.table]);
      await pion.open(db);
      assert.deepEqual(KEPT_ALL.map(count), KEPT_ALL.map((other,i) => d===other ? 0 : before[i]), d.table);
      await read(topics[d.table]);
    }
    db.run("INSERT INTO chat_row VALUES ('untouched','offscreen','pion/1/en/x',NULL,'{}','{}')");
    db.run("INSERT INTO profile_row(address,key,rows) VALUES ('untouched','pion/1/en/false','[]')");
    db.run("INSERT INTO station_fit VALUES ('untouched','pion/0/old',1)");
    await read("chats","zh");
    for (const d of KEPT_ALL) assert.equal(db.all("SELECT count(*) FROM " + d.table + " WHERE " + d.owner[0] + "='untouched'")[0][0],0,d.name);
    await read("profiles","zh");
    await read("stations","zh");
    db.run("UPDATE chat SET json=json_set(json,'$.title','Renamed chat')");
    assert.equal(count(KEPT_ALL.find(d => d.table === "chat_row")), 0);
    assert.ok(JSON.stringify(await read("chats","zh")).includes("Renamed chat"));
    db.run("UPDATE station SET json=json_set(json,'$.profiles[0].name','Renamed profile')");
    assert.equal(db.all("SELECT count(*) FROM station_fit")[0][0],0);
    assert.equal(db.all("SELECT count(*) FROM profile_row")[0][0],0);
    assert.ok(JSON.stringify(await read("profiles","zh")).includes("Renamed profile"));
  } finally { db.close(); }
});

test("each declared chat read sends exactly its changed answers after a station commit", async () => {
  const db = await made("declared.db");
  try { await checkDeclaredReads(db, pion); } finally { db.close(); }
});

test("a full disk rolls back the station burst, reports its trouble and keeps the local message", async () => {
  const db = await made("full-burst.db");
  try {
    const { exec, run } = db;
    let writing = false;
    let refused = false;
    let afterRollback;
    db.run = (sql, params) => {
      if (/\bINTO chat\s*\(/i.test(sql)) writing = true;
      return run(sql, params);
    };
    db.exec = sql => {
      if (!refused && writing && sql === "COMMIT") {
        refused = true;
        throw new Error("SQLITE_FULL: database or disk is full");
      }
      exec(sql);
      if (sql === "ROLLBACK" && refused) afterRollback = db.all("SELECT id FROM chat");
    };
    const [first, failed, recovered] = await pion.call(db, "l5real.fullStationBurst", {});
    assert.equal(refused, true);
    assert.deepEqual(afterRollback, []);
    assert.equal(failed.items.filter(x => x.state === "trouble").length, 1);
    assert.deepEqual(recovered, first);
    assert.deepEqual(db.all("SELECT id FROM chat"), [["new-row"]]);
    assert.match(db.all("SELECT json FROM outbox WHERE station='ws/st' AND thread=7")[0][0], /queued here/);
  } finally { db.close(); }
});

test("SQLite rolling back a derived cache write aborts the whole station batch", async () => {
  const db = await made("derived-full.db");
  try {
    db.exec("CREATE INDEX allocate_fit ON station_fit(zeroblob(4194304))");
    const pages = db.all("PRAGMA page_count")[0][0];
    db.exec("PRAGMA max_page_count=" + (pages + 16));
    const run = db.run;
    let autoRollback = false;
    const writesAfterFull = [];
    let inFailedBatch = false;
    db.run = (sql, params) => {
      if (inFailedBatch) writesAfterFull.push(sql);
      try { return run(sql, params); }
      catch (error) {
        assert.equal(error.errcode, 13);
        assert.match(sql, /INTO station_fit/i);
        autoRollback = !db.raw.isTransaction;
        inFailedBatch = true;
        db.exec("PRAGMA max_page_count=1073741823");
        db.exec("DROP INDEX allocate_fit");
        throw error;
      }
    };
    const exec = db.exec;
    db.exec = sql => {
      if (sql === "ROLLBACK" && inFailedBatch) inFailedBatch = false;
      exec(sql);
    };
    const [first, failed, recovered] = await pion.call(db, "l5real.fullStationBurst", {});
    assert.equal(autoRollback, true);
    assert.deepEqual(writesAfterFull, []);
    assert.equal(failed.items.filter(x => x.state === "trouble").length, 1);
    assert.deepEqual(recovered, first);
    assert.deepEqual(db.all("SELECT id FROM chat"), [["new-row"]]);
  } finally { db.close(); }
});

test("DriveKept part_bytes backfills and tracks replacements, moves, and removals on SQLite", () => {
  const sync = path.join(repoRoot, "pion/client-core/packages/sync/src");
  const kept = fs.readFileSync(path.join(sync, "drive_kept.pion"), "utf8");
  const counts = fs.readFileSync(path.join(sync, "drive_kept_counts.pion"), "utf8");
  const sqlConstant = (src, name) => {
    const match = src.match(new RegExp('^let ' + name + ' : String = "([^"]+)"$', "m"));
    assert.ok(match, name);
    return match[1];
  };
  const triggers = [...counts.matchAll(/^[ \t]+#\|CREATE TRIGGER[^\n]+\n(?:[ \t]+#\|[^\n]+\n)+/gm)]
    .map(([block]) => block.replace(/^[ \t]+#\|/gm, ""));
  assert.equal(triggers.length, 4);

  const db = nodeSql(":memory:");
  try {
    db.exec(sqlConstant(kept, "KEPT_DDL"));
    db.exec("INSERT INTO part VALUES ('a', 0, 13, 'first'), ('b', 0, 3, 'other')");
    db.exec("BEGIN IMMEDIATE");
    db.exec(sqlConstant(counts, "KEPT_COUNT_TABLE"));
    for (const ddl of triggers) db.exec(ddl);
    db.exec(sqlConstant(counts, "KEPT_COUNT_REFILL"));
    db.exec("COMMIT");

    const expect = (rows) => assert.deepEqual(db.all("SELECT id, bytes FROM part_bytes ORDER BY id"), rows);
    expect([["a", 13], ["b", 3]]);
    db.exec("INSERT INTO part VALUES ('a', 13, 7, 'next')");
    expect([["a", 20], ["b", 3]]);
    db.exec("INSERT OR REPLACE INTO part VALUES ('a', 13, 7, 'replacement')");
    expect([["a", 20], ["b", 3]]);
    db.exec("UPDATE part SET id = 'c' WHERE id = 'a'");
    expect([["b", 3], ["c", 20]]);
    db.exec("DELETE FROM part WHERE id = 'c' AND at = 0");
    expect([["b", 3], ["c", 7]]);
    db.exec("DELETE FROM part");
    expect([]);
  } finally {
    db.close();
  }
});

test("copies settings bypass the real SQLite changing table while the call waits", async () => {
  const db = nodeSql(":memory:");
  try {
    await pion.open(db);
    const workspace = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const station = workspace + "/st1";
    const call = {
      id: 1,
      call: "copies.setSettings",
      params: { station, s3: [{ id: "example", secretAccessKey: "test-secret" }] },
    };
    const actual = await pion.call(db, "l5real.pendingCopiesSettings", { workspace, station, call });
    assert.deepEqual(actual, { waiting: true, changing: 0, requests: ["PUT /copies/settings"], replied: true });
    assert.deepEqual(db.all("SELECT count(*) FROM changing"), [[0]]);
  } finally {
    db.close();
  }
});

test("local search limits only listed messages in scope and ranks title matches above preview matches on SQLite", async () => {
  const sql = nodeSql(path.join(dir, "listed-search.db"));
  try {
    await pion.call(sql, "l5real.initPionDb", {});
    const put = (station, id, archived, thread, active, doc) =>
      sql.run("INSERT INTO chat (station,id,archived,ord,thread,last_active,json) VALUES (?,?,?,0,?,?,?)", [station, id, archived, thread, active, JSON.stringify(doc)]);
    const message = (station, thread, at, text) =>
      sql.run("INSERT INTO said (station,thread,seq,n,at,text) VALUES (?,?,1,1,?,?)", [station, thread, at, text]);
    put("ws/maple", "title", 0, 10, 10, { title: "Admin local CLI" });
    put("ws/maple", "preview", 0, 11, 1000, { title: "Admin notes", last: { text: "Try the CLI" } });
    put("ws/maple", "archived", 1, 12, 2000, { title: "Archived chat" });
    put("ws/maple", "excluded", 0, 13, 3000, { title: "Admin CLI newest", session: "excluded-session" });
    message("ws/maple", 10, 100, "admin uses the cli");
    message("ws/maple", 12, 200, "admin archived cli");
    message("ws/maple", 13, 300, "admin excluded cli");
    for (let i = 20; i < 32; i++) {
      put("other/elm", `other-${i}`, 0, i, i, { title: "Admin CLI other workspace" });
      message("other/elm", i, 400 + i, "admin elsewhere cli");
    }
    const found = await pion.call(sql, "l5real.listedSearch", {
      station: "ws/maple", query: "admin cli", exclude: "excluded-session",
    });
    assert.deepEqual(found.items.map((item) => item.id), ["title", "preview"]);
    assert.deepEqual(found.messages.map((hit) => [hit.thread, hit.chat.title, hit.text]), [[10, "Admin local CLI", "admin uses the cli"]]);
    assert.equal(found.messagesMore, false);
    for (let i = 0; i < 130; i++) {
      put("ws/maple", `0-unrelated-${i}`, 0, 100 + i, 5000, { title: "Unrelated chat" });
    }
    put("ws/maple", "accented", 0, 14, 100, { title: "Équipe" });
    const accented = await pion.call(sql, "l5real.listedSearch", { station: "ws/maple", query: "équipe" });
    assert.deepEqual(accented.items.map((item) => item.id), ["accented"]);
  } finally {
    sql.close();
  }
});

test("shareIn matches separate words and Unicode case on SQLite, including a kept chat beyond the limit", async () => {
  const sql = nodeSql(path.join(dir, "share-in-search.db"));
  const workspace = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const station = `${workspace}/maple`;
  const source = "https://example.org/shared";
  const call = (request) => pion.call(sql, "l5real.shareIn", { workspace, station, request });
  const find = async (query) => {
    const response = await call({ id: 1, subscribe: { topic: "shareIn", scope: workspace, source, query } });
    assert.ok(response.value, JSON.stringify(response));
    assert.equal(response.value.loading, false);
    return response.value;
  };
  try {
    await pion.call(sql, "l5real.initPionDb", {});
    sql.run("INSERT INTO workspace (id,json,confirmed) VALUES (?,?,1)", [
      workspace, JSON.stringify({ id: workspace, role: "member", stations: [{ id: "maple", name: "Maple" }] }),
    ]);
    const put = (id, lastActive, title) => sql.run(
      "INSERT INTO chat (station,id,archived,ord,last_active,json) VALUES (?,?,0,0,?,?)",
      [station, id, lastActive, JSON.stringify({ title })],
    );
    seedRows(sql, () => {
      put("older", 1, "Équipe Project unique Notes");
      for (let i = 2; i <= 501; i++) put(`newer-${i}`, i, "Project team Notes");
    });
    assert.equal((await find("Project Notes")).items[0]?.id, "newer-501");
    assert.deepEqual((await find("équipe")).items.map(({ id }) => id), ["older"]);
    const opened = await call({ id: 2, call: "shareIn.open", params: { scope: workspace, source, station, id: "older" } });
    assert.equal(opened.ok?.key, `${station}:older`, JSON.stringify(opened));
    for (const query of ["Project Notes", "équipe"]) {
      const result = await find(query);
      assert.equal(result.kept?.id, "older", query);
      assert.equal(result.items[0]?.id, "older", query);
      assert.equal(result.items.filter(({ id }) => id === "older").length, 1, query);
    }
    const different = await find("nomatch");
    assert.equal(different.kept?.id, "older");
    assert.deepEqual(different.items, []);
  } finally {
    sql.close();
  }
});

test("pruning after a delayed link preview reinsert keeps its latest value and thirty station rows on SQLite", async () => {
  const sql = nodeSql(path.join(dir, "link-preview-room.db"));
  try {
    await pion.call(sql, "l5real.initPionDb", {});
    const prefix = "memory\nlinkPreview\n";
    const put = (station, key, confirmed, title) => sql.run(
      "INSERT INTO station (address,kind,json,confirmed) VALUES (?,?,?,?) ON CONFLICT(address,kind) DO UPDATE SET json=excluded.json,confirmed=excluded.confirmed",
      [station, key, JSON.stringify({ title }), confirmed],
    );
    for (let i = 0; i <= 30; i++) put("ws/maple", prefix + i, i, `preview ${i}`);
    put("ws/maple", "memory\nhost", 0, "host");
    put("other/elm", prefix + "0", 0, "unrelated");
    await pion.call(sql, "l5real.pruneLinkPreviews", { station: "ws/maple" });
    assert.deepEqual(sql.all("SELECT json FROM station WHERE address=? AND kind=?", ["ws/maple", prefix + "0"]), []);
    put("ws/maple", prefix + "0", 60000, "updated");
    await pion.call(sql, "l5real.pruneLinkPreviews", { station: "ws/maple" });
    assert.deepEqual(sql.all("SELECT count(*) FROM station WHERE address=? AND kind LIKE ?", ["ws/maple", prefix + "%"]).map((row) => row.map(num)), [[30]]);
    assert.deepEqual(sql.all("SELECT address,kind,json FROM station WHERE kind IN (?,?,?) ORDER BY address,kind", [prefix + "0", prefix + "1", "memory\nhost"]), [
      ["other/elm", prefix + "0", '{"title":"unrelated"}'],
      ["ws/maple", "memory\nhost", '{"title":"host"}'],
      ["ws/maple", prefix + "0", '{"title":"updated"}'],
    ]);
  } finally {
    sql.close();
  }
});

test("listed message search breaks equal-(at, seq) ties identically across ASCII fast path, Unicode cursor path, and both cores", async () => {
  const { LogsStore } = await import("../../../client/core-ts/src/db/logs.ts");
  const { NodeSql } = await import("../../../client/core-ts/src/hosts/node-sql.ts");
  for (const at of [null, 100]) {
    // 1. Single-station reverse thread insertion: thread 9 inserted before thread 2
    const sql1 = nodeSql(path.join(dir, `search-tie-single-${at ?? "null"}.db`));
    try {
      await pion.call(sql1, "l5real.initPionDb", {});
      const store = new LogsStore({ sql: new NodeSql(sql1.raw) }, {});
      store.openSaid(true);
      const st = "ws/maple";
      for (const thread of [9, 2]) {
        sql1.run("INSERT INTO chat(station,id,archived,ord,thread,last_active,json) VALUES (?,?,0,0,?,100,?)", [st, `c${thread}`, thread, JSON.stringify({ title: `Chat ${thread}` })]);
        sql1.run("INSERT INTO said(station,thread,seq,n,at,text) VALUES (?,?,1,1,?,?)", [st, thread, at, "CAFÉ"]);
      }
      for (const query of ["caf", "café"]) {
        const ts = store.findSaid([st], [query], 1);
        const p = await pion.call(sql1, "l5real.listedSearch", { station: st, query });
        assert.equal(ts[0]?.thread, 9, `TS single-station tie (${at}, ${query})`);
        assert.equal(p.messages[0]?.thread, 9, `Pion single-station tie (${at}, ${query})`);
        assert.equal(p.messagesMore, true, `Pion messagesMore (${at}, ${query})`);
      }
    } finally {
      sql1.close();
    }
    // 2. Multi-station equal ties: ws/maple inserted before ws/ash -> station ASC picks ws/ash first on both cores & paths
    const sql2 = nodeSql(path.join(dir, `search-tie-multi-${at ?? "null"}.db`));
    try {
      await pion.call(sql2, "l5real.initPionDb", {});
      const store = new LogsStore({ sql: new NodeSql(sql2.raw) }, {});
      store.openSaid(true);
      for (const st of ["ws/maple", "ws/ash"]) {
        sql2.run("INSERT INTO chat(station,id,archived,ord,thread,last_active,json) VALUES (?,?,0,0,1,100,?)", [st, `c-${st}`, JSON.stringify({ title: st })]);
        sql2.run("INSERT INTO said(station,thread,seq,n,at,text) VALUES (?,1,1,1,?,?)", [st, at, "CAFÉ"]);
      }
      for (const query of ["caf", "café"]) {
        const ts = store.findSaid(["ws/maple", "ws/ash"], [query], 1);
        const p = await pion.call(sql2, "l5real.listedSearch", { stations: ["ws/maple", "ws/ash"], query });
        assert.equal(ts[0]?.station, "ws/ash", `TS multi-station tie (${at}, ${query})`);
        assert.equal(p.messages[0]?.station, "ws/ash", `Pion multi-station tie (${at}, ${query})`);
        assert.equal(p.messagesMore, true, `Pion multi-station messagesMore (${at}, ${query})`);
      }
    } finally {
      sql2.close();
    }
  }
  // 3. 64-bit said.id (> 2^31 - 1) equal-key tie pagination does not truncate cursor id or duplicate the first hit
  const sql64 = nodeSql(path.join(dir, "search-tie-id64.db"));
  try {
    await pion.call(sql64, "l5real.initPionDb", {});
    const st = "ws/maple";
    const baseId = 2_147_483_648;
    for (let i = 0; i < 17; i++) {
      const th = i + 1;
      sql64.run("INSERT INTO chat(station,id,archived,ord,thread,last_active,json) VALUES (?,?,0,0,?,100,?)", [st, `c${th}`, th, JSON.stringify({ title: `Chat ${th}` })]);
      sql64.run("INSERT INTO said(id,station,thread,seq,n,at,text) VALUES (?,?,?,?,1,100,?)", [baseId + i, st, th, 1, i === 0 ? "CAFÉ hit" : "Cafeteria menu du déjeuner"]);
    }
    const p = await pion.call(sql64, "l5real.listedSearch", { station: st, query: "café" });
    assert.equal(p.messages.length, 1);
    assert.equal(p.messages[0]?.thread, 1);
    assert.equal(p.messagesMore, false);
  } finally {
    sql64.close();
  }
});
