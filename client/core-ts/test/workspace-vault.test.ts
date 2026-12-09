// Shared workspace vaults (PR B: client/core-ts): creation permissions, non-safe-mode teammate chain folding & role
// merging, member management (add / remove + rekey), admin collaboration & owner takeover, pairing handover of both
// personal and workspace vaults, shared secret_save / explicit target vault approval, and personal-only isolation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { conformTy } from "../src/conform.ts";
import { CoreError, HostError } from "../src/error.ts";
import { type Entry, Signer, entryHash, next } from "../src/lock.ts";
import { bodyHash, wsTag } from "../src/lock-moved.ts";
import { PERSONAL_KEY, crypto as personCrypto } from "../src/personal-lock.ts";
import type { HttpRequest } from "../src/host.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type BoxCert, type Item, type Request, type Vault, TAG, boxPublic, decrypt, itemContext, keyContext, openSeal,
  rulesCrypto, saveContext, sealWith, sign, signedOk,
} from "../src/vault/crypto.ts";
import {
  BOX_KEY, askAnswers, handoverForApproved, lastBoxAtAs, needsBoxForHandover, pairBoxCerts, takeHanded, vaultAsks, vaultCome, vaultsView, waitingAs,
} from "../src/views/vault.ts";
import { signerKnown, stateOf } from "../src/views/lock.ts";
import { account, call, subscribe } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { base, started, stationReplies, status } from "./station-fixture.ts";
// @ts-ignore: the MoonBit build's JS, untyped
import * as rules from "../../../rules/js/rules.js";

const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

function edKey(seed: Uint8Array) {
  const id = `ed25519:${hex(ed25519.getPublicKey(seed))}`;
  return { id, hex: hex(ed25519.getPublicKey(seed)), signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)) };
}

function lockEntry(e: ReturnType<typeof next>, by: ReturnType<typeof edKey>): Entry {
  return { ...e, sig: { key: by.id, alg: "Ed25519", sig: by.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(e))])) } };
}

/// Builds a valid 1-entry personal lock chain for `sub` with one app device (`devId`, `signKey`).
function makePersonalChain(sub: string, devId: string, personalSeed: Uint8Array, signKeyId: string, at = 1000): Entry[] {
  const pk = edKey(personalSeed);
  const body = { sub, device: { key: pk.id, id: devId, label: `${sub}-dev`, sign_key: signKeyId } };
  const e = next(`person:${sub}`, null, at, "genesis", body);
  return [lockEntry(e, pk)];
}

/// Builds a valid workspace lock genesis with given members and app devices.
function makeWorkspaceLock(
  ws: string,
  ownerSub: string,
  ownerKey: ReturnType<typeof edKey>,
  members: { sub: string; email: string; role: string }[],
  devices: { id: string; sub: string; sign_key: string; label?: string }[],
): Entry[] {
  const body = {
    ws, owner: ownerSub,
    origins: ["https://app.still.fail"], rp_id: "still.fail",
    cloud_keys: { keys: [] },
    members,
    devices: devices.map((d) => ({ id: d.id, sub: d.sub, kind: "app", label: d.label ?? d.id.slice(0, 8), sign_key: d.sign_key })),
    passkeys: [], stations: [], gateways: [],
  };
  return [lockEntry(next(ws, null, 1000, "genesis", body), ownerKey)];
}

/// Shared multi-member fake station supporting both safe mode and non-safe mode (`GET /vault/boxes` returning
/// `chains` + `roles`), with full rules validation on `PUT /vault/vaults` and `PUT /vault/items`.
function sharedStation(opts: {
  ws?: string;
  safeMode: boolean;
  roles: Record<string, string>;
  chains?: Record<string, Entry[]>;
  lockEntries?: Entry[];
  rejectUnknownMembers?: boolean;
  /// the rejection carries its code, with words the text matcher does not know
  rejectWithCode?: boolean;
}) {
  const ws = opts.ws ?? "ws";
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const extraBoxes: BoxCert[] = [];
  const asks = new Map<string, any>();
  const requests: Request[] = [];
  const plain = new Map<string, any>();
  const saves: unknown[] = [];

  const replyFor = (viewerSub: string) => (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    if (!path.startsWith("/vault/")) return undefined;
    const body = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
    const [route, query] = path.split("?");
    const k = `${req.method} ${route}`;
    const shown = ({ fields: _, ...rest }: any) => rest;
    switch (k) {
      case "GET /vault/plain":
        return { items: [...plain.values()].map(shown), locked: opts.safeMode };
      case "GET /vault/plain/item":
        return { item: plain.get(new URLSearchParams(query).get("id") ?? "") };
      case "PUT /vault/plain": {
        plain.set(body.id, { ...body, owner: `${viewerSub}@x.com` });
        return { item: shown(plain.get(body.id)) };
      }
      case "GET /vault/uses":
        return { uses: [] };
      case "GET /vault/requests":
        return { requests: requests.filter((r) => r.status === "pending") };
      case "GET /vault/vaults":
        return { vaults: [...vaults.values()].filter((v) => v.members.includes(viewerSub)) };
      case "POST /vault/vaults/latest":
        return { vaults: (body.held as Vault[]).map((h) => vaults.get(h.id)).filter((v): v is Vault => v !== undefined) };
      case "PUT /vault/vaults": {
        const prev = vaults.get(body.id);
        const copy = query === "copy=1";
        if (copy && prev && body.seq <= prev.seq && !(body.seq === prev.seq && rules.vault_supersedes_js(body, prev))) return { vault: prev };
        if (!copy && body.seq !== (prev ? prev.seq + 1 : 0)) return status(409, { error: "seq", code: "vault_conflict", vault: prev ?? null });
        if (!signedOk(body, TAG.vault)) return status(400, { error: "signature", code: "vault_invalid" });
        if (opts.rejectUnknownMembers) {
          const known = new Set([...Object.keys(opts.roles), ...Object.keys(opts.chains ?? {})]);
          for (const m of body.members ?? []) {
            if (!known.has(m)) {
              return opts.rejectWithCode
                ? status(400, { error: "words of the station", errorCode: { key: "station.refused.vault.memberNotInLock" }, code: "vault_invalid" })
                : status(400, { error: `member ${m} is not in the lock`, code: "vault_invalid" });
            }
          }
        }
        for (const key of body.keys ?? []) {
          if (!signedOk(key.cert, TAG.box) || "sub" in key.cert || "own" in key.cert) return status(400, { error: "bad cert", code: "vault_invalid" });
        }
        vaults.set(body.id, body);
        return { vault: body };
      }
      case "GET /vault/items": {
        const of = new URLSearchParams(query).get("vault");
        const allowed = new Set([...vaults.values()].filter((v) => v.members.includes(viewerSub) && (!of || v.id === of)).map((v) => v.id));
        return { items: [...items.values()].filter((i) => allowed.has(i.vault)) };
      }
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
      case "GET /vault/boxes": {
        const allBoxes = [...boxes.values(), ...extraBoxes];
        return opts.safeMode
          ? { boxes: allBoxes }
          : { boxes: allBoxes, chains: { ...(opts.chains ?? {}) }, roles: { ...opts.roles } };
      }
      case "PUT /vault/boxes":
        if (!signedOk(body, TAG.box)) return status(400, { error: "signature", code: "vault_invalid" });
        boxes.set(`${body.device}\0${body.sig?.key ?? ""}`, body);
        return { box: body };
      case "GET /vault/asks":
        return { asks: [...asks.values()] };
      case "PUT /vault/asks":
        if (!signedOk(body, TAG.ask)) return status(400, { error: "signature", code: "vault_invalid" });
        asks.set(`${body.vault}\0${body.device}\0${body.sig?.key ?? ""}`, body);
        return { ask: body };
      case "POST /vault/saves": {
        const r = requests.find((q) => q.id === body.request);
        if (!r || !items.has(r.item) || items.get(r.item)!.vault !== body.vault) return status(409, { error: "not here", code: "vault_refused" });
        saves.push(body);
        r.status = "granted";
        return { ok: true };
      }
      default:
        return undefined;
    }
  };

  return { ws, vaults, items, boxes, extraBoxes, asks, requests, plain, saves, replyFor };
}

let memberDeviceSeq = 0;

