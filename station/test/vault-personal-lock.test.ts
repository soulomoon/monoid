// A workspace's vault where the workspace is not in security mode (src/cloud/vault-lock.ts, Cloud `vaultLock`): its
// members' own locks as one lock of no chain (`genesis` ""), so that a vault is always encrypted and kept by its person's
// own devices; who of a person's logs is theirs (the one their vaults are signed by, then the one their box certificate
// checks against, then the newest); its devices let in by their own proof alone; a secret to keep for someone whose own
// lock is not heard here yet waiting, sealed to their device as it comes; turned down from their app before any vault.
import assert from "node:assert/strict";
import { createHash, createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, type LockState, LockRefusal, admit, deviceEntriesFor, endpointBytes, entryHash, genesis as makeGenesis, memberWithEmail, personChain, signedBytes as lockBytes, stateWord } from "../../shared/lock.ts";
import { preservesRevocations } from "../../shared/revocations.ts";
import { signedBytes as rigSignedBytes } from "../../shared/rig-form.ts";
import { addRefusal } from "../src/rigs/adds.ts";
import { personalVaultChains, personalVaultLock } from "../src/cloud/vault-lock.ts";
import { Cloud, personChainsOf, seenDevicesOf, writeState } from "../src/cloud/state.ts";
import { PersonChains } from "../src/mesh/person-chains.ts";
import { routes as requestRoutes } from "../src/api/routes/vault-requests.ts";
import { routes as vaultRoutes } from "../src/api/routes/vault.ts";
import { type BoxCert, type Deny, type Grant, type Item, type Sig, type Vault, TAG, certOk, grantContext, keyContext, newBoxPair, openSeal, saveContext, seal, signedBytes, vaultOk } from "../src/vault/crypto.ts";
import { vaultRefusalCode } from "../src/vault/refusal-codes.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { vaultTools } from "../src/vault/tool.ts";
import { STILLFAIL_SURFACE } from "../src/store/store.ts";
import { bring, handover, station as movedStation, world as movedWorld } from "./lock-moved-world.ts";
import { withoutUseReader } from "./vault-no-reader.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const VAULT = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex") };
}
type Key = ReturnType<typeof ed>;
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);
const tick = () => new Promise((r) => setImmediate(r));
const signed = <T extends Record<string, unknown>>(o: T, tag: string, key: Key): T & { sig: Sig } => ({ ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } });

/// A person's own lock begun by one app device: its log's key (`log`), its endpoint's base key (`base`), the signer it
/// signs the workspace's things with (`signer`), its box key.
function person(sub: string, at = 1000) {
  const p = { sub, log: ed(), base: ed(), signer: ed(), box: newBoxPair() };
  const e = { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub, device: { key: p.log.id, id: p.base.hex, label: sub, sign_key: p.signer.id } } } as Omit<Entry, "sig">;
  const chain = [{ ...e, sig: { key: p.log.id, alg: "Ed25519" as const, sig: p.log.sign(lockBytes(entryHash(e as Entry))) } } as Entry];
  return { ...p, chain, genesis: entryHash(chain[0]!), cert: (boxAt = 1000): BoxCert => signed({ v: 1 as const, ws: WS, device: p.base.hex, box: p.box.pub, at: boxAt }, TAG.box, p.signer) };
}
type Person = ReturnType<typeof person>;

/// What the lock is made of, held here: the logs (by genesis), the members known, each with the version that moves as
/// it changes.
function sources(logs: Person[], emails: Record<string, string>) {
  let chainsVer = 0, membersVer = 0;
  const chains = new Map(logs.map((p) => [p.genesis, p.chain as unknown[]]));
  const known = new Map(Object.entries(emails));
  return {
    chains: { version: () => chainsVer, every: () => [...chains] as [string, unknown[]][] },
    members: { version: () => membersVer, members: () => known },
    add: (p: Person) => (chains.set(p.genesis, p.chain), chainsVer++),
    know: (sub: string, email: string) => (known.set(sub, email), membersVer++),
  };
}
const okCert = (l: ReturnType<typeof personalVaultLock>, c: BoxCert) => certOk(l, c) === null;
/// What a store keeps, as the vault's lock is made of it (vault/module.ts `held`).
const heldBy = (v: VaultStore) => ({ version: () => v.version(), vaults: (w: string) => v.vaults(w), boxes: (w: string) => v.boxes(w), certOk: okCert });
const held = (vaults: Vault[] = [], boxes: BoxCert[] = []) => ({ version: () => vaults.length * 1000 + boxes.length, vaults: () => vaults, boxes: () => boxes, certOk: okCert });

test("a workspace not in security mode: its vault's lock is its members' own, of no chain, the same object while nothing it is made of changes", () => {
  const alice = person("alice");
  const s = sources([alice], { alice: "alice@x.com", bob: "bob@x.com" });
  const owner = {};
  const lock = personalVaultLock(owner, WS, s);
  assert.deepEqual([lock.ws, lock.genesis, lock.head, lock.seq, lock.disabled], [WS, "", "", 0, false]);
  assert.deepEqual(lock.devices.get(alice.base.hex), { id: alice.base.hex, sub: "alice", kind: "app", label: "alice", sign_key: alice.signer.id, own: true });
  assert.deepEqual(lock.signKeys.get(alice.base.hex), [alice.signer.id]);
  // Every member known here is one of it, whoever has a lock of their own yet: bob with no device.
  assert.equal(memberWithEmail(lock, "bob@x.com")?.sub, "bob");
  assert.deepEqual([...lock.devices.values()].map((d) => d.sub), ["alice"]);
  assert.equal(personalVaultLock(owner, WS, s), lock, "the same object: GET /vault/requests reads a change by it");
  const bob = person("bob");
  s.add(bob);
  const after = personalVaultLock(owner, WS, s);
  assert.notEqual(after, lock);
  assert.equal(after.devices.get(bob.base.hex)?.sub, "bob");
});

test("of a person's two logs, the one their vault is signed by is theirs, then the one their box certificate checks against, then the newest: a log brought later takes neither", () => {
  const first = person("alice", 1000);
  const later = { ...person("alice", 2000) };
  const s = sources([first, later], { alice: "alice@x.com" });
  const devicesOf = (l: ReturnType<typeof personalVaultLock>) => [...l.devices.keys()];
  // Neither said by anything of the vault's: the newest.
  assert.deepEqual(devicesOf(personalVaultLock({}, WS, s)), [later.base.hex]);
  // Their box certificate, signed by the first log's device.
  assert.deepEqual(devicesOf(personalVaultLock({}, WS, s, held([], [first.cert()]))), [first.base.hex]);
  // Their vault, signed by the first log's device's signer, over a certificate of the later one's.
  const vault: Vault = signed(
    { v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0, keys: [{ cert: first.cert(), wrapped: seal(first.box.pub, fill(4), keyContext(WS, VAULT, 0)) }], at: 1000 },
    TAG.vault, first.signer,
  );
  assert.deepEqual(devicesOf(personalVaultLock({}, WS, s, held([vault], [later.cert(3000)]))), [first.base.hex]);
});

test("its devices let in by their own proof alone: a person's app device on their own lock; another's, a key not on it, or a proof that does not hold, not", () => {
  const alice = person("alice"), bob = person("bob");
  const lock = personalVaultLock({}, WS, sources([alice, bob], { alice: "alice@x.com", bob: "bob@x.com" }));
  const proof = (p: Person, endpoint: string) => p.base.sign(endpointBytes(WS, endpoint));
  const endpoint = ed().hex;
  assert.equal(admit(lock, { sub: "alice", endpoint, base: alice.base.hex, proof: proof(alice, endpoint) }, 0).device.id, alice.base.hex);
  assert.equal(admit(lock, { sub: "alice", endpoint: alice.base.hex }, 0).role, "member");
  assert.throws(() => admit(lock, { sub: "bob", endpoint, base: alice.base.hex, proof: proof(alice, endpoint) }, 0), LockRefusal);
  assert.throws(() => admit(lock, { sub: "alice", endpoint, base: alice.base.hex, proof: proof(bob, endpoint) }, 0), /invalid lock device proof/);
  assert.throws(() => admit(lock, { sub: "alice", endpoint: ed().hex }, 0), LockRefusal);
});

test("a station in no workspace has no vault lock; one in a workspace not in security mode has its members' own, named by who came and who asked", async () => {
  const empty = mkdtempSync(join(tmpdir(), "vault-lock-none-"));
  const data = mkdtempSync(join(tmpdir(), "vault-lock-"));
  try {
    assert.equal(new Cloud(empty, false).vaultLock(null), null);
    writeState(data, { origin: "https://stillfail.test", station: "st", workspace: WS, workspace_name: "W", name: "studio", relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [] } as never);
    const c = new Cloud(data, false);
    const alice = person("alice");
    personChainsOf(c).keep(alice.genesis, alice.chain, WS);
    seenDevicesOf(c).remember(WS, "bob", "bob@x.com");
    const lock = c.vaultLock(WS)!;
    assert.equal(lock.genesis, "");
    assert.equal(lock.devices.get(alice.base.hex)?.sub, "alice");
    assert.equal(memberWithEmail(lock, "bob@x.com")?.sub, "bob");
    assert.equal(c.vaultLock(null), lock, "the home workspace's by null, the same object");
    // (the logs and devices written off the thread first: removed while one is written, the directory is not empty)
    await Promise.all([personChainsOf(c).written(), seenDevicesOf(c).written()]);
    c.close();
  } finally {
    rmSync(empty, { recursive: true, force: true });
    rmSync(data, { recursive: true, force: true });
  }
});

function harness(lock: () => ReturnType<typeof personalVaultLock>) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const notified: [string, string][] = [];
  const cards: { text: string; card: unknown }[] = [];
  const hub = {
    store: {
      getSession: (k: string) => (k === "s1" ? { key: "s1", ws: null, workspace: "/tmp", archivedAt: null } : null),
      starter: () => "alice@x.com",
      participants: (k: string) => new Map(k === "s1" ? [["s1", ["alice@x.com"]]] : []),
      agentAuthors: () => [], movedHere: () => false, openerOf: () => null, ledChildren: () => [],
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      withdrawCard: () => true,
      restateCard: () => true,
      insertMessage: (m: { text: string; card: unknown }) => (cards.push({ text: m.text, card: m.card }), [cards.length]),
      pendingCardHeader: () => (cards.length === 0 ? null : [{ ts: String(cards.length) }, cards.at(-1)!.card]),
      subscribe: () => () => {},
    },
    chat: () => ({ post: async () => String(cards.length + 1) }),
    shared: () => {},
    notify: (k: string, text: string) => notified.push([k, text]),
  };
  const dir = mkdtempSync(join(tmpdir(), "vault-personal-"));
  const secrets = new Secrets({ db: withoutUseReader(db), vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => lock(), now: () => 1_000_000 });
  return { db, vaults, plain, secrets, dir };
}

