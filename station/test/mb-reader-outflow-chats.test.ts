// The chats a Comma connect sends of the workspace (`outflowChats`) by the reader (stillfail-pion
// read/pool.ts MOVED) as the worker reads them, on the same data: chats working, done
// and unread by who started them, needing a card's assignee or whoever started it, failed, archived, a Slack thread
// named by its first line, one a Comma Router wrote in, one of another workspace; all since a time, or pages of them
// by their cursor, with and without where the session pages are, of the home workspace and of another; before the
// chats' order is prepared (the pool prepares it and asks again).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { REFERENCE, readersOf } from "./reference.ts";

const binary = pionBinary();

test("the reader reads the chats a Comma connect sends as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-outflow-chats-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [{ id: "team", slack: { team: { id: "T1", name: "Team" } } }] }));
  writeFileSync(join(data, "slack-names.json"), JSON.stringify({ "u:T1:U1": { person: { name: "Ann", email: "Ann@X" } } }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const session = (key: string, extra: Record<string, unknown> = {}) =>
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 1, ...extra } as Parameters<Store["insertSession"]>[0]);
  let ts = 0;
  const say = (t: number, kind: "person" | "agent", author: string, text: string, at: number, extra: Record<string, unknown> = {}) => {
    store.insertMessage({ ...newMessage(t, String(++ts), kind, author, text), at, ...extra } as ReturnType<typeof newMessage>);
    return Number(db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t)!.n);
  };
  const turn = (id: string, key: string, started: number, ended: number | null, outcome: string | null, declared: string | null, extra = "") =>
    db.prepare(`INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,need,detail${extra ? ",about_thread,about_n,about_ts" : ""}) VALUES (?,?,'input',?,?,?,?,?,?${extra ? ",?,?,'x'" : ""})`)
      .run(...[id, key, started, ended, outcome, declared, declared === "need_help" ? " a key " : null, outcome === "failed" ? "  it broke\nwhy" : null, ...(extra ? extra.split(",").map(Number) : [])]);
  const chat = (key: string, title: string | null, members: string[], by: string | null = "p@x") => {
    const id = store.openThread("ember", "CHAT", key, title, by).id;
    for (const m of members) store.joinThread(id, m, "ember");
    return id;
  };
  for (const key of ["work", "done", "need", "card", "fail", "arch", "router"]) session(key, { createdBy: "p@x" });
  session("far", { ws: "w2" });
  session("slacky", { connect: "team", createdBy: "slack:team:U1" });
  session("a b/é?", { createdBy: "p@x" });
  const work = chat("work", "Working", ["work", "far", "a b/é?"]);
  turn("w0", "a b/é?", 1150, null, null, null);
  say(work, "person", "p@x", "go", 1000);
  turn("w1", "work", 1100, null, null, null);
  const done = chat("done", "Done", ["done"]);
  say(done, "person", "p@x", "please", 1000);
  say(done, "agent", "done", "done it", 1200);
  turn("d1", "done", 1100, 1300, "completed", "all_done");
  const need = chat("need", null, ["need"]);
  say(need, "agent", "need", "need a key", 1500);
  turn("n1", "need", 1400, 1600, "completed", "need_help");
  const card = chat("card", "Card", ["card", "need"]);
  const asked = say(card, "agent", "card", "pick", 1700, { card: { type: "options", options: [{ label: "Ship", recommended: true }], assignee: "  Boss@X " } });
  turn("c1", "card", 1650, 1750, "completed", "need_decision", `${card},${asked}`);
  session("secret", { createdBy: "p@x" });
  const secretChat = chat("secret", "Secret", ["secret"]);
  say(secretChat, "agent", "secret", "approve vault", 1760, { card: { vault: { request: "req_1" }, assignee: " Sec@X " } });
  turn("s1", "secret", 1755, 1780, "completed", "need_help");
  const fail = chat("fail", "Fail", ["fail"], null);
  say(fail, "person", "q@x", "try", 1800);
  turn("f1", "fail", 1800, 1900, "failed", null);
  const arch = chat("arch", "Archived", ["arch"]);
  say(arch, "person", "p@x", "old", 2000);
  say(arch, "agent", "arch", "done before it went", 2040);
  db.prepare("UPDATE threads SET hidden_at = 2100 WHERE id = ?").run(arch);
  turn("a1", "arch", 2000, 2050, "completed", "all_done");
  const router = chat("router", "Router", ["router"]);
  say(router, "person", "slack:team:R1", "do this", 2200);
  db.prepare("INSERT INTO comma_router_connects (thread, connect, at) VALUES (?, 'st1/team', 2200)").run(router);
  db.prepare("INSERT INTO comma_task_participants (thread, connect, email, at) VALUES (?, 'st1/team', 'alice@x', 2200)").run(router);
  db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 99, 1)").run(router);
  turn("r1", "router", 2200, 2300, "completed", "all_done");
  const slack = store.openThread("slack:T1", "C1", "1.1", null, null).id;
  store.joinThread(slack, "slacky", "team");
  say(slack, "person", "U1", "<@U9>  first   line\nmore", 2400);
  const far = chat("far", "Far", ["far"]);
  say(far, "person", "z@x", "elsewhere", 2500);
  for (const key of ["ansCard", "closedCard", "ansNeed", "ansSysCard"]) session(key, { createdBy: "p@x" });
  const ansCard = chat("ansCard", "Answered Card", ["ansCard"]);
  const ansCardN = say(ansCard, "agent", "ansCard", "pick", 2600, { card: { type: "options", options: [{ label: "Go" }], assignee: "boss@x" } });
  turn("ac1", "ansCard", 2590, 2610, "completed", "need_decision", `${ansCard},${ansCardN}`);
  say(ansCard, "person", "boss@x", "Go", 2620);
  const closedCard = chat("closedCard", "Closed Card", ["closedCard"]);
  const closedCardN = say(closedCard, "agent", "closedCard", "pick", 2700, { card: { type: "options", options: [{ label: "Skip", action: "close" }], assignee: "boss@x" } });
  turn("cc1", "closedCard", 2690, 2710, "completed", "need_decision", `${closedCard},${closedCardN}`);
  db.prepare("INSERT INTO closed_cards(thread, n, viewer, at) VALUES (?, ?, 'boss@x', 2720)").run(closedCard, closedCardN);
  const ansNeed = chat("ansNeed", "Answered Need", ["ansNeed"]);
  const ansNeedN = say(ansNeed, "agent", "ansNeed", "which env?", 2800);
  turn("an1", "ansNeed", 2790, 2810, "completed", "need_help", `${ansNeed},${ansNeedN}`);
  say(ansNeed, "person", "p@x", "prod", 2820);
  const ansSysCard = chat("ansSysCard", "Answered With System Card", ["ansSysCard"]);
  say(ansSysCard, "agent", "ansSysCard", "approve vault", 2900, { card: { vault: { request: "req_2" }, assignee: "sec2@x" } });
  const ansSysOptN = say(ansSysCard, "agent", "ansSysCard", "pick too", 2910, { card: { type: "options", options: [{ label: "Yes" }], assignee: "boss@x" } });
  turn("as1", "ansSysCard", 2890, 2920, "completed", "need_decision", `${ansSysCard},${ansSysOptN}`);
  say(ansSysCard, "person", "boss@x", "Yes", 2930);
  const worker = new Readers(data, 1, REFERENCE);
  const program = readersOf(data, binary);
  const read = (r: Readers, op: string, args: unknown, lang: "zh" | "en") => r.read(op, args, lang).then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const pages = { origin: "https://app.x", workspace: "home ws", station: "st1" };
  const all = async (r: Readers) => {
    const out: unknown[] = [];
    for (const lang of ["zh", "en"] as const) {
      for (const since of [0, 1650, 99999, "x"]) {
        out.push(await read(r, "outflowChats", { since }, lang));
        out.push(await read(r, "outflowChats", { since, pages }, lang));
        out.push(await read(r, "outflowChats", { since, ws: { workspace: "w2", home: false } }, lang));
      }
      for (const [limit, before] of [[3, undefined], [3, "2200.0"], [2, "1700.5"], [0, "x.y"], [5000, "2400"], [2.5, " 2400 .0x10"]] as const)
        out.push(await read(r, "outflowChats", { since: 0, limit, before, pages }, lang));
      // By key (a Task index's chats-only build): those chats and those of the sessions, `gone` the rest.
      out.push(await read(r, "outflowChats", { since: 0, limit: 1000, threads: [work, done, arch, far, 99999], sessions: ["need", "nobody"], pages }, lang));
      out.push(await read(r, "outflowChats", { since: 1650, limit: 3, before: "2200.0", threads: [work, done, card, slack], pages }, lang));
      out.push(await read(r, "outflowChats", { since: 0, ws: { workspace: "w2", home: false }, threads: [far, work] }, lang));
      out.push(await read(r, "outflowChats", { since: 0, threads: [], sessions: [] }, lang));
      out.push(await read(r, "outflowChats", { since: 0, sessions: ["far", "need"], pages }, lang));
    }
    return out;
  };
  try {
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    const said = JSON.stringify(first);
    for (const sign of ["\"state\":\"working\"", "\"kind\":\"done\"", "\"kind\":\"need\"", "\"waitsFor\":[\"boss@x\"]", "\"card\":\"options\"", "\"waitsFor\":[\"sec@x\"]", "\"card\":\"secret\"", "\"kind\":\"failed\"", "\"note\":\"it broke\"", "\"archived\":true",
      "\"router\":true", "\"routerConnects\":[\"st1/team\"]", "\"connectParticipants\":{\"st1/team\":[\"alice@x\"]}", "\"participants\":[\"p@x\",\"q@x\"]", "\"participants\":[\"ann@x\"]", "\"title\":\"first line\"", "\"url\":\"https://app.x/o/home ws/st1/", "a%20b%2F%C3%A9%3F", "\"more\":true", "\"next\":", "\"name\":\"Ann\"", "\"surface\":\"stillfail\""])
      assert.ok(said.includes(sign), sign);
    const homeChats = new Map(((first[0] as { chats: Array<Record<string, unknown>> }).chats).map((c) => [c.thread, c]));
    // A keyed read gives each chat as the whole read does; `gone` what the whole read does not give.
    const keyed = await read(program, "outflowChats", { since: 0, threads: [work, done, arch, far, 99999], sessions: ["need"], pages }, "zh") as { chats: Array<Record<string, unknown>>; gone: number[]; more?: unknown };
    const whole = await read(program, "outflowChats", { since: 0, pages }, "zh") as { chats: Array<Record<string, unknown>> };
    const wholeBy = new Map(whole.chats.map((c) => [c.thread, c]));
    assert.equal(keyed.more, undefined);
    for (const c of keyed.chats) assert.deepEqual(c, wholeBy.get(c.thread as number));
    assert.deepEqual(keyed.chats.map((c) => c.thread).sort((a, b) => (a as number) - (b as number)), [work, done, need, card, arch].sort((a, b) => a - b));
    assert.deepEqual(keyed.gone, [far, 99999].sort((a, b) => a - b), "of another workspace, and none such");
    assert.equal((await read(program, "outflowChats", { since: 0, threads: ["x"] }, "zh") as { error?: string }).error, "invalid outflow chat keys");
    // A session of another workspace names no chat of this one's read, neither given nor gone (workspaces stay apart):
    // `far` (w2) is in the home chat `work` and in its own `far`.
    const otherWs = await read(program, "outflowChats", { since: 0, sessions: ["far"], pages }, "zh") as { chats: unknown[]; gone: number[] };
    assert.deepEqual([otherWs.chats, otherWs.gone], [[], []]);
    const ownWs = await read(program, "outflowChats", { since: 0, ws: { workspace: "w2", home: false }, sessions: ["far"] }, "zh") as { chats: Array<Record<string, unknown>>; gone: number[] };
    assert.deepEqual(ownWs.chats.map((c) => c.thread).sort((a, b) => (a as number) - (b as number)), [work, far].sort((a, b) => a - b), "of its own workspace, its chats");
    assert.equal(homeChats.get(ansCard)?.state, "working");
    assert.equal("attention" in (homeChats.get(ansCard) ?? {}), false);
    assert.equal(homeChats.get(closedCard)?.state, "ended");
    assert.equal("attention" in (homeChats.get(closedCard) ?? {}), false);
    assert.equal(homeChats.get(ansNeed)?.state, "working");
    assert.equal("attention" in (homeChats.get(ansNeed) ?? {}), false);
    assert.equal(homeChats.get(ansSysCard)?.state, "need_human");
    assert.deepEqual(homeChats.get(ansSysCard)?.attention, { kind: "need", waitsFor: ["sec2@x"], note: null, card: "secret" });
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("outflowChats matches reference with and without entries_said and uses covering indexes", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-outflow-chats-batch-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [{ id: "team", slack: { team: { id: "T1", name: "Team" } } }] }));
  writeFileSync(join(data, "slack-names.json"), JSON.stringify({ "u:T1:U1": { person: { name: "Ann", email: "Ann@X" } }, "u:T1:U2": { person: { name: "Ben", email: "ben@x" } } }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const session = (key: string, extra: Record<string, unknown> = {}) =>
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 1, ...extra } as Parameters<Store["insertSession"]>[0]);
  let ts = 0;
  const say = (t: number, kind: "person" | "agent", author: string, text: string, at: number, extra: Record<string, unknown> = {}) => {
    store.insertMessage({ ...newMessage(t, String(++ts), kind, author, text), at, ...extra } as ReturnType<typeof newMessage>);
    return Number(db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t)!.n);
  };
  const turn = (id: string, key: string, started: number, ended: number | null, outcome: string | null, declared: string | null) =>
    db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,need,detail) VALUES (?,?,'input',?,?,?,?,?,?)")
      .run(id, key, started, ended, outcome, declared, declared === "all_done" ? " finished " : null, outcome === "failed" ? "boom\nstack" : null);

  // Build 40 chats spanning unread/read/self-replied/archived all_done, need_human, working,
  // failed, Slack threads, >64 thread_people overflow, comma_router_connects, and comma_task_participants.
  const unreadIds: number[] = [];
  const readIds: number[] = [];
  const selfIds: number[] = [];
  for (let i = 0; i < 40; i++) {
    const key = `batch-${i}`;
    const at = 10_000 + i * 100;
    if (i % 8 === 7) {
      session(key, { connect: "team", createdBy: "slack:team:U1" });
      const tid = store.openThread("slack:T1", "C1", `ts-${i}`, null, null).id;
      store.joinThread(tid, key, "team");
      say(tid, "person", "U1", `slack msg ${i}`, at);
      say(tid, "person", "U2", `slack reply ${i}`, at + 10);
      turn(`t-${i}`, key, at, at + 20, "completed", "all_done");
      continue;
    }
    session(key, { createdBy: "Owner@X" });
    const tid = store.openThread("ember", "CHAT", key, `Batch ${i}`, "Owner@X").id;
    store.joinThread(tid, key, "ember");
    say(tid, "person", "Owner@X", `prompt ${i}`, at);
    if (i % 5 === 0) {
      // Unread all_done: agent spoke last, no reads row (or reads.n < said_n).
      const agentN = say(tid, "agent", key, `done ${i}`, at + 10);
      if (i % 10 === 0) db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('owner@x', ?, ?, 1)").run(tid, agentN - 1);
      turn(`t-${i}`, key, at, at + 20, "completed", "all_done");
      unreadIds.push(tid);
    } else if (i % 5 === 1) {
      // Read all_done: reads.n >= said_n.
      const agentN = say(tid, "agent", key, `done read ${i}`, at + 10);
      db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('owner@x', ?, ?, 1)").run(tid, agentN);
      turn(`t-${i}`, key, at, at + 20, "completed", "all_done");
      readIds.push(tid);
    } else if (i % 5 === 2) {
      // Self-replied all_done: creator spoke last (mixed case) -> not unread.
      say(tid, "agent", key, `done ${i}`, at + 10);
      say(tid, "person", "owner@x", `thanks ${i}`, at + 15);
      turn(`t-${i}`, key, at, at + 20, "completed", "all_done");
      selfIds.push(tid);
    } else if (i % 5 === 3) {
      // Archived all_done -> no attention.
      say(tid, "agent", key, `old ${i}`, at + 10);
      db.prepare("UPDATE threads SET hidden_at = ? WHERE id = ?").run(at + 30, tid);
      turn(`t-${i}`, key, at, at + 20, "completed", "all_done");
    } else {
      // Need human + router connects + task participants + >64 thread_people entries on chat 4.
      say(tid, "person", "slack:team:R1", `routed ${i}`, at + 5);
      say(tid, "agent", key, `need input ${i}`, at + 10);
      db.prepare("INSERT INTO comma_router_connects (thread, connect, at) VALUES (?, 'st1/team', ?), (?, 'st2/other', ?)").run(tid, at, tid, at + 1);
      db.prepare("INSERT INTO comma_task_participants (thread, connect, email, at) VALUES (?, 'st1/team', 'Alice@X', ?), (?, 'st1/team', 'bob@x', ?)").run(tid, at, tid, at + 1);
      if (i === 4) {
        for (let p = 0; p < 70; p++) {
          db.prepare("INSERT OR IGNORE INTO thread_people (thread, author, first_n) VALUES (?, ?, ?)").run(tid, `p${String(p).padStart(3, "0")}@x`, p + 1);
        }
      }
      turn(`t-${i}`, key, at, at + 20, "completed", "need_human");
    }
  }

  // Verify covering-index plans matching outflow_chats_json's unread-said and paired reads queries.
  const planOf = (sql: string, ...args: string[]) =>
    (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((r) => r.detail).join(" | ");
  const idsJson = JSON.stringify(unreadIds.map(String));
  const saidPlan = planOf(
    "SELECT t.thread, e.n, e.author_kind, e.author FROM json_each(?1) j CROSS JOIN thread_state t ON t.thread = CAST(j.value AS INTEGER) CROSS JOIN entries e INDEXED BY entries_said ON e.thread = t.thread AND e.n = t.said_n AND e.kind = 'message' AND e.letter IS NULL",
    idsJson,
  );
  assert.match(saidPlan, /USING COVERING INDEX entries_said \(thread=\? AND n=\?\)/, saidPlan);
  const readsPlan = planOf(
    "SELECT r.thread, r.viewer, r.n FROM json_each(?1) j CROSS JOIN reads r ON r.viewer = json_extract(j.value, '$[0]') AND r.thread = CAST(json_extract(j.value, '$[1]') AS INTEGER)",
    JSON.stringify(unreadIds.map((id) => ["owner@x", String(id)])),
  );
  assert.match(readsPlan, /USING INDEX sqlite_autoindex_reads_1 \(viewer=\? AND thread=\?\)/, readsPlan);

  const pages = { origin: "https://app.x", workspace: "home ws", station: "st1" };
  const runParity = async () => {
    const worker = new Readers(data, 1, REFERENCE);
    const program = readersOf(data, binary);
    const read = (r: Readers, args: unknown) => r.read("outflowChats", args, "en").then((t) => JSON.parse(t));
    try {
      const fullPion = await read(program, { since: 0, pages });
      const fullRef = await read(worker, { since: 0, pages });
      assert.deepEqual(fullPion, fullRef);
      assert.equal(fullPion.chats.length, 40);
      const byId = new Map<number, Record<string, unknown>>(fullPion.chats.map((c: Record<string, unknown>) => [Number(c.thread), c]));
      for (const id of unreadIds) assert.equal((byId.get(id)?.attention as { kind?: string } | undefined)?.kind, "done", `thread ${id} should be unread`);
      for (const id of readIds) assert.equal("attention" in (byId.get(id) ?? {}), false, `thread ${id} should be read`);
      for (const id of selfIds) assert.equal("attention" in (byId.get(id) ?? {}), false, `thread ${id} should be self-replied`);

      const p1Pion = await read(program, { since: 0, limit: 25, pages });
      const p1Ref = await read(worker, { since: 0, limit: 25, pages });
      assert.deepEqual(p1Pion, p1Ref);
      assert.equal(p1Pion.more, true);
      const p2Pion = await read(program, { since: 0, limit: 25, before: p1Pion.next, pages });
      const p2Ref = await read(worker, { since: 0, limit: 25, before: p1Ref.next, pages });
      assert.deepEqual(p2Pion, p2Ref);
      assert.equal(p2Pion.more, false);
    } finally {
      worker.close();
      program.close();
    }
  };

  try {
    // 1. With entries_said covering index present.
    await runParity();
    // 2. Legacy fallback after DROP INDEX entries_said must remain byte-identical.
    db.exec("DROP INDEX entries_said");
    await runParity();
  } finally {
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
