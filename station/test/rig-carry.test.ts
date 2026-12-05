// What waits for a rig brought to it again (rigs/carry.ts, FB-100): a grant approved while one try to bring it failed
// (a stale connection, a relay's blip) is brought again with a backoff, or at once when the rig answers station_list or
// the chat asks again, though the rig stays on and never says `rig.hello`; so is what its person signed in
// `rig_outbox`. Nothing waiting, no timer is left.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type GrantBody, type Timeout, latest, signedBytes } from "../../client/core-ts/src/rig-form.ts";
import { NOT_GIVEN } from "../src/cloud/state.ts";
import { Refused as PeerRefused } from "../src/mesh/bus.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { CARRY_FOR_MS, CARRY_RETRY_MS, RigOutbox, carrying, isTransientRigRefusal } from "../src/rigs/carry.ts";
import { Refused, type RigRequest, RigRequests, said } from "../src/rigs/requests.ts";
import { STILLFAIL_SURFACE, type Json } from "../src/store/store.ts";
import { settle, testClock } from "./hub-fakes.ts";

const WS = "ws-1";
const RIG = { id: "aa".repeat(32), name: "rig-1", owner: "alice", owner_email: "alice@example.com" };
const SELF = "bb".repeat(32);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

function world() {
  const clock = testClock();
  const time = new Fibers("rigs", clock.clock);
  const db = new DatabaseSync(":memory:");
  const told: string[] = [];
  /// What reached the rig, in order (`rig.grant` and what its person signed), and whether it answers now.
  const reached: string[] = [];
  const asked: string[] = [];
  let up: boolean | "refuses" | "waiting" = false;
  const ask = async (_rig: string, request: Json): Promise<Json> => {
    asked.push(request.method);
    if (up === "refuses") throw new PeerRefused("signed by a key that is not on this rig's person's own lock");
    if (up === "waiting") throw new PeerRefused(NOT_GIVEN);
    if (!up) throw new Error("the other station's connection was gone: the request got no answer from it");
    reached.push(request.method);
    return { ok: true };
  };
  const hub = {
    store: {
      getSession: () => ({ ws: WS }),
      starter: () => "bob@example.com",
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }) as any,
      sessionThreadById: () => null,
      insertMessage: () => [1],
      pendingCardHeader: (): null => null,
      withdrawCard: () => true,
      restateCard: () => true,
      subscribe: () => {},
    },
    chat: () => ({ post: async () => "t1" }),
    shared: () => {},
    notify: (_s: string, text: string) => void told.push(text),
  };
  let ids = 0;
  const outbox = new RigOutbox(db, ask, (ws, rig) => carry.later(ws, rig));
  const requests: RigRequests = new RigRequests({
    db, hub, home: () => WS, self: () => SELF, title: () => "a chat", now: () => time.now(), id: () => `r${++ids}`,
    bring: async (r) => {
      try {
        await ask(r.rig, { method: "rig.grant" });
      } catch (error) {
        if (error instanceof PeerRefused && !isTransientRigRefusal(error.message)) throw new Refused(error.message);
        throw error;
      }
      return { until: r.signed!.body.exp };
    },
    unreached: (r) => carry.later(r.ws, r.rig),
    reached: (r) => carry.settled(r.ws, r.rig),
    release: () => {},
  });
  const carry = carrying(outbox, () => requests, time);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const keyId = `ed25519:${(publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex")}`;
  const secs = () => Math.floor(time.now() / 1000);
  const grant = (r: RigRequest, timeout: Timeout = { kind: "fixed", seconds: 86400 }) => {
    const body = { v: 1, sub: "alice", ws: WS, rig: r.rig, station: SELF, session: r.session, chat: r.chat, request: r.id, title: r.title, by: r.by, timeout, at: secs(), exp: latest(secs(), timeout) } as GrantBody;
    return { body, sig: { key: keyId, sig: nodeSign(null, signedBytes("grant", body, sha256), privateKey).toString("hex") } };
  };
  /// A request of chat `session` approved while the rig does not answer.
  const approved = async (session = "s1") => {
    const r = await requests.ask(session, RIG, WS, "a build", undefined);
    assert.equal(await requests.decide("alice", r.id, WS, grant(r), null), null);
    return r.id;
  };
  /// The clock moved on `ms`, with a retry's wait begun on it first, and what it set going done.
  const pass = async (ms: number) => {
    await clock.adjust(ms);
    await settle(5);
  };
  return { clock, time, requests, outbox, carry, told, reached, asked, approved, pass, rigUp: (yes: boolean | "refuses" | "waiting") => void (up = yes) };
}

