// The chat list as the station makes it for everyone (`sharedOf`, and `sharedChats`: what a viewer's workspace sees of
// it) and what a viewer's own of it is (`chatMarks`) by the reader (stillfail-pion,
// stillfail-pion; read/pool.ts MOVED) as the worker reads them, on the same database: chats of several agents, one archived beside them, a card waiting and its options, one answered, one
// closed, one withdrawn, a need without a card, a message that only quotes, the local page's; a Slack thread its agent
// came from, named by the station's names book, with its people; agents with no chat, named or by their thread; a
// watch, a chat opened and one shared, the archive review's marks, process states, client keys and the cloud's names;
// a viewer's let-go card, kept, hidden, muted and read chats, pins and Slack self; whole and of some sessions and
// threads, in either language, with the cards kept from before they were kept, and with the edits' index gone.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { wall } from "../src/ops/fibers.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { Readers } from "../src/read/pool.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { readersOf } from "./reference.ts";

const binary = pionBinary();

test("the reader reads the shared chat list as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-shared-chats-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({
    connects: [{ id: "team", kind: "slack", slack: { botName: "Helper", team: { id: "T1", name: "Team One" } } }, { id: "plain" }, { id: "blank", slack: { botName: "" } },
      { id: "fs", kind: "feishu", feishu: { tenant: { name: "Co" } } }],
    automaticDecisions: { completion: { enabled: true } },
  }));
  writeFileSync(join(data, "slack-names.json"), JSON.stringify({
    "u:T1:U1": { person: { name: "Una", email: "una@x", picture: "https://p/una.png" } },
    "u:T1:U2": { person: { name: "" } },
    "c:T1:C1": { channel: "general" },
  }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const now = wall.now();
  const session = (key: string, extra: Record<string, unknown> = {}) =>
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 1000, ...extra } as Parameters<Store["insertSession"]>[0]);
  session("a1", { ws: "w", createdBy: "p@x", model: "opus", lastActiveAt: 5000 });
  session("a2", { ws: "w", runtime: "codex", connect: "blank", createdBy: "slack:team:U1", lastActiveAt: 5000 });
  session("a3", { ws: null, createdBy: "local", lastActiveAt: 4000 });
  session("s1", { connect: "team", ws: "w", lastActiveAt: 3000 });
  session("solo", { ws: "w", title: "  Solo  ", lastActiveAt: 2000 });
  session("lone", { ws: "w", title: "  Lone  ", createdBy: "slack:fs:F1", lastActiveAt: 2000 });
  session("t1", { ws: "w", lastActiveAt: 1500 });
  session("gone", { ws: "w", lastActiveAt: 6000 });
  db.prepare("UPDATE sessions SET archived_at = 7000 WHERE key = 'gone'").run();
  let ts = 0;
  const say = (t: number, kind: "person" | "agent" | "station", author: string, text: string, extra: Record<string, unknown> = {}) => {
    const at = String(++ts);
    store.insertMessage({ ...newMessage(t, at, kind, author, text), at: now - 100_000 + ts * 10, ...extra } as ReturnType<typeof newMessage>);
    return Number(db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(t)!.n);
  };
  const chat = (key: string, title: string | null, members: string[]) => {
    const id = store.openThread("ember", "CHAT", key, title, null).id;
    for (const m of members) store.joinThread(id, m, "ember");
    return id;
  };
  const options = { type: "options", options: [{ label: "yes" }, { label: "no" }] };
  // A chat of two agents (one archived beside them): a card answered, one closed, one withdrawn, then one waiting.
  const both = chat("both", "Both", ["a1", "a2", "gone"]);
  say(both, "person", "p@x", "hello");
  say(both, "agent", "a1", "pick one", { card: options, agentIdentity: { runtime: "claude", model: "opus" } });
  say(both, "person", "p@x", "yes please", { quotes: [{ author: "a1", text: "pick one", comment: "", ts: "2" }] });
  const shut = say(both, "agent", "a2", "and this", { card: { type: "text", placeholder: "x" } });
  db.prepare("INSERT INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, 'q@x', ?)").run(both, shut, now - 5000);
  const withdrawn = say(both, "agent", "a1", "never mind", { card: options });
  db.prepare("INSERT INTO closed_cards (thread, n, viewer, at) VALUES (?, ?, 'a1', ?)").run(both, withdrawn, now - 4000);
  say(both, "agent", "a1", "last one?", { card: options, declared: "need_decision" });
  const last = Number(db.prepare("SELECT MAX(n) AS n FROM entries WHERE thread = ?").get(both)!.n);
  db.prepare("INSERT INTO archive_suggestions (thread, version, at) VALUES (?, ?, 1)").run(both, last);
  db.prepare("INSERT INTO archive_verdicts (thread, version, at, verdict) VALUES (?, ?, 2, ?)").run(both, last, JSON.stringify({ option: 1, name: "keep", archive: false }));
  // A need without a card: the agent's turn ended needing help, its message the latest.
  const need = chat("need", null, ["a3"]);
  say(need, "person", "local", "can you");
  say(need, "agent", "a3", "I need a key");
  db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,need) VALUES ('n1','a3','input',?,?,'completed','need_help','a key')").run(now - 200_000, now);
  // A message that only quotes, by someone the cloud names.
  const quoted = chat("quoted", "Quoted", ["solo"]);
  say(quoted, "agent", "solo", "hi");
  say(quoted, "person", "p@x", "  ", { quotes: [{ author: "x", text: "y", comment: "" }] });
  db.prepare("INSERT INTO archive_verdicts (thread, version, at, verdict) VALUES (?, 0, 2, '[1,2]')").run(quoted);
  // Two cards before a person writes: the first is not the one answered.
  const twice = chat("twice", "Twice", ["t1"]);
  say(twice, "agent", "t1", "one", { card: options });
  say(twice, "agent", "t1", "two", { card: options });
  say(twice, "person", "slack:team:U1", "two it is");
  // Two asks waiting at once, each of its own person: a secret's request of q's (a system card, shown first on its row)
  // and a question of p's after it. Each viewer's marks show the one asked of them (stillfail-pion mine_first).
  session("duo", { ws: "w", lastActiveAt: 1400 });
  const two = chat("two", "Two asks", ["duo"]);
  say(two, "agent", "duo", "may I use the key?", { card: { type: "text", assignee: "q@x", vault: { request: "r1", name: "KEY", mode: "env", hosts: [] } } });
  say(two, "agent", "duo", "and which branch?", { card: { ...options, assignee: "p@x" } });
  // A Slack thread an agent came from (s1 has no chat of its own), its people by the names book.
  const slack = store.openThread("slack:T1", "C1", "1000.1", null, null).id;
  store.joinThread(slack, "s1", "team");
  store.joinThread(slack, "a2", "team");
  say(slack, "person", "U1", "<@U9> first line\nsecond");
  const lastSlack = say(slack, "person", "U2", "me too");
  // A watch, a chat opened from another, one shared, process states, client keys, the cloud's names.
  db.prepare("INSERT INTO jobs(id,session_key,name,command,cwd,port,token,state,started_at,restarts,log,watch) VALUES ('w1','a1','ci','true','/',NULL,'t','running',100,0,'/dev/null',1)").run();
  db.prepare("INSERT INTO jobs(id,session_key,name,command,cwd,port,token,state,started_at,restarts,log,watch) VALUES ('w2','a1','deploy','true','/',NULL,'t2','running',50,0,'/dev/null',1)").run();
  db.prepare("INSERT INTO job_notices(job_id,at,text) VALUES ('w1',900,'green')").run();
  db.prepare("INSERT INTO opened_chats(child_station,child,parent_station,parent,key,title,created_at) VALUES ('','a2','','a1','k','Asked',1)").run();
  db.prepare("INSERT INTO opened_chats(child_station,child,parent_station,parent,key,title,created_at) VALUES ('','a3','','a1','k3',NULL,3)").run();
  db.prepare("INSERT INTO opened_chats(child_station,child,parent_station,parent,key,title,created_at) VALUES ('st2','far','','a1','k2',NULL,2)").run();
  // (with the chat it gives kept: one kept with none, from before, shows nowhere)
  db.prepare("INSERT INTO chat_shares(session,shared,write,by,at,thread) VALUES ('a1',?,1,'p@x',?,1)").run(JSON.stringify([{ workspace: "w2", name: "Two", used: now }, { workspace: "w3", used: 1 }]), now);
  // What is the viewers' own.
  db.prepare("INSERT INTO dismissed (viewer, thread, n, at) VALUES ('p@x', ?, ?, 1)").run(both, last);
  db.prepare("INSERT INTO kept_chats (viewer, thread) VALUES ('p@x', ?)").run(quoted);
  db.prepare("INSERT INTO hidden_chats (viewer, thread) VALUES ('p@x', ?)").run(need);
  // (one its connect hid: out of every list but q@x's, who showed it)
  db.prepare("UPDATE threads SET default_hidden = 1 WHERE id = ?").run(quoted);
  db.prepare("INSERT INTO shown_chats (viewer, thread) VALUES ('q@x', ?)").run(quoted);
  db.prepare("INSERT INTO muted_chats (viewer, thread) VALUES ('q@x', ?)").run(both);
  db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 2, 1)").run(both);
  db.prepare("INSERT INTO pins (viewer, session, at) VALUES ('p@x', 'a1', 5)").run();
  db.prepare("INSERT INTO identities (viewer, slack_user, at) VALUES ('p@x', 'U1', 1)").run();
  // The archive: a session archived with its own chat, a chat archived alone, the archived one beside a chat's agents.
  session("arch", { ws: "w", lastActiveAt: 900 });
  const archChat = chat("arch", "Archived", ["arch"]);
  db.prepare("UPDATE threads SET home = 'arch' WHERE id = ?").run(archChat);
  say(archChat, "person", "p@x", "before it went");
  db.prepare("UPDATE sessions SET archived_at = 6500, archived_by = 'auto' WHERE key = 'arch'").run();
  db.prepare("UPDATE threads SET hidden_at = 6500, hidden_by = 'auto' WHERE id = ?").run(archChat);
  // A chat and its own session put away apart (two stations merged once, 2026-11-17): its chat archived, its session not;
  // its session archived, its chat not. Either is put away whole: in the archive as its chat, named, never in the list.
  session("apart", { ws: "w", lastActiveAt: 880 });
  const apart = chat("apart", "Apart", ["apart"]);
  db.prepare("UPDATE threads SET home = 'apart', hidden_at = 6400, hidden_by = 'auto' WHERE id = ?").run(apart);
  say(apart, "person", "p@x", "left apart");
  session("apart2", { ws: "w", lastActiveAt: 870 });
  const apart2 = chat("apart2", "Apart two", ["apart2"]);
  db.prepare("UPDATE threads SET home = 'apart2' WHERE id = ?").run(apart2);
  say(apart2, "person", "p@x", "left apart too");
  db.prepare("UPDATE sessions SET archived_at = 6300, archived_by = 'manual' WHERE key = 'apart2'").run();
  // An agent come of a Feishu group, with nothing said there yet: named by the group.
  writeFileSync(join(data, "feishu-names.json"), JSON.stringify({ "c:fs:oc_abc": { channel: "The group" } }));
  session("fsess", { connect: "fs", ws: "w", lastActiveAt: 950 });
  store.joinThread(store.openThread("feishu:fs", "oc_abc", "f.1", null, null).id, "fsess", "fs");
  const lonely = chat("lonely", null, ["a3"]);
  say(lonely, "person", "p@x", "alone");
  db.prepare("UPDATE threads SET hidden_at = 6600 WHERE id = ?").run(lonely);
  const readers = (mb: string | null) => {
    const r = readersOf(data, mb);
    r.names.set("p@x", "Pat");
    r.processes = () => new Map([["a1", "running"]]);
    r.clientKeys = () => new Map([["a1", "ck-1"]]);
    return r;
  };
  const worker = readers(null);
  const program = readers(binary);
  const read = (r: Readers, op: string, args: unknown, lang: "zh" | "en") => r.read(op, args, lang).then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const all = async (r: Readers) => {
    const out: unknown[] = [];
    for (const lang of ["zh", "en"] as const) {
      out.push(await read(r, "sharedOf", { sessions: null, threads: null }, lang));
      out.push(await read(r, "sharedOf", { sessions: ["a1"], threads: [need] }, lang));
      out.push(await read(r, "sharedOf", { sessions: ["solo", "nobody"], threads: [9999] }, lang));
      out.push(await read(r, "sharedOf", { sessions: [], threads: [] }, lang));
      for (const viewer of [{ workspace: "w", home: true }, { workspace: "x", home: false }, { workspace: "x" }]) {
        out.push(await read(r, "sharedChats", { viewer, sessions: null, threads: null }, lang));
        out.push(await read(r, "sharedChats", { viewer, sessions: ["s1"], threads: [slack] }, lang));
      }
      for (const viewer of [{ email: "p@x", workspace: "w", home: true }, { email: "Q@X", workspace: "w" }, { email: "u@x", workspace: "x", home: false }]) {
        out.push(await read(r, "chatMarks", { viewer, scope: null }, lang));
        out.push(await read(r, "chatMarks", { viewer, scope: { sessions: ["a1", "a3", "gone"], threads: [need, twice] } }, lang));
        // A device that does not make its list itself, and the archive a page at a time.
        out.push(await read(r, "chats", { viewer, archived: false }, lang));
        out.push(await read(r, "chats", { viewer, archived: true }, lang));
        for (const page of ["", "  :x", "6600:", "6500:arch", "abc:x", " 7000 :zzz", "0x1F00:a", "9999999999999999:z"]) out.push(await read(r, "chats", { viewer, archived: true, page }, lang));
        out.push(await read(r, "chatRows", { viewer, sessions: ["a1", "s1"], threads: [need, slack] }, lang));
      }
    }
    return out;
  };
  try {
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    const shared = { viewer: { email: "p@x", workspace: "w", home: true }, sessions: null, threads: null };
    const before = (await read(program, "sharedChats", shared, "en")).find((row: any) => row.thread === both);
    const insertLetter = db.prepare("INSERT INTO letters (thread, n, ts, author_kind, author, text, at, letter) VALUES (?, ?, ?, 'agent', 'a3', 'task', ?, ?)");
    const taskAt = Math.max(before.lastActiveAt, now) + 10;
    insertLetter.run(both, 1, "letter-in", taskAt, JSON.stringify({ way: "in", title: "Other chat", link: null }));
    store.deliverLetter(both, 1, ["a1"]);
    insertLetter.run(both, 2, "letter-out", taskAt + 1, JSON.stringify({ way: "out", title: "Other chat", link: null }));
    const pending = await read(program, "pendingDeliveries", { key: "a1" }, "en");
    assert.ok(pending.some((d: any) => d.message.ts === "letter-in" && d.message.apart));
    assert.ok(!pending.some((d: any) => d.message.ts === "letter-out"));
    for (const [args, scoped] of [[shared, false], [{ ...shared, sessions: [], threads: [both] }, true]] as const) {
      const result = await read(program, "sharedChats", args, "en");
      const row = (scoped ? result.rows : result).find((row: any) => row.thread === both);
      assert.equal(row.lastActiveAt, before.lastActiveAt);
      assert.deepEqual(row.last, before.last);
    }
    // The external conversation has no local thread. Its session is touched on delivery.
    session("s2", { connect: "team", ws: "w", lastActiveAt: 4000 });
    const rival = store.openThread("slack:T1", "C1", "1000.2", null, null).id;
    store.joinThread(rival, "s2", "team");
    say(rival, "person", "U2", "newer");
    const checkSlack = async (n: number, first = "s2") => {
      const at = db.prepare("SELECT at FROM entries WHERE thread = ? AND n = ?").get(slack, n)!.at;
      for (const args of [shared, { ...shared, sessions: [], threads: [slack, rival] }, { ...shared, sessions: ["s1", "s2"], threads: [] }]) {
        const result = await read(program, "sharedChats", args, "en");
        assert.deepEqual(result, await read(worker, "sharedChats", args, "en"));
        const rows = Array.isArray(result) ? result : result.rows;
        const expected = first === "s2" ? ["s2", "s1"] : ["s1", "s2"];
        const order = (list: any[]) => list.map((r) => r.id).filter((id) => expected.includes(id));
        assert.deepEqual(order(rows), expected);
        const op = args === shared ? "chats" : "chatRows";
        const own = await read(program, op, { ...args, archived: false }, "en");
        assert.deepEqual(own, await read(worker, op, { ...args, archived: false }, "en"));
        assert.deepEqual(order(Array.isArray(own) ? own : own.rows), expected);
        const row = rows.find((r: any) => r.id === "s1");
        assert.equal(row.thread, null);
        assert.equal(row.last, null);
        assert.equal(row.lastActiveAt, at);
        if (args === shared) assert.equal(rows.find((r: any) => r.id === "lone").lastActiveAt, 2000);
      }
    };
    await checkSlack(lastSlack);
    insertLetter.run(slack, 1, "slack-letter", taskAt + 2, JSON.stringify({ way: "in", title: "Other chat", link: null }));
    store.deliverLetter(slack, 1, ["s1"]);
    store.touch("s1");
    assert.ok((await read(program, "pendingDeliveries", { key: "s1" }, "en")).some((d: any) => d.message.ts === "slack-letter" && d.message.apart));
    await checkSlack(lastSlack);
    say(slack, "station", "station", "compacted", { notice: { key: "station.notice.compacted" } });
    await checkSlack(lastSlack);
    const reply = say(slack, "person", "U1", "another reply");
    await checkSlack(reply, "s1");
    // Equal activity uses the id, even if the session touched last comes second.
    say(rival, "person", "U2", "same time", { at: now - 100_000 + ts * 10 });
    db.prepare("UPDATE sessions SET last_active_at = ? WHERE key = 's2'").run(taskAt + 1000);
    await checkSlack(reply, "s1");
    const said = JSON.stringify(first);
    for (const sign of ["\"decision\":", "\"answeredBy\":", "\"closed\":true", "\"quoted\":true", "\"need\":", "\"quotedOnly\":true", "\"name\":\"Una\"",
      "\"channelName\":\"general\"", "\"teamName\":\"Team One\"", "\"authorName\":\"Pat\"", "\"watch\":", "\"opener\":", "\"opened\":", "\"xshare\":",
      "\"archiveRecommended\":true", "\"archiveCheck\":", "\"process\":\"running\"", "\"clientKey\":\"ck-1\"", "\"title\":\"Lone\"", "\"authorModel\":\"opus\"",
      "\"authorRuntime\":", "\"said\":{", "\"via\":\"local\"", "\"picture\":\"https://p/una.png\"", "\"via\":\"feishu\"", "\"authorName\":\"blank\"", "\"dismissed\":true", "\"selves\":[\"U1\"]", "\"team\":\"Team One\"", "\"fs\":\"Co\"", "\"hidden\":[", "\"muted\":[", "\"pins\":{\"a1\":5}", "\"assignee\":\"p@x\"", "\"assignee\":\"q@x\""])
      assert.ok(said.includes(sign), sign);
    // Put away apart, put away whole: no row of either in the list; each in the archive as its chat.
    const shown = JSON.stringify(await read(program, "sharedOf", { sessions: null, threads: null }, "en"));
    assert.ok(shown.includes(`"session":"a1"`), "the list is read");
    for (const k of ["apart", "apart2"]) assert.ok(!shown.includes(`"session":"${k}"`), `${k} is not in the list`);
    const archive = JSON.stringify(await read(program, "chats", { viewer: { email: "p@x", workspace: "w", home: true }, archived: true }, "en"));
    for (const t of [apart, apart2]) assert.ok(archive.includes(`"thread":${t},`), `chat ${t} is in the archive`);
    for (const k of ["apart", "apart2"]) assert.equal(archive.split(`"session":"${k}"`).length - 1, 1, `${k} is in the archive once`);
    // A chat whose card the store no longer keeps waiting: none shown, whatever its posts say.
    db.prepare("DELETE FROM pending_cards WHERE thread = ?").run(both);
    assert.deepEqual(await all(program), await all(worker));
    // Cards posted before the store kept them: each found as it was before.
    db.exec("UPDATE pending_cards_from SET entry = 1000000000; DELETE FROM pending_cards");
    assert.deepEqual(await all(program), await all(worker));
    // A store whose chats' unread boundaries are not kept (one from before): found among the messages near the latest.
    db.exec("UPDATE thread_state SET said_other_known = 0; DELETE FROM said_state_guard");
    assert.deepEqual(await all(program), await all(worker));
    // Without the edits' index (a store whose lookup must be repaired): messages read bounded, or refused alike.
    db.exec("DROP INDEX IF EXISTS entries_edits");
    assert.deepEqual(await all(program), await all(worker));
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("personal Comma tasks belong to the connect owner's mine list, while CFT tasks do not", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-comma-mine-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({
    connects: [
      { id: "comma@st1", kind: "comma", createdBy: { id: "Alice@Example.com", name: "Alice" }, comma: { server: "https://salix.example.com", product: "personal" } },
      { id: "comma-cft", kind: "comma", createdBy: { id: "admin@example.com", name: "Admin" }, comma: { server: "https://salix.example.com", product: "cft" } },
      { id: "comma-legacy", kind: "comma", createdBy: { id: "legacy@example.com", name: "Legacy" }, comma: { server: "https://salix.example.com" } },
    ],
  }));
  writeFileSync(join(data, "comma-names.json"), JSON.stringify({
    "u:comma@st1:agent:agt1": { person: { name: "Comma", email: "", picture: "" } },
    "u:comma@st1:usr_bob": { person: { name: "Bob", email: "bob@example.com", picture: "" } },
    "u:comma@st1:usr_anon": { person: { name: "Guest", email: "", picture: "" } },
    "u:comma-cft:agent:agt2": { person: { name: "Comma", email: "", picture: "" } },
    "u:comma-legacy:agent:agt3": { person: { name: "Comma", email: "", picture: "" } },
  }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const now = wall.now();
  const addTask = (connect: string, sessionKey: string, agentUser: string, lastActiveAt: number) => {
    const createdBy = `slack:${connect}:${agentUser}`;
    store.insertSession({ key: sessionKey, connect, runtime: "claude", profile: "cc", workspace: "/w", token: sessionKey, createdAt: 1, lastActiveAt, ws: "w", createdBy } as Parameters<Store["insertSession"]>[0]);
    const tid = store.openThread(`comma:${connect}`, "TASK", sessionKey, "Task", createdBy).id;
    store.joinThread(tid, sessionKey, connect);
    store.insertMessage({ ...newMessage(tid, "1.000000", "person", agentUser, "run check"), at: now - 10_000 } as ReturnType<typeof newMessage>);
    return tid;
  };
  // 1. Personal Comma task with only a Comma thread (no chat thread yet), opened by the Router agent.
  addTask("comma@st1", "comma@st1:TASK:1.000001", "agent:agt1", 5000);
  // 2. Personal Comma task opened by the Router agent that also has a station chat thread where Bob replied.
  addTask("comma@st1", "comma@st1:TASK:1.000002", "agent:agt1", 4000);
  const chatTid = store.openThread("chat", "CHAT", "c-personal", "With chat", "slack:comma@st1:agent:agt1").id;
  store.joinThread(chatTid, "comma@st1:TASK:1.000002", "chat");
  store.insertMessage({ ...newMessage(chatTid, "2.000000", "person", "bob@example.com", "checking too"), at: now - 6_000 } as ReturnType<typeof newMessage>);
  store.insertMessage({ ...newMessage(chatTid, "3.000000", "agent", "comma@st1:TASK:1.000002", "working"), at: now - 5_000 } as ReturnType<typeof newMessage>);
  // 3. Personal Comma task opened by another human person (Bob) with email: belongs to Bob, NOT connect owner Alice.
  addTask("comma@st1", "comma@st1:TASK:1.000003", "usr_bob", 3800);
  // 4. Personal Comma task opened by Bob that also has a station chat thread: still belongs to Bob, NOT Alice.
  addTask("comma@st1", "comma@st1:TASK:1.000004", "usr_bob", 3600);
  const bobChatTid = store.openThread("chat", "CHAT", "c-bob", "Bob chat", "slack:comma@st1:usr_bob").id;
  store.joinThread(bobChatTid, "comma@st1:TASK:1.000004", "chat");
  store.insertMessage({ ...newMessage(bobChatTid, "2.000000", "agent", "comma@st1:TASK:1.000004", "done"), at: now - 4_000 } as ReturnType<typeof newMessage>);
  // 5. Personal Comma task opened by a non-agent person without email: must NOT attribute to connect owner Alice.
  addTask("comma@st1", "comma@st1:TASK:1.000005", "usr_anon", 3400);
  // 6. CFT Comma task opened by an agent: must NOT appear in the CFT connect creator's mine list.
  addTask("comma-cft", "comma-cft:TASK:2.000001", "agent:agt2", 3000);
  // 7. Comma connect without known product: must NOT guess personal.
  addTask("comma-legacy", "comma-legacy:TASK:3.000001", "agent:agt3", 2000);

  const worker = readersOf(data, null);
  const program = readersOf(data, binary);
  worker.names.set("alice@example.com", "Alice");
  program.names.set("alice@example.com", "Alice");
  worker.names.set("bob@example.com", "Bob");
  program.names.set("bob@example.com", "Bob");
  const read = (r: Readers, op: string, args: unknown) => r.read(op, args, "zh").then((t) => JSON.parse(t));
  try {
    const sharedMb = await read(program, "sharedOf", { sessions: null, threads: null });
    const sharedTs = await read(worker, "sharedOf", { sessions: null, threads: null });
    assert.deepEqual(sharedMb, sharedTs);

    const aliceChats = await read(program, "chats", { viewer: { email: "alice@example.com", workspace: "w", home: true }, archived: false });
    const bySession = new Map((aliceChats as { session: string; mine: boolean }[]).map((r) => [r.session, r.mine]));
    assert.equal(bySession.get("comma@st1:TASK:1.000001"), true);
    assert.equal(bySession.get("comma@st1:TASK:1.000002"), true);
    assert.equal(bySession.get("comma@st1:TASK:1.000003"), false);
    assert.equal(bySession.get("comma@st1:TASK:1.000004"), false);
    assert.equal(bySession.get("comma@st1:TASK:1.000005"), false);
    assert.equal(bySession.get("comma-cft:TASK:2.000001"), false);
    assert.equal(bySession.get("comma-legacy:TASK:3.000001"), false);

    const bobChats = await read(program, "chats", { viewer: { email: "bob@example.com", workspace: "w", home: true }, archived: false });
    const byBob = new Map((bobChats as { session: string; mine: boolean }[]).map((r) => [r.session, r.mine]));
    assert.equal(byBob.get("comma@st1:TASK:1.000001"), false);
    assert.equal(byBob.get("comma@st1:TASK:1.000002"), true);
    assert.equal(byBob.get("comma@st1:TASK:1.000003"), true);
    assert.equal(byBob.get("comma@st1:TASK:1.000004"), true);
    assert.equal(byBob.get("comma@st1:TASK:1.000005"), false);

    const adminChats = await read(program, "chats", { viewer: { email: "admin@example.com", workspace: "w", home: true }, archived: false });
    const byAdmin = new Map((adminChats as { session: string; mine: boolean }[]).map((r) => [r.session, r.mine]));
    assert.equal(byAdmin.get("comma-cft:TASK:2.000001"), false);

    const legacyChats = await read(program, "chats", { viewer: { email: "legacy@example.com", workspace: "w", home: true }, archived: false });
    const byLegacy = new Map((legacyChats as { session: string; mine: boolean }[]).map((r) => [r.session, r.mine]));
    assert.equal(byLegacy.get("comma-legacy:TASK:3.000001"), false);

    const aliceChatsTs = await read(worker, "chats", { viewer: { email: "alice@example.com", workspace: "w", home: true }, archived: false });
    assert.deepEqual(aliceChats, aliceChatsTs);
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