/// Boots one member's device core connected to `st`.
async function makeMemberDevice(opts: {
  sub: string;
  email: string;
  devId: string;
  signerSeed: Uint8Array;
  personalSeed?: Uint8Array;
  st: ReturnType<typeof sharedStation>;
  wsMembers: { sub: string; email: string; name: string; role: string }[];
  safeMode: boolean;
  lockEntries?: Entry[];
  personalChain?: Entry[];
}) {
  const signer = edKey(opts.signerSeed);
  const myRole = opts.wsMembers.find((m) => m.sub === opts.sub)?.role ?? "member";
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    x.host.store(STORAGE_KEY, [account(opts.sub, opts.email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: opts.signerSeed, user: false });
    if (opts.personalSeed) {
      x.host.secure.set(PERSONAL_KEY, { value: opts.personalSeed, user: false });
      x.host.storage.set("personal-signer-id", utf8(edKey(opts.personalSeed).id));
    }
    if (!opts.safeMode && opts.personalChain && opts.personalChain.length > 0) {
      x.host.store(`personal-lock-${hex(utf8(opts.sub))}`, opts.personalChain);
    }
    x.cloud.role = myRole;
    x.cloud.also = { locked: opts.safeMode, members: opts.wsMembers };
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        return { entries: opts.personalChain ?? [] };
      }
      return opts.st.replyFor(opts.sub)(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(opts.devId);
  signerKnown(s.core.inner, signer.id);
  // Give each simulated device a distinct clock offset so deterministic FakeHost ULIDs never collide across members.
  await s.host.time.pass(1000 * (++memberDeviceSeq));
  if (opts.safeMode && opts.lockEntries && opts.lockEntries.length > 0) {
    const head = opts.lockEntries[opts.lockEntries.length - 1]!;
    s.core.inner.data.put("lock", "ws", {
      entries: opts.lockEntries,
      head: { seq: head.seq, hash: entryHash(head), genesis: entryHash(opts.lockEntries[0]!) },
    });
  } else if (opts.personalChain && opts.personalChain.length > 0) {
    s.core.inner.runner.fork(Effect.ignore(s.core.inner.adb.personal().refresh(opts.sub)));
    await s.host.time.pass(200);
  }
  vaultCome(s.core.inner, "ws");
  const ui = s.core.connect();
  let nextId = 100;
  let vaultsSubId: number | null = null;
  const askRaw = async (name: string, params: Record<string, unknown> = {}) => {
    const id = ++nextId;
    s.host.takeEmitted();
    call(s.core, ui, id, name, { workspace: "ws", ...params });
    let found: any;
    for (let i = 0; i < 60 && found === undefined; i++) {
      await s.host.time.pass(50);
      for (const [, m] of s.host.takeEmitted()) {
        const r = m as any;
        if (r.id === id && ("ok" in r || "error" in r)) found = r;
      }
    }
    assert.ok(found !== undefined, `${name}: no answer`);
    return found;
  };
  const ask = async (name: string, params: Record<string, unknown> = {}) => {
    const r = await askRaw(name, params);
    assert.equal(r.error, undefined, `${name}: ${JSON.stringify(r.error)}`);
    return r.ok as any;
  };
  const askErr = async (name: string, params: Record<string, unknown> = {}) => {
    const r = await askRaw(name, params);
    assert.ok(r.error !== undefined, `${name}: expected error, got ${JSON.stringify(r.ok)}`);
    return r.error as { code: string; message: string };
  };
  const sync = async () => {
    for (const a of s.core.inner.stations.also) {
      s.core.inner.runner.fork(Effect.ignore(a.read("ws/st")));
    }
    await s.host.time.pass(400);
    s.host.takeEmitted();
  };
  return { ...s, sub: opts.sub, devId: opts.devId, signer, ask, askErr, sync };
}

test("workspace vault creation: admin succeeds in safe mode & non-safe mode, member is rejected, duplicate is rejected", async () => {
  for (const safeMode of [true, false]) {
    const aliceSeed = fill(11), bobSeed = fill(12), alicePSeed = fill(21), bobPSeed = fill(22);
    const aliceDev = "a1".repeat(32), bobDev = "b1".repeat(32);
    const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
    const wsMembers = [
      { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
      { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    ];
    const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
    const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);
    const lockEntries = safeMode
      ? makeWorkspaceLock("ws", "alice", aliceKey, [
          { sub: "alice", email: "alice@x.com", role: "owner" },
          { sub: "bob", email: "bob@x.com", role: "member" },
        ], [
          { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
          { id: bobDev, sub: "bob", sign_key: bobKey.id },
        ])
      : undefined;
    const st = sharedStation({
      safeMode,
      roles: { alice: "owner", bob: "member" },
      chains: safeMode ? undefined : { alice: aliceChain, bob: bobChain },
      lockEntries,
    });

    const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode, lockEntries, personalChain: aliceChain });
    const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st, wsMembers, safeMode, lockEntries, personalChain: bobChain });

    try {
      await alice.ask("vault.setup", {});
      await bob.ask("vault.setup", {});
      await alice.sync();
      await bob.sync();

      // Before workspace vault exists: owner canCreateWorkspace=true, member canCreateWorkspace=false
      assert.equal((vaultsView(alice.core.inner, "ws") as any).canCreateWorkspace, true, `safeMode=${safeMode}: owner can create`);
      assert.equal((vaultsView(bob.core.inner, "ws") as any).canCreateWorkspace, false, `safeMode=${safeMode}: member cannot create`);

      // Member is rejected with vault_not_admin
      const errMember = await bob.askErr("vault.create", { name: "Team Secrets", scope: "workspace" });
      assert.equal(errMember.code, "vault_not_admin", `safeMode=${safeMode}: member rejected`);

      // Owner creates workspace vault
      const created = await alice.ask("vault.create", { name: "Team Secrets", scope: "workspace" });
      assert.ok(created.id, `safeMode=${safeMode}: workspace vault created`);
      const v = st.vaults.get(created.id)!;
      assert.equal(v.scope, "workspace");
      assert.equal(v.recovery, undefined, "workspace vault has no single-person recovery key");
      assert.deepEqual([...v.members].sort(), ["alice", "bob"]);

      // Duplicate workspace vault creation is rejected with vault_exists
      const errDup = await alice.askErr("vault.create", { name: "Team Secrets 2", scope: "workspace" });
      assert.equal(errDup.code, "vault_exists", `safeMode=${safeMode}: duplicate rejected`);

      // View shows scope="workspace", manages=true for owner, canCreateWorkspace=false
      const aView = vaultsView(alice.core.inner, "ws") as any;
      assert.equal(aView.canCreateWorkspace, false);
      const wsRowA = aView.vaults.find((x: any) => x.id === created.id);
      assert.equal(wsRowA.scope, "workspace");
      assert.equal(wsRowA.manages, true);
      const personalRowA = aView.vaults.find((x: any) => x.id !== created.id);
      assert.equal(personalRowA.scope, "personal");
      assert.equal(personalRowA.manages, true);
    } finally {
      alice.core.close();
      bob.core.close();
    }
  }
});

test("non-safe-mode two-member e2e: Bob folds Alice's chain from GET /vault/boxes on first read, decrypts & writes items, ignores bad chains", async () => {
  const aliceSeed = fill(31), bobSeed = fill(32), alicePSeed = fill(41), bobPSeed = fill(42);
  const aliceDev = "a2".repeat(32), bobDev = "b2".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);
  // Inject a malformed teammate chain for "mallory" to verify it is safely ignored
  const badChain = [{ seq: 0, kind: "genesis", body: { sub: "mallory" }, sig: { key: "bad", alg: "Ed25519", sig: "00" } }] as unknown as Entry[];
  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member", mallory: "member" },
    chains: { alice: aliceChain, bob: bobChain, mallory: badChain },
  });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st, wsMembers, safeMode: false, personalChain: bobChain });

  try {
    await bob.ask("vault.setup", {});
    await alice.ask("vault.setup", {});
    // Alice syncs to get Bob's BoxCert + personal chain
    await alice.sync();

    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["alice", "bob"] });
    const itemA = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "API Key", fields: { value: "sk_from_alice" } },
      listing: { name: "API Key", kind: "token", modes: ["env"], hosts: [] },
    });

    // Bob has NEVER seen Alice's chain before; his very first sync pulls chains+roles from GET /vault/boxes before fits()!
    await bob.sync();
    const bView = vaultsView(bob.core.inner, "ws") as any;
    const rowB = bView.vaults.find((x: any) => x.id === wsVault.id);
    assert.ok(rowB, "Bob sees workspace vault on very first station read");
    assert.equal(rowB.scope, "workspace");
    assert.equal(rowB.manages, false, "regular member cannot manage workspace vault");
    assert.equal(rowB.keyed, true, "Bob's device is keyed");

    // Bob decrypts Alice's item
    const openedByBob = await bob.ask("vault.open", { item: itemA.id });
    assert.equal(openedByBob.plain.fields.value, "sk_from_alice");

    // Bob writes a new item to the workspace vault and Alice decrypts it
    const itemB = await bob.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Bob Token", fields: { value: "sk_from_bob" } },
      listing: { name: "Bob Token", kind: "token", modes: ["env"], hosts: [] },
    });
    await alice.sync();
    const openedByAlice = await alice.ask("vault.open", { item: itemB.id });
    assert.equal(openedByAlice.plain.fields.value, "sk_from_bob");
  } finally {
    alice.core.close();
    bob.core.close();
  }
});

test("vault.setMembers: adding Carol keeps epoch & seals key; removing Carol rotates epoch+1 & re-encrypts items", async () => {
  const aliceSeed = fill(51), bobSeed = fill(52), carolSeed = fill(53);
  const aliceDev = "a3".repeat(32), bobDev = "b3".repeat(32), carolDev = "c3".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock("ws", "alice", aliceKey, [
    { sub: "alice", email: "alice@x.com", role: "owner" },
    { sub: "bob", email: "bob@x.com", role: "admin" },
    { sub: "carol", email: "carol@x.com", role: "member" },
  ], [
    { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
    { id: bobDev, sub: "bob", sign_key: bobKey.id },
    { id: carolDev, sub: "carol", sign_key: carolKey.id },
  ]);
  const st = sharedStation({ safeMode: true, roles: { alice: "owner", bob: "admin", carol: "member" }, lockEntries });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, safeMode: true, lockEntries });
  const carol = await makeMemberDevice({ sub: "carol", email: "carol@x.com", devId: carolDev, signerSeed: carolSeed, st, wsMembers, safeMode: true, lockEntries });

  try {
    await alice.ask("vault.setup", {});
    await bob.ask("vault.setup", {});
    await carol.ask("vault.setup", {});
    await alice.sync();
    await bob.sync();
    await carol.sync();

    // Alice creates workspace vault with only Alice and Bob
    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["alice", "bob"] });
    const item1 = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Secret1", fields: { value: "v1_secret" } },
      listing: { name: "Secret1", kind: "token", modes: ["env"], hosts: [] },
    });
    assert.equal(st.vaults.get(wsVault.id)!.epoch, 0);

    // Add Carol -> keeps epoch 0, seals key to Carol
    const added = await alice.ask("vault.setMembers", { vault: wsVault.id, members: ["alice", "bob", "carol"] });
    assert.equal(added.rekeyed, false);
    assert.equal(st.vaults.get(wsVault.id)!.epoch, 0);
    assert.ok(st.vaults.get(wsVault.id)!.keys.some((k) => k.cert.device === carolDev));

    // Carol syncs and opens Secret1
    await carol.sync();
    const carolOpened = await carol.ask("vault.open", { item: item1.id });
    assert.equal(carolOpened.plain.fields.value, "v1_secret");

    // Capture Carol's old epoch-0 vault key so we can prove she cannot decrypt epoch-1 items
    const carolBoxPriv = carol.host.secure.get(BOX_KEY)!.value;
    const carolWrapped0 = st.vaults.get(wsVault.id)!.keys.find((k) => k.cert.device === carolDev)!.wrapped;
    const epoch0Key = openSeal(carolBoxPriv, carolWrapped0, keyContext("ws", wsVault.id, 0));

    // Remove Carol -> rotates epoch to 1 and re-encrypts Secret1
    const removed = await alice.ask("vault.setMembers", { vault: wsVault.id, members: ["alice", "bob"] });
    assert.equal(removed.rekeyed, true);
    assert.equal(removed.epoch, 1);
    const vAfter = st.vaults.get(wsVault.id)!;
    assert.equal(vAfter.epoch, 1);
    assert.ok(!vAfter.members.includes("carol"));
    assert.ok(!vAfter.keys.some((k) => k.cert.device === carolDev));

    // Re-encrypted item1 is now at epoch 1 and cannot be decrypted with Carol's epoch-0 key
    const reencryptedItem1 = st.items.get(item1.id)!;
    assert.equal(reencryptedItem1.epoch, 1);
    assert.equal(reencryptedItem1.version, 1);
    assert.throws(() => decrypt(epoch0Key, reencryptedItem1.ct, itemContext("ws", wsVault.id, item1.id, reencryptedItem1.version, 1)));

    // New item written after Carol's removal is at epoch 1 and unreadable by Carol's epoch-0 key, readable by Bob
    const item2 = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Secret2", fields: { value: "v2_after_carol" } },
      listing: { name: "Secret2", kind: "token", modes: ["env"], hosts: [] },
    });
    const newItem2 = st.items.get(item2.id)!;
    assert.equal(newItem2.epoch, 1);
    assert.throws(() => decrypt(epoch0Key, newItem2.ct, itemContext("ws", wsVault.id, item2.id, newItem2.version, 1)));

    await bob.sync();
    assert.equal((await bob.ask("vault.open", { item: item1.id })).plain.fields.value, "v1_secret");
    assert.equal((await bob.ask("vault.open", { item: item2.id })).plain.fields.value, "v2_after_carol");
  } finally {
    alice.core.close();
    bob.core.close();
    carol.core.close();
  }
});

