// Wave 6C-2: End-to-end client-core <-> REAL Node station (`station/src/api/routes/vault.ts` + SQLite `VaultStore` +
// `personalVaultLock` / `personalOwnVaultChains`) tests for 24-word personal-vault recovery via `person:<sub>`
// per-workspace `recovery_pub` & `recovery_succeeds`:
// 1) Main chain: `vault.setup` pins `recovery_pub` on `root A`, later `vault.create` makes a 2nd personal vault,
//    `D_new` replaces `A -> B` and sees `canRecoverReplaced: true` with `vaults: []`; wrong 24 words return
//    `{ recovered: 0, others: 0 }`; missing B delivery returns `vault_recovery_root_missing`; modified vault fails
//    closed (`vault_recovery_unverified`); valid recovery writes `recovery_succeeds` on `root B`, advances station
//    `chosen()` to `B`, recovers BOTH vault #1 AND vault #2 (never skipping vault #2), preserves verified metadata &
//    listings, survives transient item-write 503 + full Core restart (keeping `canRecoverReplaced: true`), and
//    migrates a late offline-station (`st2`) item via retained `before[id][0]`;
// 2) Concurrent dual-station recovery (`B1` on `st1`, `B2` on `st2`) converges deterministically across stations via
//    bidirectional `?copy=1` + derives identical `recoveryNextKey` + allows ordinary writes under the winning root;
// 3) Teammate (`Bob`) already holding a shared personal vault signed by `A` receives `B` (`recovery_succeeds -> A`)
//    and advances `mergeMemberChain` to `B` cleanly without getting stuck in `later`;
// 4) Normal same-root 24-word recovery succeeds when an earlier-epoch item exists without interrupting other vaults;
// 5) Device retaining `vaultTook` from root A after switching to root B enters re-anchor cleanly (not `vault_waiting`);
// 6) Strict `PUT /vault/items` response verification + verified corrupt item marked `unrecoverable: 1` without looping,
//    while missing verification history and reachable secondary-station read failures remain `retryable`.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { type Entry, entryHash, next } from "../src/lock.ts";
import { PERSONAL_KEY } from "../src/personal-lock.ts";
import type { HttpRequest, HttpResponse } from "../src/host.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import type { StationAddr } from "../src/station/addr.ts";
import type { FakeHost } from "../src/testing.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type Item, type Vault, TAG, decrypt, fromWords, itemContext, keyContext, openSeal, recoveryPair, recoverySignPair, recoveryWsTag, sealWith, sign, signPersonRecoveryPub, toWords,
} from "../src/vault/crypto.ts";
import { vaultCome, vaultsView } from "../src/views/vault.ts";
import { signerKnown } from "../src/views/lock.ts";
import { account, call } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { started, stationLater, stationReplies } from "./station-fixture.ts";
import {
  personalOwnVaultChains, personalVaultChainPaths, personalVaultChains, personalVaultLock, type PersonalSources, type VaultsHeld,
} from "../../../station/src/cloud/vault-lock.ts";
import { routes as vaultRoutes } from "../../../station/src/api/routes/vault.ts";
import { certOk } from "../../../station/src/vault/crypto.ts";
import { VaultStore } from "../../../station/src/vault/store.ts";
import type { Request as StationRequest } from "../../../station/src/api/request.ts";
import type { Viewer } from "../../../station/src/mesh/credential.ts";
import { personFold } from "../../../shared/lock.ts";

const unhex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

function edKey(seed: Uint8Array) {
  const pubHex = hex(ed25519.getPublicKey(seed));
  return { id: `ed25519:${pubHex}`, hex: pubHex, signBytes: (b: Uint8Array) => hex(ed25519.sign(b, seed)) };
}

function makePersonalChain(sub: string, devId: string, personalSeed: Uint8Array, signKeyId: string, at: number): { genesis: string; entries: Entry[] } {
  const pk = edKey(personalSeed);
  const e = next(`person:${sub}`, null, at, "genesis", { sub, device: { key: pk.id, id: devId, label: `${sub}-${at}`, sign_key: signKeyId } });
  const h = entryHash(e);
  const entry: Entry = {
    ...e,
    sig: { key: pk.id, alg: "Ed25519", sig: pk.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(h)])) },
  };
  return { genesis: h, entries: [entry] };
}

/// Real Node station backed by SQLite `VaultStore`, real `personalVaultLock` / `personalOwnVaultChains`, and
/// real `station/src/api/routes/vault.ts` handlers.
function makeRealNodeStation(ws: string, sub: string, extraMembers: [string, string, string][] = [["bob", "bob@example.com", "member"], ["eve", "eve@example.com", "member"]]) {
  const db = new DatabaseSync(":memory:");
  const vaults = new VaultStore(db);
  const cacheOwner = {};
  let chainsVer = 1;
  const chainsByGen = new Map<string, Entry[]>();
  const membersMap = new Map<string, string>([[sub, `${sub}@example.com`]]);
  const rolesMap = new Map<string, string>([[sub, "owner"]]);
  for (const [mSub, mEmail, mRole] of extraMembers) {
    membersMap.set(mSub, mEmail);
    rolesMap.set(mSub, mRole);
  }
  const sources: PersonalSources = {
    chains: {
      version: () => chainsVer,
      every: () => [...chainsByGen.entries()],
    },
    members: {
      version: () => 1,
      members: () => membersMap,
      roles: () => rolesMap,
    },
  };
  const held: VaultsHeld = {
    version: () => vaults.version(),
    vaults: (w) => vaults.vaults(w),
    boxes: (w) => vaults.boxes(w),
    certOk: (lock, cert) => certOk(lock, cert) === null,
  };
  const getLock = (w: string) => personalVaultLock(cacheOwner, w, sources, held);
  const getChains = (w: string) => personalVaultChains(w, sources, held);
  const getOwnChains = (w: string, s: string) => personalOwnVaultChains(w, sources, s);
  const getChainPaths = (w: string) => personalVaultChainPaths(w, sources, held);
  const api = vaultRoutes({
    vaults,
    lock: (w) => getLock(w),
    chains: (w) => getChains(w),
    ownChains: (w, s) => getOwnChains(w, s),
    chainPaths: (w) => getChainPaths(w),
  });

  let overrideGetVaults: ((vs: Vault[]) => Vault[]) | null = null;
  let overrideGetItems: ((its: Item[]) => Item[]) | null = null;
  let failPutItemOnce: ((it: Item) => boolean) | null = null;
  let failGetItems = false;
  let overridePutItemBody: ((it: Item) => unknown | null) | null = null;
  let dropPersonPost = false;

  const callRoute = async (method: string, pathWithQuery: string, bodyBytes?: Uint8Array, device = "", viewerSub = sub): Promise<{ status: number; body: string }> => {
    const [path, queryStr] = pathWithQuery.split("?");
    const route = api.find((r) => r.method === method && r.pattern.test(path!));
    if (!route) return { status: 404, body: JSON.stringify({ error: "no route" }) };
    const match = route.pattern.exec(path!)!;
    const role = rolesMap.get(viewerSub) ?? "member";
    const viewer: Viewer = { sub: viewerSub, email: membersMap.get(viewerSub) ?? `${viewerSub}@example.com`, name: viewerSub, workspace: ws, role, device };
    const req: StationRequest = {
      method,
      path: path!,
      query: queryStr ? (queryStr.split("&").map((kv) => kv.split("=").map(decodeURIComponent)) as [string, string][]) : [],
      headers: {},
      body: bodyBytes ? Buffer.from(bodyBytes) : Buffer.alloc(0),
      viewer,
      lang: "en",
    };
    const ans = await route.handle(req, match.slice(1));
    return { status: ans.status, body: String(ans.body) };
  };

  const upsertChain = (entries: Entry[]) => {
    if (entries.length === 0) return;
    const gen = entryHash(entries[0]!);
    const prev = chainsByGen.get(gen);
    if (prev === undefined || entries.length >= prev.length) {
      chainsByGen.set(gen, [...entries]);
      chainsVer++;
    }
  };

  const handler = (device: string, viewerSub = sub) => (req: HttpRequest): Promise<HttpResponse> | undefined => {
    const urlPath = req.url.replace("https://stillfail.test/admin/api", "");
    if (urlPath.startsWith("/lock/person") && req.method === "POST") {
      return (async () => {
        if (dropPersonPost) {
          return { status: 503, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify({ error: "offline" })) };
        }
        const parsed = req.body ? (JSON.parse(new TextDecoder().decode(req.body)) as { chain?: Entry[]; entries?: Entry[] }) : {};
        const incoming = Array.isArray(parsed.chain) ? parsed.chain : Array.isArray(parsed.entries) ? parsed.entries : [];
        if (incoming.length > 0) {
          const first = incoming[0]!;
          let gen: string | null = first.seq === 0 ? entryHash(first) : null;
          if (gen === null && typeof first.prev === "string") {
            for (const [g, c] of chainsByGen.entries()) {
              if (c.some((e) => entryHash(e) === first.prev)) {
                gen = g;
                break;
              }
            }
          }
          if (gen === null) {
            return { status: 409, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify({ error: "unknown root" })) };
          }
          const cur = chainsByGen.get(gen) ?? [];
          const bySeq = new Map<number, Entry>();
          for (const e of cur) bySeq.set(e.seq, e);
          for (const e of incoming) bySeq.set(e.seq, e);
          const merged = [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e);
          personFold(merged, viewerSub);
          upsertChain(merged);
          return { status: 200, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify({ chain: merged })) };
        }
        return { status: 200, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify({ ok: true })) };
      })();
    }
    if (!urlPath.startsWith("/vault/")) return undefined;
    return (async () => {
      if (req.method === "GET" && urlPath.startsWith("/vault/items") && failGetItems) {
        return { status: 503, headers: [["content-type", "application/json"]], body: utf8(JSON.stringify({ error: "secondary station read failure" })) };
      }
      if (req.method === "PUT" && urlPath.startsWith("/vault/items") && failPutItemOnce !== null && req.body) {
        const parsed = JSON.parse(new TextDecoder().decode(req.body)) as Item;
        if (failPutItemOnce(parsed)) {
          return {
            status: 503,
            headers: [["content-type", "application/json"]],
            body: utf8(JSON.stringify({ error: "transient item write error", code: "unavailable" })),
          };
        }
      }
      if (req.method === "PUT" && urlPath.startsWith("/vault/items") && overridePutItemBody !== null && req.body) {
        const parsed = JSON.parse(new TextDecoder().decode(req.body)) as Item;
        const custom = overridePutItemBody(parsed);
        if (custom !== null) {
          return {
            status: 200,
            headers: [["content-type", "application/json"]],
            body: utf8(JSON.stringify(custom)),
          };
        }
      }
      const res = await callRoute(req.method, urlPath, req.body ?? undefined, device, viewerSub);
      let outBody = res.body;
      if (res.status === 200 && req.method === "GET" && urlPath === "/vault/vaults" && overrideGetVaults !== null) {
        const parsed = JSON.parse(outBody) as { vaults: Vault[] };
        outBody = JSON.stringify({ vaults: overrideGetVaults(parsed.vaults) });
      }
      if (res.status === 200 && req.method === "GET" && urlPath.startsWith("/vault/items") && overrideGetItems !== null) {
        const parsed = JSON.parse(outBody) as { items: Item[] };
        outBody = JSON.stringify({ items: overrideGetItems(parsed.items) });
      }
      return { status: res.status, headers: [["content-type", "application/json"]], body: utf8(outBody) };
    })();
  };

  return {
    vaults,
    getLock: () => getLock(ws),
    getChain: (gen: string) => chainsByGen.get(gen),
    addChain(gen: string, entries: Entry[]) {
      chainsByGen.set(gen, [...entries]);
      chainsVer++;
    },
    callRoute,
    handler,
    setOverride(vFn: ((vs: Vault[]) => Vault[]) | null, iFn: ((its: Item[]) => Item[]) | null) {
      overrideGetVaults = vFn;
      overrideGetItems = iFn;
    },
    setFailPutItemOnce(fn: ((it: Item) => boolean) | null) {
      failPutItemOnce = fn;
    },
    setFailGetItems(v: boolean) {
      failGetItems = v;
    },
    setDropPersonPost(v: boolean) {
      dropPersonPost = v;
    },
    setOverridePutItemBody(fn: ((it: Item) => unknown | null) | null) {
      overridePutItemBody = fn;
    },
  };
}

