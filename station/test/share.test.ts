// Stations sharing profiles and skills (src/share/index.ts): two stations, a cloud that only
// lists who hosts what (as cloud/src/directory.ts `stationShare` keeps it), and the station transport as a direct call.
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkConfig } from "../src/accounts/check.ts";
import { ConfigFile } from "../src/ops/config.ts";
import type { profileFetch } from "../src/ops/agent-env.ts";
import { BorrowedCopilotLeases, CopilotLeases, readCopilotLease } from "../src/share/copilot.ts";
import { RenewRefused, ShareNotLent } from "../src/accounts/console.ts";
import { Sharing, shareRefusal, whyNotShared } from "../src/share/index.ts";
import { agyAccountFile, agyToken } from "../src/agents/agy.ts";
import { NoLink, Refused } from "../src/mesh/bus.ts";
import { memory } from "./reference/memory.ts";
import { Cloud } from "../src/cloud/state.ts";
import { allowedIn } from "../src/sessions/config.ts";
import { until } from "./accounts-fakes.ts";
import { testClock } from "./hub-fakes.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);

/// Each workspace's roster as still.fail cloud gives it (the only thing it says here), and each station's view of them:
/// its home workspace's at the top, the others it is in joined.
class FakeCloud {
  rosters: Record<string, { id: string; name: string }[]> = { w: [{ id: A, name: "studio" }, { id: B, name: "mini" }] };
  /// Each station's home workspace (none said: "w").
  homes: Record<string, string> = {};
  get peers() {
    return this.rosters.w!;
  }
  set peers(peers) {
    this.rosters.w = peers;
  }
  listeners = new Set<() => void>();
  cloudFor(station: string) {
    const cloud = this;
    // On Cloud's own methods (memberships, home…), its state these rosters.
    return Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
      peersCurrent: true,
      lock: null,
      get state() {
        const home = cloud.homes[station] ?? "w";
        const joined = Object.entries(cloud.rosters)
          .filter(([ws, peers]) => ws !== home && peers.some((p) => p.id === station))
          .map(([ws, peers]) => ({ workspace: ws, workspace_name: ws, name: "", peers, revocations: [] }));
        return { station, workspace: home, workspace_name: home, peers: cloud.rosters[home] ?? [], revocations: [], joined } as any;
      },
      listen(f: () => void) {
        cloud.listeners.add(f);
        return () => cloud.listeners.delete(f);
      },
    })) as any;
  }
  tell() {
    for (const f of this.listeners) f();
  }
}

type Station = { data: string; config: ConfigFile; sharing: Sharing; lent: string[] };
/// Every station's sharing closed once the file's tests are done (its skills' program let go), a test's own too.
const made: Sharing[] = [];
after(() => Promise.all(made.map((s) => s.close())));

function station(cloud: FakeCloud, id: string, others: () => Map<string, Station>, profiles: any[] = [], codexRenewRunning: (id: string) => Promise<boolean> = async () => false, extra: { copilotExchange?: typeof profileFetch; profileAdded?: (id: string) => void; profileChanged?: (id: string, reset: boolean) => Promise<void>; quotaReset?: (id: string) => Promise<void>; machineEmail?: (runtime: string) => string | null; profileGone?: (id: string) => Promise<void>; itself?: (station: string) => boolean; agyRenew?: (home: string) => Promise<void>; clock?: any; recheck?: (host?: string) => void; accountKey?: (id: string) => string; accountCap?: (id: string) => number | undefined; accountProtection?: (id: string) => boolean; localActiveForAccount?: (key: string) => number; onSlotFreed?: () => void } = {}): Station {
  const data = mkdtempSync(join(tmpdir(), "share-"));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles }));
  const config = new ConfigFile(data);
  config.check = checkConfig;
  mkdirSync(join(data, "agent", "skills"), { recursive: true });
  const lent: string[] = [];
  const sharing = new Sharing({
    data, config, cloud: cloud.cloudFor(id),
    // As the transport takes it (mesh/peer.ts `member`): in the workspace said, or the first of the asker's both are in.
    ask: async (to, workspace, request) => {
      const other = others().get(to);
      if (!other) throw new Error("peer unavailable");
      const both = (ws: string) => [id, to].every((s) => cloud.rosters[ws]?.some((p) => p.id === s));
      const ws = workspace ?? (cloud.cloudFor(id) as Cloud).memberships().find((m) => both(m.workspace))?.workspace;
      if (ws === undefined || !both(ws)) throw new Error("peer is not another station in this workspace");
      return other.sharing.handle(id, request, ws);
    },
    agentHome: () => join(data, "agent"),
    env: {},
    claudeToken: async (p) => (lent.push(p.id), { token: `token-of-${p.id}`, expiresAt: Date.now() + 2 * 3600_000 }),
    codexRenewRunning,
    status: async (pid) => ({ check: { state: "ok", detail: `checked ${pid}`, models: null, checkedAt: 1 }, quota: null }),
    changed: () => {},
    ...extra,
  });
  made.push(sharing);
  return { data, config, sharing, lent };
}

const settle = async (...stations: Station[]) => {
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all(stations.map((s) => s.sharing.reconcile()));
  }
  // What each wrote down of its state, on the disk (it is written off the station's thread).
  await Promise.all(stations.map((s) => s.sharing.stateWritten()));
};

const KEY = { id: "deepseek", name: "DeepSeek", access: { kind: "api-provider", provider: "deepseek", key: "sk-secret" }, home: "homes/deepseek", env: {} };
const SUB = { id: "max", name: "Claude Max", runtime: "claude", access: { kind: "subscription" }, home: "homes/max", env: {} };

test("a shared machine login carries its account to existing and returning borrowers", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  let email: string | null = null;
  const a = station(cloud, A, () => all, [{ ...SUB, id: "machine-claude", machine: true }], undefined, { machineEmail: (runtime) => runtime === "claude" ? email : null });
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("machine-claude", true, null);
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].share.email, undefined);
  email = "first@x.test";
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].share.email, email, "a first reading updates an existing copy");
  all.delete(B);
  email = "second@x.test";
  await settle(a);
  all.set(B, b);
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].share.email, email, "a borrower away at sign-in catches up");
  email = null;
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].share.email, undefined, "signing out removes the old identity");
  await a.sharing.close();
  await b.sharing.close();
});

test("a shared key profile is copied to the other station, key and all; stopping takes it away", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [KEY]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("deepseek", true, null);
  await settle(a, b);
  const id = a.config.raw().profiles[0].share.id;
  assert.match(id, /^sh-[0-9a-f]{20}$/);
  const copy = b.config.raw().profiles.find((p: any) => p.share?.id === id);
  assert.ok(copy, "copied to the other station");
  assert.equal(copy.id, id);
  assert.equal(copy.access.key, "sk-secret");
  assert.equal(copy.share.borrowed, true);
  assert.deepEqual(b.sharing.profileView(copy), { id, role: "user", host: A, allow: null, reachable: true, pausable: true });
  // An edit on its host reaches the copy.
  a.config.update((raw) => (raw.profiles[0].access.key = "sk-new"));
  await settle(a, b);
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).access.key, "sk-new");
  a.config.update((raw) => (raw.profiles[0].enabled = false));
  await settle(a, b);
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).enabled, false, "a disabled key stays disabled on its copy");
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).access.key, "sk-new", "the key is retained");
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).share.hostOff, true);
  assert.equal(b.sharing.profileView(b.config.raw().profiles.find((p: any) => p.id === id))?.pausable, undefined, "host-disabled copy cannot be unpaused on borrower");
  a.config.update((raw) => { delete raw.profiles[0].enabled; });
  await settle(a, b);
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).enabled, undefined, "enabling propagates too");
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).share.hostOff, undefined);
  assert.equal(b.sharing.profileView(b.config.raw().profiles.find((p: any) => p.id === id))?.pausable, true);
  // Paused on the borrowing station (accounts/index.ts putProfile): so it stays as its host edits it, disables it and
  // enables it again.
  b.config.update((raw) => { const c = raw.profiles.find((p: any) => p.id === id); c.share.paused = true; c.enabled = false; });
  a.config.update((raw) => (raw.profiles[0].access.key = "sk-newer"));
  await settle(a, b);
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).access.key, "sk-newer");
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).enabled, false, "the pause here outlives the host's edit");
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).share.paused, true);
  a.config.update((raw) => (raw.profiles[0].enabled = false));
  await settle(a, b);
  a.config.update((raw) => { delete raw.profiles[0].enabled; });
  await settle(a, b);
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === id).enabled, false, "the host enabling it again does not end the pause here");
  b.config.update((raw) => { const c = raw.profiles.find((p: any) => p.id === id); delete c.share.paused; delete c.enabled; });
  // The host offline: the copy stays.
  all.delete(A);
  await settle(b);
  assert.equal(b.config.raw().profiles.length, 1);
  all.set(A, a);
  // The other away when it changed: told once it can be (the host tries again), over the mesh, not through the cloud.
  all.delete(B);
  a.config.update((raw) => (raw.profiles[0].name = "DeepSeek 2"));
  await settle(a);
  assert.equal(b.config.raw().profiles[0].name, "DeepSeek");
  all.set(B, b);
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].name, "DeepSeek 2");
  await a.sharing.shareProfile("deepseek", false, null);
  await settle(a, b);
  assert.equal(b.config.raw().profiles.length, 0);
  assert.equal(a.config.raw().profiles[0].share, undefined);
});

test("a shared allowlist refuses old peers and copies with a stale selection", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const allowedModels = ["OpenAI/GPT-OSS-120B"];
  const a = station(cloud, A, () => all, [{ ...KEY, modelPolicy: "allowlist", allowedModels }]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile(KEY.id, true, null);
  await settle(a, b);
  const id = a.config.raw().profiles[0].share.id;
  const copy = b.config.raw().profiles[0];
  assert.deepEqual(copy.allowedModels, allowedModels);
  assert.equal(b.sharing.needsRemoteSlot(copy), true);
  const old = await a.sharing.handle(B, { method: "share.get", id }, "w");
  assert.equal(old.enabled, false);
  assert.equal(old.profile.access.key, undefined);
  for (const method of ["share.slotClaim", "share.lend", "share.copilotLease"]) {
    await assert.rejects(a.sharing.handle(B, { method, id, session: "old" }, "w"), /disabled on its host/);
  }
  assert.deepEqual(await b.sharing.claimBorrowedSlot(copy, "current"), { ok: true });
  a.config.update((raw) => { raw.profiles[0].allowedModels = []; });
  await assert.rejects(b.sharing.claimBorrowedSlot(copy, "stale"), /disabled on its host/);
});

test("a station left out of a share's stations does not get it, and refuses to be asked for it", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [KEY]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("deepseek", true, [A]);
  await settle(a, b);
  assert.equal(b.config.raw().profiles.length, 0);
  const id = a.config.raw().profiles[0].share.id;
  await assert.rejects(a.sharing.handle(B, { method: "share.get", id }), /not for this station/);
});

test("a station left out is told so, though its host forgot it had told it of the share (the cloud's list left it out a while)", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [KEY]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("deepseek", true, null);
  await settle(a, b);
  assert.equal(b.config.raw().profiles.length, 1);
  // B gone a while from the stations A goes by: A forgets it told B of it.
  const both = cloud.peers;
  cloud.peers = [both[0]!];
  await settle(a);
  cloud.peers = both;
  await a.sharing.shareProfile("deepseek", true, [A]);
  await settle(a, b);
  assert.equal(b.config.raw().profiles.length, 0, "told it is not for it, its copy taken away");
  assert.deepEqual(a.sharing.profileView(a.config.raw().profiles[0])!.users, []);
});

test("a copy its host says who may use it leaves out is taken away as it asks again, and nothing lent before is used", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  assert.equal((await b.sharing.lendClaude(copy)).token, "token-of-max");
  // Left out while B does not answer, then gone a while from the stations A goes by: back, it is told nothing.
  all.delete(B);
  await a.sharing.shareProfile("max", true, [A]);
  await settle(a);
  const both = cloud.peers;
  cloud.peers = [both[0]!];
  await settle(a);
  cloud.peers = both;
  all.set(B, b);
  await settle(a, b);
  assert.equal(b.config.raw().profiles.length, 1, "nothing told it");
  // Its host says B is left out: the token lent before is not used, and the copy, asked of again, goes.
  a.lent.length = 0;
  await assert.rejects(b.sharing.lendClaude(copy), (e: Error) => !/token-of-max/.test(e.message));
  assert.deepEqual(a.lent, [], "nothing lent");
  await settle(b);
  assert.equal(b.config.raw().profiles.length, 0, "its copy taken away");
});

/// A borrower of A's "max" (every station may use it) that was lent its token once and paused its copy here.
async function pausedBorrower() {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  assert.equal((await b.sharing.lendClaude(copy)).token, "token-of-max");
  b.config.update((raw) => { raw.profiles[0].share.paused = true; raw.profiles[0].enabled = false; });
  a.lent.length = 0;
  /// What B has of it after a lend and a run's first ask of its host (share.version), as its host answers now.
  const asked = async () => {
    const token = (await b.sharing.lendClaude(copy)).token;
    (b.sharing as any).checked.clear();
    await settle(b);
    const [kept] = b.config.raw().profiles;
    return { token, lent: [...a.lent], copies: b.config.raw().profiles.length, paused: kept?.share.paused ?? null };
  };
  return { a, b, asked };
}

test("a host that does not know its stations yet does not make a borrower drop its copy, nor its pause", async () => {
  const { a, asked } = await pausedBorrower();
  // A's cloud has not said its stations (restarted, or the cloud is down): rosters() is null on A.
  (a.sharing as any).deps.cloud.peersCurrent = false;
  assert.deepEqual(await asked(), { token: "token-of-max", lent: [], copies: 1, paused: true }, "as with its host not answering");
});

test("a station its host's list of stations leaves out a while keeps its copy and its pause: that is the cloud's word, not the host's", async () => {
  const { a, b, asked } = await pausedBorrower();
  // The cloud's list, as A has it, leaves B out (the transport still lets B's requests through).
  const aCloud = (a.sharing as any).deps.cloud;
  const memberships = aCloud.memberships.bind(aCloud);
  aCloud.memberships = () => memberships().map((m: any) => ({ ...m, peers: m.peers.filter((p: any) => p.id !== B) }));
  await settle(a);
  const id = a.config.raw().profiles[0].share.id;
  await assert.rejects(a.sharing.handle(B, { method: "share.version", id }), /not for this station's workspaces/);
  assert.deepEqual(await asked(), { token: "token-of-max", lent: [], copies: 1, paused: true }, "as with its host not answering");
  // B in A's list again: told of it again, the copy as it was, its pause kept.
  delete aCloud.memberships;
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].share.paused, true);
  assert.deepEqual(a.sharing.profileView(a.config.raw().profiles[0])!.users, [B]);
});

const H = "c".repeat(64);
const O = "d".repeat(64);
const R1 = "e".repeat(64);
const R2 = "f".repeat(64);