test("a grant whose one try failed is brought again with a backoff, the rig on and silent, and no timer is left after", async () => {
  const w = world();
  const id = await w.approved();
  assert.deepEqual([w.requests.get(id)!.status, w.requests.get(id)!.delivered], ["granted", false]);
  assert.match(w.told.at(-1)!, /approved by alice@example\.com, but it is not reached now/);
  assert.equal(w.carry.armed(), 1);
  // Still not answering at the first retry: tried, the agent not told again, the next wait longer.
  await w.clock.begun(1);
  await w.pass(CARRY_RETRY_MS[0] - 1);
  assert.deepEqual(w.asked, ["rig.grant"]);
  await w.pass(1);
  assert.deepEqual(w.asked, ["rig.grant", "rig.grant"]);
  assert.equal(w.told.length, 1);
  assert.equal(w.carry.armed(), 1);
  // It answers by the next: taken, the agent told it may use it, nothing armed.
  w.rigUp(true);
  await w.clock.begun(2);
  await w.pass(CARRY_RETRY_MS[1]);
  assert.deepEqual([w.requests.get(id)!.status, w.requests.get(id)!.delivered], ["granted", true]);
  assert.match(w.told.at(-1)!, /was granted by alice@example\.com/);
  assert.equal(w.told.length, 2);
  assert.equal(w.carry.armed(), 0);
  assert.deepEqual(w.requests.undelivered(WS, RIG.id), []);
  await w.time.close();
});

test("the rig answering station_list brings a grant not taken at once, with no clock moved", async () => {
  const w = world();
  const id = await w.approved();
  w.rigUp(true);
  // (what rigs/module.ts `setRigs` does with an answer)
  await w.carry.now(WS, RIG.id);
  assert.deepEqual([w.requests.get(id)!.delivered, w.reached], [true, ["rig.grant"]]);
  assert.equal(w.carry.armed(), 0);
  // Nothing waits: a rig answering again asks it nothing.
  await w.carry.now(WS, RIG.id);
  assert.deepEqual(w.asked, ["rig.grant", "rig.grant"]);
  assert.equal(w.carry.armed(), 0);
  await w.time.close();
});

test("station_use asked again for a grant not taken brings it at once and says it is granted", async () => {
  const w = world();
  const id = await w.approved();
  // Asked again while it still does not answer: said as approved, not reached.
  const again = await w.requests.ask("s1", RIG, WS, "a build", undefined);
  assert.deepEqual([again.id, again.delivered], [id, false]);
  assert.match(said(again), /not reached now/);
  w.rigUp(true);
  const third = await w.requests.ask("s1", RIG, WS, "a build", undefined);
  assert.deepEqual([third.id, third.status, third.delivered], [id, "granted", true]);
  assert.match(said(third), /was granted by alice@example\.com .*use it as any station/);
  // Its retry was called off with it.
  assert.equal(w.carry.armed(), 0);
  await w.time.close();
});

test("a grant brought twice at once reaches the rig once and its agent is told once", async () => {
  const w = world();
  const id = await w.approved();
  w.rigUp(true);
  const r = w.requests.get(id)!;
  const before = w.told.length;
  await Promise.all([w.requests.deliver(r), w.requests.deliver(r), w.carry.now(WS, RIG.id)]);
  assert.deepEqual(w.reached, ["rig.grant"]);
  assert.equal(w.told.length, before + 1);
  await w.time.close();
});

test("what its person signed (rig_outbox) is brought again with a backoff, in order, and the grants after it", async () => {
  const w = world();
  const id = await w.approved();
  w.outbox.queue(WS, RIG.id, "revoke", { signed: "r" });
  w.outbox.queue(WS, RIG.id, "settings", { signed: "s1" });
  w.outbox.queue(WS, RIG.id, "device", { signed: "d" });
  w.outbox.queue(WS, RIG.id, "added", { signed: "a" });
  w.outbox.queue(WS, RIG.id, "settings", { signed: "s2" });
  assert.equal(await w.outbox.flush(WS, RIG.id), false);
  assert.equal(w.carry.armed(), 1);
  w.rigUp(true);
  await w.clock.begun(1);
  await w.pass(CARRY_RETRY_MS[0]);
  assert.deepEqual(w.reached, ["rig.added", "rig.revoke", "rig.device", "rig.settings", "rig.grant"]);
  assert.equal(w.outbox.has(WS, RIG.id), false);
  assert.equal(w.requests.get(id)!.delivered, true);
  assert.equal(w.carry.armed(), 0);
  await w.time.close();
});

