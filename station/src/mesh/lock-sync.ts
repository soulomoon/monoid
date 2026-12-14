// The workspace lock between the workspace's stations: so that a control plane holding back
// entries (a member removed, a device taken away) holds them back from nobody. Over `stillfail/station/1`, only with
// stations the lock names: `lock.kept` says how far one's chain goes and the hash of every entry it keeps (its chain and
// those off it, cloud/log-keep.ts), `lock.get {hashes}` gives those, `lock.offer {entries}` offers some, kept as the
// rules take them: two stations that give each other what the other lacks keep the same entries, so go by the same
// chain. A station from before knows only `lock.head` (how far it goes), `lock.get {after}` (its chain after that) and
// `lock.put {entries}`: answered as before, and asked as before where the other is one of them. Each station checks
// every entry itself (cloud/state.ts `keepLock`). A station in several workspaces does this for each of their locks,
// with each one's stations, asked in it.
// Only a chain that moved is kept level so now, with its people's logs and bodies (and one a station has yet to pin):
// a chain that did not move is the control plane's to keep level (`Cloud.cloudLevel`), so its stations ask each other
// nothing of it (`followLock`, person-sync.ts `followPersons`) and take nothing of it from one another (`answerLock`);
// the persons' logs of every workspace whose chain did not move, safe mode on or not, likewise (`Cloud.personCloudLevel`).
import { wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { CLOUD_LEVEL, type Cloud, NOT_GIVEN } from "../cloud/state.ts";
import { asEntry, type Entry, fold } from "../../../shared/lock.ts";
import { ASIDE_MOST, type Kept, hashOf } from "../../../shared/log-keep.ts";
import type { PeerCall } from "./bus.ts";
import { pinMoved } from "./moved-pin.ts";
import { CHAIN_MOST } from "./person-chains.ts";
import { answerBodies, answerPerson, foldChain } from "./person-sync.ts";
import { personChainsOf } from "./serve.ts";

/// Whether a peer refused a request as one from before that does not know its method.
export function unknownMethod(e: unknown): boolean {
  return e instanceof Error && e.message.includes("unknown lock method");
}

const entriesOf = (raw: unknown): Entry[] => {
  const entries = (Array.isArray(raw) ? raw : []).map(asEntry);
  if (entries.some((e: Entry | null) => e === null)) throw new Error("a malformed lock entry");
  return entries as Entry[];
};

/// A lock request of another station of the workspace (the transport checked it is in the roster, so in the lock), of
/// the lock of the workspace it was asked in (`workspace`).
export function answerLock(cloud: Cloud, request: any, workspace: string | null = null, peer: string | null = null): unknown {
  // (a person's log: wherever the chain did not move, Cloud `personCloudLevel`; a body: only where the chain is pinned,
  // Cloud `cloudLevel`)
  const method = typeof request?.method === "string" ? (request.method as string) : "";
  const isPerson = method.startsWith("lock.person.");
  const isBodies = method.startsWith("lock.bodies.");
  const w = workspace && workspace !== cloud.home() ? workspace : null;
  if (isPerson ? cloud.personCloudLevel?.(w) === true : cloud.cloudLevel?.(w, !isBodies) === true) return answerCloudLevel(request);
  // A person's own lock, as heard in the workspace (person-sync.ts); the workspace's statements' bodies, to the station
  // asking (`peer`: none said, none given).
  if (typeof request?.method === "string" && request.method.startsWith("lock.person.")) return answerPerson(personChainsOf(cloud), request, workspace ?? cloud.home() ?? "");
  if (typeof request?.method === "string" && request.method.startsWith("lock.bodies.")) return answerBodies(cloud, request, workspace ?? cloud.home() ?? "", peer);
  const ws = workspace && workspace !== cloud.home() ? workspace : null;
  const locked = cloud.chain(ws);
  const seq = locked?.state?.seq ?? -1;
  switch (request?.method) {
    case "lock.head":
      return { seq, hash: locked?.state?.head ?? null };
    case "lock.kept":
      return { seq, hash: locked?.state?.head ?? null, genesis: locked?.state?.genesis ?? null, hashes: locked === null ? [] : cloud.lockKept(ws).map(hashOf) };
    case "lock.get": {
      if (Array.isArray(request.hashes)) {
        const want = new Set(request.hashes.filter((h: unknown) => typeof h === "string"));
        return { entries: locked === null ? [] : cloud.lockKept(ws).filter((e) => want.has(hashOf(e))) };
      }
      return { entries: cloud.lockAfter(Number.isSafeInteger(request.after) ? request.after : -1, ws) };
    }
    case "lock.put": {
      // Only more of the lock this station pinned: a peer never pins one here.
      if (locked === null) throw new Error("this station has no workspace lock");
      return { taken: cloud.takeLock(entriesOf(request.entries), ws, true), seq: cloud.chain(ws)?.state?.seq ?? seq };
    }
    case "lock.offer": {
      // (none pinned: only one turned off here, whose `disable` may have lost its place, Cloud.keepLock)
      if (locked === null) {
        const off = cloud.lockOff(ws);
        const entries = entriesOf(request.entries);
        if (off === null || entries.length === 0 || entries[0]!.prev === null) throw new Error("this station has no workspace lock");
        try {
          const t = cloud.keepLock([off.entries[0]!, ...entries], ws, true);
          return { taken: t.taken, seq: cloud.chain(ws)?.state?.seq ?? -1, hash: cloud.chain(ws)?.state?.head ?? null };
        } catch {
          return { taken: 0, seq: -1, hash: null };
        }
      }
      // What the rules refuse of them is left out, and says nothing to the one offering: it gave what it keeps.
      const t = cloud.keepLock(entriesOf(request.entries), ws, true);
      const s = cloud.chain(ws)?.state;
      return { taken: t.taken, seq: s?.seq ?? seq, hash: s?.head ?? null };
    }
  }
  throw new Error("unknown lock method");
}

/// A lock request of another station in a workspace whose lock the control plane keeps level (`Cloud.cloudLevel`):
/// nothing of the chain, a person's log or a body is said (as a station with none answers, so a station from before
/// takes it as level and offers nothing), and what it would put or offer is refused before anything is read of it:
/// nothing is checked, kept, set aside or told.
function answerCloudLevel(request: any): unknown {
  switch (request?.method) {
    case "lock.head":
      return { seq: -1, hash: null };
    case "lock.kept":
      return { seq: -1, hash: null, genesis: null, hashes: [] };
    case "lock.get":
      return { entries: [] };
    case "lock.person.heads":
      return { heads: {} };
    case "lock.person.kept":
      return { logs: {} };
    case "lock.person.get":
      return Array.isArray(request.hashes) ? { entries: [] } : { chain: null };
    case "lock.bodies.kept":
      return { hashes: [] };
    case "lock.bodies.get":
      return { bodies: [] };
    case "lock.put":
    case "lock.offer":
    case "lock.person.put":
    case "lock.person.offer":
    case "lock.bodies.offer":
      throw new Error(CLOUD_LEVEL);
  }
  throw new Error("unknown lock method");
}

/// Bounded ephemeral staging per workspace (stored on `Cloud`, never a module global) for personal logs offered during
/// unverified bootstrap BEFORE the root log's statement bodies arrive and bind them (e.g. an admin bound by `root`'s
/// handover body who added a post-move station). Never touches shared `PersonChains` or `#heard` until
/// `allowedBootstrapGeneses` names the genesis; cleared as soon as bootstrap finishes or capped at
/// `BOOTSTRAP_STAGE_MAX` logs per workspace.
const BOOTSTRAP_STAGE_MAX = 256;

function stageFor(cloud: Cloud, ws: string): Map<string, Entry[]> {
  let staged = cloud.bootstrapStaged.get(ws);
  if (staged === undefined) {
    staged = new Map();
    cloud.bootstrapStaged.set(ws, staged);
  }
  return staged;
}

/// Personal-log geneses already named or bound by workspace `workspace`'s pinned lock (root + pre-move/effective
/// bound persons + `needs`): during unverified bootstrap, only these geneses may touch shared `PersonChains` or
/// `heard` for this workspace.
function allowedBootstrapGeneses(cloud: Cloud, workspace: string | null): Set<string> {
  const w = workspace && workspace !== cloud.home() ? workspace : null;
  const out = new Set<string>();
  const l = cloud.chain(w);
  if (l?.state?.moved) out.add(l.state.moved);
  for (const g of l?.state?.persons.values() ?? []) out.add(g);
  const locked = cloud.locked(w);
  for (const g of locked?.state?.persons.values() ?? []) out.add(g);
  for (const g of cloud.needs(w)) out.add(g);
  return out;
}

/// Promote any staged bootstrap logs whose genesis is now named/bound by `workspace`'s pinned lock into shared
/// `PersonChains` (strictly `fork: false`), returning how many geneses were promoted.
function promoteStagedBootstrap(cloud: Cloud, workspace: string | null, ws: string): number {
  const staged = cloud.bootstrapStaged.get(ws);
  if (staged === undefined || staged.size === 0) return 0;
  const allowed = allowedBootstrapGeneses(cloud, workspace);
  const chains = personChainsOf(cloud);
  let promoted = 0;
  for (const [genesis, entries] of [...staged]) {
    if (!allowed.has(genesis)) continue;
    staged.delete(genesis);
    try {
      answerPerson(chains, { method: "lock.person.offer", genesis, entries }, ws, { fork: false, reveal: false });
      promoted++;
    } catch {
      // malformed or refused entries stay out of PersonChains
    }
  }
  return promoted;
}

/// Least-privilege lock handler for an unverified control-plane peer during moved-lock bootstrap (`Cloud.bootstrapPeer`
/// `"waiting"`): accepts only head-only personal-log extensions (`fork: false`) for geneses already named/bound by
/// this workspace's pinned lock (ephemerally staging pre-binding offers until bodies bind them, never mutating shared
/// `PersonChains` or `#heard` for unrelated logs) and commitment-verified statement bodies, never revealing local
/// logs/bodies and never admitting workspace-chain writes or keeper fork-switching.
export function answerLockBootstrap(cloud: Cloud, request: any, workspace: string | null = null, peer: string | null = null): unknown {
  const method = request?.method;
  const ws = workspace ?? cloud.home() ?? "";
  if (method === "lock.person.kept" || method === "lock.person.heads") {
    return answerPerson(personChainsOf(cloud), request, ws, { fork: false, reveal: false });
  }
  if (method === "lock.person.offer") {
    const genesis = typeof request?.genesis === "string" ? request.genesis : "";
    if (genesis === "") return { taken: 0, head: { seq: -1, hash: null } };
    if (!allowedBootstrapGeneses(cloud, workspace).has(genesis)) {
      const raw = Array.isArray(request?.entries) ? request.entries : [];
      if (raw.length > 0 && raw.length <= CHAIN_MOST + ASIDE_MOST) {
        const entries = raw.map(asEntry);
        if (entries.every((e: Entry | null) => e !== null)) {
          const staged = stageFor(cloud, ws);
          if (staged.has(genesis) || staged.size < BOOTSTRAP_STAGE_MAX) staged.set(genesis, entries as Entry[]);
        }
      }
      return { taken: 0, head: { seq: -1, hash: null } };
    }
    return answerPerson(personChainsOf(cloud), request, ws, { fork: false, reveal: false });
  }
  if (method === "lock.person.put") {
    const { genesis } = foldChain(request?.chain, null);
    if (!allowedBootstrapGeneses(cloud, workspace).has(genesis)) throw new Error(NOT_GIVEN);
    return answerPerson(personChainsOf(cloud), request, ws, { fork: false, reveal: false });
  }
  if (method === "lock.bodies.kept") {
    return answerBodies(cloud, request, ws, peer, { reveal: false });
  }
  if (method === "lock.bodies.offer") {
    const res = answerBodies(cloud, request, ws, peer, { reveal: false }) as { taken: number };
    let totalTaken = res.taken;
    // Newly accepted root/admin bodies may bind additional admin logs staged earlier in this same bootstrap pass;
    // promote newly bound geneses and re-apply the offered bodies until fixed point (each hop strictly removes >= 1
    // genesis from `staged`, so bounded by `BOOTSTRAP_STAGE_MAX`).
    for (let hop = 0; hop < BOOTSTRAP_STAGE_MAX; hop++) {
      if (promoteStagedBootstrap(cloud, workspace, ws) === 0) break;
      const again = answerBodies(cloud, request, ws, peer, { reveal: false }) as { taken: number };
      totalTaken += again.taken;
    }
    const w = workspace && workspace !== cloud.home() ? workspace : null;
    if (cloud.waiting(w) === false && cloud.lacking(w).length === 0) {
      cloud.bootstrapStaged.delete(ws);
    }
    return { taken: totalTaken };
  }
  throw new Error(NOT_GIVEN);
}

/// Brings one peer and this station level in workspace `ws` (null: the home one): gives it every entry it lacks, takes
/// every one it has more; with a station from before, gives it what follows its head and takes what goes further.
export async function syncWith(cloud: Cloud, call: PeerCall, peer: string, ws: string | null = null): Promise<void> {
  const mine = cloud.chain(ws)?.state;
  if (!mine) return;
  let kept: any;
  try {
    kept = await call(peer, ws, { method: "lock.kept" });
  } catch (e) {
    if (!unknownMethod(e)) throw e;
    return asBefore(cloud, call, peer, ws);
  }
  // A peer with no lock (pinned none, turned off): nothing is given or taken, as before.
  if (!Number.isSafeInteger(kept?.seq) || kept.seq < 0) return;
  if (!Array.isArray(kept.hashes)) return asBefore(cloud, call, peer, ws);
  const theirs = new Set((Array.isArray(kept?.hashes) ? kept.hashes : []).filter((h: unknown) => typeof h === "string"));
  const lacks = cloud.lockKept(ws).filter((e) => !theirs.has(hashOf(e)));
  if (lacks.length > 0) await call(peer, ws, { method: "lock.offer", entries: lacks });
  const have = new Set(cloud.lockKept(ws).map(hashOf));
  const want = [...theirs].filter((h) => !have.has(h as string));
  if (want.length === 0) return;
  const got: any = await call(peer, ws, { method: "lock.get", hashes: want });
  if (cloud.chain(ws)?.state) cloud.keepLock(entriesOf(got?.entries), ws, true);
}

/// A lock turned off here (`off`, what was kept of it) and a peer that keeps it on: gives it what it lacks (the
/// `disable` among it) and takes what it has more (an entry that beats the `disable`, which puts it on again here).
export async function offerOff(cloud: Cloud, call: PeerCall, peer: string, ws: string | null, off: Kept): Promise<void> {
  let kept: any;
  try {
    kept = await call(peer, ws, { method: "lock.kept" });
  } catch (e) {
    if (unknownMethod(e)) return;
    throw e;
  }
  const genesis = hashOf(off.entries[0]!);
  if (!Array.isArray(kept?.hashes) || !Number.isSafeInteger(kept?.seq) || kept.seq < 0 || kept.genesis !== genesis) return;
  const theirs = new Set(kept.hashes.filter((h: unknown) => typeof h === "string"));
  const mine = [...off.entries, ...off.aside];
  const lacks = mine.filter((e) => !theirs.has(hashOf(e)));
  if (lacks.length > 0) await call(peer, ws, { method: "lock.offer", entries: lacks });
  const have = new Set(mine.map(hashOf));
  const want = [...theirs].filter((h) => !have.has(h as string));
  if (want.length === 0) return;
  const got: any = await call(peer, ws, { method: "lock.get", hashes: want });
  try {
    cloud.keepLock([off.entries[0]!, ...entriesOf(got?.entries)], ws, true);
  } catch {
    // (the `disable` still goes first: off it stays)
  }
}

/// As stations brought each other level before every entry was kept (a peer that knows none of the methods above).
async function asBefore(cloud: Cloud, call: PeerCall, peer: string, ws: string | null): Promise<void> {
  const mine = cloud.chain(ws)?.state;
  if (!mine) return;
  const head: any = await call(peer, ws, { method: "lock.head" });
  const theirs = Number.isSafeInteger(head?.seq) ? head.seq : -1;
  if (theirs < 0) return;
  if (theirs < mine.seq) await call(peer, ws, { method: "lock.put", entries: cloud.lockAfter(theirs, ws) });
  else if (theirs > mine.seq) {
    const got: any = await call(peer, ws, { method: "lock.get", after: mine.seq });
    cloud.takeLock(entriesOf(got?.entries), ws, true);
  }
}

/// How long a station waits before it tries a peer again that it could not bring level, at first; each failure after
/// doubles it, up to RETRY_MOST_MS.
export const RETRY_MS = 5_000;
export const RETRY_MOST_MS = 10 * 60_000;
/// Maximum concurrent lock-sync RPCs fanned out to tasks-only rigs so large rig rosters do not starve full peers.
export const RIG_SYNC_CONCURRENCY = 8;

/// Whenever what this station keeps of its lock changes, or a roster comes, each station of the lock is brought level
/// with it; one that could not be (offline, the line between them down) is tried again, sooner at first, until it is:
/// nothing else may bring it level when the control plane holds entries back from it.
/// `rigsOnly`: the workspaces' stations are brought level through the hub (mesh/hub-sync.ts), its rigs alone here.
export function followLock(cloud: Cloud, call: PeerCall, after: (ms: number, f: () => void) => () => void = wall.after, rigsOnly: boolean | ((workspace: string) => boolean) = false, watchHub?: (f: () => void) => () => void): () => void {
  // Each peer of each workspace: what this station kept of its lock when last brought level with it; one being brought
  // level now; one that failed, how long it waits and whether that wait is over.
  const level = new Map<string, string>();
  const going = new Set<string>();
  const goingRigs = new Set<string>();
  const retries = new Map<string, { wait: number; due: boolean; cancel: () => void }>();
  let stopped = false;
  const bring = (peer: string, ws: string | null, workspace: string, kept: string, off: Kept | null = null, isRig = false) => {
    const key = `${workspace}|${peer}`;
    const retry = retries.get(key);
    if (level.get(key) === kept || going.has(key) || (retry !== undefined && !retry.due)) return;
    if (isRig && goingRigs.size >= RIG_SYNC_CONCURRENCY) return;
    going.add(key);
    if (isRig) goingRigs.add(key);
    (off === null ? syncWith(cloud, call, peer, ws) : offerOff(cloud, call, peer, ws, off)).then(
      () => {
        // (what it kept as this began: what it took meanwhile, from a device or this very peer, brings it again)
        level.set(key, kept);
        retries.delete(key);
      },
      (e) => {
        log.info("lock", "a station's lock was not brought level", { peer: peer.slice(0, 12), error: (e as Error).message, ...(ws === null ? {} : { workspace: ws }) });
        if (stopped) return;
        const wait = retry === undefined ? RETRY_MS : Math.min(retry.wait * 2, RETRY_MOST_MS);
        const r = { wait, due: false, cancel: () => {} };
        r.cancel = after(wait, () => {
          r.due = true;
          look();
        });
        retries.set(key, r);
      },
    ).finally(() => {
      going.delete(key);
      goingRigs.delete(key);
      if (!stopped) look();
    });
  };
  const look = () => {
    const st = cloud.state;
    if (stopped || !st || !cloud.peersCurrent) return;
    const listed = cloud.memberships();
    // A joined workspace whose lock was turned off here is none it takes members of (Cloud.leftOut) but is one whose
    // stations are told the `disable` all the same.
    const offJoined = (st.joined ?? []).filter((j) => j.workspace !== st.workspace && !listed.some((m) => m.workspace === j.workspace) && cloud.lockOff(j.workspace) !== null);
    for (const m of [...listed, ...offJoined.map((j) => ({ ...j, home: false }))]) {
      // (a workspace this station is a rig of: it asks none of its stations, rig/AGENTS.md; they bring it the lock)
      if (m.rig !== undefined) continue;
      const ws = m.home ? null : m.workspace;
      // (a chain that did not move, on or off: the control plane's to keep level, no station or rig of it asked)
      if (cloud.cloudLevel?.(ws) === true) continue;
      const s = cloud.chain(ws)?.state;
      const off = s === undefined ? cloud.lockOff(ws) : null;
      const skipFull = typeof rigsOnly === "function" ? rigsOnly(m.workspace) : rigsOnly;
      if (off !== null) {
        // Turned off here: the stations it named hear the `disable`, or bring the entry that beat it.
        const named = stationsOf(off);
        if (!named.has(st.station)) continue;
        const word = `off:${hashOf(off.entries.at(-1)!)}:${off.aside.length}`;
        if (!skipFull) for (const p of m.peers) if (typeof p?.id === "string" && p.id !== st.station && named.has(p.id)) bring(p.id, ws, m.workspace, word, off);
        continue;
      }
      // Taken out of the lock itself: the others take nothing from it (their mesh refuses it), however long it tries.
      if (!s || !s.stations.has(st.station)) continue;
      const kept = keptWord(cloud, ws);
      if (!skipFull) for (const p of m.peers) if (typeof p?.id === "string" && p.id !== st.station) bring(p.id, ws, m.workspace, kept);
      // The workspace's rigs too (a station that only runs tasks): each pinned the lock as it joined, to know which stations may ask it, and
      // no station is in the lock's roster for it to ask.
      for (const r of cloud.rigs(m.workspace)) bring(r.id, ws, m.workspace, kept, null, true);
    }
    // A joined workspace this station pins no lock of, whose chain the plane brought moved: pinned once a station of it
    // gives what makes a state naming this one (mesh/moved-pin.ts), tried again as a failure is, till it does.
    // (a rig is given what pins it by the workspace's stations, mesh/peer.ts `answerLockBootstrap`: it asks none)
    for (const j of st.joined ?? []) if (j.rig === undefined && cloud.movedOffered?.has(j.workspace)) pin(j.workspace, (j.peers ?? []).map((p: any) => p?.id).filter((id: unknown): id is string => typeof id === "string"));
  };
  const pin = (workspace: string, peers: string[]) => {
    const key = `${workspace}|moved`;
    const retry = retries.get(key);
    if (going.has(key) || (retry !== undefined && !retry.due) || cloud.leftOut(workspace) !== "unpinned") return;
    going.add(key);
    // (one that threw, a lock or body a full disk refused to write, tried again as one not done: never left unhandled,
    // which ended the process)
    void pinMoved(cloud, call, workspace, peers, cloud.state?.station ?? "").catch((error: unknown) => {
      log.error("lock", "a moved workspace's lock was not pinned; tried again", { workspace, error: error instanceof Error ? error.message : String(error), ...(typeof (error as NodeJS.ErrnoException)?.code === "string" ? { code: (error as NodeJS.ErrnoException).code } : {}) });
      return false;
    }).then((done) => {
      going.delete(key);
      if (done) {
        retries.delete(key);
        return;
      }
      if (stopped) return;
      const wait = retry === undefined ? RETRY_MS : Math.min(retry.wait * 2, RETRY_MOST_MS);
      const r = { wait, due: false, cancel: () => {} };
      r.cancel = after(wait, () => { // timer: a retry after a failure, with a backoff (RETRY_MS doubling to RETRY_MOST_MS)
        r.due = true;
        look();
      });
      retries.set(key, r);
    });
  };
  look();
  const unlisten = cloud.listen(look);
  const unlistenHub = watchHub?.(() => {
    level.clear();
    look();
  });
  return () => {
    stopped = true;
    unlisten();
    unlistenHub?.();
    for (const r of retries.values()) r.cancel();
    retries.clear();
  };
}

/// The stations a lock turned off named last (as its chain before the `disable` says).
const named = new WeakMap<Kept, Set<string>>();
function stationsOf(off: Kept): Set<string> {
  let s = named.get(off);
  if (s === undefined) {
    try {
      s = new Set(fold(off.entries.slice(0, -1), null).stations.keys());
    } catch {
      s = new Set();
    }
    named.set(off, s);
  }
  return s;
}

/// What this station keeps of the lock in `ws`, as a word that changes when any of it does: its head, and how many it
/// keeps aside and the last kept so (kept aside in the order they came, the oldest going first).
function keptWord(cloud: Cloud, ws: string | null): string {
  const s = cloud.chain(ws)?.state;
  if (!s) return "";
  const aside = cloud.lockKept(ws).slice(s.seq + 1);
  return `${s.seq}:${s.head}:${aside.length}:${aside.length === 0 ? "" : hashOf(aside.at(-1)!)}`;
}