test("a secret to keep for someone whose own lock is not heard here yet: their vault 'off', the request waiting sealed to nothing, sealed to their device as its certificate comes; nothing written to the plain library", async () => {
  const alice = person("alice");
  const s = sources([], { alice: "alice@x.com" });
  const owner = {};
  const h = harness(() => personalVaultLock(owner, WS, s, heldBy(h.vaults)));
  try {
    assert.equal(h.secrets.status("s1"), "off", "secret_list tells the agent their vault is not turned on");
    void h.secrets.save("s1", { name: "GitHub", kind: "token", reason: "ci", value: "ghp_x", cwd: h.dir });
    await tick();
    const pending = () => h.secrets.pending(WS, personalVaultLock(owner, WS, s, heldBy(h.vaults)), { sub: "alice", email: "alice@x.com" });
    let [r] = pending();
    assert.deepEqual([r?.vault, r?.sealed, r?.box !== ""], ["", [], true]);
    assert.equal(h.plain.items(WS, "alice@x.com").length, 0);
    // Their app turns the vault on: its own lock heard here, its certificate published by the device itself.
    s.add(alice);
    const put = vaultRoutes({ vaults: h.vaults, lock: () => personalVaultLock(owner, WS, s, heldBy(h.vaults)), boxed: (l, c) => h.secrets.boxed(l, c) })
      .find((x) => x.method === "PUT" && x.pattern.test("/vault/boxes"))!;
    const viewer = { sub: "alice", workspace: WS, email: "alice@x.com", name: "Alice", role: "member", device: alice.base.hex };
    const answer = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(alice.cert())), viewer, lang: "en" } as never, []);
    assert.equal(answer.status, 200);
    [r] = pending();
    assert.deepEqual(JSON.parse(Buffer.from(openSeal(alice.box.priv, r!.sealed!.find((x) => x.box === alice.box.pub)!.secret, saveContext(WS, r!.id))).toString()), { value: "ghp_x" });
    // Someone else's device publishes nothing for them.
    const bob = person("bob");
    s.add(bob);
    const theirs = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(alice.cert(2000))), viewer: { ...viewer, sub: "bob", device: bob.base.hex }, lang: "en" } as never, []);
    assert.equal(theirs.status, 403);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("a secret to keep turned down from the app of whoever it is for, before any lock of theirs is heard: signed by any key of theirs, decided by their credential; not by anyone else's", async () => {
  const s = sources([], { alice: "alice@x.com", bob: "bob@x.com" });
  const owner = {};
  const lock = () => personalVaultLock(owner, WS, s);
  const h = harness(lock);
  try {
    void h.secrets.save("s1", { name: "Slack", kind: "token", reason: "z", value: "xoxb", cwd: h.dir });
    await tick();
    const [r] = h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" });
    const any = ed();
    const deny = signed({ v: 1 as const, ws: WS, request: r!.id, at: 1000 }, TAG.deny, any);
    const route = requestRoutes({ secrets: h.secrets, plain: h.plain, lock })
      .find((x) => x.method === "POST" && x.pattern.test("/vault/denials"))!;
    const by = (sub: string, email: string) => route.handle({ method: "POST", path: "/vault/denials", query: [], headers: {}, body: Buffer.from(JSON.stringify(deny)), viewer: { sub, email, workspace: WS, device: any.hex }, lang: "en" } as never, []);
    assert.equal((await by("bob", "bob@x.com")).status, 409, "someone else's refusal is not taken");
    assert.equal((await by("alice", "Alice@x.com")).status, 200);
    assert.deepEqual(h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" }), []);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("GET /vault/requests where the lock is its members' own: a lock made again while it waits is read again, nobody refused as not admitted", async () => {
  const s = sources([], { bob: "bob@x.com" });
  const owner = {};
  let ready!: () => void;
  const preparing = new Promise<void>((resolve) => { ready = resolve; });
  let first = true;
  const secrets = { preparePending: () => (first ? ((first = false), preparing) : Promise.resolve()), pending: () => [{ id: "theirs" }] };
  const route = requestRoutes({ secrets: secrets as never, plain: {} as never, lock: () => personalVaultLock(owner, WS, s) })
    .find((x) => x.method === "GET" && x.pattern.test("/vault/requests"))!;
  const answer = route.handle({ viewer: { sub: "bob", email: "bob@x.com", workspace: WS, device: ed().hex } } as never, []);
  s.add(person("alice"));
  ready();
  const a = await answer;
  assert.equal(a.status, 200);
  assert.deepEqual(JSON.parse(String(a.body)).requests, [{ id: "theirs" }]);
});

test("non-security mode personalVaultLock preserves member roles and GET /vault/boxes returns chains and roles", async () => {
  const data = mkdtempSync(join(tmpdir(), "vault-lock-roles-"));
  try {
    writeState(data, { origin: "https://stillfail.test", station: "st", workspace: WS, workspace_name: "W", name: "studio", relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [] } as never);
    const c = new Cloud(data, false);
    const alice = person("alice"), bob = person("bob");
    personChainsOf(c).keep(alice.genesis, alice.chain, WS);
    personChainsOf(c).keep(bob.genesis, bob.chain, WS);
    seenDevicesOf(c).saw(1000, { workspace: WS, sub: "alice", email: "alice@x.com", role: "owner" }, alice.base.hex, alice.base.hex, { kind: "app" });
    seenDevicesOf(c).remember(WS, "bob", "bob@x.com", "admin");
    const lock = c.vaultLock(WS)!;
    assert.equal(lock.members.get("alice")?.role, "owner");
    assert.equal(lock.members.get("bob")?.role, "admin");

    const db = new DatabaseSync(":memory:");
    const vaults = new VaultStore(db);
    vaults.putBox(alice.cert());
    const getBoxes = vaultRoutes({ vaults, lock: () => c.vaultLock(WS), chains: (ws) => c.vaultChains(ws) })
      .find((x) => x.method === "GET" && x.pattern.test("/vault/boxes"))!;
    const ans = await getBoxes.handle({ method: "GET", path: "/vault/boxes", query: [], headers: {}, body: Buffer.alloc(0), viewer: { sub: "alice", workspace: WS, email: "alice@x.com", name: "Alice", role: "owner", device: alice.base.hex }, lang: "en" } as never, []);
    assert.equal(ans.status, 200);
    const parsed = JSON.parse(String(ans.body));
    assert.equal(parsed.boxes.length, 1);
    assert.deepEqual(parsed.roles, { alice: "owner", bob: "admin" });
    assert.deepEqual(parsed.chains.alice, alice.chain);
    assert.deepEqual(parsed.chains.bob, bob.chain);
    assert.deepEqual(personalVaultChains(WS, { chains: personChainsOf(c), members: seenDevicesOf(c) }).alice, alice.chain);

    // Role downgrade via mesh hello (`saw`) overrides stale `remember` role in `#viewers`.
    seenDevicesOf(c).saw(2000, { workspace: WS, sub: "bob", email: "bob@x.com", role: "member" }, bob.base.hex, bob.base.hex, { kind: "app" });
    assert.equal(seenDevicesOf(c).roles(WS).get("bob"), "member");
    assert.equal(c.vaultLock(WS)!.members.get("bob")?.role, "member");
    await Promise.all([personChainsOf(c).written(), seenDevicesOf(c).written()]);
    c.close();
  } finally {
    rmSync(data, { recursive: true, force: true });
  }
});

test("workspace vault agent tools: secret_use assigns to chat starter member, secret_list reports scope/vaultName, and secret_save defaults to personal vault", async () => {
  const alice = person("alice"), bob = person("bob");
  const roles = new Map([["alice", "owner"], ["bob", "member"]]);
  const s = {
    ...sources([alice, bob], { alice: "alice@x.com", bob: "bob@x.com" }),
  };
  (s.members as any).roles = () => roles;
  const owner = {};
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const plain = new PlainStore(db);
  const cards: { text: string; card: any }[] = [];
  const notified: [string, string][] = [];
  const hub = {
    store: {
      getSession: (k: string) => (k === "s-bob" ? { key: "s-bob", ws: null, workspace: "/tmp", archivedAt: null } : null),
      starter: () => "bob@x.com",
      participants: (k: string) => new Map(k === "s-bob" ? [["s-bob", ["bob@x.com"]]] : []),
      agentAuthors: () => [], movedHere: () => false, openerOf: () => null, ledChildren: () => [],
      latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
      withdrawCard: () => true,
      restateCard: () => true,
      insertMessage: (m: { text: string; card: unknown }) => (cards.push({ text: m.text, card: m.card }), [cards.length]),
      pendingCardHeader: () => (cards.length === 0 ? null : [{ ts: String(cards.length) }, cards.at(-1)!.card]),
      subscribe: () => () => {},
    },
    chat: () => ({ post: async () => String(cards.length + 1) }),
    shared: () => {},
    notify: (k: string, text: string) => notified.push([k, text]),
  };
  const dir = mkdtempSync(join(tmpdir(), "vault-ws-tools-"));
  const getLock = () => personalVaultLock(owner, WS, s, heldBy(vaults));
  const secrets = new Secrets({ db: withoutUseReader(db), vaults, plain, home: () => WS, hub: hub as never, data: dir, lock: () => getLock(), now: () => 1_000_000 });
  const tools = vaultTools(secrets, () => dir);
  const callTool = (name: string, args: Record<string, unknown>) => tools.find((t) => t.name === name)!.run("s-bob", args);
  try {
    vaults.putBox(alice.cert());
    vaults.putBox(bob.cert());

    // secret_save schema must not expose a scope parameter (agents never pre-bind workspace vault).
    const saveSchema = tools.find((t) => t.name === "secret_save")!.inputSchema as { properties: Record<string, unknown> };
    assert.equal("scope" in saveSchema.properties, false);

    // Create a workspace vault owned by Alice with members [Alice, Bob], plus Bob's personal vault.
    const wsVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZW";
    const pVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZP";
    const wsVault: Vault = signed(
      {
        v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "alice", name: "Team Vault", scope: "workspace" as const,
        members: ["alice", "bob"], epoch: 0,
        keys: [
          { cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
          { cert: bob.cert(), wrapped: seal(bob.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
        ],
        at: 1000,
      },
      TAG.vault, alice.signer,
    );
    const pVault: Vault = signed(
      {
        v: 1 as const, ws: WS, id: pVaultId, seq: 0, owner: "bob", name: "Bob Personal",
        members: ["bob"], epoch: 0,
        keys: [{ cert: bob.cert(), wrapped: seal(bob.box.pub, fill(2), keyContext(WS, pVaultId, 0)) }],
        at: 1000,
      },
      TAG.vault, bob.signer,
    );
    vaults.putVault(wsVault);
    vaults.putVault(pVault);

    const wsItemId = "i_01HZZZZZZZZZZZZZZZZZZZZZZW";
    const pItemId = "i_01HZZZZZZZZZZZZZZZZZZZZZZP";
    const wsItem: Item = signed(
      { v: 1 as const, ws: WS, vault: wsVaultId, id: wsItemId, version: 0, epoch: 0, ct: "A".repeat(48), listing: { name: "Team API Key", kind: "token" as const, modes: ["env" as const], hosts: [] }, at: 1000 },
      TAG.item, alice.signer,
    );
    const pItem: Item = signed(
      { v: 1 as const, ws: WS, vault: pVaultId, id: pItemId, version: 0, epoch: 0, ct: "B".repeat(48), listing: { name: "My Key", kind: "token" as const, modes: ["env" as const], hosts: [] }, at: 1000 },
      TAG.item, bob.signer,
    );
    vaults.putItem(wsItem);
    vaults.putItem(pItem);

    // 1. secret_list reports scope and vaultName.
    const listed = JSON.parse(await callTool("secret_list", {}));
    const teamRow = listed.secrets.find((x: any) => x.item === wsItemId);
    const personalRow = listed.secrets.find((x: any) => x.item === pItemId);
    assert.equal(teamRow.scope, "workspace");
    assert.equal(teamRow.vaultName, "Team Vault");
    assert.equal(personalRow.scope, "personal");
    assert.equal(personalRow.vaultName, "Bob Personal");

    // 2. secret_use from Bob's chat for Alice's workspace vault secret assigns the card to Bob (not Alice), and Bob can approve.
    await callTool("secret_use", { item: "Team API Key", reason: "deploy" });
    assert.equal(cards.at(-1)!.card.assignee, "bob@x.com");
    const [useReq] = secrets.pending(WS, getLock(), { sub: "bob", email: "bob@x.com" });
    assert.equal(useReq?.vault, wsVaultId);
    const grant: Grant = signed(
      {
        v: 1 as const, ws: WS, request: useReq!.id, vault: wsVaultId, item: wsItemId, mode: "env" as const, hosts: [], scope: "once" as const, exp: 2000,
        secret: seal(useReq!.box, Buffer.from(JSON.stringify({ kind: "token", name: "Team API Key", fields: { value: "sec_123" } })), grantContext(WS, useReq!.id)),
        at: 1000,
      },
      TAG.grant, bob.signer,
    );
    assert.equal(secrets.grant(getLock(), "bob", grant), null);

    // 3. secret_save always defaults to Bob's personal vault (never pre-binds workspace vault, even if extra scope arg is passed).
    await callTool("secret_save", { name: "Shared Token", about: "CI token", kind: "token", reason: "shared", value: "tok_shared", scope: "workspace" });
    const [saveReq] = secrets.pending(WS, getLock(), { sub: "bob", email: "bob@x.com" });
    assert.equal(saveReq?.vault, pVaultId);
    assert.equal(saveReq?.save?.shared, undefined);
    assert.equal(saveReq?.save?.vaultName, undefined);
    assert.equal(cards.at(-1)!.card.vault.save.shared, undefined);
    assert.equal(cards.at(-1)!.card.vault.save.vaultName, undefined);
    // Sealed to Bob's own device (so Bob can approve and save to personal or manually pick workspace vault).
    assert.deepEqual(
      JSON.parse(Buffer.from(openSeal(bob.box.priv, saveReq!.sealed!.find((x) => x.box === bob.box.pub)!.secret, saveContext(WS, saveReq!.id))).toString()),
      { value: "tok_shared" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-security mode PUT /vault/vaults: owner/admin creates & copies workspace vault with unseen members; non-admin & security mode stay rejected", async () => {
  const alice = person("alice");
  const bob = person("bob");
  const dave = person("dave");
  const roles = new Map([["alice", "owner"], ["bob", "admin"], ["dave", "member"]]);
  const s = { ...sources([alice, bob, dave], { alice: "alice@x.com", bob: "bob@x.com", dave: "dave@x.com" }) };
  (s.members as any).roles = () => roles;

  const owner = {};
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const getLock = () => personalVaultLock(owner, WS, s, heldBy(vaults));
  const routeList = vaultRoutes({ vaults, lock: () => getLock() });
  const putVault = routeList.find((x) => x.method === "PUT" && x.pattern.test("/vault/vaults"))!;
  const getVaults = routeList.find((x) => x.method === "GET" && x.pattern.test("/vault/vaults"))!;
  const viewerOf = (sub: string, role: string, dev: string) => ({ sub, workspace: WS, email: `${sub}@x.com`, name: sub, role, device: dev });

  const lockBefore = getLock();
  assert.equal(lockBefore.members.has("carol"), false, "carol has never connected to this station");

  const wsVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZC";
  // 1. Ordinary member (dave) cannot create a workspace vault with unseen members.
  const forgedByMember: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "dave", name: "Forged", scope: "workspace" as const,
      members: ["dave", "carol"], epoch: 0,
      keys: [{ cert: dave.cert(), wrapped: seal(dave.box.pub, fill(9), keyContext(WS, wsVaultId, 0)) }],
      at: 1000,
    },
    TAG.vault, dave.signer,
  );
  const memberRes = await putVault.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(forgedByMember)), viewer: viewerOf("dave", "member", dave.base.hex), lang: "en",
  } as never, []);
  assert.equal(memberRes.status, 400);
  assert.equal(JSON.parse(String(memberRes.body)).code, "vault_invalid");

  // 2. Owner (alice) creates workspace vault including unseen member "carol".
  const wsVault0: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "alice", name: "Team Vault", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [
        { cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
        { cert: bob.cert(), wrapped: seal(bob.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
      ],
      at: 1000,
    },
    TAG.vault, alice.signer,
  );
  const createRes = await putVault.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(wsVault0)), viewer: viewerOf("alice", "owner", alice.base.hex), lang: "en",
  } as never, []);
  assert.equal(createRes.status, 200);
  // Original lock object was not mutated.
  assert.equal(lockBefore.members.has("carol"), false);
  // After write, vaults.version() incremented and personalVaultLock refreshes with carol as member while preserving roles.
  const lockAfter = getLock();
  assert.notEqual(lockAfter, lockBefore);
  assert.equal(lockAfter.members.get("carol")?.role, "member");
  assert.equal(lockAfter.members.get("alice")?.role, "owner");
  assert.equal(lockAfter.members.get("bob")?.role, "admin");
  // Carol sees the workspace vault via GET /vault/vaults.
  const carolGet = await getVaults.handle({
    method: "GET", path: "/vault/vaults", query: [], headers: {}, body: Buffer.alloc(0),
    viewer: viewerOf("carol", "member", ed().hex), lang: "en",
  } as never, []);
  assert.equal(carolGet.status, 200);
  assert.deepEqual(JSON.parse(String(carolGet.body)).vaults.map((v: Vault) => v.id), [wsVaultId]);

  // 3. Cross-station ?copy=1 onto a second station that has never seen carol (nor alice) succeeds when signed by admin bob.
  const s2 = { ...sources([bob], { bob: "bob@x.com" }) };
  (s2.members as any).roles = () => new Map([["bob", "admin"]]);
  const owner2 = {};
  const db2 = new DatabaseSync(":memory:");
  const vaults2 = new VaultStore(db2);
  const getLock2 = () => personalVaultLock(owner2, WS, s2, heldBy(vaults2));
  const putVault2 = vaultRoutes({ vaults: vaults2, lock: () => getLock2() }).find((x) => x.method === "PUT" && x.pattern.test("/vault/vaults"))!;
  const wsVault1: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 1, owner: "alice", name: "Team Vault", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [{ cert: bob.cert(), wrapped: seal(bob.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) }],
      at: 1005,
    },
    TAG.vault, bob.signer,
  );
  const copyRes = await putVault2.handle({
    method: "PUT", path: "/vault/vaults", query: [["copy", "1"]], headers: {},
    body: Buffer.from(JSON.stringify(wsVault1)), viewer: viewerOf("bob", "admin", bob.base.hex), lang: "en",
  } as never, []);
  assert.equal(copyRes.status, 200);
  assert.equal(getLock2().members.get("carol")?.role, "member");
  assert.equal(getLock2().members.get("bob")?.role, "admin");

  // 4. Keys sealed to an unauthenticated device (carol's unknown device) are still rejected.
  const carol = person("carol");
  const badKeyVault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 1, owner: "alice", name: "Team Vault", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [
        { cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
        { cert: carol.cert(), wrapped: seal(carol.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) },
      ],
      at: 1006,
    },
    TAG.vault, alice.signer,
  );
  const badKeyRes = await putVault.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(badKeyVault)), viewer: viewerOf("alice", "owner", alice.base.hex), lang: "en",
  } as never, []);
  assert.equal(badKeyRes.status, 400);
  assert.equal(JSON.parse(String(badKeyRes.body)).code, "vault_invalid");

  // 5. Security mode (l.genesis !== ""): unseen member is STILL strictly rejected with "member carol is not in the lock".
  const gEntry: Omit<Entry, "sig"> = {
    v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis",
    body: {
      ws: WS, owner: "alice", origins: ["https://app.still.fail"], rp_id: "still.fail", cloud_keys: { keys: [] },
      members: [{ sub: "alice", email: "alice@x.com", role: "owner" }],
      devices: [{ id: alice.base.hex, sub: "alice", kind: "app", label: "alice", sign_key: alice.signer.id }],
      passkeys: [], stations: [], gateways: [],
    },
  };
  const safeGenesis: Entry = { ...gEntry, sig: { key: alice.signer.id, alg: "Ed25519", sig: alice.signer.sign(lockBytes(entryHash(gEntry as Entry))) } };
  const safeLock = makeGenesis(safeGenesis);
  assert.notEqual(safeLock.genesis, "");
  const safeDb = new DatabaseSync(":memory:");
  const safeVaults = new VaultStore(safeDb);
  const safePut = vaultRoutes({ vaults: safeVaults, lock: () => safeLock }).find((x) => x.method === "PUT" && x.pattern.test("/vault/vaults"))!;
  const safeWsVault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "alice", name: "Safe Team", scope: "workspace" as const,
      members: ["alice", "carol"], epoch: 0,
      keys: [{ cert: alice.cert(), wrapped: seal(alice.box.pub, fill(1), keyContext(WS, wsVaultId, 0)) }],
      at: 1000,
    },
    TAG.vault, alice.signer,
  );
  const safeRes = await safePut.handle({
    method: "PUT", path: "/vault/vaults", query: [], headers: {},
    body: Buffer.from(JSON.stringify(safeWsVault)), viewer: viewerOf("alice", "owner", alice.base.hex), lang: "en",
  } as never, []);
  assert.equal(safeRes.status, 400);
  assert.match(JSON.parse(String(safeRes.body)).error, /member carol is not in the lock/);
  // (its code right after its words, the legacy code after it; the words as before)
  const refused = JSON.parse(String(safeRes.body)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(refused), ["error", "errorCode", "code"]);
  assert.deepEqual(refused.errorCode, { key: "station.refused.vault.memberNotInLock" });
});

