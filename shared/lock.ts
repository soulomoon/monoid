// The workspace's lock: a hash-chained record of who belongs, each entry signed by a device or
// passkey the record itself names. Once a station pins it, the control plane only stores and carries it: who may
// connect, with what role, which stations are peers, which gateways and grant keys count, all come from here. Pure:
// what is kept and when it is told is cloud/state.ts's.
import { createHash, createPublicKey, verify } from "node:crypto";
import * as form from "./lock-form.ts";
import {
  MLDSA87_ALG,
  MLDSA87_KEY_PREFIX,
  MLDSA87_SPKI_PREFIX_HEX,
  SIGN_KEY_ID_MAX_LEN,
  parseMlDsa87KeyId,
  parseMlDsa87Sig,
} from "./pq-sig.ts";
import * as rules from "./rules-runtime.ts";

const MLDSA87_SPKI_PREFIX = Buffer.from(MLDSA87_SPKI_PREFIX_HEX, "hex");

export type Sig =
  | { key: string; alg: "Ed25519" | "ES256" | "ML-DSA-87"; sig: string }
  | { key: string; alg: "webauthn"; authenticator_data: string; client_data: string; sig: string };

export type Entry = { v: 1; ws: string; seq: number; prev: string | null; at: number; kind: string; body: any; sig: Sig };

export type Role = "owner" | "admin" | "member" | "viewer";
export type Member = { sub: string; email: string; role: Role };
/// A device: its base iroh key (`id`), whose person, the client it is, the key it signs with (an app's only), the
/// endpoint ids an older client connects with (it proves none), until when (a web page's).
/// `by`: whose signature put it in the lock (the genesis's devices the owner's). `own`: the person's own, which alone
/// signs anything ( 本人的设备): named in the genesis, put in by an own device or passkey of the
/// same person, or put in by an owner or admin while the person had never had an own one that signs (their first,
/// approved face to face). An admin may put a device or passkey in under anyone's name: that one connects, but its
/// signature counts for nothing, in the lock or the vault, so it can neither act as the person nor be given their keys.
export type Device = { id: string; sub: string; kind: "app" | "web"; label: string; sign_key?: string; endpoints?: string[]; exp?: number; by?: string; own: boolean };
export type Passkey = { id: string; sub: string; key: string; label: string; own: boolean };
export type Station = { key: string; name: string };

export type ExtraDevice = { device: Device; signKeys: string[] };

export type LockState = {
  ws: string;
  seq: number;
  /// The last entry's hash.
  head: string;
  /// Genesis's hash: which lock this is.
  genesis: string;
  /// The pages passkeys sign on (WebAuthn `origin`) and their relying party id.
  origins: string[];
  rp_id: string;
  /// The control plane's credential keys (a JWKS) that count.
  cloud_keys: any;
  members: Map<string, Member>;
  devices: Map<string, Device>;
  /// The signing keys each device id has had in the lock, in order: a device back in the lock under a new one (an app
  /// installed anew) signed its box certificate with the old one, which a vault's keys may still carry (vault/crypto.ts
  /// `certOk` `ever`).
  signKeys: Map<string, string[]>;
  /// Additional per-member `(Device, signKeys)` entries when distinct members claim the same device `id` (from
  /// independent personal logs in `state4` or non-safe-mode `personalVaultLock`), kept separate so no member can
  /// overwrite or mix signing keys with another member's slot.
  extraDevices?: ExtraDevice[];
  passkeys: Map<string, Passkey>;
  /// The members who have had an own device that signs, or an own passkey, since they were last made members: an owner
  /// or admin puts in only the first of a person's, which is then their own; any later one the person puts in.
  signed: Set<string>;
  stations: Map<string, Station>;
  gateways: Set<string>;
  /// The person's own lock each member bound themselves to (`person` entries): its genesis's hash.
  persons: Map<string, string>;
  disabled: boolean;
  /// Where the chain went (`moved {root}`, its owner's): the genesis hash of the person log the workspace is said in
  /// from then on (state4). Absent: it did not.
  moved?: string;
};

export const ROLES: Role[] = ["viewer", "member", "admin", "owner"];
export const rank = (role: string) => ROLES.indexOf(role as Role);
/// The lower of two roles: the control plane may take rights away, never give them (an unknown role is the lowest).
export const lowerRole = (a: string, b: string): Role => ROLES[Math.max(0, Math.min(rank(a), rank(b)))]!;

