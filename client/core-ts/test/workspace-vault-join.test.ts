// Stage 2: Workspace vault discovery, join requests (requestJoin / cancelJoin / dismissJoin), atomic addMember /
// removeMember (409 conflict retry, join_cancelled race, bad-key isolation, no offline fork on remove), recovery-word
// preservation after requestJoin, and strict isolation from global lockPrompts (vaultAsks).
import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { Effect } from "effect";
import { STORAGE_KEY } from "../src/accounts.ts";
import { type Entry, entryHash, next } from "../src/lock.ts";
import { PERSONAL_KEY } from "../src/personal-lock.ts";
import type { HttpRequest } from "../src/host.ts";
import type { StationAddr } from "../src/station/addr.ts";
import { HostWire, type RequestHead, type StationWire } from "../src/station/wire.ts";
import type { FakeHost } from "../src/testing.ts";
import { hex, utf8 } from "../src/util.ts";
import {
  type BoxCert, type Item, type JoinAsk, type JoinDismiss, type KeyAsk, type Vault,
  TAG, boxPublic, joinAskOk, sign, signedOk, trySealWith, usableBoxKey,
} from "../src/vault/crypto.ts";
import { vaultAsks, vaultCome, vaultsView } from "../src/views/vault.ts";
import { signerKnown } from "../src/views/lock.ts";
import { account, call, subscribe } from "./helpers.ts";
import { withoutMesh } from "./lock-rig.ts";
import { started, stationReplies, status } from "./station-fixture.ts";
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

function joinStation(opts: { roles: Record<string, string>; chains?: Record<string, Entry[]>; dismissPageSize?: number }) {
  const vaults = new Map<string, Vault>();
  const items = new Map<string, Item>();
  const boxes = new Map<string, BoxCert>();
  const asks = new Map<string, KeyAsk>();
  const joins = new Map<string, { ask: JoinAsk | null; joinedUpTo: number; dismissUpTo: number; dismiss: JoinDismiss | null }>();
  let forceConflictOnce = false;
  let offline = false;
  let lieAlreadyMemberOnJoin = false;
  let rejectToAsOldStation = false;
  let rejectAskSigInvalid = false;
  let stubbornAsk: KeyAsk | ((incoming: KeyAsk) => KeyAsk) | null = null;
  const blockedVaults = new Set<string>();
  const joinWriteLog: { sub: string; state: string; at: number }[] = [];

  const jk = (vault: string, sub: string) => `${vault}/${sub}`;

  const replyFor = (viewerSub: string) => (req: HttpRequest): unknown => {
    const path = req.url.replace("https://stillfail.test/admin/api", "");
    if (!path.startsWith("/vault/")) return undefined;
    if (offline) return status(503, { error: "station offline", code: "vault_handover" });
    const body = req.body && req.body.length > 0 ? JSON.parse(new TextDecoder().decode(req.body)) : null;
    const [route, query] = path.split("?");
    const qs = new URLSearchParams(query ?? "");
    const k = `${req.method} ${route}`;
    const isAdmin = opts.roles[viewerSub] === "owner" || opts.roles[viewerSub] === "admin";
    switch (k) {
      case "GET /vault/plain":
        return { items: [], locked: true };
      case "GET /vault/uses":
      case "GET /vault/cross-uses":
        return { uses: [] };
      case "GET /vault/requests":
        return { requests: [] };
      case "GET /vault/vaults": {
        const mine = [...vaults.values()].filter((v) => v.members.includes(viewerSub));
        const discoverable = [...vaults.values()]
          .filter((v) => !v.deleted && v.scope === "workspace" && !v.members.includes(viewerSub))
          .map((v) => ({
            id: v.id, ws: v.ws, name: v.name, scope: "workspace" as const,
            owner: v.owner, memberCount: v.members.length, seq: v.seq, at: v.at,
          }));
        return { vaults: mine, discoverable };
      }
      case "POST /vault/vaults/latest":
        return { vaults: (body.held as Vault[]).map((h) => vaults.get(h.id)).filter((v): v is Vault => v !== undefined) };
      case "PUT /vault/vaults": {
        if (blockedVaults.has(body.id)) return status(404, { error: "no vault", code: "vault_unknown" });
        const prev = vaults.get(body.id);
        const copy = qs.get("copy") === "1";
        if (forceConflictOnce && !copy && prev !== undefined) {
          forceConflictOnce = false;
          return status(409, { error: "conflict", code: "vault_conflict", vault: prev });
        }
        if (copy && prev && body.seq <= prev.seq && !(body.seq === prev.seq && rules.vault_supersedes_js(body, prev))) return { vault: prev };
        if (!copy && body.seq !== (prev ? prev.seq + 1 : 0)) return status(409, { error: "seq", code: "vault_conflict", vault: prev ?? null });
        if (!signedOk(body, TAG.vault)) return status(400, { error: "signature", code: "vault_invalid" });
        const approveSub = qs.get("approveJoinSub");
        const approveAt = qs.get("approveJoinAt");
        const approveDev = qs.get("approveJoinDevice");
        const approveBox = qs.get("approveJoinBox");
        const approveSig = qs.get("approveJoinSig");
        if (approveSub !== null || approveAt !== null || approveDev !== null || approveBox !== null || approveSig !== null) {
          if (!approveSub || approveAt === null || !approveDev || !approveBox || !approveSig) {
            return status(400, { error: "missing approveJoin params", code: "vault_invalid" });
          }
          const row = joins.get(jk(body.id, approveSub));
          if (
            !row || !row.ask || row.ask.state !== "pending" || row.ask.at !== Number(approveAt)
            || row.ask.at <= row.joinedUpTo || row.ask.at <= row.dismissUpTo
            || row.ask.device !== approveDev
            || row.ask.box !== approveBox
            || row.ask.sig.sig !== approveSig
          ) {
            return status(409, { error: "join cancelled", code: "join_cancelled" });
          }
          if (!(body.keys as { cert: BoxCert }[]).some((k) => k.cert.device === approveDev && k.cert.box === approveBox)) {
            return status(400, { error: "missing approved key", code: "vault_invalid" });
          }
        }
        const added = (body.members as string[]).filter((m) => !(prev?.members ?? []).includes(m));
        for (const sub of added) {
          const row = joins.get(jk(body.id, sub));
          if (row && row.ask && row.ask.at > row.joinedUpTo) {
            row.joinedUpTo = row.ask.at;
          }
        }
        vaults.set(body.id, body);
        return { vault: body };
      }
      case "GET /vault/items": {
        const allowed = new Set([...vaults.values()].filter((v) => v.members.includes(viewerSub)).map((v) => v.id));
        return { items: [...items.values()].filter((i) => allowed.has(i.vault)) };
      }
      case "PUT /vault/items": {
        const prev = items.get(body.id);
        const copy = qs.get("copy") === "1";
        if (!vaults.has(body.vault)) return status(404, { error: "no vault", code: "vault_unknown" });
        if (copy && prev && body.version <= prev.version) return { item: prev };
        if (!copy && body.version !== (prev ? prev.version + 1 : 0)) return status(409, { error: "version", code: "vault_conflict", item: prev ?? null });
        items.set(body.id, body);
        return { item: body };
      }
      case "GET /vault/boxes":
        return opts.chains ? { boxes: [...boxes.values()], chains: opts.chains, roles: opts.roles } : { boxes: [...boxes.values()] };
      case "PUT /vault/boxes":
        if (!signedOk(body, TAG.box)) return status(400, { error: "signature", code: "vault_invalid" });
        boxes.set(body.device, body);
        return { box: body };
      case "GET /vault/asks": {
        const outAsks: KeyAsk[] = [];
        for (const a of asks.values()) {
          const v = vaults.get(a.vault);
          if (!v || v.deleted || !v.members.includes(viewerSub)) continue;
          if (v.keys.some((x) => x.cert.device === a.device && x.cert.box === a.box)) continue;
          outAsks.push(a);
        }
        return { asks: outAsks };
      }
      case "PUT /vault/asks": {
        const nextAsk = body as KeyAsk;
        if (rejectToAsOldStation && nextAsk.to !== undefined) {
          return status(400, { error: "a key ask is {v: 1, ws, vault, device, box, at, sig}", code: "vault_invalid" });
        }
        if (rejectAskSigInvalid) {
          return status(400, { error: "the key ask's signature is invalid", code: "vault_invalid" });
        }
        if (stubbornAsk !== null) {
          return { ask: typeof stubbornAsk === "function" ? stubbornAsk(nextAsk) : stubbornAsk };
        }
        if (!signedOk(nextAsk, TAG.ask)) return status(400, { error: "signature", code: "vault_invalid" });
        const v = vaults.get(nextAsk.vault);
        if (!v || v.deleted || !v.members.includes(viewerSub)) return status(404, { error: "no vault", code: "vault_unknown" });
        if (nextAsk.to !== undefined) {
          const canTarget = v.scope === "workspace"
            ? v.members.includes(nextAsk.to) && (opts.roles[nextAsk.to] === "owner" || opts.roles[nextAsk.to] === "admin")
            : nextAsk.to === v.owner;
          if (!canTarget) return status(400, { error: "target cannot manage", code: "vault_ask_target_invalid" });
        }
        const key = `${nextAsk.vault}/${nextAsk.device}/${nextAsk.sig.key}`;
        const prev = asks.get(key);
        if (prev && prev.at >= nextAsk.at) return { ask: prev };
        asks.set(key, nextAsk);
        return { ask: nextAsk };
      }
      case "GET /vault/joins": {
        const outJoins: JoinAsk[] = [];
        const allDismisses: JoinDismiss[] = [];
        for (const v of vaults.values()) {
          if (v.deleted || v.scope !== "workspace") continue;
          if (isAdmin && v.members.includes(viewerSub)) {
            for (const [key, row] of joins) {
              if (!key.startsWith(`${v.id}/`)) continue;
              if (row.ask && !v.members.includes(row.ask.sub) && row.ask.at > row.joinedUpTo) {
                if (row.ask.state === "cancelled" || row.ask.at > row.dismissUpTo) {
                  outJoins.push(row.ask);
                }
              }
              if (row.dismiss) allDismisses.push(row.dismiss);
            }
          } else if (!v.members.includes(viewerSub)) {
            const row = joins.get(jk(v.id, viewerSub));
            if (row) {
              if (row.ask && row.ask.at > row.joinedUpTo) outJoins.push(row.ask);
              if (row.dismiss) allDismisses.push(row.dismiss);
            }
          }
        }
        allDismisses.sort((a, b) => (a.vault < b.vault ? -1 : a.vault > b.vault ? 1 : a.sub < b.sub ? -1 : a.sub > b.sub ? 1 : 0));
        const afterVault = qs.get("dismissAfterVault");
        const afterSub = qs.get("dismissAfterSub");
        const filtered = afterVault !== null && afterSub !== null
          ? allDismisses.filter((d) => d.vault > afterVault || (d.vault === afterVault && d.sub > afterSub))
          : allDismisses;
        const pageSize = opts.dismissPageSize ?? 64;
        const page = filtered.slice(0, pageSize);
        const nextDismissCursor = filtered.length > pageSize
          ? { vault: page[page.length - 1]!.vault, sub: page[page.length - 1]!.sub }
          : undefined;
        return { joins: outJoins, dismisses: page, ...(nextDismissCursor ? { nextDismissCursor } : {}) };
      }
      case "PUT /vault/joins": {
        const nextAsk = body as JoinAsk;
        joinWriteLog.push({ sub: nextAsk.sub, state: nextAsk.state, at: nextAsk.at });
        const v = vaults.get(nextAsk.vault);
        if (!v || v.deleted || v.scope !== "workspace") return status(404, { error: "no vault", code: "vault_unknown" });
        if (lieAlreadyMemberOnJoin || v.members.includes(viewerSub)) return { join: nextAsk, alreadyMember: true };
        if (nextAsk.state === "pending") {
          const b = boxes.get(nextAsk.device);
          if (!b || b.box !== nextAsk.box) return status(409, { error: "box missing", code: "vault_box_missing" });
        }
        const key = jk(nextAsk.vault, nextAsk.sub);
        const cur = joins.get(key) ?? { ask: null, joinedUpTo: -1, dismissUpTo: -1, dismiss: null };
        if (cur.ask && cur.ask.at >= nextAsk.at) return { join: cur.ask };
        cur.ask = nextAsk;
        joins.set(key, cur);
        return { join: nextAsk };
      }
      case "PUT /vault/joins/dismiss": {
        const d = body as JoinDismiss;
        const v = vaults.get(d.vault);
        if (!v || v.deleted || v.scope !== "workspace" || !v.members.includes(viewerSub)) return status(404, { error: "no vault", code: "vault_unknown" });
        const key = jk(d.vault, d.sub);
        const cur = joins.get(key) ?? { ask: null, joinedUpTo: -1, dismissUpTo: -1, dismiss: null };
        if (d.upTo > cur.dismissUpTo) {
          cur.dismissUpTo = d.upTo;
          cur.dismiss = d;
        }
        joins.set(key, cur);
        return { dismiss: cur.dismiss ?? d };
      }
      default:
        return undefined;
    }
  };

  return {
    vaults, items, boxes, asks, joins, joinWriteLog, blockedVaults,
    setForceConflictOnce: (v: boolean) => { forceConflictOnce = v; },
    setOffline: (v: boolean) => { offline = v; },
    setLieAlreadyMemberOnJoin: (v: boolean) => { lieAlreadyMemberOnJoin = v; },
    setRejectToAsOldStation: (v: boolean) => { rejectToAsOldStation = v; },
    setRejectAskSigInvalid: (v: boolean) => { rejectAskSigInvalid = v; },
    setStubbornAsk: (v: KeyAsk | ((incoming: KeyAsk) => KeyAsk) | null) => { stubbornAsk = v; },
    replyFor,
  };
}