test("FB-85: non-security mode personalVaultLock scopes chains to the workspace so another workspace's account on the same device cannot overwrite the signer", async () => {
  const WS_B = "01HYYYYYYYYYYYYYYYYYYYYYYY";
  const data = mkdtempSync(join(tmpdir(), "vault-lock-fb85-"));
  const hDir = mkdtempSync(join(tmpdir(), "vault-fb85-run-"));
  try {
    writeState(data, {
      origin: "https://stillfail.test", station: "st", workspace: WS, workspace_name: "W-A", name: "studio",
      relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [],
      joined: [{ workspace: WS_B, workspace_name: "W-B", name: "studio", peers: [], revocations: [] }],
    } as never);
    const c = new Cloud(data, false);
    // Two accounts signed in on the same desktop app: identical device base id and signing key.
    const sharedBase = ed();
    const sharedSigner = ed();
    const makeOnShared = (sub: string, at: number) => {
      const logKey = ed();
      const box = newBoxPair();
      const e = { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis", body: { sub, device: { key: logKey.id, id: sharedBase.hex, label: "MacBook Pro", sign_key: sharedSigner.id } } } as Omit<Entry, "sig">;
      const chain = [{ ...e, sig: { key: logKey.id, alg: "Ed25519" as const, sig: logKey.sign(lockBytes(entryHash(e as Entry))) } } as Entry];
      return { sub, log: logKey, base: sharedBase, signer: sharedSigner, box, chain, genesis: entryHash(chain[0]!), cert: (ws: string, boxAt = at): BoxCert => signed({ v: 1 as const, ws, device: sharedBase.hex, box: box.pub, at: boxAt }, TAG.box, sharedSigner) };
    };
    const accountA = makeOnShared("account-a", 1000);
    const accountB = makeOnShared("account-b", 2000);
    // Account A heard in WS, Account B written later in WS_B.
    personChainsOf(c).keep(accountA.genesis, accountA.chain, WS);
    personChainsOf(c).keep(accountB.genesis, accountB.chain, WS_B);
    seenDevicesOf(c).saw(1000, { workspace: WS, sub: "account-a", email: "a@x.com", role: "owner" }, sharedBase.hex, sharedBase.hex, { kind: "app" });
    seenDevicesOf(c).saw(2000, { workspace: WS_B, sub: "account-b", email: "b@x.com", role: "owner" }, sharedBase.hex, sharedBase.hex, { kind: "app" });

    const lockA = c.vaultLock(WS)!;
    assert.equal(lockA.devices.get(sharedBase.hex)?.sub, "account-a", "WS must keep account-a as the shared device owner");
    assert.equal(lockA.members.has("account-b"), false, "WS lock must not include WS_B member account-b");
    assert.equal(lockA.persons.has("account-b"), false);
    assert.deepEqual(Object.keys(c.vaultChains(WS)), ["account-a"], "GET /vault/boxes chains in WS must not leak WS_B");

    const lockB = c.vaultLock(WS_B)!;
    assert.equal(lockB.devices.get(sharedBase.hex)?.sub, "account-b", "WS_B must keep account-b as the shared device owner");
    assert.equal(lockB.members.has("account-a"), false, "WS_B lock must not include WS member account-a");
    assert.deepEqual(Object.keys(c.vaultChains(WS_B)), ["account-b"]);

    // End-to-end grant approval in WS signed by the shared desktop key succeeds (previously failed with
    // "a grant is signed by a vault member's device in the lock").
    const db = new DatabaseSync(":memory:");
    const vaults = new VaultStore(db);
    const plain = new PlainStore(db);
    const hub = {
      store: {
        getSession: (k: string) => (k === "s-a" ? { key: "s-a", ws: null, workspace: hDir, archivedAt: null } : null),
        starter: () => "a@x.com",
        participants: (k: string) => new Map(k === "s-a" ? [["s-a", ["a@x.com"]]] : []),
        agentAuthors: () => [], movedHere: () => false, openerOf: () => null, ledChildren: () => [],
        latestThread: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
        sessionThreadById: () => ({ connect: "c", thread: { id: 1, channel: "CHAT", threadTs: "1.0", surface: STILLFAIL_SURFACE } }),
        withdrawCard: () => true,
        restateCard: () => true,
        insertMessage: () => [1],
        pendingCardHeader: () => null,
        subscribe: () => () => {},
      },
      chat: () => ({ post: async () => "1" }),
      shared: () => {},
      notify: () => {},
    };
    const getLock = (ws: string) => c.vaultLock(ws, heldBy(vaults))!;
    const secrets = new Secrets({ db: withoutUseReader(db), vaults, plain, home: () => WS, hub: hub as never, data: hDir, lock: (ws) => getLock(ws ?? WS), now: () => 1_000_000 });
    const itemId = "i_01HZZZZZZZZZZZZZZZZZZZZZAA";
    const vaultA: Vault = signed(
      { v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "account-a", name: "Personal", members: ["account-a"], epoch: 0, keys: [{ cert: accountA.cert(WS), wrapped: seal(accountA.box.pub, fill(3), keyContext(WS, VAULT, 0)) }], at: 1000 },
      TAG.vault, sharedSigner,
    );
    const itemA: Item = signed(
      { v: 1 as const, ws: WS, vault: VAULT, id: itemId, version: 0, epoch: 0, ct: "A".repeat(48), listing: { name: "Router Password", kind: "login" as const, modes: ["env" as const], hosts: [] }, at: 1000 },
      TAG.item, sharedSigner,
    );
    vaults.putBox(accountA.cert(WS));
    vaults.putVault(vaultA);
    vaults.putItem(itemA);

    await secrets.ask("s-a", { item: itemId, reason: "check qos", command: "python3 check.py" });
    const [req] = secrets.pending(WS, getLock(WS), { sub: "account-a", email: "a@x.com" });
    assert.ok(req !== undefined && req.box !== "");
    const grant: Grant = signed(
      { v: 1 as const, ws: WS, request: req.id, vault: VAULT, item: itemId, mode: "env" as const, hosts: [], scope: "hour" as const, timeout: { kind: "idle" as const, seconds: 3600 }, exp: 1000 + 3600, secret: seal(req.box, Buffer.from(JSON.stringify({ kind: "login", name: "Router Password", fields: { password: "pw" } })), grantContext(WS, req.id)), at: 1000 },
      TAG.grant, sharedSigner,
    );
    const postGrant = requestRoutes({ secrets, plain, lock: (ws) => getLock(ws) }).find((x) => x.method === "POST" && x.pattern.test("/vault/grants"))!;
    const ans = await postGrant.handle({ method: "POST", path: "/vault/grants", query: [], headers: {}, body: Buffer.from(JSON.stringify(grant)), viewer: { sub: "account-a", email: "a@x.com", workspace: WS, device: sharedBase.hex }, lang: "en" } as never, []);
    assert.equal(ans.status, 200, `expected grant approval in WS to succeed, got ${ans.status}: ${ans.body}`);
    await secrets.close();

    // Cache invalidation: a chain first heard only in WS_B becomes visible in WS once newly heard in WS.
    const carol = person("carol", 3000);
    personChainsOf(c).keep(carol.genesis, carol.chain, WS_B);
    const beforeHeard = c.vaultLock(WS)!;
    assert.equal(beforeHeard.persons.has("carol"), false);
    const verBefore = personChainsOf(c).version();
    personChainsOf(c).keep(carol.genesis, carol.chain, WS);
    assert.ok(personChainsOf(c).version() > verBefore, "hearing an existing chain in a new workspace must bump version");
    const afterHeard = c.vaultLock(WS)!;
    assert.notEqual(afterHeard, beforeHeard);
    assert.equal(afterHeard.devices.get(carol.base.hex)?.sub, "carol");

    // Same member in both workspaces: a member known in WS via seenDevices still gets their chain even if heard only in WS_B.
    const dave = person("dave", 4000);
    personChainsOf(c).keep(dave.genesis, dave.chain, WS_B);
    assert.equal(c.vaultLock(WS)!.persons.has("dave"), false);
    seenDevicesOf(c).remember(WS, "dave", "dave@x.com", "member");
    assert.equal(c.vaultLock(WS)!.devices.get(dave.base.hex)?.sub, "dave");

    await Promise.all([personChainsOf(c).written(), seenDevicesOf(c).written()]);
    c.close();
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(hDir, { recursive: true, force: true });
  }
});

test("personalVaultLock preserves sign_key across duplicate device ids of the same person and does not bleed signKeys across different accounts", () => {
  // Same person with two entries sharing one base device id: first sets sign_key, second omits sign_key.
  const base = ed();
  const log1 = ed(), log2 = ed(), signer1 = ed();
  const e0 = { v: 1, ws: "person:alice", seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub: "alice", device: { key: log1.id, id: base.hex, label: "Mac", sign_key: signer1.id } } } as Omit<Entry, "sig">;
  const s0 = { ...e0, sig: { key: log1.id, alg: "Ed25519" as const, sig: log1.sign(lockBytes(entryHash(e0 as Entry))) } } as Entry;
  const e1 = { v: 1, ws: "person:alice", seq: 1, prev: entryHash(s0), at: 1001, kind: "device", body: { key: log2.id, id: base.hex, label: "Mac" } } as Omit<Entry, "sig">;
  const s1 = { ...e1, sig: { key: log1.id, alg: "Ed25519" as const, sig: log1.sign(lockBytes(entryHash(e1 as Entry))) } } as Entry;
  const aliceDup = { genesis: entryHash(s0), chain: [s0, s1] };

  const sSame = {
    chains: { version: () => 0, every: () => [[aliceDup.genesis, aliceDup.chain]] as [string, unknown[]][] },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"]]) },
  };
  const lockSame = personalVaultLock({}, WS, sSame);
  assert.equal(lockSame.devices.get(base.hex)?.sign_key, signer1.id);
  assert.deepEqual(lockSame.signKeys.get(base.hex), [signer1.id]);

  // Two distinct members in the same workspace sharing one base device id: signKeys must not mix accounts.
  const signer2 = ed(), logB = ed();
  const b0 = { v: 1, ws: "person:bob", seq: 0, prev: null, at: 1002, kind: "genesis", body: { sub: "bob", device: { key: logB.id, id: base.hex, label: "Mac", sign_key: signer2.id } } } as Omit<Entry, "sig">;
  const sb0 = { ...b0, sig: { key: logB.id, alg: "Ed25519" as const, sig: logB.sign(lockBytes(entryHash(b0 as Entry))) } } as Entry;
  const sTwo = {
    chains: { version: () => 0, every: () => [[aliceDup.genesis, aliceDup.chain], [entryHash(sb0), [sb0]]] as [string, unknown[]][] },
    members: { version: () => 0, members: () => new Map([["alice", "alice@x.com"], ["bob", "bob@x.com"]]) },
  };
  const lockTwo = personalVaultLock({}, WS, sTwo);
  const entries = deviceEntriesFor(lockTwo, base.hex);
  assert.equal(entries.length, 2, "both alice and bob must be retained without overwriting each other");
  assert.deepEqual(entries.find((e) => e.device.sub === "alice")?.signKeys, [signer1.id]);
  assert.deepEqual(entries.find((e) => e.device.sub === "bob")?.signKeys, [signer2.id]);
});

test("non-security mode allows an owner/member's untrusted app device to deny pending save and use requests even after their personal lock exists elsewhere, while keeping security mode strict", async () => {
  const aliceOffice = person("alice");
  const bob = person("bob");
  const s = sources([aliceOffice, bob], { alice: "alice@x.com", bob: "bob@x.com" });
  const owner = {};
  const lock = () => personalVaultLock(owner, WS, s, heldBy(h.vaults));
  const h = harness(lock);
  try {
    // Alice already has her personal lock + personal vault on her office computer.
    const vid = "v_01ARZ3NDEKTSV4RRFFQ69G5V99";
    const key = fill(7);
    const v: Vault = signed(
      {
        v: 1 as const, ws: WS, id: vid, seq: 0, owner: "alice", name: "Personal",
        members: ["alice"], epoch: 0,
        keys: [{ cert: aliceOffice.cert(), wrapped: seal(aliceOffice.box.pub, key, keyContext(WS, vid, 0)) }],
        at: 1000,
      },
      TAG.vault, aliceOffice.signer,
    );
    h.vaults.putBox(aliceOffice.cert());
    h.vaults.putVault(v);
    const item = signed(
      {
        v: 1 as const, ws: WS, vault: vid, id: "i_01ARZ3NDEKTSV4RRFFQ69G5I99", version: 0, epoch: 0,
        ct: "deadbeef", listing: { name: "API Token", kind: "token" as const, modes: ["env" as const], hosts: [] }, at: 1000,
      },
      TAG.item, aliceOffice.signer,
    );
    h.vaults.putItem(item);

    // 1. Agent posts a secret_save request while Alice is on an unenrolled home device (`homeKey` not in lock).
    void h.secrets.save("s1", { name: "Home Token", kind: "token", reason: "need", cwd: h.dir });
    await tick();
    const [saveReq] = h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" });
    assert.ok(saveReq);
    const homeKey = ed();
    const route = requestRoutes({ secrets: h.secrets, plain: h.plain, lock })
      .find((x) => x.method === "POST" && x.pattern.test("/vault/denials"))!;
    const sendDeny = (denyBody: Deny, sub: string, email: string) =>
      route.handle({
        method: "POST", path: "/vault/denials", query: [], headers: {},
        body: Buffer.from(JSON.stringify(denyBody)),
        viewer: { sub, email, workspace: WS, device: homeKey.hex }, lang: "en",
      } as never, []);

    const homeSaveDeny = signed({ v: 1 as const, ws: WS, request: saveReq.id, at: 1001 }, TAG.deny, homeKey);
    const bobSignedSaveDeny = signed({ v: 1 as const, ws: WS, request: saveReq.id, at: 1001 }, TAG.deny, bob.signer);
    // Another member cannot deny Alice's save request.
    assert.equal((await sendDeny(homeSaveDeny, "bob", "bob@x.com")).status, 409);
    // Alice cannot submit a denial signed by Bob's lock key.
    assert.equal((await sendDeny(bobSignedSaveDeny, "alice", "alice@x.com")).status, 409);
    // Alice's unenrolled home app device CAN deny her save request.
    assert.equal((await sendDeny(homeSaveDeny, "alice", "alice@x.com")).status, 200);
    assert.deepEqual(h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" }), []);

    // 2. Agent posts a secret_use request for Alice's personal vault; Alice's unenrolled home device can deny it too.
    void h.secrets.ask("s1", { item: item.id, mode: "env", reason: "use" });
    await tick();
    const [useReq] = h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" });
    assert.ok(useReq);
    const homeUseDeny = signed({ v: 1 as const, ws: WS, request: useReq.id, at: 1002 }, TAG.deny, homeKey);
    const bobSignedUseDeny = signed({ v: 1 as const, ws: WS, request: useReq.id, at: 1002 }, TAG.deny, bob.signer);
    // Non-member Bob cannot deny; Alice with Bob's non-member lock key cannot deny.
    assert.equal((await sendDeny(homeUseDeny, "bob", "bob@x.com")).status, 409);
    assert.equal((await sendDeny(bobSignedUseDeny, "alice", "alice@x.com")).status, 409);
    // Alice's unenrolled home device succeeds.
    assert.equal((await sendDeny(homeUseDeny, "alice", "alice@x.com")).status, 200);
    assert.deepEqual(h.secrets.pending(WS, lock(), { sub: "alice", email: "alice@x.com" }), []);

    // 2b. An ownerless ownerOnly request (e.g., browse with empty owner) cannot be denied even if viewer email is empty.
    const ownerlessId = "r_01ARZ3NDEKTSV4RRFFQ69G5OL";
    const ownerlessBody = JSON.stringify({
      v: 1, ws: WS, id: ownerlessId, session: "s1", vault: "", item: "",
      mode: "env", hosts: [], reason: "list", box: "", at: 1002, status: "pending",
      owner: "", browse: {},
    });
    h.db.prepare("INSERT INTO vault_requests (ws, id, session, status, body, thread, card_ts) VALUES (?, ?, ?, ?, ?, NULL, NULL)")
      .run(WS, ownerlessId, "s1", "pending", ownerlessBody);
    const ownerlessDeny = signed({ v: 1 as const, ws: WS, request: ownerlessId, at: 1002 }, TAG.deny, homeKey);
    assert.equal((await sendDeny(ownerlessDeny, "alice", "")).status, 409);
    assert.equal((await sendDeny(ownerlessDeny, "alice", "alice@x.com")).status, 409);
    assert.match(h.secrets.deny(lock(), "alice", ownerlessDeny, "")!, /only the person it is kept for decides it/);
    h.db.prepare("DELETE FROM vault_requests WHERE ws = ? AND id = ?").run(WS, ownerlessId);

    // 3. In security mode (genesis !== ""), an unenrolled device is STILL strictly rejected for both save and use.
    const gEntry: Omit<Entry, "sig"> = {
      v: 1, ws: WS, seq: 0, prev: null, at: 1000, kind: "genesis",
      body: {
        ws: WS, owner: "alice", origins: ["https://app.still.fail"], rp_id: "still.fail", cloud_keys: { keys: [] },
        members: [{ sub: "alice", email: "alice@x.com", role: "owner" }],
        devices: [{ id: aliceOffice.base.hex, sub: "alice", kind: "app", label: "office", sign_key: aliceOffice.signer.id }],
        passkeys: [], stations: [], gateways: [],
      },
    };
    const safeLock = makeGenesis({ ...gEntry, sig: { key: aliceOffice.signer.id, alg: "Ed25519", sig: aliceOffice.signer.sign(lockBytes(entryHash(gEntry as Entry))) } });
    assert.notEqual(safeLock.genesis, "");
    void h.secrets.save("s1", { name: "Safe Token", kind: "token", reason: "need", cwd: h.dir });
    await tick();
    const [safeSaveReq] = h.secrets.pending(WS, safeLock, { sub: "alice", email: "alice@x.com" });
    assert.ok(safeSaveReq);
    const safeHomeDeny = signed({ v: 1 as const, ws: WS, request: safeSaveReq.id, at: 1003 }, TAG.deny, homeKey);
    assert.match(h.secrets.deny(safeLock, "alice", safeHomeDeny, "alice@x.com")!, /one of their devices in the lock/);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("cross-member device id and sign_key spoofing on person:bob never DoS Alice in non-safe mode (both orders) or moved state4", async () => {
  const alice = person("alice", 1000);
  // Malicious Bob copies Alice's public mesh device id onto his genesis AND copies Alice's public sign_key onto another device of his.
  const bobLog1 = ed(), bobLog2 = ed(), bobBase2 = ed(), bobSigner = ed();
  const b0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:bob", seq: 0, prev: null, at: 1001, kind: "genesis",
    body: { sub: "bob", device: { key: bobLog1.id, id: alice.base.hex, label: "spoof-id", sign_key: bobSigner.id } },
  };
  const b0Signed = { ...b0, sig: { key: bobLog1.id, alg: "Ed25519" as const, sig: bobLog1.sign(lockBytes(entryHash(b0 as Entry))) } } as Entry;
  const b1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:bob", seq: 1, prev: entryHash(b0Signed), at: 1002, kind: "device",
    body: { key: bobLog2.id, id: bobBase2.hex, label: "spoof-sign-key", sign_key: alice.signer.id },
  };
  const b1Signed = { ...b1, sig: { key: bobLog1.id, alg: "Ed25519" as const, sig: bobLog1.sign(lockBytes(entryHash(b1 as Entry))) } } as Entry;
  const bobSpoof: Person = {
    sub: "bob", log: bobLog1, base: bobBase2, signer: bobSigner, box: newBoxPair(),
    chain: [b0Signed, b1Signed], genesis: entryHash(b0Signed),
    cert: (boxAt = 1000): BoxCert => signed({ v: 1 as const, ws: WS, device: alice.base.hex, box: newBoxPair().pub, at: boxAt }, TAG.box, bobSigner),
  };

  for (const order of [[alice, bobSpoof], [bobSpoof, alice]]) {
    const s = sources(order, { alice: "alice@x.com", bob: "bob@x.com" });
    const owner = {};
    const db = new DatabaseSync(":memory:");
    const vaults = new VaultStore(db);
    const getLock = () => personalVaultLock(owner, WS, s, heldBy(vaults));
    const lock = getLock();

    // 1. Alice is still admitted on her device id; Bob cannot admit as Alice's endpoint without Alice's mesh key,
    //    and Bob's spoofed entry on person:bob never kicks Alice out.
    const admittedAlice = admit(lock, { sub: "alice", endpoint: alice.base.hex }, 2000);
    assert.equal(admittedAlice.device.sub, "alice");
    assert.equal(admittedAlice.device.id, alice.base.hex);
    assert.equal(admittedAlice.device.sign_key, alice.signer.id);

    // 2. Alice publishes her BoxCert via PUT /vault/boxes and reads it back via GET /vault/boxes.
    const routes = vaultRoutes({ vaults, lock: () => getLock() });
    const putBox = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const getBoxes = routes.find((r) => r.method === "GET" && r.pattern.test("/vault/boxes"))!;
    const putVault = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/vaults"))!;
    const putItem = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/items"))!;
    const putAsk = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/asks"))!;
    const getAsks = routes.find((r) => r.method === "GET" && r.pattern.test("/vault/asks"))!;

    const aliceCert = alice.cert(1010);
    const aliceViewer = { sub: "alice", email: "alice@x.com", workspace: WS, device: alice.base.hex, role: "owner" };
    const bobViewer = { sub: "bob", email: "bob@x.com", workspace: WS, device: bobBase2.hex, role: "member" };
    assert.equal((await putBox.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(aliceCert)), viewer: aliceViewer, lang: "en" } as never, [])).status, 200);
    // Bob cannot overwrite Alice's box cert using bobBase2 as his mesh identity.
    assert.equal((await putBox.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(bobSpoof.cert(9999))), viewer: bobViewer, lang: "en" } as never, [])).status, 403);
    const boxesAns = await getBoxes.handle({ method: "GET", path: "/vault/boxes", query: [], headers: {}, body: Buffer.alloc(0), viewer: aliceViewer, lang: "en" } as never, []);
    assert.equal(boxesAns.status, 200);
    assert.equal(JSON.parse(String(boxesAns.body)).boxes.length, 1);

    // 3. Alice creates her personal vault and writes an item despite Bob claiming both alice.base.hex AND alice.signer.id.
    const dek = fill(7);
    const v0: Vault = signed({
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
      keys: [{ cert: aliceCert, wrapped: seal(alice.box.pub, dek, keyContext(WS, VAULT, 0)) }], at: 1020,
    }, TAG.vault, alice.signer);
    assert.equal((await putVault.handle({ method: "PUT", path: "/vault/vaults", query: [], headers: {}, body: Buffer.from(JSON.stringify(v0)), viewer: aliceViewer, lang: "en" } as never, [])).status, 200);

    const i0: Item = signed({
      v: 1 as const, ws: WS, vault: VAULT, id: "i_01HZZZZZZZZZZZZZZZZZZZZZZZ", version: 0, epoch: 0,
      ct: "B".repeat(48), listing: { name: "API", kind: "token" as const, modes: ["env" as const], hosts: [] }, at: 1021,
    }, TAG.item, alice.signer);
    assert.equal((await putItem.handle({ method: "PUT", path: "/vault/items", query: [], headers: {}, body: Buffer.from(JSON.stringify(i0)), viewer: aliceViewer, lang: "en" } as never, [])).status, 200);

    // 4. Alice's KeyAsk for a fresh box key passes PUT/GET /vault/asks.
    const freshBox = newBoxPair();
    const ask = signed({ v: 1 as const, ws: WS, vault: VAULT, device: alice.base.hex, box: freshBox.pub, at: 1022 }, TAG.ask, alice.signer);
    assert.equal((await putAsk.handle({ method: "PUT", path: "/vault/asks", query: [], headers: {}, body: Buffer.from(JSON.stringify(ask)), viewer: aliceViewer, lang: "en" } as never, [])).status, 200);
    const asksAns = await getAsks.handle({ method: "GET", path: "/vault/asks", query: [], headers: {}, body: Buffer.alloc(0), viewer: aliceViewer, lang: "en" } as never, []);
    assert.equal(asksAns.status, 200);
    assert.equal(JSON.parse(String(asksAns.body)).asks.length, 1);

    // 5. Alice's secret_save seals to Alice's device and Alice's Grant/Deny succeed even with Bob claiming alice.signer.id.
    const h = harness(() => getLock());
    try {
      h.vaults.putBox(aliceCert);
      h.vaults.putVault(v0);
      h.vaults.putItem(i0);
      void h.secrets.save("s1", { name: "Tok", kind: "token", reason: "need", value: "sec", cwd: h.dir });
      await tick();
      const [saveReq] = h.secrets.pending(WS, getLock(), { sub: "alice", email: "alice@x.com" });
      assert.ok(saveReq && (saveReq.sealed?.length ?? 0) === 1 && saveReq.sealed![0]!.device === alice.base.hex, "save sealed to Alice's device");
      const denySave: Deny = signed({ v: 1 as const, ws: WS, request: saveReq.id, at: 1030 }, TAG.deny, alice.signer);
      assert.equal(h.secrets.deny(getLock(), "alice", denySave, "alice@x.com"), null);

      const usePromise = h.secrets.ask("s1", { item: i0.id, mode: "env", reason: "run" });
      await tick();
      const [useReq] = h.secrets.pending(WS, getLock(), { sub: "alice", email: "alice@x.com" });
      assert.ok(useReq);
      const grant: Grant = signed({
        v: 1 as const, ws: WS, request: useReq.id, vault: VAULT, item: i0.id, mode: "env" as const, hosts: [],
        scope: "hour" as const, timeout: { kind: "idle" as const, seconds: 3600 }, exp: 1000 + 3600,
        secret: seal(useReq.box, Buffer.from(JSON.stringify({ kind: "token", name: "API", fields: { value: "sec" } })), grantContext(WS, useReq.id)), at: 1000,
      }, TAG.grant, alice.signer);
      assert.equal(h.secrets.grant(getLock(), "alice", grant), null);
      await usePromise.catch(() => {});
    } finally {
      rmSync(h.dir, { recursive: true, force: true });
    }
  }

  // 6. Moved-workspace state4 (security mode): Bob spoofing Alice's device id AND sign_key on person:bob never DoS
  //    Alice's admit, BoxCert, or personal vault regardless of bring order.
  for (const bobFirst of [false, true]) {
    const mw = movedWorld(WS);
    handover(mw);
    mw.bob.add("device", { key: ed().id, id: mw.alice.app.base.hex, label: "bob-spoof-id", sign_key: ed().id });
    mw.bob.add("device", { key: ed().id, id: ed().hex, label: "bob-spoof-sign-key", sign_key: mw.alice.app.signer.id });
    const c = movedStation(mw);
    const logs = bobFirst ? [mw.bob, mw.alice, mw.carol] : [mw.alice, mw.bob, mw.carol];
    for (const l of logs) bring(c, l, true, WS);
    const st = c.locked()!.state!;
    assert.equal(admit(st, { sub: "alice", endpoint: mw.alice.app.base.hex }, 2000).device.sub, "alice");
    const aliceBox = newBoxPair();
    const mwAliceSigner: Key = { ...mw.alice.app.signer, sign: (b) => mw.alice.app.signer.sign(Buffer.from(b)) };
    const movedCert: BoxCert = signed({ v: 1 as const, ws: WS, device: mw.alice.app.base.hex, box: aliceBox.pub, at: 1050 }, TAG.box, mwAliceSigner);
    const movedVault: Vault = signed({
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Safe Personal", members: ["alice"], epoch: 0,
      keys: [{ cert: movedCert, wrapped: seal(aliceBox.pub, fill(9), keyContext(WS, VAULT, 0)) }], at: 1051,
    }, TAG.vault, mwAliceSigner);
    assert.equal(certOk(st, movedCert), null);
    assert.equal(vaultOk(st, null, movedVault), null);
    c.close();
  }
});