/// How long a device added from a web page lasts at most (30 days, a day's slack for clocks).
export const WEB_DEVICE_SECS = 31 * 86400;

const HEX32 = /^[0-9a-f]{64}$/;
const isId = (v: unknown): v is string => typeof v === "string" && HEX32.test(v);

/// JSON with object keys sorted, no space: what is hashed. Only integers, strings, booleans, null, arrays, objects.
export function canonical(v: unknown): string {
  return form.canonical(v);
}

const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

/// An entry's hash (hex): of everything but its signature.
export function entryHash(e: Entry): string {
  return sha256(form.entryText(e)).toString("hex");
}

/// What a device or app key signs for an entry: a tag, then the hash's bytes. (A passkey signs the hash as its
/// WebAuthn challenge.)
export const signedBytes = (hash: string) => Buffer.concat([Buffer.from("stillfail-lock/1 sig\0"), Buffer.from(hash, "hex")]);

/// What a device's base key signs to say an endpoint is its own, in a workspace (and what it shows the cloud when it
/// asks for a credential for that endpoint).
export const endpointBytes = (ws: string, endpoint: string) => Buffer.from(`stillfail-lock-endpoint/1\0${ws}\0${endpoint}`);

/// Keys already made, by id: a chain's few keys check every entry they signed (a lock folded again, each device's
/// hello), and making node's key object from its JWK costs more than the check itself. Bounded: cleared when full.
const made = new Map<string, ReturnType<typeof makePublicKey>>();
const madeMlDsa87Key = new Map<string, ReturnType<typeof createPublicKey>>();
const MADE_MAX = 1024;

/// A signing key's public half by its id: `ed25519:<hex>`, `p256:<base64url of the uncompressed point>`,
/// or `ml-dsa-87:<3456-char base64url of the 2592-byte raw FIPS 204 public key>`.
export function publicKey(id: string) {
  const known = made.get(id);
  if (known !== undefined) return known;
  const key = makePublicKey(id);
  if (made.size >= MADE_MAX) made.clear();
  made.set(id, key);
  return key;
}

