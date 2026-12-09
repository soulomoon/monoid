// Black-box E2E tests for Pion station-host waiting timers (zero blind setTimeout sleeps):
// 1. Cross-engine Node -> Pion handover restores waitingMs and wakes exactly once.
// 2. Single-machine Pion waiting wakeup fires exactly once (verified deterministically with a parallel sentinel timer).
// 3. New user message interrupts and cancels a pending waiting timer (0 spurious wakeups, verified via sentinel timer).
// 4. Same-engine Pion -> Pion handover restores waitingMs and wakes exactly once.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Twins, alive, commandOf, mcp, settled, skip, turn, until, type Made, type Station } from "./cross-engine-harness.ts";

async function hop(twins: Twins, s: Station, to: "node" | "pion", name: string, setAt: (v: string) => void) {
  const before = s.takenOver().at(-1)!;
  const seen = s.takenOver().length;
  const seenMesh = s.meshPorts().length;
  const seenServing = s.memberDoorServing();
  Twins.layOut(s.app, to);
  s.child.kill("SIGUSR2");
  setAt(`${name}: handover`);
  const next = await until(`${name}: next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
  await until(`${name}: previous process gone`, () => !alive(before), s.tail, 30_000, s.exited);
  await until(`${name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
  if (to === "pion") await until(`${name}: member door serving`, () => s.memberDoorServing() > seenServing, s.tail, 30_000, s.exited);
  const cmd = commandOf(next);
  assert.ok(
    to === "node" ? cmd.includes("main.js") : cmd.includes("stillfail-station-pion") && !cmd.includes("main.js"),
    `${name}: expected ${to} process, got: ${cmd}`,
  );
  await twins.connect(s);
}

function turnsOf(s: Station, key: string): { id: string; kind: string; declared: string | null }[] {
  const db = s.db();
  try {
    return db
      .prepare("SELECT id, kind, declared FROM turns WHERE session_key = ? ORDER BY started_at, rowid")
      .all(key) as { id: string; kind: string; declared: string | null }[];
  } finally {
    db.close();
  }
}

function promptsContaining(outDir: string, needle: string): string[] {
  return readdirSync(outDir)
    .filter((f) => f.endsWith("-prompt.json"))
    .filter((f) => readFileSync(join(outDir, f), "utf8").includes(needle));
}

test("waiting timers: single-machine Pion wakeup once, message cancels wait (0 spurious), Node -> Pion and Pion -> Pion handover wakeup once", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["node"]);
    const s = twins.stations[0]!;
    const openSession = async (title: string): Promise<Made> => {
      const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(said.status, 200, said.text);
      const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
      await turn(twins, [made], `name-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`, [
        ["post", mcp(1, "chat_post", { to: "$TO", text: "named", title, kind: "all_done", done: "named the chat" })],
      ]);
      return made;
    };

    // Scenario 1: Node -> Pion handover with active waitingMs wakes exactly once on Pion.
    at = "scenario 1: Node -> Pion setup";
    const sNodeToPion = await openSession("NodeToPionWait");
    await turn(twins, [sNodeToPion], "wait-n2p", [
      ["post", mcp(1, "chat_post", { to: "$TO", text: "waiting on node", kind: "waiting", for: "node build", seconds: 10 })],
    ]);
    const n2pBefore = turnsOf(s, sNodeToPion.key).length;
    await hop(twins, s, "pion", "Node -> Pion", (v) => { at = v; });
    at = "scenario 1: Node -> Pion wakeup";
    await until("Pion wakes waiting session from Node handover", () => turnsOf(s, sNodeToPion.key).length > n2pBefore, s.tail, 30_000, s.exited);
    await until("Node -> Pion wakeup turn settled", () => settled(s, sNodeToPion.key), s.tail, 30_000, s.exited);
    const n2pAfter = turnsOf(s, sNodeToPion.key).slice(n2pBefore);
    assert.equal(n2pAfter.length, 1, `Node -> Pion must wake once: ${JSON.stringify(n2pAfter)}`);
    assert.equal(n2pAfter[0]!.kind, "nudge", `Node -> Pion wakeup kind: ${JSON.stringify(n2pAfter)}`);
    assert.ok(
      promptsContaining(s.out, "You said you were waiting on work you started (10 seconds)").length >= 1,
      `Node -> Pion waitOver prompt delivered`,
    );

    // Scenario 2 & 3: Single-machine Pion wakeup once + new message cancels wait (0 spurious),
    // gated deterministically by a longer parallel sentinel timer (zero blind setTimeout sleeps).
    at = "scenario 2 & 3: single-machine Pion waiting + message cancel + sentinel";
    const sSingle = await openSession("SinglePionWait");
    const sCancel = await openSession("CancelPionWait");
    const sSentinel = await openSession("SentinelPionWait");
    await turn(twins, [sSingle], "wait-single", [
      ["post", mcp(1, "chat_post", { to: "$TO", text: "waiting on pion", kind: "waiting", for: "single build", seconds: 2 })],
    ]);
    const singleBefore = turnsOf(s, sSingle.key).length;
    await turn(twins, [sCancel], "wait-cancel", [
      ["post", mcp(1, "chat_post", { to: "$TO", text: "waiting to be cancelled", kind: "waiting", for: "cancel me", seconds: 5 })],
    ]);
    const cancelAfterWait = turnsOf(s, sCancel.key).length;

    // Immediately interrupt sCancel with a new user message before its 5s deadline expires
    // (before starting the sentinel turn so cold-start latency on sSentinel cannot race sCancel's deadline).
    await turn(twins, [sCancel], "interrupt-msg", [
      ["post", mcp(1, "chat_post", { to: "$TO", text: "handled new message", kind: "all_done", done: "handled" })],
    ]);

    // Start a 6s sentinel timer after interrupting sCancel: when sSentinel wakes, both sSingle (2s)
    // and sCancel's original 5s deadline have elapsed, proving sCancel emitted zero spurious wakeups.
    await turn(twins, [sSentinel], "wait-sentinel", [
      ["post", mcp(1, "chat_post", { to: "$TO", text: "sentinel waiting", kind: "waiting", for: "sentinel clock", seconds: 6 })],
    ]);
    const sentinelBefore = turnsOf(s, sSentinel.key).length;

    // Wait for both sSingle (2s) and the 6s sentinel to wake and settle.
    await until("Pion single-machine waiting wakeup", () => turnsOf(s, sSingle.key).length > singleBefore, s.tail, 20_000, s.exited);
    await until("Pion single-machine wakeup settled", () => settled(s, sSingle.key), s.tail, 20_000, s.exited);
    await until("Pion sentinel waiting wakeup", () => turnsOf(s, sSentinel.key).length > sentinelBefore, s.tail, 20_000, s.exited);
    await until("Pion sentinel wakeup settled", () => settled(s, sSentinel.key), s.tail, 20_000, s.exited);

    const singleAfter = turnsOf(s, sSingle.key).slice(singleBefore);
    assert.equal(singleAfter.length, 1, `single-machine Pion must wake once: ${JSON.stringify(singleAfter)}`);
    assert.equal(singleAfter[0]!.kind, "nudge", `single-machine wakeup kind: ${JSON.stringify(singleAfter)}`);
    assert.equal(
      promptsContaining(s.out, "You said you were waiting on work you started (2 seconds)").length,
      1,
      "single-machine waitOver prompt delivered exactly once",
    );

    const cancelTurns = turnsOf(s, sCancel.key).slice(cancelAfterWait);
    assert.equal(cancelTurns.length, 1, `only the interrupting message turn should exist: ${JSON.stringify(cancelTurns)}`);
    assert.equal(cancelTurns[0]!.kind, "message", `expected message turn only: ${JSON.stringify(cancelTurns)}`);
    assert.equal(
      promptsContaining(s.out, "You said you were waiting on work you started (5 seconds)").length,
      0,
      "cancelled wait must never emit waitOver",
    );

    // Scenario 4: Pion -> Pion handover preserves remaining waitingMs and wakes exactly once.
    at = "scenario 4: Pion -> Pion setup";
    const sPionToPion = await openSession("PionToPionWait");
    await turn(twins, [sPionToPion], "wait-p2p", [
      ["post", mcp(1, "chat_post", { to: "$TO", text: "waiting across pion handover", kind: "waiting", for: "pion build", seconds: 7 })],
    ]);
    const p2pBefore = turnsOf(s, sPionToPion.key).length;
    await hop(twins, s, "pion", "Pion -> Pion", (v) => { at = v; });
    at = "scenario 4: Pion -> Pion wakeup";
    await until("successor Pion wakes waiting session", () => turnsOf(s, sPionToPion.key).length > p2pBefore, s.tail, 30_000, s.exited);
    await until("Pion -> Pion wakeup settled", () => settled(s, sPionToPion.key), s.tail, 30_000, s.exited);
    const p2pAfter = turnsOf(s, sPionToPion.key).slice(p2pBefore);
    assert.equal(p2pAfter.length, 1, `Pion -> Pion must wake once: ${JSON.stringify(p2pAfter)}`);
    assert.equal(p2pAfter[0]!.kind, "nudge", `Pion -> Pion wakeup kind: ${JSON.stringify(p2pAfter)}`);
    assert.equal(
      promptsContaining(s.out, "You said you were waiting on work you started (7 seconds)").length,
      1,
      "Pion -> Pion waitOver prompt delivered exactly once",
    );

    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});
