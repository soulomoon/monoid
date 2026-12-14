import assert from "node:assert/strict";
import { test } from "node:test";
import { RECONNECT_MS } from "../src/station/sync.ts";
import { entriesOf } from "../src/station/channel-kinds.ts";
import { Core } from "../src/core.ts";
import { HostWire } from "../src/station/wire.ts";
import { run } from "./run.ts";
import { SqlError } from "../src/host.ts";
import { observe } from "../src/reactive.ts";
import { apply, readsOf, subscribe, v } from "./helpers.ts";
import { base, entry, started, status, threadView, type Answers } from "./station-fixture.ts";

const address = "ws/st";
const report = (inlinePreview: string | undefined, path = "/w/page.html", n = 3) => ({
  ...entry(n, "[page](page.html)"), quotes: [], declared: null, authorKind: "agent", author: "k1",
  attachments: [{ name: "page.html", path, size: 3, ...(inlinePreview === undefined ? {} : { inlinePreview }) }],
});
const entries = "/threads/7/entries?revisedAfter=";
const page = (after = 0) => `GET ${entries}${after}&limit=8`;
const fixture = (): Answers => ({
  ...base(),
  "GET /threads/7/entries?limit=50": { last: 3, entries: [entry(1, "one"), entry(2, "two"), report("old")] },
});
const start = async (answers = fixture()) => {
  const s = await started(answers);
  return withCache(s, answers);
};
function withCache(s: Awaited<ReturnType<typeof started>>, answers: Answers) {
  const db = s.core.inner.data.of(address)!;
  const text = () => db.sql.all("SELECT json FROM entry_preview WHERE station = ? AND thread = 7 AND n = 3", [address]);
  const changed = () => s.push("chat-changed", { thread: 7 });
  const flush = () => s.host.time.pass(1_000, 30);
  const gets = () => s.host.requests.flatMap(r => r.url.includes("revisedAfter") ? [r.url.split("/admin/api")[1]] : []);
  const lists = () => s.host.requests.flatMap(r => r.url.endsWith("/changed/threads?archived=0") ? ["POST /changed/threads"]
    : readsOf(r).filter(url => url.endsWith("/admin/api/threads?archived=0")).map(() => "GET /threads"));
  const state = () => JSON.stringify({ lists: lists(), gets: gets(), preview: text(), view: db.thread(address, 7),
    pending: db.stationDoc(address, "memory\nattachmentPending/7"), applied: db.stationDoc(address, "memory\nattachmentRevision/7") });
  return { ...s, answers, db, text, changed, flush, gets, lists, state };
}

// A cold stream already took its snapshot. Only a stream going on from its cursor can miss one.
async function resume(s: Awaited<ReturnType<typeof start>>) {
  s.push("overview", {}, "1f2e3d4c.9");
  await s.host.settle();
  s.gate.resumes = true;
  s.end();
  await s.host.time.pass(RECONNECT_MS + 50, 50);
  assert.match(s.streams.at(-1)!.path, /since=1f2e3d4c.9/);
}

for (const query of ["page", "absent"]) {
  test(`said: held search '${query}' keeps its scan through a correction and updates when words change`, async t => {
    const s = await start({ ...fixture(), [`GET /search?q=${query}&limit=6`]: { building: false, groups: [] } });
    t.after(() => s.core.close());
    const data = s.core.inner.data;
    const values = new Map();
    const reads = t.mock.method(s.db.sql, "all");
    const kept = t.mock.method(data, "saidFoundKept");
    const scans = () => reads.mock.calls.filter(c => c.arguments[0].includes("FROM said s WHERE")).length;
    const hits = () => {
      apply(s.host, values);
      return v(values, 1).messages.map((m: { seq: number }) => m.seq);
    };
    subscribe(s.core, s.core.connect(), 1, { topic: "search", scope: "ws", query });
    await s.flush();
    const before = query === "page" ? [3] : [];
    assert.deepEqual(hits(), before);
    assert.ok(scans() > 0);
    const hold = s.host.hold(page().slice(4));
    s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 9 };
    s.answers[page()] = { last: 3, revisedThrough: 9, entries: [report("new")] };
    s.changed();
    await s.flush();
    reads.mock.resetCalls();
    kept.mock.resetCalls();
    hold();
    await s.flush();
    assert.deepEqual(s.text(), [['{"0":"new"}']]);
    assert.deepEqual(hits(), before);
    const rows = reads.mock.calls.filter(c => c.arguments[0].includes("SELECT station, archived, id FROM chat")).length;
    t.diagnostic(JSON.stringify({ query, scans: scans(), keptReads: kept.mock.callCount(), rows }));
    const fileScans = scans();
    const fileReads = kept.mock.callCount();
    s.db.putLog("entry", address, "7", [[3, { ...report("new"), text: "absent" }]]);
    await s.flush();
    assert.deepEqual(hits(), before.length ? [] : [3]);
    assert.ok(scans() > fileScans);
    assert.equal(fileScans, 0);
    if (!before.length) assert.equal(fileReads, 0);
  });
}

