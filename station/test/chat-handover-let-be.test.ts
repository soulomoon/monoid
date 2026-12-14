// A person's letting be of a chat a restart cut off goes with it (store/handover.ts `LET_BE`, replica/handover.ts
// `#sendRows`): handed over, it is not offered again on the station it went to (store.ts `cutOffKept`), there or after
// that station's next restart; one not let be still is. A station from before (no `cutOffLetBe` in `handover.begin`)
// is sent none. host_upkeep's handover_let_be_test.pion runs the same case on the Pion station.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Refused } from "../src/mesh/bus.ts";
import { WS, A, B, type Station, world, stillfailChat } from "./move-world.ts";

type Json = any;

/// A still.fail chat of `st`'s whose latest turn a restart cut off, let be by a person or not.
async function cutOffChat(st: Station, letBe: boolean): Promise<string> {
  const { key } = await stillfailChat(st);
  const at = st.rig.store.now();
  st.rig.store.db.prepare("INSERT INTO turns (id, session_key, kind, started_at, ended_at, outcome, detail) VALUES (?, ?, 'message', ?, ?, 'failed', 'other: cut off by restart')")
    .run(`cut-${key}`, key, at + 1, at + 2);
  if (letBe) st.rig.store.letCutOffBe([key]);
  return key;
}

const offered = (st: Station) => st.rig.store.cutOffKept(0, 20);
const letBeOf = (st: Station, key: string) => st.rig.store.db.prepare("SELECT session, turn FROM cut_off_let_be WHERE session = ?").all(key).map((r) => ({ ...r }));

/// `b` as a station from before letting be went with a chat: its `handover.begin` says nothing of it.
function fromBefore(st: Station): () => void {
  const now = st.moves.answers(() => true);
  st.bus.on("handover.", async (peer: string, request: Json, ws?: string) => {
    if (request?.method === "handover.usage") throw new Refused("not begun: handover.begin first");
    const answer = await now(peer, request, ws);
    if (request?.method === "handover.begin") delete answer.cutOffLetBe;
    return answer;
  });
  return () => st.bus.on("handover.", now);
}

test("a chat let be as a restart cut it off is not offered there once handed over; one not let be still is", async () => {
  const w = world();
  const a = w.get(A);
  const b = w.get(B);
  const letBe = await cutOffChat(a, true);
  const kept = await cutOffChat(a, false);
  assert.deepEqual(offered(a), [kept], "here: the one let be is not offered");
  for (const key of [letBe, kept]) {
    const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: key });
    await w.quiet();
    assert.equal(out.failed, null, JSON.stringify(out));
  }
  assert.deepEqual(letBeOf(b, letBe), [{ session: letBe, turn: `cut-${letBe}` }], "its letting be there, of the same turn");
  assert.deepEqual(letBeOf(b, kept), []);
  assert.deepEqual(offered(b), [kept], "there: the one let be is not offered, the other is");
});

test("handed to a station from before, a chat let be goes without it: offered there again, the counts as sent", async () => {
  const w = world();
  const a = w.get(A);
  const b = w.get(B);
  fromBefore(b);
  const key = await cutOffChat(a, true);
  const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: key });
  await w.quiet();
  assert.equal(out.failed, null, JSON.stringify(out));
  assert.deepEqual(letBeOf(b, key), [], "none sent to a station that keeps none");
  assert.deepEqual(offered(b), [key]);
});

test("a hand-over that fails after its rows went takes its letting be out there: one put in anew gone, one there before as it was", async () => {
  for (const before of [false, true]) {
    const w = world();
    const a = w.get(A);
    const b = w.get(B);
    const key = await cutOffChat(a, true);
    // (B let be an older cut-off of it, as when the chat was there before)
    if (before) b.rig.store.db.prepare("INSERT INTO cut_off_let_be (session, turn, at) VALUES (?, 'cut-older', 5)").run(key);
    a.fails.add("counts");
    const error = await a.moves.handover.handOver(key, B).then(() => null, (e: Error) => e.message);
    await w.quiet();
    assert.notEqual(error, null, "refused");
    assert.deepEqual(letBeOf(b, key), before ? [{ session: key, turn: "cut-older" }] : [], before ? "the one there before, as it was" : "none left there");
    if (before) assert.equal((b.rig.store.db.prepare("SELECT at FROM cut_off_let_be WHERE session = ?").get(key) as { at: number }).at, 5);
    assert.deepEqual(letBeOf(a, key), [{ session: key, turn: `cut-${key}` }], "here as it was");
  }
});
