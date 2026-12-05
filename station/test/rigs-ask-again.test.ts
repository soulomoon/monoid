// What a rig takes a repeat of as the same (its reads, and the statements its person signed: rig/grants.ts) retried
// with short bounded backoff where its process stopped or handed over as they were asked (rigs/module.ts `askRig`): a
// whole station made one that only runs tasks hands over to its rig process just after it is listed so, leaving a
// brief gap before the new rig binds the front where a zero-delay retry still failed as "no station reached". Only on
// `PeerStopped`; `rig.full` and `rig.join` never.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PeerGone, PeerStopped } from "../src/mesh/peer.ts";
import { askRig } from "../src/rigs/module.ts";
import type { Json } from "../src/store/store.ts";

const RIG = "aa".repeat(32);

/// An ask that fails with each of `failures` in turn, then answers what it was asked; what it was asked, in order.
function asking(...failures: Error[]) {
  const asked: string[] = [];
  const ask = async (rig: string, request: Json): Promise<Json> => {
    asked.push(`${rig.slice(0, 4)} ${request.method}`);
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    return { answered: request.method };
  };
  return { ask, asked };
}

test("a read that meets the rig's process handing over backs off and succeeds once the next process binds", async () => {
  for (const method of ["rig.log", "rig.describe", "rig.proof"]) {
    const waits: number[] = [];
    const { ask, asked } = asking(new PeerStopped());
    assert.deepEqual(await askRig(ask, RIG, { method, workspace: "ws" }, async (ms) => { waits.push(ms); }), { answered: method });
    assert.deepEqual(asked, [`aaaa ${method}`, `aaaa ${method}`]);
    assert.deepEqual(waits, [50]);
  }
});

test("a read rides out multiple PeerStopped responses during handover up to the bounded backoff budget", async () => {
  const waits: number[] = [];
  const { ask, asked } = asking(new PeerStopped(), new PeerStopped(), new PeerStopped());
  assert.deepEqual(await askRig(ask, RIG, { method: "rig.log", workspace: "ws" }, async (ms) => { waits.push(ms); }), { answered: "rig.log" });
  assert.equal(asked.length, 4);
  assert.deepEqual(waits, [50, 150, 300]);
});

test("a read that exhausts the handover retry budget fails with the last PeerStopped", async () => {
  const waits: number[] = [];
  const last = new PeerStopped();
  const { ask, asked } = asking(new PeerStopped(), new PeerStopped(), new PeerStopped(), last);
  await assert.rejects(askRig(ask, RIG, { method: "rig.log", workspace: "ws" }, async (ms) => { waits.push(ms); }), (e) => e === last);
  assert.equal(asked.length, 4);
  assert.deepEqual(waits, [50, 150, 300]);
});

test("a retry that fails with a non-PeerStopped error stops immediately without further backoff", async () => {
  const waits: number[] = [];
  const gone = new PeerGone();
  const { ask, asked } = asking(new PeerStopped(), gone);
  await assert.rejects(askRig(ask, RIG, { method: "rig.log", workspace: "ws" }, async (ms) => { waits.push(ms); }), (e) => e === gone);
  assert.equal(asked.length, 2);
  assert.deepEqual(waits, [50]);
});

test("a statement its person signed rides out the handover too: the rig takes it again as the same (FB-100)", async () => {
  for (const method of ["rig.grant", "rig.revoke", "rig.release", "rig.settings", "rig.device", "rig.added"]) {
    const waits: number[] = [];
    const { ask, asked } = asking(new PeerStopped());
    assert.deepEqual(await askRig(ask, RIG, { method, workspace: "ws" }, async (ms) => { waits.push(ms); }), { answered: method });
    assert.deepEqual(asked, [`aaaa ${method}`, `aaaa ${method}`]);
    assert.deepEqual(waits, [50]);
  }
});

test("what changes the machine itself is never asked again: the process that stopped may have taken it", async () => {
  for (const method of ["rig.full", "rig.join", "remote.start"]) {
    const waits: number[] = [];
    const stopped = new PeerStopped();
    const { ask, asked } = asking(stopped);
    await assert.rejects(askRig(ask, RIG, { method, workspace: "ws" }, async (ms) => { waits.push(ms); }), (e) => e === stopped);
    assert.deepEqual(asked, [`aaaa ${method}`]);
    assert.deepEqual(waits, []);
  }
});

test("a read failing otherwise (gone, refused, late) is not asked again", async () => {
  for (const failure of [new PeerGone(), new Error("peer request timed out"), new Error("unknown method")]) {
    const waits: number[] = [];
    const { ask, asked } = asking(failure);
    await assert.rejects(askRig(ask, RIG, { method: "rig.log", workspace: "ws" }, async (ms) => { waits.push(ms); }), (e) => e === failure);
    assert.equal(asked.length, 1);
    assert.deepEqual(waits, []);
  }
});
