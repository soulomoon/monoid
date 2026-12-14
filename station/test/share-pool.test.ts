// An account pool across workspaces (src/share/pool.ts, src/share/index.ts `handleOutside`): a pool station of one
// workspace lends a subscription's short-lived sign-in to named stations of another, one way, over the mesh's
// `outside` channel as mesh/peer.ts `answerPeerRequest` hands it (a station of another workspace reaches only what
// `reachesOutside` says, and only `OUTSIDE_SHARE_METHODS` cross). All names and accounts are made up.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { Accounts } from "../src/accounts/index.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { routeOf, statusOf, statusServer } from "../src/api/status.ts";
import { Cloud } from "../src/cloud/state.ts";
import { Refused } from "../src/mesh/bus.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Fibers } from "../src/ops/fibers.ts";
import { PoolHostManaged, Sharing, poolMeet, portable, type SharingDeps } from "../src/share/index.ts";
import { Store } from "../src/store/store.ts";
import { agyToken } from "../src/agents/agy.ts";
import { composeOutside, emptyPool, hostRecordMessage, OUTSIDE_SHARE_METHODS, parsePoolConfig, type PoolHost, type PoolHostRecord, type PoolKept, poolCapped, PoolConfigError, poolHealth, PoolNotKept, namedTold, POOL_STATE_BUDGET, poolStateWithin, quotaSummary, targetsSaid, workspaceCounts } from "../src/share/pool.ts";
import { saveClaudeToken } from "../src/accounts/oauth.ts";
import { chmodSync } from "node:fs";
import { allowedIn } from "../src/sessions/config.ts";
import { routes as accountRoutes } from "../src/api/routes/accounts.ts";
import { given, settle as settleFiles, testClock } from "./hub-fakes.ts";
import { generateKeyPairSync, sign as edSign } from "node:crypto";

/// The cloud's grant key every station here pinned (cloud/src/grants.ts), and another no station pinned.
const GRANT = generateKeyPairSync("ed25519");
const FORGED = generateKeyPairSync("ed25519");
const GRANT_KEYS = { keys: [{ ...GRANT.publicKey.export({ format: "jwk" }), kid: "grant-1" }] };
const ORIGIN = "https://cloud.example";
/// A membership token as the cloud signs one (cloud/src/grants.ts `signMembershipToken`), or one a test forges.
function membership(station: string, ws: string[], o: { key?: typeof GRANT; typ?: string; aud?: string; iss?: string; exp?: number; iat?: number; alg?: string } = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const b = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const head = b({ alg: o.alg ?? "EdDSA", typ: o.typ ?? "stillfail-membership+jwt", kid: "grant-1" });
  const body = b({ st: station, ws: [...ws].sort(), iss: o.iss ?? "stillfail-cloud", aud: o.aud ?? ORIGIN, iat: o.iat ?? now, exp: o.exp ?? now + 7200 });
  return `${head}.${body}.${edSign(null, Buffer.from(`${head}.${body}`), (o.key ?? GRANT).privateKey).toString("base64url")}`;
}

/// A station's key (cloud/key.ts): its id the public half, what it signs (its records of a workspace's pool hosts).
function stationKey() {
  const k = generateKeyPairSync("ed25519");
  return { id: Buffer.from(k.publicKey.export({ format: "jwk" }).x!, "base64url").toString("hex"), sign: (m: string) => edSign(null, Buffer.from(m), k.privateKey).toString("hex") };
}
const KEYS = [stationKey(), stationKey(), stationKey(), stationKey()].sort((a, b) => (a.id < b.id ? -1 : 1));
const A = KEYS[0]!.id; // the pool station, of workspace "pool-ws"
const C = KEYS[1]!.id; // a customer station, of workspace "cust-ws", the lease's target
const D = KEYS[2]!.id; // another station of "cust-ws", not a target
const E = KEYS[3]!.id; // a station of a third workspace, "other-ws"
const signs = new Map(KEYS.map((k) => [k.id, k.sign]));
const POOL = "pool-ws";
const CUST = "cust-ws";
const OTHER = "other-ws";

const rosters: Record<string, string[]> = { [POOL]: [A], [CUST]: [C, D], [OTHER]: [E] };

/// A station's view of the cloud: its home workspace and its roster alone (a pool machine never joins a customer's).
function cloudFor(station: string): Cloud {
  const home = Object.entries(rosters).find(([, ids]) => ids.includes(station))![0];
  return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
    peersCurrent: true,
    lock: null,
    get state() {
      return { station, workspace: home, workspace_name: home, origin: ORIGIN, peers: rosters[home]!.map((id) => ({ id, name: id.slice(0, 4) })), revocations: [], joined: [], grant_keys: GRANT_KEYS } as any;
    },
    membershipToken: null,
    listen() {
      return () => {};
    },
  })) as Cloud;
}

type Station = { id: string; data: string; config: ConfigFile; sharing: Sharing; lent: string[]; asked: { to: string; workspace: string | null; request: any }[] };
const all = new Map<string, Station>();
const made: Sharing[] = [];
after(() => Promise.all(made.map((s) => s.close())));
// (each test's stations closed before the next begins: one left running would answer, ask or retry as a station of
// the next by its id, through `all`, whenever its own work comes due)
beforeEach(() => Promise.all(made.splice(0).map((s) => s.close())));

const homeOf = (id: string) => Object.entries(rosters).find(([, ids]) => ids.includes(id))![0];

/// The station transport as mesh/peer.ts has it: a station of the same workspace answered as such (`handle`); one of
/// another only where the asker reaches it (`Outside.reaches`), and there only what crosses (`handleOutside`). An
/// answer's refusal comes back as `Refused`.
async function transport(from: string, to: string, workspace: string | null, request: any): Promise<any> {
  const there = all.get(to);
  if (!there) throw new Error("peer unavailable");
  const ws = workspace ?? homeOf(from);
  const fromIn = rosters[ws]?.includes(from) === true;
  const toIn = rosters[ws]?.includes(to) === true;
  if (!toIn) throw new Error("station is outside this workspace");
  try {
    if (fromIn) return await there.sharing.handle(from, structuredClone(request), ws);
    if (!all.get(from)!.sharing.reachesOutside(to, ws)) throw new Error("that station is of another workspace that shares no chat with this one");
    if (!OUTSIDE_SHARE_METHODS.has(String(request?.method))) throw new Refused("xshare: not a chat request");
    const crossed: (typeof wire)[number] = { from, to, request: structuredClone(request) };
    wire.push(crossed);
    onCrossed(crossed.request);
    try {
      crossed.answer = structuredClone(await there.sharing.handleOutside(from, structuredClone(request), ws));
      await beforeAnswer(crossed);
    } catch (e) {
      crossed.refused = (e as Error).message;
      throw e;
    }
    return crossed.answer;
  } catch (e) {
    if (e instanceof Refused) throw e;
    if ((e as Error).message === "that station is of another workspace that shares no chat with this one" || (e as Error).message === "station is outside this workspace") throw e;
    throw new Refused((e as Error).message);
  }
}

/// What a test does as an answer across workspaces is on its way back (a lease taken back meanwhile).
let beforeAnswer: (crossed: { from: string; to: string; request: any; answer?: any }) => Promise<void> = async () => {};
/// What crossed between workspaces (each request and its answer or refusal), whatever its direction.
const wire: { from: string; to: string; request: any; answer?: any; refused?: string }[] = [];
/// Told of each request as it crosses between workspaces, before it is answered.
let onCrossed: (request: any) => void = () => {};

function station(id: string, profiles: any[] = [], health?: (id: string) => { check: any; quota: any }, extra: Partial<SharingDeps> = {}): Station {
  const data = mkdtempSync(join(tmpdir(), "share-pool-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  mkdirSync(join(data, "agent", "skills"), { recursive: true });
  const lent: string[] = [];
  const asked: Station["asked"] = [];
  const sharing = new Sharing({
    data, config, cloud: cloudFor(id),
    ask: async (to, workspace, request) => {
      asked.push({ to, workspace, request: structuredClone(request) });
      return transport(id, to, workspace, request);
    },
    agentHome: () => join(data, "agent"),
    env: {},
    claudeToken: async (p) => (lent.push(p.id), { token: `token-of-${p.id}`, expiresAt: Date.now() + 2 * 3600_000 }),
    codexRenewRunning: async () => false,
    status: async (pid) => ({ check: { state: "ok", detail: `checked ${pid}`, models: null, checkedAt: 1 }, quota: null }),
    changed: () => {},
    sign: signs.get(id) ?? ((m: string) => (signs.set(id, stationKey().sign), signs.get(id)!(m))),
    ...(health ? { poolHealth: health } : {}),
    ...extra,
  });
  made.push(sharing);
  const s = { id, data, config, sharing, lent, asked };
  all.set(id, s);
  return s;
}

const settle = async (...stations: Station[]) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all(stations.map((s) => s.sharing.reconcile()));
  }
  await Promise.all(stations.map((s) => s.sharing.stateWritten()));
  await Promise.all(stations.map((s) => s.sharing.poolWritten()));
};

const SUB = { id: "claude-sub-1", name: "Claude Pro #1", runtime: "claude", access: { kind: "subscription" }, home: "homes/claude-sub-1", env: { SECRET_HOST_VAR: "host-only" } };
const KEY = { id: "deepseek", name: "DeepSeek", access: { kind: "api-provider", provider: "deepseek", key: "sk-made-up-key" }, home: "homes/deepseek", env: {} };
const SERVICE = { id: "colab-1", name: "Colab", access: { kind: "service", service: "colab" }, home: "homes/colab-1", env: {} };
const CODEX = { id: "codex-sub", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/codex-sub", env: {} };

const borrowedCopy = (s: Station) => s.config.raw().profiles.find((p: any) => p.share?.borrowed === true);

test("pool state takes only the home name and plan from the current snapshots, within UTF-16 limits", async () => {
  all.clear();
  const home = "组" + "🌊".repeat(99);
  const tier = "P" + "🌊".repeat(31);
  const state = { ...cloudFor(A).state!, workspace_name: home + "🌊", name: "station" };
  const cloud = Object.create(cloudFor(A), { state: { value: state } });
  const health = { check: { plan: " Pro " }, quota: { plan: tier + "🌊", extra: "private" } };
  const pool = station(A, [SUB], () => health, { cloud });
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [] }));
  assert.equal(put.workspace, POOL);
  assert.equal(put.workspace_name, home);
  assert.equal(put.accounts[0].plan, tier);
  assert.equal(put.accounts[0].quota_summary, null);
  assert.ok(!JSON.stringify(put).includes("private"));

  health.quota.plan = "　";
  state.workspace_name = " ";
  const fallback = await pool.sharing.poolState();
  assert.equal(fallback.accounts[0].plan, "Pro");
  assert.equal(fallback.workspace, POOL);
  assert.ok(!("workspace_name" in fallback));

  health.check.plan = "";
  state.workspace_name = "Old name";
  state.removed_at = 1;
  const removed = await pool.sharing.poolState();
  assert.equal(removed.workspace, null);
  assert.ok(!("workspace_name" in removed));
  assert.ok(!("plan" in removed.accounts[0]));
});

test("an account pool lends a subscription across workspaces one way, and takes it back at once", async () => {
  all.clear();
  const pool = station(A, [SUB, KEY, SERVICE], (pid) => (pid === SUB.id
    ? { check: { state: "ok", detail: "", models: null, checkedAt: 1 }, quota: { state: "ok", windows: [{ label: "5h", usedPercent: 42.4, resetsAt: Date.UTC(2026, 11, 10, 5) }], detail: null, checkedAt: 1 } }
    : { check: null, quota: null }));
  const cust = station(C);
  const other = station(D);
  const third = station(E);

  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({
    revision: 7, role: "pool",
    leases: [
      { lease_id: "pl_1", profile_id: SUB.id, share_id: null, targets: [{ workspace: CUST, station: C }] },
      { lease_id: "pl_2", profile_id: KEY.id, targets: [{ workspace: CUST, station: C }] },
    ],
  }));
  const share = put.accounts.find((a: any) => a.profile_id === SUB.id).share_id;
  assert.match(share, /^sh-[0-9a-f]{20}$/, "a share id is minted for a lease that names none");
  assert.equal(put.revision, 7);
  assert.equal(put.station, A);
  assert.equal(put.workspace, POOL);
  const keyAccount = put.accounts.find((a: any) => a.profile_id === KEY.id);
  assert.equal(keyAccount.lendable, false, "a key is never lent across workspaces");
  assert.equal(keyAccount.runtime, "deepseek", "a profile with no runtime is said by its provider, never null");
  assert.equal(keyAccount.access_kind, "api-provider");
  const serviceAccount = put.accounts.find((a: any) => a.profile_id === SERVICE.id);
  assert.deepEqual([serviceAccount.runtime, serviceAccount.access_kind, serviceAccount.lendable, serviceAccount.share_id], ["service", "service", false, null], "a service account: a string, never lent");
  assert.match(keyAccount.refusal, /only a subscription/);
  assert.deepEqual(keyAccount.active_targets, []);
  await settle(pool, cust, other, third);

  // ── the consumer has a read-only copy, its host the pool's station, serving its own workspace alone ──
  const copy = borrowedCopy(cust);
  assert.ok(copy, "the target has a copy");
  assert.deepEqual(copy.share, { id: share, borrowed: true, host: A, origin: "pool", hostWorkspace: POOL, poolName: "AFK Pool", workspaces: [CUST] });
  assert.deepEqual(copy.env, {}, "nothing of the host's environment goes out");
  assert.equal(copy.access.key, undefined);
  assert.equal(allowedIn(copy, CUST, CUST), true);
  assert.equal(allowedIn(copy, OTHER, CUST), false);
  assert.equal(cust.config.raw().profiles.length, 1, "the key's lease lent nothing");
  assert.equal(borrowedCopy(other), undefined, "a station of the workspace that is not a target has nothing");
  assert.deepEqual(cust.sharing.profileView(copy, CUST), { id: share, role: "user", host: A, allow: null, reachable: true, pausable: true, origin: "pool", hostWorkspace: POOL, poolName: "AFK Pool" });

  // Every ask names the consumer's workspace (`as`); every notice the pool's (`from`, `pool`).
  assert.ok(cust.asked.filter((a) => a.to === A).every((a) => a.workspace === POOL && a.request.as === CUST), "asked in the pool's workspace, as the customer's");
  const notices = pool.asked.filter((a) => a.to === C);
  assert.ok(notices.length > 0 && notices.every((a) => a.workspace === CUST && a.request.from === POOL && a.request.pool === true));

  // ── a short-lived token is lent ──
  assert.equal((await cust.sharing.lendClaude(copy)).token, "token-of-claude-sub-1");
  const state = await pool.sharing.poolState();
  assert.deepEqual(state.accounts.find((a: any) => a.profile_id === SUB.id), {
    profile_id: SUB.id, share_id: share, runtime: "claude", access_kind: "subscription", label: "Claude Pro #1", email: null, enabled: true, lendable: true, refusal: null,
    health: "ok", check_text: null, quota_summary: { used_pct: 42, reset_at: "2026-12-10T05:00:00.000Z" }, active_targets: [{ workspace: CUST, station: C, told_version: 1 }],
    named_told: namedTold([{ workspace: CUST, station: C, told_version: 1 }]),
  });
  assert.deepEqual((await cust.sharing.poolState()).borrowed_leases, [{ share_id: share, host: A, host_workspace: POOL, runtime: "claude", reachable: true }]);
  assert.deepEqual((await cust.sharing.poolState()).accounts, [], "a consumer says none of its own accounts");

  // ── what is refused across workspaces ──
  const lend = (as: unknown) => ({ method: "share.lend", id: share, ...(as === undefined ? {} : { as }) });
  await assert.rejects(pool.sharing.handleOutside(D, lend(CUST), POOL), /not for this station/, "a station of the workspace that is no target");
  await assert.rejects(pool.sharing.handleOutside(C, lend(OTHER), POOL), /not for this station/, "a forged `as`");
  await assert.rejects(pool.sharing.handleOutside(C, lend(undefined), POOL), /says the workspace it is for/, "no `as`");
  await assert.rejects(pool.sharing.handleOutside(E, lend(OTHER), POOL), /not for this station/, "a station of a third workspace");
  for (const method of ["share.take", "share.borrow", "share.put", "share.autoChats"]) {
    await assert.rejects(pool.sharing.handleOutside(C, { method, id: share, as: CUST }, POOL), /not answered across workspaces/, method);
  }
  const keyShare = put.accounts.find((a: any) => a.profile_id === KEY.id).share_id;
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.get", id: keyShare, as: CUST }, POOL), /not for this station/, "a key's share is never handed out");
  // A notice from a pool this station does not keep, or naming another pool's workspace, is refused. (A machine's own
  // trusted hosts are its own: the customer's other station keeps none of them.)
  assert.deepEqual(other.sharing.poolHosts(CUST), []);
  await assert.rejects(other.sharing.handleOutside(A, { method: "share.changed", id: share, kind: "profile", version: 9, from: POOL, pool: true }, CUST), /takes no account pool's word/);
  await assert.rejects(third.sharing.handleOutside(A, { method: "share.changed", id: share, kind: "profile", version: 9, from: POOL, pool: true }, OTHER), /takes no account pool's word/);
  await assert.rejects(cust.sharing.handleOutside(A, { method: "share.changed", id: share, kind: "profile", version: 9, from: OTHER, pool: true }, CUST), /takes no account pool's word/);
  await assert.rejects(cust.sharing.handleOutside(A, { method: "share.changed", id: share, kind: "profile", version: 9, from: POOL }, CUST), /says the pool it is of/);
  await assert.rejects(cust.sharing.handleOutside(A, { method: "share.changed", id: "sh-0123456789abcdef0123", kind: "skill", version: 1, from: POOL, pool: true }, CUST), /profiles alone/);
  await assert.rejects(cust.sharing.handleOutside(E, { method: "share.changed", id: share, gone: true, from: POOL, pool: true }, CUST), /takes no account pool's word/, "another station cannot take the copy away");
  assert.ok(borrowedCopy(cust));

  // ── revoked: told gone, the copy and its lent token taken away, every later ask refused ──
  const revoked = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 8, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [] }] }));
  assert.deepEqual(revoked.accounts.find((a: any) => a.profile_id === SUB.id).active_targets, []);
  await assert.rejects(pool.sharing.handleOutside(C, lend(CUST), POOL), /not for this station/, "refused from the moment it is taken off");
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.get", id: share, as: CUST }, POOL), /not for this station/);
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined, "the copy is gone");
  assert.ok(pool.asked.some((a) => a.to === C && a.request.method === "share.changed" && a.request.gone === true && a.request.from === POOL && a.request.pool === true));
  assert.deepEqual((await cust.sharing.poolState()).borrowed_leases, []);
  await assert.rejects(cust.sharing.lendClaude(copy), "nothing lent before is used");
  // A config of an older revision changes nothing.
  const stale = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }] }] }));
  assert.equal(stale.revision, 8);
  await assert.rejects(pool.sharing.handleOutside(C, lend(CUST), POOL), /not for this station/);
});

