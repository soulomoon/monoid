// Measure complete UTF-8 wire frames from the Pion core on real SQLite.
import assert from "node:assert/strict";
import fs from "node:fs";
import { gunzipSync } from "node:zlib";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { assertCorpusShape, buildPion, coldRuntime, nodeSql } from "./parity-b6d2-budgets-support.mjs";

const workspace = "ws";
const station = "ws/maple";
const thread = 2002;
const agent = "chat:c-0123456789abcdef0123456789abcdef";
const email = "lin@example.com";
const now = 1795460000000;
const bytes = (v) => Buffer.byteLength(JSON.stringify(v));
const people = [];
let dir, db, pion;

function bar(label, value, max) {
  const size = bytes(value);
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ label, bytes: size, limit: max }));
  assert.ok(size <= max, `${label}: ${size} > ${max} bytes`);
}
async function rpc(op, args) {
  return (await pion.call(db, op, args, false)).ok;
}
async function wire(msg) {
  const result = await rpc("core.wire", { msg });
  assert.ok(result && !result.error, JSON.stringify(result));
  return result;
}
async function outline(call, params) {
  return wire({ id: 21, call, params: { station, thread, ...params } });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-wire-budget-"));
  pion = buildPion(dir);
  db = nodeSql(path.join(dir, "account.sqlite"));
  await rpc("l5real.initPionDb", {});
  const total = 1600;
  const summary = { id: thread, last: total, title: "迁移演练", sessions: [{ session: agent }], surface: "ember" };
  db.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,?,?)", [station, thread, total, JSON.stringify(summary)]);
  db.run("INSERT INTO workspace(id,json) VALUES (?,?)", [workspace, JSON.stringify({ id: workspace, name: "Example", stations: [{ id: "maple", name: "Maple" }], members: [] })]);
  db.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, name: "Example", role: "owner" }] })]);
  db.exec("BEGIN");
  for (let n = 1; n <= total; n++) {
    const person = n % 3 === 0;
    const author = person ? email : agent;
    const text = person ? `本次的计划，example iteration 1。第 ${n} 次验证。`.repeat(4)
      : "迁移演练的完整记录导出新实例".repeat(2) + "逻辑复制" + "追平增量延迟稳定切换停写校验".repeat(10);
    if (person) people.push(n);
    const message = { thread, n, kind: "message", ts: `${thread}.${n}`, authorKind: person ? "person" : "agent", author, text, at: now - (total - n) * 25 * 60000 };
    db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [station, thread, n, JSON.stringify(message)]);
  }
  db.exec("COMMIT");
  await rpc("budget.open", { workspace, station, email, sub: "s1" });
});
after(() => {
  pion?.close();
  db?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test("four weeks of chat outline rows fit the first-frame bar, including the heaviest hundred", async () => {
  const all = [];
  for (let i = 0; i < people.length; i += 100) {
    const frame = await outline("chat.outline.rows", { seqs: people.slice(i, i + 100) });
    all.push(...frame.ok.rows);
  }
  assert.equal(all.length, 533);
  const newest = await outline("chat.outline.rows", { seqs: people.slice(-100) });
  assert.equal(newest.ok.rows.length, 100);
  bar("outline.newest100", newest, 32768);
  const heaviest = all.sort((a, b) => bytes(b) - bytes(a)).slice(0, 100);
  bar("outline.heaviest100", { ...newest, ok: { rows: heaviest } }, 32768);
});

test("outline search returns the newest fifty and counts every omitted hit", async () => {
  for (const query of ["的", "，", "。", "e", "a", "i", "1", "逻辑复制"]) {
    const frame = await outline("chat.outline.find", { query });
    const result = frame.ok;
    const items = result.days.flatMap(d => d.items);
    assert.ok(result.total > 50, query);
    assert.equal(items.length, 50);
    assert.equal(result.more, result.total - 50);
    if (query === "逻辑复制") assert.ok(items.every(r => r.agent && r.author === agent && r.snippet.endsWith("…")));
    bar(`outline.find ${query}`, frame, 32768);
  }
});

// Empty database made by open_account_db at 12f2dbd4ce4e, plus one synthetic account_doc.
test("a parent-revision account upgrades all six indexes and the next cold open writes nothing", async () => {
  const fixture = new URL("./parity-b6d2-budgets-parent.sqlite.gz", import.meta.url);
  const file = path.join(dir, "parent.sqlite");
  fs.writeFileSync(file, gunzipSync(fs.readFileSync(fixture)));
  const indexes = ["chat_session_order", "log_use_evicted", "said_at", "said_station_at", "session_active_list", "station_kind_address"];
  const found = sql => sql.all("SELECT name FROM sqlite_master WHERE type='index' ORDER BY name")
    .flat().filter(name => indexes.includes(name));
  const open = sql => pion.call(sql, "l5real.initPionDb", {});
  let sql = nodeSql(file);
  try {
    assert.deepEqual(found(sql), []);
    sql.exec("PRAGMA query_only=ON");
    await assert.rejects(open(sql), /readonly database/);
    assert.deepEqual(found(sql), []);
    sql.exec("PRAGMA query_only=OFF");
    const upgraded = await open(sql);
    assert.equal(upgraded.ok.readOnly, false);
    assert.ok(upgraded.count.writes > 0);
    assert.deepEqual(found(sql), indexes);
  } finally { sql.close(); }

  sql = nodeSql(file);
  try {
    const warm = await open(sql);
    assert.equal(warm.count.writes, 0);
    assert.equal(warm.count.transactions, 0);
    assert.deepEqual(sql.all("SELECT json FROM account_doc WHERE name='migration-test'"), [['{"kept":true}']]);
    sql.exec("DROP INDEX said_at; PRAGMA user_version=1000; PRAGMA query_only=ON");
    const future = await open(sql);
    assert.equal(future.ok.readOnly, true);
    assert.equal(future.count.writes, 0);
    assert.deepEqual(found(sql), indexes.filter(name => name !== "said_at"));
  } finally { sql.close(); }
});

test("a second changelog page appends thirty entries by key within 32 KiB", async () => {
  const entries = Array.from({ length: 180 }, (_, i) => ({
    version: 2000 - i, at: Math.floor(now / 1000) - 5400 * i, parts: ["web"],
    commit: (i + 1).toString(16).padStart(40, "0"), fixes: [],
    text: ["改进：工作区打开聊天时，保留已经显示的消息和阅读位置。" + i],
  }));
  const record = { device: { app: "web", build: 1990 }, seen: 1980, feed: { entries, released: { web: 2000 } } };
  await rpc("budget.changelog", { record });
  const page = (id, limit, from) => wire({ id, subscribe: { topic: "changelog", limit }, keyed: true, from });
  const first = await page(41, 30);
  const more = await page(42, 60, 41);
  assert.equal(more.from, 41, JSON.stringify(more).slice(0, 200));
  assert.ok(more.delta.every(op => !("set" in op && op.path[0] === "tabs")));
  const applied = await rpc("collections.applyKeyed", { value: first.value, ops: more.delta });
  const count = (v) => v.tabs.find(t => t.days.length).days.reduce((sum, d) => sum + d.entries.length, 0);
  assert.equal(count(first.value), 30);
  assert.equal(count(applied), 60);
  assert.deepEqual(applied, (await page(43, 60)).value);
  bar("changelog.pageMore", more, 32768);
});

test("a working agent emits one delta per changed activity line across a twenty-event turn", async () => {
  const key = "k1";
  const topic = { topic: "live", station, key };
  const push = (event) => rpc("budget.live", { station, event: { key, ...event } });
  await wire({ id: 51, subscribe: topic, keyed: true });
  const timeline = Array.from({ length: 160 }, (_, i) => ({
    at: new Date(now - (160-i) * 60000).toISOString(), kind: i % 2 ? "thinking" : "assistant",
    text: "检查目标工作区的同步状态。".repeat(10) + i,
  }));
  await push({ type: "timeline", start: 0, entries: timeline, usage: { modelCalls: 40, outputTokens: 16000 } });
  await push({ type: "steps", steps: [], phase: { phase: "working", elapsedMs: 40000 } });
  await push({ type: "work", tasks: [], plan: [] });
  await rpc("core.refreshTopic", { topic: "live" });
  const fresh = async () => {
    const frame = await wire({ id: 52, subscribe: topic, keyed: true });
    await rpc("core.wire", { msg: { id: 52, unsubscribe: true } });
    return frame;
  };
  let whole = await fresh();
  bar("live.snapshot", whole, 32768);
  let changed = 0;
  const step = (event) => ({ type: "step", event });
  const start = (id, kind, fields) => step({ kind: "start", id, step: kind, input: "", ...fields });
  const end = id => step({ kind: "end", id });
  const rate = tokensPerSecond => ({ type: "rate", tokensPerSecond });
  const entry = (i, e) => ({ type: "timeline", start: 160 + i, entries: [{ at: new Date(now + i*3000).toISOString(), ...e }] });
  const command = "pnpm exec tsgo --noEmit && node --test test/topic-bytes.test.ts";
  const tool = length => ({ tool: "Bash", input: JSON.stringify({ command: command.slice(0, length) }) });
  const turn = [
    start("s2","text"), rate(41), rate(44), end("s2"), rate(0), entry(0,{kind:"assistant",text:"先检查，再测量。"}),
    start("s3","tool",{tool:"Bash"}), start("s3","tool",tool(20)), start("s3","tool",tool(50)),
    start("s3","tool",tool(command.length)), end("s3"), entry(1,{kind:"tool_call",tool:"Bash",callId:"turn",text:tool(command.length).input}),
    {type:"work",tasks:[],plan:[]}, entry(2,{kind:"tool_result",tool:"Bash",callId:"turn",ok:true,text:"9 tests passed"}),
    start("s4","thinking"), rate(52), rate(55), end("s4"), rate(0), entry(3,{kind:"thinking",text:"已核对字节。"}),
  ];
  for (const [i, event] of turn.entries()) {
    await push(event);
    const frames = (await rpc("core.refreshTopic", { topic:"live" })).filter(f => f.id === 51);
    const current = await fresh();
    if (JSON.stringify(whole.value.activity) === JSON.stringify(current.value.activity)) {
      assert.equal(frames.length, 0, "unchanged line at event " + i);
    } else {
      changed++;
      assert.equal(frames.length, 1);
      bar("live.event." + i, frames[0], 4096);
    }
    whole = current;
  }
  assert.ok(changed >= 8, "changed lines " + changed + ": " + JSON.stringify(whole).slice(0, 220));
});

const snapshotKiB = {
  "chat six pages": 264,
  "chat compact six pages": 264,
  "vaultUses": 128,
  "jobLog 400": 96,
  "jobLog 300": 72,
  "drive": 72,
  // (its first window, 30 rows as the app asks them: real-size-asked.ts WINDOWS; the list of all of them, under the bar)
  "chats mine": 40,
  "history": 56,
  "chat": 56,
  "chat compact": 56,
  "chatLetters": 40,
};
const deltaKiB = {
  // (a list scrolled near its foot told a window a step more: the step's 20 rows, ~1 KB each, put in its days, never
  // the list whole again; a step of rows a screen holds is what the app needs the moment it comes)
  "chats mine/grown": 24,
  "chats/grown": 24,
  "chats grouped/grown": 24,
  "vaultUses/used": 128,
  "drive/file": 72,
  "chatLetters/letter": 40,
  "devices/device": 24,
  "connects/down": 24,
  "connect/session": 24,
  "connectCandidates/session": 24,
  "longJobs/down": 24,
  "chatThings/thing": 16,
  "chatThings q/thing": 16,
  "driveBrowse phone/file": 16,
  "driveBrowse columns/file": 16,
  "archive/down": 16,
  "notices/card": 16,
  "longJobs/job": 16,
  "resources/sample": 8,
  "connects mine/down": 8,
  "stationPart automaticDecisions/decided": 8,
};

// Captured from the generated real-size workspace. Text and identity tokens have been replaced
// with synthetic words of the same UTF-8 width. Each distinct scalar or subtree is stored once.
function loadCorpus() {
  const url = new URL("./parity-b6d2-budgets-fixture.json.gz", import.meta.url);
  const corpus = JSON.parse(gunzipSync(fs.readFileSync(url)));
  const expanded = [];
  for (const [kind, ...parts] of corpus.nodes) {
    if (kind === 0) expanded.push(parts[0]);
    else if (kind === 1) expanded.push(parts.map(i => expanded[i]));
    else {
      assert.equal(kind, 2);
      const obj = Object.create(null);
      for (let i = 0; i < parts.length; i += 2) obj[parts[i]] = expanded[parts[i + 1]];
      expanded.push({ ...obj });
    }
  }
  return { ...corpus, values: corpus.values.map(i => expanded[i]) };
}

function weighed(label, frame, limitKiB, tsBytes, first = false) {
  assert.ok(frame, label);
  const wireText = first ? frame.event : frame.wire;
  assert.equal(typeof wireText, "string", label);
  const size = Buffer.byteLength(wireText);
  if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ label, bytes: size, authenticatedBytes: Buffer.byteLength(frame.wire), tsBytes, limit: limitKiB * 1024 }));
  assert.ok(size <= limitKiB * 1024, `${label}: ${size} B exceeds ${limitKiB} KiB`);
  return JSON.parse(wireText);
}

