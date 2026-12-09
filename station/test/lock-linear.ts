// A workspace chain that did not move and binds a member to their own log (`person`), with that log as it changes: what
// rules/src/lock/linear.mbt `resolve_linear_persons` reads (pion/rules/test/parity.test.mjs, station/test/
// lock-linear.test.ts). alice is the owner, bound to no log; bob is bound to his; carol is bound to none.
import { type Entry, PERSON_RECOVERY_PUB_TAG, PERSON_RECOVERY_SUCCEED_TAG, entryHash, personRecoveryPubDigest, personRecoverySucceedDigest } from "../../shared/lock.ts";
import { WS, bases, key, signers } from "./lock-chains.ts";

export { WS };

type Signs = ReturnType<typeof key>;
const signed = (e: Omit<Entry, "sig">, k: Signs): Entry => ({ ...e, sig: k.sigOver(entryHash(e as Entry)) }) as Entry;

/// bob's log's own keys (each signs that log alone), and the base keys of his devices that are on it alone.
export const bobLogKeys = [key(70), key(71)];
export const bobPhone = key(72);
export const bobWeb = key(73);
export const bobOld = key(74);
export const carolWeb = key(75);
export const SUB = { alice: "alice", bob: "bob", carol: "carol" };
export const AT = 1000;

/// bob's log: his laptop (bases[1], signing as signers[1]) at its genesis, then each step `steps` names: `phone` (an app
/// device put on), `web` (a web page approved, 30 days), `web.remove`, `laptop.remove` (the laptop taken off).
export function bobLog(steps: ("phone" | "web" | "web.remove" | "laptop.remove")[] = []): Entry[] {
  const ws = `person:${SUB.bob}`;
  const g = signed({ v: 1, ws, seq: 0, prev: null, at: AT, kind: "genesis", body: { sub: SUB.bob, device: { key: bobLogKeys[0]!.id, id: bases[1]!.hex, label: "laptop", sign_key: signers[1]!.id } } }, bobLogKeys[0]!);
  const out = [g];
  for (const [i, step] of steps.entries()) {
    const last = out[out.length - 1]!;
    const e = { v: 1 as const, ws, seq: last.seq + 1, prev: entryHash(last), at: AT + 60 * (i + 1) };
    const by = step === "laptop.remove" ? bobLogKeys[1]! : bobLogKeys[0]!;
    switch (step) {
      case "phone":
        out.push(signed({ ...e, kind: "device", body: { key: bobLogKeys[1]!.id, id: bobPhone.hex, label: "phone", sign_key: bobPhone.id } }, by));
        break;
      case "web":
        out.push(signed({ ...e, kind: "web", body: { id: bobWeb.hex, label: "browser", exp: e.at + 30 * 86400 } }, by));
        break;
      case "web.remove":
        out.push(signed({ ...e, kind: "web.remove", body: { id: bobWeb.hex } }, by));
        break;
      case "laptop.remove":
        out.push(signed({ ...e, kind: "device.remove", body: { key: bobLogKeys[0]!.id } }, by));
        break;
    }
  }
  return out;
}

/// The workspace's chain (of `ws`): alice's genesis naming the three of them, each one app device and bob an old one
/// besides (`bobOld`, on no log of his), carol a web page; then bob binding himself to his log (`bound`), and `extra`
/// after.
export function linearChain(bound = true, extra: ((last: Entry) => Entry)[] = [], ws = WS): Entry[] {
  const g = signed({
    v: 1, ws, seq: 0, prev: null, at: AT, kind: "genesis", body: {
      owner: SUB.alice, origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
      members: [{ sub: SUB.alice, email: "alice@x", role: "owner" }, { sub: SUB.bob, email: "bob@x", role: "member" }, { sub: SUB.carol, email: "carol@x", role: "member" }],
      devices: [
        { id: bases[0]!.hex, sub: SUB.alice, kind: "app", label: "alice", sign_key: signers[0]!.id },
        { id: bases[1]!.hex, sub: SUB.bob, kind: "app", label: "bob", sign_key: signers[1]!.id },
        { id: bobOld.hex, sub: SUB.bob, kind: "app", label: "bob old", sign_key: bobOld.id },
        { id: bases[2]!.hex, sub: SUB.carol, kind: "app", label: "carol", sign_key: signers[2]!.id },
        { id: carolWeb.hex, sub: SUB.carol, kind: "web", label: "carol web", exp: AT + 30 * 86400 },
      ],
      passkeys: [], stations: [{ key: key(60).hex, name: "s0" }], gateways: [],
    },
  }, signers[0]!);
  const out = [g];
  if (bound) out.push(signed({ v: 1, ws, seq: 1, prev: entryHash(g), at: AT + 10, kind: "person", body: { sub: SUB.bob, person: entryHash(bobLog()[0]!) } }, signers[1]!));
  for (const f of extra) out.push(f(out[out.length - 1]!));
  return out;
}

/// An entry after `last` of kind `kind` with `body`, signed by `by` (an app's key, or a passkey's).
export const after = (kind: string, body: unknown, by: { sigOver: (hash: string) => Entry["sig"] }) => (last: Entry): Entry => {
  const e = { v: 1 as const, ws: last.ws, seq: last.seq + 1, prev: entryHash(last), at: last.at + 10, kind, body };
  return { ...e, sig: by.sigOver(entryHash(e as Entry)) } as Entry;
};

/// Someone's log of bob's name begun elsewhere (a thief's, by a device bob took off): its genesis device `evilApp`.
export const evilKey = key(76);
export const evilApp = key(77);
export function evilLog(): Entry[] {
  return [signed({ v: 1, ws: `person:${SUB.bob}`, seq: 0, prev: null, at: AT, kind: "genesis", body: { sub: SUB.bob, device: { key: evilKey.id, id: evilApp.hex, label: "evil", sign_key: evilApp.id } } }, evilKey)];
}
export const evilWeb = key(78);

/// 24-word recovery keys: bob's own, and one a thief made for a log of their own.
export const bobRec = key(79);
export const thiefRec = key(80);
const tagged = (k: Signs, tag: string, digest: string) => k.sign(Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]));

/// bob's log with his laptop taken off (as `revoked`), then his phone pinning `rec` under tag `t` (`recovery_pub`).
export function bobLogPinned(rec: Signs, t: string): Entry[] {
  const out = bobLog(["phone", "laptop.remove"]);
  const root = entryHash(out[0]!);
  const last = out[out.length - 1]!;
  out.push(signed({
    v: 1, ws: last.ws, seq: last.seq + 1, prev: entryHash(last), at: last.at + 60, kind: "device",
    body: { key: bobLogKeys[1]!.id, id: bobPhone.hex, label: "phone", sign_key: bobPhone.id, recovery_pub: { t, pub: rec.id, sig: tagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(SUB.bob, t, root, rec.id)) } },
  }, bobLogKeys[1]!));
  return out;
}

/// The thief's log (`evilLog`) pinning `rec` under tag `t` and saying by it that it succeeds the log `cur`.
export function successorLog(rec: Signs, t: string, cur: string): Entry[] {
  const g = evilLog()[0]!;
  const root = entryHash(g);
  return [g, signed({
    v: 1, ws: g.ws, seq: 1, prev: root, at: g.at + 60, kind: "device",
    body: {
      key: evilKey.id, id: evilApp.hex, label: "evil", sign_key: evilApp.id,
      recovery_pub: { t, pub: rec.id, sig: tagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(SUB.bob, t, root, rec.id)) },
      recovery_succeeds: { t, roots: [{ root: cur, sig: tagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(SUB.bob, t, cur, root)) }] },
    },
  }, evilKey)];
}
