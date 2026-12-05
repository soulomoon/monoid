// A device a moved workspace's list does not name, refused at a station's hello (serve.ts `refusalOf`'s `left`): told
// it is left out and whom to ask (`approvers`), the base ids of the app devices that may let it in and nothing else of
// the list: its person's own where the list names them (the log that binds them), else the owners' and admins'. No
// log, no body, no member's name; a station waiting for the root's log names nobody, so it tells nobody "left out"; a
// device the list names is never given approvers (2026-11-14: such a device was a dead end on real stations). And
// whether the list names an app device of its own person's (`apps`): a web page with none there can be approved by
// nobody, and is told to install an app (client/core-ts/src/views/lock.ts `needsAppIn`); of anyone else, nothing.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { LockRefusal, endpointBytes, entryHash } from "../../shared/lock.ts";
import { wall } from "../src/ops/fibers.ts";
import { refusalOf } from "../src/mesh/serve.ts";
import { WS, bring, dev, ed, handover, signed, station, world } from "./lock-moved-world.ts";

const NOW = 2_000_000;
mock.method(wall, "now", () => NOW * 1000);

/// A hello of `d` on endpoint `endpoint`: its base key's proof of the endpoint, as a device's hello carries it.
const helloOf = (d: { base: any }, endpoint: string) => ({ admitCheck: true, lock: { device: d.base.hex, proof: d.base.sign(endpointBytes(WS, endpoint)) } });
type Refusal = { left?: { approvers: string[]; apps?: boolean; v?: number }; out?: unknown; [k: string]: unknown };
const refuse = (c: ReturnType<typeof station>, d: { base: any }, sub: string): Refusal => {
  const endpoint = ed().hex;
  return refusalOf(c, helloOf(d, endpoint), endpoint, new LockRefusal("refused"), undefined, sub) as Refusal;
};

/// The workspace moved, alice's statements and bob's naming dan (a member after the move: dan@x is said in a body
/// alone) given to station 0. erin is no member.
function setUp() {
  const w = world();
  handover(w);
  w.bob.say("member", { sub: "dan", email: "dan@x", lock: ed().hex, role: "member" });
  const c = station(w);
  for (const l of [w.alice, w.bob, w.carol]) bring(c, l);
  assert.equal(c.locked()?.waiting, undefined, "the state in force here");
  return { w, c };
}

/// Nothing of the workspace but the chain (the old one's, every member's to read) and whom to ask.
function holdsNothingElse(r: Refusal) {
  assert.deepEqual(Object.keys(r).filter((k) => !["error", "code", "lock", "entries", "person", "left"].includes(k)), [], "no other field");
  assert.equal(r.out, undefined, "nothing of a removal");
  assert.equal(JSON.stringify(r).includes("dan@x"), false, "no member's name the list says");
  assert.deepEqual(Object.keys(r.left ?? {}).sort(), ["approvers", "apps", "first", "v"], "only whom to ask, whether its own person has an app there, and protocol version");
  assert.equal(r.left?.v, 2);
}

test("a new device of a member the list names: told left out, its person's own app devices to ask, nothing else", () => {
  const { w, c } = setUp();
  const r = refuse(c, dev(), "carol");
  assert.deepEqual(r.left, { approvers: [w.carol.app.base.hex], apps: true, first: false, v: 2 }, "carol's app alone");
  holdsNothingElse(r);
});

test("a device of someone the list does not name: told left out, the owners' and admins' app devices to ask, nothing else", () => {
  const { w, c } = setUp();
  const r = refuse(c, dev(), "erin");
  assert.deepEqual(r.left?.approvers, [w.alice.app.base.hex, w.bob.app.base.hex], "alice's (owner) before bob's (admin), not carol's");
  assert.equal(r.left?.apps, false, "no app of erin's");
  holdsNothingElse(r);
});

test("a web page of a member the list names with no app device: told left out, nobody to ask and no app of theirs", () => {
  const { c } = setUp();
  const r = refuse(c, dev(), "dan");
  assert.deepEqual(r.left, { approvers: [], apps: false, first: false, v: 2 });
  holdsNothingElse(r);
});

