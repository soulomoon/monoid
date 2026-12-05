// Large-workspace handover tests split out from test/lock-handover.test.ts so check-core slices balance across workers.
// A workspace of any size is upgraded (the owner, 2026-11-14: a moved workspace does for every person what an unmoved
// one does): a device keeps every log its stations give (views/lock.ts `keepLogs`; of before at most 256, measured
// 2026-11-15: of 300 members 42 listed with no device, the owner's `handOver` refused `lock_not_ready` for good), and a
// chain binding more than LOGS_BEFORE logs is handed over once every station it names says `heads` (a core of before
// keeps no more, and stations of this build tell it to update there, serve.ts `movedFloor`).
import assert from "node:assert/strict";
import { test } from "node:test";
import { LOGS_ANY_FROM_BUILD, LOGS_BEFORE } from "../../../shared/moved-from.ts";
import { d4Diff } from "../../../station/test/lock-roster4-model.ts";
import { ownBuild, setOwnBuild } from "../src/station/oldest.ts";
import { handOverState, lockView, read } from "../src/views/lock.ts";
import { asTheChain, d4Core, d4Station, devicesApart, movedAt, movedByStations, setUp, silent } from "./lock-handover-world.ts";

/// This device's build (`0.1.<n>`) while `f` runs.
const onBuild = async <X>(n: number, f: () => Promise<X>): Promise<X> => {
  const was = ownBuild();
  setOwnBuild(`0.1.${n}`);
  try {
    return await f();
  } finally {
    setOwnBuild(was);
  }
};

/// The sentences of the `lock` topic's `upgrade`, a line each.
const texts = (u: unknown): string[] => ((u as { lines?: { text: string }[] } | undefined)?.lines ?? []).map((l) => l.text);

test("a moved workspace of 300 members, each bound to a log of their own with a phone on it alone: the state here is each station's, device for device", async () => {
  const w = await setUp({ crowd: 297, crowdPhones: true, early: true });
  assert.ok(new Set((await w.stations.A.chain(null))!.state!.persons.values()).size > LOGS_BEFORE, "more logs bound than a device of before kept");
  await movedByStations(w);
  for (const c of [w.stations.A, w.stations.B]) assert.deepEqual(await devicesApart(w, c), { missing: 0, extra: 0 }, "every device of the station's state here, and no other");
  const now = Math.floor(w.r.host.nowMs() / 1000);
  assert.deepEqual(d4Diff(await d4Station(w.stations.A, w.gMe, now), d4Core(w.inner)), [], "the state here is A's (the model's D4)");
  assert.equal(((w.inner.data.record("lockLogs", "ws") as { logs?: unknown[] } | null)?.logs ?? []).length, 299, "every member's log but this device's own person's kept");
});

test("an owner's device hands a chain binding 300 logs over by itself, on a build from LOGS_ANY_FROM_BUILD; under it (a release's): held, nothing said", async () => {
  await onBuild(LOGS_ANY_FROM_BUILD - 1, async () => {
    const w = await setUp({ crowd: 297 });
    assert.deepEqual(handOverState(w.inner, "ws"), { held: ["own build"] }, "a release under LOGS_ANY_FROM_BUILD: held");
    assert.deepEqual(await movedAt(w), [null, null]);
  });
  await onBuild(LOGS_ANY_FROM_BUILD, async () => {
    const w = await setUp({ crowd: 297 });
    const before = w.d4Chain(w.chain);
    await w.run(read(w.inner, "ws"));
    await w.run(read(w.inner, "ws"));
    assert.deepEqual(await movedAt(w), [w.gMe, w.gMe], "moved at A and B, nobody calling lock.handOver");
    silent(w);
    await asTheChain(w, before, []);
  });
});

test("a chain binding 300 logs, one station not saying `heads`: waited for and named as one not serving `carried` is; it says it: moved", async () => {
  await onBuild(LOGS_ANY_FROM_BUILD, async () => {
    const w = await setUp({ crowd: 297, noHeads: ["B"] });
    assert.deepEqual(handOverState(w.inner, "ws"), { stations: [w.B] });
    const lines = texts(lockView(w.inner, "ws").upgrade);
    assert.equal(lines.length, 1);
    assert.match(lines[0]!, /^等待 station studio 2：请将它更新到最新版本并保持在线/);
    await w.run(read(w.inner, "ws"));
    assert.deepEqual(await movedAt(w), [null, null], "nothing moved");
    assert.equal((await w.hand()).error?.code, "lock_stations_not_ready", "lock.handOver says so");
    w.st.noHeads.clear();
    await w.run(read(w.inner, "ws"));
    await w.run(read(w.inner, "ws"));
    assert.deepEqual(await movedAt(w), [w.gMe, w.gMe], "moved once B says it");
    silent(w);
  });
});

test("a chain of 20 members, one station not saying `heads`: handed over at once, nothing waited for", async () => {
  const w = await setUp({ crowd: 17, noHeads: ["B"] });
  assert.equal(handOverState(w.inner, "ws"), null, "nothing holds it back");
  await w.run(read(w.inner, "ws"));
  await w.run(read(w.inner, "ws"));
  assert.deepEqual(await movedAt(w), [w.gMe, w.gMe], "moved");
  silent(w);
});

test("a workspace of 100 members and 3 stations handed over by itself: nothing said, the chain's list in force at each station and here", async () => {
  const w = await setUp({ crowd: 100, third: true });
  const before = w.d4Chain(w.chain);
  await w.run(read(w.inner, "ws"));
  await w.run(read(w.inner, "ws"));
  assert.deepEqual(await movedAt(w), [w.gMe, w.gMe, w.gMe], "moved at A, B and C");
  silent(w);
  await asTheChain(w, before, []);
});