test("real-size first frames, subscribed changes, and kept subscriptions fit their wire budgets", async () => {
  const corpus = loadCorpus();
  const { asked, causes, changed, first, initialBytes, kept, values } = corpus;
  const measured = new Set(Object.values(asked).map(a => a.topic));
  assert.deepEqual(Object.keys(corpus.unmeasured).sort(), corpus.topics.filter(t => !measured.has(t)).sort());
  const registry = fs.readFileSync(new URL("../packages/protocol/src/protocol.pion", import.meta.url), "utf8")
    .split("fn topic_spec_fields(")[1].split("\n}")[0];
  assert.deepEqual([...new Set([...registry.matchAll(/name == "([^"]+)"/g)].map(m => m[1]))].sort(), [...corpus.topics].sort());
  const changing = new Set(["live", ...changed.map(c => c.name)]);
  assert.deepEqual(Object.keys(corpus.still).sort(), Object.keys(asked).filter(n => !changing.has(n)).sort());
  assert.equal(Object.keys(asked).length, 92);
  assert.deepEqual(Object.keys(first).sort(), Object.keys(asked).sort());
  assert.equal(causes.length, 44);
  assert.equal(changed.length, 146);
  const replay = (name, base, next = [], keep = false) =>
    rpc("budget.replay", { topic: asked[name], first: values[base], next: next.map(i => values[i]), keep });
  for (const [name, base] of Object.entries(first)) {
    const [wireText] = await replay(name, base);
    const frame = weighed(name, wireText, snapshotKiB[name] ?? 32, initialBytes[name], true);
    assert.deepEqual(frame.value, values[base], name);
    assertCorpusShape(name, frame.value, corpus);
  }
  for (const { name, cause, base, next, tsBytes } of changed) {
    const label = `${name}/${cause}`;
    const [, ...frames] = await replay(name, base, next);
    assert.equal(frames.length, next.length);
    let held = values[base];
    for (const [i, wireText] of frames.entries()) {
      const m = weighed(label, wireText, deltaKiB[label] ?? 4, tsBytes[i]);
      held = "value" in m ? m.value : await rpc("collections.applyKeyed", { value: held, ops: m.delta });
      assert.deepEqual(held, values[next[i]], label);
    }
  }
  const keptNames = ["workspace", "stations", "stationNet", "profiles", "connects", "usage", "archive", "chat"];
  const names = Object.keys(asked).filter(name => keptNames.includes(asked[name].topic));
  const pairs = names.flatMap(name => ["host", "quota", "message", "minute"].map(cause => `${name}/${cause}`));
  assert.deepEqual(kept.map(k => `${k.name}/${k.cause}`).sort(), pairs.sort());
  for (const { name, cause, base, next } of kept) {
    const label = `${name}/${cause}/again`;
    const [, wireText] = await replay(name, base, [next], true);
    const m = weighed(label, wireText, 4);
    const old = values[base];
    const clean = asked[name].topic === "profiles" ? cleanProfiles(old) : old;
    const held = "same" in m ? old : "kept" in m ? await rpc("collections.applyKeyed", { value: clean, ops: m.delta }) : m.value;
    assert.deepEqual(held, values[next], label);
  }
});

function cleanProfiles({ machineLogins, manages, ...profile }) {
  for (const k of ["items", "profiles"]) {
    if (Array.isArray(profile[k])) profile[k] = profile[k].map(({ login, ...row }) => row);
  }
  return profile;
}

test("SQLite chat pages, the chat list, and chat search send populated authenticated frames within budget", async () => {
  // Keep 300 chat headers on disk. Only the first 30 list rows and eight search hits should reach the page.
  const add = db.raw.prepare(`INSERT INTO chat(station,id,archived,ord,thread,session,last_active,title,json)
                              VALUES (?,?,0,?,?,?,?,?,?)`);
  db.exec("BEGIN");
  for (let i = 0; i < 300; i++) {
    const id = `budget-row-${i}`;
    const session = i === 0 ? agent : id;
    const th = i === 0 ? thread : thread + i;
    const title = "迁移演练 " + i;
    const last = now - i * 60000;
    const row = { id, session, thread: th, title, lastActiveAt: last, mine: true, agents: [{ key: session, process: "running" }] };
    add.run(station, id, i, th, session, last, title, JSON.stringify(row));
  }
  db.exec("COMMIT");
  await wire({ id: 60, call: "chats.window", params: { scope: workspace, rows: 30 } });
  const list = await wire({ id: 61, subscribe: { topic: "chats", scope: workspace }, keyed: true });
  const search = await wire({ id: 62, subscribe: { topic: "chatSearch", scope: workspace, query: "迁移", limit: 8, station }, keyed: true });
  const chat = await wire({ id: 63, subscribe: { topic: "chat", station, thread }, keyed: true });
  for (const frame of [list, search, chat]) {
    assert.ok(Number.isInteger(frame.conn) && Number.isInteger(frame.authGen), JSON.stringify(frame).slice(0, 160));
  }
  const rows = list.value.days.flatMap(d => d.items);
  assert.equal(rows.length, 30);
  assert.equal(search.value.items.length, 8);
  assert.ok(chat.value.messages.length >= 20, JSON.stringify(chat.value).slice(0, 200));
  bar("native.chats", list, 32768);
  bar("native.chatSearch", search, 32768);
  bar("native.chat", chat, 56 * 1024);
});

test("load.cold_start_multi_account opens only the active database and serves its cached chats", async () => {
  const accounts = ["s2", "s1", "s3"].map(sub => ({
    sub, email: sub + "@example.com", name: sub, picture: "", access: "test-" + sub,
    refresh: "test-refresh-" + sub, access_expires: 2000000000, session: "test-session-" + sub,
  }));
  const files = new Map([["drive-kept", nodeSql(path.join(dir, "drive.sqlite"))]]);
  try {
    for (const account of accounts) {
      const name = "account-" + account.sub;
      const sql = nodeSql(path.join(dir, name + ".sqlite"));
      files.set(name, sql);
      await pion.call(sql, "l5real.initPionDb", {});
      const ws = "ws" + account.sub.slice(1);
      sql.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [JSON.stringify({
        user: { sub: account.sub, email: account.email }, workspaces: [{ id: ws, name: ws, role: "owner" }],
      })]);
      sql.run("INSERT INTO workspace(id,json) VALUES (?,?)", [ws, JSON.stringify({
        id: ws, name: ws, members: [], stations: [{ id: "st", name: "Station" }],
      })]);
    }
    const active = files.get("account-s2");
    for (let i = 0; i < 50; ++i) {
      const id = "c" + i, title = "Cached Chat " + i;
      active.run("INSERT INTO chat(station,archived,id,ord,session,title,json) VALUES ('ws2/st',0,?,?,?,?,?)",
        [id, i, id, title, JSON.stringify({ id, title, session: id, agents: [] })]);
    }
    const request = { id: 81, call: "chats.window", params: { stations: ["ws2/st"], limit: 50 } };
    await coldRuntime(dir, accounts, files, request);
    // The TS budget ends after data.chat(c0) and data.chat(c49). Count both native
    // keyed lookups on the file the runtime actually mounted. The wire page below
    // also exercises authorization, dispatch, and the full fifty-row window.
    let lookupReads = 0;
    const run = await coldRuntime(dir, accounts, files, request, async opens => {
      const mounted = opens.filter(name => name.startsWith("account-"));
      assert.deepEqual(mounted, ["account-s2"]);
      for (const id of ["c0", "c49"]) {
        const { ok, count } = await pion.call(files.get(mounted[0]), "budget.cachedChat", { station: "ws2/st", id });
        assert.equal(ok, id);
        lookupReads += count.statements;
      }
    });
    const readsToReady = run.startupReads + lookupReads;
    if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ coldStart: { opens: run.opens, readsToReady, startupReads: run.startupReads, lookupReads, wireReads: run.reads.length - run.startupReads, accountWrites: run.writes.filter(w => w.name.startsWith("account-")).length, writes: run.writes.length, page: run.frames.at(-1)?.id } }));
    assert.deepEqual(run.opens.filter(n => n.startsWith("account-")), ["account-s2"]);
    assert.equal(accounts.filter(a => !run.opens.includes("account-" + a.sub)).length, 2);
    assert.deepEqual(run.writes.filter(w => w.name.startsWith("account-")), []);
    assert.ok(run.writes.length <= 4 && readsToReady <= 60, JSON.stringify(run.reads));
    const frame = run.frames.find(m => m.id === 81);
    assert.ok(frame?.ok, JSON.stringify(frame));
    assert.deepEqual(new Set(frame.ok.rows.map(r => r.id)), new Set(Array.from({ length: 50 }, (_, i) => "c" + i)));
  } finally {
    for (const sql of files.values()) sql.close();
  }
});