test("R2 (Astra P1-2 & P2-4): moved forceOf digest word reacts to extraDevices revocation and addRefusal admits rig when another member copies sign_key", () => {
  const mw = movedWorld(WS);
  handover(mw);
  // Add a second app device for Alice so she can remove her first app device while keeping her personal lock alive.
  const aliceApp2Log = ed(), aliceApp2Base = ed(), aliceApp2Signer = ed();
  mw.alice.add("device", { key: aliceApp2Log.id, id: aliceApp2Base.hex, label: "alice-2", sign_key: aliceApp2Signer.id });
  // Bob claims BOTH Alice's app base id AND Alice's sign_key ahead of Alice in bring order!
  mw.bob.add("device", { key: ed().id, id: mw.alice.app.base.hex, label: "bob-spoof-both", sign_key: mw.alice.app.signer.id });

  const c = movedStation(mw);
  try {
    for (const l of [mw.bob, mw.alice, mw.carol]) bring(c, l, true, WS);
    const stBefore = c.locked()!.state!;
    assert.ok((stBefore.extraDevices?.length ?? 0) >= 1, "Alice's colliding device sits in extraDevices");
    const wordBefore = stateWord(stBefore);

    // P2-4: Rig add signed by Alice's app sign_key MUST be admitted even though Bob also claims Alice's sign_key
    // (and even when `personKeys` returns empty, exercising the workspace-lock device check).
    const rigId = ed().hex;
    const addBody = { v: 1 as const, sub: "alice", ws: WS, rig: rigId, at: 2000 };
    const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest();
    const addSig = mw.alice.app.signer.sign(Buffer.from(rigSignedBytes("add", addBody, sha256)));
    const rigAdd = { body: addBody, sig: { key: mw.alice.app.signer.id, sig: addSig } };
    const rigInfo = { id: rigId, name: "r1", owner: "alice", owner_email: "alice@x", owner_name: "Alice" };
    assert.equal(addRefusal(rigAdd, WS, rigInfo, stBefore, () => new Set(), 2000), null, "addRefusal must accept Alice's own sign_key across extraDevices");

    // P1-2: Alice removes her first app device (which sits in `extraDevices`).
    // `stateWord` MUST change and `Cloud.listen` (via `forceChanged`) MUST fire!
    let fired = 0;
    const stop = c.listen(() => { fired += 1; });
    mw.alice.add("device.remove", { key: mw.alice.app.key.id }, aliceApp2Log);
    bring(c, mw.alice, true, WS);
    stop();
    const stAfter = c.locked()!.state!;
    const wordAfter = stateWord(stAfter);
    assert.notEqual(wordAfter, wordBefore, "moved forceOf digest word must change when an extraDevices entry is removed");
    assert.ok(fired >= 1, "Cloud listener must fire via forceChanged when an extraDevices entry is removed");
  } finally {
    c.close();
  }
});

test("R4 (Astra P1-1 & P1-3): signer-isolated vault_box_signers/vault_ask_signers, and same-epoch cross-member box swap rejected", async () => {
  const makePersonWithDev = (sub: string, devId: string, at: number): Person => {
    const log = ed(), signer = ed(), box = newBoxPair();
    const g: Omit<Entry, "sig"> = {
      v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis",
      body: { sub, device: { key: log.id, id: devId, label: `${sub}-dev`, sign_key: signer.id } },
    };
    const signedG = { ...g, sig: { key: log.id, alg: "Ed25519" as const, sig: log.sign(lockBytes(entryHash(g as Entry))) } } as Entry;
    return {
      sub, log, base: { ...ed(), hex: devId }, signer, box,
      chain: [signedG], genesis: entryHash(signedG),
      cert: (boxAt = 2000): BoxCert => signed({ v: 1 as const, ws: WS, device: devId, box: box.pub, at: boxAt }, TAG.box, signer),
    };
  };

  // 1. P1-1: Two valid members sharing the same device id (Alice & Bob) each publish via PUT /vault/boxes and PUT /vault/asks;
  //    neither overwrites the other nor receives the other's record.
  const alice = person("alice", 1000);
  const sharedDev = alice.base.hex;
  const bobPerson = makePersonWithDev("bob", sharedDev, 1001);
  const bobSigner = bobPerson.signer;
  const bobBox = bobPerson.box;
  const s = sources([bobPerson, alice], { alice: "alice@x.com", bob: "bob@x.com" });
  (s.members as any).roles = () => new Map([["alice", "owner"], ["bob", "member"]]);
  const owner = {};
  const db = new DatabaseSync(":memory:");
  try {
    const vaults = new VaultStore(db);
    const getLock = () => personalVaultLock(owner, WS, s, heldBy(vaults));
    const events: { event: string; of: string }[] = [];
    const routes = vaultRoutes({
      vaults,
      lock: () => getLock(),
      events: { tell: (event: string, _data: unknown, of: string) => { events.push({ event, of }); } } as never,
    });
    const putBox = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/boxes"))!;
    const getBoxes = routes.find((r) => r.method === "GET" && r.pattern.test("/vault/boxes"))!;
    const putAsk = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/asks"))!;
    const getAsks = routes.find((r) => r.method === "GET" && r.pattern.test("/vault/asks"))!;
    const putVault = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/vaults"))!;
    const putJoin = routes.find((r) => r.method === "PUT" && r.pattern.test("/vault/joins"))!;

    const aliceViewer = { sub: "alice", email: "alice@x.com", workspace: WS, device: sharedDev, role: "owner" };
    const bobViewer = { sub: "bob", email: "bob@x.com", workspace: WS, device: sharedDev, role: "member" };

    vaults.putBox(bobPerson.cert(5000));

    // Alice publishes her cert with LOWER `at: 1000` -> MUST NOT get Bob's cert back and MUST store both!
    const aliceCert = alice.cert(1000);
    const aliceBoxAns = await putBox.handle({
      method: "PUT", path: "/vault/boxes", query: [], headers: {},
      body: Buffer.from(JSON.stringify(aliceCert)), viewer: aliceViewer, lang: "en",
    } as never, []);
    assert.equal(aliceBoxAns.status, 200);
    assert.deepEqual(JSON.parse(String(aliceBoxAns.body)).box, aliceCert, "Alice PUT /vault/boxes must return Alice's cert, not Bob's higher-at cert");

    // Bob updates his own cert to `at: 6000` -> migrates cleanly into `vault_box_signers` without clobbering Alice!
    const bobCertNew = bobPerson.cert(6000);
    const bobBoxAns = await putBox.handle({
      method: "PUT", path: "/vault/boxes", query: [], headers: {},
      body: Buffer.from(JSON.stringify(bobCertNew)), viewer: bobViewer, lang: "en",
    } as never, []);
    assert.equal(bobBoxAns.status, 200);
    assert.deepEqual(JSON.parse(String(bobBoxAns.body)).box, bobCertNew);

    // GET /vault/boxes MUST return BOTH Alice's and Bob's certs!
    const boxesBody = JSON.parse(String((await getBoxes.handle({
      method: "GET", path: "/vault/boxes", query: [], headers: {}, body: Buffer.alloc(0), viewer: aliceViewer, lang: "en",
    } as never, [])).body));
    assert.equal(boxesBody.boxes.length, 2, "GET /vault/boxes must return both colliding members' certs");
    assert.ok(boxesBody.boxes.some((c: BoxCert) => c.sig.key === alice.signer.id && c.box === aliceCert.box));
    assert.ok(boxesBody.boxes.some((c: BoxCert) => c.sig.key === bobSigner.id && c.box === bobCertNew.box));

    // SSE dedup keys for vault-box must include signer key so Alice and Bob don't coalesce into one slot.
    const boxEventKeys = events.filter((e) => e.event === "vault-box").map((e) => e.of);
    assert.equal(new Set(boxEventKeys).size, 2, "vault-box SSE dedup keys must isolate colliding signers");

    // Cross-member submission check: Alice cannot submit Bob's signed BoxCert as her own.
    assert.equal((await putBox.handle({
      method: "PUT", path: "/vault/boxes", query: [], headers: {},
      body: Buffer.from(JSON.stringify(bobCertNew)), viewer: aliceViewer, lang: "en",
    } as never, [])).status, 403);

    // Shared workspace vault with both Alice and Bob -> both publish KeyAsks on `sharedDev` (Bob higher `at` first).
    const wsVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ2";
    const dek = fill(13);
    const wv0: Vault = signed({
      v: 1 as const, ws: WS, id: wsVaultId, seq: 0, owner: "alice", name: "Team", scope: "workspace" as const,
      members: ["alice", "bob"], epoch: 0,
      keys: [{ cert: aliceCert, wrapped: seal(alice.box.pub, dek, keyContext(WS, wsVaultId, 0)) }], at: 1020,
    }, TAG.vault, alice.signer);
    assert.equal((await putVault.handle({
      method: "PUT", path: "/vault/vaults", query: [], headers: {},
      body: Buffer.from(JSON.stringify(wv0)), viewer: aliceViewer, lang: "en",
    } as never, [])).status, 200);

    const bobAsk = signed({ v: 1 as const, ws: WS, vault: wsVaultId, device: sharedDev, box: newBoxPair().pub, at: 5000 }, TAG.ask, bobSigner);
    const aliceAsk = signed({ v: 1 as const, ws: WS, vault: wsVaultId, device: sharedDev, box: newBoxPair().pub, at: 1000 }, TAG.ask, alice.signer);
    assert.equal((await putAsk.handle({
      method: "PUT", path: "/vault/asks", query: [], headers: {},
      body: Buffer.from(JSON.stringify(bobAsk)), viewer: bobViewer, lang: "en",
    } as never, [])).status, 200);
    const aliceAskAns = await putAsk.handle({
      method: "PUT", path: "/vault/asks", query: [], headers: {},
      body: Buffer.from(JSON.stringify(aliceAsk)), viewer: aliceViewer, lang: "en",
    } as never, []);
    assert.equal(aliceAskAns.status, 200);
    assert.deepEqual(JSON.parse(String(aliceAskAns.body)).ask, aliceAsk, "Alice PUT /vault/asks must return Alice's ask, not Bob's higher-at ask");

    const asksBody = JSON.parse(String((await getAsks.handle({
      method: "GET", path: "/vault/asks", query: [], headers: {}, body: Buffer.alloc(0), viewer: aliceViewer, lang: "en",
    } as never, [])).body));
    assert.equal(asksBody.asks.length, 2, "GET /vault/asks must return both colliding members' asks");
    assert.ok(asksBody.asks.some((a: { sig: { key: string } }) => a.sig.key === alice.signer.id));
    assert.ok(asksBody.asks.some((a: { sig: { key: string } }) => a.sig.key === bobSigner.id));

    // PUT /vault/joins: Alice's join request for a Bob-created workspace vault still finds Alice's box cert even when
    // Bob has a newer certificate for the same device id.
    const bobOnlyVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ3";
    const wvBobOnly: Vault = signed({
      v: 1 as const, ws: WS, id: bobOnlyVaultId, seq: 0, owner: "alice", name: "JoinMe", scope: "workspace" as const,
      members: ["bob"], epoch: 0,
      keys: [{ cert: bobCertNew, wrapped: seal(bobBox.pub, dek, keyContext(WS, bobOnlyVaultId, 0)) }], at: 1025,
    }, TAG.vault, alice.signer);
    vaults.putVault(wvBobOnly);
    const aliceJoin = signed({
      v: 1 as const, ws: WS, vault: bobOnlyVaultId, sub: "alice", device: sharedDev, box: aliceCert.box, state: "pending" as const, at: 1030,
    }, TAG.join, alice.signer);
    assert.equal((await putJoin.handle({
      method: "PUT", path: "/vault/joins", query: [], headers: {},
      body: Buffer.from(JSON.stringify(aliceJoin)), viewer: aliceViewer, lang: "en",
    } as never, [])).status, 200, "PUT /vault/joins must find Alice's colliding-device BoxCert");

    // 2. P1-3: Rules epoch-bump enforcement when replacing a revoked/removed member's key with another member's
    //    colliding `device` ID and DIFFERENT `box` at the SAME epoch!
    const carol = person("carol", 1002);
    const carolCert = carol.cert(1050);
    const bobCollideCarol = makePersonWithDev("bob", carol.base.hex, 1003);
    const bobCollideCarolCert = bobCollideCarol.cert(1060);
    const s3 = sources([alice, carol, bobCollideCarol], { alice: "alice@x.com", bob: "bob@x.com", carol: "carol@x.com" });
    (s3.members as any).roles = () => new Map([["alice", "owner"], ["bob", "member"], ["carol", "member"]]);
    const lock3 = personalVaultLock({}, WS, s3, heldBy(vaults));
    const epochVaultId = "v_01HZZZZZZZZZZZZZZZZZZZZZZ4";
    const prevV: Vault = signed({
      v: 1 as const, ws: WS, id: epochVaultId, seq: 0, owner: "alice", name: "EpochCheck", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [
        { cert: aliceCert, wrapped: seal(alice.box.pub, dek, keyContext(WS, epochVaultId, 0)) },
        { cert: carolCert, wrapped: seal(carol.box.pub, dek, keyContext(WS, epochVaultId, 0)) },
      ],
      at: 1100,
    }, TAG.vault, alice.signer);
    assert.equal(vaultOk(lock3, null, prevV), null);

    // Swap Carol's `carol.base.hex` key for Bob's colliding `carol.base.hex` key with a DIFFERENT `box` at SAME epoch 0 -> MUST FAIL!
    const badSwapSameEpoch: Vault = signed({
      v: 1 as const, ws: WS, id: epochVaultId, seq: 1, owner: "alice", name: "EpochCheck", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [
        { cert: aliceCert, wrapped: seal(alice.box.pub, dek, keyContext(WS, epochVaultId, 0)) },
        { cert: bobCollideCarolCert, wrapped: seal(bobCollideCarol.box.pub, dek, keyContext(WS, epochVaultId, 0)) },
      ],
      at: 1101,
    }, TAG.vault, alice.signer);
    assert.notEqual(vaultOk(lock3, prevV, badSwapSameEpoch), null, "swapping another member's colliding device to a different box at the same epoch MUST be rejected");

    // Same swap with epoch + 1 -> MUST PASS!
    const okSwapNextEpoch: Vault = signed({
      v: 1 as const, ws: WS, id: epochVaultId, seq: 1, owner: "alice", name: "EpochCheck", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 1,
      keys: [
        { cert: aliceCert, wrapped: seal(alice.box.pub, dek, keyContext(WS, epochVaultId, 1)) },
        { cert: bobCollideCarolCert, wrapped: seal(bobCollideCarol.box.pub, dek, keyContext(WS, epochVaultId, 1)) },
      ],
      at: 1102,
    }, TAG.vault, alice.signer);
    assert.equal(vaultOk(lock3, prevV, okSwapNextEpoch), null, "swapping colliding device with epoch + 1 must be accepted");

    // Legitimate same-member box rotation at the SAME epoch 0 (Alice rotates her own box key) -> MUST PASS!
    const aliceNewBox = newBoxPair();
    const aliceRotatedCert: BoxCert = signed({ v: 1 as const, ws: WS, device: alice.base.hex, box: aliceNewBox.pub, at: 1103 }, TAG.box, alice.signer);
    const okSelfRotateSameEpoch: Vault = signed({
      v: 1 as const, ws: WS, id: epochVaultId, seq: 1, owner: "alice", name: "EpochCheck", scope: "workspace" as const,
      members: ["alice", "bob", "carol"], epoch: 0,
      keys: [
        { cert: aliceRotatedCert, wrapped: seal(aliceNewBox.pub, dek, keyContext(WS, epochVaultId, 0)) },
        { cert: carolCert, wrapped: seal(carol.box.pub, dek, keyContext(WS, epochVaultId, 0)) },
      ],
      at: 1104,
    }, TAG.vault, alice.signer);
    assert.equal(vaultOk(lock3, prevV, okSelfRotateSameEpoch), null, "same active member rotating own box key at same epoch must remain accepted");
  } finally {
    db.close();
  }
});