test("a gone owed to a target that is away is told once it is back; a pool host no longer trusted drops its copy at once", async () => {
  all.clear();
  const pool = station(A, [CODEX]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: CODEX.id, share_id: "sh-made0up0share0id1", targets: [{ workspace: CUST, station: C }] }] }));
  assert.equal(put.accounts[0].share_id, "sh-made0up0share0id1", "the console's share id is kept");
  await settle(pool, cust);
  assert.ok(borrowedCopy(cust));

  // Away while taken back: owed, then told as it is back.
  all.delete(C);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool);
  assert.equal(pool.sharing.reachesOutside(C, CUST), true, "still reached, to be told it is gone");
  all.set(C, cust);
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined);
  assert.equal(pool.sharing.reachesOutside(C, CUST), false, "nothing owed, nothing reached");

  // Lent again, then the consumer's machine no longer trusts the pool: dropped with its lent Codex login, no word needed.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "pool", leases: [{ profile_id: CODEX.id, share_id: "sh-made0up0share0id1", targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const copy = borrowedCopy(cust);
  assert.ok(copy);
  const auth = join(cust.data, copy.home, "auth.json");
  mkdirSync(join(cust.data, copy.home), { recursive: true });
  writeFileSync(auth, JSON.stringify({ tokens: { access_token: "lent-made-up" } }));
  all.delete(A); // (no word from the pool is needed)
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [] }));
  assert.equal(borrowedCopy(cust), undefined, "dropped at once");
  assert.equal(existsSync(auth), false, "the lent Codex login is purged");
  assert.equal(cust.sharing.reachesOutside(A, POOL), false);
  all.set(A, pool);
});

test("a workspace's managers keep the pools it takes leases from; those the machine's agent keeps are its own", async () => {
  all.clear();
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  assert.deepEqual(cust.sharing.poolHosts(CUST), [{ station: A, workspace: POOL, name: "AFK Pool", source: "local", consumerWorkspace: CUST }]);
  await assert.rejects(cust.sharing.deletePoolHost(CUST, A), PoolHostManaged);
  await assert.rejects(cust.sharing.putPoolHost(CUST, { station: A, workspace: POOL, name: "mine" }), PoolHostManaged);
  await assert.rejects(cust.sharing.putPoolHost(CUST, { station: "x", workspace: POOL }), PoolConfigError);
  await assert.rejects(cust.sharing.putPoolHost(CUST, { station: E, workspace: CUST }), /another workspace/);
  const hosts = await cust.sharing.putPoolHost(CUST, { station: E, workspace: OTHER, name: "Team pool" });
  assert.deepEqual(hosts.map((h) => [h.station, h.source]), [[A, "local"], [E, "member"]]);
  assert.equal(cust.sharing.reachesOutside(E, OTHER), true);
  // The machine's agent puts its config again: a member's host stays.
  const state = await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [] }));
  assert.deepEqual(state.trusted_hosts, [], "the state says the agent's own alone");
  assert.deepEqual(cust.sharing.poolHosts(CUST).map((h) => h.source), ["member"]);
  assert.deepEqual(cust.sharing.poolHosts(OTHER), [], "another workspace of the station's sees none of them");
  assert.deepEqual(await cust.sharing.deletePoolHost(CUST, E), []);
  assert.equal(cust.sharing.reachesOutside(E, OTHER), false);
});

test("the pool hosts' routes are a workspace manager's", async () => {
  all.clear();
  const cust = station(C);
  const r = accountRoutes({ accounts: {} as any, sharing: cust.sharing, overview: () => ({}) });
  const call = async (method: string, path: string, role: string, body?: unknown) => {
    const route = r.find((x) => x.method === method && x.pattern.test(path))!;
    const args = path.match(route.pattern)!.slice(1);
    const answer: any = await route.handle({ method, path, viewer: { sub: "u1", email: "lin@example.com", name: "Lin", role, workspace: CUST, device: "d1" }, lang: "en", headers: {}, body: Buffer.from(body === undefined ? "" : JSON.stringify(body)), query: [] } as any, args);
    return { status: answer.status, body: JSON.parse(String(answer.body)) };
  };
  assert.equal((await call("GET", "/pool/hosts", "member")).status, 403);
  assert.equal((await call("PUT", "/pool/hosts", "member", { station: E, workspace: OTHER })).status, 403);
  const added = await call("PUT", "/pool/hosts", "admin", { station: E, workspace: OTHER, name: "Team pool" });
  assert.equal(added.status, 200);
  assert.deepEqual(added.body.hosts, [{ station: E, workspace: OTHER, name: "Team pool", source: "member", consumerWorkspace: CUST }]);
  assert.equal((await call("PUT", "/pool/hosts", "owner", { station: "nope", workspace: OTHER })).status, 400);
  assert.equal((await call("GET", "/pool/hosts", "owner")).body.hosts.length, 1);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  assert.equal((await call("DELETE", `/pool/hosts/${A}`, "owner")).status, 409, "the machine's own is not deleted here");
  assert.deepEqual((await call("DELETE", `/pool/hosts/${E}`, "owner")).body.hosts.map((h: any) => h.source), ["local"]);
});

test("a pool config is taken only of its shape: no field it does not name, leases for a pool, hosts for a consumer", () => {
  const ok = parsePoolConfig({
    revision: 3, role: "pool",
    leases: [
      { lease_id: "pl_a", profile_id: "claude-sub-1", targets: [{ workspace: CUST, station: C }] },
      { lease_id: "pl_b", profile_id: "claude-sub-1", share_id: "sh-abc1234567", targets: [{ workspace: CUST, station: C }, { workspace: CUST, station: D }] },
    ],
  });
  assert.deepEqual(ok.leases, [{ lease_id: "pl_a", profile_id: "claude-sub-1", share_id: "sh-abc1234567", targets: [{ workspace: CUST, station: C }, { workspace: CUST, station: D }] }], "a profile's leases are one, targets deduplicated");
  const bad: [unknown, RegExp][] = [
    [null, /JSON object/],
    [{ revision: -1, role: "pool" }, /revision/],
    [{ revision: 1.5, role: "pool" }, /revision/],
    [{ revision: 1, role: "boss" }, /role/],
    [{ revision: 1, role: "pool", token: "x" }, /unknown field token/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [], refresh_token: "x" }] }, /unknown field refresh_token/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: CUST, station: C, key: "x" }] }] }, /unknown field key/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", share_id: "nope", targets: [] }] }, /share_id/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: CUST, station: "C" }] }] }, /64-hex/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", share_id: "sh-abc1234567", targets: [] }, { profile_id: "q", share_id: "sh-abc1234567", targets: [] }] }, /two profiles/],
    [{ revision: 1, role: "consumer", leases: [{ profile_id: "p", targets: [] }] }, /only for a pool/],
    [{ revision: 1, role: "pool", trusted_hosts: [{ station: A, workspace: POOL }] }, /only for a consumer/],
    [{ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, password: "x" }] }, /unknown field password/],
  ];
  for (const [body, why] of bad) assert.throws(() => parsePoolConfig(body), (e: Error) => e instanceof PoolConfigError && why.test(e.message), JSON.stringify(body));
  assert.equal(poolHealth({ state: "login" }, null), "needs_signin");
  assert.equal(poolHealth({ state: "ok" }, { state: "blocked", windows: [] }), "restricted");
  assert.equal(poolHealth({ state: "ok" }, { state: "ok", windows: [{ usedPercent: 100 }] }), "quota_exhausted");
  assert.equal(poolHealth({ state: "failed" }, null), "error");
  assert.equal(poolHealth(null, null), "unknown");
  assert.equal(quotaSummary(null), null);
});