function makePublicKey(id: string) {
  if (id.startsWith("ed25519:") && isId(id.slice(8))) {
    return { alg: "Ed25519" as const, key: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(id.slice(8), "hex").toString("base64url") }, format: "jwk" }) };
  }
  if (id.startsWith("p256:")) {
    const point = Buffer.from(id.slice(5), "base64url");
    if (point.length !== 65 || point[0] !== 4) throw new Error("not a P-256 key");
    return { alg: "ES256" as const, key: createPublicKey({ key: { kty: "EC", crv: "P-256", x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") }, format: "jwk" }) };
  }
  if (id.startsWith(MLDSA87_KEY_PREFIX)) {
    const raw = parseMlDsa87KeyId(id);
    if (!raw) throw new Error("not an ML-DSA-87 key");
    return { alg: MLDSA87_ALG, raw };
  }
  throw new Error("unknown key kind");
}

export const validKeyId = (id: unknown): id is string => {
  if (typeof id !== "string") return false;
  const maxLen = id.startsWith(MLDSA87_KEY_PREFIX) ? SIGN_KEY_ID_MAX_LEN : 200;
  if (id.length > maxLen) return false;
  try {
    publicKey(id);
    return true;
  } catch {
    return false;
  }
};

/// The station's own check of a signature, where it has one (native/mesh `verify`: libcrux, HACL*'s Ed25519 and P-256
/// proved in F*, as a native app's shell checks them), set as the station starts (services.ts); none (cloud, a test, a
/// mesh addon from before): node's.
export type Verify = (alg: "Ed25519" | "ES256" | "ES256-der", key: Buffer, signature: Buffer, message: Buffer) => boolean;
let native: Verify | null = null;
export function verifyWith(v: Verify | null): void {
  native = v;
}

/// Optional FIPS 204 ML-DSA-87 verifier override for runtimes whose `node:crypto` does not implement ML-DSA-87 SPKI
/// (e.g. Cloudflare workerd via `@noble/post-quantum`). When unset, Node 24 OpenSSL 3.5 `node:crypto` is used.
export type MlDsa87Verify = (publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array) => boolean;
let mldsa87Native: MlDsa87Verify | null = null;
export function verifyMlDsa87With(v: MlDsa87Verify | null): void {
  mldsa87Native = v;
}

/// Whether `signature` is the key `id`'s over `message` (`der`: a P-256 one DER-encoded, as WebAuthn gives it).
export function signatureOk(id: string, signature: Buffer, message: Buffer, der = false): boolean {
  const parsed = publicKey(id);
  if (parsed.alg === MLDSA87_ALG) {
    if (der) return false;
    if (mldsa87Native !== null) return mldsa87Native(parsed.raw, signature, message);
    let key = madeMlDsa87Key.get(id);
    if (key === undefined) {
      key = createPublicKey({ key: Buffer.concat([MLDSA87_SPKI_PREFIX, parsed.raw]), format: "der", type: "spki" });
      if (madeMlDsa87Key.size >= MADE_MAX) madeMlDsa87Key.clear();
      madeMlDsa87Key.set(id, key);
    }
    return verify(null, message, key, signature);
  }
  const { alg, key } = parsed;
  if (native !== null) return native(alg === "Ed25519" ? "Ed25519" : der ? "ES256-der" : "ES256", Buffer.from(alg === "Ed25519" ? id.slice(8) : id.slice(5), alg === "Ed25519" ? "hex" : "base64url"), signature, message);
  if (alg === "Ed25519") return verify(null, message, key, signature);
  return verify("sha256", message, { key, dsaEncoding: der ? "der" : "ieee-p1363" }, signature);
}

/// Whether `sig` is the key's over the entry `hash`; a passkey's also on one of `origins` for `rp_id`.
export function sigValid(sig: Sig, hash: string, origins: string[], rp_id: string, passkey: boolean): boolean {
  try {
    const { alg } = publicKey(sig.key);
    if (sig.alg === "webauthn") {
      if (!passkey || alg !== "ES256") return false;
      const client = Buffer.from(sig.client_data, "base64url");
      const data = JSON.parse(client.toString("utf8"));
      if (data?.type !== "webauthn.get" || data?.challenge !== Buffer.from(hash, "hex").toString("base64url") || !origins.includes(data?.origin)) return false;
      const auth = Buffer.from(sig.authenticator_data, "base64url");
      // rpIdHash, then flags: user present.
      if (auth.length < 37 || !auth.subarray(0, 32).equals(sha256(rp_id)) || (auth[32]! & 1) === 0) return false;
      return signatureOk(sig.key, Buffer.from(sig.sig, "base64url"), Buffer.concat([auth, sha256(client)]), true);
    }
    if (sig.alg !== alg || passkey) return false;
    if (alg === MLDSA87_ALG) {
      const rawSig = parseMlDsa87Sig(sig.sig);
      return rawSig !== null && signatureOk(sig.key, Buffer.from(rawSig), signedBytes(hash));
    }
    return signatureOk(sig.key, Buffer.from(sig.sig, alg === "Ed25519" ? "hex" : "base64url"), signedBytes(hash));
  } catch {
    return false;
  }
}

/// Whether a device's base key says `endpoint` is its own in workspace `ws`.
export function endpointProof(ws: string, base: string, endpoint: string, proof: string): boolean {
  try {
    return isId(base) && signatureOk(`ed25519:${base}`, Buffer.from(proof, "hex"), endpointBytes(ws, endpoint));
  } catch {
    return false;
  }
}

// The rules themselves (who may sign what, what each entry does) come from pion/rules. What they
// hold for each state is theirs, given back to them for the next entry; the state here is a copy to read.
/// Whether `sig` (hex) is `key`'s over `tag`, a NUL and the 32 bytes of `digest` (hex): a form a device's signer signs
/// under a tag of its own (a moved workspace's `bind`, pion/rules/packages/lock/src/roster.pion `bind_tag`).
export function taggedSigValid(key: string, sig: string, tag: string, digest: string): boolean {
  try {
    return /^[0-9a-f]{64}$/.test(digest) && /^ed25519:[0-9a-f]{64}$/.test(key) && signatureOk(key, Buffer.from(sig, "hex"), Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]));
  } catch {
    return false;
  }
}

const crypto = { sha256Hex: (s: string) => sha256(s).toString("hex"), sigValid, validKeyId, endpointProof, taggedSigValid };
const held = new WeakMap<LockState, unknown>();
// A lock state is a snapshot: apply makes a new one. These groups are made as its maps are copied, not at a lookup.
const people = new WeakMap<LockState, { emails: Map<string, Member[]>; devices: Map<string, string[]> }>();

type Pairs<T> = [string, T][];
type Told = Omit<LockState, "members" | "devices" | "signKeys" | "passkeys" | "signed" | "stations" | "gateways" | "persons"> & {
  members: Pairs<Member>; devices: Pairs<Device>; signKeys: Pairs<string[]>; extraDevices?: ExtraDevice[]; passkeys: Pairs<Passkey>; signed: string[]; stations: Pairs<Station>; gateways: string[]; persons: Pairs<string>;
};

/// A rule explicitly rejected an entry. A runtime failure says nothing about its validity.
export class LockRuleError extends Error {}

/// Only for a state owned by a synchronous fold. Stations keep their states for later queries.
export function releaseLock(state: LockState): void {
  const handle = held.get(state);
  if (handle === undefined) return;
  held.delete(state);
  rules.releaseLockHandle(handle);
}

function taken(out: { state: Told; rules: unknown } | { error: string }): LockState {
  if ("error" in out) throw new LockRuleError(out.error);
  try {
    return snapshot(out.state, out.rules);
  } catch (error) {
    rules.releaseLockHandle(out.rules);
    throw error;
  }
}

function snapshot(t: Told, handle: unknown): LockState {
  const members = new Map<string, Member>(), devices = new Map<string, Device>();
  const emails = new Map<string, Member[]>(), byPerson = new Map<string, string[]>();
  for (const [sub, member] of t.members) {
    members.set(sub, member);
    const email = member.email.toLowerCase();
    const group = emails.get(email) ?? [];
    group.push(member);
    emails.set(email, group);
  }
  for (const [id, device] of t.devices) {
    devices.set(id, device);
    const group = byPerson.get(device.sub) ?? [];
    group.push(id);
    byPerson.set(device.sub, group);
  }
  const extraDevices = Array.isArray(t.extraDevices) && t.extraDevices.length > 0 ? t.extraDevices : undefined;
  if (extraDevices !== undefined) {
    for (const row of extraDevices) {
      const group = byPerson.get(row.device.sub) ?? [];
      if (!group.includes(row.device.id)) group.push(row.device.id);
      byPerson.set(row.device.sub, group);
    }
  }
  const s: LockState = {
    ...t, members, devices, signKeys: new Map(t.signKeys),
    ...(extraDevices !== undefined ? { extraDevices } : {}),
    passkeys: new Map(t.passkeys),
    signed: new Set(t.signed), stations: new Map(t.stations), gateways: new Set(t.gateways), persons: new Map(t.persons),
  };
  held.set(s, handle);
  people.set(s, { emails, devices: byPerson });
  return s;
}

/// Every `(device, signKeys)` entry in `s` across `s.devices` and `s.extraDevices`.
export function allDeviceEntries(s: LockState): ExtraDevice[] {
  const out: ExtraDevice[] = [];
  for (const [id, device] of s.devices) {
    out.push({ device, signKeys: s.signKeys.get(id) ?? [] });
  }
  if (s.extraDevices !== undefined) {
    for (const row of s.extraDevices) out.push(row);
  }
  return out;
}

/// Every `(device, signKeys)` entry in `s` matching `id` across `s.devices` and `s.extraDevices`.
export function deviceEntriesFor(s: LockState, id: string): ExtraDevice[] {
  const out: ExtraDevice[] = [];
  const primary = s.devices.get(id);
  if (primary !== undefined) out.push({ device: primary, signKeys: s.signKeys.get(id) ?? [] });
  if (s.extraDevices !== undefined) {
    for (const row of s.extraDevices) {
      if (row.device.id === id) out.push(row);
    }
  }
  return out;
}

/// The first member with this lower-case email, in the lock's existing order.
export function memberWithEmail(s: LockState, email: string): Member | null {
  const index = people.get(s);
  if (index) return index.emails.get(email)?.[0] ?? null;
  // A caller may construct a lock view itself, rather than taking a rules snapshot.
  for (const member of s.members.values()) if (member.email.toLowerCase() === email) return member;
  return null;
}

/// Every member with this lower-case email, in the lock's existing order.
export function membersWithEmail(s: LockState, email: string): readonly Member[] {
  const index = people.get(s);
  if (index) return index.emails.get(email) ?? [];
  return [...s.members.values()].filter((member) => member.email.toLowerCase() === email);
}

/// Device ids of a person in this lock snapshot.
export function devicesFor(s: LockState, sub: string): readonly string[] {
  const index = people.get(s);
  if (index) return index.devices.get(sub) ?? [];
  const ids: string[] = [];
  for (const [id, device] of s.devices) if (device.sub === sub) ids.push(id);
  if (s.extraDevices !== undefined) {
    for (const row of s.extraDevices) {
      if (row.device.sub === sub && !ids.includes(row.device.id)) ids.push(row.device.id);
    }
  }
  return ids;
}

function rulesOf(s: LockState): unknown {
  const r = held.get(s);
  if (r === undefined) throw new Error("not a lock state the rules made");
  return r;
}

/// Who signed: the member whose app device or passkey holds the key, with their role now, and whether it is their own
/// (an own one first: a key put in again under another device, someone else's, does not take its signatures away).
export function signer(s: LockState, sig: Pick<Sig, "key">, now: number | null): { sub: string; role: Role; passkey: boolean; own: boolean } | null {
  return rules.signer_js(rulesOf(s), String(sig.key), now);
}

/// The lock its first entry starts. Throws why it is not one.
export function genesis(e: Entry): LockState {
  return taken(rules.genesis_js(e, crypto));
}

/// The lock with one more entry; throws why the entry does not follow. `now`: the station's time (unix seconds), for
/// signing devices that ran out; null for entries taken before (kept in lock.json).
export function apply(prev: LockState, e: Entry, now: number | null): LockState {
  return taken(rules.apply_js(rulesOf(prev), e, now, crypto));
}

/// A whole chain, from its genesis. Throws at the first entry that does not follow.
export function fold(entries: Entry[], now: number | null): LockState {
  return taken(rules.fold_held_js(entries, now, crypto));
}

/// The device a connection is, by the base key's proof for its endpoint or (an older client) the endpoint itself, and
/// that device's member's role in the lock. Throws why it may not connect.
export function admit(s: LockState, who: { sub: string; endpoint: string; base?: string; proof?: string }, now: number): { device: Device; role: Role } {
  // A vault's lock made of its members' own locks (cloud/vault-lock.ts: no chain, no rules' state): only a person's own
  // app device, proving its key for this workspace.
  if (s.genesis === "") {
    let targetId: string;
    if (who.base !== undefined) {
      if (who.proof === undefined || !endpointProof(s.ws, who.base, who.endpoint, who.proof)) throw new LockRefusal("invalid lock device proof");
      targetId = who.base;
    } else targetId = who.endpoint;
    const d = deviceEntriesFor(s, targetId).find((e) => e.device.kind === "app" && e.device.sub === who.sub)?.device;
    if (d === undefined) throw new LockRefusal("this device is not on your personal lock");
    return { device: d, role: s.members.get(who.sub)?.role ?? "member" };
  }
  const out = rules.admit_one_js(rulesOf(s), who, now, crypto);
  if ("refusal" in out) throw new LockRefusal(out.refusal);
  const matched = deviceEntriesFor(s, out.device).find((e) => e.device.sub === who.sub)?.device ?? s.devices.get(out.device)!;
  return { device: matched, role: out.role };
}

/// A person's own lock as its chain says it (pion/rules/packages/lock/src/person.pion).
export type PersonDevice = { key: string; id: string; label: string; sign_key?: string; sign_keys?: string[] };
export type PersonSucceed = { root: string; at: number };
export type Person = {
  sub: string;
  genesis: string;
  head: string;
  seq: number;
  devices: PersonDevice[];
  genesis_recovery_pub?: string;
  recovery_pubs?: Record<string, string>;
  recovery_succeeds?: Record<string, PersonSucceed[]>;
  retired?: boolean;
  successor?: string;
  retired_by?: "device" | "recovery";
};

export const PERSON_RECOVERY_PUB_TAG = "stillfail-person-recovery-pub/1";
export const PERSON_RECOVERY_GENESIS_TAG = "stillfail-person-recovery-genesis/1";
export const PERSON_RECOVERY_SUCCEED_TAG = "stillfail-person-succeed/1";

/// Per-workspace recovery tag (`t`, 64-hex) stored on `person:<sub>` (omits literal workspace ID; Cloud still knows `(sub, ws)` membership).
export function recoveryWsTag(sub: string, ws: string): string {
  return createHash("sha256").update(`stillfail-person-recovery-ws/1:${sub}:${ws}`).digest("hex");
}

export function personRecoveryGenesisDigest(sub: string, device: string, pub: string): string {
  return createHash("sha256").update(canonical({ v: 1, sub, device, pub })).digest("hex");
}

export function personRecoveryPubDigest(sub: string, t: string, genesis: string, pub: string): string {
  return createHash("sha256").update(canonical({ v: 1, sub, t, genesis, pub })).digest("hex");
}

export function personRecoverySucceedDigest(sub: string, t: string, root: string, genesis: string): string {
  return createHash("sha256").update(canonical({ v: 1, sub, t, root, genesis })).digest("hex");
}

/// What a person's chain says, each entry checked. Throws why it does not hold.
export function personFold(entries: unknown[], sub: string): Person {
  const out = rules.person_fold_js(entries, sub, crypto);
  if ("error" in out) throw new Error(out.error);
  return out;
}

/// Current active device log keys authorized by a personal lock chain: empty when retired or invalid.
export function activePersonKeys(entries: unknown[] | null | undefined, sub: string): Set<string> {
  if (!Array.isArray(entries) || entries.length === 0) return new Set();
  try {
    const p = personFold(entries, sub);
    if (p.retired) return new Set();
    return new Set(p.devices.map((d) => d.key));
  } catch {
    return new Set();
  }
}

/// Why an entry given is off a log's active chain, as the rules say it (pion/rules/packages/lock/src/chain.pion `Off`; `at` its place
/// among those given): refused by the log's rules after its parent (`refusal` why); no parent among those that follow;
/// beaten at its parent by the child chosen (`winner` its hash, by `step`); below a child not chosen (`under` its hash);
/// the same entry again with another signature.
export type Off = {
  at: number;
  why: "refused" | "no parent" | "beaten" | "below" | "again";
  refusal?: string;
  winner?: string;
  step?: "weight" | "removal" | "tie" | "hash";
  under?: string;
};
/// A log's active chain among entries given in any order, branching: their places on it from the genesis, its hashes,
/// and why each other one is off it.
export type Chain = { at: number[]; hashes: string[]; off: Off[] };

function chainOf(out: any): Chain {
  if ("error" in out) throw new Error(out.error);
  return { at: out.at, hashes: out.hashes, off: out.off };
}

/// The workspace lock's active chain among `entries` from its genesis of hash `root`, by the fork choice with votes by
/// role (pion/rules/packages/lock/src/chain.pion `lock_chain`), entries taken before (`now` null, as lock.json's are folded). Throws
/// why there is none.
export function lockChain(entries: Entry[], root: string): Chain {
  return chainOf(rules.lock_chain_js(entries, root, "roles", null, crypto));
}

/// A person log's active chain among `entries` from its genesis of hash `root` (pion/rules/packages/lock/src/chain.pion
/// `person_chain`), by the same rules as `personFold`. Throws why there is none.
export function personChain(entries: unknown[], root: string): Chain {
  return chainOf(rules.person_chain_js(entries, root, crypto));
}

/// The device a connection is by a person's own lock (`entries`, the chain it brought), and that member's role in the
/// workspace's lock. Throws a LockRefusal why it may not connect.
export function admitPerson(s: LockState, who: { sub: string; endpoint: string; base?: string; proof?: string }, entries: unknown[]): { device: string; role: Role; person: Person } {
  const out = rules.admit_person_js(rulesOf(s), who, entries, crypto);
  if ("refusal" in out) throw new LockRefusal(out.refusal);
  return out;
}

/// A workspace said in its people's own logs (pion/rules/packages/lock/src/state4.pion), once its chain moved there: `on` (the root's
/// newest of `open` and `off` in force is an `open`), `off`, `not on` (neither in force here yet), `no root` (the root's
/// log not among those given); `state` in the shape of a folded chain's, so that `admit` and `admitPerson` take it.
/// `genesis`, `head` and `seq` are the root log's: no place in a workspace chain. `chains`: each person log's active
/// chain, genesis first; `bodies`: the statements' bodies kept; `now`: this station's clock (web devices).
export function state4(ws: string, root: string, chains: unknown[][], bodies: unknown[], now: number): { on: "on" | "off" | "not on" | "no root"; state: LockState } {
  const out = rules.state4_js(ws, root, chains, bodies, now, crypto);
  return { on: out.on, state: taken(out) };
}

/// `state4` of a workspace whose chain moved (`chain`, its active chain, the `moved` last), rooted in the log its `moved`
/// names, with what the chain as it moved still says of those it named (pion/rules/packages/lock/src/state4.pion `state4_moved`, the
/// model's D6, 2026-11-14): its settings where the root's log says neither `open` nor `off`, its members until a
/// removal names the `moved` entry's hash, their devices their logs have not said (each `by` "chain"). A chain that
/// does not fold or did not move: `no root`. A member it bound to no log is bound by their own `bind`
/// (pion/rules/packages/lock/src/roster.pion `binds_of`).
/// `rootIn`: whether the root's person is bound by `~root` (pion/rules/packages/lock/src/state4.pion `root_in`).
export function state4Moved(ws: string, chain: Entry[], chains: unknown[][], bodies: unknown[], now: number): { on: "on" | "off" | "not on" | "no root"; state: LockState; rootIn: boolean } {
  let out: any;
  try {
    out = rules.state4_carried_js(ws, carriedOf(chain), chains, bodies, now, crypto);
  } catch (err) {
    if (!isExpiredHandleError(err)) throw err;
    carriedKept.delete(chain);
    out = rules.state4_carried_js(ws, carriedOf(chain), chains, bodies, now, crypto);
  }
  return { on: out.on, state: taken(out), rootIn: out.root_in === true };
}

/// A chain that did not move (`s`, its fold) read with its members' own logs (pion/rules/packages/lock/src/linear.pion
/// `resolve_linear_persons`): each member bound by a `person` entry has the app devices their log (`chains`, each log's
/// active chain, genesis first) says, the chain's copies of them dropped, and the web pages it approves at `now` (this
/// keeper's clock, unix seconds) beside the chain's own web pages of theirs, which stay by their entries; one whose log
/// is not given has no app device and its genesis hash is in `needs`. `entries`: the chain `s` is the fold of, walked
/// again for who signed each binding and web page (a device their log no longer has changes nothing of theirs). `from`/`until`: the span (unix seconds) it stands for by the
/// clock alone. `s` itself where it binds nobody (or is turned off or moved).
export function linearState(s: LockState, entries: Entry[], chains: unknown[][], now: number): { state: LockState; needs: string[]; from: number; until: number } {
  if (s.disabled || s.moved !== undefined || s.persons.size === 0) return { state: s, needs: [], from: -Infinity, until: Infinity };
  const out = rules.linear_js(rulesOf(s), entries, chains, now, crypto);
  return { state: taken(out), needs: out.needs, from: out.from ?? -Infinity, until: out.until ?? Infinity };
}

/// `roster4` of a workspace whose chain moved, as `state4Moved` reads it: and `carried_keys`, the keys of the app
/// devices the chain as it moved still says, each `{key, sub}`.
export function roster4Moved(ws: string, chain: Entry[], chains: unknown[][], bodies: unknown[], without: string[] = []): ReturnType<typeof roster4> & { carried_keys: { key: string; sub: string }[] } {
  let out: any;
  try {
    out = rules.roster_carried_js(ws, carriedOf(chain), chains, bodies, without, crypto);
  } catch (err) {
    if (!isExpiredHandleError(err)) throw err;
    carriedKept.delete(chain);
    out = rules.roster_carried_js(ws, carriedOf(chain), chains, bodies, without, crypto);
  }
  if ("error" in out) throw new Error(out.error);
  return out;
}

function isExpiredHandleError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("Invalid or expired Pion rules handle");
}

