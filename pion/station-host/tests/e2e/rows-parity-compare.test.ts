// rows-parity-compare.ts held to finding what differs and nothing else: two databases written alike compare equal
// whatever their random ids, times and directories, and one column written otherwise is found, by its table and column.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fakeClaude } from "./cross-engine-harness.ts";
import { Ids, Namer, checkDerived, checkKept, compare, compareCalls, comparePrompts, compareReads, counted, dump, normalize, promptsIn, timesGiven, type Dump } from "./rows-parity-compare.ts";

/// A database as a station's would be after a chat was made in `dir` at `t0`: its own random key and token.
function made(dir: string, t0: number, key: string, token: string, o: { told?: number | null; connect?: string } = {}) {
  const path = join(dir, "stillfail.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE sessions (key TEXT PRIMARY KEY, connect TEXT, workspace TEXT, token TEXT, created_at INTEGER, told_notes INTEGER, pid INTEGER)");
  db.exec("CREATE TABLE thread_sessions (thread INTEGER, session TEXT, connect TEXT, joined_at INTEGER, PRIMARY KEY (thread, session))");
  db.prepare("INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)").run(`chat:${key}`, o.connect ?? "chat", join(dir, "sessions/chat", key, "workspace"), token, t0 + 120, o.told === undefined ? 97 : o.told, null);
  db.prepare("INSERT INTO thread_sessions VALUES (1, ?, ?, ?)").run(`chat:${key}`, o.connect ?? "chat", t0 + 130);
  db.close();
  return path;
}

