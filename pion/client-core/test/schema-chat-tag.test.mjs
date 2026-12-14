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
import { buildUsageRollup, usageRollupKey } from "../../../client/core-ts/src/views/usage-rollup.ts";
import { countRows, listCounts, projectCounts } from "../../../client/core-ts/src/db/chat-counts.ts";
import { CHAT_READS } from "../../../client/core-ts/src/db/chat-reads.ts";
import { CLOSED_JOBS_KEPT, JobsStore } from "../../../client/core-ts/src/db/jobs.ts";
import { CHAT_FIND_FILL, ensureChatFind } from "../../../client/core-ts/src/db/chat-find.ts";
import { CHAT_REMAKE, PART_COLUMNS, PROFILE_PART_COLUMNS, ensureOverviewParts, LOG_NUMBERS, MIGRATIONS, ensureChatColumns, ensureChatLater, remakeChatTagsMarked, ensureLetters, ensureLogNumbers, ensureMdKept, ensureLogBytes, LOG_COUNT_CURSOR, logCountCursorTriggers, ensureSessionDetail, ensureSlackSaid, ensureSlackWho, ensureSyncTag, migrate, slackIdentityFillStep } from "../../../client/core-ts/src/db/schema.ts";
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
      if (op === "sql.begin") {
        if (this.sql.raw.isTransaction) return reply({ err: "refused: in_transaction" });
        this.sql.raw.exec("BEGIN IMMEDIATE");
        return reply({ ok: null });
      }
      if (op === "sql.end") {
        if (this.sql.raw.isTransaction) this.sql.raw.exec(args.commit ? "COMMIT" : "ROLLBACK");
        return reply({ ok: null });
      }
      this.ran.push(args.sql);
      if (op === "sql.exec") return reply({ ok: (this.sql.exec(args.sql), null) });
      if (op === "sql.run") return reply({ ok: this.sql.run(args.sql, args.params ?? []) });
      if (op === "sql.all") return reply({ ok: this.sql.all(args.sql, args.params ?? []) });
      reply({ err: `unsupported ${op}` });
    } catch (e) {
      if (op === "sql.end" && this.sql?.raw?.isTransaction) this.sql.raw.exec("ROLLBACK");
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
  "chat_tag", "chat_tag_window", "chat_tag_unread", "chat_tag_station", "chat_tag_row", "chat_project", "chat_mine", "chat_visible", "chat_group", "chat_unread", "chat_watched", "chat_hidden", "chat_archive", "chat_station_archive", "chat_station_archive_project", "chat_archived_at", "chat_listed", "chat_tag_put", "chat_tag_set", "chat_tag_drop", "chat_made_set",
  "chat_counts", "chat_counts_put", "chat_counts_set", "chat_counts_drop",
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
  assert.match(plan, /SEARCH m USING COVERING INDEX sqlite_autoindex_md_kept_1 \(station=\? AND key=\?\)/, `a lookup by its key, not a scan: ${plan}`);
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

  const opened = await pion.open(sql);
  // (`chat` holding rows: its indexes, `chat_agent` and `chat_tag` made after the first views, marked till then, as
  // schema.ts `ensureChatColumns` leaves them to `later`)
  assert.equal(opened.some((q) => /CREATE INDEX IF NOT EXISTS chat_(listed|group|project)\b/.test(q)), false, "no index of chat made at the open (those of chat_tag, made empty now, are)");
  assert.equal(opened.some((q) => /^\s*INSERT OR (IGNORE|REPLACE) INTO chat_(agent|tag)/.test(q)), false, "chat_agent and chat_tag not made again at the open");
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), [["1"]], "marked in its transaction");
  assert.deepEqual(agents(sql), []);
  const later = await pion.call(sql, "l5real.runDeferredUpgrades", {});
  assert.ok(later.chatSteps > 1, `the indexes and the remake made after: ${later.chatSteps}`);
  assert.deepEqual(sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]), [], "the mark deleted with the remake");
  assert.deepEqual(agents(sql), [["s-a", "c3"], ["s-b", "c3"]], "chat_agent of every agent's text key, once");
  const cols = columns(sql, "chat");
  for (const c of ["state", "watched", "waiting", "made", "hidden", "led", "title", "archived_mark", "archived_at", "project", "origin_thread"]) assert.ok(cols.includes(c), `chat.${c}`);
  assert.equal(cols.filter((c) => c === "hidden").length, 1, "hidden kept, not added twice");
  const rows = sql.all("SELECT id, project, hidden, title, archived_mark, archived_at, made FROM chat ORDER BY id").map((r) => r.map(num));
  assert.deepEqual(rows, [
    ["c1", "Alpha", 1, null, 0, null, 5],
    ["c2", null, 0, null, 0, null, 5],
    ["c3", null, 0, "T", 1, 9, 5],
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
  assert.deepEqual(sql.all("SELECT project, made FROM chat WHERE id = 'c2'").map((r) => r.map(num)), [["R", 5]]);
  sql.close();
});