/// A request on a Unix socket of the status's server, its answer parsed.
function onSocket(path: string, method: string, url: string, body?: string): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: path, method, path: url, headers: body === undefined ? {} : { "content-type": "application/json" } }, (res) => {
      let text = "";
      res.on("data", (b) => (text += b));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, json: text.startsWith("{") ? JSON.parse(text) : text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("the local status socket serves the pool's state and takes its config, the status as before", async () => {
  all.clear();
  const cloud = Object.create(cloudFor(A), { state: { value: { ...cloudFor(A).state, workspace_name: "Example Team" } } });
  const pool = station(A, [SUB], () => ({ check: null, quota: { plan: "Pro" } }), { cloud });
  const time = testClock();
  const fibers = new Fibers("pool-status", time.clock);
  const dir = mkdtempSync(join(tmpdir(), "pool-sock-"));
  const path = join(dir, "status.sock");
  const status = () => statusOf({ version: "0.1.9", cloud: { origin: "https://cloud.example", workspace: POOL, station: A }, reached: true, running: [], processes: new Map(), waiting: [] });
  let side: { state(): Promise<unknown>; put(c: any): Promise<unknown> } | null = null;
  const s = statusServer(status, () => () => {}, fibers, () => side);
  await new Promise<void>((resolve) => s.server.listen(path, resolve));
  try {
    assert.equal(routeOf("PUT", "/v1/pool/config"), "poolConfig");
    assert.equal(routeOf("GET", "/v1/pool/state"), "poolState");
    assert.equal(routeOf("POST", "/v1/pool/config"), null);
    assert.equal((await onSocket(path, "GET", "/v1/pool/state")).status, 503, "while the station starts");
    side = { state: () => pool.sharing.poolState(), put: (c) => pool.sharing.putPoolConfig(c) };
    const none = await onSocket(path, "GET", "/v1/pool/state");
    assert.equal(none.status, 200);
    assert.deepEqual({ ...none.json, accounts: undefined }, { supported: true, consumer_supported: true, workspace_targets_supported: true, revision: 0, role: "none", station: A, workspace: POOL, workspace_name: "Example Team", origin: "https://cloud.example", accounts: undefined, trusted_hosts: [], borrowed_leases: [], error: null, login: null });
    assert.equal((await onSocket(path, "PUT", "/v1/pool/config", "{not json")).status, 400);
    const leaky = await onSocket(path, "PUT", "/v1/pool/config", JSON.stringify({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [], access_token: "x" }] }));
    assert.equal(leaky.status, 400);
    assert.match(leaky.json.error, /unknown field access_token/);
    const body = JSON.stringify({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: null, targets: [{ workspace: CUST, station: C }] }] });
    const first = await onSocket(path, "PUT", "/v1/pool/config", body);
    assert.equal(first.status, 200);
    assert.equal(first.json.accounts[0].plan, "Pro");
    assert.deepEqual(first.json.accounts[0].active_targets, [{ workspace: CUST, station: C, told_version: null }], "not told yet: null");
    const again = await onSocket(path, "PUT", "/v1/pool/config", body);
    assert.deepEqual(again.json, first.json, "idempotent");
    assert.equal(first.json.accounts[0].share_id, again.json.accounts[0].share_id, "the share id minted is kept");
    assert.doesNotMatch(JSON.stringify(again.json), /token|refresh|sk-/);
    const st = await onSocket(path, "GET", "/v1/status");
    assert.equal(st.status, 200);
    assert.equal(st.json.station, A);
    assert.equal((await onSocket(path, "GET", "/healthz")).status, 200);
  } finally {
    s.close();
    await fibers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("across workspaces the pool's share.* go to the shares, the rest to chats shared, each reached by its own word", async () => {
  const heard: string[] = [];
  let pool: { reachesOutside(t: string, w: string): boolean; handleOutside(p: string, r: any, w?: string): Promise<any> } | null = null;
  const outside = composeOutside({
    xshare: { reaches: (t) => t === "x", outside: async (_p, r: any) => (heard.push(`xshare:${r.method}`), {}) },
    pool: () => pool,
  });
  await outside.handle(C, { method: "session.read" }, CUST);
  await outside.handle(C, { method: "share.take" }, CUST);
  await assert.rejects(outside.handle(C, { method: "share.lend", as: CUST }, POOL), /starting/);
  pool = { reachesOutside: (t) => t === "p", handleOutside: async (_p, r) => (heard.push(`pool:${r.method}`), {}) };
  for (const m of ["share.changed", "share.slots", "share.copilotInvalidate", "share.version", "share.get", "share.lend", "share.status", "share.slotClaim", "share.slotRelease", "share.slotRenew", "share.copilotLease", "share.quotaReset"]) await outside.handle(C, { method: m }, CUST);
  for (const m of ["share.borrow", "share.put", "share.autoChats", "xshare.list"]) await outside.handle(C, { method: m }, CUST);
  assert.deepEqual(heard.filter((h) => h.startsWith("pool:")).length, 12);
  assert.deepEqual(heard.filter((h) => h.startsWith("xshare:")), ["xshare:session.read", "xshare:share.take", "xshare:share.borrow", "xshare:share.put", "xshare:share.autoChats", "xshare:xshare.list"], "never the pool's");
  assert.equal(outside.reaches("x", OTHER), true);
  assert.equal(outside.reaches("p", OTHER), true);
  assert.equal(outside.reaches("q", OTHER), false);
});

/// A made-up JWT whose `exp` is `at` (ms).
const jwt = (at: number, sub = "made-up") => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(at / 1000), sub })).toString("base64url")}.c2ln`;
const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
// Made-up long-lived secrets kept on the pool machine: none of them may ever leave it.
const SECRETS = ["rt-claude-made-up", "rt-codex-made-up", "1//rt-agy-made-up", "gho_made_up_github_login", "sk-made-up-key", "agy-id-token-made-up", "agy-new-field-made-up"];
const AGY = { id: "agy-sub", name: "Antigravity", runtime: "agy", access: { kind: "subscription" }, home: "homes/agy-sub", env: {} };
const COPILOT = { id: "copilot-sub", name: "Copilot", runtime: "copilot", access: { kind: "subscription" }, home: "homes/copilot-sub", env: { COPILOT_GITHUB_TOKEN: "gho_made_up_github_login" } };

test("only short-lived execution tokens leave a pool station: never a refresh token, a GitHub login or a key", async () => {
  all.clear();
  wire.length = 0;
  const pool = station(A, [SUB, CODEX, AGY, COPILOT, KEY], undefined, {
    copilotExchange: async () => Response.json({ token: "copilot-exec-made-up", expires_at: Math.floor(Date.now() / 1000) + 1200, endpoints: { api: "https://api.githubcopilot.com" } }),
  });
  const cust = station(C);
  const home = (p: { home: string }) => join(pool.data, p.home);
  write(join(home(SUB), ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "token-of-claude-sub-1", refreshToken: "rt-claude-made-up", expiresAt: Date.now() + 8 * 3600_000 } }));
  write(join(home(CODEX), "auth.json"), JSON.stringify({ tokens: { id_token: jwt(Date.now() + 10 * 86_400_000, "lin@example.com"), access_token: jwt(Date.now() + 10 * 86_400_000), refresh_token: "rt-codex-made-up", account_id: "acct-made-up" }, last_refresh: "2026-12-01T00:00:00Z" }));
  write(agyToken(home(AGY)), JSON.stringify({ token: { access_token: "ya29.agy-exec-made-up", token_type: "Bearer", refresh_token: "1//rt-agy-made-up", id_token: "agy-id-token-made-up", expiry: new Date(Date.now() + 55 * 60_000).toISOString() }, auth_method: "consumer", id_token_email: "alice@example.com", future_credential: "agy-new-field-made-up" }));

  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({
    revision: 1, role: "pool",
    leases: [SUB, CODEX, AGY, COPILOT, KEY].map((p, i) => ({ lease_id: `pl_${i}`, profile_id: p.id, share_id: null, targets: [{ workspace: CUST, station: C }] })),
  }));
  await settle(pool, cust);
  const copyOf = (p: { id: string }) => {
    const share = put.accounts.find((a: any) => a.profile_id === p.id).share_id;
    return cust.config.raw().profiles.find((x: any) => x.share?.id === share);
  };
  assert.equal(copyOf(KEY), undefined, "a key is never lent");

  // What a consumer gets is a short-lived token to run with, and the rest of the sign-in stays on the pool machine.
  assert.equal((await cust.sharing.lendClaude(copyOf(SUB))).token, "token-of-claude-sub-1");
  await cust.sharing.lendCodex(copyOf(CODEX));
  const codexLent = JSON.parse(readFileSync(join(cust.data, copyOf(CODEX).home, "auth.json"), "utf8"));
  assert.equal(typeof codexLent.tokens.access_token, "string");
  assert.equal(codexLent.tokens.refresh_token, "lent-by-another-station", "Codex's file is given a stand-in, never the pool's refresh token");
  await cust.sharing.lendAgy(copyOf(AGY));
  const agyLent = JSON.parse(readFileSync(agyToken(join(cust.data, copyOf(AGY).home)), "utf8"));
  assert.equal(agyLent.token.access_token, "ya29.agy-exec-made-up");
  assert.equal(agyLent.token.refresh_token, undefined, "no Antigravity CLI refresh token is written where it is lent");
  assert.equal((await cust.sharing.lendCopilot(copyOf(COPILOT))).token, "copilot-exec-made-up", "a Copilot execution token, never the GitHub login");

  // Every request and answer that crossed (`share.get`, `share.lend`, `share.copilotLease`, `share.changed`, …), the
  // pool's state on both sides and the consumer's own files say none of the pool's long-lived secrets.
  const methods = new Set(wire.map((w) => w.request.method));
  for (const m of ["share.get", "share.lend", "share.copilotLease", "share.changed"]) assert.ok(methods.has(m), `${m} crossed`);
  const lends = wire.filter((w) => w.request.method === "share.lend" && w.answer !== undefined).map((w) => w.answer);
  assert.deepEqual(lends.map((l) => l.runtime).sort(), ["agy", "claude", "codex"]);
  for (const l of lends) assert.equal(typeof l.expiresAt, "number", "every lent token runs out");
  // (an Antigravity CLI sign-in goes out made of what is named alone: a field its CLI adds later stays on the pool)
  const agyFile = readFileSync(agyToken(join(cust.data, copyOf(AGY).home)), "utf8");
  for (const secret of SECRETS) assert.ok(!agyFile.includes(secret), `${secret} not in the lent Antigravity CLI sign-in`);
  const said = [JSON.stringify(wire), JSON.stringify(await pool.sharing.poolState()), JSON.stringify(await cust.sharing.poolState()), readFileSync(join(cust.data, "config.json"), "utf8")];
  for (const text of said) {
    for (const secret of SECRETS) assert.ok(!text.includes(secret), `${secret} never leaves the pool machine`);
    assert.doesNotMatch(text, /refresh_?token/i, "no refresh token by any name");
    assert.doesNotMatch(text, /"key"\s*:/, "no key");
  }
  const states = JSON.stringify(await pool.sharing.poolState());
  assert.doesNotMatch(states, /access_?token|copilot-exec|token-of-/i, "the pool's state says no execution token either");
});

test("a pool machine keeps its own subscriptions signed in while none is lent, through each login's one renewal", async () => {
  all.clear();
  let release: () => void = () => {};
  let gate: Promise<void> = Promise.resolve();
  const renews: string[] = [];
  const claudeAsks: string[] = [];
  let going = 0;
  let mostAtOnce = 0;
  let renewStarted: () => void = () => {};
  const codexFile = (s: Station) => join(s.data, CODEX.home, "auth.json");
  const codexAuth = (lasts: number) => JSON.stringify({ tokens: { id_token: jwt(Date.now() + lasts), access_token: jwt(Date.now() + lasts), refresh_token: "rt-codex-made-up", account_id: "acct-made-up" } });
  const pool: Station = station(A, [SUB, CODEX, KEY, { ...CODEX, id: "codex-off", home: "homes/codex-off", enabled: false }], undefined, {
    // (the Codex running on it renews it: the one renewal there is, renewOnce)
    codexRenewRunning: async (id) => {
      renews.push(id);
      renewStarted();
      mostAtOnce = Math.max(mostAtOnce, ++going);
      await gate;
      going--;
      write(join(pool.data, id === CODEX.id ? CODEX.home : "homes/codex-off", "auth.json"), codexAuth(10 * 86_400_000));
      return true;
    },
    // (Claude's renewal is claudeOAuthToken's, under its lock, when the token is near its end)
    claudeToken: async (p) => (claudeAsks.push(p.id), { token: "token-of-claude-sub-1", expiresAt: Date.now() + 8 * 3600_000 }),
  });
  const cust = station(C);
  write(codexFile(pool), codexAuth(2 * 3600_000));
  write(join(pool.data, "homes/codex-off", "auth.json"), codexAuth(2 * 3600_000));

  // Not a pool: nothing looked at.
  await pool.sharing.keepPoolSignedIn();
  assert.deepEqual([renews, claudeAsks], [[], []]);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));

  // A pool with no lease at all: every subscription of its own is kept (paused too), renewed only near its end.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [] }));
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
  await pool.sharing.keepPoolSignedIn();
  assert.deepEqual(renews.sort(), ["codex-off", CODEX.id], "each Codex login near its end renewed once");
  assert.ok(claudeAsks.includes(SUB.id), "the Claude login is asked for, renewed there when near its end");
  assert.ok(!claudeAsks.includes(KEY.id) && !renews.includes(KEY.id), "a key is nothing to keep");
  renews.length = 0;
  await pool.sharing.keepPoolSignedIn();
  assert.deepEqual(renews, [], "a login far from its end is left as it is");

  // Lent and near its end: the keep and a consumer's lend go through the one renewal, never two at once.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: CODEX.id, share_id: null, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  await pool.sharing.keepPoolSignedIn();
  write(codexFile(pool), codexAuth(2 * 3600_000));
  renews.length = 0;
  gate = new Promise((r) => (release = r));
  const copy = borrowedCopy(cust);
  wire.length = 0;
  // (waited for as each happens, not for a count of turns: the lend reads its copy off the disk first)
  const renewing = new Promise<void>((r) => (renewStarted = r));
  const lending = new Promise<void>((r) => (onCrossed = (request) => request?.method === "share.lend" && r()));
  const both = Promise.all([pool.sharing.keepPoolSignedIn(), cust.sharing.lendCodex(copy)]);
  await given(Promise.all([renewing, lending]), "the keep renews while the consumer asks");
  onCrossed = () => {};
  // (the pool reads the copy's file before the lend reaches the renewal under way)
  await settleFiles();
  release();
  await both;
  assert.ok(renews.length >= 1 && renews.every((id) => id === CODEX.id));
  assert.equal(mostAtOnce, 1, "never two renewals of a login at once, whoever asked");

  // The consumer keeps nothing alive of a copy: only its pool does.
  const before = renews.length;
  await cust.sharing.keepPoolSignedIn();
  assert.equal(renews.length, before);
});

test("pool ids are taken as the console makes them, and its state says strings within what the console takes", async () => {
  const ulid = "01JF8ZQ2N3X4Y5Z6A7B8C9D0EF";
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const long = "w".repeat(256);
  for (const workspace of [ulid, uuid, "acme.corp:team_1", long]) {
    const ok = parsePoolConfig({ revision: 1, role: "pool", leases: [{ lease_id: `pl_${ulid}`, profile_id: `claude-sub.1@team+${uuid}`, targets: [{ workspace, station: C }] }] });
    assert.equal(ok.leases[0]!.targets[0]!.workspace, workspace);
    assert.equal(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace, consumer_workspace: uuid }] }).trusted_hosts[0]!.workspace, workspace);
  }
  const bad: [unknown, RegExp][] = [
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: `${long}w`, station: C }] }] }, /workspace id/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p", targets: [{ workspace: "a/b", station: C }] }] }, /workspace id/],
    [{ revision: 1, role: "pool", leases: [{ profile_id: "p".repeat(257), targets: [] }] }, /profile id/],
    [{ revision: 1, role: "pool", leases: [{ lease_id: "pl 1", profile_id: "p", targets: [] }] }, /lease_id/],
    [{ revision: 1, role: "pool", leases: Array.from({ length: 513 }, (_, i) => ({ profile_id: `p${i}`, targets: [] })) }, /at most 512/],
    [{ revision: 1, role: "consumer", trusted_hosts: Array.from({ length: 65 }, () => ({ station: A, workspace: POOL })) }, /at most 64/],
  ];
  for (const [body, why] of bad) assert.throws(() => parsePoolConfig(body), (e: Error) => e instanceof PoolConfigError && why.test(e.message), JSON.stringify(body).slice(0, 80));
  assert.equal(parsePoolConfig({ revision: 1, role: "pool", leases: Array.from({ length: 512 }, (_, i) => ({ profile_id: `p${i}`, targets: [] })) }).leases.length, 512);

  all.clear();
  const pool = station(A, [{ id: "bare", name: "n".repeat(300), home: "homes/bare" }, SUB]);
  const state = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  const bare = state.accounts.find((a: any) => a.profile_id === "bare");
  assert.deepEqual([bare.runtime, bare.access_kind, bare.label.length, bare.lendable], ["", "", 200, false], "never null, never past what the console takes");
  for (const a of state.accounts) {
    assert.equal(typeof a.runtime, "string");
    assert.equal(typeof a.access_kind, "string");
    for (const t of a.active_targets) assert.ok(t.told_version === null || Number.isSafeInteger(t.told_version));
  }
  assert.deepEqual(state.accounts.find((a: any) => a.profile_id === SUB.id).active_targets, [{ workspace: CUST, station: C, told_version: null }], "not told yet: null, never 0");
});

const root = typeof process.getuid === "function" && process.getuid() === 0;

test("a Claude token from claude setup-token is never lent to an account pool, nor any sign-in lasting longer than its provider's", async () => {
  all.clear();
  let lasts = 2 * 3600_000;
  const pool = station(A, [SUB], undefined, { claudeToken: async (p) => ({ token: `token-of-${p.id}`, expiresAt: Date.now() + lasts }) });
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  // A real sign-in: lent.
  mkdirSync(join(pool.data, SUB.home), { recursive: true });
  writeFileSync(join(pool.data, SUB.home, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "token-of-claude-sub-1", refreshToken: "rt-made-up", expiresAt: Date.now() + 8 * 3600_000, scopes: ["user:inference", "user:profile"] } }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  const share = put.accounts[0].share_id;
  await settle(pool, cust);
  assert.equal((await pool.sharing.handleOutside(C, { method: "share.lend", id: share, as: CUST }, POOL)).token, "token-of-claude-sub-1");
  // Lasting longer than Claude's own sign-in would (whatever let it through): refused as it goes out.
  lasts = 30 * 86_400_000;
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.lend", id: share, as: CUST }, POOL), /lasting longer than its provider's own/);
  lasts = 2 * 3600_000;
  // The same profile signed in by `claude setup-token` (as the station keeps one: a year long, no refresh token).
  await saveClaudeToken(join(pool.data, SUB.home), "sk-ant-oat01-made-up-setup-token-000000", Date.now());
  const state = await pool.sharing.poolState();
  assert.deepEqual([state.accounts[0].lendable, state.accounts[0].refusal], [false, "a Claude token from claude setup-token is good for a year and is not lent to an account pool"], "refused as it is taken in");
  assert.deepEqual(state.accounts[0].active_targets, []);
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.lend", id: share, as: CUST }, POOL), /not for this station/, "and as it would go out");
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined, "the target's copy is taken back");
});

test("a profile lent by a selector is not lent to an account pool", async () => {
  all.clear();
  const pool = station(A, [{ ...SUB, share: { id: "sh-selector000001", allow: null, selector: { labels: { team: "a" } } } }]);
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  assert.deepEqual([put.accounts[0].lendable, put.accounts[0].refusal], [false, "a profile lent by a selector is not lent to an account pool"]);
});

test("one consumer station of two workspaces borrows from one pool for each apart, and a lease taken back for one keeps the other", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB, { ...CODEX }]);
    write(join(pool.data, CODEX.home, "auth.json"), JSON.stringify({ tokens: { id_token: jwt(Date.now() + 5 * 86_400_000), access_token: jwt(Date.now() + 5 * 86_400_000), refresh_token: "rt-made-up", account_id: "acct" } }));
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [
      { profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] },
      { profile_id: CODEX.id, targets: [{ workspace: CUST2, station: C }] },
    ] }));
    const shareOf = (id: string) => put.accounts.find((a: any) => a.profile_id === id).share_id;
    await settle(pool, cust);
    const copyOf = (id: string) => cust.config.raw().profiles.find((p: any) => p.share?.id === shareOf(id));
    assert.deepEqual(copyOf(SUB.id).share.workspaces, [CUST, CUST2], "one copy, serving both");
    assert.deepEqual(copyOf(CODEX.id).share.workspaces, [CUST2]);
    // The Codex lease is the second workspace's alone: asked as that one, not as the first workspace a copy of the pool had.
    wire.length = 0;
    await cust.sharing.lendCodex(copyOf(CODEX.id));
    assert.ok(wire.some((w) => w.request.method === "share.lend" && w.request.as === CUST2 && w.answer !== undefined));
    // Taken back for the first workspace only: the copy stays, serving the second, and is lent there.
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [
      { profile_id: SUB.id, share_id: shareOf(SUB.id), targets: [{ workspace: CUST2, station: C }] },
      { profile_id: CODEX.id, share_id: shareOf(CODEX.id), targets: [{ workspace: CUST2, station: C }] },
    ] }));
    await settle(pool, cust);
    assert.deepEqual(copyOf(SUB.id)?.share.workspaces, [CUST2], "kept for the workspace it is still lent to");
    assert.equal((await cust.sharing.lendClaude(copyOf(SUB.id))).token, "token-of-claude-sub-1");
    await assert.rejects(pool.sharing.handleOutside(C, { method: "share.lend", id: shareOf(SUB.id), as: CUST }, POOL), /not for this station/);
    // No longer trusted for the second workspace: what it borrowed for it alone is taken away.
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
    assert.equal(copyOf(CODEX.id), undefined);
    assert.equal(copyOf(SUB.id), undefined);
  } finally {
    delete rosters[CUST2];
  }
});

test("local settings follow the same pool copy through refresh and clear on replacement, narrowing or revocation", async (t) => {
  all.clear();
  const second = "cust-two";
  rosters[second] = [C];
  const allowedModels = ["claude-sonnet-4", "claude-opus-4"];
  const pool = station(A, [{ ...SUB, modelPolicy: "allowlist", allowedModels, contextDefault: 400_000, maxConcurrentSessions: 3 }]);
  const profileHome = join(pool.data, SUB.home);
  const accountFile = join(profileHome, ".claude.json");
  mkdirSync(profileHome, { recursive: true });
  writeFileSync(accountFile, JSON.stringify({ oauthAccount: { emailAddress: "first@example.com" } }));
  const cust = station(C);
  const store = Store.open(":memory:", null);
  const accounts = new Accounts({
    data: cust.data, store, config: cust.config, machine: null, checkOnStart: false, quota: null,
    workspaces: () => [CUST, second],
    shared: {
      status: async () => ({ check: null, quota: null }),
      view: (profile, workspace) => cust.sharing.profileView(profile, workspace),
    },
  });
  t.after(async () => {
    delete rosters[second];
    await accounts.close();
    store.close();
    await Promise.all([pool, cust].map(async (s) => {
      await s.sharing.close();
      rmSync(s.data, { recursive: true, force: true });
    }));
  });

  await cust.sharing.putPoolConfig(parsePoolConfig({
    role: "consumer", revision: 1,
    trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: second }],
  }));
  const target = { workspace: CUST, station: C };
  const targets = [target, { workspace: second, station: C }];
  const share = "sh-00112233445566778899";
  const lease = { profile_id: SUB.id, share_id: share, targets };
  await pool.sharing.putPoolConfig(parsePoolConfig({ role: "pool", revision: 1, leases: [lease] }));
  await settle(pool, cust);
  const copy = borrowedCopy(cust);
  assert.ok(copy);
  assert.deepEqual(copy.share.workspaces, [CUST, second]);
  assert.equal(copy.share.email, "first@example.com");
  assert.deepEqual(copy.allowedModels, allowedModels);
  const owner = { sub: "owner", email: "owner@example.com", name: "", role: "owner", workspace: CUST, device: "owner-device", home: true };
  store.setProfileCheck(copy.id, { state: "ok", detail: "ok", models: allowedModels, checkedAt: 1000 });
  await accounts.putProfile(copy.id, {
    expectedPolicy: "allowlist", disableModels: ["claude-sonnet-4"],
    maxConcurrentSessions: 2, contextDefault: 200_000,
  }, owner, "en");
  const exported = portable(borrowedCopy(cust));
  assert.equal(exported.share, undefined);
  assert.equal(exported.poolLocal, undefined);
  assert.deepEqual(exported.allowedModels, allowedModels);

  const profile = accounts.profiles().find((p) => p.id === copy.id)!;
  assert.deepEqual(profile.allowedModels, ["claude-opus-4"]);
  assert.deepEqual(profile.upstreamAllowedModels, allowedModels);
  assert.equal((await cust.sharing.claimBorrowedSlot(profile, "sess-1", false, CUST)).ok, true);
  assert.equal((await cust.sharing.lendClaude(profile)).token, "token-of-claude-sub-1");
  cust.sharing.releaseBorrowedSlot("sess-1");

  await pool.config.updateDurable((raw) => { raw.profiles[0].contextDefault = 300_000; });
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust).contextDefault, 300_000);
  assert.deepEqual(borrowedCopy(cust).share.poolLocal, {
    disabledModels: ["claude-sonnet-4"], maxConcurrentSessions: 2, contextDefault: 200_000,
  });

  writeFileSync(accountFile, JSON.stringify({ oauthAccount: { emailAddress: "second@example.com" } }));
  await pool.config.updateDurable((raw) => { raw.profiles[0].name = "Updated account"; });
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust).share.email, "second@example.com");
  assert.equal(borrowedCopy(cust).share.poolLocal, undefined);
  await accounts.putProfile(copy.id, { maxConcurrentSessions: 2 }, owner, "en");

  await pool.sharing.putPoolConfig(parsePoolConfig({ role: "pool", revision: 2, leases: [{ ...lease, targets: [target] }] }));
  await settle(pool, cust);
  assert.deepEqual(borrowedCopy(cust).share.workspaces, [CUST]);
  assert.equal(borrowedCopy(cust).share.poolLocal, undefined);
  await accounts.putProfile(copy.id, { maxConcurrentSessions: 1 }, owner, "en");
  assert.equal(borrowedCopy(cust).share.poolLocal.maxConcurrentSessions, 1);

  await pool.sharing.putPoolConfig(parsePoolConfig({ role: "pool", revision: 3, leases: [] }));
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined);
  await pool.sharing.putPoolConfig(parsePoolConfig({ role: "pool", revision: 4, leases: [{ ...lease, targets: [target] }] }));
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust)?.share.id, share);
  assert.equal(borrowedCopy(cust).share.poolLocal, undefined);
});

test("a pool's share never takes the place of a profile of the consumer's own going by the same share", async () => {
  all.clear();
  const S = "sh-0123456789abcdef0123";
  const pool = station(A, [SUB]);
  const cust = station(C, [{ id: "mine", name: "Mine", runtime: "claude", access: { kind: "subscription" }, home: "homes/mine", share: { id: S, allow: null }, env: {} }]);
  write(join(cust.data, "homes/mine", ".credentials.json"), "{\"claudeAiOauth\":{\"accessToken\":\"customer-own\"}}");
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: S, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const mine = cust.config.raw().profiles.find((p: any) => p.id === "mine");
  assert.deepEqual([mine.home, mine.share], ["homes/mine", { id: S, allow: null }], "untouched");
  assert.equal(cust.config.raw().profiles.length, 1, "no copy over it");
  assert.equal(readFileSync(join(cust.data, "homes/mine", ".credentials.json"), "utf8").includes("customer-own"), true);
  assert.deepEqual(put.accounts[0].active_targets, [{ workspace: CUST, station: C, told_version: null }]);
  assert.deepEqual((await pool.sharing.poolState()).accounts[0].active_targets[0].told_version, null, "never counted as lent");
  // Taken back: the consumer's own is left as it is.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool, cust);
  assert.ok(existsSync(join(cust.data, "homes/mine", ".credentials.json")));
  assert.ok(cust.config.raw().profiles.some((p: any) => p.id === "mine"));
});

test("a target is counted as having a lease only once its copy is in place", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  wire.length = 0;
  // The consumer never gets the profile (its fetch lost on the way): the copy is not placed, and the pool does not count it.
  beforeAnswer = async (crossed) => {
    if (crossed.request.method === "share.get") throw new Error("peer unavailable");
  };
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
    await settle(pool, cust);
    assert.equal(borrowedCopy(cust), undefined);
    assert.equal((await pool.sharing.poolState()).accounts[0].active_targets[0].told_version, null, "not lent while not in place");
    assert.ok(wire.some((w) => w.request.method === "share.changed" && w.refused !== undefined), "the target refused the notice it could not act on");
  } finally {
    beforeAnswer = async () => {};
  }
  await pool.sharing.reconcile();
  await settle(pool, cust);
  assert.ok(borrowedCopy(cust));
  assert.equal((await pool.sharing.poolState()).accounts[0].active_targets[0].told_version, 1, "counted once in place");
});

test("a pool config not written is not said taken, and what it takes away stands", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const pool = station(A, [SUB, { ...SUB, id: "claude-sub-2", home: "homes/claude-sub-2" }]);
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST, station: D }] }] }));
  const share = put.accounts.find((a: any) => a.profile_id === SUB.id).share_id;
  await pool.sharing.poolWritten();
  const dir = join(pool.data, "share");
  chmodSync(dir, 0o500);
  try {
    // Taking D off, lending to E: not written. D is refused at once; E is not lent; the revision stands at 1.
    await assert.rejects(pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [
      { profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }] },
      { profile_id: "claude-sub-2", targets: [{ workspace: OTHER, station: E }] },
    ] })), PoolNotKept);
    const state = await pool.sharing.poolState();
    assert.equal(state.revision, 1, "not said taken");
    assert.deepEqual(state.accounts.find((a: any) => a.profile_id === SUB.id).active_targets.map((t: any) => t.station), [C]);
    assert.deepEqual(state.accounts.find((a: any) => a.profile_id === "claude-sub-2").active_targets, [], "nothing new lent");
    await assert.rejects(pool.sharing.handleOutside(D, { method: "share.get", id: share, as: CUST }, POOL), /not for this station/);
    assert.equal(pool.sharing.reachesOutside(E, OTHER), false);
  } finally {
    chmodSync(dir, 0o700);
  }
  // Put again once it can be kept: taken.
  assert.equal((await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }] }] }))).revision, 2);
});

test("what one target says it was refused never marks the pool's account for every target", async () => {
  all.clear();
  const asked: [string, boolean, string | undefined][] = [];
  const pool = station(A, [SUB], undefined, { status: async (pid, recheck, restricted) => (asked.push([pid, recheck === true, restricted]), { check: { state: "ok" }, quota: null }) });
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await pool.sharing.handleOutside(C, { method: "share.status", id: put.accounts[0].share_id, as: CUST, recheck: true, restricted: "This organization has been disabled." }, POOL);
  assert.deepEqual(asked, [[SUB.id, true, undefined]], "checked again by the pool itself, the target's word not taken");
});

test("a lease taken back while a sign-in was on its way leaves nothing of it where it was lent", async () => {
  all.clear();
  const pool = station(A, [CODEX, SUB]);
  write(join(pool.data, CODEX.home, "auth.json"), JSON.stringify({ tokens: { id_token: jwt(Date.now() + 5 * 86_400_000), access_token: jwt(Date.now() + 5 * 86_400_000), refresh_token: "rt-made-up", account_id: "acct" } }));
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: CODEX.id, targets: [{ workspace: CUST, station: C }] }, { profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const codex = cust.config.raw().profiles.find((p: any) => p.runtime === "codex");
  const claude = cust.config.raw().profiles.find((p: any) => p.runtime === "claude");
  const auth = join(cust.data, codex.home, "auth.json");
  // As the answer comes back, the consumer stops trusting the pool (its copies taken away first).
  beforeAnswer = async (crossed) => {
    if (crossed.request.method !== "share.lend") return;
    beforeAnswer = async () => {};
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [] }));
  };
  try {
    await assert.rejects(cust.sharing.lendCodex(codex));
    assert.equal(existsSync(auth), false, "no Codex login written back");
  } finally {
    beforeAnswer = async () => {};
  }
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await settle(pool, cust);
  const again = cust.config.raw().profiles.find((p: any) => p.runtime === "claude");
  beforeAnswer = async (crossed) => {
    if (crossed.request.method !== "share.lend") return;
    beforeAnswer = async () => {};
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 4, role: "consumer", trusted_hosts: [] }));
  };
  try {
    await assert.rejects(cust.sharing.lendClaude(again ?? claude));
  } finally {
    beforeAnswer = async () => {};
  }
});

test("the pool's state says at most 512 of each list, lent and lendable ones first", () => {
  const xs = Array.from({ length: 600 }, (_, i) => ({ i, active_targets: i === 599 ? [{}] : [], lendable: i % 2 === 1 }));
  const kept = poolCapped(xs, (a) => (a.active_targets.length > 0 ? 0 : a.lendable ? 1 : 2));
  assert.equal(kept.length, 512);
  assert.ok(kept.some((a) => a.i === 599), "the lent one kept");
  assert.equal(kept.filter((a) => a.lendable).length, 300, "every lendable one kept");
  assert.deepEqual(kept.map((a) => a.i), [...kept.map((a) => a.i)].sort((a, b) => a - b), "in their order");
  assert.equal(poolCapped([1, 2, 3], () => 0).length, 3);
});

test("a pool host not answering stays unreachable though it is in no roster here", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  all.delete(A);
  await assert.rejects(cust.sharing.lendClaude(borrowedCopy(cust)));
  await cust.sharing.reconcile();
  await cust.sharing.stateWritten();
  assert.equal((await cust.sharing.poolState()).borrowed_leases[0].reachable, false, "not shown as reached");
  all.set(A, pool);
});

test("a gone owed to a target is told as soon as the target is heard from again, not after the retries", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  all.delete(C);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: put.accounts[0].share_id, targets: [] }] }));
  await settle(pool);
  assert.equal(pool.sharing.reachesOutside(C, CUST), true, "owed while away");
  all.set(C, cust);
  wire.length = 0;
  // Only the target speaks (it woke up): the pool tells it at once.
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.version", id: put.accounts[0].share_id, as: CUST }, POOL), /not for this station/);
  await pool.sharing.poolTold();
  assert.equal(pool.sharing.reachesOutside(C, CUST), false, "told and no longer owed");
  assert.equal(borrowedCopy(cust), undefined);
});

test("the consumer's state says a borrowed lease only once its copy is in place", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  beforeAnswer = async (crossed) => {
    if (crossed.request.method === "share.get") throw new Error("peer unavailable");
  };
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
    await settle(pool, cust);
    assert.deepEqual((await cust.sharing.poolState()).borrowed_leases, [], "nothing said of a copy not in place");
  } finally {
    beforeAnswer = async () => {};
  }
  await pool.sharing.reconcile();
  await settle(pool, cust);
  assert.deepEqual((await cust.sharing.poolState()).borrowed_leases.map((l: any) => l.runtime), ["claude"]);
});

test("taken back for one workspace, a pool's copy stops serving it here at once, the pool reached or not", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    // Slots held as each workspace: a renewal as one and the lease taken back for it leave the other's.
    await pool.sharing.handleOutside(C, { method: "share.slotClaim", id: share, session: "s-one", as: CUST }, POOL);
    await pool.sharing.handleOutside(C, { method: "share.slotClaim", id: share, session: "s-two", as: CUST2 }, POOL);
    await pool.sharing.handleOutside(C, { method: "share.slotRenew", active: [{ id: share, session: "s-one" }], as: CUST }, POOL);
    const held = () => [...(pool.sharing as any).hostedSlots.values()].map((e: any) => `${e.session}:${e.as}`).sort();
    assert.deepEqual(held(), ["s-one:cust-ws", "s-two:cust-two"]);
    // The copy can no longer be fetched again (its pool away for that): the workspace is still taken off here first.
    beforeAnswer = async (crossed) => {
      if (crossed.request.method === "share.get") throw new Error("peer unavailable");
    };
    try {
      await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST2, station: C }] }] }));
      await settle(pool, cust);
      const copy = cust.config.raw().profiles.find((p: any) => p.share?.id === share);
      assert.deepEqual(copy.share.workspaces, [CUST2], "kept narrowed on disk before the gone was answered");
      assert.equal(allowedIn(copy, CUST, CUST), false);
      assert.deepEqual(JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.find((p: any) => p.share?.id === share).share.workspaces, [CUST2]);
    } finally {
      beforeAnswer = async () => {};
    }
    assert.deepEqual(held(), ["s-two:cust-two"], "the lease kept keeps its slot");
  } finally {
    delete rosters[CUST2];
  }
});

test("pool config puts and the pool's writes go one at a time: an older one that waited never goes over a newer", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const lease = (rev: number, targets: any[]) => parsePoolConfig({ revision: rev, role: "pool", leases: [{ profile_id: SUB.id, share_id: "sh-serial00000001", targets }] });
  await Promise.all([pool.sharing.putPoolConfig(lease(5, [{ workspace: CUST, station: C }])), pool.sharing.putPoolConfig(lease(4, [{ workspace: CUST, station: D }]))]);
  await pool.sharing.poolWritten();
  const state = await pool.sharing.poolState();
  assert.equal(state.revision, 5);
  assert.deepEqual(state.accounts[0].active_targets.map((t: any) => t.station), [C]);
  const kept = JSON.parse(readFileSync(join(pool.data, "share", "pool.json"), "utf8"));
  assert.equal(kept.revision, 5, "what is written is the newer");
});

test("a member's pool host taken off but not written fails, and is no longer trusted meanwhile", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const cust = station(C);
  await cust.sharing.putPoolHost(CUST, { station: E, workspace: OTHER, name: "Team pool" });
  await cust.sharing.poolWritten();
  const dir = join(cust.data, "share");
  chmodSync(dir, 0o500);
  try {
    await assert.rejects(cust.sharing.deletePoolHost(CUST, E), PoolNotKept);
    assert.deepEqual(cust.sharing.poolHosts(CUST), [], "no longer trusted");
    await assert.rejects(cust.sharing.putPoolHost(CUST, { station: A, workspace: POOL }), PoolNotKept);
    assert.deepEqual(cust.sharing.poolHosts(CUST), [], "one not written is not trusted");
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("a gone refused for now (the target starting) stays owed and is told again", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const real = cust.sharing.handleOutside.bind(cust.sharing);
  cust.sharing.handleOutside = async () => {
    throw new Error("station is starting");
  };
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: put.accounts[0].share_id, targets: [] }] }));
    await pool.sharing.poolTold();
    assert.equal(pool.sharing.reachesOutside(C, CUST), true, "still owed");
  } finally {
    cust.sharing.handleOutside = real;
  }
  await settle(pool, cust);
  assert.equal(pool.sharing.reachesOutside(C, CUST), false);
  assert.equal(borrowedCopy(cust), undefined);
});

test("a pool's copy never takes the id or home of a profile here that is no copy", async () => {
  all.clear();
  const S = "sh-0123456789abcdef9999";
  const pool = station(A, [SUB]);
  const cust = station(C, [{ id: `pool-${S}`, name: "Mine", runtime: "claude", access: { kind: "subscription" }, home: `homes/pool-${S}`, env: {} }]);
  write(join(cust.data, `homes/pool-${S}`, ".credentials.json"), "{\"claudeAiOauth\":{\"accessToken\":\"customer-own\"}}");
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: S, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const copy = borrowedCopy(cust);
  assert.deepEqual([copy.id, copy.home], [`pool-${S}-2`, `homes/pool-${S}-2`]);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool, cust);
  assert.equal(borrowedCopy(cust), undefined);
  assert.ok(readFileSync(join(cust.data, `homes/pool-${S}`, ".credentials.json"), "utf8").includes("customer-own"), "the customer's own login untouched");
});

test("a session's slot on a pool's copy is held as the workspace its chat is in, from the borrower's own claim", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    const copy = borrowedCopy(cust);
    // The second workspace's session claims first: held as that workspace, not the copy's first.
    assert.equal((await cust.sharing.claimBorrowedSlot(copy, "s-b", false, CUST2)).ok, true);
    assert.equal((await cust.sharing.claimBorrowedSlot(copy, "s-a", false, null)).ok, true, "a chat of the home workspace");
    const held = () => [...(pool.sharing as any).hostedSlots.values()].map((e: any) => `${e.session}:${e.as}`).sort();
    assert.deepEqual(held(), ["s-a:cust-ws", "s-b:cust-two"]);
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST2, station: C }] }] }));
    assert.deepEqual(held(), ["s-b:cust-two"], "taken back for the first: the second's session keeps its slot");
    cust.sharing.releaseBorrowedSlot("s-b");
    for (let i = 0; i < 50 && held().length > 0; i++) await new Promise((r) => setImmediate(r));
    assert.deepEqual(held(), [], "let go as the workspace it was held as");
  } finally {
    delete rosters[CUST2];
  }
});

test("a copy taken back whose config.json cannot be written is never said taken away, and is told again", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const cust = station(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  chmodSync(cust.data, 0o500);
  try {
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: put.accounts[0].share_id, targets: [] }] }));
    await pool.sharing.poolTold();
    assert.equal(pool.sharing.reachesOutside(C, CUST), true, "still owed: the consumer could not take it away");
    await pool.sharing.reconcile();
    await pool.sharing.poolTold();
    assert.equal(pool.sharing.reachesOutside(C, CUST), true, "and not on a second try either while it cannot");
  } finally {
    chmodSync(cust.data, 0o700);
  }
  await pool.sharing.reconcile();
  await pool.sharing.poolTold();
  assert.equal(pool.sharing.reachesOutside(C, CUST), false);
  assert.equal(JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.some((p: any) => p.share?.origin === "pool"), false, "gone on disk");
});

test("a pool's copy never takes a directory a profile here has, however its home is written", async () => {
  all.clear();
  const S = "sh-0123456789abcdef7777";
  const pool = station(A, [SUB]);
  const cust = station(C);
  // (a profile of another id whose home is the same directory, written rooted)
  const mine = { id: "mine", name: "Mine", runtime: "claude", access: { kind: "subscription" }, home: join(cust.data, "homes", `pool-${S}`), env: {} };
  writeFileSync(join(cust.data, "config.json"), JSON.stringify({ profiles: [mine] }));
  cust.config.raw();
  write(join(mine.home, ".credentials.json"), "{\"claudeAiOauth\":{\"accessToken\":\"customer-own\"}}");
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: S, targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, cust);
  const copy = borrowedCopy(cust);
  assert.ok(copy);
  assert.notEqual(join(cust.data, copy.home), mine.home);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  await settle(pool, cust);
  assert.ok(readFileSync(join(mine.home, ".credentials.json"), "utf8").includes("customer-own"));
});

test("a slot held as a workspace taken back is let go of, never renewed as another; one not written stays known to serve until it is", { skip: root ? "root writes through a read-only directory" : false }, async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    const both = [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }];
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: both }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    const copy = borrowedCopy(cust);
    await cust.sharing.claimBorrowedSlot(copy, "s-a", false, null);
    await cust.sharing.claimBorrowedSlot(copy, "s-b", false, CUST2);
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST2, station: C }] }] }));
    await settle(pool, cust);
    assert.equal(cust.sharing.hasBorrowedSlot("s-a"), false, "let go of here with its workspace's lease");
    await (cust.sharing as any).renewAllBorrowedSlots();
    const held = () => [...(pool.sharing as any).hostedSlots.values()].map((e: any) => `${e.session}:${e.as}`).sort();
    assert.deepEqual(held(), ["s-b:cust-two"], "never renewed as the other workspace");

    // The consumer stops trusting the pool for the second workspace while it cannot write config.json: not taken as done.
    await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "pool", leases: [{ profile_id: SUB.id, share_id: share, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    await settle(pool, cust);
    assert.deepEqual(borrowedCopy(cust).share.workspaces, [CUST2, CUST]);
    chmodSync(cust.data, 0o500);
    try {
      await assert.rejects(cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [both[0]!] })));
      const onDisk = JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.find((p: any) => p.share?.id === share);
      assert.deepEqual(onDisk.share.workspaces, [CUST2, CUST], "the file still says both");
      assert.deepEqual((cust.sharing as any).readState().borrowed[share].ases, [CUST2, CUST], "and so does what is kept, to be tried again");
    } finally {
      chmodSync(cust.data, 0o700);
    }
    await cust.sharing.reconcile();
    const now = JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.find((p: any) => p.share?.id === share);
    assert.deepEqual(now.share.workspaces, [CUST], "narrowed once it can be written");
  } finally {
    delete rosters[CUST2];
  }
});

test("two workspaces' gones heard at once take the copy away whole, neither writing back what the other took", async () => {
  all.clear();
  const CUST2 = "cust-two";
  rosters[CUST2] = [C];
  try {
    const pool = station(A, [SUB]);
    const cust = station(C);
    await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL }, { station: A, workspace: POOL, consumer_workspace: CUST2 }] }));
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST2, station: C }] }] }));
    const share = put.accounts[0].share_id;
    await settle(pool, cust);
    assert.deepEqual(borrowedCopy(cust).share.workspaces, [CUST, CUST2]);
    const gone = { method: "share.changed", id: share, gone: true, from: POOL, pool: true };
    await Promise.all([cust.sharing.handleOutside(A, { ...gone }, CUST), cust.sharing.handleOutside(A, { ...gone }, CUST2)]);
    assert.equal(borrowedCopy(cust), undefined, "the copy is gone");
    assert.equal((cust.sharing as any).readState().borrowed[share], undefined, "and so is what is kept of it");
    assert.equal(JSON.parse(readFileSync(join(cust.data, "config.json"), "utf8")).profiles.some((p: any) => p.share?.id === share), false, "on disk too");
  } finally {
    delete rosters[CUST2];
  }
});

// ── a lease naming a whole workspace (share/pool.ts `ZONE`) and its pool hosts kept level among its stations ──

/// Whether each station takes automatically assigned chats (its `acceptAutoChats`), as `autoChats` says it.
const accepts = new Map<string, boolean>();
function zoneStation(id: string, profiles: any[] = []): Station {
  const s = station(id, profiles, undefined, { autoChats: () => ({ accept: accepts.get(id) === true, tasksOnly: false }) });
  (s.sharing as any).deps.cloud.membershipToken = { token: membership(id, [homeOf(id)]), expiresAt: Math.floor(Date.now() / 1000) + 7200 };
  return s;
}
const settleZone = async (...stations: Station[]) => {
  for (let i = 0; i < 3; i++) {
    await settle(...stations);
    // (what each pool tells its targets, and what each consumer asks its pools, awaited: never left to the clock)
    await Promise.all(stations.map((s) => s.sharing.poolTold()));
    await Promise.all(stations.map((s) => s.sharing.poolListed()));
  }
  await settle(...stations);
};

test("a whole workspace's targets are checked by the cloud's word: forged, expired, another origin's or another station's refused", async () => {
  all.clear();
  accepts.clear();
  const pool = zoneStation(A, [SUB]);
  const cust = zoneStation(C);
  const other = zoneStation(D);
  const third = zoneStation(E);
  // (the machine's agent of one station of the workspace trusts the pool; its other station keeps it by their record)
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "all" }] }] }));
  const share = put.accounts[0].share_id;
  assert.equal(put.workspace_targets_supported, true);
  await settleZone(pool, cust, other, third);
  assert.deepEqual(other.sharing.poolHosts(CUST).map((h) => [h.station, h.source]), [[A, "local"]], "the workspace's other station trusts the pool too");
  assert.ok(borrowedCopy(cust), "every whole station of the workspace has a copy");
  assert.ok(borrowedCopy(other));
  assert.equal(borrowedCopy(third), undefined, "none of another workspace");
  const state = await pool.sharing.poolState();
  assert.deepEqual(state.accounts[0].active_targets.map((t: any) => [t.workspace, t.station]).sort(), [[CUST, C], [CUST, D]], "the stations it lends to, never \"*\"");
  assert.ok(state.accounts[0].active_targets.every((t: any) => t.told_version === 1));
  assert.equal((await cust.sharing.lendClaude(borrowedCopy(cust))).token, "token-of-claude-sub-1");
  assert.ok(cust.asked.filter((a) => a.to === A).every((a) => typeof a.request.proof === "string" && a.request.accept_auto_chats === false), "each ask shows its proof");

  const lend = (station: string, proof: unknown, as = CUST) => pool.sharing.handleOutside(station, { method: "share.lend", id: share, as, ...(proof === undefined ? {} : { proof }) }, POOL);
  // A station of the workspace heard as a target with a good proof is lent; one never heard with none or a bad one is not.
  assert.equal((await lend(C, membership(C, [CUST]))).token, "token-of-claude-sub-1");
  const fresh = "f".repeat(64);
  rosters[CUST]!.push(fresh);
  try {
    const now = Math.floor(Date.now() / 1000);
    const bad: [string, unknown][] = [
      ["none", undefined],
      ["forged", membership(fresh, [CUST], { key: FORGED })],
      ["a member's credential's type", membership(fresh, [CUST], { typ: "stillfail-member+jwt" })],
      ["a relay token's type", membership(fresh, [CUST], { typ: "stillfail-relay+jwt" })],
      ["another algorithm", membership(fresh, [CUST], { alg: "HS256" })],
      ["another origin", membership(fresh, [CUST], { aud: "https://beta.example" })],
      ["another issuer", membership(fresh, [CUST], { iss: "comma" })],
      ["expired", membership(fresh, [CUST], { exp: now - 1 })],
      ["issued in the future", membership(fresh, [CUST], { iat: now + 600 })],
      ["another station's", membership(C, [CUST])],
      ["of another workspace", membership(fresh, [OTHER])],
      ["not a token", "x.y"],
    ];
    for (const [why, proof] of bad) await assert.rejects(lend(fresh, proof), /not for this station/, why);
    await assert.rejects(lend(E, membership(E, [OTHER, CUST], { key: FORGED }), CUST), /not for this station/, "a third workspace's station forging its way in");
    await assert.rejects(lend(fresh, membership(fresh, [CUST]), OTHER), /not for this station/, "a forged `as`");
    assert.equal((await lend(fresh, membership(fresh, [CUST]))).token, "token-of-claude-sub-1", "the same station with the cloud's word");
    // Its word ended (it left the workspace, or was not heard since): lent nothing until it shows a word again.
    const heard = (pool.sharing as any).pool.heard[CUST][fresh];
    assert.ok(heard.exp > Math.floor(Date.now() / 1000), "kept until its word ends");
    heard.exp = Math.floor(Date.now() / 1000) - 1;
    await assert.rejects(lend(fresh, undefined), /not for this station/, "its word ended");
    assert.deepEqual((await pool.sharing.poolState()).accounts[0].active_targets.map((t: any) => t.station).includes(fresh), false, "not said lent either");
    assert.equal((await lend(fresh, membership(fresh, [CUST]))).token, "token-of-claude-sub-1", "a new word lends again");
  } finally {
    rosters[CUST] = rosters[CUST]!.filter((x) => x !== fresh);
  }
  // A station whose proof now says it is of the workspace no longer is taken off at once and owed its gone.
  await assert.rejects(lend(D, membership(D, [OTHER])), /not for this station/);
  await pool.sharing.poolTold();
  await settle(pool, cust, other);
  assert.equal(borrowedCopy(other), undefined, "its copy is taken away");
  assert.ok(borrowedCopy(cust), "the other's stays");
});

test("a whole workspace lent by its whitelist follows each station's word, at once either way, and a workspace taken off is told it is gone", async () => {
  all.clear();
  accepts.clear();
  accepts.set(C, true);
  const pool = zoneStation(A, [SUB]);
  const cust = zoneStation(C);
  const other = zoneStation(D);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "whitelist" }] }] }));
  const share = put.accounts[0].share_id;
  await settleZone(pool, cust, other);
  assert.ok(borrowedCopy(cust), "on the whitelist: lent");
  assert.equal(borrowedCopy(other), undefined, "off it: not");
  await assert.rejects(pool.sharing.handleOutside(D, { method: "share.list", as: CUST, proof: membership(D, [CUST]), accept_auto_chats: false }, POOL), /not for this station/, "refused while off it");

  // The other station goes on the whitelist: it asks again and is lent at once.
  accepts.set(D, true);
  other.sharing.notifyAutoChats();
  await settleZone(pool, cust, other);
  assert.ok(borrowedCopy(other), "on it now: lent");
  // The first goes off it: its copy is taken away at once, by its own asking.
  accepts.set(C, false);
  cust.sharing.notifyAutoChats();
  await settleZone(pool, cust, other);
  assert.equal(borrowedCopy(cust), undefined, "off it now: taken away");
  assert.deepEqual((await pool.sharing.poolState()).accounts[0].active_targets.map((t: any) => t.station), [D]);
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.lend", id: share, as: CUST, proof: membership(C, [CUST]), accept_auto_chats: false }, POOL), /not for this station/);

  // The workspace taken off the lease: every station of it lent to is owed its gone and refused at once.
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [{ profile_id: SUB.id, targets: [] }] }));
  await assert.rejects(pool.sharing.handleOutside(D, { method: "share.lend", id: share, as: CUST, proof: membership(D, [CUST]), accept_auto_chats: true }, POOL), /not for this station/);
  await pool.sharing.poolTold();
  await settle(pool, cust, other);
  assert.equal(borrowedCopy(other), undefined, "told it is gone");
  assert.deepEqual((pool.sharing as any).pool.owed, {}, "no gone owed once heard");

});

test("a whole workspace's target is parsed strictly", () => {
  const lease = (targets: unknown[]) => ({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets }] });
  assert.deepEqual(parsePoolConfig(lease([{ workspace: CUST, station: "*", scope: "whitelist" }, { workspace: CUST, station: C }])).leases[0]!.targets, [{ workspace: CUST, station: "*", scope: "whitelist" }, { workspace: CUST, station: C }]);
  assert.throws(() => parsePoolConfig(lease([{ workspace: CUST, station: "*" }])), /scope must be whitelist or all/);
  assert.throws(() => parsePoolConfig(lease([{ workspace: CUST, station: "*", scope: "some" }])), /scope must be whitelist or all/);
  assert.throws(() => parsePoolConfig(lease([{ workspace: CUST, station: C, scope: "all" }])), /scope is only for a whole workspace/);
  assert.throws(() => parsePoolConfig(lease([{ workspace: CUST, station: "*", scope: "all" }, { workspace: CUST, station: "*", scope: "whitelist" }])), /lent one way/);
  assert.throws(() => parsePoolConfig(lease([{ workspace: CUST, station: "**", scope: "all" }])), /64-hex station id or \*/);
  assert.deepEqual(parsePoolConfig(lease([{ workspace: CUST, station: "*", scope: "all" }, { workspace: CUST, station: "*", scope: "all" }])).leases[0]!.targets.length, 1);
});

test("a workspace's pool hosts are kept level among its stations alone, the newest record standing, the console's and the managers' apart", async () => {
  all.clear();
  accepts.clear();
  const cust = zoneStation(C);
  const other = zoneStation(D);
  const third = zoneStation(E);
  const P2 = "b".repeat(64);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL, name: "AFK Pool" }] }));
  await other.sharing.putPoolHost(CUST, { station: P2, workspace: OTHER, name: "Team pool" });
  await settle(cust, other, third);
  for (const s of [cust, other]) assert.deepEqual(s.sharing.poolHosts(CUST).map((h) => [h.station, h.source]), [[A, "local"], [P2, "member"]], "both records on both stations");
  assert.deepEqual(third.sharing.poolHosts(OTHER), [], "never another workspace's");
  // The console's record changes the console's alone; a manager's the managers' alone.
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [] }));
  await settle(cust, other);
  assert.deepEqual(other.sharing.poolHosts(CUST).map((h) => [h.station, h.source]), [[P2, "member"]]);
  await cust.sharing.deletePoolHost(CUST, P2);
  await settle(cust, other);
  assert.deepEqual(other.sharing.poolHosts(CUST), [], "taken off there too");
  // An older record never stands over a newer one; a station of another workspace is not heard.
  const records = (cust.sharing as any).pool.records[CUST];
  const older = { member: { at: records.member.at - 1, station: D, hosts: [{ station: P2, workspace: OTHER, name: "old" }] } };
  assert.deepEqual((await cust.sharing.handle(D, { method: "share.poolHosts", workspace: CUST, records: older }, CUST)).records.member.hosts, []);
  await assert.rejects(cust.sharing.handle(E, { method: "share.poolHosts", workspace: CUST, records: older }, CUST), /not a station of that workspace/);
  assert.deepEqual(cust.sharing.poolHosts(CUST), []);
});

test("a station of a whole workspace that borrowed is refused every ask once its word ends, leaves the workspace, or is not shown, and after the pool restarts", async () => {
  all.clear();
  accepts.clear();
  const pool = zoneStation(A, [SUB]);
  const cust = zoneStation(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "all" }] }] }));
  const share = put.accounts[0].share_id;
  await settleZone(pool, cust);
  assert.ok(borrowedCopy(cust), "it borrowed");
  const asks = (proof: unknown) => [
    { method: "share.lend", id: share },
    { method: "share.slotClaim", id: share, session: "s1" },
    { method: "share.slotRenew", active: [{ id: share, session: "s1" }] },
    { method: "share.list" },
  ].map((r) => ({ ...r, as: CUST, accept_auto_chats: false, ...(proof === undefined ? {} : { proof }) }));
  const refusedAll = async (proof: unknown, why: string) => {
    for (const r of asks(proof)) await assert.rejects(pool.sharing.handleOutside(C, r, POOL), /not for this station/, `${why}: ${r.method}`);
  };
  const now = Math.floor(Date.now() / 1000);
  const heard = () => (pool.sharing as any).pool.heard[CUST]?.[C];
  // ① its word ended: an old one it shows again is refused, whatever was heard of it.
  await refusedAll(membership(C, [CUST], { iat: now - 7300, exp: now - 100 }), "expired");
  assert.equal(heard(), undefined, "forgotten");
  assert.deepEqual((pool.sharing as any).pool.owed[share], [`${CUST}/${C}`], "owed its gone");
  assert.equal((await pool.sharing.handleOutside(C, asks(membership(C, [CUST]))[0]!, POOL)).token, "token-of-claude-sub-1", "a new word lends again");
  // ② a new word no longer of the workspace.
  await refusedAll(membership(C, [OTHER]), "left the workspace");
  assert.equal(heard(), undefined);
  // none shown.
  assert.equal((await pool.sharing.handleOutside(C, asks(membership(C, [CUST]))[0]!, POOL)).token, "token-of-claude-sub-1");
  await refusedAll(undefined, "no word shown");
  assert.equal(heard(), undefined);
  // ③ the pool started again after its word ended: let go as pool.json is read.
  assert.equal((await pool.sharing.handleOutside(C, asks(membership(C, [CUST]))[0]!, POOL)).token, "token-of-claude-sub-1");
  await pool.sharing.poolWritten();
  const file = join(pool.data, "share", "pool.json");
  const kept = JSON.parse(readFileSync(file, "utf8"));
  kept.heard[CUST][C].exp = now - 1;
  writeFileSync(file, JSON.stringify(kept));
  const again = new Sharing({ ...(pool.sharing as any).deps });
  made.push(again);
  assert.equal((again as any).pool.heard[CUST], undefined, "an ended word is not read back");
  assert.equal((await again.poolState()).accounts[0].active_targets.length, 0);
  for (const r of asks(undefined)) await assert.rejects(again.handleOutside(C, r, POOL), /not for this station/, `restarted: ${r.method}`);
});

test("a machine's own trusted hosts stay its own, its workspace's are kept level, and a machine its console paused borrows from none of them", async () => {
  all.clear();
  accepts.clear();
  const G = "9".repeat(64);
  rosters[CUST]!.push(G);
  try {
    const a = zoneStation(C);
    const b = zoneStation(D);
    const c = zoneStation(G);
    const P = "1".repeat(64), Q = "2".repeat(64), R = "3".repeat(64);
    const hosts = (s: Station) => s.sharing.poolHosts(CUST).map((h) => h.station).sort();
    await a.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: P, workspace: OTHER }], workspace_trusted_hosts: [{ station: R, workspace: OTHER }] }));
    await b.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: Q, workspace: OTHER }], workspace_trusted_hosts: [{ station: R, workspace: OTHER }] }));
    await settle(a, b, c);
    assert.deepEqual([hosts(a), hosts(b), hosts(c)], [[P, R], [Q, R], [R]], "each its own and the workspace's, none over another's");
    assert.deepEqual((await a.sharing.poolState()).trusted_hosts.map((h: any) => h.station), [P], "the state says the machine's own");
    assert.equal((await c.sharing.poolState()).workspace_targets_supported, true, "a consumer says it takes workspace_trusted_hosts");
    // The workspace's pool taken back (the console tells each machine it manages): gone from every station, each
    // machine's own kept.
    await a.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [{ station: P, workspace: OTHER }], workspace_trusted_hosts: [] }));
    await b.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [{ station: Q, workspace: OTHER }], workspace_trusted_hosts: [] }));
    await settle(a, b, c);
    assert.deepEqual([hosts(a), hosts(b), hosts(c)], [[P], [Q], []]);
    // Given again, then one machine paused by its console (none said of its workspace's): it borrows from none, the others go on.
    await a.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [{ station: P, workspace: OTHER }], workspace_trusted_hosts: [{ station: R, workspace: OTHER }] }));
    await settle(a, b, c);
    await b.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "none", trusted_hosts: [] }));
    await settle(a, b, c);
    assert.deepEqual([hosts(a), hosts(b), hosts(c)], [[P, R], [], [R]], "paused: none here, the workspace's record untouched");
    // A console from before (no workspace_trusted_hosts said) changes no workspace record.
    await a.sharing.putPoolConfig(parsePoolConfig({ revision: 4, role: "consumer", trusted_hosts: [{ station: P, workspace: OTHER }] }));
    await settle(a, b, c);
    assert.deepEqual([hosts(a), hosts(c)], [[P, R], [R]]);
    assert.throws(() => parsePoolConfig({ revision: 5, role: "none", trusted_hosts: [], workspace_trusted_hosts: [{ station: R, workspace: OTHER }] }), /only for a consumer/);
    const many = Array.from({ length: 40 }, (_, i) => ({ station: (i + 1).toString(16).padStart(64, "0"), workspace: OTHER }));
    assert.throws(() => parsePoolConfig({ revision: 5, role: "consumer", trusted_hosts: many, workspace_trusted_hosts: many.map((h) => ({ ...h, workspace: CUST })) }), /at most 64 together/);
  } finally {
    rosters[CUST] = rosters[CUST]!.filter((x) => x !== G);
  }
});

test("the pool's state names at most 256 stations an account, counts each whole workspace's, and keeps within its budget", async () => {
  all.clear();
  const subs = Array.from({ length: 30 }, (_, i) => ({ ...SUB, id: `claude-sub-${i}`, name: `Claude #${i}`, home: `homes/claude-sub-${i}` }));
  const pool = station(A, subs);
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: subs.map((p) => ({ profile_id: p.id, targets: [{ workspace: CUST, station: "*", scope: "all" }, { workspace: CUST, station: C }] })) }));
  const kept = (pool.sharing as any).pool;
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const stations = Array.from({ length: 257 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
  kept.heard[CUST] = Object.fromEntries([...stations, C].map((s) => [s, { auto: false, exp }]));
  for (const a of put.accounts) {
    kept.told[a.share_id] = Object.fromEntries(stations.map((s) => [`${CUST}/${s}`, 1]));
    kept.told[a.share_id][`${CUST}/${C}`] = 1;
  }
  const state = await pool.sharing.poolState();
  const bytes = Buffer.byteLength(JSON.stringify(state));
  assert.ok(bytes <= POOL_STATE_BUDGET, `within the budget: ${bytes}`);
  for (const a of state.accounts) {
    assert.ok(a.active_targets.length >= 1 && a.active_targets.length <= 256);
    assert.ok(a.active_targets.every((t: any) => t.via_workspace === true && t.told_version !== null), "over the budget: those told by the workspace alone");
    assert.deepEqual(a.workspace_counts, [{ workspace: CUST, told: 258 }], "each told station the workspace's target lends to, the named one too");
    assert.equal(a.named_told, namedTold([{ workspace: CUST, station: C, told_version: 1 }]), "the station the lease names told");
  }
  // One account alone: 256 named, its count whole.
  delete kept.heard[CUST][stations[0]!];
  const every = stations.map((s) => ({ workspace: CUST, station: s, told_version: 1, via_workspace: true as const }));
  assert.equal(targetsSaid([], every).length, 256);
  assert.deepEqual(workspaceCounts(every), [{ workspace: CUST, told: 257 }]);
});

