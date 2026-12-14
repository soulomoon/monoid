// The read slots weigh bytes, not requests (`src/station/read-slots.ts`): a key's last answer is what its next read
// weighs (at least MIN_WEIGHT, a third of the budget where none came yet), at most MAX_INFLIGHT out however little they
// weigh, one read always going where none is out, and a read in front of the person taking no place.
// 1:1 with `pion/client-core/packages/sync/src/read_slots_bytes_test.pion`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { StationAddr } from "../src/station/addr.ts";
import { MAX_INFLIGHT, MIN_WEIGHT, ReadSlots, WEIGHTS_KEPT } from "../src/station/read-slots.ts";
import { run } from "./run.ts";
import { base, started, stationLater } from "./station-fixture.ts";

const KB = 1024;

test("read slots by bytes: big and small mixed go as far as the budget, a cold key weighs a third of it", () => {
  const s = new ReadSlots(300 * KB);
  for (const k of ["s1", "s2", "s3", "s4"]) s.heard(k, 800);
  assert.equal(s.weight("s1"), MIN_WEIGHT, "a small answer weighs at least MIN_WEIGHT");
  assert.equal(s.weight("cold"), 100 * KB, "a key never answered weighs a third of the budget");
  assert.deepEqual(["b1", "b2", "s1", "s2", "s3", "b3", "s4"].map((k) => s.take(k)), [true, true, true, true, true, false, false]);
  assert.equal(s.bytes, 200 * KB + 3 * MIN_WEIGHT);
  assert.equal(s.out, 5);
  // b3 (cold, 100 KB) does not fit beside 203 KB; s4 behind it waits its turn too (first come, first served)
  s.heard("b1", 150 * KB);
  s.release("b1");
  assert.equal(s.weight("b1"), 150 * KB, "what came while out weighs its next read");
  assert.deepEqual(s.turns(), ["b3", "s4"], "b3 fits again, then s4");
  assert.equal(s.take("b3"), true);
  assert.equal(s.take("s4"), true);
  assert.ok(s.bytes <= 300 * KB);
  assert.equal(s.peakBytes, s.bytes);
});

test("read slots by bytes: a 304 storm goes MAX_INFLIGHT at once, not 3", () => {
  const s = new ReadSlots(300 * KB);
  const keys = Array.from({ length: 12 }, (_, i) => `ws/a${i}`);
  for (const k of keys) s.heard(k, 0);
  const took = keys.map((k) => s.take(k));
  assert.equal(took.filter(Boolean).length, MAX_INFLIGHT);
  assert.equal(s.peak, MAX_INFLIGHT);
  assert.equal(s.waiting, 12 - MAX_INFLIGHT);
  assert.equal(s.bytes, MAX_INFLIGHT * MIN_WEIGHT, "a 304 weighs MIN_WEIGHT");
  s.heard(keys[0]!, 0);
  s.release(keys[0]!);
  assert.deepEqual(s.turns(), [keys[MAX_INFLIGHT]!], "one given back, one woken");
});

test("read slots by bytes: one larger than the budget still goes where none is out (fail-open), alone", () => {
  const s = new ReadSlots(300 * KB);
  s.heard("huge", 1024 * KB);
  s.heard("tiny", 10);
  assert.equal(s.take("huge"), true, "none out: it goes whatever it weighs");
  assert.equal(s.take("tiny"), false, "nothing more fits beside it");
  assert.equal(s.bytes, 1024 * KB);
  s.release("huge");
  assert.deepEqual(s.turns(), ["tiny"]);
  assert.equal(s.take("tiny"), true);
  s.release("tiny");
  assert.equal(s.take("huge"), true, "and again once the link is clear");
});

test("read slots by bytes: what a batch heard while out weighs it whole; forget gives its bytes back, keeps what it weighed", () => {
  const s = new ReadSlots(96 * KB);
  assert.equal(s.take("st"), true);
  s.heard("st", 10 * KB);
  s.heard("st", 20 * KB);
  assert.equal(s.weight("st"), 32 * KB, "not yet: what it weighs moves only as it is given back");
  s.release("st");
  assert.equal(s.weight("st"), 30 * KB, "the batch weighs all that came while it was out");
  assert.equal(s.take("a"), true);
  assert.equal(s.take("st"), true);
  assert.equal(s.bytes, 32 * KB + 30 * KB);
  s.forget("st");
  assert.equal(s.bytes, 32 * KB, "its bytes out given back");
  assert.equal(s.weight("st"), 30 * KB, "what it weighed kept for the next sweep");
  assert.equal(s.take("b"), true);
  assert.equal(s.take("c"), true);
  assert.equal(s.take("d"), false);
  s.release("a");
  assert.deepEqual(s.turns(), ["d"]);
  assert.equal(s.bytes, 96 * KB, "a woken key's weight kept for it");
  s.settle("d");
  assert.equal(s.bytes, 64 * KB, "settled without running: given back");
  s.forgetWhere(() => true);
  assert.equal(s.bytes, 0);
  assert.equal(s.out, 0);
  assert.equal(s.waiting, 0);
});

