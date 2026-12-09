// The `chats` topic's filters and project groups, the pure Pion core (`views`' `project_chats` with its `ChatFilter`,
// `store`'s `chat_filter.pion`, through `parity_cli`'s `chats.filter`) against the TypeScript core on one real
// `node:sqlite` database that `client/core-ts/src/db/schema.ts` made: the window `views.ts` `#window` reads by
// `client/core-ts/src/db/chat-reads.ts`' own statements and parameters (`window*`, `counts*`, `groupSummary*`), its
// `more` of their counts, and the groups `views.ts` `projectGroupsOf` makes of the same days with those counts (its
// source taken as it is, with `matchesClassification`, `rowGroupFlags` and `addRowToGroupTotals`), in each language.
//
//   node --test pion/client-core/test/parity-chats-filter.test.mjs   (needs no `node_modules`)

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { conform } from "../../../client/core-ts/src/conform.ts";
import { CHAT_READS } from "../../../client/core-ts/src/db/chat-reads.ts";
import { ensureChatColumns, migrate } from "../../../client/core-ts/src/db/schema.ts";
import { holdLanguage, setCurrent } from "../../../client/core-ts/src/i18n.ts";
import { TOPIC_SHAPES } from "../../../client/core-ts/src/shapes/schema.ts";

holdLanguage();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const LANGS = ["zh", "zh-TW", "en", "ja", "ko"];
const NOW = 1795460000000;
const TZ_MIN = 540;
const WS = "ws-f";
const STATIONS = [
  { address: "ws-f/st-a", id: "st-a", name: "Maple" },
  { address: "ws-f/st-b", id: "st-b", name: "Willow" },
];

// `views.ts`' own `matchesClassification`, `groupKeyOfRow`, `rowGroupFlags`, `addRowToGroupTotals` and
// `projectGroupsOf`, and `projects.ts`' `makeCollator`, as their source says them, beside what they read.
async function tsGroups(dir) {
  const views = fs.readFileSync(path.join(repoRoot, "client/core-ts/src/views/views.ts"), "utf8");
  const projects = fs.readFileSync(path.join(repoRoot, "client/core-ts/src/views/projects.ts"), "utf8");
  const slice = (src, from, to) => {
    const a = src.indexOf(from);
    const b = src.indexOf(to, a);
    assert.ok(a >= 0 && b > a, `source of ${from}`);
    return src.slice(a, b);
  };
  const body = [
    `import { arr as arrU, get as getU, isObject } from "${path.join(repoRoot, "client/core-ts/src/util.ts")}";`,
    `import { t } from "${path.join(repoRoot, "client/core-ts/src/i18n.ts")}";`,
    "type J = any; type HostCollate = any;",
    "const arr = (v: unknown): J[] => arrU(v) ?? [];",
    "const get = (v: unknown, k: string): J => getU(v, k);",
    "const str = (v: J): string | null => (typeof v === 'string' ? v : null);",
    "const u64 = (v: J): number | null => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null);",
    "const chatDerive = { asks: (raw: J) => raw?.asks === 1, tone: (raw: J) => raw?.tone ?? null };",
    slice(projects, "const defaultCollate", "/// Single-page UTF-8 byte budget"),
    "type ChatFilter = { unread?: boolean; project?: string; unclassified?: boolean; tag?: string; groupBy?: 'time' | 'project' };",
    slice(views, "type GroupCounts =", "/// The list with its first `window` rows"),
    "export { matchesClassification, projectGroupsOf, addRowToGroupTotals };",
  ].join("\n");
  const file = path.join(dir, "ts-groups.ts");
  fs.writeFileSync(file, body);
  return import(file);
}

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