let devSeq = 1;
async function bootDevice(opts: {
  sub: string;
  email: string;
  role?: "owner" | "admin" | "member";
  devId: string;
  signerSeed: Uint8Array;
  personalSeed: Uint8Array;
  chain: Entry[];
  st: ReturnType<typeof makeRealNodeStation>;
  extraStations?: { id: string; st: ReturnType<typeof makeRealNodeStation> }[];
  members?: { sub: string; email: string; name: string; role: string }[];
  persistStorage?: Map<string, Uint8Array>;
  persistSecure?: Map<string, { value: Uint8Array; user: boolean }>;
  persistVault?: unknown;
  persistItems?: { vaultId: string; items: unknown };
  persistTook?: unknown;
  failCloudPersonLock?: () => boolean;
}) {
  const signer = edKey(opts.signerSeed);
  let cloudChain = [...opts.chain];
  const wire = opts.extraStations !== undefined
    ? (host: FakeHost) => {
        const inner = new HostWire(host);
        return {
          request: (station: StationAddr, head: RequestHead, body: Uint8Array) =>
            inner.request(station, { ...head, headers: [...head.headers, ["x-test-station", station.station]] }, body),
        } as StationWire;
      }
    : undefined;
  const s = await started(undefined, 0, wire, (x) => {
    x.host.appKeys = true;
    if (opts.persistStorage) {
      for (const [k, v] of opts.persistStorage.entries()) x.host.storage.set(k, v.slice());
    }
    if (opts.persistSecure) {
      for (const [k, v] of opts.persistSecure.entries()) x.host.secure.set(k, { value: v.value.slice(), user: v.user });
    }
    x.host.store(STORAGE_KEY, [account(opts.sub, opts.email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: opts.signerSeed, user: false });
    x.host.secure.set(PERSONAL_KEY, { value: opts.personalSeed, user: false });
    x.host.storage.set("personal-signer-id", utf8(edKey(opts.personalSeed).id));
    x.host.store(`personal-lock-${hex(utf8(opts.sub))}`, cloudChain);
    x.cloud.role = opts.role ?? "owner";
    x.cloud.also = {
      locked: false,
      members: opts.members ?? [{ sub: opts.sub, email: opts.email, name: opts.sub, role: opts.role ?? "owner" }],
      ...(opts.extraStations !== undefined
        ? {
            stations: [
              { id: "st", name: "st", online: true, last_seen: null },
              ...opts.extraStations.map((es) => ({ id: es.id, name: es.id, online: true, last_seen: null })),
            ],
          }
        : {}),
    };
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) {
        if (req.method === "POST" && opts.failCloudPersonLock?.()) return undefined;
        if (req.method === "POST" && req.body) {
          const parsed = JSON.parse(new TextDecoder().decode(req.body)) as { entries?: Entry[] };
          if (Array.isArray(parsed.entries) && parsed.entries.length > 0) {
            const bySeq = new Map<number, Entry>();
            for (const e of cloudChain) bySeq.set(e.seq, e);
            for (const e of parsed.entries) bySeq.set(e.seq, e);
            const merged = [...bySeq.entries()].sort((a, b) => a[0] - b[0]).map(([, e]) => e);
            personFold(merged, opts.sub);
            cloudChain = merged;
          }
        }
        return { entries: cloudChain };
      }
      return undefined;
    });
    stationLater(x.host, (req: HttpRequest) => {
      if (req.url.includes("/v1/me/personal-lock") && req.method === "POST" && opts.failCloudPersonLock?.()) {
        return Promise.resolve({
          status: 503,
          headers: [["content-type", "application/json"]],
          body: utf8(JSON.stringify({ error: "cloud temporarily unavailable" })),
        });
      }
      if (opts.extraStations) {
        const target = req.headers.find(([k]) => k === "x-test-station")?.[1];
        const extra = opts.extraStations.find((es) => es.id === target);
        if (extra) return extra.st.handler(opts.devId, opts.sub)(req);
      }
      return opts.st.handler(opts.devId, opts.sub)(req);
    });
  });
  s.core.inner.mesh = () => withoutMesh(opts.devId);
  if (opts.persistVault !== undefined) s.core.inner.data.put("vault", "ws", opts.persistVault);
  if (opts.persistItems !== undefined) s.core.inner.data.put("vaultItems", `ws/${opts.persistItems.vaultId}`, opts.persistItems.items);
  if (opts.persistTook !== undefined) s.core.inner.data.put("vaultTook", "ws", opts.persistTook);
  signerKnown(s.core.inner, signer.id);
  await s.host.time.pass(1000 * (++devSeq));
  s.core.inner.runner.fork(Effect.ignore(s.core.inner.adb.personal().refresh(opts.sub)));
  await s.host.time.pass(200);
  vaultCome(s.core.inner, "ws");
  const ui = s.core.connect();
  let nextId = 100;
  const askRaw = async (name: string, params: Record<string, unknown> = {}) => {
    const id = ++nextId;
    s.host.takeEmitted();
    call(s.core, ui, id, name, { workspace: "ws", ...params });
    let found: any;
    for (let i = 0; i < 80 && found === undefined; i++) {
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
  const sync = async () => {
    for (const a of s.core.inner.stations.also) {
      s.core.inner.runner.fork(Effect.ignore(a.read("ws/st")));
      for (const es of opts.extraStations ?? []) {
        s.core.inner.runner.fork(Effect.ignore(a.read(`ws/${es.id}`)));
      }
    }
    await s.host.time.pass(300);
  };
  return { s, ask, askRaw, sync, getCloudChain: () => cloudChain };
}

test("Wave 6C-2 E2E (real Node stations): person-chain recovery_pub/recovery_succeeds -> multi-vault recovery -> crash resume -> late st2 item & secondary read failure", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(1)).hex;
  const oldSignerSeed = fill(2);
  const oldPersonalSeed = fill(3);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(11)).hex;
  const newSignerSeed = fill(12);
  const newPersonalSeed = fill(13);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st1 = makeRealNodeStation("ws", sub);
  const st2 = makeRealNodeStation("ws", sub);
  st1.addChain(rootA.genesis, rootA.entries);
  st2.addChain(rootA.genesis, rootA.entries);

  // 1. D_old on root A runs vault.setup (pinning recovery_pub[wsTag] on root A), creates a SECOND personal vault
  //    in a subsequent call (Astra P1-3 & Opus P2-R4-C), saves 2 items on st1, plus a 3rd item ONLY on st2.
  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st1,
  });
  let vaultId = "";
  let vaultId2 = "";
  let words = "";
  let itemId1 = "";
  let itemId2 = "";
  let itemIdSt2 = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const v0 = st1.vaults.vault("ws", vaultId)!;
    assert.ok(v0);

    // Verify recovery_pub[wsTag] was pinned immutably on person:alice root A!
    const aChain = st1.getChain(rootA.genesis)!;
    const aFolded = personFold(aChain, sub);
    const wsTag = recoveryWsTag(sub, "ws");
    assert.equal(aFolded.recovery_pubs?.[wsTag], recoverySignPair(fromWords(words)).pub);
    st2.addChain(rootA.genesis, aChain);

    // Create a 2nd personal vault (no seed in memory) — MUST ALSO be recovered without being skipped!
    const created2 = await dOld.ask("vault.create", { name: "Second Personal Vault" });
    vaultId2 = created2.id;
    await dOld.ask("vault.putItem", {
      vault: vaultId2,
      plain: { kind: "token", name: "Vault 2 Secret", fields: { value: "tok_vault2_ok" }, domains: [], notes: "" },
    });

    const p1 = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Prod Token", fields: { value: "tok_secret_1" }, domains: ["api.example.com"], notes: "n1" },
      listing: { name: "Prod Token", kind: "token", modes: ["proxy"], hosts: ["api.example.com"] },
    });
    const p2 = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Second Token", fields: { value: "tok_secret_2" }, domains: ["db.example.com"], notes: "n2" },
      listing: { name: "Second Token", kind: "token", modes: ["proxy"], hosts: ["db.example.com"] },
    });
    itemId1 = p1.id;
    itemId2 = p2.id;

    // Write a 3rd item signed by D_old ONLY to st2 (absent from st1 during initial recovery).
    const dOldSt2 = await bootDevice({
      sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: aChain, st: st2,
      persistStorage: new Map(dOld.s.host.storage), persistSecure: new Map(dOld.s.host.secure),
    });
    try {
      for (const b of st1.vaults.boxes("ws")) {
        assert.equal((await st2.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(b)), oldDevId)).status, 200);
      }
      assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
      await dOldSt2.sync();
      const p3 = await dOldSt2.ask("vault.putItem", {
        vault: vaultId,
        plain: { kind: "token", name: "Offline Station Token", fields: { value: "tok_secret_st2" }, domains: ["st2.example.com"], notes: "n3" },
        listing: { name: "Offline Station Token", kind: "token", modes: ["proxy"], hosts: ["st2.example.com"] },
      });
      itemIdSt2 = p3.id;
      assert.equal(st2.vaults.items("ws", vaultId).find((i) => i.id === itemIdSt2)!.epoch, 0);
    } finally {
      dOldSt2.s.core.close();
    }

    assert.equal(st1.getLock().persons.get(sub), rootA.genesis);
    assert.equal(st2.getLock().persons.get(sub), rootA.genesis);
  } finally {
    dOld.s.core.close();
  }

  // 2. D_new boots fresh on replacement root B.
  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
  });
  let storageSnap!: Map<string, Uint8Array>;
  let secureSnap!: Map<string, { value: Uint8Array; user: boolean }>;
  let vaultRecordSnap: unknown;
  let itemsRecordSnap: unknown;
  let rootBChainSnap!: Entry[];
  try {
    await dNew.sync();

    // 2a. UI visibility: vaultsView exposes `canRecoverReplaced: true` while `vaults` is empty!
    const viewBefore = vaultsView(dNew.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewBefore.canRecoverReplaced, true);
    assert.equal(viewBefore.vaults.length, 0);

    // 2b. Wrong 24 words return `{ recovered: 0, others: 0 }` and leave st1 on root A.
    const wrongWords = toWords(fill(0x77));
    assert.notEqual(wrongWords, words);
    const wrongRes = await dNew.ask("vault.recover", { words: wrongWords });
    assert.deepEqual(wrongRes, { recovered: 0, others: 0 });
    assert.equal(st1.getLock().persons.get(sub), rootA.genesis);

    // 2c. Correct 24 words when station rejects/misses POST /lock/person MUST fail closed with `vault_recovery_root_missing`!
    st1.setDropPersonPost(true);
    const missingRoot = await dNew.askRaw("vault.recover", { words });
    assert.equal(missingRoot.error?.code, "vault_recovery_root_missing");
    assert.equal(st1.getLock().persons.get(sub), rootA.genesis);
    st1.setDropPersonPost(false);

    // 2d. Modified vault record breaking v0.sig under verified root A MUST fail closed with `vault_recovery_unverified`!
    st1.setOverride(
      (vs) => vs.map((v) => v.epoch === 0 ? { ...v, name: "ALT_NAME", members: [sub, "eve"], lasts: "chat" } : v),
      null,
    );
    const dAltered = await bootDevice({
      sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
    });
    try {
      await dAltered.sync();
      const unverifiedRes = await dAltered.askRaw("vault.recover", { words });
      assert.equal(unverifiedRes.error?.code, "vault_recovery_unverified");
      assert.equal(st1.getLock().persons.get(sub), rootA.genesis);
    } finally {
      dAltered.s.core.close();
    }
    st1.setOverride(null, null);

    // 3. Genuine recovery with transient PUT /vault/items 503 on item #2:
    //    - BOTH vault #1 AND vault #2 are re-keyed onto root B (never skipping vault #2!),
    //    - verified metadata & item #1 listing are preserved,
    //    - transient failure surfaces `vault_recovery_incomplete` and leaves `canRecoverReplaced: true` across restart!
    let failedItem2Once = false;
    st1.setFailPutItemOnce((it) => {
      if (it.id === itemId2 && !failedItem2Once) {
        failedItem2Once = true;
        return true;
      }
      return false;
    });
    await dNew.sync();

    const incomplete = await dNew.askRaw("vault.recover", { words });
    assert.equal(incomplete.error?.code, "vault_recovery_incomplete");
    st1.setFailPutItemOnce(null);

    assert.equal(st1.getLock().persons.get(sub), rootB.genesis);
    const v1 = st1.vaults.vault("ws", vaultId)!;
    const v2Moved = st1.vaults.vault("ws", vaultId2)!;
    assert.equal(v1.seq, 1);
    assert.equal(v1.epoch, 1);
    assert.equal(v2Moved.seq, 1, "second personal vault MUST ALSO be recovered (Astra P1-3)");
    assert.equal(v2Moved.epoch, 1);
    assert.deepEqual(v1.members, [sub]);
    const migrated1 = st1.vaults.items("ws", vaultId).find((i) => i.id === itemId1)!;
    assert.equal(migrated1.epoch, 1);
    assert.equal(migrated1.listing?.name, "Prod Token", "verified item listing must be preserved");
    assert.equal(st1.vaults.items("ws", vaultId).find((i) => i.id === itemId2)!.epoch, 0);

    rootBChainSnap = dNew.getCloudChain();
    storageSnap = new Map(dNew.s.host.storage);
    secureSnap = new Map(dNew.s.host.secure);
    vaultRecordSnap = structuredClone(dNew.s.core.inner.data.record("vault", "ws"));
    itemsRecordSnap = structuredClone(dNew.s.core.inner.data.record("vaultItems", `ws/${vaultId}`));
  } finally {
    dNew.s.core.close();
  }

  // 4. Full app restart with BOTH st1 and real secondary station st2 online!
  //    4a. First verify Astra P2-2: if reachable secondary st2 fails GET /vault/items, recovery MUST report
  //        `vault_recovery_incomplete` and keep `canRecoverReplaced: true` (never silently complete)!
  st2.addChain(rootB.genesis, rootBChainSnap);
  assert.equal(st2.getLock().persons.get(sub), rootB.genesis, "st2 advances to rootB as soon as rootB chain arrives");
  const v1Now = st1.vaults.vault("ws", vaultId)!;
  assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v1Now)), newDevId)).status, 200);
  st2.setFailGetItems(true);

  const dRestart = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootBChainSnap, st: st1,
    extraStations: [{ id: "st2", st: st2 }],
    persistStorage: storageSnap, persistSecure: secureSnap,
    persistVault: vaultRecordSnap, persistItems: { vaultId, items: itemsRecordSnap },
  });
  try {
    await dRestart.sync();
    const viewMid = vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewMid.canRecoverReplaced, true, "post-restart partial migration MUST keep canRecoverReplaced: true");
    assert.equal(viewMid.vaults.length, 2);

    const secFailRes = await dRestart.askRaw("vault.recover", { words });
    assert.equal(secFailRes.error?.code, "vault_recovery_incomplete", "failed read on reachable secondary st2 MUST NOT report complete recovery");
    assert.equal((vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true);

    // 4b. Now st2 answers normally: REAL dual-station read discovers exclusive `itemIdSt2` directly from st2 and migrates it!
    st2.setFailGetItems(false);
    const resumeRes = await dRestart.ask("vault.recover", { words });
    assert.equal(resumeRes.recovered, 2);
    const migrated2 = st1.vaults.items("ws", vaultId).find((i) => i.id === itemId2)!;
    const migrated3 = st1.vaults.items("ws", vaultId).find((i) => i.id === itemIdSt2)!;
    assert.equal(migrated2.epoch, 1);
    assert.equal(migrated3.epoch, 1, "item exclusive to real secondary station st2 MUST migrate to epoch 1");

    const open1 = await dRestart.ask("vault.open", { vault: vaultId, item: itemId1 });
    const open2 = await dRestart.ask("vault.open", { vault: vaultId, item: itemId2 });
    const open3 = await dRestart.ask("vault.open", { vault: vaultId, item: itemIdSt2 });
    assert.equal(open1.plain.fields.value, "tok_secret_1");
    assert.equal(open2.plain.fields.value, "tok_secret_2");
    assert.equal(open3.plain.fields.value, "tok_secret_st2");

    const viewAfter = vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewAfter.canRecoverReplaced, undefined);
    assert.equal(viewAfter.vaults.length, 2);
  } finally {
    dRestart.s.core.close();
  }
});