test("said: only all-attachment batches leave the search current, including repeated numbers and edits", async t => {
  const s = await start();
  t.after(() => s.core.close());
  const data = s.core.inner.data;
  const read = () => data.findSaid([address], ["page"], 4);
  const words: string[][] = [];
  const stop = observe(() => words.push(read().map(m => m.text)), run => run());
  t.after(stop);
  let logs = 0;
  data.onLogChange((table, station, id) => {
    if (table === "entry" && station === address && id === "7") logs++;
  });
  const put = (rows: [number, unknown][], cut: number | null = null) => s.db.putLog("entry", address, "7", rows, cut);
  const added = { ...entry(1, "one"), attachments: report(undefined).attachments };
  const old = report("old");
  const next = report("new");
  put([[1, added], [3, next], [3, old]]);
  s.db.settle();
  assert.equal(logs, 1);
  const fileOnly = words.slice();
  const edited = { ...report("old", "/edit", 4), kind: "edit", target: 3, text: "page edited" };
  put([[4, edited]]);
  s.db.settle();
  assert.deepEqual(words.at(-1), [edited.text]);
  const beforeEdit = words.length;
  put([[4, { ...edited, attachments: [] }], [3, next]]);
  s.db.settle();
  const editReads = words.length - beforeEdit;
  for (const change of [{ author: "other" }, { at: 40 }, { text: "page again" }, { authorKind: "person" }]) {
    const count = words.length;
    put([[4, { ...edited, ...change }], [4, edited]]);
    s.db.settle();
    assert.equal(words.length, count + 1);
  }
  put([], 3);
  s.db.settle();
  assert.deepEqual(words.at(-1), [old.text]);
  assert.deepEqual(fileOnly, [[old.text]]);
  assert.equal(editReads, 0);
});

for (const first of [true, false]) {
  test(`said: a text change survives a file change in one transaction (file first: ${first})`, async t => {
    const s = await start();
    t.after(() => s.core.close());
    const run = () => s.core.inner.data.findSaid([address], ["page"], 4);
    const hits: number[][] = [];
    t.after(observe(() => hits.push(run().map(m => m.seq)), job => job()));
    const file = () => s.db.reviseHeld("entry", address, "7", [[3, report("new")]]);
    const text = () => s.db.putLog("entry", address, "7", [[2, entry(2, "another page")]]);
    s.db.batch(() => {
      if (first) file();
      text();
      if (!first) file();
    });
    s.db.settle();
    assert.deepEqual(hits, [[3], [3, 2]]);
  });
}

test("said: rollback discards a search made between mixed writes", async t => {
  const s = await start();
  t.after(() => s.core.close());
  const read = () => s.db.findSaid([address], ["page"], 4).map(m => m.seq);
  s.db.settle();
  assert.deepEqual(read(), [3]);
  const exec = s.db.sql.exec.bind(s.db.sql);
  let fail = true;
  t.mock.method(s.db.sql, "exec", (sql: string) => {
    if (fail && sql === "COMMIT") {
      fail = false;
      throw new SqlError("disk full", "full");
    }
    exec(sql);
  });
  s.db.batch(() => {
    s.db.putLog("entry", address, "7", [[2, entry(2, "another page")]]);
    assert.deepEqual(read(), [3, 2]);
    s.db.reviseHeld("entry", address, "7", [[3, report("new")]]);
  });
  assert.equal(s.db.settle(), "rolledBack");
  assert.deepEqual(read(), [3]);
  assert.deepEqual(s.text(), [['{"0":"old"}']]);
});

test("chat-changed replaces a held preview at the same n, path and length without fetching the file", async (t) => {
  const s = await start();
  t.after(() => s.core.close());
  assert.deepEqual(s.text(), [['{"0":"old"}']]);
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 9 };
  s.answers[page()] = { last: 3, revisedThrough: 9, entries: [report("new")] };
  s.changed();
  s.changed();
  await s.flush();
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  s.changed();
  await s.flush();
  assert.deepEqual(s.gets(), [entries + "0&limit=8"]);
  assert.ok(!s.host.requests.some(r => r.url.includes("page.html")));
});

test("missed reads content revisions despite an unchanged last, and only replaces rows held in each log", async (t) => {
  const s = await start();
  t.after(() => s.core.close());
  await resume(s);
  const letter = { ...report(undefined, "/old", 1), letter: { way: "in", title: "Test", link: null } };
  s.db.putLog("letter", address, "7", [[1, letter]]);
  const neighbor = s.db.logRange("entry", address, "7", 2, 2).get(2);
  s.answers["GET /threads"] = [{ ...threadView(7, 3), entryRevision: 11, letterRevision: 4, lettersLast: 1 }];
  s.answers[page()] = { last: 3, revisedThrough: 8, entries: [report("new", "/new")] };
  s.answers[page(8)] = { last: 3, revisedThrough: 11, entries: [report(undefined, "/end")] };
  s.answers["GET /threads/7/letters?revisedAfter=0&limit=8"] = {
    last: 2, revisedThrough: 4, letters: [{ ...letter, n: 2 }, { ...letter, attachments: [] }],
  };
  const release = s.host.hold(page(8).slice(4));
  s.push("missed", {});
  await s.flush();
  assert.deepEqual(s.lists(), ["GET /threads", "POST /changed/threads"], s.state());
  assert.equal(s.db.thread(address, 7).entryRevision, 11, s.state());
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentPending/7"), [11, 4], s.state());
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [8, 4], s.state());
  assert.deepEqual(s.text(), [['{"0":"new"}']], s.state());
  release();
  await s.flush();
  assert.deepEqual(s.text(), [], s.state());
  assert.equal(s.db.logRange("entry", address, "7", 2, 2).get(2), neighbor);
  assert.deepEqual(s.db.logRange("entry", address, "7", 3, 3).get(3).attachments, [{ name: "page.html", path: "/end", size: 3 }]);
  assert.deepEqual([...s.db.logRange("letter", address, "7", 1, 2)], [[1, { ...letter, attachments: [] }]]);
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [11, 4]);
  assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
  s.core.inner.stations.snapshot(address);
  await s.flush();
  assert.deepEqual(s.lists(), ["GET /threads", "POST /changed/threads", "POST /changed/threads"], s.state());
  assert.deepEqual(s.gets().filter(p => p.startsWith(entries)), [entries + "0&limit=8", entries + "8&limit=8"]);
  assert.equal(s.gets().length, 3);
});

