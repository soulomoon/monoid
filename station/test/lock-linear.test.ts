// A workspace's lock that did not move, its members bound to their own logs (`person`): each bound member's devices
// are what their log says now (Cloud `linearOf`, rules/src/lock/linear.mbt), so a device taken off the log, or a web
// page approved or taken off there, counts in every workspace that binds them at once, with nothing written on any
// workspace's chain; a member bound to no log keeps what the chain says of them; one whose log is not kept here is let
// in by none of theirs until it comes, and the station asks for it (`needs`). And the lock's `settings`, an owner's.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { type Entry, LockRefusal, endpointBytes, entryHash, recoveryWsTag } from "../../shared/lock.ts";
import { Cloud, personChainsOf, writeState } from "../src/cloud/state.ts";
import { wall } from "../src/ops/fibers.ts";
import { inLock, movedFloor, movedTooOld, stillIn } from "../src/mesh/serve.ts";
import { SETTINGS_FROM_BUILD } from "../../shared/moved-from.ts";
import { bases, key, passkeys, signers } from "./lock-chains.ts";
import { AT, SUB, WS, after, bobLog, bobLogPinned, bobOld, bobPhone, bobRec, bobWeb, carolWeb, evilApp, evilLog, evilWeb, linearChain, successorLog, thiefRec } from "./lock-linear.ts";

const NOW = AT + 3600;
mock.method(wall, "now", () => NOW * 1000);
const station = key(60);
type Base = { hex: string; sign: (b: Buffer) => string };

function stationOf(chain: Entry[], logs: Entry[][] = [], ws = WS): Cloud {
  const data = mkdtempSync(join(tmpdir(), "lock-linear-"));
  writeState(data, {
    origin: "https://app.still.fail", station: station.hex, workspace: ws, workspace_name: "Team", name: "s0", relay_url: "", relay_urls: [],
    grant_keys: { keys: [] }, peers: [{ id: station.hex, name: "s0" }], revocations: [],
  });
  const c = new Cloud(data, false);
  c.takeLock(chain);
  for (const log of logs) give(c, log);
  return c;
}
const give = (c: Cloud, log: Entry[]) => personChainsOf(c).take(entryHash(log[0]!), SUB.bob, log, null, true);
/// bob's laptop (bases[1], signing the chain as signers[1]) taken off his own log, the chain not told.
const revoked = () => bobLog(["phone", "laptop.remove"]);
const webOf = (id: string) => ({ id, sub: SUB.bob, kind: "web", label: "page", exp: AT + 86400 });

let endpoints = 900;
const as = (sub: string, base: Base, ws = WS) => {
  const endpoint = key(endpoints++).hex;
  return { viewer: { sub, email: `${sub}@x`, name: sub, role: "member", workspace: ws, device: endpoint, lockDevice: { base: base.hex, proof: base.sign(endpointBytes(ws, endpoint)) } }, exp: NOW + 86400, iat: NOW, sid: "s" };
};
const lets = (c: Cloud, sub: string, base: Base) => {
  const a = as(sub, base) as never;
  try {
    inLock(c, a, "member", (a as { viewer: { device: string } }).viewer.device);
    return true;
  } catch (e) {
    if (e instanceof LockRefusal) return false;
    throw e;
  }
};
const devices = (c: Cloud) => [...c.locked()!.state!.devices.values()].map((d) => `${d.sub}:${d.kind}:${d.id.slice(0, 6)}`).sort();

test("a bound member's devices are their log's: an app device taken off it is out at once, nothing written on the workspace's chain; a device only the chain names never in", () => {
  const chain = linearChain();
  const c = stationOf(chain, [bobLog(["phone"])]);
  assert.equal(lets(c, SUB.bob, bases[1]!), true, "laptop, on his log");
  assert.equal(lets(c, SUB.bob, bobPhone), true, "phone, on his log alone, never on the chain");
  assert.equal(lets(c, SUB.bob, bobOld), false, "the old device the chain names and his log never did");
  assert.equal(c.vaultLock()?.devices.has(bobOld.hex), false, "nor does it sign the vault's things");
  const laptop = as(SUB.bob, bases[1]!) as never;
  const admitted = inLock(c, laptop, "member", (laptop as { viewer: { device: string } }).viewer.device);
  const word = c.forceWord(null);
  give(c, bobLog(["phone", "laptop.remove"]));
  assert.equal(c.chain()!.state!.head, entryHash(chain.at(-1)!), "the workspace's chain as it was");
  assert.notEqual(c.forceWord(null), word, "told: the state in force changed");
  assert.throws(() => stillIn(c, admitted, "member", (laptop as { viewer: { device: string } }).viewer.device), LockRefusal, "the laptop's connection closes");
  assert.equal(lets(c, SUB.bob, bases[1]!), false);
  assert.equal(lets(c, SUB.bob, bobPhone), true);
});