test("two databases written alike compare equal whatever their ids, times and directories", () => {
  const a = mkdtempSync(join(tmpdir(), "rp-a-"));
  const b = mkdtempSync(join(tmpdir(), "rp-b-"));
  try {
    const node = normalize(dump(made(a, 1_800_000_000_000, "c-1a2b3", "f".repeat(64))), { dirs: [[a, "<data>"]], marks: [["start", 1_800_000_000_000]] });
    const pion = normalize(dump(made(b, 1_800_000_050_000, "c-9e8d7", "0".repeat(64))), { dirs: [[b, "<data>"]], marks: [["start", 1_800_000_050_000]] });
    assert.deepEqual(compare(node, pion), []);
    assert.equal(node.sessions!.rows[0]!.key, "chat:<sessions.key#1>", "an id named by where it first came and its order");
    assert.equal(node.thread_sessions!.rows[0]!.session, "chat:<sessions.key#1>", "the same id the same name in another table");
    assert.equal(node.sessions!.rows[0]!.workspace, "<data>/sessions/chat/<sessions.key#1>/workspace", "a directory by what it is");
    assert.equal(node.sessions!.rows[0]!.created_at, "<t:@start>", "a time by the event it came during");
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("a column written otherwise is found by its table and column, a null apart from a value too", () => {
  const a = mkdtempSync(join(tmpdir(), "rp-a-"));
  const b = mkdtempSync(join(tmpdir(), "rp-b-"));
  try {
    const node = normalize(dump(made(a, 1_800_000_000_000, "c-1a2b3", "f".repeat(64))), { dirs: [[a, "<data>"]], marks: [["start", 1_800_000_000_000]] });
    const pion = normalize(dump(made(b, 1_800_000_000_000, "c-9e8d7", "0".repeat(64), { told: null, connect: "ember" })), { dirs: [[b, "<data>"]], marks: [["start", 1_800_000_000_000]] });
    const keys = compare(node, pion).map((d) => d.key).sort();
    assert.deepEqual(keys, ["sessions.connect: differs", "sessions.told_notes: differs", "thread_sessions.connect: differs"]);
    const told = compare(node, pion).find((d) => d.key === "sessions.told_notes: differs")!;
    assert.deepEqual([told.node, told.pion], ["97", "null"]);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("a row only one engine wrote is said as that row, not as columns of another; one written otherwise by its columns, a random id of the same column alike", () => {
  const t = (rows: Record<string, unknown>[]) => ({ turns: { cols: ["id", "kind", "outcome", "declared"], pk: ["id"], rows } });
  const node = t([{ id: "<t#1>", kind: "input", outcome: "completed", declared: "all_done" }, { id: "<t#2>", kind: "title", outcome: "completed", declared: "all_done" }]);
  const pion = t([{ id: "<t#9>", kind: "message", outcome: "completed", declared: "all_done" }]);
  assert.deepEqual(compare(node, pion).map((d) => d.key), ["turns.kind: differs", "turns: row only in node"]);
});

test("the kept list is held both ways: a difference not listed is new, one listed and gone is closed, each as many times as listed", () => {
  const found = (...keys: string[]) => counted(keys.map((key) => ({ key, node: "", pion: "" })));
  assert.deepEqual(checkKept(found("a"), { a: { why: "why (PR)", rows: 1 } }, "f"), []);
  assert.equal(checkKept(found("a", "b"), { a: { why: "why", rows: 1 } }, "f").length, 1, "b is new");
  assert.equal(checkKept(found(), { a: { why: "why", rows: 1 } }, "f").length, 1, "a is closed");
  assert.equal(checkKept(found("a"), { a: { why: "", rows: 1 } }, "f").length, 1, "a says not why");
  assert.equal(checkKept(found("a", "a"), { a: { why: "why", rows: 1 } }, "f").length, 1, "a found once more than listed: new");
  assert.equal(checkKept(found("a"), { a: { why: "why", rows: 2 } }, "f").length, 1, "a found once fewer than listed: count it down");
});

test("calls made of a platform compare as sequences: a ts and a directory as what they are, one call only an engine made as that call, a field written otherwise by its name", () => {
  const namers = () => ({ node: new Namer({ dirs: [["/n/data", "<data>"]], marks: [["start", 1_800_000_000_000]] }), pion: new Namer({ dirs: [["/p/data", "<data>"]], marks: [["start", 1_800_000_050_000]] }) });
  const post = (ts: string, text: string, dir: string) => ({ method: "chat.postMessage", params: { channel: "C1", thread_ts: ts, text, blocks: JSON.stringify([{ type: "markdown", text: `${text} in ${dir}` }]) } });
  const node = [{ method: "auth.test", params: {} }, { method: "chat.postMessage", params: { channel: "C1", text: "working" } }, post("1800000000.000100", "hello", "/n/data/x")];
  const pion = [{ method: "auth.test", params: {} }, post("1800000050.000100", "hello", "/p/data/x")];
  assert.deepEqual(compareCalls("slack", node, pion, namers()).map((d) => d.key), ["slack chat.postMessage: call only in node"]);
  const otherwise = [{ method: "auth.test", params: {} }, post("1800000050.000100", "hi", "/p/data/x")];
  assert.deepEqual(compareCalls("slack", node.filter((_, i) => i !== 1), otherwise, namers()).map((d) => d.key).sort(), ["slack chat.postMessage.blocks: differs", "slack chat.postMessage.text: differs"]);
  assert.deepEqual(compareCalls("slack", node.filter((_, i) => i !== 1), pion, namers()), []);
});

test("prompts compare line by line, what is the run's own put in its place, a prompt only an engine gave as that one", () => {
  const namers = () => ({ node: new Namer({ dirs: [["/n/data", "<data>"]], marks: [["start", 1_800_000_000_000]] }), pion: new Namer({ dirs: [["/p/data", "<data>"]], marks: [["start", 1_800_000_050_000]] }) });
  const said = (dir: string, chat: string) => `You work in ${dir}/sessions/chat/${chat}/workspace.\nAnswer with chat_post.`;
  assert.deepEqual(comparePrompts("app", [said("/n/data", "c-1a2b3")], [said("/p/data", "c-9e8d7")], namers()), []);
  const found = comparePrompts("app", [said("/n/data", "c-1a2b3"), "do: hi"], [said("/p/data", "c-9e8d7").replace("chat_post", "say")], namers());
  assert.deepEqual(found.map((d) => d.key), ["prompt app: differs", "prompt app: only in node"]);
  assert.deepEqual([found[0]!.node, found[0]!.pion], ["Answer with chat_post.", "Answer with say."]);
});

test("what differs in a derived table is said as following from a held difference or from none, listed or not, and fails nothing; a listed table no code makes does", () => {
  const derived = { usage_15m: { by: "the usage counter", why: "its own step", done: "none" } };
  const kept = {
    differences: { "sessions.ws: differs": "why" },
    derivedExplained: { "usage_15m.scope: differs": "sessions.ws: differs" },
    derivedUnexplained: { "usage_15m.calls: differs": "the counter's step: read before or after the stop" },
  };
  const d = (key: string) => ({ key, node: "", pion: "" });
  const made = (t: string) => ["sessions", "usage_15m"].includes(t);
  const ok = checkDerived([d("sessions.ws: differs"), d("usage_15m.scope: differs"), d("usage_15m.calls: differs"), d("usage_15m.input: differs")], made, derived, kept, "f");
  assert.deepEqual([ok.explained, ok.unexplained, ok.unlisted, ok.absent, ok.errors], [[["usage_15m.scope: differs", "sessions.ws: differs"]], ["usage_15m.calls: differs", "usage_15m.input: differs"], ["usage_15m.input: differs"], [], []]);
  // (the held difference mended: what followed from it follows from none now, said, failing nothing)
  const mended = checkDerived([d("usage_15m.scope: differs")], made, derived, kept, "f");
  assert.deepEqual([mended.unexplained, mended.unlisted, mended.absent, mended.errors], [["usage_15m.scope: differs"], ["usage_15m.scope: differs"], ["usage_15m.calls: differs"], []]);
  assert.equal(checkDerived([], (t) => t === "sessions", derived, kept, "f").errors.length, 1, "a derived table no code makes");
  assert.equal(checkDerived([], made, { usage_15m: { by: "x", why: "", done: "none" } }, kept, "f").errors.length, 1, "a derived table saying not why");
});

// Astra's counterexamples (review of c8edc49832): each a real difference the comparer once took for none.

test("a prompt given again under the next process of the same --resume is kept beside the first, and a message twice in one prompt counts twice", () => {
  const dir = mkdtempSync(join(tmpdir(), "rp-fake-"));
  try {
    const bin = join(dir, "bin");
    const out = join(dir, "out");
    for (const d of [bin, out, join(dir, "scripts"), join(dir, "config")]) mkdirSync(d, { recursive: true });
    fakeClaude(bin);
    const user = (text: string) => JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";
    const run = (input: string) => {
      const ran = spawnSync("/bin/sh", [join(bin, "claude"), "--resume", "r-1"], { input, cwd: dir, env: { PATH: bin, FAKE_OUT: out, FAKE_SCRIPTS: join(dir, "scripts"), FAKE_STATION: "node", CLAUDE_CONFIG_DIR: join(dir, "config") } });
      assert.equal(ran.status, 0, ran.stderr.toString());
    };
    // (one process, then the next of the same runtime session given the same message)
    run(user("from the person\nhi again\nend"));
    run(user("from the person\nhi again\nend"));
    const prompts = promptsIn(out, ["r-1"]);
    assert.equal(prompts.length, 2, "the second process's prompt beside the first's, not over it");
    assert.equal(timesGiven(prompts, "hi again"), 2, "given twice: said twice");
    // (one prompt carrying the message twice)
    assert.equal(timesGiven(["a\nhi again\nb\nhi again\nc"], "hi again"), 2);
    assert.equal(timesGiven(["hi again"], "hi again"), 1, "a prompt that is the message alone");
    assert.equal(timesGiven(["say hi again"], "hi again"), 0, "a line of its own only");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an id pointing at another row than on Node is a difference: names are one to one, made where the rows are paired", () => {
  const db = (stop: string): Dump => ({
    turns: { cols: ["id", "session_key", "kind"], pk: ["id"], rows: [{ id: "<turns.id#1>", session_key: "s", kind: "input" }, { id: "<turns.id#2>", session_key: "s", kind: "input" }] },
    slack_stops: { cols: ["thread_ts", "turn_id"], pk: ["thread_ts"], rows: [{ thread_ts: "t", turn_id: stop }] },
  });
  assert.deepEqual(compare(db("<turns.id#1>"), db("<turns.id#1>")), []);
  assert.deepEqual(compare(db("<turns.id#1>"), db("<turns.id#2>")).map((d) => d.key), ["slack_stops.turn_id: differs"]);
  // (and an id in a call, a line or a read held to the same map as the rows)
  const ids = new Ids();
  compare(db("<turns.id#1>"), db("<turns.id#1>"), { ids });
  const namers = { node: new Namer({ dirs: [], marks: [] }), pion: new Namer({ dirs: [], marks: [] }) };
  assert.deepEqual(compareReads({ s: { turn: "<turns.id#1>" } }, { s: { turn: "<turns.id#2>" } }, namers, ids).map((d) => d.key), ["read s turn: differs"]);
  assert.deepEqual(comparePrompts("app", ["header\nstop <turns.id#1>"], ["header\nstop <turns.id#2>"], namers, ids).map((d) => d.key), ["prompt app: differs"]);
});

test("a difference is held for its chat and as many rows as listed: a held Slack one covers no App row", () => {
  // (an App chat on thread 1, a Slack chat on thread 2; the Slack thread's message differs as kept)
  const db = (slack: string, app: string): Dump => ({
    sessions: { cols: ["key"], pk: ["key"], rows: [{ key: "chat:<sessions.key#1>" }, { key: "sl:<sessions.key#2>" }] },
    thread_sessions: { cols: ["thread", "session"], pk: ["thread", "session"], rows: [{ thread: 1, session: "chat:<sessions.key#1>" }, { thread: 2, session: "sl:<sessions.key#2>" }] },
    entries: { cols: ["thread", "n", "text"], pk: ["thread", "n"], rows: [{ thread: 1, n: 1, text: "hello" }, { thread: 1, n: 2, text: app }, { thread: 2, n: 1, text: slack }] },
  });
  const chats = () => ({ node: new Map([["chat:<sessions.key#1>", "app"], ["sl:<sessions.key#2>", "slack"]]), pion: new Map([["chat:<sessions.key#1>", "app"], ["sl:<sessions.key#2>", "slack"]]) });
  const kept = { "entries.text [slack]: differs": { why: "the Slack thread's held difference", rows: 1 } };
  const held = (pion: Dump) => checkKept(counted(compare(db("hi from slack", "fine"), pion, { chats: chats() })), kept, "f");
  assert.deepEqual(held(db("hi from Slack", "fine")), []);
  assert.notDeepEqual(held(db("hi from Slack", "broken")), [], "an App message's text written otherwise is new");
  assert.deepEqual(compare(db("x", "fine"), db("y", "broken"), { chats: chats() }).map((d) => d.key).sort(), ["entries.text [app]: differs", "entries.text [slack]: differs"]);
});

test("an address in a text is put in its place only where the run gave it", () => {
  const namers = (addrs?: [string, string][]) => ({ node: new Namer({ dirs: [], addrs, marks: [] }), pion: new Namer({ dirs: [], addrs: addrs?.map(([, n], i) => [["127.0.0.1:9009"][i]!, n]), marks: [] }) });
  assert.deepEqual(comparePrompts("app", ["header\nuse 127.0.0.1:8001"], ["header\nuse 127.0.0.1:9009"], namers()).map((d) => d.key), ["prompt app: differs"]);
  assert.deepEqual(comparePrompts("app", ["header\nuse 127.0.0.1:8001"], ["header\nuse 127.0.0.1:9009"], namers([["127.0.0.1:8001", "<plane>"]])), []);
});

test("what the app reads compares lists and objects as values: one empty against one missing differs", () => {
  const namers = { node: new Namer({ dirs: [], marks: [] }), pion: new Namer({ dirs: [], marks: [] }) };
  assert.deepEqual(compareReads({ t: { page: { entries: [] } } }, { t: { page: {} } }, namers).map((d) => d.key), ["read t page.entries: only in node"]);
  assert.deepEqual(compareReads({ t: { page: { entries: [1, 2] } } }, { t: { page: { entries: [1] } } }, namers).map((d) => d.key), ["read t page.entries: differs", "read t page.entries[]: only in node"]);
  assert.deepEqual(compareReads({ t: { page: { entries: [] } } }, { t: { page: { entries: [] } } }, namers), []);
});

// The cutover owner's (review of 1691a11116): a path only one engine has and a value both have but differently are
// two things, never counted under one key, so one never stands for the other in the baseline.

test("a value only one engine reads is not counted as one both read differently", () => {
  const namers = { node: new Namer({ dirs: [], marks: [] }), pion: new Namer({ dirs: [], marks: [] }) };
  const turns = (...detail: (string | null)[]) => ({ "session app": { turns: detail.map((d) => ({ detail: d })) } });
  const kept = { "read session app turns[].detail: differs": { why: "a stop (PR)", rows: 1 } };
  const found = (n: Record<string, unknown>, p: Record<string, unknown>) => counted(compareReads(n, p, namers).filter((d) => d.key.includes(".detail")));
  assert.deepEqual(checkKept(found(turns(null), turns("other: stopped")), kept, "f"), [], "the one listed");
  const more = checkKept(found(turns(null), turns("other: stopped", null)), kept, "f");
  assert.equal(more.length, 1, "a turn only Pion has is new beside it: " + more.join("; "));
  assert.match(more[0]!, /turns\[\]\.detail: only in pion/);
});

// Neon's (review of c8edc49832): a column referring to an id, a call's field and what the app reads are held to whole
// names; only a table's own primary key is paired whatever its order.

test("an id a column refers to, a call carries or the app reads is held whole: another order's is a difference", () => {
  const sessions = (rt: string, about: string): Dump => ({
    sessions: { cols: ["key", "runtime_session_id"], pk: ["key"], rows: [{ key: "chat:<sessions.key#1>", runtime_session_id: rt }] },
    turns: { cols: ["id", "session_key", "about_ts"], pk: ["id"], rows: [{ id: "<turns.id#1>", session_key: "chat:<sessions.key#1>", about_ts: about }] },
  });
  assert.deepEqual(compare(sessions("<sessions.runtime_session_id#1>", "<slack.ts#1>"), sessions("<sessions.runtime_session_id#1>", "<slack.ts#1>")), []);
  assert.deepEqual(compare(sessions("<sessions.runtime_session_id#1>", "<slack.ts#1>"), sessions("<sessions.runtime_session_id#2>", "<slack.ts#1>")).map((d) => d.key), ["sessions.runtime_session_id: differs"]);
  assert.deepEqual(compare(sessions("<sessions.runtime_session_id#1>", "<slack.ts#1>"), sessions("<sessions.runtime_session_id#1>", "<slack.ts#2>")).map((d) => d.key), ["turns.about_ts: differs"]);
  const namers = () => ({ node: new Namer({ dirs: [], marks: [] }), pion: new Namer({ dirs: [], marks: [] }) });
  const update = (ts: string) => [{ method: "chat.update", params: { channel: "C1", ts, text: "x" } }];
  assert.deepEqual(compareCalls("slack", update("<slack.ts#1>"), update("<slack.ts#2>"), namers()).map((d) => d.key), ["slack chat.update.ts: differs"]);
  const post = (ts: string) => [{ method: "chat.postMessage", params: { channel: "C1", thread_ts: ts, text: "x" } }];
  assert.deepEqual(compareCalls("slack", post("<slack.ts#1>"), post("<slack.ts#3>"), namers()).map((d) => d.key), ["slack chat.postMessage.thread_ts: differs"]);
  assert.deepEqual(compareReads({ "session app": { lastTurn: { id: "<turns.id#1>" } } }, { "session app": { lastTurn: { id: "<turns.id#2>" } } }, namers()).map((d) => d.key), ["read session app lastTurn.id: differs"]);
});

test("one more row on one side moves no other row's own key: the rest pair whatever their order, a reference to them held to the pairing", () => {
  const turns = (rows: [string, string][]): Dump => ({ turns: { cols: ["id", "kind"], pk: ["id"], rows: rows.map(([id, kind]) => ({ id, kind })) } });
  const node = turns([["<turns.id#1>", "input"], ["<turns.id#2>", "title"]]);
  const pion = turns([["<turns.id#1>", "nudge"], ["<turns.id#2>", "input"], ["<turns.id#3>", "title"]]);
  assert.deepEqual(compare(node, pion).map((d) => d.key), ["turns: row only in pion"]);
  const ids = new Ids();
  compare(node, pion, { ids });
  const namers = { node: new Namer({ dirs: [], marks: [] }), pion: new Namer({ dirs: [], marks: [] }) };
  assert.deepEqual(compareReads({ s: { lastTurn: "<turns.id#2>" } }, { s: { lastTurn: "<turns.id#3>" } }, namers, ids), [], "the title turn on each");
  assert.deepEqual(compareReads({ s: { lastTurn: "<turns.id#2>" } }, { s: { lastTurn: "<turns.id#2>" } }, namers, ids).map((d) => d.key), ["read s lastTurn: differs"], "Node's title turn against Pion's input turn");
});

test("prompts align by order and line similarity: an extra title prompt never masks a corrupted held message", () => {
  const namers = () => ({ node: new Namer({ dirs: [], marks: [["slack-thread", 1_800_000_000_000], ["slack-stop", 1_800_000_005_000]] }), pion: new Namer({ dirs: [], marks: [["slack-thread", 1_800_000_000_000], ["slack-stop", 1_800_000_005_000]] }) });
  const msg1 = '[Delivered at 2027-01-15T08:00:01.000Z (UTC)]\n<message via="slack" thread="C1/1800000000.000100" from="Ada (U1)">\n<@UBOT> do: hi\n</message>';
  const titlePrompt = '[Delivered at 2027-01-15T08:00:02.000Z (UTC)]\nThe chat C1/1800000000.000100 still has no title, and nobody is at work in it now. Give it one.';
  const heldMsg = '[Delivered at 2027-01-15T08:00:06.000Z (UTC)]\n<message via="slack" thread="C1/1800000000.000100" from="Ada (U1)">\n<@UBOT> do: hs held\nextra context line\n</message>';
  const heldMsgCorrupted = '[Delivered at 2027-01-15T08:00:06.000Z (UTC)]\n<message via="slack" thread="C1/1800000000.000100" from="Ada (U1)">\n<@UBOT> do: hs held\nCORRUPTED line\n</message>';
  const diffs = comparePrompts("slack", [msg1, titlePrompt, heldMsg], [msg1, heldMsgCorrupted], namers());
  assert.deepEqual(diffs.map((d) => d.key).sort(), ["prompt slack: differs", "prompt slack: only in node"]);
  const onlyN = diffs.find((d) => d.key === "prompt slack: only in node")!;
  assert.match(onlyN.node, /still has no title/);
  const diff = diffs.find((d) => d.key === "prompt slack: differs")!;
  assert.equal(diff.node, "extra context line");
  assert.equal(diff.pion, "CORRUPTED line");
  const kept = { "prompt slack: only in node": { why: "Slack title turn", rows: 1 } };
  const bad = checkKept(counted(diffs), kept, "side-by-side");
  assert.equal(bad.length, 1, "baseline holding only the title turn never hides heldMsg corruption: " + bad.join("; "));
  assert.match(bad[0]!, /prompt slack: differs/);
});

test("unmapped 64-hex digests and out-of-window ISO dates in user text are not erased", () => {
  const namers = () => ({ node: new Namer({ dirs: [], marks: [] }), pion: new Namer({ dirs: [], marks: [] }) });
  const digest = (ch: string) => `summary\nsha256=${ch.repeat(64)}\nend`;
  assert.deepEqual(comparePrompts("app", [digest("a")], [digest("b")], namers()).map((d) => d.key), ["prompt app: differs"]);
  const dated = (iso: string) => `schedule\ndeadline=${iso}\nend`;
  assert.deepEqual(comparePrompts("app", [dated("2027-01-01T00:00:00Z")], [dated("2028-01-01T00:00:00Z")], namers()).map((d) => d.key), ["prompt app: differs"]);
  const withWindow = () => ({ node: new Namer({ dirs: [], marks: [["start", 1_700_000_000_000]] }), pion: new Namer({ dirs: [], marks: [["start", 1_700_000_005_000]] }) });
  assert.deepEqual(comparePrompts("app", [dated("2027-01-01T00:00:00Z")], [dated("2028-01-01T00:00:00Z")], withWindow()).map((d) => d.key), ["prompt app: differs"]);
  // Known run-generated 64-hex ids (via Run.ids) and station metadata ISO stamps still normalize.
  const registered = {
    node: new Namer({ dirs: [], ids: [["a".repeat(64), "<mesh.node#1>"]], marks: [["start", Date.parse("2026-12-11T05:00:00Z")]] }),
    pion: new Namer({ dirs: [], ids: [["b".repeat(64), "<mesh.node#1>"]], marks: [["start", Date.parse("2026-12-11T05:00:05Z")]] }),
  };
  assert.deepEqual(
    comparePrompts(
      "app",
      [`[Delivered at 2026-12-11T05:00:01Z (UTC)]\n<message via="station" sent_at="2026-12-11T05:00:01Z">\nid=${"a".repeat(64)}\n</message>`],
      [`[Delivered at 2026-12-11T05:00:06Z (UTC)]\n<message via="station" sent_at="2026-12-11T05:00:06Z">\nid=${"b".repeat(64)}\n</message>`],
      registered,
    ),
    [],
  );
});

test("in-window ISO timestamps in user text are preserved verbatim while envelope metadata still normalizes", () => {
  const mark = Date.parse("2026-12-11T06:42:00Z");
  const namers = () => ({ node: new Namer({ dirs: [], marks: [["msg", mark]] }), pion: new Namer({ dirs: [], marks: [["msg", mark]] }) });
  const env = (sentAt: string, bodyIso: string) =>
    `[Delivered at ${sentAt} (UTC)]\n<message via="web" thread="CHAT/1796971320.000100" sent_at="${sentAt}" from="alice" ts="1796971320.000100">\nmeeting at ${bodyIso}\n</message>`;
  // Envelope timestamps normalize across runs when body is identical.
  assert.deepEqual(comparePrompts("app", [env("2026-12-11T06:42:01Z", "2026-12-11T06:42:05Z")], [env("2026-12-11T06:42:02Z", "2026-12-11T06:42:05Z")], namers()), []);
  // Different in-window timestamps inside user body must fail (wrapped, bare, quoting </message>, DB entries.text, and app read).
  const wrapped = comparePrompts("app", [env("2026-12-11T06:42:01Z", "2026-12-11T06:42:05Z")], [env("2026-12-11T06:42:01Z", "2026-12-11T06:42:45Z")], namers());
  assert.deepEqual(wrapped.map((d) => d.key), ["prompt app: differs"]);
  assert.equal(wrapped[0]!.node, "meeting at 2026-12-11T06:42:05Z");
  assert.equal(wrapped[0]!.pion, "meeting at 2026-12-11T06:42:45Z");
  const quotedEnd = comparePrompts(
    "app",
    [env("2026-12-11T06:42:01Z", "explain </message>\n2026-12-11T06:42:05Z")],
    [env("2026-12-11T06:42:01Z", "explain </message>\n2026-12-11T06:42:45Z")],
    namers(),
  );
  assert.deepEqual(quotedEnd.map((d) => d.key), ["prompt app: differs"]);
  const bare = comparePrompts("app", ["header\nmeeting at 2026-12-11T06:42:05Z\nfooter"], ["header\nmeeting at 2026-12-11T06:42:45Z\nfooter"], namers());
  assert.deepEqual(bare.map((d) => d.key), ["prompt app: differs"]);
  // Bare whole-value ISO timestamps in user text (DB entries.text and app read entries[].text) must still fail,
  // while explicit timestamp metadata columns (entries.at / entries[].at) continue to normalize.
  const entryDump = (at: string, text: string): Dump => ({
    entries: { cols: ["id", "at", "text"], pk: ["id"], rows: [{ id: 1, at, text }] },
  });
  const dNode = normalize(entryDump("2026-12-11T06:42:01Z", "2026-12-11T06:42:05Z"), { dirs: [], marks: [["msg", mark]] });
  const dPion = normalize(entryDump("2026-12-11T06:42:02Z", "2026-12-11T06:42:45Z"), { dirs: [], marks: [["msg", mark]] });
  assert.deepEqual(compare(dNode, dPion).map((d) => d.key), ["entries.text: differs"]);
  const readDiff = compareReads(
    { "entries app": { entries: [{ at: "2026-12-11T06:42:01Z", text: "2026-12-11T06:42:05Z" }] } },
    { "entries app": { entries: [{ at: "2026-12-11T06:42:02Z", text: "2026-12-11T06:42:45Z" }] } },
    namers(),
  );
  assert.deepEqual(readDiff.map((d) => d.key), ["read entries app entries[].text: differs"]);
  // Person-authored JSON bodies with timestamps are compared verbatim in DB, app read, and prompt independently:
  // keeping prompt identical while mutating only DB entries.text or only app read entries[].text still fails each check,
  // whereas station JSON metadata (entries.card) still normalizes timestamps.
  const j1 = '{"at":"2026-12-11T06:42:05Z"}';
  const j2 = '{"at":"2026-12-11T06:42:45Z"}';
  assert.deepEqual(comparePrompts("app", [env("2026-12-11T06:42:01Z", j1)], [env("2026-12-11T06:42:02Z", j1)], namers()), []);
  const personDump = (text: string, cardAt: string): Dump => ({
    entries: {
      cols: ["id", "author_kind", "at", "text", "card"],
      pk: ["id"],
      rows: [{ id: 1, author_kind: "person", at: "2026-12-11T06:42:01Z", text, card: `{"at":"${cardAt}"}` }],
    },
  });
  const pjNode = normalize(personDump(j1, "2026-12-11T06:42:01Z"), { dirs: [], marks: [["msg", mark]] });
  const pjPion = normalize(personDump(j2, "2026-12-11T06:42:02Z"), { dirs: [], marks: [["msg", mark]] });
  assert.deepEqual(compare(pjNode, pjPion).map((d) => d.key), ["entries.text: differs"]);
  const pjRead = compareReads(
    { "entries app": { entries: [{ authorKind: "person", at: "2026-12-11T06:42:01Z", text: j1 }] } },
    { "entries app": { entries: [{ authorKind: "person", at: "2026-12-11T06:42:02Z", text: j2 }] } },
    namers(),
  );
  assert.deepEqual(pjRead.map((d) => d.key), ["read entries app entries[].text: differs"]);
});

test("unregistered UUIDs in user text are not erased while DB-registered station/runtime UUIDs still normalize", () => {
  const u1 = "11111111-2222-3333-4444-555555555001";
  const u2 = "11111111-2222-3333-4444-555555555002";
  const namers = () => ({ node: new Namer({ dirs: [], marks: [] }), pion: new Namer({ dirs: [], marks: [] }) });
  const env = (body: string) => `<message via="web" thread="CHAT/1" from="alice">\n${body}\n</message>`;
  assert.deepEqual(comparePrompts("app", [env(`ref ${u1}`)], [env(`ref ${u2}`)], namers()).map((d) => d.key), ["prompt app: differs"]);
  assert.deepEqual(comparePrompts("app", [`header\nref ${u1}\nfooter`], [`header\nref ${u2}\nfooter`], namers()).map((d) => d.key), ["prompt app: differs"]);
  assert.deepEqual(compareReads({ chat: { text: `ref ${u1}` } }, { chat: { text: `ref ${u2}` } }, namers()).map((d) => d.key), ["read chat text: differs"]);
  // DB-registered PK and sessions.runtime_session_id UUIDs normalize across tables and references.
  const makeDump = (turnId: string, rtId: string, bodyUuid: string): Dump => ({
    sessions: { cols: ["key", "runtime_session_id"], pk: ["key"], rows: [{ key: "chat:c-11111", runtime_session_id: rtId }] },
    turns: { cols: ["id", "session_key"], pk: ["id"], rows: [{ id: turnId, session_key: "chat:c-11111" }] },
    entries: { cols: ["id", "turn_id", "text"], pk: ["id"], rows: [{ id: 1, turn_id: turnId, text: `ref ${bodyUuid}` }] },
  });
  const n1 = new Namer({ dirs: [], marks: [] });
  const p1 = new Namer({ dirs: [], marks: [] });
  const dNode = normalize(makeDump("aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaa1", "node-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbb1", u1), { dirs: [], marks: [] }, n1);
  const dPion = normalize(makeDump("cccccccc-cccc-cccc-cccc-ccccccccccc1", "pion-dddddddd-dddd-dddd-dddd-ddddddddddd1", u2), { dirs: [], marks: [] }, p1);
  assert.equal(dNode.sessions!.rows[0]!.runtime_session_id, "<fake>-<sessions.runtime_session_id#1>");
  assert.equal(dPion.sessions!.rows[0]!.runtime_session_id, "<fake>-<sessions.runtime_session_id#1>");
  assert.equal(dNode.entries!.rows[0]!.turn_id, "<turns.id#1>");
  assert.equal(dPion.entries!.rows[0]!.turn_id, "<turns.id#1>");
  // Only the unregistered user body UUID differs.
  assert.deepEqual(compare(dNode, dPion).map((d) => d.key), ["entries.text: differs"]);
});