test("Wave 6C-2 E2E: concurrent dual-station recovery (A -> B1 and A -> B2) converges station root selection deterministically and preserves monotonic writes", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(31)).hex;
  const oldSignerSeed = fill(32);
  const oldPersonalSeed = fill(33);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const d1DevId = edKey(fill(41)).hex;
  const d1SignerSeed = fill(42);
  const d1PersonalSeed = fill(43);
  const rootB1 = makePersonalChain(sub, d1DevId, d1PersonalSeed, edKey(d1SignerSeed).id, 2000);

  const d2DevId = edKey(fill(51)).hex;
  const d2SignerSeed = fill(52);
  const d2PersonalSeed = fill(53);
  const rootB2 = makePersonalChain(sub, d2DevId, d2PersonalSeed, edKey(d2SignerSeed).id, 2100);

  const st1 = makeRealNodeStation("ws", sub);
  const st2 = makeRealNodeStation("ws", sub);
  st1.addChain(rootA.genesis, rootA.entries);
  st2.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st1,
  });
  let vaultId = "";
  let words = "";
  let sharedItemId = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    st2.addChain(rootA.genesis, st1.getChain(rootA.genesis)!);
    const put1 = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Shared Key", fields: { value: "concurrent_secret_ok" }, domains: [], notes: "" },
    });
    sharedItemId = put1.id;
    const v0 = st1.vaults.vault("ws", vaultId)!;
    for (const b of st1.vaults.boxes("ws")) {
      assert.equal((await st2.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(b)), oldDevId)).status, 200);
    }
    assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
    for (const it of st1.vaults.items("ws", vaultId)) {
      assert.equal((await st2.callRoute("PUT", "/vault/items?copy=1", utf8(JSON.stringify(it)), oldDevId)).status, 200);
    }
  } finally {
    dOld.s.core.close();
  }

  st1.addChain(rootB1.genesis, rootB1.entries);
  st2.addChain(rootB2.genesis, rootB2.entries);
  const dev1 = await bootDevice({
    sub, email, devId: d1DevId, signerSeed: d1SignerSeed, personalSeed: d1PersonalSeed, chain: rootB1.entries, st: st1,
  });
  const dev2 = await bootDevice({
    sub, email, devId: d2DevId, signerSeed: d2SignerSeed, personalSeed: d2PersonalSeed, chain: rootB2.entries, st: st2,
  });
  try {
    await dev1.sync();
    await dev2.sync();
    assert.equal((await dev1.ask("vault.recover", { words })).recovered, 1);
    assert.equal((await dev2.ask("vault.recover", { words })).recovered, 1);

    // Partition heals: exchange chains; BOTH stations deterministically pick the SAME winning root (B2)!
    st1.addChain(rootB2.genesis, st2.getChain(rootB2.genesis)!);
    st2.addChain(rootB1.genesis, st1.getChain(rootB1.genesis)!);
    const winner = st1.getLock().persons.get(sub)!;
    assert.equal(st2.getLock().persons.get(sub), winner, "both stations MUST converge on the exact same winning root");
    assert.equal(winner, rootB2.genesis, "B2 wins deterministically over B1");

    // Winning device opens the recovered shared item cleanly and writes a new item monotonically on st2.
    const openShared = await dev2.ask("vault.open", { vault: vaultId, item: sharedItemId });
    assert.equal(openShared.plain.fields.value, "concurrent_secret_ok");
    const putNew = await dev2.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Post Convergence", fields: { value: "after_winner_ok" }, domains: [], notes: "" },
    });
    const openNew = await dev2.ask("vault.open", { vault: vaultId, item: putNew.id });
    assert.equal(openNew.plain.fields.value, "after_winner_ok");
  } finally {
    dev1.s.core.close();
    dev2.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra P1-5): teammate already holding A-signed shared personal vault advances cleanly to B without getting stuck in later", async () => {
  const aliceSub = "alice";
  const bobSub = "bob";
  const aOldDevId = edKey(fill(111)).hex;
  const aOldSigner = fill(112);
  const aOldPersonal = fill(113);
  const rootA = makePersonalChain(aliceSub, aOldDevId, aOldPersonal, edKey(aOldSigner).id, 1000);

  const aNewDevId = edKey(fill(114)).hex;
  const aNewSigner = fill(115);
  const aNewPersonal = fill(116);
  const rootB = makePersonalChain(aliceSub, aNewDevId, aNewPersonal, edKey(aNewSigner).id, 2000);

  const bobDevId = edKey(fill(117)).hex;
  const bobSigner = fill(118);
  const bobPersonal = fill(119);
  const bobRoot = makePersonalChain(bobSub, bobDevId, bobPersonal, edKey(bobSigner).id, 1005);

  const members = [
    { sub: aliceSub, email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: bobSub, email: "bob@example.com", name: "Bob", role: "admin" },
  ];
  const st = makeRealNodeStation("ws", aliceSub, [["bob", "bob@example.com", "admin"], ["eve", "eve@example.com", "member"]]);
  st.addChain(rootA.genesis, rootA.entries);
  st.addChain(bobRoot.genesis, bobRoot.entries);

  const dAliceOld = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aOldDevId, signerSeed: aOldSigner, personalSeed: aOldPersonal, chain: rootA.entries, st, members,
  });
  const dBob = await bootDevice({
    sub: bobSub, email: "bob@example.com", role: "admin", devId: bobDevId, signerSeed: bobSigner, personalSeed: bobPersonal, chain: bobRoot.entries, st, members,
  });
  let personalVaultId = "";
  let teamVaultId = "";
  let pOldId = "";
  let words = "";
  try {
    await dBob.sync();
    await dBob.ask("vault.setup");
    await dAliceOld.sync();
    const setupRes = await dAliceOld.ask("vault.setup");
    personalVaultId = setupRes.made;
    words = setupRes.words;
    const teamCreated = await dAliceOld.ask("vault.create", { name: "Team Shared", scope: "workspace", members: [aliceSub, bobSub] });
    teamVaultId = teamCreated.id;
    const pOld = await dAliceOld.ask("vault.putItem", {
      vault: teamVaultId,
      plain: { kind: "token", name: "Before Replace", fields: { value: "v0_shared" }, domains: [], notes: "" },
    });
    pOldId = pOld.id;
    // Bob syncs and caches Alice's root A via the A-signed workspace vault!
    await dBob.sync();
    const bobViewBefore = vaultsView(dBob.s.core.inner, "ws") as { vaults: { id: string }[] };
    assert.ok(bobViewBefore.vaults.some((v) => v.id === teamVaultId), "Bob holds Alice's A-signed shared workspace vault");
    const bobHeldBefore = dBob.s.core.inner.data.record("vault", "ws") as { memberChains?: Record<string, Entry[]> };
    assert.equal(entryHash(bobHeldBefore.memberChains![aliceSub]![0]!), rootA.genesis, "Bob initially caches Alice on root A");
  } finally {
    dAliceOld.s.core.close();
  }

  // Alice replaces A -> B and recovers her personal vault (writing recovery_succeeds -> A on root B).
  const dAliceNew = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aNewDevId, signerSeed: aNewSigner, personalSeed: aNewPersonal, chain: rootB.entries, st, members,
  });
  try {
    await dAliceNew.sync();
    const rec = await dAliceNew.ask("vault.recover", { words });
    assert.equal(rec.recovered, 1, "Alice recovers her personal vault onto root B");
    assert.ok(st.vaults.vault("ws", personalVaultId));

    // Bob syncs -> mergeMemberChain MUST advance Alice's chain A -> B via recovery_succeeds without getting stuck on A,
    // so Bob trusts Alice's B-signed BoxCert, grants Alice-B access to the team vault, and opens Alice-B's new item!
    await dBob.sync();
    const bobHeldAfter = dBob.s.core.inner.data.record("vault", "ws") as { memberChains?: Record<string, Entry[]> };
    assert.equal(entryHash(bobHeldAfter.memberChains![aliceSub]![0]!), rootB.genesis, "Bob's mergeMemberChain MUST advance Alice from root A to root B");

    // Bob unlocks the team vault (triggering automatic rekey of Alice's retired root-A device -> stripping root-A
    // and sealing epoch 1 to Bob + Alice's trusted root-B device), then Alice-B writes a new item and Bob opens it!
    const oldOpened = await dBob.ask("vault.open", { vault: teamVaultId, item: pOldId });
    assert.equal(oldOpened.plain.fields.value, "v0_shared");
    await dBob.s.host.time.pass(400);
    await dBob.sync();
    assert.equal(st.vaults.vault("ws", teamVaultId)!.epoch, 1, "Bob automatically rekeyed team vault to epoch 1 after Alice advanced A -> B");
    assert.equal(st.vaults.vault("ws", teamVaultId)!.keys.some((k) => k.cert.device === aNewDevId), true, "Bob sealed epoch 1 to Alice's new B-signed BoxCert");
    assert.equal(st.vaults.vault("ws", teamVaultId)!.keys.some((k) => k.cert.device === aOldDevId), false, "Alice's retired A-signed device stripped from team vault");

    await dAliceNew.sync();
    const pNew = await dAliceNew.ask("vault.putItem", {
      vault: teamVaultId,
      plain: { kind: "token", name: "After Replace", fields: { value: "v1_after_replace" }, domains: [], notes: "" },
    });
    await dBob.sync();
    const opened = await dBob.ask("vault.open", { vault: teamVaultId, item: pNew.id });
    assert.equal(opened.plain.fields.value, "v1_after_replace", "Bob MUST open Alice's post-replace B-signed item without getting stuck on A");
  } finally {
    dAliceNew.s.core.close();
    dBob.s.core.close();
  }
});