// `parity_cli`, its `sql.*` asks answered by the database given.
class Pion {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.buf = "";
    this.waiting = [];
    this.sql = null;
    this.ran = [];
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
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
  async call(sql, op, args) {
    this.sql = sql;
    this.ran = [];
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

function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROJECTS = [null, "", "Alpha", "Beta", "伽马", "alpha"];
const TAGS = ["red", "blue", "急"];

// Chats of every kind on both stations, written as the TypeScript core writes a row's columns.
function seed(sql, rng, n, plain = false) {
  const pick = (xs) => xs[Math.floor(rng() * xs.length)];
  const rows = [];
  for (let i = 0; i < n; i++) {
    const st = STATIONS[i % STATIONS.length].address;
    const id = `c-${i}`;
    const project = pick(PROJECTS);
    const tags = TAGS.filter(() => rng() < 0.3);
    const unread = rng() < 0.35;
    const mine = rng() < 0.7;
    const hidden = rng() < 0.1;
    const led = rng() < 0.05;
    const pinned = rng() < 0.12 ? NOW - Math.floor(rng() * 9e5) : null;
    const lastActive = NOW - Math.floor(rng() * 6) * 86400000 - Math.floor(rng() * 8e7);
    // (plain: what a row of no agents says of itself, as its made row says it: no state, done where unread)
    const state = plain ? null : pick([null, null, "run", "failed", "idle"]);
    const tone = plain ? (unread ? "done" : null) : pick([null, null, "alert", "done", "wait"]);
    const asks = plain ? 0 : rng() < 0.2 ? 1 : 0;
    const json = {
      id,
      session: id,
      thread: i + 1,
      title: `Chat ${i}`,
      lastActiveAt: lastActive,
      mine,
      ...(hidden ? { hidden: true } : {}),
      ...(led ? { opener: { led: true } } : {}),
      ...(pinned !== null ? { pinned } : {}),
      ...(project !== null ? { project } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      agents: [],
    };
    sql.run(
      `INSERT INTO chat (station, id, archived, ord, thread, session, last_active, pinned_at, unread, mine, hidden, led, watched, project, state, running, tone, asks, json)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      [st, id, i, i + 1, id, lastActive, pinned, unread ? 1 : 0, mine ? 1 : 0, hidden ? 1 : 0, led ? 1 : 0, project, state, state === "run" ? 1 : 0, tone, asks, JSON.stringify(json)],
    );
    rows.push({ station: st, id, thread: i + 1, lastActive, pinned, mine, hidden, led, project, tags, unread, ord: i });
  }
  return rows;
}

// `views.ts` `#window` for a list of `stations` filtered by `f`, by `chat-reads.ts`' own declarations: its first `first`
// rows' keys, how many it has in all (`counts*`) and its groups' counts (`groupSummary*`).
function tsWindow(sql, f, first, threads = []) {
  const stations = STATIONS.map((s) => s.address);
  const p = { stations, mine: f.mine === true, hidden: f.hidden === true ? 1 : 0, watching: false, threads, sessions: [], limit: first };
  const wantUnassigned = f.unclassified === true || f.project === "";
  const projectMode = wantUnassigned ? 1 : f.project !== undefined ? 2 : 0;
  const read = (decl, params) => sql.all(decl.sql, decl.params(params)).map((r) => ({ station: r[0], id: r[2], cols: [r[3], r[4], r[5]] }));
  const pm = { projectMode, ...(projectMode === 2 ? { project: f.project } : {}) };
  const found = f.unread === true
    ? f.tag !== undefined ? read(CHAT_READS.windowTagUnread, { ...p, tag: f.tag, ...pm }) : read(CHAT_READS.windowUnread, { ...p, ...pm })
    : f.tag !== undefined ? read(CHAT_READS.windowTag, { ...p, tag: f.tag, ...pm })
      : projectMode === 1 ? [...read(CHAT_READS.windowUnclassified, p), ...read(CHAT_READS.windowProject, { ...p, project: "" })]
        : projectMode === 2 ? read(CHAT_READS.windowProject, { ...p, project: f.project }) : read(CHAT_READS.window, p);
  const place = new Map(stations.map((a, i) => [a, i]));
  const shown = [...found].sort((a, b) => {
    const pa = typeof a.cols[0] === "number";
    const pb = typeof b.cols[0] === "number";
    if (pa !== pb) return pa ? -1 : 1;
    if (pa && a.cols[0] !== b.cols[0]) return b.cols[0] - a.cols[0];
    if (a.cols[1] !== b.cols[1]) return b.cols[1] - a.cols[1];
    const sa = place.get(a.station) ?? -1;
    const sb = place.get(b.station) ?? -1;
    if (sa !== sb) return sa - sb;
    if (a.cols[2] !== b.cols[2]) return a.cols[2] - b.cols[2];
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }).slice(0, first);
  let total = 0;
  const groupTotals = new Map();
  for (const station of stations) {
    const q = { station, mine: p.mine, hidden: p.hidden, watching: false, projectMode, ...(f.project !== undefined ? { project: f.project } : {}), threads, sessions: [] };
    const tq = { ...q, ...(f.tag !== undefined ? { tag: f.tag } : {}) };
    const counted = f.unread === true
      ? f.tag !== undefined ? CHAT_READS.countsTagUnread : CHAT_READS.countsUnread
      : f.tag !== undefined ? CHAT_READS.countsTag : projectMode !== 0 ? CHAT_READS.countsProject : CHAT_READS.counts;
    // (the counts read `chat_listed`, as Pion's do: its plan said below)
    total += Number(sql.all(counted.sql, counted.params(tq))[0][0]);
    if (f.groupBy === "project") {
      if (f.tag !== undefined) {
        const g = f.unread === true ? CHAT_READS.groupSummaryTagUnread : CHAT_READS.groupSummaryTag;
        for (const gr of sql.all(g.sql, g.params(tq))) {
          const key = Number(gr[0]) === 1 ? "unclassified" : `project:${typeof gr[1] === "string" ? gr[1] : ""}`;
          let acc = groupTotals.get(key);
          if (acc === undefined) groupTotals.set(key, (acc = { chatCount: 0, runningCount: 0, alertCount: 0, askingCount: 0, unreadCount: 0, latestActiveAt: 0 }));
          acc.chatCount += Number(gr[2] ?? 0);
          acc.runningCount += Number(gr[3] ?? 0);
          acc.askingCount += Number(gr[4] ?? 0);
          acc.unreadCount += Number(gr[5] ?? 0);
          const at = Number(gr[6] ?? 0);
          if (at > acc.latestActiveAt) acc.latestActiveAt = at;
          acc.alertCount += Number(gr[7] ?? 0);
        }
      } else if (f.unread === true) {
        const g = CHAT_READS.groupSummaryUnread;
        for (const gr of sql.all(g.sql, g.params(tq))) {
          const raw = typeof gr[0] === "string" ? gr[0] : "";
          const key = raw === "" ? "unclassified" : `project:${raw}`;
          let acc = groupTotals.get(key);
          if (acc === undefined) groupTotals.set(key, (acc = { chatCount: 0, runningCount: 0, alertCount: 0, askingCount: 0, unreadCount: 0, latestActiveAt: 0 }));
          acc.chatCount += Number(gr[1] ?? 0);
          acc.runningCount += Number(gr[2] ?? 0);
          acc.askingCount += Number(gr[3] ?? 0);
          acc.unreadCount += Number(gr[4] ?? 0);
          const at = Number(gr[5] ?? 0);
          if (at > acc.latestActiveAt) acc.latestActiveAt = at;
          acc.alertCount += Number(gr[6] ?? 0);
        }
      } else {
        const g = CHAT_READS.groupSummary;
        const projects = [];
        let hasNull = false;
        for (const gr of sql.all(g.sql, g.params(tq))) {
          if (gr[0] === null) hasNull = true;
          else if (typeof gr[0] === "string") projects.push(gr[0]);
          const raw = typeof gr[0] === "string" ? gr[0] : "";
          const key = raw === "" ? "unclassified" : `project:${raw}`;
          let acc = groupTotals.get(key);
          if (acc === undefined) groupTotals.set(key, (acc = { chatCount: 0, runningCount: 0, alertCount: 0, askingCount: 0, unreadCount: 0, latestActiveAt: 0 }));
          acc.chatCount += Number(gr[1] ?? 0);
          acc.runningCount += Number(gr[2] ?? 0);
          acc.askingCount += Number(gr[3] ?? 0);
          acc.unreadCount += Number(gr[4] ?? 0);
          acc.alertCount += Number(gr[5] ?? 0);
        }
        if (hasNull || projects.length > 0) {
          const lq = { station, mine: p.mine, hidden: p.hidden, watching: false, threads, sessions: [], projects, hasNull };
          for (const lr of sql.all(CHAT_READS.groupLatest.sql, CHAT_READS.groupLatest.params(lq))) {
            const raw = typeof lr[0] === "string" ? lr[0] : "";
            const key = raw === "" ? "unclassified" : `project:${raw}`;
            const acc = groupTotals.get(key);
            const at = Number(lr[1] ?? 0);
            if (acc !== undefined && at > acc.latestActiveAt) acc.latestActiveAt = at;
          }
        }
      }
    }
  }
  return { shown, keys: shown.map((r) => `${r.station}/${r.id}`), total, groupTotals };
}

const keysOf = (parts) => parts.flatMap((d) => d.items.map((r) => `${r.station}/${r.id}`));

const FILTERS = [
  {},
  { project: "Alpha" },
  { project: "alpha" },
  { project: "伽马" },
  { project: "" },
  { unclassified: true },
  { unclassified: true, project: "Alpha" },
  { tag: "red" },
  { tag: "急", project: "Beta" },
  { tag: "blue", unclassified: true },
  { unread: true },
  { unread: true, project: "Alpha" },
  { unread: true, unclassified: true },
  { unread: true, tag: "red" },
  { unread: true, tag: "red", project: "Alpha", mine: true },
  { mine: true, project: "Beta", tag: "blue" },
  { hidden: true },
  { project: "nobody" },
  { tag: "nobody" },
];

let pion;
let dir;
let ts;
before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-chats-filter-"));
  const bin = path.join(dir, "parity_cli");
  execFileSync(pioncBin, ["build", "-o", bin, "pion/client-core/packages/parity_cli"], { cwd: repoRoot, stdio: "inherit" });
  pion = new Pion(bin);
  ts = await tsGroups(dir);
});
after(() => {
  pion?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// schema.ts's database, opened by Pion as well (`store::open_account_db`: what else it keeps beside it), then seeded.
async function freshDb(name, seedN, s, plain = false) {
  const sql = nodeSql(path.join(dir, name));
  migrate(sql);
  ensureChatColumns(sql, () => ({ state: null, watched: false }));
  const opened = await pion.call(sql, "l5real.initPionDb", {});
  assert.equal(opened.readOnly, false);
  const rows = seed(sql, makeRng(s), seedN, plain);
  return { sql, rows };
}

for (const window of [2, 7, 25, 200]) {
  test(`every filter's window, more and project groups as the TypeScript core reads them (window ${window})`, async () => {
    const { sql, rows } = await freshDb(`w${window}.db`, 160, 0x5eed + window);
    const lastOf = new Map(rows.map((r) => [`${r.station}/${r.id}`, r.lastActive]));
    const seen = [];
    for (const lang of LANGS) {
      setCurrent(lang);
      const lists = FILTERS.flatMap((f) => [f, { ...f, groupBy: "project" }]);
      const views = await pion.call(sql, "chats.filter", { workspace: WS, stations: STATIONS, me: "alice@example.com", now: NOW, tzMin: TZ_MIN, lang, window, lists });
      assert.equal(views.length, lists.length);
      for (let i = 0; i < lists.length; i += 2) {
        const f = lists[i];
        const what = `${lang} ${JSON.stringify(f)}`;
        const byTime = views[i];
        const byProject = views[i + 1];
        const want = tsWindow(sql, f, window);
        // The window: its rows, in the list's order, each one the filter keeps.
        assert.deepEqual(keysOf(byTime.days), want.keys, `window ${what}`);
        for (const r of byTime.days.flatMap((d) => d.items)) assert.ok(ts.matchesClassification(r, f), `${r.id} kept by ${what}`);
        assert.equal(byTime.more ?? 0, want.total - want.keys.length, `more ${what}`);
        assert.equal(byTime.groups, undefined, `no groups by time ${what}`);
        // Grouped: no days, the same rows and `more`, the groups `projectGroupsOf` makes of them with every count.
        assert.deepEqual(byProject.days, [], `no days by project ${what}`);
        assert.equal(byProject.more ?? 0, byTime.more ?? 0, `more by project ${what}`);
        const want2 = tsWindow(sql, { ...f, groupBy: "project" }, window);
        const days = byTime.days.map((d) => ({ ...d, items: d.items.map((r) => ({ ...r, lastActiveAt: lastOf.get(`${r.station}/${r.id}`) })) }));
        const groups = ts.projectGroupsOf(days, want2.groupTotals).map((g) => ({ ...g, items: g.items.map(({ lastActiveAt: _, ...r }) => r) }));
        assert.deepEqual(byProject.groups, groups, `groups ${what}`);
        // (each as `ChatsView` says it: nothing of either left out by `conform`, the groups' fields among it)
        for (const v of [byTime, byProject]) {
          const fit = conform(TOPIC_SHAPES.chats, v);
          assert.ok("ok" in fit, `${what}: ${fit.error}`);
          assert.deepEqual(fit.ok.groups ?? undefined, v.groups, `groups conformed ${what}`);
          assert.equal(fit.ok.more ?? undefined, v.more, `more conformed ${what}`);
        }
        if (want.keys.length > 0) assert.ok(groups.length > 0, `some group ${what}`);
        if (lang === "zh") seen.push({ rows: want.keys.length, more: want.total - want.keys.length, groups: groups.length });
      }
    }
    // (the seed gives every kind of list: some full past their window, some empty, several groups)
    assert.ok(seen.filter((x) => x.rows > 0).length >= FILTERS.length - 3, JSON.stringify(seen));
    assert.ok(seen.some((x) => x.rows === 0), "an empty list");
    if (window < 100) assert.ok(seen.filter((x) => x.more > 0).length >= 5, JSON.stringify(seen));
    if (window < 5) assert.ok(seen.some((x) => x.rows === window && x.more > 0), JSON.stringify(seen));
    if (window >= 7) assert.ok(seen.some((x) => x.groups >= 4), JSON.stringify(seen));
    if (process.env.SHOW_SEEN) console.log(window, JSON.stringify(seen));
    sql.close();
  });
}

test("lists of other filters asked one after another with one RowsMemo each come out as asked alone", async () => {
  const { sql } = await freshDb("memo.db", 90, 0xbeef);
  const lists = [...FILTERS, ...FILTERS.map((f) => ({ ...f, groupBy: "project" })), ...[...FILTERS].reverse()];
  const together = await pion.call(sql, "chats.filter", { workspace: WS, stations: STATIONS, me: "alice@example.com", now: NOW, tzMin: TZ_MIN, lang: "zh", window: 12, lists });
  for (let i = 0; i < lists.length; i++) {
    const [alone] = await pion.call(sql, "chats.filter", { workspace: WS, stations: STATIONS, me: "alice@example.com", now: NOW, tzMin: TZ_MIN, lang: "zh", window: 12, lists: [lists[i]] });
    assert.deepEqual(together[i], alone, `list ${i} ${JSON.stringify(lists[i])}`);
  }
  sql.close();
});

test("every filter reads by its index: no statement scans chat or chat_tag whole", async () => {
  const { sql } = await freshDb("plans.db", 40, 7);
  const lists = FILTERS.flatMap((f) => [f, { ...f, groupBy: "project" }]);
  await pion.call(sql, "chats.filter", { workspace: WS, stations: STATIONS, me: "alice@example.com", now: NOW, tzMin: TZ_MIN, lang: "en", window: 10, lists });
  const seen = new Set();
  for (const stmt of pion.ran) {
    if (!/\bFROM chat(_tag)? AS [ct]\b/.test(stmt) || seen.has(stmt)) continue;
    seen.add(stmt);
    const params = stmt.match(/\?\d+/g)?.reduce((m, p) => Math.max(m, Number(p.slice(1))), 0) ?? (stmt.match(/\?/g) ?? []).length;
    const plan = sql.all(`EXPLAIN QUERY PLAN ${stmt}`, Array.from({ length: params }, () => "x")).map((r) => String(r[3]));
    for (const line of plan) assert.ok(!/^SCAN (c|t|chat|chat_tag)\b(?!.*USING)/.test(line), `${line} in\n${stmt}`);
    // (a station's count of the list read of `chat_listed` alone, as the TypeScript core reads it)
    if (/^SELECT count\(\*\), max\(c\.state IS 'run'\)/.test(stmt)) assert.ok(plan.some((l) => /USING COVERING INDEX chat_listed/.test(l)), `${plan.join("; ")} in\n${stmt}`);
  }
  assert.ok(seen.size >= 8, `the filters' statements were read: ${seen.size}`);
  sql.close();
});

test("chats classified here read apart and new chats asked here, filtered, counted and grouped as #chatsMade does", async () => {
  const { sql, rows } = await freshDb("over.db", 120, 0xc1a55, true);
  const byKey = new Map(rows.map((r) => [`${r.station}/${r.id}`, r]));
  // Classified from here (`chat.classify`'s `changing` rows, `local.ts` `asChanging` putting `row` over the record).
  const CHANGES = [
    [rows[3], { project: "Beta" }],
    [rows[4], { project: null }],
    [rows[8], { tags: ["red", "急"] }],
    [rows[11], { project: "", tags: [] }],
    [rows[20], { project: "Alpha", tags: ["blue"] }],
    [rows[33], { project: "伽马" }],
  ];
  CHANGES.forEach(([r, row], i) => {
    sql.run("INSERT INTO changing (station, id, json) VALUES (?, ?, ?)", [r.station, i + 1, JSON.stringify({ id: i + 1, station: r.station, thread: r.thread, kind: "classify", row })]);
  });
  // (one of them asks someone else: `asks` of its record, `chatDerive.asks`, which its row's tone does not say)
  const asker = rows[20];
  const card = { seq: 3, card: { type: "options", assignee: "bob@example.com", options: [{ label: "OK" }] } };
  const was = JSON.parse(sql.all("SELECT json FROM chat WHERE station = ? AND id = ?", [asker.station, asker.id])[0][0]);
  sql.run("UPDATE chat SET asks = 1, json = ? WHERE station = ? AND id = ?", [JSON.stringify({ ...was, card }), asker.station, asker.id]);
  // A chat asked for here, not made yet (`local.ts` `pendingRows`): of no project, no tag, read.
  sql.run("INSERT INTO pending (key, station, json) VALUES (?, ?, ?)", ["new:k1", STATIONS[0].address, JSON.stringify({ title: "Asked", createdAt: NOW - 1000 })]);
  const threads = CHANGES.map(([r]) => `${r.station}\u0001${r.thread}`);
  const filters = FILTERS.filter((f) => f.mine !== true);
  for (const window of [6, 300]) {
    const lists = filters.flatMap((f) => [f, { ...f, groupBy: "project" }]);
    const views = await pion.call(sql, "chats.filter", { workspace: WS, stations: STATIONS, me: "alice@example.com", now: NOW, tzMin: TZ_MIN, lang: "zh", window, lists });
    setCurrent("zh");
    for (let i = 0; i < lists.length; i += 2) {
      const f = lists[i];
      const what = `${window} ${JSON.stringify(f)}`;
      const want = tsWindow(sql, { ...f, groupBy: "project" }, window, threads);
      // (those read apart: by `overlaid`, made as `make` makes a row, each counted where the filter keeps it)
      const ord = (k) => [byKey.get(k).pinned ?? -Infinity, byKey.get(k).lastActive];
      const keys = [...want.keys];
      let total = want.total;
      const over = sql.all(CHAT_READS.overlaid.sql, CHAT_READS.overlaid.params({ stations: STATIONS.map((s) => s.address), archived: false, threads, sessions: [] }));
      for (const [station, , id] of over) {
        const k = `${station}/${id}`;
        const r = byKey.get(k);
        if (r.led || r.hidden !== (f.hidden === true)) continue;
        const [, change] = CHANGES.find(([c]) => c === r);
        const shown = { project: r.project, ...(r.tags.length > 0 ? { tags: r.tags } : {}), unread: r.unread, ...change };
        if (!ts.matchesClassification(shown, f)) continue;
        keys.push(k);
        total++;
        // (its blue mark as its record's `tone` column says it, `chatDerive.tone`: unread of a chat of the viewer's)
        const [[tone]] = sql.all("SELECT tone FROM chat WHERE station = ? AND id = ?", [station, id]);
        ts.addRowToGroupTotals(want.groupTotals, { project: shown.project, unread: r.unread, tone: r.unread ? "done" : null, lastActiveAt: r.lastActive }, { asks: r === asker ? 1 : 0, tone });
      }
      // (`make`: of the visible alone, as a chat asked for here is not hidden; the viewer's own)
      if (f.hidden !== true && ts.matchesClassification({ unread: false, mine: true }, f)) {
        keys.push(`${STATIONS[0].address}/new:k1`);
        total++;
        ts.addRowToGroupTotals(want.groupTotals, { lastActiveAt: NOW - 1000 }, { asks: 0 });
      }
      const at = (k) => (k.endsWith("new:k1") ? [-Infinity, NOW - 1000] : ord(k));
      keys.sort((a, b) => {
        const [pa, la] = at(a);
        const [pb, lb] = at(b);
        if (pa !== pb) return pb - pa;
        if (la !== lb) return lb - la;
        return a < b ? -1 : 1;
      });
      const cut = keys.slice(0, window);
      const byTime = views[i];
      const byProject = views[i + 1];
      assert.deepEqual(keysOf(byTime.days), cut, `window ${what}`);
      assert.equal(byTime.more ?? 0, total - cut.length, `more ${what}`);
      for (const r of byTime.days.flatMap((d) => d.items)) assert.ok(ts.matchesClassification(r, f), `${r.id} kept by ${what}`);
      const lastOf = (r) => (r.id === "new:k1" ? NOW - 1000 : byKey.get(`${r.station}/${r.id}`).lastActive);
      const days = byTime.days.map((d) => ({ ...d, items: d.items.map((r) => ({ ...r, lastActiveAt: lastOf(r) })) }));
      const groups = ts.projectGroupsOf(days, want.groupTotals).map((g) => ({ ...g, items: g.items.map(({ lastActiveAt: _, ...r }) => r) }));
      assert.deepEqual(byProject.groups, groups, `groups ${what}`);
    }
  }
  sql.close();
});

test("a row whose state the TypeScript core has not derived yet runs by its running column in its group's header", async () => {
  const { sql, rows } = await freshDb("underived.db", 30, 0x51a7e, true);
  // (as this core writes a record: `running` of its agents, `state` left for the TypeScript core)
  const runs = rows.filter((_, i) => i % 4 === 0);
  for (const r of runs) sql.run("UPDATE chat SET running = 1, state = NULL WHERE station = ? AND id = ?", [r.station, r.id]);
  for (const f of [{}, { tag: "red" }]) {
    const [v] = await pion.call(sql, "chats.filter", { workspace: WS, stations: STATIONS, me: "alice@example.com", now: NOW, tzMin: TZ_MIN, lang: "en", window: 3, lists: [{ ...f, groupBy: "project" }] });
    const want = runs.filter((r) => !r.hidden && !r.led && (f.tag === undefined || r.tags.includes(f.tag)));
    const said = v.groups.reduce((n, g) => n + g.runningCount, 0);
    // (the groups the window shows: those of the running rows whose group has a row in it)
    const shown = new Set(v.groups.map((g) => g.key));
    const of = (r) => (r.project === null || r.project === "" ? "unclassified" : `project:${r.project}`);
    assert.equal(said, want.filter((r) => shown.has(of(r))).length, JSON.stringify(f));
    assert.ok(said > 0, `some running ${JSON.stringify(f)}`);
  }
  sql.close();
});
