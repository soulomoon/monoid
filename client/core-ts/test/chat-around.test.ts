// A quoted message names its original time. Exercise chat.around over the station wire and
// inspect both what its thread shows and which numbered entries the device actually kept.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { cancellable } from "../src/core/calls.ts";
import { Priority } from "../src/sync/scheduler.ts";
import { jsonResponse } from "../src/testing.ts";
import { get } from "../src/util.ts";
import { answers, apply, call, subscribe, v } from "./helpers.ts";
import { run } from "./run.ts";
import { base, entries, entry, started, stationLater, threadView } from "./station-fixture.ts";

const chat = { station: "ws/st", thread: 7 };
const topic = { topic: "thread", ...chat };
const last = 10000;
const gap = "from=9901&to=9950";
const anchor = (n: number, ts: string) => ({ ...entry(n, "quoted"), ts });

async function opened(top = last) {
  const table = base();
  table["GET /threads"] = [threadView(7, top)];
  table["GET /threads/7/entries?limit=50"] = { last: top, entries: entries(top - 49, top) };
  const { host, core } = await started(table);
  const ui = core.connect();
  const values = new Map();
  const shown = () => {
    apply(host, values);
    const { first, last, end } = v(values, 1);
    return [first, last, end];
  };
  subscribe(core, ui, 1, topic);
  await host.time.pass(500);
  assert.deepEqual(shown(), [top - 49, top, true]);
  const asked: string[] = [];
  const waiting: ((body: unknown, status?: number) => void)[] = [];
  stationLater(host, (req) => {
    if (!req.url.includes("/threads/7/entries?")) return undefined;
    asked.push(req.method + " " + new URL(req.url).search.slice(1));
    return new Promise((resolve) => waiting.push((body, status = 200) => resolve(jsonResponse(status, body))));
  });
  const pass = () => host.time.pass(200, 10);
  const jump = async (ts: string, id = 2) => {
    call(core, ui, id, "chat.around", { ...chat, ts });
    await pass();
  };
  const reply = async (body: unknown, status = 200, index = 0) => {
    const [send] = waiting.splice(index, 1);
    assert.ok(send, "expected an entries read");
    send(body, status);
    await pass();
  };
  const result = (id = 2) => answers(host.emitted.slice(), id);
  const held = () => core.inner.data.logRange("entry", chat.station, "7", 1, top - 50);
  const replies = (id: number) => host.emitted.filter(([, m]) => m.id === id && ("ok" in m || "error" in m));
  return { core, ui, asked, pass, shown, jump, reply, result, held, replies };
}

test("a deep quote takes just the first gap request with its exact timestamp", async () => {
  const r = await opened();
  try {
    const ts = "001.0200 +&/#?%中";
    await r.jump(ts);
    const page = entries(50, 149).map((e) => e.n === 100 ? anchor(100, ts) : e);
    await r.reply({ seq: 100, last, entries: page });
    assert.deepEqual(r.result()?.ok, { seq: 100 }, JSON.stringify(r.asked));
    assert.deepEqual(r.asked, ["GET " + gap + "&aroundTs=001.0200%20%2B%26%2F%23%3F%25%E4%B8%AD"]);
    assert.deepEqual(r.shown(), [50, 149, false]);
    assert.deepEqual([...r.held().values()], page);
    assert.equal(r.asked.length, 1);
  } finally { r.core.close(); }
});

test("a zero thread and the clipped first and last rows of the window are valid", async () => {
  const { aroundPage } = await import("../src/station/channel-kinds.ts");
  const row = { ...anchor(1, "000.00"), thread: 0 };
  assert.deepEqual(aroundPage({ seq: 1, last: 1, entries: [row] }, 0, row.ts), { seq: 1, items: [[1, row]] });
});

test("a sparse quote shows only the held run with its anchor, without chasing either hole", async () => {
  const r = await opened();
  try {
    await r.jump("001.0200");
    await r.reply({ seq: 80, last, entries: [entry(30, "left"), entry(79, "before"), anchor(80, "001.0200"),
      { ...entry(81, "edited"), kind: "edit", target: 80 }, entry(129, "right")] });
    assert.deepEqual(r.result()?.ok, { seq: 80 });
    assert.deepEqual(r.shown(), [79, 81, false]);
    assert.deepEqual([...r.held().keys()], [30, 79, 80, 81, 129]);
    assert.deepEqual(r.asked, ["GET " + gap + "&aroundTs=001.0200"]);
  } finally { r.core.close(); }
});