test("each console's record of a workspace's pool hosts stands apart, signed by the station that wrote it, never over a machine's own console", async () => {
  all.clear();
  accepts.clear();
  const G = "9".repeat(64);
  rosters[CUST]!.push(G);
  try {
    const a = zoneStation(C);
    const b = zoneStation(D);
    const c = zoneStation(G);
    const R = "3".repeat(64), S = "4".repeat(64), T = "5".repeat(64);
    const hosts = (s: Station) => s.sharing.poolHosts(CUST).map((h) => h.station).sort();
    // ① two consoles (owners) in one workspace: neither over the other, each emptied alone.
    await a.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: R, workspace: OTHER }], workspace_trusted_hosts_owner: "org-x" }));
    await b.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: S, workspace: OTHER }], workspace_trusted_hosts_owner: "org-y" }));
    await settle(a, b, c);
    assert.deepEqual([hosts(a), hosts(b), hosts(c)], [[R, S], [R, S], [R, S]]);
    await a.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [], workspace_trusted_hosts_owner: "org-x" }));
    await settle(a, b, c);
    assert.deepEqual([hosts(a), hosts(b), hosts(c)], [[S], [S], [S]], "org-x's taken back, org-y's stands");
    // ③ a machine's own console's record is never taken from another station, newer or not.
    await a.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: R, workspace: OTHER }], workspace_trusted_hosts_owner: "org-x" }));
    await b.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: T, workspace: OTHER }], workspace_trusted_hosts_owner: "org-x" }));
    await settle(a, b, c);
    assert.deepEqual(hosts(a), [R, S], "its own console's word stands here");
    assert.deepEqual(hosts(c), [S, T], "the newest elsewhere");
    // ② a record forged, changed, of a station of no part of the workspace, or dated ahead: never taken.
    const kept = (c.sharing as any).pool.records[CUST].consoles["org-x"];
    const told = (r: any, owner = "org-z") => c.sharing.handle(D, { method: "share.poolHosts", workspace: CUST, records: { consoles: { [owner]: r } } }, CUST);
    const later = { ...kept, at: kept.at + 1000 };
    await told(later);
    await told({ ...kept, hosts: [{ station: R, workspace: OTHER, name: "" }] }, "org-x");
    await told({ ...kept, station: E });
    const ahead = Date.now() + 10 * 60_000;
    const signedAhead = { at: ahead, station: D, hosts: [{ station: R, workspace: OTHER, name: "" }], sig: signs.get(D)!(hostRecordMessage(CUST, "console", "org-z", { at: ahead, station: D, hosts: [{ station: R, workspace: OTHER, name: "" }] })) };
    await told(signedAhead);
    const outsider = { at: Date.now(), station: E, hosts: [{ station: R, workspace: OTHER, name: "" }], sig: signs.get(E)!(hostRecordMessage(CUST, "console", "org-z", { at: Date.now(), station: E, hosts: [{ station: R, workspace: OTHER, name: "" }] })) };
    await told(outsider);
    assert.deepEqual(Object.keys((c.sharing as any).pool.records[CUST].consoles).sort(), ["org-x", "org-y"], "none of them taken");
    assert.deepEqual(hosts(c), [S, T]);
    assert.throws(() => parsePoolConfig({ revision: 9, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [], workspace_trusted_hosts_owner: "" }), /workspace_trusted_hosts_owner/);
    // A workspace's managers keep at most 64 pool hosts.
    for (let i = 0; i < 64; i++) await a.sharing.putPoolHost(CUST, { station: (i + 1).toString(16).padStart(64, "0"), workspace: OTHER });
    await assert.rejects(a.sharing.putPoolHost(CUST, { station: "f".repeat(64), workspace: OTHER }), /at most 64/);
  } finally {
    rosters[CUST] = rosters[CUST]!.filter((x) => x !== G);
  }
});

