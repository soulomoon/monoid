// Black-box HTTP member-door parity tests (Batch 9D): /vault/browses & /vault/cross-uses
// (corresponds to station/test/vault-cross-workspace.test.ts: GET /vault/cross-uses returns
// empty list per workspace, POST /vault/browses enforces viewer 403 RBAC and 409 vault_needs_lock
// in unlocked workspaces, and isolates home vs joined workspaces) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type Entry, entryHash, signedBytes as lockBytes } from "../../../../shared/lock.ts";
import { type Item, type Sig, type Vault, TAG, encryptWith, grantContext, itemContext, keyContext, newBoxPair, seal, signedBytes } from "../../../../station/src/vault/crypto.ts";
import { requestRefusalCode } from "../../../../station/src/vault/refusal-codes.ts";
import { VaultStore } from "../../../../station/src/vault/store.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip, toldAgent } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /vault/cross-uses & POST /vault/browses enforce RBAC, lock gating & workspace scoping", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // 1. GET /vault/cross-uses returns 200 with uses array for home owner, viewer, and joined owner.
    for (const who of [homeOwner, homeViewer, joinedOwner]) {
      const cu = await ask(who, "GET", "/vault/cross-uses");
      assert.equal(cu.status, 200, cu.text);
      assert.ok(Array.isArray(cu.json?.uses ?? cu.json), cu.text);
    }

    // 2. POST /vault/browses: viewer refused 403; enrolled unlocked workspace (personalVaultLock) refuses invalid/unknown request with 409 vault_refused.
    assert.equal((await ask(homeViewer, "POST", "/vault/browses", {})).status, 403);
    const b1 = await ask(homeOwner, "POST", "/vault/browses", { request: "req-1" });
    assert.equal(b1.status, 409, b1.text);
    assert.equal(b1.json?.code, "vault_refused");

    const b2 = await ask(joinedOwner, "POST", "/vault/browses", { request: "req-1" });
    assert.equal(b2.status, 409, b2.text);
    assert.equal(b2.json?.code, "vault_refused");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

// ---- vault-cross-workspace.test.ts against the binary: a workspace in security mode (its lock in mesh/lock.json),
// alice its owner and bob a member each on a device of theirs in the lock, a chat alice started that bob spoke in. The
// agent asks with secret_list/secret_use (the agents' door), alice's device answers through the member door. ----

const WS_A = "01HAAAAAAAAAAAAAAAAAAAAAAA";
const VAULT_A = "v_01HAAAAAAAAAAAAAAAAAAAAAAA";
const ITEM_A = "i_01HAAAAAAAAAAAAAAAAAAAAAAA";
const VAULT_B = "v_01HBBBBBBBBBBBBBBBBBBBBBBB";
const ITEM_B = "i_01HBBBBBBBBBBBBBBBBBBBBBBB";
const TOKEN_A = "ghp_cross_workspace_personal_token_123456";
const cc = { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };

function edKey() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer | Uint8Array) => nodeSign(null, bytes, key).toString("hex") };
}
type EdKey = ReturnType<typeof edKey>;
function signedBy<T extends Record<string, unknown>>(o: T, tag: string, key: EdKey): T & { sig: Sig } {
  return { ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } };
}
const fill = (b: number, n = 32) => new Uint8Array(n).fill(b);

