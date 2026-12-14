import assert from "node:assert/strict";
import { test } from "node:test";
import { ENTRIES, aroundPage } from "../src/station/channel-kinds.ts";
import { jsonResponse } from "../src/testing.ts";
import { answers, apply, call, subscribe, v } from "./helpers.ts";
import { run } from "./run.ts";
import { base, entries, entry, started, stationLater, threadView } from "./station-fixture.ts";

const max = 2147483647;
const ts = "001.0200";
const row = (n: number, thread = 7) => ({ ...entry(n, "quote"), thread, ts });

test("around accepts the shared integer limit and keeps last a safe integer", () => {
  const e = row(max, max);
  for (const last of [max, max + 1, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(aroundPage({ seq: max, last, entries: [e] }, max, ts), { seq: max, items: [[max, e]] });
  }
  assert.equal(aroundPage({ seq: max, last: Number.MAX_SAFE_INTEGER + 1, entries: [e] }, max, ts), null);
  const ordinary = row(max + 1);
  assert.deepEqual(ENTRIES.items({ entries: [ordinary] }, { latest: true }), [[ordinary.n, ordinary]]);
});

test("around rejects a target above the shared integer limit", () => {
  assert.equal(aroundPage({ seq: max + 1, last: max + 1, entries: [row(max + 1)] }, 7, ts), null);
});

test("around rejects a neighbor above the shared integer limit", () => {
  assert.equal(aroundPage({ seq: max, last: max + 1, entries: [row(max), row(max + 1)] }, 7, ts), null);
});

test("around rejects a thread above the shared integer limit", () => {
  assert.equal(aroundPage({ seq: 1, last: 1, entries: [row(1, max + 1)] }, max + 1, ts), null);
});

const chat = { station: "ws/st", thread: 7 };
const topic = { topic: "thread", ...chat };

async function unopened() {
  const table = base();
  table["GET /threads"] = [threadView(7, 300)];
  table["GET /threads/7/entries?limit=50"] = { last: 300, entries: entries(251, 300) };
  const { host, core } = await started(table);
  const ui = core.connect();
  const values = new Map();
  const pass = () => host.time.pass(200, 10);
  const asked: string[] = [];
  let release: (() => void) | undefined;
  stationLater(host, (req) => {
    if (!req.url.includes("/threads/7/entries?")) return undefined;
    const q = new URL(req.url).searchParams;
    asked.push(new URL(req.url).search);
    if (q.get("aroundTs") === ts) return new Promise((resolve) => {
      release = () => resolve(jsonResponse(200, { last: 300, seq: 27, entries: [row(27)] }));
    });
    if (q.get("aroundTs") === "other") return Promise.resolve(jsonResponse(200, { last: 300, seq: 110, entries: [{ ...entry(110, "other"), ts: "other" }] }));
    return new Promise(() => {});
  });
  const late = async () => {
    assert.ok(release, JSON.stringify(asked));
    release();
    await pass();
    const result = answers(host.emitted.slice(), 2);
    apply(host, values);
    return { reply: result?.ok ?? result?.error, saved: core.inner.data.logCount("entry", chat.station, "7", 27, 27), first: v(values, 1)?.first };
  };
  return { host, core, ui, pass, values, asked, late };
}

for (const move of ["latest", "around"]) {
  test("a jump completed in a newly opened window beats an earlier quote without a window: " + move, async () => {
    const r = await unopened();
    try {
      call(r.core, r.ui, 2, "chat.around", { ...chat, ts });
      await r.pass();
      assert.equal(r.core.inner.store.inUse(topic), false);
      assert.deepEqual(r.asked, ["?from=201&to=250&aroundTs=001.0200"]);
      subscribe(r.core, r.ui, 1, topic);
      await r.pass();
      apply(r.host, r.values);
      assert.equal(v(r.values, 1).first, 251);
      if (move === "latest") call(r.core, r.ui, 3, "chat.latest", chat);
      else call(r.core, r.ui, 3, "chat.around", { ...chat, ts: "other" });
      await r.pass();
      assert.deepEqual(answers(r.host.emitted.slice(), 3)?.ok, move === "latest" ? null : { seq: 110 });
      apply(r.host, r.values);
      const first = move === "latest" ? 251 : 110;
      assert.equal(v(r.values, 1).first, first);
      assert.deepEqual(await r.late(), { reply: { seq: null }, saved: 0, first });
    } finally { r.core.close(); }
  });
}

test("a quote waiting for the opening page cannot populate a thread after unsubscribe", async () => {
  const r = await unopened();
  try {
    const data = r.core.inner.data;
    data.forgetLog("entry", chat.station, "7");
    data.putItems("entry", chat.station, "7", [[1, entry(1, "old")]]);
    await run(data.written);
    subscribe(r.core, r.ui, 1, topic);
    await r.pass();
    apply(r.host, r.values);
    assert.equal(v(r.values, 1)?.first, undefined);
    assert.ok(r.asked.includes("?from=251&to=300"), JSON.stringify(r.asked));
    call(r.core, r.ui, 2, "chat.around", { ...chat, ts });
    await r.pass();
    assert.ok(r.asked.includes("?after=1&limit=50&aroundTs=001.0200"), JSON.stringify(r.asked));
    r.core.receive(r.ui, { kind: "unsubscribe", id: 1, unsubscribe: true });
    await r.pass();
    assert.equal(r.core.inner.store.inUse(topic), false);
    assert.deepEqual(await r.late(), { reply: { seq: null }, saved: 0, first: undefined });
  } finally { r.core.close(); }
});

test("a cancelled lookup begun without a window cannot answer a reused call id", async () => {
  const r = await unopened();
  try {
    call(r.core, r.ui, 2, "chat.around", { ...chat, ts });
    await r.pass();
    assert.deepEqual(r.asked, ["?from=201&to=250&aroundTs=001.0200"]);
    r.core.receive(r.ui, { kind: "cancel", id: 2, cancel: true });
    await r.pass();
    const replies = () => r.host.emitted.flatMap<unknown>(([, m]) => {
      if (m.id !== 2) return [];
      if ("error" in m) return [m.error.code];
      return "ok" in m ? [m.ok] : [];
    });
    assert.deepEqual(replies(), ["cancelled"]);
    subscribe(r.core, r.ui, 1, topic);
    await r.pass();
    apply(r.host, r.values);
    call(r.core, r.ui, 2, "chat.around", { ...chat, ts: "other" });
    await r.pass();
    assert.deepEqual(replies(), [{ seq: 110 }]);
    apply(r.host, r.values);
    assert.equal(v(r.values, 1).first, 110);
    assert.deepEqual(await r.late(), { reply: undefined, saved: 0, first: 110 });
  } finally { r.core.close(); }
});
