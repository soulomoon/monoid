// chat_list searched (`searchChatList`) by the reader (stillfail-pion; read/pool.ts
// MOVED) as the worker searches it, on the same database: matches by a chat's title, its automatic one, its first
// words, its latest words as edited, a session's key or title, letters of other cases; the station's, the home
// workspace's and another's; limits of none, one and more; with and without the edits' index.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { REFERENCE, readersOf } from "./reference.ts";

const binary = pionBinary();

test("the reader searches chat_list as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-search-chats-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  for (const [key, ws, title] of [["alpha-1", "home", "Deploy Bot"], ["beta-2", null, null], ["gamma-3", "w", "Ünïcode İstanbul"]] as const)
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 1, title, ws } as Parameters<Store["insertSession"]>[0]);
  let ts = 0;
  const say = (t: number, author: string, text: string) => {
    const at = String(++ts);
    store.insertMessage({ ...newMessage(t, at, "person", author, text), at: 1000 + ts * 10 } as ReturnType<typeof newMessage>);
    return at;
  };
  const specs: [string, string | null, string[], string[]][] = [
    ["a", "Release Notes", ["alpha-1"], ["write the CHANGELOG", "done"]],
    ["b", null, ["beta-2"], ["Find the Flaky test", "it was the clock"]],
    ["c", null, ["gamma-3"], ["σίγμα ΣΊΓΜΑ", "ΤΈΛΟΣ"]],
    ["d", "Empty", [], []],
    ["e", null, ["alpha-1", "beta-2"], ["shared chat about deploys"]],
    ["f", null, ["ghost"], ["a session not there"]],
  ];
  for (const [key, title, members, said] of specs) {
    const t = store.openThread("ember", "CHAT", key, title, null).id;
    for (const m of members) store.joinThread(t, m, "ember");
    let first: string | null = null;
    for (const text of said) first ??= say(t, "p@x", text);
    if (key === "b" && first !== null) store.editMessage("ember", "CHAT", "b", first, "Find the flaky TEST, edited");
    if (key === "d") store.db.prepare("UPDATE threads SET auto_title = 'Quarterly Report' WHERE id = ?").run(t);
    if (key === "a" || key === "e") store.setThreadClassification(t, { project: "alpha", force: true });
    if (key === "c") store.setThreadClassification(t, { project: "", force: true });
  }
  const worker = new Readers(data, 1, REFERENCE);
  const program = readersOf(data, binary);
  const read = (readers: Readers, op: string, args: unknown) => readers.read(op, args, "en").then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const all = async (readers: Readers) => {
    const out: unknown[] = [];
    for (const query of ["release", "changelog", "flaky test", "edited", "clock", "σίγμα", "τέλος", "quarterly", "alpha-1", "deploy", "i̇stanbul", "ghost", "", "nothing like it"])
      for (const [ws, home, limit] of [[null, null, 50], ["home", "home", 50], ["w", "home", 1], [null, null, 0]] as const)
        out.push(await read(readers, "searchChatList", { ws, home, limit, query }));
    // Project filter (unified unclassified `""` matching NULL + `""`, named `"alpha"`, missing `"none"`),
    // archived filter, and offset pagination — both empty query and non-empty query parity.
    for (const project of ["", "alpha", "none"])
      for (const offset of [0, 1, 2, 99])
        out.push(await read(readers, "searchChatList", { ws: null, home: null, limit: 2, query: "", project, offset }));
    for (const project of ["", "alpha", "none"])
      for (const query of ["release", "edited", "deploy", "clock", "nothing like it"])
        out.push(await read(readers, "searchChatList", { ws: null, home: null, limit: 10, query, project }));
    for (const archived of [false, true])
      for (const query of ["", "release", "edited"])
        out.push(await read(readers, "searchChatList", { ws: null, home: null, limit: 10, query, archived }));
    return out;
  };
  try {
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    const said = JSON.stringify(first);
    for (const sign of ["\"title\":\"Release Notes\"", "edited", "\"autoTitle\":\"Quarterly Report\"", "\"key\":\"gamma-3\"", "\"session\":\"ghost\""]) assert.ok(said.includes(sign), sign);
    store.db.exec("DROP INDEX IF EXISTS entries_edits");
    const bounded = await all(program);
    assert.deepEqual(bounded, await all(worker));
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

// The search's scan, members and page read apart (store/chat-list.ts searchChats): a station past the members read by
// ids, chats with several people joined at once (their order the rowid's), their sessions' models, creators and
// archived marks, hidden chats, projects, and a schema without `project`, every page of each answered as the worker
// answers it, byte for byte.
test("the reader searches a large station's chat_list as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-search-scan-"));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const models = ["claude-opus", "gpt-sol", null];
  for (let i = 0; i < 40; i++) {
    store.insertSession({ key: `s-${i}`, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: `t-${i}`, createdAt: 1, lastActiveAt: 1,
      title: i % 5 === 0 ? null : `Session ${i} İSTANBUL`, ws: i % 7 === 0 ? "w" : null } as Parameters<Store["insertSession"]>[0]);
    db.prepare("UPDATE sessions SET model = ?, created_by = ?, archived_at = ? WHERE key = ?")
      .run(models[i % 3]!, i % 4 === 0 ? `lin${i}@example.com` : null, i % 6 === 0 ? 500 : null, `s-${i}`);
  }
  const join_ = db.prepare("INSERT INTO thread_sessions(thread, session, connect, joined_at) VALUES (?, ?, 'ember', ?)");
  const put = db.prepare("INSERT INTO entries(thread, n, kind, author_kind, author, text, at) VALUES (?, 1, 'message', 'person', 'p@example.com', ?, ?)");
  for (let n = 0; n < 620; n++) {
    const t = store.openThread("ember", "CHAT", `c-${n}`, n % 9 === 0 ? null : `Chat ${n} ${n % 2 ? "deploy" : "review"}`, n % 11 === 0 ? `lin${n % 8}@example.com` : null).id;
    // Several people joined at once, inserted against their keys' order: SEARCH_CHAT_MEMBERS orders them by rowid.
    const people = n % 13 === 0 ? [] : [`s-${(n * 7) % 40}`, `s-${(n * 3 + 1) % 40}`, `s-${(n + 5) % 40}`, n % 17 === 0 ? "ghost" : null].filter((x) => x !== null);
    for (const [i, s] of [...new Set(people)].reverse().entries()) join_.run(t, s, n % 3 === 0 ? 100 : 100 + i);
    if (n % 10 !== 0) put.run(t, n % 4 === 0 ? `words ${n} needle` : `words ${n}`, n % 23 === 0 ? 2000 : 1000 + n);
    db.prepare("UPDATE threads SET created_at = ?, home = ?, hidden_at = ?, project = ? WHERE id = ?")
      .run(n % 5 === 0 ? 7 : n, n % 8 === 0 ? `s-${(n * 7) % 40}` : null, n % 19 === 0 ? 900 : null, n % 6 === 0 ? "alpha" : n % 6 === 1 ? "" : null, t);
  }
  let worker = new Readers(data, 1, REFERENCE);
  let program = readersOf(data, binary);
  const read = (readers: Readers, args: unknown) => readers.read("searchChatList", args, "en").then((t) => JSON.stringify(JSON.parse(t)), (e: Error) => `error ${e.message}`);
  const asks: Record<string, unknown>[] = [];
  for (const query of ["", "deploy", "needle", "i̇stanbul", "s-1", "ghost", "chat 1", "nothing like it"]) {
    for (const filter of [{}, { archived: false }, { archived: true }, { project: "alpha" }, { project: "" }, { model: "OPUS" }, { createdBy: "lin" }, { model: "sol", archived: false }]) {
      for (const [limit, offset] of [[7, 0], [7, 7], [3, 400], [1000, 0]]) asks.push({ ws: null, home: null, query, limit, offset, ...filter });
    }
    asks.push({ ws: "w", home: "home", query, limit: 10 });
  }
  const all = async (readers: Readers) => {
    const out: string[] = [];
    for (const ask of asks) out.push(await read(readers, ask));
    return out;
  };
  try {
    const answers = await all(program);
    assert.deepEqual(answers, await all(worker));
    assert.ok(answers.some((a) => a.includes("\"session\":\"ghost\"")) && answers.some((a) => /"total":[1-9]\d\d/.test(a)), "the asks reach many chats and absent sessions");
    // Every page of one search is the same order as the whole of it.
    const whole = JSON.parse(await read(program, { ws: null, home: null, query: "deploy", limit: 1000 })).threads.map((t: { thread: { id: number } }) => t.thread.id);
    const paged: number[] = [];
    for (let offset = 0; offset < whole.length; offset += 7)
      paged.push(...JSON.parse(await read(program, { ws: null, home: null, query: "deploy", limit: 7, offset })).threads.map((t: { thread: { id: number } }) => t.thread.id));
    assert.deepEqual(paged, whole);
    // Readers opened on the old schema (a statement kept across the change keeps its columns' names).
    worker.close(); program.close();
    db.exec("ALTER TABLE threads RENAME COLUMN project TO old_project");
    worker = new Readers(data, 1, REFERENCE);
    program = readersOf(data, binary);
    assert.deepEqual(await all(program), await all(worker));
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