test("a station shared delta and a renamed chat rebuild one visible row at three workspace and window sizes", async () => {
  const topic = { topic: "chats", scope: workspace };
  for (const [total, shown, twoDays] of [[300, 30, false], [900, 30, false], [300, 90, false], [300, 30, true]]) {
    const work = [];
    for (const shared of [false, true]) {
      await rpc("budget.open", { workspace, station, sub: "s1", email });
      db.exec("DELETE FROM chat");
      const insert = db.raw.prepare("INSERT INTO chat(station,archived,id,ord,thread,session,last_active,title,json) VALUES (?,0,?,?,?,?,?,?,?)");
      const targets = [];
      db.exec("BEGIN");
      for (let i = 0; i < total; i++) {
        const id = "row-" + i, last = now - i * 60000 - (twoDays && i >= shown / 2 ? 86400000 : 0);
        const row = { id, session: id, thread: i + 1, title: "Chat " + i, lastActiveAt: last, agents: [] };
        insert.run(station, id, i, i + 1, id, last, row.title, JSON.stringify(row));
        if (i === 4 || (twoDays && i === shown / 2 + 4)) targets.push(row);
      }
      db.exec("COMMIT");
      await wire({ id: 89, call: "chats.window", params: { rows: shown, scope: workspace } });
      const rows = (twoDays ? [...targets, ...targets] : targets).map((row, i) => ({ ...row, title: "Changed title " + i }));
      const samples = await rpc("budget.viewWork", { topic, rows, shared, now });
      assert.deepEqual(samples.map(s => s.indexed), twoDays ? [2 + shown / 2, shown / 2, 0, 0] : [1 + shown]);
      for (const [i, out] of samples.entries()) {
        const target = rows[i];
        if (process.env.CORE_PERF_PRINT) console.log(JSON.stringify({ viewWork: { total, shown, via: shared ? "sharedDelta" : "rename", ...out } }));
        assert.equal(out.keys, 1);
        assert.equal(out.made, 1);
        assert.equal(out.read, 1);
        assert.equal(out.reused, shown - 1);
        assert.ok(out.shared <= (twoDays ? 19 : 15) && out.diffed <= 4, JSON.stringify(out));
        assert.deepEqual(out.ops, [{ path: ["days"], key: ["daysAgo"], patch: twoDays ? i % 2 : 0, ops: [
          { path: ["items"], key: ["station", "id"], patch: [station, target.id], ops: [
            { path: ["title"], set: target.title },
          ] },
        ] }]);
        if (i === 0) work.push(out);
      }
    }
    for (const field of ["read", "made", "shared", "diffed"]) assert.ok(work[1][field] <= work[0][field], field);
  }
});