test("a populated database of an older schema: both cores leave the same to after the first views and end with the same schema", async () => {
  const made = (which) => {
    const sql = nodeSql(path.join(dir, `later-${which}.db`));
    migrate(sql);
    ensureChatColumns(sql, derive);
    putChat(sql, "c1", { tags: ["red"], project: "P", agents: [{ key: "s-1" }] });
    putChat(sql, "c2", { tags: ["blue"], project: "Q" });
    ensureChatColumns(sql, derive);
    // (`chat_group` from before `waiting`, a trigger not either core's, `chat_tag` behind)
    sql.exec(`DROP INDEX chat_visible; DROP INDEX chat_group;
      CREATE INDEX chat_group ON chat (station, archived, project, last_active DESC, mine, hidden, watched, state, running, tone, asks, unread, thread, session, led) WHERE archived = 0 AND coalesce(led, 0) = 0;
      DROP TRIGGER chat_tag_drop;
      CREATE TRIGGER chat_tag_drop AFTER DELETE ON chat BEGIN SELECT 1; END;
      DELETE FROM chat_tag; DELETE FROM chat_agent;`);
    return sql;
  };
  const state = (sql) => ({
    group: sql.all("SELECT name FROM sqlite_master WHERE name = 'chat_group'").length,
    mark: sql.all("SELECT value FROM meta WHERE key = ?", [CHAT_REMAKE]),
    tags: tags(sql),
    agents: agents(sql),
  });
  const ts = made("ts");
  const later = [];
  ensureChatColumns(ts, derive, undefined, later);
  const pn = made("pion");
  await pion.open(pn);
  assert.deepEqual(later, ["chat_group", "chat_visible", CHAT_REMAKE]);
  assert.deepEqual(state(pn), state(ts), "the same left to later");
  assert.deepEqual(state(ts), { group: 1, mark: [["1"]], tags: [], agents: [] });
  for (const name of later) {
    if (name === CHAT_REMAKE) remakeChatTagsMarked(ts);
    else ensureChatLater(ts, name);
  }
  await pion.call(pn, "l5real.runDeferredUpgrades", {});
  assert.deepEqual(state(pn), state(ts), "the same made after");
  for (const [label, db] of [["ts", ts], ["pion", pn]]) {
    const groupDdl = String(db.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_group'")[0]?.[0] ?? "");
    assert.match(groupDdl, /\bwaiting\b/, `${label}: chat_group upgraded with waiting`);
    assert.match(groupDdl, /\bpinned_at\b/, `${label}: chat_group upgraded with pinned_at`);
  }
  assert.deepEqual(madeOf(pn), madeOf(ts), "and the same schema");
  assert.equal(state(ts).tags.length, 2);
  ts.close();
  pn.close();
});

test("zero-gap deferred index upgrade: populated DB keeps old indexes on cold open, avoids chat_ord scan, survives rollback, and swaps atomically", async () => {
  const NAMED_MANY_SQL =
    "SELECT c.station, c.archived, c.id, json_extract(k.value, '$[1]') AS req_id, c.ord, c.title, c.thread, c.archived_mark, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.archived IN (0, 1) AND c.id = json_extract(k.value, '$[1]') UNION ALL SELECT c.station, c.archived, c.id, json_extract(k.value, '$[1]') AS req_id, c.ord, c.title, c.thread, c.archived_mark, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.session = json_extract(k.value, '$[1]')";
  const JOB_MANY_SQL =
    "SELECT c.station, c.archived, c.id, c.id AS req_id, c.ord, c.title, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.archived IN (0, 1) AND c.id = json_extract(k.value, '$[1]') UNION ALL SELECT c.station, c.archived, c.id, c.session AS req_id, c.ord, c.title, c.mine FROM json_each(?1) AS k CROSS JOIN chat AS c WHERE c.station = json_extract(k.value, '$[0]') AND c.session = json_extract(k.value, '$[1]') AND c.id <> c.session";

  const seedLegacy = (which, populate) => {
    const sql = nodeSql(path.join(dir, `zero-gap-${which}.db`));
    migrate(sql);
    ensureChatColumns(sql, derive);
    if (populate) {
      putChat(sql, "c1", { tags: ["red"], project: "P", agents: [{ key: "s-1" }] });
      putChat(sql, "c2", { tags: ["blue"], project: "Q" });
      ensureChatColumns(sql, derive);
    }
    // Plant pre-#12370 chat_session + chat_session_order + outdated chat_listed/chat_group/chat_thread/chat_recent/chat_archive/chat_tag_archive/chat_marks + chat_marked.
    sql.exec(`
      DROP INDEX IF EXISTS chat_session;
      DROP INDEX IF EXISTS chat_session_order;
      DROP INDEX IF EXISTS chat_listed;
      DROP INDEX IF EXISTS chat_group;
      DROP INDEX IF EXISTS chat_thread;
      DROP INDEX IF EXISTS chat_recent;
      DROP INDEX IF EXISTS chat_archive;
      DROP INDEX IF EXISTS chat_tag_archive;
      DROP INDEX IF EXISTS chat_marks;
      DROP INDEX IF EXISTS chat_marked;
      CREATE INDEX chat_session ON chat (station, session, archived, id, title, thread, mine, archived_mark);
      CREATE INDEX chat_session_order ON chat (station, session, archived, ord, id);
      CREATE INDEX chat_listed ON chat (station, archived, state);
      CREATE INDEX chat_group ON chat (station, archived, project, last_active DESC) WHERE archived = 0 AND coalesce(led, 0) = 0;
      CREATE INDEX chat_thread ON chat (station, thread) WHERE thread IS NOT NULL;
      CREATE INDEX chat_recent ON chat (archived, last_active DESC, station, ord, id);
      CREATE INDEX chat_archive ON chat (archived, coalesce(archived_at, 0) DESC, ord, id) WHERE archived = 1;
      CREATE INDEX chat_tag_archive ON chat_tag (station, archived, tag, ord, id) WHERE archived = 1;
      CREATE INDEX chat_marks ON chat (station, archived, id, tone, asks) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);
      CREATE INDEX chat_marked ON chat (station) WHERE archived = 0 AND (tone IS NOT NULL OR asks = 1);
    `);
    return sql;
  };

  const indexNames = (sql) => new Set(sql.all("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => String(r[0])));
  const indexSql = (sql, name) => String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?", [name])[0]?.[0] ?? "");

  // 1. Populated DB: cold open must NOT drop any outdated index or redundant index before maintenance runs.
  const ts = seedLegacy("ts", true);
  const later = [];
  ensureChatColumns(ts, derive, undefined, later);
  const pn = seedLegacy("pion", true);
  await pion.open(pn);

  for (const name of ["chat_recent", "chat_group", "chat_archive", "chat_listed", "chat_marks", "chat_session", "chat_thread", "chat_tag_archive"]) {
    assert.ok(later.includes(name), `TS later must include ${name} (got ${JSON.stringify(later)})`);
  }
  for (const [label, db] of [["ts", ts], ["pion", pn]]) {
    const names = indexNames(db);
    for (const keep of ["chat_session", "chat_session_order", "chat_listed", "chat_group", "chat_thread", "chat_recent", "chat_archive", "chat_tag_archive", "chat_marks", "chat_marked"]) {
      assert.ok(names.has(keep), `${label}: ${keep} must remain on disk during cold open before idle maintenance`);
    }
    // Both sql_chat_named_many and sql_chat_job_many must hit chat_session on the session arm (never chat_ord or SCAN chat).
    for (const [qName, q] of [["named_many", NAMED_MANY_SQL], ["job_many", JOB_MANY_SQL]]) {
      const plan = db.all("EXPLAIN QUERY PLAN " + q, ['[["ws/st","s-1"]]']).map((r) => String(r[3])).join("\n");
      assert.match(plan, /SEARCH c USING (?:COVERING )?INDEX chat_session/, `${label} ${qName}: must use chat_session during deferred window\n${plan}`);
      assert.doesNotMatch(plan, /chat_ord|SCAN c\b|SCAN chat\b/, `${label} ${qName}: must never fall back to chat_ord or SCAN chat\n${plan}`);
    }
  }

  // 2. Rollback protection: if a swap transaction rolls back mid-flight, old chat_session remains intact on disk.
  ts.exec("BEGIN IMMEDIATE");
  ts.exec("DROP INDEX IF EXISTS chat_session");
  ts.exec("ROLLBACK");
  assert.ok(indexNames(ts).has("chat_session"), "TS rollback keeps legacy chat_session intact on disk");

  // 3. Atomic swap via ensureChatLater (TS) and l5real.runDeferredUpgrades (Pion).
  for (const name of later) {
    if (name === CHAT_REMAKE) remakeChatTagsMarked(ts);
    else ensureChatLater(ts, name);
  }
  await pion.call(pn, "l5real.runDeferredUpgrades", {});

  for (const [label, db] of [["ts", ts], ["pion", pn]]) {
    const names = indexNames(db);
    assert.ok(!names.has("chat_session_order"), `${label}: chat_session_order retired after chat_session swap`);
    assert.ok(!names.has("chat_marked"), `${label}: chat_marked retired after chat_marks swap`);
    assert.match(indexSql(db, "chat_session"), /\(station,\s*session,\s*archived,\s*ord,\s*id/, `${label}: chat_session upgraded with ord before id`);
  }
  assert.deepEqual(madeOf(pn), madeOf(ts), "TS and Pion converge to identical schema after deferred swap");

  // 4. Second cold open writes 0 and defers nothing.
  const later2 = [];
  ensureChatColumns(ts, derive, undefined, later2);
  assert.deepEqual(later2, [], "TS second cold open has empty later");
  assert.deepEqual(writes(await pion.open(pn)), [], "Pion second cold open performs 0 writes");

  ts.close();
  pn.close();

  // 5. Empty DB: cold open immediately upgrades all outdated indexes and retires redundant ones with empty later.
  const tsEmpty = seedLegacy("ts-empty", false);
  const laterEmpty = [];
  ensureChatColumns(tsEmpty, derive, undefined, laterEmpty);
  assert.deepEqual(laterEmpty, [], "TS empty DB cold open defers nothing");
  assert.ok(!indexNames(tsEmpty).has("chat_marked"), "TS empty DB drops chat_marked immediately");
  assert.match(indexSql(tsEmpty, "chat_session"), /\(station,\s*session,\s*archived,\s*ord,\s*id/);

  const pnEmpty = seedLegacy("pion-empty", false);
  await pion.open(pnEmpty);
  assert.ok(!indexNames(pnEmpty).has("chat_session_order"), "Pion empty DB drops chat_session_order immediately");
  assert.match(indexSql(pnEmpty, "chat_session"), /\(station,\s*session,\s*archived,\s*ord,\s*id/);
  await pion.call(pnEmpty, "l5real.runDeferredUpgrades", {});
  assert.ok(!indexNames(pnEmpty).has("chat_marked"), "Pion empty DB retires chat_marked when chat_marks upgrades");
  assert.deepEqual(writes(await pion.open(pnEmpty)), [], "Pion empty DB second cold open performs 0 writes");

  tsEmpty.close();
  pnEmpty.close();

  // 6. Legacy chat_unmade predicate is dropped synchronously on first cold open so a second cold open before
  //    chat_unmade is rebuilt does NOT repeatedly reset the chat.derive cursor (`meta['chat_made']`).
  for (const [label, isPion] of [["ts", false], ["pion", true]]) {
    const udb = nodeSql(path.join(dir, `zero-gap-unmade-${label}.db`));
    migrate(udb);
    ensureChatColumns(udb, derive);
    putChat(udb, "c1", { title: "one" });
    putChat(udb, "c2", { title: "two" });
    ensureChatColumns(udb, derive);
    udb.exec(`DROP INDEX IF EXISTS chat_unmade; CREATE INDEX chat_unmade ON chat (made) WHERE made IS NULL OR made != 4;`);
    if (isPion) {
      await pion.open(udb);
    } else {
      ensureChatColumns(udb, derive, undefined, []);
    }
    assert.ok(!indexNames(udb).has("chat_unmade"), `${label}: legacy chat_unmade dropped once on first cold open`);
    // Simulate a mid-derive cursor right after c1 (leaving c1 at made = 4) and reopen before chat_unmade is rebuilt.
    // If the second cold open cleared `chat_made`, derive would re-scan from the start and overwrite c1.made to 5.
    const cursor = '["ws/st",0,"c1"]';
    udb.run("UPDATE chat SET made = 4 WHERE id = 'c1'");
    udb.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('chat_made', ?)", [cursor]);
    if (isPion) {
      await pion.open(udb);
    } else {
      ensureChatColumns(udb, derive, undefined, []);
    }
    const c1Made = Number(udb.all("SELECT made FROM chat WHERE id = 'c1'")[0]?.[0] ?? -1);
    assert.equal(c1Made, 4, `${label}: second cold open must not reset chat_made cursor and re-scan c1`);
    const afterVal = String(udb.all("SELECT value FROM meta WHERE key = 'chat_made'")[0]?.[0] ?? "");
    assert.ok(afterVal === cursor || afterVal === "5", `${label}: second cold open must preserve or advance chat_made cursor (got ${afterVal})`);
    udb.close();
  }
});

// The transcripts' room (`store`'s `transcript_room.pion` against `schema.ts` `ensureLogBytes` and `kept-cache.ts` /
// `logs.ts`): `log_bytes`, `log_bytes_done` and their eight triggers the same whichever core made them (neither makes
// the other's again, so neither lets the other's counts go), each station's logs counted once, the triggers keeping the
// counts as rows come, change and go, the least recently used first, and one let go of alone.
const FIND = ["chat_find", "chat_find_recent", "chat_find_gram", "chat_find_put", "chat_find_set", "chat_find_drop"];
const findOf = (sql) =>
  Object.fromEntries(sql.all(`SELECT name, sql FROM sqlite_master WHERE name IN (${FIND.map(() => "?").join(", ")})`, FIND).map(([n, s]) => [n, spaced(String(s))]));
const marked = (sql) => sql.all("SELECT station, id, key FROM chat_find ORDER BY station, id").map((r) => r.map(num));

test("chat_find, its index and triggers are the same whichever core made them, neither makes the other's again, and any write marks its row", async () => {
  const ts = nodeSql(path.join(dir, "find-ts.db"));
  migrate(ts);
  ensureChatColumns(ts, derive);
  ensureChatFind(ts);
  const tsMade = findOf(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...FIND].sort());
  assert.equal(ts.all("SELECT value FROM meta WHERE key = ?", [CHAT_FIND_FILL])[0]?.[0], "done", "no record there: none to mark");
  const pn = nodeSql(path.join(dir, "find-pion.db"));
  await pion.open(pn);
  assert.deepEqual(findOf(pn), tsMade, "Pion makes what chat-find.ts makes");
  assert.deepEqual(writes(await pion.open(ts)).filter((q) => /chat_find/.test(q)), [], "Pion opening schema.ts's database makes nothing of it again");
  ensureChatFind(pn);
  assert.deepEqual(findOf(pn), tsMade);
  // (whatever writes a record marks its row: put, changed in place, its last activity, archived, deleted)
  const put = (sql, id, json, archived = 0) =>
    sql.run("INSERT INTO chat (station, id, archived, ord, thread, session, last_active, json) VALUES ('ws/st', ?, ?, 0, 1, ?, 5, ?) ON CONFLICT (station, archived, id) DO UPDATE SET json = excluded.json", [id, archived, id, JSON.stringify(json)]);
  for (const sql of [ts, pn]) {
    put(sql, "a", { title: "one" });
    put(sql, "b", { title: "two" });
    put(sql, "z", { title: "archived" }, 1);
    assert.deepEqual(marked(sql), [["ws/st", "a", ""], ["ws/st", "b", ""]], "put: marked, the archived not");
    sql.run("UPDATE chat_find SET key = 'pion/1/zh/'");
    put(sql, "a", { title: "one again" });
    sql.run("UPDATE chat SET last_active = 9 WHERE id = 'b'");
    assert.deepEqual(marked(sql), [["ws/st", "a", ""], ["ws/st", "b", ""]], "changed: marked again");
    sql.run("UPDATE chat_find SET key = 'pion/1/zh/'");
    sql.run("UPDATE chat SET unread = 1 WHERE id = 'a'");
    assert.deepEqual(marked(sql), [["ws/st", "a", "pion/1/zh/"], ["ws/st", "b", "pion/1/zh/"]], "what a search reads not changed: left as made");
    sql.run("UPDATE chat SET archived = 1 WHERE id = 'a'");
    sql.run("DELETE FROM chat WHERE id = 'b'");
    assert.deepEqual(marked(sql), [["ws/st", "a", ""], ["ws/st", "b", ""]], "archived and deleted: marked, to be dropped as made");
  }
  // (rows a core made stand as the other core opens the database and as the first opens it again: none made again)
  pn.run("DELETE FROM chat");
  pn.run("DELETE FROM chat_find");
  for (const id of ["c", "d", "e"]) put(pn, id, { title: id });
  pn.run("UPDATE chat_find SET key = 'pion/1/zh/'");
  ensureChatFind(pn);
  const again = writes(await pion.open(pn)).filter((q) => /chat_find/.test(q));
  assert.deepEqual(again, [], "Pion opening it after schema.ts writes nothing of chat_find");
  assert.deepEqual(marked(pn), [["ws/st", "c", "pion/1/zh/"], ["ws/st", "d", "pion/1/zh/"], ["ws/st", "e", "pion/1/zh/"]], "no row to make again");
  ts.close();
  pn.close();
});

const ROOM = ["log_bytes", "log_bytes_done", "entry_preview", "entry_preview_put", "entry_preview_set", "entry_preview_drop", ...["entry", "transcript", "entry_preview"].flatMap((t) => ["was", "put", "set", "drop"].map((w) => `log_bytes_${t}_${w}`))];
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
  assert.equal(first.steps, 5, "entry and entry_preview once each, transcript's two stations and all");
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

// The logs counted a bounded part at a time (`transcript_room.pion` `count_logs_step`): a step reads at most its rows of
// one station's log by the primary key, however many the station keeps, and what is written between steps (before or
// after its cursor, put, replaced, changed or deleted) is counted once all the same; the shared triggers stay as
// `schema.ts` makes them, and what counts in parts is let go of as the station is whole, or counted by another core.
const putE = (sql, st, thread, n, json) => sql.run("INSERT OR REPLACE INTO entry (station, thread, n, json) VALUES (?, ?, ?, ?)", [st, thread, n, JSON.stringify(json)]);
const summedE = (sql) => sql.all("SELECT 'entry', station, thread, sum(length(json)) FROM entry GROUP BY station, thread HAVING sum(length(json)) <> 0 ORDER BY station, thread").map((r) => r.map(num));
const inParts = (sql) => sql.all("SELECT name FROM sqlite_master WHERE name LIKE 'pc_log_count%' AND type = 'trigger' ORDER BY name").map((r) => String(r[0]));
// SQLite's own `length` counted as it is called: what a step reads of the logs' JSON.
function lengthCounted(sql) {
  const seen = { n: 0 };
  sql.raw.function("length", { deterministic: true }, (v) => {
    seen.n++;
    if (v === null) return null;
    if (typeof v === "string") return [...v].length;
    if (v instanceof Uint8Array) return v.byteLength;
    return String(v).length;
  });
  return seen;
}

test("the logs counted a bounded part at a time: each step at most its rows, writes between steps counted once", async () => {
  const sql = nodeSql(path.join(dir, "room-parts.db"));
  await pion.open(sql);
  const tsMade = roomOf(sql);
  seedRows(sql, () => {
    for (const s of ["s1", "s2", "s3"]) for (let i = 0; i < 7; i++) putT(sql, "w/a", s, i, { text: `${s}-${i}-` + "x".repeat(i * 13) });
    putT(sql, "w/b", "s9", 0, { text: "早上好" });
    for (let th = 1; th <= 3; th++) for (let n = 1; n <= 5; n++) putE(sql, "w/a", th, n, { n, text: "e".repeat(th * n) });
  });
  const reads = lengthCounted(sql);
  const step = async () => {
    const before = reads.n;
    const r = await pion.call(sql, "l5real.room", { what: "count", rows: 4, most: 1 });
    assert.ok(reads.n - before <= 4, `a step reads at most its rows (${reads.n - before})`);
    return r.steps;
  };
  // entry's station w/a: 15 rows, four to a step
  assert.equal(await step(), 1);
  assert.deepEqual(inParts(sql), ["pc_log_count_entry_drop", "pc_log_count_entry_put", "pc_log_count_entry_set", "pc_log_count_entry_was"]);
  // what the TypeScript core makes of the room stays as it made it, and it counts nothing again for what counts in parts
  ensureLogBytes(sql);
  assert.deepEqual(roomOf(sql), tsMade, "the shared triggers as schema.ts makes them");
  // written between steps: before the cursor (replaced, changed, deleted, put) and after it
  putE(sql, "w/a", 1, 2, { replaced: true });
  sql.run("UPDATE entry SET json = ? WHERE station = 'w/a' AND thread = 1 AND n = 1", [JSON.stringify({ t: "changed" })]);
  sql.run("DELETE FROM entry WHERE station = 'w/a' AND thread = 1 AND n = 3");
  putE(sql, "w/a", 1, 0, { early: true });
  putE(sql, "w/a", 3, 9, { late: true });
  for (let again = 0; (await step()) === 1; again++) {
    putT(sql, "w/a", "s1", 0, { again });
    sql.run("DELETE FROM transcript WHERE station = 'w/a' AND session = 's2' AND i = 6");
    putT(sql, "w/a", "s3", 99, { late: 1 });
  }
  assert.deepEqual(counts(sql).filter((r) => r[0] === "entry"), summedE(sql), "entry's counts are its rows' JSON");
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql), "transcript's counts are its rows' JSON");
  assert.deepEqual(inParts(sql), [], "what counts in parts let go of with the station whole");
  assert.deepEqual(sql.all("SELECT count(*) FROM pc_log_count").map((r) => num(r[0])), [0]);
  assert.deepEqual(sql.all("SELECT tbl, station FROM log_bytes_done ORDER BY tbl").map((r) => r.map(String)), [["entry", ""], ["entry_preview", ""], ["transcript", ""]]);
  // kept by the shared triggers alone after
  putT(sql, "w/a", "s1", 3, { after: true });
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql));
  sql.close();
});

test("the logs counted in parts: both cores make the same cursor and the same triggers (kept-cache.ts countLogsStep)", async () => {
  const sql = nodeSql(path.join(dir, "room-parts-same.db"));
  await pion.open(sql);
  seedRows(sql, () => {
    for (let i = 0; i < 9; i++) putT(sql, "w/a", "s1", i, { i, text: "t".repeat(i) });
    for (let n = 1; n <= 9; n++) putE(sql, "w/a", 1, n, { n });
  });
  await pion.call(sql, "l5real.room", { what: "count", rows: 4, most: 1 });
  const made = (db) => db.all("SELECT type, name, sql FROM sqlite_master WHERE name LIKE 'pc_log_count%' ORDER BY name").map((r) => r.map(String));
  const ts = nodeSql(path.join(dir, "room-parts-same-ts.db"));
  ts.exec("CREATE TABLE entry (station TEXT NOT NULL, thread INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, thread, n)) WITHOUT ROWID");
  ts.exec("CREATE TABLE transcript (station TEXT NOT NULL, session TEXT NOT NULL, i INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (station, session, i)) WITHOUT ROWID");
  ensureLogBytes(ts);
  ts.exec(LOG_COUNT_CURSOR);
  for (const [, statement] of logCountCursorTriggers("entry")) ts.exec(statement);
  assert.deepEqual(made(ts), made(sql), "the same statements, whichever core counts in parts");
  sql.close();
  ts.close();
});

test("a station counted in parts that another core counted whole meanwhile is let go of, never counted twice", async () => {
  const sql = nodeSql(path.join(dir, "room-parts-ts.db"));
  await pion.open(sql);
  seedRows(sql, () => {
    for (let i = 0; i < 9; i++) putT(sql, "w/a", "s1", i, { i, text: "t".repeat(i) });
  });
  await pion.call(sql, "l5real.room", { what: "count", rows: 4 });
  sql.exec("DELETE FROM log_bytes; DELETE FROM log_bytes_done;");
  // entry counted; transcript's w/a half way
  assert.equal((await pion.call(sql, "l5real.room", { what: "count", rows: 4, most: 2 })).steps, 2);
  assert.equal(inParts(sql).length, 4);
  // the TypeScript core counted it whole (`countLogs`)
  sql.exec("BEGIN");
  sql.run("DELETE FROM log_bytes WHERE tbl = 'transcript'");
  sql.run("INSERT INTO log_bytes (tbl, station, id, bytes) SELECT 'transcript', station, session, sum(length(json)) FROM transcript GROUP BY station, session");
  sql.run("INSERT INTO log_bytes_done (tbl, station) VALUES ('transcript', 'w/a')");
  sql.exec("COMMIT");
  putT(sql, "w/a", "s1", 0, { replaced: "x".repeat(40) });
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql), "the shared triggers alone count it");
  await pion.call(sql, "l5real.room", { what: "count", rows: 4 });
  assert.deepEqual(inParts(sql), []);
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql));
  // and a trigger made again lets go of a station counted in parts with every count
  sql.exec("DELETE FROM log_bytes; DELETE FROM log_bytes_done;");
  assert.equal((await pion.call(sql, "l5real.room", { what: "count", rows: 4, most: 2 })).steps, 2);
  sql.exec("DROP TRIGGER log_bytes_transcript_put; CREATE TRIGGER log_bytes_transcript_put AFTER INSERT ON transcript BEGIN SELECT 1; END");
  await pion.open(sql);
  assert.deepEqual(inParts(sql), []);
  assert.deepEqual(sql.all("SELECT count(*) FROM pc_log_count").map((r) => num(r[0])), [0]);
  await pion.call(sql, "l5real.room", { what: "count" });
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql));
  sql.close();
});

