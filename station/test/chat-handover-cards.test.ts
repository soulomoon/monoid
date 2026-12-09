// A chat handed to another station leaves the requests its system cards wait on where it was (vault_requests and the
// like do not move): as it is shown there, its cards that station holds none of are closed and its agent told
// (replica/handover.ts `#show`, sessions/system-cards.ts), so none waits there for ever. Its stations are move-world.ts's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { newMessage } from "../src/store/store.ts";
import { WS, A, B, world, stillfailChat } from "./move-world.ts";

test("a chat handed over has the system cards it came with closed where it went, those whose request is there kept", async () => {
  const w = world();
  const a = w.get(A);
  const b = w.get(B);
  const { key, thread } = await stillfailChat(a);
  const post = (ts: string, card: unknown) => a.rig.store.insertMessage({ ...newMessage(thread, ts, "agent", key, "approve?"), card } as ReturnType<typeof newMessage>);
  post("9.1", { type: "options", options: [{ label: "yes" }], vault: { request: "left-behind", name: "KEY", mode: "env", hosts: [] } });
  post("9.2", { type: "options", options: [{ label: "yes" }], vault: { request: "kept-there", name: "KEY", mode: "env", hosts: [] } });
  const told: string[] = [];
  b.rig.hub.systemCards.holds("vault", (card) => card.request.id === "kept-there");
  b.rig.hub.systemCards.start();
  const notify = b.rig.hub.notify.bind(b.rig.hub);
  b.rig.hub.notify = (session: string, text: string) => { told.push(text); notify(session, text); };
  assert.equal((await a.moves.scheduler.move(WS, B, { module: "chats", item: key })).failed, null);
  await w.quiet();
  const there = b.rig.store.homeChat(key)!.id;
  const waiting = (b.rig.store.db.prepare("SELECT e.ts FROM pending_system_cards s JOIN entries e ON e.thread = s.thread AND e.n = s.n WHERE s.thread = ?").all(there) as { ts: string }[]).map((r) => r.ts);
  assert.deepEqual(waiting, ["9.2"], "the card whose request is not there is closed, the other kept");
  assert.ok(told.some((t) => /vault request left-behind was closed/.test(t)), "its agent is told");
});