let devSeq = 0;

async function makeDevice(opts: {
  sub: string;
  email: string;
  devId: string;
  signerSeed: Uint8Array;
  st: ReturnType<typeof joinStation>;
  wsMembers: { sub: string; email: string; name: string; role: string }[];
  lockEntries: Entry[];
}) {
  const signer = edKey(opts.signerSeed);
  const myRole = opts.wsMembers.find((m) => m.sub === opts.sub)?.role ?? "member";
  const s = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    x.host.store(STORAGE_KEY, [account(opts.sub, opts.email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: opts.signerSeed, user: false });
    x.cloud.role = myRole;
    x.cloud.also = { locked: true, members: opts.wsMembers };
    stationReplies(x.host, (req) => opts.st.replyFor(opts.sub)(req));
  });
  s.core.inner.mesh = () => withoutMesh(opts.devId);
  signerKnown(s.core.inner, signer.id);
  await s.host.time.pass(1000 * (++devSeq));
  const head = opts.lockEntries[opts.lockEntries.length - 1]!;
  s.core.inner.data.put("lock", "ws", {
    entries: opts.lockEntries,
    head: { seq: head.seq, hash: entryHash(head), genesis: entryHash(opts.lockEntries[0]!) },
  });
  vaultCome(s.core.inner, "ws");
  const ui = s.core.connect();
  subscribe(s.core, ui, 1, { topic: "workspaces" });
  subscribe(s.core, ui, 2, { topic: "lockPrompts" });
  await s.host.time.pass(100);
  s.host.takeEmitted();
  let nextId = 200;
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
  const deliverEvent = (name: string, data: unknown) => {
    for (const a of s.core.inner.stations.also) {
      a.event("ws/st", name, data);
    }
  };
  return { core: s.core, host: s.host, signer, ask, askErr, sync, deliverEvent };
}