/// A station in two workspaces (H: home W1, joined W2) and the others of each: O only in W1, R1 at home in W2, R2 at
/// home in W3 and joined to W2.
function joinedWorkspaces() {
  const cloud = new FakeCloud();
  cloud.rosters = {
    W1: [{ id: H, name: "mini" }, { id: O, name: "studio" }],
    W2: [{ id: H, name: "mini" }, { id: R1, name: "macbook" }, { id: R2, name: "texas" }],
    W3: [{ id: R2, name: "texas" }],
  };
  cloud.homes = { [H]: "W1", [O]: "W1", [R1]: "W2", [R2]: "W3" };
  const all = new Map<string, Station>();
  const h = station(cloud, H, () => all, [KEY]);
  const o = station(cloud, O, () => all);
  const r1 = station(cloud, R1, () => all);
  const r2 = station(cloud, R2, () => all);
  all.set(H, h).set(O, o).set(R1, r1).set(R2, r2);
  return { cloud, h, o, r1, r2, every: [h, o, r1, r2] };
}

test("a profile is shared with the stations of every workspace it serves, whichever is theirs or its home, its copies serving those only; withheld from one, taken back there", async () => {
  const { h, o, r1, r2, every } = joinedWorkspaces();
  await h.sharing.shareProfile("deepseek", true, null);
  await settle(...every);
  const id = h.config.raw().profiles[0].share.id;
  for (const s of [o, r1, r2]) assert.equal(s.config.raw().profiles.find((p: any) => p.share?.id === id)?.access.key, "sk-secret");
  assert.deepEqual(h.sharing.profileView(h.config.raw().profiles[0])!.users!.sort(), [O, R1, R2].sort());
  // A member of one workspace is told of its stations alone, never one of another workspace by its id.
  assert.deepEqual(h.sharing.profileView(h.config.raw().profiles[0], "W1")!.users, [O]);
  assert.deepEqual(h.sharing.profileView(h.config.raw().profiles[0], "W2")!.users!.sort(), [R1, R2].sort());
  const shared = h.config.raw().profiles[0];
  assert.deepEqual(h.sharing.profileView({ ...shared, share: { ...shared.share, allow: [H, O, R1] } }, "W2")!.allow, [H, R1]);
  // Each copy serves the workspaces H shares it in, not the others its station is in: on R2, W2's chats, not its home W3's.
  const copy = (s: Station) => s.config.raw().profiles.find((p: any) => p.share?.id === id);
  assert.deepEqual(copy(r2).share.workspaces, ["W1", "W2"]);
  assert.deepEqual([allowedIn(copy(r2), "W2", "W3"), allowedIn(copy(r2), "W3", "W3"), allowedIn(copy(r2), null, "W3")], [true, false, false]);
  assert.equal(allowedIn(copy(o), null, "W1"), true);
  // Kept from W2: taken from the stations only there, kept where it still serves, there for W1 alone.
  h.config.update((raw) => (raw.profiles[0].withheld = ["W2"]));
  await settle(...every);
  assert.equal(o.config.raw().profiles.length, 1);
  assert.deepEqual(copy(o).share.workspaces, ["W1"]);
  assert.equal(r1.config.raw().profiles.length, 0);
  assert.equal(r2.config.raw().profiles.length, 0);
  assert.deepEqual(h.sharing.profileView(h.config.raw().profiles[0])!.users, [O]);
  await assert.rejects(h.sharing.handle(R1, { method: "share.get", id }, "W2"), /not for this station/);
});

test("a copy's allowance, the host's naming the stations of each of its workspaces, is said to a viewer of the borrower's with this station and the viewer's workspace's only", async () => {
  const { h, r2, every } = joinedWorkspaces();
  await h.sharing.shareProfile("deepseek", true, [H, O, R1, R2]);
  await settle(...every);
  const id = h.config.raw().profiles[0].share.id;
  const copy = r2.config.raw().profiles.find((p: any) => p.share?.id === id);
  // R2 is in W2 (with H and R1) and its home W3 (alone); O is W1's, which R2 is not in.
  assert.deepEqual(r2.sharing.profileView(copy, "W2")!.allow, [H, R1, R2]);
  assert.deepEqual(r2.sharing.profileView(copy, "W3")!.allow, [R2]);
  assert.deepEqual(r2.sharing.profileView(copy)!.allow, [H, O, R1, R2]);
});

test("stations chosen among one workspace's change only theirs: a choice in another does not undo it, and all of them allowed again is every station", async () => {
  const { h, o, r1, r2, every } = joinedWorkspaces();
  await h.sharing.shareProfile("deepseek", true, null);
  await settle(...every);
  const id = h.config.raw().profiles[0].share.id;
  const has = (s: Station) => s.config.raw().profiles.some((p: any) => p.share?.id === id);
  const allow = () => h.config.raw().profiles[0].share.allow;
  // O left out as W1's stations are chosen (H and O): W2's, not among them, keep it.
  await h.sharing.shareProfile("deepseek", true, [H], [H, O]);
  await settle(...every);
  assert.deepEqual([has(o), has(r1), has(r2)], [false, true, true]);
  assert.deepEqual([...allow()].sort(), [H, R1, R2].sort());
  // W2's chosen with all of them ticked (its 完成 says no allow): O stays out, as W1 left it.
  await h.sharing.shareProfile("deepseek", true, null, [H, R1, R2]);
  await settle(...every);
  assert.deepEqual([has(o), has(r1), has(r2)], [false, true, true]);
  // R1 left out there: O still out, R2 still in.
  await h.sharing.shareProfile("deepseek", true, [H, R2], [H, R1, R2]);
  await settle(...every);
  assert.deepEqual([has(o), has(r1), has(r2)], [false, false, true]);
  assert.deepEqual([...allow()].sort(), [H, R2].sort());
  // Explicit list naming every current station keeps a fixed list instead of upgrading to null (future stations excluded).
  await h.sharing.shareProfile("deepseek", true, [H, O], [H, O]);
  assert.deepEqual([...allow()].sort(), [H, O, R2].sort());
  await h.sharing.shareProfile("deepseek", true, [H, R1, R2], [H, R1, R2]);
  await settle(...every);
  assert.deepEqual([...allow()].sort(), [H, O, R1, R2].sort());
  assert.deepEqual([has(o), has(r1), has(r2)], [true, true, true]);
  // Explicit null ("All stations") when every reachable station is allowed restores null (including future stations).
  await h.sharing.shareProfile("deepseek", true, null, [H, R1, R2]);
  await settle(...every);
  assert.equal(allow(), null);
  assert.deepEqual([has(o), has(r1), has(r2)], [true, true, true]);
  // Pinning all current stations of W1 explicitly while before === null converts null to a fixed list.
  await h.sharing.shareProfile("deepseek", true, [H, O], [H, O]);
  await settle(...every);
  assert.deepEqual([...allow()].sort(), [H, O, R1, R2].sort());
  assert.deepEqual([has(o), has(r1), has(r2)], [true, true, true]);
  // A list said whole (a borrow's, an app from before): as it says.
  await h.sharing.shareProfile("deepseek", true, [H, R1]);
  await settle(...every);
  assert.deepEqual([has(o), has(r1), has(r2)], [false, true, false]);
});

test("one left out where every station was allowed, while the stations a profile reaches are not said: refused, nothing changed", async () => {
  const { h, o, every } = joinedWorkspaces();
  await h.sharing.shareProfile("deepseek", true, null);
  await settle(...every);
  // (a station whose cloud has said nothing yet)
  Object.defineProperty((h.sharing as any).deps.cloud, "state", { get: () => null, configurable: true });
  await assert.rejects(h.sharing.shareProfile("deepseek", true, [H], [H, O]), /stations its workspaces have|都有哪些 station/);
  assert.equal(h.config.raw().profiles[0].share.allow, null);
  // Pinning all stations of W1 explicitly also needs other workspaces' stations known first.
  await assert.rejects(h.sharing.shareProfile("deepseek", true, [H, O], [H, O]), /stations its workspaces have|都有哪些 station/);
  assert.equal(h.config.raw().profiles[0].share.allow, null);
  // Nothing left out of those chosen among: every station as before, said or not.
  await h.sharing.shareProfile("deepseek", true, null, [H, O]);
  assert.equal(h.config.raw().profiles[0].share.allow, null);
});