test("admin collaboration & owner takeover: non-creator admin Bob manages workspace vault and takes over owner when removing creator Alice", async () => {
  const aliceSeed = fill(61), bobSeed = fill(62), bob2Seed = fill(63);
  const aliceDev = "a4".repeat(32), bobDev = "b4".repeat(32), bob2Dev = "b5".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), bob2Key = edKey(bob2Seed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
  ];
  const lockEntries = makeWorkspaceLock("ws", "alice", aliceKey, [
    { sub: "alice", email: "alice@x.com", role: "owner" },
    { sub: "bob", email: "bob@x.com", role: "admin" },
  ], [
    { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
    { id: bobDev, sub: "bob", sign_key: bobKey.id },
    { id: bob2Dev, sub: "bob", sign_key: bob2Key.id },
  ]);
  const st = sharedStation({ safeMode: true, roles: { alice: "owner", bob: "admin" }, lockEntries });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob2 = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bob2Dev, signerSeed: bob2Seed, st, wsMembers, safeMode: true, lockEntries });

  try {
    await alice.ask("vault.setup", {});
    await bob.ask("vault.setup", {});
    await alice.sync();

    const wsVault = await alice.ask("vault.create", { name: "Team", scope: "workspace", members: ["alice", "bob"] });
    const item = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "ProdKey", fields: { value: "prod_secret" } },
      listing: { name: "ProdKey", kind: "token", modes: ["env"], hosts: [] },
    });

    // Bob's second device sets up after workspace vault was created
    await bob2.ask("vault.setup", {});
    await bob.sync();

    // Non-creator admin Bob sees manages=true and can setLasts + addDevice
    const bView = vaultsView(bob.core.inner, "ws") as any;
    const rowB = bView.vaults.find((x: any) => x.id === wsVault.id);
    assert.equal(rowB.mine, false);
    assert.equal(rowB.manages, true);

    await bob.ask("vault.setLasts", { vault: wsVault.id, lasts: "hour" });
    assert.equal(st.vaults.get(wsVault.id)!.lasts, "hour");

    const addRes = await bob.ask("vault.addDevice", { vault: wsVault.id, device: bob2Dev });
    assert.equal(addRes.added, 1);
    assert.ok(st.vaults.get(wsVault.id)!.keys.some((k) => k.cert.device === bob2Dev));

    // Bob removes original creator Alice -> owner is taken over by Bob and epoch rotates to 1
    const takeover = await bob.ask("vault.setMembers", { vault: wsVault.id, members: ["bob"] });
    assert.equal(takeover.rekeyed, true);
    assert.equal(takeover.epoch, 1);
    const vNow = st.vaults.get(wsVault.id)!;
    assert.equal(vNow.owner, "bob", "Bob took over owner from removed creator Alice");
    assert.deepEqual(vNow.members, ["bob"]);
    assert.equal(st.items.get(item.id)!.epoch, 1);

    // Bob can also delete the workspace vault
    await bob.ask("vault.delete", { vault: wsVault.id });
    assert.equal(st.vaults.get(wsVault.id)!.deleted, true);
  } finally {
    alice.core.close();
    bob.core.close();
    bob2.core.close();
  }
});

test("handoverForApproved in non-safe mode hands over both personal and workspace vaults under a single boxPriv", async () => {
  const aliceSeed = fill(71), alice2Seed = fill(72), bobSeed = fill(73);
  const alicePSeed = fill(81), alice2PSeed = fill(82), bobPSeed = fill(83);
  const aliceDev = "a5".repeat(32), alice2Dev = "a6".repeat(32), bobDev = "b6".repeat(32);
  const aliceKey = edKey(aliceSeed), alice2Key = edKey(alice2Seed), bobKey = edKey(bobSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
  ];
  const aliceChain0 = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);
  // Build updated personal chain for Alice after approving alice2Dev
  const alicePk = edKey(alicePSeed);
  const alice2Pk = edKey(alice2PSeed);
  const head0 = { seq: 0, hash: entryHash(aliceChain0[0]!), genesis: entryHash(aliceChain0[0]!) };
  const addAlice2 = lockEntry(
    next("person:alice", head0, 1005, "device", { key: alice2Pk.id, id: alice2Dev, label: "alice-2", sign_key: alice2Key.id }),
    alicePk,
  );
  const aliceChain1 = [...aliceChain0, addAlice2];

  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "admin" },
    chains: { alice: aliceChain0, bob: bobChain },
  });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain0 });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, personalSeed: bobPSeed, st, wsMembers, safeMode: false, personalChain: bobChain });
  const alice2 = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: alice2Dev, signerSeed: alice2Seed, personalSeed: alice2PSeed, st, wsMembers, safeMode: false, personalChain: aliceChain1 });

  try {
    await bob.ask("vault.setup", {});
    const setupA = await alice.ask("vault.setup", {});
    await alice.sync();

    // Bob creates workspace vault (so Alice is non-creator owner/admin of workspace vault!)
    await bob.sync();
    const wsVault = await bob.ask("vault.create", { name: "Team", scope: "workspace", members: ["alice", "bob"] });
    const personalItem = await alice.ask("vault.putItem", {
      vault: setupA.made,
      plain: { kind: "token", name: "Mine", fields: { value: "my_personal_val" } },
      listing: { name: "Mine", kind: "token", modes: ["env"], hosts: [] },
    });
    const wsItem = await bob.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "Ours", fields: { value: "our_shared_val" } },
      listing: { name: "Ours", kind: "token", modes: ["env"], hosts: [] },
    });
    await alice.sync();
    // Lock Alice's RAM keys so handover must use boxPriv
    await alice.ask("vault.lock", {});

    // alice2 prepares boxCerts for pairing
    const alice2Signer = await Effect.runPromise(Signer.load(alice2.host));
    const { certs: boxCerts } = await Effect.runPromise(pairBoxCerts(alice2.core.inner, alice2Dev, alice2Signer!, ["alice"], ["ws"]));

    assert.equal(needsBoxForHandover(alice.core.inner, alice2Dev, ["alice"], ["ws"], boxCerts), true);

    // Update station's alice chain to aliceChain1 and run handoverForApproved with a single boxPriv
    const boxPriv = alice.host.secure.get(BOX_KEY)!.value;
    const handed = await Effect.runPromise(handoverForApproved(alice.core.inner, {
      device: alice2Dev,
      signKey: alice2Key.id,
      subs: ["alice"],
      workspaces: ["ws"],
      boxCerts,
      boxPriv,
      chains: { alice: aliceChain1 },
    }));

    const handedIds = handed.map((h) => h.vault?.id).filter(Boolean).sort();
    assert.deepEqual(handedIds, [setupA.made, wsVault.id].sort(), "both personal and workspace vaults handed over");

    // alice2 takes handed vaults, syncs items, and opens secrets from BOTH vaults
    takeHanded(alice2.core.inner, handed);
    await alice2.sync();
    assert.equal((await alice2.ask("vault.open", { item: personalItem.id })).plain.fields.value, "my_personal_val");
    assert.equal((await alice2.ask("vault.open", { item: wsItem.id })).plain.fields.value, "our_shared_val");
  } finally {
    alice.core.close();
    bob.core.close();
    alice2.core.close();
  }
});

test("secret_save shared/explicit vault targeting, vaultNoKey, and personal-only isolation (setup & migrate)", async () => {
  const aliceSeed = fill(91), bobSeed = fill(92), bob2Seed = fill(93);
  const aliceDev = "a7".repeat(32), bobDev = "b7".repeat(32), bob2Dev = "b8".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), bob2Key = edKey(bob2Seed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock("ws", "alice", aliceKey, [
    { sub: "alice", email: "alice@x.com", role: "owner" },
    { sub: "bob", email: "bob@x.com", role: "member" },
  ], [
    { id: aliceDev, sub: "alice", sign_key: aliceKey.id },
    { id: bobDev, sub: "bob", sign_key: bobKey.id },
    { id: bob2Dev, sub: "bob", sign_key: bob2Key.id },
  ]);
  const st = sharedStation({ safeMode: true, roles: { alice: "owner", bob: "member" }, lockEntries });

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, safeMode: true, lockEntries });
  const bob2 = await makeMemberDevice({ sub: "bob", email: "bob@x.com", devId: bob2Dev, signerSeed: bob2Seed, st, wsMembers, safeMode: true, lockEntries });

  try {
    // Seed a plain personal item on station before Alice sets up
    st.plain.set("i_plain_1", {
      id: "i_plain_1", owner: "alice@x.com", version: 0, kind: "token", name: "LegacyToken",
      fields: { value: "legacy_secret" }, notes: "", at: 100,
    });

    await alice.ask("vault.setup", {});
    await alice.sync();
    // Alice creates workspace vault including Bob BEFORE Bob runs setup()
    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["alice", "bob"] });

    // Bob syncs and sees workspace vault, then runs vault.setup(): MUST still create Bob's own personal vault!
    await bob.sync();
    const bobSetup = await bob.ask("vault.setup", {});
    assert.ok(bobSetup.made && bobSetup.made !== wsVault.id, "setup() creates personal vault even when workspace vault exists");
    const bobPersonalId = bobSetup.made as string;

    // Seed another plain item and run Alice's migrate(): MUST go into Alice's personal vault, never workspace vault!
    st.plain.set("i_plain_2", {
      id: "i_plain_2", owner: "alice@x.com", version: 0, kind: "token", name: "Legacy2",
      fields: { value: "legacy_2" }, notes: "", at: 101,
    });
    await alice.sync();
    const mig = await alice.ask("vault.migrate", {});
    assert.equal(mig.moved, 1);
    const migratedItem = [...st.items.values()].find((i) => i.listing?.name === "Legacy2" || i.vault !== wsVault.id);
    assert.ok(migratedItem && migratedItem.vault !== wsVault.id, "migrate() never moves plain secrets into workspace vault");

    // Alice grants Bob's first device (bobDev) access to workspace vault, but NOT bob2Dev
    await alice.sync();
    await alice.ask("vault.addDevice", { vault: wsVault.id, device: bobDev });
    // Bob2 sets up (gets personal vault key from Bob, NOT workspace vault key)
    await bob2.ask("vault.setup", {});
    await bob.sync();
    await bob.ask("vault.addDevice", { vault: bobPersonalId, device: bob2Dev });
    await bob2.sync();

    const reqBox = boxPublic(fill(99));
    // 1. Default personal secret_save (no vault passed on approve): MUST land in personal vault, never workspace vault.
    const rDefault: Request = {
      id: "r_default", ws: "ws", vault: "", item: "i_01JADEF0000000000000000001", session: "k1", chat: "7",
      mode: "env", hosts: [], reason: "save personal", box: reqBox, at: 200, status: "pending", owner: "bob@x.com",
      save: { kind: "token", name: "PersonalTok", modes: ["env"], hosts: [], typed: true },
    };
    st.requests.push(rDefault);
    await bob.sync();
    // askAnswers carries saveTargets (personal first, workspace second) for chat save cards when >1 keyed vault exists.
    const bobAns = askAnswers(bob.core.inner, "ws", [{ request: "r_default", save: true }]);
    assert.equal(bobAns[0]?.answer, "approve");
    assert.equal(bobAns[0]?.saveTargets?.length, 2);
    assert.equal(bobAns[0]?.saveTargets?.[0]?.id, bobPersonalId);
    assert.equal(bobAns[0]?.saveTargets?.[0]?.workspace, undefined);
    assert.equal(bobAns[0]?.saveTargets?.[1]?.id, wsVault.id);
    assert.equal(bobAns[0]?.saveTargets?.[1]?.workspace, true);
    const okDefault = await bob.ask("vault.approve", { request: "r_default", scope: "once", typed: { secret: "tok_personal" } });
    assert.equal(okDefault.vault, bobPersonalId, "default secret_save lands in personal vault, not workspace vault");

    // 2. Explicit targetVault on approve: bob2 passing vault=wsVault fails vault_no_key; bob passing vault=wsVault succeeds and Alice can decrypt it immediately.
    const rExplicit: Request = {
      id: "r_explicit", ws: "ws", vault: "", item: "i_01JAEX00000000000000000001", session: "k1", chat: "7",
      mode: "env", hosts: [], reason: "save explicit", box: reqBox, at: 201, status: "pending", owner: "bob@x.com",
      save: { kind: "token", name: "ExplicitTok", modes: ["env"], hosts: [], typed: true },
    };
    st.requests.push(rExplicit);
    await bob2.sync();
    await bob.sync();
    const errExp = await bob2.askErr("vault.approve", { request: "r_explicit", scope: "once", typed: { secret: "tok_exp" }, vault: wsVault.id });
    assert.equal(errExp.code, "vault_no_key");
    const okExp = await bob.ask("vault.approve", { request: "r_explicit", scope: "once", typed: { secret: "tok_exp" }, vault: wsVault.id });
    assert.equal(okExp.vault, wsVault.id);
    assert.equal(st.items.get("i_01JAEX00000000000000000001")!.vault, wsVault.id);
    await alice.sync();
    assert.equal((await alice.ask("vault.open", { item: "i_01JAEX00000000000000000001" })).plain.fields.value, "tok_exp");

    // 3. Even if an older station sends save.shared=true with r.vault=wsVault.id, approving without explicit vault STILL defaults to personal vault (and bob2 with personal key is NOT noKey).
    const rLegacyShared: Request = {
      id: "r_shared", ws: "ws", vault: wsVault.id, item: "i_01JASHARED0000000000000001", session: "k1", chat: "7",
      mode: "env", hosts: [], reason: "save legacy shared", box: reqBox, at: 202, status: "pending", owner: "bob@x.com",
      save: { kind: "token", name: "SharedTok", modes: ["env"], hosts: [], typed: true, shared: true, vaultName: "Shared" },
    };
    st.requests.push(rLegacyShared);
    await bob2.sync();
    await bob.sync();

    assert.equal(askAnswers(bob2.core.inner, "ws", [{ request: "r_shared", save: true }])[0]?.answer, "approve");
    const b2View = vaultsView(bob2.core.inner, "ws") as any;
    const reqRowB2 = b2View.requests.find((x: any) => x.id === "r_shared");
    assert.equal(reqRowB2.noKey, undefined);

    const okLegacy = await bob2.ask("vault.approve", { request: "r_shared", scope: "once", typed: { secret: "tok_legacy" } });
    assert.equal(okLegacy.vault, bobPersonalId, "legacy save.shared=true without explicit targetVault still defaults to personal vault");
    assert.equal(st.items.get("i_01JASHARED0000000000000001")!.vault, bobPersonalId);
  } finally {
    alice.core.close();
    bob.core.close();
    bob2.core.close();
  }
});