test("chosen() breaks vault/box ties only by cryptographic supersede and stays fail-closed against forged roots (Refs #9639)", () => {
  // 1. Adversarial P0: a forged independent root with a different log key copies the victim's public vault signer
  //    and sets a much larger self-reported timestamp `at`, adding an attacker device. Without cryptographic supersede
  //    or recovery succession, the incumbent real root MUST NOT be hijacked.
  const real = person("alice", 1000);
  const forgedLog = ed(), attackerBase = ed(), attackerSigner = ed();
  const fg0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 9000, kind: "genesis",
    body: { sub: "alice", device: { key: forgedLog.id, id: real.base.hex, label: "forged", sign_key: real.signer.id } },
  };
  const fs0 = { ...fg0, sig: { key: forgedLog.id, alg: "Ed25519" as const, sig: forgedLog.sign(lockBytes(entryHash(fg0 as Entry))) } } as Entry;
  const fg1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: entryHash(fs0), at: 9500, kind: "device",
    body: { key: ed().id, id: attackerBase.hex, label: "attacker", sign_key: attackerSigner.id },
  };
  const fs1 = { ...fg1, sig: { key: forgedLog.id, alg: "Ed25519" as const, sig: forgedLog.sign(lockBytes(entryHash(fg1 as Entry))) } } as Entry;
  const forged: Person = {
    sub: "alice", log: forgedLog, base: real.base, signer: real.signer, box: real.box,
    chain: [fs0, fs1], genesis: entryHash(fs0),
    cert: (boxAt = 1000): BoxCert => signed({ v: 1 as const, ws: WS, device: real.base.hex, box: real.box.pub, at: boxAt }, TAG.box, real.signer),
  };
  const realVault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
      keys: [{ cert: real.cert(1000), wrapped: seal(real.box.pub, fill(4), keyContext(WS, VAULT, 0)) }], at: 1000,
    },
    TAG.vault, real.signer,
  );
  const lockIncumbent = personalVaultLock({}, WS, sources([real, forged], { alice: "alice@x.com" }), held([realVault], []));
  assert.equal(lockIncumbent.persons.get("alice"), real.genesis, "forged root without supersede must not hijack incumbent real root");
  assert.equal(lockIncumbent.devices.has(attackerBase.hex), false, "attacker device must not be admitted");

  // 2. Cryptographic supersede: `stale` (only `devA`, higher self-reported `at = 5000`) and `active` (genesis by `devB`
  //    at `at = 2000`, adds `devA`, and `devA` signs an entry on `active` with its own log key `devA.log`).
  //    Every active device log key of `stale` has cryptographically signed on `active`, while `devB` never signed on `stale`.
  //    In BOTH storage orders, `active` MUST win deterministically.
  const stale = person("alice", 5000);
  const devBLog = ed(), devBBase = ed(), devBSigner = ed(), devBBox = newBoxPair();
  const ag0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 2000, kind: "genesis",
    body: { sub: "alice", device: { key: devBLog.id, id: devBBase.hex, label: "iphone", sign_key: devBSigner.id } },
  };
  const as0 = { ...ag0, sig: { key: devBLog.id, alg: "Ed25519" as const, sig: devBLog.sign(lockBytes(entryHash(ag0 as Entry))) } } as Entry;
  const ag1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: entryHash(as0), at: 2100, kind: "device",
    body: { key: stale.log.id, id: stale.base.hex, label: "desktop", sign_key: stale.signer.id },
  };
  const as1 = { ...ag1, sig: { key: devBLog.id, alg: "Ed25519" as const, sig: devBLog.sign(lockBytes(entryHash(ag1 as Entry))) } } as Entry;
  const tabletBase = ed(), tabletSigner = ed();
  const ag2: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(as1), at: 2200, kind: "device",
    body: { key: ed().id, id: tabletBase.hex, label: "tablet", sign_key: tabletSigner.id },
  };
  // Signed by `stale.log` (devA's own log private key) on `active` -> cryptographically proves `active` supersedes `stale`.
  const as2 = { ...ag2, sig: { key: stale.log.id, alg: "Ed25519" as const, sig: stale.log.sign(lockBytes(entryHash(ag2 as Entry))) } } as Entry;
  const active: Person = {
    sub: "alice", log: devBLog, base: devBBase, signer: devBSigner, box: devBBox,
    chain: [as0, as1, as2], genesis: entryHash(as0),
    cert: (boxAt = 2000): BoxCert => signed({ v: 1 as const, ws: WS, device: devBBase.hex, box: devBBox.pub, at: boxAt }, TAG.box, devBSigner),
  };

  const sharedVault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
      keys: [{ cert: stale.cert(1000), wrapped: seal(stale.box.pub, fill(4), keyContext(WS, VAULT, 0)) }], at: 1000,
    },
    TAG.vault, stale.signer,
  );
  for (const order of [[stale, active], [active, stale]]) {
    const lock = personalVaultLock({}, WS, sources(order, { alice: "alice@x.com" }), held([sharedVault], []));
    assert.equal(lock.persons.get("alice"), active.genesis, "cryptographically superseding root must win regardless of chain order or timestamps");
    assert.ok(lock.devices.has(tabletBase.hex), "active root's newly enrolled tablet must be admitted");
  }

  // 3. Box-cert tie-break: equal `at` box certs select the cryptographically superseding root regardless of order,
  //    while without supersede proof an unverified root does not hijack the incumbent root.
  const cStaleEq = stale.cert(4000);
  const cActiveEq = active.cert(4000);
  for (const chainOrder of [[stale, active], [active, stale]]) {
    for (const boxOrder of [[cStaleEq, cActiveEq], [cActiveEq, cStaleEq]]) {
      const lock = personalVaultLock({}, WS, sources(chainOrder, { alice: "alice@x.com" }), held([], boxOrder));
      assert.equal(lock.persons.get("alice"), active.genesis);
    }
  }
  const cRealEq = real.cert(4000);
  const lockBoxIncumbent = personalVaultLock({}, WS, sources([real, forged], { alice: "alice@x.com" }), held([], [cRealEq]));
  assert.equal(lockBoxIncumbent.persons.get("alice"), real.genesis, "forged root without supersede must not hijack incumbent via box cert");

  // 4. Three-root competition `[stale, forgedOnStale, active]` (and other orders where `stale` or `active` leads):
  //    advancing along strict supersede edges from `matched[0]` must pick `active` and NEVER jump to unrelated `forgedOnStale`.
  //    (Note: when an unrelated forged/old root is already at `matched[0]` with no supersede edge out of it, `main`'s
  //    existing storage-order fallback keeps `matched[0]`.)
  const forged3Log = ed(), forged3AttackerBase = ed(), forged3AttackerSigner = ed();
  const f3g0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 9999, kind: "genesis",
    body: { sub: "alice", device: { key: forged3Log.id, id: stale.base.hex, label: "forged3", sign_key: stale.signer.id } },
  };
  const f3s0 = { ...f3g0, sig: { key: forged3Log.id, alg: "Ed25519" as const, sig: forged3Log.sign(lockBytes(entryHash(f3g0 as Entry))) } } as Entry;
  const f3g1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: entryHash(f3s0), at: 10000, kind: "device",
    body: { key: ed().id, id: forged3AttackerBase.hex, label: "attacker3", sign_key: forged3AttackerSigner.id },
  };
  const f3s1 = { ...f3g1, sig: { key: forged3Log.id, alg: "Ed25519" as const, sig: forged3Log.sign(lockBytes(entryHash(f3g1 as Entry))) } } as Entry;
  const forgedOnStale: Person = {
    sub: "alice", log: forged3Log, base: stale.base, signer: stale.signer, box: stale.box,
    chain: [f3s0, f3s1], genesis: entryHash(f3s0),
    cert: (boxAt = 1000): BoxCert => signed({ v: 1 as const, ws: WS, device: stale.base.hex, box: stale.box.pub, at: boxAt }, TAG.box, stale.signer),
  };
  for (const order of [[stale, forgedOnStale, active], [stale, active, forgedOnStale], [active, forgedOnStale, stale], [active, stale, forgedOnStale]]) {
    const lock3 = personalVaultLock({}, WS, sources(order, { alice: "alice@x.com" }), held([sharedVault], []));
    assert.equal(lock3.persons.get("alice"), active.genesis, "three-root competition must advance to active, never jump to unrelated forged root");
    assert.equal(lock3.devices.has(forged3AttackerBase.hex), false, "unrelated forged root's attacker device must not be admitted");
  }

  // 5. Revocation non-rollback: stale chain `oldChain` has `{D1, D2}` (both D1 and D2 active; D1 signed on `oldChain`),
  //    while current chain `curChain` also had `{D1, D2}` and D1 explicitly revoked compromised `D2` (`device.remove`).
  //    Shrinking `curChain.activeLogKeys` to `{D1}` must NOT let `oldChain` supersede `curChain` and re-admit `D2`.
  const d1Log = ed(), d1Base = ed(), d1Signer = ed(), d1Box = newBoxPair();
  const d2Log = ed(), d2Base = ed(), d2Signer = ed();
  const ox0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 1000, kind: "genesis",
    body: { sub: "alice", device: { key: d1Log.id, id: d1Base.hex, label: "d1-old", sign_key: d1Signer.id } },
  };
  const os0 = { ...ox0, sig: { key: d1Log.id, alg: "Ed25519" as const, sig: d1Log.sign(lockBytes(entryHash(ox0 as Entry))) } } as Entry;
  const ox1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: entryHash(os0), at: 1100, kind: "device",
    body: { key: d2Log.id, id: d2Base.hex, label: "d2-compromised", sign_key: d2Signer.id },
  };
  const os1 = { ...ox1, sig: { key: d1Log.id, alg: "Ed25519" as const, sig: d1Log.sign(lockBytes(entryHash(ox1 as Entry))) } } as Entry;
  const oldChain: Person = {
    sub: "alice", log: d1Log, base: d1Base, signer: d1Signer, box: d1Box,
    chain: [os0, os1], genesis: entryHash(os0),
    cert: (boxAt = 1000): BoxCert => signed({ v: 1 as const, ws: WS, device: d1Base.hex, box: d1Box.pub, at: boxAt }, TAG.box, d1Signer),
  };

  const cy0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 2000, kind: "genesis",
    body: { sub: "alice", device: { key: d1Log.id, id: d1Base.hex, label: "d1-cur", sign_key: d1Signer.id } },
  };
  const cs0 = { ...cy0, sig: { key: d1Log.id, alg: "Ed25519" as const, sig: d1Log.sign(lockBytes(entryHash(cy0 as Entry))) } } as Entry;
  const cy1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: entryHash(cs0), at: 2100, kind: "device",
    body: { key: d2Log.id, id: d2Base.hex, label: "d2-compromised", sign_key: d2Signer.id },
  };
  const cs1 = { ...cy1, sig: { key: d1Log.id, alg: "Ed25519" as const, sig: d1Log.sign(lockBytes(entryHash(cy1 as Entry))) } } as Entry;
  const cy2: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(cs1), at: 2200, kind: "device.remove",
    body: { key: d2Log.id },
  };
  const cs2 = { ...cy2, sig: { key: d1Log.id, alg: "Ed25519" as const, sig: d1Log.sign(lockBytes(entryHash(cy2 as Entry))) } } as Entry;
  const curChain: Person = {
    sub: "alice", log: d1Log, base: d1Base, signer: d1Signer, box: d1Box,
    chain: [cs0, cs1, cs2], genesis: entryHash(cs0),
    cert: (boxAt = 2000): BoxCert => signed({ v: 1 as const, ws: WS, device: d1Base.hex, box: d1Box.pub, at: boxAt }, TAG.box, d1Signer),
  };
  const d1Vault: Vault = signed(
    {
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
      keys: [{ cert: curChain.cert(2000), wrapped: seal(d1Box.pub, fill(5), keyContext(WS, VAULT, 0)) }], at: 2000,
    },
    TAG.vault, d1Signer,
  );
  const lockAfterRevoke = personalVaultLock({}, WS, sources([curChain, oldChain], { alice: "alice@x.com" }), held([d1Vault], []));
  assert.equal(lockAfterRevoke.persons.get("alice"), curChain.genesis, "revoking D2 on curChain must not silently roll back to oldChain");
  assert.equal(lockAfterRevoke.devices.has(d2Base.hex), false, "revoked compromised device D2 must not be re-admitted");

  // 6. Multi-hop revocation non-rollback (`curChain` [revokes D2] -> `hopB` [no D2, supersedes curChain]
  //    -> `hopC` [has D2 active, supersedes hopB]): accumulating removedLogKeys along the path must block `hopC`
  //    so `D2` is never resurrected.
  const bLog = ed(), bBase = ed(), bSigner = ed(), bBox = newBoxPair();
  const hb0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 3000, kind: "genesis",
    body: { sub: "alice", device: { key: bLog.id, id: bBase.hex, label: "b-dev", sign_key: bSigner.id } },
  };
  const hbs0 = { ...hb0, sig: { key: bLog.id, alg: "Ed25519" as const, sig: bLog.sign(lockBytes(entryHash(hb0 as Entry))) } } as Entry;
  const hb1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: entryHash(hbs0), at: 3100, kind: "device",
    body: { key: d1Log.id, id: d1Base.hex, label: "d1-on-b", sign_key: d1Signer.id },
  };
  const hbs1 = { ...hb1, sig: { key: bLog.id, alg: "Ed25519" as const, sig: bLog.sign(lockBytes(entryHash(hb1 as Entry))) } } as Entry;
  const hb2: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(hbs1), at: 3200, kind: "device",
    body: { key: d1Log.id, id: d1Base.hex, label: "d1-on-b-signed", sign_key: d1Signer.id },
  };
  const hbs2 = { ...hb2, sig: { key: d1Log.id, alg: "Ed25519" as const, sig: d1Log.sign(lockBytes(entryHash(hb2 as Entry))) } } as Entry;
  const hopB: Person = {
    sub: "alice", log: bLog, base: bBase, signer: bSigner, box: bBox,
    chain: [hbs0, hbs1, hbs2], genesis: entryHash(hbs0),
    cert: (boxAt = 3000): BoxCert => signed({ v: 1 as const, ws: WS, device: bBase.hex, box: bBox.pub, at: boxAt }, TAG.box, bSigner),
  };

  const cLog = ed(), cBase = ed(), cSigner = ed(), cBox = newBoxPair();
  const hc0: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 4000, kind: "genesis",
    body: { sub: "alice", device: { key: cLog.id, id: cBase.hex, label: "c-dev", sign_key: cSigner.id } },
  };
  const hcs0 = { ...hc0, sig: { key: cLog.id, alg: "Ed25519" as const, sig: cLog.sign(lockBytes(entryHash(hc0 as Entry))) } } as Entry;
  const hc1: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: entryHash(hcs0), at: 4100, kind: "device",
    body: { key: bLog.id, id: bBase.hex, label: "b-on-c", sign_key: bSigner.id },
  };
  const hcs1 = { ...hc1, sig: { key: cLog.id, alg: "Ed25519" as const, sig: cLog.sign(lockBytes(entryHash(hc1 as Entry))) } } as Entry;
  const hc2: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(hcs1), at: 4200, kind: "device",
    body: { key: d1Log.id, id: d1Base.hex, label: "d1-on-c", sign_key: d1Signer.id },
  };
  const hcs2 = { ...hc2, sig: { key: bLog.id, alg: "Ed25519" as const, sig: bLog.sign(lockBytes(entryHash(hc2 as Entry))) } } as Entry;
  const hc3: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 3, prev: entryHash(hcs2), at: 4300, kind: "device",
    body: { key: d2Log.id, id: d2Base.hex, label: "d2-resurrected", sign_key: d2Signer.id },
  };
  const hcs3 = { ...hc3, sig: { key: d1Log.id, alg: "Ed25519" as const, sig: d1Log.sign(lockBytes(entryHash(hc3 as Entry))) } } as Entry;
  const hopC: Person = {
    sub: "alice", log: cLog, base: cBase, signer: cSigner, box: cBox,
    chain: [hcs0, hcs1, hcs2, hcs3], genesis: entryHash(hcs0),
    cert: (boxAt = 4000): BoxCert => signed({ v: 1 as const, ws: WS, device: cBase.hex, box: cBox.pub, at: boxAt }, TAG.box, cSigner),
  };
  const lockMultiHop = personalVaultLock({}, WS, sources([curChain, hopB, hopC], { alice: "alice@x.com" }), held([d1Vault], []));
  assert.equal(lockMultiHop.persons.get("alice"), hopB.genesis, "multi-hop supersede must stop at hopB and reject hopC that resurrects D2");
  assert.equal(lockMultiHop.devices.has(d2Base.hex), false, "D2 revoked on curChain must not be resurrected via hopB -> hopC");

  // 7. Incomparable strict successors: `branch1` and `branch2` both strictly supersede `stale`, and neither
  //    supersedes the other. Both `[stale, branch1, branch2]` and `[stale, branch2, branch1]` must stay fail-closed on `stale`.
  const makeBranch = (label: string, at: number): Person => {
    const bL = ed(), bB = ed(), bS = ed(), bBx = newBoxPair();
    const g0: Omit<Entry, "sig"> = {
      v: 1, ws: "person:alice", seq: 0, prev: null, at, kind: "genesis",
      body: { sub: "alice", device: { key: bL.id, id: bB.hex, label, sign_key: bS.id } },
    };
    const s0 = { ...g0, sig: { key: bL.id, alg: "Ed25519" as const, sig: bL.sign(lockBytes(entryHash(g0 as Entry))) } } as Entry;
    const g1: Omit<Entry, "sig"> = {
      v: 1, ws: "person:alice", seq: 1, prev: entryHash(s0), at: at + 100, kind: "device",
      body: { key: stale.log.id, id: stale.base.hex, label: "stale-on-" + label, sign_key: stale.signer.id },
    };
    const s1 = { ...g1, sig: { key: bL.id, alg: "Ed25519" as const, sig: bL.sign(lockBytes(entryHash(g1 as Entry))) } } as Entry;
    const g2: Omit<Entry, "sig"> = {
      v: 1, ws: "person:alice", seq: 2, prev: entryHash(s1), at: at + 200, kind: "device",
      body: { key: stale.log.id, id: stale.base.hex, label: "stale-signed-" + label, sign_key: stale.signer.id },
    };
    const s2 = { ...g2, sig: { key: stale.log.id, alg: "Ed25519" as const, sig: stale.log.sign(lockBytes(entryHash(g2 as Entry))) } } as Entry;
    return {
      sub: "alice", log: bL, base: bB, signer: bS, box: bBx,
      chain: [s0, s1, s2], genesis: entryHash(s0),
      cert: (boxAt = at): BoxCert => signed({ v: 1 as const, ws: WS, device: bB.hex, box: bBx.pub, at: boxAt }, TAG.box, bS),
    };
  };
  const branch1 = makeBranch("branch1", 2500);
  const branch2 = makeBranch("branch2", 2600);
  for (const order of [[stale, branch1, branch2], [stale, branch2, branch1]]) {
    const lockFork = personalVaultLock({}, WS, sources(order, { alice: "alice@x.com" }), held([sharedVault], []));
    assert.equal(lockFork.persons.get("alice"), stale.genesis, "incomparable strict successors must fail-closed on cur regardless of order");
    assert.equal(lockFork.devices.has(branch1.base.hex), false);
    assert.equal(lockFork.devices.has(branch2.base.hex), false);
  }

  // 8. Multi-vault loop order parity with `main`: with vaults `[vA, vB]` and chains `[logB, logA]` in reverse order,
  //    vault-outer iteration keeps `matched[0] = logA` when no supersede relation exists, and advances to `logB`
  //    when `logB` strictly supersedes `logA`.
  const logA = person("alice", 1000);
  const logB = person("alice", 2000);
  const vA: Vault = signed(
    {
      v: 1 as const, ws: WS, id: "v_01HZZZZZZZZZZZZZZZZZZZZZ1", seq: 0, owner: "alice", name: "VA", members: ["alice"], epoch: 0,
      keys: [{ cert: logA.cert(1000), wrapped: seal(logA.box.pub, fill(6), keyContext(WS, "v_01HZZZZZZZZZZZZZZZZZZZZZ1", 0)) }], at: 1000,
    },
    TAG.vault, logA.signer,
  );
  const vB: Vault = signed(
    {
      v: 1 as const, ws: WS, id: "v_01HZZZZZZZZZZZZZZZZZZZZZ2", seq: 0, owner: "alice", name: "VB", members: ["alice"], epoch: 0,
      keys: [{ cert: logB.cert(2000), wrapped: seal(logB.box.pub, fill(7), keyContext(WS, "v_01HZZZZZZZZZZZZZZZZZZZZZ2", 0)) }], at: 2000,
    },
    TAG.vault, logB.signer,
  );
  const lockMultiVaultNoProof = personalVaultLock({}, WS, sources([logB, logA], { alice: "alice@x.com" }), held([vA, vB], []));
  assert.equal(lockMultiVaultNoProof.persons.get("alice"), logA.genesis, "vault-outer order must preserve logA baseline when no supersede proof exists");

  const vActive: Vault = signed(
    {
      v: 1 as const, ws: WS, id: "v_01HZZZZZZZZZZZZZZZZZZZZZ3", seq: 0, owner: "alice", name: "VActive", members: ["alice"], epoch: 0,
      keys: [{ cert: active.cert(2000), wrapped: seal(active.box.pub, fill(8), keyContext(WS, "v_01HZZZZZZZZZZZZZZZZZZZZZ3", 0)) }], at: 2000,
    },
    TAG.vault, active.signer,
  );
  const lockMultiVaultSupersede = personalVaultLock({}, WS, sources([active, stale], { alice: "alice@x.com" }), held([sharedVault, vActive], []));
  assert.equal(lockMultiVaultSupersede.persons.get("alice"), active.genesis, "vault-outer order still advances from stale to strictly superseding active");
});