test("a chat reads its requested tail and forgets the row count when its last subscriber leaves", async () => {
  const target = { station, thread: 47 };
  const log = (name) => ({ id: 71, subscribe: { topic: name, ...target, compact: true } });
  const trace = [];
  const observed = {
    ...db,
    all(q, params) {
      const rows = db.all(q, params);
      if (/^SELECT n, json FROM entry WHERE/i.test(q)) trace.push(rows.length);
      return rows;
    },
  };
  const insert = db.raw.prepare("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)");
  db.exec("BEGIN");
  for (let n = 1; n <= 300; n++) {
    insert.run(
      station,
      target.thread,
      n,
      JSON.stringify({ ...target, n, kind: "message", authorKind: "person", author: email, ts: n + ".0", at: now + n, text: "Entry " + n }),
    );
  }
  db.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,300,?)", [
    station,
    target.thread,
    JSON.stringify({ id: target.thread, last: 300, read: 300, unread: 0 }),
  ]);
  db.exec("COMMIT");
  const session = "window-47";
  db.run("INSERT INTO chat(station,archived,id,session,thread,json,ord) VALUES (?,0,?,?,?,?,0)", [
    station,
    session,
    session,
    target.thread,
    JSON.stringify({ id: session, session, thread: target.thread }),
  ]);
  await rpc("budget.open", { workspace, station, email, sub: "s1" });
  await wire({ id: 72, call: "chat.window", params: { station, session, rows: 30 } });
  const bySession = await wire({ id: 71, subscribe: { topic: "chat", station, session } });
  assert.equal(bySession.value.messages.length, 30);
  await rpc("core.wire", { msg: { id: 71, unsubscribe: true } });
  const messageBytes = [];
  for (const rows of [30, null]) {
    if (rows) await wire({ id: 72, call: "chat.window", params: { ...target, rows } });
    trace.length = 0;
    const reply = (await pion.call(observed, "core.wire", { msg: log("chat") })).ok;
    messageBytes.push(Buffer.byteLength(JSON.stringify(reply.value.messages)));
    const wanted = rows ?? 50;
    assert.deepEqual(
      reply.value.messages.map((m) => m.seq),
      Array.from({ length: wanted }, (_, i) => 301 - wanted + i),
    );
    assert.deepEqual(trace, [wanted]);
    const extra = rows ? 20 : 50;
    trace.length = 0;
    const older = await pion.call(observed, "core.wire", {
      msg: { id: 73, call: "chat.older", params: { ...target, ...(rows ? { rows: extra } : {}) } },
    });
    assert.equal(older.ok.ok.more, true);
    const updated = (await pion.call(observed, "core.wire", { msg: { ...log("chat"), id: 74 } })).ok.value;
    assert.deepEqual(
      updated.messages.map((m) => m.seq),
      Array.from({ length: wanted + extra }, (_, i) => 301 - wanted - extra + i),
    );
    assert.deepEqual(trace.filter(Boolean), [extra]);
    await rpc("core.wire", { msg: { id: 74, unsubscribe: true } });
    await rpc("core.wire", { msg: { id: 71, unsubscribe: true } });
  }
  assert.ok(messageBytes[0] <= messageBytes[1] * 0.62, JSON.stringify(messageBytes));
});