test("non-safe-mode unseen cloud member: creates with all members on new station, falls back to station-known members on old station, and localizes explicit member error", async () => {
  const aliceSeed = fill(101), bobSeed = fill(102), alicePSeed = fill(111), bobPSeed = fill(112);
  const aliceDev = "a8".repeat(32), bobDev = "b9".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
  // Cloud workspace roster includes Carol, who has NEVER connected to the station.
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);

  // 1. New station accepts unseen workspace members -> created with all 3 members.
  const newSt = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChain },
  });
  const aliceNew = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: newSt, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    await aliceNew.ask("vault.setup", {});
    await aliceNew.sync();
    const created = await aliceNew.ask("vault.create", { name: "Team", scope: "workspace" });
    assert.deepEqual([...newSt.vaults.get(created.id)!.members].sort(), ["alice", "bob", "carol"]);
  } finally {
    aliceNew.core.close();
  }

  // 2. Old station rejects unseen member "carol" with "member carol is not in the lock":
  //    default create falls back to station-known members ["alice", "bob"];
  //    explicit setMembers including "carol" surfaces localized message (not raw English internal error).
  const oldSt = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChain },
    rejectUnknownMembers: true,
  });
  const aliceOld = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st: oldSt, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    await aliceOld.ask("vault.setup", {});
    await aliceOld.sync();
    // Explicit opts.members with unseen Carol fails with localized message.
    const explicitErr = await aliceOld.askErr("vault.create", { name: "Team", scope: "workspace", members: ["alice", "carol"] });
    assert.equal(explicitErr.code, "vault_invalid");
    assert.ok(!explicitErr.message.includes("is not in the lock"), `expected localized error, got: ${explicitErr.message}`);

    // Default create (no explicit members) falls back to station-known members ["alice", "bob"].
    const created = await aliceOld.ask("vault.create", { name: "Team", scope: "workspace" });
    assert.deepEqual([...oldSt.vaults.get(created.id)!.members].sort(), ["alice", "bob"]);

    // setMembers adding unseen Carol on old station fails with localized message.
    const setErr = await aliceOld.askErr("vault.setMembers", { vault: created.id, members: ["alice", "bob", "carol"] });
    assert.equal(setErr.code, "vault_invalid");
    assert.ok(!setErr.message.includes("is not in the lock"), `expected localized error, got: ${setErr.message}`);
  } finally {
    aliceOld.core.close();
  }
});

test("non-safe-mode unseen cloud member: a station's rejection taken by its code, whatever its words", async () => {
  const aliceSeed = fill(101), bobSeed = fill(102), alicePSeed = fill(111), bobPSeed = fill(112);
  const aliceDev = "a8".repeat(32), bobDev = "b9".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, bobKey.id);
  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member" },
    chains: { alice: aliceChain, bob: bobChain },
    rejectUnknownMembers: true,
    rejectWithCode: true,
  });
  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain });
  try {
    await alice.ask("vault.setup", {});
    await alice.sync();
    // The words never say "is not in the lock": only the code does, and it still falls back to the station's roster.
    const created = await alice.ask("vault.create", { name: "Team", scope: "workspace" });
    assert.deepEqual([...st.vaults.get(created.id)!.members].sort(), ["alice", "bob"]);
    const setErr = await alice.askErr("vault.setMembers", { vault: created.id, members: ["alice", "bob", "carol"] });
    assert.equal(setErr.code, "vault_invalid");
    assert.ok(!setErr.message.includes("words of the station"), `expected the code's words, got: ${setErr.message}`);
  } finally {
    alice.core.close();
  }
});

test("malicious member spoofing teammate device id and owner sign_key never blocks personal or workspace vaults in client core", async () => {
  const aliceSeed = fill(111), bobSeed = fill(112), carolSeed = fill(113);
  const alicePSeed = fill(121), bobPSeed = fill(122), bobP2Seed = fill(123), carolPSeed = fill(124);
  const aliceDev = "a9".repeat(32), bobDev = "b9".repeat(32), carolDev = "c9".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  const carolChain = makePersonalChain("carol", carolDev, carolPSeed, carolKey.id);
  // Bob puts Carol's device id on his genesis AND Alice's sign_key on a second device entry, listed BEFORE Carol in `chains`.
  const bobP1 = edKey(bobPSeed), bobP2 = edKey(bobP2Seed);
  const bobChain0 = makePersonalChain("bob", carolDev, bobPSeed, bobKey.id);
  const bobHead0 = { seq: 0, hash: entryHash(bobChain0[0]!), genesis: entryHash(bobChain0[0]!) };
  const bobChain = [
    ...bobChain0,
    lockEntry(next("person:bob", bobHead0, 1005, "device", { key: bobP2.id, id: bobDev, label: "spoof-key", sign_key: aliceKey.id }), bobP1),
  ];

  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member", carol: "member" },
    // Place bob BEFORE carol and alice to maximize collision pressure.
    chains: { bob: bobChain, carol: carolChain, alice: aliceChain },
  });
  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain });
  const carol = await makeMemberDevice({ sub: "carol", email: "carol@x.com", devId: carolDev, signerSeed: carolSeed, personalSeed: carolPSeed, st, wsMembers, safeMode: false, personalChain: carolChain });
  try {
    const setupA = await alice.ask("vault.setup", {});
    const setupC = await carol.ask("vault.setup", {});
    await alice.sync();
    await carol.sync();

    // Alice creates a shared workspace vault including Carol (whose device id Bob spoofed!) and writes an item.
    const wsVault = await alice.ask("vault.create", { name: "Shared", scope: "workspace", members: ["alice", "carol"] });
    const sharedItem = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "SharedTok", fields: { value: "shared_secret_ok" } },
      listing: { name: "SharedTok", kind: "token", modes: ["env"], hosts: [] },
    });

    // Carol syncs and decrypts the shared secret despite Bob claiming carolDev before Carol.
    await carol.sync();
    assert.equal((await carol.ask("vault.open", { item: sharedItem.id })).plain.fields.value, "shared_secret_ok");

    // Carol also writes and opens her own personal vault secret.
    const carolItem = await carol.ask("vault.putItem", {
      vault: setupC.made,
      plain: { kind: "token", name: "CarolTok", fields: { value: "carol_secret_ok" } },
      listing: { name: "CarolTok", kind: "token", modes: ["env"], hosts: [] },
    });
    assert.equal((await carol.ask("vault.open", { item: carolItem.id })).plain.fields.value, "carol_secret_ok");
    assert.ok(setupA.made);
  } finally {
    alice.core.close();
    carol.core.close();
  }
});