async function restart(first: Awaited<ReturnType<typeof start>>) {
  await run(first.core.inner.data.written);
  first.core.close();
  await first.host.settle();
  first.gate.resumes = true;
  const { host, answers } = first;
  const core = await Core.create(host, { clock: host.time.clock, sample: 0, wire: () => new HostWire(host) });
  await host.time.pass(500);
  return withCache({ ...first, core }, answers);
}

test("a fresh cache takes corrected rows from its first ordinary page alone", async t => {
  const answers = fixture();
  answers["GET /threads"] = [{ ...threadView(7, 3), entryRevision: 7, letterRevision: 9 }];
  const s = await start(answers);
  t.after(() => s.core.close());
  assert.deepEqual(s.text(), [['{"0":"old"}']], s.state());
  assert.deepEqual(s.gets(), [], s.state());
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [7, 9], s.state());
  assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
  assert.equal(s.db.logEnds("letter", address, "7"), null);
});

for (const stage of ["summary", "page"]) {
  test(`restart resumes only the unfinished ${stage} from the persisted event cursor`, async t => {
    const first = await start();
    const summary = { ...threadView(7, 3), entryRevision: 2 };
    first.answers["GET /threads/7"] = stage === "summary" ? status(503, { error: "offline" }) : summary;
    first.answers[page()] = status(503, { error: "offline" });
    first.push("chat-changed", { thread: 7 }, "1f2e3d4c.9");
    await first.flush();
    assert.deepEqual(first.db.stationDoc(address, "memory\nattachmentPending/7"), [stage === "summary" ? 0 : 2, 0], first.state());
    const from = first.host.requests.length;
    first.answers["GET /threads/7"] = summary;
    first.answers[page()] = { last: 3, revisedThrough: 2, entries: [report("new")] };
    const s = await restart(first);
    t.after(() => s.core.close());
    assert.match(s.streams.at(-1)!.path, /since=1f2e3d4c.9/);
    const reads = s.host.requests.slice(from).flatMap(readsOf).filter(url => url.includes("/threads")).map(url => url.split("/admin/api")[1]);
    assert.deepEqual(reads, [...(stage === "summary" ? ["/threads/7"] : []), entries + "0&limit=8"], s.state());
    assert.deepEqual(s.text(), [['{"0":"new"}']], s.state());
    assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [2, 0]);
    assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
  });
}

test("restart and missed with no delta route use the whole list and the same last", async t => {
  const first = await start();
  first.push("overview", {}, "1f2e3d4c.9");
  await first.flush();
  first.changes.on = false;
  const s = await restart(first);
  t.after(() => s.core.close());
  assert.match(s.streams.at(-1)!.path, /since=/);
  assert.deepEqual(s.text(), [['{"0":"old"}']], s.state());
  const { answers } = s;
  answers["GET /threads"] = [{ ...threadView(7, 3), entryRevision: 7 }];
  answers[page()] = { last: 3, revisedThrough: 7, entries: [report("new")] };
  s.push("missed", {});
  await s.flush();
  assert.equal(s.lists().filter(p => p === "GET /threads").length, 2, s.state());
  assert.deepEqual(s.gets(), [entries + "0&limit=8"], s.state());
  assert.deepEqual(s.text(), [['{"0":"new"}']], s.state());
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [7, 0]);
});

test("replayed chat-changed survives an ordinary append and an incomplete page survives resume", async (t) => {
  const s = await start();
  t.after(() => s.core.close());
  const sync = s.core.inner.stations;
  s.answers["GET /threads/7"] = { ...threadView(7, 4), entryRevision: 6 };
  s.answers[page()] = { last: 4, entries: [report("bad")] };
  sync.onEvent(address, "chat-changed", '{"thread":7}', true);
  s.push("thread", { id: 7, entries: [entry(4, "four")] }, "1f2e3d4c.9");
  await s.flush();
  assert.deepEqual(s.gets(), [entries + "0&limit=8"]);
  assert.deepEqual(s.text(), [['{"0":"old"}']]);
  assert.equal(s.db.stationDoc(address, "memory\nattachmentRevision/7"), undefined);
  s.answers[page()] = { last: 4, revisedThrough: 6, entries: [report("new")] };
  s.gate.resumes = true;
  s.end();
  await s.host.time.pass(RECONNECT_MS + 50, 50);
  await s.flush();
  assert.match(s.streams.at(-1)!.path, /since=/);
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  assert.equal(s.gets().length, 2);
});

test("a full same-number push supersedes an older history answer without a reply or arrival", async (t) => {
  const s = await start();
  t.after(() => s.core.close());
  const sync = s.core.inner.stations;
  const pending = sync.channels.batchedAs(entriesOf(address, 7), { latest: true });
  const calls: string[] = [];
  sync.onTold = () => calls.push("told");
  s.core.inner.sendTrace.onThreadReply = () => calls.push("reply");
  s.push("thread", { id: 7, entries: [report("new", "/new")] });
  await s.flush();
  pending.took({ _tag: "Success", success: s.answers["GET /threads/7/entries?limit=50"] });
  await s.flush();
  assert.deepEqual(calls, []);
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  assert.equal(s.db.thread(address, 7).lastMessage.attachments[0].path, "/new");
  assert.deepEqual(s.gets(), []);
});

