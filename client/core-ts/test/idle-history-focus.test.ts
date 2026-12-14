// The rest of a station's history (sync.ts `#history` `idle`, every chat but the latest and those unread) follows the
// workspace in view (`#workspaceInView`): the stations of a workspace not in view, followed with `otherWorkspaces` on,
// catch up on their first layer alone and have no rest looked for or asked; switched to, theirs is brought at once;
// left while a batch of it is under way, that batch gives way, what did not come put back, asked first once back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Core } from "../src/core.ts";
import { OTHER_WORKSPACE_DELAY_MS } from "../src/station/link.ts";
import { HostWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { call } from "./helpers.ts";
import { base, entries, entry, stationHost, threadView } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const ST = "ws/st";

/// A station of `n` chats (threads 1 to n, each of `last` entries) beside its one session.
const manyChats = (n: number, last: number): J => {
  const answers: J = { ...base(), "GET /threads": Array.from({ length: n }, (_, i) => threadView(i + 1, last)) };
  for (let id = 1; id <= n; id++) answers[`GET /threads/${id}/entries?limit=50`] = { last, entries: entries(1, last).map((e) => ({ ...e, thread: id })) };
  return answers;
};
const batchGets = (host: FakeHost) => host.requests.filter((r) => r.method === "POST" && r.url.endsWith("/admin/api/batch")).map((r) => JSON.parse(new TextDecoder().decode(r.body!)).gets as string[]);

/// A core started with another workspace in view, following every one (as the setting is by default).
async function startedElsewhere(answers: J) {
  const s = stationHost(answers);
  const core = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
  const ui = core.connect();
  call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
  await s.host.time.pass(OTHER_WORKSPACE_DELAY_MS + 2_000, 10);
  return { ...s, core, ui };
}

test("a_workspace_not_in_view_catches_up_on_its_first_layer_alone_and_has_the_rest_brought_once_switched_to", async () => {
  const s = await startedElsewhere(manyChats(60, 3));
  try {
    const link = s.core.inner.stations.link(ST)!;
    assert.ok(link, "followed, though not in view");
    // Its first: the 20 latest chats and its session, caught up on; nothing of the rest looked for or asked.
    assert.deepEqual(batchGets(s.host).map((b) => b.length), [21]);
    assert.equal(link.catching, null, "caught up on what it catches up on first");
    assert.equal(link.historyFirstDone, link.historySweep);
    assert.equal(link.idleHistoryOwed, true, "its rest owed");
    assert.deepEqual(link.idleHistory.snapshot(), [], "not looked for");
    for (const id of [41, 60]) assert.deepEqual(s.core.inner.data.logNumbers("entry", ST, String(id)), [1, 2, 3], `latest chat ${id}`);
    for (const id of [1, 40]) assert.deepEqual(s.core.inner.data.logNumbers("entry", ST, String(id)), [], `older chat ${id} not brought`);
    assert.ok(!s.core.inner.scheduler.pending().some((p) => p.includes("history")), s.core.inner.scheduler.pending().join(", "));
    // A while on, still none of it.
    await s.host.time.pass(60_000, 100);
    assert.equal(batchGets(s.host).length, 1);

    // Switched to: the rest looked for and brought at once, behind nothing.
    call(s.core, s.ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(2_000, 10);
    assert.deepEqual(batchGets(s.host).map((b) => b.length), [21, 10, 10, 10, 10]);
    for (let id = 1; id <= 60; id++) assert.deepEqual(s.core.inner.data.logNumbers("entry", ST, String(id)), [1, 2, 3], `chat ${id}`);
    assert.equal(link.idleHistoryOwed, false);
    assert.deepEqual(link.idleHistory.snapshot(), []);
  } finally {
    s.core.close();
  }
});

test("the_rest_under_way_gives_way_as_its_workspace_is_left_and_goes_on_from_where_it_was_once_back", async () => {
  const s = await startedElsewhere(manyChats(60, 3));
  try {
    const link = s.core.inner.stations.link(ST)!;
    assert.deepEqual(batchGets(s.host).map((b) => b.length), [21]);
    // Switched to, its first batch of the rest held on the way.
    const go = s.host.hold("/admin/api/batch");
    call(s.core, s.ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(500, 10);
    const asked = batchGets(s.host);
    assert.equal(asked.length, 2, "the rest's first batch asked");
    const held = asked[1]!;
    assert.equal(held.length, 10);
    // Left while it is away: it gives way, nothing more is asked, and its reads are put back for when it is in view.
    call(s.core, s.ui, 3, "client.focus", { visible: true, focused: true, workspace: "other-ws" });
    await s.host.time.pass(10, 10);
    go();
    // (a while, within its stream's life: a stream opened again sweeps anew)
    await s.host.time.pass(10_000, 100);
    assert.equal(link.historySweep, 1);
    assert.equal(batchGets(s.host).length, 2, "nothing more asked while out of view");
    assert.deepEqual(link.idleHistory.snapshot().slice(0, 10).map((r) => r.path), held, "what did not come put back first");
    assert.equal(link.idleHistory.length, 40);
    for (const p of held) assert.ok(!link.historyAsked.has(p), p);
    // Back: it goes on where it was, the reads put back asked first, nothing asked twice beside them.
    call(s.core, s.ui, 4, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(2_000, 10);
    const after = batchGets(s.host);
    assert.deepEqual(after.map((b) => b.length), [21, 10, 10, 10, 10, 10]);
    assert.deepEqual(after[2], held, "the batch that gave way asked again first");
    assert.equal(new Set(after.slice(2).flat()).size, 40, "each of the rest asked once since");
    for (let id = 1; id <= 60; id++) assert.deepEqual(s.core.inner.data.logNumbers("entry", ST, String(id)), [1, 2, 3], `chat ${id}`);
  } finally {
    s.core.close();
  }
});

test("the_workspace_in_view_has_its_rest_brought_after_its_first_as_ever", async () => {
  const s = stationHost(manyChats(60, 3));
  const core = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => new HostWire(s.host) });
  try {
    const ui = core.connect();
    call(core, ui, 1, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(2_000, 10);
    assert.deepEqual(batchGets(s.host).map((b) => b.length), [21, 10, 10, 10, 10]);
    const link = core.inner.stations.link(ST)!;
    assert.equal(link.idleHistoryOwed, false);
    assert.equal(link.catching, null);
  } finally {
    core.close();
  }
});

test("a_chat_that_became_one_of_the_latest_while_out_of_view_has_what_is_before_brought_once_switched_to", async () => {
  // Chat 5 of 60 entries, said in long before the others (its last message the oldest): of the rest.
  const answers = manyChats(60, 3);
  const old = { ...threadView(5, 60), lastMessage: { ...threadView(5, 60).lastMessage, createdAt: 1 } };
  answers["GET /threads"] = (answers["GET /threads"] as J[]).map((t: J) => (t.id === 5 ? old : t));
  const said = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ ...entry(from + i, `m${from + i}`), thread: 5, at: from + i }));
  answers["GET /threads/5/entries?from=11&to=60"] = { last: 61, entries: said(11, 60) };
  answers["GET /threads/5/entries?from=1&to=10"] = { last: 61, entries: said(1, 10) };
  const s = await startedElsewhere(answers);
  try {
    const link = s.core.inner.stations.link(ST)!;
    assert.equal(link.idleHistoryOwed, true);
    assert.deepEqual(s.core.inner.data.logNumbers("entry", ST, "5"), [], "of the rest: not brought");
    // Said in now: one of the latest, what was said in it held, what is before it not.
    s.push("thread", { id: 5, entries: [{ ...said(61, 61)[0], at: 100 }] });
    await s.host.time.pass(1_000, 10);
    assert.ok(s.core.inner.data.threadFirst(ST, 5, 20), "one of the latest now");
    const held = s.core.inner.data.logNumbers("entry", ST, "5");
    assert.ok(held.includes(61) && !held.includes(1), JSON.stringify(held));
    // Switched to: what is before it comes with the rest.
    call(s.core, s.ui, 2, "client.focus", { visible: true, focused: true, workspace: "ws" });
    await s.host.time.pass(2_000, 10);
    assert.deepEqual(s.core.inner.data.logNumbers("entry", ST, "5"), Array.from({ length: 61 }, (_, i) => i + 1));
    for (let id = 1; id <= 60; id++) if (id !== 5) assert.deepEqual(s.core.inner.data.logNumbers("entry", ST, String(id)), [1, 2, 3], `chat ${id}`);
  } finally {
    s.core.close();
  }
});