test("R2 (Astra P1-1/P1-4/P1-6): same-cert dual-owner revocation rekeys cleanly, rogue BoxCert never evicts valid cert, and colliding members emit one key per device", async () => {
  const aliceSeed = fill(131), bobSeed = fill(132), carolSeed = fill(133);
  const alicePSeed = fill(141), bobPSeed = fill(142), carolPSeed = fill(143), carolP2Seed = fill(144);
  const aliceDev = "a7".repeat(32), carolDev = "c7".repeat(32), carolDev2 = "c6".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  // Carol has TWO devices on person:carol so she can remove carolDev later while keeping her personal lock alive.
  const carolP1 = edKey(carolPSeed), carolP2 = edKey(carolP2Seed);
  const carolChainInitial: Entry[] = [
    ...makePersonalChain("carol", carolDev, carolPSeed, carolKey.id, 1000),
  ];
  const carolHead0 = { seq: 0, hash: entryHash(carolChainInitial[0]!), genesis: entryHash(carolChainInitial[0]!) };
  const carolAdd2 = lockEntry(next("person:carol", carolHead0, 1002, "device", { key: carolP2.id, id: carolDev2, label: "carol-2", sign_key: edKey(fill(134)).id }), carolP1);
  carolChainInitial.push(carolAdd2);

  // Malicious Bob copies BOTH Carol's `carolDev` AND Carol's `carolKey.id` onto the SAME device entry on person:bob!
  // Plus Bob adds a second entry with `carolDev` and `bobKey.id` so Bob can sign a rogue higher-`at` BoxCert for `carolDev`.
  const bobP1 = edKey(bobPSeed);
  const bobChain0 = makePersonalChain("bob", carolDev, bobPSeed, carolKey.id, 1001);
  const bobHead0 = { seq: 0, hash: entryHash(bobChain0[0]!), genesis: entryHash(bobChain0[0]!) };
  const bobChain: Entry[] = [
    ...bobChain0,
    lockEntry(next("person:bob", bobHead0, 1003, "device", { key: edKey(fill(145)).id, id: carolDev, label: "bob-rogue-box", sign_key: bobKey.id }), bobP1),
  ];

  const chains: Record<string, Entry[]> = { bob: bobChain, carol: [...carolChainInitial], alice: aliceChain };
  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member", carol: "member" },
    chains,
  });

  // P1-4: Untrusted station delivers a newer rogue BoxCert signed by Bob's own key for `carolDev` (`at: 999999`).
  const rogueBoxCert: BoxCert = sign({
    v: 1 as const, ws: "ws", device: carolDev, box: boxPublic(fill(77)), at: 999999,
  }, TAG.box, { id: bobKey.id, signBytes: bobKey.signBytes } as unknown as Signer);
  st.extraBoxes.push(rogueBoxCert);

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChain });
  const carol = await makeMemberDevice({ sub: "carol", email: "carol@x.com", devId: carolDev, signerSeed: carolSeed, personalSeed: carolPSeed, st, wsMembers, safeMode: false, personalChain: carolChainInitial });
  try {
    await alice.ask("vault.setup", {});
    await carol.ask("vault.setup", {});
    await alice.sync();
    await carol.sync();

    // P1-4: Carol's valid BoxCert is NOT evicted by Bob's newer rogueBoxCert; Alice seals to Carol and Carol decrypts.
    const wsVault = await alice.ask("vault.create", { name: "AC-Only", scope: "workspace", members: ["alice", "carol"] });
    const item = await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "DualOwnerTok", fields: { value: "dual_owner_secret" } },
      listing: { name: "DualOwnerTok", kind: "token", modes: ["env"], hosts: [] },
    });
    await carol.sync();
    assert.equal((await carol.ask("vault.open", { item: item.id })).plain.fields.value, "dual_owner_secret");

    // P1-6: Adding Bob to `wsVault` (where both Bob and Carol match `(carolDev, carolKey.id)`)
    // MUST NOT emit duplicate keys for `carolDev` ("one key per device").
    await alice.ask("vault.setMembers", { vault: wsVault.id, members: ["alice", "bob", "carol"] });
    const teamStored = st.vaults.get(wsVault.id)!;
    const devCounts = new Map<string, number>();
    for (const k of teamStored.keys) devCounts.set(k.cert.device, (devCounts.get(k.cert.device) ?? 0) + 1);
    assert.equal(devCounts.get(carolDev), 1, "colliding members in the same vault must emit at most one key per device");

    // Remove Bob from `wsVault` so only ["alice", "carol"] are members (epoch -> 1).
    await alice.ask("vault.setMembers", { vault: wsVault.id, members: ["alice", "carol"] });
    const epochBeforeRevoke = st.vaults.get(wsVault.id)!.epoch;
    assert.equal(epochBeforeRevoke, 1);

    // P1-1: Carol removes `carolDev` from `person:carol`. Bob is NOT a member of `wsVault` (["alice", "carol"]),
    // yet Bob's spoofed entry on `person:bob` STILL matches `(carolDev, carolKey.id)`.
    // Alice's `waitingAs` MUST treat Carol's revoked device cert as GONE (not still valid via non-member Bob)
    // and rekey `wsVault` to `epochBeforeRevoke + 1` when Alice writes/rekeys!
    const carolHead1 = { seq: 1, hash: entryHash(carolAdd2), genesis: entryHash(carolChainInitial[0]!) };
    const carolRemove1 = lockEntry(next("person:carol", carolHead1, 1010, "device.remove", { key: carolP1.id }), carolP2);
    chains.carol = [...carolChainInitial, carolRemove1];
    await alice.sync();

    // Verify Alice can still write to `wsVault` (which calls `rekeyGone` via `waitingAs`) and bumps epoch to 2,
    // dropping `carolDev` cleanly instead of bricking the vault.
    await alice.ask("vault.putItem", {
      vault: wsVault.id,
      plain: { kind: "token", name: "PostRevokeTok", fields: { value: "post_revoke_ok" } },
      listing: { name: "PostRevokeTok", kind: "token", modes: ["env"], hosts: [] },
    });
    const rekeyed = st.vaults.get(wsVault.id)!;
    assert.equal(rekeyed.epoch, epochBeforeRevoke + 1, "same-cert dual-owner revocation by vault member must trigger rekey");
    assert.equal(rekeyed.keys.some((k) => k.cert.device === carolDev), false, "revoked carolDev key must be dropped after rekey");
  } finally {
    alice.core.close();
    carol.core.close();
  }
});