test("a missing quote or failed read leaves the window and the gap alone", async () => {
  const r = await opened();
  try {
    await r.jump("missing");
    await r.reply({ seq: null, entries: [], last });
    assert.deepEqual(r.result()?.ok, { seq: null });
    assert.deepEqual(r.shown(), [9951, last, true]);
    await r.jump("failed", 3);
    await r.reply({ error: "refused" }, 400);
    assert.deepEqual(r.result(3)?.ok, { seq: null });
    assert.deepEqual(r.shown(), [9951, last, true]);
    assert.deepEqual(r.asked, ["GET " + gap + "&aroundTs=missing", "GET " + gap + "&aroundTs=failed"]);
    assert.equal(r.held().size, 0);
  } finally { r.core.close(); }
});

test("an invalid acknowledged lookup cannot save even a valid prefix or resume the gap", async () => {
  const r = await opened();
  try {
    const a = anchor(100, "001.0200");
    const bad = [
      { seq: null }, { seq: 0 }, { seq: -1 }, { seq: "100" }, { seq: 100.5 }, { seq: 99 },
      { last: 99 }, { last: -1 }, { last: 100.5 }, { last: Number.MAX_SAFE_INTEGER + 1 },
      { entries: null }, { entries: [] }, { entries: [a, a] }, { entries: [a, entry(99, "before")] },
      { entries: [entry(49, "left"), a] }, { entries: [a, entry(150, "right")] },
      { entries: [a, entry(100.5, "fraction")] }, { entries: [a, { ...entry(101, "other"), thread: 8 }] },
      { entries: [{ ...a, kind: "edit", target: 98 }] }, { entries: [{ ...a, ts: "001.02" }] },
      { seq: 1, entries: [entry(0, "zero"), anchor(1, a.ts)] },
      { seq: null, last: -1, entries: [] }, { seq: null, entries: null },
    ];
    for (const [index, change] of bad.entries()) {
      const id = index + 2;
      await r.jump(a.ts, id);
      await r.reply({ seq: 100, last, entries: [a], ...change });
      assert.equal(get(r.result(id)?.error, "code"), "bad_response", JSON.stringify(change));
      assert.equal(r.held().size, 0);
      assert.deepEqual(r.shown(), [9951, last, true]);
      assert.equal(r.asked.length, index + 1);
    }
  } finally { r.core.close(); }
});

test("an older station serves the original page once and only progress continues the bring", async () => {
  const r = await opened(200);
  try {
    await r.jump("27.0");
    await r.reply({ last: 200, entries: [entry(27, "outside"), ...entries(101, 150)] });
    assert.equal(r.held().has(27), false);
    await r.reply({ last: 200, seq: 27, entries: [entry(27, "outside"), ...entries(51, 100)] });
    assert.equal(r.held().has(27), false);
    assert.equal(r.held().size, 100);
    await r.reply({ last: 200, entries: entries(1, 50) });
    assert.deepEqual(r.result()?.ok, { seq: 27 });
    assert.deepEqual(r.shown(), [1, 76, false]);
    await r.jump("absent", 3);
    assert.deepEqual(r.result(3)?.ok, { seq: null });
    assert.deepEqual(r.asked, ["GET from=101&to=150&aroundTs=27.0", "GET from=51&to=100", "GET from=1&to=50"]);
  } finally { r.core.close(); }
});

test("an older station with no progress stops, a local hit and an offline miss do not probe", async () => {
  const r = await opened();
  try {
    await r.jump("27.0");
    await r.reply({ last, entries: [entry(27, "outside")] });
    assert.deepEqual(r.result()?.ok, { seq: null });
    assert.equal(r.held().size, 0);
    await r.jump("9980.0", 3);
    assert.deepEqual(r.result(3)?.ok, { seq: 9980 });
    r.core.inner.stations.link(chat.station)!.state = { state: "offline" };
    await r.jump("28.0", 4);
    assert.deepEqual(r.result(4)?.ok, { seq: null });
    assert.deepEqual(r.asked, ["GET " + gap + "&aroundTs=27.0"]);
    assert.deepEqual(r.shown(), [9951, last, true]);
  } finally { r.core.close(); }
});

test("a late ordinary second page cannot cross an authorization change", async () => {
  const r = await opened();
  try {
    await r.jump("27.0");
    await r.reply({ last, entries: entries(9901, 9950) });
    assert.deepEqual(r.asked, ["GET " + gap + "&aroundTs=27.0", "GET from=9851&to=9900"]);
    r.core.inner.store.authGen.bumpWorkspace("ws");
    await r.reply({ last, entries: entries(9851, 9900) });
    assert.equal(r.held().has(9900), false);
    assert.equal(r.asked.length, 2);
  } finally { r.core.close(); }
});