test("cold chat and sub-chat pages batch moved links and read archived records only for a search", async () => {
  const parent = { station, thread: 4848 };
  const other = workspace + "/elm";
  const opened = Array.from({ length: 80 }, (_, i) => ({ session: "child-" + i, led: true }));
  const put = (st, archived, row) =>
    db.run("INSERT INTO chat(station,archived,id,session,thread,title,json,ord) VALUES (?,?,?,?,?,?,?,0)", [
      st,
      archived,
      row.id,
      row.session,
      row.thread,
      row.title,
      JSON.stringify(row),
    ]);
  db.exec("BEGIN");
  put(station, 0, { id: "parent", session: "parent", thread: parent.thread, title: "Leader", opened });
  const archivedBodies = new Set();
  for (const [i, { session }] of opened.entries()) {
    const row = {
      id: session,
      session,
      thread: 5000 + i,
      title: "Task " + i,
      last: { seq: 1, authorKind: "agent", author: session, text: i === 6 ? "locate this phrase" : "progress" },
      agents: [],
    };
    put(i === 0 ? other : station, Number(i >= 4), row);
    if (i >= 4) archivedBodies.add(JSON.stringify(row));
  }
  const move = (src, session, dest) => db.run("INSERT INTO moved(station,session,there_station) VALUES (?,?,?)", [src, session, dest]);
  move(station, "child-0", workspace + "/middle");
  move(workspace + "/middle", "child-0", other);
  move(station, "child-1", other);
  move(other, "child-1", station);
  put(station, 1, { id: "child-2", session: "duplicate", thread: 8999, title: "Older archived record" });
  db.exec("COMMIT");
  const measure = async (topic, id) => {
    await rpc("budget.open", { workspace, station, email, sub: "s1" });
    let archivedRead = 0,
      moveReads = 0,
      batches = 0,
      childQueries = 0;
    const observed = {
      ...db,
      all(query, args) {
        const rs = db.all(query, args);
        for (const r of rs) for (const v of r) if (archivedBodies.has(v)) archivedRead++;
        if (/\b(?:FROM|JOIN) moved\b/i.test(query)) moveReads++;
        if (/^WITH RECURSIVE opened_path/i.test(query)) batches++;
        if (/json_each\(\?1\) AS k CROSS JOIN chat/i.test(query)) childQueries++;
        return rs;
      },
    };
    const reply = await pion.call(observed, "core.wire", { msg: { id, subscribe: { ...parent, ...topic } } });
    return { value: reply.ok.value, archivedRead, moveReads, batches, childQueries };
  };
  for (let i = 0; i < 3; i++) {
    const read = await measure({ topic: "chat", compact: true }, 75);
    const items = read.value.opened;
    assert.equal(items.length, 80);
    assert.equal(read.archivedRead, 0);
    assert.equal(read.batches, 1);
    assert.ok(read.moveReads < 10, "move reads: " + read.moveReads);
    assert.equal(items.find((r) => r.session === "child-0").station, other);
    assert.equal(items.find((r) => r.session === "child-1").station, station);
    assert.ok(items.slice(4).every((r) => r.archived));
    for (const [i, { session }] of opened.entries()) assert.equal(items.find((r) => r.session === session).title, "Task " + i);
    assert.ok(read.childQueries >= 1 && read.childQueries <= 2);
  }
  const all = await measure({ topic: "chatSubchats", q: "" }, 76);
  assert.equal(all.value.items.length, 80);
  assert.equal(all.archivedRead, 0);
  const search = await measure({ topic: "chatSubchats", q: "locate" }, 77);
  assert.deepEqual(
    search.value.items.map((i) => [i.session, i.archived]),
    [["child-6", true]],
  );
  assert.ok(search.archivedRead > 0);
});

test("the first settings subscriptions answer before cache.usage on a device holding chat logs", async () => {
  const sub = "s1";
  const accounts = [
    {
      sub,
      email,
      name: "Lin",
      picture: "",
      access: "test-access",
      refresh: "test-refresh",
      access_expires: 2000000000,
      session: "test-session",
    },
  ];
  const drive = nodeSql(path.join(dir, "settings-drive.sqlite"));
  const account = nodeSql(path.join(dir, "settings-account.sqlite"));
  try {
    await pion.call(account, "l5real.initPionDb", {});
    account.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [
      JSON.stringify({
        user: { sub, email },
        workspaces: [{ id: workspace, name: "Example", role: "owner" }],
      }),
    ]);
    account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
      workspace,
      JSON.stringify({ id: workspace, name: "Example", members: [], stations: [{ id: "maple", name: "Maple" }] }),
    ]);
    account.exec("BEGIN");
    for (let id = 100; id < 140; id++) {
      account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,10,?)", [
        station,
        id,
        JSON.stringify({ id, title: "Chat " + id, sessions: [{ session: "s" + id }] }),
      ]);
      for (let n = 1; n <= 10; n++) {
        account.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
          station,
          id,
          n,
          JSON.stringify({ kind: "message", n, text: "x".repeat(200) }),
        ]);
      }
    }
    account.exec("COMMIT");
    const topics = [
      { topic: "workspace", workspace },
      { topic: "stations", scope: workspace },
      { topic: "connects", scope: workspace, mine: false },
      { topic: "vaults", workspace },
      { topic: "profiles", scope: workspace },
    ];
    const requests = [{ id: 20, call: "cache.usage", params: {} }, ...topics.map((subscribe, i) => ({ id: 21 + i, subscribe }))];
    const files = new Map([
      ["drive-kept", drive],
      ["account-s1", account],
    ]);
    const { frames } = await coldRuntime(dir, accounts, files, requests);
    const answered = new Map();
    for (const f of frames) {
      if (f.id >= 20 && f.id <= 25 && !answered.has(f.id) && ("value" in f || "ok" in f || "error" in f)) {
        assert.ok(!f.error, JSON.stringify(f));
        answered.set(f.id, f);
      }
    }
    assert.deepEqual([...answered.keys()].sort(), [20, 21, 22, 23, 24, 25]);
    assert.equal([...answered.keys()].at(-1), 20, JSON.stringify([...answered.keys()]));
    assert.ok(answered.get(20).ok.chats.length >= 40);
    const target = { station, thread: 100 };
    const changes = [
      { id: 31, subscribe: { topic: "chat", ...target } },
      { id: 32, call: "prefs.set", params: { workspace: "w2", offlineFiles: true } },
      { id: 33, call: "client.focus", params: { visible: true, focused: true, workspace } },
      { id: 34, subscribe: { topic: "chatJobs", station, session: "s100", summary: true, compact: true } },
      { id: 35, call: "chat.place", params: target },
      { id: 36, call: "client.focus", params: { chat: { ...target, session: "s100", end: true, seen: 10 } } },
      { id: 37, call: "prefs.set", params: { chatTabs: { [station + ":100"]: { tabs: ["jobs"], active: "jobs" } } } },
      "wake",
    ];
    const switched = await coldRuntime(dir, accounts, files, changes);
    const chatFrames = switched.frames.filter((f) => f.id === 31);
    assert.equal(chatFrames[0].value.messages.length, 10);
    const recordReads = (a, b) =>
      switched.reads.slice(switched.requestsAt[a], switched.requestsAt[b]).filter((q) => /^SELECT n, json FROM entry/i.test(q));
    assert.deepEqual(recordReads(1, 6), []);
    assert.deepEqual(recordReads(6, 7), []);
    const chatLookups = (step) => switched.reads.slice(switched.requestsAt[step], switched.requestsAt[step + 1])
      .filter(q => /FROM chat WHERE station = \? AND (?:archived = [01] AND )?thread = \?/i.test(q));
    assert.deepEqual(chatLookups(1), []);
    assert.ok(chatLookups(6).length > 0, "chatTabs evaluates the subscribed chat");
    assert.ok(chatFrames.length === 2 && JSON.stringify(chatFrames[1]).includes("jobs"), JSON.stringify(chatFrames.slice(1)));
  } finally {
    drive.close();
    account.close();
  }
});

