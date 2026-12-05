// A chat led from another station whose leader moved since (FB-109): the turns it ends are told to its leader where it
// went, on that chat's own station or a third one; the stations' rows of each other say where each now is. Its
// stations are move-world.ts's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { newSession, say } from "../src/sessions/lifecycle.ts";
import { WS, A, B, C, type Station, world, endTurn, stillfailChat } from "./move-world.ts";

/// Chat `child` of station `at`, led by chat `parent` of station `from`, as chat_create for me records it on both.
function led(from: Station, parent: string, at: Station, child: string) {
  at.rig.store.insertOpened({ childStation: "", child, parentStation: from.id, parent, key: "drill", title: "演练", link: null, led: true });
  from.rig.store.insertOpened({ childStation: at.id, child, parentStation: "", parent, key: "drill", title: "演练", link: null, led: true });
}

/// What the agent of `key` on station `st` was given since its runtime sessions there began.
const toldTo = (st: Station, key: string) => st.rig.claude.sessions.filter((s) => s.options.key === key).flatMap((s) => [...s.prompts, ...s.steers]).join("\n");

/// A still.fail chat of station `st`'s (B's run on its own login), its turn behind it.
async function chatOn(st: Station) {
  const [key, thread] = await newSession(st.rig.hub, { runtime: "claude", createdBy: "p@x" });
  say(st.rig.hub, thread.id, "p@x", "hello");
  await st.rig.quiet();
  await endTurn(st, key);
  return key;
}

/// No "the opener was not told" notice in chat `child` of station `st`.
const notNotTold = (st: Station, child: string) =>
  assert.deepEqual(st.rig.store.entriesAfter(st.rig.store.homeChat(child)!.id, 0).filter((e) => e.authorKind === "station").map((e) => e.text), [], "nothing said by the station in the chat");

/// Chat `child` of station `st` ends a turn all_done.
async function childDone(st: Station, child: string) {
  const thread = st.rig.store.homeChat(child)!;
  say(st.rig.hub, thread.id, "p@x", "run the drill");
  await st.rig.quiet();
  await endTurn(st, child);
}

test("a leader moved onto the station of the chat it leads (FB-109): that chat's turn's end is told to it there; its row there says its leader is on this station", async () => {
  const w = world([A, B]);
  const a = w.get(A);
  const b = w.get(B);
  const parent = (await stillfailChat(a)).key;
  const child = await chatOn(b);
  led(a, parent, b, child);
  assert.equal((await a.moves.scheduler.move(WS, B, { module: "chats", item: parent })).failed, null);
  await w.quiet();
  await childDone(b, child);
  await w.quiet();
  assert.match(toldTo(b, parent), /The chat you lead, ".+?".*ended its turn all_done/s);
  notNotTold(b, child);
  assert.equal(b.rig.store.openerOf(child)?.parentStation, "", "its leader is here now");
  assert.deepEqual(b.rig.store.openedBy(parent).map((o) => [o.childStation, o.child, o.state]), [["", child, "all_done"]], "and its leader's row of it, the same row");
});

test("a leader moved onto the station of the chat it leads, its row there still naming the station it left (a hand-over from before FB-109): that station says it went here, and it is told here", async () => {
  const w = world([A, B]);
  const a = w.get(A);
  const b = w.get(B);
  const parent = (await stillfailChat(a)).key;
  const child = await chatOn(b);
  led(a, parent, b, child);
  assert.equal((await a.moves.scheduler.move(WS, B, { module: "chats", item: parent })).failed, null);
  await w.quiet();
  b.rig.store.db.prepare("UPDATE opened_chats SET parent_station = ? WHERE child_station = '' AND child = ?").run(A, child);
  await childDone(b, child);
  await w.quiet();
  assert.match(toldTo(b, parent), /The chat you lead, ".+?".*ended its turn all_done/s);
  notNotTold(b, child);
  assert.equal(b.rig.store.openerOf(child)?.parentStation, "", "its row says its leader is here");
});

test("a chat led from its own station whose leader moved away (FB-109): told where its leader went", async () => {
  const w = world([A, B]);
  const a = w.get(A);
  const b = w.get(B);
  const parent = (await stillfailChat(a)).key;
  const child = (await stillfailChat(a)).key;
  a.rig.store.insertOpened({ childStation: "", child, parentStation: "", parent, key: "drill", title: "演练", link: null, led: true });
  assert.equal((await a.moves.scheduler.move(WS, B, { module: "chats", item: parent })).failed, null);
  await w.quiet();
  assert.deepEqual(b.rig.store.openedBy(parent).map((o) => [o.childStation, o.child]), [[A, child]], "its leader's row of it says it is on A");
  await childDone(a, child);
  await w.quiet();
  assert.match(toldTo(b, parent), /The chat you lead, ".+?".*ended its turn all_done/s);
  notNotTold(a, child);
  assert.equal(a.rig.store.openerOf(child)?.parentStation, B);
  assert.equal(b.rig.store.openedBy(parent)[0]!.state, "all_done");
});

test("a leader moved to a third station (FB-109): the station it left says where it went, and the chat it leads tells it there and from then on", async () => {
  const w = world([A, B, C]);
  const a = w.get(A);
  const b = w.get(B);
  const c = w.get(C);
  const parent = (await stillfailChat(a)).key;
  const child = await chatOn(b);
  led(a, parent, b, child);
  assert.equal((await a.moves.scheduler.move(WS, C, { module: "chats", item: parent })).failed, null);
  await w.quiet();
  await childDone(b, child);
  await w.quiet();
  assert.match(toldTo(c, parent), /The chat you lead, ".+?".*ended its turn all_done/s);
  notNotTold(b, child);
  assert.deepEqual(c.rig.store.openedBy(parent).map((o) => [o.childStation, o.child, o.state]), [[B, child, "all_done"]], "its row of the chat it leads came with it");
  assert.equal(b.rig.store.openerOf(child)?.parentStation, C, "its row says where its leader is now");
});