test("R2 (Astra P1-3): me() strictly matches ownSub and never falls back to another member who copied own sign_key", async () => {
  const aliceSeed = fill(151), carolSeed = fill(153);
  const alicePSeed = fill(161), bobPSeed = fill(162), carolPSeed = fill(163);
  const aliceDev = "a5".repeat(32), bobDev = "b5".repeat(32), carolDev = "c5".repeat(32), carolOtherDev = "c4".repeat(32);
  const aliceKey = edKey(aliceSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const aliceChain = makePersonalChain("alice", aliceDev, alicePSeed, aliceKey.id);
  // Carol's personal lock only lists `carolOtherDev` with a different sign_key (NOT `carolKey.id`!).
  const carolChain = makePersonalChain("carol", carolOtherDev, carolPSeed, edKey(fill(154)).id);
  // Malicious Bob copies Carol's local `carolKey.id` onto `person:bob`!
  const bobChain = makePersonalChain("bob", bobDev, bobPSeed, carolKey.id);
  const st = sharedStation({
    safeMode: false,
    roles: { alice: "owner", bob: "member", carol: "member" },
    chains: { bob: bobChain, carol: carolChain, alice: aliceChain },
  });
  const carol = await makeMemberDevice({ sub: "carol", email: "carol@x.com", devId: carolDev, signerSeed: carolSeed, personalSeed: carolPSeed, st, wsMembers, safeMode: false, personalChain: carolChain });
  try {
    await carol.sync();
    // Because `carolKey.id` is NOT on `person:carol` (only on `person:bob`), `me()` MUST return null
    // (NOT fall back to Bob's device!). So `vault.create` MUST fail rather than acting as Bob.
    const err = await carol.askErr("vault.create", { name: "ShouldFail", scope: "personal" });
    assert.ok(
      err.code === "vault_not_own" || err.code === "vault_no_device" || err.code === "lock_unconfirmed" || err.code === "vault_refused",
      `expected device-not-in-lock refusal, got ${err.code}: ${err.message}`,
    );
    assert.equal(st.vaults.size, 0, "must not create any vault under Bob's spoofed device entry");
  } finally {
    carol.core.close();
  }
});

test("R4 (Astra P1-1/P1-2/P1-5/P1-7): colliding members converge without seq oscillation, keep per-sub box clock and extraAsks, and cold-start rekeys revoked dual-owner cert", async () => {
  const aliceSeed = fill(171), alice2Seed = fill(175), bobSeed = fill(172);
  const alicePSeed = fill(181), aliceP2Seed = fill(186), bobPSeed = fill(182);
  const sharedDev = "d1".repeat(32), aliceDev2 = "d2".repeat(32);
  const aliceKey = edKey(aliceSeed), aliceKey2 = edKey(alice2Seed), bobKey = edKey(bobSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const aliceP1 = edKey(alicePSeed), aliceP2 = edKey(aliceP2Seed);
  const aliceChain0 = makePersonalChain("alice", sharedDev, alicePSeed, aliceKey.id, 1000);
  const aliceHead0 = { seq: 0, hash: entryHash(aliceChain0[0]!), genesis: entryHash(aliceChain0[0]!) };
  const aliceAdd2 = lockEntry(next("person:alice", aliceHead0, 1003, "device", { key: aliceP2.id, id: aliceDev2, label: "alice-2", sign_key: aliceKey2.id }), aliceP1);
  const aliceChainInitial = [...aliceChain0, aliceAdd2];

  // Bob collides with Alice's `sharedDev` using `bobKey.id`, AND also copies Alice's `(aliceDev2, aliceKey2.id)`!
  const bobP1 = edKey(bobPSeed);
  const bobChain0 = makePersonalChain("bob", sharedDev, bobPSeed, bobKey.id, 1001);
  const bobHead0 = { seq: 0, hash: entryHash(bobChain0[0]!), genesis: entryHash(bobChain0[0]!) };
  const bobChain: Entry[] = [
    ...bobChain0,
    lockEntry(next("person:bob", bobHead0, 1002, "device", { key: edKey(fill(185)).id, id: aliceDev2, label: "bob-copy-alice2", sign_key: aliceKey2.id }), bobP1),
  ];

  const chains: Record<string, Entry[]> = { bob: bobChain, alice: [...aliceChainInitial] };
  const roles: Record<string, string> = { alice: "owner", bob: "member" };
  const st = sharedStation({
    safeMode: false,
    roles,
    chains,
  });

  // P1-5: Bob pre-publishes a far-future high-`at` BoxCert on `sharedDev` (`2_500_000_000` > FakeHost clock) BEFORE Alice sets up!
  const bobHighAt = 2_500_000_000;
  const bobHighCert: BoxCert = sign({
    v: 1 as const, ws: "ws", device: sharedDev, box: boxPublic(fill(91)), at: bobHighAt,
  }, TAG.box, { id: bobKey.id, signBytes: bobKey.signBytes } as unknown as Signer);
  st.boxes.set(`${sharedDev}\0${bobKey.id}`, bobHighCert);

  // Seed a valid BoxCert for Alice's second device `aliceDev2` so Alice's personal vault wraps to BOTH `sharedDev` and `aliceDev2`.
  const alice2Cert: BoxCert = sign({
    v: 1 as const, ws: "ws", device: aliceDev2, box: boxPublic(fill(92)), at: 1010,
  }, TAG.box, { id: aliceKey2.id, signBytes: aliceKey2.signBytes } as unknown as Signer);
  st.boxes.set(`${aliceDev2}\0${aliceKey2.id}`, alice2Cert);

  const alice = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: sharedDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChainInitial });
  try {
    const setupA = await alice.ask("vault.setup", {});
    await alice.sync();

    // P1-5: Alice's published BoxCert timestamp MUST NOT be forced past Bob's colliding `bobHighAt`!
    const alicePublished = st.boxes.get(`${sharedDev}\0${aliceKey.id}`);
    assert.ok(alicePublished, "Alice's BoxCert must be stored separately from Bob's colliding cert");
    assert.ok(alicePublished.at < bobHighAt, `Alice's BoxCert clock (${alicePublished.at}) must not be polluted by Bob's colliding high-at cert (${bobHighAt})`);

    // P1-2: Shared workspace vault including BOTH Alice and Bob (who share `sharedDev` with different valid boxes):
    // repeated syncs MUST converge without bumping `seq` (zero oscillation).
    const teamVault = await alice.ask("vault.create", { name: "Converge", scope: "workspace", members: ["alice", "bob"] });
    await alice.sync();
    const seqAfterFirst = st.vaults.get(teamVault.id)!.seq;
    // P1-1 (client `extraAsks`): seed colliding KeyAsks for BOTH Alice and Bob on `(teamVault, sharedDev)` and sync twice.
    const bobAsk = sign({ v: 1 as const, ws: "ws", vault: teamVault.id, device: sharedDev, box: bobHighCert.box, at: 999_999_998 }, TAG.ask, { id: bobKey.id, signBytes: bobKey.signBytes } as unknown as Signer);
    const aliceAsk = sign({ v: 1 as const, ws: "ws", vault: teamVault.id, device: sharedDev, box: alicePublished.box, at: 1500 }, TAG.ask, { id: aliceKey.id, signBytes: aliceKey.signBytes } as unknown as Signer);
    st.asks.set(`${teamVault.id}\0${sharedDev}\0${bobKey.id}`, bobAsk);
    st.asks.set(`${teamVault.id}\0${sharedDev}\0${aliceKey.id}`, aliceAsk);
    await alice.sync();
    await alice.sync();
    assert.equal(st.vaults.get(teamVault.id)!.seq, seqAfterFirst, "colliding members' differing boxes on sharedDev must NOT cause #missing seq oscillation");

    // R5 P1-5: explicit addDevice on an already-keyed colliding device ID MUST fail with `vault_device_id_conflict`
    // (never silently return `{ added: 0 }`), and per-member `hidePrompt` MUST keep colliding members independent.
    const conflictTarget = await alice.askErr("vault.addDevice", { vault: teamVault.id, device: sharedDev, sub: "bob", box: bobHighCert.box });
    assert.equal(conflictTarget.code, "vault_device_id_conflict", "explicit addDevice targeting Bob on a device ID already occupied by Alice must fail with vault_device_id_conflict");
    const conflictBare = await alice.askErr("vault.addDevice", { vault: teamVault.id, device: sharedDev });
    assert.equal(conflictBare.code, "vault_device_id_conflict", "bare addDevice on an occupied colliding device ID must fail with vault_device_id_conflict instead of returning { added: 0 }");
    // Open `workspaces` view so `vault.prompts` (`vaultAsks`) enumerates `"ws"`.
    const wsClient = alice.core.connect();
    subscribe(alice.core, wsClient, 901, { topic: "workspaces" });
    await alice.host.time.pass(200);
    const promptsBeforeHide = (await alice.ask("vault.prompts", {})).asks as { vault: string; device: string; sub: string; box: string; at: number }[];
    const bobPrompt = promptsBeforeHide.find((p) => p.vault === teamVault.id && p.device === sharedDev && p.sub === "bob");
    assert.ok(bobPrompt, "Bob's colliding prompt must include sub and box identity");
    assert.equal(bobPrompt!.box, bobHighCert.box);
    // R6 P1-1: formal output topic contracts (`LockPromptsView` and `VaultsView`) MUST preserve `sub` and `box`
    // through `conformTy` so mbui prompt buttons and vault device lists receive exact member identity.
    const conformedPrompts = conformTy("LockPromptsView", { pairing: [], asks: vaultAsks(alice.core.inner) });
    assert.ok("ok" in conformedPrompts, "LockPromptsView must conform cleanly");
    const conformedBobAsk = ((conformedPrompts as { ok: { asks: { vault: string; device: string; sub?: string; box?: string }[] } }).ok.asks)
      .find((a) => a.vault === teamVault.id && a.device === sharedDev && a.sub === "bob");
    assert.ok(conformedBobAsk, "conformTy(LockPromptsView) MUST preserve sub on colliding VaultKeyAsk");
    assert.equal(conformedBobAsk!.box, bobHighCert.box, "conformTy(LockPromptsView) MUST preserve box on colliding VaultKeyAsk");
    const conformedVaults = conformTy("VaultsView", vaultsView(alice.core.inner, "ws"));
    assert.ok("ok" in conformedVaults, "VaultsView must conform cleanly");
    const conformedTeam = ((conformedVaults as { ok: { vaults: { id: string; pendingDevices?: { device: string; sub?: string; box?: string }[] }[] } }).ok.vaults)
      .find((v) => v.id === teamVault.id);
    const conformedBobPending = conformedTeam?.pendingDevices?.find((d) => d.device === sharedDev && d.sub === "bob");
    assert.ok(conformedBobPending, "conformTy(VaultsView) MUST preserve sub on colliding pendingDevices row");
    assert.equal(conformedBobPending!.box, bobHighCert.box, "conformTy(VaultsView) MUST preserve box on colliding pendingDevices row");
    // Hiding Alice's sub must NOT hide Bob's prompt on the same colliding `(vault, device)`.
    await alice.ask("vault.hidePrompt", { vault: teamVault.id, device: sharedDev, sub: "alice", at: 999_999_999 });
    const promptsAfterAliceHide = (await alice.ask("vault.prompts", {})).asks as { vault: string; device: string; sub: string }[];
    assert.ok(promptsAfterAliceHide.some((p) => p.vault === teamVault.id && p.device === sharedDev && p.sub === "bob"), "hiding Alice's sub must not hide Bob's colliding prompt");
    await alice.ask("vault.hidePrompt", { vault: teamVault.id, device: sharedDev, sub: "bob", at: bobPrompt!.at });
    const promptsAfterBobHide = (await alice.ask("vault.prompts", {})).asks as { vault: string; device: string; sub: string }[];
    assert.equal(promptsAfterBobHide.some((p) => p.vault === teamVault.id && p.device === sharedDev && p.sub === "bob"), false, "hiding Bob's sub hides Bob's prompt");
    alice.core.disconnect(wsClient);

    // P1-7: Alice's personal vault (`setupA.made`, `members: ["alice"]`) is keyed to BOTH `sharedDev` and `aliceDev2`.
    const personalId = setupA.made as string;
    const personalBefore = st.vaults.get(personalId)!;
    assert.ok(personalBefore.keys.some((k) => k.cert.device === aliceDev2), "precondition: personal vault must hold aliceDev2 key");
    const epochBefore = personalBefore.epoch;
    const preRevokeItem = await alice.ask("vault.putItem", {
      vault: personalId,
      plain: { kind: "token", name: "PreRevoke", fields: { value: "pre_revoke_val" } },
      listing: { name: "PreRevoke", kind: "token", modes: ["env"], hosts: [] },
    });

    // Now Alice's personal lock only lists `sharedDev` (no prefix ever containing `aliceDev2`!), while non-member Bob
    // STILL holds `(aliceDev2, aliceKey2.id)`. Boot a BRAND-NEW cold-started Alice (zero `vaultTook` and zero prefix
    // history) — ONLY `signedByCurrent` can recover `personalId`, and it MUST recognize `aliceDev2` is no longer owned
    // by any vault member (despite `cert_ok_js === null` via non-member Bob), open the item, and rekey cleanly!
    const aliceChainNoDev2 = makePersonalChain("alice", sharedDev, alicePSeed, aliceKey.id, 2000);
    chains.alice = aliceChainNoDev2;
    const aliceCold = await makeMemberDevice({ sub: "alice", email: "alice@x.com", devId: sharedDev, signerSeed: aliceSeed, personalSeed: alicePSeed, st, wsMembers, safeMode: false, personalChain: aliceChainNoDev2 });
    try {
      for (const [k, v] of alice.host.secure.entries()) {
        if (k.startsWith("vault-box")) aliceCold.host.secure.set(k, v);
      }
      await aliceCold.sync();
      assert.equal((await aliceCold.ask("vault.open", { item: preRevokeItem.id })).plain.fields.value, "pre_revoke_val");
      await aliceCold.ask("vault.putItem", {
        vault: personalId,
        plain: { kind: "token", name: "ColdTok", fields: { value: "cold_rekey_ok" } },
        listing: { name: "ColdTok", kind: "token", modes: ["env"], hosts: [] },
      });
      const afterCold = st.vaults.get(personalId)!;
      assert.equal(afterCold.epoch, epochBefore + 1, "cold-started Alice must rekey revoked dual-owner cert via signedByCurrent member check");
      assert.equal(afterCold.keys.some((k) => k.cert.device === aliceDev2), false, "revoked aliceDev2 must be removed after cold rekey");
    } finally {
      aliceCold.core.close();
    }

    // R6 P1-2: pairing `handoverForApproved` MUST NOT replace ANOTHER member's (Bob's) slot under the same device ID
    // with Alice's new device at the same epoch (stations reject cross-member same-epoch replacement via `vault_ok`).
    chains.alice = [...aliceChainInitial];
    const bobOwnDev = "88".repeat(32);
    const bobOwnKey = edKey(fill(93));
    const bobOwnBox = boxPublic(fill(94));
    const bobOwnCert = sign(
      { v: 1 as const, ws: "ws", device: bobOwnDev, box: bobOwnBox, at: 1550 },
      TAG.box,
      { id: bobOwnKey.id, signBytes: bobOwnKey.signBytes } as unknown as Signer,
    );
    const bobPKey = edKey(bobPSeed);
    const alicePKey = edKey(alicePSeed);
    const bobHead1 = { seq: chains.bob.length - 1, hash: entryHash(chains.bob[chains.bob.length - 1]!), genesis: entryHash(chains.bob[0]!) };
    chains.bob = [
      ...chains.bob,
      lockEntry(next("person:bob", bobHead1, 1540, "device", { key: edKey(fill(193)).id, id: bobOwnDev, label: "BobOwn", sign_key: bobOwnKey.id }), bobPKey),
    ];
    st.boxes.set(`${bobOwnDev}\0${bobOwnKey.id}`, bobOwnCert);
    await alice.sync();
    if (!st.vaults.get(teamVault.id)!.keys.some((k) => k.cert.device === bobOwnDev && k.cert.box === bobOwnBox)) {
      const addBobOwn = await alice.ask("vault.addDevice", { vault: teamVault.id, device: bobOwnDev, sub: "bob", box: bobOwnBox }) as { added: number };
      assert.equal(addBobOwn.added, 1, "precondition: Bob's bobOwnDev is keyed in teamVault");
    }
    assert.ok(st.vaults.get(teamVault.id)!.keys.some((k) => k.cert.device === bobOwnDev && k.cert.box === bobOwnBox), "precondition: teamVault holds Bob's bobOwnDev slot");
    const seqBeforeHandover = st.vaults.get(teamVault.id)!.seq;
    const aliceCollideKey = edKey(fill(95));
    const aliceHead1 = { seq: chains.alice.length - 1, hash: entryHash(chains.alice[chains.alice.length - 1]!), genesis: entryHash(chains.alice[0]!) };
    const aliceChainWithCollide = [
      ...chains.alice,
      lockEntry(next("person:alice", aliceHead1, 1600, "device", { key: edKey(fill(195)).id, id: bobOwnDev, label: "AliceCollide", sign_key: aliceCollideKey.id }), alicePKey),
    ];
    const collideNewCert = sign(
      { v: 1 as const, ws: "ws", device: bobOwnDev, box: boxPublic(fill(96)), at: 1610 },
      TAG.box,
      { id: aliceCollideKey.id, signBytes: aliceCollideKey.signBytes } as unknown as Signer,
    );
    const handedCollide = await alice.core.inner.runner.run(handoverForApproved(alice.core.inner, {
      device: bobOwnDev,
      signKey: aliceCollideKey.id,
      subs: ["alice"],
      workspaces: ["ws"],
      boxCerts: { ws: collideNewCert },
      boxPriv: alice.host.secure.get(BOX_KEY)?.value ?? null,
      chains: { alice: aliceChainWithCollide },
    }));
    assert.equal(handedCollide.some((h) => h.vault?.id === teamVault.id), false, "handover MUST skip vault when replacing another member's colliding device slot at same epoch violates vault_ok");
    assert.equal(
      (alice.core.inner.data.record("vault", "ws") as { vaults: Record<string, Vault> }).vaults[teamVault.id]?.seq,
      seqBeforeHandover,
      "skipped handover MUST leave local held vault seq unchanged",
    );

    // R5 P1-4: when primary holder (Bob) leaves workspace and colliding member's second device (`aliceDev2`) rotates
    // its box, `mergeBox` must evict Alice's older entry from `extraBoxes[aliceDev2]` when promoting Alice's newer
    // cert to primary `boxes[aliceDev2]`, so `#missing` / `#give` is NOT blocked by the stale `extraBoxes` entry!
    await alice.ask("vault.removeMember", { vault: teamVault.id, sub: "bob" });
    wsMembers.splice(wsMembers.findIndex((m) => m.sub === "bob"), 1);
    delete chains.bob;
    delete roles.bob;
    const heldBeforeProm = structuredClone(alice.core.inner.data.record("vault", "ws")) as {
      boxes: Record<string, BoxCert>;
      extraBoxes?: Record<string, Record<string, BoxCert>>;
      memberChains?: Record<string, Entry[]>;
      memberRoles?: Record<string, string>;
    };
    if (heldBeforeProm.memberChains) delete heldBeforeProm.memberChains.bob;
    if (heldBeforeProm.memberRoles) delete heldBeforeProm.memberRoles.bob;
    // Place Bob's now-revoked cert in primary `boxes[aliceDev2]` and Alice's old `alice2Cert` in `extraBoxes[aliceDev2]`
    // (the exact state Astra R4 P1-4 identified right before a colliding member leaves).
    heldBeforeProm.boxes[aliceDev2] = { ...bobHighCert, device: aliceDev2 };
    (heldBeforeProm.extraBoxes ??= {})[aliceDev2] = { [aliceKey2.id]: alice2Cert };
    alice.core.inner.data.put("vault", "ws", heldBeforeProm);

    const alice2RotatedBox = boxPublic(fill(77));
    const alice2RotatedCert = sign(
      { v: 1 as const, ws: "ws", device: aliceDev2, box: alice2RotatedBox, at: alice2Cert.at + 100 },
      TAG.box,
      { id: aliceKey2.id, signBytes: aliceKey2.signBytes } as unknown as Signer,
    );
    st.boxes.delete(`${sharedDev}\0${bobKey.id}`);
    st.boxes.set(`${aliceDev2}\0${aliceKey2.id}`, alice2RotatedCert);
    await alice.sync();
    // Promotion invariant: `alice2RotatedCert` promoted to primary `boxes[aliceDev2]` AND stale `extraBoxes` entry evicted!
    const heldAfterProm = alice.core.inner.data.record("vault", "ws") as { boxes: Record<string, BoxCert>; extraBoxes?: Record<string, Record<string, BoxCert>> };
    assert.equal(heldAfterProm.boxes[aliceDev2]?.box, alice2RotatedBox, "Alice's rotated cert must promote into primary boxes[aliceDev2]");
    assert.equal(heldAfterProm.extraBoxes?.[aliceDev2]?.[aliceKey2.id], undefined, "stale extraBoxes entry for Alice's sig.key must be evicted on promotion");
    // And `teamVault` (which held `alice2Cert.box` from creation) must now advance cleanly to `alice2RotatedBox`!
    const keyAfterProm = st.vaults.get(teamVault.id)!.keys.find((k) => k.cert.device === aliceDev2)?.cert.box;
    if (keyAfterProm !== alice2RotatedBox) {
      const resRot = await alice.ask("vault.addDevice", { vault: teamVault.id, device: aliceDev2, sub: "alice", box: alice2RotatedBox }) as { added: number };
      assert.equal(resRot.added, 1, "rotated box after primary member removal must not be blocked by stale extraBoxes");
    }
    assert.equal(
      st.vaults.get(teamVault.id)!.keys.find((k) => k.cert.device === aliceDev2)?.cert.box,
      alice2RotatedBox,
      "teamVault key on aliceDev2 must advance to alice2RotatedBox",
    );

    // R8 P2-1: `pairBoxCerts` MUST share the monotonic watermark allocator (including legacy pre-sub-scoped
    // `vault-box-at-<hex(ws)>-<hex(device)>` migration floor) even under a 3,600s clock rollback.
    const pairDev = "99".repeat(32);
    const pairKey = edKey(fill(99));
    const pairSigner = { id: pairKey.id, signBytes: pairKey.signBytes } as unknown as Signer;
    const legacyAt = Math.floor(alice.host.time.now() / 1000) + 3600;
    alice.host.storage.set(`vault-box-at-${hex(utf8("ws"))}-${hex(utf8(pairDev))}`, utf8(String(legacyAt)));
    const paired1 = await alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, pairDev, pairSigner, ["alice"], ["ws"]));
    assert.equal(paired1.certs.ws!.at, legacyAt + 1, "pairBoxCerts must respect legacy pre-sub-scoped watermark under clock rollback");
    const paired2 = await alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, pairDev, pairSigner, ["alice"], ["ws"]));
    assert.equal(paired2.certs.ws!.at, legacyAt + 2, "subsequent pairBoxCerts must advance monotonically via shared in-memory watermark");

    // Regression (Android 0.1.12942 ENAMETOOLONG): `lastBoxAtAs` MUST stay fixed-length (79 bytes) and match the
    // cross-core SHA-256 vector even for 26-byte ULID workspaces, 64-byte hex devices, and long Google/Apple subs
    // (>= 27 bytes) whose unhashed key + `.partial` exceeded POSIX NAME_MAX (255 bytes).
    assert.equal(
      lastBoxAtAs("w", "d", "s"),
      "vault-box-at-h-65b6195d7c4220cade3e03400973c165d8d395f22f8b0c545a57f7ec1b658c33",
      "lastBoxAtAs(w, d, s) must match canonical SHA-256 vector",
    );
    assert.equal(
      lastBoxAtAs("w", "d"),
      "vault-box-at-h-2f4d2bdcf3a5af18fa41fccbb843f0fcb775b6bd5dbe02231dcdae0ed5a52a23",
      "lastBoxAtAs(w, d) must match canonical SHA-256 vector",
    );
    const longWs = "01M3HNG540559HJG7H4RCWW0TE";
    const longDev = "a".repeat(64);
    const longSub = "google:102345678901234567890";
    assert.equal(
      lastBoxAtAs(longWs, longDev, longSub),
      "vault-box-at-h-aafa81b00fef8c63c827481cdb95a2620eaae44d268d616f207b9b5ccdf368d8",
      "lastBoxAtAs must hash long (ws, device, sub) to fixed 79-byte key",
    );
    assert.equal(
      lastBoxAtAs("w", "d", "用户-α"),
      "vault-box-at-h-d45ad7a3b23bf6eade74b22f2c5d296744ef27cd639de2703c34c810a1ef889a",
      "lastBoxAtAs must match UTF-8 byte-length vector for non-ASCII inputs",
    );
    assert.equal(lastBoxAtAs(longWs, longDev, longSub).length, 79);

    // Simulate POSIX NAME_MAX = 255 (with `fs_ops.rs` `.partial` +8B -> max 247B raw key) and verify:
    // (1) long `sub` succeeds without ENAMETOOLONG while respecting pre-sub-scoped legacy floor;
    // (2) legacy per-sub key (<= 247B) migration floor is preserved;
    // (3) ENAMETOOLONG on tighter-FS legacy fallback (e.g. fscrypt/Windows) is treated as absent;
    // (4) real EIO on legacy fallback or primary key still fails closed.
    const origGet = alice.host.storageGet.bind(alice.host);
    const origSet = alice.host.storageSet.bind(alice.host);
    let maxKeyLen = 247;
    let failLegacyEioKey: string | null = null;
    alice.host.storageGet = (key: string) => {
      if (key.length > maxKeyLen) return Effect.fail(new HostError("File name too long (os error 36)"));
      if (failLegacyEioKey !== null && key === failLegacyEioKey) return Effect.fail(new HostError("EIO: disk read error"));
      return origGet(key);
    };
    alice.host.storageSet = (key: string, value: Uint8Array) => {
      if (key.length > maxKeyLen) return Effect.fail(new HostError("File name too long (os error 36)"));
      return origSet(key, value);
    };
    try {
      const longAtFloor = Math.floor(alice.host.time.now() / 1000) + 5000;
      alice.host.storage.set(`vault-box-at-${hex(utf8(longWs))}-${hex(utf8(longDev))}`, utf8(String(longAtFloor)));
      const longPaired = await alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, longDev, pairSigner, [longSub], [longWs]));
      assert.equal(longPaired.certs[longWs]!.at, longAtFloor + 1, "long sub must succeed under NAME_MAX=255 and keep pre-sub legacy floor");
      assert.equal(
        new TextDecoder().decode(alice.host.storage.get(lastBoxAtAs(longWs, longDev, longSub)) ?? new Uint8Array()),
        String(longAtFloor + 1),
        "long sub watermark must persist under fixed-length hashed key",
      );

      // Legacy per-sub key migration (when key fits <= 247B)
      const shortDev = "b".repeat(64);
      const shortSub = "u1";
      const subLegacyAt = Math.floor(alice.host.time.now() / 1000) + 6000;
      alice.host.storage.set(`vault-box-at-${hex(utf8(longWs))}-${hex(utf8(shortDev))}-${hex(utf8(shortSub))}`, utf8(String(subLegacyAt)));
      const shortPaired = await alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, shortDev, pairSigner, [shortSub], [longWs]));
      assert.equal(shortPaired.certs[longWs]!.at, subLegacyAt + 1, "legacy per-sub watermark must migrate monotonically");

      // Tighter FS limit (e.g. Android fscrypt / Windows MAX_PATH) causing ENAMETOOLONG on legacy key <= 247B: treated as absent.
      const tightDev = "c".repeat(64);
      maxKeyLen = 150;
      const tightPaired = await alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, tightDev, pairSigner, ["tight-sub"], [longWs]));
      assert.ok(tightPaired.certs[longWs]!.at > 0, "ENAMETOOLONG on legacy fallback must not block box cert issuance");

      // Non-POSIX host (e.g. Web IndexedDB) that previously stored a >247B legacy per-sub key MUST preserve its floor.
      const idbDev = "e".repeat(64);
      const idbAt = Math.floor(alice.host.time.now() / 1000) + 7000;
      const idbLegacyKey = `vault-box-at-${hex(utf8(longWs))}-${hex(utf8(idbDev))}-${hex(utf8(longSub))}`;
      assert.ok(idbLegacyKey.length > 247, "precondition: IndexedDB legacy per-sub key exceeds 247B");
      maxKeyLen = Number.MAX_SAFE_INTEGER;
      alice.host.storage.set(idbLegacyKey, utf8(String(idbAt)));
      const idbPaired = await alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, idbDev, pairSigner, [longSub], [longWs]));
      assert.equal(idbPaired.certs[longWs]!.at, idbAt + 1, "IndexedDB host must migrate >247B legacy per-sub watermark");

      // Windows (FB-127): a name over 255 characters is ERROR_INVALID_NAME (123), said in the system's language. A long
      // sub's legacy key is then absent, and the pre-sub floor (a shorter name) still holds.
      const winGet = alice.host.storageGet;
      const winSub = `pw-${"0123456789abcdef".repeat(2)}`;
      const win = (most: number) => (key: string) =>
        key.length > most ? Effect.fail(new HostError("文件名、目录名或卷标语法不正确。 (os error 123)")) : origGet(key);
      const winDev = "f".repeat(64);
      const winAt = Math.floor(alice.host.time.now() / 1000) + 8000;
      assert.ok(`vault-box-at-${hex(utf8(longWs))}-${hex(utf8(winDev))}-${hex(utf8(winSub))}`.length > 255, "precondition: past what Windows takes");
      alice.host.storage.set(`vault-box-at-${hex(utf8(longWs))}-${hex(utf8(winDev))}`, utf8(String(winAt)));
      alice.host.storageGet = win(255);
      const winPaired = await alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, winDev, pairSigner, [winSub], [longWs]));
      assert.equal(winPaired.certs[longWs]!.at, winAt + 1, "ERROR_INVALID_NAME on a legacy key over 255 characters must be taken as absent");
      // (123 of a name within 255 characters is no name too long, e.g. Linux's ENOMEDIUM: fails closed)
      alice.host.storageGet = win(150);
      await assert.rejects(
        () => alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, "9".repeat(64), pairSigner, ["u9"], [longWs])),
        (err: unknown) => err instanceof CoreError && err.code === "host" && String(err.cause ?? "").includes("os error 123"),
        "123 on a key within 255 characters must fail closed",
      );
      alice.host.storageGet = winGet;

      // Real EIO on legacy fallback MUST still fail closed (never silently ignore non-ENAMETOOLONG storage failures).
      maxKeyLen = 247;
      const eioDev = "d".repeat(64);
      failLegacyEioKey = `vault-box-at-${hex(utf8(longWs))}-${hex(utf8(eioDev))}-${hex(utf8("eio-sub"))}`;
      await assert.rejects(
        () => alice.core.inner.runner.run(pairBoxCerts(alice.core.inner, eioDev, pairSigner, ["eio-sub"], [longWs])),
        (err: unknown) => err instanceof CoreError && err.code === "host" && String(err.cause ?? "").includes("EIO: disk read error"),
        "non-ENAMETOOLONG EIO on legacy fallback must still fail closed",
      );
    } finally {
      alice.host.storageGet = origGet;
      alice.host.storageSet = origSet;
    }

    // R8 P1-1: moved-workspace `inForce.extraDevices` stores flat `LockDevice` rows (`{ id, sub, label, ... }`).
    // Verify `deviceLabelOf` resolves Bob's label without throwing TypeError in BOTH `VaultsView` and `LockPromptsView`!
    const movedDev = sharedDev;
    const movedBobKey = edKey(fill(101));
    const movedBobBox = boxPublic(fill(102));
    const movedBobPKey = edKey(bobPSeed);
    const movedBobChain = [
      lockEntry(next("person:bob", null, 1100, "genesis", { sub: "bob", device: { key: movedBobPKey.id, id: movedDev, label: "Bob Moved Laptop", sign_key: movedBobKey.id } }), movedBobPKey),
    ];
    const carolKey = edKey(fill(104));
    const carolPKey = edKey(fill(105));
    const carolDev = "cc".repeat(32);
    const carolGenEntry = lockEntry(next("person:carol", null, 1000, "genesis", { sub: "carol", device: { key: carolPKey.id, id: carolDev, label: "Carol Root", sign_key: carolKey.id } }), carolPKey);
    const carolGenesis = entryHash(carolGenEntry);
    const aliceGenesis = entryHash(alice.core.inner.adb.personal().pinnedOf("alice")[0]!);
    const bobGenesis = entryHash(movedBobChain[0]!);
    const carolChain: Entry[] = [carolGenEntry];
    const carolBodies: Record<string, unknown>[] = [];
    let prevStmt: string | null = null;
    for (const [idx, baseBody] of [
      { ws: "ws", kind: "open", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] }, email: "carol@x.com" },
      { ws: "ws", kind: "member", sub: "alice", email: "alice@x.com", role: "owner", lock: aliceGenesis },
      { ws: "ws", kind: "member", sub: "bob", email: "bob@x.com", role: "member", lock: bobGenesis },
    ].entries()) {
      const b: Record<string, unknown> = { ...baseBody, prev: prevStmt, salt: (idx + 1).toString(16).padStart(32, "0") };
      const h: string | null = bodyHash(b);
      assert.ok(h, "precondition: statement body hash must compute");
      carolBodies.push(b);
      carolChain.push(lockEntry(
        next("person:carol", { seq: carolChain.length - 1, hash: entryHash(carolChain[carolChain.length - 1]!), genesis: carolGenesis }, 1010 + idx, "ws", { t: wsTag("ws", carolGenesis), h }),
        carolPKey,
      ));
      prevStmt = h;
    }
    chains.bob = movedBobChain;
    roles.bob = "member";
    wsMembers.push({ sub: "bob", email: "bob@x.com", name: "Bob", role: "member" });
    const movedBobCert = sign(
      { v: 1 as const, ws: "ws", device: movedDev, box: movedBobBox, at: 1800 },
      TAG.box,
      { id: movedBobKey.id, signBytes: movedBobKey.signBytes } as unknown as Signer,
    );
    const movedBobAsk = sign(
      { v: 1 as const, ws: "ws", vault: teamVault.id, device: movedDev, box: movedBobBox, at: 999_999_999 },
      TAG.ask,
      { id: movedBobKey.id, signBytes: movedBobKey.signBytes } as unknown as Signer,
    );
    st.boxes.set(`${movedDev}\0${movedBobKey.id}`, movedBobCert);
    st.asks.set(`${teamVault.id}\0${movedDev}\0${movedBobKey.id}`, movedBobAsk);
    await alice.sync();
    // Add Bob back to `teamVault` so Bob's `movedDev` appears in `pendingDevices` and `LockPromptsView`.
    await alice.ask("vault.addMember", { vault: teamVault.id, sub: "bob" });
    const origLockRec = structuredClone(alice.core.inner.data.record("lock", "ws"));
    const origLockLogs = structuredClone(alice.core.inner.data.record("lockLogs", "ws"));
    const origLockBodies = structuredClone(alice.core.inner.data.record("lockBodies", "ws"));
    const wsClient2 = alice.core.connect();
    try {
      subscribe(alice.core, wsClient2, 902, { topic: "workspaces" });
      await alice.host.time.pass(200);
      const movedRootEntry = lockEntry(next("ws", null, 1000, "genesis", {
        owner: "carol", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
        members: [{ sub: "carol", email: "carol@x.com", role: "owner" }],
        devices: [{ id: carolDev, sub: "carol", kind: "app", label: "Carol Root", sign_key: carolKey.id }],
        passkeys: [], stations: [], gateways: [],
      }), carolKey);
      const movedEntry = lockEntry(next("ws", { seq: 0, hash: entryHash(movedRootEntry), genesis: entryHash(movedRootEntry) }, 1050, "moved", { root: carolGenesis }), carolKey);
      alice.core.inner.data.put("lock", "ws", { entries: [movedRootEntry, movedEntry], head: entryHash(movedEntry), genesis: entryHash(movedRootEntry), seq: 1 });
      alice.core.inner.data.put("lockLogs", "ws", { logs: [{ genesis: carolGenesis, entries: carolChain }, { genesis: bobGenesis, entries: movedBobChain }] });
      alice.core.inner.data.put("lockBodies", "ws", { bodies: carolBodies });
      const foldedMoved = stateOf(alice.core.inner, "ws");
      assert.ok(
        foldedMoved.extraDevices?.some((d) => d.id === movedDev && d.sub === "bob"),
        `precondition: moved stateOf must carry Bob in flat extraDevices (got devices=${foldedMoved.devices.size}, extra=${foldedMoved.extraDevices?.length ?? 0})`,
      );
      const vView = vaultsView(alice.core.inner, "ws") as { vaults: { id: string; pendingDevices?: { device: string; sub?: string; deviceText: string }[] }[] };
      const teamRow = vView.vaults.find((v) => v.id === teamVault.id);
      const bobMovedPending = teamRow?.pendingDevices?.find((d) => d.device === movedDev && d.sub === "bob");
      assert.ok(bobMovedPending, "VaultsView must render Bob's moved-workspace colliding pendingDevices row without throwing");
      assert.ok(bobMovedPending!.deviceText.includes("Bob Moved Laptop"), `expected Bob's moved label, got: ${bobMovedPending!.deviceText}`);
      const movedPrompts = vaultAsks(alice.core.inner) as { vault: string; device: string; sub?: string; deviceText: string }[];
      const bobMovedPrompt = movedPrompts.find((p) => p.vault === teamVault.id && p.device === movedDev && p.sub === "bob");
      assert.ok(bobMovedPrompt, "LockPromptsView must render Bob's moved-workspace colliding ask without throwing");
      assert.ok(bobMovedPrompt!.deviceText.includes("Bob Moved Laptop"), `expected Bob's moved prompt label, got: ${bobMovedPrompt!.deviceText}`);
    } finally {
      alice.core.disconnect(wsClient2);
      alice.core.inner.data.put("lock", "ws", origLockRec);
      alice.core.inner.data.put("lockLogs", "ws", origLockLogs);
      alice.core.inner.data.put("lockBodies", "ws", origLockBodies);
    }
  } finally {
    alice.core.close();
  }
});