/// `chain` read as it moved, once (rules `carried_js`): kept by its array while that is the same chain, its length and
/// last entry as they were (the kept lock's `entries`, replaced whole as the lock changes; an array pushed onto in
/// place is read again), since nothing follows a `moved` and the reading of 1000 members was four fifths of making
/// the state again at every log or body that came (2026-11-15). Another array is read anew: the same, only slower.
const carriedKept = new WeakMap<readonly Entry[], { length: number; last: Entry | undefined; handle: unknown }>();
function carriedOf(chain: readonly Entry[]): unknown {
  const was = carriedKept.get(chain);
  if (was !== undefined && was.length === chain.length && was.last === chain[chain.length - 1]) return was.handle;
  const handle: unknown = rules.carried_js(chain, crypto);
  carriedKept.set(chain, { length: chain.length, last: chain[chain.length - 1], handle });
  return handle;
}

/// Workspace `ws`'s list as the rules work it out of the same (pion/rules/packages/lock/src/roster.pion): what is in force (`in_force`,
/// each `{entry, body}` hash), the entries of its tag whose body is not kept (`lacking`), and the rest `roster_js` says.
/// `without`: bodies' hashes whose statements are left out of those in force once that is decided (whom a removal took
/// out: the list as it would be without it).
export function roster4(ws: string, root: string, chains: unknown[][], bodies: unknown[], without: string[] = []): { rooted: boolean; in_force: { entry: string; body: string }[]; lacking: string[]; members: { sub: string; lock: string; keys: string[] | null }[]; stations: string[] } {
  const out = rules.roster_js(ws, root, chains, bodies, without, crypto);
  if ("error" in out) throw new Error(out.error);
  return out;
}