test("a skill is shared with its home workspace's stations only, and linked into the skills of the workspace it came in", async () => {
  const { cloud, h, o, r1, r2, every } = joinedWorkspaces();
  const skill = (s: Station, name: string) => {
    const dir = join(s.data, "agent", "skills", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: 项目记忆：${name}\n---\n`);
  };
  // H's own skills are W1's.
  skill(h, "w1-lessons");
  await h.sharing.shareSkill("w1-lessons", true, null);
  // R1's are W2's: H and R2 have them in W2's skills, not their home's.
  skill(r1, "w2-lessons");
  await r1.sharing.shareSkill("w2-lessons", true, null);
  await settle(...every);
  const linked = (s: Station, ...at: string[]) => existsSync(join(s.data, "agent", ...at, "SKILL.md"));
  assert.ok(linked(o, "skills", "w1-lessons"));
  for (const s of [r1, r2]) assert.equal(linked(s, "skills", "w1-lessons") || linked(s, "workspaces", "W2", "skills", "w1-lessons"), false);
  for (const s of [h, r2]) {
    assert.ok(linked(s, "workspaces", "W2", "skills", "w2-lessons"));
    assert.equal(linked(s, "skills", "w2-lessons"), false);
  }
  assert.equal(linked(o, "skills", "w2-lessons"), false);
  // A copy that cannot be linked is its own failure alone: H's W2 skills unmade, O's W1 skill is linked all the same.
  rmSync(join(h.data, "agent", "workspaces", "W2"), { recursive: true });
  writeFileSync(join(h.data, "agent", "workspaces", "W2"), "");
  skill(o, "o-lessons");
  await o.sharing.shareSkill("o-lessons", true, null);
  await settle(...every);
  assert.ok(linked(h, "skills", "o-lessons"));
  rmSync(join(h.data, "agent", "workspaces", "W2"));
  await settle(...every);
  assert.ok(linked(h, "workspaces", "W2", "skills", "w2-lessons"));
  // R1 leaves W2: the copies of its skill go.
  cloud.rosters.W2 = cloud.rosters.W2!.filter((p) => p.id !== R1);
  await settle(h, r2);
  for (const s of [h, r2]) assert.equal(linked(s, "workspaces", "W2", "skills", "w2-lessons"), false);
});

test("a shared subscription: the other borrows tokens from its host, with no login of its own; while the host is away, only the one lent before", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  assert.equal(copy.access.kind, "subscription");
  assert.equal(copy.access.key, undefined);
  assert.equal(b.sharing.borrowedSubscription(copy), true);
  assert.equal(existsSync(join(b.data, "homes", copy.id, ".credentials.json")), false);
  const token = await b.sharing.lendClaude(copy);
  assert.equal(token.token, "token-of-max");
  assert.deepEqual(a.lent, ["max"]);
  assert.equal((await b.sharing.status(copy)).check.detail, "checked max");
  all.delete(A);
  assert.equal((await b.sharing.lendClaude(copy)).token, "token-of-max", "the token lent before, while it lasts");
  assert.equal(b.sharing.profileView(copy)!.reachable, false);
  await assert.rejects(b.sharing.lendClaude({ ...copy, id: "never-lent" }), /未能借出/);
});

test("a login wanted before the cloud has said the workspace's stations waits for them; one kept to go on with does not", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  const own = (b.sharing as any).deps.cloud;
  await b.sharing.lendClaude(copy);
  a.lent.length = 0;
  own.peersCurrent = false;
  assert.equal((await b.sharing.lendClaude(copy)).token, "token-of-max", "kept: no wait");
  a.lent.length = 0;
  const waited = b.sharing.lendClaude({ ...copy, id: "just-started" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(a.lent, [], "its host not asked yet");
  own.peersCurrent = true;
  for (const f of cloud.listeners) f();
  assert.equal((await waited).token, "token-of-max");
  assert.deepEqual(a.lent, ["max"]);
});

test("a borrowed Codex subscription's login is written in its home, the profile as the runtime has it (its home resolved)", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const a = station(cloud, A, () => all, [CODEX]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const jwt = (claims: object) => ["{}", JSON.stringify(claims), "s"].map((p) => Buffer.from(p).toString("base64url")).join(".");
  mkdirSync(join(a.data, "homes", "plus"), { recursive: true });
  // (two days: outside the window a host renews it in before lending, which would call its provider)
  writeFileSync(join(a.data, "homes", "plus", "auth.json"), JSON.stringify({ tokens: { id_token: "id", access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 2 * 86400 }), account_id: "acct", refresh_token: "r" } }));
  await a.sharing.shareProfile("plus", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  // As sessions/config.ts gives it to the runtime: its home absolute (C:\… on Windows; a doubled one was made there).
  const home = join(b.data, copy.home);
  await b.sharing.lendCodex({ ...copy, home }, false);
  const auth = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
  assert.equal(auth.tokens.account_id, "acct");
  assert.equal(auth.tokens.refresh_token, "lent-by-another-station");
  // The host away: the login lent before is used while it has long enough, not once it runs out soon.
  all.delete(A);
  assert.ok((await b.sharing.lendCodex({ ...copy, home }, false)) > Date.now() + 23 * 3600_000);
  await assert.rejects(b.sharing.lendCodex({ ...copy, home }, true), /未能借出/, "a refused token must not be reused while the host is offline");
  auth.tokens.access_token = jwt({ exp: Math.floor(Date.now() / 1000) + 600 });
  writeFileSync(join(home, "auth.json"), JSON.stringify(auth));
  await assert.rejects(b.sharing.lendCodex({ ...copy, home }), /未能借出/);
});

test("a borrowed Antigravity CLI subscription's sign-in is written in its home without its refresh token, renewed on its host first when it runs out soon", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const AGY = { id: "gem", name: "Google AI Pro", runtime: "agy", access: { kind: "subscription" }, home: "homes/gem", env: {} };
  assert.equal(shareRefusal(AGY), null, "an Antigravity CLI sign-in can be shared");
  assert.match(String(shareRefusal({ ...AGY, runtime: "grok" })), /cannot be shared/);
  const signIn = (access: string, minutes: number) => JSON.stringify({ token: { access_token: access, token_type: "Bearer", refresh_token: "refresh-here", expiry: new Date(Date.now() + minutes * 60_000).toISOString(), expires_in: 3599 }, auth_method: "consumer", id_token_email: "someone@gmail.test" });
  const renewed: string[] = [];
  const a = station(cloud, A, () => all, [AGY], undefined, { agyRenew: async (home) => { renewed.push(home); writeFileSync(agyToken(home), signIn("renewed", 60)); } });
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const hostHome = join(a.data, "homes", "gem");
  mkdirSync(join(hostHome, "agy", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(hostHome), signIn("first", 57));
  await a.sharing.shareProfile("gem", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  assert.equal(copy.runtime, "agy");
  const home = join(b.data, copy.home);
  const lentFor = async (rejected = false) => {
    const until = await b.sharing.lendAgy({ ...copy, home }, rejected);
    return { until, file: JSON.parse(readFileSync(agyToken(home), "utf8")) };
  };
  // 57 minutes left: lent as it is.
  let got = await lentFor();
  assert.equal(got.file.token.access_token, "first");
  assert.equal(got.file.token.refresh_token, undefined, "the refresh token stays on its host");
  assert.equal(got.file.id_token_email, "someone@gmail.test");
  assert.equal(JSON.parse(readFileSync(agyAccountFile(home), "utf8")).email, "someone@gmail.test");
  assert.ok(got.until > Date.now() + 55 * 60_000);
  assert.deepEqual(renewed, []);
  // 15 minutes left: renewed on its host first, the renewed one lent.
  writeFileSync(agyToken(hostHome), signIn("closer", 15));
  got = await lentFor();
  assert.deepEqual(renewed, [hostHome]);
  assert.equal(got.file.token.access_token, "renewed");
  assert.equal(JSON.parse(readFileSync(agyToken(hostHome), "utf8")).token.refresh_token, "refresh-here");
  // The host away: the one lent before is used while it lasts, not where it was refused or runs out soon.
  all.delete(A);
  assert.ok((await b.sharing.lendAgy({ ...copy, home })) > Date.now() + 55 * 60_000);
  await assert.rejects(b.sharing.lendAgy({ ...copy, home }, true), /未能借出/);
  writeFileSync(agyToken(home), signIn("old", 5));
  await assert.rejects(b.sharing.lendAgy({ ...copy, home }), /未能借出/);
});

test("a borrowed Antigravity CLI sign-in its host says who may use it leaves out is not used, and its copy goes", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const AGY = { id: "gem", name: "Google AI Pro", runtime: "agy", access: { kind: "subscription" }, home: "homes/gem", env: {} };
  const signIn = (access: string) => JSON.stringify({ token: { access_token: access, token_type: "Bearer", refresh_token: "refresh-here", expiry: new Date(Date.now() + 57 * 60_000).toISOString() }, auth_method: "consumer", id_token_email: "someone@gmail.test" });
  const a = station(cloud, A, () => all, [AGY]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const hostHome = join(a.data, "homes", "gem");
  mkdirSync(join(hostHome, "agy", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(hostHome), signIn("first"));
  await a.sharing.shareProfile("gem", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  const home = join(b.data, copy.home);
  assert.ok((await b.sharing.lendAgy({ ...copy, home })) > Date.now() + 55 * 60_000);
  // Left out while B does not answer: the word of it has not got there yet.
  all.delete(B);
  await a.sharing.shareProfile("gem", true, [A]);
  await settle(a);
  all.set(B, b);
  // Its host says B is left out: the sign-in lent before, good for 57 minutes, is not used, and the copy goes.
  await assert.rejects(b.sharing.lendAgy({ ...copy, home }), /未能借出/);
  await settle(b);
  assert.equal(b.config.raw().profiles.length, 0, "its copy taken away");
});

test("an Antigravity CLI subscription signed in again on its host reaches its copies: each told, its new sign-in lent there", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const AGY = { id: "gem", name: "Google AI Pro", runtime: "agy", access: { kind: "subscription" }, home: "homes/gem", env: {} };
  const signIn = (access: string) => JSON.stringify({ token: { access_token: access, token_type: "Bearer", refresh_token: "refresh-here", expiry: new Date(Date.now() + 57 * 60_000).toISOString() }, auth_method: "consumer", id_token_email: "someone@gmail.test" });
  const a = station(cloud, A, () => all, [AGY]);
  let b: Station;
  const lent: string[] = [];
  b = station(cloud, B, () => all, [], undefined, { profileChanged: async (id) => {
    const profile = b.config.raw().profiles.find((p: any) => p.id === id);
    const home = join(b.data, profile.home);
    await b.sharing.lendAgy({ ...profile, home }, true);
    lent.push(JSON.parse(readFileSync(agyToken(home), "utf8")).token.access_token);
  } });
  all.set(A, a).set(B, b);
  const hostHome = join(a.data, "homes", "gem");
  mkdirSync(join(hostHome, "agy", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(hostHome), signIn("first"));
  await a.sharing.shareProfile("gem", true, null);
  await settle(a, b);
  lent.length = 0;
  // Signed in again on its host (accounts/index.ts `afterSignIn`): nothing of the profile itself changed, so only that
  // it is told makes its copies take the new sign-in.
  writeFileSync(agyToken(hostHome), signIn("second"));
  await settle(a, b);
  assert.deepEqual(lent, [], "a sign-in's file alone is not followed");
  a.sharing.loginUpdated("gem");
  await settle(a, b);
  assert.deepEqual(lent, ["second"]);
  await a.sharing.close();
  await b.sharing.close();
});

test("a borrowed company Google account keeps its project, region and tier: lent and renewed with them, never its refresh token", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const AGY = { id: "work", name: "Gemini Enterprise", runtime: "agy", access: { kind: "subscription", enterprise: true }, home: "homes/work", env: {} };
  const company = { project_id: "company-project", region: "us-central1", user_tier: "gcp-ge-ultra-tier", tier_display_name: "Gemini Enterprise Ultra", wif_provider: "provider" };
  const signIn = (access: string, minutes: number) => JSON.stringify({ token: { access_token: access, token_type: "Bearer", refresh_token: "refresh-here", expiry: new Date(Date.now() + minutes * 60_000).toISOString() }, auth_method: "gcp", id_token_email: "someone@company.test", ...company });
  // Its renewal as agents/agy.ts agyRenew leaves it: the rest of the file kept.
  const a = station(cloud, A, () => all, [AGY], undefined, { agyRenew: async (home) => writeFileSync(agyToken(home), signIn("renewed", 60)) });
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const hostHome = join(a.data, "homes", "work");
  mkdirSync(join(hostHome, "agy", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(hostHome), signIn("first", 57));
  await a.sharing.shareProfile("work", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  const home = join(b.data, copy.home);
  await b.sharing.lendAgy({ ...copy, home });
  let file = JSON.parse(readFileSync(agyToken(home), "utf8"));
  assert.deepEqual({ ...file, token: undefined }, { token: undefined, auth_method: "gcp", id_token_email: "someone@company.test", ...company });
  assert.equal(file.token.access_token, "first");
  assert.equal(file.token.refresh_token, undefined, "the refresh token stays on its host");
  writeFileSync(agyToken(hostHome), signIn("closer", 15));
  await b.sharing.lendAgy({ ...copy, home });
  file = JSON.parse(readFileSync(agyToken(home), "utf8"));
  assert.deepEqual([file.token.access_token, file.token.refresh_token, file.project_id, file.user_tier], ["renewed", undefined, "company-project", "gcp-ge-ultra-tier"]);
});

test("a host's changed Codex login and resets reach borrowers, including one that was offline", { timeout: 45_000 }, async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const expires = Math.floor(Date.now() / 1000) + 10 * 86400;
  const jwt = (name: string) => ["{}", JSON.stringify({ exp: expires, name }), "s"].map((p) => Buffer.from(p).toString("base64url")).join(".");
  const login = (name: string) => JSON.stringify({ tokens: { id_token: "id", access_token: jwt(name), account_id: "acct", refresh_token: "r" } });
  let hostResets = 0;
  const a = station(cloud, A, () => all, [CODEX], undefined, { quotaReset: async () => { hostResets++; } });
  let b: Station;
  const updates: { reset: boolean; token: string }[] = [];
  b = station(cloud, B, () => all, [], undefined, { profileChanged: async (id, reset) => {
    const profile = b.config.raw().profiles.find((p: any) => p.id === id);
    await b.sharing.lendCodex(profile, true);
    const auth = JSON.parse(readFileSync(join(b.data, profile.home, "auth.json"), "utf8"));
    updates.push({ reset, token: auth.tokens.access_token });
  } });
  all.set(A, a).set(B, b);
  const home = join(a.data, "homes", "plus");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "auth.json"), login("first"));
  await a.sharing.shareProfile("plus", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  await b.sharing.lendCodex(copy);
  // A replacement reaches borrowers even though the old access token has days left. (The host's next reconcile reads
  // it: its directory is watched too, but a test cannot wait on that, as on the Mac runners and Studio fs.watch tells
  // nothing, 2026-11-03.)
  writeFileSync(join(home, "auth.new"), login("second"));
  renameSync(join(home, "auth.new"), join(home, "auth.json"));
  await a.sharing.reconcile();
  await until(() => updates.some((u) => u.token === jwt("second")), "the changed login is lent");
  assert.equal(updates.at(-1)!.reset, false);
  // A borrower away at the change catches up by the host's version when it returns.
  all.delete(B);
  writeFileSync(join(home, "auth.json"), login("third"));
  await a.sharing.reconcile();
  all.set(B, b);
  await settle(a, b);
  assert.ok(updates.some((u) => u.token === jwt("third")));
  await a.sharing.quotaReset("plus", "host-reset");
  await settle(a, b);
  assert.equal(updates.at(-1)!.reset, true);
  // A reset made while the host is away is persisted and relayed on reconnect, once for the same key.
  all.delete(A);
  await b.sharing.quotaReset(copy.id, "borrowed-reset");
  await b.sharing.reconcile();
  assert.equal(hostResets, 0);
  all.set(A, a);
  await settle(b, a);
  assert.equal(hostResets, 1);
  await b.sharing.quotaReset(copy.id, "borrowed-reset");
  await settle(b, a);
  assert.equal(hostResets, 1);
  // An older host does not know the reset notification yet; its ordinary profile changes still arrive meanwhile.
  const deps = (b.sharing as any).deps;
  const ask = deps.ask;
  let oldHost = true;
  deps.ask = async (to: string, ws: string | null, request: any) => {
    if (oldHost && request.method === "share.quotaReset") throw new Error("unknown share request");
    return ask(to, ws, request);
  };
  await b.sharing.quotaReset(copy.id, "later-reset");
  await b.sharing.reconcile();
  a.config.update((raw) => { raw.profiles[0].name = "Updated Plus"; });
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].name, "Updated Plus");
  oldHost = false;
  await settle(b, a);
  assert.equal(hostResets, 2, "the notification is delivered once the host supports it");
  await a.sharing.close();
  await b.sharing.close();
});

test("a reset during an in-flight share notification is sent as a newer version", { timeout: 30_000 }, async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const a = station(cloud, A, () => all, [CODEX]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("plus", true, null);
  await settle(a, b);
  const id = a.config.raw().profiles[0].share.id;
  const deps = (a.sharing as any).deps;
  const ask = deps.ask;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let delayed = false;
  deps.ask = async (to: string, ws: string | null, request: any) => {
    const answer = await ask(to, ws, request);
    if (!delayed && request.method === "share.changed" && to === B) {
      delayed = true;
      await b.sharing.reconcile();
      entered.resolve();
      await release.promise;
    }
    return answer;
  };
  await a.sharing.quotaReset("plus", "first");
  await entered.promise;
  await a.sharing.quotaReset("plus", "second");
  release.resolve();
  await settle(a, b);
  const hosted = JSON.parse(readFileSync(join(a.data, "share", "state.json"), "utf8")).hosted[id];
  const borrowed = JSON.parse(readFileSync(join(b.data, "share", "state.json"), "utf8")).borrowed[id];
  assert.equal(hosted.quotaRevision, 2);
  assert.equal(borrowed.quotaRevision, 2);
  assert.equal(hosted.told[B], borrowed.version);
  await a.sharing.close();
  await b.sharing.close();
});

test("a shared Codex login about to run out while a Codex runs on it here: that Codex is asked to renew it, then it is lent", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const jwt = (claims: object) => ["{}", JSON.stringify(claims), "s"].map((p) => Buffer.from(p).toString("base64url")).join(".");
  const login = (seconds: number) => JSON.stringify({ tokens: { id_token: "id", access_token: jwt({ exp: Math.floor(Date.now() / 1000) + seconds }), account_id: "acct", refresh_token: "r" } });
  const asked: string[] = [];
  let data = "";
  // As the app-server does: renewed, written in the profile's home.
  const a = station(cloud, A, () => all, [CODEX], async (id) => (asked.push(id), writeFileSync(join(data, "homes", "plus", "auth.json"), login(10 * 86400)), true));
  data = a.data;
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  mkdirSync(join(a.data, "homes", "plus"), { recursive: true });
  writeFileSync(join(a.data, "homes", "plus", "auth.json"), login(600));
  await a.sharing.shareProfile("plus", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  assert.ok((await b.sharing.lendCodex({ ...copy, home: join(b.data, copy.home) })) > Date.now() + 9 * 86400_000);
  assert.deepEqual(asked, ["plus"]);
});

test("a running Codex asked to renew a shared login answers with an error after renewing it (a step after the renewal failed): the renewed login is lent", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const jwt = (claims: object) => ["{}", JSON.stringify(claims), "s"].map((p) => Buffer.from(p).toString("base64url")).join(".");
  const login = (seconds: number) => JSON.stringify({ tokens: { id_token: "id", access_token: jwt({ exp: Math.floor(Date.now() / 1000) + seconds }), account_id: "acct", refresh_token: "r" } });
  let data = "";
  // As the real app-server did (account/read: "workspace routing discovery unauthorized"), its new login written first.
  const a = station(cloud, A, () => all, [CODEX], async () => {
    writeFileSync(join(data, "homes", "plus", "auth.json"), login(10 * 86400));
    throw new Error("workspace routing discovery unauthorized (401)");
  });
  data = a.data;
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  mkdirSync(join(a.data, "homes", "plus"), { recursive: true });
  writeFileSync(join(a.data, "homes", "plus", "auth.json"), login(600));
  await a.sharing.shareProfile("plus", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  assert.ok((await b.sharing.lendCodex({ ...copy, home: join(b.data, copy.home) })) > Date.now() + 9 * 86400_000);
});

test("a shared subscription moves to another station: login handed over, the old host keeps a copy", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  mkdirSync(join(a.data, "homes", "max"), { recursive: true });
  writeFileSync(join(a.data, "homes", "max", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x", refreshToken: "r" } }));
  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const id = a.config.raw().profiles[0].share.id;
  await a.sharing.moveProfile("max", B);
  await settle(a, b);
  const taken = b.config.raw().profiles.find((p: any) => p.share?.id === id);
  assert.equal(taken.share.borrowed, undefined);
  assert.equal(b.sharing.profileView(taken)!.role, "host");
  assert.deepEqual(b.sharing.profileView(taken)!.users, [A], "it knows who borrows it");
  assert.equal(JSON.parse(readFileSync(join(b.data, "homes", taken.id, ".credentials.json"), "utf8")).claudeAiOauth.refreshToken, "r");
  // The old host forgot the login and borrows now (under the same profile id: its chats go on).
  const left = a.config.raw().profiles.find((p: any) => p.id === "max");
  assert.equal(left.share.borrowed, true);
  assert.equal(left.share.host, B, "it knows whom it borrows from");
  assert.equal(existsSync(join(a.data, "homes", "max", ".credentials.json")), false);
  assert.equal((await a.sharing.lendClaude(left)).token, `token-of-${taken.id}`);
  // Only the station that has it can hand it over: a borrowed copy is refused, in words that say where to move it from.
  await assert.rejects(a.sharing.moveProfile("max", B, "en"), /shared from another station: move it from the station that has it/);
});

test("a profile not shared moves to another station: its login there, gone here, its id kept; one whose id is taken there gets another", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const gone: string[] = [];
  const a = station(cloud, A, () => all, [SUB, KEY, { ...SUB, id: "cx", runtime: "codex", home: "homes/cx" }], undefined, { profileGone: async (pid) => void gone.push(pid) });
  // (B has an account of its own under the id "cx")
  const b = station(cloud, B, () => all, [{ ...KEY, id: "cx", name: "B's own" }]);
  all.set(A, a).set(B, b);
  mkdirSync(join(a.data, "homes", "max"), { recursive: true });
  writeFileSync(join(a.data, "homes", "max", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "x", refreshToken: "r" } }));
  writeFileSync(join(a.data, "homes", "max", "cache.json"), "a home's own, not a login");
  mkdirSync(join(a.data, "homes", "cx"), { recursive: true });
  writeFileSync(join(a.data, "homes", "cx", "auth.json"), JSON.stringify({ tokens: { access_token: "a", refresh_token: "r2" } }));
  // A subscription: its login there, gone here, the same id; the profile gone here and its sessions moved off it.
  assert.deepEqual(await a.sharing.moveProfile("max", B, "en"), { id: "max" });
  const max = b.config.raw().profiles.find((p: any) => p.id === "max");
  assert.equal(max.share, undefined, "its own there, not shared");
  assert.equal(JSON.parse(readFileSync(join(b.data, "homes", "max", ".credentials.json"), "utf8")).claudeAiOauth.refreshToken, "r");
  assert.equal(existsSync(join(b.data, "homes", "max", "cache.json")), false, "only the login goes");
  assert.equal(existsSync(join(a.data, "homes", "max", ".credentials.json")), false, "one station alone holds the login");
  assert.equal(a.config.raw().profiles.some((p: any) => p.id === "max"), false);
  assert.deepEqual(gone, ["max"]);
  // A key profile: its key there.
  assert.deepEqual(await a.sharing.moveProfile("deepseek", B, "en"), { id: "deepseek" });
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === "deepseek").access.key, "sk-secret");
  // One whose id is another account's there: another id.
  const moved = await a.sharing.moveProfile("cx", B, "en");
  assert.equal(moved.id, "cx-2");
  assert.equal(JSON.parse(readFileSync(join(b.data, "homes", "cx-2", "auth.json"), "utf8")).tokens.refresh_token, "r2");
  assert.equal(b.config.raw().profiles.find((p: any) => p.id === "cx").name, "B's own", "B's own as it was");
  assert.deepEqual(a.config.raw().profiles, []);
  await a.sharing.close();
  await b.sharing.close();
});

test("a moved account serves there only the workspaces it served here, including withholding the new station's home workspace", async () => {
  const cloud = new FakeCloud();
  // (both stations in w, A's home, and in w2, where A's accounts are withheld from)
  cloud.rosters.w2 = [{ id: A, name: "studio" }, { id: B, name: "mini" }];
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [{ ...KEY, withheld: ["w2"] }, { ...KEY, id: "shared", withheld: ["w2"] }, { ...KEY, id: "later", withheld: ["w2"] }]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  // Moved as B's own: withheld there from w2 too, as it was here.
  await a.sharing.moveProfile("deepseek", B, "en");
  assert.deepEqual(b.config.raw().profiles.find((p: any) => p.id === "deepseek").withheld, ["w2"]);
  // A shared one, the same (it was widened to every workspace of its new host before).
  await a.sharing.shareProfile("shared", true, null);
  await settle(a, b);
  const sid = a.config.raw().profiles.find((p: any) => p.id === "shared").share.id;
  await a.sharing.moveProfile("shared", B, "en");
  const shared = b.config.raw().profiles.find((p: any) => p.share?.id === sid);
  assert.equal(shared.share.borrowed, undefined);
  assert.deepEqual(shared.withheld, ["w2"]);
  // B's home is w2, which it never served: moved and withheld from B's home workspace w2 so it serves only w.
  cloud.homes[B] = "w2";
  await a.sharing.moveProfile("later", B, "en");
  assert.equal(a.config.raw().profiles.some((p: any) => p.id === "later"), false);
  const later = b.config.raw().profiles.find((p: any) => p.id === "later");
  assert.deepEqual(later.withheld, ["w2"]);
  assert.equal(allowedIn(later, "w2", "w2"), false);
  assert.equal(allowedIn(later, null, "w2"), false);
  assert.equal(allowedIn(later, "w", "w2"), true);
  await a.sharing.close();
  await b.sharing.close();
});

test("a borrowed copy follows host workspace decisions across refreshes", async () => {
  const { cloud, h, o, r1, r2, every } = joinedWorkspaces();
  // Put O in W2 as well so O has a borrowed copy serving both W1 and W2.
  cloud.rosters.W2 = [...cloud.rosters.W2, { id: O, name: "studio" }];
  await h.sharing.shareProfile("deepseek", true, null);
  await settle(...every);
  const id = h.config.raw().profiles[0].share.id;
  // Withhold W1 locally on borrower O.
  o.config.update((raw) => {
    const p = raw.profiles.find((x: any) => x.share?.id === id);
    p.withheld = ["W1"];
  });
  // Host changes profile name to trigger a refresh on O.
  h.config.update((raw) => {
    raw.profiles[0].name = "DeepSeek Updated";
  });
  await settle(...every);
  const copy = o.config.raw().profiles.find((p: any) => p.share?.id === id);
  assert.equal(copy.name, "DeepSeek Updated");
  assert.equal(copy.withheld, undefined);
  assert.equal(allowedIn(copy, "W1", "W1"), true);
  assert.equal(allowedIn(copy, "W2", "W1"), true);
  // Host withholding its own home workspace W1 withdraws the share from W1-only borrowers while keeping W2.
  h.config.update((raw) => {
    raw.profiles[0].withheld = ["W1"];
  });
  await settle(...every);
  const copyAfter = o.config.raw().profiles.find((p: any) => p.share?.id === id);
  assert.deepEqual(copyAfter.share.workspaces, ["W2"]);
  assert.equal(r1.config.raw().profiles.length, 1);
  assert.equal(r2.config.raw().profiles.length, 1);
});

test("the machine's own login and a borrowed copy are not moved, in words that say what to do", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [{ ...SUB, id: "machine-claude", machine: true }, KEY]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await assert.rejects(a.sharing.moveProfile("machine-claude", B, "en"), /machine's own login: it stays on its machine/);
  await a.sharing.shareProfile("deepseek", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles.find((p: any) => p.share?.borrowed === true);
  await assert.rejects(b.sharing.moveProfile(copy.id, A, "en"), /move it from the station that has it/);
  await assert.rejects(a.sharing.moveProfile("nothing", B, "en"), /no such account/);
  await a.sharing.close();
  await b.sharing.close();
});

test("quota reset notifications continue after a shared Codex account moves to a new host", { timeout: 45_000 }, async () => {
  const C = "c".repeat(64);
  const cloud = new FakeCloud();
  cloud.peers = [...cloud.peers, { id: C, name: "third" }];
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const received: boolean[] = [];
  const a = station(cloud, A, () => all, [CODEX]);
  const b = station(cloud, B, () => all);
  const c = station(cloud, C, () => all, [], undefined, { profileChanged: async (_id, reset) => { received.push(reset); } });
  all.set(A, a).set(B, b).set(C, c);
  mkdirSync(join(a.data, "homes", "plus"), { recursive: true });
  writeFileSync(join(a.data, "homes", "plus", "auth.json"), JSON.stringify({ tokens: { access_token: "a", refresh_token: "r" } }));
  await a.sharing.shareProfile("plus", true, null);
  await settle(a, b, c);
  const shareId = a.config.raw().profiles[0].share.id;
  for (const key of ["before-1", "before-2"]) {
    await a.sharing.quotaReset("plus", key);
    await settle(a, b, c);
  }
  assert.equal(received.filter(Boolean).length, 2);
  const deps = (a.sharing as any).deps;
  const ask = deps.ask;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  deps.ask = async (to: string, ws: string | null, request: any) => {
    const answer = await ask(to, ws, request);
    if (request.method === "share.take") { entered.resolve(); await release.promise; }
    return answer;
  };
  const moving = a.sharing.moveProfile("plus", B);
  await entered.promise;
  const duringMove = a.sharing.quotaReset("plus", "during-move");
  release.resolve();
  await Promise.all([moving, duringMove]);
  await settle(a, b, c);
  const newHostProfile = b.config.raw().profiles.find((p: any) => p.share?.borrowed !== true);
  const before = received.filter(Boolean).length;
  assert.equal(before, 3, "a reset made during handover reaches the new host and its borrowers");
  await b.sharing.quotaReset(newHostProfile.id, "after-move");
  await settle(a, b, c);
  assert.equal(received.filter(Boolean).length, before + 1);
  await b.sharing.quotaReset(newHostProfile.id, "before-1");
  await settle(a, b, c);
  assert.equal(received.filter(Boolean).length, before + 1, "a key redeemed before the move is still deduplicated");
  await a.sharing.stateWritten();
  assert.equal(JSON.parse(readFileSync(join(a.data, "share", "state.json"), "utf8")).moved[shareId], undefined, "a late handover notice is acknowledged");
  await a.sharing.close();
  await b.sharing.close();
  await c.sharing.close();
});

test("a shared skill: copied and linked under its name, edits go back to the host, one made on an older copy is kept beside it", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const dir = join(a.data, "agent", "skills", "ember");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: ember\ndescription: 项目记忆：ember\n---\nfirst\n");
  await a.sharing.shareSkill("ember", true, null);
  await settle(a, b);
  const link = join(b.data, "agent", "skills", "ember");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.match(readFileSync(join(link, "SKILL.md"), "utf8"), /first/);
  const id = a.config.raw().sharedSkills.ember.id;
  assert.equal((await b.sharing.skillView("ember"))!.role, "user");
  // An edit on the copy, sent to the host on the version it was made on.
  writeFileSync(join(readlinkSync(link), "SKILL.md"), "---\nname: ember\ndescription: 项目记忆：ember\n---\nfrom mini\n");
  await b.sharing.stateWritten();
  const state = JSON.parse(readFileSync(join(b.data, "share", "state.json"), "utf8"));
  const base = state.borrowed[id].version;
  const answer = await a.sharing.handle(B, { method: "share.put", id, base, files: { "SKILL.md": Buffer.from("from mini\n").toString("base64") } });
  assert.deepEqual(answer, { version: base + 1, conflict: false });
  assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), "from mini\n");
  // One made on the version before: kept beside, the host's stays.
  const late = await a.sharing.handle(B, { method: "share.put", id, base, files: { "SKILL.md": Buffer.from("late\n").toString("base64") } });
  assert.equal(late.conflict, true);
  assert.equal(readFileSync(join(dir, "SKILL.md"), "utf8"), "from mini\n");
  assert.equal(readFileSync(join(dir, `SKILL.conflict-${B.slice(0, 12)}.md`), "utf8"), "late\n");
  // One of the station's own by that name wins over a shared one.
  await a.sharing.shareSkill("ember", false, null);
  await settle(a, b);
  assert.equal(existsSync(link), false);
});

test("a shared skill's watch failing (macOS turning it down: EMFILE) is dropped, not the station, and followed again", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const dir = join(a.data, "agent", "skills", "ember");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: ember\ndescription: 项目记忆：ember\n---\nfirst\n");
  await a.sharing.shareSkill("ember", true, null);
  await settle(a, b);
  const watchers = (a.sharing as any).watchers as Map<string, any>;
  const failed = watchers.get("hosted:ember");
  assert.ok(failed, "the shared skill is followed");
  // As Node tells it when FSEventStreamStart fails: an 'error' event on a directory's watch.
  assert.doesNotThrow(() => failed.watchOf("").emit("error", Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" })));
  await settle(a, b);
  assert.ok(watchers.get("hosted:ember") && watchers.get("hosted:ember") !== failed, "followed again");
  await a.sharing.close();
  await b.sharing.close();
});

test("a skill named in any script is shared; renamed, it is linked under its new name; deleted, it is no longer shared", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const skills = (s: Station) => join(s.data, "agent", "skills");
  const linked = (name: string) => {
    try {
      return lstatSync(join(skills(b), name)).isSymbolicLink();
    } catch {
      return false;
    }
  };
  mkdirSync(join(skills(a), "测试"));
  writeFileSync(join(skills(a), "测试", "SKILL.md"), "---\nname: 测试\ndescription: 项目记忆：测试\n---\nfirst\n");
  await a.sharing.shareSkill("测试", true, null);
  await settle(a, b);
  assert.ok(linked("测试"), "copied and linked under its name");
  assert.match(readFileSync(join(skills(b), "测试", "SKILL.md"), "utf8"), /first/);
  const id = a.config.raw().sharedSkills["测试"].id;
  // Renamed on its host: shared on under the new name, the copy linked under it only.
  renameSync(join(skills(a), "测试"), join(skills(a), "测验"));
  await settle(a, b);
  assert.deepEqual(Object.keys(a.config.raw().sharedSkills), ["测验"]);
  assert.equal(a.config.raw().sharedSkills["测验"].id, id);
  assert.ok(linked("测验"));
  assert.equal(linked("测试"), false);
  // Deleted on its host: no longer shared, the copy taken away.
  rmSync(join(skills(a), "测验"), { recursive: true });
  await settle(a, b);
  assert.deepEqual(a.config.raw().sharedSkills, {});
  assert.equal(linked("测验"), false);
  // A name that is not one directory's on every machine is refused, by the station told of it as by the one sharing it.
  for (const name of ["../x", "a:b", "CON"]) {
    await assert.rejects(b.sharing.handle(A, { method: "share.changed", id: "sh-0123456789abcdef0123", kind: "skill", name, version: 1 }), /bad skill name/);
  }
});

test("where a skill is shared, which stations have it and why one does not are said", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  const make = (s: Station, name: string, body = "first\n") => {
    mkdirSync(join(s.data, "agent", "skills", name), { recursive: true });
    writeFileSync(join(s.data, "agent", "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: ${name}\n---\n${body}`);
  };
  const shareOf = (name: string) => memory(a.data).skills.find((k: any) => k.name === name).share;
  make(a, "ember");
  // B has one of its own by this name: it keeps its own, and A hears so.
  make(a, "mine");
  make(b, "mine");
  await a.sharing.shareSkill("ember", true, null);
  await a.sharing.shareSkill("mine", true, null);
  await settle(a, b);
  assert.deepEqual(shareOf("ember").users, [B]);
  assert.deepEqual(shareOf("ember").missing, []);
  assert.deepEqual(shareOf("mine").users, []);
  assert.deepEqual(shareOf("mine").missing, [{ station: B, why: "same-name" }]);
  // B's own goes: the copy is linked, and A hears it is had.
  rmSync(join(b.data, "agent", "skills", "mine"), { recursive: true });
  await settle(a, b);
  assert.ok(lstatSync(join(b.data, "agent", "skills", "mine")).isSymbolicLink());
  assert.deepEqual(shareOf("mine").users, [B]);
  assert.deepEqual(shareOf("mine").missing, []);
  // Grown past what may be shared: said, the stations keeping the last of it.
  writeFileSync(join(a.data, "agent", "skills", "ember", "big.bin"), Buffer.alloc(600 * 1024));
  await settle(a, b);
  assert.equal(shareOf("ember").unread, "too-large");
  assert.match(readFileSync(join(b.data, "agent", "skills", "ember", "SKILL.md"), "utf8"), /first/);
  rmSync(join(a.data, "agent", "skills", "ember", "big.bin"));
  await settle(a, b);
  assert.equal(shareOf("ember").unread, undefined);
  // A station that refuses it (one from before, whose names were ASCII only): said why, asked again later.
  const handle = b.sharing.handle.bind(b.sharing);
  b.sharing.handle = async (peer, request, ws) => {
    if (request.method === "share.changed" && request.kind === "skill") throw new Refused("bad skill name");
    return handle(peer, request, ws);
  };
  make(a, "测试");
  await a.sharing.shareSkill("测试", true, null);
  await settle(a, b);
  assert.deepEqual(shareOf("测试").missing, [{ station: B, why: "name" }]);
});