test("Wave 6C-2 E2E (Opus R2 P1-A): normal same-root 24-word recovery succeeds when an earlier-epoch item exists and does not interrupt remaining vaults", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const dev1Id = edKey(fill(61)).hex;
  const dev1SignerSeed = fill(62);
  const dev1PersonalSeed = fill(63);
  const dev2Id = edKey(fill(64)).hex;
  const dev2SignerSeed = fill(65);
  const dev2PersonalSeed = fill(66);

  const root1 = makePersonalChain(sub, dev1Id, dev1PersonalSeed, edKey(dev1SignerSeed).id, 1000);
  const pk1 = edKey(dev1PersonalSeed);
  const pk2 = edKey(dev2PersonalSeed);
  const e2Body = next(`person:${sub}`, { seq: 0, hash: root1.genesis, genesis: root1.genesis }, 1010, "device", {
    key: pk2.id, id: dev2Id, label: "alice-dev2", sign_key: edKey(dev2SignerSeed).id,
  });
  const e2Hash = entryHash(e2Body);
  const e2: Entry = {
    ...e2Body,
    sig: { key: pk1.id, alg: "Ed25519", sig: pk1.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(e2Hash)])) },
  };
  const p3 = edKey(fill(67));
  const work3 = edKey(fill(68));
  const id3 = edKey(fill(69)).hex;
  const makeEntry = (entries: Entry[], kind: string, body: Record<string, unknown>): Entry => {
    const last = entries.at(-1)!;
    const e = next(`person:${sub}`, { seq: last.seq, hash: entryHash(last), genesis: root1.genesis }, last.at + 1, kind, body);
    return { ...e, sig: { key: pk1.id, alg: "Ed25519", sig: pk1.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(e))])) } };
  };
  const sameRootChain = [root1.entries[0]!, e2];
  sameRootChain.push(makeEntry(sameRootChain, "device", { key: p3.id, id: id3, label: "third", sign_key: work3.id }));

  const st1 = makeRealNodeStation("ws", sub);
  st1.addChain(root1.genesis, sameRootChain);

  const d1 = await bootDevice({
    sub, email, devId: dev1Id, signerSeed: dev1SignerSeed, personalSeed: dev1PersonalSeed, chain: sameRootChain, st: st1,
  });
  let words = "";
  let v1Id = "";
  let v2Id = "";
  let updatedSameRoot!: Entry[];
  try {
    await d1.sync();
    const setupRes = await d1.ask("vault.setup");
    v1Id = setupRes.made;
    words = setupRes.words;
    updatedSameRoot = st1.getChain(root1.genesis)!;
    await d1.ask("vault.putItem", {
      vault: v1Id,
      plain: { kind: "token", name: "Earlier Epoch Item", fields: { value: "old_epoch_secret" }, domains: [], notes: "" },
    });
    const created2 = await d1.ask("vault.create", { name: "Second Personal" });
    v2Id = created2.id;

    const v1Cur = st1.vaults.vault("ws", v1Id)!;
    // Opus P1-R9-A / Astra R9 P1 #2: a 3rd device on the SAME root writes an epoch-0 item and is then revoked before
    // the vault rekeys to epoch 1 — MUST NOT trigger `canRecoverReplaced` or `vault_recovery_incomplete`!
    const { encryptWith } = await import("../src/vault/crypto.ts");
    const k0 = openSeal(recoveryPair(fromWords(words)).priv, v1Cur.recovery!, keyContext("ws", v1Id, 0));
    const revItemId = "i_01H00000000000000000000093";
    const revItem: Item = sign(
      { v: 1 as const, ws: "ws", vault: v1Id, id: revItemId, version: 0, epoch: 0, at: v1Cur.at + 1, ct: encryptWith(k0, utf8('{"name":"earlier entry"}'), itemContext("ws", v1Id, revItemId, 0, 0), fill(77, 12)) },
      TAG.item,
      work3,
    );
    assert.equal((await st1.callRoute("PUT", "/vault/items", utf8(JSON.stringify(revItem)), id3)).status, 200);
    updatedSameRoot = [...updatedSameRoot, makeEntry(updatedSameRoot, "device.remove", { key: p3.id })];
    st1.addChain(root1.genesis, updatedSameRoot);
    const { sig: _sv, ...v1Rest } = v1Cur;
    const recPub = recoveryPair(fromWords(words)).pub;
    const newDek = fill(0x91);
    const d1Cert = v1Cur.keys[0]!.cert;
    const d1SignerKey = edKey(dev1SignerSeed);
    const v1Ep1 = sign(
      {
        ...v1Rest,
        seq: v1Cur.seq + 1,
        epoch: 1,
        keys: [{ cert: d1Cert, wrapped: sealWith(d1Cert.box, newDek, keyContext("ws", v1Id, 1), fill(0x92)) }],
        recovery: sealWith(recPub, newDek, keyContext("ws", v1Id, 1), fill(0x93)),
        recoveryPub: recPub,
        recoveryEpoch: 1,
        at: v1Cur.at + 10,
      },
      TAG.vault,
      d1SignerKey,
    );
    assert.equal((await st1.callRoute("PUT", "/vault/vaults", utf8(JSON.stringify(v1Ep1)), dev1Id)).status, 200);
  } finally {
    d1.s.core.close();
  }

  const d2 = await bootDevice({
    sub, email, devId: dev2Id, signerSeed: dev2SignerSeed, personalSeed: dev2PersonalSeed, chain: updatedSameRoot, st: st1,
  });
  try {
    await d2.sync();
    await d2.ask("vault.setup");
    await d2.sync();
    assert.equal((vaultsView(d2.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, undefined, "same-root revoked device item MUST NOT offer replace recovery");
    const res = await d2.ask("vault.recover", { words });
    assert.equal(res.recovered, 2, "both personal vaults must recover without failing on uncarried epoch-0 item");
    assert.equal(res.unrecoverable, undefined);
    assert.equal(st1.vaults.vault("ws", v1Id)!.keys.some((k) => k.cert.device === dev2Id), true);
    assert.equal(st1.vaults.vault("ws", v2Id)!.keys.some((k) => k.cert.device === dev2Id), true);
  } finally {
    d2.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra P1-3): device retaining root-A vaultTook snapshot after replace enters re-anchor instead of vault_waiting", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(71)).hex;
  const oldSignerSeed = fill(72);
  const oldPersonalSeed = fill(73);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(81)).hex;
  const newSignerSeed = fill(82);
  const newPersonalSeed = fill(83);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st = makeRealNodeStation("ws", sub);
  st.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st,
  });
  let words = "";
  let vaultId = "";
  let itemId = "";
  let tookSnap: unknown;
  let vaultSnap: unknown;
  let itemsSnap: unknown;
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const p = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Kept Secret", fields: { value: "took_secret_ok" }, domains: [], notes: "" },
    });
    itemId = p.id;
    tookSnap = structuredClone(dOld.s.core.inner.data.record("vaultTook", "ws"));
    vaultSnap = structuredClone(dOld.s.core.inner.data.record("vault", "ws"));
    itemsSnap = structuredClone(dOld.s.core.inner.data.record("vaultItems", `ws/${vaultId}`));
  } finally {
    dOld.s.core.close();
  }

  const dSwitched = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st,
    persistVault: vaultSnap, persistItems: { vaultId, items: itemsSnap }, persistTook: tookSnap,
  });
  try {
    await dSwitched.sync();
    const viewBefore = vaultsView(dSwitched.s.core.inner, "ws") as { canRecoverReplaced?: boolean; vaults: unknown[] };
    assert.equal(viewBefore.canRecoverReplaced, true, "device holding old rootA vaultTook must still see canRecoverReplaced: true");
    assert.equal(viewBefore.vaults.length, 0, "retired rootA vault must not appear as waiting on rootB");
    const recRes = await dSwitched.ask("vault.recover", { words });
    assert.equal(recRes.recovered, 1);
    const opened = await dSwitched.ask("vault.open", { vault: vaultId, item: itemId });
    assert.equal(opened.plain.fields.value, "took_secret_ok");
  } finally {
    dSwitched.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra P1-6, P2-1 & Opus P2-C): strict PUT /vault/items response verification + non-looping verified corruption vs retryable missing history", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(91)).hex;
  const oldSignerSeed = fill(92);
  const oldPersonalSeed = fill(93);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(101)).hex;
  const newSignerSeed = fill(102);
  const newPersonalSeed = fill(103);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st = makeRealNodeStation("ws", sub);
  st.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st,
  });
  let words = "";
  let vaultId = "";
  let goodItemId = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const p = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Good Item", fields: { value: "good_val" }, domains: [], notes: "" },
    });
    goodItemId = p.id;
  } finally {
    dOld.s.core.close();
  }

  const otherKey = edKey(fill(109));
  const badItem: Item = sign(
    { v: 1 as const, ws: "ws", vault: vaultId, id: "i_01HZZZZZZZZZZZZZZZZZZZZ99", version: 0, epoch: 0, ct: "A".repeat(48), at: 1005 },
    TAG.item,
    otherKey,
  );
  st.setOverride(null, (its) => [...its, badItem]);
  let returnedEmptyBodyOnce = false;
  st.setOverridePutItemBody((it) => {
    if (it.id === goodItemId && !returnedEmptyBodyOnce) {
      returnedEmptyBodyOnce = true;
      return {};
    }
    return null;
  });

  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st,
  });
  try {
    await dNew.sync();
    // 1. Astra P1-6: 200 response missing verified `item` MUST fail with `vault_recovery_incomplete`!
    const firstTry = await dNew.askRaw("vault.recover", { words });
    assert.equal(firstTry.error?.code, "vault_recovery_incomplete");
    assert.equal(st.vaults.items("ws", vaultId).find((i) => i.id === goodItemId)!.epoch, 0);

    // 2. Opus P2-C: once station responds normally, valid item migrates and verified-corrupt `badItem` is reported as
    //    `unrecoverable: 1` (succeeding without infinite loop and clearing `canRecoverReplaced`).
    st.setOverridePutItemBody(null);
    const secondTry = await dNew.ask("vault.recover", { words });
    assert.equal(secondTry.recovered, 1);
    assert.equal(secondTry.unrecoverable, 1);
    const opened = await dNew.ask("vault.open", { vault: vaultId, item: goodItemId });
    assert.equal(opened.plain.fields.value, "good_val");
    assert.equal((vaultsView(dNew.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, undefined);
  } finally {
    dNew.s.core.close();
  }
});