/// Workspace `ws`'s tag in the person log of genesis hash `genesis` (what its commitments there carry as `t`).
export const wsTag = (ws: string, genesis: string): string => rules.ws_tag_js(ws, genesis, crypto);

/// A statement's body's hash (what its commitment carries as `h`); null where it has none.
export function bodyHash(body: unknown): string | null {
  const h: string = rules.body_hash_js(body, crypto);
  return h.startsWith("!") ? null : h;
}

/// Why a keeper of workspace `ws` does not take `body`, or null: `commits` every `ws` entry it keeps that commits to the
/// body's hash, each with its log from the genesis to that entry (pion/rules/packages/lock/src/body.pion `body_refusal`).
export function bodyRefusal(ws: string, body: unknown, commits: { genesis: string; chain: Entry[] }[]): string | null {
  return rules.body_refusal_js(ws, body, commits, crypto);
}

/// What changes whenever what a state says may have: a folded chain's head, or the word a state in force was made
/// with (`stateWord`), whose root log's head does not move with the bodies or the other logs.
const words = new WeakMap<LockState, string>();
export const stateWord = (s: LockState): string => words.get(s) ?? s.head;
export const sayWord = (s: LockState, word: string): void => void words.set(s, word);

/// A refusal by the lock (the client asks to be confirmed), not a bad credential.
export class LockRefusal extends Error {
  readonly code = "lock_unconfirmed";
}