test("a station gone from the workspace: what it shared is taken away, what it used forgotten", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [KEY]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("deepseek", true, null);
  await settle(a, b);
  const id = a.config.raw().profiles[0].share.id;
  assert.deepEqual(a.sharing.profileView(a.config.raw().profiles[0])!.users, [B]);
  cloud.peers = cloud.peers.filter((p) => p.id !== A);
  cloud.tell();
  await settle(b);
  assert.equal(b.config.raw().profiles.length, 0, "its copy taken away");
  cloud.peers = [{ id: A, name: "studio" }];
  cloud.tell();
  await settle(a);
  assert.deepEqual(a.sharing.profileView(a.config.raw().profiles[0])!.users, [], "no one borrows it now");
  assert.equal(a.config.raw().profiles[0].share.id, id);
});

test("a copy whose host retired into this station is not asked for, nor is that station told of this one's shares: it comes here with its accounts", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  let retired = false;
  const a = station(cloud, A, () => all, [{ ...KEY, id: "mine", name: "Mine" }], undefined, { itself: (s) => retired && s === B });
  const b = station(cloud, B, () => all, [KEY]);
  all.set(A, a).set(B, b);
  await b.sharing.shareProfile("deepseek", true, null);
  await a.sharing.shareProfile("mine", true, null);
  await settle(a, b);
  const theirs = b.config.raw().profiles[0].share.id;
  const mine = a.config.raw().profiles.find((p: any) => p.id === "mine").share.id;
  assert.ok(a.config.raw().profiles.some((p: any) => p.share?.id === theirs), "A borrows B's");
  // B retired into A: a request naming B comes back to A itself (mesh/bus.ts), answered here
  retired = true;
  const asked: string[] = [];
  all.set(B, { ...a, sharing: { handle: (peer: string, request: any, ws?: string) => (asked.push(request.method), a.sharing.handle(peer, request, ws)) } as any });
  a.config.update((raw) => (raw.profiles.find((p: any) => p.id === "mine").name = "Mine 2"));
  const copy = a.config.raw().profiles.find((p: any) => p.share?.id === theirs);
  // (as a process started again: nothing asked about yet in this run)
  (a.sharing as any).checked.clear();
  const state = JSON.parse(readFileSync(join(a.data, "share", "state.json"), "utf8"));
  assert.ok(state.borrowed[theirs]);
  await settle(a);
  assert.deepEqual(asked, [], "nothing asked of itself");
  const after = JSON.parse(readFileSync(join(a.data, "share", "state.json"), "utf8"));
  assert.equal(after.borrowed[mine], undefined, "its own share not taken for one it borrows");
  assert.deepEqual(a.config.raw().profiles.find((p: any) => p.share?.id === theirs), copy, "the copy stays as it is");
  await a.sharing.close();
  await b.sharing.close();
});