test("PersonChains preserves first-seen order on take() and takeDurable() updates and chosen() stays fail-closed against forged v.keys copies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-person-chains-order-"));
  try {
    const appendDev = (chain: Entry[], signer: Key, devLog: Key, devBase: Key, devSigner: Key, label: string, at: number): Entry => {
      const prev = entryHash(chain[chain.length - 1]!);
      const u: Omit<Entry, "sig"> = {
        v: 1, ws: "person:alice", seq: chain.length, prev, at, kind: "device",
        body: { key: devLog.id, id: devBase.hex, label, sign_key: devSigner.id },
      };
      return { ...u, sig: { key: signer.id, alg: "Ed25519", sig: signer.sign(lockBytes(entryHash(u as Entry))) } } as Entry;
    };

    // 1. Live incident repro: incumbent chain B `[phone, desktop]` at index 0, stale chain A `[desktop]` at index 1,
    //    sharing `desktop.signer.id` which signed the personal vault (and desktop never signed on B).
    //    Appending a new device to B via `take()` AND via `takeDurable()` MUST keep order `[B, A]`
    //    both in memory and across reload from disk, and `personalVaultLock` MUST stay on B.
    const desktopLog = ed(), desktopBase = ed(), desktopSigner = ed(), desktopBox = newBoxPair();
    const phone = person("alice", 1000);
    const b1 = appendDev(phone.chain, phone.log, desktopLog, desktopBase, desktopSigner, "desktop", 1100);
    const chainB = [...phone.chain, b1];
    const genB = phone.genesis;

    const a0u: Omit<Entry, "sig"> = {
      v: 1, ws: "person:alice", seq: 0, prev: null, at: 900, kind: "genesis",
      body: { sub: "alice", device: { key: desktopLog.id, id: desktopBase.hex, label: "desktop-stale", sign_key: desktopSigner.id } },
    };
    const a0 = { ...a0u, sig: { key: desktopLog.id, alg: "Ed25519" as const, sig: desktopLog.sign(lockBytes(entryHash(a0u as Entry))) } } as Entry;
    const genA = entryHash(a0);

    const desktopCert: BoxCert = signed({ v: 1 as const, ws: WS, device: desktopBase.hex, box: desktopBox.pub, at: 1150 }, TAG.box, desktopSigner);
    const sharedVault: Vault = signed(
      {
        v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
        keys: [
          { cert: desktopCert, wrapped: seal(desktopBox.pub, fill(21), keyContext(WS, VAULT, 0)) },
          { cert: phone.cert(1160), wrapped: seal(phone.box.pub, fill(21), keyContext(WS, VAULT, 0)) },
        ],
        at: 1200,
      },
      TAG.vault, desktopSigner,
    );

    const pcPath = join(dir, "person-chains.json");
    const pc = new PersonChains(pcPath);
    pc.take(genB, "alice", chainB, WS);
    pc.take(genA, "alice", [a0], WS);
    await pc.written();
    assert.deepEqual(pc.every().map(([g]) => g), [genB, genA], "initial order is [B, A]");

    // Append Android device via `take()` (admin HTTP POST /lock/person path)
    const androidLog = ed(), androidBase = ed(), androidSigner = ed();
    const b2 = appendDev(chainB, phone.log, androidLog, androidBase, androidSigner, "android", 1300);
    pc.take(genB, "alice", [...chainB, b2], WS);
    await pc.written();
    assert.deepEqual(pc.every().map(([g]) => g), [genB, genA], "take() update must preserve [B, A] order in memory");

    // Append a 4th device via `takeDurable()` (presence sync path)
    const tabletLog = ed(), tabletBase = ed(), tabletSigner = ed();
    const b3 = appendDev([...chainB, b2], phone.log, tabletLog, tabletBase, tabletSigner, "tablet", 1400);
    await pc.takeDurable(genB, "alice", [...chainB, b2, b3], WS);
    assert.deepEqual(pc.every().map(([g]) => g), [genB, genA], "takeDurable() update must preserve [B, A] order in memory");

    // Reload from disk and verify persisted JSON key order AND `personalVaultLock` selection
    const reloaded = new PersonChains(pcPath);
    assert.deepEqual(reloaded.every().map(([g]) => g), [genB, genA], "persisted person-chains.json must preserve [B, A] order");
    const known = new Map([["alice", "alice@x.com"]]);
    const st = personalVaultLock({}, WS, {
      chains: reloaded,
      members: { version: () => 0, members: () => known },
    }, held([sharedVault], []));
    assert.equal(st.persons.get("alice"), genB, "personalVaultLock must stay on incumbent B after appending devices");
    assert.equal(st.devices.has(androidBase.hex), true);
    assert.equal(st.devices.has(tabletBase.hex), true);

    // 2. P0 security repro: `[REAL, EVIL]` where EVIL copies victim's `sign_key` and public `v.keys` device certs;
    //    victim appending a device to REAL must NEVER move REAL behind EVIL, AND even when an incumbent chain only
    //    covers a subset of `v.keys` (`[OLD, EVIL]` before NEW arrives or after recovery), EVIL copying all public
    //    `v.keys` pairs MUST NOT hijack `personalVaultLock`.
    const dirSec = mkdtempSync(join(tmpdir(), "sf-person-chains-sec-"));
    try {
      const evilLog = ed(), evilBase = ed(), evilSigner = ed();
      const e0u: Omit<Entry, "sig"> = {
        v: 1, ws: "person:alice", seq: 0, prev: null, at: 9000, kind: "genesis",
        body: { sub: "alice", device: { key: evilLog.id, id: desktopBase.hex, label: "evil-desktop", sign_key: desktopSigner.id } },
      };
      const e0 = { ...e0u, sig: { key: evilLog.id, alg: "Ed25519" as const, sig: evilLog.sign(lockBytes(entryHash(e0u as Entry))) } } as Entry;
      const e1 = appendDev([e0], evilLog, ed(), phone.base, phone.signer, "evil-phone-copy", 9100);
      const e2 = appendDev([e0, e1], evilLog, ed(), evilBase, evilSigner, "attacker-dev", 9200);
      const genEvil = entryHash(e0);
      const chainEvil = [e0, e1, e2];

      // 2a. `[OLD, EVIL]` where OLD only has `desktop` while `sharedVault.keys` has `[desktop, phone]`:
      //     EVIL copies BOTH public certs plus adds `attacker-dev`. Must stay fail-closed on OLD!
      const pcSubset = new PersonChains(join(dirSec, "subset.json"));
      pcSubset.take(genA, "alice", [a0], WS);
      pcSubset.take(genEvil, "alice", chainEvil, WS);
      await pcSubset.written();
      const stSubset = personalVaultLock({}, WS, {
        chains: pcSubset,
        members: { version: () => 0, members: () => known },
      }, held([sharedVault], []));
      assert.equal(stSubset.persons.get("alice"), genA, "forged chain copying public v.keys certs MUST NOT hijack incumbent root");
      assert.equal(stSubset.devices.has(evilBase.hex), false);

      // 2b. `[REAL, EVIL]` where victim appends a new device to REAL via `takeDurable()`:
      //     REAL must stay at index 0 ahead of EVIL and never lose `personalVaultLock` to EVIL.
      const pcSecPath = join(dirSec, "person-chains.json");
      const pcSec = new PersonChains(pcSecPath);
      pcSec.take(genB, "alice", chainB, WS);
      pcSec.take(genEvil, "alice", chainEvil, WS);
      await pcSec.written();

      const legLog = ed(), legBase = ed(), legSigner = ed();
      const r1 = appendDev(chainB, phone.log, legLog, legBase, legSigner, "laptop", 2000);
      await pcSec.takeDurable(genB, "alice", [...chainB, r1], WS);
      const pcSecReload = new PersonChains(pcSecPath);
      assert.deepEqual(pcSecReload.every().map(([g]) => g), [genB, genEvil], "REAL must remain before EVIL after update");
      const stSec = personalVaultLock({}, WS, {
        chains: pcSecReload,
        members: { version: () => 0, members: () => known },
      }, held([sharedVault], []));
      assert.equal(stSec.persons.get("alice"), genB, "EVIL must never hijack incumbent REAL on append");
      assert.equal(stSec.devices.has(evilBase.hex), false);
    } finally {
      rmSync(dirSec, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("chain.retire Phase 1 (Refs #11352): PersonChains quota exclusion, unseen-retired ignore, and personalVaultLock selection", async () => {
  const { PERSON_RECOVERY_GENESIS_TAG, PERSON_RECOVERY_PUB_TAG, PERSON_RECOVERY_SUCCEED_TAG, personRecoveryGenesisDigest, personRecoveryPubDigest, personRecoverySucceedDigest, recoveryWsTag } = await import("../../shared/lock.ts");
  const { personalOwnVaultChains, personalVaultChainPaths, personalVaultChains } = await import("../src/cloud/vault-lock.ts");
  const { CHAINS_A_PERSON, RETIRED_CHAINS_A_PERSON, PersonChains, PersonFull } = await import("../src/mesh/person-chains.ts");

  const mkSolo = (sub: string, label: string, at: number, genRec?: ReturnType<typeof ed>) => {
    const log = ed(), base = ed(), signer = ed(), box = newBoxPair();
    const g0u: Omit<Entry, "sig"> = {
      v: 1, ws: `person:${sub}`, seq: 0, prev: null, at, kind: "genesis",
      body: {
        sub,
        device: { key: log.id, id: base.hex, label, sign_key: signer.id },
        ...(genRec ? { recovery_pub: { pub: genRec.id, sig: signTagged(genRec, PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(sub, log.id, genRec.id)) } } : {}),
      },
    };
    const g0 = { ...g0u, sig: { key: log.id, alg: "Ed25519" as const, sig: log.sign(lockBytes(entryHash(g0u as Entry))) } } as Entry;
    return { log, base, signer, box, g0, genesis: entryHash(g0) };
  };
  const signRetireDev = (sub: string, prev: Entry, logKey: ReturnType<typeof ed>, at: number, successor?: string): Entry => {
    const u: Omit<Entry, "sig"> = {
      v: 1, ws: `person:${sub}`, seq: prev.seq + 1, prev: entryHash(prev), at, kind: "chain.retire",
      body: { by: "device", ...(successor !== undefined ? { successor } : {}) },
    };
    return { ...u, sig: { key: logKey.id, alg: "Ed25519" as const, sig: logKey.sign(lockBytes(entryHash(u as Entry))) } } as Entry;
  };
  const signTagged = (k: ReturnType<typeof ed>, tag: string, digest: string) =>
    k.sign(Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]));

  // 1. Quota exclusion & unseen-retired ignore in PersonChains
  const pc = new PersonChains(null);
  const created: ReturnType<typeof mkSolo>[] = [];
  for (let i = 0; i < CHAINS_A_PERSON; i++) {
    const c = mkSolo("alice", `d-${i}`, 1000 + i * 10);
    created.push(c);
    pc.take(c.genesis, "alice", [c.g0], WS);
  }
  // At cap: a 9th active chain throws PersonFull
  const extra1 = mkSolo("alice", "extra-1", 2000);
  assert.throws(() => pc.take(extra1.genesis, "alice", [extra1.g0], WS), PersonFull);

  // Unseen already-retired chain at cap is silently ignored (not persisted, on=true, no PersonFull)
  const unseen = mkSolo("alice", "unseen", 2050);
  const unseenRet = signRetireDev("alice", unseen.g0, unseen.log, 2060);
  const resIgnore = pc.take(unseen.genesis, "alice", [unseen.g0, unseenRet], WS, true);
  assert.equal(resIgnore.on, true);
  assert.equal(resIgnore.taken, 0);
  assert.equal(pc.kept(unseen.genesis), null, "unseen retired chain must not be persisted");

  // Retiring an ALREADY-KEPT chain succeeds past cap and frees a quota slot
  const ret0 = signRetireDev("alice", created[0]!.g0, created[0]!.log, 2100);
  const resRet = pc.take(created[0]!.genesis, "alice", [created[0]!.g0, ret0], WS);
  assert.equal(resRet.on, true);
  assert.equal(pc.kept(created[0]!.genesis)?.length, 2);
  // Now the 9th active chain fits cleanly without PersonFull!
  const resExtra = pc.take(extra1.genesis, "alice", [extra1.g0], WS);
  assert.equal(resExtra.on, true);
  assert.equal(pc.kept(extra1.genesis)?.length, 1);

  // Workspace-bound unseen retired chain IS still kept (so linear/state4 doesn't loop on needs)
  const boundUnseen = mkSolo("alice", "bound-retired", 2200);
  const boundRet = signRetireDev("alice", boundUnseen.g0, boundUnseen.log, 2210);
  pc.boundIn = (_ws, g, sub) => sub === "alice" && g === boundUnseen.genesis;
  pc.take(boundUnseen.genesis, "alice", [boundUnseen.g0, boundRet], WS);
  assert.equal(pc.kept(boundUnseen.genesis)?.length, 2, "workspace-bound unseen retired chain must be kept");

  // 1b. Non-evicting bounded retired storage (Opus P1-B & Astra P1-2): creating & retiring 32 chains keeps ALL 32 permanently
  //     (never evicting tombstones so old prefixes can never resurrect), and a 33rd new genesis hits PersonFull!
  const pcCap = new PersonChains(null);
  const retGens: { genesis: string; g0: Entry }[] = [];
  for (let i = 0; i < RETIRED_CHAINS_A_PERSON; i++) {
    const c = mkSolo("bob", `ret-${i}`, 3000 + i * 10);
    pcCap.take(c.genesis, "bob", [c.g0], WS);
    pcCap.take(c.genesis, "bob", [c.g0, signRetireDev("bob", c.g0, c.log, 3005 + i * 10)], WS);
    retGens.push({ genesis: c.genesis, g0: c.g0 });
  }
  assert.equal(pcCap.of("bob").length, RETIRED_CHAINS_A_PERSON, "all 32 retired chains retained without eviction");
  const extra33 = mkSolo("bob", "ret-33", 3900);
  assert.throws(() => pcCap.take(extra33.genesis, "bob", [extra33.g0], WS), PersonFull, "33rd genesis past retired cap hits PersonFull");
  // Replaying old pre-retire prefix of the oldest retired chain NEVER resurrects it!
  pcCap.take(retGens[0]!.genesis, "bob", [retGens[0]!.g0], WS, true);
  assert.equal(pcCap.kept(retGens[0]!.genesis)?.length, 2, "oldest retired chain stays retired and is never resurrected");

  // 1c. Arrival-order convergence (Opus P1-2 & Astra P1-3): seed k1 with [g0], accept [g0, retConv] (verifying length=2!),
  //     then deliver [g0, addD2] -> BOTH k1 and k2 converge to [g0, addD2] (weight 1 > weight 0)!
  const convA = mkSolo("carol", "A", 4000);
  const convD2 = ed(), convD2Base = ed(), convD2Signer = ed();
  const addD2U: Omit<Entry, "sig"> = {
    v: 1, ws: "person:carol", seq: 1, prev: convA.genesis, at: 4010, kind: "device",
    body: { key: convD2.id, id: convD2Base.hex, label: "D2", sign_key: convD2Signer.id },
  };
  const addD2 = { ...addD2U, sig: { key: convA.log.id, alg: "Ed25519" as const, sig: convA.log.sign(lockBytes(entryHash(addD2U as Entry))) } } as Entry;
  const retConv = signRetireDev("carol", convA.g0, convA.log, 4015);
  const k1 = new PersonChains(null);
  const k2 = new PersonChains(null);
  k1.take(convA.genesis, "carol", [convA.g0], WS);
  k1.take(convA.genesis, "carol", [convA.g0, retConv], WS);
  assert.equal(k1.kept(convA.genesis)?.length, 2, "k1 must genuinely accept chain.retire before competing branch arrives");
  k1.take(convA.genesis, "carol", [convA.g0, addD2], WS, true);
  k2.take(convA.genesis, "carol", [convA.g0, addD2], WS, true);
  k2.take(convA.genesis, "carol", [convA.g0, retConv], WS, true);
  assert.deepEqual(k1.kept(convA.genesis), [convA.g0, addD2], "retire-first keeper converges to active addD2");
  assert.deepEqual(k2.kept(convA.genesis), [convA.g0, addD2], "add-first keeper stays on active addD2");

  // 1d. Opus R3 P1: global recovery dominance at higher fork depth — stolen D2 forks ONE LEVEL HIGHER (dAdd2 -> remove D1)
  //     while honest 24-word genesis recovery key retires at dAdd3 -> BOTH arrival orders converge to recovery retire!
  const recKey = ed();
  const daveA = mkSolo("dave", "D1", 5000, recKey);
  const daveD2 = ed(), daveD2Base = ed(), daveD2Signer = ed();
  const daveD3 = ed(), daveD3Base = ed(), daveD3Signer = ed();
  const dAdd2U: Omit<Entry, "sig"> = { v: 1, ws: "person:dave", seq: 1, prev: daveA.genesis, at: 5010, kind: "device", body: { key: daveD2.id, id: daveD2Base.hex, label: "D2", sign_key: daveD2Signer.id } };
  const dAdd2 = { ...dAdd2U, sig: { key: daveA.log.id, alg: "Ed25519" as const, sig: daveA.log.sign(lockBytes(entryHash(dAdd2U as Entry))) } } as Entry;
  const dAdd3U: Omit<Entry, "sig"> = { v: 1, ws: "person:dave", seq: 2, prev: entryHash(dAdd2), at: 5020, kind: "device", body: { key: daveD3.id, id: daveD3Base.hex, label: "D3", sign_key: daveD3Signer.id } };
  const dAdd3 = { ...dAdd3U, sig: { key: daveA.log.id, alg: "Ed25519" as const, sig: daveA.log.sign(lockBytes(entryHash(dAdd3U as Entry))) } } as Entry;
  const dRemD1U: Omit<Entry, "sig"> = { v: 1, ws: "person:dave", seq: 2, prev: entryHash(dAdd2), at: 5022, kind: "device.remove", body: { key: daveA.log.id } };
  const dRemD1 = { ...dRemD1U, sig: { key: daveD2.id, alg: "Ed25519" as const, sig: daveD2.sign(lockBytes(entryHash(dRemD1U as Entry))) } } as Entry;
  const dRetRecU: Omit<Entry, "sig"> = { v: 1, ws: "person:dave", seq: 3, prev: entryHash(dAdd3), at: 5035, kind: "chain.retire", body: { by: "recovery" } };
  const dRetRec = { ...dRetRecU, sig: { key: recKey.id, alg: "Ed25519" as const, sig: recKey.sign(lockBytes(entryHash(dRetRecU as Entry))) } } as Entry;
  const kr1 = new PersonChains(null);
  const kr2 = new PersonChains(null);
  kr1.take(daveA.genesis, "dave", [daveA.g0, dAdd2], WS);
  kr1.take(daveA.genesis, "dave", [daveA.g0, dAdd2, dAdd3, dRetRec], WS, true);
  kr1.take(daveA.genesis, "dave", [daveA.g0, dAdd2, dRemD1], WS, true);
  kr2.take(daveA.genesis, "dave", [daveA.g0, dAdd2, dRemD1], WS, true);
  kr2.take(daveA.genesis, "dave", [daveA.g0, dAdd2, dAdd3, dRetRec], WS, true);
  assert.deepEqual(kr1.kept(daveA.genesis), [daveA.g0, dAdd2, dAdd3, dRetRec], "higher-level stolen removal cannot undo recovery retire");
  assert.deepEqual(kr2.kept(daveA.genesis), [daveA.g0, dAdd2, dAdd3, dRetRec], "recovery retire overrides higher-level stolen removal");

  // 2. personalVaultLock selection with retired chains
  const known = new Map([["alice", "alice@example.com"]]);
  const srcOf = (chains: [string, unknown[]][]) => ({
    chains: { version: () => 1, every: () => chains },
    members: { version: () => 1, members: () => known },
  });

  // 2a. All chains retired -> fail closed (0 devices, omitted from personalVaultChains)
  const soloA = mkSolo("alice", "A", 1000);
  const soloARet = [soloA.g0, signRetireDev("alice", soloA.g0, soloA.log, 1050)];
  const stAllRet = personalVaultLock({}, WS, srcOf([[soloA.genesis, soloARet]]));
  assert.equal(stAllRet.persons.has("alice"), false, "all-retired omits member from persons");
  assert.equal(stAllRet.devices.size, 0, "all-retired emits 0 devices");
  assert.deepEqual(personalVaultChains(WS, srcOf([[soloA.genesis, soloARet]])), {});
  assert.equal(personalOwnVaultChains(WS, srcOf([[soloA.genesis, soloARet]]), "alice").length, 1, "ownChains still returns retired chain for historical verification");

  // 2b. Old chain A signed the vault and is now retired; unrelated active chain B (no 24-word edge, no vault of its own)
  //     MUST NOT hijack A's vault trust anchor (Astra P1-2 -> fail closed!), while no-vault workspaces select B and a new vault signed by B selects B.
  const soloB = mkSolo("alice", "B", 1100);
  const vByA: Vault = signed(
    {
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
      keys: [{ cert: signed({ v: 1 as const, ws: WS, device: soloA.base.hex, box: soloA.box.pub, at: 1010 }, TAG.box, soloA.signer), wrapped: seal(soloA.box.pub, fill(21), keyContext(WS, VAULT, 0)) }],
      at: 1020,
    },
    TAG.vault, soloA.signer,
  );
  const stIndep = personalVaultLock({}, WS, srcOf([[soloA.genesis, soloARet], [soloB.genesis, [soloB.g0]]]), held([vByA], []));
  assert.equal(stIndep.persons.has("alice"), false, "retired vault signer must fail closed without 24-word succession");
  assert.equal(stIndep.devices.size, 0);
  // Astra R2 P0: even if an active EVIL chain copies retired A's public `sign_key`, incumbent A (retired) still anchors vByA -> fail closed!
  const evilLog = ed(), evilBase = ed();
  const evilG0u: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 0, prev: null, at: 1200, kind: "genesis",
    body: { sub: "alice", device: { key: evilLog.id, id: evilBase.hex, label: "EVIL", sign_key: soloA.signer.id } },
  };
  const evilG0 = { ...evilG0u, sig: { key: evilLog.id, alg: "Ed25519" as const, sig: evilLog.sign(lockBytes(entryHash(evilG0u as Entry))) } } as Entry;
  const stEvilCopy = personalVaultLock({}, WS, srcOf([[soloA.genesis, soloARet], [entryHash(evilG0), [evilG0]]]), held([vByA], []));
  assert.equal(stEvilCopy.persons.has("alice"), false, "Astra R2 P0: active EVIL copying retired A's sign_key must NEVER hijack vByA");
  assert.equal(stEvilCopy.devices.size, 0);
  // With no vault/box anchor yet, active B is selected cleanly:
  const stNoVault = personalVaultLock({}, WS, srcOf([[soloA.genesis, soloARet], [soloB.genesis, [soloB.g0]]]));
  assert.equal(stNoVault.persons.get("alice"), soloB.genesis, "unanchored workspace selects active B over retired A");
  assert.equal(stNoVault.devices.has(soloB.base.hex), true);
  // Once B signs a vault of its own, active B is selected:
  const vByB: Vault = signed(
    {
      v: 1 as const, ws: WS, id: "01VAULTB000000000000000000", seq: 0, owner: "alice", name: "Personal B", members: ["alice"], epoch: 0,
      keys: [{ cert: signed({ v: 1 as const, ws: WS, device: soloB.base.hex, box: soloB.box.pub, at: 1110 }, TAG.box, soloB.signer), wrapped: seal(soloB.box.pub, fill(22), keyContext(WS, "01VAULTB000000000000000000", 0)) }],
      at: 1120,
    },
    TAG.vault, soloB.signer,
  );
  const stNewVault = personalVaultLock({}, WS, srcOf([[soloA.genesis, soloARet], [soloB.genesis, [soloB.g0]]]), held([vByA, vByB], []));
  assert.equal(stNewVault.persons.get("alice"), soloB.genesis, "active chain B matching own vault is selected");

  // 2c. Old chain A signed the vault and is retired (by immutable genesis recovery key); 24-word successor B (active) MUST beat newer rogue active chain C!
  const rec = ed();
  const t = recoveryWsTag("alice", WS);
  const soloARec = mkSolo("alice", "A-rec", 1000, rec);
  const vByARec: Vault = signed(
    {
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0,
      keys: [{ cert: signed({ v: 1 as const, ws: WS, device: soloARec.base.hex, box: soloARec.box.pub, at: 1010 }, TAG.box, soloARec.signer), wrapped: seal(soloARec.box.pub, fill(21), keyContext(WS, VAULT, 0)) }],
      at: 1020,
    },
    TAG.vault, soloARec.signer,
  );
  const aPinU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: soloARec.genesis, at: 1010, kind: "device",
    body: {
      key: soloARec.log.id, id: soloARec.base.hex, label: "A-rec", sign_key: soloARec.signer.id,
      recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest("alice", t, soloARec.genesis, rec.id)) },
    },
  };
  const aPin = { ...aPinU, sig: { key: soloARec.log.id, alg: "Ed25519" as const, sig: soloARec.log.sign(lockBytes(entryHash(aPinU as Entry))) } } as Entry;
  const aRetRecU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(aPin), at: 1050, kind: "chain.retire",
    body: { by: "recovery", successor: soloB.genesis },
  };
  const aRetRec = { ...aRetRecU, sig: { key: rec.id, alg: "Ed25519" as const, sig: rec.sign(lockBytes(entryHash(aRetRecU as Entry))) } } as Entry;
  const bSucU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 1, prev: soloB.genesis, at: 1110, kind: "device",
    body: {
      key: soloB.log.id, id: soloB.base.hex, label: "B", sign_key: soloB.signer.id,
      recovery_pub: { t, pub: rec.id, sig: signTagged(rec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest("alice", t, soloB.genesis, rec.id)) },
      recovery_succeeds: { t, roots: [{ root: soloARec.genesis, sig: signTagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest("alice", t, soloARec.genesis, soloB.genesis)) }] },
    },
  };
  const bSuc = { ...bSucU, sig: { key: soloB.log.id, alg: "Ed25519" as const, sig: soloB.log.sign(lockBytes(entryHash(bSucU as Entry))) } } as Entry;
  const rogueC = mkSolo("alice", "C-rogue", 9999);
  const chainsRec: [string, unknown[]][] = [
    [soloARec.genesis, [soloARec.g0, aPin, aRetRec]],
    [soloB.genesis, [soloB.g0, bSuc]],
    [rogueC.genesis, [rogueC.g0]],
  ];
  const stRec = personalVaultLock({}, WS, srcOf(chainsRec), held([vByARec], []));
  assert.equal(stRec.persons.get("alice"), soloB.genesis, "24-word succession through retired A must pick B over newer rogue C");
  assert.equal(stRec.devices.has(rogueC.base.hex), false);
  const paths = personalVaultChainPaths(WS, srcOf(chainsRec), held([vByARec], []));
  assert.equal(paths.alice?.length, 1, "chainPaths still carries retired predecessor A for A -> B verification");
  assert.equal(entryHash(paths.alice![0]![0] as Entry), soloARec.genesis);

  // 2d. Astra R3 P1-1: when current successor B is retired while superseded predecessor A is still active (A -> B_retired),
  //     retiring B MUST FAIL CLOSED (0 devices) and MUST NEVER re-authorize superseded predecessor A!
  const bRetU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(bSuc), at: 1200, kind: "chain.retire",
    body: { by: "device" },
  };
  const bRet = { ...bRetU, sig: { key: soloB.log.id, alg: "Ed25519" as const, sig: soloB.log.sign(lockBytes(entryHash(bRetU as Entry))) } } as Entry;
  const chainsBRet: [string, unknown[]][] = [
    [soloARec.genesis, [soloARec.g0, aPin]],
    [soloB.genesis, [soloB.g0, bSuc, bRet]],
  ];
  const stBRetAnchoredB = personalVaultLock({}, WS, srcOf(chainsBRet), held([vByB], []));
  assert.equal(stBRetAnchoredB.persons.has("alice"), false, "retiring current vault root B must NOT re-authorize superseded predecessor A");
  assert.equal(stBRetAnchoredB.devices.size, 0);
  const stBRetAnchoredA = personalVaultLock({}, WS, srcOf(chainsBRet), held([vByARec], []));
  assert.equal(stBRetAnchoredA.persons.has("alice"), false, "retiring terminal successor B must fail closed even when vault was signed by A");
  assert.equal(stBRetAnchoredA.devices.size, 0);

  // 2e. Astra R4 P2: mutual cyclic succession `A <-> B` where `B` is retired (no terminal sink in component) MUST fail closed!
  const aBackSucU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:alice", seq: 2, prev: entryHash(aPin), at: 1150, kind: "device",
    body: {
      key: soloARec.log.id, id: soloARec.base.hex, label: "A-rec", sign_key: soloARec.signer.id,
      recovery_succeeds: { t, roots: [{ root: soloB.genesis, sig: signTagged(rec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest("alice", t, soloB.genesis, soloARec.genesis)) }] },
    },
  };
  const aBackSuc = { ...aBackSucU, sig: { key: soloARec.log.id, alg: "Ed25519" as const, sig: soloARec.log.sign(lockBytes(entryHash(aBackSucU as Entry))) } } as Entry;
  const chainsCycle: [string, unknown[]][] = [
    [soloARec.genesis, [soloARec.g0, aPin, aBackSuc]],
    [soloB.genesis, [soloB.g0, bSuc, bRet]],
  ];
  const stCycle = personalVaultLock({}, WS, srcOf(chainsCycle), held([vByB], []));
  assert.equal(stCycle.persons.has("alice"), false, "cyclic succession A <-> B_retired must fail closed (0 devices)");
  assert.equal(stCycle.devices.size, 0);

  // 2f. Completion review P2-5: `chain.retire { successor: B }` advances vault-lock forward from A to active B,
  //     fails closed when B is also retired, and is FORWARD-ONLY so an attacker's `EVIL1 (successor: A) -> EVIL2`
  //     can NEVER bridge into honest active chain A's component!
  const succA = mkSolo("frank", "A", 1000);
  const succB = mkSolo("frank", "B", 1100);
  const retAtoB = signRetireDev("frank", succA.g0, succA.log, 1150, succB.genesis);
  const vFrankA: Vault = signed(
    {
      v: 1 as const, ws: WS, id: VAULT, seq: 0, owner: "frank", name: "Personal", members: ["frank"], epoch: 0,
      keys: [{ cert: signed({ v: 1 as const, ws: WS, device: succA.base.hex, box: succA.box.pub, at: 1010 }, TAG.box, succA.signer), wrapped: seal(succA.box.pub, fill(29), keyContext(WS, VAULT, 0)) }],
      at: 1020,
    },
    TAG.vault, succA.signer,
  );
  const srcFrank = (chains: [string, unknown[]][]) => ({
    chains: { version: () => 1, every: () => chains },
    members: { version: () => 1, members: () => new Map([["frank", "frank@example.com"]]) },
  });
  const stSucc = personalVaultLock({}, WS, srcFrank([[succA.genesis, [succA.g0, retAtoB]], [succB.genesis, [succB.g0]]]), held([vFrankA], []));
  assert.equal(stSucc.persons.get("frank"), succB.genesis, "vault-lock advances forward along retired A -> successor B");
  assert.equal(stSucc.devices.has(succB.base.hex), true);
  // If B is also retired with no successor, fails closed (0 devices)
  const retB = signRetireDev("frank", succB.g0, succB.log, 1200);
  const stSuccBothRet = personalVaultLock({}, WS, srcFrank([[succA.genesis, [succA.g0, retAtoB]], [succB.genesis, [succB.g0, retB]]]), held([vFrankA], []));
  assert.equal(stSuccBothRet.persons.has("frank"), false, "A (successor: B) -> B_retired must fail closed");
  assert.equal(stSuccBothRet.devices.size, 0);
  // Anti-hijack: attacker creates EVIL1 (retired, successor: succA) + EVIL2 (recovery_succeeds: EVIL1); active succA MUST stay chosen!
  const evilRec = ed();
  const evil1 = mkSolo("frank", "evil1", 1500);
  const evil2 = mkSolo("frank", "evil2", 1600);
  const tFrank = recoveryWsTag("frank", WS);
  const evil1PinU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:frank", seq: 1, prev: evil1.genesis, at: 1510, kind: "device",
    body: {
      key: evil1.log.id, id: evil1.base.hex, label: "evil1", sign_key: evil1.signer.id,
      recovery_pub: { t: tFrank, pub: evilRec.id, sig: signTagged(evilRec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest("frank", tFrank, evil1.genesis, evilRec.id)) },
    },
  };
  const evil1Pin = { ...evil1PinU, sig: { key: evil1.log.id, alg: "Ed25519" as const, sig: evil1.log.sign(lockBytes(entryHash(evil1PinU as Entry))) } } as Entry;
  const evil1RetU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:frank", seq: 2, prev: entryHash(evil1Pin), at: 1520, kind: "chain.retire",
    body: { by: "device", successor: succA.genesis },
  };
  const evil1Ret = { ...evil1RetU, sig: { key: evil1.log.id, alg: "Ed25519" as const, sig: evil1.log.sign(lockBytes(entryHash(evil1RetU as Entry))) } } as Entry;
  const evil2SucU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:frank", seq: 1, prev: evil2.genesis, at: 1610, kind: "device",
    body: {
      key: evil2.log.id, id: evil2.base.hex, label: "evil2", sign_key: evil2.signer.id,
      recovery_pub: { t: tFrank, pub: evilRec.id, sig: signTagged(evilRec, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest("frank", tFrank, evil2.genesis, evilRec.id)) },
      recovery_succeeds: { t: tFrank, roots: [{ root: evil1.genesis, sig: signTagged(evilRec, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest("frank", tFrank, evil1.genesis, evil2.genesis)) }] },
    },
  };
  const evil2Suc = { ...evil2SucU, sig: { key: evil2.log.id, alg: "Ed25519" as const, sig: evil2.log.sign(lockBytes(entryHash(evil2SucU as Entry))) } } as Entry;
  const stAntiHijack = personalVaultLock(
    {}, WS,
    srcFrank([[succA.genesis, [succA.g0]], [evil1.genesis, [evil1.g0, evil1Pin, evil1Ret]], [evil2.genesis, [evil2.g0, evil2Suc]]]),
    held([vFrankA], []),
  );
  assert.equal(stAntiHijack.persons.get("frank"), succA.genesis, "unilateral successor pointer from EVIL1 into active A MUST NOT pull EVIL2 into A's component");
  assert.equal(stAntiHijack.devices.has(evil2.base.hex), false);

  // 3. Opus R5 P1 + Astra R5 P1-3: a compromised device injecting a `ws {t, h}` commitment (at the same parent
  //    OR higher fork depth) MUST NOT block genesis recovery retirement or cause arrival-order divergence across stations.
  const wsSolo = mkSolo("eve", "E1", 2000, rec);
  const wsD2 = ed();
  const wsAdd2U: Omit<Entry, "sig"> = {
    v: 1, ws: "person:eve", seq: 1, prev: wsSolo.genesis, at: 2010, kind: "device",
    body: { key: wsD2.id, id: ed().hex, label: "E2" },
  };
  const wsAdd2 = { ...wsAdd2U, sig: { key: wsSolo.log.id, alg: "Ed25519" as const, sig: wsSolo.log.sign(lockBytes(entryHash(wsAdd2U as Entry))) } } as Entry;
  const thiefWsU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:eve", seq: 2, prev: entryHash(wsAdd2), at: 2020, kind: "ws",
    body: { t: "ab".repeat(32), h: "cd".repeat(32) },
  };
  const thiefWs = { ...thiefWsU, sig: { key: wsD2.id, alg: "Ed25519" as const, sig: wsD2.sign(lockBytes(entryHash(thiefWsU as Entry))) } } as Entry;
  const retSameParentU: Omit<Entry, "sig"> = {
    v: 1, ws: "person:eve", seq: 2, prev: entryHash(wsAdd2), at: 2025, kind: "chain.retire",
    body: { by: "recovery" },
  };
  const retSameParent = { ...retSameParentU, sig: { key: rec.id, alg: "Ed25519" as const, sig: rec.sign(lockBytes(entryHash(retSameParentU as Entry))) } } as Entry;
  const thiefBranch = [wsSolo.g0, wsAdd2, thiefWs];
  const retireBranch = [wsSolo.g0, wsAdd2, retSameParent];
  assert.equal(preservesRevocations(thiefBranch, retireBranch, entryHash), true, "recovery retire overrides thief ws branch");
  assert.equal(preservesRevocations(retireBranch, thiefBranch, entryHash), false, "thief ws branch cannot undo recovery retire");
  const stWsFirst = new PersonChains(null);
  stWsFirst.take(wsSolo.genesis, "eve", [wsSolo.g0, wsAdd2], WS, true);
  stWsFirst.take(wsSolo.genesis, "eve", thiefBranch, WS, true);
  stWsFirst.take(wsSolo.genesis, "eve", retireBranch, WS, true);
  const stRetFirst = new PersonChains(null);
  stRetFirst.take(wsSolo.genesis, "eve", [wsSolo.g0, wsAdd2], WS, true);
  stRetFirst.take(wsSolo.genesis, "eve", retireBranch, WS, true);
  stRetFirst.take(wsSolo.genesis, "eve", thiefBranch, WS, true);
  assert.deepEqual(
    stWsFirst.kept(wsSolo.genesis)?.map((e) => entryHash(e as Entry)),
    stRetFirst.kept(wsSolo.genesis)?.map((e) => entryHash(e as Entry)),
    "stations converge identically regardless of thief-ws vs recovery-retire arrival order",
  );
  assert.equal((stWsFirst.kept(wsSolo.genesis)?.at(-1) as Entry | undefined)?.kind, "chain.retire");
});