test("late summaries and late revision pages cannot put a previous version back", async (t) => {
  const s = await start();
  t.after(() => s.core.close());
  subscribe(s.core, s.core.connect(), 1, { topic: "chat", station: address, thread: 7, session: null });
  await s.host.settle();
  await resume(s);
  const summary = (entryRevision: number, path: string) => {
    const view = threadView(7, 3);
    return { ...view, entryRevision, lastMessage: { ...view.lastMessage, attachments: [{ name: "page.html", path, size: 3 }] } };
  };
  s.answers["GET /threads"] = [summary(1, "/stale")];
  const releaseList = s.host.hold("/changed/threads?archived=0");
  s.push("missed", {});
  await s.host.settle();
  assert.ok(s.lists().includes("POST /changed/threads"), s.state());
  s.answers["GET /threads/7"] = summary(2, "/two");
  s.answers[page()] = { last: 3, revisedThrough: 2, entries: [report("two", "/two")] };
  const releasePage = s.host.hold(page().slice(4));
  s.changed();
  await s.flush();
  assert.equal(s.gets().length, 1);
  s.answers["GET /threads/7"] = summary(3, "/new");
  s.answers[page()] = { last: 3, revisedThrough: 3, entries: [report("new", "/new")] };
  s.answers[page(2)] = s.answers[page()];
  s.changed();
  await s.flush();
  releasePage();
  await s.flush();
  releaseList();
  await s.flush();
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  assert.equal(s.db.thread(address, 7).lastMessage.attachments[0].path, "/new");
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [3, 0]);
  assert.equal(s.gets().length, 2);
});

test("old stations, missing fields, wrong threads and stalled pages cannot advance the cursor", async (t) => {
  const s = await start();
  t.after(() => s.core.close());
  s.answers["GET /threads/7"] = threadView(7, 3);
  s.changed();
  await s.flush();
  assert.deepEqual(s.gets(), []);
  const bad = report("bad");
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 7 };
  for (const [i, body] of [
    { entries: [bad], revisedThrough: 0 },
    { entries: [] },
    { entries: [bad, { ...bad, thread: 8, n: 1 }] },
    { entries: [{ n: 3, thread: 7 }] },
    { entries: [bad], last: undefined },
    { entries: [{ ...bad, kind: "edit", target: null }] },
    { entries: [{ ...bad, attachments: [{}] }] },
  ].entries()) {
    s.answers[page()] = { last: 3, revisedThrough: 7, ...body };
    s.changed();
    await s.flush();
    assert.equal(s.gets().length, i + 1);
    assert.deepEqual(s.text(), [['{"0":"old"}']]);
    assert.equal(s.db.stationDoc(address, "memory\nattachmentRevision/7"), undefined);
  }
  s.push("thread-removed", { id: 7 });
  await s.flush();
  assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
});

test("a known unfinished target survives a lower summary after a failed page", async t => {
  const s = await start();
  t.after(() => s.core.close());
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 11 };
  s.answers[page()] = status(503, { error: "offline" });
  s.changed();
  await s.flush();
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentPending/7"), [11, 0], s.state());
  assert.equal(s.db.stationDoc(address, "memory\nattachmentRevision/7"), undefined);
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 9 };
  s.answers[page()] = { last: 3, revisedThrough: 9, entries: [report("mid")] };
  s.answers[page(9)] = { last: 3, revisedThrough: 11, entries: [report("new")] };
  s.changed();
  await s.flush();
  assert.deepEqual(s.text(), [['{"0":"new"}']], s.state());
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [11, 0]);
  assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
});

test("a same-number push keeps the latest file when an older summary lands", async t => {
  const s = await start();
  t.after(() => s.core.close());
  s.answers["GET /threads/7"] = threadView(7, 3);
  const release = s.host.hold("/admin/api/threads/7");
  s.changed();
  await s.flush();
  assert.ok(s.host.requests.some(r => r.url.endsWith("/admin/api/threads/7")));
  s.push("thread", { id: 7, entries: [report("new", "/new")] });
  await s.flush();
  release();
  await s.flush();
  assert.deepEqual(s.db.thread(address, 7).lastMessage.attachments, [{ name: "page.html", path: "/new", size: 3 }], s.state());
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  assert.deepEqual(s.gets(), []);
});

test("a replayed notification revises an edit and leaves the next append and its session intact", async t => {
  const answers = fixture();
  const edit = { ...report("old"), kind: "edit", target: 2, ts: null, text: null };
  answers["GET /threads/7/entries?limit=50"] = { last: 3, entries: [entry(1, "one"), entry(2, "two"), edit] };
  const s = await start(answers);
  t.after(() => s.core.close());
  const members = s.db.thread(address, 7).sessions;
  s.gate.head = "1f2e3d4c.10";
  await resume(s);
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 1 };
  s.answers[page()] = { last: 3, revisedThrough: 1, entries: [{ ...edit, attachments: report("new").attachments }] };
  s.push("chat-changed", { thread: 7 }, "1f2e3d4c.10");
  await s.flush();
  assert.deepEqual(s.gets(), [entries + "0&limit=8"], s.state());
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  assert.equal(s.db.logRange("entry", address, "7", 3, 3).get(3).target, 2);
  const from = s.host.requests.length;
  const calls: number[] = [];
  s.core.inner.stations.onTold = (_station, id) => calls.push(id);
  s.push("thread", { id: 7, entries: [entry(4, "four")] }, "1f2e3d4c.11");
  await s.flush();
  assert.deepEqual(calls, [7]);
  assert.equal(s.db.thread(address, 7).last, 4);
  assert.deepEqual(s.db.thread(address, 7).sessions, members);
  assert.deepEqual(s.host.requests.slice(from).flatMap(readsOf).filter(url => url.includes("/threads/7")), []);
});