test("a pass that asks this station itself, answered here at once, never begins another inside it: one pass at a time", async () => {
  const cloud = new FakeCloud();
  let depth = 0;
  let most = 0;
  let left = 20;
  const others = new Map<string, Station>();
  const a = station(cloud, A, () => others, [KEY]);
  // (B is A itself: a request naming it is answered by A, which asks for a pass again as it is)
  others.set(B, { sharing: { handle: () => {
    depth++;
    most = Math.max(most, depth);
    try {
      if (left-- > 0) void a.sharing.reconcile();
    } finally {
      depth--;
    }
    throw new Error("this station does not share that");
  } } } as any);
  await a.sharing.shareProfile("deepseek", true, null);
  await settle(a);
  assert.ok(left < 20, "asked");
  assert.equal(most, 1, "no pass begun inside another");
  await a.sharing.close();
});

test("sharing a profile updates hosted state and notifies local listeners at once even while another peer hangs, and reachable peers get it concurrently", async () => {
  const C = "c".repeat(64);
  const cloud = new FakeCloud();
  cloud.peers = [{ id: A, name: "studio" }, { id: B, name: "hung" }, { id: C, name: "mini" }];
  const all = new Map<string, Station>();
  let releaseB!: () => void;
  const bGate = new Promise<void>((r) => { releaseB = r; });
  let changedCalls = 0;
  const a = station(cloud, A, () => all, [KEY]);
  // Override changed listener on A's sharing deps to count immediate notifications.
  (a.sharing as any).deps.changed = () => { changedCalls += 1; };
  const c = station(cloud, C, () => all);
  all.set(A, a).set(C, c).set(B, {
    sharing: {
      handle: async () => {
        await bGate;
        throw new Error("peer timed out");
      },
    },
  } as any);

  // Start an in-flight reconcile first, then reset changedCalls right before toggling share ON.
  const first = a.sharing.reconcile();
  await new Promise((r) => setImmediate(r));
  await first;
  changedCalls = 0;

  // Toggling share ON must resolve immediately without waiting for hung peer B, fire changed(), and deliver to C concurrently!
  await a.sharing.shareProfile("deepseek", true, null);
  assert.equal(changedCalls, 1, "changed() fired before the hung peer answered");
  const shareId = a.config.raw().profiles[0].share?.id;
  assert.equal(typeof shareId, "string");
  assert.equal(a.sharing.profileView(a.config.raw().profiles[0])?.id, shareId);

  // While B is STILL hung on bGate, reachable peer C receives `share.changed` concurrently and borrows the profile!
  await until(() => c.config.raw().profiles.length === 1, "C borrowed deepseek while B hung");
  assert.equal(c.config.raw().profiles[0].share.id, shareId, "reachable peer C received the shared profile while B was still hung");

  // Also toggle share ON for a second profile while B is STILL mid-reconcile on bGate, proving an in-flight hung reconcile never blocks a second toggle either!
  a.config.update((raw) => {
    raw.profiles.push({ ...KEY, id: "gemini", name: "Gemini" });
  });
  changedCalls = 0;
  await a.sharing.shareProfile("gemini", true, null);
  assert.equal(changedCalls, 1, "second toggle also fired changed() immediately while B was hung in reconcile");

  releaseB();
  await settle(a, c);
  assert.equal(a.config.raw().profiles[0].share.id, shareId, "share remained active after slow peer settled");
  assert.equal(c.config.raw().profiles.length, 2, "C borrowed both shared profiles");
  await a.sharing.close();
  await c.sharing.close();
});

test("Sharing.status waits for rosterSaid and schedules retry when host is unreachable, triggering recheck on recovery", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  let rechecks = 0;
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock, recheck: () => { rechecks++; } });
  all.set(A, a).set(B, b);

  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const borrowed = b.config.raw().profiles[0];
  assert.ok(borrowed?.share?.borrowed === true);

  // 1. status() waits for rosterSaid() before asking the host.
  const bCloud = (b.sharing as any).deps.cloud;
  bCloud.peersCurrent = false;
  let askedStatus = 0;
  const origAsk = (b.sharing as any).deps.ask;
  (b.sharing as any).deps.ask = async (to: string, ws: string | null, req: any) => {
    if (req?.method === "share.status") askedStatus++;
    return origAsk(to, ws, req);
  };
  const pending = b.sharing.status(borrowed);
  await new Promise((r) => setImmediate(r));
  assert.equal(askedStatus, 0, "status waits until peersCurrent becomes true");
  bCloud.peersCurrent = true;
  cloud.tell();
  const got = await pending;
  assert.equal(askedStatus, 1, "status asks host once roster is ready");
  assert.equal(got.check.state, "ok");

  // 2. When host goes offline after reconcile already settled, status() marks unreachable and schedules retry.
  all.delete(A);
  await assert.rejects(() => b.sharing.status(borrowed), /peer unavailable/);
  assert.equal(rechecks, 0);

  // Host comes back: advancing clock past RETRY_MS (60s) fires scheduled reconcile, probes host, and calls recheck().
  all.set(A, a);
  await time.adjust(60_000);
  await until(() => rechecks === 1, "scheduled retry probes recovered host and triggers recheck");
  assert.equal(rechecks, 1);

  await a.sharing.close();
  await b.sharing.close();
});

test("Sharing calls profileAdded on first reconcile and first borrow, and profileChanged only on subsequent updates", async () => {
  const C = "c".repeat(64);
  const cloud = new FakeCloud();
  cloud.peers = [...cloud.peers, { id: C, name: "third" }];
  const all = new Map<string, Station>();
  const VERTEX = {
    id: "vx",
    name: "Google Vertex AI",
    runtime: "agy",
    access: { kind: "api-provider", provider: "google-vertex", key: "k1" },
    home: "homes/vx",
    env: {},
  };
  const a = station(cloud, A, () => all, [VERTEX]);
  const addedB: string[] = [];
  const changedB: string[] = [];
  const b = station(cloud, B, () => all, [], undefined, {
    profileAdded: (id) => { addedB.push(id); },
    profileChanged: async (id) => { changedB.push(id); },
  });
  const addedC: string[] = [];
  const changedC: string[] = [];
  const c = station(cloud, C, () => all, [], undefined, {
    profileAdded: (id) => { addedC.push(id); },
    profileChanged: async (id) => { changedC.push(id); },
  });
  all.set(A, a).set(B, b).set(C, c);

  // 1. First shareProfile (reconcile with had.version < 0) fires profileAdded on B, not profileChanged.
  await a.sharing.shareProfile("vx", true, [B]);
  await settle(a, b);
  assert.equal(b.config.raw().profiles.length, 1);
  const copyB = b.config.raw().profiles[0].id;
  assert.deepEqual(addedB, [copyB]);
  assert.deepEqual(changedB, []);

  // 2. Subsequent host update (had.version >= 0) fires profileChanged on B, not profileAdded again.
  a.config.update((raw) => {
    raw.profiles[0].access.key = "k2";
  });
  await settle(a, b);
  assert.deepEqual(addedB, [copyB]);
  assert.deepEqual(changedB, [copyB]);

  // 3. First lendTo (borrow on C) fires profileAdded on C once, not profileChanged.
  await a.sharing.lendTo("vx", C);
  await settle(a, c);
  assert.equal(c.config.raw().profiles.length, 1);
  const copyC = c.config.raw().profiles[0].id;
  assert.deepEqual(addedC, [copyC]);
  assert.deepEqual(changedC, []);

  await a.sharing.close();
  await b.sharing.close();
  await c.sharing.close();
});

test("cross-station concurrency slots: host enforces account-wide cap across stations, pushes deltas, wakes queues, handles force and idempotency", async () => {
  const C = "c".repeat(64);
  const cloud = new FakeCloud();
  cloud.peers = [{ id: A, name: "host" }, { id: B, name: "peer-b" }, { id: C, name: "peer-c" }];
  const time = testClock();
  const all = new Map<string, Station>();
  let hostLocalActive = 1;
  let hostFreed = 0;
  let bFreed = 0;
  let cFreed = 0;
  const a = station(cloud, A, () => all, [{ ...SUB, maxConcurrentSessions: 2, newAccountProtection: true }], undefined, {
    clock: time.clock,
    localActiveForAccount: () => hostLocalActive,
    onSlotFreed: () => { hostFreed++; },
  });
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock, onSlotFreed: () => { bFreed++; } });
  const c = station(cloud, C, () => all, [], undefined, { clock: time.clock, onSlotFreed: () => { cFreed++; } });
  all.set(A, a).set(B, b).set(C, c);

  await a.sharing.shareProfile("max", true, null);
  await settle(a, b, c);
  const bProfile = b.config.raw().profiles[0];
  const cProfile = c.config.raw().profiles[0];
  assert.equal(b.sharing.needsRemoteSlot(bProfile), true);
  assert.equal(b.sharing.remoteActive(bProfile.id), 1, "borrower receives initial host localActive=1 via share.get");
  assert.equal(c.sharing.remoteActive(cProfile.id), 1);

  // B claims 1 slot -> total is now 2/2 (host=1, B=1).
  const r1 = await b.sharing.claimBorrowedSlot(bProfile, "b-s1");
  assert.deepEqual(r1, { ok: true });
  assert.equal(a.sharing.remoteActive("max"), 1, "host sees B's active slot");
  assert.equal(b.sharing.remoteActive(bProfile.id), 1, "B's otherActive excludes B itself (host=1)");
  await until(() => c.sharing.remoteActive(cProfile.id) === 2, "C receives push with otherActive=2 (host=1 + B=1)");

  // Re-claiming same session on B is idempotent (no double-counting).
  const r1Again = await b.sharing.claimBorrowedSlot(bProfile, "b-s1");
  assert.deepEqual(r1Again, { ok: true });
  assert.equal(a.sharing.remoteActive("max"), 1);

  // C tries to claim -> rejected at 2/2 with protection=true!
  const r2 = await c.sharing.claimBorrowedSlot(cProfile, "c-s1");
  assert.deepEqual(r2, { ok: false, capped: true, active: 2, cap: 2, protection: true });

  // C force-claims (manual jump-the-queue / pinned) -> succeeds and brings total to 3/2!
  const r2Force = await c.sharing.claimBorrowedSlot(cProfile, "c-force", true);
  assert.deepEqual(r2Force, { ok: true });
  assert.equal(a.sharing.remoteActive("max"), 2);
  await until(() => b.sharing.remoteActive(bProfile.id) === 2, "B sees host=1 + C=1");

  // Releasing C's force slot + B's slot drops remoteActive back to 0 and fires onSlotFreed on host & peers.
  const prevHostFreed = hostFreed;
  const prevCFreed = cFreed;
  c.sharing.releaseBorrowedSlot("c-force");
  await until(() => a.sharing.remoteActive("max") === 1, "host saw C release");
  b.sharing.releaseBorrowedSlot("b-s1");
  await until(() => a.sharing.remoteActive("max") === 0, "host saw B release");
  await until(() => c.sharing.remoteActive(cProfile.id) === 1, "C notified otherActive dropped to 1");
  assert.ok(hostFreed > prevHostFreed, "host onSlotFreed fired");
  assert.ok(cFreed > prevCFreed, "C onSlotFreed fired when otherActive decreased");

  // Host local active drops from 1 -> 0 and notifies peers via localActiveChanged().
  hostLocalActive = 0;
  a.sharing.localActiveChanged();
  await until(() => b.sharing.remoteActive(bProfile.id) === 0 && c.sharing.remoteActive(cProfile.id) === 0, "borrowers updated to 0 when host local active drops");

  // C can now claim normally.
  const r3 = await c.sharing.claimBorrowedSlot(cProfile, "c-s2");
  assert.deepEqual(r3, { ok: true });
  c.sharing.releaseBorrowedSlot("c-s2");

  await a.sharing.close();
  await b.sharing.close();
  await c.sharing.close();
});

