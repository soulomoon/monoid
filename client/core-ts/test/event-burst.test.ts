// A burst of a station's events (a stream catching up after the app was away, a busy station) as a chat is opened: the
// chat's first value goes out before the rest of the burst is told (link.ts: the page's turn, where the stream is
// written down first), the burst all told after; and what a later event of the burst makes nothing of is not told
// (station/burst.ts). A phone's chat.open waited 2.6-11.4 s on such bursts (2026-12-04).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Queue } from "effect";
import type { CoreMessage } from "../src/protocol.ts";
import { apply, subscribe, v } from "./helpers.ts";
import { base, entries, entry, overview, started } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ST = "ws/st";
const chunk = (events: [string, unknown, string?][]) =>
  new TextEncoder().encode(events.map(([name, data, id]) => `${id !== undefined ? `id: ${id}\n` : ""}event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join(""));

test("a chat opened while a burst is told goes out before the rest of the burst, which is all told after", async () => {
  const s = await started({ ...base(), "GET /threads/7/entries?limit=50": { last: 3, entries: entries(1, 3) } });
  const { host, core } = s;
  await host.settle();
  const ui = core.connect();
  // (the chat asked for as the burst's first event is put in: as a person's tap comes in the middle of it)
  const data = core.inner.data;
  const put = data.putItems.bind(data);
  let puts = 0;
  let putsAtShown: number | null = null;
  data.putItems = (...a: Parameters<typeof put>) => {
    puts++;
    if (puts === 1) subscribe(core, ui, 1, { topic: "chat", station: ST, thread: 7 });
    return put(...a);
  };
  const emit = host.emit.bind(host);
  host.emit = (client: number, m: CoreMessage) => {
    if (putsAtShown === null && (m as J).id === 1 && ("value" in (m as J) || "ok" in (m as J))) putsAtShown = puts;
    emit(client, m);
  };
  const burst: [string, unknown, string?][] = Array.from({ length: 60 }, (_, i) => ["thread", { id: 7, entries: [entry(4 + i, `m${4 + i}`)] }, `r1.${i + 1}`]);
  Queue.offerUnsafe(s.streams[s.streams.length - 1]!.queue, chunk(burst));
  for (let i = 0; i < 10; i++) await host.settle();
  assert.ok(putsAtShown !== null && putsAtShown <= 2, `the chat went out after ${putsAtShown} of the burst's 60 events, not after all of them`);
  assert.equal(puts, 60, "the rest of the burst told after it");
  assert.equal(core.inner.data.logSpan("entry", ST, "7")?.max, 63);
  core.close();
});

test("an overview and its patches before a whole overview in a burst: the last whole one written, then the patches after it as one", async () => {
  const s = await started();
  const { host, core } = s;
  await host.settle();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "overview", station: ST });
  await host.settle();
  const data = core.inner.data;
  const set = data.set.bind(data);
  let written = 0;
  data.set = (...a: Parameters<typeof set>) => {
    if (a[0].topic === "overview") written++;
    return set(...a);
  };
  Queue.offerUnsafe(s.streams[s.streams.length - 1]!.queue, chunk([
    ["overview-patch", { set: { counts: { sessions: 2, running: 1, warm: 0 } }, del: [] }, "r1.1"],
    ["overview", { ...overview, counts: { sessions: 3, running: 0, warm: 0 } }, "r1.2"],
    ["overview-patch", { set: { counts: { sessions: 4, running: 0, warm: 0 } } }, "r1.3"],
    ["overview-patch", { set: { counts: { sessions: 5, running: 2, warm: 0 } } }, "r1.4"],
  ]));
  for (let i = 0; i < 5; i++) await host.settle();
  assert.equal(written, 2, "the whole overview, then the patches after it as one");
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 1).counts, { sessions: 5, running: 2, warm: 0 });
  core.close();
});

test("a stream made stale while a burst gave its turn away tells no more of it: where it was is written down before the turn", async () => {
  const s = await started({ ...base(), "GET /threads/7/entries?limit=50": { last: 3, entries: entries(1, 3) } }, 0, undefined, (f) => {
    f.gate.marks = true;
  });
  const { host, core } = s;
  // (the station read, nothing owed: where the stream is can be written down)
  await host.time.pass(1000, 50);
  const ui = core.connect();
  const data = core.inner.data;
  const order: string[] = [];
  const put = data.putItems.bind(data);
  let puts = 0;
  data.putItems = (...a: Parameters<typeof put>) => {
    puts++;
    if (puts === 1) subscribe(core, ui, 1, { topic: "chat", station: ST, thread: 7 });
    return put(...a);
  };
  const putRecord = data.put.bind(data);
  data.put = ((...a: Parameters<typeof putRecord>) => {
    if (a[0] === "heard") order.push(`heard ${a[2]}`);
    return putRecord(...a);
  }) as typeof data.put;
  const emit = host.emit.bind(host);
  let shown = false;
  host.emit = (client: number, m: CoreMessage) => {
    if (!shown && (m as J).id === 1 && ("value" in (m as J) || "ok" in (m as J))) {
      shown = true;
      order.push(`shown ${puts}`);
      // (what the stream was let in on changes while the chat has the turn: a lock, a member let go)
      core.inner.store.authGen.bumpWorkspace("ws");
    }
    emit(client, m);
  };
  const burst: [string, unknown, string?][] = Array.from({ length: 60 }, (_, i) => ["thread", { id: 7, entries: [entry(4 + i, `m${4 + i}`)] }, `abcdef.${i + 2}`]);
  Queue.offerUnsafe(s.streams[s.streams.length - 1]!.queue, chunk(burst));
  for (let i = 0; i < 10; i++) await host.settle();
  assert.ok(shown, "the chat went out in the middle of the burst");
  const at = order.findIndex((o) => o.startsWith("shown"));
  assert.ok(at > 0 && order[at - 1]!.startsWith("heard abcdef."), `where the stream was, written before the turn: ${order.join(", ")}`);
  const told = puts;
  assert.ok(told < 60, `none of the burst told after the turn: ${told} of 60`);
  assert.equal(data.record("heard", ST), order[at - 1]!.slice("heard ".length), "the place written is where it went on from");
  assert.equal(data.logSpan("entry", ST, "7")?.max, 3 + told);
  core.close();
});