test("Stage 2 end-to-end: discovery, requestJoin (no global popup, recovery words preserved), cancelJoin + join_cancelled, dismissJoin, addMember conflict retry & bad-cert isolation, removeMember offline guard & vault-gone re-discovery", async () => {
  const aliceSeed = fill(201), bobSeed = fill(202), carolSeed = fill(203), badSeed = fill(204);
  const aliceDev = "a1".repeat(32), bobDev = "b2".repeat(32), carolDev = "c3".repeat(32), badDev = "d4".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed), badKey = edKey(badSeed);

  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock(
    "ws",
    "alice",
    aliceKey,
    wsMembers.map(({ sub, email, role }) => ({ sub, email, role })),
    [
      { id: aliceDev, sub: "alice", sign_key: aliceKey.id, label: "Alice Mac" },
      { id: bobDev, sub: "bob", sign_key: bobKey.id, label: "Bob Phone" },
      { id: badDev, sub: "bob", sign_key: badKey.id, label: "Bob BadCert" },
      { id: carolDev, sub: "carol", sign_key: carolKey.id, label: "Carol Laptop" },
    ],
  );
  const st = joinStation({ roles: { alice: "owner", bob: "member", carol: "member" } });
  const alice = await makeDevice({ sub: "alice", email: "alice@x.com", devId: aliceDev, signerSeed: aliceSeed, st, wsMembers, lockEntries });
  const bob = await makeDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, lockEntries });

  try {
    // 1. Alice sets up personal vault and creates a workspace vault initially containing only Alice.
    const setupA = await alice.ask("vault.setup", {});
    assert.ok(typeof setupA.words === "string" && setupA.words.split(" ").length === 24);
    const created = await alice.ask("vault.create", { name: "团队密钥库", scope: "workspace", members: ["alice"] });
    const wsVaultId: string = created.id;
    await alice.ask("vault.putItem", {
      vault: wsVaultId,
      plain: { kind: "token", name: "Deploy Token", fields: { value: "sec_team_42" }, domains: [], notes: "" },
      listing: { name: "Deploy Token", kind: "token", modes: ["env"], hosts: [] },
    });
    const itemId = [...st.items.values()].find((i) => i.vault === wsVaultId)!.id;

    // 2. Bob (not set up yet) discovers the workspace vault without becoming a member.
    await bob.sync();
    const bobView0 = vaultsView(bob.core.inner, "ws") as any;
    assert.equal(bobView0.setUp, false);
    assert.equal(bobView0.hasRecovery, undefined);
    assert.equal(bobView0.availableWorkspaceVaults?.length, 1);
    assert.equal(bobView0.availableWorkspaceVaults[0].id, wsVaultId);
    assert.equal(bobView0.availableWorkspaceVaults[0].requested, false);

    // 3. Bob calls requestJoin: silently publishes BoxCert (no personal vault, no recovery words skipped) + JoinAsk.
    const req1 = await bob.ask("vault.requestJoin", { vault: wsVaultId });
    assert.equal(req1.asked, 1);
    assert.equal(req1.alreadyMember, false);

    const bobView1 = vaultsView(bob.core.inner, "ws") as any;
    assert.equal(bobView1.setUp, true);
    assert.equal(bobView1.hasRecovery, undefined, "requestJoin must NOT mark hasRecovery=true");
    assert.equal(bobView1.vaults.length, 0, "requestJoin must NOT create a personal vault");
    assert.equal(bobView1.availableWorkspaceVaults[0].requested, true);

    // 4. Alice syncs: join request appears in VaultRow.joinRequests, NEVER in global vaultAsks (lockPrompts)!
    await alice.sync();
    assert.equal(vaultAsks(alice.core.inner).length, 0, "JoinAsk must NEVER trigger global lockPrompts popup");
    const aliceView1 = vaultsView(alice.core.inner, "ws") as any;
    const aliceWs1 = aliceView1.vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(aliceWs1.unjoinedCount, 2);
    assert.equal(aliceWs1.joinRequests?.length, 1);
    assert.equal(aliceWs1.joinRequests[0].sub, "bob");
    const firstAsk = aliceWs1.joinRequests[0];
    const firstAskAt: number = firstAsk.at;
    assert.ok(typeof firstAsk.sig === "string" && firstAsk.sig.length > 0, "joinRequests row must include sig");

    // 5. Bob cancels join; Alice trying to approve while station is OFFLINE must fail without local fallback,
    //    and once online, Alice trying to approve the stale askAt fails atomically with 409 join_cancelled AND clears her cached pending row!
    const cancelRes = await bob.ask("vault.cancelJoin", { vault: wsVaultId });
    assert.deepEqual(cancelRes, { cancelled: true, alreadyMember: false });
    const bobViewCancel = vaultsView(bob.core.inner, "ws") as any;
    assert.equal(bobViewCancel.availableWorkspaceVaults[0].requested, false);

    st.setOffline(true);
    const errOfflineApprove = await alice.askErr("vault.addMember", {
      vault: wsVaultId, sub: "bob", askAt: firstAskAt, askDevice: firstAsk.device, askBox: firstAsk.box, askSig: firstAsk.sig,
    });
    assert.equal(errOfflineApprove.code, "vault_station_offline", "explicit join approval must disable local fallback when station is offline");
    assert.ok(!st.vaults.get(wsVaultId)!.members.includes("bob"));
    assert.ok(!(vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).members.some((m: any) => m.sub === "bob"), "offline approval must not commit locally");
    st.setOffline(false);

    const errCancelled = await alice.askErr("vault.addMember", {
      vault: wsVaultId, sub: "bob", askAt: firstAskAt, askDevice: firstAsk.device, askBox: firstAsk.box, askSig: firstAsk.sig,
    });
    assert.equal(errCancelled.code, "join_cancelled");
    assert.ok(!st.vaults.get(wsVaultId)!.members.includes("bob"));
    // Because GET /vault/joins returns signed cancelled tombstones and join_cancelled triggers readJoins, Alice's stale pending row is cleared!
    const aliceWsAfterCancel = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(aliceWsAfterCancel.joinRequests, undefined, "cancelled tombstone must clear admin's cached pending request");

    // 6. Bob requests join again; Alice dismisses it; Bob re-requests again with higher monotonic `at`.
    await bob.ask("vault.requestJoin", { vault: wsVaultId });
    await alice.sync();
    const aliceWs2 = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(aliceWs2.joinRequests?.length, 1);
    const secondAskAt: number = aliceWs2.joinRequests[0].at;
    assert.ok(secondAskAt > firstAskAt);

    await alice.ask("vault.dismissJoin", { vault: wsVaultId, sub: "bob", upTo: secondAskAt });
    const aliceWsAfterDismiss = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(aliceWsAfterDismiss.joinRequests, undefined);

    await bob.sync();
    assert.equal((vaultsView(bob.core.inner, "ws") as any).availableWorkspaceVaults[0].requested, false);

    // Bob re-requests after dismissal -> monotonic at > dismiss floor makes it visible again!
    await bob.ask("vault.requestJoin", { vault: wsVaultId });
    await alice.sync();
    const aliceWs3 = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(aliceWs3.joinRequests?.length, 1);
    const thirdAsk = aliceWs3.joinRequests[0];
    assert.ok(thirdAsk.at > secondAskAt);

    // 7. Inject a corrupted/low-order all-zero X25519 BoxCert for Bob's second device AND simulate 409 vault_conflict once:
    //    addMember must isolate the bad cert via trySealWith, retry 409 once, succeed, and wrap key to Bob's good device!
    const badCert = sign({ v: 1 as const, ws: "ws", device: badDev, box: `x25519:${"00".repeat(32)}`, at: 9999 }, TAG.box, badKey);
    st.boxes.set(badDev, badCert);
    await alice.sync();
    st.setForceConflictOnce(true);
    // Explicit approval with askAt whose cached record does NOT exist (missing askDevice/askBox/askSig) must fail join_cancelled (no sub/at-only fallback)!
    const noFallbackErr = await alice.askErr("vault.addMember", { vault: wsVaultId, sub: "bob", askAt: thirdAsk.at - 1 });
    assert.equal(noFallbackErr.code, "join_cancelled", "explicit approval with unresolvable askAt must NOT fall back to sub/at-only");

    const addedBob = await alice.ask("vault.addMember", {
      vault: wsVaultId,
      sub: "bob",
      askAt: thirdAsk.at,
      askDevice: thirdAsk.device,
      askBox: thirdAsk.box,
      askSig: thirdAsk.sig,
    });
    assert.equal(addedBob.added, true);
    assert.equal(addedBob.keyedDevices, 1, "good device wrapped; low-order cert isolated cleanly");

    // 8. Bob syncs -> no longer discoverable, keyed immediately, can decrypt Alice's shared secret!
    await bob.sync();
    const bobViewJoined = vaultsView(bob.core.inner, "ws") as any;
    assert.equal(bobViewJoined.availableWorkspaceVaults, undefined);
    assert.equal(bobViewJoined.vaults.find((v: any) => v.id === wsVaultId)?.keyed, true);
    const openedByBob = await bob.ask("vault.open", { item: itemId });
    assert.equal(openedByBob.plain.fields.value, "sec_team_42");

    // Already-keyed vault.ask returns { asked: 0 } cleanly (PR #9017 P2 fix).
    const alreadyKeyedAsk = await bob.ask("vault.ask", { vault: wsVaultId });
    assert.equal(alreadyKeyedAsk.asked, 0);

    // 9. Recovery words preserved: Bob calls vault.setup later -> gets 24 recovery words and personal vault, hasRecovery=true!
    const setupBob = await bob.ask("vault.setup", {});
    assert.ok(typeof setupBob.words === "string" && setupBob.words.split(" ").length === 24, "setup after requestJoin must still generate 24 recovery words");
    const bobViewAfterSetup = vaultsView(bob.core.inner, "ws") as any;
    assert.equal(bobViewAfterSetup.hasRecovery, true);
    assert.ok(bobViewAfterSetup.vaults.some((v: any) => v.scope === "personal"));

    // 10. Proactive invite of uninitialized Carol (0 BoxCerts) -> added=true, keyedDevices=0, member row shows keyed=false.
    const addedCarol = await alice.ask("vault.addMember", { vault: wsVaultId, sub: "carol" });
    assert.equal(addedCarol.added, true);
    assert.equal(addedCarol.keyedDevices, 0);
    const aliceWs4 = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(aliceWs4.unjoinedCount, 0);
    const carolRow = aliceWs4.members.find((m: any) => m.sub === "carol");
    assert.equal(carolRow.keyed, false);

    // 11. Offline removeMember refuses to create a local epoch fork!
    st.setOffline(true);
    const offlineErr = await alice.askErr("vault.removeMember", { vault: wsVaultId, sub: "bob" });
    assert.equal(offlineErr.code, "vault_station_offline");
    st.setOffline(false);

    // 12. Online removeMember rotates epoch + 1, re-encrypts item, and vault-gone immediately restores discoverable for Bob!
    const removedBob = await alice.ask("vault.removeMember", { vault: wsVaultId, sub: "bob" });
    assert.equal(removedBob.removed, true);
    assert.equal(removedBob.rekeyed, true);
    assert.equal(removedBob.epoch, 1);
    assert.equal(st.items.get(itemId)!.epoch, 1);

    const latestAfterRemove = st.vaults.get(wsVaultId)!;
    bob.deliverEvent("vault-gone", { id: wsVaultId, vault: latestAfterRemove });
    const bobAfterGone = vaultsView(bob.core.inner, "ws") as any;
    assert.ok(!bobAfterGone.vaults.some((v: any) => v.id === wsVaultId));
    assert.equal(bobAfterGone.availableWorkspaceVaults?.length, 1, "vault-gone seeds discoverable immediately");
    assert.equal(bobAfterGone.availableWorkspaceVaults[0].id, wsVaultId);
    assert.equal(bobAfterGone.availableWorkspaceVaults[0].requested, false, "pre-join ask must NOT resurrect after remove");

    // Verify full sync also keeps requested=false due to station joined_up_to suppression!
    await bob.sync();
    const bobAfterSync = vaultsView(bob.core.inner, "ws") as any;
    assert.equal(bobAfterSync.availableWorkspaceVaults?.length, 1);
    assert.equal(bobAfterSync.availableWorkspaceVaults[0].requested, false);

    // 13. Non-canonical X25519 keys (high bit set and >= 2^255 - 19) are rejected by usableBoxKey & trySealWith!
    const validPub = boxPublic(fill(7));
    assert.equal(usableBoxKey(validPub), true);
    const nonCanon = unhex(validPub.slice(7));
    nonCanon[31]! |= 0x80;
    const highBitPub = `x25519:${hex(nonCanon)}`;
    assert.equal(usableBoxKey(highBitPub), false);
    assert.equal(trySealWith(highBitPub, fill(1), "ctx", fill(2)), null);
    const geP = new Uint8Array(32).fill(0xff);
    geP[31] = 0x7f;
    geP[0] = 0xed;
    assert.equal(usableBoxKey(`x25519:${hex(geP)}`), false);

    // 14. cancelJoin when already a member returns { cancelled: false, alreadyMember: true }.
    const reAddBob = await alice.ask("vault.addMember", { vault: wsVaultId, sub: "bob" });
    assert.equal(reAddBob.added, true);
    const lateCancel = await bob.ask("vault.cancelJoin", { vault: wsVaultId });
    assert.deepEqual(lateCancel, { cancelled: false, alreadyMember: true });
  } finally {
    alice.core.close();
    bob.core.close();
  }
});