test("cross-station concurrency slots: a local change reads the local count once per account, not once per borrower", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const calls = new Map<string, number>();
  const ids = Array.from({ length: 8 }, (_, i) => `max${i}`);
  const a = station(cloud, A, () => all, ids.map((id) => ({ ...SUB, id, name: id, home: `homes/${id}`, maxConcurrentSessions: 2 })), undefined, {
    accountKey: (id) => `account:${id}`,
    localActiveForAccount: (key) => (calls.set(key, (calls.get(key) ?? 0) + 1), 1),
  });
  all.set(A, a);
  for (const id of ids) await a.sharing.shareProfile(id, true, null);
  await settle(a);
  const internals = a.sharing as unknown as { readState(): { hosted: Record<string, { told: Record<string, number> }> }; lastToldSlots: Map<string, string> };
  const shareOf = (id: string) => a.config.raw().profiles.find((p: any) => p.id === id).share.id as string;
  // Twenty borrowers told of each share (none reachable: what was pushed stays recorded until its refusal comes).
  for (const id of ids) for (let n = 0; n < 20; n++) internals.readState().hosted[shareOf(id)]!.told[`peer-${n}`] = 0;

  calls.clear();
  a.sharing.localActiveChanged(["account:max0"]);
  assert.deepEqual([...calls], [["account:max0", 1]], "only the changed account, its count read once");
  const pushed = [...internals.lastToldSlots.keys()].filter((k) => k.startsWith(`${shareOf("max0")}\0`));
  assert.equal(pushed.length, 20, "every borrower of it is still pushed its count");
  assert.equal(internals.lastToldSlots.get(`${shareOf("max0")}\0peer-0`), "1:2");

  calls.clear();
  a.sharing.localActiveChanged([]);
  assert.equal(calls.size, 0, "no account named: nothing read");

  await settle(a);
  calls.clear();
  a.sharing.localActiveChanged();
  assert.deepEqual([...calls].sort(), ids.map((id) => [`account:${id}`, 1]).sort(), "a reload reads each hosted account once");
  await a.sharing.close();
});

test("cross-station concurrency slots: long-turn lease renewal keeps slot alive, crashed borrower expires after 5m, cold restart clears immediately, and host restart re-syncs", async () => {
  const C = "c".repeat(64);
  const cloud = new FakeCloud();
  cloud.peers = [{ id: A, name: "host" }, { id: B, name: "peer-b" }, { id: C, name: "peer-c" }];
  const time = testClock();
  const all = new Map<string, Station>();
  let hostFreed = 0;
  let cFreed = 0;
  const a = station(cloud, A, () => all, [{ ...SUB, maxConcurrentSessions: 1 }], undefined, {
    clock: time.clock,
    onSlotFreed: () => { hostFreed++; },
  });
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  const c = station(cloud, C, () => all, [], undefined, { clock: time.clock, onSlotFreed: () => { cFreed++; } });
  all.set(A, a).set(B, b).set(C, c);

  await a.sharing.shareProfile("max", true, null);
  await settle(a, b, c);
  const bProfile = b.config.raw().profiles[0];
  const cProfile = c.config.raw().profiles[0];

  // B claims the single slot and runs for 10 minutes: 2m heartbeats keep the lease alive on Host A!
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bProfile, "b-long"), { ok: true });
  for (let i = 0; i < 5; i++) {
    await time.adjust(2 * 60_000);
    await new Promise((r) => setImmediate(r));
  }
  assert.equal(a.sharing.remoteActive("max"), 1, "active borrower lease stays alive past 10m via 2m heartbeats");
  assert.deepEqual(await c.sharing.claimBorrowedSlot(cProfile, "c-blocked"), { ok: false, capped: true, active: 1, cap: 1, protection: false });

  // Simulate B crashing (closing without releasing): after 5m lease TTL, Host A expires B's slot and wakes C!
  await b.sharing.close();
  const prevHostFreed = hostFreed;
  const prevCFreed = cFreed;
  await time.adjust(5 * 60_000 + 1_000);
  await until(() => a.sharing.remoteActive("max") === 0, "crashed borrower slot expires after 5m TTL");
  await until(() => c.sharing.remoteActive(cProfile.id) === 0, "C notified after expiry");
  assert.ok(hostFreed > prevHostFreed);
  assert.ok(cFreed > prevCFreed);

  // C claims the slot; simulate C cold-restarting (sending empty slotRenew) -> immediately frees slot without waiting 5m!
  assert.deepEqual(await c.sharing.claimBorrowedSlot(cProfile, "c-crash"), { ok: true });
  assert.equal(a.sharing.remoteActive("max"), 1);
  await a.sharing.handle(C, { method: "share.slotRenew", active: [] });
  assert.equal(a.sharing.remoteActive("max"), 0, "empty slotRenew from restarted peer clears stale slots immediately");
  // Drop local in-memory record on C to match the simulated cold restart before claiming the next session.
  c.sharing.releaseBorrowedSlot("c-crash");

  // Re-claim on C, then simulate Host A restarting (new slotEpoch pushed) -> C automatically re-registers its active slot!
  assert.deepEqual(await c.sharing.claimBorrowedSlot(cProfile, "c-live"), { ok: true });
  const a2 = station(cloud, A, () => all, a.config.raw().profiles, undefined, { clock: time.clock });
  all.set(A, a2);
  assert.equal(a2.sharing.remoteActive("max"), 0, "restarted host begins with empty slot table");
  await c.sharing.handle(A, { method: "share.slots", id: cProfile.share.id, active: 0, cap: 1, slotEpoch: "new-epoch" });
  await until(() => a2.sharing.remoteActive("max") === 1, "borrower re-registers active slot when host epoch changes");

  await a.sharing.close();
  await a2.sharing.close();
  await c.sharing.close();
});

test("cross-station concurrency slots: a borrower refused as full is told when the slot opens, though the host never got to tell it of the share", async () => {
  const C = "c".repeat(64);
  const cloud = new FakeCloud();
  cloud.peers = [{ id: A, name: "host" }, { id: B, name: "peer-b" }, { id: C, name: "peer-c" }];
  const time = testClock();
  const all = new Map<string, Station>();
  let cFreed = 0;
  const a = station(cloud, A, () => all, [{ ...SUB, maxConcurrentSessions: 1 }], undefined, { clock: time.clock });
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  const c = station(cloud, C, () => all, [], undefined, { clock: time.clock, onSlotFreed: () => { cFreed++; } });
  all.set(A, a).set(B, b).set(C, c);
  await a.sharing.shareProfile("max", true, null);
  await settle(a, b, c);
  const bProfile = b.config.raw().profiles[0];
  const cProfile = c.config.raw().profiles[0];
  // The host's tell to C failed (C had not admitted it yet): C holds its copy, the host does not count it as told.
  const hosted = (a.sharing as unknown as { readState(): { hosted: Record<string, { told: Record<string, number> }> } }).readState().hosted;
  delete hosted[cProfile.share.id]!.told[C];

  assert.deepEqual(await b.sharing.claimBorrowedSlot(bProfile, "b-1"), { ok: true });
  assert.deepEqual(await c.sharing.claimBorrowedSlot(cProfile, "c-1"), { ok: false, capped: true, active: 1, cap: 1, protection: false });
  assert.equal(c.sharing.remoteActive(cProfile.id), 1, "C knows the account full");
  b.sharing.releaseBorrowedSlot("b-1");
  // (no reconcile: one would tell C of the share again, and its copy's read would carry the count)
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
  assert.equal(c.sharing.remoteActive(cProfile.id), 0, "C told the slot opened");
  assert.ok(cFreed > 0, "C woken to start what waited");

  await a.sharing.close();
  await b.sharing.close();
  await c.sharing.close();
});

test("cross-station concurrency slots: older host refusing share.slotClaim falls back cleanly, and sibling profiles share one accountKey cap", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const a = station(
    cloud,
    A,
    () => all,
    [
      { ...SUB, id: "p1", name: "Sub 1", maxConcurrentSessions: 2 },
      { ...SUB, id: "p2", name: "Sub 2" },
    ],
    undefined,
    {
      clock: time.clock,
      accountKey: () => "account:shared@example.com",
      accountCap: () => 2,
    },
  );
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(A, a).set(B, b);

  await a.sharing.shareProfile("p1", true, null);
  await a.sharing.shareProfile("p2", true, null);
  await settle(a, b);
  const bp1 = b.config.raw().profiles.find((p: any) => p.name === "Sub 1");
  const bp2 = b.config.raw().profiles.find((p: any) => p.name === "Sub 2");
  // p2 has no local maxConcurrentSessions, but host reported hostCap=2 via sibling accountKey!
  assert.equal(b.sharing.needsRemoteSlot(bp2), true);
  assert.equal(b.sharing.remoteCap(bp2.id), 2);
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bp1, "s1"), { ok: true });
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bp2, "s2"), { ok: true });
  // 3rd session on either sibling profile is rejected at 2/2!
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bp1, "s3"), { ok: false, capped: true, active: 2, cap: 2, protection: false });

  // Older host answering Refused("unknown share request share.slotClaim") falls back without throwing.
  const origAsk = (b.sharing as any).deps.ask;
  (b.sharing as any).deps.ask = async (_to: string, _ws: string | null, req: any) => {
    if (req?.method === "share.slotClaim") throw new Refused("unknown share request share.slotClaim");
    return origAsk(_to, _ws, req);
  };
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bp1, "s-old-host"), { ok: true, fallback: true });
  assert.equal(b.sharing.needsRemoteSlot(bp1), false);
  assert.equal(b.sharing.needsRemoteSlot(bp2), false);
  assert.equal(b.sharing.remoteCap(bp2.id), 2);
  const restricted = { ...bp1, modelPolicy: "allowlist", allowedModels: ["opus"] };
  assert.equal(b.sharing.needsRemoteSlot(restricted), true);
  await assert.rejects(b.sharing.claimBorrowedSlot(restricted, "strict"), /disabled on its host/);

  (b.sharing as any).deps.ask = origAsk;
  b.sharing.releaseBorrowedSlot("s1");
  b.sharing.releaseBorrowedSlot("s2");
  await b.sharing.handle(A, { method: "share.slots", id: bp1.share.id, active: 0, cap: 2, slotEpoch: "upgraded" });
  assert.equal(b.sharing.needsRemoteSlot(bp2), true);

  await a.sharing.close();
  await b.sharing.close();
});

test("cross-station concurrency slots: a host slow to answer share.slotClaim does not hold the turn, and its late slot is given back once the turn ended", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [{ ...SUB, id: "p1", name: "Sub 1", maxConcurrentSessions: 2 }], undefined, { clock: time.clock });
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("p1", true, null);
  await settle(a, b);
  const bp = b.config.raw().profiles.find((p: any) => p.name === "Sub 1");
  assert.equal(b.sharing.needsRemoteSlot(bp), true);

  // The host takes the claim but its answer is held back, as a host reconnecting after an update holds it.
  const origAsk = (b.sharing as any).deps.ask;
  const held: (() => void)[] = [];
  const sent: string[] = [];
  (b.sharing as any).deps.ask = (to: string, ws: string | null, req: any) => {
    sent.push(req?.method);
    if (req?.method !== "share.slotClaim") return origAsk(to, ws, req);
    // The claim itself reaches the host only later, after the turn's release.
    return new Promise((resolve, reject) => held.push(() => origAsk(to, ws, req).then(resolve, reject)));
  };
  const claim = b.sharing.claimBorrowedSlot(bp, "s-slow");
  await time.begun(1);
  await time.adjust(3000);
  assert.deepEqual(await claim, { ok: true, fallback: true }, "the turn starts under the local cap after 3 s");
  assert.equal(b.sharing.hasBorrowedSlot("s-slow"), true);
  assert.equal(b.sharing.isHostUnreachable(bp), false, "a slow host is not marked unreachable");
  assert.equal(b.sharing.needsRemoteSlot(bp), true, "a slow answer does not prove the host lacks slots");

  // The turn ends before the host's answer comes; the late slot is given back.
  b.sharing.releaseBorrowedSlot("s-slow");
  const releases = sent.filter((m) => m === "share.slotRelease").length;
  held.shift()!();
  await settle(a, b);
  assert.equal(sent.filter((m) => m === "share.slotRelease").length, releases + 1, "the late claim is released");
  assert.equal(b.sharing.hasBorrowedSlot("s-slow"), false);
  (b.sharing as any).deps.ask = origAsk;
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bp, "s-a"), { ok: true });
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bp, "s-b"), { ok: true }, "no slot was left held on the host");

  // A claim stuck on the host's old connection fails late, after the host answered a newer claim: it stays reachable.
  let failLate: (() => void) | undefined;
  (b.sharing as any).deps.ask = (to: string, ws: string | null, req: any) => {
    if (req?.method === "share.slotClaim" && failLate === undefined) return new Promise((_, reject) => (failLate = () => reject(new Error("peer request timed out"))));
    return origAsk(to, ws, req);
  };
  const stuck = b.sharing.claimBorrowedSlot(bp, "s-stuck");
  await time.begun(2);
  await time.adjust(3000);
  assert.deepEqual(await stuck, { ok: true, fallback: true });
  b.sharing.releaseBorrowedSlot("s-a");
  b.sharing.releaseBorrowedSlot("s-b");
  await settle(a, b);
  assert.deepEqual(await b.sharing.claimBorrowedSlot(bp, "s-new"), { ok: true });
  failLate!();
  await new Promise((r) => setImmediate(r));
  assert.equal(b.sharing.isHostUnreachable(bp), false, "a late failure older than the host's last answer does not mark it unreachable");

  await a.sharing.close();
  await b.sharing.close();
});

