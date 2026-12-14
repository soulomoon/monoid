// A session's page and the threads as a viewer reads them (`session`, `threads`, `thread`: GET /sessions/:key,
// /threads, /threads/:id) by the reader (stillfail-pion; read/pool.ts MOVED) as the
// worker reads them, on the same database: a chat of two agents read in part by the viewer, with letters in both logs,
// shared with a workspace, copying to the Slack thread its agent is in (their copy destinations prepared as the read
// asks), a Slack thread with a Slack self of the viewer's; threads of another workspace; a session with turns and more
// jobs than a page, some still up; ids and counts read and refused; viewers of either workspace, in either language.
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

test("the reader reads a session's page and the threads as the worker does", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-threads-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [{ id: "team", slack: { botName: "Helper", team: { id: "T1", name: "Team" } } }] }));
  writeFileSync(join(data, "slack-names.json"), JSON.stringify({ "u:T1:U1": { person: { name: "Una" } }, "c:T1:C1": { channel: "general" } }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const now = wall.now();
  const session = (key: string, extra: Record<string, unknown> = {}) =>
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 100, ...extra } as Parameters<Store["insertSession"]>[0]);
  session("a1", { ws: "w", createdBy: "p@x" });
  session("a2", { ws: null });
  session("sub", { ws: "w", createdBy: "p@x" });
  db.prepare("UPDATE sessions SET archived_at = 50 WHERE key = 'sub'").run();
  session("s1", { connect: "team", ws: "w" });
  session("far", { ws: "x" });
  // Chats of a hand-over (replica/handover.ts): one handed here from another station (`came_from`, its `from`), one
  // handed from here to another (out of sight, `handed:`), one being handed here and not shown yet (`coming:`).
  session("came", { ws: "w" });
  session("gone", { ws: "handed:w" });
  session("arriving", { ws: "coming:w" });
  db.prepare("UPDATE sessions SET came_from = 'stB' WHERE key = 'came'").run();
  db.prepare("INSERT INTO handed_over (session, station, ws, thread, there, at) VALUES ('gone', 'stC', 'w', NULL, 7, 1)").run();
  let ts = 0;
  const say = (t: number, kind: "person" | "agent", author: string, text: string) => {
    store.insertMessage({ ...newMessage(t, String(++ts), kind, author, text), at: 1000 + ts } as ReturnType<typeof newMessage>);
  };
  const chat = store.openThread("ember", "CHAT", "c", "Chat", "p@x").id;
  db.prepare("UPDATE threads SET home = 'a1', auto_title = 'Auto' WHERE id = ?").run(chat);
  store.joinThread(chat, "a1", "ember");
  store.joinThread(chat, "a2", "ember");
  for (let i = 0; i < 5; i++) say(chat, i % 2 === 0 ? "person" : "agent", i % 2 === 0 ? (i === 4 ? "q@x" : "p@x") : "a1", `m${i}`);
  db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 2, 1)").run(chat);
  db.prepare("INSERT INTO letters (thread, n, ts, author_kind, author, text, attachments, at, letter) VALUES (?, 1, 'l1', 'agent', 'a1', 'in', NULL, 5, ?)").run(chat, JSON.stringify({ way: "in", title: "From far" }));
  // (the chat it gives kept with it: its page shows it, no other chat of `a1` would)
  db.prepare("INSERT INTO chat_shares(session,shared,write,by,at,thread) VALUES ('a1',?,1,'p@x',?,?)").run(JSON.stringify([{ workspace: "w2", name: 7, used: now }, { workspace: "w3", used: now }, { workspace: "w4", used: 1 }]), now, chat);
  const sub = store.openThread("ember", "CHAT", "sub", "Sub", "p@x").id;
  db.prepare("UPDATE threads SET home = 'sub', hidden_at = 50 WHERE id = ?").run(sub);
  store.joinThread(sub, "sub", "ember");
  say(sub, "person", "p@x", "in sub");
  store.insertOpened({ childStation: "", child: "sub", parentStation: "", parent: "a1", key: "k-sub", title: "Sub", link: null, openerTitle: "Chat", led: true });
  const slack = store.openThread("slack:T1", "C1", "1.1", null, null).id;
  store.joinThread(slack, "s1", "team");
  store.joinThread(slack, "a1", "team");
  say(slack, "person", "U1", "from slack");
  say(slack, "person", "U2", "another");
  db.prepare("INSERT INTO identities (viewer, slack_user, at) VALUES ('p@x', 'U1', 1)").run();
  // A chat whose only session is archived, neither hidden nor with a home: in the whole list, not in the live one.
  session("old", { ws: "w" });
  const old = store.openThread("ember", "CHAT", "old", "Old", null).id;
  store.joinThread(old, "old", "ember");
  say(old, "person", "p@x", "in old");
  const far = store.openThread("ember", "CHAT", "f", "Far", null).id;
  store.joinThread(far, "far", "ember");
  say(far, "person", "z@x", "elsewhere");
  const moved = ["came", "gone", "arriving"].map((key) => {
    const t = store.openThread("ember", "CHAT", key, key, null).id;
    store.joinThread(t, key, "ember");
    say(t, "person", "p@x", `in ${key}`);
    return t;
  });
  db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared) VALUES ('t1','a1','input',10,20,'completed','all_done')").run();
  db.prepare("INSERT INTO turns(id,session_key,kind,started_at,ended_at,outcome,declared,about_thread,about_n,about_ts) VALUES ('t2','a1','input',30,40,'completed','need_help',1,2,'2')").run();
  for (let i = 0; i < 55; i++)
    db.prepare("INSERT INTO jobs(id,session_key,name,command,cwd,port,token,state,started_at,restarts,log,watch) VALUES (?,'a1',?,'true','/',?,?,?,?,0,'/dev/null',0)")
      .run(`j${i}`, `job ${i}`, i === 2 ? 9000 : null, `t${i}`, i < 3 ? "running" : "exited", i === 5 ? 50 : 100 + i);
  // What was said above brings a chat back: archived and hidden as they stand after it.
  db.prepare("UPDATE sessions SET archived_at = 60 WHERE key IN ('sub', 'old')").run();
  db.prepare("UPDATE threads SET hidden_at = 50 WHERE id = ?").run(sub);
  const readers = (mb: string | null) => {
    const r = readersOf(data, mb);
    r.names.set("p@x", "Pat");
    return r;
  };
  const worker = readers(null);
  const program = readers(binary);
  const read = (r: Readers, op: string, args: unknown, lang: "zh" | "en") => r.read(op, args, lang).then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const all = async (r: Readers) => {
    const out: unknown[] = [];
    for (const lang of ["zh", "en"] as const) {
      for (const viewer of [{ email: "p@x", workspace: "w", home: true }, { email: "q@x", workspace: "x", home: false }, { email: "z@x", workspace: "x" }]) {
        for (const s of [null, "a1", "a2", "sub", "old", "far", "came", "gone", "arriving", "nobody"]) {
          out.push(await read(r, "threads", { viewer, session: s, lang }, lang));
          // GET /threads?archived=0: only live chats' threads, unless one session's are asked
          out.push(await read(r, "threads", { viewer, session: s, lang, archived: false }, lang));
        }
        out.push(await read(r, "changed", { op: "threads", args: { viewer, session: null, lang, archived: false }, id: "id", held: { [String(chat)]: "x", [String(sub)]: "x" } }, lang));
        for (const id of [String(chat), String(sub), `+${slack}`, String(far), ...moved.map(String), "abc", "99999999999999999999", "-1", "0099"]) out.push(await read(r, "thread", { id, viewer, lang }, lang));
        for (const key of ["a1", "a2", "sub", "far", "came", "gone", "arriving", "nobody"])
          for (const [turns, jobs] of [[undefined, undefined], ["2", "now"], ["abc", undefined], ["1234567", "now"]])
            out.push(await read(r, "session", { key, viewer, lang, turns, jobs }, lang));
      }
    }
    return out;
  };
  try {
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    const said = JSON.stringify(first);
    for (const sign of ["\"cc\":[", "\"channelName\":\"general\"", "\"xshare\":{", "\"opener\":{\"session\":\"a1\",\"title\":\"Chat\",\"led\":true}", "\"name\":\"7\"", "\"name\":\"w3\"", "\"letters\":1", "\"lettersLast\":1", "\"unread\":2", "\"autoTitle\":\"Auto\"",
      "\"home\":\"a1\"", "\"status\":404", "\"name\":\"Una\"", "\"jobs\":[", "\"turns\":[", "\"port\":9000", "\"name\":\"Pat\"", "\"from\":\"stB\"", "in came"])
      assert.ok(said.includes(sign), sign);
    // what each list names: the live one leaves out the hidden chat of an archived home and the archived chat
    const ids = (list: unknown) => (list as { id: number }[]).map((t) => t.id).sort((a, b) => a - b);
    const sorted = (xs: number[]) => xs.slice().sort((a, b) => a - b);
    const pat = { email: "p@x", workspace: "w", home: true };
    const q = { email: "q@x", workspace: "x", home: false };
    assert.deepEqual(ids(await read(program, "threads", { viewer: pat, session: null, lang: "en" }, "en")), sorted([chat, sub, slack, old, moved[0]!]));
    assert.deepEqual(ids(await read(program, "threads", { viewer: pat, session: null, lang: "en", archived: false }, "en")), sorted([chat, slack, moved[0]!]));
    assert.deepEqual(ids(await read(program, "threads", { viewer: q, session: null, lang: "en", archived: false }, "en")), [far]);
    // asked at once, the whole list and the live one are never one read (pool.ts `threadsRead`'s coalescing key)
    const [whole, live] = await Promise.all([{}, { archived: false }].map((a) => read(program, "threads", { viewer: pat, session: null, lang: "en", ...a }, "en")));
    assert.deepEqual([ids(whole), ids(live)], [sorted([chat, sub, slack, old, moved[0]!]), sorted([chat, slack, moved[0]!])]);
    // one archived session's threads are still read whole, as its page and a device opening it ask
    assert.deepEqual(ids(await read(program, "threads", { viewer: pat, session: "sub", lang: "en", archived: false }, "en")), [sub]);
    assert.deepEqual(ids(await read(program, "threads", { viewer: pat, session: "old", lang: "en", archived: false }, "en")), [old]);
    // POST /changed/threads?archived=0: what is held and no longer live leaves the order (the device unlists it)
    const changed = await read(program, "changed", { op: "threads", args: { viewer: pat, session: null, lang: "en", archived: false }, id: "id", held: {} }, "en") as { order: number[] };
    assert.deepEqual(sorted(changed.order), sorted([chat, slack, moved[0]!]));
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

// A thread summary's latest message is cut as lists need it (`bounded_last_message`, reference `boundedLastMessage`):
// its text to 300 characters (after a legacy `<cmft-event>` row is made its display text), its quotes' text and comment
// to 200, its attachments and everything else whole; GET /entries and the store's own latest message stay whole. One
// message of megabytes made GET /threads answer past the 16 MiB frame.
test("the reader cuts each thread's latest message as the worker does, the rest whole", { skip: binary === null ? "the reader is not built here" : false }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-threads-bounded-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [] }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  const chars = (s: string) => [...s].length;
  let ts = 0;
  const open = (key: string) => {
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 100, ws: "w", createdBy: "p@x" } as Parameters<Store["insertSession"]>[0]);
    const t = store.openThread("ember", "CHAT", key, null, "p@x").id;
    db.prepare("UPDATE threads SET home = ? WHERE id = ?").run(key, t);
    store.joinThread(t, key, "ember");
    return t;
  };
  const say = (t: number, m: Partial<ReturnType<typeof newMessage>> & { authorKind: "person" | "agent"; author: string; text: string }) =>
    store.insertMessage({ ...newMessage(t, String(++ts), m.authorKind, m.author, m.text), at: 1000 + ts, ...m } as ReturnType<typeof newMessage>);
  const many: number[] = [];
  for (let i = 0; i < 50; i++) {
    const t = open(`k${i}`);
    say(t, { authorKind: "person", author: "p@x", text: `first ${i}` });
    say(t, { authorKind: "agent", author: `k${i}`, text: `${i} ` + "长".repeat(10_000) });
    many.push(t);
  }
  // 299 characters, then one of two UTF-16 units across the cut, then more
  const emoji = open("emoji");
  const emojiText = "a".repeat(299) + "😀" + "b".repeat(10_000);
  say(emoji, { authorKind: "agent", author: "emoji", text: emojiText, declared: "all_done",
    attachments: [{ name: "a.png", path: "/f/a.png", size: 3, width: 2, height: 1 }, { name: "b.txt", path: "/f/b.txt", size: 4 }, { name: "c.mp4", path: "/f/c.mp4", size: 5, duration: 9 }] });
  // a message that only quotes, the quote long and its comment long in two-unit characters
  const quoted = open("quoted");
  say(quoted, { authorKind: "person", author: "p@x", text: "", quotes: [{ author: "a", text: "q".repeat(10_000), comment: "😀".repeat(5_000), ts: "1", role: "agent" }, { author: "b", text: "short", comment: "" }] });
  // a legacy Comma row whose envelope alone is past 300 characters: its display text made from all of it, then cut
  const cmft = open("cmft");
  const body = "Hello " + "x".repeat(10_000);
  const origin = JSON.stringify({ provider: "feishu", pad: "p".repeat(400) });
  say(cmft, { authorKind: "person", author: "feishu", text: `<cmft-event id="b1" channel="feishu" event_kind="user_message">\ntrusted_origin: ${origin}\n</cmft-event id="b1">\n--- cmft-body-b1 ---\n${body}\n--- /cmft-body-b1 ---` });
  const worker = readersOf(data, null);
  const program = readersOf(data, binary);
  const viewer = { email: "p@x", workspace: "w", home: true };
  const read = (r: Readers, op: string, args: unknown) => r.read(op, args, "en").then((t) => JSON.parse(t), (e: Error & { status?: number }) => ({ error: e.message, status: e.status }));
  const all = async (r: Readers) => [
    await read(r, "threads", { viewer, session: null, lang: "en" }),
    await read(r, "changed", { op: "threads", args: { viewer, session: null, lang: "en" }, id: "id", held: {} }),
    ...await Promise.all([emoji, quoted, cmft, many[0]].map((id) => read(r, "thread", { id: String(id), viewer, lang: "en" }))),
    await read(r, "session", { key: "emoji", viewer, lang: "en" }),
  ];
  try {
    const raw = await program.read("threads", { viewer, session: null, lang: "en" }, "en");
    const first = await all(program);
    assert.deepEqual(first, await all(worker));
    const threads = first[0] as Record<string, any>[];
    assert.equal(threads.length, 53);
    const of = (id: number) => threads.find((t) => t.id === id)!.lastMessage;
    for (const t of threads) assert.ok(chars(t.lastMessage.text) <= 300, String(t.id));
    assert.equal(of(many[0]).text, "0 " + "长".repeat(298));
    const e = of(emoji);
    assert.equal(e.text, "a".repeat(299) + "😀");
    assert.equal(e.declared, "final");
    assert.equal(e.ending, "all_done");
    assert.deepEqual(e.attachments, [{ name: "a.png", path: "/f/a.png", size: 3, width: 2, height: 1 }, { name: "b.txt", path: "/f/b.txt", size: 4 }, { name: "c.mp4", path: "/f/c.mp4", size: 5, duration: 9 }]);
    const q = of(quoted);
    assert.equal(q.text, "");
    assert.equal(q.quotes.length, 2);
    assert.deepEqual(q.quotes[0], { author: "a", text: "q".repeat(200), comment: "😀".repeat(200), ts: "1", role: "agent" });
    assert.deepEqual(q.quotes[1], { author: "b", text: "short", comment: "" });
    assert.equal(of(cmft).text, "Hello " + "x".repeat(294));
    // what a whole list of 53 such chats weighs, against the latest messages it names
    const whole = many.concat([emoji, quoted, cmft]).reduce((n, t) => n + Buffer.byteLength(JSON.stringify(store.lastMessage(t))), 0);
    t.diagnostic(`GET /threads ${Buffer.byteLength(raw)} bytes for latest messages of ${whole} bytes`);
    assert.ok(whole > 500_000, String(whole));
    assert.ok(Buffer.byteLength(raw) < 100_000, String(Buffer.byteLength(raw)));
    // the message itself stays whole: the store's latest and GET /entries
    assert.equal(store.lastMessage(emoji)!.text, emojiText);
    const entries = await read(program, "entries", { thread: emoji, params: [] });
    assert.ok(JSON.stringify(entries).includes(emojiText));
    assert.deepEqual(entries, await read(worker, "entries", { thread: emoji, params: [] }));
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("unread skip hits use_bulk (>32 threads), preserves dropped thread_state and Slack unread, and skips both last_entry and last_said caught-up threads", { skip: binary === null ? "the reader is not built here" : false }, async () => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-threads-unread-skip-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [{ id: "team", slack: { botName: "Helper", team: { id: "T1", name: "Team" } } }] }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  let ts = 0;
  store.insertSession({ key: "s-slack", connect: "team", runtime: "claude", profile: "cc", workspace: "/w", token: "s-slack", createdAt: 1, lastActiveAt: 100, ws: "w" } as Parameters<Store["insertSession"]>[0]);
  db.prepare("INSERT INTO identities (viewer, slack_user, at) VALUES ('p@x', 'U1', 1)").run();

  const openChat = (key: string) => {
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 100, ws: "w", createdBy: "p@x" } as Parameters<Store["insertSession"]>[0]);
    const t = store.openThread("ember", "CHAT", key, key, "p@x").id;
    db.prepare("UPDATE threads SET home = ? WHERE id = ?").run(key, t);
    store.joinThread(t, key, "ember");
    return t;
  };
  const openSlack = (threadTs: string) => {
    const t = store.openThread("slack:T1", "C1", threadTs, null, null).id;
    store.joinThread(t, "s-slack", "team");
    return t;
  };
  const say = (t: number, kind: "person" | "agent", author: string, text: string, extra: Record<string, unknown> = {}) =>
    store.insertMessage({ ...newMessage(t, String(++ts), kind, author, text), at: 1000 + ts, ...extra } as ReturnType<typeof newMessage>);

  // 1. dropped: unread entries from agent, then thread_state row deleted (exercises last_said = None fail-safe).
  const dropped = openChat("dropped");
  say(dropped, "person", "p@x", "hi");
  say(dropped, "agent", "dropped", "reply 1");
  say(dropped, "agent", "dropped", "reply 2");
  db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 1, 1)").run(dropped);
  db.prepare("DELETE FROM thread_state WHERE thread = ?").run(dropped);

  // 2. trailingNonMsg: read up to last normal message (n=2, read_n=2), followed by a trailing letter entry (n=3).
  // max_n=3 > read_n=2 so skip_by_last_entry is false; last_said.n=2 <= read_n=2 genuinely exercises skip_by_last_said.
  const trailingNonMsg = openChat("trailing");
  say(trailingNonMsg, "person", "p@x", "q");
  say(trailingNonMsg, "agent", "trailing", "a");
  say(trailingNonMsg, "agent", "trailing", "internal note", { letter: { way: "in", title: "Note" } });
  db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 2, 1)").run(trailingNonMsg);

  // 3. slackUnread: non-chat (SLACK) surface with viewer's own Slack message (U1) and unread messages from others (U2 + agent).
  const slackUnread = openSlack("100.1");
  say(slackUnread, "person", "U1", "from me on slack");
  say(slackUnread, "person", "U2", "from colleague");
  say(slackUnread, "agent", "s-slack", "agent slack reply");
  db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 1, 1)").run(slackUnread);

  // 4. caughtUp: fully read chat (max_n <= read_n, exercises skip_by_last_entry).
  const caughtUp = openChat("caughtup");
  say(caughtUp, "person", "p@x", "q");
  say(caughtUp, "agent", "caughtup", "a");
  db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 2, 1)").run(caughtUp);

  // 5. empty: 0-entry thread (exercises last_entry = None).
  const empty = openChat("empty");

  // 6..36: 31 caught-up filler threads (mix of CHAT and SLACK) so total = 36 > 32, triggering use_bulk in threadviews.pion.
  for (let i = 0; i < 25; i++) {
    const t = openChat(`fill-chat-${i}`);
    say(t, "person", "p@x", `hi ${i}`);
    say(t, "agent", `fill-chat-${i}`, `ok ${i}`);
    db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 2, 1)").run(t);
  }
  for (let i = 0; i < 6; i++) {
    const t = openSlack(`200.${i}`);
    say(t, "person", "U2", `slack ${i}`);
    db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 1, 1)").run(t);
  }

  const worker = readersOf(data, null);
  const program = readersOf(data, binary);
  const viewer = { email: "p@x", workspace: "w", home: true };
  try {
    // Positive control: first read with dropped (unread=2) and slackUnread (unread=2) must hit unread_batch_sql.
    const progList = JSON.parse(await program.read("threads", { viewer, session: null, lang: "en" }, "en")) as Record<string, any>[];
    const workList = JSON.parse(await worker.read("threads", { viewer, session: null, lang: "en" }, "en")) as Record<string, any>[];
    assert.equal(progList.length, 36, "expected 36 threads (> 32 use_bulk threshold)");
    assert.equal(workList.length, 36);
    const workUnreadById = new Map(workList.map((r) => [r.id, r.unread]));
    for (const r of progList) {
      assert.equal(r.unread, workUnreadById.get(r.id), `unread parity mismatch on thread ${r.id}`);
    }
    assert.equal(progList.find((r) => r.id === dropped)?.unread, 2, "dropped thread_state row must still report true unread count");
    assert.equal(progList.find((r) => r.id === slackUnread)?.unread, 2, "Slack thread must report true unread count");
    assert.equal(progList.find((r) => r.id === trailingNonMsg)?.unread, 0, "trailing non-message entry must be skipped via skip_by_last_said");
    assert.equal(progList.find((r) => r.id === caughtUp)?.unread, 0);
    assert.equal(progList.find((r) => r.id === empty)?.unread, 0);

    const posMeters = await program.meterAll({ take: true });
    assert.ok(
      JSON.stringify(posMeters).includes("(SELECT COUNT(*) FROM (SELECT ? FROM entries e WHERE e.thread = CAST(json_extract(j.value"),
      "positive control: use_bulk (>32 threads) with unread threads must execute unread_batch_sql",
    );

    // Negative control: mark dropped and slackUnread as read while keeping trailingNonMsg at read_n=2 < max_n=3.
    db.prepare("UPDATE reads SET n = 3 WHERE viewer = 'p@x' AND thread = ?").run(dropped);
    db.prepare("UPDATE reads SET n = 3 WHERE viewer = 'p@x' AND thread = ?").run(slackUnread);
    const allRead = JSON.parse(await program.read("threads", { viewer, session: null, lang: "en" }, "en")) as Record<string, any>[];
    const allReadWork = JSON.parse(await worker.read("threads", { viewer, session: null, lang: "en" }, "en")) as Record<string, any>[];
    assert.equal(allRead.length, 36);
    for (const r of allRead) assert.equal(r.unread, 0, `expected unread=0 on thread ${r.id}`);
    assert.deepEqual(
      allRead.map((r) => [r.id, r.unread]),
      allReadWork.map((r) => [r.id, r.unread]),
      "all-read unread parity with worker across all 36 threads",
    );

    const negMeters = await program.meterAll({ take: true });
    assert.ok(
      !JSON.stringify(negMeters).includes("(SELECT COUNT(*) FROM (SELECT ? FROM entries e WHERE e.thread = CAST(json_extract(j.value"),
      "negative control: unread_batch_sql must be skipped completely (0 runs) when all 36 threads are caught up via last_entry or last_said",
    );
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("unread cap 100 boundary parity (threads + thread) and O(1) 1x/3x/10x scale gate", { skip: binary === null ? "the reader is not built here" : false }, async (t) => {
  const data = mkdtempSync(join(tmpdir(), "mb-reader-threads-unread-cap-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ connects: [] }));
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"));
  const db = store.db;
  let ts = 0;
  const openChat = (key: string) => {
    store.insertSession({ key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/w", token: key, createdAt: 1, lastActiveAt: 100, ws: "w", createdBy: "p@x" } as Parameters<Store["insertSession"]>[0]);
    const tid = store.openThread("ember", "CHAT", key, key, "p@x").id;
    db.prepare("UPDATE threads SET home = ? WHERE id = ?").run(key, tid);
    store.joinThread(tid, key, "ember");
    return tid;
  };
  const insertUnreadBatch = (tid: number, key: string, count: number) => {
    for (let i = 0; i < count; i++) {
      store.insertMessage({ ...newMessage(tid, String(++ts), "agent", key, `m${ts}`), at: 1000 + ts } as ReturnType<typeof newMessage>);
    }
  };

  // Part 1: Boundary parity (0, 1, 99, 100, 101, 500 -> 0, 1, 99, 100, 100, 100) across >32 threads (use_bulk) + single-thread UNREAD_SQL.
  const cases: [string, number, number][] = [
    ["u0", 0, 0],
    ["u1", 1, 1],
    ["u99", 99, 99],
    ["u100", 100, 100],
    ["u101", 101, 100],
    ["u500", 500, 100],
  ];
  const caseIds = new Map<string, number>();
  for (const [key, count] of cases) {
    const tid = openChat(key);
    caseIds.set(key, tid);
    if (count > 0) insertUnreadBatch(tid, key, count);
  }
  // 28 caught-up filler threads -> total 34 > 32 so GET /threads hits use_bulk.
  for (let i = 0; i < 28; i++) {
    const tid = openChat(`fill-${i}`);
    insertUnreadBatch(tid, `fill-${i}`, 1);
    db.prepare("INSERT INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, 1, 1)").run(tid);
  }

  const worker = readersOf(data, null);
  const program = readersOf(data, binary);
  const viewer = { email: "p@x", workspace: "w", home: true };
  try {
    const progList = JSON.parse(await program.read("threads", { viewer, session: null, lang: "en" }, "en")) as Record<string, any>[];
    const workList = JSON.parse(await worker.read("threads", { viewer, session: null, lang: "en" }, "en")) as Record<string, any>[];
    assert.equal(progList.length, 34);
    assert.equal(workList.length, 34);
    for (const [key, _count, expected] of cases) {
      const tid = caseIds.get(key)!;
      assert.equal(progList.find((r) => r.id === tid)?.unread, expected, `threads bulk program unread for ${key}`);
      assert.equal(workList.find((r) => r.id === tid)?.unread, expected, `threads bulk worker unread for ${key}`);
      const progOne = JSON.parse(await program.read("thread", { id: String(tid), viewer, lang: "en" }, "en")) as Record<string, any>;
      const workOne = JSON.parse(await worker.read("thread", { id: String(tid), viewer, lang: "en" }, "en")) as Record<string, any>;
      assert.equal(progOne.unread, expected, `single thread program unread for ${key}`);
      assert.equal(workOne.unread, expected, `single thread worker unread for ${key}`);
    }

    // Part 2: 1x / 3x / 10x O(1) scale gate on unread_batch_sql (200 / 600 / 2,000 unread messages on one thread;
    // mark all other boundary threads as read so only the target thread enters unread_batch_sql).
    for (const [key, count] of cases) {
      if (count > 0) db.prepare("INSERT OR REPLACE INTO reads (viewer, thread, n, at) VALUES ('p@x', ?, ?, 1)").run(caseIds.get(key)!, count);
    }
    const targetTid = caseIds.get("u0")!;
    const extractBatchSteps = (meters: unknown[]) => {
      let totalSteps = 0;
      let totalCalls = 0;
      for (const m of meters as { entries: { text: string; steps: number; calls: number }[] }[]) {
        for (const e of m.entries) {
          if (e.text.includes("(SELECT COUNT(*) FROM (SELECT ? FROM entries e WHERE e.thread = CAST(json_extract(j.value")) {
            totalSteps += e.steps;
            totalCalls += e.calls;
          }
        }
      }
      return { totalSteps, totalCalls };
    };
    const measureAt = async (addCount: number) => {
      insertUnreadBatch(targetTid, "u0", addCount);
      await program.meterAll({ take: true });
      const list = JSON.parse(await program.read("threads", { viewer, session: null, lang: "en" }, "en")) as Record<string, any>[];
      const unread = list.find((r) => r.id === targetTid)?.unread;
      const { totalSteps, totalCalls } = extractBatchSteps(await program.meterAll({ take: true }));
      assert.equal(unread, 100, "target thread unread must stay capped at 100");
      assert.equal(totalCalls, 1, "expected exactly 1 unread_batch_sql execution");
      return { unread, steps: totalSteps };
    };

    const r1x = await measureAt(200);
    const r3x = await measureAt(400); // total 600 (3x)
    const r10x = await measureAt(1400); // total 2000 (10x)
    t.diagnostic(`unread_batch_sql O(1) scale: 1x(200)=${r1x.steps} steps (unread=${r1x.unread}), 3x(600)=${r3x.steps} steps (unread=${r3x.unread}), 10x(2000)=${r10x.steps} steps (unread=${r10x.unread})`);
    assert.ok(r1x.steps > 0, `expected positive steps for 1x, got ${r1x.steps}`);
    assert.ok(r10x.steps <= Math.ceil(r1x.steps * 1.15), `10x steps (${r10x.steps}) exceeded 1.15x of 1x steps (${r1x.steps})`);
    assert.ok(r10x.steps < 5_000, `10x steps (${r10x.steps}) exceeded 5,000 ceiling`);
  } finally {
    worker.close(); program.close();
    store.close();
    rmSync(data, { recursive: true, force: true });
  }
});