test("Stage 2 non-safe-mode: vault-joins-changed refreshes /vault/boxes chains so first join request surfaces immediately", async () => {
  const aliceSeed = fill(211), bobSeed = fill(212);
  const aliceDev = "e1".repeat(32), bobDev = "f2".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
  const makePersonalChain = (sub: string, devId: string, key: ReturnType<typeof edKey>): Entry[] => {
    const body = { sub, device: { key: key.id, id: devId, label: `${sub} Mac`, sign_key: key.id } };
    return [lockEntry(next(`person:${sub}`, null, 1000, "genesis", body), key)];
  };
  const aliceChain = makePersonalChain("alice", aliceDev, aliceKey);
  const bobChain = makePersonalChain("bob", bobDev, bobKey);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const chains: Record<string, Entry[]> = { alice: aliceChain };
  const st = joinStation({ roles: { alice: "owner", bob: "member" }, chains });
  const alice = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    x.host.store(STORAGE_KEY, [account("alice", "alice@x.com", "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: aliceSeed, user: false });
    x.host.secure.set(PERSONAL_KEY, { value: aliceSeed, user: false });
    x.host.storage.set("personal-signer-id", utf8(aliceKey.id));
    x.host.store(`personal-lock-${hex(utf8("alice"))}`, aliceChain);
    x.cloud.role = "owner";
    x.cloud.also = { locked: false, members: wsMembers };
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: aliceChain };
      return st.replyFor("alice")(req);
    });
  });
  try {
    alice.core.inner.mesh = () => withoutMesh(aliceDev);
    signerKnown(alice.core.inner, aliceKey.id);
    await alice.host.time.pass(1000);
    alice.core.inner.runner.fork(Effect.ignore(alice.core.inner.adb.personal().refresh("alice")));
    await alice.host.time.pass(200);
    vaultCome(alice.core.inner, "ws");
    const ui = alice.core.connect();
    const askAlice = async (id: number, name: string, params: Record<string, unknown> = {}) => {
      alice.host.takeEmitted();
      call(alice.core, ui, id, name, { workspace: "ws", ...params });
      for (let i = 0; i < 60; i++) {
        await alice.host.time.pass(50);
        for (const [, m] of alice.host.takeEmitted()) {
          const r = m as any;
          if (r.id === id && ("ok" in r || "error" in r)) return r;
        }
      }
      throw new Error(`${name}: no answer`);
    };
    const rSetup = await askAlice(1, "vault.setup");
    assert.equal(rSetup.error, undefined);
    const rCreate = await askAlice(2, "vault.create", { name: "NonSafe Team", scope: "workspace", members: ["alice"] });
    assert.equal(rCreate.error, undefined);
    const wsVaultId = rCreate.ok.id as string;

    // Now Bob opens his personal lock for the first time (station learns bobChain + bobBox + bobJoin) — Alice has NOT synced!
    chains.bob = bobChain;
    const bobPub = boxPublic(fill(42));
    const bobBox: BoxCert = sign({ v: 1 as const, ws: "ws", device: bobDev, box: bobPub, at: 5000 }, TAG.box, bobKey);
    st.boxes.set(bobDev, bobBox);
    const bobJoin: JoinAsk = sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, sub: "bob", device: bobDev, box: bobPub, state: "pending" as const, at: 5001 },
      TAG.join,
      bobKey,
    );
    st.joins.set(`${wsVaultId}/bob`, { ask: bobJoin, joinedUpTo: -1, dismissUpTo: -1, dismiss: null });

    // Deliver ONLY vault-joins-changed (no full sync!): readJoins must detect unknown applicant chain, fetch /vault/boxes, and surface Bob immediately!
    for (const a of alice.core.inner.stations.also) a.event("ws/st", "vault-joins-changed", { vault: wsVaultId });
    await alice.host.time.pass(600);
    const aliceWs = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(aliceWs?.joinRequests?.length, 1, "first non-safe-mode join request must appear immediately on vault-joins-changed");
    assert.equal(aliceWs.joinRequests[0].sub, "bob");
  } finally {
    alice.core.close();
  }
});