test("Copilot reuses its in-memory grant while the host is offline and evicts it on unsharing", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  let exchanges = 0;
  const api = "https://api.individual.githubcopilot.com";
  const host = station(cloud, A, () => all, [{ ...SUB, runtime: "copilot", env: { COPILOT_GITHUB_TOKEN: "gho_host", GH_TOKEN: "other", gh_token: "lower", COPILOT_PROVIDER_API_KEY: "sk-host" } }], undefined, {
    copilotExchange: async (url, init) => {
      exchanges++;
      assert.equal(url, "https://api.github.com/copilot_internal/v2/token");
      assert.equal(init?.headers?.authorization, "Bearer gho_host");
      return Response.json({ token: "expiring", expires_at: Math.floor(Date.now() / 1000) + 1200, endpoints: { api } });
    },
  });
  const borrower = station(cloud, B, () => all);
  all.set(A, host).set(B, borrower);
  await host.sharing.shareProfile("max", true, [B]);
  await settle(host, borrower);
  const copy = borrower.config.raw().profiles[0];
  assert.equal(copy.share.borrowed, true);
  assert.deepEqual(copy.env, {});
  const [one, two] = await Promise.all([borrower.sharing.lendCopilot(copy), borrower.sharing.lendCopilot(copy)]);
  assert.deepEqual(one, two);
  assert.equal(one.token, "expiring");
  assert.equal(exchanges, 1);
  all.delete(A);
  const invalidate = { method: "share.copilotInvalidate", id: copy.share.id };
  await borrower.sharing.handle("c".repeat(64), invalidate);
  assert.deepEqual(await borrower.sharing.lendCopilot(copy), one, "another peer cannot evict a grant");
  await borrower.sharing.handle(A, invalidate);
  await assert.rejects(borrower.sharing.lendCopilot(copy), "the issuer evicted the grant while offline");
  all.set(A, host);
  await host.sharing.shareProfile("max", false, null);
  await settle(host, borrower);
  await assert.rejects(borrower.sharing.lendCopilot(copy));
  assert.equal(exchanges, 1);
});

test("Copilot renews before expiry and never reuses a lease after an account change", async () => {
  const api = "https://api.githubcopilot.com";
  let count = 0;
  const exchange = async () => Response.json({ token: "lease-" + ++count, endpoints: { api }, expires_at: 900 + count * 100 });
  const leases = new CopilotLeases();
  assert.equal((await leases.get("p", "first", 0, exchange)).token, "lease-1");
  assert.equal((await leases.get("p", "first", 940_000, exchange)).token, "lease-2");
  assert.equal((await leases.get("p", "second", 940_000, exchange)).token, "lease-3");
  assert.throws(() => readCopilotLease({ api: "https://notgithubcopilot.com", token: "x", expiresAt: 100 }, 0));
  assert.throws(() => readCopilotLease({ api, token: "x", expiresAt: 100 }, 100));
});

test("Copilot expiry, transport loss, host denial, and invalidation during renewal", async () => {
  const cache = new BorrowedCopilotLeases();
  let at = 0;
  const now = () => at;
  const lease = { token: "one", expiresAt: 80_000, api: "https://api.githubcopilot.com" };
  const offline = async () => { throw new NoLink("offline"); };
  assert.equal(await cache.get("s", now, async () => lease), lease);
  at = 30_000;
  assert.equal(await cache.get("s", now, offline), lease);
  at = lease.expiresAt;
  await assert.rejects(cache.get("s", now, offline), /offline/);
  at = 0;
  await cache.get("s", now, async () => lease);
  await assert.rejects(cache.get("s", now, offline, lease.token), /offline/);
  // A delayed 401 for an older request must not replace the most recently refused token.
  await assert.rejects(cache.get("s", now, async (rejected) => {
    assert.equal(rejected, lease.token);
    return lease;
  }, "older"), /refused/);
  const next = { ...lease, token: "two" };
  await cache.get("s", now, async () => next);
  at = 30_000;
  await assert.rejects(cache.get("s", now, async () => { throw new Refused("revoked"); }), /revoked/);
  await assert.rejects(cache.get("s", now, offline), /offline/);
  const pending = Promise.withResolvers<typeof lease>();
  const renewal = cache.get("s", now, () => pending.promise);
  cache.forget("s");
  pending.resolve(next);
  await assert.rejects(renewal, /no longer available/);
});

test("the Copilot host replaces a rejected token even when it has time left", async () => {
  const leases = new CopilotLeases();
  let count = 0;
  const exchange = async () => Response.json({ token: "lease-" + ++count, endpoints: { api: "https://api.githubcopilot.com" }, expires_at: 1000 });
  const first = await leases.get("p", "login", 0, exchange);
  const second = await leases.get("p", "login", 0, exchange, first.token);
  assert.notEqual(second.token, first.token);
  assert.deepEqual(await leases.get("p", "login", 0, exchange, first.token), second);
});

test("an unanswered peer hanging outbound share notifications never blocks quota resets between reachable stations", async () => {
  const D = "d".repeat(64);
  const cloud = new FakeCloud();
  cloud.peers = [...cloud.peers, { id: D, name: "wedged" }];
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Pro", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const received: boolean[] = [];
  const a = station(cloud, A, () => all, [CODEX]);
  const b = station(cloud, B, () => all, [KEY], undefined, {
    profileChanged: async (_id, reset) => {
      received.push(reset);
    },
  });
  all.set(A, a).set(B, b);
  mkdirSync(join(a.data, "homes", "plus"), { recursive: true });
  writeFileSync(join(a.data, "homes", "plus", "auth.json"), JSON.stringify({ tokens: { access_token: "a", refresh_token: "r" } }));
  await a.sharing.shareProfile("plus", true, null);
  await b.sharing.shareProfile("deepseek", true, null);
  // Wait for A and B to sync with each other while D was simply absent.
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all([a.sharing.reconcile(), b.sharing.reconcile()]);
  }

  // Now D hangs indefinitely in-flight on both A and B (simulating a wedged 30s mesh timeout).
  const hungOnD = Promise.withResolvers<void>();
  const enteredA = Promise.withResolvers<void>();
  const enteredB = Promise.withResolvers<void>();
  for (const [st, entered] of [[a, enteredA], [b, enteredB]] as const) {
    const deps = (st.sharing as any).deps;
    const origAsk = deps.ask;
    deps.ask = async (to: string, ws: string | null, request: any) => {
      if (to === D) {
        entered.resolve();
        await hungOnD.promise;
        throw new Error("peer request timed out");
      }
      return origAsk(to, ws, request);
    };
  }

  // Bump another share on A and B so both enter an in-flight RPC to D and stay blocked on `hungOnD`.
  writeFileSync(join(a.data, "homes", "plus", "auth.json"), JSON.stringify({ tokens: { access_token: "a2", refresh_token: "r" } }));
  await b.config.updateSoon((raw: any) => {
    raw.profiles[0].name = "DeepSeek Renamed";
  });
  void a.sharing.reconcile();
  void b.sharing.reconcile();
  await Promise.all([enteredA.promise, enteredB.promise]);
  received.length = 0;

  // Redeem a quota reset on A while BOTH A and B have in-flight outbound RPCs stuck on D:
  // B must receive `share.changed`, pull `share.get`, and invoke `profileChanged(..., true)` without waiting on D.
  await a.sharing.quotaReset("plus", "reset-while-d-hung");
  await until(() => received.includes(true), "borrower receives reset while third peer hangs");
  assert.deepEqual(received, [true]);

  hungOnD.resolve();
  await Promise.all([a.sharing.reconcile(), b.sharing.reconcile()]);
  await a.sharing.close();
  await b.sharing.close();
});

test("lend failure on unreachable host throws ShareNotLent, notifies borrowUnavailable, and claimBorrowedSlot short-circuits while unreachable", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const unavailable: string[] = [];
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all, [], undefined, {
    clock: time.clock,
    borrowUnavailable: (id: string) => unavailable.push(id),
  } as any);
  all.set(A, a).set(B, b);

  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const borrowed = b.config.raw().profiles[0];
  assert.ok(borrowed?.share?.borrowed === true);
  assert.equal(b.sharing.isHostUnreachable(borrowed), false);

  // Host disappears before any token was lent.
  all.delete(A);
  let thrown: unknown;
  try {
    await b.sharing.lendClaude(borrowed);
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown instanceof ShareNotLent, "throws ShareNotLent for failover");
  assert.ok(!(thrown instanceof RenewRefused), "ShareNotLent is not a login revocation");
  assert.equal((thrown as ShareNotLent).profileId, borrowed.id);
  assert.deepEqual(unavailable, [borrowed.id]);
  assert.equal(b.sharing.isHostUnreachable(borrowed), true);

  // claimBorrowedSlot short-circuits without sending an RPC while host is known unreachable.
  let slotAsks = 0;
  const origAsk = (b.sharing as any).deps.ask;
  (b.sharing as any).deps.ask = async (to: string, ws: string | null, req: any) => {
    if (req?.method === "share.slotClaim") slotAsks++;
    return origAsk(to, ws, req);
  };
  const slot = await b.sharing.claimBorrowedSlot(borrowed, "sess-1");
  assert.equal(slot.ok, true);
  assert.equal((slot as any).fallback, true);
  assert.equal(slotAsks, 0, "skips RPC timeout while host is already unreachable");

  await a.sharing.close();
  await b.sharing.close();
});

test("FB-98: any answer from a host that had not answered rechecks what is borrowed from it, once, naming that host", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const rechecked: (string | undefined)[] = [];
  let changes = 0;
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock, recheck: (host?: string) => rechecked.push(host), changed: () => { changes++; } } as any);
  all.set(A, a).set(B, b);
  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const borrowed = b.config.raw().profiles[0];
  assert.ok(borrowed?.share?.borrowed === true);

  const flap = async (answer: () => Promise<unknown>, what: string) => {
    all.delete(A);
    await assert.rejects(() => b.sharing.status(borrowed));
    assert.equal(b.sharing.isHostUnreachable(borrowed), true);
    all.set(A, a);
    rechecked.length = 0;
    const before = changes;
    await answer();
    assert.equal(b.sharing.isHostUnreachable(borrowed), false, `${what} clears unreachable`);
    assert.deepEqual(rechecked, [A], `${what} rechecks the host's borrowed accounts`);
    assert.ok(changes > before, `${what} tells the overview`);
    // Already reachable: no further recheck.
    await answer();
    assert.deepEqual(rechecked, [A], `${what} again rechecks nothing more`);
  };
  await flap(() => b.sharing.status(borrowed), "share.status");
  await flap(() => b.sharing.lendClaude(borrowed), "share.lend");
  await a.sharing.close();
  await b.sharing.close();
});

test("FB-98: retries after a host that did not answer back off to 5 minutes at most", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(B, b);
  const s = b.sharing as any;
  for (let i = 0; i < 12; i++) {
    s.scheduleRetry();
    s.retry?.();
    s.retry = null;
  }
  assert.equal(s.retryMs, 5 * 60_000);
  await b.sharing.close();
});

test("disabled hosted subscription refuses share.lend and share.slotClaim without borrower fallback", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [{ ...SUB, maxConcurrentSessions: 2 }], undefined, { clock: time.clock });
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(A, a).set(B, b);

  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const copy = b.config.raw().profiles[0];
  assert.equal((await b.sharing.lendClaude(copy)).token, "token-of-max");

  // Host disables the profile in config.json; even before reconcile reaches B, lend and slotClaim are refused without fallback.
  a.lent.length = 0;
  a.config.update((raw) => {
    raw.profiles[0].enabled = false;
  });
  await assert.rejects(() => b.sharing.claimBorrowedSlot(copy, "s-disabled"), /disabled on its host/);
  assert.equal(b.sharing.hasBorrowedSlot("s-disabled"), false);
  await assert.rejects(() => b.sharing.lendClaude(copy, "token-of-max"), (e: Error) => !/token-of-max/.test(e.message));
  assert.deepEqual(a.lent, []);
  await settle(a, b);
  assert.equal(b.config.raw().profiles[0].enabled, false);
  assert.equal(b.config.raw().profiles[0].share.hostOff, true);
  assert.equal(b.sharing.profileView(b.config.raw().profiles[0])?.pausable, undefined);

  await a.sharing.close();
  await b.sharing.close();
});

test("HOST_DISABLED evicts borrowed Codex and Agy logins on disk so a later offline retry cannot reuse them", async () => {
  const cloud = new FakeCloud();
  const all = new Map<string, Station>();
  const CODEX = { id: "plus", name: "ChatGPT Plus", runtime: "codex", access: { kind: "subscription" }, home: "homes/plus", env: {} };
  const AGY = { id: "gem", name: "Google AI Pro", runtime: "agy", access: { kind: "subscription" }, home: "homes/gem", env: {} };
  const a = station(cloud, A, () => all, [CODEX, AGY]);
  const b = station(cloud, B, () => all);
  all.set(A, a).set(B, b);

  const jwt = (claims: object) => ["{}", JSON.stringify(claims), "s"].map((p) => Buffer.from(p).toString("base64url")).join(".");
  mkdirSync(join(a.data, "homes", "plus"), { recursive: true });
  writeFileSync(join(a.data, "homes", "plus", "auth.json"), JSON.stringify({ tokens: { id_token: "id", access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 2 * 86400 }), account_id: "acct", refresh_token: "r" } }));
  const agyHostHome = join(a.data, "homes", "gem");
  mkdirSync(join(agyHostHome, "agy", ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(agyHostHome), JSON.stringify({ token: { access_token: "agy-live", token_type: "Bearer", refresh_token: "r", expiry: new Date(Date.now() + 57 * 60_000).toISOString(), expires_in: 3599 }, auth_method: "consumer", id_token_email: "lin@example.com" }));

  await a.sharing.shareProfile("plus", true, null);
  await a.sharing.shareProfile("gem", true, null);
  await settle(a, b);
  const cxCopy = b.config.raw().profiles.find((p: any) => p.runtime === "codex");
  const agyCopy = b.config.raw().profiles.find((p: any) => p.runtime === "agy");
  const cxHome = join(b.data, cxCopy.home);
  const agyHome = join(b.data, agyCopy.home);

  // Borrow both while enabled -> files written on B's disk.
  await b.sharing.lendCodex({ ...cxCopy, home: cxHome }, false);
  await b.sharing.lendAgy({ ...agyCopy, home: agyHome }, false);
  assert.equal(existsSync(join(cxHome, "auth.json")), true);
  assert.equal(existsSync(agyToken(agyHome)), true);

  // Host disables both profiles in config.json without reconcile reaching B yet.
  a.config.update((raw) => {
    for (const p of raw.profiles) p.enabled = false;
  });
  await assert.rejects(() => b.sharing.lendCodex({ ...cxCopy, home: cxHome }, false), /未能借出/);
  await assert.rejects(() => b.sharing.lendAgy({ ...agyCopy, home: agyHome }, false), /未能借出/);
  assert.equal(existsSync(join(cxHome, "auth.json")), false, "HOST_DISABLED must remove borrowed Codex auth.json");
  assert.equal(existsSync(agyToken(agyHome)), false, "HOST_DISABLED must remove borrowed Agy oauth token");

  // Host then goes offline before reconcile pushes hostOff: transient failures must not fall back to the removed files.
  all.delete(A);
  await assert.rejects(() => b.sharing.lendCodex({ ...cxCopy, home: cxHome }, false), /未能借出/);
  await assert.rejects(() => b.sharing.lendAgy({ ...agyCopy, home: agyHome }, false), /未能借出/);

  await a.sharing.close();
  await b.sharing.close();
});

