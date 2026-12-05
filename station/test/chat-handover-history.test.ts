// A chat whose execution history is large is moved by station_move only once the person chose whether it goes along
// (move/chats.ts `HISTORY_ASK_BYTES`): asked, it is refused in words saying how; told `without`, its transcripts stay
// here and it goes on there afresh; told `with`, they go as ever. The app's press (nothing said) carries them all.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { claudeProject } from "../src/read/transcript.ts";
import { WS, A, B, type Station, world, stillfailChat } from "./move-world.ts";

const transcriptOf = (st: Station, key: string) => join(st.rig.dir, "transcripts", "claude", claudeProject(realpathSync(st.rig.session(key).workspace))!, "claude-1.jsonl");

async function chatWithHistory(a: Station) {
  const { key } = await stillfailChat(a);
  const at = transcriptOf(a, key);
  mkdirSync(join(at, ".."), { recursive: true });
  writeFileSync(at, `${'{"type":"user","text":"a long run"}\n'.repeat(200)}`);
  // (anything over a few bytes is "large" here)
  a.moves.historyAskBytes = 100;
  return key;
}

test("station_move's move of a chat with a large history is refused until the person chose, saying how", async () => {
  const w = world();
  const a = w.get(A);
  const key = await chatWithHistory(a);
  const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: key, askHistory: true });
  await w.quiet();
  assert.notEqual(out.failed, null, JSON.stringify(out));
  assert.match(out.failed!.error, /history/);
  assert.equal(a.rig.store.handedTo(key), null, "it stays here");
});

test("told without its history, the chat goes alone: its transcript stays here, none there", async () => {
  const w = world();
  const a = w.get(A);
  const b = w.get(B);
  const key = await chatWithHistory(a);
  const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: key, askHistory: true, history: "without" });
  await w.quiet();
  assert.equal(out.failed, null, JSON.stringify(out));
  assert.equal(a.rig.store.handedTo(key)?.station, B, "moved");
  assert.ok(existsSync(transcriptOf(a, key)), "its history stays here");
  assert.ok(!existsSync(transcriptOf(b, key)), "none of it there");
});

test("told with its history, or moved by the app's press (nothing said), the transcript goes along", async () => {
  for (const sel of [{ askHistory: true, history: "with" as const }, {}]) {
    const w = world();
    const a = w.get(A);
    const b = w.get(B);
    const key = await chatWithHistory(a);
    const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: key, ...sel });
    await w.quiet();
    assert.equal(out.failed, null, JSON.stringify(out));
    assert.ok(existsSync(transcriptOf(b, key)), `its history went (${JSON.stringify(sel)})`);
  }
});

test("a chat whose history grew since it was last measured is asked about, not moved on the old size", async () => {
  const w = world();
  const a = w.get(A);
  const { key } = await stillfailChat(a);
  const at = transcriptOf(a, key);
  mkdirSync(join(at, ".."), { recursive: true });
  writeFileSync(at, '{"type":"user"}\n');
  a.moves.historyAskBytes = 100;
  // (measured small by a plan)
  await a.moves.scheduler.plan(WS, B);
  await a.moves.sizes.settled();
  assert.ok((a.moves.sizes.line(key)?.transcriptBytes ?? 0) < 100);
  // (then it grows, and its session moves on)
  writeFileSync(at, `${'{"type":"user","text":"a long run"}\n'.repeat(200)}`);
  a.rig.store.db.prepare("UPDATE sessions SET last_active_at = last_active_at + 1000 WHERE key = ?").run(key);
  const out = await a.moves.scheduler.move(WS, B, { module: "chats", item: key, askHistory: true });
  await w.quiet();
  assert.notEqual(out.failed, null, JSON.stringify(out));
  assert.match(out.failed!.error, /history/);
});

test("moving back a chat whose history grew large there is asked about there; told without, its history stays there", async () => {
  const w = world();
  const a = w.get(A);
  const b = w.get(B);
  const { key } = await stillfailChat(a);
  const there = await a.moves.scheduler.move(WS, B, { module: "chats", item: key });
  await w.quiet();
  assert.equal(there.failed, null, JSON.stringify(there));
  const at = transcriptOf(b, key);
  mkdirSync(join(at, ".."), { recursive: true });
  writeFileSync(at, `${'{"type":"user","text":"a long run there"}\n'.repeat(200)}`);
  b.moves.historyAskBytes = 100;
  const asked = await a.moves.scheduler.back(WS, B, { module: "chats", item: key, askHistory: true });
  await w.quiet();
  assert.notEqual(asked.failed, null, JSON.stringify(asked));
  assert.match(asked.failed!.error, /history/);
  assert.equal(b.rig.store.handedTo(key), null, "still there");
  const back = await a.moves.scheduler.back(WS, B, { module: "chats", item: key, askHistory: true, history: "without" });
  await w.quiet();
  assert.equal(back.failed, null, JSON.stringify(back));
  assert.equal(b.rig.store.handedTo(key)?.station, A, "back here");
  assert.ok(existsSync(at), "its history stays there");
  assert.ok(!existsSync(transcriptOf(a, key)), "none of it came back");
});