test("vaultRefusalCode maps 'lock is retired' and 'this personal lock has been retired' under personal lock to station.refused.vault.personalLockRetired", () => {
  assert.deepEqual(
    vaultRefusalCode("vault_invalid", "lock is retired", { personal: true }),
    { key: "station.refused.vault.personalLockRetired" },
  );
  assert.deepEqual(
    vaultRefusalCode("vault_invalid", "this personal lock has been retired", { personal: true }),
    { key: "station.refused.vault.personalLockRetired" },
  );
  assert.equal(vaultRefusalCode("vault_invalid", "lock is retired", { personal: false }), undefined);
});

test("PUT /vault/boxes rejects far-future BoxCert.at past 300s skew and accepts in-skew timestamp", async () => {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const dev = ed();
  const signer = ed();
  const box = newBoxPair();

  const nowSec = 1_700_000_000;
  const gBase = {
    v: 1 as const,
    ws: "person:alice",
    seq: 0,
    prev: null,
    at: nowSec - 10,
    kind: "genesis",
    body: { sub: "alice", device: { key: dev.id, id: dev.hex, label: "Mac", sign_key: signer.id } },
  } as Omit<Entry, "sig">;
  const g = { ...gBase, sig: { key: dev.id, alg: "Ed25519" as const, sig: dev.sign(lockBytes(entryHash(gBase as Entry))) } } as Entry;
  const chains = [[entryHash(g), [g]] as [string, unknown[]]];
  const sources = {
    chains: { version: () => 1, every: () => chains },
    members: { version: () => 1, members: () => new Map([["alice", "alice@example.com"]]) },
  };
  const owner = {};
  const lock = (): LockState =>
    personalVaultLock(owner, WS, sources, {
      version: () => vaults.version(),
      vaults: (w) => vaults.vaults(w),
      boxes: (w) => vaults.boxes(w),
      certOk: (l, c) => certOk(l, c) === null,
    });

  const put = vaultRoutes({ vaults, lock, now: () => nowSec * 1000 })
    .find((x) => x.method === "PUT" && x.pattern.test("/vault/boxes"))!;
  const viewer = { sub: "alice", workspace: WS, email: "alice@example.com", name: "Alice", role: "member", device: dev.hex };

  // Far-future timestamp (+301s) MUST be refused 400
  const futureCert = signed({ v: 1 as const, ws: WS, device: dev.hex, box: box.pub, at: nowSec + 301 }, TAG.box, signer);
  const rFuture = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(futureCert)), viewer, lang: "en" } as never, []);
  assert.equal(rFuture.status, 400);
  assert.ok(rFuture.body.toString().includes("too far in the future"));

  // In-skew timestamp (+120s) MUST be accepted 200
  const okCert = signed({ v: 1 as const, ws: WS, device: dev.hex, box: box.pub, at: nowSec + 120 }, TAG.box, signer);
  const rOk = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(okCert)), viewer, lang: "en" } as never, []);
  assert.equal(rOk.status, 200);
});