test("the first unread or saved entry opens with a full page on either side at either requested size", async () => {
  const target = { station, thread: 478 };
  for (let n = 1; n <= 120; n++) {
    db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
      station,
      target.thread,
      n,
      JSON.stringify({ ...target, n, kind: "message", authorKind: "person", author: email, text: "entry " + n }),
    ]);
  }
  for (const [read, place, at, first, last] of [
    [100, 40, 101, 51, 120],
    [120, 40, 40, 1, 89],
    [120, 121, null, null, 120],
  ]) {
    const summary = { id: target.thread, last: 120, read, unread: 120 - read };
    db.run("INSERT OR REPLACE INTO thread(station,id,listed,last,read,unread,json) VALUES (?,?,1,120,?,?,?)", [
      station,
      target.thread,
      read,
      summary.unread,
      JSON.stringify(summary),
    ]);
    for (const rows of [30, null]) {
      await rpc("budget.open", { workspace, station, email, sub: "s1" });
      await wire({ id: 70, call: "chat.place", params: { ...target, seq: place, offset: 3.5 } });
      if (rows !== null) await wire({ id: 72, call: "chat.window", params: { ...target, rows } });
      const { value } = await wire({ id: 71, subscribe: { topic: "chat", ...target } });
      assert.deepEqual([value.at ?? null, value.atOffset ?? null], [at, at === 40 ? 3.5 : null]);
      const start = first ?? 121 - (rows ?? 50);
      assert.deepEqual(
        value.messages.map((m) => m.seq),
        Array.from({ length: last - start + 1 }, (_, i) => start + i),
      );
    }
  }
});

test("unread and saved anchors at the tail follow new entries past the opening page", async () => {
  for (const [thread, unread] of [[479, true], [480, false]]) {
    const target = { station, thread };
    const read = unread ? 389 : 400;
    db.run("INSERT INTO thread(station,id,listed,last,read,unread,json) VALUES (?,?,1,400,?,?,?)", [
      station, thread, read, 400 - read, JSON.stringify({ id: thread, last: 400, read, unread: 400 - read }),
    ]);
    await rpc("budget.open", { workspace, station, email, sub: "s1" });
    const append = (first, last) => rpc("budget.entries", {
      thread, last, entries: Array.from({ length: last - first + 1 }, (_, i) => ({
        thread, n: first + i, kind: "message", authorKind: "person", author: email, text: "Line " + (first + i),
      })),
    });
    await append(1, 400);
    await wire({ id: 1, call: "chat.place", params: { ...target, seq: unread ? 42 : 390, offset: 3.5 } });
    const check = async (id, first, last) => {
      const { value } = await wire({ id, subscribe: { topic: "chat", ...target } });
      assert.equal(value.at, 390);
      assert.equal(value.atOffset ?? null, unread ? null : 3.5);
      assert.equal(value.newer, false);
      assert.deepEqual(value.messages.map(m => m.seq), Array.from({ length: last - first + 1 }, (_, i) => first + i));
    };
    await check(2, 340, 400);
    await append(401, 445);
    await check(3, 340, 445);
    await wire({ id: 4, call: "chat.older", params: { ...target, rows: 5 } });
    await check(5, 335, 445);
  }
});

test("an older page made entirely of edits keeps its boundary for the next page", async () => {
  const target = { station, thread: 481 };
  await rpc("budget.open", { workspace, station, email, sub: "s1" });
  await rpc("budget.entries", { ...target, last: 150, entries: Array.from({ length: 150 }, (_, i) => ({
    ...target, n: i + 1, kind: i >= 50 && i < 100 ? "edit" : "message", text: "Line " + (i + 1),
  })) });
  const sub = async (id) => (await wire({ id, subscribe: { topic: "chat", ...target } })).value;
  assert.equal((await sub(1)).messages[0].seq, 101);
  const older = async (id) => (await wire({ id, call: "chat.older", params: target })).ok.more;
  assert.equal(await older(2), true);
  assert.equal((await sub(3)).messages[0].seq, 101);
  assert.equal(await older(4), false);
  const visible = (await sub(5)).messages.map(m => m.seq);
  assert.deepEqual(visible, Array.from({ length: 100 }, (_, i) => i < 50 ? i + 1 : i + 51));
});

test("a cold chat reads its station part, its own profiles, and only replacement ids on another station", async () => {
  const id = 474;
  const ownProfile = { id: "profile-one", name: "Own account", runtime: "claude" };
  const large = "OVERVIEW-ONLY-" + "a".repeat(12000);
  const ignored = { id: "unrelated", name: large, runtime: "codex" };
  const key = "agent-474";
  const there = workspace + "/elsewhere";
  const doc = { id: "maple", profiles: [ownProfile, ignored], connects: [], ballast: large };
  const foreign = { copies: { formerly: ["retired"] }, profiles: [ignored], ballast: large };
  const save = (address, data) =>
    db.run("INSERT OR REPLACE INTO station(address,kind,json) VALUES (?,'overview',?)", [address, JSON.stringify(data)]);
  save(station, doc);
  save(there, foreign);
  const row = { id: key, thread: id, session: key, agents: [{ key, profile: ownProfile.id, runtime: "claude" }] };
  db.run("INSERT INTO chat(station,archived,id,session,thread,json,ord) VALUES (?,0,?,?,?,?,0)", [station, key, key, id, JSON.stringify(row)]);
  const link = "https://app.still.fail/o/" + workspace + "/retired/CHAT%2F22";
  db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,1,?)", [station, id, JSON.stringify({ n: 1, kind: "message", text: link })]);
  db.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,2,?)", [station, id,
    JSON.stringify({ n: 2, kind: "message", authorKind: "ember", author: "station", ts: "t2",
      text: "⚠️ 账号认证失败：重新登录", profile: ownProfile.id }),
  ]);
  const read = async () => {
    const leaked = [],
      queries = [];
    const observed = {
      ...db,
      all(q, params) {
        const rows = db.all(q, params);
        for (const r of rows) if (r.some((v) => typeof v === "string" && v.includes(large))) leaked.push(q);
        queries.push(q);
        return rows;
      },
    };
    const ask = async (msg) => (await pion.call(observed, "core.wire", { msg })).ok;
    const { value } = await ask({ id: 83, subscribe: { topic: "chat", station, thread: id } });
    assert.equal(value.agents[0].profile.name, ownProfile.name);
    assert.equal(value.messages[0].text, link);
    assert.ok(value.messages[1].notice.words.includes(ownProfile.name), value.messages[1].notice.words);
    const dest = await ask({ id: 84, call: "link.parse", params: { url: link } });
    assert.equal(dest.ok?.station, "elsewhere", JSON.stringify(dest));
    assert.deepEqual(leaked, []);
    await rpc("core.wire", { msg: { id: 83, unsubscribe: true } });
    return { value, queries };
  };
  await rpc("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
  const kept = await read();
  assert.equal(kept.queries.filter((q) => q.includes("FROM station_part_profiles") && q.includes("profiles ->")).length, 1);
  const older = () =>
    db.exec(`
    DROP TRIGGER station_part_put;
    DROP TRIGGER station_part_set;
    CREATE TRIGGER station_part_put AFTER INSERT ON station WHEN new.kind='overview'
      BEGIN INSERT OR REPLACE INTO station_part(address,part) VALUES(new.address,'{}'); END;
    CREATE TRIGGER station_part_set AFTER UPDATE OF json ON station WHEN new.kind='overview'
      BEGIN INSERT OR REPLACE INTO station_part(address,part) VALUES(new.address,'{}'); END;
    DELETE FROM station_part;
    INSERT INTO station_part(address,part) SELECT address,'{}' FROM station WHERE kind='overview';`);
  older();
  db.exec("ALTER TABLE station_part DROP COLUMN chat");
  await rpc("budget.open", { workspace, station, email, sub: "s1", openAccount: true });
  assert.equal(db.all("SELECT count(*) FROM station_part WHERE chat IS NULL")[0][0], 0);
  assert.deepEqual((await read()).value, kept.value);
  older();
  db.run("UPDATE station_part_profiles SET profiles=NULL WHERE address=?", [station]);
  assert.deepEqual((await read()).value, kept.value);
});