const publicFile = (path: string) => ({ name: "page.html", path, size: 3, width: 20, height: 10, thumbhash: "abc", duration: 10, frames: 2 });
const fileRow = (n: number, path: string, target?: number) => ({
  ...report(undefined, path, n), kind: target ? "edit" : "message", target: target ?? null,
  attachments: [{ ...publicFile(path), inlinePreview: "new", pv: "local", internal: { private: true } }],
});
const tail = (last: number, seq: number, path: string, entryRevision?: number) => {
  const view = threadView(7, last, 0, 1);
  return { ...view, ...(entryRevision ? { entryRevision } : {}),
    lastMessage: { ...view.lastMessage!, seq, editedAt: null, attachments: [publicFile(path)] } };
};
const withTail = (last: number, seq: number) => start({
  ...base(),
  "GET /threads": [tail(last, seq, "/before")],
  "GET /threads/7/entries?limit=50": { last, entries: Array.from({ length: last }, (_, i) =>
    i + 1 === seq ? report("old", "/before", seq) : i + 1 === 2 && seq === 1 ?
      { ...report(undefined, "/before", 2), kind: "edit", target: 1 } : entry(i + 1, "notice")) },
});
const summaries = (s: Awaited<ReturnType<typeof start>>) => s.host.requests.flatMap(readsOf).filter(url => url.endsWith("/admin/api/threads/7"));

test("tail: a page ahead of a list corrects only public files and fences a later stale summary", async t => {
  const s = await withTail(1, 1);
  t.after(() => s.core.close());
  s.answers["GET /threads"] = [tail(1, 1, "/before", 3)];
  s.answers[page()] = { last: 1, revisedThrough: 4, entries: [fileRow(1, "/after")] };
  s.core.inner.stations.snapshot(address);
  await s.flush();
  assert.deepEqual(s.gets(), [entries + "0&limit=8"]);
  assert.equal(s.db.logRange("entry", address, "7", 1, 1).get(1).attachments[0].path, "/after");
  assert.deepEqual(s.db.thread(address, 7), tail(1, 1, "/after", 4));
  assert.equal(summaries(s).length, 0);
  s.answers["GET /threads/7"] = tail(1, 1, "/before", 3);
  s.changed();
  await s.flush();
  assert.equal(summaries(s).length, 1);
  assert.deepEqual(s.db.thread(address, 7), tail(1, 1, "/after", 4));
  assert.equal(s.gets().length, 1);
});

for (const order of ["original first", "edit first", "original alone"]) {
  test(`tail: final edit supplies the files regardless of page order (${order})`, async t => {
    const s = await withTail(2, 1);
    t.after(() => s.core.close());
    const original = fileRow(1, "/original");
    const edit = fileRow(2, "/edited", 1);
    const rows = order === "original first" ? [original, edit] : order === "edit first" ? [edit, original] : [original];
    s.answers["GET /threads/7"] = tail(2, 1, "/before", 3);
    s.answers[page()] = { last: 2, revisedThrough: order === "original alone" ? 3 : 4, entries: rows };
    s.changed();
    await s.flush();
    assert.deepEqual(s.db.thread(address, 7), order === "original alone" ? tail(2, 1, "/before", 3) : tail(2, 1, "/edited", 4));
    assert.equal(summaries(s).length, 1);
    s.push("thread", { id: 7, entries: [fileRow(2, "/push", 1), fileRow(1, "/wrong")] });
    await s.flush();
    assert.deepEqual(s.db.thread(address, 7).lastMessage.attachments, [publicFile("/push")]);
  });
}

test("tail: only a newer ambiguous edit before a notice calls for the merged summary", async t => {
  const s = await withTail(3, 1);
  t.after(() => s.core.close());
  s.answers["GET /threads"] = [tail(3, 1, "/before", 3)];
  s.answers["GET /threads/7"] = tail(3, 1, "/merged", 4);
  s.answers[page()] = { last: 3, revisedThrough: 4, entries: [fileRow(2, "/maybe", 1)] };
  const release = s.host.hold("/admin/api/threads/7");
  s.core.inner.stations.snapshot(address);
  await s.flush();
  assert.deepEqual(s.db.thread(address, 7), tail(3, 1, "/before", 3));
  assert.equal(summaries(s).length, 1);
  release();
  await s.flush();
  assert.deepEqual(s.db.thread(address, 7), tail(3, 1, "/merged", 4));
  assert.equal(s.gets().length, 1);
});

test("tail: an unrelated newer page cannot raise last or write a summary, and an edit is not its own target", async t => {
  const s = await withTail(2, 2);
  t.after(() => s.core.close());
  s.answers["GET /threads/7"] = tail(2, 2, "/before", 3);
  s.answers[page()] = { last: 10, revisedThrough: 4, entries: [fileRow(1, "/elsewhere")] };
  const release = s.host.hold(page().slice(4));
  s.changed();
  await s.flush();
  const before = s.db.thread(address, 7);
  release();
  await s.flush();
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [4, 0]);
  assert.equal(s.db.thread(address, 7), before);
  assert.equal(summaries(s).length, 1);
  s.push("thread", { id: 7, entries: [fileRow(2, "/wrong", 1)] });
  await s.flush();
  assert.deepEqual(s.db.thread(address, 7), tail(2, 2, "/before", 3));
});