test("Wave 6C-2 E2E (R7): durable pendingPersonRecovery retry after Cloud 503 and multi-hop teammate A -> B -> C via chainPaths", async () => {
  const aliceSub = "alice";
  const bobSub = "bob";
  const aDev1 = edKey(fill(131)).hex;
  const aSig1 = fill(132);
  const aPer1 = fill(133);
  const rootA = makePersonalChain(aliceSub, aDev1, aPer1, edKey(aSig1).id, 1000);

  const aDev2 = edKey(fill(134)).hex;
  const aSig2 = fill(135);
  const aPer2 = fill(136);
  const rootB = makePersonalChain(aliceSub, aDev2, aPer2, edKey(aSig2).id, 2000);

  const aDev3 = edKey(fill(137)).hex;
  const aSig3 = fill(138);
  const aPer3 = fill(139);
  const rootC = makePersonalChain(aliceSub, aDev3, aPer3, edKey(aSig3).id, 3000);

  const bobDev = edKey(fill(140)).hex;
  const bobSig = fill(141);
  const bobPer = fill(142);
  const rootBob = makePersonalChain(bobSub, bobDev, bobPer, edKey(bobSig).id, 1005);

  const members = [
    { sub: aliceSub, email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: bobSub, email: "bob@example.com", name: "Bob", role: "admin" },
  ];
  const st = makeRealNodeStation("ws", aliceSub, [["bob", "bob@example.com", "admin"]]);
  st.addChain(rootA.genesis, rootA.entries);
  st.addChain(rootBob.genesis, rootBob.entries);

  // 1. Transient Cloud 503 on personal-lock POST during `vault.setup` queues public `pendingPersonRecovery` and
  //    flushes cleanly on `vault.confirmRecovery` once Cloud recovers (without losing `recovery_pub`!).
  let failCloud = true;
  const dA = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aDev1, signerSeed: aSig1, personalSeed: aPer1, chain: rootA.entries, st, members,
    failCloudPersonLock: () => failCloud,
  });
  const dBob = await bootDevice({
    sub: bobSub, email: "bob@example.com", role: "admin", devId: bobDev, signerSeed: bobSig, personalSeed: bobPer, chain: rootBob.entries, st, members,
  });
  let words1 = "";
  let v1Id = "";
  try {
    await dBob.sync();
    await dBob.ask("vault.setup");
    await dA.sync();
    const setupRes = await dA.ask("vault.setup");
    v1Id = setupRes.made;
    words1 = setupRes.words;
    const heldAfter503 = dA.s.core.inner.data.record("vault", "ws") as { pendingPersonRecovery?: unknown[] };
    assert.equal(heldAfter503.pendingPersonRecovery?.length, 1, "Cloud 503 must durably retain pendingPersonRecovery");

    failCloud = false;
    await dA.ask("vault.confirmRecovery", {});
    const heldAfterConfirm = dA.s.core.inner.data.record("vault", "ws") as { pendingPersonRecovery?: unknown[] };
    assert.equal(heldAfterConfirm.pendingPersonRecovery, undefined, "confirmRecovery must flush and clear pendingPersonRecovery");
    const t = recoveryWsTag(aliceSub, "ws");
    const recSign1 = recoverySignPair(fromWords(words1));
    assert.equal(personFold(st.getChain(rootA.genesis)!, aliceSub).recovery_pubs?.[t], recSign1.pub, "root A pinned single immutable recovery_pub after Cloud recovery");

    // Bob syncs and pins Alice on root A (and skips root B completely!).
    await dBob.ask("vault.create", { name: "Shared", scope: "workspace", members: [aliceSub, bobSub] });
    await dBob.sync();
    assert.equal(
      entryHash(((dBob.s.core.inner.data.record("vault", "ws") as { memberChains?: Record<string, Entry[]> }).memberChains![aliceSub]![0]!)),
      rootA.genesis,
      "Bob initially holds Alice on root A",
    );
  } finally {
    dA.s.core.close();
  }

  // 2. Alice replaces A -> B and recovers onto root B!
  const dB = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aDev2, signerSeed: aSig2, personalSeed: aPer2, chain: rootB.entries, st, members,
  });
  try {
    await dB.sync();
    assert.equal((await dB.ask("vault.recover", { words: words1 })).recovered, 1, "vault recovers onto root B");
    assert.equal(st.vaults.vault("ws", v1Id)!.sig.key, edKey(aSig2).id);
  } finally {
    dB.s.core.close();
  }

  // 3. Alice replaces B -> C and recovers onto root C while Bob NEVER synced during root B!
  const dC = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aDev3, signerSeed: aSig3, personalSeed: aPer3, chain: rootC.entries, st, members,
  });
  try {
    await dC.sync();
    assert.equal((await dC.ask("vault.recover", { words: words1 })).recovered, 1, "vault recovers B -> C");
    assert.equal(st.getLock().persons.get(aliceSub), rootC.genesis, "station selects root C");

    // Bob syncs now (still holding A, never saw B): `chainPaths` delivers B so Bob's `mergeMemberChain` advances A -> C!
    await dBob.sync();
    const bobAliceGen = entryHash(((dBob.s.core.inner.data.record("vault", "ws") as { memberChains?: Record<string, Entry[]> }).memberChains![aliceSub]![0]!));
    assert.equal(bobAliceGen, rootC.genesis, "multi-hop teammate skipping B advances directly A -> C via chainPaths");
  } finally {
    dC.s.core.close();
    dBob.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra R7 P1 #4 & #5, Opus P1-R7-A): distinct-key vault migrates to workspace pin before replace, missing teammate signer stays retryable, and retired-root lagging replica is never re-signed", async () => {
  const aliceSub = "alice";
  const bobSub = "bob";
  const aOldDev = edKey(fill(151)).hex;
  const aOldSig = fill(152);
  const aOldPer = fill(153);
  const rootA = makePersonalChain(aliceSub, aOldDev, aOldPer, edKey(aOldSig).id, 1000);

  const aNewDev = edKey(fill(154)).hex;
  const aNewSig = fill(155);
  const aNewPer = fill(156);
  const rootB = makePersonalChain(aliceSub, aNewDev, aNewPer, edKey(aNewSig).id, 2000);

  const bobDev = edKey(fill(157)).hex;
  const bobSig = fill(158);
  const bobPer = fill(159);
  const rootBob = makePersonalChain(bobSub, bobDev, bobPer, edKey(bobSig).id, 1005);

  const members = [
    { sub: aliceSub, email: "alice@example.com", name: "Alice", role: "owner" },
    { sub: bobSub, email: "bob@example.com", name: "Bob", role: "member" },
  ];
  const st1 = makeRealNodeStation("ws", aliceSub, [[bobSub, "bob@example.com", "member"]]);
  const stLag = makeRealNodeStation("ws", aliceSub, [[bobSub, "bob@example.com", "member"]]);
  st1.addChain(rootA.genesis, rootA.entries);
  stLag.addChain(rootA.genesis, rootA.entries);
  st1.addChain(rootBob.genesis, rootBob.entries);

  // 1. On root A: create vault1 with pinned words1, plus a legacy distinct-key vault2 sealed under words2,
  //    plus a teammate-signed item from Bob in vault1.
  const dA = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aOldDev, signerSeed: aOldSig, personalSeed: aOldPer, chain: rootA.entries, st: st1, members,
  });
  let v1Id = "";
  let v2Id = "";
  let words1 = "";
  let item1Id = "";
  let item2Id = "";
  let bobItemId = "";
  try {
    await dA.sync();
    const s1 = await dA.ask("vault.setup");
    v1Id = s1.made;
    words1 = s1.words;
    stLag.addChain(rootA.genesis, st1.getChain(rootA.genesis)!);
    const p1 = await dA.ask("vault.putItem", {
      vault: v1Id,
      plain: { kind: "token", name: "V1 Secret", fields: { value: "v1_secret_ok" }, domains: [], notes: "" },
    });
    item1Id = p1.id;

    // Add Bob to v1 and inject a Bob-signed item under epoch 0.
    const v1Cur = st1.vaults.vault("ws", v1Id)!;
    const rec1 = recoveryPair(fromWords(words1));
    const v1Key = openSeal(rec1.priv, v1Cur.recovery!, keyContext("ws", v1Id, 0));
    const v1WithBob: Vault = sign(
      { ...(({ sig: _, ...r }) => r)(v1Cur), seq: v1Cur.seq + 1, members: [aliceSub, bobSub], at: v1Cur.at + 5 },
      TAG.vault,
      edKey(aOldSig),
    );
    assert.equal((await st1.callRoute("PUT", "/vault/vaults", utf8(JSON.stringify(v1WithBob)), aOldDev)).status, 200);
    bobItemId = "i_01H00000000000000000000001";
    const { encryptWith } = await import("../src/vault/crypto.ts");
    const bobPlain = utf8(JSON.stringify({ kind: "token", name: "Bob Note", fields: { value: "bob_secret_ok" }, domains: [], notes: "" }));
    const bobItem: Item = sign(
      { v: 1 as const, ws: "ws", vault: v1Id, id: bobItemId, version: 0, epoch: 0, ct: encryptWith(v1Key, bobPlain, itemContext("ws", v1Id, bobItemId, 0, 0), fill(161, 12)), at: v1Cur.at + 6 },
      TAG.item,
      edKey(bobSig),
    );
    assert.equal((await st1.callRoute("PUT", "/vault/items", utf8(JSON.stringify(bobItem)), bobDev)).status, 200);

    // Create a legacy second vault sealed under a distinct phrase `words2` (keyed to dA's BoxCert).
    const words2 = (await import("../src/vault/crypto.ts")).toWords(fill(162, 32));
    const rec2 = recoveryPair(fromWords(words2));
    const v2Key = fill(163, 32);
    v2Id = "v_01H00000000000000000000002";
    const myBox = st1.vaults.boxes("ws").find((b) => b.device === aOldDev)!;
    const v2Raw: Vault = sign(
      {
        v: 1 as const, ws: "ws", id: v2Id, seq: 0, owner: aliceSub, name: "Legacy Vault 2",
        members: [aliceSub], epoch: 0,
        keys: [{ cert: myBox, wrapped: sealWith(myBox.box, v2Key, keyContext("ws", v2Id, 0), fill(164, 32)) }],
        recovery: sealWith(rec2.pub, v2Key, keyContext("ws", v2Id, 0), fill(165, 32)),
        recoveryPub: rec2.pub,
        recoveryEpoch: 0,
        at: v1Cur.at + 10,
      },
      TAG.vault,
      edKey(aOldSig),
    );
    assert.equal((await st1.callRoute("PUT", "/vault/vaults", utf8(JSON.stringify(v2Raw)), aOldDev)).status, 200);
    item2Id = "i_01H00000000000000000000003";
    const v2Item: Item = sign(
      { v: 1 as const, ws: "ws", vault: v2Id, id: item2Id, version: 0, epoch: 0, ct: encryptWith(v2Key, utf8(JSON.stringify({ kind: "token", name: "V2 Secret", fields: { value: "v2_migrated_ok" }, domains: [], notes: "" })), itemContext("ws", v2Id, item2Id, 0, 0), fill(166, 12)), at: v1Cur.at + 11 },
      TAG.item,
      edKey(aOldSig),
    );
    assert.equal((await st1.callRoute("PUT", "/vault/items", utf8(JSON.stringify(v2Item)), aOldDev)).status, 200);

    // Astra R7 P1 #4: sync on root A and run `vault.recover({ words: words1 })` -> migrates legacy vault2 onto pinned words1!
    await dA.sync();
    const migRes = await dA.ask("vault.recover", { words: words1 });
    assert.equal(migRes.recovered, 2, "running pinned words1 on root A migrates distinct-key vault2 onto the single workspace pin");
    assert.equal((st1.vaults.vault("ws", v2Id) as { recoveryPub?: string } | undefined)?.recoveryPub, rec1.pub, "vault2 now carries pinned recoveryPub");

    // Copy v1 to lagging station stLag while stLag still only knows root A.
    for (const b of st1.vaults.boxes("ws")) {
      assert.equal((await stLag.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(b)), aOldDev)).status, 200);
    }
    assert.equal((await stLag.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(st1.vaults.vault("ws", v1Id)!)), aOldDev)).status, 200);
    assert.equal((await stLag.callRoute("PUT", "/vault/items?copy=1", utf8(JSON.stringify(st1.vaults.items("ws", v1Id).find((i) => i.id === item1Id)!)), aOldDev)).status, 200);
  } finally {
    dA.s.core.close();
  }

  // 2. Replace personal lock A -> B. Temporarily withhold Bob's chain from st1's GET /vault/boxes so
  //    Bob's item fails `item_ok_js` with `"an item is signed by a vault member's device in the lock"`.
  st1.addChain(rootB.genesis, rootB.entries);
  const st1MissingBob = makeRealNodeStation("ws", aliceSub, [[bobSub, "bob@example.com", "member"]]);
  st1MissingBob.addChain(rootA.genesis, st1.getChain(rootA.genesis)!);
  st1MissingBob.addChain(rootB.genesis, rootB.entries);
  for (const b of st1.vaults.boxes("ws")) {
    await st1MissingBob.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(b)), aOldDev);
  }
  for (const vid of [v1Id, v2Id]) {
    const v = st1.vaults.vault("ws", vid)!;
    assert.equal((await st1MissingBob.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v)), aOldDev)).status, 200);
    for (const it of st1.vaults.items("ws", vid)) {
      // Allow copying Bob's item into st1MissingBob directly via override on GET /vault/items.
      if (it.id !== bobItemId) {
        assert.equal((await st1MissingBob.callRoute("PUT", "/vault/items?copy=1", utf8(JSON.stringify(it)), aOldDev)).status, 200);
      }
    }
  }
  const bobItemRaw = st1.vaults.items("ws", v1Id).find((i) => i.id === bobItemId)!;
  st1MissingBob.setOverride(null, (its) => (its.some((i) => i.id === bobItemId) ? its : [...its, bobItemRaw]));

  const dB = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aNewDev, signerSeed: aNewSig, personalSeed: aNewPer, chain: rootB.entries, st: st1MissingBob, members,
  });
  try {
    await dB.sync();
    // Astra R7 P1 #5: missing teammate signer history MUST stay retryable (`vault_recovery_incomplete`), NOT permanent unrecoverable!
    const firstTry = await dB.askRaw("vault.recover", { words: words1 });
    assert.equal(firstTry.error?.code, "vault_recovery_incomplete", "missing Bob chain keeps Bob's item retryable");
    const recAfterFirst = dB.s.core.inner.data.record("vault", "ws") as { unrecoverableReanchor?: Record<string, Record<string, number>> };
    assert.equal(recAfterFirst.unrecoverableReanchor?.[v1Id]?.[bobItemId], undefined, "Bob's item MUST NOT be marked permanently unrecoverable");

    // Once Bob's chain arrives, retry completes cleanly and recovers BOTH vault1 (incl. Bob's item) AND migrated vault2!
    st1MissingBob.addChain(rootBob.genesis, rootBob.entries);
    st1MissingBob.setOverride(null, null);
    assert.equal((await st1MissingBob.callRoute("PUT", "/vault/items?copy=1", utf8(JSON.stringify(bobItemRaw)), bobDev)).status, 200);
    await dB.sync();
    const secondTry = await dB.ask("vault.recover", { words: words1 });
    assert.equal(secondTry.recovered, 2, "BOTH vault1 and migrated legacy vault2 recover after replace");
    assert.equal((await dB.ask("vault.open", { vault: v1Id, item: item1Id })).plain.fields.value, "v1_secret_ok");
    assert.equal((await dB.ask("vault.open", { vault: v1Id, item: bobItemId })).plain.fields.value, "bob_secret_ok");
    assert.equal((await dB.ask("vault.open", { vault: v2Id, item: item2Id })).plain.fields.value, "v2_migrated_ok");
  } finally {
    dB.s.core.close();
  }

  // 3. Opus P1-R7-A regression guard: a retired old device on root A writes a higher-epoch vault & deletion
  //    tombstone on lagging station `stLag`; re-running `vault.recover` on B connected to both stations MUST NOT
  //    re-sign the retired device's vault header or propagate its deletion!
  const vLag0 = stLag.vaults.vault("ws", v1Id)!;
  const rec1 = recoveryPair(fromWords(words1));
  const lagDek = fill(167, 32);
  const vLagHigher: Vault = sign(
    {
      ...(({ sig: _, ...r }) => r)(vLag0),
      seq: vLag0.seq + 5,
      epoch: vLag0.epoch + 5,
      name: "Old Device Overwrite",
      keys: [{ cert: vLag0.keys[0]!.cert, wrapped: sealWith(vLag0.keys[0]!.cert.box, lagDek, keyContext("ws", v1Id, vLag0.epoch + 5), fill(168, 32)) }],
      recovery: sealWith(rec1.pub, lagDek, keyContext("ws", v1Id, vLag0.epoch + 5), fill(169, 32)),
      recoveryPub: rec1.pub,
      recoveryEpoch: vLag0.epoch + 5,
      at: vLag0.at + 50,
    },
    TAG.vault,
    edKey(aOldSig),
  );
  assert.equal((await stLag.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(vLagHigher)), aOldDev)).status, 200);
  const delItem: Item = sign(
    { v: 1 as const, ws: "ws", vault: v1Id, id: item1Id, version: 5, epoch: vLag0.epoch + 5, ct: "", deleted: true, at: vLag0.at + 51 },
    TAG.item,
    edKey(aOldSig),
  );
  assert.equal((await stLag.callRoute("PUT", "/vault/items?copy=1", utf8(JSON.stringify(delItem)), aOldDev)).status, 200);

  const dBCheck = await bootDevice({
    sub: aliceSub, email: "alice@example.com", devId: aNewDev, signerSeed: aNewSig, personalSeed: aNewPer,
    chain: st1MissingBob.getChain(rootB.genesis)!,
    st: st1MissingBob,
    extraStations: [{ id: "stLag", st: stLag }],
    members,
  });
  try {
    await dBCheck.sync();
    await dBCheck.ask("vault.recover", { words: words1 });
    assert.notEqual(st1MissingBob.vaults.vault("ws", v1Id)!.name, "Old Device Overwrite", "retired-root header on lagging station MUST NEVER be re-signed onto B");
    assert.equal(st1MissingBob.vaults.items("ws", v1Id).find((i) => i.id === item1Id)?.deleted, undefined, "retired-root deletion on lagging station MUST NEVER be propagated onto B");
    assert.equal((await dBCheck.ask("vault.open", { vault: v1Id, item: item1Id })).plain.fields.value, "v1_secret_ok");
  } finally {
    dBCheck.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra R8 P1 #1 & #2, P2 #1): returning secondary after successful recovery migrates exclusive epoch-0 item via reanchorBefore, SQLite rollback blocks PUT /vault/vaults, and ownStationChains stays <= 16", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(171)).hex;
  const oldSignerSeed = fill(172);
  const oldPersonalSeed = fill(173);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(181)).hex;
  const newSignerSeed = fill(182);
  const newPersonalSeed = fill(183);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st1 = makeRealNodeStation("ws", sub);
  const st2 = makeRealNodeStation("ws", sub);
  st1.addChain(rootA.genesis, rootA.entries);
  st2.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st1,
  });
  let vaultId = "";
  let vaultId2 = "";
  let words = "";
  let itemIdSt2 = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const v0 = st1.vaults.vault("ws", vaultId)!;
    const aChain = st1.getChain(rootA.genesis)!;
    st2.addChain(rootA.genesis, aChain);

    const created2 = await dOld.ask("vault.create", { name: "Second Personal Vault" });
    vaultId2 = created2.id;
    await dOld.ask("vault.putItem", {
      vault: vaultId2,
      plain: { kind: "token", name: "Vault 2 Secret", fields: { value: "tok_vault2_ok" }, domains: [], notes: "" },
    });
    await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Prod Token", fields: { value: "tok_secret_1" }, domains: ["api.example.com"], notes: "n1" },
    });

    // Exclusive item written ONLY to st2 while st2 is still on root A.
    const dOldSt2 = await bootDevice({
      sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: aChain, st: st2,
      persistStorage: new Map(dOld.s.host.storage), persistSecure: new Map(dOld.s.host.secure),
    });
    try {
      for (const b of st1.vaults.boxes("ws")) {
        assert.equal((await st2.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(b)), oldDevId)).status, 200);
      }
      assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
      await dOldSt2.sync();
      const p3 = await dOldSt2.ask("vault.putItem", {
        vault: vaultId,
        plain: { kind: "token", name: "Offline Station Token", fields: { value: "tok_secret_st2" }, domains: ["st2.example.com"], notes: "n3" },
      });
      itemIdSt2 = p3.id;
    } finally {
      dOldSt2.s.core.close();
    }
  } finally {
    dOld.s.core.close();
  }

  // Astra R8 P1 #2 & R9 P1 #1: test BOTH real SQLite `BEGIN IMMEDIATE` disk-full AND `COMMIT` rollback (preserving
  // the real `writtenDurableForWorkspace` implementation) — BOTH MUST fail closed with `"storage"` and send ZERO new
  // vault headers to the station!
  const { dbName } = await import("../src/data.ts");
  const { SqlError } = await import("../src/host.ts");
  for (const faultSql of ["BEGIN IMMEDIATE", "COMMIT"] as const) {
    const dFailDb = await bootDevice({
      sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
    });
    try {
      await dFailDb.sync();
      const sql = dFailDb.s.host.sqls.get(dbName(sub))!;
      const origExec = sql.exec.bind(sql);
      let tripped = 0;
      sql.exec = (query) => {
        if (query === faultSql) {
          tripped++;
          throw new SqlError("database or disk is full", "full");
        }
        return origExec(query);
      };
      const dbErr = await dFailDb.askRaw("vault.recover", { words });
      sql.exec = origExec;
      assert.ok(tripped > 0, `expected ${faultSql} fault to trigger`);
      assert.equal(dbErr.error?.code, "storage", `SQLite ${faultSql} failure MUST fail closed with storage error`);
      assert.equal(st1.vaults.vault("ws", vaultId)!.epoch, 0, `0 new vault headers committed on ${faultSql} failure`);
      assert.equal(st1.vaults.vault("ws", vaultId2)!.epoch, 0);
    } finally {
      dFailDb.s.core.close();
    }
  }

  // Astra R8 P1 #1: clean first recovery on st1 alone (st2 offline), followed by normal `sync()` which runs
  // `settleBefore` and clears `before[vaultId]`, while `reanchorBefore[vaultId]` survives durably across restart!
  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
  });
  let storageSnap!: Map<string, Uint8Array>;
  let secureSnap!: Map<string, { value: Uint8Array; user: boolean }>;
  let vaultRecordSnap: unknown;
  let itemsRecordSnap: unknown;
  let rootBChainSnap!: Entry[];
  try {
    await dNew.sync();
    const first = await dNew.ask("vault.recover", { words });
    assert.equal(first.recovered, 2);
    await dNew.sync();
    assert.equal((dNew.s.core.inner.data.record("vault", "ws") as { before?: Record<string, unknown> }).before?.[vaultId], undefined, "settleBefore still clears ordinary before[vaultId]");
    assert.ok((dNew.s.core.inner.data.record("vault", "ws") as { reanchorBefore?: Record<string, Record<string, Vault>> }).reanchorBefore?.[vaultId]?.["0"], "reanchorBefore retains pre-replace epoch-0 envelope");
    rootBChainSnap = dNew.getCloudChain();
    storageSnap = new Map(dNew.s.host.storage);
    secureSnap = new Map(dNew.s.host.secure);
    vaultRecordSnap = structuredClone(dNew.s.core.inner.data.record("vault", "ws"));
    itemsRecordSnap = structuredClone(dNew.s.core.inner.data.record("vaultItems", `ws/${vaultId}`));
  } finally {
    dNew.s.core.close();
  }

  // Secondary st2 returns later after receiving rootB and v1Now (epoch 1), still carrying exclusive `itemIdSt2` at epoch 0,
  // even under 20 newer empty recovery chains on both stations (Astra R10 P2: `reanchorBefore` keeps rootA protected under cap)!
  st2.addChain(rootB.genesis, rootBChainSnap);
  const v1Now = st1.vaults.vault("ws", vaultId)!;
  assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v1Now)), newDevId)).status, 200);
  {
    const wsTagPressure = recoveryWsTag(sub, "ws");
    const recSignPressure = recoverySignPair(fromWords(words));
    const rootATail = st1.getChain(rootA.genesis)!.at(-1)!.at;
    for (let i = 0; i < 20; i++) {
      const dId = edKey(fill(120 + i)).hex;
      const pSeed = fill(140 + i);
      const sSeed = fill(160 + i);
      const pk = edKey(pSeed);
      const base = makePersonalChain(sub, dId, pSeed, edKey(sSeed).id, rootATail + 2000 + i * 10);
      const e1 = next(`person:${sub}`, { seq: 0, hash: base.genesis, genesis: base.genesis }, rootATail + 2005 + i * 10, "device", {
        id: dId,
        label: `P${i}`,
        key: pk.id,
        sign_key: edKey(sSeed).id,
        recovery_pub: { t: wsTagPressure, pub: recSignPressure.pub, sig: signPersonRecoveryPub(recSignPressure.seed, sub, wsTagPressure, base.genesis) },
      });
      const h1 = entryHash(e1);
      const recEntry: Entry = {
        ...e1,
        sig: { key: pk.id, alg: "Ed25519", sig: pk.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(h1)])) },
      };
      st1.addChain(base.genesis, [...base.entries, recEntry]);
      st2.addChain(base.genesis, [...base.entries, recEntry]);
    }
  }
  const dRestart = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootBChainSnap, st: st1,
    extraStations: [{ id: "st2", st: st2 }],
    persistStorage: storageSnap, persistSecure: secureSnap,
    persistVault: vaultRecordSnap, persistItems: { vaultId, items: itemsRecordSnap },
  });
  try {
    await dRestart.sync();
    assert.equal((vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true, "late-returning st2 item re-surfaces canRecoverReplaced");
    const again = await dRestart.ask("vault.recover", { words });
    assert.equal(again.recovered, 2);
    const opened = await dRestart.ask("vault.open", { vault: vaultId, item: itemIdSt2 });
    assert.equal(opened.plain.fields.value, "tok_secret_st2", "late secondary exclusive item decrypts after re-recovery");
    assert.equal((vaultsView(dRestart.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, undefined);
  } finally {
    dRestart.s.core.close();
  }

  // Astra R8 P2 #1 & R9 P2 #3: >16 own chains carrying `recovery_pubs[wsTag]` MUST stay strictly capped at
  // MAX_OWN_STATION_CHAINS (16) while NEVER evicting the older root that actually signed an active vault on the station!
  const stMany = makeRealNodeStation("ws", sub);
  const wsTag = recoveryWsTag(sub, "ws");
  const recSign = recoverySignPair(fromWords(words));
  stMany.addChain(rootA.genesis, st1.getChain(rootA.genesis)!);
  const originalV0 = (vaultRecordSnap as { reanchorBefore: Record<string, Record<string, Vault>> }).reanchorBefore[vaultId]!["0"]!;
  assert.equal((await stMany.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(originalV0)), oldDevId)).status, 200);
  const rootATailAt = st1.getChain(rootA.genesis)!.at(-1)!.at;
  for (let i = 0; i < 20; i++) {
    const dId = edKey(fill(200 + i)).hex;
    const pSeed = fill(220 + i);
    const sSeed = fill(240 + i);
    const pk = edKey(pSeed);
    const base = makePersonalChain(sub, dId, pSeed, edKey(sSeed).id, rootATailAt + 1000 + i * 10);
    const e1 = next(`person:${sub}`, { seq: 0, hash: base.genesis, genesis: base.genesis }, rootATailAt + 1005 + i * 10, "device", {
      id: dId,
      label: `D${i}`,
      key: pk.id,
      sign_key: edKey(sSeed).id,
      recovery_pub: { t: wsTag, pub: recSign.pub, sig: signPersonRecoveryPub(recSign.seed, sub, wsTag, base.genesis) },
    });
    const h1 = entryHash(e1);
    const recEntry: Entry = {
      ...e1,
      sig: { key: pk.id, alg: "Ed25519", sig: pk.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(h1)])) },
    };
    stMany.addChain(base.genesis, [...base.entries, recEntry]);
  }
  stMany.addChain(rootB.genesis, rootBChainSnap);
  const dCap = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootBChainSnap, st: stMany,
  });
  try {
    await dCap.sync();
    const ownChains = (dCap.s.core.inner.data.record("vault", "ws") as { ownStationChains?: Record<string, Entry[]> }).ownStationChains ?? {};
    assert.ok(Object.keys(ownChains).length <= 16, `ownStationChains must stay <= 16, got ${Object.keys(ownChains).length}`);
    assert.ok(ownChains[rootA.genesis], "root signing an active workspace vault MUST NOT be evicted by newer empty chains");
    assert.equal((vaultsView(dCap.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true, "recovery prompt remains visible");
    const restored = await dCap.ask("vault.recover", { words });
    assert.equal(restored.recovered, 1, "active vault recovers even among 20 newer recovery chains");
  } finally {
    dCap.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra R10 P1): replace after interrupted old-root rekey keeps earlier-epoch item with missing envelope retryable", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(91)).hex;
  const oldSignerSeed = fill(92);
  const oldPersonalSeed = fill(93);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(101)).hex;
  const newSignerSeed = fill(102);
  const newPersonalSeed = fill(103);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const st = makeRealNodeStation("ws", sub);
  st.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st,
  });
  let words = "";
  let vaultId = "";
  let goodItemId = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const p = await dOld.ask("vault.putItem", {
      vault: vaultId,
      plain: { kind: "token", name: "Good Item", fields: { value: "good_val" }, domains: [], notes: "" },
    });
    goodItemId = p.id;
    const v0 = st.vaults.vault("ws", vaultId)!;
    const { sig: _sig, ...body } = v0;
    const ctx = keyContext("ws", vaultId, 1);
    const cert = v0.keys[0]!.cert;
    const dek = fill(0x91);
    const rec = recoveryPair(fromWords(words)).pub;
    const v1 = sign({
      ...body, seq: v0.seq + 1, epoch: 1, at: v0.at + 10,
      keys: [{ cert, wrapped: sealWith(cert.box, dek, ctx, fill(0x92)) }],
      recovery: sealWith(rec, dek, ctx, fill(0x93)), recoveryPub: rec, recoveryEpoch: 1,
    }, TAG.vault, edKey(oldSignerSeed));
    assert.equal((await st.callRoute("PUT", "/vault/vaults", utf8(JSON.stringify(v1)), oldDevId)).status, 200);
  } finally {
    dOld.s.core.close();
  }

  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st,
  });
  try {
    await dNew.sync();
    const first = await dNew.askRaw("vault.recover", { words });
    const second = await dNew.askRaw("vault.recover", { words });
    assert.equal(first.error?.code, "vault_recovery_incomplete", "missing pre-replace epoch-0 envelope stays retryable on first recover");
    assert.equal(second.error?.code, "vault_recovery_incomplete", "missing pre-replace epoch-0 envelope stays retryable on second recover");
    assert.equal((vaultsView(dNew.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true, "recovery prompt stays visible");
    assert.equal(st.vaults.items("ws", vaultId).find((i) => i.id === goodItemId)!.epoch, 0);
  } finally {
    dNew.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra R11 P1): another device on root B resumes replacement using returning station's verified old envelope via recovery_succeeds", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(171)).hex;
  const oldSignerSeed = fill(172);
  const oldPersonalSeed = fill(173);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(181)).hex;
  const newSignerSeed = fill(182);
  const newPersonalSeed = fill(183);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const peerId = edKey(fill(191)).hex;
  const peerSigner = fill(192);
  const peerSeed = fill(193);
  const body = next(`person:${sub}`, { seq: 0, hash: rootB.genesis, genesis: rootB.genesis }, 2010, "device", {
    key: edKey(peerSeed).id, id: peerId, label: "second B device", sign_key: edKey(peerSigner).id,
  });
  const b = edKey(newPersonalSeed);
  rootB.entries.push({ ...body, sig: { key: b.id, alg: "Ed25519", sig: b.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(body))])) } });

  const st1 = makeRealNodeStation("ws", sub);
  const st2 = makeRealNodeStation("ws", sub);
  const st3 = makeRealNodeStation("ws", sub);
  let itemIdSt3 = "";
  st1.addChain(rootA.genesis, rootA.entries);
  st2.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st1,
  });
  let vaultId = "";
  let words = "";
  let itemIdSt2 = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const v0 = st1.vaults.vault("ws", vaultId)!;
    const aChain = st1.getChain(rootA.genesis)!;
    st2.addChain(rootA.genesis, aChain);

    const dOldSt2 = await bootDevice({
      sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: aChain, st: st2,
      persistStorage: new Map(dOld.s.host.storage), persistSecure: new Map(dOld.s.host.secure),
    });
    try {
      for (const bx of st1.vaults.boxes("ws")) {
        assert.equal((await st2.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(bx)), oldDevId)).status, 200);
      }
      assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
      await dOldSt2.sync();
      const p3 = await dOldSt2.ask("vault.putItem", {
        vault: vaultId,
        plain: { kind: "token", name: "Offline Station Token", fields: { value: "tok_secret_st2" }, domains: ["st2.example.com"], notes: "n3" },
      });
      itemIdSt2 = p3.id;
      st3.addChain(rootA.genesis, aChain);
      for (const bx of st1.vaults.boxes("ws")) {
        assert.equal((await st3.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(bx)), oldDevId)).status, 200);
      }
      assert.equal((await st3.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
      const thirdWriter = await bootDevice({
        sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: aChain, st: st3,
        persistStorage: new Map(dOld.s.host.storage), persistSecure: new Map(dOld.s.host.secure),
      });
      try {
        await thirdWriter.sync();
        itemIdSt3 = (await thirdWriter.ask("vault.putItem", {
          vault: vaultId,
          plain: { kind: "token", name: "Later", fields: { value: "third_ok" }, domains: [], notes: "" },
        })).id;
        assert.notEqual(itemIdSt3, itemIdSt2);
      } finally {
        thirdWriter.s.core.close();
      }
    } finally {
      dOldSt2.s.core.close();
    }
  } finally {
    dOld.s.core.close();
  }

  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
  });
  let rootBChainSnap!: Entry[];
  try {
    await dNew.sync();
    const first = await dNew.ask("vault.recover", { words });
    assert.equal(first.recovered, 1);
    rootBChainSnap = dNew.getCloudChain();
  } finally {
    dNew.s.core.close();
  }

  // Second approved device on root B has its own fresh SQLite DB (no local `reanchorBefore`).
  st2.addChain(rootB.genesis, rootBChainSnap);
  assert.equal(st1.vaults.vault("ws", vaultId)!.epoch, 1);
  assert.equal(st2.vaults.vault("ws", vaultId)!.epoch, 0);
  const peer = await bootDevice({
    sub, email, devId: peerId, signerSeed: peerSigner, personalSeed: peerSeed, chain: rootBChainSnap, st: st1,
    extraStations: [{ id: "st2", st: st2 }],
  });
  try {
    await peer.sync();
    await peer.ask("vault.setup");
    await peer.sync();
    assert.equal((vaultsView(peer.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true, "second B device surfaces recovery prompt from verified predecessor envelope");
    // Astra R13 P1 #1: BEGIN IMMEDIATE disk-full on peer device MUST fail closed with `"storage"` BEFORE writing any migrated items!
    const { dbName } = await import("../src/data.ts");
    const { SqlError } = await import("../src/host.ts");
    const peerSql = peer.s.host.sqls.get(dbName(sub))!;
    const peerOrigExec = peerSql.exec.bind(peerSql);
    let peerBeginFails = 0;
    peerSql.exec = (query) => {
      if (query === "BEGIN IMMEDIATE") {
        peerBeginFails++;
        throw new SqlError("database or disk is full", "full");
      }
      return peerOrigExec(query);
    };
    const peerFailRes = await peer.askRaw("vault.recover", { words });
    peerSql.exec = peerOrigExec;
    assert.ok(peerBeginFails > 0, "expected peer BEGIN IMMEDIATE fault to trigger");
    assert.equal(peerFailRes.error?.code, "storage", "peer SQLite BEGIN IMMEDIATE failure MUST fail closed with storage");
    assert.notEqual(st1.vaults.items("ws", vaultId).find((it) => it.id === itemIdSt2)?.epoch, 1, "0 station item writes before peer reanchorBefore readback succeeds");
    await peer.sync();
    const rec = await peer.ask("vault.recover", { words });
    assert.equal(rec.recovered, 1);
    const open = await peer.ask("vault.open", { vault: vaultId, item: itemIdSt2 });
    assert.equal(open.plain.fields.value, "tok_secret_st2", "second B device decrypts returning station's exclusive item");
    assert.equal((vaultsView(peer.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, undefined);

    // Astra R12 P1: a 3rd station (`st3`) receives the new header before `peer` learns about `st3`'s exclusive item;
    // after `peer.sync()` (`settleBefore` clears `before`) + restart, `reanchorBefore` persisted on `peer` still migrates `itemIdSt3`!
    const vNow = st1.vaults.vault("ws", vaultId)!;
    st3.addChain(rootB.genesis, rootBChainSnap);
    assert.equal((await st3.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(vNow)), newDevId)).status, 200);
    if (st2.vaults.vault("ws", vaultId)!.epoch === 0) {
      assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(vNow)), newDevId)).status, 200);
    }
    await peer.sync();
    const snap = structuredClone(peer.s.core.inner.data.record("vault", "ws")) as {
      before?: Record<string, Record<string, Vault>>; reanchorBefore?: Record<string, Record<string, Vault>>;
    };
    assert.ok(snap.reanchorBefore?.[vaultId]?.["0"], "peer device durably retains verified pre-replace envelope in reanchorBefore");
    const resumed = await bootDevice({
      sub, email, devId: peerId, signerSeed: peerSigner, personalSeed: peerSeed, chain: rootBChainSnap, st: st1,
      extraStations: [{ id: "st2", st: st2 }, { id: "st3", st: st3 }],
      persistStorage: new Map(peer.s.host.storage), persistSecure: new Map(peer.s.host.secure), persistVault: snap,
      persistItems: { vaultId, items: structuredClone(peer.s.core.inner.data.record("vaultItems", `ws/${vaultId}`)) },
    });
    try {
      await resumed.sync();
      assert.equal((vaultsView(resumed.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true, "third station exclusive item re-surfaces canRecoverReplaced");
      const rec2 = await resumed.ask("vault.recover", { words });
      assert.equal(rec2.recovered, 1);
      const read3 = await resumed.ask("vault.open", { vault: vaultId, item: itemIdSt3 });
      assert.equal(read3.plain.fields.value, "third_ok", "third station exclusive item decrypts on peer device");
    } finally {
      resumed.s.core.close();
    }
  } finally {
    peer.s.core.close();
  }
});