test("the pool's state keeps within its budget whatever its accounts say, every account and count kept", async () => {
  all.clear();
  const han = (n: number) => "汉".repeat(n);
  // 512 accounts, each with a long name and a long check said.
  const many = Array.from({ length: 512 }, (_, i) => ({ ...SUB, id: `claude-sub-${i}`, name: han(160), home: `homes/claude-sub-${i}` }));
  const pool = station(A, many, () => ({ check: { state: "failed", plan: han(64), detail: han(180), models: null, checkedAt: 1 }, quota: null }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [] }));
  const state = await pool.sharing.poolState();
  assert.equal(state.accounts.length, 512, "every account");
  assert.ok(state.accounts.every((a: any) => !("plan" in a)));
  assert.ok(!("workspace_name" in state));
  assert.ok(Buffer.byteLength(JSON.stringify(state)) <= POOL_STATE_BUDGET, `within: ${Buffer.byteLength(JSON.stringify(state))}`);
  // 21 accounts lent to 220 named stations each and a whole workspace.
  all.clear();
  const subs = Array.from({ length: 21 }, (_, i) => ({ ...SUB, id: `claude-sub-${i}`, name: han(160), home: `homes/claude-sub-${i}` }));
  const named = Array.from({ length: 220 }, (_, i) => ({ workspace: CUST, station: (i + 1).toString(16).padStart(64, "0") }));
  const pool2 = station(A, subs, () => ({ check: { state: "failed", detail: han(180), models: null, checkedAt: 1 }, quota: null }));
  const put = await pool2.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: subs.map((p) => ({ profile_id: p.id, targets: [...named, { workspace: CUST, station: "*", scope: "all" }] })) }));
  const kept = (pool2.sharing as any).pool;
  kept.heard[CUST] = { [C]: { auto: false, exp: Math.floor(Date.now() / 1000) + 600 } };
  for (const a of put.accounts) kept.told[a.share_id] = Object.fromEntries([...named.map((t) => `${CUST}/${t.station}`), `${CUST}/${C}`].map((k) => [k, 1]));
  const state2 = await pool2.sharing.poolState();
  assert.equal(state2.accounts.length, 21);
  assert.ok(Buffer.byteLength(JSON.stringify(state2)) <= POOL_STATE_BUDGET, `within: ${Buffer.byteLength(JSON.stringify(state2))}`);
  for (const a of state2.accounts) assert.deepEqual(a.workspace_counts, [{ workspace: CUST, told: 1 }], "every count kept: the station the workspace's target lends to");
});