test("a carried unbound member with no app device: owners only for an owner, owners before admins past 16 admins for others", () => {
  const w = world();
  // Put 17 admins before the owner in devices so an unsorted slice of 16 would crowd out the owner.
  const extraAdmins = Array.from({ length: 17 }, (_, i) => ({ sub: `adm${i}`, d: dev() }));
  const grace = dev();
  const origBody = w.first.body as { members: unknown[]; devices: unknown[] };
  const body = {
    ...origBody,
    members: [
      ...extraAdmins.map((a) => ({ sub: a.sub, email: `${a.sub}@x`, role: "admin" })),
      ...origBody.members,
      { sub: "frank", email: "frank@x", role: "owner" },
      { sub: "heidi", email: "heidi@x", role: "member" },
      { sub: "grace", email: "grace@x", role: "member" },
    ],
    devices: [
      ...extraAdmins.map((a) => ({ id: a.d.base.hex, sub: a.sub, kind: "app", label: a.sub, sign_key: a.d.signer.id })),
      ...origBody.devices,
      { id: grace.base.hex, sub: "grace", kind: "app", label: "grace", sign_key: grace.signer.id },
    ],
  };
  w.first = signed({ v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body }, w.alice.app.signer);
  w.moved = signed({ v: 1, ws: WS, seq: 1, prev: entryHash(w.first), at: 1000, kind: "moved", body: { root: w.alice.genesis } }, w.alice.app.signer);
  handover(w);
  const c = station(w);
  for (const l of [w.alice, w.bob, w.carol]) bring(c, l);
  assert.equal(c.locked()?.waiting, undefined, "the state in force here");
  assert.equal(c.locked()?.state?.members.has("frank"), true, "frank carried in members");
  assert.equal(c.locked()?.state?.persons.has("frank"), false, "frank not bound to a personal lock");
  // Carried unbound owner: ONLY owners (admins cannot admit an owner), never crowded out by 17 admins.
  const rFrank = refuse(c, dev(), "frank");
  assert.deepEqual(rFrank.left, { approvers: [w.alice.app.base.hex], apps: false, first: true, v: 2 }, "only owner alice for carried owner frank");
  holdsNothingElse(rFrank);
  const legacy = refusalOf(c, {}, dev().base.hex, new LockRefusal("refused"), undefined, "frank");
  assert.equal(legacy.code, "lock_station");
  assert.match(String(legacy.error), /update the app/i);
  assert.equal(legacy.left, undefined);
  // Carried unbound member: owner alice comes first before the 15 admins that fit the cap of 16.
  const rHeidi = refuse(c, dev(), "heidi");
  assert.equal(rHeidi.left?.approvers[0], w.alice.app.base.hex, "owner first despite 17 admins appearing earlier");
  assert.equal(rHeidi.left?.approvers.length, 16, "capped at 16");
  assert.equal(rHeidi.left?.apps, false);
  holdsNothingElse(rHeidi);
  // Carried unbound member WITH an app still asks their own carried app alone.
  const rGrace = refuse(c, dev(), "grace");
  assert.deepEqual(rGrace.left, { approvers: [grace.base.hex], apps: true, first: false, v: 2 }, "grace's own carried app alone");
  holdsNothingElse(rGrace);
});

test("a plain member with 17 owners and 1 admin still receives the admin within the 16-device cap while an owner applicant gets owners only", () => {
  const w = world();
  const origBody = w.first.body as { members: Record<string, unknown>[]; devices: Record<string, unknown>[]; [k: string]: unknown };
  const extraOwners = Array.from({ length: 16 }, (_, i) => ({ sub: `owner${i}`, d: dev() }));
  const body = {
    ...origBody,
    members: [
      ...origBody.members,
      ...extraOwners.map((o) => ({ sub: o.sub, email: `${o.sub}@x.com`, role: "owner" })),
      { sub: "frank", email: "frank@x.com", role: "owner" },
      { sub: "heidi", email: "heidi@x.com", role: "member" },
    ],
    devices: [
      ...origBody.devices,
      ...extraOwners.map((o) => ({ id: o.d.base.hex, sub: o.sub, kind: "app", label: o.sub, sign_key: o.d.signer.id })),
    ],
  };
  w.first = signed({ v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis", body }, w.alice.app.signer);
  w.moved = signed({ v: 1, ws: WS, seq: 1, prev: entryHash(w.first), at: 1000, kind: "moved", body: { root: w.alice.genesis } }, w.alice.app.signer);
  handover(w);
  const c = station(w);
  for (const l of [w.alice, w.bob, w.carol]) bring(c, l);
  // Plain member: 15 owners + 1 admin (bob) = 16, so offline owners cannot crowd out admins.
  const rHeidi = refuse(c, dev(), "heidi");
  assert.equal(rHeidi.left?.v, 2);
  assert.equal(rHeidi.left?.approvers.length, 16);
  assert.ok(rHeidi.left?.approvers.includes(w.bob.app.base.hex), "admin bob kept in 16-device cap despite 17 owners");
  assert.ok(rHeidi.left?.approvers.includes(w.alice.app.base.hex), "owner alice included");
  // Carried unbound owner: 16 owners only, never bob.
  const rFrank = refuse(c, dev(), "frank");
  assert.equal(rFrank.left?.approvers.length, 16);
  assert.ok(!rFrank.left?.approvers.includes(w.bob.app.base.hex), "admin excluded for carried owner");
});

test("a station waiting for the root's log tells nobody left out", () => {
  const w = world();
  handover(w);
  const c = station(w);
  bring(c, w.bob);
  assert.equal(c.locked()?.waiting, true, "waiting");
  for (const sub of ["carol", "erin"]) assert.equal(refuse(c, dev(), sub).left, undefined, sub);
});

test("a device the list names is not given approvers", () => {
  const { w, c } = setUp();
  assert.equal(refuse(c, w.carol.app, "carol").left, undefined, "carol's app");
  assert.equal(refuse(c, w.bob.app, "bob").left, undefined, "bob's app");
});

test("no lock moved: nobody told left out", () => {
  const w = world();
  const c = station(w, 0, false);
  assert.equal(refuse(c, dev(), "erin").left, undefined);
});