test("a rig never reached is tried again a minute apart at most, then left to its next word after an hour", async () => {
  const w = world();
  await w.approved();
  let waits = 0;
  let passed = 0;
  for (const ms of [...CARRY_RETRY_MS, 60_000]) {
    await w.clock.begun(++waits);
    await w.pass(ms - 1);
    const before = w.asked.length;
    await w.pass(1);
    passed += ms;
    assert.equal(w.asked.length, before + 1, `tried after ${ms} ms`);
  }
  while (w.carry.armed() > 0) {
    await w.clock.begun(++waits);
    await w.pass(60_000);
    passed += 60_000;
  }
  assert.ok(passed >= CARRY_FOR_MS && passed <= CARRY_FOR_MS + 60_000, `given up after ${passed} ms`);
  // The rig heard again: brought at once, as ever.
  w.rigUp(true);
  await w.carry.now(WS, RIG.id);
  assert.equal(w.reached.at(-1), "rig.grant");
  await w.time.close();
});

test("a grant the rig refuses as it is brought again ends refused, and nothing is armed for it", async () => {
  const w = world();
  const id = await w.approved();
  w.rigUp("refuses");
  await w.clock.begun(1);
  await w.pass(CARRY_RETRY_MS[0]);
  assert.deepEqual([w.requests.get(id)!.status, w.requests.get(id)!.delivered], ["denied", false]);
  assert.match(w.told.at(-1)!, /was refused/);
  assert.equal(w.carry.armed(), 0);
  await w.time.close();
});

test("transient waiting/startup refusals keep rig_outbox rows and grants queued for retry instead of dropping them", async () => {
  const w = world();
  w.rigUp("waiting");
  const id = await w.approved();
  w.outbox.queue(WS, RIG.id, "added", { signed: "a" });
  w.outbox.queue(WS, RIG.id, "settings", { signed: "s1" });
  assert.equal(await w.outbox.flush(WS, RIG.id), false, "NOT_GIVEN does not drop rig_outbox rows");
  assert.equal(w.outbox.has(WS, RIG.id), true, "rig_outbox row retained after NOT_GIVEN");
  assert.deepEqual([w.requests.get(id)!.status, w.requests.get(id)!.delivered], ["granted", false], "grant stays granted, not denied");
  assert.equal(w.carry.armed(), 1, "retry backoff armed");
  w.rigUp(true);
  await w.clock.begun(1);
  await w.pass(CARRY_RETRY_MS[0]);
  assert.deepEqual(w.reached, ["rig.added", "rig.settings", "rig.grant"]);
  assert.equal(w.outbox.has(WS, RIG.id), false);
  assert.equal(w.requests.get(id)!.delivered, true);
  assert.equal(w.carry.armed(), 0);
  await w.time.close();
});

test("rig_outbox delivers queued added ahead of earlier settings so rig-pinning is never head-of-line blocked", async () => {
  const db = new DatabaseSync(":memory:");
  const delivered: string[] = [];
  let pinned = false;
  const outbox = new RigOutbox(
    db,
    async (_rig, request) => {
      if (request.method === "rig.added") {
        delivered.push("rig.added");
        pinned = true;
        return { ok: true };
      }
      if (!pinned) throw new PeerRefused(NOT_GIVEN);
      delivered.push(String(request.method));
      return { ok: true };
    },
    () => {},
  );
  // Queue settings BEFORE added while rig is still in rig-pinning (refuses settings with NOT_GIVEN).
  outbox.queue(WS, RIG.id, "settings", { signed: "s1" });
  outbox.queue(WS, RIG.id, "added", { signed: "a1" });
  assert.equal(await outbox.flush(WS, RIG.id), true, "added is flushed first, unblocking settings immediately");
  assert.deepEqual(delivered, ["rig.added", "rig.settings"]);
  assert.equal(outbox.has(WS, RIG.id), false);
});