/// A short code for a device, both sides work it out from its base key: what a person compares before confirming it.
export function shortCode(base: string): string {
  return form.shortCodeOf(sha256(form.codeText(base)));
}

/// An entry as it may have come over the wire: its shape checked (not its signature).
export function asEntry(v: any): Entry | null {
  if (v === null || typeof v !== "object" || v.v !== 1 || typeof v.ws !== "string" || !Number.isSafeInteger(v.seq) || v.seq < 0) return null;
  if (!(v.prev === null || (typeof v.prev === "string" && HEX32.test(v.prev))) || !Number.isSafeInteger(v.at) || typeof v.kind !== "string") return null;
  const s = v.sig;
  if (s === null || typeof s !== "object" || typeof s.key !== "string" || typeof s.sig !== "string") return null;
  if (s.alg === "webauthn" ? typeof s.authenticator_data !== "string" || typeof s.client_data !== "string" : s.alg !== "Ed25519" && s.alg !== "ES256" && s.alg !== MLDSA87_ALG) return null;
  try {
    canonical(v.body ?? null);
  } catch {
    return null;
  }
  return v as Entry;
}

const HEX64_RESET = /^[0-9a-f]{64}$/;
const HEX128_RESET = /^[0-9a-f]{128}$/;

/// Signed proof emitted by a station when `stillfail lock reset` removes its pinned lock file for `(ws, genesis)`.
export type LockResetReceipt = {
  ws: string;
  station: string;
  genesis: string;
  at: number;
  sig: string;
};

/// Canonical Ed25519 signing payload for a station lock-reset receipt.
export function lockResetMessage(ws: string, station: string, genesis: string, at: number): string {
  return `stillfail-lock-reset-v1:${ws}:${station}:${genesis}:${at}`;
}

/// Validates the shape of a station lock-reset receipt (signature checked separately).
export function parseLockResetReceipt(raw: unknown): LockResetReceipt | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.ws !== "string" || r.ws.length === 0 || r.ws.length > 128 || r.ws.includes(":")) return null;
  if (typeof r.station !== "string" || !HEX64_RESET.test(r.station)) return null;
  if (typeof r.genesis !== "string" || !HEX64_RESET.test(r.genesis)) return null;
  if (typeof r.at !== "number" || !Number.isSafeInteger(r.at) || r.at < 0) return null;
  if (typeof r.sig !== "string" || !HEX128_RESET.test(r.sig)) return null;
  return { ws: r.ws, station: r.station, genesis: r.genesis, at: r.at, sig: r.sig };
}