test("a web page approved on a bound member's log counts in every workspace that binds them, and is out of each as it is taken off or runs out", () => {
  const WS2 = "01HRULESRULESRULESRULESRU2";
  const a = stationOf(linearChain(), [bobLog(["phone"])]);
  const b = stationOf(linearChain(true, [], WS2), [bobLog(["phone"])], WS2);
  const letsIn = (c: Cloud, ws: string) => {
    const v = as(SUB.bob, bobWeb, ws) as never;
    try {
      return inLock(c, v, "member", (v as { viewer: { device: string } }).viewer.device).viewer.lockId === bobWeb.hex;
    } catch (e) {
      if (e instanceof LockRefusal) return false;
      throw e;
    }
  };
  assert.equal(letsIn(a, WS), false);
  assert.equal(letsIn(b, WS2), false);
  for (const c of [a, b]) give(c, bobLog(["phone", "web"]));
  assert.equal(letsIn(a, WS), true, "approved once on his log: in this workspace");
  assert.equal(letsIn(b, WS2), true, "and in the other one, at once");
  for (const c of [a, b]) give(c, bobLog(["phone", "web", "web.remove"]));
  assert.equal(letsIn(a, WS), false, "taken off his log: out of this one");
  assert.equal(letsIn(b, WS2), false, "and out of the other one");
  const later = stationOf(linearChain(), [bobLog(["phone", "web"])]);
  assert.equal(letsIn(later, WS), true);
  mock.method(wall, "now", () => (AT + 31 * 86400) * 1000);
  try {
    assert.equal(letsIn(later, WS), false, "run out by this station's clock");
  } finally {
    mock.method(wall, "now", () => NOW * 1000);
  }
});

test("a member bound to no log keeps what the chain says of them; a chain binding nobody is the chain's state itself", () => {
  const c = stationOf(linearChain(), [bobLog()]);
  assert.equal(lets(c, SUB.carol, bases[2]!), true, "carol's app");
  assert.ok(devices(c).includes(`carol:web:${carolWeb.hex.slice(0, 6)}`), "carol's web page");
  assert.equal(lets(c, SUB.alice, bases[0]!), true, "alice's app");
  const none = stationOf(linearChain(false), []);
  assert.equal(none.locked(), none.chain(), "nobody bound: the kept lock itself");
  assert.equal(none.needs(null).size, 0);
  assert.equal(none.forceWord(null), "");
  assert.equal(lets(none, SUB.bob, bobOld), true, "unbound, the chain's own device");
});

test("a bound member whose log is not kept here: none of theirs let in, the others are, and the station names the log it needs", () => {
  const chain = linearChain();
  const c = stationOf(chain, []);
  const root = entryHash(bobLog()[0]!);
  assert.deepEqual([...c.needs(null)], [root], "bob's log needed");
  assert.equal(lets(c, SUB.bob, bases[1]!), false, "fail closed for bob");
  assert.equal(lets(c, SUB.bob, bobOld), false);
  assert.equal(lets(c, SUB.alice, bases[0]!), true, "alice still in");
  assert.equal(lets(c, SUB.carol, bases[2]!), true, "carol still in");
  give(c, bobLog());
  assert.equal(lets(c, SUB.bob, bases[1]!), true, "in once his log came");
  assert.deepEqual(c.logsOf(null).includes(root), true, "his log given to devices as before a move");
});

test("the lock's settings: an owner's changes its origins, rp_id and the control plane's keys; nobody else's", () => {
  const settings = { origins: ["https://app.monoid.build"], rp_id: "app.monoid.build", cloud_keys: { keys: [{ kid: "m1" }] } };
  const c = stationOf(linearChain(true, [after("settings", settings, signers[0]!)]), [bobLog()]);
  const s = c.locked()!.state!;
  assert.deepEqual(s.origins, settings.origins);
  assert.equal(s.rp_id, settings.rp_id);
  assert.deepEqual(c.grantKeys(), settings.cloud_keys);
  const kept = stationOf(linearChain(true, [after("settings", { origins: ["https://app.monoid.build"], rp_id: "app.monoid.build" }, signers[0]!)]));
  assert.deepEqual(kept.chain()!.state!.cloud_keys, { keys: [] }, "the keys as they were where it says none");
  for (const [what, e] of [["a member's", after("settings", settings, signers[1]!)], ["no origins", after("settings", { origins: [], rp_id: "x" }, signers[0]!)]] as const) {
    const refused = stationOf(linearChain(true, [e]));
    assert.equal(refused.chain()!.state!.seq, 1, `${what}: not taken`);
    assert.deepEqual(refused.chain()!.state!.origins, ["https://app.still.fail"], `${what}: the origins as they were`);
  }
});

