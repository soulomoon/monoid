// What makes a chat its owner's own (vault/mine.ts `ownChat`) as a store keeps it: a chat ever put in here by a
// hand-over or move (moved_in_sessions, whatever the packet says of where it began), the chats it was ever told of
// (store/rows.ts LED_CHILDREN), and a graph of chats writing to one another looked at each once, at most VISITS_MOST.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { importRows, newCtx } from "../src/store/handover.ts";
import { LED_CHILDREN } from "../src/store/rows.ts";
import { Store } from "../src/store/store.ts";
import { AUTHORS_MOST, type ChatsHub, ownChat, VISITS_MOST } from "../src/vault/mine.ts";

const HERE = "b".repeat(64), THERE = "a".repeat(64);

function withStore(f: (store: Store) => void) {
  const dir = mkdtempSync(join(tmpdir(), "vault-mine-own-"));
  const store = Store.open(join(dir, "stillfail.db"), join(dir, "archive"));
  try { f(store); } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}

const session = (key: string, extra: Record<string, unknown> = {}) => ({
  key, connect: "chat", scope: "all", runtime: "claude", profile: "p1", workspace: "/w", cwd: "/w", token: `tok-${key}`, running: 0, created_at: 1, last_active_at: 1, ...extra,
});

test("a chat put in here by a hand-over is never its owner's own, even where the packet says it began here", () => withStore((store) => {
  const ctx = newCtx({ from: THERE, here: HERE, fromData: "/there", toData: "/here", connects: {}, profiles: {}, ws: "" });
  const touched = { sessions: new Set<string>(), threads: new Set<number>() };
  // (the packet says it began here: its row says none of where it came from, as before)
  importRows(store.db, ctx, "sessions", [session("chat:c-back", { began_on: HERE, came_from: THERE })], touched);
  const row = store.db.prepare("SELECT came_from, began_on FROM sessions WHERE key = 'chat:c-back'").get() as { came_from: string | null; began_on: string | null };
  assert.deepEqual({ ...row }, { came_from: null, began_on: null });
  assert.equal(store.movedHere("chat:c-back"), true, "marked put in here all the same");
  // One that had a row here before (handed away and back): marked too.
  store.db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, running, created_at, last_active_at) VALUES ('chat:c-home', 'chat', 'all', 'claude', 'p1', '/w', 't', 0, 1, 1)").run();
  assert.equal(store.movedHere("chat:c-home"), false, "a chat made here");
  importRows(store.db, ctx, "sessions", [session("chat:c-home", { began_on: HERE })], touched);
  assert.equal(store.movedHere("chat:c-home"), true);
  // Nothing a later hand-over brings takes the mark out.
  importRows(store.db, ctx, "sessions", [session("chat:c-home", { began_on: HERE, came_from: null })], touched);
  assert.equal(store.movedHere("chat:c-home"), true);
}));

test("the chats a chat opened: those it leads, from before `led`, or was ever told of; bounded by opened_chats_by_key", () => withStore((store) => {
  const put = (child: string, led: number | null, state: string | null) =>
    store.db.prepare("INSERT INTO opened_chats (child_station, child, parent_station, parent, key, state, led, created_at) VALUES ('', ?, '', 'p', ?, ?, ?, 1)").run(child, child, state, led);
  put("led", 1, null);
  put("old", null, null);
  put("for-a-person", 0, null);
  put("told-then-handed", 0, "all_done");
  const heard = Object.fromEntries(store.ledChildren("p", 10).map((c) => [c.child, c.heard]));
  assert.deepEqual(heard, { led: true, old: true, "for-a-person": false, "told-then-handed": true });
  assert.equal(store.ledChildren("p", 2).length, 2, "no more rows than asked");
  const plan = (store.db.prepare(`EXPLAIN QUERY PLAN ${LED_CHILDREN}`).all("p", 33) as { detail: string }[]).map((r) => r.detail).join("\n");
  assert.match(plan, /USING INDEX opened_chats_by_key \(parent_station=\? AND parent=\?\)/, plan);
  assert.doesNotMatch(plan, /TEMP B-TREE|SCAN/, plan);
}));

/// A hub of chats, all alice's, each written in by the agents of `writers` (none other), counting what is read.
function graph(writers: Map<string, string[]>) {
  let looked = 0;
  const hub: ChatsHub = {
    store: {
      starter: () => "alice@x.com",
      getSession: (k) => (writers.has(k) ? {} : null),
      participants: (k) => new Map<string, string[]>(k === null ? [] : [[k, ["alice@x.com"]]]),
      openerOf: () => null,
      agentAuthors: (k, most) => { looked++; return (writers.get(k) ?? []).slice(0, most); },
      movedHere: () => false,
      ledChildren: () => [],
    },
  };
  return { hub, looked: () => looked };
}

test("a dense graph of chats writing to one another: each looked at once, never more than VISITS_MOST in all", () => {
  // The top chat and 3 layers of 5 below it (as far as DEPTH reaches), each written in by every chat of the next layer:
  // 5^3 paths from the top, 16 chats.
  const layers = [["l0c0"], ...Array.from({ length: 3 }, (_, l) => Array.from({ length: 5 }, (_, i) => `l${l + 1}c${i}`))];
  const writers = new Map(layers.flatMap((layer, l) => layer.map((c) => [c, layers[l + 1] ?? []] as [string, string[]])));
  const g = graph(writers);
  assert.equal(ownChat(g.hub, "l0c0", "alice@x.com"), true, "all hers, within reach");
  assert.ok(g.looked() <= VISITS_MOST, `${g.looked()} chats looked at`);
  assert.ok(g.looked() <= 1 + 5 * 3, `each once: ${g.looked()}`);
  // More chats in reach than VISITS_MOST: not her own (a cap reached says no), however many there are.
  const wide = new Map<string, string[]>([["root", Array.from({ length: AUTHORS_MOST }, (_, i) => `a${i}`)]]);
  for (let i = 0; i < AUTHORS_MOST; i++) {
    wide.set(`a${i}`, Array.from({ length: AUTHORS_MOST }, (_, j) => `a${i}b${j}`));
    for (let j = 0; j < AUTHORS_MOST; j++) wide.set(`a${i}b${j}`, []);
  }
  const w = graph(wide);
  assert.equal(ownChat(w.hub, "root", "alice@x.com"), false);
  assert.ok(w.looked() <= VISITS_MOST, `${w.looked()} chats looked at`);
});