test("tail: a partial page cannot undo the newer summary while the next page is out", async t => {
  const s = await withTail(1, 1);
  t.after(() => s.core.close());
  s.answers["GET /threads/7"] = tail(1, 1, "/after", 5);
  s.answers[page()] = { last: 1, revisedThrough: 3, entries: [fileRow(1, "/intermediate")] };
  s.answers[page(3)] = { last: 1, revisedThrough: 5, entries: [fileRow(1, "/after")] };
  const release = s.host.hold(page(3).slice(4));
  s.changed();
  await s.flush();
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [3, 0]);
  assert.deepEqual(s.db.thread(address, 7), tail(1, 1, "/after", 5));
  release();
  await s.flush();
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [5, 0]);
  assert.deepEqual(s.db.thread(address, 7), tail(1, 1, "/after", 5));
});

test("tail: a real append after its HTTP summary still arrives in a mixed correction burst", async t => {
  const s = await start();
  t.after(() => s.core.close());
  const sync = s.core.inner.stations;
  const calls: unknown[] = [];
  sync.onTold = (_address, _thread, items) => calls.push(items);
  s.core.inner.sendTrace.onThreadReply = () => calls.push("reply");
  const fourth = report("new", "/four", 4);
  s.answers["GET /threads/7"] = threadView(7, 4, 3, 1);
  const history = "/threads/7/entries?after=3&limit=50";
  s.answers["GET " + history] = { last: 4, entries: [fourth] };
  const release = s.host.hold(history);
  s.changed();
  await s.flush();
  assert.ok(s.host.requests.some(r => r.url.endsWith(history)));
  assert.equal(s.db.thread(address, 7).last, 4);
  assert.equal(s.db.logEnds("entry", address, "7")?.max, 3);
  s.push("thread", { id: 7, entries: [report("new", "/corrected"), fourth] });
  await s.flush();
  assert.deepEqual(calls, [[fourth], "reply"]);
  assert.equal(s.db.thread(address, 7).unread, 1);
  assert.equal(s.db.logEnds("entry", address, "7")?.max, 4);
  release();
  await s.flush();
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  s.push("thread", { id: 7, entries: [fourth] });
  await s.flush();
  assert.deepEqual(calls, [[fourth], "reply", [fourth], "reply"]);
  sync.onEvent(address, "thread", JSON.stringify({ id: 7, entries: [fourth] }), true);
  await s.flush();
  assert.equal(calls.length, 4);
});

test("tail: a push still announces a real arrival when its channel has let go", async t => {
  const s = await start();
  t.after(() => s.core.close());
  const { data, stations } = s.core.inner;
  const evicted = data.evicted.bind(data);
  t.mock.method(data, "evicted", (kind: Parameters<typeof evicted>[0], station: string, id: string) =>
    kind === "entry" && station === address && id === "7" || evicted(kind, station, id));
  s.answers["GET /threads/7"] = threadView(7, 4);
  s.changed();
  await s.flush();
  assert.equal(s.db.thread(address, 7).last, 4);
  const calls: number[] = [];
  stations.onTold = (_station, id) => calls.push(id);
  s.push("thread", { id: 7, entries: [entry(4, "four")] });
  await s.flush();
  assert.deepEqual(calls, [7]);
  assert.equal(s.db.logEnds("entry", address, "7")?.max, 3);
});

test("missing: an explicit empty tail advances only its cursor, even when last fell to zero", async t => {
  const s = await start();
  t.after(() => s.core.close());
  const calls: string[] = [];
  s.core.inner.stations.onTold = () => calls.push("told");
  s.core.inner.sendTrace.onThreadReply = () => calls.push("reply");
  const held = s.db.logRange("entry", address, "7", 3, 3).get(3);
  const rewrite = s.db.rewriteOf("entry", address, "7");
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 8 };
  s.answers[page()] = { last: 0, entries: [], revisedThrough: 8, revisedMissing: 8 };
  s.changed();
  await s.flush();
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [8, 0], s.state());
  assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
  assert.equal(s.db.rewriteOf("entry", address, "7"), rewrite);
  assert.equal(s.db.logRange("entry", address, "7", 3, 3).get(3), held);
  assert.equal(s.db.thread(address, 7).last, 3);
  assert.deepEqual(s.text(), [['{"0":"old"}']]);
  assert.deepEqual(calls, []);
  s.changed();
  await s.flush();
  assert.equal(s.gets().length, 1);
});

test("missing: mixed pages and a missing-only continuation keep entries and letters independent", async t => {
  const s = await start();
  t.after(() => s.core.close());
  const letter = { ...report(undefined, "/kept", 1), letter: { way: "out", title: "Test", link: null } };
  s.db.putLog("letter", address, "7", [[1, letter]]);
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 13, letterRevision: 1, lettersLast: 1 };
  s.answers[page()] = { last: 3, entries: [report("mid")], revisedThrough: 8, revisedMissing: 7 };
  s.answers[page(8)] = { last: 3, entries: [], revisedThrough: 11, revisedMissing: 3 };
  s.answers[page(11)] = { last: 3, entries: [report("new")], revisedThrough: 13, revisedMissing: 1 };
  s.answers["GET /threads/7/letters?revisedAfter=0&limit=8"] = { last: 0, letters: [], revisedThrough: 1, revisedMissing: 1 };
  s.changed();
  await s.flush();
  assert.deepEqual(s.gets().filter(p => p.startsWith(entries)), [0, 8, 11].map(n => entries + n + "&limit=8"), s.state());
  assert.equal(s.gets().length, 4);
  assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [13, 1]);
  assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
  assert.deepEqual(s.text(), [['{"0":"new"}']]);
  assert.deepEqual(s.db.logRange("letter", address, "7", 1, 1).get(1), letter);
});

