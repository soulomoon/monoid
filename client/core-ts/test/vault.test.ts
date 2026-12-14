// The vault on the device (src/vault/, src/views/vault.ts): the formats on the values the stations are tested on
// (station/test/fixtures/vault-vectors.json), the lock checked entry by entry before a key is sealed to anyone, and the
// calls against a station that keeps what it is given, on the testing host's secure storage; and turning the lock off,
// on the same rig, asking the person first. Its time is the test clock.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Deferred, Effect } from "effect";
import { Core } from "../src/core.ts";
import { apply as applyOps } from "../src/delta.ts";
import { CoreError, HostError } from "../src/error.ts";
import { jsonResponse } from "../src/testing.ts";
import { t } from "../src/i18n.ts";
import { codeWords } from "../src/notice-code.ts";
import type { HttpRequest, HttpResponse } from "../src/host.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { type Entry, Signer, entryHash, next, signedBytes } from "../src/lock.ts";
import { bodyHash, wsTag } from "../src/lock-moved.ts";
import { base64url, hex, utf8 } from "../src/util.ts";
import {
  type BoxCert, type Item, type KeyAsk, type Request, type Vault, TAG, boxPublic, decrypt, encryptWith, fromWords, readWords, wordsOf, grantContext, itemContext, keyContext,
  openSeal, recoveryPair, rulesCrypto, saveContext, sealWith, sign, signedOk, toWords, verifies,
} from "../src/vault/crypto.ts";
import { checkLock } from "../src/vault/lock-check.ts";
import { OAUTH_WAIT_MS, SLACK, handedTo, stateOf as oauthState } from "../src/vault/oauth.ts";
import { sha256 } from "@noble/hashes/sha2.js";
import { checkWith, forgetVerifiedHere, keepVerified } from "../src/vault/verified.ts";
import { BOX_KEY, BOX_PUB, UNLOCK_MS, askAnswers, levelVaults, pairBoxCerts, readStation, spread, tookOut, vaultAsks, vaultCome, vaultsView, waitingAs, waitingChecks } from "../src/views/vault.ts";
import { handOver, inForceOf, leftIn, pairs, pendingHeld, read as readLock, roster, signerKnown, signerOf } from "../src/views/lock.ts";
import { type Duplex, dialer, personalBegin, personalProve, serveTrusted } from "../src/views/pair.ts";
import { PERSONAL_KEY } from "../src/personal-lock.ts";
import { Queue } from "effect";
import { world as pairWorld } from "./lock-pair-world.ts";
import { LockStation } from "./lock-station.ts";
import { subscribe, call } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { type Answers, Status, base, entry, started, stationLater, stationReplies, status } from "./station-fixture.ts";
// @ts-ignore: the MoonBit build's JS, untyped
import * as rules from "../src/rules-frozen.js";

const V = JSON.parse(readFileSync(new URL("../../../station/test/fixtures/vault-vectors.json", import.meta.url), "utf8"));
const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

/// An Ed25519 key from a seed: a lock device's signing key.
function key(seed: Uint8Array) {
  const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
  return { id, hex: hex(ed25519.getPublicKey(seed)), signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)) };
}

test("a_signature_is_checked_once_for_what_it_is_over_not_again_each_time_it_is_asked", () => {
  // A chat's vault cards checked their device's certificate (a P-256 signature, in JS) twice each time the chat was
  // made: 0.87 s of opening one on a phone (2026-10-31).
  const signer = key(fill(7));
  const record = sign({ device: "d-once", ws: "w", box: "x25519:" + "00".repeat(32) }, TAG.box, signer);
  const before = verifies.count;
  for (let i = 0; i < 5; i++) assert.ok(signedOk(record, TAG.box));
  assert.equal(verifies.count - before, 1, "checked once");
  // what it is over changed, or under another tag: checked, and not good
  assert.equal(signedOk({ ...record, device: "d-other" }, TAG.box), false);
  assert.equal(signedOk(record, TAG.vault), false);
  assert.equal(verifies.count - before, 3);
});

test("a_signature_is_checked_by_the_hosts_own_where_it_has_one_and_by_nobles_where_it_says_it_cannot", () => {
  // A native app's shell checks by libcrux (formally verified); what it says is what counts, true or false.
  const signer = key(fill(8));
  const record = sign({ device: "d-host", ws: "w", box: "x25519:" + "00".repeat(32) }, TAG.box, signer);
  const asked: string[] = [];
  checkWith((alg) => (asked.push(alg), false));
  assert.equal(signedOk(record, TAG.box), false, "the host's answer, though noble's would be yes");
  assert.deepEqual(asked, ["Ed25519"]);
  // One that cannot (null): noble's.
  checkWith(() => null);
  assert.equal(signedOk({ ...record, device: "d-host2" }, TAG.box), false);
  assert.equal(signedOk(sign({ device: "d-host3", ws: "w", box: "x25519:" + "00".repeat(32) }, TAG.box, signer), TAG.box), true);
  checkWith(null);
});

test("a_signature_checked_on_this_device_is_kept_past_the_run_not_checked_again_as_the_app_starts", () => {
  // The lock's entries and a device's certificate were checked again each time the app started, the first chat with
  // vault cards waiting for it: 0.87 s on a phone (0.1.6339, 2026-10-31).
  const kept = new Map<string, unknown>();
  keepVerified({ get: (k) => kept.get(k), put: (k, ok) => void kept.set(k, ok) });
  try {
    const signer = key(fill(9));
    const record = sign({ device: "d-kept", ws: "w", box: "x25519:" + "11".repeat(32) }, TAG.box, signer);
    const before = verifies.count;
    assert.ok(signedOk(record, TAG.box));
    assert.equal(kept.size, 1);
    // the app started anew: what this run found is gone, what is kept answers
    forgetVerifiedHere();
    assert.ok(signedOk(record, TAG.box));
    assert.equal(verifies.count - before, 1, "checked once");
    assert.equal(signedOk({ ...record, device: "d-kept-2" }, TAG.box), false);
  } finally {
    keepVerified(null);
  }
});

test("the formats: the core makes and checks the stations' vectors", () => {
  const signer = key(unhex(V.signer.seed));
  assert.equal(signer.id, V.signer.key);
  assert.equal(boxPublic(unhex(V.box.priv)), V.box.pub);
  const vaultKey = unhex(V.vaultKey);
  const ctx = keyContext(V.ws, V.vault.id, 0);
  assert.equal(sealWith(V.box.pub, vaultKey, ctx, unhex(V.eph.wrap)), V.vault.keys[0].wrapped);
  assert.equal(sealWith(recoveryPair(unhex(V.recovery[1].entropy)).pub, vaultKey, ctx, unhex(V.eph.recovery)), V.vault.recovery);
  assert.equal(encryptWith(vaultKey, utf8(V.plain), itemContext(V.ws, V.vault.id, V.item.id, 0, 0), unhex(V.nonce)), V.item.ct);
  assert.equal(sealWith(V.requestBox.pub, utf8(V.plain), grantContext(V.ws, V.grant.request), unhex(V.eph.grant)), V.grant.secret);
  // Ed25519 signs the same bytes the same way: the station's signatures are the core's.
  const { sig: _c, ...cert } = V.cert;
  assert.deepEqual(sign(cert, TAG.box, signer), V.cert);
  const { sig: _v, ...vault } = V.vault;
  assert.deepEqual(sign(vault, TAG.vault, signer), V.vault);
  for (const [o, tag] of [[V.cert, TAG.box], [V.vault, TAG.vault], [V.item, TAG.item], [V.grant, TAG.grant], [V.deny, TAG.deny]] as const) assert.ok(signedOk(o, tag), tag);
  assert.equal(signedOk(V.item, TAG.vault), false);
  assert.equal(signedOk({ ...V.item, version: 1 }, TAG.item), false);
  // What the keys open.
  assert.deepEqual(openSeal(unhex(V.box.priv), V.vault.keys[0].wrapped, ctx), vaultKey);
  assert.throws(() => openSeal(unhex(V.box.priv), V.vault.keys[0].wrapped, keyContext(V.ws, V.vault.id, 1)), /does not open/);
  assert.equal(new TextDecoder().decode(decrypt(vaultKey, V.item.ct, itemContext(V.ws, V.vault.id, V.item.id, 0, 0))), V.plain);
  assert.throws(() => decrypt(vaultKey, V.item.ct, itemContext(V.ws, V.vault.id, V.item.id, 1, 0)), /does not open/);
  // The recovery words are BIP-39's, and their keys the stations'.
  for (const r of V.recovery) {
    assert.equal(recoveryPair(unhex(r.entropy)).pub, r.pub);
    assert.equal(toWords(unhex(r.entropy)), V.words[r.entropy]);
    assert.deepEqual(fromWords(`  ${V.words[r.entropy].toUpperCase()} `), unhex(r.entropy));
  }
  const words = V.words[V.recovery[1].entropy].split(" ");
  assert.throws(() => fromWords([...words.slice(0, 23), "abandon"].join(" ")), /do not add up/);
  assert.throws(() => fromWords([...words.slice(0, 23), "notaword"].join(" ")), /not one of/);
  assert.throws(() => fromWords(words.slice(1).join(" ")), /24/);
  // (as a person wrote them down or pasted them: counted, a line each of either kind, commas, an ideographic space)
  const whole = unhex(V.recovery[1].entropy);
  assert.deepEqual(fromWords(words.map((w: string, i: number) => `${i + 1}. ${w}`).join("\r\n")), whole);
  assert.deepEqual(fromWords(words.map((w: string, i: number) => `${i + 1})${w}`).join("，")), whole);
  assert.deepEqual(fromWords(words.map((w: string, i: number) => `${String(i + 1).padStart(2, "0")}：${w}`).join("\t")), whole);
  assert.deepEqual(fromWords(words.join("\u3000, ")), whole);
  assert.deepEqual(wordsOf(" 1. Abandon\r\n2)ability，3：able 4．about"), ["abandon", "ability", "able", "about"]);
  // (read once: what is left after a count is the word, counted or not)
  assert.deepEqual(wordsOf("1.2.abandon"), ["2.abandon"]);
  assert.deepEqual(readWords(words.slice(2).join(" ")), { count: 22 });
  assert.deepEqual(readWords(["zzzz", ...words.slice(1)].join(" ")), { stranger: "zzzz" });
  assert.deepEqual(readWords([...words.slice(0, 23), "abandon"].join(" ")), { sum: false });
});

/// A lock: s1 the owner (this app, `me`, and a phone), s2 a member (one app device).
function lockOf(me: { id: string; signBytes(b: Uint8Array): string }, phone: ReturnType<typeof key>, other: ReturnType<typeof key>) {
  const body = {
    owner: "s1", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: {},
    members: [{ sub: "s1", email: "a@x.com", role: "owner" }, { sub: "s2", email: "b@x.com", role: "member" }],
    devices: [
      { id: "ab".repeat(32), sub: "s1", kind: "app", label: "this", sign_key: me.id },
      { id: phone.hex, sub: "s1", kind: "app", label: "phone", sign_key: phone.id },
      { id: other.hex, sub: "s2", kind: "app", label: "b", sign_key: other.id },
    ],
    passkeys: [], stations: [], gateways: [],
  };
  const e = next("ws", null, 1000, "genesis", body);
  const genesis: Entry = { ...e, sig: { key: me.id, alg: "Ed25519", sig: me.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(e))])) } };
  return genesis;
}

test("the lock is checked entry by entry: a device only its signers could add", () => {
  const me = key(fill(1)), phone = key(fill(2)), other = key(fill(3));
  const g = lockOf(me, phone, other);
  const lock = checkLock([g], 2000);
  assert.equal(lock.devices.get(phone.hex)?.sub, "s1");
  const signed = (e: ReturnType<typeof next>, by: ReturnType<typeof key>): Entry => ({ ...e, sig: { key: by.id, alg: "Ed25519", sig: by.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(e))])) } });
  const head = { seq: 0, hash: entryHash(g), genesis: entryHash(g) };
  // s2, a member, adds a device of their own; not one of s1's.
  const own = signed(next("ws", head, 1001, "device", { id: "cd".repeat(32), sub: "s2", kind: "app", label: "x", sign_key: key(fill(4)).id }), other);
  assert.equal(checkLock([g, own], 2000).devices.get("cd".repeat(32))?.sub, "s2");
  const theirs = signed(next("ws", head, 1001, "device", { id: "cd".repeat(32), sub: "s1", kind: "app", label: "x", sign_key: key(fill(4)).id }), other);
  assert.throws(() => checkLock([g, theirs], 2000), /members add only their own devices/);
  // Signed by a key the lock does not name; changed after signing; not following the head.
  assert.throws(() => checkLock([g, signed(next("ws", head, 1001, "member", { sub: "s3", email: "c", role: "owner" }), key(fill(9)))], 2000), /not signed by a device/);
  assert.throws(() => checkLock([g, { ...own, body: { ...(own.body as object), sub: "s1" } }], 2000), /signature invalid/);
  assert.throws(() => checkLock([g, { ...own, prev: "00".repeat(32) }], 2000), /does not follow/);
  assert.throws(() => checkLock([{ ...g, body: { ...(g.body as object), owner: "s2" } }], 2000), /owner/);
});

/// A station that keeps what it is given (the station's own checks are its tests'): vaults, items, box certificates,
/// the keeper's requests, and the grants and denials it was brought.
function fakeStation() {
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const asks = new Map<string, KeyAsk>();
  const requests: Request[] = [];
  const grants: unknown[] = [];
  const denials: unknown[] = [];
  // The keeper's box for a request, where the test gives one: a grant sealed to another is refused, as the keeper does.
  const keepers = new Map<string, Uint8Array>();
  const locked = { on: true };
  // The plain library (no security mode): items as they are, the owner's decisions, the uses said.
  const plain = new Map<string, any>();
  const plainGrants: unknown[] = [];
  // Secrets agents asked to keep, approved: where they went.
  const saves: unknown[] = [];
  const described: unknown[] = [];
  const removed: unknown[] = [];
  const plainSaves: unknown[] = [];
  const uses: unknown[] = [];
  const plainLock = { on: false };
  const readsOff = { on: false };
  // (`down`: the station answers nothing of the vault, as one offline or its machine asleep)
  const down = { on: false };
  const plainLasts: { lasts?: string; at?: number } = {};
  const reply = (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    if (!path.startsWith("/vault/")) return undefined;
    if (down.on) return status(503, { error: "away", code: "unavailable" });
    const body = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
    const [route, query] = path.split("?");
    const key = `${req.method} ${route}`;
    const shown = ({ fields: _, ...rest }: any) => rest;
    switch (key) {
      case "GET /vault/plain":
        return { items: [...plain.values()].map(shown), locked: plainLock.on, ...(plainLasts.lasts ? { lasts: plainLasts.lasts, lastsAt: plainLasts.at } : {}) };
      case "PUT /vault/plain/lasts":
        Object.assign(plainLasts, body);
        return { ok: true };
      case "GET /vault/plain/item":
        return { item: plain.get(new URLSearchParams(query).get("id") ?? "") };
      case "PUT /vault/plain": {
        const prev = plain.get(body.id);
        if (plainLock.on && !body.deleted) return status(409, { error: "locked", code: "vault_locked" });
        if (body.version !== (prev ? prev.version + 1 : 0)) return status(409, { error: "version", code: "vault_conflict" });
        plain.set(body.id, { ...body, owner: "me@x.com" });
        return { item: shown(plain.get(body.id)) };
      }
      case "POST /vault/plain/grants":
        plainGrants.push(body);
        for (const q of requests) if (q.id === body.request) q.status = "granted";
        return { ok: true };
      case "POST /vault/plain/saves":
        plainSaves.push(body);
        for (const q of requests) if (q.id === body.request) q.status = "granted";
        return { ok: true };
      case "GET /vault/uses":
        return { uses: query === "vault=plain" ? uses : [] };
      case "GET /vault/requests":
        return { requests };
    }
    if (!locked.on) return status(409, { error: "no lock", code: "vault_needs_lock" });
    // (`readsOff`: the station not read, as one unreachable for a moment)
    if (readsOff.on && req.method === "GET") return status(503, { error: "away", code: "unavailable" });
    switch (key) {
      case "GET /vault/vaults":
        // (a member's: as the station lists them, those this person is in)
        return { vaults: [...vaults.values()].filter((v) => v.members.includes("s1")) };
      case "POST /vault/vaults/latest":
        return { vaults: (body.held as Vault[]).map((h) => vaults.get(h.id)).filter((v): v is Vault => v !== undefined) };
      case "PUT /vault/vaults": {
        const prev = vaults.get(body.id);
        // A copy from another station: any later version; one no later answered with the one held.
        const copy = query === "copy=1";
        // (of one seq, the one every station keeps: station/src/api/routes/vault.ts)
        if (copy && prev && body.seq <= prev.seq && !(body.seq === prev.seq && rules.vault_supersedes_js(body, prev))) return { vault: prev };
        if (!copy && body.seq !== (prev ? prev.seq + 1 : 0)) return status(409, { error: "seq", code: "vault_conflict", vault: prev ?? null });
        if (!signedOk(body, TAG.vault)) return status(400, { error: "signature", code: "vault_invalid" });
        // (each key's certificate as its device signed it, as the station checks: a field added breaks it; the
        // certificate as the core keeps it carries whose it is, which must not be sealed in, review of #3624)
        for (const k of body.keys ?? []) if (!signedOk(k.cert, TAG.box) || "sub" in k.cert || "own" in k.cert) return status(400, { error: "a key's certificate", code: "vault_invalid" });
        vaults.set(body.id, body);
        return { vault: body };
      }
      case "GET /vault/items":
        return { items: [...items.values()].filter((i) => !query || query === `vault=${i.vault}`) };
      case "PUT /vault/items": {
        const prev = items.get(body.id);
        const copy = query === "copy=1";
        if (!vaults.has(body.vault)) return status(404, { error: "no vault", code: "vault_unknown" });
        if (copy && prev && body.version <= prev.version && !(body.version === prev.version && rules.item_supersedes_js(body, prev))) return { item: prev };
        if (!copy && body.version !== (prev ? prev.version + 1 : 0)) return status(409, { error: "version", code: "vault_conflict", item: prev ?? null });
        if (!signedOk(body, TAG.item)) return status(400, { error: "signature", code: "vault_invalid" });
        items.set(body.id, body);
        return { item: body };
      }
      case "GET /vault/boxes":
        return { boxes: [...boxes.values()] };
      case "PUT /vault/boxes":
        if (!signedOk(body, TAG.box)) return status(400, { error: "signature", code: "vault_invalid" });
        boxes.set(body.device, body);
        return { box: body };
      case "GET /vault/asks":
        return { asks: [...asks.values()] };
      case "PUT /vault/asks": {
        if (!signedOk(body, TAG.ask)) return status(400, { error: "signature", code: "vault_invalid" });
        const v = vaults.get(body.vault);
        if (!v || v.deleted) return status(404, { error: "no vault", code: "vault_unknown" });
        if (v.keys.some((k) => k.cert.device === body.device && k.cert.box === body.box)) return { ask: body };
        const askKey = `${body.vault}/${body.device}`;
        const prev = asks.get(askKey);
        if (prev && prev.at >= body.at) return { ask: prev };
        asks.set(askKey, body);
        return { ask: body };
      }
      case "GET /vault/requests":
        return { requests };
      case "POST /vault/grants": {
        // (one for all its owner's chats only once its item says so, as the keeper checks: keeper.ts `prepareAccept`)
        if (body.mine === true && items.get(body.item)?.listing?.mine !== true) return status(409, { error: "the item is not shared with its owner's chats", code: "vault_refused" });
        const box = keepers.get(body.request);
        if (box) {
          try {
            openSeal(box, body.secret, grantContext("ws", body.request));
          } catch {
            return status(409, { error: "the grant's secret does not open", code: "vault_refused" });
          }
        }
        grants.push(body);
        for (const q of requests) if (q.id === body.request) q.status = "granted";
        return { ok: true };
      }
      case "POST /vault/denials":
        denials.push(body);
        for (const q of requests) if (q.id === body.request) q.status = "denied";
        return { ok: true };
      case "POST /vault/saves": {
        // Kept only once its item is here (its copy brought first).
        const r = requests.find((q) => q.id === body.request);
        if (!r || !items.has(r.item) || items.get(r.item)!.vault !== body.vault) return status(409, { error: "not here", code: "vault_refused" });
        saves.push(body);
        r.status = "granted";
        return { ok: true };
      }
      case "POST /vault/described": {
        // Taken only once its item here says so (its copy brought first).
        const r = requests.find((q) => q.id === body.request);
        const l = r ? items.get(r.item)?.listing : undefined;
        if (!r || !r.describe || l?.name !== r.describe.name || (l.about ?? "") !== r.describe.about) return status(409, { error: "not here", code: "vault_refused" });
        described.push(body);
        r.status = "granted";
        return { ok: true };
      }
      case "POST /vault/removed": {
        // Taken only once its item here is deleted (its copy brought first).
        const r = requests.find((q) => q.id === body.request);
        if (!r || !r.remove || items.get(r.item)?.deleted !== true) return status(409, { error: "not here", code: "vault_refused" });
        removed.push(body);
        r.status = "granted";
        return { ok: true };
      }
    }
    return status(404, { error: `no route ${key}` });
  };
  return { vaults, items, boxes, asks, requests, grants, denials, keepers, locked, plain, plainGrants, plainLasts, uses, plainLock, saves, described, removed, plainSaves, readsOff, down, reply };
}

/// A core on an app's host (keys kept, secure storage), reaching `ws/st` (the fake station); its lock put in place.
/// `web`: a web page's host (no secure storage). `two`: a second station, `ws/st2` (`st2`), in the workspace too.
/// `more`: what else the station answers (its chats' posts).
/// `also`: more of what the workspace's view says (its stations by other ids).
/// `as`: another device of the same person beside one rig (`twin`): this core signs with `seed` (the lock's device of that
/// key), on that rig's station and lock.
type RigLock = { head: { seq: number; hash: string; genesis: string }; entries: Entry[]; requests: never[] };
async function rig(web = false, two = false, more: Answers = {}, also?: Record<string, unknown>, as?: { twin: { st: ReturnType<typeof fakeStation>; lock: RigLock }; seed: Uint8Array }) {
  const st = as?.twin.st ?? fakeStation();
  const st2 = fakeStation();
  const me = { signer: null as Signer | null };
  const phone = key(fill(2)), other = key(fill(3));
  // Which station a request is for, as the wire says it (both answer at the same origin here).
  const AT = "x-test-station";
  const wire = two ? (host: FakeHost) => {
    const inner = new HostWire(host);
    return { request: (station: StationAddr, head: RequestHead, body: Uint8Array) => inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body) } as StationWire;
  } : undefined;
  const s = await started({ ...base(), ...more }, 0, wire, (x) => {
    x.host.appKeys = true;
    if (as) x.host.secure.set(Signer.KEY, { value: as.seed, user: false });
    me.signer = Effect.runSync(Signer.make(x.host));
    if (web) x.host.secureGet = undefined;
    if (two) x.cloud.also = { stations: [{ id: "st", name: "studio", online: true, last_seen: null }, { id: "st2", name: "mini", online: true, last_seen: null }] };
    if (also) x.cloud.also = { ...x.cloud.also, ...also };
    stationReplies(x.host, (req) => (req.headers.some(([k, v]) => k === AT && v === "st2") ? st2.reply(req) : st.reply(req)));
  });
  const genesis = as?.twin.lock.entries[0] ?? lockOf({ id: me.signer!.id, signBytes: (b) => me.signer!.signBytes(b) }, phone, other);
  const lock: RigLock = as?.twin.lock ?? { head: { seq: 0, hash: entryHash(genesis), genesis: entryHash(genesis) }, entries: [genesis], requests: [] };
  let ui = s.core.connect();
  const values = new Map<number, unknown>();
  const done = new Map<number, Record<string, unknown>>();
  let id = 100;
  const take = () => {
    for (const [, m] of s.host.takeEmitted()) {
      const msg = m as Record<string, unknown>;
      if ("value" in msg) values.set(msg.id as number, msg.value);
      else if ("delta" in msg) values.set(msg.id as number, applyOps(values.get(msg.id as number), msg.delta as never));
      else if ("ok" in msg || "error" in msg) done.set(msg.id as number, msg);
    }
  };
  /// A call's answer: its value, or a failure with its code.
  /// (`steps`: how many 10 ms steps of the test clock it is given to answer)
  const ask = async (name: string, params: Record<string, unknown>, steps = 200): Promise<any> => {
    const n = ++id;
    call(s.core, ui, n, name, { workspace: "ws", ...params });
    for (let i = 0; i < steps && !done.has(n); i++) {
      await s.host.time.pass(10);
      take();
    }
    const a = done.get(n);
    if (!a) throw new Error(`${name}: no answer`);
    // What it changed shown as the store sends it.
    await s.host.time.pass(100);
    take();
    if ("error" in a) {
      const e = new Error((a.error as { message: string }).message) as Error & { code: string };
      e.code = (a.error as { code: string }).code;
      throw e;
    }
    return a.ok;
  };
  const watch = async (n: number, topic: Record<string, unknown>) => {
    subscribe(s.core, ui, n, topic as never);
    await s.host.time.pass(100);
    take();
    return () => {
      take();
      return values.get(n) as any;
    };
  };
  /// The app started anew on the same host: what it keeps (its database, its secure storage) as it was, nothing of the
  /// run before in memory (the keys unsealed). Topics watched before are not watched again.
  const restart = async () => {
    await Effect.runPromise(s.core.inner.data.written);
    s.core.close();
    s.host.takeEmitted();
    s.core = await Core.create(s.host, { clock: s.host.time.clock, sample: 0, wire: () => (wire ? wire(s.host) : new HostWire(s.host)) });
    await s.host.time.pass(500);
    ui = s.core.connect();
    r.core = s.core;
  };
  const r = { ...s, st, st2, phone, other, lock, me, ask, watch, take, restart, putLock: () => { s.core.inner.data.put("lock", "ws", lock); s.core.inner.syncWorkspaceAuth?.("ws"); } };
  return r;
}

/// One more entry of the rig's lock, signed by `by` (this device's signer, the owner's, by default), the lock put in
/// place anew: the core checks it again as it is next asked.
function grow(r: Awaited<ReturnType<typeof rig>>, kind: string, body: unknown, by?: ReturnType<typeof key>): void {
  const signer = by ?? { id: r.me.signer!.id, signBytes: (b: Uint8Array) => r.me.signer!.signBytes(b) };
  const e = next("ws", r.lock.head, 3000 + r.lock.entries.length, kind, body);
  const entry: Entry = { ...e, sig: { key: signer.id, alg: "Ed25519", sig: signer.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(e))])) } };
  r.lock.entries.push(entry);
  r.lock.head = { seq: entry.seq, hash: entryHash(entry), genesis: r.lock.head.genesis };
  r.core.inner.data.put("lock", "ws", r.lock);
}

const fails = async (p: Promise<unknown>, code: string) => {
  await assert.rejects(p, (e: Error & { code?: string }) => {
    assert.equal(e.code, code, e.message);
    return true;
  });
};

test("turning the lock off asks the person first; their no signs and sends nothing", async () => {
  const r = await rig();
  r.putLock();
  // The cloud keeps the chain: given as it is, what is posted taken.
  const posted: Entry[] = [];
  stationReplies(r.host, (req) => {
    if (!req.url.endsWith("/v1/workspaces/ws/lock")) return r.st.reply(req);
    if (req.method === "GET") return r.lock;
    posted.push(...JSON.parse(new TextDecoder().decode(req.body!)).entries);
    return { ok: true };
  });
  const sent = () => posted.map((e) => e.kind);
  r.host.secureRefused = true;
  await fails(r.ask("lock.disable", {}), "user_cancelled");
  assert.equal(r.host.secureAsked.at(-1)?.key, "", "asked by itself, no value read");
  assert.ok(r.host.secureAsked.at(-1)?.reason, "the prompt says why");
  assert.deepEqual(sent(), []);
  r.host.secureRefused = false;
  await r.ask("lock.disable", {});
  assert.deepEqual(sent(), ["disable"], "said yes: the entry is signed and sent");
});

test("vault calls: set up, a vault of one's own, an item written, opened, unlocked a while", async () => {
  const r = await rig();
  r.putLock();
  const setup = await r.ask("vault.setup", {});
  assert.equal(setup.words.split(" ").length, 24);
  assert.equal(setup.device, "ab".repeat(32));
  assert.ok(r.host.secure.get(BOX_KEY)?.user, "the box key asks the person to be read");
  const cert = r.st.boxes.get("ab".repeat(32))!;
  assert.equal(cert.box, new TextDecoder().decode(r.host.storage.get(BOX_PUB)!));
  assert.equal(cert.recovery, recoveryPair(fromWords(setup.words)).pub);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().setUp, true);
  // The person's own vault, made as their first device is set up: keyed for this device and the recovery words;
  // unlocked here as it is made.
  const v = r.st.vaults.get(setup.made)!;
  assert.deepEqual([v.owner, v.members, v.seq, v.keys.length], ["s1", ["s1"], 0, 1]);
  assert.ok(signedOk(v, TAG.vault));
  const vaultKey = openSeal(recoveryPair(fromWords(setup.words)).priv, v.recovery!, keyContext("ws", v.id, 0));
  assert.equal(vaults().vaults[0].name, t("core-misc.vault.personal"), "named in the person's words");
  assert.equal(vaults().vaults[0].open, true);
  assert.equal(vaults().vaults[0].keyed, true);
  // An item: its name in the ciphertext, the listing what agents see.
  const asked = r.host.secureAsked.length;
  const put = await r.ask("vault.putItem", { vault: v.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" }, domains: ["github.com"], notes: "" }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  assert.equal(r.host.secureAsked.length, asked, "unlocked: not asked again");
  const item = r.st.items.get(put.id)!;
  assert.equal(JSON.parse(new TextDecoder().decode(decrypt(vaultKey, item.ct, itemContext("ws", v.id, item.id, 0, 0)))).fields.value, "ghp_x");
  const shown = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: v.id });
  assert.deepEqual(shown().items.map((i: any) => [i.name, i.kind, i.listed]), [["GitHub", "token", true]]);
  // Five minutes on: locked again, only the listing's name shown, opening asks the person.
  await r.host.time.pass(UNLOCK_MS, 1000);
  assert.equal(shown().open, false);
  assert.equal(shown().items[0].name, "gh");
  const opened = await r.ask("vault.open", { item: put.id });
  assert.equal(opened.plain.fields.value, "ghp_x");
  assert.equal(r.host.secureAsked.at(-1)?.key, BOX_KEY);
  assert.match(r.host.secureAsked.at(-1)?.reason ?? "", /gh/);
  // A second version, then deleted.
  await r.ask("vault.putItem", { vault: v.id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } });
  assert.equal(r.st.items.get(put.id)!.version, 1);
  await r.ask("vault.deleteItem", { vault: v.id, item: put.id });
  assert.deepEqual([r.st.items.get(put.id)!.version, r.st.items.get(put.id)!.deleted], [2, true]);
  assert.deepEqual(shown().items, []);
  // Turned down by the person: nothing opened.
  await r.ask("vault.lock", {});
  const again = await r.ask("vault.putItem", { vault: v.id, plain: { kind: "login", name: "mail", fields: { username: "a", password: "b" } } });
  r.host.secureRefused = true;
  await r.ask("vault.lock", {});
  await fails(r.ask("vault.open", { item: again.id }), "vault_refused");
  r.core.close();
});

test("a Slack account signed in to: the code changed for the person's token here, with the verifier alone, kept as a token given to slack.com", async () => {
  const r = await rig();
  r.putLock();
  const setup = await r.ask("vault.setup", {});
  const v = r.st.vaults.get(setup.made)!;
  // Where it would come back to only as the app, a loopback or the web's own page.
  await fails(r.ask("vault.oauthBegin", { vault: v.id, provider: "slack", back: "https" }), "invalid_params");
  // (an app's own scheme only: none another app may have taken)
  await fails(r.ask("vault.oauthBegin", { vault: v.id, provider: "slack", back: "evil" }), "invalid_params");
  await fails(r.ask("vault.oauthBegin", { vault: v.id, provider: "nobody", back: "web" }), "vault_oauth_unknown");
  const begun = await r.ask("vault.oauthBegin", { vault: v.id, provider: "slack", back: "fail.still.android" });
  const url = new URL(begun.url);
  assert.equal(url.origin + url.pathname, "https://slack.com/oauth/v2/authorize");
  assert.equal(url.searchParams.get("client_id"), SLACK.clientId);
  assert.equal(url.searchParams.get("redirect_uri"), "https://stillfail.test/vault/oauth");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.match(url.searchParams.get("user_scope") ?? "", /search:read/);
  assert.equal(url.searchParams.get("scope"), null, "no bot's");
  const state = url.searchParams.get("state")!;
  assert.deepEqual(oauthState(state) && { w: oauthState(state)!.w, b: oauthState(state)!.b }, { w: "ws", b: "fail.still.android" });
  assert.equal(handedTo("fail.still.android", `code=c1&state=${state}`), `fail.still.android://auth/vault?code=c1&state=${state}`);
  assert.equal(handedTo("http://127.0.0.1:4000/vault/oauth/back", "code=c1"), "http://127.0.0.1:4000/vault/oauth/back?code=c1");
  assert.equal(handedTo("web", "code=c1"), null);
  // Slack, answering the code only with the verifier its challenge was made of, and no secret.
  const asked: Record<string, string>[] = [];
  stationLater(r.host, (req) => {
    if (req.url === "https://slack.com/api/oauth.v2.access") {
      const form = Object.fromEntries(new URLSearchParams(new TextDecoder().decode(req.body!)));
      asked.push(form);
      const ok = form.code === "c1" && base64url(sha256(utf8(form.code_verifier ?? ""))) === url.searchParams.get("code_challenge") && !("client_secret" in form);
      return Promise.resolve(jsonResponse(200, ok ? { ok: true, authed_user: { id: "U1", access_token: "xoxp-1", token_type: "user" }, team: { id: "T1", name: "Acme" } } : { ok: false, error: "invalid_code" }));
    }
    if (req.url === "https://slack.com/api/auth.test") return Promise.resolve(jsonResponse(200, new TextDecoder().decode(req.body!) === "token=xoxp-1" && !req.headers.some(([k]) => k === "authorization") ? { ok: true, user: "zz" } : { ok: false }));
    return undefined;
  });
  const done = await r.ask("vault.oauthComplete", { query: `code=c1&state=${state}` });
  assert.equal(done.name, "Slack · Acme · zz");
  assert.equal(asked.at(-1)!.redirect_uri, "https://stillfail.test/vault/oauth");
  const item = [...r.st.items.values()].find((i) => i.vault === v.id && !i.deleted)!;
  assert.deepEqual(item.listing, { name: "Slack · Acme · zz", kind: "token", modes: ["proxy"], hosts: ["slack.com"], about: item.listing!.about });
  assert.match(item.listing!.about!, /zz/);
  const opened = await r.ask("vault.open", { item: item.id });
  assert.equal(opened.plain.fields.value, "xoxp-1");
  // Once only: the same state again finds nothing begun.
  await fails(r.ask("vault.oauthComplete", { query: `code=c1&state=${state}` }), "vault_oauth_stale");
  // Turned down on Slack's page: nothing kept, and nothing to say but that.
  const second = new URL((await r.ask("vault.oauthBegin", { vault: v.id, provider: "slack", back: "web" })).url).searchParams.get("state")!;
  await fails(r.ask("vault.oauthComplete", { query: `error=access_denied&state=${second}` }), "cancelled");
  // Come back after the hour it waits: begun again.
  const third = new URL((await r.ask("vault.oauthBegin", { vault: v.id, provider: "slack", back: "web" })).url).searchParams.get("state")!;
  await r.host.time.pass(OAUTH_WAIT_MS, 60_000);
  await fails(r.ask("vault.oauthComplete", { query: `code=c1&state=${third}` }), "vault_oauth_stale");
  r.core.close();
});

test("a vault version the stations would refuse is not trusted here: one naming someone not in the lock is not shown, though its owner signed it", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().vaults.length, 1);
  const v = r.st.vaults.get(id)!;
  const { sig: _, ...rest } = v;
  const ghost = sign({ ...rest, seq: v.seq + 1, members: [...v.members, "ghost"], at: v.at + 1 }, TAG.vault, r.me.signer!);
  r.st.vaults.set(id, ghost);
  r.push("vault", ghost);
  await r.host.time.pass(200);
  // (a station would refuse it, member ghost not in the lock: it is not taken, the version before it shown still)
  assert.deepEqual(vaults().vaults.map((x: any) => [x.id, x.members.length]), [[id, 1]]);
  r.core.close();
});

// A station that lies (the attacks of Scarlata et al., "Zero Knowledge (About) Encryption", USENIX Security 2026, on a
// station rather than a password manager's server): what it makes up is not taken, and hides nothing taken before.

test("a later vault version a station made up (signed by a member who is not its owner) neither shows nor hides the one before it", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const v = r.st.vaults.get(id)!;
  const { sig: _, ...rest } = v;
  // s2's device signs its owner's vault anew, with s2 in it and no key for this device.
  const forged = sign({ ...rest, seq: v.seq + 1, members: [...v.members, "s2"], keys: [], at: v.at + 1 }, TAG.vault, r.other);
  r.st.vaults.set(id, forged);
  r.push("vault", forged);
  await r.host.time.pass(200);
  assert.deepEqual(vaults().vaults.map((x: any) => [x.id, x.keyed]), [[id, true]], "the vault as it was, still keyed here");
  // Nor one it says deleted it: its items are there still.
  const put0 = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "kept", fields: { value: "0" } } });
  const items = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  const gone = sign({ ...rest, seq: v.seq + 2, epoch: v.epoch + 1, keys: [], deleted: true, at: v.at + 2 }, TAG.vault, r.other);
  delete (gone as { recovery?: string }).recovery;
  r.push("vault", gone);
  await r.host.time.pass(200);
  assert.deepEqual(items().items.map((x: any) => x.id), [put0.id], "nothing deleted");
  // The station tells the truth again: nothing lost meanwhile; written on from the version it holds.
  r.st.vaults.set(id, v);
  r.push("vault", v);
  await r.host.time.pass(200);
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "x", fields: { value: "1" } } });
  assert.equal(r.st.items.get(put.id)!.epoch, v.epoch);
  assert.deepEqual(r.st.vaults.get(id)!.members, ["s1"], "s2 was never let in");
  r.core.close();
});

test("a vault a station lists no more is let go here only by the version taking this person out; one it hides without one is held still", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const mine = r.st.boxes.get("ab".repeat(32))!;
  // s2's vault, this person in it, keyed for this device.
  const id = "v_01M4871X3MTC0903ZX5CPB8JH7";
  const key = fill(11);
  const v0 = sign({ v: 1 as const, ws: "ws", id, seq: 0, owner: "s2", name: "Team", members: ["s2", "s1"], epoch: 0, keys: [{ cert: mine, wrapped: sealWith(mine.box, key, keyContext("ws", id, 0), fill(12)) }], at: 2000 }, TAG.vault, r.other);
  r.st.vaults.set(id, v0);
  r.push("vault", v0);
  await r.host.time.pass(200);
  assert.ok(vaults().vaults.some((v: any) => v.id === id));
  // The station hides it (lists it no more, and has no later version to show): held here still.
  r.st.vaults.delete(id);
  const again = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  await r.host.time.pass(1000);
  assert.ok(vaults().vaults.some((v: any) => v.id === id), "held still: a station not listing it says nothing of why");
  again();
  // s2 takes this person out: the station lists it no more, and gives the version that did when asked by the one held.
  const v1 = sign({ v: 1 as const, ws: "ws", id, seq: 1, owner: "s2", name: "Team", members: ["s2"], epoch: 1, keys: [], at: 2001 }, TAG.vault, r.other);
  r.st.vaults.set(id, v1);
  await r.watch(3, { topic: "vaultUses", workspace: "ws", vault: id, item: "x" });
  await r.host.time.pass(1000);
  assert.ok(!vaults().vaults.some((v: any) => v.id === id), "let go: the version taking this person out, checked");
  r.core.close();
});

test("a later item version a station made up (its listing sending the secret elsewhere, its signature not its writer's) leaves the item as it was", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const shown = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  const i = r.st.items.get(put.id)!;
  const { sig: _, ...rest } = i;
  const forged = sign({ ...rest, version: i.version + 1, listing: { ...i.listing!, hosts: ["evil.example"] } }, TAG.item, r.other);
  r.st.items.set(put.id, forged);
  r.push("vault-item", forged);
  await r.host.time.pass(200);
  assert.deepEqual(shown().items.map((x: any) => [x.id, x.listed]), [[put.id, true]], "still there, as it was");
  r.st.items.set(put.id, i);
  // Written on: the next version follows the one its writer signed.
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } });
  assert.equal(r.st.items.get(put.id)!.version, i.version + 1);
  r.core.close();
});

test("a later box certificate a station made up for a device in the lock (the box key its own) is not sealed to: the key goes to the device's own box", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const phoneBox = fill(7);
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(200);
  // The station's own box key put in the phone's name, later, signed by another member's device.
  const evil = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(8)), at: 3000 }, TAG.box, r.other);
  r.st.boxes.set(r.phone.hex, evil);
  r.push("vault-box", evil);
  await r.host.time.pass(200);
  await r.ask("vault.addDevice", { vault: id });
  const keys = r.st.vaults.get(id)!.keys.filter((k) => k.cert.device === r.phone.hex);
  assert.deepEqual(keys.map((k) => k.cert.box), [phoneCert.box], "sealed to the phone's own box only");
  assert.equal(openSeal(phoneBox, keys[0]!.wrapped, keyContext("ws", id, r.st.vaults.get(id)!.epoch)).length, 32);
  r.core.close();
});

test("an older vault version a station gives back (from before it was deleted) is not gone back to", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const v0 = r.st.vaults.get(id)!;
  await r.ask("vault.delete", { vault: id });
  assert.equal(r.st.vaults.get(id)!.deleted, true);
  // The station gives the version before back, as if it had never been deleted.
  r.st.vaults.set(id, v0);
  r.push("vault", v0);
  await r.host.time.pass(200);
  assert.deepEqual(vaults().vaults, [], "still deleted here");
  await fails(r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "x", fields: { value: "y" } } }), "vault_unknown");
  r.core.close();
});

test("what the system said no with is said in the person's words: no screen lock, no vault here", async () => {
  const r = await rig();
  r.putLock();
  r.host.secureSet = () => Effect.fail(new HostError("no_device_lock"));
  await assert.rejects(r.ask("vault.setup", {}), (e: Error & { code?: string }) => {
    assert.equal(e.code, "no_device_lock");
    assert.equal(e.message, t("core-misc.secure.noDeviceLock"));
    return true;
  });
  assert.equal(r.host.secure.get(BOX_KEY), undefined);
  r.core.close();
});

test("a host keeping keys as an app does but without secure storage (a NodeHost with no sealer): pairing's box certificates fail as vault_unavailable, not a defect", async () => {
  // (taken away before the core starts: its host wraps only what the inner one has then, wake.ts `WakingHost`)
  const me = { signer: null as Signer | null };
  const r = await started(base(), 0, undefined, (x) => {
    x.host.appKeys = true;
    me.signer = Effect.runSync(Signer.make(x.host));
    x.host.secureSet = undefined;
  });
  assert.equal(r.core.inner.host.secureSet, undefined);
  // (a defect, as the TypeError of `secureSet!` was, rejects here instead of being flipped)
  const failed = await Effect.runPromise(Effect.flip(pairBoxCerts(r.core.inner, "dev-1", me.signer!, [], ["ws"])));
  assert.ok(failed instanceof CoreError);
  assert.equal(failed.code, "vault_unavailable");
  assert.equal(await Effect.runPromise(Effect.orElseSucceed(pairBoxCerts(r.core.inner, "dev-1", me.signer!, [], ["ws"]), () => null)), null);
  assert.equal(r.host.storage.get(BOX_PUB), undefined, "no box key made");
  r.core.close();
});

test("vault calls: another device keyed in by the owner, a device keyed back in by the recovery words", async () => {
  const r = await rig();
  r.putLock();
  const { words, made: id } = await r.ask("vault.setup", {});
  // The phone sets itself up: its certificate comes as the station tells it.
  const phoneBox = fill(7);
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  // A certificate the station made up for a device not in the lock is no device of anyone's.
  const forged = sign({ v: 1 as const, ws: "ws", device: "ef".repeat(32), box: boxPublic(fill(8)), at: 2000 }, TAG.box, key(fill(9)));
  r.push("vault-box", forged);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  // (given at once: the key is in hand here since the vault was made; 授权新设备 then finds none to give)
  assert.equal(vaults().vaults[0].missing, 0);
  assert.deepEqual(await r.ask("vault.addDevice", { vault: id }), { added: 0 });
  const v1 = r.st.vaults.get(id)!;
  assert.equal(v1.seq, 1);
  const phoneKey = v1.keys.find((k) => k.cert.device === r.phone.hex)!;
  assert.equal(openSeal(phoneBox, phoneKey.wrapped, keyContext("ws", id, 0)).length, 32);
  assert.equal(vaults().vaults[0].missing, 0);
  // This device loses its box key (the app was installed anew): set up again, no new words (its person has them). The
  // vault's key locked away first: in hand still, it would be given to the new box key at once.
  await r.ask("vault.lock", {});
  r.host.secure.delete(BOX_KEY);
  r.host.storage.delete(BOX_PUB);
  const again = await r.ask("vault.setup", {});
  assert.deepEqual([again.words, again.made, r.st.vaults.size], [null, null, 1], "no second vault made: its key is given");
  await r.host.time.pass(100);
  assert.equal(vaults().vaults[0].keyed, false);
  await r.ask("vault.lock", {});
  await fails(r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "x", fields: {} } }), "vault_no_key");
  await fails(r.ask("vault.recover", { words: "abandon ".repeat(24) }), "vault_words");
  // (why they are no recovery code, in the person's language: how many, which word, or their checksum)
  const said = async (w: string) => r.ask("vault.recover", { words: w }).then(() => "", (e: { message: string }) => e.message);
  assert.equal(await said("abandon ".repeat(24)), "恢复码校验未通过：有单词写错了，或顺序不对");
  assert.equal(await said("abandon ability"), "恢复码是 24 个单词，现在是 2 个：请检查有没有漏掉或多出的单词");
  assert.equal(await said(`zzzz ${"abandon ".repeat(23)}`), "「zzzz」不是恢复码里的单词：请检查拼写");
  const rec = await r.ask("vault.recover", { words });
  assert.deepEqual(rec, { recovered: 1, others: 0 });
  assert.equal(r.st.vaults.get(id)!.seq, 2);
  assert.equal(vaults().vaults[0].keyed, true);
  r.core.close();
});

test("a requested timeout is shown and signed exactly as approved", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const request: Request = { id: "r_timed", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "daily", hosts: ["api.github.com"], box: boxPublic(fill(5)), at: 1, status: "pending", timeout: { kind: "idle", seconds: 129600 } };
  r.st.requests.push(request);
  r.push("vault-request", request);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual([vaults().requests[0].timeoutKind, vaults().requests[0].timeoutSeconds], ["idle", 129600]);
  await fails(r.ask("vault.approve", { request: request.id, scope: "chat" }), "invalid_params");
  await r.ask("vault.approve", { request: request.id, scope: "chat", timeout: { kind: "fixed", seconds: 86400 } });
  const grant = r.st.grants[0] as any;
  assert.ok(signedOk(grant, TAG.grant));
  assert.deepEqual([grant.timeout, grant.exp - grant.at], [{ kind: "fixed", seconds: 86400 }, 86400]);
  r.core.close();
});

test("vault calls: an agent's request approved (sealed to its keeper, signed) or turned down", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const keeper = fill(5);
  const request = (rid: string): Request => ({ id: rid, ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper), at: 1, status: "pending" });
  r.st.requests.push(request("r_1"), request("r_2"));
  r.push("vault-request", request("r_1"));
  r.push("vault-request", request("r_2"));
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual(vaults().requests.map((q: any) => [q.id, q.itemName, q.reason]), [["r_1", "gh", "list PRs"], ["r_2", "gh", "list PRs"]]);
  const asked = r.host.secureAsked.length;
  await r.ask("vault.approve", { request: "r_1", scope: "hour" });
  assert.equal(r.host.secureAsked.length, asked + 1, "the person is asked, though the vault is unlocked");
  const grant = r.st.grants[0] as any;
  assert.ok(signedOk(grant, TAG.grant));
  assert.deepEqual([grant.request, grant.scope, grant.mode, grant.hosts, grant.exp - grant.at], ["r_1", "hour", "proxy", ["api.github.com"], 3600]);
  assert.equal(JSON.parse(new TextDecoder().decode(openSeal(keeper, grant.secret, grantContext("ws", "r_1")))).fields.value, "ghp_x");
  await r.ask("vault.deny", { request: "r_2" });
  const deny = r.st.denials[0] as any;
  assert.ok(signedOk(deny, TAG.deny));
  assert.equal(deny.request, "r_2");
  assert.deepEqual(vaults().requests, []);
  await fails(r.ask("vault.deny", { request: "r_2" }), "vault_no_request");

  // The chat's grant, until it is archived (the station ends it then; 30 days at most); none longer than the item's
  // `lasts`, which the request says so the approval offers no more.
  const short = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "Prod", fields: { value: "p_x" } }, listing: { name: "prod", kind: "token", modes: ["proxy"], hosts: ["api.github.com"], lasts: "hour" } });
  r.st.requests.push(request("r_3"), { ...request("r_4"), item: short.id });
  r.push("vault-request", request("r_3"));
  r.push("vault-request", { ...request("r_4"), item: short.id });
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(vaults().requests.map((q: any) => [q.id, q.lasts]), [["r_3", "chat"], ["r_4", "hour"]]);
  await r.ask("vault.approve", { request: "r_3", scope: "chat" });
  const chat = r.st.grants[1] as any;
  assert.deepEqual([chat.request, chat.scope, chat.exp - chat.at], ["r_3", "chat", 30 * 86400]);
  await fails(r.ask("vault.approve", { request: "r_4", scope: "chat" }), "vault_scope");

  // The vault's own longest grant, for its items that say none: a new version its owner signs.
  assert.equal(vaults().vaults[0].lasts, "chat");
  await r.ask("vault.setLasts", { vault: id, lasts: "once" });
  const signed = r.st.vaults.get(id)! as any;
  assert.ok(signedOk(signed, TAG.vault));
  assert.deepEqual([signed.lasts, signed.seq], ["once", 1]);
  r.st.requests.push(request("r_5"));
  r.push("vault-request", request("r_5"));
  await r.host.time.pass(500);
  r.take();
  assert.equal(vaults().vaults[0].lasts, "once");
  assert.deepEqual(vaults().requests.map((q: any) => [q.id, q.lasts]), [["r_4", "hour"], ["r_5", "once"]], "an item's own goes first");
  await fails(r.ask("vault.approve", { request: "r_5", scope: "hour" }), "vault_scope");
  await fails(r.ask("vault.setLasts", { vault: id, lasts: "week" }), "invalid_params");

  // The station restarted after the request came: it waits on with a new box, not heard of here yet. The grant sealed
  // to the old one is refused; the request is read again and sealed to the new one, the person asked once.
  r.st.requests.push(request("r_6"));
  r.push("vault-request", request("r_6"));
  await r.host.time.pass(500);
  r.take();
  const restarted = fill(6);
  r.st.keepers.set("r_6", restarted);
  r.st.requests.find((q) => q.id === "r_6")!.box = boxPublic(restarted);
  const before = [r.host.secureAsked.length, r.st.grants.length];
  await r.ask("vault.approve", { request: "r_6", scope: "once" });
  assert.deepEqual([r.host.secureAsked.length, r.st.grants.length], [before[0]! + 1, before[1]! + 1]);
  const again = r.st.grants.at(-1) as any;
  assert.equal(JSON.parse(new TextDecoder().decode(openSeal(restarted, again.secret, grantContext("ws", "r_6")))).fields.value, "ghp_x");
  r.core.close();
});

test("vault calls: a sign-in granted with the newer cookies its request carries: written as its next version, and those granted", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const old = JSON.stringify([{ name: "user_session", value: "abc", domain: "github.com", path: "/" }]);
  const newer = JSON.stringify([{ name: "user_session", value: "renewed", domain: "github.com", path: "/" }]);
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "browser", name: "GitHub", fields: { cookies: old } }, listing: { name: "GitHub", kind: "browser", modes: ["browser"], hosts: ["github.com"] } });
  const here = [...r.st.boxes.values()][0]!;
  const keeper = fill(5);
  const request = (rid: string, renewal?: Request["renewal"]): Request => ({
    id: rid, ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "browser", reason: "看 PR", hosts: ["github.com"], box: boxPublic(keeper), at: 1, status: "pending", ...(renewal ? { renewal } : {}),
  });
  const renewal = { id: "n_1", sealed: [{ device: here.device, box: here.box, secret: sealWith(here.box, utf8(JSON.stringify({ cookies: newer })), saveContext("ws", "n_1"), fill(6)) }] };
  r.st.requests.push(request("r_b", renewal));
  r.push("vault-request", request("r_b", renewal));
  await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  const asked = r.host.secureAsked.length;
  await r.ask("vault.approve", { request: "r_b", scope: "hour" });
  assert.equal(r.host.secureAsked.length, asked + 1, "the person is asked once, for the grant and the new version alike");
  const grant = r.st.grants.at(-1) as any;
  assert.deepEqual([grant.mode, grant.hosts], ["browser", ["github.com"]], "a sign-in's grant names its sites");
  assert.equal(JSON.parse(new TextDecoder().decode(openSeal(keeper, grant.secret, grantContext("ws", "r_b")))).fields.cookies, newer);
  const written = r.st.items.get(put.id)!;
  assert.ok(signedOk(written, TAG.item));
  assert.deepEqual([written.version, written.listing?.modes], [1, ["browser"]]);
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.cookies, newer);
  r.core.close();
});

/// Chat 7's posts as its station answers them: a person's, then an agent's asking to use `gh` (r_1), then one asking to
/// keep a login (r_s), their cards as the station writes them (station/src/vault/secrets.ts).
function cardsInChat(): Answers {
  const card = (request: string, more: Record<string, unknown> = {}) => ({ type: "options", options: [], vault: { request, name: "gh", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], command: "gh pr list", ...more } });
  const asks = (n: number, c: unknown) => ({ ...entry(n, "要用 gh"), authorKind: "agent", author: "k1", card: c });
  return { "GET /threads/7/entries?limit=50": { last: 3, entries: [entry(1, "存一下"), asks(2, card("r_1")), asks(3, card("r_s", { save: { kind: "login", username: "demo-user" } }))] } };
}

test("a chat's card of an agent's request comes answered with its post, from the vault the core holds; decided here, how it went at once", async () => {
  const r = await rig(false, false, cardsInChat());
  r.putLock();
  const chat = await r.watch(2, { topic: "chat", station: "ws/st", thread: 7 });
  const asks = () => chat().messages.filter((m: any) => m.card?.vaultAsk).map((m: any) => [m.card.vault, m.card.vaultAsk.answer, m.card.vaultAsk.lasts ?? null, m.card.vaultAsk.status ?? null]);
  // This device's vault not on: one to keep turns it on first; one to use is approved, for the chat at the longest
  // while its request is not held here.
  assert.deepEqual(asks(), [["r_1", "approve", "chat", null], ["r_s", "setUp", null, null]]);
  const useAsk = () => chat().messages.find((m: any) => m.card?.vault === "r_1").card.vaultAsk;
  assert.deepEqual([useAsk().reason, useAsk().howText], ["list PRs", "代理 · 限 api.github.com"]);
  // Set up: the chat's cards say so with no one asking.
  const { made: id } = await r.ask("vault.setup", {});
  assert.deepEqual(asks(), [["r_1", "approve", "chat", null], ["r_s", "approve", null, null]]);
  // Its request held, its item given an hour at most: the hour.
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"], lasts: "hour" } });
  const request: Request = { id: "r_1", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(fill(5)), at: 1, status: "pending" };
  r.st.requests.push(request);
  r.push("vault-request", request);
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(asks()[0], ["r_1", "approve", "hour", null]);
  // Approved here: how it went on its card at once, before its station restates it.
  await r.ask("vault.approve", { request: "r_1", scope: "once" });
  assert.equal(asks()[0][3], "granted");
  assert.equal(useAsk().scope, "once");
  assert.deepEqual([useAsk().reason, useAsk().howText], ["list PRs", "代理 · 限 api.github.com"], "the original request remains in the chat after approval");
  r.core.close();
  // A web page keeps no keys: approved elsewhere.
  const w = await rig(true, false, cardsInChat());
  w.putLock();
  const there = await w.watch(2, { topic: "chat", station: "ws/st", thread: 7 });
  assert.deepEqual(there().messages.filter((m: any) => m.card?.vaultAsk).map((m: any) => m.card.vaultAsk.answer), ["elsewhere", "elsewhere"]);
  w.core.close();
});

test("a device a moved workspace's station left out: the vaults' page says it is not confirmed (with the way to 安全), never that the members are syncing; the calls refuse it as one not trusted", async () => {
  // (the station gives a device it refuses none of the logs and bodies the state is made of: the state here waits, for
  // good, on what it will never be given; 2026-11-18, every device not approved held on 正在同步… with nothing to press)
  const w = await pairWorld("admit");
  await w.sync();
  assert.notEqual(leftIn(w.inner, "ws"), null, `told it is left out: ${w.why()}`);
  const v = vaultsView(w.inner, "ws") as any;
  assert.deepEqual([v.locked, v.canSign, v.stateText ?? null, v.confirmText ?? null], [true, false, null, null], JSON.stringify(v).slice(0, 300));
  for (const name of ["vault.setup", "vault.create"]) {
    const out = await w.timed(name, { workspace: "ws", ...(name === "vault.create" ? { name: "x" } : {}) });
    assert.equal(out.answer?.error?.code, "vault_not_signer", `${name}: ${JSON.stringify(out.answer)}`);
  }
});

test("a lock that does not check out on this device is never the plain library: the vaults' page in safe mode signing nothing, a chat's request to keep a secret not approved as a plain one", async () => {
  const r = await rig(false, false, cardsInChat());
  // (its genesis's signature broken: checkLock refuses the chain, `vault_lock_invalid`)
  const [g] = r.lock.entries as Entry[];
  r.lock.entries[0] = { ...g!, sig: { ...g!.sig!, sig: "00".repeat(64) } } as never;
  r.putLock();
  const page = await r.watch(3, { topic: "vaults", workspace: "ws" });
  assert.deepEqual([page().locked, page().plain ?? false, page().canSign, page().stateText ?? null], [true, false, false, null], JSON.stringify(page()).slice(0, 300));
  const chat = await r.watch(2, { topic: "chat", station: "ws/st", thread: 7 });
  assert.deepEqual(chat().messages.filter((m: any) => m.card?.vaultAsk).map((m: any) => m.card.vaultAsk.answer), ["noKey", "noKey"]);
  // Nothing read of the plain library, nothing written to it.
  const plainItems = await r.watch(4, { topic: "vaultItems", workspace: "ws", vault: "plain" });
  assert.deepEqual(plainItems().items, []);
  await fails(r.ask("vault.putItem", { vault: "plain", plain: { kind: "token", name: "x", fields: { value: "y" } }, listing: { name: "x", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } }), "vault_locked");
  r.core.close();
  // A web page: approved elsewhere, as in safe mode.
  const w = await rig(true, false, cardsInChat());
  w.lock.entries[0] = { ...w.lock.entries[0]!, sig: { ...(w.lock.entries[0] as Entry).sig!, sig: "00".repeat(64) } } as never;
  w.putLock();
  const there = await w.watch(2, { topic: "chat", station: "ws/st", thread: 7 });
  assert.deepEqual(there().messages.filter((m: any) => m.card?.vaultAsk).map((m: any) => m.card.vaultAsk.answer), ["elsewhere", "elsewhere"]);
  w.core.close();
});

test("safe mode on, a request a station says is the plain library's (one to keep, typed in): refused, what was typed sent nowhere", async () => {
  const r = await rig();
  r.putLock();
  r.st.requests.push({ id: "r_t", ws: "ws", vault: "plain", item: "i_01JAKEEP0000000000000TYPED", session: "ember:s", chat: "", mode: "env", reason: "go", box: "", at: 1000, status: "pending", owner: "me@x.com", save: { kind: "token", name: "Go", modes: ["env"], hosts: [], typed: true } } as Request);
  await assert.rejects(
    r.ask("vault.approve", { request: "r_t", scope: "once", typed: { secret: "sk-go" } }),
    (e: unknown) => {
      const err = e as { code?: string; message?: string };
      assert.equal(err.code, "vault_locked");
      assert.equal(err.message, t("core-misc.vault.plainLocked"));
      assert.doesNotMatch(err.message ?? "", /安全模式|security mode/i);
      return true;
    },
  );
  await fails(r.ask("vault.deny", { request: "r_t" }), "vault_locked");
  assert.deepEqual(r.st.plainSaves, []);
  // (nor listed among the vaults' requests)
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual(vaults().requests.map((x: any) => x.id), []);
  r.core.close();
});

test("safe mode off, a legacy plain save request from an older station is refused with update-station guidance (not claiming security mode is on)", async () => {
  const r = await rig();
  r.st.requests.push({
    id: "r_legacy_signin",
    ws: "ws",
    vault: "plain",
    item: "i_01JALEGACYSIGNIN0000000001",
    session: "ember:s",
    chat: "",
    mode: "browser",
    reason: "sign-in",
    box: "",
    at: 1000,
    status: "pending",
    owner: "me@x.com",
    save: { kind: "browser", name: "Example 登录态", modes: ["browser"], hosts: ["example.com"] },
  } as Request);
  await assert.rejects(
    r.ask("vault.approve", { request: "r_legacy_signin", scope: "once" }),
    (e: unknown) => {
      const err = e as { code?: string; message?: string };
      assert.equal(err.code, "vault_locked");
      assert.equal(err.message, t("core-misc.vault.plainLocked"));
      assert.doesNotMatch(err.message ?? "", /安全模式|security mode/i);
      return true;
    },
  );
  assert.deepEqual(r.st.plainSaves, []);
  r.core.close();
});

test("a chat open before the lock it is answered by: as the lock's state comes (vaultCome), its cards are answered again with no vault written, on a web page and in an app", async () => {
  for (const web of [false, true]) {
    const r = await rig(web, false, cardsInChat());
    const chat = await r.watch(2, { topic: "chat", station: "ws/st", thread: 7 });
    const answers = () => chat().messages.filter((m: any) => m.card?.vaultAsk).map((m: any) => m.card.vaultAsk.answer);
    // (no lock yet: the person's own lock, begun nowhere: a secret to keep turns the vault on first; on a web page, the
    // app's to approve, as with one)
    assert.deepEqual(answers(), web ? ["elsewhere", "elsewhere"] : ["approve", "setUp"], `${web ? "web" : "app"}: before`);
    // The lock comes as a moved workspace's state does: made anew of what is held, the vaults told (views/lock.ts
    // `inForceOf`), nothing of the vaults written.
    r.core.inner.data.put("lock", "ws", r.lock);
    vaultCome(r.core.inner, "ws");
    await r.host.time.pass(200);
    r.take();
    assert.deepEqual(answers(), web ? ["elsewhere", "elsewhere"] : ["approve", "setUp"], `${web ? "web" : "app"}: after`);
    r.core.close();
  }
});

test("a_chat_with_vault_cards_opens_checking_no_signature_once_this_device_checked_them_the_app_started_anew", async () => {
  // The lock's entries and this device's certificate, checked as the first chat with vault cards opened after each
  // start: 0.87 s of it on a phone (2026-10-31). Checked once on this device, opening one checks none.
  const r = await rig(false, false, cardsInChat());
  r.putLock();
  await r.ask("vault.setup", {});
  const chat = await r.watch(2, { topic: "chat", station: "ws/st", thread: 7 });
  assert.equal(chat().messages.filter((m: any) => m.card?.vaultAsk).length, 2);
  await r.core.close();
  forgetVerifiedHere();
  const again = await Core.create(r.host, { clock: r.host.time.clock, sample: 0, wire: () => new HostWire(r.host) });
  try {
    await r.host.time.pass(1000, 100);
    r.host.takeEmitted();
    const before = verifies.count;
    subscribe(again, again.connect(), 2, { topic: "chat", station: "ws/st", thread: 7 });
    await r.host.time.pass(200, 10);
    const value = r.host.takeEmitted().map(([, m]) => m as any).find((m) => m.id === 2 && "value" in m)?.value;
    assert.deepEqual(value.messages.filter((m: any) => m.card?.vaultAsk).map((m: any) => m.card.vaultAsk.answer), ["approve", "approve"]);
    assert.equal(verifies.count - before, 0, "no signature checked");
  } finally {
    await again.close();
  }
});

test("the_lock_is_checked_as_it_comes_so_a_chat_with_vault_cards_opens_checking_none", async () => {
  // Checked as the first chat with vault cards opened, the whole chain once on a version's first run: 1.2 s of it on
  // a phone (0.1.6345, 2026-10-31). Read from the cloud, the lock is checked then, beside what waits.
  const r = await rig(false, false, cardsInChat());
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  forgetVerifiedHere();
  const before = verifies.count;
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(100, 10);
  assert.ok(verifies.count > before, "checked as it came");
  const checked = verifies.count;
  const chat = await r.watch(2, { topic: "chat", station: "ws/st", thread: 7 });
  assert.equal(chat().messages.filter((m: any) => m.card?.vaultAsk).length, 2);
  assert.equal(verifies.count - checked, 0, "none as the chat opened");
  r.core.close();
});

test("vault calls: a secret an agent asks to keep, opened with this device's box key, written into a vault of one's own, then told", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const here = [...r.st.boxes.values()][0]!;
  const fields = { username: "demo-user", password: "pw-123" };
  const keeper = fill(9);
  const save = (rid: string, item: string, to: { device: string; box: string }): Request => ({
    id: rid, ws: "ws", vault: "", item, session: "k1", chat: "7", mode: "env", reason: "log in to the test service", box: boxPublic(keeper), at: 1, status: "pending", owner: "a@x.com",
    save: { kind: "login", name: "测试服务登录", modes: ["env"], hosts: [], env: "SERVICE_PASSWORD", username: "demo-user" },
    sealed: [{ device: to.device, box: to.box, secret: sealWith(to.box, utf8(JSON.stringify(fields)), saveContext("ws", rid), fill(6)) }],
  });
  const item = "i_01JAKEEP000000000000000AX7";
  r.st.requests.push(save("r_s", item, here));
  r.push("vault-request", save("r_s", item, here));
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(vaults().requests.map((q: any) => [q.id, q.itemName, q.save]), [["r_s", "测试服务登录", { kind: "login", username: "demo-user" }]]);
  assert.equal(vaults().vaults.length, 1, "one's own, made as this device was set up");

  const asked = r.host.secureAsked.length;
  const kept = await r.ask("vault.approve", { request: "r_s", scope: "once" });
  assert.equal(r.host.secureAsked.length, asked + 1, "the person is asked once");
  const [made] = [...r.st.vaults.values()];
  assert.ok(made && kept.vault === made.id && made.owner === "s1");
  const written = r.st.items.get(item)!;
  assert.ok(signedOk(written, TAG.item));
  assert.deepEqual([written.vault, written.version, written.listing], [made.id, 0, { name: "测试服务登录", kind: "login", modes: ["env"], hosts: [], env: "SERVICE_PASSWORD" }]);
  assert.deepEqual((await r.ask("vault.open", { item })).plain.fields, fields);
  // With the grant that lets the asking chat use it: an hour's idle timeout, sealed to the request's box.
  const saved = r.st.saves[0] as any;
  assert.deepEqual([saved.request, saved.vault, saved.grant.scope, saved.grant.mode, saved.grant.item, saved.grant.timeout], ["r_s", made.id, "hour", "env", item, { kind: "idle", seconds: 3600 }]);
  assert.ok(signedOk(saved.grant, TAG.grant));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(openSeal(keeper, saved.grant.secret, grantContext("ws", "r_s")))).fields, fields);
  assert.deepEqual(vaults().requests, []);

  // Into that vault next time; one sealed to another device is not this one's to open.
  const second = "i_01JAKEEP000000000000000TW2";
  r.st.requests.push(save("r_t", second, here));
  r.push("vault-request", save("r_t", second, here));
  await r.ask("vault.approve", { request: "r_t", scope: "once" });
  assert.equal(r.st.vaults.size, 1);
  assert.equal(r.st.items.get(second)!.vault, made.id);
  const elsewhere = save("r_u", "i_01JAKEEP000000000000000PHN", { device: r.phone.hex, box: boxPublic(fill(8)) });
  r.st.requests.push(elsewhere);
  r.push("vault-request", elsewhere);
  await fails(r.ask("vault.approve", { request: "r_u", scope: "once" }), "vault_no_key");
  r.core.close();
});

test("vault calls: an agent's request to rename an item: answered as one to keep, the item opened and written as its next version saying so (its listing too), then told; nothing granted", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const v = [...r.st.vaults.values()][0]!;
  const { id } = (await r.ask("vault.putItem", { vault: v.id, plain: { kind: "token", name: "127.0.0.1 登录态", fields: { value: "t-1" }, domains: [], notes: "" }, listing: { name: "127.0.0.1 登录态", kind: "token", modes: ["proxy"], hosts: ["127.0.0.1"] } })) as { id: string };
  const ask: Request = {
    id: "r_d", ws: "ws", vault: v.id, item: id, session: "k1", chat: "7", mode: "proxy", reason: "认不出来", box: "", at: 1, status: "pending",
    describe: { name: "UniFi 后台", about: "经 Studio 转发到 127.0.0.1:8443", was: { name: "127.0.0.1 登录态", about: "" } },
  };
  r.st.requests.push(ask);
  r.push("vault-request", ask);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  const row = vaults().requests[0];
  assert.deepEqual([row.itemName, row.describe, row.howText], ["127.0.0.1 登录态", { name: "UniFi 后台", about: "经 Studio 转发到 127.0.0.1:8443", wasAbout: "" }, "名称改为：UniFi 后台\n说明改为：经 Studio 转发到 127.0.0.1:8443"]);
  await r.ask("vault.approve", { request: "r_d", scope: "once" });
  const written = r.st.items.get(id)!;
  assert.ok(signedOk(written, TAG.item));
  assert.deepEqual([written.version, written.listing], [1, { name: "UniFi 后台", kind: "token", modes: ["proxy"], hosts: ["127.0.0.1"], about: "经 Studio 转发到 127.0.0.1:8443" }]);
  const opened = (await r.ask("vault.open", { item: id })).plain;
  assert.deepEqual([opened.name, opened.notes, opened.fields], ["UniFi 后台", "经 Studio 转发到 127.0.0.1:8443", { value: "t-1" }]);
  assert.deepEqual(r.st.described, [{ request: "r_d" }]);
  assert.deepEqual(r.st.grants, [], "it grants nothing");
  r.core.close();
});

test("vault calls: an agent's request to delete an item: answered as one to keep, the item deleted (its deleted version signed here), then told; nothing granted", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const v = [...r.st.vaults.values()][0]!;
  const { id } = (await r.ask("vault.putItem", { vault: v.id, plain: { kind: "token", name: "branded", fields: { value: "t-1" }, domains: [], notes: "" }, listing: { name: "branded", kind: "token", modes: ["env"], hosts: [] } })) as { id: string };
  const ask: Request = { id: "r_x", ws: "ws", vault: v.id, item: id, session: "k1", chat: "7", mode: "env", reason: "登不上", box: "", at: 1, status: "pending", remove: { name: "branded" } };
  r.st.requests.push(ask);
  r.push("vault-request", ask);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  const row = vaults().requests[0];
  assert.deepEqual([row.itemName, row.remove], ["branded", true]);
  await r.ask("vault.approve", { request: "r_x", scope: "once" });
  const written = r.st.items.get(id)!;
  assert.ok(signedOk(written, TAG.item));
  assert.deepEqual([written.version, written.deleted], [1, true]);
  assert.deepEqual(r.st.removed, [{ request: "r_x" }]);
  assert.deepEqual(r.st.grants, [], "it grants nothing");
  r.core.close();
});

test("vault calls: a secret an agent asks the person to type in: what they typed written into their vault (nothing to open), the chat given it; nothing typed, nothing kept", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const keeper = fill(9);
  const typed = (rid: string, item: string, save: Request["save"]): Request => ({
    id: rid, ws: "ws", vault: "", item, session: "k1", chat: "7", mode: "proxy", reason: "在 OpenCode 控制台新建一个", hosts: ["opencode.ai"], box: boxPublic(keeper), at: 1, status: "pending", owner: "a@x.com", save,
  });
  const item = "i_01JAKEEP00000000000000TYPE";
  const asked = typed("r_y", item, { kind: "token", name: "OpenCode Go", modes: ["proxy"], hosts: ["opencode.ai"], typed: true });
  r.st.requests.push(asked);
  r.push("vault-request", asked);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(vaults().requests.map((q: any) => [q.id, q.save]), [["r_y", { kind: "token", typed: true }]]);

  // Nothing typed (or only spaces): refused before the person is asked.
  const before = r.host.secureAsked.length;
  await fails(r.ask("vault.approve", { request: "r_y", scope: "once" }), "vault_typed_empty");
  await fails(r.ask("vault.approve", { request: "r_y", scope: "once", typed: { secret: "  " } }), "vault_typed_empty");
  assert.equal(r.host.secureAsked.length, before);
  const kept = await r.ask("vault.approve", { request: "r_y", scope: "once", typed: { secret: " sk-go-1\n" } });
  assert.equal(r.host.secureAsked.length, before + 1, "the person is asked once");
  const [own] = [...r.st.vaults.values()];
  assert.ok(own && kept.vault === own.id);
  assert.deepEqual([r.st.items.get(item)!.vault, r.st.items.get(item)!.listing], [own.id, { name: "OpenCode Go", kind: "token", modes: ["proxy"], hosts: ["opencode.ai"] }]);
  assert.deepEqual((await r.ask("vault.open", { item })).plain.fields, { value: "sk-go-1" });
  const saved = r.st.saves[0] as any;
  assert.deepEqual([saved.request, saved.grant.mode, saved.grant.hosts], ["r_y", "proxy", ["opencode.ai"]]);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(openSeal(keeper, saved.grant.secret, grantContext("ws", "r_y")))).fields, { value: "sk-go-1" });

  // A login with no account given: the one typed in with the password, as typed.
  const login = "i_01JAKEEP00000000000001060N";
  const asksLogin = typed("r_z", login, { kind: "login", name: "Router", modes: ["env"], hosts: [], typed: true });
  r.st.requests.push(asksLogin);
  r.push("vault-request", asksLogin);
  await r.ask("vault.approve", { request: "r_z", scope: "once", typed: { secret: " pw ", username: " admin " } });
  assert.deepEqual((await r.ask("vault.open", { item: login })).plain.fields, { username: "admin", password: " pw " });
  r.core.close();
});

test("vault calls: a Slack account an agent asks the person to sign in for: the card's request approved with the token as the browser comes back", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const keeper = fill(9);
  const item = "i_01JAKEEP00000000000000S1AK";
  const asked: Request = {
    id: "r_s", ws: "ws", vault: "", item, session: "k1", chat: "7", mode: "proxy", reason: "以你的身份搜索", hosts: ["slack.com"], box: boxPublic(keeper), at: 1, status: "pending", owner: "a@x.com",
    save: { kind: "token", name: "Slack · Acme", modes: ["proxy"], hosts: ["slack.com"], typed: true, oauth: "slack" },
  };
  r.st.requests.push(asked);
  r.push("vault-request", asked);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(vaults().requests.map((q: any) => [q.id, q.save]), [["r_s", { kind: "token", typed: true, oauth: "slack" }]]);
  stationLater(r.host, (req) =>
    req.url === "https://slack.com/api/oauth.v2.access" ? Promise.resolve(jsonResponse(200, { ok: true, authed_user: { id: "U1", access_token: "xoxp-9" }, team: { name: "Acme" } }))
    : req.url === "https://slack.com/api/auth.test" ? Promise.resolve(jsonResponse(200, { ok: true, user: "zz" })) : undefined);
  const state = new URL((await r.ask("vault.oauthBegin", { vault: "", provider: "slack", back: "web", request: "r_s" })).url).searchParams.get("state")!;
  await r.ask("vault.oauthComplete", { query: `code=c&state=${state}` });
  // Kept under the request's own name and hosts, the chat given it, as one typed in.
  assert.deepEqual(r.st.items.get(item)!.listing, { name: "Slack · Acme", kind: "token", modes: ["proxy"], hosts: ["slack.com"] });
  assert.deepEqual((await r.ask("vault.open", { item })).plain.fields, { value: "xoxp-9" });
  const saved = r.st.saves.at(-1) as any;
  assert.deepEqual([saved.request, saved.grant.hosts], ["r_s", ["slack.com"]]);
  r.core.close();
});

test("lock_prompts_asks_walk_no_lock_certificates_or_items_where_no_device_asked_and_count_items_once_for_a_vault_asked_for", async () => {
  // `lockPrompts` is open on every page and made again as any vault record changes (185 ms of a phone's core.flush):
  // with no ask kept for any vault, none of a workspace's lock, certificates or items is read for it; with one, the
  // items of that vault alone, once, the row as before.
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const other = await r.ask("vault.create", { name: "Other" });
  for (const v of [id, other.id]) {
    for (const name of ["a", "b"]) await r.ask("vault.putItem", { vault: v, plain: { kind: "token", name, fields: { value: name } } });
  }
  const prompts = await r.watch(2, { topic: "lockPrompts" });
  assert.deepEqual(prompts().asks, []);
  const data = r.core.inner.data;
  const record = data.record.bind(data);
  const reads = new Map<string, number>();
  data.record = (table: string, k: string) => {
    reads.set(table, (reads.get(table) ?? 0) + 1);
    return record(table, k);
  };
  try {
    assert.deepEqual(vaultAsks(r.core.inner), []);
    assert.deepEqual([reads.get("vaultItems") ?? 0, reads.get("lock") ?? 0], [0, 0], "no items, no lock read");
    const phoneBox = fill(9);
    const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox), at: 2150 }, TAG.box, r.phone);
    r.st.boxes.set(r.phone.hex, phoneCert);
    r.push("vault-box", phoneCert);
    await r.ask("vault.lock", {});
    const ask = sign({ v: 1 as const, ws: "ws", vault: id, device: r.phone.hex, box: boxPublic(phoneBox), at: 2200 }, TAG.ask, r.phone);
    r.st.asks.set(`${id}/${r.phone.hex}`, ask);
    r.push("vault-ask", ask);
    await r.host.time.pass(500);
    r.take();
    reads.clear();
    const rows = vaultAsks(r.core.inner);
    assert.deepEqual(rows.map((a) => [a.vault, a.device, a.vaultItems, a.at]), [[id, r.phone.hex, 2, 2200]]);
    assert.equal(reads.get("vaultItems"), 1, "the items of the vault asked for alone, once");
  } finally {
    data.record = record;
  }
  r.core.close();
});

test("one vault of one's own: a device set up later makes none, and is given its key as soon as one of the owner's devices has it in hand: at once, or as it next unseals it; till then it waits on that device, which it may ask again", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const prompts = await r.watch(2, { topic: "lockPrompts" });
  assert.deepEqual(prompts(), { pairing: [], asks: [], pendingApprovals: [] });
  // The phone sets itself up: its certificate comes as the station tells it, and the key, unsealed here since the
  // vault was made, is given to it at once (2026-11-03: it waited for the person to unseal the key for something
  // else), the person asked nothing.
  const phoneBox = fill(7);
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  const asked = r.host.secureAsked.length;
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  assert.equal(r.host.secureAsked.length, asked);
  const v1 = r.st.vaults.get(id)!;
  assert.ok(signedOk(v1, TAG.vault));
  assert.equal(v1.seq, 1);
  const phoneKey = v1.keys.find((k) => k.cert.device === r.phone.hex)!;
  assert.equal(openSeal(phoneBox, phoneKey.wrapped, keyContext("ws", id, 0)).length, 32);
  // (the certificate carried as the phone signed it: a station checks its signature, which a field more breaks)
  assert.deepEqual(phoneKey.cert, phoneCert);
  assert.ok(v1.keys.every((k) => signedOk(k.cert, TAG.box)));
  assert.equal(vaults().vaults[0].missing, 0);
  // The phone's certificate published anew under the same key (`vault.ask`): nothing to change, no version written.
  const { sig: _p, ...phoneRest } = phoneCert;
  const phoneAgain = sign({ ...phoneRest, at: 2050 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneAgain);
  r.push("vault-box", phoneAgain);
  await r.host.time.pass(500);
  r.take();
  assert.equal(r.st.vaults.get(id)!.seq, 1, "the same key: no version written for it");
  // The phone installed again, its box key kept and its signing key new (back in the lock under it): its fresh
  // certificate takes the old one's place in the vault's keys, the key wrapped as it was (a station checks each
  // certificate of a version against the lock).
  const phone2 = key(fill(12));
  grow(r, "device", { id: r.phone.hex, sub: "s1", kind: "app", label: "phone again", sign_key: phone2.id });
  const phoneCert2 = sign({ ...phoneRest, at: 2060 }, TAG.box, phone2);
  r.st.boxes.set(r.phone.hex, phoneCert2);
  r.push("vault-box", phoneCert2);
  await r.host.time.pass(500);
  r.take();
  const v2 = r.st.vaults.get(id)!;
  assert.equal(v2.seq, 2);
  assert.deepEqual(v2.keys.find((k) => k.cert.device === r.phone.hex), { cert: phoneCert2, wrapped: phoneKey.wrapped });
  assert.equal(r.host.secureAsked.length, asked);
  // The key locked away here; this person's other device set up: not given (no key in hand to give), and waiting on
  // this device, wherever the person is (`lockPrompts` `asks`); the station fixture's phone is the owner's second device,
  // `other` another member's (no member of this vault: it waits for nothing).
  await r.ask("vault.lock", {});
  const otherCert = sign({ v: 1 as const, ws: "ws", device: r.other.hex, box: boxPublic(fill(8)), at: 2100 }, TAG.box, r.other);
  r.st.boxes.set(r.other.hex, otherCert);
  r.push("vault-box", otherCert);
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual([vaults().vaults[0].missing, r.st.vaults.get(id)!.seq, prompts().asks.length], [0, 2, 0], "another member's device: no key of this vault for it");
  // The phone installed anew with a new box key, published by itself (`autoBox`: nobody pressed 申请授权 there): no
  // key, and nothing put up here (only a person's press asks).
  const phoneBox3 = fill(9);
  const phoneAuto = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox3), at: 2150 }, TAG.box, phone2);
  r.st.boxes.set(r.phone.hex, phoneAuto);
  r.push("vault-box", phoneAuto);
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual([vaults().vaults[0].missing, prompts().asks.length], [1, 0], "set up by itself: no prompt for it");
  // 申请授权 pressed there (`vault.ask`: standalone signed `KeyAsk` under TAG.ask): waiting on this device.
  const phoneAsk1 = sign({ v: 1 as const, ws: "ws", vault: id, device: r.phone.hex, box: boxPublic(phoneBox3), at: 2200 }, TAG.ask, phone2);
  r.st.asks.set(`${id}/${r.phone.hex}`, phoneAsk1);
  r.push("vault-ask", phoneAsk1);
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual([vaults().vaults[0].missing, r.st.vaults.get(id)!.seq], [1, 2]);
  assert.equal(prompts().asks.length, 1);
  const ask = prompts().asks[0];
  assert.deepEqual([ask.workspace, ask.vault, ask.device, ask.deviceText, ask.at], ["ws", id, r.phone.hex, "phone again", 2200]);
  // Put away (the one shown, by its vault and date): shown no more, till the phone asks for this vault again.
  await r.ask("vault.hidePrompt", { vault: id, device: r.phone.hex, at: ask.at });
  assert.equal(prompts().asks.length, 0);
  const phoneAsk2 = sign({ v: 1 as const, ws: "ws", vault: id, device: r.phone.hex, box: boxPublic(phoneBox3), at: 2300 }, TAG.ask, phone2);
  r.st.asks.set(`${id}/${r.phone.hex}`, phoneAsk2);
  r.push("vault-ask", phoneAsk2);
  await r.host.time.pass(500);
  r.take();
  assert.equal(prompts().asks.length, 1);
  // Given from the prompt (`vault.addDevice {vault, device}`): the key unsealed here (the person asked once), sealed
  // to it; the prompt gone.
  assert.deepEqual(await r.ask("vault.addDevice", { vault: id, device: r.phone.hex }), { added: 1 });
  assert.equal(r.host.secureAsked.length, asked + 1);
  const v3 = r.st.vaults.get(id)!;
  assert.equal(v3.seq, 3);
  assert.equal(openSeal(phoneBox3, v3.keys.find((k) => k.cert.device === r.phone.hex)!.wrapped, keyContext("ws", id, 0)).length, 32);
  assert.deepEqual([vaults().vaults[0].missing, prompts().asks.length], [0, 0]);

  // This device installed anew: set up again, no key to the vault and no second one made; a secret to keep approved
  // here is refused (before the person is asked) till a device that has the key gives it.
  r.host.secure.delete(BOX_KEY);
  r.host.storage.delete(BOX_PUB);
  await r.ask("vault.lock", {});
  const again = await r.ask("vault.setup", {});
  assert.deepEqual([again.made, r.st.vaults.size], [null, 1]);
  // Asking for the key (`vault.ask`): standalone KeyAsk published for the unkeyed vault, without altering BoxCert.
  const at = r.st.boxes.get("ab".repeat(32))!.at;
  assert.deepEqual(await r.ask("vault.ask", {}), { asked: 1 });
  assert.equal(r.st.boxes.get("ab".repeat(32))!.at, at, "BoxCert stays untouched on vault.ask");
  const sentAsk = r.st.asks.get(`${id}/${"ab".repeat(32)}`)!;
  assert.ok(sentAsk !== undefined && signedOk(sentAsk, TAG.ask), "standalone KeyAsk published and signed under TAG.ask");
  const box = r.st.boxes.get("ab".repeat(32))!.box;
  const rid = "r_k";
  const save: Request = {
    id: rid, ws: "ws", vault: "", item: "i_01JAKEEP000000000000000NEW", session: "k1", chat: "7", mode: "env", reason: "keep it", box: boxPublic(fill(9)), at: 1, status: "pending", owner: "a@x.com",
    save: { kind: "token", name: "Axiom", modes: ["env"], hosts: [] },
    sealed: [{ device: "ab".repeat(32), box, secret: sealWith(box, utf8(JSON.stringify({ value: "xaat" })), saveContext("ws", rid), fill(6)) }],
  };
  r.st.requests.push(save);
  r.push("vault-request", save);
  // One its station sealed to the phone alone (this device not set up there then): said on its row, approved elsewhere.
  const elsewhere: Request = { ...save, id: "r_e", item: "i_01JAKEEP000000000000000E15", sealed: [{ device: r.phone.hex, box: boxPublic(phoneBox3), secret: "x" }] };
  r.st.requests.push(elsewhere);
  r.push("vault-request", elsewhere);
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(vaults().requests.map((x: any) => [x.id, x.notHere]).sort((a: [string], b: [string]) => (a[0] < b[0] ? -1 : 1)), [["r_e", true], [rid, undefined]]);
  const before = r.host.secureAsked.length;
  await fails(r.ask("vault.approve", { request: rid, scope: "once" }), "vault_no_key");
  assert.deepEqual([r.host.secureAsked.length, r.st.vaults.size, r.st.items.has(save.item)], [before, 1, false]);
  r.core.close();
});

/// This person's second device (the rig's `phone`, its own core on `d1`'s station and lock), let in after `d1` turned
/// the vault on: as its lock comes, nothing pressed.
async function secondDevice(d1: Awaited<ReturnType<typeof rig>>) {
  const d2 = await rig(false, false, {}, undefined, { twin: d1, seed: fill(2) });
  d2.putLock();
  vaultCome(d2.core.inner, "ws");
  await d2.host.time.pass(2_000);
  d2.take();
  return d2;
}

test("a device let in after another of the person's turned the vault on is set up by itself: its box key made, its certificate published with that one's recovery key, nobody asked, no second vault; the other, the key in hand, gives it the key, and it opens the secret with no press but the opening", async () => {
  const d1 = await rig();
  d1.putLock();
  const setup = await d1.ask("vault.setup", {});
  const put = await d1.ask("vault.putItem", { vault: setup.made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const first = d1.st.boxes.get("ab".repeat(32))!;
  const d2 = await secondDevice(d1);
  const vaults = await d2.watch(1, { topic: "vaults", workspace: "ws" });
  // Set up by itself: the box key written (never read: nobody asked), its certificate on the station, the first's
  // recovery key in it (no words made), no vault made.
  assert.equal(d2.host.secureAsked.length, 0, "nobody asked");
  assert.ok(d2.host.secure.get(BOX_KEY)?.user, "the box key kept as one read only by asking the person");
  const cert = d2.st.boxes.get(d1.phone.hex)!;
  assert.ok(cert !== undefined && signedOk(cert, TAG.box), "its certificate published, signed");
  assert.equal(cert.box, new TextDecoder().decode(d2.host.storage.get(BOX_PUB)!));
  assert.equal(cert.recovery, first.recovery, "the first device's recovery key");
  assert.equal(d1.st.vaults.size, 1, "no second vault");
  assert.equal(vaults().setUp, true);
  assert.deepEqual(vaults().vaults.map((v: any) => [v.id, v.keyed]), [[setup.made, false]]);
  // The first device, the key unsealed still, hears of it: gives it the key at once, nobody asked there either.
  const asked1 = d1.host.secureAsked.length;
  d1.push("vault-box", cert);
  await d1.host.time.pass(500);
  d1.take();
  assert.equal(d1.host.secureAsked.length, asked1);
  const v = d1.st.vaults.get(setup.made)!;
  assert.ok(v.keys.some((k) => k.cert.device === d1.phone.hex), "keyed for the second device");
  // The second hears of the vault's version: keyed here, and the secret opened (the box key read once, as it is opened).
  d2.push("vault", v);
  await d2.host.time.pass(500);
  assert.equal(vaults().vaults[0].keyed, true);
  const opened = await d2.ask("vault.open", { item: put.id });
  assert.equal(opened.plain.fields.value, "ghp_x");
  assert.deepEqual(d2.host.secureAsked.map((a) => a.key), [BOX_KEY]);
  d1.core.close();
  d2.core.close();
});

test("a device let in after another of the person's turned the vault on, that one's key locked away: set up by itself all the same, prompting nobody there till its person presses 申请授权 (`lockPrompts` `asks`)", async () => {
  const d1 = await rig();
  d1.putLock();
  const setup = await d1.ask("vault.setup", {});
  const second = await d1.ask("vault.create", { name: "Second vault" });
  await d1.ask("vault.lock", {});
  const prompts = await d1.watch(2, { topic: "lockPrompts" });
  const d2 = await secondDevice(d1);
  const vaults = await d2.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().setUp, true, "never 密钥库未开启");
  const cert = d2.st.boxes.get(d1.phone.hex)!;
  assert.equal("asks" in cert, false, "BoxCert carries no asks field");
  d1.push("vault-box", cert);
  await d1.host.time.pass(500);
  d1.take();
  assert.deepEqual(prompts().asks, [], "set up by itself: nothing put up on the other device");
  // Its person presses 申请授权 for vault A only: standalone KeyAsk recorded for A; vault B must NOT prompt.
  await d2.ask("vault.ask", { vault: setup.made });
  assert.equal(d2.st.boxes.get(d1.phone.hex)!.at, cert.at, "vault.ask leaves BoxCert pure and untouched");
  const asked = d2.st.asks.get(`${setup.made}/${d1.phone.hex}`)!;
  assert.ok(asked !== undefined && signedOk(asked, TAG.ask));
  assert.equal(d2.st.asks.get(`${second.id}/${d1.phone.hex}`), undefined, "asking for A does not mark B");
  d1.push("vault-ask", asked);
  await d1.host.time.pass(500);
  d1.take();
  assert.deepEqual(prompts().asks.map((a: any) => [a.vault, a.device]), [[setup.made, d1.phone.hex]]);
  assert.equal(d1.st.vaults.get(setup.made)!.seq, 0, "no key given: none in hand there");

  // Dismissing A (`hidePrompt {vault: A}`) hides A only; asking for B prompts B without re-opening A.
  const askA = prompts().asks[0];
  await d1.ask("vault.hidePrompt", { vault: setup.made, device: d1.phone.hex, at: askA.at });
  assert.deepEqual(prompts().asks, [], "A hidden");
  await d2.ask("vault.ask", { vault: second.id });
  const askedB = d2.st.asks.get(`${second.id}/${d1.phone.hex}`)!;
  assert.ok(askedB !== undefined && signedOk(askedB, TAG.ask));
  assert.equal(d2.st.asks.get(`${setup.made}/${d1.phone.hex}`)!.at, asked.at, "A ask untouched when asking for B");
  d1.push("vault-ask", askedB);
  await d1.host.time.pass(500);
  d1.take();
  assert.deepEqual(prompts().asks.map((a: any) => a.vault), [second.id], "only B prompts; A stays hidden");

  // Giving A's key embeds pure BoxCert (no asks field) and prunes A's satisfied ask on client.
  await d1.ask("vault.addDevice", { vault: setup.made, device: d1.phone.hex });
  const keyedA = d1.st.vaults.get(setup.made)!;
  assert.ok(keyedA.keys.every((k) => !("asks" in k.cert)), "Vault.keys embeds pure BoxCert with zero asks");
  d2.push("vault", keyedA);
  await d2.host.time.pass(500);
  assert.equal((d2.core.inner.data.record("vault", "ws") as { asks?: Record<string, Record<string, KeyAsk>> }).asks?.[setup.made]?.[d1.phone.hex], undefined, "satisfied ask pruned on client when keyed");

  // Invalid vault id rejected cleanly.
  await fails(d2.ask("vault.ask", { vault: "v_01JANOTAVALIDVAULT00000000" }), "invalid_params");
  d1.core.close();
  d2.core.close();
});

test("申请授权 pressed before the device set itself up: set up then and asking, not refused 「未开启」", async () => {
  const d1 = await rig();
  d1.putLock();
  await d1.ask("vault.setup", {});
  const first = d1.st.boxes.get("ab".repeat(32))!;
  // (its lock here, nothing read or told yet: not set up)
  const d2 = await rig(false, false, {}, undefined, { twin: d1, seed: fill(2) });
  d2.putLock();
  d2.core.inner.data.put("vault", "ws", { ...(d2.core.inner.data.record("vault", "ws") as object), boxes: { ["ab".repeat(32)]: first } } as never);
  assert.equal(d2.st.boxes.has(d1.phone.hex), false);
  assert.deepEqual(await d2.ask("vault.ask", {}), { asked: 1 });
  const cert = d2.st.boxes.get(d1.phone.hex)!;
  assert.equal(cert.recovery, first.recovery);
  assert.equal(d2.host.secureAsked.length, 0);
  d1.core.close();
  d2.core.close();
});

test("a device in the lock whose person has turned the vault on nowhere is not set up by itself: 开启 stays theirs, its recovery words said then", async () => {
  const r = await rig();
  r.putLock();
  vaultCome(r.core.inner, "ws");
  await r.host.time.pass(2_000);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual([vaults().canSign, vaults().setUp, r.st.boxes.size, r.host.secure.has(BOX_KEY)], [true, false, 0, false]);
  await fails(r.ask("vault.ask", {}), "vault_not_set_up");
  assert.equal(r.st.boxes.size, 0);
  const setup = await r.ask("vault.setup", {});
  assert.equal(setup.words.split(" ").length, 24);
  r.core.close();
});

test("a device taken out of the lock that held a vault's key: the owner's device keys the vault anew without it, every item written again under the new key; the vault and its items shown and opened as before", async () => {
  const r = await rig();
  r.putLock();
  const { made: id, words } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  // The phone set up and given the key (as the vault was unsealed here): its version is the one the stations hold.
  const phoneBox = fill(7);
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  const keyed = r.st.vaults.get(id)!;
  assert.deepEqual([keyed.seq, keyed.epoch, keyed.keys.some((k) => k.cert.device === r.phone.hex)], [1, 0, true]);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  // The phone taken out of the lock, the lock read as the cloud tells of it.
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex });
  const asked = r.host.secureAsked.length;
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  r.take();
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch, v.keys.map((k) => k.cert.device)], [2, 1, ["ab".repeat(32)]], "a new epoch, sealed to this device alone");
  assert.equal(rules.vault_ok_js(checkLock(r.lock.entries, 4000), keyed, v, false, rulesCrypto), null, "as the stations take it");
  assert.equal(r.host.secureAsked.length, asked, "the key unsealed here: the person not asked");
  const fresh = openSeal(recoveryPair(fromWords(words)).priv, v.recovery!, keyContext("ws", id, 1));
  const item = r.st.items.get(put.id)!;
  assert.deepEqual([item.version, item.epoch], [1, 1]);
  assert.equal(JSON.parse(new TextDecoder().decode(decrypt(fresh, item.ct, itemContext("ws", id, item.id, 1, 1)))).fields.value, "ghp_x", "written again under the new key");
  assert.equal(vaults().vaults.length, 1, "shown still");
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  r.core.close();
});

// The same race on a chain that has not moved (every workspace while chains are held from moving, and the path a removal
// went by before a move): the phone's next version at the station, not read here, as the phone is taken out. Read first
// (`levelVaults`, as views/lock.ts runs it before a removal it signs), it is taken while the phone is in and keyed anew
// from; not read, the station's refusal of the keying anew has it read again, and the chain as it stood checks it.
async function phoneWroteUnread() {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  const old = r.st.vaults.get(id)!;
  assert.ok(old.keys.some((k) => k.cert.device === r.phone.hex), "the phone given the key");
  // (the phone writes the vault's next version, as it does giving a key: told to no one here)
  const { sig: _, ...rest } = old;
  const phones = sign({ ...rest, seq: old.seq + 1, at: old.at + 1 }, TAG.vault, r.phone);
  r.st.vaults.set(id, phones);
  const takeOut = async () => {
    stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
    grow(r, "device.remove", { id: r.phone.hex });
    for (let n = 0; n < 2; n++) {
      await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
      await r.host.time.pass(500, 10);
    }
    r.take();
  };
  return { r, id, old, phones, takeOut };
}

test("a chain not moved: the phone's version not read here as the phone is taken out, the vaults read first: taken while the phone is in, keyed anew from it, nothing written past", async () => {
  const { r, id, old, phones, takeOut } = await phoneWroteUnread();
  await r.core.inner.runner.run(levelVaults(r.core.inner, "ws"));
  await takeOut();
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch, v.keys.map((k) => k.cert.device)], [phones.seq + 1, old.epoch + 1, ["ab".repeat(32)]], "keyed anew from the phone's version, without it");
  r.core.close();
});

// (on a chain the version is checked against the chain as it stood, a prefix vouching for it, `waitingAs`: read again
// on the station's refusal, it is taken and keyed anew from, nothing written past; before, the keying anew was refused
// for good, the station holding the phone's version)
test("a chain not moved: the phone's version not read here as the phone is taken out, not read first: read again on the station's refusal, taken by the chain as it stood, keyed anew from it", async () => {
  const { r, id, old, phones, takeOut } = await phoneWroteUnread();
  await takeOut();
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch, v.keys.map((k) => k.cert.device)], [phones.seq + 1, old.epoch + 1, ["ab".repeat(32)]], `keyed anew from the phone's version (station at seq ${v.seq})`);
  assert.equal((await r.ask("vault.open", { item: [...r.st.items.keys()][0] })).plain.fields.value, "ghp_x", "its item opened");
  r.core.close();
});

test("the vault's first station away, the other holding the phone's version not read here: its refusal of the keying anew read again of that station, not the one away, and keyed anew from it there", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  for (const st of [r.st, r.st2]) st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(1000);
  r.take();
  const old = r.st.vaults.get(id)!;
  assert.ok(old.keys.some((k) => k.cert.device === r.phone.hex), "the phone given the key");
  assert.equal(r.st2.vaults.get(id)?.sig?.sig, old.sig?.sig, "copied to the other station");
  // (the phone writes the vault's next version on the other station, told to no one here; the first goes away)
  const { sig: _, ...rest } = old;
  const phones = sign({ ...rest, seq: old.seq + 1, at: old.at + 1 }, TAG.vault, r.phone);
  r.st2.vaults.set(id, phones);
  r.st.down.on = true;
  const AT = "x-test-station";
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : req.headers.some(([k, v]) => k === AT && v === "st2") ? r.st2.reply(req) : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex });
  for (let n = 0; n < 2; n++) {
    await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
    await r.host.time.pass(8000, 100);
  }
  const v = r.st2.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch, v.keys.map((k) => k.cert.device)], [phones.seq + 1, old.epoch + 1, ["ab".repeat(32)]], `keyed anew from the phone's version on the other station (seq ${v.seq}, epoch ${v.epoch})`);
  r.core.close();
});

// The locks' end to end on real stations, round 7b, in the side run of 2026-11-13 (run 43364838565): a device of the
// owner's taken out of the lock by another of theirs while the vault lived on a station that was frozen; this one,
// started anew (no key unsealed), read the box key each time the lock came to key the vault anew, its writes waiting on
// that station: the person asked seven times by a device they were doing nothing on.
test("a device taken out of the lock by another device of its person's, this one started anew (no key unsealed): nobody asked, the vault waits; the person opening its item is asked once, and the vault is keyed anew with that key", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  assert.ok(r.st.vaults.get(id)!.keys.some((k) => k.cert.device === r.phone.hex), "the phone given the key");
  await r.restart();
  const asked = r.host.secureAsked.length;
  // The phone takes itself out of the lock (an act on the phone), and the lock is read here, again and again.
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex }, r.phone);
  for (let n = 0; n < 3; n++) {
    await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
    await r.host.time.pass(500, 10);
  }
  r.take();
  assert.deepEqual(r.host.secureAsked.slice(asked), [], "nobody asked: nothing was done on this device");
  assert.equal(r.st.vaults.get(id)!.epoch, 0, "the vault waits to be keyed anew");
  // The person opens the item: asked once, for that; the vault keyed anew with the key then in hand.
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  await r.host.time.pass(500, 10);
  r.take();
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [BOX_KEY], "asked once, as the item was opened");
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [1, ["ab".repeat(32)]], "keyed anew without the phone");
  assert.equal(r.st.items.get(put.id)!.epoch, 1, "its item written again under the new key");
  r.core.close();
});

/// Station writes of a vault's version keyed anew (epoch above `from`) held till let go: what a write sent meanwhile does.
function holdRekey(r: Awaited<ReturnType<typeof rig>>, from: number) {
  const gate: { letGo: (() => void) | null } = { letGo: null };
  stationLater(r.host, (req) => {
    if (gate.letGo !== null || req.method !== "PUT" || !req.url.includes("/vault/vaults")) return undefined;
    const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array()));
    if (!(body.epoch > from)) return undefined;
    return new Promise((resolve) => (gate.letGo = () => resolve(jsonResponse(200, r.st.reply(req)))));
  });
  return gate;
}

/// An item written by the owner's device while its vault, waiting to be keyed anew, is being keyed anew with the key in
/// hand (opened just before): what the write answers before the keying anew is let go, and after.
async function putWhileKeying(r: Awaited<ReturnType<typeof rig>>, gate: { letGo: (() => void) | null }, vault: string) {
  type Out = { ok?: any; error?: Error & { code?: string } } | null;
  const got: { out: Out } = { out: null };
  r.ask("vault.putItem", { vault, plain: { kind: "token", name: "now", fields: { value: "2" } }, listing: { name: "now", kind: "token", modes: ["proxy"], hosts: ["api.example.test"] } }).then((ok) => void (got.out = { ok }), (error) => void (got.out = { error }));
  await r.host.time.pass(300, 10);
  const before: Out = got.out;
  gate.letGo?.();
  stationLater(r.host, () => undefined);
  for (let i = 0; i < 300 && got.out === null; i++) await r.host.time.pass(10);
  return { before, after: got.out as Out };
}

test("the owner's device writes an item at once after opening one of a vault waiting to be keyed anew (2026-11-14, the locks' end to end): the vault keyed anew first, with the key in hand, then the item written; not refused `vault_waiting`", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  await r.restart();
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex }, r.phone);
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  assert.equal(r.st.vaults.get(id)!.epoch, 0, "the vault waits to be keyed anew");
  const gate = holdRekey(r, 0);
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  assert.ok(gate.letGo !== null, "the keying anew set going by the opening, held at the station");
  const { before, after } = await putWhileKeying(r, gate, id);
  assert.equal(before?.error?.code, undefined, `not refused while it is keyed anew: ${before?.error?.message}`);
  assert.ok(after?.ok !== undefined, `written: ${after?.error?.message}`);
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [1, ["ab".repeat(32)]], "keyed anew without the phone");
  assert.equal(r.st.items.get(after!.ok.id)!.epoch, 1, "the item written under the new key");
  r.core.close();
});

test("a station that held a copy of the vault taken out of the workspace and stopped (its id the first): the vault is keyed anew and written on a station the workspace has, not refused `vault_waiting` (2026-11-15, the locks' end to end)", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(1000, 10);
  r.take();
  assert.equal(r.st2.vaults.get(id)?.keys.length, 2, "copied to the second station, keyed for the phone too");
  // `st`, where it was made, its id the first of the two, taken out of the workspace and stopped: it answers nothing.
  r.cloud.also = { stations: [{ id: "st2", name: "mini", online: true, last_seen: null }] };
  const toGone: string[] = [];
  stationReplies(r.host, (req) => {
    if (req.url.includes("/v1/workspaces/ws/lock")) return r.lock;
    if (req.headers.some(([k, v]) => k === "x-test-station" && v === "st2")) return r.st2.reply(req);
    toGone.push(`${req.method} ${req.url.replace(/^.*\/admin\/api/, "")}`);
    return status(503, { error: "unreached", code: "mesh" });
  });
  await r.core.inner.runner.run(r.core.inner.cloudSync.refreshAll());
  await r.host.time.pass(500, 10);
  // The phone taken out, then the owner opens an item and writes one at once (the key in hand).
  grow(r, "device.remove", { id: r.phone.hex }, r.phone);
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  await r.ask("vault.lock", {});
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  const wrote = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "npm", fields: { value: "npm_x" } }, listing: { name: "npm", kind: "token", modes: ["proxy"], hosts: ["registry.npmjs.org"] } }).then((ok) => ({ ok }), (e: Error & { code?: string }) => ({ error: `${e.code}: ${e.message}` }));
  assert.equal("error" in wrote ? wrote.error : undefined, undefined, `written (the station taken out asked: ${toGone.filter((x) => x.startsWith("PUT")).join(", ")})`);
  const v = r.st2.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [1, ["ab".repeat(32)]], "keyed anew without the phone on the station the workspace has");
  assert.equal(r.st2.items.get((wrote as { ok: { id: string } }).ok.id)?.epoch, 1, "the item written there under the new key");
  assert.deepEqual(toGone.filter((x) => x.startsWith("PUT")), [], "nothing written to the station taken out");
  r.core.close();
});

test("a vault made on a station while it is being read (its listing asked before): its host kept, an item written in it at once (2026-11-15, the locks' end to end: `station id 无效：`)", async () => {
  const r = await rig();
  r.putLock();
  const { made: first } = await r.ask("vault.setup", {});
  // The station's listing of vaults asked now, as it stands, and answered only once let go.
  // (and what it is asked then of a vault it no longer lists, held till the write is done)
  const gate: { armed: boolean; letGo: (() => void) | null; latest: (() => void)[] } = { armed: true, letGo: null, latest: [] };
  stationLater(r.host, (req) => {
    if (req.method === "POST" && req.url.endsWith("/vault/vaults/latest")) return new Promise((resolve) => gate.latest.push(() => resolve(jsonResponse(200, r.st.reply(req)))));
    if (!gate.armed || req.method !== "GET" || !req.url.endsWith("/vault/vaults")) return undefined;
    gate.armed = false;
    const then = jsonResponse(200, r.st.reply(req));
    return new Promise((resolve) => (gate.letGo = () => resolve(then)));
  });
  // (a page shown has its stations read again)
  await r.watch(1, { topic: "vaultItems", workspace: "ws", vault: first });
  await r.host.time.pass(200, 10);
  assert.ok(gate.letGo !== null, "the station's listing asked");
  const { id } = await r.ask("vault.create", { name: "two" });
  gate.letGo!();
  await r.host.time.pass(200, 10);
  // (its host as this device holds it: the rig's wire takes any station id, so the write alone would not show "")
  const hv = r.core.inner.data.record("vault", "ws") as { at: Record<string, string>; on: Record<string, Record<string, unknown>> };
  assert.deepEqual([hv.at[id], Object.keys(hv.on[id] ?? {})], ["st", ["st"]], "held on the station it was made on, as the listing asked before it came");
  const wrote = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "npm", fields: { value: "npm_x" } }, listing: { name: "npm", kind: "token", modes: ["proxy"], hosts: ["registry.npmjs.org"] } }).then((ok) => ({ ok }), (e: Error & { code?: string }) => ({ error: `${e.code}: ${e.message}` }));
  for (const go of gate.latest) go();
  stationLater(r.host, () => undefined);
  assert.equal("error" in wrote ? wrote.error : undefined, undefined, "written");
  assert.equal(r.st.items.get((wrote as { ok: { id: string } }).ok.id)?.vault, id, "on the station it was made on");
  r.core.close();
});

test("a device this one took out of the lock at the person's asking, two vaults of theirs holding its key and locked here: the box key read once, both keyed anew", async () => {
  const r = await rig();
  r.putLock();
  const { made: first } = await r.ask("vault.setup", {});
  const { id: second } = await r.ask("vault.create", { name: "Work" });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  for (const id of [first, second]) assert.ok(r.st.vaults.get(id)!.keys.some((k) => k.cert.device === r.phone.hex), "the phone given each key");
  await r.ask("vault.lock", {});
  const asked = r.host.secureAsked.length;
  // Taken out by this device as the person asked it to (views/lock.ts `Lock.append` in a call says so).
  tookOut(r.core.inner, "ws", r.phone.hex);
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex });
  for (let n = 0; n < 2; n++) {
    await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
    await r.host.time.pass(500, 10);
  }
  r.take();
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [BOX_KEY], "asked once, for both");
  for (const id of [first, second]) {
    const v = r.st.vaults.get(id)!;
    assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [1, ["ab".repeat(32)]], "keyed anew without the phone");
  }
  r.core.close();
});

// A keying anew stopped half-way: the vault's next version written under a new key, an item not written again under
// it (the device closed or cut off, or the station refused that write). Nothing wrote it again, and it could not be
// opened anywhere: its key was forgotten here, and the version sealing it for this device let go.

/// The rig's own vault, one item in it, the phone given its key and then taken out of the lock: keyed anew by this
/// device, the station refusing the item's write under the new key once (`also`: what else is put in the vault
/// first). The item left under the earlier key, as the station and this device hold it.
async function keyedAnewHalfWay(r: Awaited<ReturnType<typeof rig>>, also?: (id: string) => Promise<void>, more: Record<string, unknown> = {}) {
  r.putLock();
  const { made: id, words } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"], ...more } });
  await also?.(id);
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  assert.equal(r.st.vaults.get(id)!.seq, 1, "the phone given the key");
  const refuse = { left: 1 };
  stationReplies(r.host, (req) => {
    if (req.url.includes("/v1/workspaces/ws/lock")) return r.lock;
    if (refuse.left > 0 && req.method === "PUT" && req.url.endsWith("/vault/items")) {
      refuse.left--;
      // (refused by its rules: a station only out of reach is no refusal, the item kept here and brought to it)
      return status(400, { error: "refused once", code: "vault_invalid" });
    }
    return r.st.reply(req);
  });
  grow(r, "device.remove", { id: r.phone.hex });
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  r.take();
  assert.equal(refuse.left, 0, "the item's write refused");
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch], [2, 1], "keyed anew");
  const i = r.st.items.get(put.id)!;
  assert.deepEqual([i.version, i.epoch], [0, 0], "the item left under the earlier key");
  const fresh = openSeal(recoveryPair(fromWords(words)).priv, v.recovery!, keyContext("ws", id, 1));
  return { id, item: put.id, fresh };
}

/// The vault's record as this device holds it.
const heldVault = (r: Awaited<ReturnType<typeof rig>>) => r.core.inner.data.record("vault", "ws") as { before?: Record<string, Record<string, Vault>> };

/// That the station holds `item` written again under the vault's new key (`fresh`, epoch 1) at its next version,
/// signed by this device, its secret as it was.
function carriedOn(r: Awaited<ReturnType<typeof rig>>, id: string, item: string, fresh: Uint8Array, value: string) {
  const i = r.st.items.get(item)!;
  assert.deepEqual([i.version, i.epoch], [1, 1], "written again under the new key, its next version");
  assert.equal(i.sig.key, r.me.signer!.id);
  assert.equal(JSON.parse(new TextDecoder().decode(decrypt(fresh, i.ct, itemContext("ws", id, item, 1, 1)))).fields.value, value);
}

test("a keying anew stopped half-way (an item's write under the new key refused): the item is carried on as it is opened, with the keys still unsealed here", async () => {
  const r = await rig();
  const { id, item, fresh } = await keyedAnewHalfWay(r);
  const asked = r.host.secureAsked.length;
  assert.equal((await r.ask("vault.open", { item })).plain.fields.value, "ghp_x");
  assert.equal(r.host.secureAsked.length, asked, "the keys unsealed here: the person not asked");
  carriedOn(r, id, item, fresh, "ghp_x");
  r.core.close();
});

test("a keying anew stopped half-way, the app started anew since (no key unsealed): opening the item asks for the box key once, carries it on and opens it", async () => {
  const r = await rig();
  const { id, item, fresh } = await keyedAnewHalfWay(r);
  await r.restart();
  await r.host.time.pass(500);
  assert.deepEqual([r.st.items.get(item)!.version, r.st.items.get(item)!.epoch], [0, 0], "nothing carried on with nobody asked: no key unsealed");
  const asked = r.host.secureAsked.length;
  assert.equal((await r.ask("vault.open", { item })).plain.fields.value, "ghp_x");
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [BOX_KEY], "asked once");
  carriedOn(r, id, item, fresh, "ghp_x");
  r.core.close();
});

test("a member's device that did not key the vault anew (told the new version while an item is still under the earlier key) carries it on as it opens it", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const mine = r.st.boxes.get("ab".repeat(32))!;
  const otherCert = sign({ v: 1 as const, ws: "ws", device: r.other.hex, box: boxPublic(fill(9)), at: 2000 }, TAG.box, r.other);
  r.st.boxes.set(r.other.hex, otherCert);
  r.push("vault-box", otherCert);
  // s2's vault, this person in it, keyed for this device; an item s2's device wrote in it.
  const id = "v_01M4871X3MTC0903ZX5CPB8JH9";
  const [k0, k1] = [fill(11), fill(21)];
  const seal = (c: BoxCert, key: Uint8Array, epoch: number, n: number) => ({ cert: c, wrapped: sealWith(c.box, key, keyContext("ws", id, epoch), fill(n)) });
  const v0 = sign({ v: 1 as const, ws: "ws", id, seq: 0, owner: "s2", name: "Team", members: ["s2", "s1"], epoch: 0, keys: [seal(otherCert, k0, 0, 12), seal(mine, k0, 0, 13)], at: 2000 }, TAG.vault, r.other);
  r.st.vaults.set(id, v0);
  r.push("vault", v0);
  await r.host.time.pass(200);
  const itemId = "i_01JAKEEP000000000000000C4R";
  const plain = { kind: "token", name: "Deploy", fields: { value: "dk_1" }, domains: [], notes: "" };
  const i0 = sign({ v: 1 as const, ws: "ws", vault: id, id: itemId, version: 0, epoch: 0, ct: encryptWith(k0, utf8(JSON.stringify(plain)), itemContext("ws", id, itemId, 0, 0), fill(1, 12)), at: 2000 }, TAG.item, r.other);
  r.st.items.set(itemId, i0);
  r.push("vault-item", i0);
  await r.host.time.pass(200);
  // s2's device keys it anew and stops before writing the item again.
  const v1 = sign({ v: 1 as const, ws: "ws", id, seq: 1, owner: "s2", name: "Team", members: ["s2", "s1"], epoch: 1, keys: [seal(otherCert, k1, 1, 14), seal(mine, k1, 1, 15)], at: 2001 }, TAG.vault, r.other);
  r.st.vaults.set(id, v1);
  r.push("vault", v1);
  await r.host.time.pass(200);
  const asked = r.host.secureAsked.length;
  assert.equal((await r.ask("vault.open", { item: itemId })).plain.fields.value, "dk_1");
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [BOX_KEY], "asked once");
  carriedOn(r, id, itemId, k1, "dk_1");
  r.core.close();
});

test("an item under the earlier key that the lock did not take then (made up by a station, signed by someone not in the vault) is not carried on: still refused, nothing written", async () => {
  const r = await rig();
  const forgedId = "i_01JAKEEP000000000000000F0G";
  const { id, item, fresh } = await keyedAnewHalfWay(r, async (id) => {
    const plain = { kind: "token", name: "x", fields: { value: "planted" }, domains: [], notes: "" };
    const forged = sign({ v: 1 as const, ws: "ws", vault: id, id: forgedId, version: 0, epoch: 0, ct: encryptWith(fill(5), utf8(JSON.stringify(plain)), itemContext("ws", id, forgedId, 0, 0), fill(2, 12)), at: 2000 }, TAG.item, r.other);
    r.st.items.set(forgedId, forged);
    r.push("vault-item", forged);
    await r.host.time.pass(200);
  });
  const forged = r.st.items.get(forgedId)!;
  await fails(r.ask("vault.open", { item: forgedId }), "vault_untrusted");
  assert.equal(r.st.items.get(forgedId), forged, "not written again");
  // (the item its owner's device wrote, carried on as the vault was looked at)
  carriedOn(r, id, item, fresh, "ghp_x");
  assert.equal((await r.ask("vault.open", { item })).plain.fields.value, "ghp_x");
  r.core.close();
});

test("the version kept of an earlier key is let go once the vault's items, read of its station again, show nothing under that key", async () => {
  const r = await rig();
  const { id, item } = await keyedAnewHalfWay(r);
  const kept = heldVault(r).before?.[id]?.["0"];
  assert.deepEqual([kept?.seq, kept?.epoch], [1, 0], "the last version of the earlier key kept, its item under it");
  await r.ask("vault.open", { item });
  // (not as it is carried on: an item another device wrote under that key meanwhile may be told only after)
  assert.equal(heldVault(r).before?.[id]?.["0"]?.seq, 1, "kept until the station is read again");
  r.core.inner.stations.snapshot("ws/st");
  await r.host.time.pass(500, 10);
  assert.equal(heldVault(r).before?.[id], undefined, "let go: nothing under it any more");
  r.core.close();
});

test("a keying anew stopped half-way: the station read again (its connection opened) while the keys are unsealed here carries the item on, nobody asked", async () => {
  const r = await rig();
  const { id, item, fresh } = await keyedAnewHalfWay(r);
  const asked = r.host.secureAsked.length;
  r.core.inner.stations.snapshot("ws/st");
  await r.host.time.pass(500, 10);
  assert.equal(r.host.secureAsked.length, asked, "nobody asked");
  carriedOn(r, id, item, fresh, "ghp_x");
  r.core.close();
});

test("a device taken out of the lock and put back in as the vault is keyed anew without it: given the new key", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const phoneBox = fill(7);
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  // The version keyed anew taken by the station only once let go: the phone back in the lock meanwhile, its
  // certificate published anew (as a device let in again does: vault.ask).
  const gate: { letGo: (() => void) | null } = { letGo: null };
  stationLater(r.host, (req) => {
    if (gate.letGo !== null || req.method !== "PUT" || !req.url.includes("/vault/vaults")) return undefined;
    const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array()));
    if (body.epoch !== 1) return undefined;
    return new Promise((resolve) => (gate.letGo = () => resolve(jsonResponse(200, r.st.reply(req)))));
  });
  grow(r, "device.remove", { id: r.phone.hex });
  r.core.inner.runner.fork(readLock(r.core.inner, "ws"));
  await r.host.time.pass(200, 10);
  assert.ok(gate.letGo !== null, "keyed anew without the phone");
  grow(r, "device", { id: r.phone.hex, sub: "s1", kind: "app", label: "phone", sign_key: r.phone.id });
  r.core.inner.runner.fork(readLock(r.core.inner, "ws"));
  const again = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(phoneBox), at: 5000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, again);
  r.push("vault-box", again);
  await r.host.time.pass(200, 10);
  gate.letGo!();
  stationLater(r.host, () => undefined);
  await r.host.time.pass(2000, 10);
  r.take();
  const v = r.st.vaults.get(id)!;
  assert.equal(v.epoch, 1, "keyed anew");
  assert.ok(v.keys.some((k) => k.cert.device === r.phone.hex), `the phone given the new key: ${JSON.stringify(v.keys.map((k) => k.cert.device.slice(0, 4)))} seq ${v.seq}`);
  r.core.close();
});

test("a version keyed for this device told before the lock that lets it in again: taken as that lock comes", async () => {
  // A device taken out of the lock and let in again: the owner's device gave it the key in a version the station told
  // it before this device had read the lock with itself in it, and that version, not taken by the lock then, was let
  // go; nothing told it again, and the device went without the key until it was started anew (the locks' end to end,
  // round 3, 2026-11-10).
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const mine = r.st.boxes.get("ab".repeat(32))!;
  const otherBox = fill(9);
  const otherCert = sign({ v: 1 as const, ws: "ws", device: r.other.hex, box: boxPublic(otherBox), at: 2000 }, TAG.box, r.other);
  r.st.boxes.set(r.other.hex, otherCert);
  r.push("vault-box", otherCert);
  // s2's vault, this person in it, keyed for s2's device alone so far.
  const id = "v_01M4871X3MTC0903ZX5CPB8JH8";
  const key = fill(11);
  const seal = (c: typeof mine, n: number) => ({ cert: c, wrapped: sealWith(c.box, key, keyContext("ws", id, 0), fill(n)) });
  const v0 = sign({ v: 1 as const, ws: "ws", id, seq: 0, owner: "s2", name: "Team", members: ["s2", "s1"], epoch: 0, keys: [seal(otherCert, 12)], at: 2000 }, TAG.vault, r.other);
  r.st.vaults.set(id, v0);
  r.push("vault", v0);
  await r.host.time.pass(200);
  const team = () => vaults().vaults.find((v: any) => v.id === id);
  assert.equal(team()?.keyed, false);
  // This device taken out of the lock (by the phone, the person's other device), as it is here.
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: "ab".repeat(32) }, r.phone);
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(200);
  // Let in again: the version keyed for it told first, then the lock with it in it.
  const v1 = sign({ v: 1 as const, ws: "ws", id, seq: 1, owner: "s2", name: "Team", members: ["s2", "s1"], epoch: 0, keys: [seal(otherCert, 12), seal(mine, 13)], at: 2001 }, TAG.vault, r.other);
  r.st.vaults.set(id, v1);
  r.push("vault", v1);
  await r.host.time.pass(200);
  grow(r, "device", { id: "ab".repeat(32), sub: "s1", kind: "app", label: "this", sign_key: r.me.signer!.id }, r.phone);
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  assert.equal(team()?.keyed, true, `keyed for this device: ${JSON.stringify(team())}`);
  r.core.close();
});

// A vault waiting to be keyed anew (views/vault.ts `waitingAs`). The owner's decision, 2026-11-10: with the vault's
// station off, a device taken out left the vault gone for everyone (「条目不存在」) until that station was back; the
// devices left now read it meanwhile, and change nothing in it.

/// Vault `id` of `owner`'s (s2, the rig's `other`, by default), this person in it, keyed under `vaultKey` for each of
/// `certs`, and an item of it whose value is `value`, both signed by `by` (s2's device by default); told by the station.
function teamVault(r: Awaited<ReturnType<typeof rig>>, id: string, vaultKey: Uint8Array, certs: BoxCert[], value: string, by: ReturnType<typeof key> = r.other, owner = "s2") {
  const v = sign({ v: 1 as const, ws: "ws", id, seq: 0, owner, name: "Team", members: owner === "s2" ? ["s2", "s1"] : [owner], epoch: 0, keys: certs.map((c, n) => ({ cert: c, wrapped: sealWith(c.box, vaultKey, keyContext("ws", id, 0), fill(30 + n)) })), at: 2000 }, TAG.vault, by);
  const itemId = `i_${id.slice(3)}K`;
  const plain = { kind: "token", name: "Deploy", fields: { value }, domains: [], notes: "" };
  const item = sign({ v: 1 as const, ws: "ws", vault: id, id: itemId, version: 0, epoch: 0, ct: encryptWith(vaultKey, utf8(JSON.stringify(plain)), itemContext("ws", id, itemId, 0, 0), fill(5, 12)), at: 2000 }, TAG.item, by);
  r.st.vaults.set(id, v);
  r.st.items.set(itemId, item);
  r.push("vault", v);
  return { v, item };
}

test("a device taken out while the vault's station takes no write: the devices left list the vault and open its items, change nothing in it and are told the station it waits for; the station back, it is keyed anew and written on", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  // The phone set up and given the key of this person's own vault (unsealed here).
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  assert.ok(r.st.vaults.get(id)!.keys.some((k) => k.cert.device === r.phone.hex));
  // s2's vault, this person a member: keyed for s2's device, this one and the phone.
  const mine = r.st.boxes.get("ab".repeat(32))!;
  const otherCert = sign({ v: 1 as const, ws: "ws", device: r.other.hex, box: boxPublic(fill(9)), at: 2000 }, TAG.box, r.other);
  const team = "v_01M4871X3MTC0903ZX5CPB8JH9";
  const { item: teamItem } = teamVault(r, team, fill(11), [otherCert, mine, phoneCert], "dep_1");
  await r.host.time.pass(500);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const listed = () => vaults().vaults.map((v: any) => v.id).sort();
  assert.deepEqual(listed(), [id, team].sort());
  // The vault's station takes no write (its machine asleep): what is put there waits for it.
  const waiting: (() => void)[] = [];
  const frozen = { on: true };
  stationLater(r.host, (req) => (frozen.on && req.method === "PUT" && req.url.includes("/vault/") ? new Promise((resolve) => waiting.push(() => resolve(jsonResponse(200, r.st.reply(req))))) : undefined));
  // The phone taken out of the lock, the lock read as the cloud tells of it.
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex });
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  r.take();
  assert.ok(waiting.length >= 1, "the owner's device keys its vault anew, the station not taking it yet");
  assert.deepEqual([r.st.vaults.get(id)!.epoch, r.st.vaults.get(team)!.seq], [0, 0]);
  // Both read meanwhile: the owner's own and s2's, of which this person is a member.
  assert.deepEqual(listed(), [id, team].sort(), "listed still");
  // Each row says it waits, and on which station.
  const waits = (v: string) => vaults().vaults.find((row: any) => row.id === v)?.waits;
  assert.deepEqual([waits(id), waits(team)], ["studio", "studio"]);
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  assert.equal((await r.ask("vault.open", { item: teamItem.id })).plain.fields.value, "dep_1");
  const shown = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: team });
  assert.deepEqual(shown().items.map((i: any) => i.id), [teamItem.id]);
  // Nothing changed in either, the station it waits for named.
  const items = r.st.items.size;
  for (const [v, name] of [[id, t("core-misc.vault.personal")], [team, "Team"]] as const) {
    await assert.rejects(r.ask("vault.putItem", { vault: v, plain: { kind: "token", name: "new", fields: { value: "n" } } }), (e: Error & { code?: string }) => {
      assert.equal(e.code, "vault_waiting", e.message);
      assert.equal(e.message, t("core-misc.vault.waiting", { name, station: "studio" }));
      return true;
    });
  }
  await fails(r.ask("vault.deleteItem", { vault: team, item: teamItem.id }), "vault_waiting");
  await fails(r.ask("vault.setLasts", { vault: id, lasts: "once" }), "vault_waiting");
  await fails(r.ask("vault.delete", { vault: id }), "vault_waiting");
  assert.equal(r.st.items.size, items, "nothing written");

  // The station takes writes again: the owner's vault keyed anew (the next epoch, the phone holding no key), shown,
  // its item opened under the new key, and written on.
  frozen.on = false;
  for (const go of waiting.splice(0)) go();
  await r.host.time.pass(1000, 10);
  r.take();
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [1, ["ab".repeat(32)]]);
  assert.equal(r.st.items.get(put.id)!.epoch, 1);
  assert.ok(listed().includes(id));
  assert.ok(!("waits" in vaults().vaults.find((row: any) => row.id === id)), "keyed anew, it waits no more");
  assert.equal(waits(team), "studio", "s2's waits on");
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  const added = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "new", fields: { value: "n" } } });
  assert.equal(r.st.items.get(added.id)!.epoch, 1);
  // s2's waits on: its owner's device, not here, keys it anew.
  await fails(r.ask("vault.putItem", { vault: team, plain: { kind: "token", name: "new", fields: { value: "n" } } }), "vault_waiting");
  assert.equal((await r.ask("vault.open", { item: teamItem.id })).plain.fields.value, "dep_1");
  r.core.close();
});

// The locks' end to end on real stations (side `locks-pion`, 2026-12-07): two devices of the person's, the vault's key in
// hand on each, a third taken out while the station was frozen. Each keyed the vault anew here alone, under the same
// next epoch with a key of its own, and wrote its items again under it; the station back, it took one device's version
// and the other's items, so the item opened with its vault's key on neither (`vault_invalid`, then `vault_untrusted`).
async function splitBrain(resumes: boolean) {
  const d1 = await rig();
  d1.putLock();
  const { made: id } = await d1.ask("vault.setup", {});
  const put = await d1.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  // A third device of the person's, let in and given the key.
  const third = key(fill(99));
  stationReplies(d1.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? d1.lock : d1.st.reply(req)));
  grow(d1, "device", { id: third.hex, sub: "s1", kind: "app", label: "ipad", sign_key: third.id });
  await d1.core.inner.runner.run(readLock(d1.core.inner, "ws"));
  const thirdCert = sign({ v: 1 as const, ws: "ws", device: third.hex, box: boxPublic(fill(98)), at: 3000 }, TAG.box, third);
  d1.st.boxes.set(third.hex, thirdCert);
  d1.push("vault-box", thirdCert);
  await d1.host.time.pass(500);
  // The second (the phone), set up by itself, given the key, its item opened: the key in hand there too.
  const d2 = await secondDevice(d1);
  stationReplies(d2.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? d2.lock : d2.st.reply(req)));
  d1.push("vault-box", d2.st.boxes.get(d1.phone.hex)!);
  await d1.host.time.pass(500);
  const keyed = d1.st.vaults.get(id)!;
  assert.deepEqual(keyed.keys.map((k) => k.cert.device).sort(), ["ab".repeat(32), d1.phone.hex, third.hex].sort());
  d2.push("vault-box", thirdCert);
  d2.push("vault", keyed);
  await d2.host.time.pass(500);
  assert.equal((await d2.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  // The station away (its machine frozen): it answers nothing of the vault.
  d1.st.down.on = true;
  grow(d1, "device.remove", { id: third.hex });
  d2.core.inner.data.put("lock", "ws", d2.lock);
  for (const d of [d1, d2]) await d.core.inner.runner.run(readLock(d.core.inner, "ws"));
  await d1.host.time.pass(2000, 10);
  await d2.host.time.pass(2000, 10);
  const heldOf = (d: typeof d1) => (d.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault> }).vaults[id]!;
  const itemsOf = (d: typeof d1) => d.core.inner.data.record("vaultItems", `ws/${id}`) as Record<string, Item>;
  // Neither keyed it anew here alone: no key of its own under the next epoch, no item written under one.
  for (const d of [d1, d2]) {
    assert.deepEqual([heldOf(d).seq, heldOf(d).epoch], [keyed.seq, 0], "nothing keyed anew here alone");
    assert.equal(itemsOf(d)[put.id]!.epoch, 0, "no item written under a key no station took");
  }
  // A write meanwhile, the key in hand: refused as the vault waits, naming the station (`vault_waiting`), never the
  // keying anew's own refusal.
  await assert.rejects(d1.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "new", fields: { value: "n" } } }), (e: Error & { code?: string }) => {
    assert.equal(e.code, "vault_waiting", e.message);
    assert.equal(e.message, t("core-misc.vault.waiting", { name: t("core-misc.vault.personal"), station: "studio" }));
    return true;
  });
  // The station back, its streams opened again: each reads it as it was and keys the vault anew; one is taken, the
  // other refused (`vault_conflict`) and read again.
  const keyings: number[] = [];
  const held: (() => void)[] = [];
  for (const d of [d1, d2]) {
    stationLater(d.host, (req) => {
      if (req.method !== "PUT" || !req.url.endsWith("/vault/vaults") || JSON.parse(new TextDecoder().decode(req.body!)).epoch !== 1) return undefined;
      return new Promise((resolve) => held.push(() => {
        const said = d.st.reply(req);
        keyings.push(said instanceof Status ? said.code : 200);
        resolve(said instanceof Status ? jsonResponse(said.code, said.body) : jsonResponse(200, said));
      }));
    });
  }
  d1.st.down.on = false;
  // (the streams resumed where they were, `resumed`: an event of the station's log heard, where they go on from; or
  // read afresh, `read`)
  for (const d of [d1, d2]) {
    if (!resumes) continue;
    d.gate.resumes = true;
    d.push("vault-box", thirdCert, "a1.41");
    await d.host.time.pass(100, 10);
  }
  d1.end();
  d2.end();
  for (let n = 0; n < 10 && held.length < 2; n++) {
    await d1.host.time.pass(500, 10);
    await d2.host.time.pass(500, 10);
  }
  for (const d of [d1, d2]) assert.equal(d.streams.at(-1)?.path.includes("since="), resumes, `the stream ${resumes ? "resumed" : "read afresh"}: ${d.streams.at(-1)?.path}`);
  assert.equal(held.length, 2, "each keys it anew as its stream opens again");
  for (const go of held.splice(0)) {
    go();
    await d1.host.time.pass(1000, 10);
    await d2.host.time.pass(1000, 10);
  }
  for (const d of [d1, d2]) stationLater(d.host, () => undefined);
  await d1.host.time.pass(2000, 10);
  await d2.host.time.pass(2000, 10);
  assert.deepEqual(keyings, [200, 409], "one keying anew taken, the other refused");
  const v = d1.st.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch, v.keys.map((k) => k.cert.device).sort()], [keyed.seq + 1, 1, ["ab".repeat(32), d1.phone.hex].sort()], "keyed anew once, without the third");
  assert.equal(d1.st.items.get(put.id)!.epoch, 1, "its item written again under the new key");
  for (const d of [d1, d2]) {
    assert.equal(heldOf(d).sig?.sig, v.sig?.sig, "the version the station took held on each");
    assert.equal((await d.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x", "opens with its vault's key");
  }
  d1.core.close();
  d2.core.close();
}

test("two devices of the person's, the vault's key in hand on each, a third taken out while the station is away: neither keys the vault anew alone; the stations' streams read afresh, one keying anew is taken, the other's refused, and the item opens on both", async () => {
  await splitBrain(false);
});

test("the same, the stations' streams resumed where they were (`resumed`): one keying anew taken, the other's refused, and the item opens on both", async () => {
  await splitBrain(true);
});

test("a vault keyed anew with the workspace's stations not known here (its view not read, or not of its shape): no key kept here alone, the vault waits", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  const keyed = r.st.vaults.get(id)!;
  assert.ok(keyed.keys.some((k) => k.cert.device === r.phone.hex), "the phone given the key");
  for (const broken of [{ stations: undefined }, { stations: "studio" }, { id: "another" , stations: [] }]) {
    const was = r.core.inner.data.shared({ topic: "workspace", workspace: "ws" } as never) as Record<string, unknown>;
    r.core.inner.data.set({ topic: "workspace", workspace: "ws" } as never, { ...was, ...broken });
    // (the station away: a keying anew it could not take is never kept here alone)
    r.st.down.on = true;
    stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
    if (r.lock.entries.every((e) => (e.body as { id?: string })?.id !== r.phone.hex || e.kind !== "device.remove")) grow(r, "device.remove", { id: r.phone.hex });
    await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
    await r.host.time.pass(500, 10);
    const held = (r.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault> }).vaults[id]!;
    assert.deepEqual([held.seq, held.epoch], [keyed.seq, 0], `nothing keyed anew here alone (${JSON.stringify(broken)})`);
    r.core.inner.data.set({ topic: "workspace", workspace: "ws" } as never, was);
  }
  r.core.close();
});

test("a workspace with no station, its vault held on none: keyed anew here alone only where its view says it is this workspace's and lists no station", async () => {
  for (const [view, alone] of [[{}, true], [{ id: undefined }, false], [{ id: "" }, false], [{ id: 123 }, false], [{ id: "another" }, false]] as const) {
    const r = await rig(false, false, {}, { stations: [] });
    r.putLock();
    const { made: id } = await r.ask("vault.setup", {});
    // (the phone's certificate held here, as a station would have brought it; the key given it here alone)
    const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
    const h = r.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> };
    r.core.inner.data.put("vault", "ws", { ...h, boxes: { ...h.boxes, [r.phone.hex]: phoneCert } } as never);
    await r.ask("vault.addDevice", { vault: id, device: r.phone.hex });
    const heldOf = () => (r.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault>; on: Record<string, unknown>; at: Record<string, string> });
    const keyed = heldOf().vaults[id]!;
    assert.ok(keyed.keys.some((k) => k.cert.device === r.phone.hex), "the phone given the key");
    assert.deepEqual([heldOf().on[id], heldOf().at[id]], [undefined, undefined], "held on no station");
    const was = r.core.inner.data.shared({ topic: "workspace", workspace: "ws" } as never) as Record<string, unknown>;
    assert.equal(was.id, "ws");
    r.core.inner.data.set({ topic: "workspace", workspace: "ws" } as never, { ...was, ...view });
    stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
    grow(r, "device.remove", { id: r.phone.hex });
    await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
    await r.host.time.pass(500, 10);
    const v = heldOf().vaults[id]!;
    assert.deepEqual([v.seq, v.epoch], alone ? [keyed.seq + 1, 1] : [keyed.seq, 0], `${JSON.stringify(view)}: ${alone ? "keyed anew here alone" : "nothing keyed anew here alone"}`);
    r.core.close();
  }
});

test("the device taken out reads nothing of a vault waiting to be keyed anew without it", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const mine = r.st.boxes.get("ab".repeat(32))!;
  const otherCert = sign({ v: 1 as const, ws: "ws", device: r.other.hex, box: boxPublic(fill(9)), at: 2000 }, TAG.box, r.other);
  const team = "v_01M4871X3MTC0903ZX5CPB8JHA";
  const { item } = teamVault(r, team, fill(11), [otherCert, mine], "dep_1");
  await r.host.time.pass(500);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.ok(vaults().vaults.some((v: any) => v.id === team));
  // This device taken out of the lock (by the phone, the person's other device), as it is here.
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: "ab".repeat(32) }, r.phone);
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  r.take();
  assert.deepEqual(vaults().vaults, [], "none listed");
  const shown = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: team });
  assert.deepEqual(shown().items, []);
  await fails(r.ask("vault.open", { item: item.id }), "vault_not_signer");
  r.core.close();
});

test("a vault version no lock ever took (signed by a device never in it) is not read as waiting to be keyed anew: not listed, not opened", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const mine = r.st.boxes.get("ab".repeat(32))!;
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  // This person's own, keyed for this device and the phone, signed by a key the lock never named.
  const odd = "v_01M4871X3MTC0903ZX5CPB8JHB";
  const { item } = teamVault(r, odd, fill(11), [mine, phoneCert], "odd_1", key(fill(20)), "s1");
  await r.host.time.pass(500);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.ok(!vaults().vaults.some((v: any) => v.id === odd));
  // The phone taken out: a key of it for a device no longer in the lock, as one waiting would hold.
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex });
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  r.take();
  const heldOdd = (r.core.inner.data.record("vault", "ws") as any).vaults[odd] as Vault;
  assert.equal(waitingAs(r.core.inner, "ws", checkLock(r.lock.entries, 4000), heldOdd), null, "no prefix of the lock took it");
  assert.ok(!vaults().vaults.some((v: any) => v.id === odd), "not listed");
  await fails(r.ask("vault.open", { item: item.id }), "vault_unknown");
  assert.equal(r.st.vaults.get(odd)!.seq, 0, "not keyed anew either");
  r.core.close();
});

test("whether a vault waits to be keyed anew is found once for a lock's entries and its version, not again as it is asked", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const mine = r.st.boxes.get("ab".repeat(32))!;
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  const otherCert = sign({ v: 1 as const, ws: "ws", device: r.other.hex, box: boxPublic(fill(9)), at: 2000 }, TAG.box, r.other);
  const team = "v_01M4871X3MTC0903ZX5CPB8JHC";
  teamVault(r, team, fill(11), [otherCert, mine, phoneCert], "dep_1");
  await r.host.time.pass(500);
  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex });
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  const lock = checkLock(r.lock.entries, 4000);
  const v = (r.core.inner.data.record("vault", "ws") as any).vaults[team] as Vault;
  const was = waitingAs(r.core.inner, "ws", lock, v);
  assert.ok(was !== null, "waiting");
  assert.ok(waitingChecks.count >= 1, "the lock's prefixes checked");
  // (the same version as another object, as what is held is made anew at every change: found by what it is)
  const searched = waitingChecks.count;
  assert.equal(waitingAs(r.core.inner, "ws", lock, { ...v }), was, "the same lock found");
  assert.equal(waitingChecks.count, searched, "no prefix checked again");
  r.core.close();
});

test("certificates coming one upon another while a key is being given: given in turn, the key sealed to the last one's box key in the end", async () => {
  // A certificate heard while the vault's next version was being written for the one before was dropped, and only
  // the next event brought it (review of #3624): now each giving waits for the one under way, and reads anew.
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const [a, b] = [fill(7), fill(8)];
  const certA = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(a), at: 2000 }, TAG.box, r.phone);
  const certB = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(b), at: 2010 }, TAG.box, r.phone);
  const asked = r.host.secureAsked.length;
  r.st.boxes.set(r.phone.hex, certA);
  r.push("vault-box", certA);
  r.st.boxes.set(r.phone.hex, certB);
  r.push("vault-box", certB);
  await r.host.time.pass(1000);
  r.take();
  const v = r.st.vaults.get(id)!;
  const k = v.keys.find((x) => x.cert.device === r.phone.hex)!;
  assert.equal(k.cert.box, boxPublic(b), "the box key it has now");
  assert.equal(openSeal(b, k.wrapped, keyContext("ws", id, 0)).length, 32);
  assert.equal(r.host.secureAsked.length, asked);
  r.core.close();
});

test("a device an admin put in the lock under the person's name is no one's: given no key, prompted for nowhere, and what it signs counts for nothing", async () => {
  // An admin adds devices under any member's name with no code typed (lock-check.ts `device`): one under the owner's
  // name, signing with a key of the admin's own, was given the vault's key as its certificate came (review of #3624),
  // then waited on a prompt for one tap (2026-11-04: and it signed as the owner, in the lock and the vault). Now only
  // a person's own devices count: one an admin puts in after their first is in the lock, and is given nothing.
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const prompts = await r.watch(2, { topic: "lockPrompts" });
  grow(r, "member", { sub: "s2", email: "b@x.com", role: "admin" });
  const evil = key(fill(13));
  grow(r, "device", { id: evil.hex, sub: "s1", kind: "app", label: "iPhone", sign_key: evil.id }, r.other);
  const checked = checkLock(r.lock.entries as Entry[], 4000);
  assert.deepEqual([checked.devices.get(evil.hex)?.own, checked.devices.get(r.phone.hex)?.own], [false, true]);
  // What it signs as the owner keeps the chain going and changes nothing: no one made an owner, the lock still on.
  grow(r, "member", { sub: "s2", email: "b@x.com", role: "owner" }, evil);
  grow(r, "disable", {}, evil);
  const after = checkLock(r.lock.entries as Entry[], 4000);
  assert.deepEqual([after.members.get("s2"), after.disabled], ["admin", false]);
  const evilCert = sign({ v: 1 as const, ws: "ws", device: evil.hex, box: boxPublic(fill(14)), at: 2000 }, TAG.box, evil);
  r.st.boxes.set(evil.hex, evilCert);
  r.push("vault-box", evilCert);
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual([r.st.vaults.get(id)!.seq, vaults().vaults[0].missing, prompts().asks.length], [0, 0, 0], "not given, not waiting");
  // Not given as the person asks either.
  assert.deepEqual(await r.ask("vault.addDevice", { vault: id, device: evil.hex }), { added: 0 });
  // The owner's own phone, added by themselves: given at once, as before.
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2001 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(r.st.vaults.get(id)!.keys.map((k) => k.cert.device).sort(), ["ab".repeat(32), r.phone.hex].sort());
  for (const k of r.st.vaults.get(id)!.keys) assert.ok(signedOk(k.cert, TAG.box) && !("sub" in k.cert), "each certificate as its device signed it");
  r.core.close();
});

test("a station that lacks this device's certificate (one added since this device was set up) is brought it as it is read", async () => {
  // A request a station made without it could be approved on no page of this device (2026-11-03: 「此申请提出时此设备
  // 尚未开启密钥库」): the station seals what its agents ask to keep to the certificates it holds.
  const r = await rig(false, true);
  r.putLock();
  await r.ask("vault.setup", {});
  const mine = r.st.boxes.get("ab".repeat(32))!;
  assert.deepEqual(r.st2.boxes.get("ab".repeat(32)), mine);
  r.st2.boxes.delete("ab".repeat(32));
  // The vaults page opened: every station read, the second given the certificate it lacks.
  await r.watch(3, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  assert.deepEqual(r.st2.boxes.get("ab".repeat(32)), mine);
  r.core.close();
});

test("a vault of one's own deleted: its last version sealed to no one, brought to every station; the person asked when it holds secrets", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: empty } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(1000);
  assert.ok(r.st2.vaults.get(empty), "copied to the other station");
  // Empty: deleted as it is asked, nobody asked again.
  const asked = r.host.secureAsked.length;
  assert.deepEqual(await r.ask("vault.delete", { vault: empty }), { deleted: empty });
  assert.equal(r.host.secureAsked.length, asked);
  await r.host.time.pass(1000);
  r.take();
  const last = r.st.vaults.get(empty)!;
  assert.ok(signedOk(last, TAG.vault));
  assert.deepEqual([last.deleted, last.seq, last.epoch, last.keys, last.recovery], [true, 1, 1, [], undefined]);
  assert.deepEqual(r.st2.vaults.get(empty), last, "the other station brought it too");
  assert.deepEqual(vaults().vaults, []);
  await fails(r.ask("vault.putItem", { vault: empty, plain: { kind: "token", name: "x", fields: { value: "y" } } }), "vault_unknown");
  await fails(r.ask("vault.delete", { vault: empty }), "vault_unknown");
  // Read again from the stations (a page shown anew): still gone.
  await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: empty });
  await r.host.time.pass(1000);
  assert.deepEqual(vaults().vaults, []);

  // One holding a secret: the person asked first; their no keeps it.
  const { id } = await r.ask("vault.create", { name: "Work" });
  await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  assert.equal(vaults().vaults[0].items, 1);
  r.host.secureRefused = true;
  await fails(r.ask("vault.delete", { vault: id }), "user_cancelled");
  assert.equal(r.st.vaults.get(id)!.deleted, undefined);
  r.host.secureRefused = false;
  await r.ask("vault.delete", { vault: id });
  assert.match(r.host.secureAsked.at(-1)?.reason ?? "", /Work/);
  assert.equal(r.st.vaults.get(id)!.deleted, true);
  assert.deepEqual(vaults().vaults, []);
  r.core.close();
});

test("an item a station keeps back (no longer listed, or given at an older version) is shown here still and brought back to it; a device that held none of it sees it from the other station", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "Slack", fields: { value: "xoxp-1" } } });
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "Slack", fields: { value: "xoxp-2" } } });
  await r.host.time.pass(1000);
  const latest = r.st.items.get(put.id)!;
  assert.deepEqual(r.st2.items.get(put.id), latest);
  // Its host keeps it back: lists it no more.
  r.st.items.delete(put.id);
  const shown = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  await r.host.time.pass(1000);
  assert.deepEqual(shown().items.map((x: any) => x.id), [put.id], "held here, shown still");
  assert.deepEqual(r.st.items.get(put.id), latest, "brought back to the station that kept it back");
  // A device that holds nothing of the vault yet (this one, its records gone): the host gives the older version, the
  // other station the latest; the latest is the one held.
  r.st.items.set(put.id, { ...latest, version: 0 });
  r.core.inner.data.forgetRecord("vault", "ws");
  r.core.inner.data.forgetRecord("vaultItems", `ws/${id}`);
  // (the vaults page shown: the stations read again)
  await r.watch(3, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(1000);
  assert.deepEqual(shown().items.map((x: any) => x.id), [put.id]);
  const opened = await r.ask("vault.open", { item: put.id });
  assert.equal(opened.plain.fields.value, "xoxp-2", "the latest version, as the other station holds it");
  r.core.close();
});

test("a vault made on one station is copied to the workspace's others, so an agent on any of them may ask for its secrets", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "Slack", fields: { value: "xoxp-1" } }, listing: { name: "slack", kind: "token", modes: ["proxy"], hosts: ["slack.com"] } });
  await r.host.time.pass(1000);
  r.take();
  // Written on its host; the same versions on the other, brought as copies.
  assert.equal(r.st.vaults.get(id)!.seq, 0);
  assert.deepEqual(r.st2.vaults.get(id), r.st.vaults.get(id));
  assert.deepEqual(r.st2.items.get(put.id), r.st.items.get(put.id));
  assert.equal(vaults().vaults[0].stationName, "studio", "its host is still the station it was made on");
  // Changed: the next version written on the host only, then brought to the other.
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "Slack", fields: { value: "xoxp-2" } }, listing: { name: "slack", kind: "token", modes: ["proxy"], hosts: ["slack.com"] } });
  await r.host.time.pass(1000);
  assert.equal(r.st.items.get(put.id)!.version, 1);
  assert.equal(r.st2.items.get(put.id)!.version, 1);
  // A copy behind (the station was away when it changed): read, it is brought the latest; an older copy changes nothing.
  r.st2.items.set(put.id, { ...r.st2.items.get(put.id)!, version: 0 });
  // (A page shown has the stations read again.)
  await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  await r.host.time.pass(1000);
  assert.equal(r.st2.items.get(put.id)!.version, 1);
  assert.equal(r.st.items.get(put.id)!.version, 1);
  // An agent on the other station asks: approved here, sealed to that station's keeper, the grant sent there.
  const keeper = fill(6);
  r.st2.requests.push({ id: "r_9", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "sync slack", hosts: ["slack.com"], box: boxPublic(keeper), at: 1, status: "pending" });
  await r.watch(3, { topic: "vaultUses", workspace: "ws", vault: id, item: put.id });
  await r.host.time.pass(1000);
  r.take();
  assert.deepEqual(vaults().requests.map((q: any) => q.id), ["r_9"]);
  await r.ask("vault.approve", { request: "r_9", scope: "once" });
  assert.deepEqual([r.st.grants.length, r.st2.grants.length], [0, 1]);
  const grant = r.st2.grants[0] as any;
  assert.equal(JSON.parse(new TextDecoder().decode(openSeal(keeper, grant.secret, grantContext("ws", "r_9")))).fields.value, "xoxp-2");
  r.core.close();
});

test("a station gone silent (its machine asleep) is not waited on: a device set up on the one that answers", async () => {
  const r = await rig(false, true);
  r.putLock();
  // st2 asked, it never answers: no answer, no close.
  stationLater(r.host, (req) => (req.headers.some(([k, v]) => k === "x-test-station" && v === "st2") ? new Promise(() => {}) : undefined));
  const setup = await r.ask("vault.setup", {});
  assert.ok(r.st.boxes.get(setup.device), "published on the station that answered");
  r.core.close();
});

test("two versions of one seq, written on two stations at once: the one every station keeps is shown here and brought to the other", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(1000);
  const { sig: _, ...rest } = r.st.vaults.get(id)!;
  const a = sign({ ...rest, seq: 1, lasts: "hour" as const, at: rest.at + 1 }, TAG.vault, r.me.signer!);
  const b = sign({ ...rest, seq: 1, lasts: "once" as const, at: rest.at + 1 }, TAG.vault, r.me.signer!);
  const kept = rules.vault_supersedes_js(a, b) ? a : b;
  r.st.vaults.set(id, a);
  r.st2.vaults.set(id, b);
  // (a page shown has the stations read again)
  await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  await r.host.time.pass(2000);
  r.take();
  assert.deepEqual([r.st.vaults.get(id), r.st2.vaults.get(id)], [kept, kept], "both stations hold the one kept");
  assert.equal(vaults().vaults.length, 1);
  r.core.close();
});

test("a web page keeps no keys: the vault is refused there", async () => {
  const r = await rig(true);
  r.putLock();
  await fails(r.ask("vault.setup", {}), "vault_unavailable");
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().available, false);
  r.core.close();
});

test("a web page asked to keep an SSH key the person types in, no safe mode: its card is answered elsewhere, and turning it down here says the web app keeps no keys", async () => {
  // (2026-11-19, a web page drew 存入 / 不存 on such a card and 不存 failed with words naming only two apps)
  const save = { kind: "ssh_key", name: "deploy key", modes: ["file"], hosts: [], typed: true };
  const card = { type: "options", options: [], vault: { request: "r_k", name: "deploy key", mode: "file", reason: "部署", hosts: [], save } };
  const r = await rig(true, false, { "GET /threads/7/entries?limit=50": { last: 2, entries: [entry(1, "存一个 SSH 私钥"), { ...entry(2, "存一个 SSH 私钥"), authorKind: "agent", author: "k1", card }] } });
  // No safe mode: no workspace lock here, the station's plain library open.
  r.st.plainLock.on = false;
  const request = { id: "r_k", ws: "ws", vault: "", item: "i_k", session: "k1", chat: "7", mode: "file", reason: "部署", box: "", at: 1, status: "pending", owner: "me@example.com", save } as unknown as Request;
  r.st.requests.push(request);
  r.push("vault-request", request);
  const chat = await r.watch(1, { topic: "chat", station: "ws/st", thread: 7 });
  const vaults = await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(chat().messages.filter((m: any) => m.card?.vaultAsk).map((m: any) => [m.card.vault, m.card.vaultAsk.answer]), [["r_k", "elsewhere"]]);
  assert.equal(vaults().available, false);
  // (what to do next said: the app, which keeps keys)
  await assert.rejects(r.ask("vault.deny", { request: "r_k" }), (e: Error & { code?: string }) => {
    assert.deepEqual([e.code, e.message], ["vault_unavailable", "网页版不保管密钥，请在 still.fail 客户端中处理"]);
    return true;
  });
  r.core.close();
});

test("a station without the lock pinned holds no vault, and says so; the vault is turned on and written here all the same, and brought to it once it holds the lock", async () => {
  const r = await rig();
  r.putLock();
  r.st.locked.on = false;
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  assert.deepEqual(vaults().refused, [{ station: "st", name: "studio", code: "vault_needs_lock" }]);
  // Turned on here: the recovery words, one's own vault made, kept on this device alone for now.
  const setup = await r.ask("vault.setup", {});
  assert.equal(setup.words.split(" ").length, 24);
  assert.deepEqual(setup.stations, [], "no station took the certificate");
  assert.ok(setup.made, "one's own vault made");
  assert.deepEqual([r.st.vaults.size, r.st.items.size, r.st.boxes.size], [0, 0, 0], "nothing on the station yet");
  const put = await r.ask("vault.putItem", { vault: setup.made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  assert.equal(vaults().vaults.length, 1);
  // The station pins the lock and is read again (a page shown): this device's certificate, the vault and its item
  // brought to it, as copies; only ciphertext.
  r.st.locked.on = true;
  await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: setup.made });
  await r.host.time.pass(1000);
  r.take();
  assert.deepEqual(vaults().refused, []);
  assert.equal(r.st.boxes.get(setup.device)?.recovery, recoveryPair(fromWords(setup.words)).pub);
  const v = r.st.vaults.get(setup.made)!;
  assert.ok(signedOk(v, TAG.vault));
  assert.deepEqual([v.seq, v.keys.map((k) => k.cert.device)], [0, [setup.device]]);
  const item = r.st.items.get(put.id)!;
  assert.equal(item.version, 0);
  const vaultKey = openSeal(recoveryPair(fromWords(setup.words)).priv, v.recovery!, keyContext("ws", v.id, 0));
  assert.equal(JSON.parse(new TextDecoder().decode(decrypt(vaultKey, item.ct, itemContext("ws", v.id, item.id, 0, 0)))).fields.value, "ghp_x");
  assert.ok(!JSON.stringify([...r.st.vaults.values(), ...r.st.items.values(), ...r.st.boxes.values()]).includes("ghp_x"), "no plaintext there");
  // Written on now as on any station: the next version taken there.
  await r.ask("vault.putItem", { vault: setup.made, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } });
  assert.equal(r.st.items.get(put.id)!.version, 1);
  r.core.close();
});

test("a station taken out of the workspace is not shown as refusing the vault, though what it refused is still held here", async () => {
  const r = await rig();
  r.putLock();
  r.st.locked.on = false;
  // (held from before it was taken out: nothing reads it again to say otherwise)
  r.core.inner.data.put("vault", "ws", { refused: { ["ab".repeat(32)]: "vault_needs_lock" }, keeps: [] });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  assert.deepEqual(vaults().refused, [{ station: "st", name: "studio", code: "vault_needs_lock" }]);
  r.core.close();
});

test("a station that refused the vault (no lock pinned) and is since updated: once it takes this device's certificate, after another took it first, it is refused no more and brought the vault and its items", async () => {
  const r = await rig(false, true);
  r.putLock();
  r.st2.locked.on = false;
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  assert.deepEqual(vaults().refused, [{ station: "st2", name: "mini", code: "vault_needs_lock" }]);
  const setup = await r.ask("vault.setup", {});
  assert.deepEqual(setup.stations, ["st"]);
  const put = await r.ask("vault.putItem", { vault: setup.made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  assert.deepEqual([r.st2.vaults.size, r.st2.items.size], [0, 0]);
  // Updated: it pins the lock now, and answers the certificate after the first station did.
  r.st2.locked.on = true;
  const gate: { letGo: (() => void) | null } = { letGo: null };
  stationLater(r.host, (req) => {
    if (gate.letGo !== null || req.method !== "PUT" || !req.url.includes("/vault/boxes") || !req.headers.some(([k, v]) => k === "x-test-station" && v === "st2")) return undefined;
    return new Promise((resolve) => (gate.letGo = () => resolve(jsonResponse(200, r.st2.reply(req)))));
  });
  assert.deepEqual(await r.ask("vault.ask", {}), { asked: 1 }, "answered once the first took it");
  assert.deepEqual(vaults().refused, [{ station: "st2", name: "mini", code: "vault_needs_lock" }], "refused still, till it takes it");
  gate.letGo!();
  stationLater(r.host, () => undefined);
  await r.host.time.pass(1000);
  r.take();
  assert.deepEqual(vaults().refused, []);
  assert.ok(r.st2.boxes.get(setup.device));
  assert.equal(r.st2.vaults.get(setup.made)?.seq, 0);
  assert.equal(r.st2.items.get(put.id)?.version, 0);
  r.core.close();
});

test("a workspace with no station at all: the vault turned on, written, opened and deleted from on this device alone, kept as the app starts anew", async () => {
  const r = await rig(false, false, {}, { stations: [] });
  r.putLock();
  const setup = await r.ask("vault.setup", {});
  assert.equal(setup.words.split(" ").length, 24);
  assert.deepEqual(setup.stations, []);
  assert.ok(setup.made);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().setUp, true);
  assert.deepEqual(vaults().vaults.map((v: any) => v.id), [setup.made]);
  const put = await r.ask("vault.putItem", { vault: setup.made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  await r.ask("vault.putItem", { vault: setup.made, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } });
  const gone = await r.ask("vault.putItem", { vault: setup.made, plain: { kind: "token", name: "npm", fields: { value: "npm_x" } } });
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_y");
  await r.ask("vault.deleteItem", { vault: setup.made, item: gone.id });
  const shown = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: setup.made });
  assert.deepEqual(shown().items.map((i: any) => i.id), [put.id]);
  assert.deepEqual([r.st.vaults.size, r.st.items.size, r.st.boxes.size], [0, 0, 0], "no station asked");
  // The app started anew: what this device keeps (its database, its box key) opens it as before.
  await r.restart();
  const again = await r.watch(3, { topic: "vaultItems", workspace: "ws", vault: setup.made });
  assert.deepEqual(again().items.map((i: any) => i.id), [put.id]);
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_y");
  await fails(r.ask("vault.open", { item: gone.id }), "vault_unknown");
  r.core.close();
});

test("the vault's station offline: written here at once, backed up on the other station online, and brought the latest as it is back; only ciphertext there", async () => {
  const r = await rig(false, true);
  r.putLock();
  const setup = await r.ask("vault.setup", {});
  const id = setup.made;
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  const gone = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "npm", fields: { value: "npm_x" } } });
  await r.host.time.pass(1000);
  assert.equal(r.st2.items.get(put.id)?.version, 0, "copied to the other station");
  // The vault's host goes offline: every write taken here at once, the other station given it as copies.
  r.st.down.on = true;
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } });
  await r.ask("vault.setLasts", { vault: id, lasts: "once" });
  await r.ask("vault.deleteItem", { vault: id, item: gone.id });
  await r.host.time.pass(1000);
  r.take();
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_y");
  assert.equal(vaults().vaults[0].id, id);
  assert.deepEqual([r.st.vaults.get(id)!.seq, r.st.items.get(put.id)!.version, r.st.items.get(gone.id)!.deleted], [0, 0, undefined], "the offline station unchanged");
  assert.deepEqual([r.st2.vaults.get(id)!.seq, r.st2.vaults.get(id)!.lasts, r.st2.items.get(put.id)!.version, r.st2.items.get(gone.id)!.deleted], [1, "once", 1, true], "backed up on the station online");
  // Back online and read again (a page shown): brought the latest, as copies.
  r.st.down.on = false;
  await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  await r.host.time.pass(1000);
  r.take();
  assert.deepEqual(r.st.vaults.get(id), r.st2.vaults.get(id));
  assert.deepEqual(r.st.items.get(put.id), r.st2.items.get(put.id));
  assert.deepEqual(r.st.items.get(gone.id), r.st2.items.get(gone.id));
  for (const st of [r.st, r.st2]) {
    const there = JSON.stringify([...st.vaults.values(), ...st.items.values(), ...st.boxes.values()]);
    assert.ok(!there.includes("ghp_") && !there.includes("npm_x"), "no plaintext there");
  }
  // Written on its host again as before: the next version taken there.
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_z" } } });
  assert.equal(r.st.items.get(put.id)!.version, 2);
  r.core.close();
});

test("a vault made and deleted while no station took it is brought to none; one a station held, deleted offline, is deleted there as it is back", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.ok(r.st.vaults.get(id));
  r.st.down.on = true;
  const { id: temp } = await r.ask("vault.create", { name: "Temp" });
  await r.ask("vault.delete", { vault: temp });
  await r.ask("vault.delete", { vault: id });
  assert.equal(r.st.vaults.get(id)!.deleted, undefined, "offline: unchanged there");
  // Back and read again: the vault it held deleted there; the one it never held not brought, not even deleted.
  r.st.down.on = false;
  const puts: string[] = [];
  stationReplies(r.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/vaults")) puts.push(JSON.parse(new TextDecoder().decode(req.body!)).id);
    return r.st.reply(req);
  });
  await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  await r.host.time.pass(1000);
  assert.equal(r.st.vaults.get(id)!.deleted, true);
  assert.equal(r.st.vaults.has(temp), false);
  assert.ok(!puts.includes(temp), "no deletion sent for a vault the station never held");
  r.core.close();
});

test("a station's conflict or refusal by the rules is no offline: the write fails, nothing kept as if written", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  // Another device wrote the next version there meanwhile: a conflict, the station's version read and held.
  const { sig: _, ...rest } = r.st.items.get(put.id)!;
  const theirs = sign({ ...rest, version: 1 }, TAG.item, r.me.signer!);
  r.st.items.set(put.id, theirs);
  await fails(r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } }), "vault_conflict");
  const kept = () => (r.core.inner.data.record("vaultItems", `ws/${id}`) as Record<string, Item>)[put.id]!;
  assert.deepEqual([kept().version, kept().ct], [1, theirs.ct], "the station's version held, not this write");
  // Refused as invalid: an item and a vault's version.
  stationReplies(r.host, (req) => (req.method === "PUT" && /\/vault\/(items|vaults)$/.test(req.url) ? status(400, { error: "invalid", code: "vault_invalid" }) : r.st.reply(req)));
  await fails(r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "npm", fields: { value: "npm_x" } } }), "vault_invalid");
  assert.equal(Object.keys(r.core.inner.data.record("vaultItems", `ws/${id}`) as object).length, 1, "no item kept");
  await fails(r.ask("vault.setLasts", { vault: id, lasts: "once" }), "vault_invalid");
  assert.deepEqual([(r.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault> }).vaults[id]!.seq, r.st.vaults.get(id)!.seq], [0, 0]);
  r.core.close();
});

/// The rig with no safe mode: no workspace lock anywhere, station `S` (the station's own code, lockStation) keeping
/// the person logs brought to it. `begun`: s1's own lock begun with this device on it (signing as this app's signer),
/// pinned here and kept at `S`; else none of theirs anywhere, as for someone who never turned anything on.
async function ownRig(o: { begun: boolean }) {
  const r = await rig(false, false, {}, { stations: [{ id: S, name: "studio", online: true, last_seen: null }] });
  const st = await lockStation(r, false);
  if (o.begun) {
    const seed = fill(0x51);
    const own = [signOn(seed, "person:s1", [], "genesis", { sub: "s1", device: { key: key(seed).id, id: "ab".repeat(32), label: "this", sign_key: r.me.signer!.id } })];
    await st.keepLog(own);
    r.host.storage.set(`personal-lock-${hex(utf8("s1"))}`, utf8(JSON.stringify(own)));
    r.host.storage.set("personal-signer-id", utf8(key(seed).id));
    r.host.secure.set("personal-signer", { value: seed, user: true });
  }
  stationLater(r.host, (req) => st.routed(req));
  stationReplies(r.host, (req) => r.st.reply(req));
  await r.restart();
  // (this device's endpoint, as its mesh says it: what its own lock names it by as it is begun)
  r.core.inner.mesh = () => Effect.succeed({ deviceId: () => "ab".repeat(32), sign: () => ({ publicKey: new Uint8Array(32), signature: new Uint8Array(64) }), link: () => Effect.fail(CoreError.plainly("mesh", "no station link here")) } as never);
  await r.core.inner.runner.run(Effect.ignore(r.core.inner.adb.personal().refresh("s1")));
  await r.host.time.pass(500, 10);
  r.take();
  // (the same object: `restart` gives it the core started anew)
  return Object.assign(r, { station: st });
}

test("no safe mode: the vault is the person's own, encrypted; 开启 begins their own lock with this device on it, the vault in one press, and what a station kept unencrypted from before moved into it and deleted there", async () => {
  const r = await ownRig({ begun: false });
  // What a station kept of the plain library from before, as one keeps it.
  r.st.plain.set("i_01JAPLAIN000000000000OLD1", { id: "i_01JAPLAIN000000000000OLD1", version: 0, kind: "token", name: "GitHub", fields: { value: "ghp_x" }, notes: "", listing: { name: "GitHub", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] }, at: 1000, owner: "a@x.com" });
  // (the same secret kept twice: moved in as one item)
  r.st.plain.set("i_01JAPLAIN000000000000OLD2", { ...r.st.plain.get("i_01JAPLAIN000000000000OLD1"), id: "i_01JAPLAIN000000000000OLD2" });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  // Not safe mode, no lock of theirs: 开启 offered, the plain library shown nowhere.
  assert.deepEqual([vaults().locked, vaults().canSign, vaults().setUp, vaults().plain, vaults().plainLeft], [false, true, false, undefined, 2]);
  // Nothing plain is written any more.
  await fails(r.ask("vault.putItem", { vault: "plain", plain: { kind: "token", name: "x", fields: { value: "y" } } }), "vault_locked");
  const setup = await r.ask("vault.setup", {});
  assert.equal(setup.words.split(" ").length, 24, "the recovery words, the first time");
  // Their own lock begun, this device on it with its signer, kept at the station.
  assert.equal(r.core.inner.adb.personal().standing("s1"), "member");
  assert.equal((await r.station.c.personChainsOf("s1")).length, 1, "the station keeps their lock");
  const v = r.st.vaults.get(setup.made)!;
  assert.deepEqual([v.owner, v.members, v.keys.map((k) => k.cert.device)], ["s1", ["s1"], ["ab".repeat(32)]]);
  // What was plain moved in, its key in hand (nobody asked again), and deleted where it was.
  assert.deepEqual(["i_01JAPLAIN000000000000OLD1", "i_01JAPLAIN000000000000OLD2"].map((id) => r.st.plain.get(id).deleted), [true, true]);
  assert.deepEqual([...r.st.items.values()].map((i) => [i.vault, i.listing?.name]), [[setup.made, "GitHub"]]);
  assert.deepEqual([vaults().locked, vaults().canSign, vaults().setUp, vaults().plainLeft, vaults().vaults.length], [false, true, true, undefined, 1]);
  r.core.close();
});

test("no safe mode, a station from before that keeps no vault: what it keeps unencrypted stays there, its agents listing it still, the person told to update it; updated, moved and deleted (FB-70)", async () => {
  const r = await ownRig({ begun: false });
  const OLD = "i_01JAPLAIN000000000000OLD1";
  r.st.plain.set(OLD, { id: OLD, version: 0, kind: "token", name: "GitHub", fields: { value: "ghp_x" }, notes: "", listing: { name: "GitHub", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] }, at: 1000, owner: "a@x.com" });
  // (the same secret kept twice in the library: one item of the vault)
  const TWIN = "i_01JAPLAIN000000000000OLD2";
  r.st.plain.set(TWIN, { ...r.st.plain.get(OLD), id: TWIN });
  const opened = () => r.host.requests.filter((q) => q.url.includes("/vault/plain/item")).length;
  // (a station from before #7390: without safe mode it holds no vault, `vault_needs_lock`, and lists the plain library alone)
  r.st.locked.on = false;
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  r.take();
  assert.equal(vaults().plainLeft, 2);
  const setup = await r.ask("vault.setup", {});
  assert.equal(r.st.vaults.size, 0, "the station took no vault");
  // Its vault made on this device alone: the plain item not deleted where it was, so that station's agents list it still.
  assert.deepEqual([OLD, TWIN].map((id) => r.st.plain.get(id).deleted === true), [false, false]);
  assert.deepEqual([vaults().setUp, vaults().plainLeft, vaults().refused.map((x: { code: string }) => x.code)], [true, 2, ["station_old"]]);
  // 加密 pressed: refused, saying what to do; still nothing deleted, and once that station is found to keep no copy,
  // its other item is not opened again.
  const before = opened();
  await fails(r.ask("vault.migrate", {}), "vault_no_station");
  assert.equal(opened() - before, 1);
  assert.deepEqual([OLD, TWIN].map((id) => r.st.plain.get(id).deleted === true), [false, false]);
  // The station updated: its vault brought to it, the item moved in and only then deleted where it was.
  r.st.locked.on = true;
  await r.ask("vault.migrate", {});
  assert.deepEqual([...r.st.items.values()].map((i) => [i.vault, i.listing?.name]), [[setup.made, "GitHub"]]);
  assert.deepEqual([OLD, TWIN].map((id) => r.st.plain.get(id).deleted === true), [true, true]);
  assert.equal(vaults().plainLeft, undefined);
  r.core.close();
});

test("no safe mode: one whose own lock is begun signs and reads the vault by it as in safe mode; a secret to keep turned down before any vault is on, with nothing to sign by but this app", async () => {
  const r = await ownRig({ begun: true });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual([vaults().locked, vaults().canSign, vaults().setUp], [false, true, false]);
  const { made } = await r.ask("vault.setup", {});
  await r.ask("vault.putItem", { vault: made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "GitHub", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  await r.ask("vault.lock", {});
  // An agent asks: approved as a vault's request, sealed and signed (the box key read, the person asked).
  const asked = r.host.secureAsked.length;
  const [item] = [...r.st.items.values()];
  r.st.requests.push({ id: "r_1", ws: "ws", vault: made, item: item!.id, session: "ember:s", chat: "", mode: "proxy", reason: "ci", hosts: ["api.github.com"], box: boxPublic(fill(21)), at: 1000, status: "pending" } as Request);
  await r.ask("vault.approve", { request: "r_1", scope: "once" });
  assert.equal(r.st.grants.length, 1, "a signed grant");
  assert.ok(r.host.secureAsked.slice(asked).some((a) => a.key === BOX_KEY), "the box key read, the person asked");
  assert.equal(r.st.plain.size, 0);
  r.core.close();

  // Someone with no lock of their own turning down a secret an agent asks to keep: signed by this app, no vault on.
  const n = await ownRig({ begun: false });
  n.st.requests.push({ id: "r_k", ws: "ws", vault: "", item: "i_01JAKEEP0000000000000P1A1N", session: "ember:s", chat: "", mode: "env", reason: "slack", box: "", at: 1000, status: "pending", owner: "a@x.com", save: { kind: "token", name: "Slack", modes: ["env"], hosts: [] } } as Request);
  await n.ask("vault.deny", { request: "r_k" });
  assert.equal(n.st.denials.length, 1);
  assert.ok(signedOk(n.st.denials[0] as never, TAG.deny), "signed by this app's signer");
  assert.equal(n.core.inner.adb.personal().standing("s1"), "none", "nothing begun for it");
  n.core.close();
});

/// FB-147: no safe mode, s1's own lock pinned here (`ownRig` begun), every station answering this device's box
/// certificate as `PUT /vault/boxes` gives `answer` (a refusal by its rules or lock, or none reached); what this
/// device holds of the vault here.
async function boxesAnswered(answer: () => unknown) {
  const r = await ownRig({ begun: true });
  const put = { n: 0 };
  stationReplies(r.host, (req) => {
    if (new URL(req.url).pathname.endsWith("/vault/boxes") && req.method === "PUT") {
      put.n++;
      return answer();
    }
    return r.st.reply(req);
  });
  const heldOf = () => (r.core.inner.data.record("vault", "ws") ?? {}) as { boxes?: Record<string, unknown> };
  return Object.assign(r, { put, heldOf });
}

test("FB-147 no safe mode, the stations refusing this device's certificate by their rules or lock: 开启 says that refusal, nothing kept here to show this device set up, and 保存 not offered", async () => {
  const r = await boxesAnswered(() => status(400, { error: "the box certificate's device is not an app device in the lock", code: "vault_invalid" }));
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await fails(r.ask("vault.setup", {}), "vault_invalid");
  await r.host.time.pass(300);
  assert.ok(r.put.n > 0, "the station asked");
  assert.deepEqual(Object.keys(r.heldOf().boxes ?? {}), [], "nothing kept to show this device set up");
  assert.equal(vaults().setUp, false);
  assert.equal(askAnswers(r.core.inner, "ws", [{ request: "", save: true }])[0]!.answer, "setUp", "保存 not offered");
  r.core.close();
});

test("FB-147 no safe mode, no station reached as this device's certificate is published: kept here to bring each as it is next read", async () => {
  const r = await boxesAnswered(() => status(503, { error: "busy" }));
  await r.ask("vault.setup", {});
  await r.host.time.pass(300);
  assert.ok(r.put.n > 0, "the station asked");
  assert.notEqual(Object.keys(r.heldOf().boxes ?? {}).length, 0, "kept here, to bring later");
  r.core.close();
});

test("a file kept: its bytes in base64 under its name; opened, shown as its text, or as binary and its size; too big, refused; one an agent asks for, picked on its card", async () => {
  const r = await rig();
  r.putLock();
  const { made } = await r.ask("vault.setup", {});
  const b64 = (b: Uint8Array | string) => Buffer.from(b).toString("base64");
  const yaml = "apiVersion: v1\nkind: Config\n";
  const put = await r.ask("vault.putItem", { vault: made, plain: { kind: "file", name: "集群", fields: { content: b64(yaml), filename: "config" } }, listing: { name: "集群", kind: "file", modes: ["file"], hosts: [], env: "KUBECONFIG" } });
  const shown = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: made });
  assert.deepEqual(shown().items.map((i: any) => [i.kindText, i.agentText, i.lineText]), [["文件", "允许 agent 申请 · 文件", "文件 · KUBECONFIG"]]);
  assert.deepEqual(shown().items[0].shut.map((f: any) => f.label), ["文件名", "内容"]);
  const opened = await r.ask("vault.open", { item: put.id });
  assert.deepEqual([opened.kindText, opened.shown], ["文件", [
    { key: "filename", label: "文件名", value: "config", secret: false, mono: false },
    { key: "content", label: "内容", value: yaml, secret: true, mono: true },
  ]]);
  const p12 = await r.ask("vault.putItem", { vault: made, plain: { kind: "file", name: "证书", fields: { content: b64(new Uint8Array(3000).fill(0x80)), filename: "a.p12" } } });
  assert.deepEqual((await r.ask("vault.open", { item: p12.id })).shown[1], { key: "content", label: "内容", value: "二进制 · 3 KB", secret: false, mono: false });
  await fails(r.ask("vault.putItem", { vault: made, plain: { kind: "file", name: "大", fields: { content: b64(new Uint8Array(64 * 1024 + 1)) } } }), "vault_file_too_big");
  await fails(r.ask("vault.putItem", { vault: made, plain: { kind: "file", name: "坏", fields: { content: "not base64" } } }), "invalid_params");

  // One an agent asks the person for: the file they picked, under the name the agent gave, else its own.
  const asked = { id: "r_f", ws: "ws", vault: "", item: "i_01JAKEEP00000000000000F11E", session: "ember:s", chat: "", mode: "file", reason: "go", box: boxPublic(fill(9)), at: 1000, status: "pending", owner: "a@x.com", save: { kind: "file", name: "SA", modes: ["file"], hosts: [], typed: true } } as Request;
  r.st.requests.push(asked);
  r.push("vault-request", asked);
  await r.host.time.pass(500);
  r.take();
  await fails(r.ask("vault.approve", { request: "r_f", typed: { secret: b64(new Uint8Array(64 * 1024 + 1)), filename: "sa.json" } }), "vault_file_too_big");
  await r.ask("vault.approve", { request: "r_f", typed: { secret: b64("{}"), filename: "sa.json" } });
  assert.deepEqual((await r.ask("vault.open", { item: "i_01JAKEEP00000000000000F11E" })).plain.fields, { content: b64("{}"), filename: "sa.json" });
  r.core.close();
});

test("turning the lock off: asked once, for the entry alone; nobody's vault opened or written out unencrypted, each still encrypted at its stations", async () => {
  const r = await rig();
  r.putLock();
  const { made } = await r.ask("vault.setup", {});
  await r.ask("vault.putItem", { vault: made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "GitHub", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  await r.ask("vault.lock", {});
  // The cloud keeps the chain: the entries posted are taken into it.
  stationReplies(r.host, (req) => {
    if (!req.url.endsWith("/v1/workspaces/ws/lock")) return r.st.reply(req);
    if (req.method === "GET") return r.lock;
    const posted = JSON.parse(new TextDecoder().decode(req.body!)).entries as Entry[];
    r.lock.entries.push(...posted);
    r.lock.head = { ...r.lock.head, seq: r.lock.entries.length - 1, hash: entryHash(r.lock.entries.at(-1)!) };
    return { ok: true };
  });
  const asked = r.host.secureAsked.length;
  await r.ask("lock.disable", {});
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => [a.key, a.reason]), [["", t("core-misc.lock.reason.disable")]], "asked once, no box key read");
  r.putLock();
  await r.host.time.pass(5000, 1000);
  assert.equal(r.st.plain.size, 0, "nothing in the plain library");
  assert.deepEqual([...r.st.items.values()].map((i) => [i.vault, i.listing?.name]), [[made, "GitHub"]], "the vault's item as it was, encrypted");
  r.core.close();
});

// ── a workspace whose chain moved to its people's own logs ──

/// Station `S` of the rig's workspace, the station's own code (station/src cloud/state.ts `Cloud`, its routes mesh/serve.ts
/// `lockRoute`, `lockPartRoute`) answering every `/lock` route as a station does to s1's device ("ab…"), the vault's routes
/// still the fake's: the chain held pinned there. What it gives and takes of logs and bodies is what a station gives and
/// takes (a body only against an entry kept that commits to it, the logs the state is made of), so the device takes them
/// by its own read (views/lock.ts `readLockOnce`), as it would of a station. `take` keeps entries of the chain; `keepLog`
/// a person's log as their device brings it (POST /lock/person); `takeBodies` s1's statements' bodies brought with s1's
/// log as kept there.
async function lockStation(r: Awaited<ReturnType<typeof rig>>, locked = true) {
  const data = mkdtempSync(join(tmpdir(), "vault-lock-"));
  const c = await LockStation.create(data, { origin: "https://stillfail.test", station: S, workspace: "ws", workspace_name: "W", name: "studio", relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [{ id: S, name: "studio" }], revocations: [] }, () => r.host.nowMs());
  if (locked) await c.takeLock(r.lock.entries);
  const viewer = { sub: "s1", email: "a@x.com", name: "s1", role: "owner", workspace: "ws", device: "ab".repeat(32) };
  const routed = (req: HttpRequest): Promise<HttpResponse> | undefined => {
    const url = new URL(req.url);
    const path = url.pathname.replace("/admin/api", "");
    if (url.pathname.startsWith("/v1/") || !(path === "/lock" || path.startsWith("/lock/"))) return undefined;
    const body = req.body ?? new Uint8Array();
    return (async () => {
      const [code, out] = path === "/lock" ? await c.lockRoute(req.method, [...url.searchParams], body, viewer) : await c.lockPartRoute(path.slice("/lock/".length), req.method, body, viewer);
      return jsonResponse(code, out);
    })();
  };
  return {
    c, routed,
    take: async () => {
      await c.takeLock(r.lock.entries);
    },
    keepLog: async (entries: readonly Entry[]) => {
      const sub = String((entries[0]!.body as { sub?: unknown }).sub);
      const [code, out] = await c.lockPartRoute("person", "POST", JSON.stringify({ chain: entries }), { ...viewer, sub });
      assert.equal(code, 200, `the station took ${sub}'s log: ${JSON.stringify(out)}`);
    },
    takeBodies: async (bodies: unknown[]) => {
      const chains = await c.personChainsOf("s1");
      const [code, out] = await c.lockPartRoute("person", "POST", JSON.stringify({ chain: chains[0]?.[1] ?? [], bodies }), viewer);
      assert.equal(code, 200, JSON.stringify(out));
      return out as { taken: number; refused?: unknown[] };
    },
  };
}

/// The rig's workspace moved (`moved {root}`) to s1's own log, its root: this device on that log (its key's seed sealed
/// as personal-lock.ts keeps it, the signer it signs the workspace's things with said there, as personal-lock.ts says
/// it; `signKey` false: an entry from before signers were said), the log saying the settings and the station `S` (which
/// the workspace's view lists). `S` is the station's own code (`lockStation`): it keeps s1's log and the bodies of its
/// statements as brought, and the logs of others as heard; the device takes what it gives as it reads the lock
/// (`settle`), nothing put in its records past that read. `phone`: the phone given the vault's key before the move, and
/// on s1's log by a key of its own there (`PHONE_LOG`), saying its signer. `say` puts a statement in s1's log (made on
/// another device of s1's: its entry and body brought to `S`), `own` an entry, each read as personal-lock.ts reads its
/// stations.
const S = "5a".repeat(32);
const PHONE_LOG = key(fill(0x52));
const signOn = (seed: Uint8Array, ws: string, chain: Entry[], kind: string, body: unknown): Entry => {
  const last = chain.at(-1);
  const e = { v: 1 as const, ws, seq: chain.length, prev: last ? entryHash(last) : null, at: 1_790_000_000 + chain.length, kind, body };
  return { ...e, sig: { key: key(seed).id, alg: "Ed25519" as const, sig: hex(ed25519.sign(signedBytes(entryHash(e)), seed)) } };
};
async function movedRig(secret: boolean, o: { signKey?: boolean; phone?: boolean; carried?: boolean; waiting?: boolean } = {}) {
  const r = await rig(false, false, {}, { stations: [{ id: S, name: "studio", online: true, last_seen: null }] });
  r.putLock();
  if (secret) {
    const { made } = await r.ask("vault.setup", {});
    await r.ask("vault.putItem", { vault: made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "GitHub", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
    if (o.phone) {
      const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
      r.st.boxes.set(r.phone.hex, phoneCert);
      r.push("vault-box", phoneCert);
      await r.host.time.pass(500);
      r.take();
      assert.ok(r.st.vaults.get(made)!.keys.some((k) => k.cert.device === r.phone.hex), "the phone given the key");
    }
    await r.ask("vault.lock", {});
  }
  const seed = fill(0x51);
  const k = key(seed);
  const sign1 = (chain: Entry[], kind: string, body: unknown) => signOn(seed, "person:s1", chain, kind, body);
  let own: Entry[] = [sign1([], "genesis", { sub: "s1", device: { key: k.id, id: "ab".repeat(32), label: "this", ...(o.signKey === false ? {} : { sign_key: r.me.signer!.id }) } })];
  // (`carried`: the phone on the workspace's chain alone, never put on s1's log: the chain as it moved carries it)
  if (o.phone && !o.carried) own = [...own, sign1(own, "device", { key: PHONE_LOG.id, id: r.phone.hex, label: "phone", sign_key: r.phone.id })];
  const g = entryHash(own[0]!);
  const st = await lockStation(r);
  let prev: string | null = null;
  let salt = 0x7700;
  /// A statement of s1's: its entry on their log, its body; both brought to the station (the entry first, which the
  /// body is taken against).
  const said = async (what: Record<string, unknown>): Promise<string> => {
    const b: Record<string, unknown> = { ws: "ws", ...what, prev, salt: (salt++).toString(16).padStart(32, "0") };
    prev = bodyHash(b)!;
    own = [...own, sign1(own, "ws", { t: wsTag("ws", g), h: prev })];
    await st.keepLog(own);
    const t = await st.takeBodies([b]);
    assert.equal(t.taken, 1, `the station took the body: ${JSON.stringify(t.refused)}`);
    return prev;
  };
  // (`waiting`: the root's log said nothing of the workspace yet, nor came to the station: its state waits)
  if (!o.waiting) {
    await said({ kind: "open", origins: ["https://stillfail.test"], rp_id: "stillfail.test", cloud_keys: {}, email: "a@x.com" });
    await said({ kind: "station", key: S });
  }
  r.host.storage.set(`personal-lock-${hex(utf8("s1"))}`, utf8(JSON.stringify(own)));
  r.host.storage.set("personal-signer-id", utf8(k.id));
  r.host.secure.set("personal-signer", { value: seed, user: true });
  stationLater(r.host, (req) => st.routed(req));
  stationReplies(r.host, (req) => {
    if (req.url.includes("/v1/workspaces/ws/lock")) return r.lock;
    return r.st.reply(req);
  });
  grow(r, "moved", { root: g });
  await st.take();
  // (started anew: the person's own lock read from what is kept, as an app that had it pinned)
  await r.restart();
  const settle = async () => {
    await r.core.inner.runner.run(Effect.ignore(r.core.inner.adb.personal().refresh("s1")));
    await r.core.inner.runner.run(Effect.ignore(readLock(r.core.inner, "ws")));
    await r.host.time.pass(500, 10);
    r.take();
  };
  await settle();
  return {
    ...r, root: g, settle, station: st,
    /// A statement of s1's (the root's) in their log, made on another device of theirs, its entry and body at the
    /// station; its body's hash.
    say: async (what: Record<string, unknown>): Promise<string> => {
      const h = await said(what);
      await settle();
      return h;
    },
    /// An entry of s1's log signed by its key there (a device put on or taken off), at the station.
    own: async (kind: string, body: unknown) => {
      own = [...own, sign1(own, kind, body)];
      await st.keepLog(own);
      await settle();
    },
    /// Another person's log, as their device brought it to the station (given on as the state is made of it).
    putLog: (entries: Entry[]) => st.keepLog(entries),
  };
}

test("a moved workspace turned off: asked once, for `off` alone; the vault stays encrypted and goes on by the person's own lock as it was, nothing written in plain text", async () => {
  const r = await movedRig(true);
  const f = inForceOf(r.core.inner, "ws");
  assert.equal(f.said, "on", "the moved workspace on");
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const asked = r.host.secureAsked.length;
  await r.ask("lock.disable", {});
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => [a.key, a.reason]), [["personal-signer", t("core-misc.lock.reason.disable")]]);
  assert.equal(inForceOf(r.core.inner, "ws").said, "off", "off");
  await r.host.time.pass(5000, 1000);
  r.take();
  assert.equal(r.st.plain.size, 0, "nothing in the plain library");
  // (no safe mode now: the same vault, read and signed by the person's own lock, no setting up again)
  assert.deepEqual([vaults().locked, vaults().canSign, vaults().setUp, vaults().vaults.length], [false, true, true, 1]);
  r.core.close();
});

test("a moved workspace turned off, the second ask turned down: not off, nothing written; with no secret of their own: asked once", async () => {
  const r = await movedRig(true);
  const get = r.host.secureGet!;
  r.host.secureGet = (k, o) => (k === "personal-signer" ? Effect.fail(new HostError("user_cancelled")) : get(k, o));
  await assert.rejects(r.ask("lock.disable", {}), "turned down");
  assert.equal(inForceOf(r.core.inner, "ws").said, "on", "not off");
  await r.host.time.pass(5000, 1000);
  assert.equal(r.st.plain.size, 0, "nothing written to the plain library");
  r.core.close();
  const n = await movedRig(false);
  const asked = n.host.secureAsked.length;
  await n.ask("lock.disable", {});
  assert.deepEqual(n.host.secureAsked.slice(asked).map((a) => a.key), ["personal-signer"], "asked once");
  assert.equal(inForceOf(n.core.inner, "ws").said, "off");
  n.core.close();
});

// ── a moved workspace's vaults: by the state in force (views/vault.ts `lockOf`), a vault waiting by the state kept ──

/// s2 let in by a statement of s1's: their own log (one app device, `D2`, signing with `S2_SIGNS`), and s1's vault
/// written anew with s2 a member (as its owner's device writes one). The vault, and the hash of the statement's body.
const S2_LOG = fill(0x61), S2_SIGNS = key(fill(0x62)), D2 = "d2".repeat(32);
async function s2In(r: Awaited<ReturnType<typeof movedRig>>) {
  const log = [signOn(S2_LOG, "person:s2", [], "genesis", { sub: "s2", device: { key: key(S2_LOG).id, id: D2, label: "b2", sign_key: S2_SIGNS.id } })];
  await r.putLog(log);
  const admit = await r.say({ kind: "member", sub: "s2", email: "b@x.com", lock: entryHash(log[0]!), role: "member" });
  const [v] = [...r.st.vaults.values()];
  const { sig: _, ...rest } = v!;
  const shared = sign({ ...rest, seq: v!.seq + 1, members: ["s1", "s2"], at: v!.at + 1 }, TAG.vault, r.me.signer!);
  r.st.vaults.set(v!.id, shared);
  r.push("vault", shared);
  await r.host.time.pass(500, 10);
  r.take();
  return { id: v!.id, admit };
}
const d2Cert = () => sign({ v: 1 as const, ws: "ws", device: D2, box: boxPublic(fill(0x63)), at: 3000 }, TAG.box, S2_SIGNS);

test("a moved workspace: a member a statement let in (their device on their own log, its box certificate come) is given the key of the owner's vault they are in by the owner's device, nobody asked", async () => {
  const r = await movedRig(true);
  const { id } = await s2In(r);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual(vaults().vaults.map((v: any) => [v.id, v.members.length]), [[id, 2]], "s2 in the vault, as the state in force takes it");
  // The key in hand here (the person opens an item), then s2's device set up.
  const items = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  await r.ask("vault.open", { item: items().items[0].id });
  const asked = r.host.secureAsked.length;
  const cert = d2Cert();
  r.st.boxes.set(D2, cert);
  r.push("vault-box", cert);
  await r.host.time.pass(500, 10);
  r.take();
  assert.deepEqual(r.st.vaults.get(id)!.keys.map((k) => k.cert.device).sort(), ["ab".repeat(32), D2].sort(), "given the key");
  assert.deepEqual(r.host.secureAsked.slice(asked), [], "nobody asked");
  r.core.close();
});

test("a moved workspace: a member a statement took out: their key's vault waits (read by the devices left, changed by none), nobody asked as the lock comes again and again; the owner opening an item is asked once and it is keyed anew without them; a station's copy of the old version is not held over the new", async () => {
  const r = await movedRig(true);
  const { id, admit } = await s2In(r);
  const items = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  const item = items().items[0].id;
  await r.ask("vault.open", { item });
  const cert = d2Cert();
  r.st.boxes.set(D2, cert);
  r.push("vault-box", cert);
  await r.host.time.pass(500, 10);
  await r.ask("vault.lock", {});
  const old = r.st.vaults.get(id)!;
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const asked = r.host.secureAsked.length;
  await r.say({ kind: "member.remove", sub: "s2", cancels: [admit] });
  assert.equal(inForceOf(r.core.inner, "ws").f.members.has("s2"), false, "s2 out");
  for (let n = 0; n < 3; n++) {
    await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
    await r.settle();
  }
  assert.deepEqual(r.host.secureAsked.slice(asked), [], "nobody asked");
  assert.ok(vaults().vaults[0]?.waits, `it waits: ${JSON.stringify(vaults().vaults)}`);
  assert.equal(items().items.length, 1, "its items read still");
  await fails(r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "x", fields: { value: "1" } } }), "vault_waiting");
  assert.equal((await r.ask("vault.open", { item })).plain.fields.value, "ghp_x");
  await r.settle();
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [BOX_KEY], "asked once, as the item was opened");
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.members, v.keys.map((k) => k.cert.device)], [old.epoch + 1, ["s1"], ["ab".repeat(32)]], "keyed anew without them");
  r.push("vault", old);
  await r.host.time.pass(500, 10);
  r.take();
  assert.deepEqual([vaults().vaults[0].members.length, vaults().vaults[0].waits], [1, undefined], "the old version not held over the new");
  r.core.close();
});

test("a moved workspace: the owner's device writes an item at once after opening one of the vault a statement left waiting: keyed anew first, then written; with no key in hand still refused", async () => {
  const r = await movedRig(true);
  const { id, admit } = await s2In(r);
  const items = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  const item = items().items[0].id;
  await r.ask("vault.open", { item });
  const cert = d2Cert();
  r.st.boxes.set(D2, cert);
  r.push("vault-box", cert);
  await r.host.time.pass(500, 10);
  await r.ask("vault.lock", {});
  const old = r.st.vaults.get(id)!;
  await r.say({ kind: "member.remove", sub: "s2", cancels: [admit] });
  await fails(r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "x", fields: { value: "1" } } }), "vault_waiting");
  const gate = holdRekey(r, old.epoch);
  assert.equal((await r.ask("vault.open", { item })).plain.fields.value, "ghp_x");
  assert.ok(gate.letGo !== null, "the keying anew set going by the opening, held at the station");
  const { before, after } = await putWhileKeying(r, gate, id);
  assert.equal(before?.error?.code, undefined, `not refused while it is keyed anew: ${before?.error?.message}`);
  assert.ok(after?.ok !== undefined, `written: ${after?.error?.message}`);
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.members], [old.epoch + 1, ["s1"]], "keyed anew without s2");
  r.core.close();
});

test("a moved workspace: a device taken off its person's own log, no workspace entry at all: the vault waits, nobody asked; a version a station made up for it (signed by a device the state kept does not name) is not taken; the owner opening an item is asked once and it is keyed anew without it", async () => {
  const r = await movedRig(true, { phone: true });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const id = vaults().vaults[0].id;
  const old = r.st.vaults.get(id)!;
  assert.deepEqual([vaults().vaults[0].devices, vaults().vaults[0].waits], [2, undefined], "keyed for both, as the state in force takes it");
  const asked = r.host.secureAsked.length;
  await r.own("device.remove", { key: PHONE_LOG.id });
  assert.equal(inForceOf(r.core.inner, "ws").f.devices.has(r.phone.hex), false, "the phone off");
  for (let n = 0; n < 3; n++) {
    await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
    await r.settle();
  }
  assert.deepEqual(r.host.secureAsked.slice(asked), [], "nobody asked");
  assert.ok(vaults().vaults[0]?.waits, `it waits: ${JSON.stringify(vaults().vaults)}`);
  const { sig: _, ...rest } = old;
  const forged = sign({ ...rest, seq: old.seq + 1, at: old.at + 1 }, TAG.vault, r.other);
  r.push("vault", forged);
  await r.host.time.pass(500, 10);
  r.take();
  assert.equal(r.core.inner.data.record("vault", "ws") && (r.core.inner.data.record("vault", "ws") as any).vaults[id].seq, old.seq, "the made-up version not taken");
  const items = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: id });
  assert.equal((await r.ask("vault.open", { item: items().items[0].id })).plain.fields.value, "ghp_x");
  await r.settle();
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [BOX_KEY], "asked once, as the item was opened");
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [old.epoch + 1, ["ab".repeat(32)]], "keyed anew without the phone");
  r.core.close();
});

// The person taking one of their devices off on this one (设置 › 安全's 移除, its own log the only place to take it off
// once the chain moved): the vaults that held its key keyed anew as part of it, as before a move, the box key read once;
// so a device of theirs approved or begun anew after it is shown the vault and given its key (2026-11-14, the locks' end
// to end after #6102: left for the key's next unsealing, a vault never opened again stayed hidden on every new device).
test("a moved workspace: the person taking another device of theirs off on this one, the vault locked here: asked for the removal and the box key once each, the vault keyed anew without it at once, so a device begun anew is shown it", async () => {
  const r = await movedRig(true, { phone: true });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const id = vaults().vaults[0].id;
  const old = r.st.vaults.get(id)!;
  const asked = r.host.secureAsked.length;
  await r.ask("lock.removeDevice", { device: r.phone.hex });
  await r.settle();
  assert.equal(inForceOf(r.core.inner, "ws").f.devices.has(r.phone.hex), false, "the phone off");
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [old.epoch + 1, ["ab".repeat(32)]], "keyed anew without the phone");
  assert.deepEqual(r.host.secureAsked.slice(asked).filter((a) => a.key === BOX_KEY).length, 1, `the box key read once: ${JSON.stringify(r.host.secureAsked.slice(asked))}`);
  assert.equal(vaults().vaults[0]?.waits, undefined, "not waiting");
  // (what a device begun anew lacks: what of the state took the vault's version; the version now is the state's own)
  r.core.inner.data.forgetRecord("vaultTook", "ws");
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.settle();
  assert.deepEqual(vaults().vaults.map((x: any) => x.id), [id], "shown");
  r.core.close();
});

// The same for an app device of theirs the chain as it moved carries and their log never had (personal-lock.ts
// `removeCarried`: put on their log under a key thrown away and taken off by it): the vaults that held its key keyed
// anew as part of it, as `takeOffBound` does for one on their log.
test("a moved workspace: the person taking off a device of theirs the chain carries, the vault locked here: the vault keyed anew without it at once, not waiting", async () => {
  const r = await movedRig(true, { phone: true, carried: true });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const id = vaults().vaults[0].id;
  const old = r.st.vaults.get(id)!;
  assert.equal(inForceOf(r.core.inner, "ws").f.devices.get(r.phone.hex)?.by, "chain", "carried");
  await r.ask("lock.removeDevice", { device: r.phone.hex });
  await r.settle();
  assert.equal(inForceOf(r.core.inner, "ws").f.devices.has(r.phone.hex), false, "the phone off");
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.epoch, v.keys.map((k) => k.cert.device)], [old.epoch + 1, ["ab".repeat(32)]], "keyed anew without the phone");
  assert.equal(vaults().vaults[0]?.waits, undefined, "not waiting");
  r.core.close();
});

// A version a device wrote while in, not read here yet as the person takes that device off on this one: before, the
// vault was keyed anew from the version held here, the station refused it (another version there, `vault_conflict`),
// and once that device was out its version could never be checked here, so it stayed so for good (2026-11-14, the
// locks' end to end, round 5: B let in again took A off a fraction of a second after). Now the removal reads the vaults
// first (`levelVaults`), while that device is still in; where no station could be read then, the keying anew writes past
// the station's version by its numbers alone, never taking what it cannot check.
test("a moved workspace: a version the phone wrote while in, not read here yet, as the person takes the phone off on this device: read first and taken, keyed anew from it, nothing written past", async () => {
  const r = await movedRig(true, { phone: true });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const id = vaults().vaults[0].id;
  const old = r.st.vaults.get(id)!;
  // (the phone writes the vault's next version, as it does giving a key: told to no one here)
  const { sig: _, ...rest } = old;
  const phones = sign({ ...rest, seq: old.seq + 1, at: old.at + 1 }, TAG.vault, r.phone);
  r.st.vaults.set(id, phones);
  await r.ask("lock.removeDevice", { device: r.phone.hex });
  await r.settle();
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch, v.keys.map((k) => k.cert.device)], [phones.seq + 1, old.epoch + 1, ["ab".repeat(32)]], "keyed anew from the phone's version, without the phone");
  r.core.close();
});

// (not read before the removal: the station's refusal of the keying anew has it read again, and the phone's version is
// taken by the state just before the removal this device made, as a chain's prefix takes it; before 2026-11-14 (late)
// it was written past, what the phone wrote lost, which a chain not moved keeps)
test("a moved workspace: the same with the station not read as the phone is taken off: read again on the station's refusal, the phone's version taken by the state just before the removal, keyed anew from it; one the phone signs after, presented by the station, changes nothing", async () => {
  const r = await movedRig(true, { phone: true });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const id = vaults().vaults[0].id;
  const old = r.st.vaults.get(id)!;
  const { sig: _, ...rest } = old;
  const phones = sign({ ...rest, seq: old.seq + 1, at: old.at + 1 }, TAG.vault, r.phone);
  r.st.vaults.set(id, phones);
  r.st.readsOff.on = true;
  await r.ask("lock.removeDevice", { device: r.phone.hex });
  await r.host.time.pass(5_000, 10);
  r.st.readsOff.on = false;
  // (the lock read again: the vaults keyed anew as it comes, `vaultCome`)
  await r.settle();
  await r.settle();
  const v = r.st.vaults.get(id)!;
  assert.deepEqual([v.seq, v.epoch, v.keys.map((k) => k.cert.device)], [phones.seq + 1, old.epoch + 1, ["ab".repeat(32)]], `keyed anew from the phone's version, without the phone (station at seq ${v.seq}, held ${(r.core.inner.data.record("vault", "ws") as any)?.vaults?.[id]?.seq})`);
  assert.notEqual(v.sig.key, r.phone.id, "not the phone's");
  // (the phone, out, signs another past it; the station presents it)
  const { sig: _2, ...ours } = v;
  const after = sign({ ...ours, seq: v.seq + 1, at: v.at + 1 }, TAG.vault, r.phone);
  r.push("vault", after);
  await r.host.time.pass(500, 10);
  assert.equal((r.core.inner.data.record("vault", "ws") as any).vaults[id].seq, v.seq, "the phone's version after its removal not taken");
  r.core.close();
});

test("a moved workspace: without vaultTook after a device was taken off, the surviving keyed device still sees its personal vault waiting via its own log and asks nobody until used", async () => {
  const r = await movedRig(true, { phone: true });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const id = vaults().vaults[0].id;
  await r.own("device.remove", { key: PHONE_LOG.id });
  assert.ok(vaults().vaults[0]?.waits, "it waits here");
  const asked = r.host.secureAsked.length;
  // Clearing vaultTook must not orphan a personal vault whose owner's device still holds its key and signed log.
  r.core.inner.data.forgetRecord("vaultTook", "ws");
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.settle();
  assert.deepEqual(vaults().vaults.map((v: any) => [v.id, Boolean(v.waits)]), [[id, true]], "still shown as waiting");
  assert.deepEqual(r.host.secureAsked.slice(asked), [], "nobody asked in the background");
  r.core.close();
});

test("a moved workspace waiting for its root's log: the vaults as its stations have them then (a state naming nobody): no vault shown, nothing given, nobody asked", async () => {
  const r = await movedRig(true);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().vaults.length, 1);
  const asked = r.host.secureAsked.length;
  grow(r, "moved", { root: "77".repeat(32) });
  await r.settle();
  assert.equal(inForceOf(r.core.inner, "ws").said, "waiting");
  assert.deepEqual([vaults().locked, vaults().canSign, vaults().vaults], [true, false, []]);
  await fails(r.ask("vault.open", { item: "i_01JAKEEP000000000000000NEW" }), "vault_lock_waiting");
  assert.deepEqual(r.host.secureAsked.slice(asked), [], "nobody asked");
  r.core.close();
});

// (Since 2026-11-14 the chain as it moved names a device its log says no signer for by the chain's signer, rules
// `carry_of`: such a device of the rig's, named so on the chain, signs here as any.)
test("a moved workspace, this device's entry on its log from before signers were said: signing by the signer the chain as it moved named it with, its vault here, nobody asked; said again, the same", async () => {
  const r = await movedRig(true, { signKey: false });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const asked = r.host.secureAsked.length;
  assert.deepEqual([vaults().canSign, vaults().vaults.map((v: any) => v.keyed)], [true, [true]], "signing by the chain's signer: its vault here");
  assert.equal(inForceOf(r.core.inner, "ws").f.devices.get("ab".repeat(32))?.sign_key, r.me.signer!.id, "named by the chain's signer");
  assert.deepEqual(r.host.secureAsked.slice(asked), [], "nobody asked");
  await r.own("device", { key: key(fill(0x51)).id, id: "ab".repeat(32), label: "this", sign_key: r.me.signer!.id });
  assert.deepEqual([vaults().canSign, vaults().vaults.map((v: any) => v.keyed)], [true, [true]], "said again: the same");
  r.core.close();
});

// What the vault's page and its refusals say where this device is no signer for a reason that is not its not being
// trusted (views/vault.ts `whyNot`; both said 此设备未在安全模式中确认 before, 2026-11-14).
const UNSAID = "此设备需完成一次验证后才能使用密钥库", SYNCING = "正在同步安全模式的成员名单，同步完成后即可使用";
const putX = { vault: "v_x", plain: { kind: "token", name: "x", fields: { value: "1" } } };

test("a moved workspace, this device's signer not said on its log but named by the chain as it moved: nothing to verify on the vault's page; pressing 验证 still says it, asking once, and the vault is as any signer's", async () => {
  const r = await movedRig(true, { signKey: false });
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual([vaults().canSign, vaults().stateText ?? null, vaults().confirmText ?? null], [true, null, null]);
  void UNSAID;
  const asked = r.host.secureAsked.length;
  assert.equal(await r.ask("lock.confirmSigner", {}), null, "said, a station took it");
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => [a.key, a.reason]), [["personal-signer", "确认此设备可以使用密钥库"]], "asked once, saying why");
  await r.settle();
  assert.deepEqual([vaults().canSign, vaults().stateText ?? null, vaults().confirmText ?? null, vaults().vaults.map((v: any) => v.keyed)], [true, null, null, [true]], "its vault here, as any signer's");
  // (said already: pressed again, nothing asked nor signed)
  const again = r.host.secureAsked.length;
  assert.equal(await r.ask("lock.confirmSigner", {}), null);
  assert.equal(r.host.secureAsked.length, again, "nobody asked again");
  r.core.close();
});

// (Since 2026-11-14 the root's log saying nothing of the workspace yet waits for nothing: the chain as it moved says the
// settings and whom it named, rules `state4_moved`; a device waits only where it holds no root's log, which this one,
// whose person's log is the root, always does.)
test("a moved workspace whose root's log says nothing of it yet: in force by the chain as it moved, its vault here, nothing syncing", async () => {
  const r = await movedRig(true, { waiting: true });
  assert.equal(inForceOf(r.core.inner, "ws").said, "on");
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual([vaults().canSign, vaults().stateText ?? null, vaults().confirmText ?? null], [true, null, null]);
  void SYNCING;
  void putX;
  r.core.close();
});

// ── a vault across the handover: made before the chain moved, by the state in force after (views/lock.ts `handOver`) ──

/// The rig's chain not moved: station `S` on it, s1 (this device, its log pinned here with it on it, saying its signer)
/// and s2 (their app `other`, on their own log by the same id and signer) each bound to their log; `S` the station's
/// own code (`lockStation`), the chain pinned there and both logs heard there as their devices brought them: it gives
/// s2's log only as a station does (`/lock/logs` of an unmoved chain those it binds and those holding a statement of
/// the workspace; `/lock/person` the asker's own). s1's vault made before the move with s2 in it, s2's device given its key.
async function handRig() {
  const r = await rig(false, false, {}, { stations: [{ id: S, name: "studio", online: true, last_seen: null }] });
  const seed = fill(0x51);
  const k = key(seed);
  const own: Entry[] = [signOn(seed, "person:s1", [], "genesis", { sub: "s1", device: { key: k.id, id: "ab".repeat(32), label: "this", sign_key: r.me.signer!.id } })];
  const g = entryHash(own[0]!);
  let s2log = [signOn(S2_LOG, "person:s2", [], "genesis", { sub: "s2", device: { key: key(S2_LOG).id, id: r.other.hex, label: "b", sign_key: r.other.id } })];
  const g2 = entryHash(s2log[0]!);
  r.host.storage.set(`personal-lock-${hex(utf8("s1"))}`, utf8(JSON.stringify(own)));
  r.host.storage.set("personal-signer-id", utf8(k.id));
  r.host.secure.set("personal-signer", { value: seed, user: true });
  grow(r, "station", { key: S, name: "studio" });
  grow(r, "person", { sub: "s1", person: g });
  grow(r, "person", { sub: "s2", person: g2 }, r.other);
  const st = await lockStation(r);
  await st.keepLog(own);
  await st.keepLog(s2log);
  // (s2's app seen asking the station on an unnumbered build, as an app let in is)
  await st.c.deviceBuildsSaw(r.other.hex, 0, Math.floor(r.host.nowMs() / 1000));
  const seen: string[] = [];
  stationLater(r.host, (req) => {
    const path = new URL(req.url).pathname;
    if (path.includes("/lock") && !req.url.includes("/v1/")) seen.push(`${req.method} ${path.slice(path.indexOf("/lock"))}`);
    return st.routed(req);
  });
  stationReplies(r.host, (req) => {
    const path = new URL(req.url).pathname;
    if (path.includes("/lock") && req.url.includes("/v1/")) seen.push(`${req.method} cloud ${path.slice(path.indexOf("/lock"))}`);
    if (req.url.includes("/v1/workspaces/ws/lock")) return req.method === "GET" ? r.lock : { ok: true };
    return r.st.reply(req);
  });
  await r.restart();
  // (this device's base key, as its mesh's: the rig reaches its station another way)
  r.core.inner.mesh = () => withoutMesh("ab".repeat(32));
  const settle = async () => {
    await r.core.inner.runner.run(Effect.ignore(r.core.inner.adb.personal().refresh("s1")));
    await r.core.inner.runner.run(Effect.ignore(readLock(r.core.inner, "ws")));
    await r.host.time.pass(500, 10);
    r.take();
  };
  await settle();
  // s1's vault, s2 in it, s2's device given its key by this one (the key in hand: an item opened)
  const { made } = await r.ask("vault.setup", {});
  await r.ask("vault.putItem", { vault: made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "GitHub", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const v = r.st.vaults.get(made)!;
  const { sig: _, ...rest } = v;
  const shared = sign({ ...rest, seq: v.seq + 1, members: ["s1", "s2"], at: v.at + 1 }, TAG.vault, r.me.signer!);
  r.st.vaults.set(made, shared);
  r.push("vault", shared);
  await r.host.time.pass(500, 10);
  r.take();
  const items = await r.watch(2, { topic: "vaultItems", workspace: "ws", vault: made });
  await r.ask("vault.open", { item: items().items[0].id });
  const cert = sign({ v: 1 as const, ws: "ws", device: r.other.hex, box: boxPublic(fill(0x63)), at: 3000 }, TAG.box, r.other);
  r.st.boxes.set(r.other.hex, cert);
  r.push("vault-box", cert);
  await r.host.time.pass(500, 10);
  r.take();
  assert.deepEqual(r.st.vaults.get(made)!.keys.map((x) => x.cert.device).sort(), ["ab".repeat(32), r.other.hex].sort(), "s2's device given the key before the move");
  await r.ask("vault.lock", {});
  /// The core's answer to `e`, the test's clock passing until it comes.
  const answer = async <X>(e: Effect.Effect<X, any>): Promise<{ ok?: X; error?: { code: string; message: string } }> => {
    let out: { ok?: X; error?: any } | null = null;
    r.core.inner.runner.fork(Effect.match(e, { onSuccess: (ok) => void (out = { ok }), onFailure: (error) => void (out = { error }) }));
    for (let i = 0; i < 400 && out === null; i++) await r.host.time.pass(50);
    assert.ok(out !== null, "no answer");
    await r.host.time.pass(100);
    r.take();
    return out;
  };
  return {
    ...r, root: g, id: made, items, settle, answer, seen, station: st,
    /// An entry of s2's own log signed by its key there, as the stations give it.
    s2Own: async (kind: string, body: unknown) => {
      s2log = [...s2log, signOn(S2_LOG, "person:s2", s2log, kind, body)];
      await st.keepLog(s2log);
      await settle();
    },
  };
}

test("a vault made before the move, s2 in it: after handOver, by the state in force, read and written, its box certificates its devices' signers', a device of s2's let in by their log given the key, s2 taken out: it waits, then is keyed anew", async () => {
  const r = await handRig();
  const inner = r.core.inner;
  // (s1's phone, on the chain and not on s1's own log, taken off the chain by this device by itself first, as any
  // device of its person's not on their log is, views/lock.ts `keepToPerson`: settled before the handover begins)
  await r.settle();
  assert.deepEqual((await r.station.c.lockAfter(-1, null)).map((e) => e.kind), ["genesis", "station", "person", "person", "device.remove"], "the station took the removal");
  assert.deepEqual(pendingHeld(inner, "ws"), [], "nothing pending as it begins");
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const asked = r.host.secureAsked.length;
  const out = await r.answer(handOver(inner, "s1", "ws"));
  assert.equal(out.error, undefined, out.error?.message);
  assert.equal(out.ok, null, `handed over: ${JSON.stringify(out.ok)} (the station asked ${r.seen.slice(-12).join(", ")})`);
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [], "nobody asked: the handover says nothing (2026-11-14)");
  assert.equal((await r.station.c.lockAfter(-1, null)).at(-1)?.kind, "moved", "the station took the moved");
  for (let n = 0; n < 2; n++) await r.settle();
  const f = inForceOf(inner, "ws");
  assert.deepEqual([f.said, f.root], ["on", r.root], "in force: rooted in s1's log");
  assert.deepEqual([...f.f.members].map(([sub, m]) => `${sub} ${m.role}`).sort(), ["s1 owner", "s2 member"]);
  const v0 = vaults().vaults[0];
  assert.deepEqual([v0.id, v0.members.length, v0.devices, v0.waits], [r.id, 2, 2, undefined], "the vault as before: both keyed, not waiting");
  assert.deepEqual(r.host.secureAsked.slice(asked).map((a) => a.key), [], "nothing asked as the moved state came");
  // its box certificates, each signed by the signer the state in force names its device with
  for (const x of r.st.vaults.get(r.id)!.keys) {
    assert.equal(f.f.devices.get(x.cert.device)?.sign_key, x.cert.sig.key, `the certificate of ${x.cert.device.slice(0, 4)} by its device's signer in force`);
    assert.ok(signedOk(x.cert as never, TAG.box), "and its signature good");
  }
  // read and written: opening asks once for the box key, writing nothing more
  const before = r.host.secureAsked.length;
  assert.equal((await r.ask("vault.open", { item: r.items().items[0].id })).plain.fields.value, "ghp_x");
  await r.ask("vault.putItem", { vault: r.id, plain: { kind: "token", name: "npm", fields: { value: "npm_x" } }, listing: { name: "npm", kind: "token", modes: ["proxy"], hosts: ["registry.npmjs.org"] } });
  assert.deepEqual(r.host.secureAsked.slice(before).map((a) => a.key), [BOX_KEY], "asked once, for the box key");
  assert.equal(r.items().items.length, 2, "the item written");
  // s2's new device, on their own log alone: let in, given the key by this device, nobody asked
  await r.s2Own("device", { key: key(fill(0x64)).id, id: D2, label: "b2", sign_key: S2_SIGNS.id });
  assert.equal(inForceOf(inner, "ws").f.devices.get(D2)?.sign_key, S2_SIGNS.id, "s2's new device in force by their log");
  const given = r.host.secureAsked.length;
  const cert = d2Cert();
  r.st.boxes.set(D2, cert);
  r.push("vault-box", cert);
  await r.host.time.pass(500, 10);
  r.take();
  assert.ok(r.st.vaults.get(r.id)!.keys.some((x) => x.cert.device === D2), "given the key");
  assert.deepEqual(r.host.secureAsked.slice(given), [], "nobody asked");
  // s2 taken out after the move: the vault waits, then is keyed anew as the owner opens an item
  await r.ask("vault.lock", {});
  const old = r.st.vaults.get(r.id)!;
  const out2 = await r.answer(roster(inner, "s1", "ws", { member: "s2", gone: true }));
  assert.equal(out2.error, undefined, out2.error?.message);
  await r.settle();
  assert.equal(inForceOf(inner, "ws").f.members.has("s2"), false, "s2 out");
  assert.ok(vaults().vaults[0]?.waits, `it waits: ${JSON.stringify(vaults().vaults)}`);
  const opened = r.host.secureAsked.length;
  assert.equal((await r.ask("vault.open", { item: r.items().items[0].id })).plain.fields.value, "ghp_x");
  await r.settle();
  assert.deepEqual(r.host.secureAsked.slice(opened).map((a) => a.key), [BOX_KEY], "asked once, as the item was opened");
  const v = r.st.vaults.get(r.id)!;
  assert.deepEqual([v.epoch, v.members, v.keys.map((x) => x.cert.device)], [old.epoch + 1, ["s1"], ["ab".repeat(32)]], "keyed anew without s2");
  r.core.close();
});

/// Two connected `Duplex` ends for in-memory pairing tests.
function duplexPipe(): [Duplex, Duplex] {
  const a2b = Effect.runSync(Queue.unbounded<any>());
  const b2a = Effect.runSync(Queue.unbounded<any>());
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    Queue.offerUnsafe(a2b, null);
    Queue.offerUnsafe(b2a, null);
  };
  const end = (out: Queue.Queue<any>, inp: Queue.Queue<any>): Duplex => ({
    send: (m) => Effect.sync(() => { if (!closed) Queue.offerUnsafe(out, structuredClone(m)); }),
    next: () => Queue.take(inp),
    close,
  });
  return [end(a2b, b2a), end(b2a, a2b)];
}

/// Runs `e` on `inner.runner` while advancing `host.time` so TestClock timeouts/schedules complete deterministically.
async function runOn<X>(host: FakeHost, inner: Core["inner"], e: Effect.Effect<X, any>): Promise<X> {
  const box: { res: { ok: X } | { error: any } | null } = { res: null };
  inner.runner.fork(Effect.match(e, { onSuccess: (ok) => void (box.res = { ok }), onFailure: (error) => void (box.res = { error }) }));
  for (let i = 0; i < 200 && box.res === null; i++) await host.time.pass(50);
  assert.ok(box.res !== null, "timed out waiting for effect");
  if ("error" in box.res) throw box.res.error;
  return box.res.ok;
}

test("personal pairing hands over personal vault master key in one biometric prompt so new device can decrypt immediately with zero extra clicks", async () => {
  const st = fakeStation();
  const personalCloud: { entries: Entry[] } = { entries: [] };
  const D1 = "11".repeat(32);
  const D2 = "22".repeat(32);
  const makeDevice = async (devId: string) => {
    const s = await started(undefined, 0, undefined, (x) => {
      x.host.appKeys = true;
      stationReplies(x.host, (req) => {
        if (req.url.includes("/v1/me/personal-lock")) {
          if (req.method === "GET") return { entries: personalCloud.entries };
          const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
          const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
          for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
          return { entries: personalCloud.entries };
        }
        return st.reply(req);
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    const ui = s.core.connect();
    let reqId = 100;
    const ask = async (callName: string, params: Record<string, unknown> = {}) => {
      const id = ++reqId;
      s.host.takeEmitted();
      call(s.core, ui, id, callName, { workspace: "ws", ...params });
      let found: any = undefined;
      for (let i = 0; i < 60 && found === undefined; i++) {
        await s.host.time.pass(50);
        for (const [, m] of s.host.takeEmitted()) {
          const rec = m as any;
          if (rec.id === id && ("ok" in rec || "error" in rec)) found = rec;
        }
      }
      assert.ok(found !== undefined, `${callName}: no answer`);
      assert.equal(found.error, undefined, `${callName}: ${JSON.stringify(found.error)}`);
      return found.ok as any;
    };
    return { ...s, ask };
  };

  const d1 = await makeDevice(D1);
  // d1 sets up personal vault (no safe mode -> personal lock created automatically) and stores 1 secret.
  const { made } = await d1.ask("vault.setup", {});
  assert.ok(made, "personal vault created");
  const { id: itemId } = await d1.ask("vault.putItem", {
    vault: made,
    plain: { kind: "token", name: "HandoverSecret", fields: { value: "sk_handover_secret" } },
    listing: { name: "HandoverSecret", kind: "token", modes: ["env"], hosts: [] },
  });
  // Lock vault on d1 so master key is NOT in RAM cache!
  await d1.ask("vault.lock", {});
  await d1.host.time.pass(50);

  // d2 starts fresh, learns d1's personal lock from cloud (standing === "outside").
  const d2 = await makeDevice(D2);
  await runOn(d2.host, d2.core.inner, d2.core.inner.adb.personal().refresh("s1"));
  assert.equal(d2.core.inner.adb.personal().standing("s1"), "outside");

  // Wire d2's dialer to d1's serveTrusted.
  const origOpen = dialer.open;
  dialer.open = (_inner, id) => Effect.suspend(() => {
    if (id !== D1) return Effect.fail(new CoreError("pair", "wrong peer"));
    const [trusted, phone] = duplexPipe();
    d1.core.inner.runner.fork(serveTrusted(d1.core.inner, D2, D1, trusted));
    return Effect.succeed(phone);
  });
  try {
    const askedBefore = d1.host.secureAsked.length;
    await runOn(d2.host, d2.core.inner, personalBegin(d2.core.inner, ["s1"]));
    await d2.host.time.pass(200);
    await d1.host.time.pass(200);
    const showing = pairs.shown(d1.core.inner);
    assert.equal(showing.length, 1, "d1 shows pairing code");
    const code = showing[0].code as string;

    // Run personalProve on d2 while advancing both clocks so PAKE + approve complete.
    let done: any = null;
    d2.core.inner.runner.fork(Effect.match(personalProve(d2.core.inner, code), {
      onSuccess: (ok) => void (done = { ok }),
      onFailure: (error) => void (done = { error }),
    }));
    for (let i = 0; i < 200 && done === null; i++) {
      await d1.host.time.pass(50);
      await d2.host.time.pass(50);
    }
    assert.ok(done && !done.error, `personalProve failed: ${JSON.stringify(done)}`);

    // 1. d1 prompted ONLY ONCE (single secureGetMany([PERSONAL_KEY, BOX_KEY])).
    const askedDelta = d1.host.secureAsked.slice(askedBefore);
    assert.equal(askedDelta.length, 1, `expected 1 biometric prompt on d1, got ${JSON.stringify(askedDelta)}`);
    assert.equal(askedDelta[0]!.key, `${PERSONAL_KEY},${BOX_KEY}`);

    // 2. d2 immediately has canSign === true, setUp === true, vaults[0].keyed === true with zero extra clicks.
    const view2 = vaultsView(d2.core.inner, "ws") as any;
    assert.equal(view2.canSign, true, "d2 canSign");
    assert.equal(view2.setUp, true, "d2 setUp");
    assert.equal(view2.vaults.length, 1, "d2 sees vault");
    assert.equal(view2.vaults[0].keyed, true, "d2 vault is keyed immediately");

    // 3. Let background readStation fetch encrypted items, then d2 opens and decrypts the secret!
    await d2.host.time.pass(300);
    const opened = await d2.ask("vault.open", { item: itemId });
    assert.equal(opened.plain.fields.value, "sk_handover_secret");
  } finally {
    dialer.open = origOpen;
    d1.core.close();
    d2.core.close();
  }
});

// The production case of 2026-12-08: the trusted device's person got through its prompt 216 s after the code checked,
// the new device's try long over (PAIR_ASK_MS + PAIR_SIGNED_MS), so no answer carried the vault's key. The new device
// kept the root said (personal-lock.ts `noteJoinRoot`), joins as the cloud tells the lock moved, and the vault's key the
// trusted device sealed to it (`Vaults.handover`, `spreadAll`) comes from the station: keyed, with no click.
test("signed on 216 s after the code checked, the try over: the new device joins as told and its vault comes keyed from the station", async () => {
  const st = fakeStation();
  const personalCloud: { entries: Entry[] } = { entries: [] };
  const D1 = "55".repeat(32);
  const D2 = "66".repeat(32);
  const makeDevice = async (devId: string) => {
    const s = await started(undefined, 0, undefined, (x) => {
      x.host.appKeys = true;
      stationReplies(x.host, (req) => {
        if (req.url.includes("/v1/me/personal-lock")) {
          if (req.method === "GET") return { entries: personalCloud.entries };
          const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
          const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
          for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
          return { entries: personalCloud.entries };
        }
        return st.reply(req);
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    const ui = s.core.connect();
    let reqId = 100;
    const ask = async (callName: string, params: Record<string, unknown> = {}) => {
      const id = ++reqId;
      s.host.takeEmitted();
      call(s.core, ui, id, callName, { workspace: "ws", ...params });
      let found: any = undefined;
      for (let i = 0; i < 60 && found === undefined; i++) {
        await s.host.time.pass(50);
        for (const [, m] of s.host.takeEmitted()) {
          const rec = m as any;
          if (rec.id === id && ("ok" in rec || "error" in rec)) found = rec;
        }
      }
      assert.ok(found !== undefined, `${callName}: no answer`);
      assert.equal(found.error, undefined, `${callName}: ${JSON.stringify(found.error)}`);
      return found.ok as any;
    };
    return { ...s, ask };
  };
  const d1 = await makeDevice(D1);
  const { made } = await d1.ask("vault.setup", {});
  const { id: itemId } = await d1.ask("vault.putItem", {
    vault: made,
    plain: { kind: "token", name: "LateSecret", fields: { value: "sk_late_secret" } },
    listing: { name: "LateSecret", kind: "token", modes: ["env"], hosts: [] },
  });
  await d1.ask("vault.lock", {});
  const d2 = await makeDevice(D2);
  await runOn(d2.host, d2.core.inner, d2.core.inner.adb.personal().refresh("s1"));
  assert.equal(d2.core.inner.adb.personal().standing("s1"), "outside");
  // (d1's person takes 216.5 s to get through the prompt the approval asks)
  const getMany = d1.host.secureGetMany!;
  d1.host.secureGetMany = (keys, opts) => Effect.andThen(Effect.sleep(216_500), getMany(keys, opts));
  const origOpen = dialer.open;
  dialer.open = (_inner, id) => Effect.suspend(() => {
    if (id !== D1) return Effect.fail(new CoreError("pair", "wrong peer"));
    const [trusted, phone] = duplexPipe();
    d1.core.inner.runner.fork(serveTrusted(d1.core.inner, D2, D1, trusted));
    return Effect.succeed(phone);
  });
  try {
    await runOn(d2.host, d2.core.inner, personalBegin(d2.core.inner, ["s1"]));
    await d2.host.time.pass(200);
    await d1.host.time.pass(200);
    const code = pairs.shown(d1.core.inner)[0]!.code as string;
    let done: any = null;
    d2.core.inner.runner.fork(Effect.match(personalProve(d2.core.inner, code), {
      onSuccess: (ok) => void (done = { ok }),
      onFailure: (error) => void (done = { error }),
    }));
    for (let i = 0; i < 400 && done === null; i++) {
      await d1.host.time.pass(500);
      await d2.host.time.pass(500);
    }
    assert.equal(done?.error?.code, "pair_ended", "the try ends before the approval comes");
    assert.equal(done.error.message, t("core-misc.lock.pairSignLater"), "said to wait, not to ask again");
    assert.equal(d2.core.inner.adb.personal().standing("s1"), "outside");
    // (d1's person gets through: the device is put on the lock and the vault sealed to it, the line long gone)
    const before = personalCloud.entries.length;
    for (let i = 0; i < 300 && personalCloud.entries.length === before; i++) {
      await d1.host.time.pass(1000);
      await d2.host.time.pass(1000);
    }
    assert.equal(personalCloud.entries.length, before + 1, "the approval signed one entry");
    await d1.host.time.pass(500);
    // (the cloud tells d2 the lock moved, as `/v1/events` does)
    const last = personalCloud.entries[personalCloud.entries.length - 1]!;
    d2.core.inner.adb.personal().cloudNotified("s1", { seq: last.seq, hash: entryHash(last), genesis: entryHash(personalCloud.entries[0]!) });
    await d2.host.time.pass(500);
    assert.equal(d2.core.inner.adb.personal().standing("s1"), "member", "joined as told");
    await d2.host.time.pass(1000);
    const view2 = vaultsView(d2.core.inner, "ws") as any;
    assert.equal(view2.vaults.length, 1, "d2 sees the vault");
    assert.equal(view2.vaults[0].keyed, true, "keyed from the station, no click");
    const opened = await d2.ask("vault.open", { item: itemId });
    assert.equal(opened.plain.fields.value, "sk_late_secret");
  } finally {
    dialer.open = origOpen;
    d1.core.close();
    d2.core.close();
  }
});

test("backwards compatibility: legacy new device hello without boxCerts pairs normally without reading BOX_KEY", async () => {
  const st = fakeStation();
  const personalCloud: { entries: Entry[] } = { entries: [] };
  const D1 = "33".repeat(32);
  const D2 = "44".repeat(32);
  const d1 = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        if (req.method === "GET") return { entries: personalCloud.entries };
        const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
        const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
        for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
        return { entries: personalCloud.entries };
      }
      return st.reply(req);
    });
  });
  d1.core.inner.mesh = () => withoutMesh(D1);
  const ui1 = d1.core.connect();
  const ask1 = async (callName: string, params: Record<string, unknown> = {}) => {
    const id = Math.floor(Math.random() * 1e6) + 200;
    d1.host.takeEmitted();
    call(d1.core, ui1, id, callName, { workspace: "ws", ...params });
    let found: any = undefined;
    for (let i = 0; i < 60 && found === undefined; i++) {
      await d1.host.time.pass(50);
      for (const [, m] of d1.host.takeEmitted()) {
        const rec = m as any;
        if (rec.id === id && ("ok" in rec || "error" in rec)) found = rec;
      }
    }
    assert.ok(found !== undefined && found.error === undefined, `${callName}: ${JSON.stringify(found)}`);
    return found.ok;
  };
  await ask1("vault.setup", {});
  await ask1("vault.lock", {});
  await d1.host.time.pass(50);

  const askedBefore = d1.host.secureAsked.length;
  const [trusted, phone] = duplexPipe();
  d1.core.inner.runner.fork(serveTrusted(d1.core.inner, D2, D1, trusted));
  const d2PersonalKey = key(fill(0x71)).id;
  const d2SignKey = key(fill(0x72)).id;
  // Legacy hello without boxCerts
  await runOn(d1.host, d1.core.inner, phone.send({ t: "hello", v: 1, workspaces: [], kind: "app", label: "legacy", sign_key: d2SignKey, personal: { subs: ["s1"], key: d2PersonalKey } }));
  const codeMsg = await runOn(d1.host, d1.core.inner, phone.next());
  assert.equal(codeMsg?.t, "code");
  const code = pairs.shown(d1.core.inner)[0].code as string;
  const { pairSession, pakeStart, pakeKeys } = await import("../src/pair.ts");
  const p = pakeStart(code, pairSession(D2, D1, ["person:s1"]), (b) => d1.host.randomBytes(b));
  await runOn(d1.host, d1.core.inner, phone.send({ t: "pake", y: hex(p.share) }));
  const r = await runOn(d1.host, d1.core.inner, phone.next());
  assert.equal(r?.t, "pake");
  const unhexLocal = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
  const keys = pakeKeys(p, unhexLocal(r.y), "new")!;
  await runOn(d1.host, d1.core.inner, phone.send({ t: "confirm", mac: hex(keys.mine) }));
  const approved = await runOn(d1.host, d1.core.inner, phone.next());
  assert.equal(approved?.t, "approved");
  assert.deepEqual(approved.workspaces, ["person:s1"]);
  assert.equal(approved.vaults, undefined, "no vaults handed over for legacy hello");
  const askedDelta = d1.host.secureAsked.slice(askedBefore);
  assert.equal(askedDelta.length, 1);
  assert.equal(askedDelta[0]!.key, PERSONAL_KEY, "did not read BOX_KEY when hello had no boxCerts");
  d1.core.close();
});

test("cold-start autoBox race: when signerKnown fires after readStation and vaultCome, vaultReady triggers autoBox", async () => {
  const r = await rig();
  // Publish another device's cert & vault on the station so onElsewhere() is true, while this device has no BOX_PUB yet.
  const otherCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(0x88)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, otherCert);
  r.host.storage.delete(BOX_PUB);
  r.host.secure.delete(BOX_KEY);
  // Simulate cold start where Signer.load() has NOT finished yet when vaultCome/readStation run.
  const realSigner = r.me.signer!.id;
  signerKnown(r.core.inner, null);
  r.putLock();
  await r.host.time.pass(200);
  assert.equal((vaultsView(r.core.inner, "ws") as any).setUp, false, "not set up while signer is null");
  assert.equal(r.st.boxes.has("ab".repeat(32)), false, "no BoxCert published yet");
  // Now Signer.load() finishes and calls signerKnown -> vaultReady -> autoBox!
  signerKnown(r.core.inner, realSigner);
  await r.host.time.pass(300);
  assert.equal((vaultsView(r.core.inner, "ws") as any).setUp, true, "autoBox ran once signer became known");
  assert.equal(r.st.boxes.has("ab".repeat(32)), true, "BoxCert published to station");
  r.core.close();
});

test("handover preserves seq + 1 locally on both d1 and d2 when station temporarily rejects PUT /vault/vaults with vault_invalid, then spreads it once station catches up", async () => {
  const st = fakeStation();
  const personalCloud: { entries: Entry[] } = { entries: [] };
  const D1 = "55".repeat(32);
  const D2 = "66".repeat(32);
  let rejectPutVault = false;
  const makeDevice = async (devId: string) => {
    const s = await started(undefined, 0, undefined, (x) => {
      x.host.appKeys = true;
      stationReplies(x.host, (req) => {
        if (req.url.includes("/v1/me/personal-lock")) {
          if (req.method === "GET") return { entries: personalCloud.entries };
          const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
          const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
          for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
          return { entries: personalCloud.entries };
        }
        if (rejectPutVault && req.method === "PUT" && req.url.includes("/vault/vaults")) {
          return status(400, { error: "device not in lock", code: "vault_invalid" });
        }
        return st.reply(req);
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    const ui = s.core.connect();
    let reqId = 300;
    const ask = async (callName: string, params: Record<string, unknown> = {}) => {
      const id = ++reqId;
      s.host.takeEmitted();
      call(s.core, ui, id, callName, { workspace: "ws", ...params });
      let found: any = undefined;
      for (let i = 0; i < 60 && found === undefined; i++) {
        await s.host.time.pass(50);
        for (const [, m] of s.host.takeEmitted()) {
          const rec = m as any;
          if (rec.id === id && ("ok" in rec || "error" in rec)) found = rec;
        }
      }
      assert.ok(found !== undefined, `${callName}: no answer`);
      assert.equal(found.error, undefined, `${callName}: ${JSON.stringify(found.error)}`);
      return found.ok as any;
    };
    return { ...s, ask };
  };

  const d1 = await makeDevice(D1);
  const { made } = await d1.ask("vault.setup", {});
  const { id: itemId } = await d1.ask("vault.putItem", {
    vault: made,
    plain: { kind: "token", name: "StaleLockSecret", fields: { value: "sk_stale_lock_ok" } },
    listing: { name: "StaleLockSecret", kind: "token", modes: ["env"], hosts: [] },
  });
  await d1.ask("vault.lock", {});
  await d1.host.time.pass(50);

  const d2 = await makeDevice(D2);
  await runOn(d2.host, d2.core.inner, d2.core.inner.adb.personal().refresh("s1"));

  // Station has a stale personal lock cache during pairing handover -> rejects PUT /vault/vaults with 400 vault_invalid!
  rejectPutVault = true;
  const origOpen = dialer.open;
  dialer.open = (_inner, id) => Effect.suspend(() => {
    if (id !== D1) return Effect.fail(new CoreError("pair", "wrong peer"));
    const [trusted, phone] = duplexPipe();
    d1.core.inner.runner.fork(serveTrusted(d1.core.inner, D2, D1, trusted));
    return Effect.succeed(phone);
  });
  try {
    const askedBefore = d1.host.secureAsked.length;
    await runOn(d2.host, d2.core.inner, personalBegin(d2.core.inner, ["s1"]));
    await d2.host.time.pass(200);
    await d1.host.time.pass(200);
    const code = pairs.shown(d1.core.inner)[0].code as string;
    let done: any = null;
    d2.core.inner.runner.fork(Effect.match(personalProve(d2.core.inner, code), {
      onSuccess: (ok) => void (done = { ok }),
      onFailure: (error) => void (done = { error }),
    }));
    for (let i = 0; i < 200 && done === null; i++) {
      await d1.host.time.pass(50);
      await d2.host.time.pass(50);
    }
    assert.ok(done && !done.error, `personalProve failed: ${JSON.stringify(done)}`);
    assert.equal(d1.host.secureAsked.slice(askedBefore).length, 1, "still only 1 biometric prompt on d1");

    // Station still has seq=0 because it rejected PUT /vault/vaults,
    assert.equal(st.vaults.get(made)!.seq, 0, "station rejected PUT during stale lock");
    // ...but BOTH d1 and d2 persisted seq=1 locally!
    const d1Held = (d1.core.inner.data.record("vault", "ws") as any).vaults[made] as Vault;
    assert.equal(d1Held.seq, 1, "d1 preserved seq + 1 locally");
    assert.ok(d1Held.keys.some((k) => k.cert.device === D2), "d1 local vault has d2 key");
    const view2 = vaultsView(d2.core.inner, "ws") as any;
    assert.equal(view2.canSign, true);
    assert.equal(view2.setUp, true);
    assert.equal(view2.vaults[0].keyed, true);

    // Once station catches up on the lock and a read triggers spread, seq + 1 is pushed to the station!
    rejectPutVault = false;
    subscribe(d2.core, 1, 99, { topic: "vaults", workspace: "ws" });
    await d2.host.time.pass(300);
    assert.equal(st.vaults.get(made)!.seq, 1, "station received seq + 1 via spread");
    assert.ok(st.vaults.get(made)!.keys.some((k) => k.cert.device === D2), "station vault has d2 key");

    // And d2 opens the secret cleanly!
    const opened = await d2.ask("vault.open", { item: itemId });
    assert.equal(opened.plain.fields.value, "sk_stale_lock_ok");
  } finally {
    dialer.open = origOpen;
    d1.core.close();
    d2.core.close();
  }
});

test("pairing hands the vault over without waiting on a station that does not answer its write: both devices hold seq + 1 at once, the station brought it once it answers", async () => {
  const st = fakeStation();
  const personalCloud: { entries: Entry[] } = { entries: [] };
  const D1 = "77".repeat(32);
  const D2 = "88".repeat(32);
  // (`held`: the station's answers to PUT /vault/vaults while it is stuck, given once it answers again)
  const stuck = { on: false };
  const held: (() => void)[] = [];
  const reply = (req: HttpRequest) => {
    if (req.url.includes("/v1/me/personal-lock")) {
      if (req.method === "GET") return { entries: personalCloud.entries };
      const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
      const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
      for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
      return { entries: personalCloud.entries };
    }
    return st.reply(req);
  };
  const makeDevice = async (devId: string) => {
    const s = await started(undefined, 0, undefined, (x) => {
      x.host.appKeys = true;
      stationReplies(x.host, reply);
      stationLater(x.host, (req) => {
        if (!stuck.on || req.method !== "PUT" || !req.url.includes("/vault/vaults")) return undefined;
        return new Promise((done) => held.push(() => {
          const said = reply(req);
          done(said instanceof Status ? jsonResponse(said.code, said.body) : jsonResponse(200, said));
        }));
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    const ui = s.core.connect();
    let reqId = 500;
    const ask = async (callName: string, params: Record<string, unknown> = {}) => {
      const id = ++reqId;
      s.host.takeEmitted();
      call(s.core, ui, id, callName, { workspace: "ws", ...params });
      let found: any = undefined;
      for (let i = 0; i < 60 && found === undefined; i++) {
        await s.host.time.pass(50);
        for (const [, m] of s.host.takeEmitted()) {
          const rec = m as any;
          if (rec.id === id && ("ok" in rec || "error" in rec)) found = rec;
        }
      }
      assert.ok(found !== undefined, `${callName}: no answer`);
      assert.equal(found.error, undefined, `${callName}: ${JSON.stringify(found.error)}`);
      return found.ok as any;
    };
    return { ...s, ask };
  };

  const d1 = await makeDevice(D1);
  const { made } = await d1.ask("vault.setup", {});
  const { id: itemId } = await d1.ask("vault.putItem", {
    vault: made,
    plain: { kind: "token", name: "StuckStationSecret", fields: { value: "sk_stuck_ok" } },
    listing: { name: "StuckStationSecret", kind: "token", modes: ["env"], hosts: [] },
  });
  await d1.ask("vault.lock", {});
  await d1.host.time.pass(50);
  const d2 = await makeDevice(D2);
  await runOn(d2.host, d2.core.inner, d2.core.inner.adb.personal().refresh("s1"));

  // The station takes PUT /vault/vaults and answers nothing.
  stuck.on = true;
  const origOpen = dialer.open;
  dialer.open = (_inner, id) => Effect.suspend(() => {
    if (id !== D1) return Effect.fail(new CoreError("pair", "wrong peer"));
    const [trusted, phone] = duplexPipe();
    d1.core.inner.runner.fork(serveTrusted(d1.core.inner, D2, D1, trusted));
    return Effect.succeed(phone);
  });
  try {
    await runOn(d2.host, d2.core.inner, personalBegin(d2.core.inner, ["s1"]));
    await d2.host.time.pass(200);
    await d1.host.time.pass(200);
    const code = pairs.shown(d1.core.inner)[0].code as string;
    let done: any = null;
    const from = d1.host.nowMs();
    d2.core.inner.runner.fork(Effect.match(personalProve(d2.core.inner, code), {
      onSuccess: (ok) => void (done = { ok }),
      onFailure: (error) => void (done = { error }),
    }));
    for (let i = 0; i < 200 && done === null; i++) {
      await d1.host.time.pass(10);
      await d2.host.time.pass(10);
    }
    assert.ok(done && !done.error, `personalProve failed: ${JSON.stringify(done)}`);
    assert.ok(d1.host.nowMs() - from < 1000, `paired in ${d1.host.nowMs() - from} ms of the test clock, not waiting on the station`);
    assert.ok(held.length > 0, "the station was asked, and has not answered");
    assert.equal(st.vaults.get(made)!.seq, 0, "the station holds the version before");
    const d1Held = (d1.core.inner.data.record("vault", "ws") as any).vaults[made] as Vault;
    assert.equal(d1Held.seq, 1, "d1 holds seq + 1");
    assert.ok(d1Held.keys.some((k) => k.cert.device === D2), "sealed to d2");
    const view2 = vaultsView(d2.core.inner, "ws") as any;
    assert.equal(view2.vaults[0].keyed, true, "d2 keyed at once");
    assert.equal(((d2.core.inner.data.record("vault", "ws") as any).vaults[made] as Vault).seq, 1, "d2 holds seq + 1");

    // The station answers again: what it was given and what it is brought next takes seq + 1 there.
    stuck.on = false;
    for (const give of held.splice(0)) give();
    subscribe(d1.core, 1, 99, { topic: "vaults", workspace: "ws" });
    await d1.host.time.pass(300);
    assert.equal(st.vaults.get(made)!.seq, 1, "the station brought seq + 1");
    assert.ok(st.vaults.get(made)!.keys.some((k) => k.cert.device === D2));
    const opened = await d2.ask("vault.open", { item: itemId });
    assert.equal(opened.plain.fields.value, "sk_stuck_ok");
  } finally {
    dialer.open = origOpen;
    d1.core.close();
    d2.core.close();
  }
});

/// The PUTs (not copies) each station of a two-station rig was sent of `/vault/<kind>`.
function putsOf(r: Awaited<ReturnType<typeof rig>>): { st: string[]; st2: string[] } {
  const seen = { st: [] as string[], st2: [] as string[] };
  stationReplies(r.host, (req) => {
    const two = req.headers.some(([k, v]) => k === "x-test-station" && v === "st2");
    const m = /\/vault\/(vaults|items)(\?copy=1)?$/.exec(req.url);
    if (req.method === "PUT" && m && !m[2]) (two ? seen.st2 : seen.st).push(m[1]!);
    return two ? r.st2.reply(req) : r.st.reply(req);
  });
  return seen;
}

test("a vault held on two stations, the first by id found down: its writes go to the other, the one down not asked", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  await r.host.time.pass(1000);
  assert.equal(r.st2.items.get(put.id)?.version, 0, "both hold it");
  // `st` (first by id) found down by its link, `st2` up.
  const stations = r.core.inner.stations;
  mock.method(stations, "online", (a: string) => a === "ws/st2");
  mock.method(stations, "reachable", (a: string) => a === "ws/st2");
  const seen = putsOf(r);
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } });
  await r.ask("vault.setLasts", { vault: id, lasts: "once" });
  assert.deepEqual(seen.st, [], "the station down not asked");
  assert.ok(seen.st2.includes("items") && seen.st2.includes("vaults"), `written on the other: ${JSON.stringify(seen.st2)}`);
  assert.equal(r.st2.items.get(put.id)!.version, 1);
  assert.equal(r.st2.vaults.get(id)!.lasts, "once");
  assert.deepEqual([r.st.items.get(put.id)!.version, r.st.vaults.get(id)!.seq], [0, 0], "the station down unchanged");
  r.core.close();
});

test("a vault held on two stations up, the first stuck: its write tried there WRITE_TRY_MS, then taken on the other; a refusal by the rules there fails it, not passed on", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } } });
  await r.host.time.pass(1000);
  assert.equal(r.st2.vaults.get(id)?.seq, 0, "both hold it");
  const stations = r.core.inner.stations;
  mock.method(stations, "online", () => true);
  mock.method(stations, "reachable", () => true);
  const seen = putsOf(r);
  // `st` takes the PUTs and answers nothing.
  const stuck = { on: true };
  stationLater(r.host, (req) => stuck.on && req.method === "PUT" && !req.headers.some(([k, v]) => k === "x-test-station" && v === "st2") ? new Promise(() => {}) : undefined);
  const from = r.host.nowMs();
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_y" } } }, 600);
  const took = r.host.nowMs() - from;
  assert.ok(took >= 3000 && took < 4000, `the other tried once the first had WRITE_TRY_MS: ${took} ms`);
  assert.equal(r.st2.items.get(put.id)!.version, 1, "taken on the other");
  await r.ask("vault.setLasts", { vault: id, lasts: "once" }, 600);
  assert.equal(r.st2.vaults.get(id)!.lasts, "once", "the vault's version too");
  assert.equal(r.st.vaults.get(id)!.seq, 0, "the stuck station unchanged");
  // `st` answers again, refusing by the rules: the write fails at once, `st2` not asked.
  stuck.on = false;
  stationLater(r.host, () => undefined);
  await r.host.time.pass(1000);
  seen.st2.length = 0;
  stationReplies(r.host, (req) => {
    const two = req.headers.some(([k, v]) => k === "x-test-station" && v === "st2");
    if (req.method === "PUT" && /\/vault\/(items|vaults)$/.test(req.url)) {
      if (two) seen.st2.push(req.url);
      else return status(400, { error: "invalid", code: "vault_invalid" });
    }
    return two ? r.st2.reply(req) : r.st.reply(req);
  });
  await fails(r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_z" } } }), "vault_invalid");
  await fails(r.ask("vault.setLasts", { vault: id, lasts: "hour" }), "vault_invalid");
  stationReplies(r.host, (req) => {
    const two = req.headers.some(([k, v]) => k === "x-test-station" && v === "st2");
    if (req.method === "PUT" && /\/vault\/(items|vaults)$/.test(req.url)) {
      if (two) seen.st2.push(req.url);
      else return status(409, { error: "seq", code: "vault_conflict" });
    }
    return two ? r.st2.reply(req) : r.st.reply(req);
  });
  await fails(r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_z" } } }), "vault_conflict");
  assert.deepEqual(seen.st2, [], "never passed on to the other");
  r.core.close();
});

test("askAnswers and vaultsView report noKey on a !keyed device for encrypted use/describe/remove/typed-save requests, keep plain approve, and flip back to approve once keyed", async () => {
  const d1 = await rig();
  d1.putLock();
  const setup = await d1.ask("vault.setup", {});
  const put = await d1.ask("vault.putItem", {
    vault: setup.made,
    plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } },
    listing: { name: "GitHub", kind: "token", modes: ["proxy"], hosts: ["api.github.com"], lasts: "hour" },
  });
  await d1.ask("vault.lock", {});
  const d2 = await secondDevice(d1);
  const v1 = await d1.watch(1, { topic: "vaults", workspace: "ws" });
  const v2 = await d2.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(v1().vaults[0].keyed, true);
  assert.equal(v2().vaults[0].keyed, false);

  const reqBox = boxPublic(fill(9));
  const rUse: Request = { id: "r_use", ws: "ws", vault: setup.made, item: put.id, session: "k1", chat: "7", mode: "proxy", hosts: ["api.github.com"], reason: "use it", box: reqBox, at: 1, status: "pending", owner: "a@x.com" };
  const rDesc: Request = { id: "r_desc", ws: "ws", vault: setup.made, item: put.id, session: "k1", chat: "7", mode: "proxy", hosts: [], reason: "rename it", box: reqBox, at: 2, status: "pending", owner: "a@x.com", describe: { name: "GitHub 2", about: "updated", was: { name: "GitHub", about: "" } } };
  const rRem: Request = { id: "r_rem", ws: "ws", vault: setup.made, item: put.id, session: "k1", chat: "7", mode: "proxy", hosts: [], reason: "delete it", box: reqBox, at: 3, status: "pending", owner: "a@x.com", remove: { name: "GitHub" } };
  const rTyped: Request = { id: "r_typed", ws: "ws", vault: "", item: "i_01JATYPED00000000000000001", session: "k1", chat: "7", mode: "env", hosts: [], reason: "type it", box: reqBox, at: 4, status: "pending", owner: "a@x.com", save: { kind: "token", name: "Typed", modes: ["env"], hosts: [], typed: true } };
  const rPlain: Request = { id: "r_plain", ws: "ws", vault: "plain", item: "i_plain", session: "k1", chat: "7", mode: "proxy", hosts: [], reason: "plain use", box: reqBox, at: 5, status: "pending", owner: "a@x.com" };
  for (const req of [rUse, rDesc, rRem, rTyped, rPlain]) {
    d1.st.requests.push(req);
    d1.push("vault-request", req);
    d2.push("vault-request", req);
  }
  await d1.host.time.pass(500);
  await d2.host.time.pass(500);
  d1.take();
  d2.take();

  const queries = [
    { request: "r_use", save: false },
    { request: "r_desc", save: true },
    { request: "r_rem", save: true },
    { request: "r_typed", save: true },
    { request: "r_plain", save: false },
    { request: "r_unsynced_use", save: false },
    { request: "r_unsynced_save", save: true },
  ];

  // Keyed device: all approve
  assert.deepEqual(askAnswers(d1.core.inner, "ws", queries), [
    { answer: "approve", lasts: "hour" },
    { answer: "approve" },
    { answer: "approve" },
    { answer: "approve" },
    { answer: "approve", lasts: "chat" },
    { answer: "approve", lasts: "chat" },
    { answer: "approve" },
  ]);
  assert.deepEqual(
    (vaultsView(d1.core.inner, "ws") as any).requests.map((x: any) => [x.id, x.noKey]),
    [["r_use", undefined], ["r_desc", undefined], ["r_rem", undefined], ["r_typed", undefined]],
  );

  // !keyed device: encrypted requests report noKey, plain stays approve
  assert.deepEqual(askAnswers(d2.core.inner, "ws", queries), [
    { answer: "noKey", lasts: "hour" },
    { answer: "noKey" },
    { answer: "noKey" },
    { answer: "noKey" },
    { answer: "approve", lasts: "chat" },
    { answer: "noKey", lasts: "chat" },
    { answer: "noKey" },
  ]);
  assert.deepEqual(
    (vaultsView(d2.core.inner, "ws") as any).requests.map((x: any) => [x.id, x.noKey]),
    [["r_use", true], ["r_desc", true], ["r_rem", true], ["r_typed", true]],
  );

  // Once d1 gives d2 the vault key and d2 receives the updated vault, askAnswers & vaultsView flip back to approve
  let changed = 0;
  const origChanged = d2.core.inner.views?.vaultChanged?.bind(d2.core.inner.views);
  if (d2.core.inner.views) {
    d2.core.inner.views.vaultChanged = (ws: string | null) => {
      if (ws === "ws" || ws === null) changed++;
      origChanged?.(ws);
    };
  }
  const cert = d2.st.boxes.get(d1.phone.hex)!;
  d1.push("vault-box", cert);
  await d1.host.time.pass(500);
  d1.take();
  await d1.ask("vault.addDevice", { vault: setup.made, device: d1.phone.hex });
  const updated = d1.st.vaults.get(setup.made)!;
  assert.ok(updated.keys.some((k) => k.cert.device === d1.phone.hex), "d1 keyed d2");
  d2.push("vault", updated);
  await d2.host.time.pass(500);
  d2.take();
  assert.ok(changed > 0, "vaultChanged fired on d2");
  assert.equal(v2().vaults[0].keyed, true);
  assert.deepEqual(askAnswers(d2.core.inner, "ws", queries), [
    { answer: "approve", lasts: "hour" },
    { answer: "approve" },
    { answer: "approve" },
    { answer: "approve" },
    { answer: "approve", lasts: "chat" },
    { answer: "approve", lasts: "chat" },
    { answer: "approve" },
  ]);
  assert.deepEqual(
    (vaultsView(d2.core.inner, "ws") as any).requests.map((x: any) => [x.id, x.noKey]),
    [["r_use", undefined], ["r_desc", undefined], ["r_rem", undefined], ["r_typed", undefined]],
  );
  d1.core.close();
  d2.core.close();
});

test("askAnswers and vaultsView report noKey (never setUp) for save requests when an existing personal vault is unkeyed and this device is not setUp yet", async () => {
  const d1 = await rig();
  d1.putLock();
  const setup = await d1.ask("vault.setup", {});
  // Second device on the lock, holding d1's personal vault, before publishing its own box cert (`setUp === false`).
  const d2 = await rig(false, false, {}, undefined, { twin: d1, seed: fill(2) });
  d2.putLock();
  const v1 = d1.st.vaults.get(setup.made)!;
  d2.push("vault", v1);
  const reqBox = boxPublic(fill(9));
  const rSealedSave: Request = {
    id: "r_sealed_save",
    ws: "ws",
    vault: "",
    item: "i_01JASEALED0000000000000001",
    session: "k1",
    chat: "7",
    mode: "ssh",
    hosts: [],
    reason: "keep router login",
    box: reqBox,
    at: 10,
    status: "pending",
    owner: "a@x.com",
    save: { kind: "login", name: "Router root", username: "root", modes: ["ssh"], hosts: [] },
    sealed: [{ device: "ab".repeat(32), box: boxPublic(fill(11)), secret: "sealed-to-d1" }],
  };
  const rTypedSave: Request = {
    id: "r_typed_save",
    ws: "ws",
    vault: "",
    item: "i_01JATYPED00000000000000002",
    session: "k1",
    chat: "7",
    mode: "env",
    hosts: [],
    reason: "type token",
    box: reqBox,
    at: 11,
    status: "pending",
    owner: "a@x.com",
    save: { kind: "token", name: "API token", modes: ["env"], hosts: [], typed: true },
  };
  for (const req of [rSealedSave, rTypedSave]) {
    d1.st.requests.push(req);
    d2.push("vault-request", req);
  }
  await d2.host.time.pass(200);
  d2.take();
  // Remove any box cert on d2 so `setUp` is strictly false while `Personal` is present and unkeyed.
  d2.st.boxes.delete(d1.phone.hex);
  const held2 = d2.core.inner.data.record("vault", "ws") as any;
  if (held2) {
    const nextBoxes = { ...(held2.boxes ?? {}) };
    delete nextBoxes[d1.phone.hex];
    d2.core.inner.data.put("vault", "ws", { ...held2, boxes: nextBoxes });
  }
  const view2 = vaultsView(d2.core.inner, "ws") as any;
  assert.equal(view2.canSign, true);
  assert.equal(view2.setUp, false);
  assert.equal(view2.vaults.length, 1);
  assert.equal(view2.vaults[0].keyed, false);
  assert.deepEqual(
    view2.requests.map((x: any) => [x.id, x.noKey ?? false]),
    [["r_sealed_save", true], ["r_typed_save", true]],
  );
  assert.deepEqual(
    askAnswers(d2.core.inner, "ws", [
      { request: "r_sealed_save", save: true },
      { request: "r_typed_save", save: true },
      { request: "r_unsynced_save", save: true },
    ]),
    [{ answer: "noKey" }, { answer: "noKey" }, { answer: "noKey" }],
  );
  d1.core.close();
  d2.core.close();
});

/// Android's secure storage after the screen lock was taken off (apps/mbui/android CoreHost.java): what was kept for
/// the person (`user: true`) before can never be read again (`key_invalidated`, said before anyone is asked); a value
/// kept since is (`PERSON` made anew as it is kept), while there is a screen lock again (`screen.on`), else keeping one
/// fails `no_device_lock`.
function screenLockTakenOff(host: FakeHost) {
  const dead = new Set([...host.secure].filter(([, v]) => v.user).map(([k]) => k));
  const screen = { on: true };
  const get = host.secureGet!, many = host.secureGetMany!, set = host.secureSet!;
  host.secureGet = (k, o) => (o.user && dead.has(k) ? Effect.fail(new HostError("key_invalidated")) : get(k, o));
  host.secureGetMany = (ks, o) => (o.user && ks.some((k) => dead.has(k)) ? Effect.fail(new HostError("key_invalidated")) : many(ks, o));
  host.secureSet = (k, v, o) =>
    o.user && !screen.on ? Effect.fail(new HostError("no_device_lock")) : Effect.tap(set(k, v, o), () => Effect.sync(() => void dead.delete(k)));
  return screen;
}

const boxPub = (r: { host: FakeHost }) => {
  const b = r.host.storage.get(BOX_PUB);
  return b === undefined ? null : new TextDecoder().decode(b);
};

test("FB-51: the box key the screen lock taken off ended is made anew as it is read: no key to the vaults shown here (申请授权, the recovery words), not a key it cannot open; the recovery words key it back in and a vault made since opens", async () => {
  const r = await rig();
  r.putLock();
  const { words, made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  await r.ask("vault.lock", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const was = r.st.boxes.get("ab".repeat(32))!;
  const dead = boxPub(r);
  assert.equal(was.box, dead);
  screenLockTakenOff(r.host);
  // Opening the item: the key cannot be read; the person told it was made anew and the ways back.
  await assert.rejects(r.ask("vault.open", { item: put.id }), (e: Error & { code?: string }) => {
    assert.equal(e.code, "key_invalidated");
    assert.equal(e.message, t("core-misc.vault.keyRenewed"));
    return true;
  });
  await r.host.time.pass(500);
  r.take();
  // A new box key, kept for the person; its certificate published anew (dated later, the same recovery key).
  const fresh = boxPub(r);
  assert.ok(fresh !== null && fresh !== dead, "a new box key");
  assert.equal(boxPublic(r.host.secure.get(BOX_KEY)!.value), fresh);
  assert.ok(r.host.secure.get(BOX_KEY)!.user);
  const cert = r.st.boxes.get("ab".repeat(32))!;
  assert.deepEqual([cert.box, cert.recovery, cert.at > was.at, signedOk(cert, TAG.box)], [fresh, was.recovery, true, true]);
  // Set up, no key to the vault: its page offers 申请授权 and the recovery words (vault_no_key_node), never 「已授权」.
  assert.equal(vaults().setUp, true);
  assert.deepEqual(vaults().vaults.map((v: any) => [v.id, v.keyed, v.recoverable]), [[id, false, true]]);
  // The recovery words: the vault's key sealed to the new box key, the item opened with it.
  assert.deepEqual(await r.ask("vault.recover", { words }), { recovered: 1, others: 0 });
  const v = r.st.vaults.get(id)!;
  assert.equal(v.keys.find((k) => k.cert.device === "ab".repeat(32))!.cert.box, fresh);
  assert.equal(vaults().vaults[0].keyed, true);
  await r.ask("vault.lock", {});
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  // The vault deleted and another made: sealed to the new box key, it opens (not refused at once again).
  await r.ask("vault.delete", { vault: id });
  const made = await r.ask("vault.create", { name: "mine" });
  const again = await r.ask("vault.putItem", { vault: made.id, plain: { kind: "token", name: "x", fields: { value: "y" } } });
  assert.equal(r.st.vaults.get(made.id)!.keys.find((k) => k.cert.device === "ab".repeat(32))!.cert.box, fresh);
  await r.ask("vault.lock", {});
  assert.equal((await r.ask("vault.open", { item: again.id })).plain.fields.value, "y");
  r.core.close();
});

test("FB-51: a vault made after the box key ended, before it was read, is sealed to the key kept now: the box key read once more makes it anew, and the vault made then opens", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  await r.ask("vault.lock", {});
  screenLockTakenOff(r.host);
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "a", fields: { value: "b" } } }).catch((e) => e);
  assert.equal(put.code, "key_invalidated");
  await r.host.time.pass(500);
  const made = await r.ask("vault.create", { name: "again" });
  const item = await r.ask("vault.putItem", { vault: made.id, plain: { kind: "token", name: "x", fields: { value: "y" } } });
  await r.ask("vault.lock", {});
  assert.equal((await r.ask("vault.open", { item: item.id })).plain.fields.value, "y");
  r.core.close();
});

test("FB-51: the box key ended on the second device: another device of the person's that has the vault's key gives it to the new box key, and it opens the item", async () => {
  const d1 = await rig();
  d1.putLock();
  const setup = await d1.ask("vault.setup", {});
  const put = await d1.ask("vault.putItem", { vault: setup.made, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const d2 = await secondDevice(d1);
  d1.push("vault-box", d2.st.boxes.get(d1.phone.hex)!);
  await d1.host.time.pass(500);
  d2.push("vault", d1.st.vaults.get(setup.made)!);
  await d2.host.time.pass(500);
  const vaults = await d2.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().vaults[0].keyed, true);
  await d1.ask("vault.lock", {});
  screenLockTakenOff(d2.host);
  await fails(d2.ask("vault.open", { item: put.id }), "key_invalidated");
  await d2.host.time.pass(500);
  assert.equal(vaults().vaults[0].keyed, false, "no key here, not a key it cannot open");
  // 申请授权: its certificate (the new box key's) published again; the first device, asked there, gives it the key.
  assert.deepEqual(await d2.ask("vault.ask", {}), { asked: 1 });
  const cert = d2.st.boxes.get(d1.phone.hex)!;
  assert.equal(cert.box, boxPub(d2));
  d1.push("vault-box", cert);
  await d1.host.time.pass(500);
  assert.deepEqual(await d1.ask("vault.addDevice", { vault: setup.made, device: d1.phone.hex }), { added: 1 });
  d2.push("vault", d1.st.vaults.get(setup.made)!);
  await d2.host.time.pass(500);
  assert.equal(vaults().vaults[0].keyed, true);
  assert.equal((await d2.ask("vault.open", { item: put.id })).plain.fields.value, "ghp_x");
  d1.core.close();
  d2.core.close();
});

test("FB-51: the box key ended with no screen lock set again yet: no box key kept, so no vault shown keyed here; the screen lock set, the recovery words key it back in", async () => {
  const r = await rig();
  r.putLock();
  const { words, made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "a", fields: { value: "b" } } });
  await r.ask("vault.lock", {});
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const screen = screenLockTakenOff(r.host);
  screen.on = false;
  await fails(r.ask("vault.open", { item: put.id }), "no_device_lock");
  await r.host.time.pass(500);
  assert.equal(boxPub(r), null, "the dead key's public half not kept");
  assert.deepEqual(vaults().vaults.map((v: any) => v.keyed), [false]);
  await fails(r.ask("vault.recover", { words }), "no_device_lock");
  screen.on = true;
  assert.deepEqual(await r.ask("vault.recover", { words }), { recovered: 1, others: 0 });
  assert.equal(r.st.boxes.get("ab".repeat(32))!.box, boxPub(r));
  assert.equal(vaults().vaults[0].keyed, true);
  await r.ask("vault.lock", {});
  assert.equal((await r.ask("vault.open", { item: put.id })).plain.fields.value, "b");
  r.core.close();
});

for (const held of [["box"], ["signer"], ["box", "signer"]] as string[][]) {
test(`restarted, this device's ${held.join(" and ")} key${held.length > 1 ? "s" : ""} not read yet: its vaults and cards say keyed as the run before read them, never 未获此库授权 for the moment`, async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"], lasts: "hour" } });
  await r.ask("vault.lock", {});
  const req: Request = { id: "r_use", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", hosts: ["api.github.com"], reason: "use it", box: boxPublic(fill(9)), at: 1, status: "pending", owner: "a@x.com" };
  r.st.requests.push(req);
  r.push("vault-request", req);
  await r.host.time.pass(500);
  r.take();
  // The keys read slowly at start (a desktop's storage and keychain busy as the app opens).
  let letGo = () => {};
  const gate = new Promise<void>((done) => (letGo = done));
  const get = r.host.storageGet.bind(r.host);
  const secure = r.host.secureGet!.bind(r.host);
  if (held.includes("box")) r.host.storageGet = (k) => (k === BOX_PUB ? Effect.flatMap(Effect.promise(() => gate), () => get(k)) : get(k));
  if (held.includes("signer")) r.host.secureGet = (k, o) => (k === Signer.KEY ? Effect.flatMap(Effect.promise(() => gate), () => secure(k, o)) : secure(k, o));
  await r.restart();
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const shown = () => [vaults().setUp, vaults().canSign, vaults().vaults.map((v: any) => v.keyed), vaults().requests.map((x: any) => x.noKey ?? false)];
  const answers = () => askAnswers(r.core.inner, "ws", [{ request: "r_use", save: false }, { request: "r_save", save: true }]);
  assert.deepEqual(shown(), [true, true, [true], [false]]);
  assert.deepEqual(answers(), [{ answer: "approve", lasts: "hour" }, { answer: "approve" }]);
  letGo();
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(shown(), [true, true, [true], [false]]);
  assert.deepEqual(answers(), [{ answer: "approve", lasts: "hour" }, { answer: "approve" }]);
  r.core.close();
});
}

/// Reads of `key` held at the next start till `letGo` (a desktop's storage or keychain busy as the app opens).
function heldAtStart(r: Awaited<ReturnType<typeof rig>>, key: string): () => void {
  let letGo = () => {};
  const gate = new Promise<void>((done) => (letGo = done));
  const get = r.host.storageGet.bind(r.host);
  r.host.storageGet = (k) => (k === key ? Effect.flatMap(Effect.promise(() => gate), () => get(k)) : get(k));
  return () => {
    r.host.storageGet = get;
    letGo();
  };
}

test("restarted, a secret to keep sealed to this device's older box key: said sealed elsewhere (notHere) before the box key is read as after", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const req: Request = { id: "r_s", ws: "ws", vault: id, item: "i_new", session: "k1", chat: "7", mode: "proxy", hosts: [], reason: "keep", box: boxPublic(fill(9)), at: 1, status: "pending", owner: "a@x.com", save: { kind: "token", name: "N", modes: ["proxy"], hosts: [] }, sealed: [{ device: "ab".repeat(32), box: boxPublic(fill(77)), secret: "x" }] };
  r.st.requests.push(req);
  r.push("vault-request", req);
  await r.host.time.pass(500);
  r.take();
  const letGo = heldAtStart(r, BOX_PUB);
  await r.restart();
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  const shown = () => [askAnswers(r.core.inner, "ws", [{ request: "r_s", save: true }]), vaults().requests.map((x: any) => [x.id, x.notHere ?? false, x.noKey ?? false])];
  assert.deepEqual(shown(), [[{ answer: "notHere" }], [["r_s", true, false]]]);
  letGo();
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(shown(), [[{ answer: "notHere" }], [["r_s", true, false]]]);
  r.core.close();
});

test("a key that could not be read at a start is not kept as none: the start after shows the vault keyed while it reads it", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  await r.host.time.pass(500);
  for (const what of ["box", "signer"]) {
    const get = r.host.storageGet.bind(r.host);
    const secure = r.host.secureGet!.bind(r.host);
    if (what === "box") r.host.storageGet = (k) => (k === BOX_PUB ? Effect.fail(new HostError("busy")) : get(k));
    else r.host.secureGet = (k, o) => (k === Signer.KEY ? Effect.fail(new HostError("busy")) : secure(k, o));
    await r.restart();
    r.host.storageGet = get;
    r.host.secureGet = secure;
    let letGo = () => {};
    const gate = new Promise<void>((done) => (letGo = done));
    if (what === "box") r.host.storageGet = (k) => (k === BOX_PUB ? Effect.flatMap(Effect.promise(() => gate), () => get(k)) : get(k));
    else r.host.secureGet = (k, o) => (k === Signer.KEY ? Effect.flatMap(Effect.promise(() => gate), () => secure(k, o)) : secure(k, o));
    await r.restart();
    const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
    assert.deepEqual([vaults().setUp, vaults().canSign, vaults().vaults.map((v: any) => v.keyed)], [true, true, [true]], what);
    letGo();
    await r.host.time.pass(500);
    r.take();
    assert.deepEqual([vaults().setUp, vaults().canSign, vaults().vaults.map((v: any) => v.keyed)], [true, true, [true]], what);
    r.host.storageGet = get;
    r.host.secureGet = secure;
  }
  r.core.close();
});

for (const what of ["pinned", "key"]) {
  test(`no safe mode, restarted, the person's own lock (${what === "pinned" ? "its chain pinned" : "this device's key in it"}) not read from the device yet: the vaults' page waits, the cards answered as keyed, never 未获此库授权 or 开启 for the moment`, async () => {
    const r = await ownRig({ begun: true });
    const { made } = await r.ask("vault.setup", {});
    const put = await r.ask("vault.putItem", { vault: made, plain: { kind: "token", name: "GitHub", fields: { value: "x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["a.com"], lasts: "hour" } });
    const req: Request = { id: "r_use", ws: "ws", vault: made, item: put.id, session: "k1", chat: "7", mode: "proxy", hosts: ["a.com"], reason: "use", box: boxPublic(fill(9)), at: 1, status: "pending", owner: "a@x.com" };
    r.st.requests.push(req);
    r.push("vault-request", req);
    await r.host.time.pass(500);
    r.take();
    // (read 1.5 s into the start, by the core's clock)
    const key = what === "pinned" ? `personal-lock-${hex(utf8("s1"))}` : "personal-signer-id";
    const get = r.host.storageGet.bind(r.host);
    r.host.storageGet = (k) => (k === key ? Effect.flatMap(Effect.sleep("1500 millis"), () => get(k)) : get(k));
    await r.restart();
    const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
    const answers = () => askAnswers(r.core.inner, "ws", [{ request: "r_use", save: false }, { request: "r_x", save: true }]);
    assert.equal(vaults(), undefined, "no value yet: the page waits");
    assert.deepEqual(answers(), [{ answer: "approve", lasts: "hour" }, { answer: "approve" }]);
    // 允许 pressed meanwhile: it waits for the lock as read from the device, and goes through by it.
    assert.equal(r.core.inner.adb.personal().loaded("s1"), false);
    assert.equal((await r.ask("vault.approve", { request: "r_use", scope: "once" })).request, "r_use");
    r.host.storageGet = get;
    await r.host.time.pass(500, 10);
    r.take();
    assert.deepEqual([vaults().setUp, vaults().canSign, vaults().vaults.map((v: any) => v.keyed)], [true, true, [true]]);
    r.core.close();
  });
}

test("FB-72: personal vault signed by a currently-trusted device with a stale peer device absent from local prefixes and vaultTook approves secret_use and auto-rekeys instead of failing vault_unknown", async () => {
  const r = await ownRig({ begun: true });
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", {
    vault: id,
    plain: { kind: "token", name: "OldToken", fields: { value: "tok_old" } },
    listing: { name: "OldToken", kind: "token", modes: ["proxy"], hosts: ["api.example.com"], lasts: "hour" },
  });
  await r.ask("vault.lock", {});
  // Simulate an older personal vault version signed by this device (same sig.key) that also carried a 3rd device cert
  // no longer present in the current personal lock or any prefix / vaultTook.
  const ghostSigner = key(fill(0x93));
  const ghostCert = sign({ v: 1 as const, ws: "ws", device: ghostSigner.hex, box: boxPublic(fill(0x94)), at: 1500 }, TAG.box, ghostSigner);
  const cur = r.st.vaults.get(id)!;
  const { sig: _, ...rest } = cur;
  const stale = sign(
    { ...rest, seq: cur.seq + 1, keys: [...cur.keys, { cert: ghostCert, wrapped: cur.keys[0]!.wrapped }], at: cur.at + 1 },
    TAG.vault,
    r.me.signer!,
  );
  r.st.vaults.set(id, stale);
  r.core.inner.data.forgetRecord("vaultTook", "ws");
  const req: Request = {
    id: "r_fb72_use", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7",
    mode: "proxy", hosts: ["api.example.com"], reason: "use old secret", box: boxPublic(fill(9)), at: 2000, status: "pending", owner: "a@x.com",
  };
  r.st.requests.push(req);
  await r.restart();
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500, 10);
  r.take();
  // Shown as waiting (not vanished) and asks nobody in the background.
  assert.deepEqual(vaults().vaults.map((v: any) => [v.id, Boolean(v.waits)]), [[id, true]]);
  // Approving secret_use succeeds (no vault_unknown) and triggers auto-rekey removing ghostCert.
  const granted = await r.ask("vault.approve", { request: "r_fb72_use", scope: "once" });
  assert.equal(granted.request, "r_fb72_use");
  await r.host.time.pass(500, 10);
  r.take();
  const rekeyed = r.st.vaults.get(id)!;
  assert.equal(rekeyed.epoch, stale.epoch + 1, "rekeyed to next epoch");
  assert.deepEqual(rekeyed.keys.map((k) => k.cert.device), ["ab".repeat(32)], "stale peer device removed");
  assert.equal(r.st.items.get(put.id)!.epoch, rekeyed.epoch, "old item re-encrypted under new epoch");
  assert.equal(vaults().vaults.find((v: any) => v.id === id)?.waits, undefined, "no longer waiting after rekey");
  // Security check: a vault signed by the unknown/removed ghost device is still rejected.
  const forgedId = "v_01M8BN3WQSS0D32BGTC4DNVP26";
  const forged = sign({ ...stale, id: forgedId, seq: 0 }, TAG.vault, ghostSigner);
  r.st.vaults.set(forgedId, forged);
  r.push("vault", forged);
  await r.host.time.pass(500, 10);
  r.take();
  assert.equal(vaults().vaults.some((v: any) => v.id === forgedId), false, "vault signed by removed/unknown device stays rejected");
  r.core.close();
});

test("FB-72: secret_save rekeys a stale-device personal vault inline and syncs on cold cache instead of creating a duplicate personal vault", async () => {
  const r = await ownRig({ begun: true });
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", {
    vault: id,
    plain: { kind: "token", name: "Existing", fields: { value: "tok_1" } },
    listing: { name: "Existing", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] },
  });
  await r.ask("vault.lock", {});
  // Make the existing personal vault carry a removed peer device cert absent from local prefixes and vaultTook.
  const ghostSigner = key(fill(0x95));
  const ghostCert = sign({ v: 1 as const, ws: "ws", device: ghostSigner.hex, box: boxPublic(fill(0x96)), at: 1500 }, TAG.box, ghostSigner);
  const cur = r.st.vaults.get(id)!;
  const { sig: _, ...rest } = cur;
  const stale = sign(
    { ...rest, seq: cur.seq + 1, keys: [...cur.keys, { cert: ghostCert, wrapped: cur.keys[0]!.wrapped }], at: cur.at + 1 },
    TAG.vault,
    r.me.signer!,
  );
  r.st.vaults.set(id, stale);
  r.core.inner.data.forgetRecord("vaultTook", "ws");
  // Simulate cold local vault cache right after reconnect while station sends save-request pointing at `id`.
  const myCert = r.st.boxes.get("ab".repeat(32))!;
  const saveReq: Request = {
    id: "r_fb72_save", ws: "ws", vault: id, item: "i_01M8BN3WQSS0D32BGTC4DNVP99", session: "k1", chat: "7",
    mode: "proxy", hosts: ["api.example.com"], reason: "save new secret", box: boxPublic(fill(9)), at: 2000, status: "pending", owner: "a@x.com",
    save: { kind: "token", name: "NewToken", modes: ["proxy"], hosts: ["api.example.com"] },
    sealed: [{ device: myCert.device, box: myCert.box, secret: sealWith(myCert.box, utf8(JSON.stringify({ value: "tok_2" })), saveContext("ws", "r_fb72_save"), fill(41)) }],
  };
  r.st.requests.push(saveReq);
  const h = structuredClone(r.core.inner.data.record("vault", "ws") as any);
  h.vaults = {};
  h.on = {};
  h.at = {};
  h.requests = { r_fb72_save: saveReq };
  // First, if the station cannot be read on a cold cache while r.vault names an existing personal vault,
  // refuse instead of silently splitting a duplicate personal vault.
  h.asked = { r_fb72_save: "offline-station" };
  r.core.inner.data.put("vault", "ws", h);
  await fails(r.ask("vault.approve", { request: "r_fb72_save", scope: "once" }), "vault_no_key");
  assert.equal(r.st.vaults.size, 1, "still only one personal vault after cold-cache refusal");
  // Now with the real reachable station S, approving syncs from S, rekeys the stale personal vault inline, and saves into it.
  h.asked = { r_fb72_save: S };
  r.core.inner.data.put("vault", "ws", h);
  const saved = await r.ask("vault.approve", { request: "r_fb72_save", scope: "once" });
  assert.equal(saved.vault, id, "saved into the existing personal vault, not a newly split one");
  assert.equal(r.st.vaults.size, 1, "still exactly one personal vault on station");
  const updated = r.st.vaults.get(id)!;
  assert.equal(updated.epoch, stale.epoch + 1, "existing personal vault rekeyed inline");
  assert.deepEqual(updated.keys.map((k) => k.cert.device), ["ab".repeat(32)], "stale peer device dropped");
  assert.equal(r.st.items.get("i_01M8BN3WQSS0D32BGTC4DNVP99")!.vault, id);
  assert.equal(r.st.items.get(put.id)!.epoch, updated.epoch, "previous item carried onto new epoch");
  r.core.close();
});

test("an in-flight readStation cannot resurrect a request settled while the read was awaiting later endpoints", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const req: Request = { id: "r_race", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", hosts: ["api.github.com"], reason: "use", box: boxPublic(fill(9)), at: 1, status: "pending", owner: "a@x.com" };
  r.st.requests.push(req);
  r.push("vault-request", req);
  await r.host.time.pass(500);
  r.take();
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual(vaults().requests.map((x: any) => x.id), ["r_race"]);
  // Hold GET /vault/vaults inside readStation after GET /vault/requests already returned r_race.
  let releaseRead: (() => void) | null = null;
  let heldRead = false;
  stationLater(r.host, (httpReq) => {
    if (!heldRead && httpReq.method === "GET" && httpReq.url.includes("/vault/vaults")) {
      heldRead = true;
      return new Promise((resolve) => (releaseRead = () => resolve(jsonResponse(200, r.st.reply(httpReq)))));
    }
    return undefined;
  });
  const reading = r.core.inner.runner.run(readStation(r.core.inner, "ws/st"));
  for (let i = 0; i < 50 && releaseRead === null; i++) await r.host.time.pass(10);
  assert.ok(releaseRead !== null, "readStation reached /vault/vaults after /vault/requests");
  // Approve r_race while readStation is still suspended.
  await r.ask("vault.approve", { request: "r_race", scope: "once" });
  assert.deepEqual(vaults().requests, [], "removed right after approve");
  // Now let the in-flight readStation finish applying its stale /vault/requests snapshot.
  stationLater(r.host, () => undefined);
  releaseRead!();
  await reading;
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(vaults().requests, [], "stale readStation must not resurrect settled request");
  r.core.close();
});

test("denying or approving a request already expired on the station drops it from vaults immediately", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } }, listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] } });
  const req: Request = { id: "r_stale", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", hosts: ["api.github.com"], reason: "use", box: boxPublic(fill(9)), at: 1, status: "pending", owner: "a@x.com" };
  r.st.requests.push(req);
  r.push("vault-request", req);
  await r.host.time.pass(500);
  r.take();
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.deepEqual(vaults().requests.map((x: any) => x.id), ["r_stale"]);
  // Simulate the request expiring on the station without the client having heard the event yet.
  r.st.requests.length = 0;
  stationReplies(r.host, (httpReq) => {
    if (httpReq.method === "POST" && httpReq.url.includes("/vault/denials")) {
      return status(409, { error: "the request is expired", code: "vault_refused" });
    }
    return r.st.reply(httpReq);
  });
  await fails(r.ask("vault.deny", { request: "r_stale" }), "vault_refused");
  await r.host.time.pass(500);
  r.take();
  assert.deepEqual(vaults().requests, [], "expired request is removed from vaults after vault_refused");
  r.core.close();
});

test("vault calls r14: encrypted approve positive/negative and #remove single-vault lock during deleteItem #ready reject with auth_stale and 0 writes", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const v = [...r.st.vaults.values()][0]!;
  const { id } = (await r.ask("vault.putItem", {
    vault: v.id,
    plain: { kind: "token", name: "API", fields: { value: "sec-1" }, domains: [], notes: "" },
    listing: { name: "API", kind: "token", modes: ["env"], hosts: [] },
  })) as { id: string };

  // 1. Real encrypted vault.approve positive control -> POST /vault/grants === 1
  const keeper = fill(9);
  const reqOk: Request = { id: "r_ok_r14", ws: "ws", vault: v.id, item: id, session: "k1", chat: "7", mode: "env", reason: "need", box: boxPublic(keeper), at: 1, status: "pending" };
  r.st.requests.push(reqOk);
  await r.ask("vault.approve", { request: "r_ok_r14", scope: "once" });
  assert.equal(r.st.grants.length, 1, "positive control must post /vault/grants once");

  // 2. Real encrypted vault.approve negative: workspaceAuthGen bumps during #request async fetch -> auth_stale & 0 new grants
  const reqStale: Request = { id: "r_stale_r14", ws: "ws", vault: v.id, item: id, session: "k1", chat: "7", mode: "env", reason: "need", box: boxPublic(keeper), at: 2, status: "pending" };
  r.st.requests.push(reqStale);
  let bumpOnReq = true;
  stationReplies(r.host, (httpReq) => {
    if (bumpOnReq && httpReq.method === "GET" && httpReq.url.includes("/vault/requests")) {
      bumpOnReq = false;
      r.core.inner.store.authGen.bumpWorkspace("ws");
    }
    return r.st.reply(httpReq);
  });
  await fails(r.ask("vault.approve", { request: "r_stale_r14", scope: "once" }), "auth_stale");
  assert.equal(r.st.grants.length, 1, "stale approve must issue 0 new /vault/grants");

  // 3. #remove: single-vault lock on target vault during deleteItem #ready() -> auth_stale, 0 deletion writes, 0 /vault/removed
  const reqRm: Request = { id: "r_rm_r14", ws: "ws", vault: v.id, item: id, session: "k1", chat: "7", mode: "env", reason: "drop", box: "", at: 3, status: "pending", remove: { name: "API" } };
  r.st.requests.push(reqRm);
  r.push("vault-request", reqRm);
  await r.host.time.pass(200);
  r.take();
  // Bump single-vault lock right when #ready() reads device signer / lock
  let bumpOnRemove = true;
  const origStorageGet = r.host.storageGet.bind(r.host);
  r.host.storageGet = (key) => {
    if (bumpOnRemove) {
      bumpOnRemove = false;
      r.core.inner.store.authGen.bumpVault("ws", v.id);
    }
    return origStorageGet(key);
  };
  const versionBefore = r.st.items.get(id)!.version;
  await fails(r.ask("vault.approve", { request: "r_rm_r14", scope: "once" }), "auth_stale");
  assert.equal(r.st.items.get(id)!.version, versionBefore, "stale #remove must not write a deleted item version");
  assert.equal(r.st.items.get(id)!.deleted, undefined, "stale #remove must leave item undeleted");
  assert.equal(r.st.removed.length, 0, "stale #remove must not POST /vault/removed");
  r.core.close();
});

test("vault calls r15: #putItem offline-fallback gate, accepted-PUT preservation, and #keepSaved create gate", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const v = [...r.st.vaults.values()][0]!;
  const { id } = (await r.ask("vault.putItem", {
    vault: v.id,
    plain: { kind: "token", name: "API", fields: { value: "sec-1" }, domains: [], notes: "" },
    listing: { name: "API", kind: "token", modes: ["env"], hosts: [] },
  })) as { id: string };

  // 1a. #putItem offline fallback: station returns 503 (localFallback) and single-vault lock fires during PUT ->
  // local changeItems must NOT write deleted version, returns auth_stale!
  const reqRmOffline: Request = { id: "r_rm_off_r15", ws: "ws", vault: v.id, item: id, session: "k1", chat: "7", mode: "env", reason: "drop", box: "", at: 10, status: "pending", remove: { name: "API" } };
  r.st.requests.push(reqRmOffline);
  r.push("vault-request", reqRmOffline);
  await r.host.time.pass(200);
  r.take();
  let bumpedOnPutFail = false;
  stationReplies(r.host, (httpReq) => {
    if (!bumpedOnPutFail && httpReq.method === "PUT" && httpReq.url.includes("/vault/items")) {
      bumpedOnPutFail = true;
      r.core.inner.store.authGen.bumpVault("ws", v.id);
      return status(503, { error: "unavailable" });
    }
    return r.st.reply(httpReq);
  });
  await fails(r.ask("vault.approve", { request: "r_rm_off_r15", scope: "once" }), "auth_stale");
  assert.equal(bumpedOnPutFail, true);
  assert.equal(r.st.items.get(id)!.deleted, undefined, "offline-fallback stale #putItem must not commit deletion");
  assert.equal(r.st.removed.length, 0);

  // 1b. #putItem when station ALREADY accepted PUT and lock fires right on response -> local preserves real committed
  // item version, while subsequent /vault/removed decision is NOT posted (returns auth_stale).
  const reqRmAccepted: Request = { id: "r_rm_acc_r15", ws: "ws", vault: v.id, item: id, session: "k1", chat: "7", mode: "env", reason: "drop", box: "", at: 11, status: "pending", remove: { name: "API" } };
  r.st.requests.push(reqRmAccepted);
  r.push("vault-request", reqRmAccepted);
  await r.host.time.pass(200);
  r.take();
  let bumpedAfterAccept = false;
  stationReplies(r.host, (httpReq) => {
    const res = r.st.reply(httpReq);
    if (!bumpedAfterAccept && httpReq.method === "PUT" && httpReq.url.includes("/vault/items")) {
      bumpedAfterAccept = true;
      r.core.inner.store.authGen.bumpVault("ws", v.id);
    }
    return res;
  });
  await fails(r.ask("vault.approve", { request: "r_rm_acc_r15", scope: "once" }), "auth_stale");
  assert.equal(bumpedAfterAccept, true);
  assert.equal(r.st.items.get(id)!.deleted, true, "station-accepted PUT must be preserved");
  assert.equal(r.st.removed.length, 0, "post-commit stale boundary must still prevent /vault/removed");
  r.core.close();

  // 2. #keepSaved when no personal vault exists and #boxKey wait triggers authGen bump -> auth_stale & 0 vaults created
  const r2 = await rig();
  r2.putLock();
  await r2.ask("vault.setup", {});
  const onlyV = [...r2.st.vaults.values()][0]!;
  await r2.ask("vault.delete", { vault: onlyV.id });
  const vaultsBefore = r2.st.vaults.size;
  const keeper = fill(12);
  const reqSave: Request = {
    id: "r_save_r15",
    ws: "ws",
    vault: "",
    item: "i_01JASAVE000000000000000R15",
    session: "k1",
    chat: "7",
    mode: "proxy",
    reason: "save",
    hosts: ["example.com"],
    box: boxPublic(keeper),
    at: 20,
    status: "pending",
    owner: "a@x.com",
    save: { kind: "token", name: "Tok", modes: ["proxy"], hosts: ["example.com"], typed: true },
  };
  r2.st.requests.push(reqSave);
  r2.push("vault-request", reqSave);
  await r2.host.time.pass(200);
  r2.take();
  let bumpedOnBox = false;
  const origSecGet = r2.host.secureGet!.bind(r2.host);
  r2.host.secureGet = (key, reason) => {
    if (!bumpedOnBox) {
      bumpedOnBox = true;
      r2.core.inner.store.authGen.bumpWorkspace("ws");
    }
    return origSecGet(key, reason);
  };
  await fails(r2.ask("vault.approve", { request: "r_save_r15", scope: "once", typed: { secret: "sk-123" } }), "auth_stale");
  assert.equal(bumpedOnBox, true);
  assert.equal(r2.st.vaults.size, vaultsBefore, "stale #keepSaved after #boxKey must NOT auto-create a personal vault");
  r2.core.close();
});

test("vault calls r16: #key->#give stops on single-vault lock and browser renewal #putItem blocks offline fallback on single-vault lock", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const v = [...r.st.vaults.values()][0]!;
  const { id } = (await r.ask("vault.putItem", {
    vault: v.id,
    plain: { kind: "browser", name: "Site", fields: { cookies: "old=1" }, domains: ["example.com"], notes: "" },
    listing: { name: "Site", kind: "browser", modes: ["browser"], hosts: ["example.com"] },
  })) as { id: string };

  // Browser cookie renewal: seal newer cookies to this device's box pub; on PUT /vault/items station returns 503
  // (localFallback) AND single-vault lock fires -> renewal #putItem fails auth_stale (0 local item overwrite) and
  // approve returns auth_stale with 0 /vault/grants!
  const boxPub = v.keys[0]!.cert.box;
  const eph = fill(44);
  const renewalId = "ren_r16";
  const sealedCookies = sealWith(boxPub, new TextEncoder().encode(JSON.stringify({ cookies: "new=2" })), saveContext("ws", renewalId), eph);
  const keeper = fill(45);
  const reqRenew: Request = {
    id: "r_renew_r16",
    ws: "ws",
    vault: v.id,
    item: id,
    session: "k1",
    chat: "7",
    mode: "browser",
    reason: "browse",
    box: boxPublic(keeper),
    at: 30,
    status: "pending",
    renewal: { id: renewalId, sealed: [{ device: v.keys[0]!.cert.device, box: boxPub, secret: sealedCookies }] },
  };
  r.st.requests.push(reqRenew);
  r.push("vault-request", reqRenew);
  await r.host.time.pass(200);
  r.take();
  let bumpedOnRenewPut = false;
  let vaultPutCount = 0;
  stationReplies(r.host, (httpReq) => {
    if (httpReq.method === "PUT" && httpReq.url.includes("/vault/vaults")) vaultPutCount++;
    if (!bumpedOnRenewPut && httpReq.method === "PUT" && httpReq.url.includes("/vault/items")) {
      bumpedOnRenewPut = true;
      r.core.inner.store.authGen.bumpVault("ws", v.id);
      return status(503, { error: "unavailable" });
    }
    return r.st.reply(httpReq);
  });
  const versionBefore = r.st.items.get(id)!.version;
  await fails(r.ask("vault.approve", { request: "r_renew_r16", scope: "once" }), "auth_stale");
  await r.host.time.pass(100);
  assert.equal(bumpedOnRenewPut, true, "browser renewal PUT must have been attempted and hit single-vault lock");
  assert.equal(r.st.items.get(id)!.version, versionBefore, "stale browser renewal #putItem must not commit new item version");
  const localRenewItem = (r.core.inner.data.record("vaultItems", `ws/${v.id}`) as Record<string, Item> | undefined)?.[id];
  assert.equal(localRenewItem?.version, versionBefore, "stale browser renewal #putItem must not advance Core local vaultItems copy");
  assert.equal(r.st.grants.length, 0, "stale browser renewal approve must issue 0 grants");
  assert.equal(vaultPutCount, 0, "background #give forked from #key must not PUT /vault/vaults after single-vault lock");
  r.core.close();
});

test("vault calls r17: #key->#give positive/negative with eligible peer device, and direct putItem/deleteItem offline-fallback gates", async () => {
  // 1. Direct vault.putItem & vault.deleteItem RPCs: 503 localFallback + single-vault lock -> auth_stale & 0 local vaultItems writes
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const v = [...r.st.vaults.values()][0]!;
  const { id } = (await r.ask("vault.putItem", {
    vault: v.id,
    plain: { kind: "token", name: "Direct", fields: { value: "v0" }, domains: [], notes: "" },
    listing: { name: "Direct", kind: "token", modes: ["env"], hosts: [] },
  })) as { id: string };
  const ver0 = r.st.items.get(id)!.version;
  let bumpPut = true;
  stationReplies(r.host, (httpReq) => {
    if (bumpPut && httpReq.method === "PUT" && httpReq.url.includes("/vault/items")) {
      bumpPut = false;
      r.core.inner.store.authGen.bumpVault("ws", v.id);
      return status(503, { error: "unavailable" });
    }
    return r.st.reply(httpReq);
  });
  await fails(
    r.ask("vault.putItem", {
      vault: v.id,
      id,
      plain: { kind: "token", name: "Direct", fields: { value: "v1-stale" }, domains: [], notes: "" },
      listing: { name: "Direct", kind: "token", modes: ["env"], hosts: [] },
    }),
    "auth_stale",
  );
  assert.equal(r.st.items.get(id)!.version, ver0, "stale direct putItem must not update station");
  assert.equal(
    (r.core.inner.data.record("vaultItems", `ws/${v.id}`) as Record<string, Item> | undefined)?.[id]?.version,
    ver0,
    "stale direct putItem must not advance Core local vaultItems",
  );

  let bumpDel = true;
  stationReplies(r.host, (httpReq) => {
    if (bumpDel && httpReq.method === "PUT" && httpReq.url.includes("/vault/items")) {
      bumpDel = false;
      r.core.inner.store.authGen.bumpVault("ws", v.id);
      return status(503, { error: "unavailable" });
    }
    return r.st.reply(httpReq);
  });
  await fails(r.ask("vault.deleteItem", { vault: v.id, item: id }), "auth_stale");
  assert.equal(r.st.items.get(id)!.deleted, undefined, "stale direct deleteItem must not delete on station");
  assert.equal(
    (r.core.inner.data.record("vaultItems", `ws/${v.id}`) as Record<string, Item> | undefined)?.[id]?.deleted,
    undefined,
    "stale direct deleteItem must not mark deleted in Core local vaultItems",
  );
  r.core.close();

  // 2. #key -> #give positive vs negative control with an eligible unkeyed peer device of the same owner
  for (const mode of ["positive", "negative"] as const) {
    const r2 = await rig();
    r2.putLock();
    await r2.ask("vault.setup", {});
    const v2 = [...r2.st.vaults.values()][0]!;
    const { id: itemId } = (await r2.ask("vault.putItem", {
      vault: v2.id,
      plain: { kind: "token", name: "G", fields: { value: "g-val" }, domains: [], notes: "" },
      listing: { name: "G", kind: "token", modes: ["env"], hosts: [] },
    })) as { id: string };
    // Publish a valid box cert for the existing peer device (r2.phone.hex) of the same owner (s1) already in the lock
    const peerDevId = r2.phone.hex;
    const peerBoxPub = boxPublic(fill(77));
    const peerCert: BoxCert = sign({ v: 1 as const, ws: "ws", device: peerDevId, box: peerBoxPub, at: 500 }, TAG.box, r2.phone);
    r2.st.boxes.set(peerDevId, peerCert);
    // Sync the peer cert into Core's held boxes without unlocking/giving yet
    const h = r2.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert> };
    r2.core.inner.data.put("vault", "ws", { ...h, boxes: { ...h.boxes, [peerDevId]: peerCert } });
    // Clear cached vault key so approve calls #key -> #boxKey -> #give
    await r2.ask("vault.lock", {});

    const keeper = fill(78);
    const req: Request = { id: `r_give_${mode}`, ws: "ws", vault: v2.id, item: itemId, session: "k1", chat: "7", mode: "env", reason: "need", box: boxPublic(keeper), at: 40, status: "pending" };
    r2.st.requests.push(req);
    r2.push("vault-request", req);
    await r2.host.time.pass(200);
    r2.take();

    let vaultPuts = 0;
    let bumpedInGive = false;
    let secGets = 0;
    if (mode === "negative") {
      const origSecGet = r2.host.secureGet!.bind(r2.host);
      r2.host.secureGet = (k, reason) => {
        secGets++;
        // Call 1 is approve's #ready() Signer.load, call 2 is #key's #boxKey, call 3 is background #give's #ready() Signer.load!
        if (!bumpedInGive && secGets >= 3) {
          bumpedInGive = true;
          r2.core.inner.store.authGen.bumpVault("ws", v2.id);
        }
        return origSecGet(k, reason);
      };
    }
    stationReplies(r2.host, (httpReq) => {
      if (httpReq.method === "PUT" && httpReq.url.includes("/vault/vaults")) vaultPuts++;
      return r2.st.reply(httpReq);
    });
    if (mode === "positive") {
      await r2.ask("vault.approve", { request: `r_give_${mode}`, scope: "once" });
      await r2.host.time.pass(200);
      assert.equal(vaultPuts, 1, "positive control: #key -> #give must PUT /vault/vaults once for eligible peer device");
    } else {
      // approve itself may succeed or fail auth_stale depending on fiber ordering; either way #give must NOT PUT /vault/vaults!
      await r2.ask("vault.approve", { request: `r_give_${mode}`, scope: "once" }).catch(() => {});
      await r2.host.time.pass(200);
      assert.equal(bumpedInGive, true, "single-vault lock must have fired during background #give #ready()");
      assert.equal(vaultPuts, 0, "negative control: single-vault lock must prevent background #give from PUT /vault/vaults");
    }
    r2.core.close();
  }
});

test("vault calls r18: recover with startSnap allows newly-discovered vault when unrelated vault locks, and blocks when target vault locks on 503", async () => {
  for (const mode of ["unrelated-lock", "target-lock"] as const) {
    const r = await rig();
    r.putLock();
    const setupRes = (await r.ask("vault.setup", {})) as { words: string; made: string };
    await r.ask("vault.delete", { vault: setupRes.made });
    const vOther = (await r.ask("vault.create", { name: "Team", scope: "workspace" })) as { id: string };
    // Create a second personal vault on station that is NOT keyed for this device (only keyed to r.phone + recovery key!)
    const { pub: recPub } = recoveryPair(fromWords(setupRes.words));
    const vNewKey = fill(88);
    const vNewId = "v_01JANEW0000000000000000R18";
    const ctx = keyContext("ws", vNewId, 0);
    const phoneCert: BoxCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(89)), at: 2000 }, TAG.box, r.phone);
    const vNew: Vault = sign(
      {
        v: 1 as const,
        ws: "ws",
        id: vNewId,
        seq: 0,
        owner: "s1",
        name: "Recovered",
        members: ["s1"],
        epoch: 0,
        keys: [{ cert: phoneCert, wrapped: sealWith(phoneCert.box, vNewKey, ctx, fill(90)) }],
        recovery: sealWith(recPub, vNewKey, ctx, fill(91)),
        at: 2000,
      },
      TAG.vault,
      r.me.signer!,
    );
    // Inject vNew into held vaults DURING recover's #ready() (so it was NOT present at recover() entry!)
    let injected = false;
    const origSecGet = r.host.secureGet!.bind(r.host);
    r.host.secureGet = (k, reason) => {
      if (!injected) {
        injected = true;
        const h = r.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault>; at: Record<string, string>; on: Record<string, Record<string, { seq: number; epoch: number; items: Record<string, number> }>> };
        r.st.vaults.set(vNewId, vNew);
        r.core.inner.data.put("vault", "ws", {
          ...h,
          vaults: { ...h.vaults, [vNewId]: vNew },
          at: { ...h.at, [vNewId]: "st" },
          on: { ...h.on, [vNewId]: { st: { seq: 0, epoch: 0, items: {} } } },
        });
        if (mode === "unrelated-lock") {
          // Lock unrelated vault vOther during #ready() -> must NOT block recovering vNew!
          r.core.inner.store.authGen.bumpVault("ws", vOther.id);
        }
      }
      return origSecGet(k, reason);
    };
    let bumpedTarget = false;
    stationReplies(r.host, (httpReq) => {
      if (mode === "target-lock" && !bumpedTarget && httpReq.method === "PUT" && httpReq.url.includes("/vault/vaults")) {
        bumpedTarget = true;
        r.core.inner.store.authGen.bumpVault("ws", vNewId);
        return status(503, { error: "unavailable" });
      }
      return r.st.reply(httpReq);
    });

    if (mode === "unrelated-lock") {
      const res = (await r.ask("vault.recover", { words: setupRes.words })) as { recovered: number };
      assert.equal(injected, true);
      assert.ok(res.recovered >= 1, "recovering newly-discovered vNew must succeed even if unrelated vOther locked");
      assert.equal(r.st.vaults.get(vNewId)!.seq, 1, "vNew must be re-keyed for this device on station");
    } else {
      await fails(r.ask("vault.recover", { words: setupRes.words }), "auth_stale");
      assert.equal(injected, true);
      assert.equal(bumpedTarget, true);
      const localV = (r.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault> }).vaults[vNewId];
      assert.equal(localV?.seq, 0, "stale recover on 503 must NOT commit seq 1 locally offline");
    }
    r.core.close();
  }
});

test("Direction 2A R3 P1-2: expired old-epoch key after rekey does not bumpVault or lock live new-epoch key", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const put = await r.ask("vault.putItem", {
    vault: id,
    plain: { kind: "token", name: "GitHub", fields: { value: "ghp_x" } },
    listing: { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] },
  });
  const phoneCert = sign({ v: 1 as const, ws: "ws", device: r.phone.hex, box: boxPublic(fill(7)), at: 2000 }, TAG.box, r.phone);
  r.st.boxes.set(r.phone.hex, phoneCert);
  r.push("vault-box", phoneCert);
  await r.host.time.pass(500);
  r.take();
  assert.equal(r.st.vaults.get(id)!.seq, 1, "phone given key");

  stationReplies(r.host, (req) => (req.url.includes("/v1/workspaces/ws/lock") ? r.lock : r.st.reply(req)));
  grow(r, "device.remove", { id: r.phone.hex });
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  r.take();
  assert.equal(r.st.vaults.get(id)!.epoch, 1, "vault rekeyed to epoch 1 (epoch 0 + epoch 1 keys live)");

  // Advance half of UNLOCK_MS, then add and remove a second device so a second rekey produces epoch 2
  // (extending epoch 1 + epoch 2 TTLs to t + UNLOCK_MS while epoch 0 still expires at the original UNLOCK_MS).
  await r.host.time.pass(UNLOCK_MS / 2, 1000);
  const peer2 = key(fill(99));
  grow(r, "device", { id: peer2.hex, sub: "s1", kind: "app", label: "ipad", sign_key: peer2.id });
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  const peer2Cert = sign({ v: 1 as const, ws: "ws", device: peer2.hex, box: boxPublic(fill(98)), at: 3000 }, TAG.box, peer2);
  r.st.boxes.set(peer2.hex, peer2Cert);
  r.push("vault-box", peer2Cert);
  await r.host.time.pass(500);
  r.take();
  grow(r, "device.remove", { id: peer2.hex });
  await r.core.inner.runner.run(readLock(r.core.inner, "ws"));
  await r.host.time.pass(500, 10);
  r.take();
  assert.equal(r.st.vaults.get(id)!.epoch, 2, "vault rekeyed to epoch 2");

  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().vaults.find((v: any) => v.id === id)?.open, true, "epoch 2 key unlocked after second rekey");

  const genBeforeOldExpiry = r.core.inner.store.authGen.vaultGen("ws", id);
  const askedBeforeOldExpiry = r.host.secureAsked.length;

  // Advance past old epoch 0 expiry (UNLOCK_MS / 2 + 2000 ms) while new epoch 2 still has ~half UNLOCK_MS left.
  await r.host.time.pass(UNLOCK_MS / 2 + 2000, 1000);
  assert.equal(
    r.core.inner.store.authGen.vaultGen("ws", id),
    genBeforeOldExpiry,
    "expiring historical epoch 0 key must NOT bumpVault and invalidate live epoch 2 key",
  );
  assert.equal(
    vaults().vaults.find((v: any) => v.id === id)?.open,
    true,
    "vault must remain unlocked under live epoch 2 key after old epoch 0 expires",
  );
  const openedAfter = await r.ask("vault.open", { item: put.id, vault: id });
  assert.equal(openedAfter.plain.fields.value, "ghp_x");
  assert.equal(r.host.secureAsked.length, askedBeforeOldExpiry, "live epoch 2 key must stay usable without re-prompting");
  r.core.close();
});

test("Direction 2A R3 P1-4: #describe strictly targets declared r.vault when two vaults share the same item ID", async () => {
  const r = await rig();
  r.putLock();
  // Fake station stores items by `${vault}/${id}` so colliding item IDs across two vaults can coexist.
  const perVaultItems = new Map<string, Item>();
  stationReplies(r.host, (httpReq) => {
    if (httpReq.method === "PUT" && httpReq.url.includes("/vault/items")) {
      const body = JSON.parse(new TextDecoder().decode(httpReq.body ?? new Uint8Array())) as Item;
      perVaultItems.set(`${body.vault}/${body.id}`, body);
      r.st.items.set(body.id, body);
      return { item: body };
    }
    return r.st.reply(httpReq);
  });
  const { made: v1 } = await r.ask("vault.setup", {});
  const { id: v2 } = await r.ask("vault.create", { name: "Second" });
  const sharedId = "i_01M4871X3MTC0903ZX5CPB8J99";
  await r.ask("vault.putItem", {
    vault: v1,
    id: sharedId,
    plain: { kind: "token", name: "Alpha", fields: { value: "tok_v1" }, notes: "v1-note" },
    listing: { name: "Alpha", kind: "token", modes: ["proxy"], hosts: ["a.example.com"], about: "v1-note" },
  });
  await r.ask("vault.putItem", {
    vault: v2,
    id: sharedId,
    plain: { kind: "token", name: "Beta", fields: { value: "tok_v2" }, notes: "v2-note" },
    listing: { name: "Beta", kind: "token", modes: ["proxy"], hosts: ["b.example.com"], about: "v2-note" },
  });

  const req: Request = {
    id: "r_desc_collide",
    ws: "ws",
    vault: v2,
    item: sharedId,
    session: "s-desc",
    chat: "Desc Test",
    mode: "proxy",
    hosts: ["b.example.com"],
    reason: "rename beta",
    box: "",
    at: 3000,
    status: "pending",
    describe: { name: "BetaRenamed", about: "v2-updated", was: { name: "Beta", about: "v2-note" } },
  };
  r.st.requests.push(req);
  r.push("vault-request", req);
  await r.host.time.pass(200);
  r.take();

  await r.ask("vault.approve", { request: "r_desc_collide", scope: "once" });

  const openedV2 = await r.ask("vault.open", { item: sharedId, vault: v2 });
  assert.equal(openedV2.vault, v2);
  assert.equal(openedV2.plain.name, "BetaRenamed");
  assert.equal(openedV2.plain.notes, "v2-updated");
  assert.equal(openedV2.version, 1, "declared target vault v2 item must be updated to version 1");

  const openedV1 = await r.ask("vault.open", { item: sharedId, vault: v1 });
  assert.equal(openedV1.vault, v1);
  assert.equal(openedV1.plain.name, "Alpha", "other vault v1 item with colliding ID must remain untouched");
  assert.equal(openedV1.plain.notes, "v1-note");
  assert.equal(openedV1.version, 0, "other vault v1 item must remain at version 0");
  r.core.close();
});

test("Direction 2A R4 P1-2: current epoch expiring while older migration key is still in mem.keys immediately bumps vaultGen and evicts old slot", async () => {
  const r = await rig();
  const { id, item: oldItem } = await keyedAnewHalfWay(r);
  // Restart so no keys are in memory, then unlock current epoch 1 at t=0 via a new item write,
  // while leaving `oldItem` at epoch 0.
  await r.restart();
  const putNew = await r.ask("vault.putItem", {
    vault: id,
    plain: { kind: "token", name: "Fresh", fields: { value: "fresh_1" } },
    listing: { name: "fresh", kind: "token", modes: ["proxy"], hosts: ["f.example.com"] },
  });
  assert.ok(putNew.id);

  // Capture an entry capability at t=0 and watch vaults view.
  const entryCap = r.core.inner.store.authGen.vaultCapability("ws", id);
  const genAtUnlock = r.core.inner.store.authGen.vaultGen("ws", id);
  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().vaults.find((v: any) => v.id === id)?.open, true, "current epoch 1 unlocked at t=0");

  // At t = UNLOCK_MS / 2, open the epoch-0 item -> #carryNow unseals & caches epoch 0 key with TTL until 1.5 * UNLOCK_MS.
  await r.host.time.pass(UNLOCK_MS / 2, 1000);
  const openedOld = await r.ask("vault.open", { item: oldItem, vault: id });
  assert.equal(openedOld.plain.fields.value, "ghp_x");
  assert.equal(entryCap.isValid(), true, "entryCap still valid before current epoch expires");

  // Advance to t = UNLOCK_MS + 2000: current epoch 1 expires FIRST while older migration epoch 0 still has ~0.5 * UNLOCK_MS left.
  await r.host.time.pass(UNLOCK_MS / 2 + 2000, 1000);
  assert.ok(
    r.core.inner.store.authGen.vaultGen("ws", id) > genAtUnlock,
    "expiring current epoch must immediately bump vaultGen even when an older migration epoch key has a later TTL",
  );
  assert.equal(entryCap.isValid(), false, "in-flight entry capability must be invalidated immediately on current epoch expiry");
  const guardedRes = await Effect.runPromise(Effect.result(entryCap.assertValid()));
  assert.equal(guardedRes._tag, "Failure");
  assert.equal(guardedRes.failure.code, "auth_stale");
  assert.equal(vaults().vaults.find((v: any) => v.id === id)?.open, false, "vault must be locked once current epoch expires");

  // Advance past 1.5 * UNLOCK_MS (old migration key's original expiry): remains locked with no error.
  const genAfterLock = r.core.inner.store.authGen.vaultGen("ws", id);
  await r.host.time.pass(UNLOCK_MS / 2 + 2000, 1000);
  assert.equal(vaults().vaults.find((v: any) => v.id === id)?.open, false, "vault remains locked after old timer fires");
  assert.equal(r.core.inner.store.authGen.vaultGen("ws", id), genAfterLock, "evicted old migration slot must not double-bump");
  r.core.close();
});

test("Direction 2A R4 P1-3: background spread pre-captures per-vault caps (branch A: global/ws bump halts v2; branch B: v1-only lock allows v2)", async () => {
  for (const branch of ["ws-bump", "v1-only-lock"] as const) {
    const r = await rig(false, true);
    r.putLock();
    const { made: v1 } = await r.ask("vault.setup", {});
    const { id: v2 } = await r.ask("vault.create", { name: "Second" });
    await r.host.time.pass(500);
    r.take();

    // Mark st2 as holding neither v1 nor v2 (so lacks() plans both v1 and v2 for st2).
    const h0 = r.core.inner.data.record("vault", "ws") as {
      on: Record<string, Record<string, unknown>>;
      keeps: string[];
    };
    const nextOn = structuredClone(h0.on);
    if (nextOn[v1]) delete nextOn[v1].st2;
    if (nextOn[v2]) delete nextOn[v2].st2;
    r.core.inner.data.put("vault", "ws", { ...h0, on: nextOn, keeps: ["st", "st2"] });
    r.st2.vaults.delete(v1);
    r.st2.vaults.delete(v2);

    const enteredV1 = Deferred.makeUnsafe<void>();
    const releaseV1 = Deferred.makeUnsafe<void>();
    const st2CopyVaultPuts: string[] = [];
    stationLater(r.host, (req) => {
      const target = req.headers.find(([k]) => k === "x-test-station")?.[1];
      if (target !== "st2" || req.method !== "PUT" || !req.url.includes("/vault/vaults?copy=1")) return undefined;
      const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as Vault;
      st2CopyVaultPuts.push(body.id);
      if (body.id === v1) {
        Effect.runSync(Deferred.succeed(enteredV1, undefined));
        return Effect.runPromise(Deferred.await(releaseV1)).then(() => jsonResponse(200, r.st2.reply(req)));
      }
      return undefined;
    });

    const spreadPromise = r.core.inner.runner.run(spread(r.core.inner, "ws/st2"));
    await Effect.runPromise(Deferred.await(enteredV1));

    if (branch === "ws-bump") {
      r.core.inner.store.authGen.bumpWorkspace("ws");
    } else {
      r.core.inner.store.authGen.bumpVault("ws", v1);
    }

    Effect.runSync(Deferred.succeed(releaseV1, undefined));
    await spreadPromise;
    stationLater(r.host, () => undefined);

    const hAfter = r.core.inner.data.record("vault", "ws") as { on: Record<string, Record<string, unknown>> };
    assert.equal(hAfter.on[v1]?.st2, undefined, `${branch}: stale v1 ACK must NOT write back h.on[v1].st2`);

    if (branch === "ws-bump") {
      assert.deepEqual(st2CopyVaultPuts, [v1], "ws-bump: v2 must have 0 ?copy=1 PUTs once wsAuthGen advanced");
      assert.equal(hAfter.on[v2]?.st2, undefined, "ws-bump: v2 must have 0 ACK write-backs");
    } else {
      assert.deepEqual(st2CopyVaultPuts, [v1, v2], "v1-only-lock: v2 must still execute ?copy=1 PUT");
      assert.ok(hAfter.on[v2]?.st2 !== undefined, "v1-only-lock: v2 must still commit its ACK to h.on[v2].st2");
    }
    r.core.close();
  }
});

test("Direction 2A R4 P1-3: migrate() re-checks ownCap after spread and never calls deletePlain when capability expires mid-spread", async () => {
  const r = await rig();
  r.putLock();
  const { made: ownId } = await r.ask("vault.setup", {});
  // Pre-populate the exact same secret in ownId so migrate() hits `had.has(sig)` and skips putItem,
  // ensuring the intercepted `?copy=1` PUT comes strictly from migrate()'s own spread() call.
  await r.ask("vault.putItem", {
    vault: ownId,
    plain: { kind: "token", name: "PlainTok", fields: { value: "plain_val" } },
    listing: { name: "plain_tok", kind: "token", modes: ["proxy"], hosts: ["p.example.com"] },
  });
  const plainId = "i_01JAPLAIN000000000000MIG1";
  r.st.plain.set(plainId, {
    id: plainId,
    version: 0,
    kind: "token",
    name: "PlainTok",
    fields: { value: "plain_val" },
    notes: "",
    listing: { name: "plain_tok", kind: "token", modes: ["proxy"], hosts: ["p.example.com"] },
    at: 1000,
    owner: "a@x.com",
  });
  await r.core.inner.runner.run(readStation(r.core.inner, "ws/st"));
  await r.host.time.pass(200);
  r.take();

  // Force spread() to perform a ?copy=1 PUT to `st` during migrate() by clearing `st` from h.on[ownId].
  const h0 = r.core.inner.data.record("vault", "ws") as {
    on: Record<string, Record<string, unknown>>;
    keeps: string[];
  };
  const nextOn = structuredClone(h0.on);
  if (nextOn[ownId]) delete nextOn[ownId].st;
  r.core.inner.data.put("vault", "ws", { ...h0, on: nextOn, keeps: ["st"] });

  const enteredSpread = Deferred.makeUnsafe<void>();
  const releaseSpread = Deferred.makeUnsafe<void>();
  let plainDeletes = 0;
  let itemPuts = 0;
  stationLater(r.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/items") && !req.url.includes("?copy=1")) {
      itemPuts++;
      return undefined;
    }
    if (req.method === "PUT" && req.url.includes("/vault/plain")) {
      const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as { deleted?: boolean };
      if (body.deleted) plainDeletes++;
      return undefined;
    }
    if (req.method === "PUT" && req.url.includes("?copy=1")) {
      Effect.runSync(Deferred.succeed(enteredSpread, undefined));
      return Effect.runPromise(Deferred.await(releaseSpread)).then(() => jsonResponse(200, r.st.reply(req)));
    }
    return undefined;
  });

  const migratePromise = r.ask("vault.migrate", {});
  await Effect.runPromise(Deferred.await(enteredSpread));
  // Revoke ownCap while migrate()'s own spread() is in flight.
  r.core.inner.store.authGen.bumpVault("ws", ownId);
  Effect.runSync(Deferred.succeed(releaseSpread, undefined));

  await fails(migratePromise, "auth_stale");
  assert.equal(itemPuts, 0, "putItem must have been skipped via dedup so ?copy=1 came strictly from migrate()'s spread()");
  assert.equal(plainDeletes, 0, "migrate() must NOT call deletePlain after ownCap becomes stale during spread()");
  assert.equal(r.st.plain.get(plainId).deleted, undefined, "plain item on station must remain undeleted");
  r.core.close();
});

test("Direction 2A R5: migrate() threads entry snapshot into unsealOwn so mid-unseal revocation fails auth_stale with 0 key caching or writes", async () => {
  const r = await rig();
  r.putLock();
  const { made: ownId } = await r.ask("vault.setup", {});
  await r.ask("vault.putItem", {
    vault: ownId,
    plain: { kind: "token", name: "Existing", fields: { value: "existing_val" } },
    listing: { name: "existing", kind: "token", modes: ["proxy"], hosts: ["e.example.com"] },
  });
  const plainId = "i_01JAPLAIN000000000000MIG2";
  r.st.plain.set(plainId, {
    id: plainId,
    version: 0,
    kind: "token",
    name: "PlainTwo",
    fields: { value: "plain_val_2" },
    notes: "",
    listing: { name: "plain_two", kind: "token", modes: ["proxy"], hosts: ["p2.example.com"] },
    at: 1000,
    owner: "a@x.com",
  });
  // Restart so mem.keys is cold and unsealOwn must read BOX_KEY via secureGet.
  await r.restart();
  await r.core.inner.runner.run(readStation(r.core.inner, "ws/st"));
  await r.host.time.pass(200);
  r.take();

  const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
  assert.equal(vaults().vaults.find((v: any) => v.id === ownId)?.open, false, "vault starts locked after restart");

  const enteredBoxKey = Deferred.makeUnsafe<void>();
  const releaseBoxKey = Deferred.makeUnsafe<void>();
  const origSecGet = r.host.secureGet!.bind(r.host);
  r.host.secureGet = (k, reason) => {
    if (k === BOX_KEY) {
      return Effect.gen(function* () {
        yield* Deferred.succeed(enteredBoxKey, undefined);
        yield* Deferred.await(releaseBoxKey);
        return yield* origSecGet(k, reason);
      });
    }
    return origSecGet(k, reason);
  };

  let itemWrites = 0;
  let plainDeletes = 0;
  stationReplies(r.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/items")) itemWrites++;
    if (req.method === "PUT" && req.url.includes("/vault/plain")) {
      const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as { deleted?: boolean };
      if (body.deleted) plainDeletes++;
    }
    return r.st.reply(req);
  });

  const migratePromise = r.ask("vault.migrate", {});
  await Effect.runPromise(Deferred.await(enteredBoxKey));
  // Revoke vault capability while unsealOwn is awaiting BOX_KEY.
  r.core.inner.store.authGen.bumpVault("ws", ownId);
  Effect.runSync(Deferred.succeed(releaseBoxKey, undefined));

  await fails(migratePromise, "auth_stale");
  assert.equal(vaults().vaults.find((v: any) => v.id === ownId)?.open, false, "stale unsealOwn must NOT populate mem.keys via #keep");
  assert.equal(itemWrites, 0, "stale unsealOwn must perform 0 item/carryOn writes");
  assert.equal(plainDeletes, 0, "stale unsealOwn must perform 0 deletePlain writes");
  assert.equal(r.st.plain.get(plainId).deleted, undefined, "plain item on station must remain undeleted");
  r.core.close();
});

test("vault.ask failed under the core (a storage read): the person told it is this device's, its log told which call, what error and the system's code, nothing of what it read", async (t) => {
  const d1 = await rig();
  d1.putLock();
  await d1.ask("vault.setup", {});
  const logged: string[] = [];
  t.mock.method(console, "warn", (...a: unknown[]) => void logged.push(a.map(String).join(" ")));
  const d2 = await rig(false, false, {}, undefined, { twin: d1, seed: fill(2) });
  const get = d2.host.storageGet.bind(d2.host);
  // (a name within what Windows takes: its 123 is no key too long, so the watermark is not taken as none)
  d2.host.storageGet = (k) => (k.startsWith("vault-box-at-") ? Effect.fail(new HostError(`文件名、目录名或卷标语法不正确。 (os error 123) C:\\Users\\Alice Li\\core: "hunter2" ${"ab".repeat(32)}`)) : get(k));
  d2.putLock();
  vaultCome(d2.core.inner, "ws");
  await d2.host.time.pass(2_000);
  await assert.rejects(d2.ask("vault.ask", {}), (e: any) => e.code === "host" && /此设备上的操作失败/.test(e.message));
  const said = (what: string) => `host failed: ${what} code=host error=HostError cause=文件名、目录名或卷标语法不正确。 (os error 123) <path> : <…> <…>`;
  const lines = logged.filter((l) => l.startsWith("host failed: "));
  assert.deepEqual([...new Set(lines)], [said("vault set up by itself"), said("vault.ask")]);
  // Read again as before, it goes through, and nothing more is logged.
  d2.host.storageGet = get;
  assert.deepEqual(await d2.ask("vault.ask", {}), { asked: 1 });
  assert.equal(logged.filter((l) => l.startsWith("host failed: ")).length, lines.length);
  d1.core.close();
  d2.core.close();
});

test("vault.ask & standalone KeyAsk hardening: concurrent asks independent, clock rollback monotonic, already-keyed skipped, invalid/multi-vault omitted rejected, unverified cache & far-future guarded", async () => {
  const d1 = await rig();
  d1.putLock();
  const setup = await d1.ask("vault.setup", {});
  const second = await d1.ask("vault.create", { name: "Second vault" });
  const third = await d1.ask("vault.create", { name: "Third vault" });
  await d1.ask("vault.lock", {});
  const prompts = await d1.watch(2, { topic: "lockPrompts" });

  const d2 = await secondDevice(d1);
  await d2.watch(1, { topic: "vaults", workspace: "ws" });
  const d2Cert = d2.st.boxes.get(d1.phone.hex)!;
  d1.push("vault-box", d2Cert);
  await d1.host.time.pass(200);
  d1.take();

  // 1. Invalid vault params rejected, including prototype keys and omitting vault when multiple vaults lack keys.
  await fails(d2.ask("vault.ask", { vault: "" }), "invalid_params");
  await fails(d2.ask("vault.ask", { vault: 123 as never }), "invalid_params");
  await fails(d2.ask("vault.ask", { vault: "toString" }), "invalid_params");
  await fails(d2.ask("vault.ask", { vault: "__proto__" }), "invalid_params");
  await fails(d2.ask("vault.ask", {}), "invalid_params");

  // 2. Concurrent ask(A) + ask(B) with delayed first PUT /vault/asks preserves BOTH independent KeyAsk records.
  const gate: { hold: boolean; letGo: (() => void) | null } = { hold: true, letGo: null };
  stationLater(d2.host, (req) => {
    if (gate.hold && req.method === "PUT" && req.url.includes("/vault/asks")) {
      gate.hold = false;
      return new Promise((resolve) => {
        gate.letGo = () => resolve(jsonResponse(200, d2.st.reply(req)));
      });
    }
    return undefined;
  });
  const pA = d2.ask("vault.ask", { vault: setup.made });
  const pB = d2.ask("vault.ask", { vault: second.id });
  await d2.host.time.pass(50);
  assert.ok(gate.letGo !== null, "first PUT /vault/asks held in flight");
  gate.letGo!();
  stationLater(d2.host, () => undefined);
  await Promise.all([pA, pB]);
  const askA = d2.st.asks.get(`${setup.made}/${d1.phone.hex}`)!;
  const askB = d2.st.asks.get(`${second.id}/${d1.phone.hex}`)!;
  assert.ok(askA !== undefined && signedOk(askA, TAG.ask), "A preserved after concurrent ask(A)+ask(B)");
  assert.ok(askB !== undefined && signedOk(askB, TAG.ask), "B preserved after concurrent ask(A)+ask(B)");
  assert.equal(d2.st.asks.get(`${third.id}/${d1.phone.hex}`), undefined, "C not asked");
  assert.equal(d2.st.boxes.get(d1.phone.hex)!.at, d2Cert.at, "BoxCert untouched by vault.ask");

  // 3. Clock rollback: even if host clock moves backward before previous ask.at, KeyAsk.at advances monotonically.
  const prevSecondAsk = askB.at;
  d2.host.nowMs = () => 1_000;
  await d2.ask("vault.ask", { vault: second.id });
  const rolledAsk = d2.st.asks.get(`${second.id}/${d1.phone.hex}`)!;
  assert.ok(rolledAsk.at > prevSecondAsk, "KeyAsk.at strictly increases despite clock rollback");

  // 4. Legacy per-device hidden[device] (vault omitted) hides prompts dated <= hiddenAt, and a newer ask re-shows them.
  d1.push("vault-ask", askA);
  d1.push("vault-ask", rolledAsk);
  await d1.host.time.pass(500);
  d1.take();
  assert.deepEqual(prompts().asks.map((a: any) => a.vault).sort(), [setup.made, second.id].sort());
  const hideAt = Math.max(askA.at, rolledAsk.at);
  await d1.ask("vault.hidePrompt", { device: d1.phone.hex, at: hideAt });
  assert.deepEqual(prompts().asks, [], "legacy per-device hidden[device] suppresses all vaults up to hiddenAt");
  await d2.ask("vault.ask", { vault: second.id });
  const newerAskB = d2.st.asks.get(`${second.id}/${d1.phone.hex}`)!;
  d1.push("vault-ask", newerAskB);
  await d1.host.time.pass(500);
  d1.take();
  assert.deepEqual(prompts().asks.map((a: any) => a.vault), [second.id], "only re-asked vault B reappears above legacy hiddenAt");

  // 5. Already-keyed target vault: calling vault.ask({vault}) is a no-op (asked: 0) and writes no KeyAsk.
  await d1.ask("vault.addDevice", { vault: setup.made, device: d1.phone.hex });
  d2.st.asks.delete(`${setup.made}/${d1.phone.hex}`);
  d2.push("vault", d1.st.vaults.get(setup.made)!);
  await d2.host.time.pass(500);
  assert.deepEqual(await d2.ask("vault.ask", { vault: setup.made }), { asked: 0 });
  assert.equal(d2.st.asks.get(`${setup.made}/${d1.phone.hex}`), undefined, "already-keyed vault writes no KeyAsk");

  // 6. Malformed/forged KeyAsk (extra fields, wrong tag, invalid sig) is never cached; unverified cached ask with BOTH
  // normal-range high `at` (< MAX_SAFE_INTEGER) and `MAX_SAFE_INTEGER` does NOT poison Vaults.ask() signing timestamp.
  const badExtra = sign({ v: 1 as const, ws: "ws", vault: third.id, device: d1.phone.hex, box: d2Cert.box, extra: "junk", at: newerAskB.at + 10 }, TAG.ask, d1.phone);
  const badTag = sign({ v: 1 as const, ws: "ws", vault: third.id, device: d1.phone.hex, box: d2Cert.box, at: newerAskB.at + 10 }, TAG.box, d1.phone);
  d1.push("vault-ask", badExtra);
  d1.push("vault-ask", badTag);
  await d1.host.time.pass(200);
  d1.take();
  assert.equal((d1.core.inner.data.record("vault", "ws") as { asks?: Record<string, Record<string, KeyAsk>> }).asks?.[third.id]?.[d1.phone.hex], undefined, "malformed/wrong-tag KeyAsk never cached");
  const h2Asks = d2.core.inner.data.record("vault", "ws") as { asks?: Record<string, Record<string, KeyAsk>> };
  const forgedNormalAt = newerAskB.at + 500_000;
  const forgedNormal = { ...newerAskB, at: forgedNormalAt, sig: { key: "ed25519:00", alg: "Ed25519" as const, sig: "00" } };
  d2.core.inner.data.put("vault", "ws", { ...h2Asks, asks: { ...(h2Asks.asks ?? {}), [second.id]: { [d1.phone.hex]: forgedNormal } } });
  await d2.ask("vault.ask", { vault: second.id });
  assert.ok(d2.st.asks.get(`${second.id}/${d1.phone.hex}`)!.at < forgedNormalAt, "unverified cached ask with normal-range high `at` must be ignored by signature check");
  const forgedMax = { ...newerAskB, at: Number.MAX_SAFE_INTEGER, sig: { key: "ed25519:00", alg: "Ed25519" as const, sig: "00" } };
  const h2Asks2 = d2.core.inner.data.record("vault", "ws") as { asks?: Record<string, Record<string, KeyAsk>> };
  d2.core.inner.data.put("vault", "ws", { ...h2Asks2, asks: { ...(h2Asks2.asks ?? {}), [second.id]: { [d1.phone.hex]: forgedMax } } });
  await d2.ask("vault.ask", { vault: second.id });
  assert.ok(Number.isSafeInteger(d2.st.asks.get(`${second.id}/${d1.phone.hex}`)!.at) && d2.st.asks.get(`${second.id}/${d1.phone.hex}`)!.at < Number.MAX_SAFE_INTEGER, "unverified cached ask at MAX_SAFE_INTEGER must not poison next signed `at`");

  // 7. Explicit ask({vault: B}) is not disrupted by an unrelated malformed vault entry missing `members` in h.vaults.
  const h2 = d2.core.inner.data.record("vault", "ws") as { vaults: Record<string, unknown> };
  d2.core.inner.data.put("vault", "ws", { ...h2, vaults: { ...h2.vaults, v_01JAMALFORMED0000000000001: { id: "v_01JAMALFORMED0000000000001" } } });
  await d2.ask("vault.ask", { vault: second.id });
  assert.equal(typeof d2.st.asks.get(`${second.id}/${d1.phone.hex}`)?.at, "number");

  // 8. Far-future KeyAsk timestamp sorts strictly BEHIND a real past ask (nowSec - 60), while preserving exact `at` for hidePrompt.
  await d1.host.time.pass(120_000, 10_000);
  const nowSec = Math.floor(d1.host.nowMs() / 1000);
  const pastAt = nowSec - 60;
  const futureAt = nowSec + 86_400;
  const skewedFuture = sign({ v: 1 as const, ws: "ws", vault: second.id, device: d1.phone.hex, box: d2Cert.box, at: futureAt }, TAG.ask, d1.phone);
  const realPast = sign({ v: 1 as const, ws: "ws", vault: third.id, device: d1.phone.hex, box: d2Cert.box, at: pastAt }, TAG.ask, d1.phone);
  d1.push("vault-ask", skewedFuture);
  d1.push("vault-ask", realPast);
  await d1.host.time.pass(200);
  d1.take();
  assert.deepEqual(
    prompts().asks.map((a: any) => [a.vault, a.at]),
    [[third.id, pastAt], [second.id, futureAt]],
    "far-future ask sorts strictly behind real past ask (sortAt = 0), while exact signed `at` is preserved",
  );
  await d1.ask("vault.hidePrompt", { vault: second.id, device: d1.phone.hex, at: futureAt });
  assert.deepEqual(prompts().asks.map((a: any) => a.vault), [third.id], "hidePrompt matches exact signed `at` of far-future ask");

  // 9. Distinguish pre-/vault/asks 404 (vault_station_old) from 404 vault_unknown & offline 503 (vault_ask_unsent).
  stationLater(d2.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/asks")) return Promise.resolve(jsonResponse(404, { error: "not found" }));
    return undefined;
  });
  await fails(d2.ask("vault.ask", { vault: third.id }), "vault_station_old");
  stationLater(d2.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/asks")) return Promise.resolve(jsonResponse(404, { error: "no vault", code: "vault_unknown" }));
    return undefined;
  });
  await fails(d2.ask("vault.ask", { vault: third.id }), "vault_ask_unsent");
  // A station that answers and refuses this device (not on the lock it goes by) is told as such, not as offline.
  stationLater(d2.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/asks")) return Promise.resolve(jsonResponse(403, { error: "a device publishes its own key ask", code: "vault_not_device" }));
    return undefined;
  });
  await fails(d2.ask("vault.ask", { vault: third.id }), "vault_ask_refused");
  stationLater(d2.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/asks")) return Promise.resolve(jsonResponse(403, { error: "not trusted", code: "lock_unconfirmed" }));
    return undefined;
  });
  await fails(d2.ask("vault.ask", { vault: third.id }), "vault_ask_refused");
  stationLater(d2.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/asks")) return Promise.resolve(jsonResponse(400, { error: "unknown signer", code: "vault_invalid" }));
    return undefined;
  });
  await fails(d2.ask("vault.ask", { vault: third.id }), "vault_ask_refused");
  stationLater(d2.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/asks")) return Promise.resolve(jsonResponse(403, { error: "permission denied", code: "forbidden" }));
    return undefined;
  });
  await fails(d2.ask("vault.ask", { vault: third.id }), "forbidden");
  stationLater(d2.host, () => undefined);
  d2.st.down.on = true;
  await fails(d2.ask("vault.ask", { vault: third.id }), "vault_ask_unsent");
  d2.st.down.on = false;

  // 10. Short-disconnect SSE `resumed` hook backfills already-accepted KeyAsk to a station that missed it.
  await d2.ask("vault.ask", { vault: third.id });
  const thirdAsk = d2.st.asks.get(`${third.id}/${d1.phone.hex}`)!;
  assert.ok(thirdAsk !== undefined);
  d2.st.asks.delete(`${third.id}/${d1.phone.hex}`);
  for (const hook of d2.core.inner.stations.also) {
    if (hook.resumed) d2.core.inner.runner.fork(Effect.ignore(hook.resumed("ws/st")));
  }
  await d2.host.time.pass(300);
  assert.deepEqual(d2.st.asks.get(`${third.id}/${d1.phone.hex}`), thirdAsk, "resumed hook backfills accepted KeyAsk after short disconnect");

  d1.core.close();
  d2.core.close();
});

test("Direction 2A R5b: unsealOwn() post-#ready() capability check intercepts revocation before BOX_KEY read during migrate()", async () => {
  for (const trigger of ["bumpVault", "bumpWorkspace", "vault.lock"] as const) {
    const r = await rig();
    r.putLock();
    const { made: ownId } = await r.ask("vault.setup", {});
    await r.ask("vault.putItem", {
      vault: ownId,
      plain: { kind: "token", name: "ExistingReady", fields: { value: "existing_ready_val" } },
      listing: { name: "existing_ready", kind: "token", modes: ["proxy"], hosts: ["er.example.com"] },
    });
    const plainId = "i_01JAPLAIN000000000000MIG3";
    r.st.plain.set(plainId, {
      id: plainId,
      version: 0,
      kind: "token",
      name: "PlainThree",
      fields: { value: "plain_val_3" },
      notes: "",
      listing: { name: "plain_three", kind: "token", modes: ["proxy"], hosts: ["p3.example.com"] },
      at: 1000,
      owner: "a@x.com",
    });
    // Restart so mem.keys is cold and any unseal attempt would have to read BOX_KEY via secureGet.
    await r.restart();
    await r.core.inner.runner.run(readStation(r.core.inner, "ws/st"));
    await r.host.time.pass(200);
    r.take();

    const vaults = await r.watch(1, { topic: "vaults", workspace: "ws" });
    assert.equal(vaults().vaults.find((v: any) => v.id === ownId)?.open, false, `${trigger}: vault starts locked after restart`);

    // Explicitly observe migrate()'s `wsCap.narrowVault(ownId)` boundary (which runs strictly after
    // migrate()'s own #ready() and immediately before entering unsealOwn()) so suspension inside
    // unsealOwn()'s #ready() does not rely on fragile Signer.KEY call-count assumptions.
    let migrateReadyCompleted = false;
    let narrowCalls = 0;
    const origWsCap = r.core.inner.store.authGen.vaultWorkspaceCapability.bind(r.core.inner.store.authGen);
    r.core.inner.store.authGen.vaultWorkspaceCapability = (ws, opts) => {
      const cap = origWsCap(ws, opts);
      const origNarrow = cap.narrowVault.bind(cap);
      cap.narrowVault = (vaultId) => {
        narrowCalls++;
        if (vaultId === ownId && narrowCalls === 1) {
          migrateReadyCompleted = true;
        }
        return origNarrow(vaultId);
      };
      return cap;
    };

    const enteredUnsealOwnReady = Deferred.makeUnsafe<void>();
    const releaseUnsealOwnReady = Deferred.makeUnsafe<void>();
    let signerLoadsBeforeUnsealOwn = 0;
    let signerLoadsInUnsealOwn = 0;
    let boxKeyReads = 0;
    const origSecGet = r.host.secureGet!.bind(r.host);
    r.host.secureGet = (k, reason) => {
      if (k === Signer.KEY) {
        return Effect.gen(function* () {
          if (!migrateReadyCompleted) {
            signerLoadsBeforeUnsealOwn++;
          } else {
            signerLoadsInUnsealOwn++;
            if (signerLoadsInUnsealOwn === 1) {
              yield* Deferred.succeed(enteredUnsealOwnReady, undefined);
              yield* Deferred.await(releaseUnsealOwnReady);
            }
          }
          return yield* origSecGet(k, reason);
        });
      }
      if (k === BOX_KEY) {
        return Effect.gen(function* () {
          boxKeyReads++;
          return yield* origSecGet(k, reason);
        });
      }
      return origSecGet(k, reason);
    };

    let itemWrites = 0;
    let plainDeletes = 0;
    stationReplies(r.host, (req) => {
      if (req.method === "PUT" && req.url.includes("/vault/items")) itemWrites++;
      if (req.method === "PUT" && req.url.includes("/vault/plain")) {
        const body = JSON.parse(new TextDecoder().decode(req.body ?? new Uint8Array())) as { deleted?: boolean };
        if (body.deleted) plainDeletes++;
      }
      return r.st.reply(req);
    });

    const migratePromise = r.ask("vault.migrate", {});
    await Effect.runPromise(Deferred.await(enteredUnsealOwnReady));
    assert.equal(migrateReadyCompleted, true, `${trigger}: migrate()'s first #ready() must have completed and narrowed ownCap`);
    assert.equal(narrowCalls, 1, `${trigger}: must be suspended inside unsealOwn()'s #ready() before its per-vault narrowVault loop`);
    assert.ok(signerLoadsBeforeUnsealOwn >= 1, `${trigger}: migrate()'s own #ready() must have loaded Signer.KEY`);
    assert.equal(signerLoadsInUnsealOwn, 1, `${trigger}: suspended on unsealOwn()'s #ready() Signer.KEY load`);
    assert.equal(boxKeyReads, 0, `${trigger}: must not read BOX_KEY while suspended inside unsealOwn()'s #ready()`);

    // Revoke capability while unsealOwn() is suspended inside its #ready().
    if (trigger === "bumpVault") {
      r.core.inner.store.authGen.bumpVault("ws", ownId);
    } else if (trigger === "bumpWorkspace") {
      r.core.inner.store.authGen.bumpWorkspace("ws");
    } else {
      await r.ask("vault.lock", {});
    }
    Effect.runSync(Deferred.succeed(releaseUnsealOwnReady, undefined));

    await fails(migratePromise, "auth_stale");
    assert.equal(boxKeyReads, 0, `${trigger}: unsealOwn() post-#ready() capability check must intercept before #key()/BOX_KEY read`);
    assert.equal(signerLoadsInUnsealOwn, 1, `${trigger}: unsealOwn() must fail immediately without retrying #ready()`);
    assert.equal(vaults().vaults.find((v: any) => v.id === ownId)?.open, false, `${trigger}: vault must remain locked`);
    assert.equal(itemWrites, 0, `${trigger}: stale migrate/unsealOwn must perform 0 item writes`);
    assert.equal(plainDeletes, 0, `${trigger}: stale migrate/unsealOwn must perform 0 deletePlain writes`);
    assert.equal(r.st.plain.get(plainId).deleted, undefined, `${trigger}: plain item on station must remain undeleted`);
    r.core.close();
  }
});

test("vault.setup reads the station that accepted PUT /vault/boxes even while its SSE link is in offline backoff, avoiding duplicate personal vaults", async () => {
  const d1 = await rig();
  d1.putLock();
  const first = await d1.ask("vault.setup", {});
  assert.ok(typeof first.made === "string" && first.made.length > 0, "first device creates personal vault");
  assert.equal(d1.st.vaults.size, 1);

  // Simulate a newly admitted second device whose SSE link just disconnected into backoff (`reachable === false`)
  // before background vault sync ran, while direct mesh RPCs to the station still succeed (`200 OK`).
  const d2 = await rig(false, false, {}, undefined, { twin: d1, seed: fill(2) });
  d2.putLock();
  // Ensure d2 has not cached the existing vault yet and its link is momentarily marked offline (backoff).
  d2.core.inner.data.forgetRecord("vault", "ws");
  const origReachable = d2.core.inner.stations.reachable.bind(d2.core.inner.stations);
  d2.core.inner.stations.reachable = (addr: string) => (addr === "ws/st" ? false : origReachable(addr));

  // Background readStation without force still respects offline link state.
  let vaultGets = 0;
  stationReplies(d2.host, (req) => {
    if (req.method === "GET" && req.url.includes("/vault/vaults")) vaultGets++;
    return d2.st.reply(req);
  });
  await Effect.runPromise(readStation(d2.core.inner, "ws/st"));
  assert.equal(vaultGets, 0, "default readStation must still skip offline stations");

  // Explicit vault.setup publishes BoxCert to "st" (`200 OK`) and MUST force-read "st" to discover `first.made`.
  const setup2 = await d2.ask("vault.setup", {});
  assert.ok(vaultGets >= 1, "vault.setup must force-read the station that accepted PUT /vault/boxes");
  assert.equal(setup2.made, null, "vault.setup must NOT create a duplicate personal vault when the station already holds one");
  assert.equal(d1.st.vaults.size, 1, "station must still hold only the single original personal vault");
  const h2 = d2.core.inner.data.record("vault", "ws") as { vaults?: Record<string, Vault> } | undefined;
  assert.ok(h2?.vaults?.[first.made] !== undefined, "d2 must hold the existing vault discovered from the station");

  // Forced readStation also propagates force to backfillAsks while SSE link is in offline backoff.
  await d2.ask("vault.ask", { vault: first.made });
  const askedRecord = d1.st.asks.get(`${first.made}/${d1.phone.hex}`);
  assert.ok(askedRecord !== undefined, "vault.ask persisted KeyAsk on station");
  d1.st.asks.delete(`${first.made}/${d1.phone.hex}`);
  await Effect.runPromise(readStation(d2.core.inner, "ws/st", { force: true }));
  assert.deepEqual(d1.st.asks.get(`${first.made}/${d1.phone.hex}`), askedRecord, "forced readStation backfills accepted KeyAsk while offline");

  // Also verify unlinked workspaces (link === undefined, e.g. non-focused workspace on a phone):
  // default readStation skips, while vault.setup still force-reads the station that accepted PUT /vault/boxes.
  d2.core.inner.data.forgetRecord("vault", "ws");
  const origLink = d2.core.inner.stations.link.bind(d2.core.inner.stations);
  d2.core.inner.stations.link = (addr: string) => (addr === "ws/st" ? undefined : origLink(addr));
  const beforeUnlinked = vaultGets;
  await Effect.runPromise(readStation(d2.core.inner, "ws/st"));
  assert.equal(vaultGets, beforeUnlinked, "default readStation must still skip unlinked stations");
  const setup3 = await d2.ask("vault.setup", {});
  assert.ok(vaultGets > beforeUnlinked, "vault.setup must force-read even when no SSE link is open for that workspace");
  assert.equal(setup3.made, null, "vault.setup must NOT create a duplicate personal vault when unlinked");
  assert.equal(d1.st.vaults.size, 1, "station must still hold only the single original personal vault");

  // Also verify that if PUT /vault/boxes succeeds but the follow-up vault read fails (500 on /vault/vaults
  // or 500 on /vault/items), vault.setup does NOT blindly create a duplicate personal vault.
  for (const failPath of ["/vault/vaults", "/vault/items"] as const) {
    d2.core.inner.data.forgetRecord("vault", "ws");
    stationReplies(d2.host, (req) => {
      if (req.method === "GET" && req.url.includes(failPath)) return status(500, { error: "transient_error" });
      return d2.st.reply(req);
    });
    const setupFail = await d2.ask("vault.setup", {});
    assert.deepEqual(setupFail.stations, ["st"], `${failPath}: PUT /vault/boxes succeeded`);
    assert.equal(setupFail.made, null, `${failPath}: failed readStation must NOT trigger duplicate personal vault creation`);
    assert.equal(d1.st.vaults.size, 1, `${failPath}: station must still hold only the single original personal vault`);
  }

  d1.core.close();
  d2.core.close();
});

test("outside personal-lock device gets noKey (not setUp/approve/elsewhere) in askAnswers, can deny save and use without safe mode, and still cannot approve", async () => {
  const st = fakeStation();
  const personalCloud: { entries: Entry[] } = { entries: [] };
  const D1 = "31".repeat(32);
  const D2 = "32".repeat(32);
  const makeDevice = async (devId: string) => {
    const s = await started(undefined, 0, undefined, (x) => {
      x.host.appKeys = true;
      stationReplies(x.host, (req) => {
        if (req.url.includes("/v1/me/personal-lock")) {
          if (req.method === "GET") return { entries: personalCloud.entries };
          const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
          const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
          for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
          return { entries: personalCloud.entries };
        }
        return st.reply(req);
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    const ui = s.core.connect();
    let reqId = 200;
    const callRaw = async (callName: string, params: Record<string, unknown> = {}) => {
      const id = ++reqId;
      s.host.takeEmitted();
      call(s.core, ui, id, callName, { workspace: "ws", ...params });
      let found: any = undefined;
      for (let i = 0; i < 60 && found === undefined; i++) {
        await s.host.time.pass(50);
        for (const [, m] of s.host.takeEmitted()) {
          const rec = m as any;
          if (rec.id === id && ("ok" in rec || "error" in rec)) found = rec;
        }
      }
      assert.ok(found !== undefined, `${callName}: no answer`);
      return found;
    };
    return { ...s, callRaw };
  };

  const d1 = await makeDevice(D1);
  const setup1 = await d1.callRaw("vault.setup", {});
  assert.equal(setup1.error, undefined);
  const vaultId = setup1.ok.made as string;
  assert.ok(vaultId);

  // d2 starts fresh, learns d1's personal lock from cloud -> standing === "outside".
  const d2 = await makeDevice(D2);
  await runOn(d2.host, d2.core.inner, d2.core.inner.adb.personal().refresh("s1"));
  assert.equal(d2.core.inner.adb.personal().standing("s1"), "outside");

  const reqBox = boxPublic(fill(9));
  const rSave: Request = { id: "r_out_save", ws: "ws", vault: vaultId, item: "i_out_1", session: "k1", chat: "7", mode: "env", hosts: [], reason: "save", box: reqBox, at: 10, status: "pending", owner: "a@x.com", save: { kind: "token", name: "Tok", modes: ["env"], hosts: [], typed: true } };
  const rUse: Request = { id: "r_out_use", ws: "ws", vault: vaultId, item: "i_out_2", session: "k1", chat: "7", mode: "proxy", hosts: ["api.github.com"], reason: "use", box: reqBox, at: 11, status: "pending", owner: "a@x.com" };
  const rDesc: Request = { id: "r_out_desc", ws: "ws", vault: vaultId, item: "i_out_2", session: "k1", chat: "7", mode: "proxy", hosts: [], reason: "rename", box: reqBox, at: 12, status: "pending", owner: "a@x.com", describe: { name: "Tok2", about: "", was: { name: "Tok", about: "" } } };
  const rRem: Request = { id: "r_out_rem", ws: "ws", vault: vaultId, item: "i_out_2", session: "k1", chat: "7", mode: "proxy", hosts: [], reason: "delete", box: reqBox, at: 13, status: "pending", owner: "a@x.com", remove: { name: "Tok" } };
  const rBrowse: Request = { id: "r_out_browse", ws: "ws", vault: "", item: "", session: "k1", chat: "7", mode: "browse", hosts: [], reason: "browse", box: "", at: 14, status: "pending", owner: "a@x.com", browse: {} };
  const rCross: Request = { id: "r_out_cross", ws: "ws", vault: vaultId, item: "i_out_2", session: "k1", chat: "7", mode: "proxy", hosts: ["api.github.com"], reason: "cross", box: reqBox, at: 15, status: "pending", owner: "a@x.com", cross: { workspace: "wsOther", workspaceName: "Other", vaultName: "Personal" } };
  for (const req of [rSave, rUse, rDesc, rRem, rBrowse, rCross]) {
    st.requests.push(req);
    d2.push("vault-request", req);
  }
  await d2.host.time.pass(500);
  d2.host.takeEmitted();

  // All 6 request types report noKey on an outside device (never setUp, approve, or elsewhere).
  assert.deepEqual(
    askAnswers(d2.core.inner, "ws", [
      { request: "r_out_save", save: true },
      { request: "r_out_use", save: false },
      { request: "r_out_desc", save: true },
      { request: "r_out_rem", save: true },
      { request: "r_out_browse", save: false, browse: true },
      { request: "r_out_cross", save: false, crossWs: "wsOther" },
    ]),
    [
      { answer: "noKey" },
      { answer: "noKey", lasts: "chat" },
      { answer: "noKey" },
      { answer: "noKey" },
      { answer: "noKey", browseWorkspaces: 0, browseItems: 0 },
      { answer: "noKey", lasts: "chat" },
    ],
  );

  // Approving save on an outside device MUST still fail with vault_personal_outside.
  const badApprove = await d2.callRaw("vault.approve", { request: "r_out_save", scope: "once", typed: { secret: "sk_secret" } });
  assert.equal(badApprove.error?.code, "vault_personal_outside");

  // Denying save AND use on an outside device MUST succeed in non-security mode.
  const denySave = await d2.callRaw("vault.deny", { request: "r_out_save" });
  assert.equal(denySave.error, undefined, `deny save failed: ${JSON.stringify(denySave.error)}`);
  assert.equal(denySave.ok.request, "r_out_save");

  const denyUse = await d2.callRaw("vault.deny", { request: "r_out_use" });
  assert.equal(denyUse.error, undefined, `deny use failed: ${JSON.stringify(denyUse.error)}`);
  assert.equal(denyUse.ok.request, "r_out_use");
  assert.deepEqual(st.denials.map((d: any) => d.request), ["r_out_save", "r_out_use"]);

  d1.core.close();
  d2.core.close();
});

function signOwnEntry(seed: Uint8Array, e: Omit<Entry, "sig">): Entry {
  const k = key(seed);
  return { ...e, sig: { key: k.id, alg: "Ed25519", sig: k.signBytes(signedBytes(entryHash(e))) } };
}

test("FB-106: member on personal lock without local lock-signer surfaces confirmSigner instead of blank personal-lock dead end, and confirmSigner creates signer and unblocks vault setup", async () => {
  const st = fakeStation();
  const D1 = "41".repeat(32);
  const pSeed = fill(0x61);
  const pSigner = key(pSeed);
  const genesis = signOwnEntry(pSeed, {
    v: 1,
    ws: "person:s1",
    seq: 0,
    prev: null,
    at: 100,
    kind: "genesis",
    body: { sub: "s1", device: { key: pSigner.id, id: D1, label: "Mac" } },
  });
  const personalCloud: { entries: Entry[] } = { entries: [genesis] };
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    x.host.storage.set(`personal-lock-${hex(utf8("s1"))}`, utf8(JSON.stringify([genesis])));
    x.host.storage.set("personal-signer-id", utf8(pSigner.id));
    x.host.secure.set("personal-signer", { value: pSeed, user: true });
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        if (req.method === "GET") return { entries: personalCloud.entries };
        const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
        const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
        for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
        return { entries: personalCloud.entries };
      }
      return st.reply(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(D1);
  await runOn(s.host, s.core.inner, s.core.inner.adb.personal().whenLoaded("s1"));
  assert.equal(s.core.inner.adb.personal().standing("s1"), "member");
  assert.equal(signerOf(s.core.inner), null);

  // Agent posts a secret_save request while vault is not set up.
  const rSave: Request = {
    id: "r_fb106_save",
    ws: "ws",
    vault: "",
    item: "",
    session: "k1",
    chat: "7",
    mode: "env",
    hosts: [],
    reason: "save login",
    box: boxPublic(fill(11)),
    at: 101,
    status: "pending",
    owner: "a@x.com",
    save: { kind: "login", name: "AppLogin", modes: ["env"], hosts: [], typed: true },
  };
  st.requests.push(rSave);
  s.push("vault-request", rSave);
  await s.host.time.pass(500);

  // Before confirming signer: sidebar shows 1 pending, and vaultsView MUST surface stateText + confirmText (never blank personal-lock).
  const vBefore = vaultsView(s.core.inner, "ws");
  assert.equal(vBefore.locked, false);
  assert.equal(vBefore.canSign, false);
  assert.equal(vBefore.requests.length, 1);
  assert.equal(vBefore.statusBad, true);
  assert.equal(vBefore.stateText, UNSAID, "must surface confirm-signer guidance instead of blank personal-lock");
  assert.equal(vBefore.confirmText, "验证");

  // Calling lock.confirmSigner creates lock-signer (no extra prompt) and writes sign_key onto personal lock.
  const ui = s.core.connect();
  let reqId = 300;
  const callRaw = async (callName: string, params: Record<string, unknown> = {}) => {
    const id = ++reqId;
    s.host.takeEmitted();
    call(s.core, ui, id, callName, { workspace: "ws", ...params });
    let found: any = undefined;
    for (let i = 0; i < 60 && found === undefined; i++) {
      await s.host.time.pass(50);
      for (const [, m] of s.host.takeEmitted()) {
        const rec = m as any;
        if (rec.id === id && ("ok" in rec || "error" in rec)) found = rec;
      }
    }
    assert.ok(found !== undefined, `${callName}: no answer`);
    return found;
  };
  const confirmed = await callRaw("lock.confirmSigner");
  assert.equal(confirmed.error, undefined, `confirmSigner failed: ${JSON.stringify(confirmed.error)}`);
  assert.ok(signerOf(s.core.inner) !== null, "confirmSigner must create local lock-signer");

  const vAfter = vaultsView(s.core.inner, "ws");
  assert.equal(vAfter.canSign, true, "after confirmSigner, device canSign and reaches vault setup");
  assert.equal(vAfter.stateText, undefined);
  assert.equal(vAfter.confirmText, undefined);
  assert.equal(vAfter.setUp, false);
  assert.equal(vAfter.requests.length, 1);

  // Now vault.setup succeeds seamlessly.
  const setupRes = await callRaw("vault.setup");
  assert.equal(setupRes.error, undefined, `vault.setup failed: ${JSON.stringify(setupRes.error)}`);
  assert.ok(setupRes.ok?.made);

  s.core.close();
});

test("FB-106: beginQuietly creates lock-signer and records sign_key in genesis so vaultsView starts with canSign=true", async () => {
  const st = fakeStation();
  const personalCloud: { entries: Entry[] } = { entries: [] };
  const D1 = "42".repeat(32);
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        if (req.method === "GET") return { entries: personalCloud.entries };
        const body = req.body ? JSON.parse(new TextDecoder().decode(req.body)) : {};
        const incoming = Array.isArray(body.entries) ? (body.entries as Entry[]) : [];
        for (const e of incoming) if (e.seq === personalCloud.entries.length) personalCloud.entries = [...personalCloud.entries, e];
        return { entries: personalCloud.entries };
      }
      return st.reply(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(D1);
  assert.equal(signerOf(s.core.inner), null);

  const read = await runOn(s.host, s.core.inner, s.core.inner.adb.personal().refresh("s1"));
  const begun = await runOn(s.host, s.core.inner, s.core.inner.adb.personal().beginQuietly("s1", true, read));
  assert.equal(begun, true);
  assert.ok(signerOf(s.core.inner) !== null, "beginQuietly must create lock-signer");
  assert.equal(s.core.inner.adb.personal().signerUnsaid("s1"), false);
  const v = vaultsView(s.core.inner, "ws");
  assert.equal(v.canSign, true);
  assert.equal(v.stateText, undefined);

  s.core.close();
});

test("FB-106: personalChecked preserves this device's sign_key when another active personal key shares the same device id without sign_key", async () => {
  const st = fakeStation();
  const D1 = "43".repeat(32);
  const devSeed = fill(0x64);
  const devSigner = key(devSeed);
  const pSeed1 = fill(0x62);
  const pSigner1 = key(pSeed1);
  const pSigner2 = key(fill(0x63));
  const e0 = signOwnEntry(pSeed1, {
    v: 1,
    ws: "person:s1",
    seq: 0,
    prev: null,
    at: 100,
    kind: "genesis",
    body: { sub: "s1", device: { key: pSigner1.id, id: D1, label: "Mac", sign_key: devSigner.id } },
  });
  const e1 = signOwnEntry(pSeed1, {
    v: 1,
    ws: "person:s1",
    seq: 1,
    prev: entryHash(e0),
    at: 101,
    kind: "device",
    body: { key: pSigner2.id, id: D1, label: "Mac-legacy" },
  });
  const personalCloud: { entries: Entry[] } = { entries: [e0, e1] };
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    x.host.secure.set(Signer.KEY, { value: devSeed, user: false });
    x.host.storage.set(`personal-lock-${hex(utf8("s1"))}`, utf8(JSON.stringify([e0, e1])));
    x.host.storage.set("personal-signer-id", utf8(pSigner1.id));
    x.host.secure.set("personal-signer", { value: pSeed1, user: true });
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        return { entries: personalCloud.entries };
      }
      return st.reply(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(D1);
  await runOn(s.host, s.core.inner, s.core.inner.adb.personal().whenLoaded("s1"));
  assert.equal(s.core.inner.adb.personal().standing("s1"), "member");
  assert.equal(signerOf(s.core.inner), devSigner.id);

  const v = vaultsView(s.core.inner, "ws");
  assert.equal(v.canSign, true, "sibling key without sign_key must not clobber this device's sign_key");
  s.core.close();
});

test("FB-106: web host (!appKeys) does not falsely report signerUnsaid when signKey is null", async () => {
  const st = fakeStation();
  const D1 = "44".repeat(32);
  const pSeed = fill(0x65);
  const pSigner = key(pSeed);
  const genesis = signOwnEntry(pSeed, {
    v: 1,
    ws: "person:s1",
    seq: 0,
    prev: null,
    at: 100,
    kind: "genesis",
    body: { sub: "s1", device: { key: pSigner.id, id: D1, label: "Web" } },
  });
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = false;
    x.host.storage.set(`personal-lock-${hex(utf8("s1"))}`, utf8(JSON.stringify([genesis])));
    x.host.storage.set("personal-signer-id", utf8(pSigner.id));
    x.host.secure.set("personal-signer", { value: pSeed, user: true });
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: [genesis] };
      return st.reply(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(D1);
  await runOn(s.host, s.core.inner, s.core.inner.adb.personal().whenLoaded("s1"));
  assert.equal(s.core.inner.adb.personal().signerUnsaid("s1"), false);
  const v = vaultsView(s.core.inner, "ws");
  assert.equal(v.available, false);
  assert.equal(v.confirmText, undefined);
  s.core.close();
});

test("an item its owner shares across their own chats (mine): listed so and signed, cleared by its key going; a request the station offers it for approved so for the chat with a timeout, refused otherwise", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] };
  const plain = { kind: "token", name: "GitHub", fields: { value: "ghp_x" } };
  const put = await r.ask("vault.putItem", { vault: id, plain, listing: { ...listing, mine: true } });
  const marked = r.st.items.get(put.id)!;
  assert.ok(signedOk(marked, TAG.item));
  assert.equal(marked.listing?.mine, true);
  const shown = await r.watch(1, { topic: "vaultItems", workspace: "ws", vault: id });
  assert.equal(shown().items[0].mine, true, "the item says it");
  assert.equal("mineEditable" in shown(), false, "who may change it is read of the vault's row (vaults: mine, scope), not said here");
  const own = await r.watch(9, { topic: "vaults", workspace: "ws" });
  const ownRow = own().vaults.find((v: any) => v.id === id);
  assert.deepEqual([ownRow.mine, ownRow.scope], [true, "personal"], "its owner may change it: their own personal vault");
  // Cleared: the listing's key goes, signed as any version.
  await r.ask("vault.putItem", { vault: id, id: put.id, plain, listing: { ...listing, mine: false } });
  const cleared = r.st.items.get(put.id)!;
  assert.ok(signedOk(cleared, TAG.item));
  assert.deepEqual([cleared.version, "mine" in cleared.listing!], [1, false]);
  await r.host.time.pass(500);
  assert.equal(shown().items[0].mine, undefined);
  await fails(r.ask("vault.putItem", { vault: id, id: put.id, plain, listing: { ...listing, mine: "yes" } }), "invalid_params");
  await r.ask("vault.putItem", { vault: id, id: put.id, plain, listing: { ...listing, mine: true } });

  // The request row says what the station offered, only where it did.
  const keeper = fill(5);
  const timeout = { kind: "idle" as const, seconds: 3600 };
  const request = (rid: string, more: Partial<Request> = {}): Request => ({ id: rid, ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper), at: 1, status: "pending", timeout, ...more });
  for (const q of [request("r_m", { mine: true }), request("r_n"), request("r_o", { mine: true })]) {
    r.st.requests.push(q);
    r.push("vault-request", q);
  }
  const vaults = await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  const rows = Object.fromEntries(vaults().requests.map((q: any) => [q.id, q.mine ?? null]));
  assert.deepEqual(rows, { r_m: true, r_n: null, r_o: true });

  // Refused, never dropped: a request not offering it, another scope, no timeout, not a boolean.
  await fails(r.ask("vault.approve", { request: "r_n", scope: "chat", timeout, mine: true }), "invalid_params");
  await fails(r.ask("vault.approve", { request: "r_m", scope: "hour", timeout, mine: true }), "invalid_params");
  await fails(r.ask("vault.approve", { request: "r_m", scope: "chat", mine: true }), "invalid_params");
  await fails(r.ask("vault.approve", { request: "r_m", scope: "chat", timeout, mine: "yes" }), "invalid_params");
  assert.equal(r.st.grants.length, 0, "nothing granted");
  // The station's word alone never shares it: an item whose own signed listing does not say `mine` is granted so only
  // once this device has written it shared (its next version), as the person chose on the card.
  const unmarked = await r.ask("vault.putItem", { vault: id, plain, listing });
  const offeredOnly = request("r_u", { item: unmarked.id, mine: true });
  r.st.requests.push(offeredOnly);
  r.push("vault-request", offeredOnly);
  await r.host.time.pass(500);
  await r.ask("vault.approve", { request: "r_u", scope: "chat", timeout, mine: true });
  const sharedNow = r.st.items.get(unmarked.id)!;
  assert.ok(signedOk(sharedNow, TAG.item));
  assert.deepEqual([sharedNow.version, sharedNow.listing?.mine], [1, true], "written shared, its next version");
  assert.equal((r.st.grants.pop() as any).mine, true);
  assert.equal(r.st.grants.length, 0);

  await r.ask("vault.approve", { request: "r_m", scope: "chat", timeout, mine: true });
  const grant = r.st.grants[0] as any;
  assert.ok(signedOk(grant, TAG.grant), "mine is inside what is signed");
  assert.deepEqual([grant.request, grant.scope, grant.timeout, grant.mine, grant.exp - grant.at], ["r_m", "chat", timeout, true, 3600]);
  assert.equal(signedOk({ ...grant, mine: undefined }, TAG.grant), false, "taken out, the signature no longer holds");
  assert.equal(JSON.parse(new TextDecoder().decode(openSeal(keeper, grant.secret, grantContext("ws", "r_m")))).fields.value, "ghp_x");

  // Offered but not chosen: approved as before, with no `mine`.
  await r.ask("vault.approve", { request: "r_o", scope: "chat", timeout });
  const plainGrant = r.st.grants[1] as any;
  assert.ok(signedOk(plainGrant, TAG.grant));
  assert.deepEqual([plainGrant.request, "mine" in plainGrant], ["r_o", false]);

  // Shared with a timeout other than the request's (an hour idle asked): seven days fixed, signed as chosen.
  const sevenDays = { kind: "fixed" as const, seconds: 604800 };
  const r_w = request("r_w", { mine: true });
  r.st.requests.push(r_w);
  r.push("vault-request", r_w);
  await r.host.time.pass(500);
  await r.ask("vault.approve", { request: "r_w", scope: "chat", timeout: sevenDays, mine: true });
  const weekGrant = r.st.grants[2] as any;
  assert.ok(signedOk(weekGrant, TAG.grant));
  assert.deepEqual([weekGrant.request, weekGrant.scope, weekGrant.timeout, weekGrant.mine, weekGrant.exp - weekGrant.at], ["r_w", "chat", sevenDays, true, 604800]);
  r.core.close();
});

test("a shared workspace vault's item is never shared across a person's chats (mine): refused in their words, not offered as changeable", async () => {
  const r = await rig();
  r.putLock();
  await r.ask("vault.setup", {});
  const team = (await r.ask("vault.create", { name: "Team", scope: "workspace" })) as { id: string };
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] };
  const plain = { kind: "token", name: "GitHub", fields: { value: "ghp_x" } };
  const before = r.st.items.size;
  await fails(r.ask("vault.putItem", { vault: team.id, plain, listing: { ...listing, mine: true } }), "vault_mine_shared");
  assert.equal(r.st.items.size, before, "nothing written");
  await r.ask("vault.putItem", { vault: team.id, plain, listing });
  const shown = await r.watch(1, { topic: "vaultItems", workspace: "ws", vault: team.id });
  assert.equal(shown().items[0].mine, undefined);
  const rows = await r.watch(9, { topic: "vaults", workspace: "ws" });
  assert.equal(rows().vaults.find((v: any) => v.id === team.id).scope, "workspace", "not offered as changeable: a shared vault");
  r.core.close();
});

test("an approval shared by its owner's chats (mine) is checked again on the item as it is signed: one carried on from an earlier key whose newer version no longer shares it is shared again first (its next version, under the new key), never granted as the version that does not", async () => {
  const r = await rig();
  const { id, item, fresh } = await keyedAnewHalfWay(r, undefined, { mine: true });
  assert.equal(r.st.items.get(item)!.listing?.mine, true, "shared as first read, under the earlier key");
  // Another of the person's devices carried it on meanwhile and stopped sharing it: its next version, under the new key.
  const plain = { kind: "token", name: "GitHub", fields: { value: "ghp_x" }, domains: [], notes: "" };
  const newer = sign({ v: 1 as const, ws: "ws", vault: id, id: item, version: 1, epoch: 1, ct: encryptWith(fresh, utf8(JSON.stringify(plain)), itemContext("ws", id, item, 1, 1), fill(3, 12)), listing: { name: "gh", kind: "token" as const, modes: ["proxy" as const], hosts: ["api.github.com"] }, at: 3000 }, TAG.item, r.me.signer!);
  r.st.items.set(item, newer);
  const timeout = { kind: "idle" as const, seconds: 3600 };
  const q: Request = { id: "r_c", ws: "ws", vault: id, item, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(fill(5)), at: 1, status: "pending", timeout, mine: true };
  r.st.requests.push(q);
  r.push("vault-request", q);
  await r.host.time.pass(500);
  await r.ask("vault.approve", { request: "r_c", scope: "chat", timeout, mine: true });
  const again = r.st.items.get(item)!;
  assert.ok(signedOk(again, TAG.item));
  assert.deepEqual([again.version, again.epoch, again.listing?.mine], [2, 1, true], "the newer version's next, under the new key, shared");
  assert.deepEqual([r.st.grants.length, (r.st.grants[0] as any).mine], [1, true]);
  r.core.close();
});

test("the notice of a grant reused for the person's own chats is said in each language", () => {
  const code = { key: "station.notice.vaultReused", args: { name: "gh" } };
  assert.equal(codeWords(code, "zh"), "已按你对自己对话的授权使用「gh」");
  assert.equal(codeWords(code, "en"), "Used \"gh\" with your approval for your own chats");
  for (const lang of ["ja", "ko", "zh-TW"] as const) {
    const words = codeWords(code, lang);
    assert.ok(words !== null && words.includes("gh") && !words.includes("{name}"), `${lang}: ${words}`);
  }
  assert.equal(codeWords({ key: "station.notice.vaultReused", args: {} }, "en"), null, "its name is needed");
});

test("an item not shared yet (the station's `mineAsk`): offered on the card; approved for all the person's chats, the item is written shared first (its next version, the same secret) and then the grant; approved for the chat alone, nothing written", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"], about: "the CI token" };
  const plain = { kind: "token", name: "GitHub", fields: { value: "ghp_mineask" } };
  const put = await r.ask("vault.putItem", { vault: id, plain, listing });
  const before = r.st.items.get(put.id)!;
  assert.equal(before.listing?.mine, undefined);
  const keeper = fill(6);
  const timeout = { kind: "fixed" as const, seconds: 1800 };
  const request = (rid: string, more: Partial<Request> = {}): Request => ({ id: rid, ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper), at: 1, status: "pending", timeout, mineAsk: true, ...more });
  for (const q of [request("r_a"), request("r_b"), request("r_c", { mineAsk: undefined })]) {
    r.st.requests.push(q);
    r.push("vault-request", q);
  }
  const vaults = await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  const rows = Object.fromEntries(vaults().requests.map((q: any) => [q.id, [q.mine ?? null, q.mineAsk ?? null]]));
  assert.deepEqual(rows, { r_a: [true, true], r_b: [true, true], r_c: [null, null] }, "offered as `mine` is, said not shared yet: the card starts unticked");

  // As a core from before approves it (no `mine`): granted for the chat, the item left as it was.
  await r.ask("vault.approve", { request: "r_b", scope: "chat", timeout });
  assert.deepEqual([r.st.items.get(put.id)!.version, "mine" in (r.st.grants[0] as any)], [0, false]);
  // Still refused where it is not offered, or not for the chat with a timeout; nothing written.
  await fails(r.ask("vault.approve", { request: "r_c", scope: "chat", timeout, mine: true }), "invalid_params");
  await fails(r.ask("vault.approve", { request: "r_a", scope: "hour", timeout: { kind: "idle", seconds: 600 }, mine: true }), "invalid_params");
  assert.equal(r.st.items.get(put.id)!.version, 0, "nothing written by a refused approval");

  // How long is the person's own choice, not the request's: a week idle for the chat, any idle or fixed timeout up to 30 days.
  const week = { kind: "idle" as const, seconds: 604800 };
  await fails(r.ask("vault.approve", { request: "r_a", scope: "chat", timeout: { kind: "fixed", seconds: 2592001 }, mine: true }), "invalid_params");
  await r.ask("vault.approve", { request: "r_a", scope: "chat", timeout: week, mine: true });
  const shared = r.st.items.get(put.id)!;
  assert.ok(signedOk(shared, TAG.item));
  assert.deepEqual([shared.version, shared.epoch, shared.listing], [1, before.epoch, { ...before.listing, mine: true }], "its next version, listed as before and shared");
  const opened = await r.ask("vault.open", { item: put.id });
  assert.equal(JSON.stringify(opened).includes("ghp_mineask"), true, "the same secret");
  const grant = r.st.grants[1] as any;
  assert.ok(signedOk(grant, TAG.grant));
  assert.deepEqual([grant.request, grant.scope, grant.timeout, grant.mine, grant.exp - grant.at], ["r_a", "chat", week, true, 604800]);
  assert.equal(JSON.parse(new TextDecoder().decode(openSeal(keeper, grant.secret, grantContext("ws", "r_a")))).fields.value, "ghp_mineask");
  const shown = await r.watch(3, { topic: "vaultItems", workspace: "ws", vault: id });
  assert.equal(shown().items[0].mine, true, "the editor's switch shows it on");
  r.core.close();
});

test("an item shared from the card (`mineAsk`) is written on the request's own station before the grant: another station taking it first is not enough; that station not taking it, nothing is signed or sent and the approval says to try again once it is connected", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] };
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_there" } }, listing });
  await r.host.time.pass(1000);
  assert.deepEqual([r.st.items.get(put.id)?.version, r.st2.items.get(put.id)?.version], [0, 0], "held on both");
  const keeper = fill(6);
  const timeout = { kind: "fixed" as const, seconds: 1800 };
  // An agent on the second station asks (the first by id is where writes go first).
  const q: Request = { id: "r_2", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper), at: 1, status: "pending", timeout, mineAsk: true };
  r.st2.requests.push(q);
  await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(1000);
  // The second station takes no item write now (its link to it failing as it is asked); the first would.
  const AT = "x-test-station";
  const toSt2 = (req: HttpRequest) => req.headers.some(([k, v]) => k === AT && v === "st2");
  const grantsSent: string[] = [];
  const off = { on: true };
  stationLater(r.host, (req) => {
    if (toSt2(req) && req.method === "POST" && req.url.includes("/vault/grants")) grantsSent.push(req.url);
    if (off.on && toSt2(req) && req.method === "PUT" && req.url.includes("/vault/items")) return Promise.resolve(jsonResponse(503, { error: "away", code: "unavailable" }));
    return undefined;
  });
  await fails(r.ask("vault.approve", { request: "r_2", scope: "chat", timeout, mine: true }), "vault_mine_untaken");
  assert.deepEqual(grantsSent, [], "no grant sent to the station that has not taken the shared item");
  assert.equal(r.st2.grants.length, 0);
  assert.equal(r.st2.items.get(put.id)?.listing?.mine, undefined);
  assert.equal(r.st.items.get(put.id)?.listing?.mine, undefined, "nor written on another station first, nor held here alone");
  await r.host.time.pass(1000);
  assert.equal(r.st.items.get(put.id)?.listing?.mine, undefined, "nothing brought on afterwards either");

  // Connected again: approved again, written there first, then granted there; the other station brought it after.
  off.on = false;
  await r.ask("vault.approve", { request: "r_2", scope: "chat", timeout, mine: true });
  const shared = r.st2.items.get(put.id)!;
  assert.deepEqual([shared.version, shared.listing?.mine], [1, true]);
  assert.equal(grantsSent.length, 1);
  assert.deepEqual([r.st2.grants.length, (r.st2.grants[0] as any).mine], [1, true]);
  await r.host.time.pass(1000);
  assert.equal(r.st.items.get(put.id)?.listing?.mine, true, "brought to the other station as it spreads");
  r.core.close();
});

test("an approval sharing an item from the card refuses with `vault_conflict` when a newer shared version supersedes the write, never sealing the earlier plaintext", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] };
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_old" } }, listing });
  const keeper = fill(6);
  const timeout = { kind: "fixed" as const, seconds: 1800 };
  const q: Request = { id: "r_rot", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper), at: 1, status: "pending", timeout, mineAsk: true };
  r.st.requests.push(q);
  r.push("vault-request", q);
  await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  // While the approval's strict PUT is in flight, another device's newer shared version (version 2, mine: true) supersedes it.
  stationLater(r.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/items") && req.body) {
      const sent = JSON.parse(new TextDecoder().decode(req.body)) as Item;
      const { sig: _, ...rest } = sent;
      const rotated = sign({ ...rest, version: sent.version + 1, listing: { ...sent.listing!, mine: true as const } }, TAG.item, r.phone);
      r.st.items.set(put.id, rotated);
      return Promise.resolve(jsonResponse(200, { item: rotated }));
    }
    return undefined;
  });
  await fails(r.ask("vault.approve", { request: "r_rot", scope: "chat", timeout, mine: true }), "vault_conflict");
  assert.equal(r.st.grants.length, 0, "no grant sealed with stale plaintext");
  assert.equal(r.st.items.get(put.id)?.version, 2);
  r.core.close();
});

test("when `mineAsk` was pending and local state already flipped to `mine: true` elsewhere, approval pushes the existing signed item to the requesting station without bumping version before signing the grant", async () => {
  const r = await rig(false, true);
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] };
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_flipped" } }, listing });
  await r.host.time.pass(1000);
  assert.deepEqual([r.st.items.get(put.id)?.version, r.st2.items.get(put.id)?.version], [0, 0], "v0 on both");
  const keeper = fill(6);
  const timeout = { kind: "fixed" as const, seconds: 1800 };
  const q: Request = { id: "r_flip", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper), at: 1, status: "pending", timeout, mineAsk: true };
  r.st2.requests.push(q);
  await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(1000);
  // Cut off st2 while st receives the shared v1 (so local core & st have v1 mine: true, but st2 still has v0 unshared).
  const AT = "x-test-station";
  const toSt2 = (req: HttpRequest) => req.headers.some(([k, v]) => k === AT && v === "st2");
  const st2Log: string[] = [];
  const off = { on: true };
  stationLater(r.host, (req) => {
    if (toSt2(req)) {
      if (off.on && req.method === "PUT" && req.url.includes("/vault/items")) return Promise.resolve(jsonResponse(503, { error: "away", code: "unavailable" }));
      if (req.method === "PUT" && req.url.includes("/vault/items")) st2Log.push(`PUT ${req.url.replace("https://stillfail.test/admin/api", "")}`);
      if (req.method === "POST" && req.url.includes("/vault/grants")) st2Log.push("POST /vault/grants");
    }
    return undefined;
  });
  await r.ask("vault.putItem", { vault: id, id: put.id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_flipped" } }, listing: { ...listing, mine: true } });
  await r.host.time.pass(500);
  assert.deepEqual([r.st.items.get(put.id)?.version, r.st.items.get(put.id)?.listing?.mine], [1, true], "st has shared v1");
  assert.deepEqual([r.st2.items.get(put.id)?.version, r.st2.items.get(put.id)?.listing?.mine], [0, undefined], "st2 still has unshared v0");

  // While st2 is still away, approving r_flip refuses with vault_mine_untaken and signs nothing.
  await fails(r.ask("vault.approve", { request: "r_flip", scope: "chat", timeout, mine: true }), "vault_mine_untaken");
  assert.equal(r.st2.grants.length, 0);

  // When st2 is reachable again, approving pushes existing v1 as a copy (no version bump) before posting the grant.
  off.on = false;
  await r.ask("vault.approve", { request: "r_flip", scope: "chat", timeout, mine: true });
  assert.deepEqual([r.st2.items.get(put.id)?.version, r.st2.items.get(put.id)?.listing?.mine], [1, true], "st2 received v1 without bumping version");
  assert.equal(r.st.items.get(put.id)?.version, 1, "no extra version written");
  const putIdx = st2Log.findIndex((x) => x.startsWith("PUT /vault/items?copy=1"));
  const grantIdx = st2Log.indexOf("POST /vault/grants");
  assert.ok(putIdx >= 0 && putIdx < grantIdx, `copy PUT precedes grant: ${JSON.stringify(st2Log)}`);
  assert.equal(r.st2.grants.length, 1);
  assert.equal((r.st2.grants[0] as any).mine, true);
  assert.equal(JSON.parse(new TextDecoder().decode(openSeal(keeper, (r.st2.grants[0] as any).secret, grantContext("ws", "r_flip")))).fields.value, "ghp_flipped");
  r.core.close();
});

test("deterministic `vault_invalid` refusal during `mineAsk` item write passes through while transient transport errors map to `vault_mine_untaken`", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] };
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_inv" } }, listing });
  const keeper = fill(6);
  const timeout = { kind: "fixed" as const, seconds: 1800 };
  const q: Request = { id: "r_inv", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper), at: 1, status: "pending", timeout, mineAsk: true };
  r.st.requests.push(q);
  r.push("vault-request", q);
  await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  const reply = { status: 400, body: { error: "bad item", code: "vault_invalid" } };
  stationLater(r.host, (req) => {
    if (req.method === "PUT" && req.url.includes("/vault/items")) return Promise.resolve(jsonResponse(reply.status, reply.body));
    return undefined;
  });
  await fails(r.ask("vault.approve", { request: "r_inv", scope: "chat", timeout, mine: true }), "vault_invalid");
  assert.equal(r.st.grants.length, 0);
  // Transient hub/mesh/sleep transport codes map to vault_mine_untaken.
  reply.status = 503;
  reply.body = { error: "hub down", code: "hub_down" };
  await fails(r.ask("vault.approve", { request: "r_inv", scope: "chat", timeout, mine: true }), "vault_mine_untaken");
  assert.equal(r.st.grants.length, 0);
  r.core.close();
});

test("a second grant after the request's box changes refuses with `vault_conflict` when the forced station read brings a newer item version", async () => {
  const r = await rig();
  r.putLock();
  const { made: id } = await r.ask("vault.setup", {});
  const listing = { name: "gh", kind: "token", modes: ["proxy"], hosts: ["api.github.com"] };
  const put = await r.ask("vault.putItem", { vault: id, plain: { kind: "token", name: "GitHub", fields: { value: "ghp_old" } }, listing });
  const keeper1 = fill(6);
  const keeper2 = fill(8);
  const q: Request = { id: "r_box", ws: "ws", vault: id, item: put.id, session: "k1", chat: "7", mode: "proxy", reason: "list PRs", hosts: ["api.github.com"], box: boxPublic(keeper1), at: 1, status: "pending" };
  r.st.requests.push(q);
  r.push("vault-request", q);
  await r.watch(2, { topic: "vaults", workspace: "ws" });
  await r.host.time.pass(500);
  let grantPosts = 0;
  stationLater(r.host, (req) => {
    if (req.method === "POST" && req.url.includes("/vault/grants")) {
      grantPosts++;
      if (grantPosts === 1) {
        // Simulate keeper restart (new box) AND concurrent item rotation on the station before the forced read.
        r.st.requests[0] = { ...q, box: boxPublic(keeper2) };
        const prev = r.st.items.get(put.id)!;
        const { sig: _, ...rest } = prev;
        r.st.items.set(put.id, sign({ ...rest, version: prev.version + 1 }, TAG.item, r.phone));
        return Promise.resolve(jsonResponse(409, { error: "keeper restarted", code: "vault_refused" }));
      }
    }
    return undefined;
  });
  await fails(r.ask("vault.approve", { request: "r_box", scope: "once" }), "vault_conflict");
  assert.equal(grantPosts, 1, "no second grant sent with stale plaintext after box change");
  assert.equal(r.st.grants.length, 0);
  r.core.close();
});