test("a station lent to no longer (its word ended, off the whitelist) is owed its gone and its slots let go", async () => {
  all.clear();
  accepts.clear();
  const pool = zoneStation(A, [SUB]);
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "all" }] }] }));
  const share = put.accounts[0].share_id;
  const kept = (pool.sharing as any).pool;
  kept.heard[CUST] = { [C]: { auto: false, exp: Math.floor(Date.now() / 1000) - 1 } };
  kept.told[share] = { [`${CUST}/${C}`]: 1 };
  (pool.sharing as any).hostedSlots.set(`${C}\0s1`, { peer: C, session: "s1", shareId: share, profileId: SUB.id, accountKey: "k", expiresAt: Date.now() + 60_000, as: CUST });
  (pool.sharing as any).kickPool();
  await pool.sharing.poolTold();
  assert.deepEqual(kept.owed[share], [`${CUST}/${C}`], "owed its gone");
  assert.equal(kept.told[share]?.[`${CUST}/${C}`], undefined);
  assert.equal([...(pool.sharing as any).hostedSlots.values()].some((x: any) => x.peer === C), false, "its slot let go");
});

test("the pool's state at its worst stays within its budget, every account and its count kept; the stations a lease names kept where they fit", async () => {
  // ① 512 accounts of long ids, each a count, and 512 copies borrowed: within, every account and count.
  const accounts = Array.from({ length: 512 }, (_, i) => ({ profile_id: `${i}`.padStart(256, "p"), share_id: null, runtime: "claude", access_kind: "subscription", label: "x".repeat(200), email: null, enabled: true, lendable: true, refusal: null, health: "ok", check_text: "y".repeat(500), quota_summary: { used_pct: 1, reset_at: null }, active_targets: [], workspace_counts: [{ workspace: CUST, told: 3 }] }));
  const out = { supported: true, role: "pool", accounts, borrowed_leases: Array.from({ length: 512 }, (_, i) => ({ share_id: `sh-${String(i).padStart(20, "0")}`, host: A, host_workspace: POOL, runtime: "claude", reachable: true })), error: null };
  poolStateWithin(out, new Map());
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= POOL_STATE_BUDGET, `within: ${Buffer.byteLength(JSON.stringify(out))}`);
  assert.equal(out.accounts.length, 512);
  assert.ok(out.accounts.every((a) => a.workspace_counts.length === 1));

  // ② accounts lent to 220 named stations each, all told and lent by the workspace's target too: 15 of them fit
  // whole (each such target says `via_workspace`, 138 bytes of JSON); 17 keep the most that fits, every count whole.
  for (const [n, most] of [[15, 220], [17, 0]] as const) {
    all.clear();
    const subs = Array.from({ length: n }, (_, i) => ({ ...SUB, id: `claude-sub-${i}`, name: `Claude #${i}`, home: `homes/claude-sub-${i}` }));
    const named = Array.from({ length: 220 }, (_, i) => ({ workspace: CUST, station: (i + 1).toString(16).padStart(64, "0") }));
    const pool = station(A, subs);
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: subs.map((p) => ({ profile_id: p.id, targets: [...named, { workspace: CUST, station: "*", scope: "all" }] })) }));
    const kept = (pool.sharing as any).pool;
    kept.heard[CUST] = Object.fromEntries(named.map((t) => [t.station, { auto: true, exp: Math.floor(Date.now() / 1000) + 600 }]));
    for (const a of put.accounts) kept.told[a.share_id] = Object.fromEntries(named.map((t) => [`${CUST}/${t.station}`, 1]));
    const state = await pool.sharing.poolState();
    assert.ok(Buffer.byteLength(JSON.stringify(state)) <= POOL_STATE_BUDGET);
    for (const a of state.accounts) {
      if (most > 0) assert.equal(a.active_targets.length, most, `${n} accounts: every one fits`);
      else assert.ok(a.active_targets.length >= 1 && a.active_targets.length < 220, `${n} accounts: as many as fit`);
      assert.ok(a.active_targets.every((t: any) => t.via_workspace === true));
      assert.deepEqual(a.workspace_counts, [{ workspace: CUST, told: 220 }]);
      assert.equal(a.named_told, namedTold(named.map((t) => ({ ...t, told_version: 1 }))), "every station the lease names said told");
    }
  }

  // ③ a whitelist's workspace and a named station off it, told: not by the workspace, not counted.
  all.clear();
  const pool3 = station(A, [SUB]);
  const put3 = await pool3.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: C }, { workspace: CUST, station: "*", scope: "whitelist" }] }] }));
  const kept3 = (pool3.sharing as any).pool;
  kept3.heard[CUST] = { [C]: { auto: false, exp: Math.floor(Date.now() / 1000) + 600 } };
  kept3.told[put3.accounts[0].share_id] = { [`${CUST}/${C}`]: 1 };
  const s3 = await pool3.sharing.poolState();
  assert.deepEqual(s3.accounts[0].active_targets, [{ workspace: CUST, station: C, told_version: 1 }], "named alone, never via the workspace");
  assert.equal(s3.accounts[0].workspace_counts, undefined, "none of the workspace reached");
});