test("settings pages answer without whole overviews and keep their SQL counts at five times the logs", async () => {
  const account = nodeSql(path.join(dir, "settings-pages.sqlite"));
  try {
    await pion.call(account, "l5real.initPionDb", {});
    const large = "only in whole overview";
    const overview = {
      id: "maple",
      name: "Maple",
      online: true,
      ballast: large,
      software: { updatable: true, newer: true, channel: "beta", version: "1", latest: "2" },
      profiles: [{ id: "p", name: "Profile", runtime: "claude" }],
      connects: [{ id: "c", kind: "slack" }],
      automaticDecisions: { settings: {} },
      archiving: {},
    };
    account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
      workspace,
      JSON.stringify({ id: workspace, name: "Example", role: "owner", stations: [{ id: "maple", name: "Maple" }] }),
    ]);
    account.run("INSERT INTO station(address,kind,json) VALUES (?,'overview',?)", [station, JSON.stringify(overview)]);
    const groups = [
      ["workspace", "stations", "connects", "vaults", "profiles"],
      ["stations", "connects"],
      ["mine"],
      ["connect"],
      ["stations"],
      ["profiles"],
      ["vaults"],
      ["settings", "automaticDecisions"],
      ["settings", "archiving"],
      ["archive"],
      ["stationUpdates"],
      ["usage"],
    ];
    const topic = (k) =>
      k === "mine"
        ? { topic: "connects", mine: true, scope: workspace }
        : ["archiving", "automaticDecisions"].includes(k)
          ? { topic: "stationPart", station, scope: workspace, part: k }
          : k === "workspace" || k === "vaults"
            ? { topic: k, workspace }
            : k === "connect"
              ? { topic: k, id: "c", station, scope: workspace }
              : { topic: k, scope: workspace, ...(k === "usage" ? { days: 7 } : {}) };
    const start = () => pion.call(account, "budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    const reads = async (group) => {
      await start();
      const full = [];
      let statements = 0;
      const observed = {
        ...account,
        all(q, args) {
          const rows = account.all(q, args);
          if (rows.some((r) => r.some((v) => typeof v === "string" && v.includes(large)))) full.push(q);
          assert.doesNotMatch(q, /\b(?:FROM|JOIN) part\b/i);
          return rows;
        },
      };
      for (const [i, k] of group.entries()) {
        const { ok: frame, count } = await pion.call(observed, "core.wire", { msg: { id: 90 + i, subscribe: topic(k) } });
        assert.ok(frame && "value" in frame, JSON.stringify([k, frame]));
        if (k === "stationUpdates") assert.equal(frame.value.offered, 1);
        statements += count.statements;
      }
      return { full, statements };
    };
    // As on an existing device, populate the station-fit and profile-row projections before restarting.
    await reads(groups[0]);
    const one = [],
      five = [];
    for (const [from, to, results] of [
      [0, 12, one],
      [12, 60, five],
    ]) {
      account.exec("BEGIN");
      for (let id = from; id < to; id++) {
        account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,4,?)", [station, id, JSON.stringify({ id, last: 4 })]);
        for (let n = 1; n <= 4; n++)
          account.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
            station,
            id,
            n,
            JSON.stringify({ n, kind: "message", text: "line" }),
          ]);
      }
      account.exec("COMMIT");
      for (const group of groups) results.push(await reads(group));
    }
    assert.deepEqual(
      five.map((r) => r.statements),
      one.map((r) => r.statements),
    );
    assert.deepEqual(
      one.flatMap((r, i) => r.full.map((q) => [groups[i], q])),
      [],
    );
    assert.ok(five.every((r) => r.full.length === 0));
  } finally {
    account.close();
  }
});

test("station updates keep dismissed releases on current and older projection schemas", async () => {
  const account = nodeSql(path.join(dir, "dismissed.sqlite"));
  try {
    await pion.call(account, "budget.open", { workspace, station, email, sub: "s1", openAccount: true });
    account.run("INSERT OR REPLACE INTO workspace(id,json) VALUES (?,?)", [
      workspace, JSON.stringify({ id: workspace, role: "owner", stations: [{ id: "maple" }] }),
    ]);
    const software = { updatable: true, newer: true, channel: "beta", version: "1", latest: "2" };
    const put = (fields) => account.run("INSERT OR REPLACE INTO station(address,kind,json) VALUES (?,'overview',?)", [
      station, JSON.stringify({ id: "maple", online: true, ...fields }),
    ]);
    let id = 1;
    const offered = async () => {
      const { ok } = await pion.call(account, "core.wire", { msg: { id: id++, subscribe: { topic: "stationUpdates", scope: workspace } } });
      return ok.value.offered;
    };
    for (const old of [false, true]) {
      if (old) account.exec("ALTER TABLE station_part RENAME COLUMN software TO old_software");
      put({ software });
      assert.equal(await offered(), 1);
      put({ software, dismissedUpdate: "beta:2" });
      assert.equal(await offered(), 0);
      put({ overview: { software, dismissedUpdate: "beta:2" } });
      assert.equal(await offered(), 0);
    }
  } finally {
    account.close();
  }
});