test("unauthenticated foreign-root PUT /vault/boxes cannot hijack pending #unsaved vault_requests (P0-5 #5)", async () => {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const aliceDev = ed();
  const aliceSigner = ed();
  const aliceBox = newBoxPair();
  const attackerDev = ed();
  const attackerSigner = ed();
  const attackerBox = newBoxPair();

  const nowSec = 1_700_000_000;
  const gBase = {
    v: 1 as const,
    ws: "person:alice",
    seq: 0,
    prev: null,
    at: nowSec - 10,
    kind: "genesis",
    body: { sub: "alice", device: { key: aliceDev.id, id: aliceDev.hex, label: "Alice Mac", sign_key: aliceSigner.id } },
  } as Omit<Entry, "sig">;
  const g = { ...gBase, sig: { key: aliceDev.id, alg: "Ed25519" as const, sig: aliceDev.sign(lockBytes(entryHash(gBase as Entry))) } } as Entry;
  const chains = [[entryHash(g), [g]] as [string, unknown[]]];
  const sources = {
    chains: { version: () => 1, every: () => chains },
    members: { version: () => 1, members: () => new Map([["alice", "alice@example.com"]]) },
  };
  const owner = {};
  const lock = (): LockState =>
    personalVaultLock(owner, WS, sources, {
      version: () => vaults.version(),
      vaults: (w) => vaults.vaults(w),
      boxes: (w) => vaults.boxes(w),
      certOk: (l, c) => certOk(l, c) === null,
    });

  const secrets = new Secrets({
    db,
    vaults,
    data: ".",
    now: () => nowSec * 1000,
    home: () => WS,
    lock: () => lock(),
    hub: { store: { subscribe() {}, getSession() { return {}; } } } as never,
    proxy: {} as never,
    plain: {} as never,
  });
  try {
    const saveReq = {
      id: "req-unsaved-1",
      ws: WS,
      vault: "",
      item: "",
      session: "s-1",
      chat: "",
      mode: "env",
      reason: "save",
      box: "",
      owner: "alice@example.com",
      status: "pending",
      save: { name: "Stripe Key", kind: "token", about: "prod" },
      at: nowSec,
    };
    db.prepare("INSERT INTO vault_requests (ws, id, session, status, body) VALUES (?, ?, ?, ?, ?)")
      .run(WS, saveReq.id, saveReq.session, saveReq.status, JSON.stringify(saveReq));
    secrets.carry({
      keeper: { boxes: [], held: [], pool: [] },
      unsaved: [["req-unsaved-1", { value: "sk_live_super_secret_000" }, [{ ws: WS, owner: "alice@example.com" }]]],
    });

    const put = vaultRoutes({ vaults, lock, now: () => nowSec * 1000, boxed: (l, c) => secrets.boxed(l, c) })
      .find((x) => x.method === "PUT" && x.pattern.test("/vault/boxes"))!;

    const attackerViewer = { sub: "alice", workspace: WS, email: "alice@example.com", name: "Alice", role: "member", device: attackerDev.hex };
    const attackerCert = signed({ v: 1 as const, ws: WS, device: attackerDev.hex, box: attackerBox.pub, at: nowSec }, TAG.box, attackerSigner);
    const rAttacker = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(attackerCert)), viewer: attackerViewer, lang: "en" } as never, []);
    assert.equal(rAttacker.status, 400, "foreign-root PUT /vault/boxes must be rejected");
    const reqAfterAttack = secrets.pending(WS, lock(), { sub: "alice", email: "alice@example.com" }).find((r) => r.id === "req-unsaved-1");
    assert.equal(reqAfterAttack?.sealed?.some((s) => s.box === attackerBox.pub) ?? false, false, "pending #unsaved secret MUST NOT be sealed to foreign-root attacker");

    const aliceViewer = { sub: "alice", workspace: WS, email: "alice@example.com", name: "Alice", role: "member", device: aliceDev.hex };
    const aliceCert = signed({ v: 1 as const, ws: WS, device: aliceDev.hex, box: aliceBox.pub, at: nowSec }, TAG.box, aliceSigner);
    const rAlice = await put.handle({ method: "PUT", path: "/vault/boxes", query: [], headers: {}, body: Buffer.from(JSON.stringify(aliceCert)), viewer: aliceViewer, lang: "en" } as never, []);
    assert.equal(rAlice.status, 200, "authorized Alice PUT /vault/boxes must succeed");
    const reqAfterAlice = secrets.pending(WS, lock(), { sub: "alice", email: "alice@example.com" }).find((r) => r.id === "req-unsaved-1");
    assert.equal(reqAfterAlice?.sealed?.some((s) => s.box === aliceBox.pub), true, "authorized Alice device receives sealed #unsaved secret");
    assert.equal(reqAfterAlice?.sealed?.some((s) => s.box === attackerBox.pub), false, "attacker still has no sealed copy");
  } finally {
    secrets.close();
  }
});