test("a device taken off a bound member's log puts no web page of theirs in by signing one on the chain (PoC-1); an app device on their log still does", () => {
  const chain = linearChain(true, [after("device", webOf(evilWeb.hex), signers[1]!)]);
  const c = stationOf(chain, [revoked()]);
  assert.equal(c.chain()!.state!.devices.get(evilWeb.hex)?.kind, "web", "the chain took the entry");
  assert.equal(lets(c, SUB.bob, evilWeb), false, "not let in by it");
  assert.equal(c.locked()!.state!.devices.has(evilWeb.hex), false);
  const live = stationOf(chain, [bobLog(["phone"])]);
  assert.equal(lets(live, SUB.bob, evilWeb), true, "signed by an app device still on his log: in");
});

test("a device taken off a bound member's log does not bind them to another log (PoC-2); one on it, or the new log's recovery, does", () => {
  const evil = evilLog();
  const evilRoot = entryHash(evil[0]!);
  const chain = linearChain(true, [after("person", { sub: SUB.bob, person: evilRoot }, signers[1]!)]);
  const c = stationOf(chain, [revoked(), evil]);
  assert.equal(c.chain()!.state!.persons.get(SUB.bob), evilRoot, "the chain took the rebinding");
  assert.equal(c.locked()!.state!.persons.get(SUB.bob), entryHash(bobLog()[0]!), "bound to his own log still");
  assert.equal(c.needs(null).has(evilRoot), false, "the other log not asked for");
  assert.equal(lets(c, SUB.bob, evilApp), false, "its device not let in");
  assert.equal(lets(c, SUB.bob, bobPhone), true, "his own still in");
  // (his phone, on his log and put in the chain by his laptop before it was taken off, binds him anew: it counts)
  const phone = after("device", { id: bobPhone.hex, sub: SUB.bob, kind: "app", label: "phone", sign_key: bobPhone.id }, signers[1]!);
  const legit = stationOf(linearChain(true, [phone, after("person", { sub: SUB.bob, person: evilRoot }, bobPhone)]), [revoked(), evil]);
  assert.equal(legit.locked()!.state!.persons.get(SUB.bob), evilRoot, "rebound by an app device on his log");
});

test("a rebinding by a taken-off device counts by recovery only where both logs pin the same 24-word key under this workspace's tag", () => {
  const t = recoveryWsTag(SUB.bob, WS);
  const cur = entryHash(bobLog()[0]!);
  const rebound = (log: Entry[], old: Entry[]) => {
    const c = stationOf(linearChain(true, [after("person", { sub: SUB.bob, person: entryHash(log[0]!) }, signers[1]!)]), [old, log]);
    return { bound: c.locked()!.state!.persons.get(SUB.bob), thief: lets(c, SUB.bob, evilApp), phone: lets(c, SUB.bob, bobPhone) };
  };
  const refused = { bound: cur, thief: false, phone: true };
  assert.deepEqual(rebound(successorLog(thiefRec, t, cur), bobLogPinned(bobRec, t)), refused, "a key the thief pinned for their own log alone");
  assert.deepEqual(rebound(successorLog(thiefRec, t, cur), bobLog(["phone", "laptop.remove"])), refused, "his log pinned none: no first pin by the thief's");
  assert.deepEqual(rebound(successorLog(bobRec, t, cur), bobLog(["phone", "laptop.remove"])), refused, "his own key, but his log never pinned it");
  const other = recoveryWsTag(SUB.bob, "01HRULESRULESRULESRULESRU2");
  assert.deepEqual(rebound(successorLog(bobRec, other, cur), bobLogPinned(bobRec, other)), refused, "another workspace's tag");
  const real = successorLog(bobRec, t, cur);
  assert.deepEqual(rebound(real, bobLogPinned(bobRec, t)), { bound: entryHash(real[0]!), thief: true, phone: false }, "both pin his key here: recovered");
});