test("the cold chat screen writes after its four values and costs the same at five times the chats", async () => {
  const accounts = windowAccounts();
  const requests = [
    { id: 42, call: "chat.window", params: { station, thread: 7, rows: 30 } },
    { id: 43, subscribe: { topic: "chat", station, thread: 7 } },
    { id: 44, subscribe: { topic: "draft", station, chat: "k" } },
    { id: 45, subscribe: { topic: "stations", scope: workspace } },
    { id: 46, subscribe: { topic: "chatJobs", station, session: "k", summary: true, compact: true } },
    { id: 47, call: "prefs.get", params: {} },
  ];
  const work = [];
  for (const count of [8, 40]) {
    const drive = nodeSql(path.join(dir, "cold-drive-" + count + ".sqlite"));
    const account = nodeSql(path.join(dir, "cold-account-" + count + ".sqlite"));
    try {
      await pion.call(account, "l5real.initPionDb", {});
      account.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [
        JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, name: "Example", role: "owner" }] }),
      ]);
      account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
        workspace,
        JSON.stringify({ id: workspace, name: "Example", stations: [{ id: "maple", name: "Maple" }] }),
      ]);
      account.exec("BEGIN");
      for (let id = 0; id < count; id++) {
        const row = { id: "k" + id, session: id === 7 ? "k" : "k" + id, title: "Chat " + id, thread: id };
        account.run("INSERT INTO chat(station,archived,id,session,thread,title,json,ord) VALUES (?,0,?,?,?,?,?,?)", [
          station,
          row.id,
          row.session,
          id,
          row.title,
          JSON.stringify(row),
          id,
        ]);
        account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,?,1,6,?)", [
          station,
          id,
          JSON.stringify({ id, last: 6, sessions: [{ session: row.session }] }),
        ]);
        for (let n = 1; n <= 6; n++)
          account.run("INSERT INTO entry(station,thread,n,json) VALUES (?,?,?,?)", [
            station,
            id,
            n,
            JSON.stringify({ n, thread: id, kind: "message", authorKind: "agent", author: row.session, text: "**Line** " + n }),
          ]);
      }
      account.exec("COMMIT");
      const files = new Map([
        ["drive-kept", drive],
        ["account-s1", account],
      ]);
      const storage = fs.mkdtempSync(path.join(dir, "cold-storage-"));
      const samples = [];
      for (const warm of [false, true]) {
        const run = await coldRuntime(dir, accounts, files, requests, undefined, storage);
        for (let id = 43; id <= 46; id++)
          assert.ok(
            run.frames.some((f) => f.id === id && "value" in f),
            "missing " + id,
          );
        assert.equal(run.frames.find((f) => f.id === 43).value.messages.length, 6);
        assert.deepEqual(
          run.writes.slice(run.writesAt[0], run.writesAt[5]).map((w) => w.sql),
          [],
        );
        const reads = run.reads.slice(run.requestsAt[0], run.requestsAt[5]);
        if (warm) assert.ok(reads.filter((q) => /\bFROM md_kept\b/i.test(q)).length <= 1);
        assert.ok(account.all("SELECT count(*) FROM md_kept")[0][0] > 0);
        samples.push(reads.length);
      }
      work.push(samples);
    } finally {
      drive.close();
      account.close();
    }
  }
  assert.deepEqual(work[1], work[0]);
});

function windowAccounts() {
  return [
    {
      sub: "s1",
      email,
      name: "Lin",
      picture: "",
      access: "test-access",
      refresh: "test-refresh",
      access_expires: 2000000000,
      session: "test-session",
    },
  ];
}

test("a native wake flushes Markdown before older grows from the shown boundary and caps the opposite end", async () => {
  const account = nodeSql(path.join(dir, "window-wake.sqlite"));
  const drive = nodeSql(path.join(dir, "window-wake-drive.sqlite"));
  try {
    await pion.call(account, "l5real.initPionDb", {});
    account.run("INSERT INTO account_doc(name,json) VALUES ('me',?)", [
      JSON.stringify({ user: { sub: "s1", email }, workspaces: [{ id: workspace, role: "owner" }] }),
    ]);
    account.run("INSERT INTO workspace(id,json) VALUES (?,?)", [
      workspace, JSON.stringify({ id: workspace, stations: [{ id: "maple", name: "Maple" }] }),
    ]);
    const target = { station, thread: 7 };
    account.run("INSERT INTO thread(station,id,listed,last,json) VALUES (?,7,1,400,?)", [
      station, JSON.stringify({ id: 7, last: 400 }),
    ]);
    const insert = account.raw.prepare("INSERT INTO entry(station,thread,n,json) VALUES (?,7,?,?)");
    account.exec("BEGIN");
    for (let n = 1; n <= 400; n++) {
      const text = (n <= 370 ? "Long line\n".repeat(12) : "**Short** ") + n;
      insert.run(station, n, JSON.stringify({ n, kind: "message", authorKind: "agent", author: "bot", text, ts: String(n) }));
    }
    account.exec("COMMIT");
    const sub = (id) => ({ id, subscribe: { topic: "chat", ...target } });
    const call = (id, name, params = {}) => ({ id, call: "chat." + name, params: { ...target, ...params } });
    const run = await coldRuntime(dir, windowAccounts(), new Map([["drive-kept", drive], ["account-s1", account]]), [
      call(1, "window", { rows: 30 }), sub(2), "wake", call(3, "older", { rows: 20 }), sub(4),
      call(5, "older"), call(6, "older"), call(7, "older"), sub(8), call(9, "newer"), sub(10),
    ], undefined, fs.mkdtempSync(path.join(dir, "wake-storage-")));
    const wake = run.writes.slice(run.writesAt[2], run.writesAt[3]);
    for (const table of ["log_use", "md_kept"]) assert.ok(wake.some(w => w.sql.includes("INTO " + table)), table);
    for (const [id, first, last, newer] of [[2,371,400,false], [4,351,400,false], [8,201,350,true], [10,251,400,false]]) {
      const value = run.frames.find(f => f.id === id && "value" in f)?.value;
      assert.ok(value, "missing chat " + id);
      assert.deepEqual(value.messages.map(m => m.seq), Array.from({length: last - first + 1}, (_, i) => first + i));
      assert.equal(value.newer, newer);
    }
    const bodyReads = run.reads.slice(run.requestsAt[3], run.requestsAt[5]).filter(q => /^SELECT n, json FROM entry WHERE/i.test(q));
    assert.equal(bodyReads.length, 1, bodyReads.join("\n"));
  } finally {
    account.close();
    drive.close();
  }
});

function sequences(first, last) {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function assertChatWindow(value, first, last, newer) {
  assert.deepEqual(value.messages.map(m => m.seq), sequences(first, last));
  assert.equal(value.newer, newer);
}

test("an offline native chat jumps to its locally complete latest page", async () => {
  const target = { station, thread: 483 };
  const drive = nodeSql(path.join(dir, "offline-latest-drive.sqlite"));
  try {
    await rpc("budget.open", { workspace, station, email, sub: "s1" });
    const ns = [...sequences(260, 319), ...sequences(351, 400)];
    const entries = ns.map(n => ({ ...target, n, kind: "message", text: "Line " + n }));
    assert.equal(await rpc("budget.entries", { ...target, last: 400, entries }), ns.length);
    const sub = id => ({ id, subscribe: { topic: "chat", ...target } });
    const files = new Map([["drive-kept", drive], ["account-s1", db]]);
    const { frames } = await coldRuntime(dir, windowAccounts(), files, [
      { id: 1, call: "chat.place", params: { ...target, seq: 310, offset: 2 } }, sub(2),
      { id: 3, call: "chat.latest", params: target }, sub(4),
    ], undefined, fs.mkdtempSync(path.join(dir, "offline-latest-")));
    const opening = frames.find(f => f.id === 2 && f.value).value;
    assert.equal(opening.at, 310);
    assertChatWindow(opening, 260, 319, true);
    const reply = frames.find(f => f.id === 3);
    assert.equal(reply?.ok, null, JSON.stringify(reply));
    assertChatWindow(frames.find(f => f.id === 4 && f.value).value, 351, 400, false);
  } finally {
    drive.close();
  }
});