test("a newer quote answered first keeps its window when the older one comes back", async () => {
  const r = await opened();
  try {
    await r.jump("old");
    await r.jump("new", 3);
    await r.reply({ last, seq: 190, entries: [anchor(190, "new")] }, 200, 1);
    assert.deepEqual(r.result(3)?.ok, { seq: 190 });
    assert.deepEqual(r.shown(), [190, 190, false]);
    await r.reply({ last, seq: 70, entries: [anchor(70, "old")] });
    assert.deepEqual(r.result()?.ok, { seq: null });
    assert.deepEqual(r.shown(), [190, 190, false]);
    assert.deepEqual([...r.held().keys()], [190]);
  } finally { r.core.close(); }
});

for (const reason of ["cancel", "unsubscribe", "reopen", "latest", "another quote", "authorization", "account"] as const) {
  test("a late quote cannot write or move after " + reason, async () => {
    const r = await opened();
    try {
      await r.jump("old");
      const { core, ui } = r;
      let background = false;
      if (reason === "cancel") {
        core.inner.scheduler.enqueue(chat.station, "after quote", Priority.background, Effect.sync(() => { background = true; }));
        await r.pass();
        assert.equal(background, false);
        core.receive(ui, { kind: "cancel", id: 2, cancel: true });
      }
      if (reason === "unsubscribe" || reason === "reopen") {
        core.receive(ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
        await r.pass();
        if (reason === "reopen") subscribe(core, ui, 4, topic);
      }
      if (reason === "latest") call(core, ui, 3, "chat.latest", chat);
      if (reason === "another quote") await r.jump("new", 3);
      if (reason === "authorization") core.inner.store.authGen.bumpWorkspace("ws");
      if (reason === "account") {
        const before = core.inner.data.of(chat.station);
        await run(core.inner.data.accounts(["s2"]));
        core.inner.workspaces.setOwners(new Map([["ws", "s2"]]));
        assert.ok(core.inner.data.of(chat.station) && core.inner.data.of(chat.station) !== before);
      }
      await r.pass();
      if (reason === "cancel") {
        assert.equal(background, true);
        assert.equal(r.replies(2).length, 1);
        assert.equal(get(r.result()?.error, "code"), "cancelled");
      }
      await r.reply({ last, seq: 70, entries: [anchor(70, "old")] });
      assert.equal(r.held().size, 0);
      if (reason === "cancel") assert.equal(r.replies(2).length, 1);
      if (reason === "another quote") {
        await r.reply({ last, seq: 190, entries: [anchor(190, "new")] });
        assert.deepEqual(r.result(3)?.ok, { seq: 190 });
        assert.deepEqual(r.shown(), [190, 190, false]);
      } else if (reason === "latest" || reason === "cancel") {
        assert.deepEqual(r.shown(), [9951, last, true]);
      }
      assert.equal(r.asked.length, reason === "another quote" ? 2 : 1);
    } finally { r.core.close(); }
  });
}

test("only the timestamp form of chat.around can be cancelled", () => {
  assert.equal(cancellable({ kind: "chatAround", ...chat, seq: null, ts: "old" }), true);
  assert.equal(cancellable({ kind: "chatAround", ...chat, seq: 70, ts: "old" }), false);
  assert.equal(cancellable({ kind: "chatAround", ...chat, seq: 70, ts: null }), false);
});

test("a quote filling a gap in the latest window settles around the anchor", async () => {
  const r = await opened(300);
  try {
    // 303 came in before 301 and 302. The normal gap read did not have them.
    const data = r.core.inner.data;
    data.putItems("entry", chat.station, "7", [[303, entry(303, "next")]]);
    await run(data.written);
    await r.pass();
    await r.reply({ last: 303, entries: [] });
    assert.deepEqual(r.shown(), [251, 300, false]);
    await r.jump("quote");
    await r.reply({ last: 303, seq: 302, entries: [entry(301, "before"), anchor(302, "quote")] });
    assert.deepEqual(r.result()?.ok, { seq: 302 });
    assert.deepEqual(r.shown(), [252, 303, true]);
    assert.deepEqual(r.asked, ["GET from=301&to=303", "GET from=301&to=302&aroundTs=quote"]);
  } finally { r.core.close(); }
});