test("read slots by bytes: a read in front of the person takes no place, and while it is out the rest go one at a time", () => {
  const s = new ReadSlots(300 * KB);
  for (const k of ["a", "b", "c", "d", "e"]) s.heard(k, 0);
  assert.equal(s.take("f", true), true, "in front: it goes at once");
  assert.equal(s.front, 1);
  assert.equal(s.out, 0, "taking no place");
  assert.deepEqual(["a", "b"].map((k) => s.take(k)), [true, false], "one other where none is out, no more");
  s.release("a");
  assert.deepEqual(s.turns(), ["b"], "the next one, alone");
  assert.equal(s.take("b"), true);
  assert.equal(s.take("c"), false, "still one at a time");
  s.release("f");
  assert.equal(s.front, 0, "the front read given back");
  assert.deepEqual(s.turns(), ["c"], "c goes beside b again");
  assert.ok(s.take("c") && s.take("d") && s.take("e"), "and the rest as the budget lets");
  assert.equal(s.take("d", true), true, "a key out takes its own place");
  assert.equal(s.front, 0, "counting nothing in front");
});

test("read slots by bytes: a front read never given back slows its kind to one at a time, never stops it; forget lets it go", () => {
  const s = new ReadSlots(300 * KB);
  assert.equal(s.take("lost", true), true, "a front read whose giving back is lost");
  assert.equal(s.take("x1"), true, "the pool empty: one goes (fail-open)");
  assert.equal(s.take("x2") || s.take("x3"), false, "the rest wait");
  s.release("x1");
  assert.deepEqual(s.turns(), ["x2"], "one at a time, never none");
  assert.equal(s.take("x2"), true);
  s.release("x2");
  assert.deepEqual(s.turns(), ["x3"], "and the next");
  assert.equal(s.take("x3"), true);
  s.forget("lost");
  assert.equal(s.front, 0, "forget lets the front read go");
  assert.ok(s.take("x4") && s.take("x5"), "the kind goes as the budget lets again");
  assert.equal(s.take("lost2", true), true, "another lost one");
  s.forgetWhere((k) => k === "lost2");
  assert.equal(s.front, 0, "a dropped workspace's front reads let go");
  assert.equal(s.take("lost3", true), true, "and one more");
  s.forgetWhere(() => true);
  assert.equal(s.front, 0, "the account switched: none");
  assert.equal(s.bytes, 0);
});

test("read slots by bytes: a kind of small answers says its own most and cold weight", () => {
  const s = new ReadSlots(48 * KB, 12, 4 * KB);
  const keys = Array.from({ length: 14 }, (_, i) => `ws/a${i}`);
  assert.equal(keys.map((k) => s.take(k)).filter(Boolean).length, 12, "twelve pages never read out at once");
  assert.equal(s.bytes, 48 * KB, "four KB each");
});

test("read slots by bytes: weights kept for WEIGHTS_KEPT keys, the oldest let go of first", () => {
  const s = new ReadSlots(300 * KB);
  for (let i = 0; i <= WEIGHTS_KEPT; i++) s.heard(`k${i}`, 2 * KB);
  assert.equal(s.weight("k0"), 100 * KB, "the oldest weighs as one never answered");
  assert.equal(s.weight(`k${WEIGHTS_KEPT}`), 2 * KB);
  s.heard("k1", 3 * KB);
  for (let i = 0; i < WEIGHTS_KEPT - 1; i++) s.heard(`n${i}`, 2 * KB);
  assert.equal(s.weight("k1"), 3 * KB, "heard again: kept as the newest");
});

// An archived-chat page as its station sends it (zstd): what both cores weigh it by is what came over the link.
const FIXTURE = new URL("../../../pion/client-core/test/fixtures/read-slots-zstd.json", import.meta.url);
const PION_TEST = new URL("../../../pion/client-core/packages/sync/src/read_slots_bytes_test.pion", import.meta.url);

test("read slots by bytes: a zstd answer weighs its bytes on the wire, not decoded, as the Pion core weighs it", async () => {
  const fx = JSON.parse(readFileSync(FIXTURE, "utf8")) as { raw: number; wire: number; zstd: string; body: string };
  const pion = readFileSync(PION_TEST, "utf8").replace(/"\s*\+\s*"/g, "");
  assert.ok(pion.includes(fx.zstd), "the Pion core's test weighs the same zstd bytes");
  assert.ok(pion.includes(`== ${fx.wire}`) && pion.includes(`Bytes::new(${fx.raw})`), "and expects the same weight");
  const { host, core } = await started(base());
  await host.settle();
  // (as it is, compressed by the station: `stationLater` answers are not compressed again)
  stationLater(host, (req) => (req.url.includes("/admin/api/chats?archived=1&page=")
    ? Promise.resolve({ status: 200, headers: [["content-type", "application/json"], ["content-encoding", "zstd"]] as [string, string][], body: new Uint8Array(Buffer.from(fx.zstd, "hex")) })
    : undefined));
  const said = await run(core.inner.stations.requests.call(StationAddr.parse("ws/st"), "GET", "/chats?archived=1&page=", null, { quiet: true }));
  assert.deepEqual(said, JSON.parse(fx.body), "read decoded");
  assert.equal(core.inner.stations.archiveSlots.weight("ws/st"), fx.wire, `weighed as it came over the link (${fx.wire} B, not ${fx.raw})`);
  core.close();
});