test("a lease taken back is owed to each station told of it, a slot held or not, a word ended before it or not; one off the whitelist too", async () => {
  all.clear();
  accepts.clear();
  const pool = zoneStation(A, [SUB]);
  const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "whitelist" }] }] }));
  const share = put.accounts[0].share_id;
  const kept = (pool.sharing as any).pool;
  // Off the whitelist, no slot held: owed its gone as it says so.
  await pool.sharing.handleOutside(C, { method: "share.list", as: CUST, proof: membership(C, [CUST]), accept_auto_chats: true }, POOL);
  kept.told[share] = { [`${CUST}/${C}`]: 1 };
  await assert.rejects(pool.sharing.handleOutside(C, { method: "share.list", as: CUST, proof: membership(C, [CUST]), accept_auto_chats: false }, POOL), /not for this station/);
  assert.deepEqual(kept.owed[share], [`${CUST}/${C}`], "owed its gone");
  assert.equal(kept.told[share]?.[`${CUST}/${C}`], undefined);
  // Its word ended (not let go yet), then the lease taken back: owed its gone too.
  delete kept.owed[share];
  kept.heard[CUST] = { [D]: { auto: true, exp: Math.floor(Date.now() / 1000) - 1 } };
  kept.told[share] = { [`${CUST}/${D}`]: 1 };
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] }));
  assert.deepEqual(kept === (pool.sharing as any).pool ? kept.owed[share] : (pool.sharing as any).pool.owed[share], [`${CUST}/${D}`]);
});

test("a machine's console handed to another owner lets the one before's word from another station stand again", async () => {
  all.clear();
  accepts.clear();
  const a = zoneStation(C);
  const b = zoneStation(D);
  const R = "3".repeat(64), S = "4".repeat(64);
  const hosts = (s: Station) => s.sharing.poolHosts(CUST).map((h) => h.station).sort();
  await a.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: R, workspace: OTHER }], workspace_trusted_hosts_owner: "org-a" }));
  await b.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: R, workspace: OTHER }], workspace_trusted_hosts_owner: "org-a" }));
  await settle(a, b);
  // a paused, then taken over by org-b; org-a then takes its pool back through b.
  await a.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "none", trusted_hosts: [] }));
  await a.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: S, workspace: OTHER }], workspace_trusted_hosts_owner: "org-b" }));
  await settle(a, b);
  assert.deepEqual(hosts(a), [R, S]);
  await b.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [], workspace_trusted_hosts_owner: "org-a" }));
  await settle(a, b);
  assert.deepEqual(hosts(a), [S], "org-a's taken back here too, org-b's kept");
  assert.deepEqual((a.sharing as any).pool.owned[CUST], ["org-b"]);
});

test("a workspace's pool hosts not taken by another station are told it again; one from before them is not", async () => {
  all.clear();
  accepts.clear();
  const a = zoneStation(C);
  const b = zoneStation(D);
  await settle(a, b);
  const handle = b.sharing.handle.bind(b.sharing);
  let refuse: string | null = "station is starting";
  b.sharing.handle = async (peer: string, request: any, workspace?: string) => {
    if (request?.method === "share.poolHosts" && refuse !== null) throw new Refused(refuse);
    return handle(peer, request, workspace);
  };
  await a.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: "3".repeat(64), workspace: OTHER }] }));
  await settle(a, b);
  assert.equal((a.sharing as any).poolHostsUntold.get(D)?.has(CUST), true, "refused for now: told again");
  refuse = null;
  await settle(a, b);
  assert.equal((a.sharing as any).poolHostsUntold.has(D), false, "taken: told");
  assert.deepEqual(b.sharing.poolHosts(CUST).map((h) => h.station), ["3".repeat(64)]);
  refuse = "unknown share request share.poolHosts";
  await a.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [] }));
  await settle(a, b);
  assert.equal((a.sharing as any).poolHostsUntold.has(D), false, "a station from before: not told again");
});

test("a station made a pool borrows nothing more, its copies taken back, its workspace's records still told on; made a consumer again it borrows again", async () => {
  all.clear();
  accepts.clear();
  const pool = zoneStation(A, [SUB]);
  const cust = zoneStation(C);
  const other = zoneStation(D);
  // (the pool first: each station of the workspace then asks it as it comes to trust it)
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "all" }] }] }));
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  await settleZone(pool, cust, other);
  assert.ok(borrowedCopy(cust) && borrowedCopy(other), "both borrowed");
  // Made a pool by its console (the workspace's hosts not said): nothing borrowed here, the records kept and told.
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [], trusted_hosts: [] }));
  const asked = cust.asked.length;
  await settleZone(pool, cust, other);
  assert.deepEqual(cust.sharing.poolHosts(CUST), [], "no pool trusted");
  assert.equal(borrowedCopy(cust), undefined, "its copy taken back");
  assert.deepEqual((await cust.sharing.poolState()).borrowed_leases, []);
  assert.equal(cust.asked.slice(asked).some((a) => a.to === A), false, "the pool not asked again");
  assert.ok((cust.sharing as any).pool.records[CUST].consoles.default, "the workspace's record kept");
  assert.ok(borrowedCopy(other), "the workspace's other station goes on");
  await (cust.sharing as any).heardPoolHosts(D, CUST, { records: (other.sharing as any).pool.records[CUST] });
  assert.deepEqual(cust.sharing.poolHosts(CUST), [], "a record heard after trusts none either");
  // A consumer again: it borrows again.
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  await settleZone(pool, cust, other);
  assert.ok(borrowedCopy(cust), "borrowed again");
});

test("the pool's state keeps a delivered station of a whole workspace for each account where it fits, the told first, as many again as room allows", () => {
  const han = (n: number) => "汉".repeat(n);
  // 512 accounts, each one told station of a whole workspace, long ids and names: every account keeps its station.
  const said = new Map<any, { named: any[]; zone: any[] }>();
  const accounts = Array.from({ length: 512 }, (_, i) => {
    const zone = [{ workspace: CUST, station: (i + 1).toString(16).padStart(64, "0"), told_version: 1, via_workspace: true as const }];
    const a: any = { profile_id: `${i}`.padStart(192, "p"), share_id: null, runtime: "claude", access_kind: "subscription", label: han(200), email: null, enabled: true, lendable: true, refusal: null, health: "ok", check_text: null, quota_summary: null, active_targets: zone, workspace_counts: [{ workspace: CUST, told: 1 }] };
    said.set(a, { named: [], zone });
    return a;
  });
  const out = { supported: true, role: "pool", accounts, borrowed_leases: [], error: null };
  const before = Buffer.byteLength(JSON.stringify(out));
  poolStateWithin(out, said);
  const after = Buffer.byteLength(JSON.stringify(out));
  assert.ok(before > POOL_STATE_BUDGET && after <= POOL_STATE_BUDGET, `${before} -> ${after}`);
  assert.equal(out.accounts.length, 512);
  assert.equal(out.accounts.filter((a) => a.active_targets.length === 1 && a.active_targets[0].via_workspace === true).length, 512, "every account keeps its delivered station");
  assert.ok(out.accounts.every((a) => a.workspace_counts.length === 1));
  // Told and not told mixed: the told kept first, and as many again as the room made allows.
  const mixed = Array.from({ length: 40 }, (_, i) => ({ workspace: CUST, station: (i + 1).toString(16).padStart(64, "0"), told_version: i % 2 === 0 ? null : 1, via_workspace: true as const }));
  assert.ok(targetsSaid([], mixed).slice(0, 20).every((t) => t.told_version === 1), "the told first");
  const said2 = new Map<any, { named: any[]; zone: any[] }>();
  const accounts2 = Array.from({ length: 60 }, () => {
    const a: any = { profile_id: "p", label: han(200), email: null, check_text: han(1500), quota_summary: null, active_targets: mixed, workspace_counts: [{ workspace: CUST, told: 20 }] };
    said2.set(a, { named: [], zone: mixed });
    return a;
  });
  const out2 = { role: "pool", accounts: accounts2, borrowed_leases: [] };
  poolStateWithin(out2, said2);
  assert.ok(Buffer.byteLength(JSON.stringify(out2)) <= POOL_STATE_BUDGET);
  assert.ok(out2.accounts.every((a: any) => a.active_targets.length > 1 && a.active_targets.slice(0, Math.min(20, a.active_targets.length)).every((t: any) => t.told_version === 1)), "more than one kept once the room is made, the told first");
});

test("the stations a lease names are said told in named_told whatever else fits, and every account keeps its workspace's delivered station", async () => {
  // 17 accounts lent to 220 named stations each of a workspace with a 26-character id, all told, no whole workspace.
  all.clear();
  const WS = "01JF8ZQ2N3X4Y5Z6A7B8C9D0EF";
  rosters[WS] = [];
  try {
    const subs = Array.from({ length: 17 }, (_, i) => ({ ...SUB, id: `claude-sub-${i}`, name: `Claude #${i}`, home: `homes/claude-sub-${i}` }));
    const named = Array.from({ length: 220 }, (_, i) => ({ workspace: WS, station: (i + 1).toString(16).padStart(64, "0") }));
    const pool = station(A, subs);
    const put = await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: subs.map((p) => ({ profile_id: p.id, targets: named })) }));
    const kept = (pool.sharing as any).pool;
    for (const a of put.accounts) kept.told[a.share_id] = Object.fromEntries(named.map((t) => [`${WS}/${t.station}`, 1]));
    const state = await pool.sharing.poolState();
    assert.ok(Buffer.byteLength(JSON.stringify(state)) <= POOL_STATE_BUDGET);
    const bits = namedTold(named.map((t) => ({ ...t, told_version: 1 })))!;
    assert.match(bits, /^[0-9a-f]{16}:[0-9a-f]{2,64}$/);
    assert.equal(bits.split(":")[1], "ff".repeat(27) + "0f", "all 220 told, the 220th too");
    for (const a of state.accounts) assert.equal(a.named_told, bits);
  } finally {
    delete rosters[WS];
  }
  // 512 accounts each with 3 named stations not told and 1 told station of a whole workspace: each keeps that one.
  const said = new Map<any, { named: any[]; zone: any[] }>();
  const accounts = Array.from({ length: 512 }, (_, i) => {
    const n = (k: number) => ({ workspace: CUST, station: (i * 8 + k + 1).toString(16).padStart(64, "0"), told_version: null });
    const named = [n(0), n(1), n(2)];
    const zone = [{ workspace: CUST, station: (i * 8 + 5).toString(16).padStart(64, "0"), told_version: 1, via_workspace: true as const }];
    const a: any = { profile_id: `${i}`.padStart(192, "p"), label: "汉".repeat(200), email: null, check_text: null, quota_summary: null, active_targets: targetsSaid(named, zone), workspace_counts: [{ workspace: CUST, told: 1 }] };
    said.set(a, { named, zone });
    return a;
  });
  const out = { role: "pool", accounts, borrowed_leases: [] };
  poolStateWithin(out, said);
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= POOL_STATE_BUDGET);
  assert.equal(out.accounts.filter((a) => a.active_targets.length === 1 && a.active_targets[0].via_workspace === true).length, 512, "512 of 512");
  assert.ok(out.accounts.every((a) => a.label !== ""), "no field had to go");
});

test("a pool config to or from a pool not written borrows nothing until one is; one from before read as a pool trusts none", async () => {
  all.clear();
  accepts.clear();
  const pool = zoneStation(A, [SUB]);
  const cust = zoneStation(C);
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "all" }] }] }));
  await settleZone(pool, cust);
  assert.ok(borrowedCopy(cust));
  // consumer -> pool, not written: nothing borrowed, the copy taken back, a record heard after trusts none either.
  chmodSync(join(cust.data, "share"), 0o500);
  try {
    await assert.rejects(cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "pool", leases: [] })), PoolNotKept);
  } finally {
    chmodSync(join(cust.data, "share"), 0o700);
  }
  await settleZone(pool, cust);
  assert.deepEqual(cust.sharing.poolHosts(CUST), []);
  assert.equal(borrowedCopy(cust), undefined);
  await (cust.sharing as any).heardPoolHosts(D, CUST, { records: {} });
  assert.deepEqual(cust.sharing.poolHosts(CUST), [], "still none");
  assert.equal(JSON.parse(readFileSync(join(cust.data, "share", "pool.json"), "utf8")).borrowBlocked, undefined, "never written");
  // A config written: borrowing again.
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  await settleZone(pool, cust);
  assert.ok(borrowedCopy(cust), "borrowed again");
  // A pool.json from before records, a pool with a managers' host: none trusted as it starts, the host kept as a record.
  const old = station(D);
  await old.sharing.close();
  mkdirSync(join(old.data, "share"), { recursive: true });
  writeFileSync(join(old.data, "share", "pool.json"), JSON.stringify({ revision: 3, role: "pool", leases: [], hosts: [{ station: A, workspace: POOL, name: "Team", source: "member" }], told: {}, owed: {} }));
  const again = new Sharing({ ...(old.sharing as any).deps });
  made.push(again);
  assert.deepEqual(again.poolHosts(CUST), [], "a pool trusts none");
  assert.deepEqual((again as any).pool.records[CUST].member.hosts.map((h: any) => h.station), [A], "its managers' host kept as a record");
});

test("a walk of every lease reads the profiles once, never once a lease", async () => {
  all.clear();
  const subs = Array.from({ length: 512 }, (_, i) => ({ ...SUB, id: `claude-sub-${i}`, name: `Claude #${i}`, home: `homes/claude-sub-${i}` }));
  const pool = station(A, subs);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: subs.map((p) => ({ profile_id: p.id, targets: [{ workspace: CUST, station: C }] })) }));
  const s = pool.sharing as any;
  let reads = 0;
  const profiles = s.profiles.bind(s);
  s.profiles = () => (reads++, profiles());
  let found = 0;
  const lease = s.poolLease.bind(s);
  s.poolLease = (id: string) => (found++, lease(id));
  s.poolListFor(C, CUST);
  s.poolLentTo(CUST, C);
  s.reachesOutside(C, CUST);
  s.settlePool();
  assert.equal(found, 0, "no lease looked up by id in a walk of them");
  assert.ok(reads <= 8, `the profiles read once a walk: ${reads}`);
});