/// The station of w1 in security mode; `restart` stops it, changes its store (`change`) and starts it again.
async function crossStation() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [cc] });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [aliceEp, bobEp] = [await bind(), await bind()];
  const alice = edKey();
  const bob = edKey();
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const body = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: grantKeys,
    members: [{ sub: "alice", email: "alice@x.com", role: "owner" }, { sub: "bob", email: "bob@x.com", role: "member" }],
    devices: [{ id: aliceEp.id(), sub: "alice", kind: "app", label: "alice", sign_key: alice.id }, { id: bobEp.id(), sub: "bob", kind: "app", label: "bob", sign_key: bob.id }],
    passkeys: [], stations: [{ key: a.id, name: "a" }], gateways: [],
  };
  const g = { v: 1, ws: "w1", seq: 0, prev: null, at: 1000, kind: "genesis", body } as Omit<Entry, "sig">;
  writeFileSync(join(a.data, "mesh", "lock.json"), JSON.stringify({ entries: [{ ...g, sig: { key: alice.id, alg: "Ed25519", sig: alice.sign(lockBytes(entryHash(g as Entry))) } }] }));
  const out = fresh("out");
  const boot = async () => {
    const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const doors = {
      alice: (await openAdminConn(aliceEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", aliceEp.id(), "owner", { sub: "alice", email: "alice@x.com" }))).conn,
      bob: (await openAdminConn(bobEp, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", bobEp.id(), "member", { sub: "bob", email: "bob@x.com" }))).conn,
    };
    return { station, doors };
  };
  let up = await boot();
  const ask = async (who: "alice" | "bob", method: string, path: string, value?: unknown) => {
    const bytes = value === undefined ? undefined : Buffer.from(JSON.stringify(value));
    const r = await adminRaw(up.doors[who], method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json };
  };
  const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
  // Bob's own vault entry of the workspace's (VaultStore's rows, as the stations keep them): a local item named "SharedName".
  const vaults = new VaultStore(db);
  const cert = signedBy({ v: 1 as const, ws: "w1", device: aliceEp.id(), box: newBoxPair().pub, at: 1000 }, TAG.box, alice);
  vaults.putVault(signedBy({ v: 1 as const, ws: "w1", id: VAULT_B, seq: 0, owner: "alice", name: "Local Personal", members: ["alice"], epoch: 0, keys: [{ cert, wrapped: seal(cert.box, fill(4), keyContext("w1", VAULT_B, 0)) }], at: 1000 }, TAG.vault, alice) as Vault);
  const plainB = { kind: "token", name: "SharedName", fields: { value: "local_secret_1234" }, domains: [], notes: "" };
  vaults.putItem(signedBy({ v: 1 as const, ws: "w1", vault: VAULT_B, id: ITEM_B, version: 0, epoch: 0, ct: encryptWith(fill(4), Buffer.from(JSON.stringify(plainB)), itemContext("w1", VAULT_B, ITEM_B, 0, 0), fill(5, 12)), listing: { name: "SharedName", kind: "token" as const, modes: ["proxy" as const], hosts: ["api.local.test"] }, at: 1000 }, TAG.item, alice) as Item);
  /// A chat alice started, bob spoke in: its key, and the agent's tools there.
  const chat = async (title: string) => {
    const made = await ask("alice", "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const row = db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string };
    const thread = (db.prepare("SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1").get(key) as { thread: number }).thread;
    const said = await ask("bob", "POST", `/threads/${thread}/messages`, { text: "bob was here" });
    assert.equal(said.status, 200, said.text);
    const mcp = (name: string, args: Record<string, unknown>) => mcpCall(up.station.door, row.token, name, args);
    return { key, thread, mcp };
  };
  const pending = async (who: "alice" | "bob") => {
    const r = await ask(who, "GET", "/vault/requests");
    assert.equal(r.status, 200, r.text);
    return r.json.requests as any[];
  };
  // (what an agent was told as its station notice, secrets.ts `#settle`: hub.notify; never an entry of its chat)
  const told = (re: RegExp) => toldAgent(out, re);
  const restart = async (change: (db: DatabaseSync) => void) => {
    await up.station.stop();
    change(db);
    up = await boot();
  };
  const close = async () => { db.close(); await aliceEp.close(); await bobEp.close(); await up.station.stop(); };
  return { a, get station() { return up.station; }, alice, bob, ask, db, chat, pending, told, restart, close };
}

function mcpCall(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  return fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }).then(async (res) => {
    const r = (await res.json() as any).result;
    return { text: (r?.content ?? []).map((c: any) => c.text ?? "").join("\n"), isError: r?.isError === true };
  });
}

const crossItem = (name: string, hosts: string[], extra: Record<string, unknown> = {}) => ({
  sourceWs: WS_A, sourceWsName: "Work A", vault: VAULT_A, vaultName: "Personal A", item: ITEM_A,
  listing: { name, kind: "token", modes: ["proxy", "env"], hosts, env: "GH_TOKEN", about: "Personal PAT" }, ...extra,
});

test("blackbox: cross-workspace browse, list, use, grant and cross-uses, refused to anyone but the owner's device, and cleaned up on archive", { skip, timeout: 120_000 }, async () => {
  const s = await crossStation();
  try {
    const c = await s.chat("Cross");
    // 1. Asked to browse other workspaces: alice's to decide, not bob's.
    const asked = await c.mcp("secret_list", { other_workspaces: true, reason: "need personal GitHub token from Work A" });
    assert.equal(asked.isError, false, asked.text);
    assert.match(asked.text, /Asked .* to share their personal secret list from other workspaces/);
    const [browseReq, ...more] = await s.pending("alice");
    assert.equal(more.length, 0);
    assert.equal(browseReq.mode, "browse");
    assert.equal(browseReq.reason, "need personal GitHub token from Work A");
    assert.equal(browseReq.owner, "alice@x.com");
    assert.deepEqual(await s.pending("bob"), []);

    // 2. Bob's device cannot answer it, nor alice's a forged one; alice's does.
    const answer = (by: EdKey) => signedBy({ v: 1 as const, ws: "w1", request: browseReq.id, items: [crossItem("GitHub A", ["api.github.com"], { vaultLasts: "hour" })], at: 1001 }, TAG.browse, by);
    const byBob = await s.ask("bob", "POST", "/vault/browses", answer(s.bob));
    assert.notEqual(byBob.status, 200, byBob.text);
    assert.match(byBob.text, /owner's device in the lock/);
    const forged = answer(s.alice);
    const bad = await s.ask("alice", "POST", "/vault/browses", { ...forged, sig: { ...forged.sig, sig: "00".repeat(64) } });
    assert.notEqual(bad.status, 200, bad.text);
    assert.match(bad.text, /signature/);
    const ok = await s.ask("alice", "POST", "/vault/browses", answer(s.alice));
    assert.equal(ok.status, 200, ok.text);
    assert.match(await given("the agent told", () => s.told(/from other workspaces/), s.station.err), /1 personal secret\(s\) from other workspaces/);
    assert.deepEqual(await s.pending("alice"), []);

    // 3. secret_list shows the cross-workspace item beside the chat's own for alice, never for bob.
    const listed = await c.mcp("secret_list", {});
    assert.equal(listed.isError, false, listed.text);
    const secrets = JSON.parse(listed.text).secrets as any[];
    const cross = secrets.filter((x) => x.workspace === WS_A);
    assert.equal(cross.length, 1, listed.text);
    assert.equal(cross[0].workspaceName, "Work A");
    assert.equal(cross[0].name, "GitHub A");
    // (kept as alice's: the listing the store holds for the chat names its owner)
    const kept = JSON.parse((s.db.prepare("SELECT body FROM vault_cross_listings WHERE session = ? AND item = ?").get(c.key, ITEM_A) as { body: string }).body);
    assert.equal(kept.owner, "alice@x.com");
    assert.ok(secrets.some((x) => x.name === "SharedName" && x.workspace !== WS_A), listed.text);
    const bobs = await c.mcp("secret_list", { person: "bob@x.com" });
    assert.ok(!bobs.text.includes("GitHub A"), bobs.text);
    const bobUse = await c.mcp("secret_use", { item: "GitHub A", reason: "bob trying alice's cross secret", person: "bob@x.com" });
    assert.equal(bobUse.isError, true, bobUse.text);
    assert.match(bobUse.text, /No secret named/);

    // 4. Read-only: never described or deleted.
    const described = await c.mcp("secret_describe", { item: "GitHub A", name: "Renamed", reason: "try" });
    assert.equal(described.isError, true, described.text);
    assert.match(described.text, /read-only/);
    const deleted = await c.mcp("secret_delete", { item: "GitHub A", reason: "try" });
    assert.equal(deleted.isError, true, deleted.text);
    assert.match(deleted.text, /read-only/);

    // 5. A use of it: alice's to decide.
    const use = await c.mcp("secret_use", { item: "GitHub A", reason: "call GitHub API", mode: "proxy" });
    assert.equal(use.isError, false, use.text);
    assert.match(use.text, /Asked for 「GitHub A」/);
    const [useReq, ...others] = await s.pending("alice");
    assert.equal(others.length, 0);
    assert.equal(useReq.cross?.workspace, WS_A);
    assert.equal(useReq.cross?.workspaceName, "Work A");
    assert.equal(useReq.owner, "alice@x.com");
    assert.deepEqual(await s.pending("bob"), []);

    // 6. Grants refused: bob's, another source workspace, past the vault's hour, for all her chats, a bad signature.
    const now = Math.floor(Date.now() / 1000);
    const plainA = { kind: "token", name: "GitHub A", fields: { value: TOKEN_A }, domains: [], notes: "" };
    const grant = (by: EdKey, o: Record<string, unknown> = {}) => signedBy({
      v: 1 as const, ws: "w1", sourceWs: WS_A, request: useReq.id, vault: VAULT_A, item: ITEM_A, mode: "proxy" as const, hosts: ["api.github.com"],
      scope: "once" as const, exp: now + 600, secret: seal(useReq.box, Buffer.from(JSON.stringify(plainA)), grantContext("w1", useReq.id)), at: now, ...o,
    }, TAG.grant, by);
    const refused = async (who: "alice" | "bob", g: unknown, why: RegExp) => {
      const r = await s.ask(who, "POST", "/vault/grants", g);
      assert.notEqual(r.status, 200, r.text);
      assert.match(r.text, why);
      return r;
    };
    const notYours = await refused("bob", grant(s.bob), /only the owner decides cross-workspace/);
    assert.equal(requestRefusalCode(notYours.json?.error ?? "")?.key, "station.refused.request.notYours", notYours.text);
    await refused("alice", grant(s.alice, { sourceWs: "w1" }), /does not match/);
    await refused("alice", grant(s.alice, { scope: "chat", timeout: { kind: "idle", seconds: 3600 }, exp: now + 4602 }), /granted for hour at most/);
    await refused("alice", grant(s.alice, { mine: true }), /not offered for all your chats/);
    await refused("alice", grant(s.alice, { mine: "yes" }), /mine is true or absent/);
    const badSig = grant(s.alice);
    await refused("alice", { ...badSig, sig: { ...badSig.sig, sig: "00".repeat(64) } }, /signature/);
    assert.ok(!(await c.mcp("secret_list", {})).text.includes(`"grant":"${useReq.id}"`), "nothing held of it");

    // 7. Alice's grant: held for the chat.
    const granted = await s.ask("alice", "POST", "/vault/grants", grant(s.alice));
    assert.equal(granted.status, 200, granted.text);
    const held = JSON.parse((await c.mcp("secret_list", {})).text).grants as any[];
    assert.deepEqual(held.map((h) => h.grant), [useReq.id]);

    // 8. Its cross-workspace use is alice's to see, not bob's.
    const aliceUses = await s.ask("alice", "GET", "/vault/cross-uses");
    assert.equal(aliceUses.status, 200, aliceUses.text);
    assert.equal(aliceUses.json.uses.length, 1, aliceUses.text);
    assert.equal(aliceUses.json.uses[0].request, useReq.id);
    assert.equal(aliceUses.json.uses[0].sourceWorkspace, WS_A);
    assert.equal(aliceUses.json.uses[0].sourceVault, VAULT_A);
    assert.equal(aliceUses.json.uses[0].item, ITEM_A);
    const bobUses = await s.ask("bob", "GET", "/vault/cross-uses");
    assert.equal(bobUses.status, 200, bobUses.text);
    assert.deepEqual(bobUses.json, { uses: [] });

    // 9. The chat archived: its cross-workspace listings gone.
    assert.ok((s.db.prepare("SELECT COUNT(*) AS n FROM vault_cross_listings WHERE session = ?").get(c.key) as { n: number }).n > 0);
    const archived = await s.ask("alice", "POST", `/sessions/${c.key}/archive`, { archived: true });
    assert.equal(archived.status, 200, archived.text);
    await given("its cross-workspace listings gone", () => (s.db.prepare("SELECT COUNT(*) AS n FROM vault_cross_listings WHERE session = ?").get(c.key) as { n: number }).n === 0, s.station.err);
  } finally {
    await s.close();
  }
});

test("blackbox: a cross-workspace secret named as the chat's own is asked for by its id; its use withdrawn", { skip, timeout: 120_000 }, async () => {
  const s = await crossStation();
  try {
    const c = await s.chat("Collision");
    assert.match((await c.mcp("secret_list", { other_workspaces: true, reason: "check other ws" })).text, /Asked/);
    const [req] = await s.pending("alice");
    const answer = signedBy({ v: 1 as const, ws: "w1", request: req.id, items: [{ ...crossItem("SharedName", ["api.a.test"]), listing: { name: "SharedName", kind: "token", modes: ["proxy"], hosts: ["api.a.test"] } }], at: 1001 }, TAG.browse, s.alice);
    const ok = await s.ask("alice", "POST", "/vault/browses", answer);
    assert.equal(ok.status, 200, ok.text);
    const ambiguous = await c.mcp("secret_use", { item: "SharedName", reason: "ambiguous" });
    assert.equal(ambiguous.isError, true, ambiguous.text);
    assert.match(ambiguous.text, /Multiple secrets named/);
    const byId = await c.mcp("secret_use", { item: ITEM_A, reason: "disambiguated" });
    assert.equal(byId.isError, false, byId.text);
    assert.match(byId.text, /Asked for 「SharedName」/);
    const [useReq] = await s.pending("alice");
    assert.equal(useReq.cross?.workspace, WS_A);
    const cancelled = await c.mcp("secret_cancel", { request: useReq.id });
    assert.match(cancelled.text, /Withdrew/);
    assert.deepEqual(await s.pending("alice"), []);
  } finally {
    await s.close();
  }
});

test("blackbox: a store from before (its pending index's triggers without the owner's) asks a browse that is pending for its owner", { skip, timeout: 120_000 }, async () => {
  const s = await crossStation();
  try {
    // The store as a station from before left it: the pending index of its own shape, no owners' index or cross-use one.
    await s.restart((db) => db.exec(`
      DROP TABLE IF EXISTS vault_pending_owner_v4;
      DROP TABLE IF EXISTS vault_cross_use_lookup;
      DROP TRIGGER IF EXISTS vault_pending_add;
      DROP TRIGGER IF EXISTS vault_pending_change;
      DROP TRIGGER IF EXISTS vault_pending_drop;
      DROP TABLE IF EXISTS vault_pending_lookup;
      DROP TABLE IF EXISTS vault_pending_state;
      CREATE TABLE vault_pending_lookup (
        ws TEXT NOT NULL, id TEXT NOT NULL, decider TEXT NOT NULL, owner_decides INTEGER NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (ws, id)
      );
      CREATE TABLE vault_pending_state (ws TEXT PRIMARY KEY, cursor TEXT, complete INTEGER NOT NULL DEFAULT 0);
      CREATE TRIGGER vault_pending_add AFTER INSERT ON vault_requests
      WHEN NEW.status = 'pending' AND EXISTS (SELECT 1 FROM vault_pending_state WHERE ws = NEW.ws AND (complete = 1 OR NEW.id <= COALESCE(cursor, '')))
      BEGIN
        INSERT OR REPLACE INTO vault_pending_lookup (ws, id, decider, owner_decides, at)
        VALUES (NEW.ws, NEW.id, COALESCE(json_extract(NEW.body, '$.vault'), ''), 0, COALESCE(CAST(json_extract(NEW.body, '$.at') AS INTEGER), 0));
      END;
    `));
    const c = await s.chat("Legacy");
    const asked = await c.mcp("secret_list", { other_workspaces: true, reason: "legacy db test" });
    assert.equal(asked.isError, false, asked.text);
    const pending = await s.pending("alice");
    assert.equal(pending.length, 1);
    assert.equal(pending[0].mode, "browse");
    // Its owners' and cross-use indexes made again beside it.
    for (const name of ["vault_pending_owner_v4", "vault_pending_owner_v4_owner", "vault_cross_use_lookup", "vault_cross_use_owner", "vault_cross_listings_session"]) {
      assert.ok(s.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name), `${name} installed`);
    }
  } finally {
    await s.close();
  }
});