test("Wave 6C-2 E2E (Astra R13 P1 #2): verified old-root envelope sealed under legacy recovery words still counts as pending", async () => {
  const sub = "alice";
  const email = "alice@example.com";
  const oldDevId = edKey(fill(171)).hex;
  const oldSignerSeed = fill(172);
  const oldPersonalSeed = fill(173);
  const rootA = makePersonalChain(sub, oldDevId, oldPersonalSeed, edKey(oldSignerSeed).id, 1000);

  const newDevId = edKey(fill(181)).hex;
  const newSignerSeed = fill(182);
  const newPersonalSeed = fill(183);
  const rootB = makePersonalChain(sub, newDevId, newPersonalSeed, edKey(newSignerSeed).id, 2000);

  const peerId = edKey(fill(191)).hex;
  const peerSigner = fill(192);
  const peerSeed = fill(193);
  const body = next(`person:${sub}`, { seq: 0, hash: rootB.genesis, genesis: rootB.genesis }, 2010, "device", {
    key: edKey(peerSeed).id, id: peerId, label: "second B device", sign_key: edKey(peerSigner).id,
  });
  const b = edKey(newPersonalSeed);
  rootB.entries.push({ ...body, sig: { key: b.id, alg: "Ed25519", sig: b.signBytes(new Uint8Array([...utf8("stillfail-lock/1 sig\0"), ...unhex(entryHash(body))])) } });

  const st1 = makeRealNodeStation("ws", sub);
  const st2 = makeRealNodeStation("ws", sub);
  st1.addChain(rootA.genesis, rootA.entries);
  st2.addChain(rootA.genesis, rootA.entries);

  const dOld = await bootDevice({
    sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: rootA.entries, st: st1,
  });
  let vaultId = "";
  let words = "";
  let itemIdSt2 = "";
  try {
    await dOld.sync();
    const setupRes = await dOld.ask("vault.setup");
    vaultId = setupRes.made;
    words = setupRes.words;
    const latest = st1.vaults.vault("ws", vaultId)!;
    const legacy = recoveryPair(fill(137));
    const context0 = keyContext("ws", vaultId, 0);
    const key0 = openSeal(recoveryPair(fromWords(words)).priv, latest.recovery!, context0);
    const { sig: _sig, ...body0 } = latest;
    const v0 = sign(
      { ...body0, seq: latest.seq + 1, at: latest.at + 1, recovery: sealWith(legacy.pub, key0, context0, fill(138)), recoveryPub: legacy.pub },
      TAG.vault,
      edKey(oldSignerSeed),
    );
    assert.equal((await st1.callRoute("PUT", "/vault/vaults", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
    const aChain = st1.getChain(rootA.genesis)!;
    st2.addChain(rootA.genesis, aChain);

    const dOldSt2 = await bootDevice({
      sub, email, devId: oldDevId, signerSeed: oldSignerSeed, personalSeed: oldPersonalSeed, chain: aChain, st: st2,
      persistStorage: new Map(dOld.s.host.storage), persistSecure: new Map(dOld.s.host.secure),
    });
    try {
      for (const bx of st1.vaults.boxes("ws")) {
        assert.equal((await st2.callRoute("PUT", "/vault/boxes", utf8(JSON.stringify(bx)), oldDevId)).status, 200);
      }
      assert.equal((await st2.callRoute("PUT", "/vault/vaults?copy=1", utf8(JSON.stringify(v0)), oldDevId)).status, 200);
      await dOldSt2.sync();
      const p3 = await dOldSt2.ask("vault.putItem", {
        vault: vaultId,
        plain: { kind: "token", name: "Offline Station Token", fields: { value: "tok_secret_st2" }, domains: ["st2.example.com"], notes: "n3" },
      });
      itemIdSt2 = p3.id;
    } finally {
      dOldSt2.s.core.close();
    }
    await dOld.sync();
    await dOld.ask("vault.recover", { words });
    assert.equal((st1.vaults.vault("ws", vaultId) as { recoveryPub?: string } | undefined)?.recoveryPub, recoveryPair(fromWords(words)).pub);
    assert.equal((st2.vaults.vault("ws", vaultId) as { recoveryPub?: string } | undefined)?.recoveryPub, legacy.pub);
  } finally {
    dOld.s.core.close();
  }

  const dNew = await bootDevice({
    sub, email, devId: newDevId, signerSeed: newSignerSeed, personalSeed: newPersonalSeed, chain: rootB.entries, st: st1,
  });
  let rootBChainSnap!: Entry[];
  try {
    await dNew.sync();
    const first = await dNew.ask("vault.recover", { words });
    assert.equal(first.recovered, 1);
    rootBChainSnap = dNew.getCloudChain();
  } finally {
    dNew.s.core.close();
  }

  st2.addChain(rootB.genesis, rootBChainSnap);
  assert.equal(st1.vaults.vault("ws", vaultId)!.epoch, 1);
  assert.equal(st2.vaults.vault("ws", vaultId)!.epoch, 0);
  const peer = await bootDevice({
    sub, email, devId: peerId, signerSeed: peerSigner, personalSeed: peerSeed, chain: rootBChainSnap, st: st1,
    extraStations: [{ id: "st2", st: st2 }],
  });
  try {
    await peer.sync();
    await peer.ask("vault.setup");
    await peer.sync();
    assert.equal((vaultsView(peer.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true);
    const rec = await peer.askRaw("vault.recover", { words });
    assert.equal(rec.error?.code, "vault_recovery_incomplete", "verified predecessor envelope with legacy recovery key MUST report incomplete rather than silent success");
    assert.equal((vaultsView(peer.s.core.inner, "ws") as { canRecoverReplaced?: boolean }).canRecoverReplaced, true);
    assert.equal(st2.vaults.items("ws", vaultId).find((i) => i.id === itemIdSt2)!.epoch, 0);
  } finally {
    peer.s.core.close();
  }
});

test("vault.recover surfaces secure-storage key-read error during distinct-key pin migration instead of returning recovered=0", async () => {
  const aliceSub = "alice";
  const aDev = edKey(fill(191)).hex;
  const aSig = fill(192);
  const aPer = fill(193);
  const rootA = makePersonalChain(aliceSub, aDev, aPer, edKey(aSig).id, 1000);
  const st1 = makeRealNodeStation("ws", aliceSub);
  st1.addChain(rootA.genesis, rootA.entries);

  const dA = await bootDevice({
    sub: aliceSub,
    email: "alice@example.com",
    devId: aDev,
    signerSeed: aSig,
    personalSeed: aPer,
    chain: rootA.entries,
    st: st1,
  });
  try {
    await dA.sync();
    const s1 = await dA.ask("vault.setup");
    const words1 = s1.words as string;
    const v1Cur = st1.vaults.vault("ws", s1.made)!;

    // Replace the only vault with a legacy distinct-key vault keyed to dA's BoxCert.
    const words2 = (await import("../src/vault/crypto.ts")).toWords(fill(194, 32));
    const rec2 = recoveryPair(fromWords(words2));
    const v2Key = fill(195, 32);
    const v2Id = "v_01H00000000000000000000999";
    const myBox = st1.vaults.boxes("ws").find((b) => b.device === aDev)!;
    const v2Raw: Vault = sign(
      {
        v: 1 as const, ws: "ws", id: v2Id, seq: 0, owner: aliceSub, name: "Legacy Distinct",
        members: [aliceSub], epoch: 0,
        keys: [{ cert: myBox, wrapped: sealWith(myBox.box, v2Key, keyContext("ws", v2Id, 0), fill(196, 32)) }],
        recovery: sealWith(rec2.pub, v2Key, keyContext("ws", v2Id, 0), fill(197, 32)),
        recoveryPub: rec2.pub,
        recoveryEpoch: 0,
        at: v1Cur.at + 10,
      },
      TAG.vault,
      edKey(aSig),
    );
    assert.equal((await st1.callRoute("PUT", "/vault/vaults", utf8(JSON.stringify(v2Raw)), aDev)).status, 200);
    await dA.ask("vault.lock");
    await dA.sync();

    // Fail secure-storage reads for the device's vault box key.
    const { HostError } = await import("../src/host.ts");
    const origSecureGet = dA.s.host.secureGet!;
    dA.s.host.secureGet = (k, opts) =>
      k === "vault-box" ? Effect.fail(new HostError("keystore denied")) : origSecureGet.call(dA.s.host, k, opts);

    const res = await dA.askRaw("vault.recover", { words: words1 });
    assert.ok(res.error !== undefined, "vault.recover must fail when secure storage rejects key read during pin migration");
  } finally {
    dA.s.core.close();
  }
});