test("a passkey a taken-off device put in neither puts a web page in nor rebinds its member", () => {
  const pk = passkeys[0]!;
  const putPasskey = after("passkey", { id: "pk-bob", sub: SUB.bob, key: pk.id, label: "key" }, signers[1]!);
  const web = stationOf(linearChain(true, [putPasskey, after("device", webOf(evilWeb.hex), pk)]), [bobLog(["phone"])]);
  assert.equal(web.chain()!.state!.devices.get(evilWeb.hex)?.kind, "web", "the chain took it");
  assert.equal(lets(web, SUB.bob, evilWeb), false, "a passkey's web page: not in");
  const evil = evilLog();
  const rebind = stationOf(linearChain(true, [putPasskey, after("person", { sub: SUB.bob, person: entryHash(evil[0]!) }, pk)]), [bobLog(["phone"]), evil]);
  assert.equal(rebind.locked()!.state!.persons.get(SUB.bob), entryHash(bobLog()[0]!), "a passkey's rebinding: nothing");
});

test("a binding signed by a device since taken off the log stands (retired, not undone); a web page their log took off is out of every workspace, the chain's copy too", () => {
  const c = stationOf(linearChain(), [revoked()]);
  assert.equal(c.locked()!.state!.persons.get(SUB.bob), entryHash(bobLog()[0]!), "still bound");
  assert.equal(lets(c, SUB.bob, bobPhone), true);
  const WS2 = "01HRULESRULESRULESRULESRU2";
  const copied = (ws: string) => linearChain(true, [after("device", webOf(bobWeb.hex), signers[1]!)], ws);
  const a = stationOf(copied(WS), [bobLog(["phone"])]);
  const b = stationOf(copied(WS2), [bobLog(["phone"])], WS2);
  assert.equal(a.locked()!.state!.devices.get(bobWeb.hex)?.kind, "web");
  assert.equal(b.locked()!.state!.devices.get(bobWeb.hex)?.kind, "web");
  for (const x of [a, b]) give(x, bobLog(["phone", "web.remove"]));
  assert.equal(a.locked()!.state!.devices.has(bobWeb.hex), false, "out of one, nothing written on its chain");
  assert.equal(b.locked()!.state!.devices.has(bobWeb.hex), false, "and the other");
});

test("a chain that did not move holding `settings`: a core under SETTINGS_FROM_BUILD is told to update there (426), at it is not; a chain with none tells nobody", () => {
  const settings = { origins: ["https://app.monoid.build"], rp_id: "app.monoid.build" };
  const c = stationOf(linearChain(true, [after("settings", settings, signers[0]!)]), [bobLog()]);
  const plain = stationOf(linearChain(), [bobLog()]);
  const v = as(SUB.alice, bases[0]!).viewer as never;
  assert.equal(movedFloor(c, WS), SETTINGS_FROM_BUILD);
  assert.equal(movedTooOld(c, v, SETTINGS_FROM_BUILD - 1), true, "one under it: told to update");
  assert.equal(movedTooOld(c, v, SETTINGS_FROM_BUILD), false, "it");
  assert.equal(movedFloor(plain, WS), null, "none without one");
  assert.equal(movedTooOld(plain, v, SETTINGS_FROM_BUILD - 1), false);
});

test("linear lock defers forceChanged without listeners and notifies on subsequent updates once a listener attaches", () => {
  const c = stationOf(linearChain(), []);
  const w0 = c.forceWord(null);
  assert.equal(lets(c, SUB.bob, bobPhone), false, "not in before log arrives");
  // Bring bob's log with no listeners attached: state & forceWord still reflect it on read.
  give(c, bobLog(["phone"]));
  assert.equal(lets(c, SUB.bob, bobPhone), true, "in after log arrives without listeners");
  const w1 = c.forceWord(null);
  assert.notEqual(w1, w0, "forceWord reflects new device");
  // Attach a listener: subsequent bound log changes must fire immediately with updated forceWord.
  const seen: string[] = [];
  const off = c.listen(() => seen.push(c.forceWord(null)));
  try {
    give(c, bobLog(["phone", "web"]));
    assert.equal(seen.length, 1, "listener notified on bound log update");
    assert.notEqual(seen[0], w1, "listener saw new forceWord");
    // A second identical-state update (evilLog is not bound for bob) does not re-fire once toldWords matches.
    give(c, evilLog());
    assert.equal(seen.length, 1, "unbound log leaving effective linear state unchanged does not re-notify");
    give(c, bobLog(["phone", "web", "web.remove"]));
    assert.equal(seen.length, 2, "listener notified again when bound web device is removed");
    assert.notEqual(seen[1], seen[0]);
  } finally {
    off();
  }
});