test("missing: bad counts, last, progress or rows reject the entire page without looping", async t => {
  const s = await start();
  t.after(() => s.core.close());
  s.answers["GET /threads/7"] = { ...threadView(7, 3), entryRevision: 10 };
  for (const [i, body] of [
    ...[0, -1, 1.5, "1", null, true, Number.MAX_SAFE_INTEGER + 1, 8].map(revisedMissing => ({ revisedMissing })),
    { revisedMissing: 2, revisedThrough: 2 },
    { revisedMissing: 1, entries: [{ ...report("bad"), thread: 8 }] },
    { revisedMissing: 1, entries: [], revisedThrough: 0 },
    { revisedMissing: 9, entries: [] },
    ...[-1, 1.5, "0", Number.MAX_SAFE_INTEGER + 1, undefined].map(last => ({ last, revisedMissing: 1, entries: [] })),
  ].entries()) {
    s.answers[page()] = { last: 3, entries: [report("bad")], revisedThrough: 10, ...body };
    s.changed();
    await s.flush();
    assert.equal(s.gets().length, i + 1, s.state());
    assert.deepEqual(s.text(), [['{"0":"old"}']], s.state());
    assert.equal(s.db.stationDoc(address, "memory\nattachmentRevision/7"), undefined);
  }
});

for (const step of ["original", "later edit", "notice then restart"]) {
  test(`merged: a newer ambiguous page waits for a durable keyed summary (${step})`, async t => {
    const restartWhileWaiting = step === "notice then restart";
    const last = restartWhileWaiting ? 3 : 1;
    const first = await withTail(last, 1);
    let s = first;
    t.after(() => s.core.close());
    first.push("overview", {}, "1f2e3d4c.9");
    await first.flush();
    const held = tail(last, 1, "/before", 3);
    const current = tail(Math.max(2, last), 1, "/merged", 4);
    const edit = fileRow(2, "/merged", 1);
    const item = step === "original" ? fileRow(1, "/original") : edit;
    first.answers["GET /threads"] = [held];
    first.answers["GET /threads/7"] = current;
    first.answers["GET /threads/7/entries?after=1&limit=50"] = { last: 2, entries: [edit] };
    first.answers[page()] = { last: current.last, revisedThrough: 4, entries: [item] };
    const release = first.host.hold("/admin/api/threads/7");
    first.core.inner.stations.snapshot(address);
    await first.flush();
    assert.deepEqual(first.db.stationDoc(address, "memory\nattachmentRevision/7"), [4, 0], first.state());
    assert.deepEqual(first.db.thread(address, 7), held);
    assert.equal(first.db.logEnds("entry", address, "7")?.max, last);
    assert.equal(summaries(first).length, 1, first.state());
    const pending = first.db.stationDoc(address, "memory\nattachmentPending/7");
    if (restartWhileWaiting) {
      s = await restart(first);
      assert.match(s.streams.at(-1)!.path, /since=1f2e3d4c.9/);
    }
    release();
    await s.flush();
    assert.equal(summaries(s).length, restartWhileWaiting ? 2 : 1, s.state());
    assert.deepEqual(s.db.thread(address, 7), current);
    assert.deepEqual(s.gets(), [entries + "0&limit=8"]);
    assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
    assert.deepEqual(pending, [0, 0]);
  });
}

for (const offline of [false, true]) {
  test(`merged: the keyed summary restores the other unfinished log (letter offline: ${offline})`, async t => {
    let s = await withTail(3, 1);
    t.after(() => s.core.close());
    s.push("overview", {}, "1f2e3d4c.9");
    await s.flush();
    const letter = { ...report(undefined, "/old", 1), letter: { way: "out", title: "Test", link: null } };
    s.db.putLog("letter", address, "7", [[1, letter]]);
    const held = { ...tail(3, 1, "/before", 3), lettersLast: 1, letterRevision: 7 };
    s.answers["GET /threads"] = [held];
    s.answers["GET /threads/7"] = { ...tail(3, 1, "/merged", 4), lettersLast: 1, letterRevision: 7 };
    const path = "/threads/7/letters?revisedAfter=0&limit=8";
    const letters = { last: 1, letters: [{ ...letter, attachments: [] }], revisedThrough: 7 };
    s.answers["GET " + path] = offline ? status(503, { error: "offline" }) : letters;
    s.answers[page()] = { last: 3, revisedThrough: 4, entries: [fileRow(2, "/maybe", 1)] };
    const releaseSummary = s.host.hold("/admin/api/threads/7");
    s.core.inner.stations.snapshot(address);
    await s.flush();
    assert.equal(summaries(s).length, 1, s.state());
    const marker = s.db.stationDoc(address, "memory\nattachmentPending/7");
    assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [4, 0], s.state());
    releaseSummary();
    await s.flush();
    assert.deepEqual(marker, [0, 0], s.state());
    assert.deepEqual(s.db.thread(address, 7).lastMessage.attachments, [publicFile("/merged")]);
    if (offline) {
      assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [4, 0]);
      assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7")?.[1], 7);
      assert.equal(s.gets().filter(p => p === path).length, 1);
      const from = s.host.requests.length;
      s.answers["GET " + path] = letters;
      s = await restart(s);
      await s.flush();
      assert.match(s.streams.at(-1)!.path, /since=1f2e3d4c.9/);
      const reads = s.host.requests.slice(from).flatMap(readsOf).filter(url => url.includes("/threads")).map(url => url.split("/admin/api")[1]);
      assert.deepEqual(reads, [path], s.state());
    }
    assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), [4, 7], s.state());
    assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
    assert.deepEqual(s.db.logRange("letter", address, "7", 1, 1).get(1).attachments, []);
    assert.deepEqual(s.gets().filter(p => p.startsWith(entries)), [entries + "0&limit=8"]);
    assert.equal(s.gets().filter(p => p === path).length, offline ? 2 : 1);
  });
}