test("reconcile backs off instead of spinning on disk write failures, preserves mid-flight share updates, and deduplicates unchanged state.json writes", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [KEY]);
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(A, a).set(B, b);

  // Watch config + start B so real ConfigFile.updateSoon -> config.listen -> reconcile() runs just like production.
  const realConfigPath = b.config.path;
  const blocker = join(b.data, "not-a-dir");
  writeFileSync(blocker, "x");
  b.config.watch();
  b.sharing.start();
  try {
    await b.sharing.reconcile();

    let getCalls = 0;
    let failHome = false;
    const origAsk = (b.sharing as any).deps.ask;
    (b.sharing as any).deps.ask = async (to: string, ws: string | null, req: any) => {
      if (req?.method === "share.get") {
        getCalls++;
        // Safety valve so an unfixed spin loop fails fast instead of hanging the test runner.
        if (getCalls > 10) {
          (b.config as any).path = realConfigPath;
          failHome = false;
        }
      }
      return origAsk(to, ws, req);
    };

    // Inject disk write failure at the real writePrivateSoon layer (ConfigFile.updateSoon still runs edit + memory update + tell()).
    (b.config as any).path = join(blocker, "config.json");

    // 1) Host shares profile -> B hears share.changed and tries to pull + placeProfile -> real ConfigFile.updateSoon fails on disk.
    //    Must NOT spin in kickBorrowedHost while (lane.again); must settle after 1 attempt and wait for RETRY_MS.
    await a.sharing.shareProfile("deepseek", true, null);
    await settle(a);
    await until(() => getCalls >= 1, "B attempted share.get");
    await (b.sharing as any).waitLanes();
    assert.equal(getCalls, 1, `expected 1 share.get attempt before backoff under config write failure, got ${getCalls}`);
    assert.equal(b.config.raw().profiles.length, 1, "real ConfigFile.updateSoon updated in-memory config before disk write failed");
    assert.equal(JSON.parse(readFileSync(realConfigPath, "utf8")).profiles.length, 0, "config.json on disk remained unchanged while write failed");

    // 2) Advancing fake clock by RETRY_MS (60s) retries once; still failing on disk -> still 1 attempt (total 2), no spin.
    await time.adjust(60_000);
    await until(() => getCalls >= 2, "B retried share.get after 60s backoff");
    await (b.sharing as any).waitLanes();
    assert.equal(getCalls, 2, `expected 1 retry after 60s backoff, got ${getCalls}`);
    assert.equal(JSON.parse(readFileSync(realConfigPath, "utf8")).profiles.length, 0, "disk still unchanged on second failed write");

    // 3) Also test zero-progress guard when an external config.listen fires during a failing placedHome (disk full on mkdir).
    (b.config as any).path = realConfigPath;
    failHome = true;
    const origPlacedHome = (b.sharing as any).placedHome.bind(b.sharing);
    (b.sharing as any).placedHome = async (home: string | null) => {
      if (failHome) {
        // Simulate an unrelated config change waking reconcile() mid-flight before mkdir fails.
        (b.config as any).tell();
        throw Object.assign(new Error("ENOSPC: no space left on device, mkdir '...'"), { code: "ENOSPC" });
      }
      return origPlacedHome(home);
    };
    await time.adjust(120_000);
    await until(() => getCalls >= 3, "B retried share.get after 120s backoff");
    await (b.sharing as any).waitLanes();
    assert.equal(getCalls, 3, `expected zero-progress failure in placedHome to stop after 1 attempt, got ${getCalls}`);

    // 4) Once disk space returns, next scheduled retry succeeds and persists the borrowed profile to disk.
    failHome = false;
    await time.adjust(240_000);
    await settle(b);
    assert.equal(getCalls, 4);
    assert.equal(b.config.raw().profiles.length, 1);
    assert.equal(b.config.raw().profiles[0].share.borrowed, true);
    assert.equal(JSON.parse(readFileSync(realConfigPath, "utf8")).profiles.length, 1, "recovered retry persisted borrowed profile to config.json");

    // 5) Repeated no-op reconciles do not rewrite unchanged state.json.
    await b.sharing.stateWritten();
    const stateFile = (b.sharing as any).stateFile;
    assert.ok(stateFile, "stateFile initialized");
    let stateWrites = 0;
    const origWrite = stateFile.write.bind(stateFile);
    stateFile.write = (text: string) => {
      stateWrites++;
      return origWrite(text);
    };
    await b.sharing.reconcile();
    await b.sharing.reconcile();
    await b.sharing.stateWritten();
    assert.equal(stateWrites, 0, `expected 0 state.json writes on no-op reconciles, got ${stateWrites}`);
  } finally {
    (b.config as any).path = realConfigPath;
    b.config.unwatch();
    await a.sharing.close();
    await b.sharing.close();
  }
});

test("mid-flight share.changed for another share on the same host is not swallowed when an earlier pull fails", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const SECOND = { ...KEY, id: "second", name: "Second", home: "homes/second" };
  const a = station(cloud, A, () => all, [KEY, SECOND]);
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(A, a).set(B, b);
  b.sharing.start();
  await b.sharing.reconcile();

  let releaseFirstFail!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    let firstShareId: string | null = null;
    let firstBlocked = false;
    const origAsk = (b.sharing as any).deps.ask;
    (b.sharing as any).deps.ask = async (to: string, ws: string | null, req: any) => {
      if (req?.method === "share.get") {
        if (firstShareId === null) firstShareId = String(req.id);
        if (req.id === firstShareId) {
          if (!firstBlocked) {
            firstBlocked = true;
            resolve();
            await new Promise<void>((r) => { releaseFirstFail = r; });
          }
          throw new Error("simulated first share pull failure");
        }
      }
      return origAsk(to, ws, req);
    };
  });

  // 1) Share first profile: B enters share.get for share 1 and blocks.
  await a.sharing.shareProfile("deepseek", true, null);
  const id1 = a.config.raw().profiles.find((p: any) => p.id === "deepseek").share.id as string;
  await settle(a);
  await firstEntered;

  // 2) While share 1's pull is in flight, hold B's syncLocal behind a gate and deliver share 2 from the same host.
  let releaseSyncLocal!: () => void;
  let holdNextSyncLocal = true;
  const origSyncLocalOnce = (b.sharing as any).syncLocalOnce.bind(b.sharing);
  (b.sharing as any).syncLocalOnce = async () => {
    if (holdNextSyncLocal) {
      holdNextSyncLocal = false;
      await new Promise<void>((r) => { releaseSyncLocal = r; });
    }
    return origSyncLocalOnce();
  };
  await a.sharing.shareProfile("second", true, null);
  const id2 = a.config.raw().profiles.find((p: any) => p.id === "second").share.id as string;
  await settle(a);
  assert.ok(id1 && id2 && id1 !== id2);

  // 3) Share 1 fails first (lane exits and records hostFailedSeq) BEFORE share 2's syncLocal finishes and calls kickAllLanes.
  releaseFirstFail();
  await until(() => !(b.sharing as any).hostLanes.has(A), "failing lane exited before second reconcile finished syncLocal");
  releaseSyncLocal();
  await (b.sharing as any).waitLanes();

  // Share 2 must have been pulled and placed immediately without waiting for RETRY_MS!
  assert.equal(b.config.raw().profiles.some((p: any) => p.share?.id === id2), true, "second share placed immediately without waiting for backoff");

  await a.sharing.close();
  await b.sharing.close();
});

test("partial RPC failure (quotaReset fails while share.version matches on already-checked profile) does not spin under concurrent wakeups", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const a = station(cloud, A, () => all, [SUB]);
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(A, a).set(B, b);
  b.sharing.start();

  await a.sharing.shareProfile("max", true, null);
  await settle(a, b);
  const borrowed = b.config.raw().profiles[0];
  assert.ok(borrowed?.share?.borrowed === true);

  let resetCalls = 0;
  let versionCalls = 0;
  let firedWakeups = false;
  const origAsk = (b.sharing as any).deps.ask;
  (b.sharing as any).deps.ask = async (to: string, ws: string | null, req: any) => {
    if (req?.method === "share.quotaReset") {
      resetCalls++;
      if (!firedWakeups) {
        firedWakeups = true;
        // Inject 5 concurrent wakeups while quotaReset is failing; clock does NOT advance.
        for (let i = 0; i < 5; i++) (b.config as any).tell();
      }
      throw new Error("quotaReset temporarily refused");
    }
    if (req?.method === "share.version") {
      versionCalls++;
    }
    return origAsk(to, ws, req);
  };

  await b.sharing.quotaReset(borrowed.id, "reset-k1");
  await until(() => resetCalls >= 1, "quotaReset attempted");
  await (b.sharing as any).waitLanes();
  assert.equal(resetCalls, 1, `expected 1 quotaReset attempt before backoff, got ${resetCalls}`);
  assert.equal(versionCalls, 1, `expected 1 share.version call before backoff, got ${versionCalls}`);

  await a.sharing.close();
  await b.sharing.close();
});

test("queued newer generation still runs when an in-flight lane throws to outer catch, and statusUpdated advances outbound generation", async () => {
  const cloud = new FakeCloud();
  const time = testClock();
  const all = new Map<string, Station>();
  const SECOND = { ...KEY, id: "second", name: "Second", home: "homes/second" };
  const a = station(cloud, A, () => all, [KEY, SECOND]);
  const b = station(cloud, B, () => all, [], undefined, { clock: time.clock });
  all.set(A, a).set(B, b);
  b.sharing.start();
  await b.sharing.reconcile();

  // 1) Inbound: old pass throws out of runBorrowedHostOnce AFTER a newer share.changed has already finished syncLocal
  //    and set lane.again = true on the running host lane.
  let releaseThrow!: () => void;
  let throwCount = 0;
  const origRunHost = (b.sharing as any).runBorrowedHostOnce.bind(b.sharing);
  const firstEntered = new Promise<void>((resolve) => {
    (b.sharing as any).runBorrowedHostOnce = async (host: string) => {
      if (host === A && throwCount === 0) {
        throwCount++;
        resolve();
        await new Promise<void>((r) => { releaseThrow = r; });
        throw new Error("simulated outer drop failure");
      }
      return origRunHost(host);
    };
  });

  await a.sharing.shareProfile("deepseek", true, null);
  await settle(a);
  await firstEntered;

  // Deliver second share and wait until its syncLocal -> kickAllLanes has set lane.again = true while lane 1 is still blocked.
  await a.sharing.shareProfile("second", true, null);
  const id2 = a.config.raw().profiles.find((p: any) => p.id === "second").share.id as string;
  await settle(a);
  await until(() => (b.sharing as any).hostLanes.get(A)?.again === true, "second share queued again=true on active host lane");

  // Release the throwing pass: catch must continue for the queued newer generation instead of breaking.
  releaseThrow();
  await (b.sharing as any).waitLanes();
  assert.equal(b.config.raw().profiles.some((p: any) => p.share?.id === id2), true, "second share placed immediately after outer catch");

  // 2) Outbound: statusUpdated bumps hosted.version and outboundChangeSeq while v1 notification is failing,
  //    so v2 is delivered immediately before the retry timer fires.
  a.sharing.start();
  await a.sharing.reconcile();
  let releaseV1Fail!: () => void;
  const seenVersions: number[] = [];
  const origAskA = (a.sharing as any).deps.ask;
  const v1InFlight = new Promise<void>((resolve) => {
    let blockedV1 = false;
    (a.sharing as any).deps.ask = async (to: string, ws: string | null, req: any) => {
      if (to === B && req?.method === "share.changed") {
        seenVersions.push(Number(req.version));
        if (!blockedV1) {
          blockedV1 = true;
          resolve();
          await new Promise<void>((r) => { releaseV1Fail = r; });
          throw new Error("transient outbound failure on v1");
        }
      }
      return origAskA(to, ws, req);
    };
  });

  // Trigger a hosted status update v(n), fail it in flight, then bump via statusUpdated to v(n+1) while v(n) is blocked.
  a.sharing.statusUpdated("deepseek");
  await v1InFlight;
  a.sharing.statusUpdated("deepseek");
  await until(() => (a.sharing as any).peerLanes.get(B)?.again === true, "newer statusUpdated queued again=true on outbound lane");
  releaseV1Fail();
  await (a.sharing as any).waitLanes();

  assert.ok(seenVersions.length >= 2 && seenVersions[seenVersions.length - 1]! > seenVersions[0]!, `expected newer statusUpdated version to be sent immediately without backoff, saw ${JSON.stringify(seenVersions)}`);

  await a.sharing.close();
  await b.sharing.close();
});

test("a login that cannot be shared says why with the code of its words, and the words as they were", () => {
  const sub = (runtime: string) => ({ id: "p", runtime, access: { kind: "subscription" } });
  const cases: [any, string, string][] = [
    [sub("grok"), "a SuperGrok subscription cannot be shared with other stations yet", "SuperGrok"],
    [sub("cursor"), "a Cursor account cannot be shared with other stations yet", "Cursor"],
    [sub("devin"), "a Devin account cannot be shared with other stations yet", "Devin"],
    [sub("kiro"), "a Kiro account cannot be shared with other stations yet", "Kiro"],
    [{ id: "p", runtime: "pi", access: { kind: "subscription" } }, "a Google AI Ultra sign-in cannot be shared with other stations yet", "Google AI Ultra"],
    [{ id: "p", access: { kind: "api-provider", provider: "kimi-code", login: true } }, "a Kimi Code sign-in cannot be shared with other stations yet", "Kimi Code"],
  ];
  for (const [profile, text, name] of cases) {
    assert.deepEqual(whyNotShared(profile), { text, code: { key: "station.refused.share.notYet", args: { name } } });
    assert.equal(shareRefusal(profile), text);
  }
  const served = whyNotShared({ id: "p", runtime: "claude", access: { kind: "api-provider", provider: "portato" } });
  assert.deepEqual(served, { text: "a model server this station runs serves this station's sessions alone", code: { key: "station.refused.share.servedStays" } });
  // a colab account: named by the adapter's name; a service the registry does not know: the unnamed words
  assert.deepEqual(whyNotShared({ id: "c", access: { kind: "service", service: "colab" } }), {
    text: "a colab service account stays on its host station and cannot be shared with other stations",
    code: { key: "station.refused.share.serviceNamedStays", args: { service: "Google Colab" } },
  });
  assert.deepEqual(whyNotShared({ id: "c", access: { kind: "service" } }), {
    text: "a service account stays on its host station and cannot be shared with other stations",
    code: { key: "station.refused.share.serviceStays" },
  });
  // words no key names: a copy of another station's, an adapter's own
  assert.deepEqual(whyNotShared({ id: "c", runtime: "codex", share: { borrowed: true } }), { text: "this profile is another station's" });
  const own = new Map([["x", { id: "x", name: "X", shareRefusal: () => "x stays" } as any]]);
  assert.deepEqual(whyNotShared({ id: "c", access: { kind: "service", service: "x" } }, own), { text: "x stays" });
  assert.equal(whyNotShared({ id: "c", runtime: "codex", access: { kind: "subscription" } }), null);
});