test("Stage 2 two-station fail-open liveness: sleeping s1 never blocks requestJoin, cancelJoin, or addMember failover to online s2", async () => {
  const AT = "x-test-station";
  const aliceSeed = fill(221), bobSeed = fill(222);
  const aliceDev = "a9".repeat(32), bobDev = "b9".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock(
    "ws",
    "alice",
    aliceKey,
    wsMembers.map(({ sub, email, role }) => ({ sub, email, role })),
    [
      { id: aliceDev, sub: "alice", sign_key: aliceKey.id, label: "Alice Mac" },
      { id: bobDev, sub: "bob", sign_key: bobKey.id, label: "Bob Phone" },
    ],
  );
  const s1 = joinStation({ roles: { alice: "owner", bob: "member" } });
  const s2 = joinStation({ roles: { alice: "owner", bob: "member" } });
  const stations: Record<string, ReturnType<typeof joinStation>> = { s1, s2 };

  const makeTwoStationDevice = async (sub: string, email: string, devId: string, signerSeed: Uint8Array) => {
    const signer = edKey(signerSeed);
    const myRole = wsMembers.find((m) => m.sub === sub)?.role ?? "member";
    const wire = (host: FakeHost) => {
      const inner = new HostWire(host);
      return {
        request: (station: StationAddr, head: RequestHead, body: Uint8Array) =>
          inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body),
      } as StationWire;
    };
    const s = await started(undefined, 0, wire, (x) => {
      x.host.appKeys = true;
      x.host.store(STORAGE_KEY, [account(sub, email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
      x.host.secure.set("lock-signer", { value: signerSeed, user: false });
      x.cloud.role = myRole;
      x.cloud.also = {
        locked: true,
        members: wsMembers,
        stations: [
          { id: "s1", name: "alpha", online: true, last_seen: null },
          { id: "s2", name: "beta", online: true, last_seen: null },
        ],
      };
      stationReplies(x.host, (req: HttpRequest) => {
        const sid = req.headers.find(([k]) => k === AT)?.[1] ?? "s1";
        return stations[sid]?.replyFor(sub)(req);
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    signerKnown(s.core.inner, signer.id);
    await s.host.time.pass(1000 * (++devSeq));
    const head = lockEntries[lockEntries.length - 1]!;
    s.core.inner.data.put("lock", "ws", {
      entries: lockEntries,
      head: { seq: head.seq, hash: entryHash(head), genesis: entryHash(lockEntries[0]!) },
    });
    vaultCome(s.core.inner, "ws");
    const ui = s.core.connect();
    let nextId = 500;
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
      for (const sid of ["s1", "s2"]) {
        for (const a of s.core.inner.stations.also) {
          s.core.inner.runner.fork(Effect.ignore(a.read(`ws/${sid}`)));
        }
      }
      await s.host.time.pass(400);
      s.host.takeEmitted();
    };
    return { core: s.core, host: s.host, ask, askErr, sync };
  };

  const alice = await makeTwoStationDevice("alice", "alice@x.com", aliceDev, aliceSeed);
  const bob = await makeTwoStationDevice("bob", "bob@x.com", bobDev, bobSeed);
  try {
    await alice.ask("vault.setup", {});
    const created = await alice.ask("vault.create", { name: "TwoStation Vault", scope: "workspace", members: ["alice"] });
    const wsVaultId = created.id as string;
    s2.vaults.set(wsVaultId, s1.vaults.get(wsVaultId)!);
    await alice.sync();
    await bob.sync();

    // 1. Lower-id station s1 goes to sleep (offline) while s2 stays online:
    //    Bob MUST still be able to requestJoin & cancelJoin via s2 (fail-open liveness)!
    s1.setOffline(true);
    const reqWhileS1Down = await bob.ask("vault.requestJoin", { vault: wsVaultId });
    assert.equal(reqWhileS1Down.alreadyMember, false);
    assert.equal(reqWhileS1Down.asked, 1);
    await alice.sync();
    const askRow = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).joinRequests[0];

    const cancelWhileS1Down = await bob.ask("vault.cancelJoin", { vault: wsVaultId });
    assert.deepEqual(cancelWhileS1Down, { cancelled: true, alreadyMember: false });

    // Alice trying to approve the cancelled ask fails over to online s2 and gets atomic 409 join_cancelled!
    const errCancelledOnS2 = await alice.askErr("vault.addMember", {
      vault: wsVaultId, sub: "bob", askAt: askRow.at, askDevice: askRow.device, askBox: askRow.box, askSig: askRow.sig,
    });
    assert.equal(errCancelledOnS2.code, "join_cancelled");

    // 2. Bob re-requests while s1 is STILL sleeping -> Alice approves via online s2 -> succeeds with Bob's wrapped key!
    await bob.ask("vault.requestJoin", { vault: wsVaultId });
    await alice.sync();
    const askRow2 = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).joinRequests[0];
    const approvedOnS2 = await alice.ask("vault.addMember", {
      vault: wsVaultId, sub: "bob", askAt: askRow2.at, askDevice: askRow2.device, askBox: askRow2.box, askSig: askRow2.sig,
    });
    assert.equal(approvedOnS2.added, true);
    assert.equal(approvedOnS2.keyedDevices, 1);
    assert.ok(s2.vaults.get(wsVaultId)!.members.includes("bob"));

    // 3. When BOTH s1 and s2 are offline, explicit approval refuses local fallback (`vault_station_offline`).
    s2.setOffline(true);
    const errBothDown = await alice.askErr("vault.removeMember", { vault: wsVaultId, sub: "bob" });
    assert.equal(errBothDown.code, "vault_station_offline");
  } finally {
    alice.core.close();
    bob.core.close();
  }
});

test("Stage 2 non-safe-mode fork choice & genesis re-open + >8-page dismiss pagination cursor continuation", async () => {
  const aliceSeed = fill(231), bobSeed1 = fill(232), bobSeed2 = fill(233), bobReopenSeed = fill(234);
  const aliceDev = "c1".repeat(32), bobDev1 = "d1".repeat(32), bobDev2 = "d2".repeat(32), bobReopenDev = "d3".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey1 = edKey(bobSeed1), bobKey2 = edKey(bobSeed2), bobReopenKey = edKey(bobReopenSeed);

  const aliceChain: Entry[] = [
    lockEntry(next("person:alice", null, 1000, "genesis", { sub: "alice", device: { key: aliceKey.id, id: aliceDev, label: "Alice", sign_key: aliceKey.id } }), aliceKey),
  ];
  const headOf = (g: Entry, e: Entry) => ({ seq: e.seq, hash: entryHash(e), genesis: entryHash(g) });
  // Bob's original genesis with D1, then D1 adds D2:
  const bobG0 = lockEntry(next("person:bob", null, 1000, "genesis", { sub: "bob", device: { key: bobKey1.id, id: bobDev1, label: "Bob D1", sign_key: bobKey1.id } }), bobKey1);
  const bobAddD2 = lockEntry(next("person:bob", headOf(bobG0, bobG0), 1010, "device", { key: bobKey2.id, id: bobDev2, label: "Bob D2", sign_key: bobKey2.id }), bobKey1);
  // Canonical branch (seq 2): D1 removes stolen D2!
  const bobRemoveD2 = lockEntry(next("person:bob", headOf(bobG0, bobAddD2), 1020, "device.remove", { key: bobKey2.id }), bobKey1);
  const canonicalBobChain = [bobG0, bobAddD2, bobRemoveD2];
  // Attacker longer fork (seq 4): stolen D2 extends from bobAddD2 with 3 valid entries!
  const f2 = lockEntry(next("person:bob", headOf(bobG0, bobAddD2), 1021, "device", { key: bobKey2.id, id: bobDev2, label: "Bob D2 v2", sign_key: bobKey2.id }), bobKey2);
  const f3 = lockEntry(next("person:bob", headOf(bobG0, f2), 1022, "device", { key: bobKey2.id, id: bobDev2, label: "Bob D2 v3", sign_key: bobKey2.id }), bobKey2);
  const f4 = lockEntry(next("person:bob", headOf(bobG0, f3), 1023, "device", { key: bobKey2.id, id: bobDev2, label: "Bob D2 v4", sign_key: bobKey2.id }), bobKey2);
  const longerRevokedFork = [bobG0, bobAddD2, f2, f3, f4];
  // Reopened shorter genesis (seq 0, newer at=2000) for Bob:
  const bobReopenChain: Entry[] = [
    lockEntry(next("person:bob", null, 2000, "genesis", { sub: "bob", device: { key: bobReopenKey.id, id: bobReopenDev, label: "Bob New", sign_key: bobReopenKey.id } }), bobReopenKey),
  ];

  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "member" },
  ];
  const chains: Record<string, Entry[]> = { alice: aliceChain, bob: canonicalBobChain };
  const st = joinStation({ roles: { alice: "owner", bob: "member" }, chains, dismissPageSize: 1 });
  const alice = await started(undefined, 0, undefined, (x) => {
    x.host.appKeys = true;
    x.host.store(STORAGE_KEY, [account("alice", "alice@x.com", "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
    x.host.secure.set("lock-signer", { value: aliceSeed, user: false });
    x.host.secure.set(PERSONAL_KEY, { value: aliceSeed, user: false });
    x.host.storage.set("personal-signer-id", utf8(aliceKey.id));
    x.host.store(`personal-lock-${hex(utf8("alice"))}`, aliceChain);
    x.cloud.role = "owner";
    x.cloud.also = { locked: false, members: wsMembers };
    stationReplies(x.host, (req) => {
      if (req.url.includes("/v1/me/personal-lock")) return { entries: aliceChain };
      return st.replyFor("alice")(req);
    });
  });
  try {
    alice.core.inner.mesh = () => withoutMesh(aliceDev);
    signerKnown(alice.core.inner, aliceKey.id);
    await alice.host.time.pass(1000);
    alice.core.inner.runner.fork(Effect.ignore(alice.core.inner.adb.personal().refresh("alice")));
    await alice.host.time.pass(200);
    vaultCome(alice.core.inner, "ws");
    const ui = alice.core.connect();
    const askAlice = async (id: number, name: string, params: Record<string, unknown> = {}) => {
      alice.host.takeEmitted();
      call(alice.core, ui, id, name, { workspace: "ws", ...params });
      for (let i = 0; i < 60; i++) {
        await alice.host.time.pass(50);
        for (const [, m] of alice.host.takeEmitted()) {
          const r = m as any;
          if (r.id === id && ("ok" in r || "error" in r)) return r;
        }
      }
      throw new Error(`${name}: no answer`);
    };
    const syncAlice = async () => {
      for (const a of alice.core.inner.stations.also) {
        alice.core.inner.runner.fork(Effect.ignore(a.read("ws/st")));
      }
      await alice.host.time.pass(400);
      alice.host.takeEmitted();
    };
    assert.equal((await askAlice(1, "vault.setup")).error, undefined);
    const created = await askAlice(2, "vault.create", { name: "Fork Team", scope: "workspace", members: ["alice"] });
    assert.equal(created.error, undefined);
    const wsVaultId = created.ok.id as string;

    // 1. Sync canonical chain (D2 removed), then station serves D2's longer fork (seq 4 > seq 2):
    //    rules.person_chain_js fork choice MUST reject D2's longer fork; a join signed by D2 must NOT appear!
    await syncAlice();
    chains.bob = longerRevokedFork;
    const d2Pub = boxPublic(fill(52));
    st.boxes.set(bobDev2, sign({ v: 1 as const, ws: "ws", device: bobDev2, box: d2Pub, at: 5000 }, TAG.box, bobKey2));
    st.joins.set(`${wsVaultId}/bob`, {
      ask: sign({ v: 1 as const, ws: "ws", vault: wsVaultId, sub: "bob", device: bobDev2, box: d2Pub, state: "pending" as const, at: 5001 }, TAG.join, bobKey2),
      joinedUpTo: -1, dismissUpTo: -1, dismiss: null,
    });
    await syncAlice();
    const afterFork = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(afterFork.joinRequests, undefined, "revoked device D2's longer fork must NEVER win personal fork choice");

    // 2. Bob reopens his personal lock with a shorter new genesis (seq 0) + newer BoxCert -> Alice switches cleanly!
    chains.bob = bobReopenChain;
    const reopenPub = boxPublic(fill(53));
    st.boxes.set(bobReopenDev, sign({ v: 1 as const, ws: "ws", device: bobReopenDev, box: reopenPub, at: 6000 }, TAG.box, bobReopenKey));
    const reopenAsk: JoinAsk = sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, sub: "bob", device: bobReopenDev, box: reopenPub, state: "pending" as const, at: 6001 },
      TAG.join,
      bobReopenKey,
    );
    st.joins.set(`${wsVaultId}/bob`, { ask: reopenAsk, joinedUpTo: -1, dismissUpTo: -1, dismiss: null });
    await syncAlice();
    const afterReopen = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(afterReopen.joinRequests?.length, 1, "reopened shorter genesis with newer BoxCert must replace old chain");
    assert.equal(afterReopen.joinRequests[0].device, bobReopenDev);

    // 3. >8-page dismiss pagination cursor persistence: put 10 alphabetically earlier dismisses (`a00`..`a09`) plus
    //    a dismiss for `bob` at page 11 (since `dismissPageSize: 1`, 1st sync reads page 1 + 8 extra = 9 pages and
    //    saves cursor; 2nd sync resumes from saved cursor and reaches `bob`'s dismiss, suppressing `reopenAsk`!).
    for (let i = 0; i < 10; i++) {
      const sub = `a_${String(i).padStart(2, "0")}`;
      const dm: JoinDismiss = sign({ v: 1 as const, ws: "ws", vault: wsVaultId, sub, upTo: 100, at: 100 }, TAG.joinDismiss, aliceKey);
      st.joins.set(`${wsVaultId}/${sub}`, { ask: null, joinedUpTo: -1, dismissUpTo: 100, dismiss: dm });
    }
    const bobDismiss: JoinDismiss = sign({ v: 1 as const, ws: "ws", vault: wsVaultId, sub: "bob", upTo: 6001, at: 6002 }, TAG.joinDismiss, aliceKey);
    // Keep `reopenAsk` in `st.joins` while adding `bobDismiss` at page 11 (dismissUpTo stays -1 on station filter so ask is still returned on GET, proving client applies page-11 dismiss!).
    st.joins.set(`${wsVaultId}/bob`, { ask: reopenAsk, joinedUpTo: -1, dismissUpTo: -1, dismiss: bobDismiss });
    await syncAlice();
    const afterSync1 = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(afterSync1.joinRequests?.length, 1, "sync 1 stops at per-sync page budget (9 pages) before page 11");
    await syncAlice();
    const afterSync2 = (vaultsView(alice.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(afterSync2.joinRequests, undefined, "sync 2 must resume saved dismiss cursor and apply page-11 dismiss");
  } finally {
    alice.core.close();
  }
});

test("Wave 6E: targeted workspace vault KeyAsk notifies only chosen approver, supersedes on target switch, supports self other-device, and maps pre-6E station rejection to vault_station_old", async () => {
  const alice1Seed = fill(211), alice2Seed = fill(212), bobSeed = fill(213), carolSeed = fill(214), daveSeed = fill(215);
  const alice1Dev = "1a".repeat(32), alice2Dev = "2a".repeat(32), bobDev = "3b".repeat(32), carolDev = "4c".repeat(32), daveDev = "5d".repeat(32);
  const alice1Key = edKey(alice1Seed), alice2Key = edKey(alice2Seed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed), daveKey = edKey(daveSeed);

  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
    { sub: "dave", email: "dave@x.com", name: "Dave", role: "admin" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock(
    "ws",
    "alice",
    alice1Key,
    wsMembers.map(({ sub, email, role }) => ({ sub, email, role })),
    [
      { id: alice1Dev, sub: "alice", sign_key: alice1Key.id, label: "Alice Mac" },
      { id: alice2Dev, sub: "alice", sign_key: alice2Key.id, label: "Alice Phone" },
      { id: bobDev, sub: "bob", sign_key: bobKey.id, label: "Bob Mac" },
      { id: daveDev, sub: "dave", sign_key: daveKey.id, label: "Dave Mac" },
      { id: carolDev, sub: "carol", sign_key: carolKey.id, label: "Carol Laptop" },
    ],
  );
  const st = joinStation({ roles: { alice: "owner", bob: "admin", dave: "admin", carol: "member" } });
  const alice1 = await makeDevice({ sub: "alice", email: "alice@x.com", devId: alice1Dev, signerSeed: alice1Seed, st, wsMembers, lockEntries });
  const alice2 = await makeDevice({ sub: "alice", email: "alice@x.com", devId: alice2Dev, signerSeed: alice2Seed, st, wsMembers, lockEntries });
  const bob = await makeDevice({ sub: "bob", email: "bob@x.com", devId: bobDev, signerSeed: bobSeed, st, wsMembers, lockEntries });
  const carol = await makeDevice({ sub: "carol", email: "carol@x.com", devId: carolDev, signerSeed: carolSeed, st, wsMembers, lockEntries });

  try {
    // Alice1 and Bob set up and hold keys to the shared workspace vault; Dave is an unkeyed admin; Carol sets up AFTER create so Carol is an unkeyed member; Alice2 is Alice's unkeyed phone.
    await alice1.ask("vault.setup", {});
    await bob.ask("vault.setup", {});
    await alice1.sync();
    const created = await alice1.ask("vault.create", { name: "Team Vault", scope: "workspace", members: ["alice", "bob", "dave", "carol"] });
    const wsVaultId = created.id as string;
    // Lock vault keys out of RAM on Alice1 & Bob so subsequent syncs do not auto-spread keys to Carol/Alice2 before they explicitly ask.
    await alice1.ask("vault.lock", {});
    await bob.ask("vault.lock", {});
    await carol.ask("vault.setup", {});
    // Wrap key only to alice1 + bob (leaving alice2, dave, carol unkeyed).
    await Promise.all([alice1.sync(), alice2.sync(), bob.sync(), carol.sync()]);

    // Verify VaultRow.members metadata (`approves`, `email`, `self`, `keyed`) for Carol and Alice2.
    const carolRow = (vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(carolRow.keyed, false);
    assert.deepEqual(
      carolRow.members.map((m: any) => ({ sub: m.sub, email: m.email, keyed: m.keyed, approves: m.approves ?? false, self: m.self ?? false })),
      [
        { sub: "alice", email: "alice@x.com", keyed: true, approves: true, self: false },
        { sub: "bob", email: "bob@x.com", keyed: true, approves: true, self: false },
        { sub: "dave", email: "dave@x.com", keyed: false, approves: false, self: false },
        { sub: "carol", email: "carol@x.com", keyed: false, approves: false, self: true },
      ],
    );
    const alice2Row = (vaultsView(alice2.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    assert.equal(alice2Row.keyed, false);
    const aliceSelfMember = alice2Row.members.find((m: any) => m.sub === "alice");
    assert.equal(aliceSelfMember.self, true);
    assert.equal(aliceSelfMember.approves, true);
    assert.equal(aliceSelfMember.keyed, true, "alice1 holds a key so alice2 sees own other device as keyed");

    // 1. Carol targets Alice specifically -> ONLY Alice1 receives lockPrompts.asks; Bob receives 0!
    const askAlice = await carol.ask("vault.ask", { vault: wsVaultId, to: "alice" });
    assert.equal(askAlice.asked, 1);
    assert.equal((vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askedTo, "alice");
    await Promise.all([alice1.sync(), bob.sync()]);
    const aliceAsks1 = vaultAsks(alice1.core.inner);
    const bobAsks1 = vaultAsks(bob.core.inner);
    assert.equal(aliceAsks1.length, 1, "targeted admin Alice receives prompt");
    assert.equal(aliceAsks1[0]!.device, carolDev);
    assert.equal(bobAsks1.length, 0, "non-targeted admin Bob receives NO prompt");

    // 2. Carol switches target to Bob -> Alice1's prompt immediately clears, ONLY Bob receives prompt!
    await carol.ask("vault.ask", { vault: wsVaultId, to: "bob" });
    assert.equal((vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askedTo, "bob");
    await Promise.all([alice1.sync(), bob.sync()]);
    assert.equal(vaultAsks(alice1.core.inner).length, 0, "previously targeted Alice's prompt cleared on target switch");
    assert.equal(vaultAsks(bob.core.inner).length, 1, "newly targeted Bob receives prompt");
    assert.equal(vaultAsks(bob.core.inner)[0]!.device, carolDev);

    // 2b. Clock-skew / stale-cache station holds a newer valid KeyAsk for Alice (`at + 500`) unknown to Carol's cache:
    //     when Carol targets Bob, Core MUST NOT accept Alice's echo as success; it adopts ret.at, re-signs at ret.at + 1
    //     for Bob, overwrites the station, and ONLY Bob receives the prompt.
    const carolBox = st.boxes.get(carolDev)!;
    const futureAt = Math.floor(carol.host.nowMs() / 1000) + 500;
    const staleFutureAliceAsk = sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, device: carolDev, box: carolBox.box, to: "alice", at: futureAt },
      TAG.ask,
      carolKey,
    );
    const askKey = `${wsVaultId}/${carolDev}/${carolKey.id}`;
    st.asks.set(askKey, staleFutureAliceAsk);
    const askBobAfterSkew = await carol.ask("vault.ask", { vault: wsVaultId, to: "bob" });
    assert.equal(askBobAfterSkew.asked, 1);
    assert.equal(st.asks.get(askKey)?.to, "bob", "station must hold re-signed ask for Bob");
    assert.equal(st.asks.get(askKey)?.at, futureAt + 1, "re-signed ask must advance past echoed ret.at");
    assert.equal((vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askedTo, "bob");
    await Promise.all([alice1.sync(), bob.sync()]);
    assert.equal(vaultAsks(alice1.core.inner).length, 0, "Alice must NOT be prompted after skew re-sign to Bob");
    assert.equal(vaultAsks(bob.core.inner).length, 1, "Bob must receive prompt after skew re-sign");

    // 2c. A station that stubbornly keeps echoing a verified higher-`at` ask for a different recipient MUST retry once
    //     (2 PUTs total) and fail with localized `vault_ask_unconfirmed` (never `vault_ask_unsent` or false success).
    let stubbornPuts = 0;
    st.setStubbornAsk((incoming) => {
      stubbornPuts++;
      return sign(
        { v: 1 as const, ws: "ws", vault: wsVaultId, device: carolDev, box: carolBox.box, to: "alice", at: incoming.at + 1 },
        TAG.ask,
        carolKey,
      );
    });
    const stubbornErr = await carol.askErr("vault.ask", { vault: wsVaultId, to: "bob" });
    assert.equal(stubbornPuts, 2, "must perform initial PUT and exactly one monotonic re-sign");
    assert.equal(stubbornErr.code, "vault_ask_unconfirmed");
    st.setStubbornAsk(null);

    // 3. Alice2 (admin with another keyed device alice1) targets her own other device (`to: "alice"`) -> ONLY Alice1 sees it, Bob does not!
    await alice2.ask("vault.ask", { vault: wsVaultId, to: "alice" });
    assert.equal((vaultsView(alice2.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askedTo, "alice");
    await Promise.all([alice1.sync(), bob.sync()]);
    assert.equal(vaultAsks(alice1.core.inner).length, 1, "Alice1 receives Alice2's self-targeted ask");
    assert.equal(vaultAsks(alice1.core.inner)[0]!.device, alice2Dev);
    assert.equal(vaultAsks(alice1.core.inner)[0]!.isOwnDevice, true);
    assert.equal(vaultAsks(bob.core.inner).length, 1, "Bob still only sees Carol's ask, never Alice2's self-targeted ask");
    assert.equal(vaultAsks(bob.core.inner)[0]!.device, carolDev);

    // 4. Invalid `to` rejected with localized `vault_ask_target_invalid` (non-manager carol, unkeyed admin dave) and `invalid_params` (empty string).
    assert.equal((await carol.askErr("vault.ask", { vault: wsVaultId, to: "carol" })).code, "vault_ask_target_invalid");
    assert.equal((await carol.askErr("vault.ask", { vault: wsVaultId, to: "dave" })).code, "vault_ask_target_invalid");
    assert.equal((await carol.askErr("vault.ask", { vault: wsVaultId, to: "" })).code, "invalid_params");

    // 5. Legacy untargeted ask (omitting `to`) still reaches both Alice1 and Bob for backward compatibility.
    await carol.ask("vault.ask", { vault: wsVaultId });
    assert.equal((vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askedTo, undefined);
    await Promise.all([alice1.sync(), bob.sync()]);
    assert.ok(vaultAsks(alice1.core.inner).some((a) => a.device === carolDev), "broadcast ask reaches Alice1");
    assert.ok(vaultAsks(bob.core.inner).some((a) => a.device === carolDev), "broadcast ask reaches Bob");

    // 6. Pre-Wave-6E station returning legacy 7-key shape 400 vault_invalid maps to vault_station_old and latches
    //    persistent `askFallback: true` (survives past FAILED_SHOWN_MS until an untargeted broadcast succeeds),
    //    whereas a new station returning signature 400 vault_invalid MUST NOT be misclassified as vault_station_old.
    st.setRejectToAsOldStation(true);
    const oldErr = await carol.askErr("vault.ask", { vault: wsVaultId, to: "alice" });
    assert.equal(oldErr.code, "vault_station_old");
    await carol.host.time.pass(10_000);
    assert.equal((vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askFallback, true, "askFallback must persist past FAILED_SHOWN_MS");
    st.setRejectToAsOldStation(false);
    // Untargeted broadcast clears askFallback:
    await carol.ask("vault.ask", { vault: wsVaultId });
    assert.equal((vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askFallback, undefined, "untargeted broadcast clears askFallback");

    st.setRejectAskSigInvalid(true);
    const sigErr = await carol.askErr("vault.ask", { vault: wsVaultId, to: "alice" });
    assert.notEqual(sigErr.code, "vault_station_old", "new-station signature 400 must not be misclassified as old station");
    st.setRejectAskSigInvalid(false);

    // 7. Admin whose sole keyed device rotated its BoxCert (vault not re-wrapped yet) is NOT in `approves` and rejected with `vault_ask_target_invalid`.
    const oldBobCert = st.boxes.get(bobDev)!;
    const rotatedBobPub = boxPublic(fill(245));
    const rotatedBobCert = sign({ v: 1 as const, ws: "ws", device: bobDev, box: rotatedBobPub, at: oldBobCert.at + 100 }, TAG.box, bobKey);
    st.boxes.set(bobDev, rotatedBobCert);
    await carol.sync();
    const carolRowAfterRotate = (vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId);
    const bobAfterRotate = carolRowAfterRotate.members.find((m: any) => m.sub === "bob");
    assert.equal(bobAfterRotate.approves ?? false, false, "admin with stale wrapped box key cannot receive prompts");
    assert.equal((await carol.askErr("vault.ask", { vault: wsVaultId, to: "bob" })).code, "vault_ask_target_invalid");

    // 8. Astra P1-1 acceptance: after Carol sends a targeted ask to Alice (now the sole keyed approver),
    //    a newly-keyed admin (Dave) who receives the vault key later MUST still see 0 prompts for Carol's Alice-targeted ask.
    await carol.ask("vault.ask", { vault: wsVaultId, to: "alice" });
    const dave = await makeDevice({ sub: "dave", email: "dave@x.com", devId: daveDev, signerSeed: daveSeed, st, wsMembers, lockEntries });
    try {
      const daveBoxPub = boxPublic(fill(248));
      const daveCert = sign({ v: 1 as const, ws: "ws", device: daveDev, box: daveBoxPub, at: Math.floor(carol.host.nowMs() / 1000) + 10 }, TAG.box, daveKey);
      st.boxes.set(daveDev, daveCert);
      const curV = st.vaults.get(wsVaultId)!;
      const withDaveKey = sign({
        ...curV,
        seq: curV.seq + 1,
        keys: [...curV.keys, { cert: daveCert, wrapped: curV.keys[0]!.wrapped }],
        at: curV.at + 10,
      }, TAG.vault, alice1Key);
      st.vaults.set(wsVaultId, withDaveKey);
      await dave.sync();
      assert.equal(vaultAsks(dave.core.inner).length, 0, "newly-keyed admin Dave must NOT see Carol's Alice-targeted ask");
    } finally {
      dave.core.close();
    }
  } finally {
    alice1.core.close();
    alice2.core.close();
    bob.core.close();
    carol.core.close();
  }
});

test("Wave 6E two-station out-of-order receipt convergence: fast s1 accepts Bob, slow s2 returns higher-at Alice -> background re-sign converges both stations to Bob without clobbering newer ask", async () => {
  const aliceSeed = fill(250), bobSeed = fill(251), carolSeed = fill(252);
  const aliceDev = "e1".repeat(32), bobDev = "e2".repeat(32), carolDev = "e3".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock(
    "ws",
    "alice",
    aliceKey,
    wsMembers.map(({ sub, email, role }) => ({ sub, email, role })),
    [
      { id: aliceDev, sub: "alice", sign_key: aliceKey.id, label: "Alice" },
      { id: bobDev, sub: "bob", sign_key: bobKey.id, label: "Bob" },
      { id: carolDev, sub: "carol", sign_key: carolKey.id, label: "Carol" },
    ],
  );

  const roles = { alice: "owner", bob: "admin", carol: "member" };
  const s1 = joinStation({ roles });
  const s2 = joinStation({ roles });
  const stations: Record<string, ReturnType<typeof joinStation>> = { s1, s2 };
  const AT = "x-test-station";
  let releaseS2FirstPut: (() => void) | null = null;
  let s2FirstPutGate: Promise<void> | null = null;

  const makeTwoStationUser = async (sub: string, email: string, devId: string, signerSeed: Uint8Array) => {
    const signer = edKey(signerSeed);
    const myRole = roles[sub as keyof typeof roles];
    const wire = (host: FakeHost) => {
      const inner = new HostWire(host);
      return {
        request: (station: StationAddr, head: RequestHead, body: Uint8Array) => {
          const run = () => inner.request(station, { ...head, headers: [...head.headers, [AT, station.station]] }, body);
          if (sub === "carol" && station.station === "s2" && head.method === "PUT" && head.path.endsWith("/vault/asks") && s2FirstPutGate !== null) {
            const gate = s2FirstPutGate;
            s2FirstPutGate = null;
            return Effect.promise(() => gate).pipe(Effect.flatMap(run));
          }
          return run();
        },
      } as StationWire;
    };
    const s = await started(undefined, 0, wire, (x) => {
      x.host.appKeys = true;
      x.host.store(STORAGE_KEY, [account(sub, email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
      x.host.secure.set("lock-signer", { value: signerSeed, user: false });
      x.cloud.role = myRole;
      x.cloud.also = {
        locked: true,
        members: wsMembers,
        stations: [
          { id: "s1", name: "alpha", online: true, last_seen: null },
          { id: "s2", name: "beta", online: true, last_seen: null },
        ],
      };
      stationReplies(x.host, (req: HttpRequest) => {
        const sid = req.headers.find(([k]) => k === AT)?.[1] ?? "s1";
        return stations[sid]?.replyFor(sub)(req);
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    signerKnown(s.core.inner, signer.id);
    await s.host.time.pass(1000 * (++devSeq));
    const head = lockEntries[lockEntries.length - 1]!;
    s.core.inner.data.put("lock", "ws", {
      entries: lockEntries,
      head: { seq: head.seq, hash: entryHash(head), genesis: entryHash(lockEntries[0]!) },
    });
    vaultCome(s.core.inner, "ws");
    const ui = s.core.connect();
    subscribe(s.core, ui, 1, { topic: "workspaces" });
    subscribe(s.core, ui, 2, { topic: "lockPrompts" });
    await s.host.time.pass(100);
    s.host.takeEmitted();
    let nextId = 800;
    const ask = async (name: string, params: Record<string, unknown> = {}) => {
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
      assert.equal(found.error, undefined, `${name}: ${JSON.stringify(found.error)}`);
      return found.ok as any;
    };
    const sync = async () => {
      for (const sid of ["s1", "s2"]) {
        for (const a of s.core.inner.stations.also) {
          s.core.inner.runner.fork(Effect.ignore(a.read(`ws/${sid}`)));
        }
      }
      await s.host.time.pass(400);
      s.host.takeEmitted();
    };
    return { core: s.core, host: s.host, ask, sync };
  };

  const alice = await makeTwoStationUser("alice", "alice@x.com", aliceDev, aliceSeed);
  const bob = await makeTwoStationUser("bob", "bob@x.com", bobDev, bobSeed);
  const carol = await makeTwoStationUser("carol", "carol@x.com", carolDev, carolSeed);
  try {
    await alice.ask("vault.setup", {});
    await bob.ask("vault.setup", {});
    // Mirror certs to both stations before creating the vault.
    for (const [k, v] of s1.boxes) s2.boxes.set(k, v);
    await alice.sync();
    const created = await alice.ask("vault.create", { name: "TwoSt Ask Vault", scope: "workspace", members: ["alice", "bob", "carol"] });
    const wsVaultId = created.id as string;
    s2.vaults.set(wsVaultId, s1.vaults.get(wsVaultId)!);
    await alice.ask("vault.lock", {});
    await bob.ask("vault.lock", {});
    await carol.ask("vault.setup", {});
    for (const [k, v] of s1.boxes) s2.boxes.set(k, v);
    await Promise.all([alice.sync(), bob.sync(), carol.sync()]);

    // Seed slow station s2 (unknown to Carol's cache) with a higher-`at` valid KeyAsk for Alice (60s ahead, within ASK_FUTURE_SKEW_S).
    const carolBox = s1.boxes.get(carolDev)!;
    const higherAt = Math.floor(carol.host.nowMs() / 1000) + 60;
    const askKey = `${wsVaultId}/${carolDev}/${carolKey.id}`;
    s2.asks.set(askKey, sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, device: carolDev, box: carolBox.box, to: "alice", at: higherAt },
      TAG.ask,
      carolKey,
    ));

    // Gate s2's first PUT /vault/asks so fast s1 accepts Bob FIRST and unblocks Carol's ask() call,
    // then release s2's conflicting Alice receipt AFTER answersOf has already returned.
    s2FirstPutGate = new Promise<void>((resolve) => { releaseS2FirstPut = resolve; });
    const resBob = await carol.ask("vault.ask", { vault: wsVaultId, to: "bob" });
    assert.equal(resBob.asked, 1, "fast s1 unblocks ask() immediately");
    assert.equal(s1.asks.get(askKey)?.to, "bob");
    assert.equal(s2.asks.get(askKey)?.to, "alice", "s2 still holds higher-at Alice before gate opens");

    // Release slow s2's late conflict response and let background convergence settle.
    releaseS2FirstPut!();
    await carol.host.time.pass(400);

    assert.equal(s1.asks.get(askKey)?.to, "bob", "s1 converged to Bob");
    assert.equal(s2.asks.get(askKey)?.to, "bob", "slow s2 MUST converge to Bob after late conflict");
    assert.ok((s2.asks.get(askKey)?.at ?? 0) > higherAt, "converged ask advanced strictly past s2's higherAt");
    assert.equal(s1.asks.get(askKey)?.at, s2.asks.get(askKey)?.at, "both stations converged to the same ask timestamp");
    await Promise.all([alice.sync(), bob.sync()]);
    assert.equal(vaultAsks(alice.core.inner).length, 0, "Alice sees 0 prompts after 2-station convergence");
    assert.equal(vaultAsks(bob.core.inner).length, 1, "Bob sees Carol's prompt after 2-station convergence");

    // Generation guard: if Carol explicitly switches back to Alice BEFORE a stale late Bob conflict arrives,
    // the stale generation MUST NOT overwrite Alice!
    const higherAt2 = (s2.asks.get(askKey)?.at ?? higherAt) + 60;
    s2.asks.set(askKey, sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, device: carolDev, box: carolBox.box, to: "alice", at: higherAt2 },
      TAG.ask,
      carolKey,
    ));
    s2FirstPutGate = new Promise<void>((resolve) => { releaseS2FirstPut = resolve; });
    await carol.ask("vault.ask", { vault: wsVaultId, to: "bob" });
    // Before s2's late response lands, Carol changes her mind to Alice (incrementing askGen):
    await carol.ask("vault.ask", { vault: wsVaultId, to: "alice" });
    releaseS2FirstPut!();
    await carol.host.time.pass(400);
    assert.equal(s1.asks.get(askKey)?.to, "alice", "newer Alice choice preserved on s1");
    assert.equal(s2.asks.get(askKey)?.to, "alice", "stale Bob generation must not overwrite newer Alice choice on s2");
  } finally {
    alice.core.close();
    bob.core.close();
    carol.core.close();
  }
});

test("Wave 6E 3-station cascading late conflicts converge all stations to Bob and foreground failure never triggers hidden background re-sign", async () => {
  const aliceSeed = fill(253), bobSeed = fill(254), carolSeed = fill(255);
  const aliceDev = "f1".repeat(32), bobDev = "f2".repeat(32), carolDev = "f3".repeat(32);
  const aliceKey = edKey(aliceSeed), bobKey = edKey(bobSeed), carolKey = edKey(carolSeed);
  const wsMembers = [
    { sub: "alice", email: "alice@x.com", name: "Alice", role: "owner" },
    { sub: "bob", email: "bob@x.com", name: "Bob", role: "admin" },
    { sub: "carol", email: "carol@x.com", name: "Carol", role: "member" },
  ];
  const lockEntries = makeWorkspaceLock(
    "ws",
    "alice",
    aliceKey,
    wsMembers.map(({ sub, email, role }) => ({ sub, email, role })),
    [
      { id: aliceDev, sub: "alice", sign_key: aliceKey.id, label: "Alice" },
      { id: bobDev, sub: "bob", sign_key: bobKey.id, label: "Bob" },
      { id: carolDev, sub: "carol", sign_key: carolKey.id, label: "Carol" },
    ],
  );

  const roles = { alice: "owner", bob: "admin", carol: "member" };
  const s1 = joinStation({ roles });
  const s2 = joinStation({ roles });
  const s3 = joinStation({ roles });
  const stations: Record<string, ReturnType<typeof joinStation>> = { s1, s2, s3 };
  const AT = "x-test-station";
  const gates: Record<string, Promise<void> | null> = { s1: null, s2: null, s3: null };
  let holdS3 = false;
  let failS1With403 = false;
  let failS3With403 = false;
  const carolPutCounts: Record<string, number> = { s1: 0, s2: 0, s3: 0 };

  const makeThreeStationUser = async (sub: string, email: string, devId: string, signerSeed: Uint8Array) => {
    const signer = edKey(signerSeed);
    const myRole = roles[sub as keyof typeof roles];
    const wire = (host: FakeHost) => {
      const inner = new HostWire(host);
      return {
        request: (station: StationAddr, head: RequestHead, body: Uint8Array) => {
          const sid = station.station;
          const run = () => {
            if (sub === "carol" && head.method === "PUT" && head.path.endsWith("/vault/asks")) {
              carolPutCounts[sid] = (carolPutCounts[sid] ?? 0) + 1;
            }
            return inner.request(station, { ...head, headers: [...head.headers, [AT, sid]] }, body);
          };
          if (sub === "carol" && head.method === "PUT" && head.path.endsWith("/vault/asks") && gates[sid] !== null) {
            const gate = gates[sid]!;
            if (!(sid === "s3" && holdS3)) gates[sid] = null;
            return Effect.promise(() => gate).pipe(Effect.flatMap(run));
          }
          return run();
        },
      } as StationWire;
    };
    const s = await started(undefined, 0, wire, (x) => {
      x.host.appKeys = true;
      x.host.store(STORAGE_KEY, [account(sub, email, "", "tok", "r0", Math.floor(x.host.nowMs() / 1000) + 3600)]);
      x.host.secure.set("lock-signer", { value: signerSeed, user: false });
      x.cloud.role = myRole;
      x.cloud.also = {
        locked: true,
        members: wsMembers,
        stations: [
          { id: "s1", name: "alpha", online: true, last_seen: null },
          { id: "s2", name: "beta", online: true, last_seen: null },
          { id: "s3", name: "gamma", online: true, last_seen: null },
        ],
      };
      stationReplies(x.host, (req: HttpRequest) => {
        const sid = req.headers.find(([k]) => k === AT)?.[1] ?? "s1";
        if (sub === "carol" && req.method === "PUT" && req.url.endsWith("/vault/asks") && ((sid === "s1" && failS1With403) || (sid === "s3" && failS3With403))) {
          return status(403, { error: "forbidden", code: "forbidden" });
        }
        return stations[sid]?.replyFor(sub)(req);
      });
    });
    s.core.inner.mesh = () => withoutMesh(devId);
    signerKnown(s.core.inner, signer.id);
    await s.host.time.pass(1000 * (++devSeq));
    const head = lockEntries[lockEntries.length - 1]!;
    s.core.inner.data.put("lock", "ws", {
      entries: lockEntries,
      head: { seq: head.seq, hash: entryHash(head), genesis: entryHash(lockEntries[0]!) },
    });
    vaultCome(s.core.inner, "ws");
    const ui = s.core.connect();
    subscribe(s.core, ui, 1, { topic: "workspaces" });
    subscribe(s.core, ui, 2, { topic: "lockPrompts" });
    await s.host.time.pass(100);
    s.host.takeEmitted();
    let nextId = 900;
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
      const found = await askRaw(name, params);
      assert.equal(found.error, undefined, `${name}: ${JSON.stringify(found.error)}`);
      return found.ok as any;
    };
    const askErr = async (name: string, params: Record<string, unknown> = {}) => {
      const found = await askRaw(name, params);
      assert.ok(found.error !== undefined, `${name}: expected error`);
      return found.error as any;
    };
    const sync = async () => {
      for (const sid of ["s1", "s2", "s3"]) {
        for (const a of s.core.inner.stations.also) {
          s.core.inner.runner.fork(Effect.ignore(a.read(`ws/${sid}`)));
        }
      }
      await s.host.time.pass(400);
      s.host.takeEmitted();
    };
    return { core: s.core, host: s.host, ask, askErr, sync };
  };

  const alice = await makeThreeStationUser("alice", "alice@x.com", aliceDev, aliceSeed);
  const bob = await makeThreeStationUser("bob", "bob@x.com", bobDev, bobSeed);
  const carol = await makeThreeStationUser("carol", "carol@x.com", carolDev, carolSeed);
  try {
    await alice.ask("vault.setup", {});
    await bob.ask("vault.setup", {});
    for (const [k, v] of s1.boxes) { s2.boxes.set(k, v); s3.boxes.set(k, v); }
    await alice.sync();
    const created = await alice.ask("vault.create", { name: "ThreeSt Ask Vault", scope: "workspace", members: ["alice", "bob", "carol"] });
    const wsVaultId = created.id as string;
    s2.vaults.set(wsVaultId, s1.vaults.get(wsVaultId)!);
    s3.vaults.set(wsVaultId, s1.vaults.get(wsVaultId)!);
    await alice.ask("vault.lock", {});
    await bob.ask("vault.lock", {});
    await carol.ask("vault.setup", {});
    for (const [k, v] of s1.boxes) { s2.boxes.set(k, v); s3.boxes.set(k, v); }
    await Promise.all([alice.sync(), bob.sync(), carol.sync()]);

    // Part A (Astra R3 P1): 3-station cascading late conflicts.
    // s1 accepts Bob fast; s2 arrives late with Alice @ +30s (triggers converge #1);
    // s3 arrives EVEN LATER with Alice @ +90s (triggers converge #2) -> all 3 converge to Bob > +90s!
    const carolBox = s1.boxes.get(carolDev)!;
    const baseSec = Math.floor(carol.host.nowMs() / 1000);
    const s2AliceAt = baseSec + 30;
    const s3AliceAt = baseSec + 90;
    const askKey = `${wsVaultId}/${carolDev}/${carolKey.id}`;
    s2.asks.set(askKey, sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, device: carolDev, box: carolBox.box, to: "alice", at: s2AliceAt },
      TAG.ask,
      carolKey,
    ));
    s3.asks.set(askKey, sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, device: carolDev, box: carolBox.box, to: "alice", at: s3AliceAt },
      TAG.ask,
      carolKey,
    ));

    let releaseS2!: () => void;
    let releaseS3!: () => void;
    gates.s2 = new Promise<void>((r) => { releaseS2 = r; });
    holdS3 = true;
    gates.s3 = new Promise<void>((r) => { releaseS3 = r; });

    const res = await carol.ask("vault.ask", { vault: wsVaultId, to: "bob" });
    assert.equal(res.asked, 1, "fast s1 unblocks foreground ask()");
    assert.equal(s1.asks.get(askKey)?.to, "bob");

    // Release s2 FIRST (Alice @ +30s): s1 and s2 converge to Bob @ +31s while s3 is STILL held!
    releaseS2();
    await carol.host.time.pass(600);
    assert.equal(s1.asks.get(askKey)?.to, "bob");
    assert.equal(s2.asks.get(askKey)?.to, "bob");
    assert.ok((s2.asks.get(askKey)?.at ?? 0) > s2AliceAt && (s2.asks.get(askKey)?.at ?? 0) < s3AliceAt, "converge #1 settled between s2 and s3");
    assert.equal(s3.asks.get(askKey)?.to, "alice", "s3 still holds higher-at Alice before releaseS3");

    // Now release s3 (Alice @ +90s) AFTER converge #1 already settled: MUST trigger converge #2 across all 3 stations!
    holdS3 = false;
    gates.s3 = null;
    releaseS3();
    await carol.host.time.pass(600);

    assert.equal(s1.asks.get(askKey)?.to, "bob", "s1 converged to Bob after s3 late conflict");
    assert.equal(s2.asks.get(askKey)?.to, "bob", "s2 converged to Bob after s3 late conflict");
    assert.equal(s3.asks.get(askKey)?.to, "bob", "s3 converged to Bob after s3 late conflict");
    assert.ok((s3.asks.get(askKey)?.at ?? 0) > s3AliceAt, "converged ask advanced strictly past s3's +90s");
    assert.equal(s1.asks.get(askKey)?.at, s3.asks.get(askKey)?.at);
    assert.equal(s2.asks.get(askKey)?.at, s3.asks.get(askKey)?.at);
    assert.equal((vaultsView(carol.core.inner, "ws") as any).vaults.find((v: any) => v.id === wsVaultId).askedTo, "bob");
    await Promise.all([alice.sync(), bob.sync()]);
    assert.equal(vaultAsks(alice.core.inner).length, 0, "Alice sees 0 prompts after 3-station cascading convergence");
    assert.equal(vaultAsks(bob.core.inner).length, 1, "Bob sees 1 prompt after 3-station cascading convergence");

    // Part B (Astra R3 P2): Foreground fails with 0 confirmations (`s1` & `s3` reject 403 fast, `s2` is slow past
    // the refusal wait window and later returns a verified higher-`at` Alice ask). Foreground MUST reject and
    // releasing `s2` MUST NOT trigger any hidden background re-sign / PUT!
    const higherAliceAt = (s3.asks.get(askKey)?.at ?? s3AliceAt) + 60;
    s2.asks.set(askKey, sign(
      { v: 1 as const, ws: "ws", vault: wsVaultId, device: carolDev, box: carolBox.box, to: "alice", at: higherAliceAt },
      TAG.ask,
      carolKey,
    ));
    failS1With403 = true;
    failS3With403 = true;
    carolPutCounts.s1 = 0;
    carolPutCounts.s2 = 0;
    carolPutCounts.s3 = 0;
    let releaseSlowS2!: () => void;
    gates.s2 = new Promise<void>((r) => { releaseSlowS2 = r; });

    const err = await carol.askErr("vault.ask", { vault: wsVaultId, to: "bob" });
    assert.ok(err !== undefined, "foreground must fail when s1 and s3 reject and s2 has not answered");
    const putsBeforeRelease = { ...carolPutCounts };

    releaseSlowS2();
    await carol.host.time.pass(600);

    assert.equal(carolPutCounts.s1, putsBeforeRelease.s1, "no hidden background PUT to s1 after foreground error");
    assert.equal(carolPutCounts.s2, putsBeforeRelease.s2 + 1, "only the already-in-flight s2 PUT completed, zero hidden re-sign PUT");
    assert.equal(carolPutCounts.s3, putsBeforeRelease.s3, "no hidden background PUT to s3 after foreground error");
    assert.equal(s2.asks.get(askKey)?.to, "alice", "s2 was NOT secretly overwritten after foreground error");
  } finally {
    alice.core.close();
    bob.core.close();
    carol.core.close();
  }
});