const checkedList = (s: Awaited<ReturnType<typeof start>>) =>
  s.db.sql.all("SELECT 1 FROM list WHERE station = ? AND list = 'attachmentRevisions'", [address]).length > 0;

for (const mode of ["corrected", "unchanged", "failed", "current"]) {
  test(`upgrade: an acknowledged change with no replay (${mode})`, async t => {
    let s = await start();
    t.after(() => s.core.close());
    s.answers["GET /threads/7"] = threadView(7, 3);
    s.push("chat-changed", { thread: 7 }, "1f2e3d4c.9");
    await s.flush();
    assert.equal(s.core.inner.data.record("heard", address), "1f2e3d4c.9");
    assert.ok(s.db.listed(address, "threads"));
    assert.deepEqual(s.text(), [['{"0":"old"}']]);
    assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
    assert.equal(s.db.stationDoc(address, "memory\nattachmentRevision/7"), undefined);
    // An older core kept the cursor and the history, but knew nothing of revisions.
    if (mode !== "current") s.db.sql.run("DELETE FROM list WHERE station = ? AND list = 'attachmentRevisions'", [address]);
    assert.equal(checkedList(s), mode === "current");
    assert.deepEqual(s.lists(), ["GET /threads"]);
    const single = summaries(s).length;
    const corrected = [{ ...threadView(7, 3), entryRevision: 9 }];
    s.answers["GET /threads"] = mode === "failed" ? status(409, { error: "unavailable" })
      : mode === "unchanged" ? [threadView(7, 3)] : corrected;
    s.answers[page()] = { last: 3, revisedThrough: 9, entries: [report("new")] };
    s = await restart(s);
    assert.match(s.streams.at(-1)!.path, /since=1f2e3d4c\.9/);
    const lists = ["GET /threads"];
    if (mode === "failed") {
      assert.equal(checkedList(s), false);
      assert.deepEqual(s.text(), [['{"0":"old"}']]);
      assert.deepEqual(s.gets(), []);
      assert.deepEqual(s.lists(), [...lists, "POST /changed/threads", "GET /threads"], s.state());
      lists.push("POST /changed/threads", "GET /threads");
      s.answers["GET /threads"] = corrected;
      s = await restart(s);
    }
    const changed = mode === "corrected" || mode === "failed";
    if (mode !== "current") lists.push("POST /changed/threads");
    assert.deepEqual(s.text(), changed ? [['{"0":"new"}']] : [['{"0":"old"}']], s.state());
    assert.deepEqual(s.lists(), lists, s.state());
    assert.ok(checkedList(s));
    assert.equal(s.db.stationDoc(address, "memory\nattachmentPending/7"), undefined);
    assert.deepEqual(s.db.stationDoc(address, "memory\nattachmentRevision/7"), changed ? [9, 0] : undefined);
    s = await restart(s);
    assert.match(s.streams.at(-1)!.path, /since=1f2e3d4c\.9/);
    assert.equal(s.core.inner.data.record("heard", address), "1f2e3d4c.9");
    assert.ok(checkedList(s));
    assert.deepEqual(s.lists(), lists);
    assert.deepEqual(s.gets(), changed ? [entries + "0&limit=8"] : []);
    assert.equal(summaries(s).length, single);
  });
}

for (const held of [false, true]) {
  test(`upgrade: a restored list with no entries (letter held: ${held})`, async t => {
    const view = { ...threadView(7, 0), lettersLast: held ? 1 : 0 };
    const letter = { ...report(undefined, "/old", 1), letter: { way: "out", title: "Test", link: null } };
    let s = await start({ ...base(), "GET /threads": [view],
      "GET /threads/7/entries?limit=50": { last: 0, entries: [] },
      "GET /threads/7/letters?limit=50": { last: 1, letters: [letter] } });
    t.after(() => s.core.close());
    s.push("overview", {}, "1f2e3d4c.9");
    await s.flush();
    assert.equal(s.db.logEnds("entry", address, "7"), null);
    if (held) s.db.putLog("letter", address, "7", [[1, letter]]);
    else assert.equal(s.db.logEnds("letter", address, "7"), null);
    s.db.sql.run("DELETE FROM list WHERE station = ? AND list = 'attachmentRevisions'", [address]);
    s.answers["GET /threads"] = [{ ...view, letterRevision: 4 }];
    const path = "/threads/7/letters?revisedAfter=0&limit=8";
    s.answers["GET " + path] = { last: 1, revisedThrough: 4, letters: [{ ...letter, attachments: [] }] };
    s = await restart(s);
    assert.match(s.streams.at(-1)!.path, /since=1f2e3d4c\.9/);
    assert.deepEqual(s.lists(), held ? ["GET /threads", "POST /changed/threads"] : ["GET /threads"], s.state());
    assert.deepEqual(s.gets(), held ? [path] : []);
    assert.equal(checkedList(s), held);
    if (held) assert.deepEqual(s.db.logRange("letter", address, "7", 1, 1).get(1).attachments, []);
  });
}