test("over its budget, an account still names at most 256 stations", () => {
  const zone = Array.from({ length: 300 }, (_, i) => ({ workspace: CUST, station: (i + 1).toString(16).padStart(64, "0"), told_version: 1, via_workspace: true as const }));
  const a: any = { profile_id: "p", label: "x", email: null, check_text: "y".repeat(500_000), quota_summary: null, active_targets: targetsSaid([], zone), workspace_counts: [{ workspace: CUST, told: 300 }] };
  const out = { role: "pool", accounts: [a], borrowed_leases: [] };
  poolStateWithin(out, new Map([[a, { named: [], zone }]]));
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= POOL_STATE_BUDGET);
  assert.equal(a.active_targets.length, 256);
});

test("a pool.json from before records read before this station is known keeps its managers' hosts, made a record once it is", async () => {
  all.clear();
  accepts.clear();
  for (const [role, kept] of [["none", 1], ["pool", 0]] as const) {
    const s = station(C);
    await s.sharing.close();
    mkdirSync(join(s.data, "share"), { recursive: true });
    writeFileSync(join(s.data, "share", "pool.json"), JSON.stringify({ revision: 3, role, leases: [], hosts: [{ station: A, workspace: POOL, name: "Team", source: "member", consumerWorkspace: CUST }], told: {}, owed: {} }));
    // (the cloud not said yet as it starts)
    const real = (s.sharing as any).deps.cloud;
    let ready = false;
    const cloud = Object.create(real, { state: { get: () => (ready ? real.state : null) }, peersCurrent: { get: () => ready } });
    const again = new Sharing({ ...(s.sharing as any).deps, cloud });
    made.push(again);
    assert.equal((again as any).pool.hosts.length, kept, `${role}: its hosts as it starts`);
    ready = true;
    await again.reconcile();
    await again.poolWritten();
    assert.equal(again.poolHosts(CUST).length, kept, `${role}: trusted once known`);
    assert.deepEqual((again as any).pool.records[CUST]?.member?.hosts.map((h: any) => h.station), [A], `${role}: made a record`);
    assert.deepEqual(JSON.parse(readFileSync(join(s.data, "share", "pool.json"), "utf8")).records[CUST].member.hosts.map((h: any) => h.station), [A]);
  }
});

test("a change to or from a pool not written borrows nothing across a start too, until a config is written", async () => {
  all.clear();
  accepts.clear();
  const pool = zoneStation(A, [SUB]);
  const cust = zoneStation(C);
  const other = zoneStation(D);
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, targets: [{ workspace: CUST, station: "*", scope: "all" }] }] }));
  await cust.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [] }));
  // pool -> consumer, not written.
  chmodSync(join(cust.data, "share"), 0o500);
  try {
    await assert.rejects(cust.sharing.putPoolConfig(parsePoolConfig({ revision: 2, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] })), PoolNotKept);
  } finally {
    chmodSync(join(cust.data, "share"), 0o700);
  }
  // Another station's record of the workspace's pool hosts taken and written meanwhile.
  await other.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  await settleZone(pool, cust, other);
  assert.deepEqual(cust.sharing.poolHosts(CUST), [], "nothing borrowed");
  assert.equal(JSON.parse(readFileSync(join(cust.data, "share", "pool.json"), "utf8")).borrowBlocked, true, "kept so on disk");
  // Started again: still nothing borrowed.
  await cust.sharing.close();
  const again = new Sharing({ ...(cust.sharing as any).deps });
  made.push(again);
  all.set(C, { ...cust, sharing: again });
  assert.deepEqual(again.poolHosts(CUST), [], "nothing borrowed after a start");
  // A config written: borrowing again.
  await again.putPoolConfig(parsePoolConfig({ revision: 3, role: "consumer", trusted_hosts: [], workspace_trusted_hosts: [{ station: A, workspace: POOL }] }));
  assert.deepEqual(again.poolHosts(CUST).map((h) => h.station), [A]);
  assert.equal(JSON.parse(readFileSync(join(cust.data, "share", "pool.json"), "utf8")).borrowBlocked, undefined);
});

test("a pool.json's managers' hosts from before records outlive a config written before this station is known, and one a Pion station kept", async () => {
  all.clear();
  accepts.clear();
  const s = station(C);
  await s.sharing.close();
  mkdirSync(join(s.data, "share"), { recursive: true });
  const file = join(s.data, "share", "pool.json");
  writeFileSync(file, JSON.stringify({ revision: 3, role: "pool", leases: [], hosts: [{ station: A, workspace: POOL, name: "Team", source: "member", consumerWorkspace: CUST }], told: {}, owed: {} }));
  const real = (s.sharing as any).deps.cloud;
  let ready = false;
  const cloud = Object.create(real, { state: { get: () => (ready ? real.state : null) }, peersCurrent: { get: () => ready } });
  const first = new Sharing({ ...(s.sharing as any).deps, cloud });
  made.push(first);
  // A config written before this station is known, then a start.
  await first.putPoolConfig(parsePoolConfig({ revision: 4, role: "pool", leases: [] }));
  await first.poolWritten();
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).legacyHosts.map((h: any) => h.station), [A], "kept on disk");
  await first.close();
  const second = new Sharing({ ...(s.sharing as any).deps, cloud });
  made.push(second);
  ready = true;
  await second.reconcile();
  await second.poolWritten();
  const kept = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(kept.records[CUST].member.hosts.map((h: any) => h.station), [A], "made a record once known");
  assert.equal(kept.legacyHosts, undefined, "let go once a record");
  // One a Pion station kept aside (`legacyHosts`, no records): made a record as it is read.
  writeFileSync(file, JSON.stringify({ revision: 3, role: "pool", leases: [], hosts: [], told: {}, owed: {}, legacyHosts: [{ station: A, workspace: POOL, name: "Team", source: "member", consumerWorkspace: CUST }] }));
  await second.close();
  const third = new Sharing({ ...(s.sharing as any).deps });
  made.push(third);
  assert.deepEqual((third as any).pool.records[CUST].member.hosts.map((h: any) => h.station), [A]);
  assert.equal((third as any).pool.legacyHosts, undefined);
  // Kept aside beside records already made: each workspace with no managers' record yet made one, the others kept.
  const was = (third as any).pool.records;
  writeFileSync(file, JSON.stringify({ revision: 3, role: "pool", leases: [], hosts: [], told: {}, owed: {}, records: was, legacyHosts: [{ station: E, workspace: OTHER, name: "Late", source: "member", consumerWorkspace: CUST }, { station: E, workspace: OTHER, name: "Late", source: "member", consumerWorkspace: POOL }] }));
  await third.close();
  const fourth = new Sharing({ ...(s.sharing as any).deps });
  made.push(fourth);
  const records = (fourth as any).pool.records;
  assert.deepEqual(records[CUST], was[CUST], "a managers' record kept as it was");
  assert.deepEqual(records[POOL].member.hosts.map((h: any) => h.station), [E], "one made where none was");
  assert.equal((fourth as any).pool.legacyHosts, undefined);
  // A Pion station that took another workspace's record, its hosts as they came (no `legacyHosts`): the managers'
  // host of a workspace with no record yet made one all the same.
  writeFileSync(file, JSON.stringify({ revision: 3, role: "none", leases: [], hosts: [{ station: A, workspace: POOL, name: "Team", source: "member", consumerWorkspace: CUST }], told: {}, owed: {}, records: { [POOL]: { member: was[CUST].member } } }));
  await fourth.close();
  const fifth = new Sharing({ ...(s.sharing as any).deps });
  made.push(fifth);
  assert.deepEqual((fifth as any).pool.records[CUST].member.hosts.map((h: any) => h.station), [A], "made where none was");
  assert.deepEqual((fifth as any).pool.records[POOL], { member: was[CUST].member }, "the other kept");
  // Started before this station is known: a workspace whose managers' record was emptied trusts none of the hosts kept
  // aside for it; one with none yet trusts them until it has one.
  const emptied = { ...was[CUST].member, hosts: [] };
  writeFileSync(file, JSON.stringify({ revision: 3, role: "none", leases: [], hosts: [], told: {}, owed: {}, records: { [CUST]: { member: emptied } }, legacyHosts: [{ station: E, workspace: OTHER, name: "Late", source: "member", consumerWorkspace: CUST }, { station: E, workspace: OTHER, name: "Late", source: "member", consumerWorkspace: POOL }] }));
  await fifth.close();
  ready = false;
  const sixth = new Sharing({ ...(s.sharing as any).deps, cloud });
  made.push(sixth);
  assert.deepEqual(sixth.poolHosts(CUST), [], "none revived where the record was emptied");
  assert.deepEqual(sixth.poolHosts(POOL).map((h) => h.station), [E], "kept where there is none yet");
  assert.deepEqual((sixth as any).pool.legacyHosts.map((h: any) => h.consumerWorkspace), [POOL], "only those not made a record kept aside");
  // This station known but not its home workspace: one kept aside naming no workspace stays aside, the rest made records.
  writeFileSync(file, JSON.stringify({ revision: 3, role: "none", leases: [], hosts: [], told: {}, owed: {}, legacyHosts: [{ station: E, workspace: OTHER, name: "Late", source: "member" }, { station: A, workspace: POOL, name: "Team", source: "member", consumerWorkspace: CUST }] }));
  await sixth.close();
  ready = true;
  const homeless = Object.create(cloud, { home: { value: () => null } });
  const seventh = new Sharing({ ...(s.sharing as any).deps, cloud: homeless });
  made.push(seventh);
  assert.deepEqual((seventh as any).pool.records[CUST].member.hosts.map((h: any) => h.station), [A], "the one of a known workspace made a record");
  assert.deepEqual((seventh as any).pool.legacyHosts.map((h: any) => h.station), [E], "the one of no workspace known kept aside");
});

test("poolGone waits for profileGone retirement after writing config.json before confirming heard", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const calls: { id: string; workspaces?: readonly string[]; stillInConfig: boolean }[] = [];
  let releaseRetire!: () => void;
  const retireGate = new Promise<void>((r) => { releaseRetire = r; });
  let consumer!: Station;
  consumer = station(C, [], undefined, {
    profileGone: async (id, workspaces) => {
      const stillInConfig = (consumer.config.raw()?.profiles ?? []).some((p: any) => p.id === id);
      calls.push({ id, workspaces, stillInConfig });
      await retireGate;
    },
  });
  await consumer.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "consumer", trusted_hosts: [{ station: A, workspace: POOL, name: "Pool" }] }));
  await pool.sharing.putPoolConfig(parsePoolConfig({ revision: 1, role: "pool", leases: [{ profile_id: SUB.id, share_id: "sh-retire000001", targets: [{ workspace: CUST, station: C }] }] }));
  await settle(pool, consumer);
  assert.equal((consumer.config.raw()?.profiles ?? []).length, 1, "borrowed copy placed");

  // Send poolGone directly and verify it waits on profileGone before resolving { heard: true }.
  let answered = false;
  const goneP = consumer.sharing.handleOutside(A, { method: "share.changed", id: "sh-retire000001", gone: true, from: POOL, pool: true }, CUST).then((res) => {
    answered = true;
    return res;
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(calls.length, 1, "profileGone invoked");
  assert.equal(calls[0]!.stillInConfig, false, "config.json already updated before retirement");
  assert.equal(answered, false, "poolGone does not confirm heard before retirement completes");
  releaseRetire();
  const res = await goneP;
  assert.deepEqual(res, { heard: true });
});

test("poolState reports sorted deduped pending_revocations even when role is none, omits when empty, and trims display fields first", async () => {
  all.clear();
  const pool = station(A, [SUB]);
  const s0 = await pool.sharing.poolState();
  assert.equal("pending_revocations" in s0, false, "omitted when empty");

  // Populate owed directly while role is "none".
  (pool.sharing as any).pool.role = "none";
  (pool.sharing as any).pool.owed = {
    "sh-bbbbbbbbbbbb": [`${OTHER}/${D}`, `${CUST}/${C}`, `${CUST}/${C}`],
    "sh-aaaaaaaaaaaa": [`${OTHER}/${D}`, `${CUST}/${C}`],
  };
  const s1 = await pool.sharing.poolState();
  assert.deepEqual(s1.pending_revocations, [
    { share_id: "sh-aaaaaaaaaaaa", workspace: CUST, station: C },
    { share_id: "sh-aaaaaaaaaaaa", workspace: OTHER, station: D },
    { share_id: "sh-bbbbbbbbbbbb", workspace: CUST, station: C },
    { share_id: "sh-bbbbbbbbbbbb", workspace: OTHER, station: D },
  ]);

  // Budget enforcement: trims display fields (check_text) before pending_revocations.
  const acct = { label: "x", check_text: "y".repeat(500_000), active_targets: [] };
  const out: any = { role: "pool", accounts: [acct], borrowed_leases: [], pending_revocations: [...s1.pending_revocations] };
  poolStateWithin(out, new Map());
  assert.ok(Buffer.byteLength(JSON.stringify(out)) <= POOL_STATE_BUDGET);
  assert.equal(acct.check_text, null, "display field trimmed first");
  assert.equal(out.pending_revocations.length, 4, "pending_revocations preserved over display fields");
});

// A pool config not written leaves only what both configs allow (share/index.ts `poolMeet`): found by key, it keeps
// what a walk of the old config for each lease, target, console host and machine host kept, in `next`'s order.

/// What it kept by walks (before it looked by key).
function walked(before: PoolKept, next: PoolKept) {
  const leases = next.role !== "pool" || before.role !== "pool" ? [] : next.leases.flatMap((l) => {
    const had = before.leases.find((b) => b.share_id === l.share_id && b.profile_id === l.profile_id);
    if (had === undefined) return [];
    return [{ ...l, targets: l.targets.filter((t) => had.targets.some((x) => x.workspace === t.workspace && x.station === t.station && x.scope === t.scope)) }];
  });
  const consoles: Record<string, Record<string, string[]>> = {};
  for (const [ws, by] of Object.entries(next.records)) {
    for (const [owner, r] of Object.entries(by.consoles ?? {})) {
      const was = before.records[ws]?.consoles?.[owner]?.hosts ?? [];
      (consoles[ws] ??= {})[owner] = r.hosts.filter((h) => was.some((b) => b.station === h.station && b.workspace === h.workspace)).map((h) => h.name);
    }
  }
  const local = next.local.filter((h) => before.local.some((b) => b.station === h.station && b.workspace === h.workspace && (b.consumerWorkspace ?? null) === (h.consumerWorkspace ?? null)));
  return { leases, consoles, local };
}

test("poolMeet keeps what both configs allow, as walking the old config for each did", () => {
  let seed = 3;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const pick = <T>(xs: T[]): T => xs[rand(xs.length)]!;
  const scopes = [undefined, "all", "whitelist"] as const;
  const target = () => ({ workspace: pick(["w1", "w2"]), station: pick(["s1", "s2", "*"]), ...(rand(2) ? { scope: pick([...scopes]) } : {}) }) as PoolKept["leases"][number]["targets"][number];
  const lease = () => ({ share_id: pick(["a", "b", "c"]), profile_id: pick(["p", "q"]), targets: Array.from({ length: rand(6) }, target) });
  const host = (i: number): PoolHost => ({ station: pick(["s1", "s2", "s3"]), workspace: pick(["w1", "w2"]), name: `h${i}`, source: "local", ...(rand(3) === 0 ? { consumerWorkspace: pick(["c1", "c2"]) } : {}) });
  const record = (n: number): PoolHostRecord => ({ at: 1, station: "s", hosts: Array.from({ length: n }, (_, i) => ({ station: pick(["s1", "s2", "s3"]), workspace: pick(["w1", "w2"]), name: `r${i}` })), sig: "x" });
  const config = (): PoolKept => ({
    ...emptyPool(),
    role: rand(5) === 0 ? "none" : "pool",
    leases: Array.from({ length: rand(8) }, lease),
    records: { w1: { consoles: { o1: record(rand(6)), ...(rand(2) ? { o2: record(rand(6)) } : {}) } } },
    local: Array.from({ length: rand(6) }, (_, i) => host(i)),
  });
  for (let round = 0; round < 300; round++) {
    const before = config();
    const next = config();
    const nextCopy = structuredClone(next);
    const met = poolMeet(before, next, null, (_ws, _owner, r) => ({ ...r, sig: "again" }));
    const want = walked(before, next);
    assert.deepEqual(met.leases, want.leases, `round ${round} leases`);
    assert.deepEqual(met.local, want.local, `round ${round} local`);
    for (const [ws, owners] of Object.entries(want.consoles)) {
      for (const [owner, names] of Object.entries(owners)) {
        const r = met.records[ws]!.consoles![owner]!;
        assert.deepEqual(r.hosts.map((h) => h.name), names, `round ${round} ${ws}/${owner}`);
        // (narrowed: signed anew; else as `next` had it)
        assert.equal(r.sig, names.length < next.records[ws]!.consoles![owner]!.hosts.length ? "again" : "x");
      }
    }
    assert.deepEqual(next, nextCopy, "next left as it was");
    assert.equal(met.revision, before.revision);
  }
});