test("counting a large station: every step reads at most COUNT_ROWS_STEP rows, sought by the primary key", async () => {
  const sql = nodeSql(path.join(dir, "room-large.db"));
  await pion.open(sql);
  const ROWS = 3000;
  seedRows(sql, () => {
    for (let i = 0; i < ROWS; i++) putT(sql, "w/big", `s${Math.floor(i / 40)}`, i % 40, { i, text: "z".repeat(i % 97) });
  });
  const reads = lengthCounted(sql);
  let steps = 0;
  let most = 0;
  for (;;) {
    const before = reads.n;
    pion.ran = [];
    const r = await pion.call(sql, "l5real.room", { what: "count", most: 1 });
    most = Math.max(most, reads.n - before);
    for (const q of pion.ran.filter((q) => /length\(json\) FROM transcript/.test(q))) {
      const plan = sql.all(`EXPLAIN QUERY PLAN ${q}`, q.includes("> (?, ?)") ? ["w/big", "s1", 0, 256] : ["w/big", 256]).map((p) => String(p[3])).join("\n");
      assert.match(plan, /SEARCH transcript USING PRIMARY KEY/, plan);
      assert.doesNotMatch(plan, /TEMP B-TREE/, plan);
    }
    if (r.steps === 0) break;
    steps++;
  }
  assert.equal(most, 256, "a step reads at most COUNT_ROWS_STEP rows' JSON, whatever the station keeps");
  // (entry's none, transcript's 3000 rows in 12 parts then every station's, entry_preview's none)
  assert.equal(steps, 1 + Math.ceil((ROWS + 1) / 256) + 1 + 1);
  assert.deepEqual(counts(sql).filter((r) => r[0] === "transcript"), summed(sql));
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
  // (latest ones alike in what they are ordered by, but their ids; one unread and one pinned with all of them held: of
  // the first, never behind)
  thread(34, 1030, 3, 0);
  thread(35, 1030, 3, 0);
  thread(36, 12, 2, 1);
  thread(37, 13, 1, 0);
  putChat(sql, "c37", { id: "c37", thread: 37 });
  sql.run("UPDATE chat SET station = ?, thread = 37, pinned_at = 4 WHERE id = 'c37'", [st]);
  sql.run("INSERT INTO entry (station, thread, n, json) VALUES (?, 34, 3, '{}'), (?, 36, 1, '{}'), (?, 36, 2, '{}'), (?, 37, 1, '{}')", [st, st, st, st]);
  const h = (what, args) => pion.call(sql, "l5real.history", { what, station: st, ...args });
  // The Pion core finds the first by `thread_unread` (made as it opened the empty database); the TypeScript core by
  // FIRST, then, `thread_unread` seen, by FIRST_FOUND (`threadsBehind` alone: `threadIds` reads FIRST either way): the
  // same threads every way, and those behind.
  assert.ok(sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'thread_unread'").length === 1, "made on open");
  const tsFound = new SessionsThreadsStore({ sql }, {});
  tsFound.firstFound();
  for (const first of [0, 1, 5, 20, 40]) {
    const ids = await h("threadIds", { first, older: false });
    assert.deepEqual(ids, ts.threadIds(st, first), `first ${first}`);
    assert.deepEqual(await h("threadIds", { first, older: true }), ts.threadIds(st, first, true), `older ${first}`);
    const behind = (await h("threadsBehind", { first })).sort((a, b) => a - b);
    assert.deepEqual(behind, ts.threadsBehind(st, first).sort((a, b) => a - b), `behind ${first}`);
    assert.deepEqual(tsFound.threadsBehind(st, first).sort((a, b) => a - b), behind, `behind ${first}, found`);
  }
  // `chat_recent` left to after the first views (dropped as not covering, `ensureChatColumns`' `later`): FIRST read till
  // it is made, never FIRST_FOUND without it (whose pinned would be found by `chat_thread`, every chat of the station
  // walked: `hr_first_found` alike), its answer the same.
  const recentSql = String(sql.all("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'chat_recent'")[0][0]);
  sql.exec("DROP INDEX chat_recent");
  const asked = [];
  const told = new Proxy(sql, { get: (t, k) => (k === "all" ? (q, p) => (asked.push(q), t.all(q, p)) : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  const tsUnbuilt = new SessionsThreadsStore({ sql: told, unbuilt: new Set(["chat_recent"]) }, {});
  tsUnbuilt.firstFound();
  const prevVersion = Number(sql.all("PRAGMA user_version")[0][0]);
  for (const first of [0, 1, 5, 20, 40]) {
    const want = ts.threadsBehind(st, first).sort((a, b) => a - b);
    assert.deepEqual(tsUnbuilt.threadsBehind(st, first).sort((a, b) => a - b), want, `behind ${first}, chat_recent not made`);
    assert.deepEqual((await h("threadsBehind", { first })).sort((a, b) => a - b), want, `behind ${first}, pion direct without chat_recent`);
    assert.deepEqual((await h("threadsBehind", { first, open: true })).sort((a, b) => a - b), want, `behind ${first}, pion writable open without chat_recent`);
  }
  sql.exec("PRAGMA user_version = 9999");
  try {
    for (const first of [0, 1, 5, 20, 40]) {
      const want = ts.threadsBehind(st, first).sort((a, b) => a - b);
      assert.deepEqual((await h("threadsBehind", { first, open: true })).sort((a, b) => a - b), want, `behind ${first}, pion read-only open without chat_recent`);
    }
  } finally {
    sql.exec(`PRAGMA user_version = ${prevVersion}`);
  }
  assert.ok(asked.length > 0 && asked.every((q) => !q.includes("sqlite_autoindex_thread_1")), "FIRST while chat_recent is not made");
  sql.exec(recentSql);
  // Non-empty `thread` defers `thread_unread` on open (FIRST), then `index:thread_unread` makes it and switches to FIRST_FOUND.
  sql.exec("DROP INDEX thread_unread");
  const switched = await h("threadsBehindDeferred", { first: 20, open: true });
  const want20 = ts.threadsBehind(st, 20).sort((a, b) => a - b);
  assert.equal(switched.beforeSeen, false, "non-empty open defers thread_unread");
  assert.equal(switched.stepped, "done", "maint_log_index builds thread_unread");
  assert.equal(switched.afterSeen, true, "maint_log_index marks thread_unread seen");
  assert.deepEqual(switched.beforeBehind.sort((a, b) => a - b), want20, "FIRST before index:thread_unread");
  assert.deepEqual(switched.afterBehind.sort((a, b) => a - b), want20, "FIRST_FOUND after index:thread_unread");
  assert.equal(sql.all("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'thread_unread'").length, 1, "thread_unread created by maint");
  assert.deepEqual((await h("threadIds", { first: 2, older: false })).slice(0, 2), [35, 34], "alike but their ids: the higher first");
  assert.ok(!(await h("threadsBehind", { first: 40 })).includes(36) && !(await h("threadsBehind", { first: 40 })).includes(37), "first, all held: not behind");
  // (a station of one thread, and one of none)
  sql.run("INSERT INTO thread (station, id, listed, last, read, unread, sort_at, created_at, json) VALUES ('w/one', 1, 1, 2, 0, 0, 1, 1, '{}')");
  for (const [station, want] of [["w/one", [1]], ["w/none", []]]) {
    assert.deepEqual(await pion.call(sql, "l5real.history", { what: "threadIds", station, first: 20, older: false }), want, station);
    assert.deepEqual(ts.threadIds(station, 20), want, `${station}, FIRST`);
    assert.deepEqual(tsFound.threadsBehind(station, 20), want, `${station}, behind, found`);
    assert.deepEqual(await pion.call(sql, "l5real.history", { what: "threadsBehind", station, first: 20 }), want, `${station}, behind`);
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

// Asked for some keys, both cores seek each by the primary key, never walking `session_listed` (every listed session of
// the station in `ord`), which the planner chose without `ANALYZE`'s statistics to avoid sorting. The order stays that
// of the whole list, sessions alike in `ord` by rowid, before `ANALYZE` and after.
test("the sessions to read again, asked by key, are sought by key and come in the list's order", async () => {
  const { SessionsThreadsStore } = await import("../../../client/core-ts/src/db/sessions-threads.ts");
  const sql = nodeSql(path.join(dir, "sessions-by-key.db"));
  await pion.open(sql);
  const asked = [];
  const told = new Proxy(sql, { get: (t, k) => (k === "all" ? (q, p) => (asked.push(q), t.all(q, p)) : typeof t[k] === "function" ? t[k].bind(t) : t[k]) });
  const ts = new SessionsThreadsStore({ sql: told }, {});
  ts.openDetail(true);
  const st = "w/a";
  const turn = { kind: "chat", outcome: "done", startedAt: 1, endedAt: 2 };
  seedRows(sql, () => {
    for (let i = 0; i < 400; i++) {
      // (every fourth alike in `ord`; inserted in an order that is not the keys')
      const key = `k${String((i * 37) % 400).padStart(3, "0")}`;
      sql.run("INSERT INTO session (station, key, listed, ord, summary, detail) VALUES (?, ?, 1, ?, ?, ?)", [st, key, Math.floor(i / 4), JSON.stringify({ turns: 1, lastTurn: turn }), i % 3 === 0 ? null : JSON.stringify({ turns: [turn] })]);
    }
    sql.run("INSERT INTO session (station, key, listed, ord) VALUES ('w/b', 'k001', 1, 0), (?, 'gone', 0, 0)", [st]);
  });
  const keys = ["k399", "k000", "k037", "k074", "k111", "k148", "k001", "gone", "nothing"];
  const whole = ts.sessionsToRead(st);
  const want = whole.filter(([k]) => keys.includes(k));
  assert.equal(want.length, 7);
  const seeks = (q, params) => {
    const plan = sql.all(`EXPLAIN QUERY PLAN ${q}`, params).map((r) => String(r[3]));
    assert.ok(plan.some((d) => /^SEARCH s USING (INDEX sqlite_autoindex_session_1|PRIMARY KEY) \(station=\? AND key=\?\)$/.test(d)), plan.join(" | "));
    assert.ok(plan.every((d) => !d.includes("session_listed")), plan.join(" | "));
  };
  for (const stats of [false, true]) {
    if (stats) sql.exec("ANALYZE");
    asked.length = 0;
    assert.deepEqual(ts.sessionsToRead(st, keys), want, `TypeScript, ANALYZE ${stats}`);
    assert.equal(asked.length, 1);
    seeks(asked[0], [st, ...keys]);
    pion.ran = [];
    assert.deepEqual(await pion.call(sql, "l5real.history", { what: "sessionsToRead", station: st, keys }), want, `Pion, ANALYZE ${stats}`);
    const pionAsked = pion.ran.filter((q) => q.includes("FROM session s"));
    assert.equal(pionAsked.length, 1);
    assert.equal(spaced(pionAsked[0]), spaced(asked[0]), "the same statement whichever core asks");
    seeks(pionAsked[0], [st, ...keys]);
    assert.deepEqual(ts.sessionsToRead(st), whole, `the whole list, ANALYZE ${stats}`);
  }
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
  while (store.fillSaidStep(256).more) {}
  while (store.fillWhoStep(256)) {}
  while (slackIdentityFillStep(sql, 256)) {}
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
  await pion.call(olds[1], "l5real.maint", {});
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
  await pion.call(olds[1], "l5real.maint", {});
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
    await pion.call(pn, "l5real.maint", {});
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
  const jobs = new JobsStore(env);
  // (a step of letting go: what it looks at, then those let go of: account.ts `pruneTask`)
  jobs.pruneStep = (after, most, spared) => {
    const found = jobs.closedPast(after, most);
    return found === null ? null : jobs.pruneClosed(found, spared);
  };
  return jobs;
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
    const step = ts.pruneStep(after, 500, (st, id) => spared.has(`${st}\n${id}`));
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
  assert.equal(await pion.call(b, "l5real.jobsKept", { what: "prune", after: 0, most: 500, spared: [...spared] }), ts.pruneStep(0, 500, (st, id) => spared.has(`${st}\n${id}`)));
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
  const { clearAllKept } = await import("../../../client/core-ts/src/db/kept-cache.ts");
  const { vacuumAgainWorth } = await import("../../../client/core-ts/src/db/schema.ts");
  const { MD_LAYOUT } = await import("../../../client/core-ts/src/db/md-layout.ts");
  const dumpAll = (sql) => {
    const out = {};
    for (const [name] of sql.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")) out[name] = sql.all(`SELECT * FROM "${name}"`).map((r) => JSON.stringify(r.map(num))).sort();
    out["(triggers)"] = sql.all("SELECT name, tbl_name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name").map((r) => JSON.stringify(r));
    return out;
  };
  const dump = (sql) => Object.fromEntries(["entry", "entry_preview", "letter", "transcript", "file_kept", "md_kept", "thread_member", "thread", "log_bytes", "log_bytes_done"].map((t) => [t, sql.all(`SELECT * FROM ${t} ORDER BY ${t === "log_bytes_done" ? "1, 2" : "1, 2, 3"}`).map((r) => r.map(num))]));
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
      sql.run("INSERT INTO entry_preview SELECT station, thread, n, ? FROM entry WHERE n % 2 = 0", [JSON.stringify({ 0: "文件" })]);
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
    // (counted first as `cache.usage` has it counted, a part of a station at a time: kept-cache.ts `countLogsStep`)
    const counted = () => {
      while (ts.countLogsStep(256));
      return ts;
    };
    const want = counted().cacheUsage().map((c) => ({ station: c.station, thread: c.thread, view: c.view, sessions: c.sessions, bytes: c.bytes }));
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
      assert.deepEqual(await pion.call(b, "l5real.cache", { what: "usage" }), counted().cacheUsage().map((c) => ({ station: c.station, thread: c.thread, view: c.view, sessions: c.sessions, bytes: c.bytes })), `usage after ${seed}`);
    }
    // Every chat let go of at once (`cache.clearAll`): what is left, table by table and trigger by trigger, whichever
    // core; a station counted in parts on some seeds (its cursor's triggers standing), the trees being copied on others
    // (`md.copy`'s triggers: every table emptied with every trigger standing).
    const copying = seed % 4 === 0;
    for (const db of [a, b]) {
      if (seed % 3 === 0) {
        db.exec(LOG_COUNT_CURSOR);
        db.run("INSERT OR REPLACE INTO pc_log_count (tbl, station, k, n) VALUES ('transcript', 'w/b', 's3', 1)");
        for (const [, statement] of logCountCursorTriggers("transcript")) db.exec(statement);
      }
      if (copying) db.exec(MD_LAYOUT.MD_START);
    }
    const tsDone = clearAllKept(a).whole ? "whole" : "triggers";
    assert.equal(await pion.call(b, "l5real.cache", { what: "clearAll" }), tsDone, `the same way ${seed}`);
    assert.equal(tsDone, copying ? "triggers" : "whole", `emptied whole unless copying ${seed}`);
    assert.deepEqual(dumpAll(b), dumpAll(a), `cleared alike ${seed}`);
    for (const web of [false, true]) for (const first of [false, true]) assert.equal(await pion.call(b, "l5real.cache", { what: "vacuumAgain", web, first }), vacuumAgainWorth(a, web, first), `vacuum again ${seed} ${web} ${first}`);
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

test("cache usage reads only the counts, never the rows, when a count write or its commit fails, and counts once there is room", async (t) => {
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
    // (what is not counted is read as nothing: a log's rows summed read every page of it)
    assert.deepEqual(await pion.call(db, "l5real.cache", { what: "usage" }), []);
    assert.equal(failures, 1);
    assert.equal(db.raw.isTransaction, false);
    assert.deepEqual(db.all("SELECT * FROM log_bytes_done"), []);
    assert.deepEqual(db.all("SELECT * FROM log_bytes"), []);
    db[method] = original;
    const chats = await pion.call(db, "l5real.cache", { what: "usage" });
    assert.deepEqual(chats.map((c) => [c.station, c.thread, c.bytes]), [["w/a", 7, 2]]);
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
  await pion.call(sql, "l5real.maint", {});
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
      connects: { slackApps: [{ appId: "A" }], weixin: true, telegram: true, comma: true, group: true }, settings: { archiving: { days: 120 } },
      origin: { mesh: { name: "Desk", origin: "https://example.com" } },
      alerts: { connects: [{ id: "c1", name: "Slack", kind: "slack", enabled: true, connection: { state: "error", error: "invalid_auth" } }] },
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

// Each parts table is made again alone: a trigger of the hot table changed (an older core's, or gone) makes
// `station_part` again and leaves `station_part_profiles` (and the accounts' rows kept of it, `profile_row`) as they
// are; one of the profiles' table the other way round. Both cores alike, on one database.
test("an overview's hot and profiles' parts are made again apart, as their own triggers changed", async () => {
  const db = await made("part-split.db");
  try {
    const PARTS = ["station_part_put", "station_part_set", "station_part_drop", "station_part_profiles_put", "station_part_profiles_set", "station_part_profiles_drop"];
    const triggers = () => db.all("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'station' AND name LIKE 'station_part%' ORDER BY name").map(([n, q]) => [n, spaced(String(q))]);
    const made = triggers();
    assert.deepEqual(made.map(([n]) => n), [...PARTS].sort());
    const profiles = Array.from({ length: 40 }, (_, i) => ({ id: `p${i}`, name: `Account ${i}`, notes: "x".repeat(2000) }));
    db.run("INSERT INTO station (address, kind, json) VALUES ('w/s', 'overview', ?), ('w/t', 'overview', ?)", [
      JSON.stringify({ name: "Desk", counts: { running: 2 }, profiles, mesh: { name: "Desk" } }),
      JSON.stringify({ name: "Lab", profiles: profiles.slice(0, 3) }),
    ]);
    db.exec("CREATE TABLE IF NOT EXISTS profile_row (address TEXT NOT NULL, key TEXT NOT NULL, rows TEXT NOT NULL, PRIMARY KEY (address, key))");
    const keep = () => db.run("INSERT OR REPLACE INTO profile_row (address, key, rows) VALUES ('w/s', 'k', '[1]'), ('w/t', 'k', '[2]')");
    keep();
    const hot = () => db.all("SELECT * FROM station_part ORDER BY address");
    const cold = () => db.all("SELECT * FROM station_part_profiles ORDER BY address");
    const kept = () => db.all("SELECT address, key, rows FROM profile_row ORDER BY address");
    const [hot0, cold0, kept0] = [hot(), cold(), kept()];
    assert.equal(hot0.length, 2);
    assert.equal(cold0.length, 2);
    db.exec(`CREATE TEMP TABLE part_writes (part TEXT);
      CREATE TEMP TRIGGER hot_ins AFTER INSERT ON station_part BEGIN INSERT INTO part_writes VALUES ('hot'); END;
      CREATE TEMP TRIGGER hot_upd AFTER UPDATE ON station_part BEGIN INSERT INTO part_writes VALUES ('hot'); END;
      CREATE TEMP TRIGGER hot_del AFTER DELETE ON station_part BEGIN INSERT INTO part_writes VALUES ('hot'); END;
      CREATE TEMP TRIGGER cold_ins AFTER INSERT ON station_part_profiles BEGIN INSERT INTO part_writes VALUES ('cold'); END;
      CREATE TEMP TRIGGER cold_upd AFTER UPDATE ON station_part_profiles BEGIN INSERT INTO part_writes VALUES ('cold'); END;
      CREATE TEMP TRIGGER cold_del AFTER DELETE ON station_part_profiles BEGIN INSERT INTO part_writes VALUES ('cold'); END;`);
    const written = () => [...new Set(db.all("SELECT part FROM part_writes").flat())].sort();
    // (TypeScript's open of the parts alone, what it ran)
    const tsOpen = () => {
      const ran = [];
      ensureOverviewParts({ ...db, exec: (q) => (ran.push(q), db.exec(q)), run: (q, p) => (ran.push(q), db.run(q, p)) });
      return ran;
    };
    const pionOpen = async () => {
      pion.ran = [];
      await pion.open(db);
      return pion.ran.filter((q) => /station_part/.test(q) && !/^\s*SELECT/i.test(q));
    };
    const deletes = (ran) => ran.filter((q) => /^DELETE FROM station_part(_profiles)?$/.test(q.trim())).map((q) => q.trim()).sort();
    for (const [core, open] of [["Pion", pionOpen], ["TypeScript", async () => tsOpen()]]) {
      keep();
      // (a hot trigger an older core left in place of this one's)
      db.exec("DROP TRIGGER station_part_set; CREATE TRIGGER station_part_set AFTER UPDATE OF json ON station BEGIN SELECT 1; END");
      db.exec("DELETE FROM part_writes");
      let ran = await open();
      assert.deepEqual(deletes(ran), ["DELETE FROM station_part"], `${core}, hot: ${ran.join(" ; ")}`);
      assert.deepEqual(written(), ["hot"], `${core}, hot: the profiles' table untouched`);
      assert.deepEqual(cold(), cold0, `${core}, hot: the profiles' rows and revisions as they were`);
      assert.deepEqual(kept(), kept0, `${core}, hot: the accounts' rows kept`);
      assert.deepEqual(hot(), hot0, `${core}, hot: made again the same`);
      assert.deepEqual(triggers(), made, `${core}, hot: its trigger made again`);
      // (a profiles' trigger gone)
      db.exec("DROP TRIGGER station_part_profiles_set");
      db.exec("DELETE FROM part_writes");
      ran = await open();
      assert.deepEqual(deletes(ran), ["DELETE FROM station_part_profiles"], `${core}, cold: ${ran.join(" ; ")}`);
      assert.deepEqual(written(), ["cold"], `${core}, cold: the hot table untouched`);
      assert.deepEqual(cold(), cold0, `${core}, cold: made again the same`);
      assert.deepEqual(kept(), [], `${core}, cold: the accounts' rows let go of with the profiles' rows`);
      assert.deepEqual(triggers(), made, `${core}, cold: its trigger made again`);
      // (nothing more at the next open, whichever core)
      db.exec("DELETE FROM part_writes");
      assert.deepEqual(tsOpen(), [], `${core}: TypeScript opens it after with nothing to do`);
      assert.deepEqual(await pionOpen(), [], `${core}: Pion opens it after with nothing to do`);
      assert.deepEqual(written(), [], core);
    }
    // (both parts as the overview is written after, each by its own trigger)
    db.run("UPDATE station SET json = json_set(json, '$.counts.running', 5, '$.profiles[0].name', 'Renamed') WHERE address = 'w/s'");
    assert.equal(db.all("SELECT json_extract(part, '$.running') FROM station_part WHERE address = 'w/s'")[0][0], 5);
    assert.equal(db.all("SELECT json_extract(profiles, '$.p0.name') FROM station_part_profiles WHERE address = 'w/s'")[0][0], "Renamed");
    db.run("INSERT INTO station (address, kind, json) VALUES ('w/u', 'overview', ?)", [JSON.stringify({ name: "New", profiles: [{ id: "q" }] })]);
    assert.equal(db.all("SELECT count(*) FROM station_part WHERE address = 'w/u'")[0][0], 1);
    assert.equal(db.all("SELECT count(*) FROM station_part_profiles WHERE address = 'w/u' AND profiles_rev = 0")[0][0], 1);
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
  const topics = { chat_row: "chats", station_fit: "stations", profile_row: "profiles", usage_rollup: "usage", usage_rollup_30: "usage30" };
  const count = d => Number(db.all("SELECT count(*) FROM " + d.table)[0][0]);
  try {
    assert.deepEqual(Object.keys(topics).sort(), KEPT_ALL.map(d => d.table).sort());
    putChat(db, "7", { id: "7", thread: 7, title: "Kept chat", unused: "raw chat only" });
    const doc = { id: "st", name: "Station", online: true, profiles: [{ id: "p", name: "Kept profile", email: "lin@example.com" }], extra: "raw overview only" };
    db.run("INSERT INTO station(address,kind,json) VALUES ('ws/st','overview',?)", [JSON.stringify(doc)]);
    const usageDoc = { from: 1791806400000, since: 1791806400000, reading: false, prices: { note: "", rows: [] }, rows: [{ day: "2026-12-11", session: "s1", thread: 7, person: "lin@example.com", profile: "p", runtime: "claude", model: "claude-sonnet-4-6", calls: 3, input: 1000, cacheRead: 0, cacheWrite: 0, output: 500, cost: 1.5 }], threads: { "7": { id: 7, title: "Kept usage chat", surface: "chat", archived: false } }, people: { "lin@example.com": { id: "lin@example.com", name: "Kept usage person", email: "lin@example.com" } }, profiles: { p: { id: "p", name: "Kept profile", runtime: "claude", access: "api" } }, extra: "raw usage only" };
    db.run("INSERT INTO station(address,kind,json) VALUES ('ws/st','usage',?)", [JSON.stringify(usageDoc)]);
    // P1-3: On an upgraded DB (0 rows in usage_rollup), cold read("usage") emits T0 pending without synchronously reading 60d station.json.
    cells.clear();
    const pendingUsage = await read("usage");
    assert.ok(pendingUsage?.wait?.reading === true, "P1-3 upgraded DB emits pending T0");
    assert.ok(!cells.has(JSON.stringify(usageDoc)), "P1-3 T0 must not synchronously read 60d station.json");
    // Once usage.rollup maintenance (or policy:written write-through) persists usage_rollup, cold read reuses it with 0 station.json reads.
    const builtRollup = buildUsageRollup(usageDoc, 0);
    db.run("INSERT OR REPLACE INTO usage_rollup(address,key,json) VALUES ('ws/st',?,?)", [usageRollupKey(0), JSON.stringify(builtRollup)]);
    db.run("INSERT OR REPLACE INTO usage_rollup_30(address,key,json) VALUES ('ws/st',?,?)", [usageRollupKey(0, 30), JSON.stringify(buildUsageRollup(usageDoc, 0, 30))]);
    for (const d of KEPT_ALL) {
      const first = await read(topics[d.table]);
      assert.ok(JSON.stringify(first).includes({chat_row: "Kept chat", station_fit: "Station", profile_row: "Kept profile", usage_rollup: "Kept usage chat", usage_rollup_30: "Kept usage chat"}[d.table]), JSON.stringify(first));
      assert.equal(count(d), 1, d.table);
      const source = db.all("SELECT " + (d.source.by ?? "json") + " FROM " + d.source.table + (d.source.kind ? " WHERE kind = '" + d.source.kind + "'" : ""))[0][0];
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

test("P2-7: sync_tag table and usage invalidation triggers are byte-identical between TS and Pion and drop stale tag on legacy writes", async () => {
  const SYNC_TAG_NAMES = ["sync_tag", "sync_tag_usage_put", "sync_tag_usage_set", "sync_tag_usage_drop"];
  const readSyncTagDdl = (sql) =>
    Object.fromEntries(
      sql.all(`SELECT name, sql FROM sqlite_master WHERE name IN (${SYNC_TAG_NAMES.map(() => "?").join(", ")})`, SYNC_TAG_NAMES).map(([n, s]) => [n, spaced(String(s))]),
    );
  const ts = nodeSql(path.join(dir, "sync-tag-ts.db"));
  const pn = nodeSql(path.join(dir, "sync-tag-pn.db"));
  try {
    migrate(ts);
    ensureSyncTag(ts);
    await pion.open(pn);
    const tsDdl = readSyncTagDdl(ts);
    const pnDdl = readSyncTagDdl(pn);
    assert.deepEqual(Object.keys(tsDdl).sort(), [...SYNC_TAG_NAMES].sort());
    assert.deepEqual(pnDdl, tsDdl, "Pion sync_tag DDL and triggers match TS byte-for-byte");

    // Verify triggers fire on real SQLite for legacy INSERT OR REPLACE, UPDATE OF json, and DELETE, but NOT confirmed-only UPDATE.
    pn.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES ('ws/s1', 'usage', '{\"rows\":[]}', 100)");
    pn.run("INSERT OR REPLACE INTO sync_tag (station, kind, etag, scope) VALUES ('ws/s1', 'usage', '\"e1\"', '/usage?1')");
    pn.run("UPDATE station SET confirmed = 200 WHERE address = 'ws/s1' AND kind = 'usage'");
    assert.equal(pn.all("SELECT etag FROM sync_tag WHERE station = 'ws/s1' AND kind = 'usage'").length, 1, "confirmed-only UPDATE keeps sync_tag");
    pn.run("UPDATE station SET json = '{\"rows\":[1]}' WHERE address = 'ws/s1' AND kind = 'usage'");
    assert.equal(pn.all("SELECT etag FROM sync_tag WHERE station = 'ws/s1' AND kind = 'usage'").length, 0, "legacy UPDATE of json drops sync_tag");
    pn.run("INSERT OR REPLACE INTO sync_tag (station, kind, etag, scope) VALUES ('ws/s1', 'usage', '\"e2\"', '/usage?1')");
    pn.run("INSERT OR REPLACE INTO station (address, kind, json, confirmed) VALUES ('ws/s1', 'usage', '{\"rows\":[2]}', 300)");
    assert.equal(pn.all("SELECT etag FROM sync_tag WHERE station = 'ws/s1' AND kind = 'usage'").length, 0, "legacy INSERT OR REPLACE drops sync_tag");
  } finally {
    ts.close();
    pn.close();
  }
});

test("entry originals: open skips unrelated trigger bodies and repairs a changed preview trigger", async (t) => {
  const db = nodeSql(":memory:");
  t.after(() => db.close());
  migrate(db);
  ensureLogBytes(db);
  const expected = roomOf(db);
  db.exec(`
    CREATE TRIGGER unrelated AFTER INSERT ON entry BEGIN SELECT 1; END;
    DROP TRIGGER entry_preview_put;
    CREATE TRIGGER entry_preview_put AFTER INSERT ON entry BEGIN SELECT 1; END;
  `);
  const seen = [];
  await pion.open({
    ...db,
    all(sql, params) {
      const rows = db.all(sql, params);
      for (const row of rows) if (row[0] === "trigger" && row[1] === "unrelated") seen.push(row);
      return rows;
    },
  });
  assert.deepEqual(seen, [["trigger", "unrelated", null]]);
  assert.deepEqual(roomOf(db), expected, "restored the triggers made by schema.ts");
});

test("entry originals: upgrade either way preserves counts, replacements and cuts retire only their own rows", async () => {
  for (const tsFirst of [true, false]) {
    const db = nodeSql(path.join(dir, "originals-" + tsFirst + ".db"));
    try {
      if (tsFirst) { migrate(db); ensureLogBytes(db); }
      else await pion.open(db);
      db.exec("DROP TRIGGER entry_preview_put; DROP TRIGGER entry_preview_set; DROP TRIGGER entry_preview_drop; DROP TABLE entry_preview");
      db.run("INSERT INTO log_bytes_done (tbl, station) VALUES ('entry', ''), ('transcript', '')");
      putE(db, "w/a", 7, 1, { n: 1 });
      putT(db, "w/a", "s", 1, { i: 1 });
      const previous = counts(db);
      assert.equal(previous.length, 2);
      if (tsFirst) await pion.open(db);
      else ensureLogBytes(db);
      assert.deepEqual(counts(db), previous);
      assert.equal(Number(db.all("SELECT count(*) FROM log_bytes_done")[0][0]), 2);
      const put = (station, thread, n) => {
        putE(db, station, thread, n, { n });
        db.run("INSERT INTO entry_preview VALUES (?, ?, ?, ?)", [station, thread, n, JSON.stringify({ 0: "你好" })]);
      };
      for (const n of [1, 2, 3]) put("w/a", 7, n);
      put("w/b", 7, 1);
      put("w/a", 8, 1);
      await pion.call(db, "l5real.room", { what: "count", rows: 2 });
      const check = () => assert.deepEqual(counts(db).filter((r) => r[0] === "entry_preview"),
        db.all("SELECT 'entry_preview', station, thread, sum(length(json)) FROM entry_preview GROUP BY station, thread ORDER BY station, thread").map((r) => r.map(num)));
      check();
      db.exec("BEGIN");
      db.run("INSERT OR REPLACE INTO entry VALUES ('w/a', 7, 1, '{}')");
      db.run("DELETE FROM entry WHERE station = 'w/a' AND thread = 7 AND n > 1");
      check();
      const left = () => Number(db.all("SELECT count(*) FROM entry_preview")[0][0]);
      assert.equal(left(), 2);
      db.exec("ROLLBACK");
      assert.equal(left(), 5);
      check();
      db.run("UPDATE entry SET json = '{}' WHERE station = 'w/a' AND thread = 7 AND n = 1");
      assert.equal(left(), 4);
      db.run("DELETE FROM entry WHERE station = 'w/a' AND thread = 7");
      assert.equal(left(), 2);
      db.run("DELETE FROM entry WHERE station = 'w/a'");
      assert.equal(left(), 1);
      check();
      db.run("DELETE FROM entry");
      assert.equal(left(), 0);
      check();
    } finally {
      db.close();
    }
  }
});

test("chat_counts tracks mixed writers on both schemas and deducts overlapping overlays once", async () => {
  for (const core of ["ts", "pion"]) {
    const db = nodeSql(":memory:");
    if (core === "ts") {
      migrate(db);
      ensureChatColumns(db, derive);
    } else await pion.open(db);
    db.exec("PRAGMA recursive_triggers = OFF");
    const query = (statement, args) => {
      const params = [];
      const q = statement.replace(/\?(\d+)/g, (_, i) => (params.push(args[i - 1]), "?"));
      return db.all(q, params);
    };
    const check = (step) => {
      const expected = db.all("SELECT station, ifnull(project,''), project IS NULL, mine=1, ifnull(hidden,0)=1," +
        " ifnull(watched,0)=1, ifnull(unread,0)=1, count(*), sum(state IS 'run'), sum(ifnull(state='run',running=1))," +
        " sum(asks=1), sum(tone IS 'done'), sum(tone IS 'alert'), sum(ifnull(waiting,0)=1)," +
        " sum(state IS NOT NULL OR ifnull(asks,0)=1 OR pinned_at IS NOT NULL)" +
        " FROM chat NOT INDEXED WHERE archived=0 AND ifnull(led,0)=0 GROUP BY 1,2,3,4,5,6,7 ORDER BY 1,2,3,4,5,6,7");
      assert.deepEqual(db.all("SELECT * FROM chat_counts ORDER BY 1,2,3,4,5,6,7"), expected, core + " step " + step);
      assert.deepEqual(db.all("SELECT n FROM chat_counts WHERE n<=0"), []);
    };
    const compare = (p) => {
      for (const [key, read] of Object.entries(CHAT_READS)) {
        if (!read.counted) continue;
        const before = query(read.sql, read.params(p));
        const rows = countRows(query, ...read.counted(p, ["empty", "s"])).map(([station, ...row]) => {
          assert.equal(station, "s");
          return row;
        });
        if (!rows.length && read.emptyCount) rows.push([0, null, null]);
        assert.deepEqual(rows, before, core + " " + key + " " + JSON.stringify(p));
      }
      const runs = "sum(CASE WHEN c.state IS NULL THEN c.running=1 ELSE c.state IS 'run' END)";
      // The Pion store handles its overlay in memory (cc_prb_o1_test.pion). Compare its SQL before subtraction.
      p = { ...p, threads: [], sessions: [] };
      const nullFirst = (a, b) => (a === null ? -1 : b === null ? 1 : 0);
      const args = [JSON.stringify(["s"]), +p.mine, p.hidden, +p.watching, p.projectMode, p.project, 0];
      for (const unread of [false, true]) {
        args[6] = +unread;
        const read = unread ? CHAT_READS.groupSummaryUnread : CHAT_READS.groupSummary;
        const q = read.sql.replace("sum(c.state IS 'run')", runs).replace("sum(c.tone IS 'done'),", "sum(c.tone IS 'done')," + (unread ? "" : " max(c.last_active),"));
        const expected = query(q, read.params(p)).map((row) => ["s", ...row]);
        assert.deepEqual(JSON.parse(query(listCounts(true, true, true), args)[0][0]).sort((a, b) => nullFirst(a[1], b[1])), expected);
        const count = unread ? CHAT_READS.countsUnread : p.projectMode ? CHAT_READS.countsProject : CHAT_READS.counts;
        const [[n, , running]] = query(count.sql, count.params(p));
        const got = query(listCounts(true, false, false), args);
        assert.deepEqual(got[0] ?? ["s", 0, 0], ["s", n, running ?? 0]);
      }
      const q = CHAT_READS.projectSummary.sql.replace("sum(c.state IS 'run')", runs);
      assert.deepEqual(query(projectCounts(true), [args[0]]).sort((a, b) => nullFirst(a[0], b[0])), query(q, ["s"]).map((row) => [...row, "s"]));
    };
    const p = { station: "s", mine: false, watching: false, hidden: 2, projectMode: 0, project: "A", threads: ["s\u00017"], sessions: ["s\u0001k"] };
    db.exec("INSERT INTO chat(station,id,archived,ord,thread,session,unread,running,json,made) VALUES ('s','seed',0,0,7,'k',1,1,'{}',5)");
    compare(p);
    for (const set of ["json='{\"project\":\"A\"}'", "state='run',project='B',json='{\"project\":\"C\"}'",
      "state='idle',json=json", "json='{}',made=5,project=NULL", "project='',json='{\"hidden\":true}'"]) {
      db.exec("UPDATE chat SET " + set);
      check(set);
    }
    for (const seed of [7991, 121, 3731]) {
      const { int, pick } = makeRng(seed);
      const bit = () => int(0, 1);
      const flag = () => pick([null, 0, 1]);
      for (let i = 0; i < 160; i++) {
        const id = "c" + int(0, 23);
        const project = pick([null, "", "A", "B"]);
        if (i % 9 === 0) db.run("DELETE FROM chat WHERE id=?", [id]);
        else if (i % 5 === 0) db.run("UPDATE chat SET json=?, project=?, mine=? WHERE id=?", [JSON.stringify({ project, hidden: !!bit() }), "B", bit(), id]);
        else {
          db.run("INSERT OR IGNORE INTO chat(station,id,archived,ord,thread,session,json,made) SELECT 's',?,0,?,7,'k','{}',5 WHERE NOT EXISTS (SELECT 1 FROM chat WHERE id=?)", [id, i, id]);
          db.run("UPDATE chat SET archived=?, led=?, project=?, mine=?, hidden=?, watched=?, unread=?, state=?, running=?, asks=?, tone=?, waiting=?, pinned_at=?, last_active=? WHERE id=?",
            [bit(), flag(), project, bit(), flag(), flag(), flag(), pick(["run", "idle", null]), bit(), bit(), pick(["done", "alert", null]), flag(), pick([null, 10, 20]), i, id]);
        }
        check(i);
        if (i % 7 === 0) compare({ ...p, threads: [], sessions: [], projectMode: int(0, 2), mine: !!bit(), watching: !!bit(), hidden: int(0, 2) });
        if (i % 13 === 0) compare(p);
      }
    }
    for (const op of ["INSERT", "UPDATE", "DELETE"]) {
      db.exec("CREATE TEMP TRIGGER forbid_" + op + " BEFORE " + op + " ON chat_counts BEGIN SELECT RAISE(ABORT,'stream touched counts'); END");
    }
    db.exec("UPDATE chat SET last_active=last_active+1, ord=ord+1, state=state");
    check("stream");
    db.close();
  }
});

test("session_detail table and triggers are byte-identical between TS and Pion and eliminate 120KB summary WAL amplification", async () => {
  const sdNames = ["session_detail", "session_detail_sync_ins", "session_detail_sync_upd", "session_detail_sync_del"];
  const sdOf = (sql) =>
    Object.fromEntries(
      sql.all(`SELECT name, sql FROM sqlite_master WHERE name IN (${sdNames.map(() => "?").join(", ")})`, sdNames).map(([n, s]) => [n, spaced(String(s))]),
    );

  // 1. Byte-identical DDL between core-ts ensureSessionDetail and Pion open_account_db.
  const ts = nodeSql(path.join(dir, "sd-ts.db"));
  migrate(ts);
  ensureSessionDetail(ts);
  const tsMade = sdOf(ts);
  assert.deepEqual(Object.keys(tsMade).sort(), [...sdNames].sort());

  const pn = nodeSql(path.join(dir, "sd-pn.db"));
  await pion.open(pn);
  assert.deepEqual(sdOf(pn), tsMade, "Pion session_detail DDL matches core-ts byte-for-byte");

  // Opening TS DB in Pion writes nothing for session_detail; opening Pion DB in TS keeps exact DDL.
  const ranOnTs = await pion.open(ts);
  const sdWrites = writes(ranOnTs).filter((q) => /session_detail/.test(q));
  assert.deepEqual(sdWrites, [], `Pion open on TS DB must not rewrite session_detail: ${JSON.stringify(sdWrites)}`);
  ensureSessionDetail(pn);
  assert.deepEqual(sdOf(pn), tsMade);
  ts.close();
  pn.close();

  // 2. Quantified WAL write amplification: 120 KB detail under 20 summary updates (inline vs split).
  const payload120k = JSON.stringify({ session: { key: "s1" }, pad: "x".repeat(120 * 1024), threadIds: [] });
  const measureWal = async (mode) => {
    const dbPath = path.join(dir, `sd-wal-${mode}.db`);
    const db = nodeSql(dbPath);
    if (mode === "split") {
      await pion.open(db);
    } else {
      migrate(db);
    }
    db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    if (mode === "split") {
      db.run("INSERT INTO session (station, key, listed, ord, summary, detail) VALUES ('w/a', 's1', 1, 0, '{\"key\":\"s1\",\"turns\":0}', NULL)");
      db.run("INSERT INTO session_detail (station, key, detail) VALUES ('w/a', 's1', ?)", [payload120k]);
    } else {
      db.run("INSERT INTO session (station, key, listed, ord, summary, detail) VALUES ('w/a', 's1', 1, 0, '{\"key\":\"s1\",\"turns\":0}', ?)", [payload120k]);
    }
    db.all("PRAGMA wal_checkpoint(TRUNCATE)");
    for (let i = 1; i <= 20; i++) {
      db.run("UPDATE session SET summary = ?, turns = ? WHERE station = 'w/a' AND key = 's1'", [
        JSON.stringify({ key: "s1", turns: i, workMs: i * 100, note: "t".repeat(i) }),
        i,
      ]);
    }
    const walBytes = fs.existsSync(`${dbPath}-wal`) ? fs.statSync(`${dbPath}-wal`).size : 0;
    db.close();
    return walBytes;
  };
  const inlineWal = await measureWal("inline");
  const splitWal = await measureWal("split");
  assert.ok(inlineWal > 1_000_000, `expected inline WAL > 1 MB, got ${inlineWal}`);
  assert.ok(splitWal < inlineWal / 10, `expected split WAL (${splitWal}) < 10% of inline WAL (${inlineWal})`);
});
