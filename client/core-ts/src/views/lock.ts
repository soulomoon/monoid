// The workspace lock on this device: what the pages show of it and what a person does with
// it, so the pages only draw. The cloud keeps the chain and carries it; the stations check every entry and decide.
// An app signs (lock.ts `Signer`) and brings what it signed to the cloud and to each station it reaches.
//
// Topics:
//   lock {workspace}        how far the lock goes, this device's place in it, who waits, members, devices, stations
//   lockDraft {workspace}   what turning it on would sign: members, the devices that asked for credentials lately,
//                           the stations and whether each understands a lock; what is left out
//   lockPrompts             the new devices showing a code of this one's, met face to face (views/pair.ts)
// Calls (lock.<name> {workspace, …}):
//   open                    the owner turns it on, as the draft stands
//   toggle {id}             a device or station of the draft left out, or put back
//   addStation {station, code}  a station enrolled with the lock's hash, confirmed by the code it printed
//   joinStation {station}   a station of the workspace from before (offline or too old then, updated since) taken in
//   renew {device}          a web page's device for 30 days more
//   removeDevice {device}   a device taken out of the lock
//   disable                 the owner turns it off, once the system has asked them (Touch ID, the screen lock)
//   state                   the `lock` topic's value, as a call (tests, scripts)
//   pair                    this device asks a trusted device of its person's, met face to face, to approve it in every
//                           workspace it waits in (views/pair.ts); pairCode {code} the code that one shows, typed;
//                           pairCancel given up
// Calls (lockPrompt.<name> {device}), on a new device showing this one's code (views/pair.ts):
//   deny                    turned away
//   hide                    its prompt closed: no longer shown, the code still good
//
// A station that refuses this device for the lock (`lock_unconfirmed`) is not asked again until the lock moves on
// (someone confirmed something): what waits for it then is tried at once.
import { ed25519 } from "@noble/curves/ed25519.js";
import { Clock, Deferred, Effect, type Result, Schedule, Semaphore } from "effect";
import type { Inner } from "../core.ts";
import { type Roster, handlers, hooks } from "../core/execute.ts";
import type { Call } from "../core/calls.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { CARRY_BYTES, type Entry, type Head, type LockResetReceipt, Signer, WEB_DEVICE_SECS, entryHash, next, parseLockResetReceipt, readHead, shortCode, signedBytes, verifyLockResetReceipt } from "../lock.ts";
import * as brand from "../brand.ts";
import * as format from "../format.ts";
import * as prefs from "../prefs.ts";
import type { Topic } from "../protocol.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import type { SpanContext } from "../trace.ts";
import { equal, get, hex, isObject, sha256, utf8 } from "../util.ts";
import { type Checked, checkLock, lockChain, signerIn } from "../vault/lock-check.ts";
import { AGAIN_MOST, againOf, hashOf, keep, links } from "../lock-keep.ts";
import { preRegBox, levelVaults, levelVaultsOf, tookOut, tookOutMoved, vaultAsks, vaultCome, vaultReady } from "./vault.ts";
import { laterSleep } from "../runtime.ts";
import { Marks } from "../reactive.ts";
import { ofAddress } from "../workspace.ts";
import { type Device as PersonDevice, type PersonalEnv, type Stated, type Statements, checkChain, personOf, personRules } from "../personal-lock.ts";
import { CHAIN_MOST, type Folded, type InForce, allFoldedDevices, bodyHash, bodyRefused, chainSettings, fold, goodFor, inForce, lackingOf, movedRoot, wsTag } from "../lock-moved.ts";
import { type Said, bindBytes, bodiesOf, byHash, plan, prevOf, rootOf as rootNamed } from "../lock-statements.ts";
import { HAND_OVER_FIRST_SECS, HAND_OVER_FROM, type HandOverPlan, type Who, ableBuild, ableLarge, handOverPlan, mayHandOver } from "../lock-handover.ts";
import { LOGS_BEFORE, MOVED_FROM_BUILD } from "../../../../shared/moved-from.ts";
import { COUNTED_FROM, OLDEST_STATION, buildOf, ownBuild } from "../station/oldest.ts";
import { type Act, CLOUD_WRITE_MS, PENDING_MOST, actText, cloudSilent, type Pending, type PendingRow, bounded, chunkLockEntries, isUncertainCloudTransport, pastBound, pendingFields, pendingRow, repeats } from "../lock-pending.ts";

// deno-lint-ignore no-explicit-any
type J = any;
type Of = Extract<Call, { kind: "lock" }>;
const arr = (v: unknown): J[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/// How soon before a web page's device runs out its person is reminded.
export const RENEW_SECS = 5 * 86400;
/// A call the cloud answers "too many requests" is asked again this often, this many times (its budget is a minute's).
const LIMITED_TRIES = 6;
const LIMITED_WAIT = "10 seconds";
/// How soon a station that refused this device, though the lock as held here names it, is tried again.
export const BEHIND_MS = 3_000;
/// How many times it is, for one head of the lock.
export const BEHIND_TRIES = 5;
/// How long what is signed waits for one of the stations serving the lock to take it, before the cloud is what does.
export const TAKEN_MS = 15_000;
/// How long a call a person waits on waits on the workspace's stations alone for its lock, all told: the lock read
/// again before it is signed, a station taking what was signed, and the read after. Those are the lock's own calls
/// (`run`: a device taken out or renewed, the lock turned off, the page read; a device approved face to face,
/// views/pair.ts `approve`, its person made a member first where the lock has not heard of them) and the writes to the
/// cloud the lock has a part in (a member added, taken out or given a role, a station taken out or enrolled: `roster`,
/// `added`, `enrolled`); and a person's own lock's, each of their phases (personal-lock.ts `asked`: a device taken off
/// it or let in, the lock opened, joined or begun anew, a grant or a rig's call signed). Past it a read is not waited
/// for: the lock is signed as held here (the stations' events keep that level, and no read brings more of ones that do
/// not answer), and the reads go on behind. An entry signed that no station took nor refused by then is pending
/// (`Lock.append`), the call answered saying so, and the stations still listened to (TAKEN_MS from when they were
/// brought it), one taking it then holding it; the cloud's taking it never counts. 2026-11-11
/// a member added in a locked workspace whose stations were not reached turned its button for minutes; 2026-11-12, with
/// a workspace's one station asleep, 移除设备, turning safe mode off and approving a device each took 45 s, three waits of
/// TAKEN_MS, and with the cloud's reads unanswered too never answered; and the same day, the cloud frozen and the
/// station just started anew, its link back 10 s later, a device let in face to face was never answered: the call had
/// stopped listening to the stations at 3 s; and with the station asleep and the cloud up, a removal answered as done
/// though no station would act on it.
export const ASKED_MS = 3_000;
/// A device of the person's own added this recently is pointed out on their other devices.
const RECENT_SECS = 7 * 86400;
/// Once one station answered a read of the locks, how much longer the others are waited for.
export const OTHERS_MS = 2_000;
/// How lately a device came to the stations, or a station to the control plane, for it to be waited for before a
/// person's lock is begun with no one asked (station/src/mesh/seen-devices.ts SEEN_SECS, which its lists keep).
const SEEN_SECS = 31 * 86400;

/// Each of `asks` (one a station) at once, and what they answered once all have; or once one answered and the rest
/// had what `after` says of that answer more (null: as if none came); or by TAKEN_MS whatever came. A station gone
/// silent (its machine asleep, its network gone: no answer, no close, until its link gives up) is not waited on; nor
/// is the person, who would wait with it to be let in, to approve a device, to see one taken off. A refusal is an
/// answer too: a device the others refuse waits no longer on the silent one. What it says later it tells as it comes
/// back. `at`: the stations asked (`ws/id`, each ask's): one that did not answer in time is not waited for again, the
/// others' answers taken as they all came, until it answers something (an asleep machine's every read waited
/// OTHERS_MS more, twice for each device approved).
export function answersOf<A, E>(inner: Inner, asks: Effect.Effect<A, E>[], after: (r: Result.Result<A, E>) => number | null, at?: string[]): Effect.Effect<Result.Result<A, E>[]> {
  return Effect.gen(function* () {
    if (asks.length === 0) return [];
    const got: (Result.Result<A, E> | undefined)[] = asks.map(() => undefined);
    const all = Deferred.makeUnsafe<void>();
    const enough = Deferred.makeUnsafe<void>();
    let silent = silentOf.get(inner);
    if (silent === undefined) silentOf.set(inner, (silent = new Set()));
    const quiet = silent;
    // Those not gone silent, all answered: done (all of them, when every one asked is).
    const skipped = asks.map((_, i) => at !== undefined && quiet.has(at[i]!));
    if (skipped.every((s) => s)) skipped.fill(false);
    let left = asks.length;
    let waited = skipped.filter((s) => !s).length;
    asks.forEach((ask, i) =>
      inner.runner.fork(Effect.flatMap(Effect.result(ask), (r) => Effect.gen(function* () {
        got[i] = r;
        // (only an answer from it lets it be waited on again: one that failed with no status from it, its link giving
        // up long after, is as silent as before, and the next read would wait OTHERS_MS on it again)
        if (at !== undefined && answered(r)) quiet.delete(at[i]!);
        if (--left === 0 || (!skipped[i] && --waited === 0)) Deferred.doneUnsafe(all, Effect.void);
        const more = after(r);
        if (more === null) return;
        if (more > 0) yield* Effect.sleep(more); // timer: a deadline
        Deferred.doneUnsafe(enough, Effect.void);
      }))),
    );
    yield* Effect.raceAllFirst([
      Deferred.await(all),
      Deferred.await(enough),
      Effect.sleep(TAKEN_MS), // timer: a deadline
    ]);
    if (at !== undefined) got.forEach((r, i) => r === undefined && quiet.add(at[i]!));
    return got.filter((r): r is Result.Result<A, E> => r !== undefined);
  });
}
/// The stations that did not answer a read in time (answersOf `at`), until they answer one.
const silentOf = new WeakMap<Inner, Set<string>>();
/// Whether a station answered: what it said, or a refusal with its HTTP status; not a link that failed with none.
const answered = (r: Result.Result<unknown, unknown>): boolean => r._tag === "Success" || (r.failure instanceof CoreError && r.failure.status !== undefined);

/// One call's wait on the stations (ASKED_MS from its first `wait`): `first(work)` runs `work` to its end in a fiber of
/// the core's (what it reads is held when it comes, whoever still waits) and gives its answer if that came by then
/// (`now`), else the way to wait for it still (`later`); `wait(work)` gives the answer by then, else none. Its time
/// begins with the first wait, not with the call: the person asked first (turning the lock off: a fingerprint, seconds
/// of theirs) would have used it up, and stations that answer would not be waited on at all, the cloud alone taking the
/// entry (the root AGENTS.md, The cloud is the account system). Past it a read is not waited for (the call goes by
/// what is held), while an entry brought to the stations still is, beside the cloud (`Lock.append`).
/// `begin`: its time begun now, where it has not yet (a call's turn to sign waited for is its wait's too: `Lock.append`).
export type Asked = {
  first<A>(work: Effect.Effect<A>): Effect.Effect<{ now: A } | { later: Effect.Effect<A> }>;
  wait<A>(work: Effect.Effect<A>): Effect.Effect<A | undefined>;
  begin(): Effect.Effect<void>;
};
export function asked(inner: Inner): Asked {
  const late = Deferred.makeUnsafe<void>();
  let over = false;
  let begun = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    inner.runner.fork(Effect.andThen(Effect.sleep(ASKED_MS), Effect.sync(() => { over = true; Deferred.doneUnsafe(late, Effect.void); }))); // timer: a deadline on what a call waits for
  };
  const first = <A>(work: Effect.Effect<A>) =>
    Effect.suspend((): Effect.Effect<{ now: A } | { later: Effect.Effect<A> }> => {
      begin();
      const done = Deferred.makeUnsafe<A>();
      inner.runner.fork(Effect.flatMap(work, (a) => Effect.sync(() => { Deferred.doneUnsafe(done, Effect.succeed(a)); })));
      const later = { later: Deferred.await(done) };
      if (over) return Effect.succeed(later);
      return Effect.raceFirst(Effect.map(Deferred.await(done), (a) => ({ now: a })), Effect.as(Deferred.await(late), later));
    });
  return {
    first,
    wait: <A>(work: Effect.Effect<A>) => Effect.map(first(work), (r): A | undefined => ("now" in r ? r.now : undefined)),
    begin: () => Effect.sync(begin),
  };
}

/// Of a station's answer to what is brought: done once one took it, the others waited for OTHERS_MS once one refused.
export const tookOrRefused = (r: Result.Result<unknown, unknown>): number => (r._tag === "Success" ? 0 : OTHERS_MS);

/// What the cloud keeps of a workspace's lock, as held here (the `lock` record of the workspace). `seen`: the devices
/// that asked the cloud for credentials in the last 31 days, as far as the viewer may see them (owners and admins all,
/// others their own; none from a cloud that would not say): when each was last used and what it calls itself now.
/// A device is approved only face to face (views/pair.ts): the cloud's requests of older clients, approved there with
/// a press, are neither read nor answered (2026-11-02 the user: a tap let a device in without its code typed on it).
/// `entries` is the chain gone by, from the genesis (what every reader reads, a core from before too); `aside`, absent
/// from records of before 2026-11-12 and while none is, the entries of this lock a station showed that are off it
/// (src/lock-keep.ts): the chain is the rules' choice among all of them (`hold`).
type Held = { head: Head | null; entries: Entry[]; aside?: Entry[]; seen?: J[] | null; cloudOnly?: boolean };

/// What this device keeps of a workspace's lock this run.
type Part = {
  /// The state in force of a moved chain as made last (`inForceOf`), with what it was made of, as the objects read: the
  /// chain held, the `lockLogs` and `lockBodies` records, the person's own pinned chain, the stations the workspace's
  /// view lists; and from when until when by this device's clock it stands (src/lock-moved.ts `goodFor`).
  force: { entries: readonly Entry[]; logs: unknown; bodies: unknown; own: readonly Entry[] | null; listed: unknown; from: number; until: number; made: InForce } | null;
  /// The handover's plan as made last (`planHere`), with what it was made of, as `force` is: the chain, the `lockLogs`
  /// and `lockBodies` records, the person's own log, who would hand over; and the span of this device's clock it
  /// stands for (`spanOf`).
  plan: { entries: readonly Entry[]; logs: unknown; bodies: unknown; log: readonly Entry[]; own: readonly Entry[]; who: string; from: number; until: number; made: HandOverPlan } | null;
  /// Until when (unix seconds, by this device's clock) the `lock` topic as last made (`lockView`) says what it says by
  /// the clock alone: the first moment a day count, a device's run out or renewal, a recent device, the state in force
  /// or the handover's plan would read otherwise. A read that brings nothing new tells the topic only past it (`hold`).
  shownUntil: number;
  /// Stations that refused this device for the lock, and the lock's head then.
  refused: Map<string, string | null>;
  /// Where the chain moved: the stations whose refusal said this device is left out of the state in force there
  /// (station/src/mesh/serve.ts `leftOf`), each with the devices it said to ask (a hint: whom it dials lets nobody in).
  left: Map<string, string[]>;
  /// Of those, whether each said the list names an app device of this device's person (its `apps`; a station from
  /// before says nothing): a web page none of whose person's apps is named can be let in by nobody (`needsAppIn`).
  leftApps: Map<string, boolean>;
  /// The stations whose refusal said they wait for the workspace's settings (`lock_station` `waiting`: a moved chain
  /// whose root's log has not come, told with no lock head, station/src/mesh/serve.ts `refusalOf`): as `left`, kept for
  /// this run by station, let go of as that station refuses otherwise or lets this device in.
  waitingAt: Set<string>;
  /// Stations asking this carried member to enroll their first app.
  leftFirst: Set<string>;
  /// Monotonic per-station counter bumped whenever a refusal records `left` or `waitingAt`, so a concurrent/earlier
  /// read completion never wipes a refusal recorded more recently than that read began.
  leftSeq: Map<string, number>;
  /// Where the chain moved: this device's try was approved here this run (views/pair.ts `prove`), so a station that
  /// refuses it still may not have taken what let it in yet, and is tried again shortly, as one behind is (`refused`).
  approved: boolean;
  /// Stations that refused this device though the lock as held names it, and how often this head.
  behind: Map<string, number>;
  /// Of the draft: what is left out; the devices that asked for credentials; each station's answer to GET /lock.
  excluded: Set<string>;
  devices: J[] | null;
  probes: Map<string, "ok" | "old" | "offline" | "other">;
  /// How far each station's own lock goes, as it last said this run (its GET /lock, or its refusal of this device);
  /// null: it keeps none.
  heads: Map<string, Head | null>;
  /// Stations whose most recent lock probe failed with a transport/offline error (not a lock refusal), so a stale
  /// earlier-in-run `heads` entry for a permanently dead station does not suppress `replacedWorkspaceLock`.
  unreachable: Set<string>;
  /// The stations that said they serve the lock to devices (`serves`): what is signed waits on one of them taking it.
  serving: Set<string>;
  /// The base key of this device (the mesh's), once known.
  base: string | null;
  /// The read of every station of the workspace while none is held (readLockOf), while it runs: one at a time.
  reading: Deferred.Deferred<{ got: boolean; refused: boolean }, CoreError> | null;
  /// This device's turn to sign in the lock (`Lock.append`): one entry at a time, each after the head held as its turn
  /// begins, so no two of its entries are ever signed after the same parent.
  turn: ReturnType<typeof Semaphore.makeUnsafe>;
  /// The stations that said they keep what a device brings as another keeper's (`serves` `forks`): what this device
  /// keeps that one lacks is brought it (`carry`).
  forks: Set<string>;
  /// The stations that advertised `"device-keys"` in `GET /lock` `serves` (pre-registered TOFU device keys).
  deviceKeys: Set<string>;
  /// The stations whose `serves` came this run, saying `"device-keys"` or not (`servesDeviceKeysSaid`).
  deviceKeysSaid: Set<string>;
  /// The entries of the lock a station showed this device or took from it this run, by hash: only those are carried.
  shown: Set<string>;
  /// What was carried to each station this run (`station/what is kept`): once each.
  carried: Set<string>;
  /// This device's entries that lost their place and were signed again or let be (`Lock.again`), by hash: once each.
  handled: Set<string>;
  /// Of an entry signed again, how many signings it is from the one first signed (AGAIN_MOST at most).
  tries: Map<string, number>;
  /// Of an entry signed again, the one it was signed again for (the lost one, or the pending one), by hash: what act
  /// each of this device's entries is (`actsOf`).
  again: Map<string, string>;
  /// Whether what is pending is being brought to the stations now (`deliver`), and asked again meanwhile.
  delivering: { running: boolean; again: boolean };
};

/// What this device signed in a workspace's lock that no station took yet (src/lock-pending.ts), kept on the device
/// beside the lock held (its own record, `lockPending`, which a core from before never reads: it knows none pending,
/// and leaves them as they are for this one), never on the chain held.
export const pendingHeld = (inner: Inner, ws: string): readonly Pending[] => {
  const r = inner.data.record("lockPending", ws);
  return isObject(r) && Array.isArray(r.items) ? (r.items as Pending[]) : [];
};
/// This device's entries that were pending and a station took since, each with when its pending act was made (`at`,
/// the queue's order; the last TOOK_MOST, kept with what is pending, `hold` the one place that notes them). What
/// `deliver` brings is decided as if made then: one of these made before it decided nothing against it (`againOf`'s
/// subject null for it); one made after it (or at the same ms) and taken first is the later act and wins, as an act
/// made and taken directly does (a stale pending one fails against them).
const TOOK_MOST = 32;
type Took = { hash: string; at: number };
const tookHeld = (inner: Inner, ws: string): readonly Took[] => {
  const r = inner.data.record("lockPending", ws);
  return isObject(r) && Array.isArray(r.took) ? (r.took as Took[]).filter((x) => isObject(x) && typeof x.hash === "string") : [];
};
function putPending(inner: Inner, ws: string, items: readonly Pending[], took: readonly Took[] = tookHeld(inner, ws)): void {
  const kept = bounded(items);
  inner.data.put("lockPending", ws, kept.length === 0 && took.length === 0 ? undefined : { items: kept, ...(took.length > 0 ? { took: took.slice(-TOOK_MOST) } : {}) });
  touch(inner, ws);
}

/// The names of the lock's stations, as the workspace's view (else the lock) names them: what a pending entry waits for
/// (`of`: but one it takes out, whose taking it does not wait for, `Lock.#signed`).
function stationNames(inner: Inner, ws: string, of?: Entry): string[] {
  const f = stateOf(inner, ws);
  const listed = arr(get(view(inner, ws), "stations"));
  const out = of?.kind === "station.remove" ? str(get(of.body, "key")) : null;
  return [...f.stations].filter(([key]) => key !== out).map(([key, name]) => str(listed.find((s) => s?.id === key)?.name) || name || key.slice(0, 8));
}

/// A pending entry's row in the `lock` topic.
export const pendingRowOf = (inner: Inner, ws: string, p: Pending) => pendingRow(p, stationNames(inner, ws, p.entry));

/// What the signing key of this device is, as loaded (undefined: not loaded yet), per core.
const signers = new WeakMap<Inner, string | null>();
/// The initial read of the kept signing key, while it is still in flight.
const signerLoads = new WeakMap<Inner, Deferred.Deferred<void>>();

/// This device's base key (the mesh's, the same in every workspace), once known, per core.
const bases = new WeakMap<Inner, string>();

/// This device's signing key (`ed25519:<hex>`) and base key, as known now.
export const signerOf = (inner: Inner): string | null => signers.get(inner) ?? null;
export const baseOf = (inner: Inner): string | null => bases.get(inner) ?? null;

/// This device's own keys as an earlier run read them (`signer`, here; `box`, views/vault.ts), kept beside the device's
/// records: what is shown while this run's reads of the keys are in flight at start.
export const KEYS_SHOWN = "keys";

/// This device's signing key as what is shown reads it: the one read, or, while the first read is in flight at start,
/// the one an earlier run read. Read as none, the vault's pages and cards said 未获此库授权 for as long as that read
/// took. What signs or checks reads `signerOf`.
export function signerShown(inner: Inner): string | null {
  if (signers.has(inner)) return signers.get(inner) ?? null;
  const kept = inner.data.record(KEYS_SHOWN, "signer");
  return typeof kept === "string" ? kept : null;
}

/// Await the initial read only while it has not answered yet. Once read (even as absent), no request waits on it.
export function signerLoading(inner: Inner): Effect.Effect<void> | null {
  const pending = signerLoads.get(inner);
  return pending === undefined || signers.has(inner) ? null : Deferred.await(pending);
}

/// What the lock's, the vault's and the pairing's pages read of what this core holds of them beside its records (each
/// read there is made again as it changes, reactive.ts): `lock <ws>`, a workspace's lock as this device sees it; `draft
/// <ws>`, its draft; `vault <ws>`, its vaults; `prompts`, the devices waiting on this one; `self`, this device's own keys.
const seens = new WeakMap<Inner, Marks>();
export function lockSeen(inner: Inner): Marks {
  let seen = seens.get(inner);
  if (!seen) seens.set(inner, (seen = new Marks()));
  return seen;
}

/// This device's signing key as known now (loaded, or made as it is put forward): what shows whether it signs told
/// (the lock's, and the vault's, whose page waits on it).
export function signerKnown(inner: Inner, id: string | null, read = true): void {
  signers.set(inner, id);
  if (read && inner.data.record(KEYS_SHOWN, "signer") !== id) inner.data.put(KEYS_SHOWN, "signer", id);
  lockSeen(inner).touch("self");
  inner.views?.vaultChanged(null);
  if (id !== null) vaultReady(inner);
}

/// The signing keys the lock names as this device's, looked for among what earlier installs kept (`Signer.recover`):
/// each once a run, per core.
const recovering = new WeakMap<Inner, Set<string>>();

/// The lock names `id` as this device's signing key and this one keeps another (or none): an iOS update moved the
/// app's home, which the Keychain items were named by, so it is kept still where an earlier install was. Kept as this
/// one's again, it signs as before, with no other device to approve it.
function recover(inner: Inner, id: string): void {
  const tried = recovering.get(inner) ?? new Set<string>();
  recovering.set(inner, tried);
  if (tried.has(id)) return;
  tried.add(id);
  inner.runner.fork(
    Effect.map(Effect.orElseSucceed(Signer.recover(inner.host, id), () => null), (s) => {
      if (s) signerKnown(inner, s.id);
    }),
  );
}

/// What each workspace's lock was read at (its head's hash and the waiting count the workspace view said), per core.
const readAt = new WeakMap<Inner, Map<string, string>>();

export { type Folded, fold } from "../lock-moved.ts";

/// A device of the lock as it stands at `at` (unix seconds): none once its approval ran out (a web page's, after
/// WEB_DEVICE_SECS). The stations let it in nowhere then (station/src/cloud/lock.ts `admit`): it waits and is approved
/// again face to face, as a new one is, rather than being told a station has not heard of it yet.
export function live<D extends { exp?: unknown }>(d: D | undefined, at: number): D | undefined {
  return d !== undefined && (typeof d.exp !== "number" || d.exp > at) ? d : undefined;
}

const part = (inner: Inner, ws: string): Part =>
  inner.workspaces.of(ws).part<Part>("lock", () => ({ force: null, plan: null, shownUntil: -Infinity, refused: new Map(), left: new Map(), leftApps: new Map(), waitingAt: new Set(), leftFirst: new Set(), leftSeq: new Map(), approved: false, behind: new Map(), excluded: new Set(), devices: null, probes: new Map(), heads: new Map(), unreachable: new Set(), serving: new Set(), base: bases.get(inner) ?? null, reading: null, turn: Semaphore.makeUnsafe(1), forks: new Set(), deviceKeys: new Set(), deviceKeysSaid: new Set(), shown: new Set(), carried: new Set(), handled: new Set(), tries: new Map(), again: new Map(), delivering: { running: false, again: false } }));

/// Whether `station` in `ws` advertised `"device-keys"` in `GET /lock` `serves`.
export const servesDeviceKeys = (inner: Inner, ws: string, station: string): boolean => part(inner, ws).deviceKeys.has(station);
/// Whether the station said this run whether it serves `"device-keys"` (an answer of its `GET /lock` or `/lock/person`).
export const servesDeviceKeysSaid = (inner: Inner, ws: string, station: string): boolean => part(inner, ws).deviceKeysSaid.has(station);

/// This device's base key known: kept for every workspace.
const knowBase = (inner: Inner, ws: string, base: string) => {
  bases.set(inner, base);
  part(inner, ws).base = base;
};

/// A workspace's lock changed as this device sees it: what shows it, and the prompts of every workspace.
const touch = (inner: Inner, ws: string) => lockSeen(inner).touch(`lock ${ws}`, "prompts");

export const held = (inner: Inner, ws: string): Held | null => {
  const h = inner.data.record("lock", ws);
  return isObject(h) && Array.isArray(h.entries) ? (h as unknown as Held) : null;
};

export const view = (inner: Inner, ws: string): J => inner.data.shared({ topic: "workspace", workspace: ws });

/// The person logs a workspace's stations gave this device (GET /lock/logs, `serves` `logs`), kept beside its lock
/// (`lockLogs`, a record of its own in the workspace's, which a core from before never reads): each its chain gone by
/// and what is aside, by the person logs' rules and their fork choice, as personal-lock.ts keeps the person's own
/// (src/lock-keep.ts `keep`, `personRules`). The log of this device's own person is not kept here: it is the chain
/// personal-lock.ts pins (`pinnedOf`), joined to these as the state is made (`inForceOf`). Each at most CHAIN_MOST
/// entries, one longer not taken; of logs, every one the workspace's stations give (no bound by count: a device of
/// before kept 256 and made a state that lacked the rest's devices, 2026-11-15). Nothing else decides what is kept: a
/// station of the workspace is trusted to serve it what its state is made of (`Cloud.logsOf`, no more), and a device
/// that lacks a log is filled by the other stations' reads and by the refusals that carry one (`heardOut`).
type LogsHeld = { logs: { genesis: string; entries: Entry[]; aside?: Entry[] }[] };
const logsHeld = (inner: Inner, ws: string): LogsHeld["logs"] => {
  const r = inner.data.record("lockLogs", ws);
  return isObject(r) && Array.isArray(r.logs) ? (r.logs as LogsHeld["logs"]) : [];
};
/// The bodies of a workspace's statements this device took (GET /lock/bodies, `serves` `bodies`), kept beside its lock
/// (`lockBodies`): each only where an entry of a log kept here commits to it (src/lock-moved.ts `bodyRefused`), so they
/// are bounded by the entries kept, and none let go while the lock is held.
const bodiesHeld = (inner: Inner, ws: string): unknown[] => {
  const r = inner.data.record("lockBodies", ws);
  return isObject(r) && Array.isArray(r.bodies) ? (r.bodies as unknown[]) : [];
};

/// Each person log held of `ws` by its genesis hash, its own person's the chain personal-lock.ts pins: `stored`, all
/// that is kept of each (its chain and what is aside, what a body's commitments are looked for among), else its chain.
function logsOf(inner: Inner, ws: string, stored: boolean): Map<string, readonly Entry[]> {
  const out = new Map<string, readonly Entry[]>();
  for (const l of logsHeld(inner, ws)) out.set(l.genesis, stored ? [...l.entries, ...(l.aside ?? [])] : l.entries);
  const sub = inner.workspaces.owner(ws);
  const own = sub === null ? [] : inner.adb.personal().pinnedOf(sub);
  if (own.length > 0) out.set(hashOf(own[0]!), own);
  return out;
}

/// The person logs stations of `ws` gave (`chains`, `{genesis, entries}` each) kept: each entry the person logs'
/// rules take after a parent kept, the chain the rules' choice among all (none of its own person's: personal-lock.ts
/// reads that one of its stations itself). Whether any changed.
function keepLogs(inner: Inner, ws: string, chains: readonly J[]): boolean {
  const sub = inner.workspaces.owner(ws);
  const own = sub === null ? null : inner.adb.personal().root(sub);
  const logs = [...logsHeld(inner, ws)];
  // (found by their genesis: a list searched for each log given was N² at a workspace's size)
  const index = new Map(logs.map((l, i) => [l.genesis, i]));
  let changed = false;
  for (const c of chains) {
    const genesis = get(c, "genesis"), entries = arr(get(c, "entries")) as Entry[];
    if (typeof genesis !== "string" || genesis === own || entries.length === 0 || entries.length > CHAIN_MOST) continue;
    const first = entries[0]!;
    const who = get(first.body, "sub");
    if (first.kind !== "genesis" || typeof who !== "string" || hashOf(first) !== genesis) continue;
    const at = index.get(genesis) ?? -1;
    const was = at < 0 ? { entries: [], aside: [] } : { entries: logs[at]!.entries, aside: logs[at]!.aside ?? [] };
    let t: ReturnType<typeof keep>;
    try {
      t = keep(was, entries, personRules(who, genesis));
    } catch {
      continue;
    }
    if (!t.changed) continue;
    const l = { genesis, entries: t.kept.entries, ...(t.kept.aside.length > 0 ? { aside: t.kept.aside } : {}) };
    if (at < 0) index.set(genesis, logs.push(l) - 1);
    else logs[at] = l;
    changed = true;
  }
  if (changed) inner.data.put("lockLogs", ws, { logs });
  return changed;
}

/// The bodies stations of `ws` gave taken, each where an entry kept commits to it (`bodyRefused`); none let go.
/// Whether any was.
function keepBodies(inner: Inner, ws: string, given: readonly unknown[]): boolean {
  if (given.length === 0) return false;
  const kept = bodiesHeld(inner, ws);
  const have = new Set(kept.map((b) => bodyHash(b)));
  const stored = logsOf(inner, ws, true);
  const taken: unknown[] = [];
  for (const b of given) {
    const r = bodyRefused(ws, b, stored, hashOf);
    if (r.why !== null || r.hash === null || have.has(r.hash)) continue;
    have.add(r.hash);
    taken.push(b);
  }
  if (taken.length === 0) return false;
  inner.data.put("lockBodies", ws, { bodies: [...kept, ...taken] });
  return true;
}

/// Who and what is in the lock in force in `ws` (`inForceOf`): what every reader of the lock now reads, where the chain
/// held is read for itself (its own `disable`, its stations keeping it, its entries) by `fold`.
export const stateOf = (inner: Inner, ws: string, entries?: readonly Entry[]): Folded => inForceOf(inner, ws, entries).f;

/// The workspace's effective roster evaluated with `sub`'s own log set to `ownChain` (including any pending entries
/// not yet pinned at a station). Falls back to `stateOf` when `ownChain` matches the pinned log or `ws` has not moved.
export function stateWithOwn(inner: Inner, ws: string, sub: string, ownChain: readonly Entry[]): Folded {
  const h = held(inner, ws);
  if (!h?.head) return stateOf(inner, ws);
  const own = inner.adb.personal().root(sub);
  if (!movedHere(inner, ws) || own === null || ownChain.length === 0) return stateOf(inner, ws, h.entries);
  const pinned = inner.adb.personal().pinnedOf(sub);
  if (ownChain.length === pinned.length && ownChain[ownChain.length - 1] === pinned[pinned.length - 1]) {
    return stateOf(inner, ws, h.entries);
  }
  const chains = new Map(logsOf(inner, ws, false));
  chains.set(own, ownChain);
  return inForce(ws, h.entries, chains, bodiesHeld(inner, ws), inner.host.nowMs(), () => undefined, sub).f;
}

/// Whether the chain held of `ws` moved to its people's logs: nothing is signed on it then (`lockMoved`).
export const movedHere = (inner: Inner, ws: string): boolean => movedRoot(held(inner, ws)?.entries ?? []) !== null;

/// What a writer onto a workspace's chain answers once it moved: nothing signed, nothing pending. Its words are the
/// core's own until statements in the person's own log replace it (no person meets it until a chain moves).
export const lockMoved = (): CoreError => new CoreError("lock_moved", "this workspace's lock is kept in its people's own logs now: nothing is signed on its chain", 409);
/// What a change a person asks for where the chain moved answers when this device is on no lock of its person's own here
/// (`saysHere` false: their log not pinned, or this device not on it): it is not one of their trusted devices, in the
/// words that say so before a move (2026-11-14: `lockMoved`'s English named what people are never told). Its code is
/// `lock_moved` still, as callers and the older pages go by.
const notTrustedHere = (): CoreError => new CoreError("lock_moved", t("core-misc.lock.notSigner"), 409);

/// What is in force in `ws` by the chain held: folded where it moved nowhere (no other record read), else the rules'
/// state of the person logs and bodies held here, by this device's clock (src/lock-moved.ts `inForce`). A station's
/// name is the workspace's view's for its key (a `station` body has none).
///
/// The rules' state checks every entry of every log again: it is made once and kept in this core's memory for the
/// workspace (`part`'s `force`, never in the database), as a station keeps its own (station/src/cloud/state.ts
/// `forceOf`), and made again only where what it is made of is not the objects it was made of (each record read is
/// the object the database's cache holds until it is written: src/db/account.ts `#doc`) or this device's clock left
/// the span it stands for. Every reader reads what is given and none writes on it (src/lock-moved.ts `Folded`, read
/// only).
export function inForceOf(inner: Inner, ws: string, entries: readonly Entry[] = held(inner, ws)?.entries ?? []): InForce {
  // (moved nowhere: folded, but where it binds members to their own logs, each bound member's devices as their log
  // held here says them, src/lock-moved.ts `linearOf`, made and kept as a moved one is)
  if (movedRoot(entries) === null && !bindsLogs(entries)) return { said: "chain", root: null, f: fold(entries) };
  // (each read as a reader reads it, so a topic made of it is made again as one changes)
  const logs = inner.data.record("lockLogs", ws);
  const bodies = inner.data.record("lockBodies", ws);
  const sub = inner.workspaces.owner(ws);
  const pinned = sub === null ? [] : inner.adb.personal().pinnedOf(sub);
  const own = pinned.length > 0 ? pinned : null;
  const listed = get(view(inner, ws), "stations");
  const at = now(inner);
  const p = part(inner, ws);
  const was = p.force;
  if (was !== null && was.entries === entries && was.logs === logs && was.bodies === bodies && was.own === own && was.listed === listed && at >= was.from && at < was.until) return was.made;
  const chains = logsOf(inner, ws, false);
  const names = arr(listed);
  const made = inForce(ws, entries, chains, bodiesHeld(inner, ws), inner.host.nowMs(), (key) => str(names.find((s) => s?.id === key)?.name) || undefined, sub);
  p.force = { entries, logs, bodies, own, listed, ...goodFor(chains.values(), at, entries), made };
  // (the vaults follow the state as it is made anew, whatever made it so: a person's log, a body, the clock; in a turn
  // of their own, never on the read that made it, views/vault.ts vaultCome)
  if (entries === held(inner, ws)?.entries) inner.runner.fork(laterSleep(0).pipe(Effect.andThen(Effect.sync(() => (keepSafe(inner, ws), inner.syncWorkspaceAuth?.(ws), vaultCome(inner, ws))))));
  return made;
}

/// Whether a chain that moved nowhere binds any member to a log of their own (`person`), not turned off: its state in
/// force is then made of those logs too (`inForceOf`).
function bindsLogs(entries: readonly Entry[]): boolean {
  if (!entries.some((e) => e.kind === "person")) return false;
  const f = fold(entries);
  return !f.disabled && f.persons.size > 0;
}

/// Whether `ws` is in safe mode, by the lock this device holds there: a chain not turned off, as folded, or, moved, the
/// state in force (`off` out; waiting in, since it lets nobody in). Only where it holds none on (none, or a chain
/// turned off, which a lock begun anew would not be) the workspace's view's `locked`, the cloud's word: of a moved chain
/// the cloud keeps only the chain, whose last entry is `moved` for good, and says it locked whether its root's log
/// turned it off or not. What the lock held says is kept small beside it (`lockSafe`, `keepSafe`), so a reader of it
/// (添加 station's `joinable`, for every workspace of the person's) reads a few bytes, never the chain, its logs or
/// bodies (topic-work.test.ts); read here only while none is kept yet (a database from before), and kept then.
export function safeMode(inner: Inner, ws: string): boolean {
  if (reopenedIn(inner, ws)) return true;
  const k = inner.data.record(SAFE, ws);
  let on: boolean | null;
  if (isObject(k) && (typeof k.on === "boolean" || k.on === null)) on = k.on as boolean | null;
  else {
    on = safeHeld(inner, ws);
    // (kept after what pages wait for: the page that read it writes nothing as it opens, store.ts `turn`)
    inner.runner.fork(inner.store.turn().pipe(Effect.andThen(Effect.sync(() => keepSafe(inner, ws)))));
  }
  return on ?? get(view(inner, ws), "locked") === true;
}

const SAFE = "lockSafe";

/// Whether `ws` is in safe mode by the lock held now (`safeHeld`), never by what was kept of it (`lockSafe`): what
/// the vault goes by (views/vault.ts `lockOf`), which reads the lock held anyway. The cloud's word only where none is.
export function safeNow(inner: Inner, ws: string): boolean {
  if (reopenedIn(inner, ws)) return true;
  return safeHeld(inner, ws) ?? get(view(inner, ws), "locked") === true;
}

/// Whether a moved workspace that locally caches signed `off` has a station refusing this device with `left` (safe
/// mode was turned back on and this device is not on the new roster). Short-circuits on the in-memory `left` map so
/// callers like `safeMode` read zero SQLite rows when no refusal is held.
export function reopenedIn(inner: Inner, ws: string): boolean {
  const p = inner.workspaces.get(ws)?.own.get("lock") as Part | undefined;
  if (!p || p.left.size === 0) return false;
  const h = held(inner, ws);
  return h?.head != null && movedRoot(h.entries) !== null && inForceOf(inner, ws, h.entries).said === "off";
}

/// Whether `ws` is in safe mode by the lock held (null: none held on, the view's word then).
function safeHeld(inner: Inner, ws: string): boolean | null {
  const h = held(inner, ws);
  if (h?.head && movedHere(inner, ws)) return inForceOf(inner, ws, h.entries).said !== "off";
  if (h?.head && !fold(h.entries).disabled) return true;
  return null;
}

/// Why safe mode pauses cross-station account sharing and remote tasks for an unprotected station.
export type SafeModeBlockReason = "unprotected" | "tooOld";

/// Unified safe-mode sharing block status exposed across station, new-chat, and model-picker views.
export type SafeModeBlock = {
  reason: SafeModeBlockReason;
  canManage: boolean;
  canProtect?: true;
  canUpdate?: true;
};

/// Safe-mode guard handle for a workspace (`stationsGuard`), read from the small `lockSafe` record.
export type StationSafeGuard = {
  protects: (id: string) => boolean;
  can: () => boolean;
  manages?: () => boolean;
  tooOld?: (id: string, version?: string | null, linkOld?: string | null) => boolean;
};

/// Computes the unified `SafeModeBlock` for station `id` under `guard`, or null when safe mode is off or protects it.
export function safeModeBlockFor(
  guard: StationSafeGuard | null | undefined,
  id: string,
  version?: string | null,
  linkOld?: string | null,
  canUpdate?: boolean,
): SafeModeBlock | null {
  if (guard === null || guard === undefined || guard.protects(id)) return null;
  const tooOld = guard.tooOld?.(id, version, linkOld) === true;
  const canProtect = !tooOld && guard.can();
  const canManage = guard.manages ? guard.manages() : canProtect || (tooOld && guard.can());
  return {
    reason: tooOld ? "tooOld" : "unprotected",
    canManage,
    ...(canProtect ? { canProtect: true } : {}),
    ...(tooOld && canManage && canUpdate === true ? { canUpdate: true } : {}),
  };
}

/// Whether station `id` with reported `version` and optional link `old` status is too old to join safe mode in `ws`.
function isStationTooOldForLock(
  inner: Inner,
  ws: string,
  id: string,
  moved: boolean,
  version?: string | null,
  linkOld?: string | null,
): boolean {
  if (linkOld === "station") return true;
  lockSeen(inner).read(`lock ${ws}`);
  const p = inner.workspaces.get(ws)?.own.get("lock") as Part | undefined;
  if (p?.probes.get(id) === "old") return true;
  const b = buildOf(version ?? undefined);
  if (b !== null && b >= COUNTED_FROM) {
    const floor = moved ? MOVED_FROM_BUILD : OLDEST_STATION;
    if (b < floor) return true;
  }
  return false;
}

/// `safeHeld` kept beside the lock (`lockSafe`, a record of its own in the workspace's): made again as the lock is held
/// (`hold`), as the state in force is made anew of what is held (`inForceOf`: a log, a body, this person's own log, the
/// clock), and as a refusal brings logs and bodies (`heardOut`); written only where it changed.
function keepSafe(inner: Inner, ws: string): void {
  const on = safeHeld(inner, ws);
  const { stations, keys } = on === true ? guardHeld(inner, ws) : { stations: [], keys: [] };
  const moved = on === true && movedHere(inner, ws);
  const k = inner.data.record(SAFE, ws);
  if (isObject(k) && k.on === on && k.moved === moved && equal(k.stations, stations) && equal(k.keys, keys)) return;
  inner.data.put(SAFE, ws, { on, stations, keys, moved });
}

/// What the stations' lists say of safe mode kept beside `safeHeld` (`lockSafe`'s `stations` and `keys`): the stations
/// the state in force names, and the signing keys of its devices not run out, each in order.
function guardHeld(inner: Inner, ws: string): { stations: string[]; keys: string[] } {
  const h = held(inner, ws);
  const force = inForceOf(inner, ws, h?.entries ?? []);
  if (force.said === "waiting") return { stations: [], keys: [] };
  const at = now(inner);
  const keys = [...force.f.devices.values()].flatMap((d) => (live(d, at) !== undefined && typeof d.sign_key === "string" ? [d.sign_key as string] : []));
  return { stations: [...force.f.stations.keys()].sort(), keys: keys.sort() };
}

/// Safe mode in `ws` as a station's row and page say it (views.ts `#stationsOf`): null where it is off, or not known
/// to name its stations yet (kept by a core from before, the state in force not come yet); else whether it names a
/// station (`protects`), whether the viewer could protect one from here (`can`: an owner on a device that signs,
/// as the security page offers 保护, `lock.joinStation`), whether the viewer is a workspace owner (`manages`, who alone
/// can protect stations on Settings › Security), and whether an unprotected station is too old to join safe mode
/// (`tooOld`). Read of the few bytes kept (`lockSafe`), never the chain.
export function stationsGuard(inner: Inner, ws: string): StationSafeGuard | null {
  if (inner.provider.kind !== "stillfail" || !safeMode(inner, ws)) return null;
  const k = inner.data.record(SAFE, ws);
  // (kept by a core from before, without them: kept again, in a turn of its own, as `safeMode` keeps it)
  if (isObject(k) && (!Array.isArray(k.stations) || typeof k.moved !== "boolean")) inner.runner.fork(inner.store.turn().pipe(Effect.andThen(Effect.sync(() => keepSafe(inner, ws)))));
  if (!isObject(k) || !Array.isArray(k.stations) || !Array.isArray(k.keys) || k.stations.length === 0) return null;
  const named = new Set<unknown>(k.stations);
  const keys = k.keys as unknown[];
  const moved = k.moved === true;
  // (read only where a station is not named: what the rows read otherwise is what they read before)
  const can = () => {
    lockSeen(inner).read("self");
    const signer = signers.get(inner) ?? null;
    return signer !== null && keys.includes(signer) && get(view(inner, ws), "role") === "owner";
  };
  const manages = () => get(view(inner, ws), "role") === "owner";
  const tooOld = (id: string, version?: string | null, linkOld?: string | null) =>
    isStationTooOldForLock(inner, ws, id, moved, version, linkOld);
  return { protects: (id) => named.has(id), can, manages, tooOld };
}

/// A workspace's name as the person knows it: as its view says, else as the account's list does.
export const nameOf = (inner: Inner, ws: string): string =>
  inner.cloudSync?.workspaceName(ws) ?? str(inner.data.mes().flatMap(([, me]) => arr(get(me, "workspaces"))).find((w) => get(w, "id") === ws)?.name) ?? ws;

/// What the workspace view says of the lock: its head (undefined: a cloud from before).
const cloudSays = (v: J): string | undefined => (!isObject(v) || !("lock" in v) ? undefined : `${get(v.lock, "hash") ?? ""}`);

const now = (inner: Inner) => Math.floor(inner.host.nowMs() / 1000);

/// Whether a station's lock, as it said (`theirs`), is the one held here, as far as it goes: not another lock, nor one
/// that went another way after some entry. One ahead of what is held may be (the cloud is read again for it).
function onChain(h: Held | null, theirs: Head): boolean {
  if (!h?.head) return true;
  if (theirs.genesis !== h.head.genesis) return false;
  const e = h.entries.find((x) => x.seq === theirs.seq);
  return e === undefined ? theirs.seq > h.head.seq : entryHash(e) === theirs.hash;
}

/// Whether `h` already holds the exact entry named by `theirs` (`genesis`, `seq`, `hash`).
function hasHead(h: Held | null, theirs: Head): boolean {
  if (!h?.head || theirs.genesis !== h.head.genesis) return false;
  const e = h.entries[theirs.seq];
  return e !== undefined && e.seq === theirs.seq && entryHash(e) === theirs.hash;
}

/// Locally verifies that `entries` is a non-empty, cryptographically valid workspace lock chain belonging exclusively
/// to `ws` (never trusting Cloud's response without checking both `ws` scope and `checkLock` signatures).
function verifiedWorkspaceChain(ws: string, entries: readonly Entry[], at: number): boolean {
  if (entries.length === 0 || entries.some((e) => e?.ws !== ws)) return false;
  try {
    checkLock([...entries], at);
    return true;
  } catch {
    return false;
  }
}

/// Whether a station's lock, as it said (`theirs`), is the lock held here at all: of its genesis. One on another branch
/// of it (its head an entry kept aside here, or its chain parting from the one held) is behind or level-to-be, the
/// stations and this device coming to one chain by the rules' fork choice (src/lock-keep.ts, `carry`): never one to be
/// reset on its own machine. Only a lock of another genesis is another lock (`otherLock`).
function sameLock(h: Held | null, theirs: Head): boolean {
  return !h?.head || theirs.genesis === h.head.genesis;
}

/// Whether a station holds the lock as held here (behind on it, or on another branch of it): not when it said it keeps
/// none, or another.
function keeps(inner: Inner, ws: string, station: string): boolean {
  const p = part(inner, ws);
  if (!p.heads.has(station)) return true;
  const theirs = p.heads.get(station)!;
  return theirs !== null && sameLock(held(inner, ws), theirs);
}

/// A station keeping another lock than the workspace's (a lock turned on again while it was not reached, an entry it
/// refused kept at the cloud before the cloud checked them): it takes no approval, nor anything else of this one,
/// until it is reset on its own machine and protected again.
function otherLock(inner: Inner, ws: string, station: string, said?: Head | null): CoreError {
  const name = str(arr(get(view(inner, ws), "stations")).find((s) => s.id === station)?.name) || station.slice(0, 8);
  const err = new CoreError("lock_other", t("core-misc.lock.otherLock", { name }));
  if (said != null) err.data = { head: said };
  return err;
}

/// How far the lock goes on each station of it this device reaches, asked as its lock is shown: one that keeps none or
/// another is not shown protected.
function readStations(inner: Inner, ws: string): Effect.Effect<void> {
  const p = part(inner, ws);
  const h = held(inner, ws);
  const f = stateOf(inner, ws, h?.entries ?? []);
  const base = p.base ?? bases.get(inner) ?? null;
  if (!h?.head || f.disabled || base === null || !f.devices.has(base)) return Effect.void;
  return Effect.forEach(
    [...f.stations.keys()],
    (id) =>
      Effect.map(Effect.result(inner.stations.requests.call(new StationAddr(ws, id), "GET", "/lock?after=999999999", null, { quiet: true, dial: true })), (r) => {
        if (r._tag !== "Success") return;
        // (told only where it says another head than it did: a read that brought nothing new makes nothing again)
        const head = readHead(get(r.success, "head"));
        if (p.heads.has(id) && sameHead(p.heads.get(id)!, head)) return;
        p.heads.set(id, head);
        touch(inner, ws);
      }),
    { concurrency: 4, discard: true },
  );
}
const daysLeft = (secs: number) => Math.max(0, Math.ceil(secs / 86400));

/// Whether two heads a station said are the same (none, or the same entry of the same lock).
const sameHead = (a: Head | null, b: Head | null): boolean => a === b || (a !== null && b !== null && a.seq === b.seq && a.hash === b.hash && a.genesis === b.genesis);

export function install(inner: Inner): void {
  hooks.enrolled = enrolled;
  hooks.roster = roster;
  hooks.added = added;
  hooks.pendingDrop = (inner, ws, id) => {
    const items = pendingHeld(inner, ws);
    if (items.some((x) => x.id === id)) return putPending(inner, ws, items.filter((x) => x.id !== id));
    // (a moved workspace's: statements in the person's own log, their bodies kept here let go of too)
    const sub = inner.workspaces.owner(ws);
    const gone = new Set(sub === null ? [] : (inner.adb.personal().dropStated(sub, id) ?? []));
    if (gone.size === 0) return;
    inner.data.put("lockBodies", ws, { bodies: bodiesHeld(inner, ws).filter((b) => !gone.has(bodyHash(b) ?? "")) });
    touch(inner, ws);
  };
  hooks.lockRefused = refused;
  hooks.lockWaiting = waiting;
  inner.cloudSync.carry = (ws) => carried(inner, ws);
  inner.cloudSync.carryPerson = (ws) => carriedPerson(inner, ws);
  handlers.lock = (core, call, _progress, _at, ctx) => run(core, call as Of, ctx);
  handlers.lockPrompt = (core, call, _progress, _at, ctx) => runPrompt(core, (call as Extract<Call, { kind: "lockPrompt" }>).name, (call as Extract<Call, { kind: "lockPrompt" }>).params, ctx);
  // The signing key, once (it is the device's).
  const loaded = Deferred.makeUnsafe<void>();
  signerLoads.set(inner, loaded);
  inner.runner.fork(Effect.ensuring(
    // (one that could not be read is none this run, not kept as none for the next: `signerShown`)
    Effect.map(Effect.result(Signer.load(inner.host)), (r) => (r._tag === "Success" ? signerKnown(inner, r.success?.id ?? null) : signerKnown(inner, null, false))),
    Effect.sync(() => {
      Deferred.doneUnsafe(loaded, Effect.void);
      inner.startRead("signer");
    }),
  ));
  // The workspace view says how far the cloud's lock goes and how many wait: read again when that changes.
  inner.data.onChange((topic) => {
    if (topic.topic !== "workspace" || inner.provider.kind !== "stillfail") return;
    const ws = topic.workspace as string;
    // The prompts name the workspaces, and follow the person's role in each.
    lockSeen(inner).touch("prompts");
    // Its stations may have changed (one taken out): what is pending of its person's own lock is brought as their
    // stations stand now, the cloud's way where the last was taken out (personal-lock.ts `stationsChanged`).
    const owner = inner.workspaces.owner(ws);
    if (owner !== null) inner.adb.personal().stationsChanged(owner);
    const says = cloudSays(view(inner, ws));
    if (says === undefined) return;
    readSaid(inner, ws, says);
  });
  inner.router.owners.push(owner(inner));
  // The stations tell their locks' changes (station/src/mesh/lock-events.ts): the workspace's read of the one that told
  // (and of each as its link opens), the person's own of their stations.
  // (only where there is a lock: one turned on meanwhile is told by the cloud's view as before. Held here, or none
  // held and the cloud's view saying there is one: a device that let go of a lock its stations keep, #5540, or never
  // read it of them, has it of the first of them it reaches again, not only once the cloud's view next changes)
  // (a lock held that was turned off and that nothing says moved on, of a station the Hub carries: nothing read, a
  // read of one such station reading every station of the workspace, `readLockOf`)
  const readAt = (address: string): Effect.Effect<void, CoreError> => {
    const ws = ofAddress(address);
    if (inner.provider.kind !== "stillfail" || !(held(inner, ws)?.head || cloudSays(view(inner, ws)))) return Effect.void;
    if (offSettled(inner, ws) && hubCarried(inner, StationAddr.parse(address))) return Effect.void;
    return Effect.asVoid(readLockOf(inner, ws, [address.slice(ws.length + 1)]));
  };
  inner.stations.also.push({
    read: readAt,
    // Its stream went on from where the device was: what changed of its locks meanwhile it tells again (its `lock` and
    // `person` events are kept, the latest of each, for a device coming back: station/src/mesh/lock-events.ts), so
    // nothing is read again where this run's read of it went well. Read again as it opened, every station each time
    // the app came back, a phone asked each station's /lock and /lock/heads at every return (55 times each in 65
    // minutes, 2026-12-04).
    resumed: (address) => Effect.suspend(() => (readOfStationStands(inner, address) ? Effect.void : readAt(address))),
    event: (address, name, data, _readGen, again) => {
      if (inner.provider.kind !== "stillfail") return;
      const ws = ofAddress(address);
      if (name === "lock" && get(data, "workspace") === ws) {
        // (the head of a lock held that was turned off, told again: nothing moved)
        if (offSettled(inner, ws) && sameHead(readHead(get(data, "head")), held(inner, ws)?.head ?? null)) return;
        const station = address.slice(ws.length + 1);
        // (no longer standing as it is told, not as its read runs: the stream's place moves past this event now, and
        // the read queued may be dropped with the link, `scheduler.drop`; one out already stands no more either)
        readBegins(inner, address);
        inner.scheduler.enqueue(address, `lock/${ws}/${station}`, Priority.background, Effect.ignore(readLockOf(inner, ws, [station])));
      } else if (name === "person") {
        const sub = inner.workspaces.owner(ws);
        // (told again as its stream came back: a change from before it opened, which a read of the station sent since it
        // opened heard already, `personReadSince`)
        if (sub === null || (again === true && personReadSince(inner, sub, address))) return;
        const told = personToldRead(inner, sub, address, data, again === true);
        if (told === null) return;
        const unmark = Effect.sync(() => void (told !== "" && personToldOf(inner).delete(told)));
        inner.scheduler.enqueue(address, `personal/${sub}`, Priority.background, Effect.ignore(Effect.tapError(inner.adb.personal().refresh(sub, address), () => unmark)));
      }
    },
    // (read as its stream goes on, as `resumed` says)
    resume: true,
  });
}

/// Whether the lock held of `ws` is one turned off (a verified chain ending in `disable`) that nothing says moved on: the
/// cloud's view saying none or that head, on a workspace given a Hub (on one without, its stations are dialed anyway and
/// read as before). A station's stream opening or going on, or its `lock` event telling that head again, reads nothing
/// of it then; the cloud's view or a station telling another head, the lock or 安全 shown, a station reached another way
/// than the Hub (`hubCarried`: safe mode on there, the Hub refusing it `workspace_locked`) reads it as before.
/// Never a lock in force: the cloud saying none of one is read of its stations as before.
export function offSettled(inner: Inner, ws: string, says = cloudSays(view(inner, ws))): boolean {
  const h = held(inner, ws);
  if (h?.head == null || !fold(h.entries).disabled) return false;
  if (says !== undefined && says !== "" && says !== h.head.hash) return false;
  return inner.stations?.wire?.hubConfigured?.(ws) === true;
}

/// The `person` events read this run, by what each said and the head pinned here as it came (`personToldRead`).
const personTolds = new WeakMap<Inner, Set<string>>();
function personToldOf(inner: Inner): Set<string> {
  let s = personTolds.get(inner);
  if (s === undefined) personTolds.set(inner, (s = new Set()));
  return s;
}

/// What a `person` event of station `address` (`{genesis, length, head}`, station/src/mesh/lock-events.ts) has read of
/// it: null, nothing (the chain pinned here is that genesis, length and head; one with no `head`, from an older station,
/// told again as its stream came back; the same said of the same station with the same pinned head read once this run
/// already: a station that stays behind, not taking an entry it cannot keep yet, would be read at each replay); else
/// that station alone is read, by the key it is noted under ("" for one not noted: an older station's live event).
export function personToldRead(inner: Inner, sub: string, address: string, data: unknown, again: boolean): string | null {
  const head = get(data, "head");
  if (typeof head !== "string") return again ? null : "";
  const genesis = get(data, "genesis");
  const length = get(data, "length");
  const pinned = inner.adb.personal().pinnedOf(sub);
  const pinnedHead = pinned.length === 0 ? "" : hashOf(pinned[pinned.length - 1]!);
  if (pinned.length > 0 && entryHash(pinned[0]!) === genesis && pinned.length === length && pinnedHead === head) return null;
  const key = `${sub}\0${address}\0${String(genesis)}:${String(length)}:${head}\0${pinnedHead}`;
  const told = personToldOf(inner);
  if (told.has(key)) return null;
  told.add(key);
  return key;
}

/// The number of the station's latest stream, handed over from one still heard or not (link.ts `Link.stream`; 0 while
/// none opened): a read of it sent while that is the latest hears all that stream tells again.
function streamOf(inner: Inner, address: string): number {
  return inner.stations?.streamOf?.(address) ?? 0;
}

/// The stations (`ws/id`) whose last read of the lock this run was whole and taken (`readLockOnce`): its chain, and
/// on a moved workspace the logs and bodies it gives (`givenOf` `complete`, and none of what it asked for still lacked
/// once taken, `still`). Let go of as another read of it begins.
const stoods = new WeakMap<Inner, Set<string>>();
function stoodOf(inner: Inner): Set<string> {
  let s = stoods.get(inner);
  if (s === undefined) stoods.set(inner, (s = new Set()));
  return s;
}
/// The reads of each station's lock (`ws/id`), numbered as they begin: only the latest begun stands as it ends (one
/// begun before it and ending after never stands in its place, as that one may have failed).
const stoodReads = new WeakMap<Inner, Map<string, number>>();
function readBegins(inner: Inner, address: string): number {
  let m = stoodReads.get(inner);
  if (m === undefined) stoodReads.set(inner, (m = new Map()));
  const no = (m.get(address) ?? 0) + 1;
  m.set(address, no);
  stoodOf(inner).delete(address);
  return no;
}

/// Whether this run's last read of the station's lock went well, nothing of it to be read again as its stream goes on:
/// it answered with the head held here (none, none held), so nothing is to be carried to it either, and has not refused
/// this device, said it waits or been found behind since.
function readOfStationStands(inner: Inner, address: string): boolean {
  const ws = ofAddress(address);
  const id = address.slice(ws.length + 1);
  const p = part(inner, ws);
  if (!stoodOf(inner).has(address) || !p.heads.has(id) || !sameHead(p.heads.get(id)!, held(inner, ws)?.head ?? null)) return false;
  return !p.unreachable.has(id) && !p.refused.has(id) && !p.behind.has(id) && !p.left.has(id) && !p.leftApps.has(id) && !p.waitingAt.has(id) && !p.leftFirst.has(id) && p.probes.get(id) !== "old";
}

/// The lock read as the workspace view says it moved on (`says`, how far): once for each. One the cloud turned away for
/// too many asks is not taken as read: it is read again a little later, else it stayed behind until the lock moved on
/// again (a device put in the lock while its person's devices asked a lot was not let in for minutes).
function readSaid(inner: Inner, ws: string, says: string): void {
  let at = readAt.get(inner);
  if (!at) readAt.set(inner, (at = new Map()));
  if (at.get(ws) === says && held(inner, ws) !== null) return;
  // Held as far already (a station told it first).
  if (says !== "" && held(inner, ws)?.head?.hash === says) return;
  // Unlocked Hub-routed workspace with no lock held locally: Cloud's explicit `lock: null` (`says === ""`)
  // must not dial all stations over iroh. When a lock IS held locally, `says === ""` still runs reset verification,
  // but of one turned off: nothing to verify (`offSettled`, the one judgement `readAt` goes by too).
  if (says === "" && !held(inner, ws)?.head && inner.stations?.wire?.hubConfigured?.(ws) === true) return;
  if (offSettled(inner, ws, says)) return;
  at.set(ws, says);
  const forget = () => Effect.sync(() => void (at.get(ws) === says && at.delete(ws)));
  const again = Effect.andThen(Effect.sleep(LIMITED_WAIT), Effect.sync(() => { const now = cloudSays(view(inner, ws)); if (now !== undefined) readSaid(inner, ws, now); })); // timer: a retry after a failure (429)
  const enqueue = () => inner.scheduler.enqueue("cloud", `lock/${ws}`, Priority.background, Effect.tapError(read(inner, ws), (e) => Effect.andThen(forget(), e.code === "rate_limited" ? Effect.sync(() => void inner.runner.fork(again)) : Effect.void)));
  // Of a workspace not in view whose stations wait to be dialed behind the one in view (link.ts `reconcile`): read once
  // they are, not dialing them itself first (as the app started, every workspace's view came and each read dialed all
  // its stations at once, those of the one in view waiting behind them, 2026-12-04). Their waits are bounded
  // (`OTHER_WORKSPACE_MOST_MS`), so this one is.
  if (inner.stations?.dialsLaterIn?.(ws) === true) inner.runner.fork(Effect.andThen(inner.stations.dialed(ws), Effect.sync(enqueue)));
  else enqueue();
  pairs.reading(inner, ws);
}

/// Whether `ws`'s stations are followed by this device (`StationsSync.linksWorkspace`; true in tests without sync).
function workspaceLinked(inner: Inner, ws: string): boolean {
  return inner.stations?.linksWorkspace ? inner.stations.linksWorkspace(ws) : true;
}

/// The lock and the devices that came, read from the workspace's stations and held (from the cloud only when none of
/// them answers: older ones, offline, or refusing this device; the root AGENTS.md, The cloud is the account system); a
/// lock that moved on lets the stations that refused this device be tried again.
export function read(inner: Inner, ws: string): Effect.Effect<void, CoreError> {
  // What changed while it read is read again: an ask made meanwhile under the same key was folded into this one.
  return Effect.gen(function* () {
    if (inner.provider.kind === "stillfail" && workspaceLinked(inner, ws)) {
      const said = { refused: false };
      if (yield* readLockOf(inner, ws, lockStations(inner, ws), said)) {
        // If Cloud advertises a newer head on the same active pinned root (e.g. another device committed seq N+1 via
        // Cloud CAS while stations lagged at seq N), pull from Cloud and verify locally (`verifiedWorkspaceChain` +
        // `hold`). Never pull a foreign root over an active pinned lock, and never resurrect a reset lock when every
        // answering station reported `head === null`.
        const nowHeld = held(inner, ws);
        const saysHead = readHead(get(view(inner, ws), "lock"));
        if (
          nowHeld?.head != null
          && !fold(nowHeld.entries).disabled
          && saysHead !== null
          && saysHead.genesis === nowHeld.head.genesis
          && !hasHead(nowHeld, saysHead)
        ) {
          yield* Effect.ignore(readOnce(inner, ws), { log: "Unhandled", message: "lock read from cloud after station lag" });
        }
        return;
      }
      // Refused by the stations it reached, a lock held: each refusal tells the lock's last entries (refusedFor), so
      // it is not read of the cloud (each of a person's refused devices did, as each entry was signed, and used up the
      // account's budget: enrolling a station was turned away). They are asked again instead, which tells it again.
      if (said.refused && held(inner, ws)?.head) {
        refusedAgain(inner, ws);
        return;
      }
    }
    for (let round = 0; round < 3; round++) {
      const before = cloudSays(view(inner, ws));
      yield* readOnce(inner, ws);
      if (cloudSays(view(inner, ws)) === before) return;
    }
  });
}

function readOnce(inner: Inner, ws: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    const sub = inner.workspaces.owner(ws);
    if (sub === null) return;
    const was = held(inner, ws);
    const activePinned = was?.head != null && !fold(was.entries).disabled;
    const cloud = (path: string) => inner.provider.request(sub, "GET", `/v1/workspaces/${encodeURIComponent(ws)}${path}`, null);
    // What follows what is held, when it is the same lock; all of it otherwise.
    const said = yield* cloud(`/lock?after=${was?.head ? was.head.seq : -1}`);
    const head = readHead(get(said, "head"));
    // Zero trust in Cloud: Cloud alone can neither clear nor replace an active pinned workspace lock root. Only
    // stations all keeping none (`readLockOf`) or a verified `disable` entry can end a pinned lock.
    if (activePinned && (head === null || head.genesis !== was!.head!.genesis)) return;
    const more = arr(get(said, "entries")) as Entry[];
    const same = was?.head && head && was.head.genesis === head.genesis;
    // Of the same lock, its entries are signed entries as a station's are (it only carries them): what goes on from the
    // head held is taken, one behind changes nothing, and a chain gone another way is read whole and kept with what is
    // held, the rules choosing (`hold`), as a station's is (readLockOnce).
    const how = same ? ahead(was!, head!, more, get(said, "after_hash")) : null;
    let entries = same ? (Array.isArray(how) ? [...was!.entries, ...how] : was!.entries) : more;
    let parted: Entry[] = [];
    if (how === "parts") parted = arr(get(yield* cloud("/lock"), "entries")) as Entry[];
    if (!same && head && (more.length === 0 || more[0]!.seq !== 0)) entries = arr(get(yield* cloud("/lock"), "entries")) as Entry[];
    // Cryptographically verify Cloud's chain (`ws` scope + signatures via `checkLock`) BEFORE touching `p.shown` or `hold()`.
    if (head !== null) {
      if (how === "parts") {
        if (!verifiedWorkspaceChain(ws, parted, now(inner)) || entryHash(parted[0]!) !== head.genesis) return;
      } else if (how !== "behind") {
        if (
          !verifiedWorkspaceChain(ws, entries, now(inner))
          || entries.length !== head.seq + 1
          || entryHash(entries[0]!) !== head.genesis
          || entryHash(entries[entries.length - 1]!) !== head.hash
        ) {
          return;
        }
      }
    }
    const seen = head === null ? null : yield* Effect.orElseSucceed(Effect.map(cloud("/devices"), (r): J[] | typeof SEEN_KEPT => arr(get(r, "devices"))), () => SEEN_KEPT);
    if (head !== null) {
      const p = part(inner, ws);
      for (const e of entries) p.shown.add(hashOf(e));
      for (const e of parted) p.shown.add(hashOf(e));
    }
    yield* hold(inner, ws, sub, how === "behind" || how === "parts" ? was!.head : head, entries, seen, parted, false, false, true);
  });
}

/// How a keeper's chain of the lock held stands to it, by its head (`theirs`) and its entries after the head held
/// (`more`, as `GET /lock?after=` answers; `after_hash`, where it says one, the hash of its entry at the head held's
/// place): behind on it or level (its head the entry held at that place), going on from its head (the entries after,
/// each at its place and each `prev` the hash of the one before), or parted from it: another entry at a place held, an
/// `after_hash` that differs, a `prev` that does not hold. Only the second is put after what is held as it is; one that
/// parts is read whole and kept with it, the rules choosing (`hold`).
function ahead(was: Held, theirs: Head, more: Entry[], afterHash: unknown): Entry[] | "behind" | "parts" {
  const head = was.head!;
  const mine = was.entries[theirs.seq];
  if (theirs.seq <= head.seq) return mine !== undefined && hashOf(mine) === theirs.hash ? "behind" : "parts";
  if (typeof afterHash === "string" && afterHash !== head.hash) return "parts";
  const after = more.filter((e) => e.seq > head.seq);
  const chain = [...was.entries, ...after];
  return after.length > 0 && links(chain, head.seq + 1) && hashOf(chain[chain.length - 1]!) === theirs.hash ? after : "parts";
}

/// The stations a lock is read of: those it names, then the workspace's others.
function lockStations(inner: Inner, ws: string): string[] {
  const h = held(inner, ws);
  const f = stateOf(inner, ws, h?.entries ?? []);
  const named = h?.head && !f.disabled ? [...f.stations.keys()] : [];
  const all = arr(get(view(inner, ws), "stations")).map((s) => s?.id).filter((id): id is string => typeof id === "string");
  return [...new Set([...named, ...all])];
}

/// The lock read of `stations` (each one's GET /lock, and the devices that came to it): held when one of them answered,
/// as the longest chain that goes on from the one held (one that keeps another lock or none says so, and is not taken);
/// false when none did (nothing held then; `said.refused`: one refused this device for the lock).
/// None held (or the one held turned off): every station of the workspace is read, whichever was to be (one told, one
/// whose link opened), since which lock to take is chosen among all their answers (readLockOnce); one read alone would
/// have its lock taken, whatever the others keep. One such read at a time: another asked meanwhile (each link opening
/// again at once, after the network came back) waits for its answer and asks nothing itself.
function readLockOf(inner: Inner, ws: string, stations: string[], said?: { refused: boolean }): Effect.Effect<boolean, CoreError> {
  return Effect.suspend(() => {
    const was = held(inner, ws);
    if (was?.head && !fold(was.entries).disabled) return readLockOnce(inner, ws, stations, said);
    const p = part(inner, ws);
    const tell = (r: { got: boolean; refused: boolean }) => {
      if (r.refused && said) said.refused = true;
      return r.got;
    };
    if (p.reading !== null) return Effect.map(Deferred.await(p.reading), tell);
    const flight = Deferred.makeUnsafe<{ got: boolean; refused: boolean }, CoreError>();
    p.reading = flight;
    const all = lockStations(inner, ws);
    const mine = { refused: false };
    // A fiber of the core's, not of whoever asked first: that one going away (its link closed again as it read) does
    // not end the read for the others waiting on it, who would be left with none held and nothing to read it again.
    inner.runner.fork(
      readLockOnce(inner, ws, all.every((id) => stations.includes(id)) ? stations : all, mine).pipe(
        Effect.map((got) => ({ got, refused: mine.refused })),
        Effect.onExit((exit) => Effect.sync(() => {
          if (p.reading === flight) p.reading = null;
          Deferred.doneUnsafe(flight, exit);
        })),
        Effect.exit,
      ),
    );
    return Effect.map(Deferred.await(flight), tell);
  });
}

function readLockOnce(inner: Inner, ws: string, stations: string[], said?: { refused: boolean }): Effect.Effect<boolean, CoreError> {
  return Effect.gen(function* () {
    const sub = inner.workspaces.owner(ws);
    if (sub === null || stations.length === 0) return false;
    const p = part(inner, ws);
    const was = held(inner, ws);
    const off = was?.head ? fold(was.entries).disabled : true;
    const ask = (id: string, path: string) => Effect.result(inner.stations.requests.call(new StationAddr(ws, id), "GET", path, null, { quiet: true, dial: true }));
    // (whether a station said another head than it did before: what its lock shows, `keeps`, told as the lock is held)
    let headsMoved = false;
    let probesChanged = false;
    const allLeftSeqAtStart = new Map(p.leftSeq);
    const clearStationLeft = (stationId: string): boolean => {
      const hadLeft = p.left.delete(stationId);
      const hadApps = p.leftApps.delete(stationId);
      const hadWaiting = p.waitingAt.delete(stationId);
      const hadFirst = p.leftFirst.delete(stationId);
      return hadLeft || hadApps || hadWaiting || hadFirst;
    };
    const applyPionMoved = (id: string, expectedGenesis: string, leftAtStart: number, logs: readonly J[], bodies: readonly J[]): void => {
      const cur = held(inner, ws);
      if (!cur?.head || cur.head.genesis !== expectedGenesis || movedRoot(cur.entries) === null) return;
      const wasForcePion = inForceOf(inner, ws, cur.entries);
      const logsKept = keepLogs(inner, ws, logs);
      const bodiesKept = keepBodies(inner, ws, bodies);
      const forceAfterPion = inForceOf(inner, ws, cur.entries);
      const newlyOffPion = forceAfterPion.said === "off" && (wasForcePion.said !== "off" || wasForcePion.checked?.head !== forceAfterPion.checked?.head);
      let leftCleared = false;
      if (newlyOffPion) {
        // Clear pre-`off` refusals across stations, while preserving any refusal recorded AFTER this read began
        // (e.g. another station already enforcing a subsequent reopen while an earlier `off` response was in flight).
        const knownLeft = new Set<string>([...p.left.keys(), ...p.leftApps.keys(), ...p.waitingAt, ...p.leftFirst]);
        for (const s of knownLeft) {
          if ((p.leftSeq.get(s) ?? 0) === (allLeftSeqAtStart.get(s) ?? 0) && clearStationLeft(s)) leftCleared = true;
        }
      } else if (forceAfterPion.said !== "waiting" && (p.leftSeq.get(id) ?? 0) === leftAtStart) {
        if (clearStationLeft(id)) leftCleared = true;
      }
      if (logsKept || bodiesKept || leftCleared) {
        keepSafe(inner, ws);
        moved(inner, ws);
        touch(inner, ws);
      }
      if (leftCleared) pairs.moved(inner, ws);
    };
    const answers = yield* answersOf(
      inner,
      stations.map((id) =>
        Effect.gen(function* () {
          const leftAtStart = p.leftSeq.get(id) ?? 0;
          // (read again: it stands only once this read of it is whole and taken, `readOfStationStands`)
          const readNo = readBegins(inner, `${ws}/${id}`);
          const r = yield* ask(id, `/lock?after=${was?.head && !off ? was.head.seq : -1}`);
          if (r._tag === "Success") {
            if (p.unreachable.delete(id)) headsMoved = true;
          } else if (r.failure.code === "lock_other" || r.failure.code === "lock_unconfirmed") {
            if (p.unreachable.delete(id)) headsMoved = true;
          } else if (!p.unreachable.has(id)) {
            p.unreachable.add(id);
            headsMoved = true;
          }
          if (r._tag === "Failure" && r.failure.code === "lock_unconfirmed" && said) said.refused = true;
          if (r._tag === "Failure" && (r.failure.status === 404 || /404|no route/.test(r.failure.message))) {
            if (p.probes.get(id) !== "old") {
              p.probes.set(id, "old");
              probesChanged = true;
            }
          }
          // One from before this was read of serves none of it (its devices read the cloud).
          if (r._tag === "Success" && arr(get(r.success, "serves")).includes("told")) p.serving.add(id);
          else p.serving.delete(id);
          if (r._tag === "Success" && arr(get(r.success, "serves")).includes("forks")) p.forks.add(id);
          else p.forks.delete(id);
          if (r._tag === "Success" && arr(get(r.success, "serves")).includes("device-keys")) p.deviceKeys.add(id);
          else p.deviceKeys.delete(id);
          if (r._tag === "Success") p.deviceKeysSaid.add(id);
          if (r._tag === "Success") {
            const readyMoved = SERVES_MOVED.every((x) => arr(get(r.success, "serves")).includes(x));
            keepServes(inner, ws, id, readyMoved, arr(get(r.success, "serves")).includes("rootout"), arr(get(r.success, "serves")).includes("heads"));
            if (movedHere(inner, ws) && !readyMoved) {
              if (p.probes.get(id) !== "old") {
                p.probes.set(id, "old");
                probesChanged = true;
              }
            } else if (p.probes.get(id) === "old") {
              p.probes.delete(id);
              probesChanged = true;
            }
          }
          if (r._tag !== "Success") return null;
          // Require an explicit `head: null` or complete valid `Head` (`seq >= 0`, 64-hex `hash` & `genesis`):
          // never treat missing/malformed `head` or empty `genesis` as a valid head or reset evidence.
          const classified = classifyLockHead(r.success);
          if (classified.kind === "unknown") return null;
          if (!p.serving.has(id)) {
            // Pion stations omit `"told"` from `serves` while still serving explicit `head: null` + a signed `reset`
            // receipt. Accept ONLY an explicit `head: null` with a cryptographically verified `LockResetReceipt` for
            // our active moved root, keeping the `"told"` capability gate intact for all other responses.
            const verifiedReset =
              classified.kind === "empty"
              && was?.head != null
              && movedRoot(was.entries) !== null
              && HEX64.test(was.head.genesis)
                ? verifyLockResetReceipt(ws, id, was.head.genesis, get(r.success, "reset"))
                : null;
            const observedHead = classified.kind === "empty" ? null : classified.head;
            if (!p.heads.has(id) || !sameHead(p.heads.get(id)!, observedHead)) headsMoved = true;
            p.heads.set(id, observedHead);
            // Pion stations omit `"told"` while serving `/lock/heads` + `/lock/given` (`heads`, `bodies`). Apply when
            // `givenOf` completes ONLY if the subsequent request succeeded (`complete === true`) and the locally pinned
            // genesis still matches `was.head.genesis` (so delayed old-genesis reads are discarded, late same-genesis
            // Pion responses past `OTHERS_MS` still take effect, and subsequent refusals never get wiped).
            if (
              classified.kind === "head"
              && was?.head != null
              && !off
              && classified.head.genesis === was.head.genesis
              && movedRoot(was.entries) !== null
            ) {
              const serves = arr(get(r.success, "serves"));
              if (serves.includes("heads") || (serves.includes("bodies") && serves.includes("logs"))) {
                const g = yield* givenOf(inner, ws, id, { heads: serves.includes("heads"), bodies: serves.includes("bodies"), logs: serves.includes("logs"), always: true });
                if (g.complete) applyPionMoved(id, was.head.genesis, leftAtStart, g.logs, g.bodies);
              }
            }
            if (verifiedReset === null) return null;
            return { id, head: null, entries: [], parts: false, known: [], bodies: [], lacking: [], logs: [], reset: verifiedReset, receiptOnly: true, whole: false, readNo, still: NOTHING_STILL };
          }
          const head = classified.kind === "empty" ? null : classified.head;
          if (!p.heads.has(id) || !sameHead(p.heads.get(id)!, head)) headsMoved = true;
          p.heads.set(id, head);
          const more = arr(get(r.success, "entries")) as Entry[];
          let entries: Entry[] | null = null;
          // (of the lock held and on: whether its chain parts from the one held, read whole then, its entries kept with
          // what is held and the rules choosing, `hold`)
          let parts = false;
          const how = was?.head && !off && head !== null && head.genesis === was.head.genesis ? ahead(was, head, more, get(r.success, "after_hash")) : null;
          if (head === null) entries = [];
          else if (how === "behind") entries = null;
          else if (Array.isArray(how)) entries = [...was!.entries, ...how];
          else if (how === null && more[0]?.seq === 0) entries = more;
          else {
            const all = yield* ask(id, "/lock");
            entries = all._tag === "Success" ? (arr(get(all.success, "entries")) as Entry[]) : null;
            parts = how === "parts";
          }
          // What it keeps, as far as this read shows it (its chain gone by): what it lacks of what this device keeps is
          // carried to it (`carry`).
          const known = head === null ? [] : how === "behind" ? was!.entries.slice(0, head.seq + 1) : entries;
          // What it shows counts as far as the lock names it: its own removal, and what follows, is not taken of it (whose
          // taking counts are the stations the lock names after an entry, `Lock.#signed`; one taken out is brought it
          // behind, and takes it, but its removal waits for those left).
          const out = entries === null ? -1 : entries.findIndex((e) => e.kind === "station.remove" && get(e.body, "key") === id);
          const shown = out > 0 ? entries!.slice(0, out) : entries;
          const named = out > 0 ? { seq: out - 1, hash: entryHash(shown![out - 1]!), genesis: head!.genesis } : head;
          // What a workspace said in its people's logs is made of (`serves` `bodies`, `logs`): read where its chain moved,
          // and before that where a station keeps any body (the owner's device states the workspace before it signs
          // `moved`): the bodies first, the logs only where they hold any, so that a station with none is asked once.
          const serves = arr(get(r.success, "serves"));
          const moves = movedRoot(entries ?? was?.entries ?? []) !== null;
          // (and, chains handed over by themselves, of an owner's chain: the logs it binds, which its plan reads as an ask
          // comes and before its `moved`, `movedBySelf`; read whoever's turn it is yet, since 14 days pass on the clock
          // alone, `mayHandOver`)
          const owns = handsOver(inner) && (entries ?? was?.entries ?? []).length > 0 && fold(entries ?? was!.entries).members.get(sub)?.role === "owner";
          // (and of a chain that moved nowhere binding members to their own logs: those logs, which its state in force
          // is made of, `inForceOf`)
          const binds = bindsLogs(entries ?? was?.entries ?? []);
          const { bodies, lacking, logs, complete, still } = yield* givenOf(inner, ws, id, { heads: serves.includes("heads"), bodies: serves.includes("bodies"), logs: serves.includes("logs"), always: moves || owns || binds });
          const reset = head === null ? get(r.success, "reset") : null;
          // (whole: what the moved state is made of given in full, where it gives it)
          return { id, head: named, entries: shown, parts, known, bodies, lacking, logs, reset, receiptOnly: false, whole: complete, readNo, still };
        }),
      ),
      () => OTHERS_MS,
      stations.map((id) => `${ws}/${id}`),
    );
    const served = answers.flatMap((r) => (r._tag === "Success" && r.success !== null ? [r.success] : []));
    if (served.length === 0) {
      if (probesChanged || headsMoved) touch(inner, ws);
      return false;
    }
    // Of the lock held: the longest chain that goes on from the one held, where all that do agree as far as they go and
    // none parts from it; else every entry they showed is kept with what is held and the rules choose (`hold`). Never
    // spliced: an entry is put after one only where it says that one's hash. Another lock's is not taken; none longer
    // and none parting, what is held stays.
    let head = was?.head ?? null;
    let entries = was?.entries ?? [];
    const parted: Entry[] = [];
    if (!off) {
      const on: { head: Head; entries: Entry[] }[] = [];
      for (const a of served) {
        if (a.head === null || a.entries === null || a.head.genesis !== head!.genesis) continue;
        if (a.parts) parted.push(...a.entries);
        else if (a.entries.length === a.head.seq + 1 && a.head.seq > head!.seq) on.push({ head: a.head, entries: a.entries });
      }
      on.sort((x, y) => y.entries.length - x.entries.length);
      for (const a of on) {
        if (head!.seq < a.head.seq) {
          head = a.head;
          entries = a.entries;
        } else if (hashOf(entries[a.head.seq]!) !== a.head.hash) parted.push(...a.entries.slice(was!.head!.seq + 1));
      }
    } else {
      // None held (or the one held turned off, whose own chain is not taken again): which lock of those the stations
      // keep. The workspace's view names the one its stations keep (the cloud is sent every entry), and is preferred:
      // where a station keeps that lock, the others' locks are not considered, and of its chains, those holding the
      // entry the view names come first, so that of two that went their own way after some entry the one the view is
      // on is taken. Only a preference, never a refusal: where no station keeps the lock it names (or it names none),
      // what they keep is taken still, so the cloud's word cannot keep a device from the lock honest stations keep (the
      // root AGENTS.md, The cloud is the account system). Nor does it give the cloud more than it had: the order of the
      // stations in its view was what chose before (the first lock, then any other replacing it).
      const says = readHead(get(view(inner, ws), "lock"));
      const whole = served.flatMap((a) =>
        a.head !== null && a.entries !== null && a.entries.length === a.head.seq + 1 && !(was?.head && a.head.genesis === was.head.genesis) ? [{ head: a.head, entries: a.entries }] : [],
      );
      const ofSays = says?.genesis ? whole.filter((a) => a.head.genesis === says.genesis) : [];
      const considered = ofSays.length > 0 ? ofSays : whole;
      const onSays = (a: { head: Head; entries: Entry[] }) => !!says?.genesis && a.head.genesis === says.genesis && a.head.seq >= says.seq && entryHash(a.entries[says.seq]!) === says.hash;
      // (where they keep locks of several genesis and the view names none of them, nothing tells them apart: the first
      // in the stations' order is taken)
      const ordered = [...considered.filter(onSays), ...considered.filter((a) => !onSays(a))];
      if (ordered.length > 0) {
        head = ordered[0]!.head;
        entries = ordered[0]!.entries;
        // Then the longest that goes on from it: of one lock, one station behind another is not what is taken.
        for (const a of ordered) {
          if (a.head.genesis !== head.genesis || a.head.seq <= head.seq || entryHash(a.entries[head.seq]!) !== head.hash) continue;
          head = a.head;
          entries = a.entries;
        }
      }
    }
    // None keeps a lock: none, where none was held, or where every station the held one names says so. A station the
    // held lock does not name (added to the workspace and not protected yet: it goes by the cloud's word, lets the
    // members in and answers that it keeps none) says nothing of it: asked alone as its link opened, its answer was
    // every station's asked, and the device forgot a lock the others kept, with nothing to read it again (#5540).
    const none = new Set(served.filter((a) => a.head === null).map((a) => a.id));
    const latestHeld = held(inner, ws);
    // If local lock state changed while station reads were in flight (cleared, advanced, adopted, or newly confirmed),
    // never let a stale empty read delete or overwrite the newer lock.
    const changedWhileReading =
      (latestHeld?.head?.genesis ?? null) !== (was?.head?.genesis ?? null)
      || (latestHeld?.head?.hash ?? null) !== (was?.head?.hash ?? null)
      || (latestHeld?.head != null && latestHeld.cloudOnly !== true && was?.cloudOnly === true);
    const isMovedWas = was?.head != null && movedRoot(was.entries) !== null;
    // Snapshot pre-read `inForce` BEFORE merging this round's logs/bodies so `newlyOff` still detects an `off`
    // transition delivered in this read and clears stale `left` refusals across offline stations too.
    const wasForceBefore = isMovedWas ? inForceOf(inner, ws, was!.entries) : null;
    // Merge logs and bodies returned in this read BEFORE evaluating the moved roster (`wasForce`), so a newly added
    // station in a personal log received during this round cannot be missed by moved-lock reset cleanup.
    let preMergedMoved = false;
    let preLogsKept = false;
    let preBodiesKept = false;
    if (!changedWhileReading && isMovedWas) {
      preMergedMoved = true;
      preLogsKept = keepLogs(inner, ws, served.flatMap((a) => a.logs));
      preBodiesKept = keepBodies(inner, ws, served.flatMap((a) => a.bodies));
    }
    // (where the chain moved, the stations the state in force names: those the chain named as it moved may have been
    // taken out since, and others taken in; 2026-11-17, every station in force reset on its machine and the lock held
    // here for good, as the chain's own were gone; or one of those gone keeping none taken for the lock's end. Its
    // chain's where the state is not said here)
    const wasForce = isMovedWas ? inForceOf(inner, ws, was!.entries) : null;
    const named = !was?.head ? [] : wasForce !== null && wasForce.said !== "waiting" ? [...wasForce.f.stations.keys()] : isMovedWas ? [] : [...fold(was.entries).stations.keys()];
    const resetByStation = new Map<string, LockResetReceipt>();
    // (of a linear lock: a station it names that answered none with a forged receipt ends nothing on that read; one
    // that gives none, or a true one of its own for an earlier lock, gives none of this one: `linearReset`)
    let forgedReset = false;
    if (was?.head != null && HEX64.test(was.head.genesis)) {
      for (const a of served) {
        if (a.head !== null) continue;
        if (isMovedWas) {
          const verified = verifyLockResetReceipt(ws, a.id, was.head.genesis, a.reset);
          if (verified !== null) resetByStation.set(a.id, verified);
          continue;
        }
        const said = linearReset(ws, a.id, was.head.genesis, a.reset);
        if (typeof said === "object") resetByStation.set(a.id, said.receipt);
        else if (said === "forged" && named.includes(a.id)) forgedReset = true;
      }
    }
    const resetStationIds = new Set(resetByStation.keys());
    const movedResets =
      isMovedWas && named.length > 0 && named.every((id) => resetByStation.has(id)) && movedRosterCovered(inner, ws, was!.entries, resetStationIds)
        ? named.map((id) => resetByStation.get(id)!)
        : null;
    // (of a linear lock, every station it names giving its receipt: sent with the cloud's conditional DELETE, which
    // then checks them, cloud/src/directory/locks.ts `clearLock`; any from before giving none, none sent)
    const linearResets = !isMovedWas && named.length > 0 && named.every((id) => resetByStation.has(id)) ? named.map((id) => resetByStation.get(id)!) : null;
    let preserveReset = false;
    if (!forgedReset && served.every((a) => a.head === null) && (was?.head == null || (named.length > 0 && named.every((id) => none.has(id)) && (!isMovedWas || movedResets !== null)))) {
      if (changedWhileReading) {
        return true;
      } else if (was?.head == null || was.cloudOnly === true) {
        // Release an unconfirmed Cloud-only fallback view when all named stations answer empty, without deleting Cloud.
        head = null;
        entries = [];
      } else if (HEX64.test(was.head.genesis) && HEX64.test(was.head.hash)) {
        // Automatic cleanup requires proof sufficient to end the old root AND Cloud confirmation BEFORE clearing the
        // confirmed local root (so 409, 503, offline restarts, or unconfirmed stations never drop the verified local
        // lock or degrade `safeNow` back to workspace view). For moved locks, every `named` station in `inForce.f.stations`
        // must additionally present a cryptographically verified `LockResetReceipt` bound to `(ws, station, genesis)`
        // (which also proves that station previously held `genesis`, so freshly signed-in owner devices without prior
        // local `pinnedHeld` history can still complete cleanup).
        const seenPinned = pinnedHeld(inner, ws, was.head.genesis);
        const allNamedConfirmed = named.length > 0 && named.every((id) => seenPinned.has(id) || (isMovedWas && resetByStation.has(id)));
        if (allNamedConfirmed && !isUncertainOpen(inner, ws, was.head.genesis)) {
          if (off) {
            const cur = held(inner, ws);
            if (isMovedWas && (cur?.head == null || !movedRosterCovered(inner, ws, cur.entries, resetStationIds))) return true;
            if (!endConfirmedLock(inner, ws, was.head.genesis, was.head.hash)) return true;
            head = null;
            entries = [];
          } else if (get(view(inner, ws), "role") === "owner") {
            const delPath = `/v1/workspaces/${encodeURIComponent(ws)}/lock?genesis=${encodeURIComponent(was.head.genesis)}&head=${encodeURIComponent(was.head.hash)}`;
            const delBody = isMovedWas ? { resets: movedResets } : linearResets !== null ? { resets: linearResets } : null;
            const del = yield* Effect.timeoutOption(
              Effect.result(inner.provider.request(sub, "DELETE", delPath, delBody, null)),
              ASKED_MS,
            );
            if (del._tag === "Some" && del.value._tag === "Success") {
              const afterDel = held(inner, ws);
              if (
                afterDel?.head?.genesis !== was.head.genesis
                || afterDel.head.hash !== was.head.hash
                || (isMovedWas && !movedRosterCovered(inner, ws, afterDel.entries, resetStationIds))
              ) {
                return true;
              }
              if (!endConfirmedLock(inner, ws, was.head.genesis, was.head.hash)) return true;
              head = null;
              entries = [];
              keepResetGenesis(inner, ws, was.head.genesis, was.head.hash, false);
            } else {
              const afterDel = held(inner, ws);
              if (afterDel?.head?.genesis !== was.head.genesis || afterDel.head.hash !== was.head.hash) return true;
              if (del._tag === "None" || (del.value._tag === "Failure" && isUncertainCloudTransport(del.value.failure))) {
                // Cloud transiently unreachable (503 / timeout / network): preserve local confirmed lock & pinnedHeld,
                // recording exact (genesis, head) resetGenesis so open() or next read() can complete cleanup later.
                if (!isMovedWas || movedRosterCovered(inner, ws, afterDel.entries, resetStationIds)) {
                  keepResetGenesis(inner, ws, was.head.genesis, was.head.hash, false);
                  preserveReset = true;
                }
              }
            }
            // On 409 / 4xx refusal: preserve local confirmed lock & pinnedHeld and record NO resetGenesis.
          } else {
            const got = yield* Effect.timeoutOption(
              Effect.result(inner.provider.request(sub, "GET", `/v1/workspaces/${encodeURIComponent(ws)}/lock`, null, null)),
              ASKED_MS,
            );
            if (got._tag === "Some" && got.value._tag === "Success" && classifyLockHead(got.value.success).kind === "empty") {
              const afterGet = held(inner, ws);
              if (
                afterGet?.head?.genesis !== was.head.genesis
                || afterGet.head.hash !== was.head.hash
                || (isMovedWas && !movedRosterCovered(inner, ws, afterGet.entries, resetStationIds))
              ) {
                return true;
              }
              if (!endConfirmedLock(inner, ws, was.head.genesis, was.head.hash)) return true;
              head = null;
              entries = [];
            } else {
              const afterGet = held(inner, ws);
              if (afterGet?.head?.genesis !== was.head.genesis || afterGet.head.hash !== was.head.hash) return true;
            }
          }
        }
      }
    } else if (
      !off
      && (isMovedWas ? named.some((id) => resetByStation.has(id)) : named.some((id) => none.has(id)))
      && named.some((id) => !stations.includes(id))
    ) {
      // One the held lock names keeps none, and not all it names were asked (it told so, or its link opened): they
      // are, now. Each of them reset on its own machine tells it alone, and no such read by itself is the lock's end.
      // (Only of a lock held and on: one turned off was read of every station already, readLockOf, and would wait on
      // itself.)
      return yield* readLockOf(inner, ws, lockStations(inner, ws), said);
    }
    // What the state in force is made of, as these stations of the workspace gave it: the logs first, whose entries
    // the bodies are taken against (a lock held, its own or none); then told as the lock is.
    const logsKept = head === null ? false : preMergedMoved ? preLogsKept : keepLogs(inner, ws, served.flatMap((a) => a.logs));
    const bodiesKept = head === null ? false : preMergedMoved ? preBodiesKept : keepBodies(inner, ws, served.flatMap((a) => a.bodies));
    // Admitted by stations that served a known state (not still waiting for bodies/logs): any earlier `left` refusal
    // from them (e.g. before safe mode was turned off or this device was approved) no longer stands. A newly verified
    // `off` state (from non-`off`, or from an advanced root log head) supersedes all pre-`off` `left` refusals across
    // stations, including stations that are now offline or removed.
    const forceAfter = head !== null && movedRoot(entries) !== null ? inForceOf(inner, ws, entries) : null;
    const newlyOff = forceAfter?.said === "off" && (wasForceBefore === null || wasForceBefore.said !== "off" || wasForceBefore.checked?.head !== forceAfter.checked?.head);
    let leftCleared = false;
    if (newlyOff) {
      if (p.left.size > 0 || p.leftApps.size > 0 || p.waitingAt.size > 0 || p.leftFirst.size > 0) leftCleared = true;
      p.left.clear();
      p.leftApps.clear();
      p.waitingAt.clear();
      p.leftFirst.clear();
    } else if (forceAfter === null || forceAfter.said !== "waiting") {
      for (const a of served) {
        const hadLeft = p.left.delete(a.id);
        const hadApps = p.leftApps.delete(a.id);
        const hadWaiting = p.waitingAt.delete(a.id);
        const hadFirst = p.leftFirst.delete(a.id);
        if (hadLeft || hadApps || hadWaiting || hadFirst) leftCleared = true;
      }
    }
    // Record stations observed holding the active genesis (prevents moved locks from re-bringing reset stations).
    // Only clear `cloudOnly` when at least one station positively confirmed `head.genesis` (a partial read where S1
    // answers null and S2 times out must never promote a Cloud-only root to station-confirmed!).
    const confirmedIds =
      head === null
        ? []
        : served.flatMap((a) => (a.head !== null && a.head.genesis === head!.genesis && a.known !== null && a.known.length > 0 && entryHash(a.known[0]!) === head!.genesis ? [a.id] : []));
    if (head !== null && confirmedIds.length > 0) keepPinned(inner, ws, head.genesis, confirmedIds);
    const stayCloudOnly = head !== null && confirmedIds.length === 0 && was?.cloudOnly === true;
    // (the devices that came to the stations are not read with the lock: `readSeen`, where they are shown or decide)
    yield* hold(inner, ws, sub, head, entries, SEEN_KEPT, head === null ? [] : parted, logsKept || bodiesKept || leftCleared, headsMoved, stayCloudOnly, preserveReset);
    if (leftCleared) {
      touch(inner, ws);
      pairs.moved(inner, ws);
    }
    carry(inner, ws, served);
    carryBodies(inner, ws, served);
    bringMoved(inner, ws, served);
    // A station of the lock answered: what is pending here is brought to them now.
    deliver(inner, ws);
    // What each station gave whole is taken now: its read stands, nothing of it read again as its stream goes on.
    // (the latest read of it begun, and none of what it was asked for still lacked here: a log it gave that did not
    // hold, or one it said it keeps and then did not give, is read again)
    for (const a of served) if (a.whole && stoodReads.get(inner)?.get(`${ws}/${a.id}`) === a.readNo && !a.still()) stoodOf(inner).add(`${ws}/${a.id}`);
    return true;
  });
}

/// What station `id` of `ws` gives of what a moved chain is made of: the statements' bodies and what it lacks of them
/// (`bodies`: where it serves them), and the person logs where it serves them (`logs`) and `always`, or where it keeps a
/// body or lacks one (the owner's device states the workspace before it signs `moved`). Where it says `heads`, read by
/// their heads first (GET /lock/heads) and only what this device holds none of asked (POST /lock/given, `lackedOf`):
/// nothing changed, nothing asked. Else each whole (GET /lock/bodies, GET /lock/logs), as a station from before gives
/// them. Taken by the caller as any given are (`keepLogs`, then `keepBodies`). `answered`: its first read was.
/// `still`: whether any of what it was asked for by its heads is still lacked here (`lackedOf`), once what it gave is taken.
function givenOf(inner: Inner, ws: string, id: string, o: { heads: boolean; bodies: boolean; logs: boolean; always: boolean; fresh?: boolean }): Effect.Effect<{ bodies: J[]; lacking: string[]; logs: J[]; answered: boolean; complete: boolean; still: () => boolean }> {
  return Effect.gen(function* () {
    const still = NOTHING_STILL;
    const at = new StationAddr(ws, id);
    const ask = (method: "GET" | "POST", path: string, body: unknown = null) => Effect.result(inner.stations.requests.call(at, method, path, body, { quiet: true, dial: true }));
    const strings = (x: unknown) => arr(x).filter((y): y is string => typeof y === "string");
    let bodies: J[] = [], lacking: string[] = [], logs: J[] = [];
    if (o.heads) {
      const h = yield* ask("GET", "/lock/heads");
      if (h._tag !== "Success") return { bodies, lacking, logs, answered: false, complete: false, still };
      const hashes = strings(get(h.success, "bodies"));
      lacking = strings(get(h.success, "lacking"));
      const heads = arr(get(h.success, "logs")).flatMap((x): [string, string][] => (Array.isArray(x) && typeof x[0] === "string" && typeof x[1] === "string" ? [[x[0], x[1]]] : []));
      const want = o.fresh === true
        ? { logs: heads.map(([g]) => g), bodies: o.bodies ? hashes : [] }
        : lackedOf(inner, ws, o.always || hashes.length > 0 || lacking.length > 0 ? heads : [], o.bodies ? hashes : []);
      if (want.logs.length === 0 && want.bodies.length === 0) return { bodies, lacking, logs, answered: true, complete: true, still };
      const g = yield* ask("POST", "/lock/given", want);
      if (g._tag === "Success") {
        bodies = arr(get(g.success, "bodies"));
        logs = arr(get(g.success, "chains"));
        // (an answer that gives less than it was asked for, or what does not hold, leaves it lacked: read again)
        const asked = new Set(want.logs);
        const stillOf = () => {
          const left = lackedOf(inner, ws, heads.filter(([g]) => asked.has(g)), want.bodies);
          return left.logs.length > 0 || left.bodies.length > 0;
        };
        return { bodies, lacking, logs, answered: true, complete: true, still: stillOf };
      }
      return { bodies, lacking, logs, answered: true, complete: false, still };
    }
    let answered = true;
    let complete = true;
    if (o.bodies) {
      const b = yield* ask("GET", "/lock/bodies");
      if (b._tag === "Success") {
        bodies = arr(get(b.success, "bodies"));
        lacking = strings(get(b.success, "lacking"));
      } else {
        answered = false;
        complete = false;
      }
    }
    if (o.logs && (o.always || bodies.length > 0 || lacking.length > 0)) {
      const l = yield* ask("GET", "/lock/logs");
      if (l._tag === "Success") logs = arr(get(l.success, "chains"));
      else {
        complete = false;
        if (!o.bodies) answered = false;
      }
    }
    return { bodies, lacking, logs, answered, complete, still };
  });
}
const NOTHING_STILL = (): boolean => false;

/// Of the logs a station says it keeps (`[genesis, head]` each) and the bodies (by hash), those this device holds none
/// of: a log whose head there is the hash of no entry held here of it (its chain or aside; its own person's is read of
/// GET /lock/person, never here), a body of a hash no body held here is of.
function lackedOf(inner: Inner, ws: string, heads: readonly [string, string][], hashes: readonly string[]): { logs: string[]; bodies: string[] } {
  const sub = inner.workspaces.owner(ws);
  const own = sub === null ? null : inner.adb.personal().root(sub);
  const held = heads.length === 0 ? new Map<string, readonly Entry[]>() : logsOf(inner, ws, true);
  const logs = heads.flatMap(([genesis, head]) => {
    if (genesis === own) return [];
    const es = held.get(genesis);
    return es !== undefined && es.some((e) => hashOf(e) === head) ? [] : [genesis];
  });
  const have = hashes.length === 0 ? new Set<string>() : new Set(bodiesHeld(inner, ws).map((b) => bodyHash(b)));
  return { logs: [...new Set(logs)], bodies: [...new Set(hashes.filter((h) => !have.has(h)))] };
}

/// The devices that came to a workspace's stations lately (GET /lock/devices, each station those that came to it),
/// read only where they are shown or decide something: as 设置 › 安全 is shown (the `lock` topic, the last use of each
/// device), before this device would begin its person's lock (`firstToBegin`, which passes over a device that has not
/// come lately) and for the vault's first setup (vault.ts `setupPreview`). Never with the lock's read at each link's
/// opening: the list grows with every device of the workspace, and read so it was a fifth of what a desktop app read.
/// Kept with the lock held (`seen`, only where a lock record is held: none is made for it, as `held` tells a workspace's
/// lock read), with what was kept of a station that did not answer this read; what it read is its answer either way.
/// Asked as one account in one standing (`authGen`): an answer that lands after the workspace's account or role changed
/// is let go (an admin's list of everyone's devices is not a member's). One read at a time of each; one asked meanwhile
/// is that one.
const seenReads = new WeakMap<Inner, Map<string, Deferred.Deferred<J[] | null>>>();
export function readSeen(inner: Inner, ws: string): Effect.Effect<J[] | null> {
  return Effect.suspend(() => {
    if (inner.provider.kind !== "stillfail") return Effect.succeed(null);
    const sub = inner.workspaces.owner(ws);
    const gen = inner.store?.authGen?.workspaceAuthGen(ws) ?? 0;
    const k = `${ws}\0${sub}\0${gen}`;
    let reads = seenReads.get(inner);
    if (reads === undefined) seenReads.set(inner, (reads = new Map()));
    const running = reads.get(k);
    if (running !== undefined) return Deferred.await(running);
    // (of the lock held as the read begins, or of none)
    const genesis = held(inner, ws)?.head?.genesis ?? null;
    const done = Deferred.makeUnsafe<J[] | null>();
    const all = reads;
    all.set(k, done);
    const stations = lockStations(inner, ws);
    let out: J[] | null = null;
    return Effect.ensuring(
      Effect.gen(function* () {
        const answers = yield* answersOf(
          inner,
          stations.map((id) => Effect.map(inner.stations.requests.call(new StationAddr(ws, id), "GET", "/lock/devices", null, { quiet: true, dial: true }), (r) => ({ id, seen: arr(get(r, "devices")) }))),
          () => OTHERS_MS,
          stations.map((id) => `${ws}/${id}`),
        );
        const served = answers.flatMap((r) => (r._tag === "Success" ? [r.success] : []));
        if (served.length === 0) return null;
        // (asked as another account or standing than now: let go)
        if (inner.workspaces.owner(ws) !== sub || (inner.store?.authGen?.workspaceAuthGen(ws) ?? 0) !== gen) return null;
        // (as held now: a lock that changed meanwhile, another's or none, is not given this one's devices)
        const now = held(inner, ws);
        if ((now?.head?.genesis ?? null) !== genesis) return null;
        // (with what was kept where not every station answered: one read alone tells only who came to it)
        const whole = stations.every((id) => served.some((a) => a.id === id));
        const seen = mergeSeen([...(whole ? [] : [(now?.seen ?? []) as J[]]), ...served.map((a) => a.seen)]);
        out = seen;
        if (now === null || equal(now.seen ?? null, seen)) return seen;
        inner.data.put("lock", ws, { ...now, seen });
        lockSeen(inner).touch(`lock ${ws}`, `draft ${ws}`, "prompts");
        return seen;
      }),
      Effect.sync(() => {
        if (all.get(k) === done) all.delete(k);
        Deferred.doneUnsafe(done, Effect.succeed(out));
      }),
    );
  });
}

/// The devices each station said came to it, as one list: each device once, as it was last seen.
function mergeSeen(lists: J[][]): J[] {
  const by = new Map<string, J>();
  for (const r of lists.flat()) {
    const k = `${r?.sub}\0${r?.device}`;
    const had = by.get(k);
    if (had === undefined) by.set(k, r);
    else by.set(k, { ...had, ...r, base: r.base ?? had.base, kind: r.kind ?? had.kind, label: r.label ?? had.label, first_seen: Math.min(had.first_seen ?? Infinity, r.first_seen ?? Infinity), last_seen: Math.max(had.last_seen ?? 0, r.last_seen ?? 0) });
  }
  return [...by.values()];
}

/// What is pending in a workspace's lock (`pendingHeld`) brought to its stations, one of them having just answered a
/// read (its link opened, its `lock` event, a read): in the turn to sign (`Lock.deliver`), one run at a time, a run
/// asked for meanwhile made after it. Never on a timer: a station that did not answer is brought it as it is next read.
export function deliver(inner: Inner, ws: string): void {
  if (!pendingHeld(inner, ws).some((x) => x.state === "waiting")) return;
  const sub = inner.workspaces.owner(ws);
  if (sub === null) return;
  const d = part(inner, ws).delivering;
  if (d.running) return void (d.again = true);
  d.running = true;
  inner.runner.fork(Effect.ensuring(
    Effect.gen(function* () {
      do {
        d.again = false;
        yield* Effect.ignore(new Lock(inner, ws, sub, null).deliver(), { log: "Unhandled", message: "pending lock entries brought" });
      } while (d.again);
    }),
    Effect.sync(() => void (d.running = false)),
  ));
}

/// What a pending entry does, in words (src/lock-pending.ts `Act`), as the lock held says it: shown only where a person
/// asked for it (`shown`: a call they wait on), else the core's own; but a handover's `moved`, which is the upgrade of
/// safe mode the owner's page says (`upgrade`) however it was signed, by `lock.handOver` or by itself (`movedBySelf`).
function actOf(inner: Inner, ws: string, e: Entry, shown: boolean): { act: Act | null; name: string; role?: string } {
  const name = whatOf(inner, ws, e);
  if (e.kind === "moved") return { act: "handOver", name };
  if (!shown) return { act: null, name };
  const b = (e.body ?? {}) as J;
  const f = stateOf(inner, ws);
  switch (e.kind) {
    case "device.remove":
      return { act: "removeDevice", name };
    case "device":
      return { act: typeof b.exp === "number" && f.devices.has(b.id) ? "renew" : "approve", name };
    case "member":
      return f.members.has(b.sub) ? { act: "setRole", name, role: roleText(str(b.role) ?? "") } : { act: "addMember", name };
    case "member.remove":
      return { act: "removeMember", name };
    case "station":
      return { act: "protectStation", name };
    case "station.remove":
      return { act: "removeStation", name };
    case "disable":
      return { act: "disable", name };
    case "settings":
      return { act: "switchToMonoid", name };
  }
  return { act: null, name };
}

/// What this device keeps of the lock (the chain gone by, then what is aside), each entry a station showed it or took
/// from it this run (`shown`; never one only this device signed and no station took: a station keeps a fresh entry only
/// where it goes on from its head, and `keep` says another keeper took it), brought to each station just read that
/// keeps what a device brings as another keeper's (`serves` `forks`) and lacks some of it, with `keep`: so two stations
/// that cannot reach each other come level, by this device. Once for each station and what is kept, this run; forked,
/// waited on by no one, never tried again on a timer (the next read tries again). Only to a station keeping this lock
/// (its genesis): one that keeps none (reset on its own machine, or the lock turned off there) or another is not given
/// it back so, which would pin it there again.
function carry(inner: Inner, ws: string, served: readonly { id: string; head: Head | null; known: Entry[] | null }[]): void {
  const h = held(inner, ws);
  if (!h?.head || fold(h.entries).disabled) return;
  const p = part(inner, ws);
  for (const a of served) for (const e of a.known ?? []) p.shown.add(hashOf(e));
  const kept = [...h.entries, ...(h.aside ?? [])].filter((e) => p.shown.has(hashOf(e)));
  if (kept.length === 0) return;
  const what = hex(sha256(utf8(kept.map(hashOf).join(","))));
  const mainHashes = new Set(h.entries.map(hashOf));
  for (const a of served) {
    if (a.known === null || a.head?.genesis !== h.head.genesis) continue;
    const has = new Set(a.known.map(hashOf));
    const canFork = p.forks.has(a.id);
    if (canFork) {
      if (kept.every((e) => has.has(hashOf(e)))) continue;
      const at = `${a.id}/${what}`;
      if (p.carried.has(at)) continue;
      p.carried.add(at);
      inner.runner.fork(Effect.ignore(inner.stations.requests.call(new StationAddr(ws, a.id), "POST", "/lock", { entries: kept, keep: true }, { quiet: true }), { log: "Unhandled", message: "lock entries carried to a station" }));
      continue;
    }
    // Linear catch-up for stations that do not advertise `forks` (e.g., Cloud-committed entries while station was offline).
    if (a.head.seq >= h.head.seq || !a.known.every((e) => mainHashes.has(hashOf(e)))) continue;
    const tail = h.entries.slice(a.head.seq + 1);
    if (tail.length === 0) continue;
    const at = `${a.id}/linear/${h.head.hash}`;
    if (p.carried.has(at)) continue;
    p.carried.add(at);
    inner.runner.fork(
      Effect.ignore(
        Effect.tapError(inner.stations.requests.call(new StationAddr(ws, a.id), "POST", "/lock", { entries: tail }, { quiet: true }), () => Effect.sync(() => p.carried.delete(at))),
        { log: "Unhandled", message: "linear lock tail carried to a station" },
      ),
    );
  }
}

/// Where the chain held moved: each station just read (or just said, `stationMoved`) that the state in force here names
/// and that keeps no lock, or one not at the chain held, brought the chain as it moved with the logs and bodies its
/// state is made of (POST /lock: the door a station keeping no lock pins one by, station/src/mesh/moved-pin.ts
/// `pinBrought`, which pins only where that state lets this device in as an owner's and names it). As an unmoved
/// chain's `station` entry reaches its station whenever it is next read (`carry`, `deliver`): a station not reached at
/// the press, or refusing it then, is protected as it is next read, nothing pressed again (the lead, 2026-11-14). An
/// owner's device only (the station refuses any other); once for each station and what is brought, this run, unless it
/// failed; forked, waited on by no one, never tried again on a timer (the next read tries again).
function bringMoved(inner: Inner, ws: string, served: readonly { id: string; head: Head | null; reset?: unknown }[]): void {
  const h = held(inner, ws);
  const sub = inner.workspaces.owner(ws);
  if (!h?.head || sub === null || !movedHere(inner, ws)) return;
  const f = stateOf(inner, ws);
  if (f.members.get(sub)?.role !== "owner") return;
  const logs = [...logsOf(inner, ws, false).values()];
  const bodies = bodiesHeld(inner, ws);
  const what = `moved/${h.head.hash}/${logs.map((l) => `${l.length}:${l.length > 0 ? hashOf(l[l.length - 1]!) : ""}`).join(",")}/${bodies.length}`;
  const p = part(inner, ws);
  // (only to one that keeps no lock and never held this one: one the chain named as it moved, or seen keeping it since,
  // or presenting a verified signed reset receipt for this genesis was reset on its machine, and is protected again only
  // as an owner explicitly says so, `stationMoved`; 2026-11-17: an app left open brought it back as it read the lock, so
  // `stillfail lock reset` never held)
  const chain = fold(h.entries).stations;
  const pinned = pinnedHeld(inner, ws, h.head.genesis);
  for (const a of served) {
    if (
      !f.stations.has(a.id)
      || a.head !== null
      || chain.has(a.id)
      || pinned.has(a.id)
      || verifyLockResetReceipt(ws, a.id, h.head.genesis, a.reset) !== null
    ) continue;
    const at = `${a.id}/${what}`;
    if (p.carried.has(at)) continue;
    p.carried.add(at);
    // (not reached, or refused: let go of, so that the next read brings it again)
    const bring = inner.stations.requests.call(new StationAddr(ws, a.id), "POST", "/lock", { entries: h.entries, logs, bodies }, { quiet: true });
    const genesis = h.head.genesis;
    inner.runner.fork(Effect.ignore(Effect.tap(Effect.tapError(bring, () => Effect.sync(() => p.carried.delete(at))), () => Effect.sync(() => keepPinned(inner, ws, genesis, [a.id]))), { log: "Unhandled", message: "a moved lock brought to a station its state names" }));
  }
}

/// The bodies a station just read named as lacking (its GET /lock/bodies `lacking`, by hash) that this device keeps,
/// brought to it (POST /lock/bodies): once each read, forked, waited on by no one, never tried again on a timer (the
/// next read tries again). Only to the stations of the workspace read now; it takes each only against an entry it keeps.
function carryBodies(inner: Inner, ws: string, served: readonly { id: string; lacking: readonly string[] }[]): void {
  if (!served.some((a) => a.lacking.length > 0)) return;
  const by = new Map(bodiesHeld(inner, ws).map((b) => [bodyHash(b), b] as const));
  for (const a of served) {
    const bodies = [...new Set(a.lacking)].flatMap((hb) => (by.has(hb) ? [by.get(hb)] : []));
    if (bodies.length === 0) continue;
    inner.runner.fork(Effect.ignore(inner.stations.requests.call(new StationAddr(ws, a.id), "POST", "/lock/bodies", { bodies }, { quiet: true }), { log: "Unhandled", message: "statements' bodies carried to a station" }));
  }
}

/// The lock as read (of the cloud or the stations) held, and what follows from it. What is held may have moved on
/// while it was read (another read landed first: a station asked alone as its link opened, on a slow line, answers
/// what it kept as it was asked): a chain that goes only as far as some entry of the one held now is behind it, and
/// the one held stays. Held as read, it took the entries since back off this device until the lock next moved.
/// Of the lock held and on, what does not go on from its head (a chain read that parts from it, `parted` the entries of
/// those that do) is kept with it, and the chain gone by is the rules' choice among all (`chosen`).
///
/// What is held is written, and what shows it told, only where it says otherwise than before (its head, its chain, what
/// is aside, the devices that came), what it is made of was kept (`made`) or a station said another head (`told`): a
/// read that brought nothing new (each station's at every reconnect and every event) makes nothing again (2026-11-14:
/// the owner's phone made its `lock` topic again after every such read, rounds of them a minute).
/// `hold`'s `seen` where what it holds does not read them: the devices that came as held when it writes, not as held when
/// its read began (`readSeen` may have kept newer ones meanwhile).
const SEEN_KEPT = "kept" as const;
function hold(inner: Inner, ws: string, sub: string, said: Head | null, entries: Entry[], seenSaid: J[] | null | typeof SEEN_KEPT, parted: Entry[] = [], made = false, told = false, cloudOnly = false, preserveReset = false): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (said !== null && inner.provider.kind === "stillfail") yield* Effect.ignore(new Lock(inner, ws, sub, null).base());
    // (as held now, not as it was when the read began)
    const was = held(inner, ws);
    const seen = seenSaid === SEEN_KEPT ? (was?.seen ?? null) : seenSaid;
    // A Cloud-only fallback read (`cloudOnly === true`) can NEVER clear or switch a live active station-confirmed pin
    // (closing delayed null/foreign Cloud GET responses that arrive after a concurrent station confirmation).
    if (cloudOnly && was?.head != null && was.cloudOnly !== true && !fold(was.entries).disabled) {
      if (said === null || said.genesis !== was.head.genesis) return;
    }
    const now = chosen(was, said, entries, parted, cloudOnly);
    const head = now.head;
    // Only the exact genesis positively confirmed by a station (`!cloudOnly && said.genesis === head.genesis`) may
    // clear `cloudOnly`; if `chosen()` retained a prior `was` root, its existing `cloudOnly` state is preserved verbatim.
    const confirmedHere = head !== null && !cloudOnly && said !== null && said.genesis === head.genesis;
    const nextCloudOnly = head !== null && (confirmedHere ? false : was?.head?.genesis === head.genesis ? was.cloudOnly === true : cloudOnly);
    const same =
      was !== null
      && (was.head?.hash ?? null) === (head?.hash ?? null)
      && was.entries === now.entries
      && Boolean(was.cloudOnly) === nextCloudOnly
      && equal(was.aside ?? [], now.aside)
      && equal(was.seen ?? null, seen ?? null);
    if (!same) inner.data.put("lock", ws, { head, entries: now.entries, ...(now.aside.length > 0 ? { aside: now.aside } : {}), ...(seen ? { seen } : {}), ...(nextCloudOnly ? { cloudOnly: true } : {}) });
    if (head !== null && !nextCloudOnly && !preserveReset) clearResetGenesis(inner, ws);
    // What was pending and is on the chain now (a station took it, from this device or from another that carried it):
    // pending no more, and the cloud sent it now, as what a station took is (`Lock.append`).
    const pending = pendingHeld(inner, ws);
    if (pending.length > 0) {
      const on = new Set(now.entries.map(hashOf));
      const left = pending.filter((x) => !on.has(hashOf(x.entry)));
      if (left.length !== pending.length) {
        putPending(inner, ws, left, [...tookHeld(inner, ws), ...pending.filter((x) => on.has(hashOf(x.entry))).map((x) => ({ hash: hashOf(x.entry), at: x.at }))]);
        // (not one the cloud was sent as it was signed, `viaCloud`: read of it, perhaps, which put it on)
        const taken = pending.filter((x) => on.has(hashOf(x.entry)) && x.sent !== true).map((x) => x.entry);
        if (taken.length > 0) inner.runner.fork(Effect.ignore(mirrorToCloud((body) => inner.provider.request(sub, "POST", `/v1/workspaces/${encodeURIComponent(ws)}/lock`, body, null), taken, now.entries), { log: "Unhandled", message: "lock entries a station took sent to the cloud" }));
      }
    }
    // The lock held names no station (the last taken out): no station's read will ever bring what is pending, so it is
    // brought now, the cloud's way (`Lock.deliver`).
    if (head !== null && fold(now.entries).stations.size === 0 && !fold(now.entries).disabled) deliver(inner, ws);
    // checked as it comes, in a turn of its own (views/vault.ts vaultCome), whether it is in safe mode kept (`keepSafe`)
    inner.runner.fork(laterSleep(0).pipe(Effect.andThen(Effect.sync(() => (keepSafe(inner, ws), inner.syncWorkspaceAuth?.(ws), vaultCome(inner, ws))))));
    // (and handed over by itself where all of it is said: `movedBySelf`, in a turn of its own)
    inner.runner.fork(laterSleep(0).pipe(Effect.andThen(movedBySelf(inner, ws))));
    // (where the chain moved, what is in force changes with the logs and bodies too, its head as it was)
    if ((was?.head?.hash ?? null) !== (head?.hash ?? null) || (made && movedRoot(now.entries) !== null)) moved(inner, ws);
    // This device's own entries the chain held went off (kept aside, a read having moved it to another branch): each
    // signed again after the head, once, where that still says what was meant (`Lock.again`), in its turn, in the order
    // made: each as if made then, what it signed again of those before it no decision against it.
    const mine = signerOf(inner);
    const p = part(inner, ws);
    const lost = mine === null || head === null ? [] : [...now.aside].sort((a, b) => a.seq - b.seq).filter((e) => e.sig?.key === mine && !p.handled.has(hashOf(e)));
    if (lost.length > 0) {
      for (const e of lost) p.handled.add(hashOf(e));
      const lock = new Lock(inner, ws, sub, null);
      inner.runner.fork(Effect.forEach(lost, (e, i) => Effect.ignore(lock.again(e, new Set(lost.slice(0, i).map(hashOf))), { log: "Unhandled", message: "an entry that lost its place signed again" }), { discard: true }));
    }
    inner.runner.fork(bindPerson(inner, ws));
    inner.runner.fork(keepToPerson(inner, ws));
    inner.runner.fork(ownLockFor(inner, ws));
    // The vault's too: whether it is locked, this device confirmed in it, whose vaults are trusted (views/vault.ts).
    if (same && !made && !told && Math.floor(inner.host.nowMs() / 1000) < p.shownUntil) return;
    lockSeen(inner).touch(`lock ${ws}`, `draft ${ws}`, "prompts");
    inner.views?.vaultChanged(ws);
    // This device not in the lock: it waits, and asks to be approved only by hand (`lock.pair`, its waiting page):
    // the person who will type the code is the one who asks (2026-10-19).
  });
}

/// What `hold` writes of a read (`said`, `entries`, `parted`) with what is held now (`was`): a chain read that goes only
/// as far as some entry of the one held, the one held; none read, none; another lock's, or one read where the lock held
/// is off or none is, as read. Of the lock held and on: a chain that goes on from its head, taken as it is; else all of
/// it kept with what is held (and kept aside), the chain gone by the rules' choice among them (src/lock-keep.ts), what
/// is held staying where the rules find none (what was read does not hold by them).
function chosen(was: Held | null, said: Head | null, entries: Entry[], parted: Entry[], cloudOnly = false): { head: Head | null; entries: Entry[]; aside: Entry[] } {
  const aside = was?.aside ?? [];
  if (said !== null && was?.head != null && parted.length === 0 && said.seq < was.head.seq && onChain(was, said)) return { head: was.head, entries: was.entries, aside };
  if (said === null) return { head: null, entries: [], aside: [] };
  if (was?.head != null && (was.cloudOnly !== true || cloudOnly) && !fold(was.entries).disabled && said.genesis !== was.head.genesis) {
    // Defense-in-depth: never replace an active non-disabled station-confirmed workspace lock (or replace any active
    // lock with a Cloud-only read) using a foreign genesis. A station-confirmed new genesis (`!cloudOnly`) may
    // supersede an unconfirmed `cloudOnly` fallback view.
    return { head: was.head, entries: was.entries, aside };
  }
  if (was?.head == null || said.genesis !== was.head.genesis || fold(was.entries).disabled) return { head: said, entries, aside: [] };
  const at = entries[was.head.seq];
  if (parted.length === 0 && at !== undefined && hashOf(at) === was.head.hash && links(entries, was.head.seq + 1)) {
    const on = new Set(entries.map(hashOf));
    return { head: said, entries, aside: aside.filter((e) => !on.has(hashOf(e))) };
  }
  const genesis = was.head.genesis;
  const ws = was.entries[0]?.ws;
  try {
    const t = keep({ entries: was.entries, aside }, [...entries, ...parted], { chain: (all) => lockChain(all, genesis), pre: (e) => (e?.ws !== ws ? "an entry of another lock" : null) });
    if (!t.changed) return { head: was.head, entries: was.entries, aside };
    const es = t.kept.entries;
    return { head: { seq: es.length - 1, hash: hashOf(es[es.length - 1]!), genesis }, entries: es, aside: t.kept.aside };
  } catch {
    return { head: was.head, entries: was.entries, aside };
  }
}

/// Entries a station already accepted, mirrored to the cloud via `post`; if the cloud is behind or on a losing fork
/// (`lock_does_not_follow` / `lock_fork`), retry once with `chain.slice(-256)` and `keep: true` so the cloud catches up
/// (especially on `disable`, after which a station clears its active lock and will not push it over presence).
function mirrorToCloud(post: (body: unknown) => Effect.Effect<unknown, CoreError>, entries: Entry[], chain?: Entry[]): Effect.Effect<void, CoreError> {
  const send = Effect.asVoid(post({ entries }));
  if (!chain || chain.length <= entries.length) return send;
  return Effect.catch(send, (e) => (e.code === "lock_does_not_follow" || e.code === "lock_fork" ? Effect.asVoid(post({ entries: chain.slice(-256), keep: true })) : Effect.fail(e)));
}

/// The lock moved on: the stations that refused this device before are tried again now.
function moved(inner: Inner, ws: string): void {
  const p = part(inner, ws);
  p.behind.clear();
  refusedAgain(inner, ws);
  pairs.moved(inner, ws);
}

/// The stations of the workspace that refused this device tried again now: the lock moved on, or the person's own lock
/// did (this device put on it, which the stations of a lock bound to it go by).
export function refusedAgain(inner: Inner, ws: string): void {
  const p = inner.workspaces.get(ws)?.own.get("lock") as Part | undefined;
  if (!p) return;
  for (const station of [...p.refused.keys()]) {
    p.refused.delete(station);
    inner.stations?.cameOnline(`${ws}/${station}`);
  }
}

/// A station refused this device for the lock: noted, not asked again until the lock moves on. What the refusal says
/// then: which workspace, and where to approve it.
function refused(inner: Inner, ws: string, station: string, theirs: unknown, told?: { person?: unknown; entries?: unknown; out?: unknown; left?: unknown; why?: unknown }): CoreError | null {
  if (inner.provider.kind !== "stillfail") return null;
  const p = part(inner, ws);
  // (a `lock_station` refusal, which says `why`: waiting for the workspace's settings is noted; it tells nothing of the
  // lock and nothing this device could ask there, so it stands as the station said it, whatever its `why`)
  const waitsThere = told?.why === "waiting";
  if (waitsThere) p.leftSeq.set(station, (p.leftSeq.get(station) ?? 0) + 1);
  if (waitsThere !== p.waitingAt.has(station)) {
    if (waitsThere) p.waitingAt.add(station);
    else p.waitingAt.delete(station);
    touch(inner, ws);
  }
  if (told !== undefined && Object.hasOwn(told, "why")) return null;
  heardRefused(inner, ws, told?.person, station);
  heardTail(inner, ws, told?.entries);
  heardOut(inner, ws, told?.out);
  heardOwnOnPage(inner, ws, told?.person);
  heardLeft(inner, ws, station, told?.left);
  const h = held(inner, ws);
  const base = p.base ?? bases.get(inner) ?? null;
  // (whether the lock held names it: where the chain moved nowhere, the chain's own word, whatever its bound members'
  // logs say of their devices, which the station's refusal of its person's own lock tells, `offOwnLock`)
  const f = movedHere(inner, ws) ? stateOf(inner, ws, h?.entries ?? []) : fold(h?.entries ?? []);
  // Its own lock is another (another genesis: another branch of this one is not): no approval in this one lets this
  // device in there, however often it is tried.
  const said = readHead(theirs);
  if (said !== null) {
    p.heads.set(station, said);
    p.unreachable.delete(station);
  }
  if (said !== null && !sameLock(h, said)) {
    p.refused.set(station, h?.head?.hash ?? null);
    touch(inner, ws);
    return otherLock(inner, ws, station, said);
  }
  // In the lock as this device holds it: the station has not heard of it yet (from the cloud, or the device that
  // signed it), and is tried again shortly rather than once the lock moves on, which it may not again for long.
  // A few times, each a little later (each try asks the station anew); after that, as any station not reached.
  // Refused for its person's own lock too (off it, as far as it knows): the station may hold an entry that changes
  // what the workspace's lock says of it which came just after it refused, and each try's refusal tells it
  // (`heardTail`); else, nobody telling a device it refuses, it never heard (2026-11-12: the entry taking it out landed
  // 5 ms after the refusal, the cloud frozen). Tried as long as the lock held names it, then held as before.
  // Where the chain moved and this device was approved here, though the state it holds names nobody (given no logs
  // yet): so too (2026-11-14, real stations: the trusted device answered before a station took its `member`, and
  // the device, its chain's head never moving, never asked again).
  const approved = p.approved && movedHere(inner, ws) && told?.left !== undefined;
  if (base !== null && h?.head != null && (!f.disabled || approved) && (approved || live(f.devices.get(base), now(inner)) !== undefined)) {
    const tries = p.behind.get(station) ?? 0;
    const off = offOwnLock(inner, ws);
    if (tries < BEHIND_TRIES) {
      p.behind.set(station, tries + 1);
      inner.runner.fork(Effect.andThen(Effect.sleep(BEHIND_MS * (tries + 1)), Effect.sync(() => inner.stations?.cameOnline(`${ws}/${station}`)))); // timer: a retry after a failure (a refusal), BEHIND_TRIES at most
      if (off) {
        touch(inner, ws);
        return unconfirmed(inner, ws, said);
      }
    }
    if (!off) {
      const err = new CoreError("lock_unconfirmed", t("core-misc.lock.behind"));
      if (said !== null) err.data = { head: said };
      return err;
    }
  }
  p.refused.set(station, h?.head?.hash ?? null);
  touch(inner, ws);
  return unconfirmed(inner, ws, said);
}

/// A web page refused where the chain moved takes its person's own log as the refusal tells it (`person`, as an app
/// takes it on its own lock, `heardRefused`): a page holds no lock of its person's own, and that log is where it was
/// taken off (`web.remove`). Else it kept the log as it was given it while in, the state it made still naming it, and
/// was told for good that the station had not heard of its approval yet (`core-misc.lock.behind`), its page confirmed,
/// 30 days left (2026-11-14, the locks' end to end, round 16: W taken out on 设置 › 安全).
function heardOwnOnPage(inner: Inner, ws: string, raw: unknown): void {
  // (moved, or moved nowhere and binding its members to their own logs: its state in force is made of those logs too,
  // `inForceOf`)
  if (inner.host.appKeys === true || !(movedHere(inner, ws) || bindsLogs(held(inner, ws)?.entries ?? [])) || !Array.isArray(raw)) return;
  if (keepLogs(inner, ws, raw)) {
    touch(inner, ws);
    keepSafe(inner, ws);
  }
}

/// What took this device out of a moved workspace, as a station's refusal tells it (station/src/mesh/serve.ts
/// `toldOut`): the logs and the bodies kept as any given are (`keepLogs`, then `keepBodies`: each body only against an
/// entry kept that commits to it), so the state made here says it as the stations do (`outOf`).
function heardOut(inner: Inner, ws: string, raw: unknown): void {
  if (!isObject(raw) || !movedHere(inner, ws)) return;
  const logs = keepLogs(inner, ws, arr(raw.logs));
  const bodies = keepBodies(inner, ws, arr(raw.bodies));
  if (logs || bodies) {
    touch(inner, ws);
    keepSafe(inner, ws);
  }
}

/// Whom to ask, as a station's refusal says this device is left out of moved workspace `ws` (its `left`, the base ids
/// of the app devices that may let it in, LEFT_MOST at most of a station): kept for this run by station, a refusal
/// without it letting go of that station's. Only a hint: the device dials them as before a move (views/pair.ts
/// `waitingIn`), each checking everything itself, so a station that names others lets nobody in.
function heardLeft(inner: Inner, ws: string, station: string, raw: unknown): void {
  const p = part(inner, ws);
  const ids = isObject(raw) ? arr(raw.approvers).filter((x): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x)).slice(0, LEFT_MOST) : null;
  const apps = ids !== null && typeof (raw as J).apps === "boolean" ? (raw as J).apps as boolean : undefined;
  const first = ids !== null && (raw as J).first === true;
  const was = p.left.get(station);
  const appsWere = p.leftApps.get(station);
  const firstWas = p.leftFirst.has(station);
  if (apps === undefined) p.leftApps.delete(station);
  else p.leftApps.set(station, apps);
  if (ids === null) {
    p.leftFirst.delete(station);
    if (was === undefined) return;
    p.left.delete(station);
  } else {
    p.leftSeq.set(station, (p.leftSeq.get(station) ?? 0) + 1);
    if (was !== undefined && was.join() === ids.join() && appsWere === apps && firstWas === first) return;
    p.left.set(station, ids);
    if (first) p.leftFirst.add(station);
    else p.leftFirst.delete(station);
  }
  touch(inner, ws);
  pairs.moved(inner, ws);
}

/// How many devices to ask a station's refusal is taken for at most (it names 16 at most).
const LEFT_MOST = 32;

/// This device's try was approved in moved workspace `ws` (views/pair.ts `prove`): the stations that refused it are
/// tried again now, and as they refuse it, a few times more (`refused`).
export function approvedHere(inner: Inner, ws: string): void {
  if (!movedHere(inner, ws)) return;
  const p = part(inner, ws);
  p.approved = true;
  p.behind.clear();
  refusedAgain(inner, ws);
}

/// Whom the stations of moved workspace `ws` said to ask, this device being left out of the state in force there
/// (`heardLeft`): null where none said it is.
export function leftIn(inner: Inner, ws: string): string[] | null {
  const p = inner.workspaces.get(ws)?.own.get("lock") as Part | undefined;
  if (!p || p.left.size === 0 || !movedHere(inner, ws)) return null;
  return [...new Set([...p.left.values()].flat())];
}

/// Whether a station of moved workspace `ws` that left this device out said the list in force names an app device of its
/// person's (its refusal's `apps`, station/src/mesh/serve.ts `leftOf`: theirs on their log, or carried by the chain as it
/// moved, `by` "chain"): what only the stations' state says, never the chain held (frozen at the move: one taken out and
/// added again, or whose devices were all taken off, it still names). False where none said so.
export function leftAppsIn(inner: Inner, ws: string): boolean {
  if (leftIn(inner, ws) === null) return false;
  return [...part(inner, ws).leftApps.values()].includes(true);
}

/// A station identifies a first-device admission. Every candidate for that workspace uses its checked exchange.
export function leftFirstIn(inner: Inner, ws: string): boolean {
  return leftIn(inner, ws) !== null && part(inner, ws).leftFirst.size > 0;
}

/// Whether this web page, left out of moved workspace `ws` (`leftIn`), is one nobody can let in: its stations said the
/// list names no app device of its person's (their refusal's `apps`, station/src/mesh/serve.ts `leftOf`), and only their
/// own app approves a web page there (views/pair.ts `movedPlace`), so it asks nobody and says to install an app first
/// (the owner, 2026-11-13: 「开了安全模式那就需要 app」). Left out from the start (the state not given it) or after it
/// was in: a page the chain carried until its `exp` (a member with only a web page, whose workspace moved with nothing
/// held for them, 2026-11-15) holds the state it was given then, which names it no more (`live`), and a stale `left`
/// of a page in again says nothing. A station from before says nothing: as before, able to ask.
export function needsAppIn(inner: Inner, ws: string): boolean {
  if (inner.host.appKeys === true || leftIn(inner, ws) === null) return false;
  const force = inForceOf(inner, ws);
  const base = part(inner, ws).base ?? bases.get(inner) ?? null;
  if (force.said !== "waiting" && force.said !== "off" && base !== null && live(force.f.devices.get(base), now(inner)) !== undefined) return false;
  const said = [...part(inner, ws).leftApps.values()];
  return said.length > 0 && !said.includes(true);
}

/// Who took this device's person out of moved workspace `ws`, and when (unix seconds), by what is kept here: of the
/// removals of them (`member.remove {sub}`) whose entry is on a log kept, the latest, its signer the person whose log
/// it is. Null where none is kept, or the list in force names them.
export function outOf(inner: Inner, ws: string): { by: string; at: number } | null {
  const sub = inner.workspaces.owner(ws);
  if (sub === null || !movedHere(inner, ws) || stateOf(inner, ws).members.has(sub)) return null;
  const removals = new Map<string, unknown>();
  for (const b of bodiesHeld(inner, ws)) if (get(b, "kind") === "member.remove" && get(b, "sub") === sub) removals.set(bodyHash(b) ?? "", b);
  let out: { by: string; at: number } | null = null;
  for (const [, entries] of logsOf(inner, ws, false)) {
    const by = str(get(entries[0]?.body, "sub"));
    for (const e of entries) {
      if (by === null || e.kind !== "ws" || !removals.has(String(get(e.body, "h")))) continue;
      if (out === null || e.at > out.at) out = { by, at: e.at };
    }
  }
  return out;
}

/// `outOf` in words, for this device's page (the `lock` topic's `me.outText`): who took its person out and when, by that
/// person's name as the workspace's view gives it (else their email in the list in force), the day and time by this
/// device's clock; and whom to ask to be added again.
function outText(inner: Inner, ws: string): string | null {
  const o = outOf(inner, ws);
  if (o === null) return null;
  const name = str(get(arr(get(view(inner, ws), "members")).find((m) => m?.sub === o.by), "name")) || stateOf(inner, ws).members.get(o.by)?.email || o.by;
  const ms = o.at * 1000;
  return t("core-misc.lock.out", { name, time: format.dateClock(ms, inner.host.utcOffsetMin(ms)) });
}

/// Why a station is not asked now: it refused this device and the lock has not moved on since. Where the chain moved
/// it never moves on (what lets a device in is said in its people's logs, which one left out is not given, and nothing
/// of it reaches the cloud), so a station of the same lock that refused it is asked again at its link's own retry, its
/// backoff and cap (station/link.ts), as a station that is down is: else a device let in by a statement it is not given
/// came in only as the person opened the app again or pressed, which a move must not add (the lead, 2026-11-14; the
/// locks' end to end, round 12: bob's second app, after he was made a member again, never asked again).
function waiting(inner: Inner, ws: string, station: string): CoreError | null {
  const p = inner.workspaces.get(ws)?.own.get("lock") as Part | undefined;
  if (!p || !p.refused.has(station)) return null;
  if (movedHere(inner, ws) && keeps(inner, ws, station)) return null;
  if (p.refused.get(station) !== (held(inner, ws)?.head?.hash ?? null)) {
    p.refused.delete(station);
    return null;
  }
  return keeps(inner, ws, station) ? unconfirmed(inner, ws) : otherLock(inner, ws, station);
}

/// A station of the workspace refused this device for its lock: which workspace, and where it is approved (another
/// trusted device of the person's there), with the code compared there.
function unconfirmed(inner: Inner, ws: string, said?: Head | null): CoreError {
  const base = part(inner, ws).base ?? bases.get(inner) ?? null;
  const name = nameOf(inner, ws);
  // Its person bound a lock of their own here, which this device is not on: the stations let their app devices in on
  // that alone, so no approval in this one helps; it is put on their own lock, face to face.
  const err = offOwnLock(inner, ws)
    ? new CoreError("lock_unconfirmed", t("core-misc.lock.offOwnLock", { name }))
    : new CoreError("lock_unconfirmed", base ? t("core-misc.lock.unconfirmed", { name, code: shortCode(base) }) : t("core-misc.lock.unconfirmedNoCode", { name }));
  if (said != null) err.data = { head: said };
  return err;
}

/// What this device brings a station of the workspace as it connects (its hello's `lock.entries`): the entries from the
/// one that put it in the lock on (from the one that made its person a member, lately too: a station takes no device of
/// someone it has not heard of), as held here, while that was lately (RECENT_SECS): a station that has not heard of
/// them yet takes them and lets it in ( 新设备), the approval coming with the device that needs
/// it. None when it is not in the lock, was put there long ago or by the genesis, or they would not fit a first line.
function carried(inner: Inner, ws: string): Entry[] | null {
  const h = held(inner, ws);
  const base = part(inner, ws).base ?? bases.get(inner) ?? null;
  if (!h?.head || base === null || movedHere(inner, ws)) return null;
  const f = fold(h.entries);
  if (f.disabled || !f.devices.has(base)) return null;
  let at = h.entries.length - 1;
  // (not one it signed itself, saying itself again (ownLockFor): a station that has not heard of it takes none of its)
  const putIn = (e: Entry) => e.kind === "device" && get(e.body, "id") === base && e.sig?.key !== get(e.body, "sign_key");
  while (at >= 0 && !putIn(h.entries[at]!)) at--;
  if (at < 0 || now(inner) - h.entries[at]!.at > RECENT_SECS) return null;
  const sub = get(h.entries[at]!.body, "sub");
  for (let i = at - 1; i >= 0 && now(inner) - h.entries[i]!.at <= RECENT_SECS; i--) {
    if (h.entries[i]!.kind === "member" && get(h.entries[i]!.body, "sub") === sub) {
      at = i;
      break;
    }
  }
  const tail = h.entries.slice(at);
  return JSON.stringify(tail).length <= CARRY_BYTES ? tail : null;
}

/// Whether this device is let in here by its person's own lock: it is on the one its member bound in this workspace's.
export function onBoundPerson(inner: Inner, ws: string): boolean {
  const sub = inner.workspaces.owner(ws);
  const h = held(inner, ws);
  if (sub === null || !h?.head) return false;
  const personal = inner.adb.personal();
  return personal.standing(sub) === "member" && personal.root(sub) === stateOf(inner, ws, h.entries).persons.get(sub);
}

/// An app device of this person's in the workspace's lock that is on the lock of their own they bound there, as this
/// device (on it too) has it: whose, and its key on that lock. None otherwise.
/// An app device of this device's person's that the state of moved workspace `ws` names by the chain as it moved alone
/// (`by` "chain": their own log never put it on), where this device is on their own log and that log binds them there:
/// its person and label. One theirs alone to take off (`removeCarried`). (A member the chain bound to no log and no
/// statement bound since is bound to the log this device is on by the `bind` that rides the same ask, `bindNeeded`.)
function carriedOwn(inner: Inner, ws: string, id: string): { sub: string; label: string } | null {
  const sub = inner.workspaces.owner(ws);
  const personal = inner.adb.personal();
  if (sub === null) return null;
  // (or one with no log yet, which taking it off begins: `beginsHere`)
  const begins = beginsHere(inner, ws, sub);
  if (personal.standing(sub) !== "member" && !begins) return null;
  const f = stateOf(inner, ws);
  if (!begins && f.persons.get(sub) !== personal.root(sub) && bindNeeded(inner, ws, sub) === null) return null;
  const d = f.devices.get(id);
  if (d === undefined || d.sub !== sub || d.kind !== "app" || d.by !== "chain") return null;
  return { sub, label: str(d.label) ?? "" };
}

/// (or on the one this device binds them to as it asks, `bindNeeded`)
function onOwnLock(inner: Inner, ws: string, id: string): { sub: string; key: string } | null {
  const sub = inner.workspaces.owner(ws);
  const h = held(inner, ws);
  if (sub === null || !h?.head || (!onBoundPerson(inner, ws) && bindNeeded(inner, ws, sub) === null)) return null;
  const d = stateOf(inner, ws, h.entries).devices.get(id);
  if (d === undefined || d.sub !== sub || d.kind !== "app") return null;
  const on = [...(inner.adb.personal().chain(sub)?.devices.values() ?? [])].find((x) => x.id === id);
  return on === undefined ? null : { sub, key: on.key };
}

/// Whether the chain held of `ws` moved nowhere and binds `sub` to the lock of their own pinned here, this device on it:
/// a web page of theirs is then approved, renewed and taken off on that lock (`personal.web`), which lets it into every
/// workspace that binds them at once (src/lock-moved.ts `linearOf`, as the stations read it).
export function boundHere(inner: Inner, ws: string, sub: string): boolean {
  const h = held(inner, ws);
  if (!h?.head || movedHere(inner, ws)) return false;
  const personal = inner.adb.personal();
  const root = personal.root(sub);
  return root !== null && personal.standing(sub) === "member" && fold(h.entries).persons.get(sub) === root;
}

/// The web pages the lock of `sub`'s own pinned here approves now (`web` not taken off by a `web.remove` since, not run
/// out by this device's clock), by id.
function personWebs(inner: Inner, sub: string): Set<string> {
  const exp = new Map<string, number>();
  for (const e of inner.adb.personal().entries(sub)) {
    const id = get(e.body, "id");
    if (typeof id !== "string") continue;
    if (e.kind === "web") exp.set(id, Number(get(e.body, "exp")));
    else if (e.kind === "web.remove") exp.delete(id);
  }
  const at = now(inner);
  return new Set([...exp].filter(([, x]) => Number.isFinite(x) && x > at).map(([id]) => id));
}

/// Whether `id` is a web page of `sub`'s their own lock approves, where the chain held of `ws` moved nowhere and binds
/// them to it (`boundHere`): taken off or renewed there, and on the chain too where it names the same page.
function boundWeb(inner: Inner, ws: string, sub: string, id: string): boolean {
  return boundHere(inner, ws, sub) && personWebs(inner, sub).has(id);
}

/// A web page of the person's the chain held of `ws` names too (one approved there before they were bound, or by an app
/// from before): what `boundWeb`'s change does on the chain as well, so no copy of it is left there.
function chainWeb(inner: Inner, ws: string, sub: string, id: string): J | undefined {
  const d = fold(held(inner, ws)?.entries ?? []).devices.get(id);
  return d?.kind === "web" && d.sub === sub ? d : undefined;
}

/// How this device signs for its person in workspace `ws` now, where that is in security mode (`locked`): with this
/// app's lock key where it is one of their own devices that signs in the workspace's lock (`lock`), with a key on
/// their own lock where they are bound to it there and this device is on it (`person`); null where it signs nothing
/// there (a web page, a device not confirmed yet). What a rig's person signs to take it into the workspace (rigs.ts).
export function signsAs(inner: Inner, ws: string): { locked: boolean; as: "lock" | "person" | null } {
  const h = held(inner, ws);
  const f = stateOf(inner, ws, h?.entries ?? []);
  const locked = h?.head != null && !f.disabled;
  if (!locked || !inner.host.appKeys) return { locked, as: null };
  if (onBoundPerson(inner, ws)) return { locked, as: "person" };
  const sub = inner.workspaces.owner(ws);
  const base = bases.get(inner) ?? null;
  const signer = signerOf(inner);
  const mine = base === null ? undefined : f.devices.get(base);
  return { locked, as: mine !== undefined && mine.sub === sub && signer !== null && mine.sign_key === signer && mine.own !== false ? "lock" : null };
}

/// The owner this device signs for in workspace `ws`'s lock in force, as a station's plugins' safe mode takes a head
/// signature from (pion/station-host host_plugins `owner_keys`: the rules' signer of its key, an owner, their own device)
/// and it is this account's: their `sub` and the key; null where it signs for no owner there (no lock on, a web page,
/// an admin, a device someone else put in under an owner's name, another person's). Never `person`: a key on the
/// person's own lock approves no plugin.
export function ownerSignerHere(inner: Inner, ws: string): { sub: string; key: string } | null {
  const sub = inner.workspaces.owner(ws);
  const key = signerOf(inner);
  const h = held(inner, ws);
  if (sub === null || key === null || !inner.host.appKeys || !h?.head) return null;
  try {
    const at = now(inner);
    const force = inForceOf(inner, ws, h.entries);
    if (force.f.disabled) return null;
    const by = signerIn(force.checked ?? checkedChain(h.entries, at), key, at);
    return by !== null && by.sub === sub && by.role === "owner" && by.own && !by.passkey ? { sub, key } : null;
  } catch {
    return null;
  }
}

/// The owners' devices that approve in workspace `ws` by the lock in force here, each key with the member the lock
/// says it is: as a station's plugins' safe mode takes them (pion/station-host host_plugins `owner_keys`: every
/// device's signing key the rules' signer says is an owner's own, never a passkey). None where no lock is on.
export function ownerKeysHere(inner: Inner, ws: string): { key_id: string; sub: string }[] {
  const h = held(inner, ws);
  if (!h?.head) return [];
  try {
    const at = now(inner);
    const force = inForceOf(inner, ws, h.entries);
    if (force.f.disabled) return [];
    const checked = force.checked ?? checkedChain(h.entries, at);
    const out: { key_id: string; sub: string }[] = [];
    for (const d of allFoldedDevices(force.f)) {
      const key = d?.sign_key;
      if (typeof key !== "string" || !/^ed25519:[0-9a-f]{64}$/.test(key) || out.some((o) => o.key_id === key)) continue;
      const by = signerIn(checked, key, at);
      if (by !== null && by.role === "owner" && by.own && !by.passkey) out.push({ key_id: key, sub: by.sub });
    }
    return out;
  } catch {
    return [];
  }
}

/// The entry of workspace `ws`'s lock a rig that pins none yet is to pin, as `enrolled` names one to a new station: its
/// head as held here, where it is on (or moved: the chain is pinned all the same); null where none is (rigs.ts
/// `#vouch`, FB-45: a rig that joined before safe mode was turned on takes no lock the control plane alone brings).
export function pinHash(inner: Inner, ws: string): string | null {
  const h = held(inner, ws);
  const on = !!h?.head && (movedHere(inner, ws) || !fold(h.entries).disabled);
  return on ? h!.head!.hash : null;
}

/// Whether this app device's person bound a lock of their own in the workspace's, and this device is not on it.
export function offOwnLock(inner: Inner, ws: string): boolean {
  const sub = inner.workspaces.owner(ws);
  const h = held(inner, ws);
  if (sub === null || !inner.host.appKeys) return false;
  // Told so by the refusal just now: its person's own log, which this device is not on (`heardRefused`, kept as the
  // refusal came; the person's lock takes it in only once it is loaded here, and a refusal that came first named whom
  // to ask by what it held before, an admin; 2026-11-14, the side run of f6cfdf7af1, N: 「…或请其管理员…」 then
  // `lock.pair` "this device waits in no workspace" a moment before it knew).
  // (only until the person's lock here has heard of one: then it says, `standing` below)
  const told = inner.adb.personal().standing(sub) === "none" ? [...(refusedChains.get(inner)?.get(sub)?.values() ?? [])].flat() : [];
  if (told.length > 0) {
    const me = inner.adb.personal().keyId(sub);
    if (!told.some((c) => me !== null && checkChain(c, sub)?.devices.has(me) === true)) return true;
  }
  // The chain as it moved not held here yet (an app just signed in, its links opened before the lock was read: none
  // held, or the chain from before), its own lock read already: a station's refusal said the chain moved (its `left`,
  // given only there, `heardLeft` just before),
  // and its person has a log of their own it is not on, so that log is what lets it in, as below once the lock is held
  // (2026-11-14, main's side run at 00b417fd9b, N: each station's first refusal named an admin, the next one 50 ms
  // later, the lock read by then, the right words).
  // (a station's `left`, whatever is held: `leftIn` reads it only once the chain held moved)
  // (or one begun anew on another device since this one pinned it, `replaced`: this device leaves the one it pinned
  // first, `lock.forgetOwn`, and then is outside the one begun anew)
  const standing = inner.adb.personal().standing(sub);
  if ((standing === "outside" || standing === "replaced") && part(inner, ws).left.size > 0) return true;
  if (!h?.head) return false;
  // Where the chain moved a device not let in is given no state to read whom it names: its person having a log of their
  // own it is not on (`standing`, of their stations' GET /lock/person) is all it knows, and is enough, as only their own
  // app devices put it on that log and so let it in (2026-11-14, the locks' end to end after #6102: its page and refusal
  // said to ask its trusted devices or an admin, and nothing on it said its request was its own log's).
  if (movedHere(inner, ws) && !stateOf(inner, ws, h.entries).devices.has(part(inner, ws).base ?? bases.get(inner) ?? "")) {
    if (standing !== "none" && standing !== "member") return true;
  }
  // On a lock of its person's own (`member`) that the workspace does not bind them by (it began it anew,
  // `lock.restartOwn`): there is nothing of theirs to join, it is that lock's already; it waits for the workspace to
  // bind them by it (`reboundIn`), else asks as any device of theirs does (2026-11-17: `lock.pair` went on asking to
  // join the lock it was on, its own devices none to dial).
  if (standing === "member") return false;
  return stateOf(inner, ws, h.entries).persons.has(sub) && !onBoundPerson(inner, ws);
}

/// Whether this app, its person's only trusted device since it began their lock anew (`lock.restartOwn`), waits for the
/// workspace to bind them by that lock: its list still binds them by the one of before (where the chain moved and this
/// device is given no state: a station's refusal said the list names an app device of theirs, `leftAppsIn`, which it
/// is not, the only one on the lock it is on; not the chains the refusal names, `person`, which a station gives of
/// every log of theirs it keeps, the one of before after they are taken out too, station/src/mesh/serve.ts
/// `ownChainsOf`). No approval lets it in meanwhile (an owner's or admin's device admits a person's first device, never
/// one of a member it binds by another lock), so it asks nobody, and says who is to take them out and add them again
/// (`reboundText`). Once taken out the list binds them by nothing: it asks as a newcomer.
export function reboundIn(inner: Inner, ws: string): boolean {
  const sub = inner.workspaces.owner(ws);
  if (sub === null || inner.host.appKeys !== true) return false;
  const personal = inner.adb.personal();
  const own = personal.root(sub);
  if (personal.standing(sub) !== "member" || own === null) return false;
  const h = held(inner, ws);
  if (!h?.head) return false;
  const base = part(inner, ws).base ?? bases.get(inner) ?? null;
  if (movedHere(inner, ws)) {
    const force = inForceOf(inner, ws);
    if (force.said === "off") return false;
    if (force.said === "on") return force.f.persons.has(sub) && force.f.persons.get(sub) !== own && (base === null || live(force.f.devices.get(base), now(inner)) === undefined);
    return leftAppsIn(inner, ws);
  }
  const f = fold(h.entries);
  if (f.disabled) return false;
  // (an app device of a person bound here goes by their own lock alone, whatever this one names of it: station/src/mesh/
  // serve.ts `inLock`; where the chain moved, one it still says `by` "chain" is let in by the state, above)
  return f.persons.has(sub) && f.persons.get(sub) !== own;
}

/// What a hello brings of the person's own lock: its chain, wherever its member bound it here, this device in the
/// workspace's lock as well or not: a station that goes by the person's own lock alone for them lets it in on that.
/// Where the chain moved, the one this device is on whether or not the state said here binds it: a device not let in yet
/// is given no bodies to read that by, and a station takes the log of a member the list names only as their device's
/// hello brings it (station/src/mesh/serve.ts `onPersonalLock`: someone's first device, named with it by an owner's).
function carriedPerson(inner: Inner, ws: string): Entry[] | null {
  const sub = inner.workspaces.owner(ws);
  const moved = sub !== null && movedHere(inner, ws) && inner.host.appKeys === true && inner.adb.personal().standing(sub) === "member";
  if (sub === null || (!moved && !onBoundPerson(inner, ws))) return null;
  const chain = inner.adb.personal().entries(sub);
  return JSON.stringify(chain).length <= CARRY_BYTES ? chain : null;
}

/// This device, one of the workspace's lock that signs for its person, says which lock of their own is theirs, once
/// every station of the lock has said it knows such an entry: one that does not would refuse it, and every entry after.
/// Nothing here asks the person: it writes with the lock's own key. Tried again whenever the lock is read or the person's
/// own lock is: no timer of its own.
const binding = new WeakMap<Inner, Set<string>>();
export function bindPerson(inner: Inner, ws: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const sub = inner.workspaces.owner(ws);
    const h = held(inner, ws);
    const signer = signerOf(inner);
    if (sub === null || !h?.head || signer === null || !inner.host.appKeys || movedHere(inner, ws) || !workspaceLinked(inner, ws)) return;
    const personal = inner.adb.personal();
    const root = personal.root(sub);
    const f = fold(h.entries);
    if (root === null || personal.standing(sub) !== "member" || f.disabled || f.persons.get(sub) === root) return;
    const base = part(inner, ws).base ?? bases.get(inner) ?? null;
    const me = base === null ? undefined : live(f.devices.get(base), now(inner));
    if (me === undefined || me.sub !== sub || me.sign_key !== signer) return;
    // Not while an app device of theirs here is off their own lock: bound, the stations would let it in no more (the
    // user, 2026-11-09: a Mac left off a lock opened for debugging a phone was shut out of every station).
    const on = new Set([...(personal.chain(sub)?.devices.values() ?? [])].map((d) => d.id));
    for (const d of f.devices.values()) if (d.sub === sub && d.kind === "app" && !on.has(d.id) && live(d, now(inner)) !== undefined) return;
    // Once at a time.
    let tried = binding.get(inner);
    if (tried === undefined) binding.set(inner, (tried = new Set()));
    const at = `${ws}/${h.head.hash}/${root}`;
    if (tried.has(at)) return;
    tried.add(at);
    yield* Effect.ensuring(
      Effect.gen(function* () {
        for (const id of f.stations.keys()) {
          const r = yield* Effect.result(inner.stations.requests.call(new StationAddr(ws, id), "GET", "/lock?after=999999999", null, { quiet: true }));
          if (r._tag !== "Success" || !arr(get(r.success, "takes")).includes("person")) return;
        }
        yield* new Lock(inner, ws, sub, null).append("person", { sub, person: root });
      }),
      Effect.sync(() => tried.delete(at)),
    );
  }).pipe(Effect.ignore);
}

/// The base keys a person's own lock names: on it now, and ever (taken off since too).
function personIds(chain: readonly Entry[], on: Iterable<{ id: string }>): { on: Set<string>; ever: Set<string> } {
  const ever = new Set<string>();
  for (const e of chain) {
    const id = e.kind === "genesis" ? get(get(e.body, "device"), "id") : e.kind === "device" ? get(e.body, "id") : null;
    if (typeof id === "string") ever.add(id);
  }
  return { on: new Set([...on].map((d) => d.id)), ever };
}

/// This device of the workspace's lock signs for its person there, and is on the person's own lock they bound there:
/// the person, and the lock's head; none otherwise.
function signsBound(inner: Inner, ws: string): { sub: string; base: string; h: Held } | null {
  const sub = inner.workspaces.owner(ws);
  const h = held(inner, ws);
  const signer = signerOf(inner);
  if (sub === null || !h?.head || signer === null || !inner.host.appKeys || movedHere(inner, ws) || !onBoundPerson(inner, ws)) return null;
  const base = part(inner, ws).base ?? bases.get(inner) ?? null;
  const me = base === null ? undefined : live(fold(h.entries).devices.get(base), now(inner));
  return base !== null && me !== undefined && me.sub === sub && me.sign_key === signer ? { sub, base, h } : null;
}

/// A device just put on its person's own lock here (face to face, views/pair.ts `approve`): put in each workspace's
/// lock where the person bound it and this device signs for them, with the key it signs with, so it signs there and its
/// vault's box is taken as theirs. The person who typed the code waits on it: one ASKED_MS for all of it, past which
/// what no station took by then pending (see `ASKED_MS`; 2026-11-12: with the one station asleep, 45 s more, three waits of TAKEN_MS;
/// with the cloud's reads unanswered too, no answer).
export function putOnBound(inner: Inner, sub: string, device: { id: string; label: string; signKey: string | null }): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (device.signKey === null) return;
    const within = asked(inner);
    for (const [ws, owner] of inner.workspaces.owned()) {
      const at = owner === sub ? signsBound(inner, ws) : null;
      // (one there already that signs with this key: nothing; one there that does not, put in as the lock was turned
      // on, before it signed: put in again with it)
      if (at === null || live(fold(at.h.entries).devices.get(device.id), now(inner))?.sign_key === device.signKey) continue;
      yield* Effect.ignore(new Lock(inner, ws, sub, null, { within }).append("device", { id: device.id, sub, kind: "app", label: device.label, sign_key: device.signKey }), { log: "Unhandled", message: "put on a bound lock" });
      yield* within.wait(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "bound lock read" }));
    }
  });
}

/// A device this one just took off its person's own lock (`run`'s removeDevice, adb.ts `personalRemove`, within
/// `withBound`): taken out of each workspace's lock where the person bound it and this device signs for them, so it is
/// let in there no more and no longer listed. `keepToPerson` would get there too, but only once it has read their lock,
/// which it must not decide on unread; what this device itself signed off it needs no reading to know, and the person
/// waits on it: one ASKED_MS for all of it, what no station took by then pending (see `ASKED_MS`; 2026-11-12: with the one
/// station asleep, 设置 › 安全 listed the device for
/// 75 s after it was taken off, and for good with the cloud's reads unanswered). An entry refused (another device's got
/// there first, or what is held here is behind) is let be: the read after says how the lock stands, and `keepToPerson`,
/// run once `withBound` is over, catches up by reading.
export function takeOffBound(inner: Inner, sub: string, id: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const within = asked(inner);
    for (const [ws, owner] of inner.workspaces.owned()) {
      // Where the chain moved, their own log is all there is to take it off: the vaults of theirs that held a key for
      // it are keyed anew as part of what the person asked, the box key read once if it must be, as a removal did
      // before a move (`Lock.append`'s `tookOut`). Left for the key's next unsealing, a device of theirs approved or
      // begun anew after it was not shown the vault at all, nor given its key (2026-11-14, the locks' end to end after
      // #6102: a vault never opened again stayed hidden on every new device, and setting one up made an empty 个人).
      // So where the workspace is in no safe mode: its vaults go by the person's own lock alone (views/vault.ts
      // `personalLockOf`), keyed anew as it is taken off there.
      if (owner === sub && (movedHere(inner, ws) || !safeNow(inner, ws))) {
        tookOutMoved(inner, ws, id);
        continue;
      }
      const at = owner === sub ? signsBound(inner, ws) : null;
      const d = at === null ? undefined : live(fold(at.h.entries).devices.get(id), now(inner));
      if (at === null || d === undefined || d.sub !== sub || d.kind !== "app" || id === at.base) continue;
      yield* Effect.ignore(new Lock(inner, ws, sub, null, { within }).append("device.remove", { id }), { log: "Unhandled", message: "taken off a bound lock" });
      yield* within.wait(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "bound lock read" }));
    }
  });
}

/// This device doing the workspaces' half of a change to its person's lock itself (`takeOffBound`, `putOnBound`), by
/// person: `keepToPerson` does nothing for them meanwhile, and runs once for each of their workspaces after the last
/// such ends, to catch up what came meanwhile by reading. Both would sign the same entry at one place of the
/// workspace's lock: the one the stations refused then is signed again or let be (`Lock.append`, `#lost`).
const boundBy = new WeakMap<Inner, Map<string, number>>();
export function withBound<A, E>(inner: Inner, sub: string, work: Effect.Effect<A, E>): Effect.Effect<A, E> {
  return Effect.suspend(() => {
    let counts = boundBy.get(inner);
    if (counts === undefined) boundBy.set(inner, (counts = new Map()));
    const by = counts;
    by.set(sub, (by.get(sub) ?? 0) + 1);
    return Effect.ensuring(work, Effect.sync(() => {
      const left = (by.get(sub) ?? 1) - 1;
      if (left > 0) return void by.set(sub, left);
      by.delete(sub);
      for (const [ws, owner] of inner.workspaces.owned()) if (owner === sub) inner.runner.fork(keepToPerson(inner, ws));
    }));
  });
}

/// The person's app devices in the workspace's lock kept to the ones on their own lock, where they bound it: one taken
/// off their lock, or there from before the binding and never put on it, is taken out of the workspace's lock, so it
/// neither signs there nor has its vault's box taken as theirs (a web page holds no key of their lock: kept); one on
/// their lock that this one lacks, or holds as not signing, is put in with the key it signs with in another workspace
/// of theirs bound to it (`signKeysElsewhere`), or else with the one their lock's chain records for it (each device
/// says it there as it is put on, and says it again when it signs there next: `PersonalLock.signKeys`), so it signs
/// here too: one no workspace's lock ever held with its key (approved where the person had bound none, or before this
/// workspace bound it) is not left signing nothing. Their lock is read first, so a device just put on it is not taken
/// for gone. Done by a device on it that signs for them; tried as bindPerson is, no timer of its own. It is for what
/// this device learns by reading; a device it takes off their lock itself is `takeOffBound`'s, done at once, and while
/// it does (`withBound`) this waits.
const keeping = new WeakMap<Inner, Set<string>>();
export function keepToPerson(inner: Inner, ws: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    // (this device doing it itself: run again once it is done, `withBound`)
    const sub = inner.workspaces.owner(ws);
    if (sub !== null && (boundBy.get(inner)?.get(sub) ?? 0) > 0) return;
    const before = signsBound(inner, ws);
    if (before === null) return;
    let tried = keeping.get(inner);
    if (tried === undefined) keeping.set(inner, (tried = new Set()));
    // (once for each head of the two locks: reading the person's lock tells of it, which would ask again)
    const key = `${ws}/${before.h.head!.hash}/${inner.adb.personal().entries(before.sub).length}`;
    if (tried.has(key)) return;
    tried.add(key);
    yield* Effect.tapError(
      Effect.gen(function* () {
        const personal = inner.adb.personal();
        yield* personal.refresh(before.sub);
        const at = signsBound(inner, ws);
        const chain = personal.chain(before.sub);
        if (at === null || chain === null || personal.standing(at.sub) !== "member") return;
        const { on, ever } = personIds(personal.entries(at.sub), chain.devices.values());
        const entries = at.h.entries;
        const lastAt = (f: (e: Entry) => boolean) => {
          for (let i = entries.length - 1; i >= 0; i--) if (f(entries[i]!)) return i;
          return -1;
        };
        const bound = lastAt((e) => e.kind === "person" && get(e.body, "sub") === at.sub);
        const gone = [...fold(entries).devices.values()].filter((d) => {
          if (d.sub !== at.sub || d.kind !== "app" || d.id === at.base || on.has(d.id)) return false;
          return ever.has(d.id) || lastAt((e) => e.kind === "device" && get(e.body, "id") === d.id) < bound;
        });
        for (const d of gone) yield* new Lock(inner, ws, at.sub, null).append("device.remove", { id: d.id });
        // (a second workspace bound to the lock: its devices there as the lock was turned on signed nothing, nor did a
        // device one of those approved since; the locks' end to end, round 9, 2026-11-10)
        const inLock = fold(entries).devices;
        // (what their chain records, only for a device this lock lacks or holds as not signing: a key it holds may be
        // newer than the chain's, said there since and not yet said again on the chain, and is not written over)
        const keys = signKeysElsewhere(inner, ws, at.sub);
        for (const [id, d] of personal.signKeys(at.sub)) {
          if (!keys.has(id) && typeof live(inLock.get(id), now(inner))?.sign_key !== "string") keys.set(id, d);
        }
        let put = 0;
        for (const [id, d] of keys) {
          if (!on.has(id) || live(inLock.get(id), now(inner))?.sign_key === d.sign_key) continue;
          yield* new Lock(inner, ws, at.sub, null).append("device", { id, sub: at.sub, kind: "app", label: d.label, sign_key: d.sign_key });
          put++;
        }
        if (gone.length + put > 0) yield* read(inner, ws);
      }),
      () => Effect.sync(() => tried.delete(key)),
    );
  }).pipe(Effect.ignore);
}

/// The keys the person's app devices sign with in the locks of their other workspaces bound to their own lock, as those
/// locks (checked here) took them, by device: theirs and signing for themselves, put in face to face or by one of theirs.
/// Taken before what the person's own chain records (keepToPerson): a workspace's lock is what its stations go by.
function signKeysElsewhere(inner: Inner, ws: string, sub: string): Map<string, { sign_key: string; label: string }> {
  const keys = new Map<string, { sign_key: string; label: string }>();
  const at = now(inner);
  for (const [other, owner] of inner.workspaces.owned()) {
    const h = held(inner, other);
    // (one whose chain moved says no key of its own: its state names each device by the key its person's log says,
    // which `personal.signKeys` gives; its chain is as it was at the move, a key there perhaps one said again since)
    if (other === ws || owner !== sub || !h?.head || movedHere(inner, other) || !stateOf(inner, other, h.entries).persons.has(sub)) continue;
    let lock: Checked;
    try {
      lock = checkedChain(h.entries, at);
    } catch {
      continue;
    }
    const labels = stateOf(inner, other, h.entries).devices;
    for (const d of lock.devices.values()) {
      if (d.sub !== sub || d.kind !== "app" || !d.own || typeof d.sign_key !== "string" || live(d, at) === undefined) continue;
      keys.set(d.id, { sign_key: d.sign_key, label: str(get(labels.get(d.id), "label")) ?? "" });
    }
  }
  return keys;
}

/// A person's app device in a workspace's lock, as that lock (checked here) has it: theirs, their own, live, signing
/// there with `sign_key`. `by`: the device whose key signed the entry that gave it that key (it approved it face to face),
/// `bySub` whose that is, `byKey` the key it signed with; none for the genesis's signer, one a passkey put in, or where
/// it is not plain which device signed (two held the key) or that one does not stand as it did then (taken out, put in
/// again by someone else, signing with another key now: what the rules would not take from it now is not taken as its
/// word). The genesis's other devices of the person's whose signer is theirs are put in by it. `since`: the entry its
/// standing began at. `said`: the key it would be on the person's own lock with, as it last said itself there
/// (`person_key` in an entry of its own, signed with its key; the rules read no more of a device than they know, and
/// `fold` drops it), said since its standing began.
export type OwnDevice = { id: string; label: string; sign_key: string; by: string | null; bySub: string | null; byKey: string | null; since: number; said: string | null };
export type OwnStandings = { devices: ReadonlyMap<string, OwnDevice> };
const PERSON_KEY = /^ed25519:[0-9a-f]{64}$/;

/// The person `sub`'s devices in a workspace's lock (`entries`) at `at` (unix seconds), by id. None where the lock does
/// not check out or is turned off.
export function ownStandings(entries: readonly Entry[], sub: string, at: number): OwnStandings {
  // (a lock held is replaced whole, never changed in place: what it said of a person at a second it says again, read
  // only; each read of a lock, and each of its hooks, asks)
  const was = standingsOf.get(entries);
  if (was !== undefined && was.sub === sub && was.at === at) return was.out;
  const out = standingsAt(entries, sub, at);
  standingsOf.set(entries, { sub, at, out });
  return out;
}
const standingsOf = new WeakMap<readonly Entry[], { sub: string; at: number; out: OwnStandings }>();

function standingsAt(entries: readonly Entry[], sub: string, at: number): OwnStandings {
  const devices = new Map<string, OwnDevice>();
  let lock: Checked;
  try {
    lock = checkedChain(entries, at);
  } catch {
    return { devices };
  }
  if (lock.disabled) return { devices };
  // Each device's key as the entries set it, in order: who gave it the one it has, and what it said of itself since.
  const keys = new Map<string, { sub: unknown; kind: unknown; sign_key: string | null }>();
  const put = new Map<string, { by: string | null; byKey: string | null; since: number }>();
  const said = new Map<string, string>();
  const holder = (key: unknown): string | null => {
    const ids = [...keys].filter(([, d]) => d.kind === "app" && d.sign_key === key).map(([id]) => id);
    return ids.length === 1 ? ids[0]! : null;
  };
  const gone = (id: string) => {
    keys.delete(id);
    put.delete(id);
    said.delete(id);
  };
  entries.forEach((e, i) => {
    const b = (e.body ?? {}) as J;
    if (e.kind === "genesis") {
      // The device whose key signed it (none where a passkey did): its person's other devices it names put in by it.
      const signedWith = str(e.sig?.key);
      const signer = arr(b.devices).find((d) => typeof d?.id === "string" && d.kind === "app" && signedWith !== null && str(d.sign_key) === signedWith);
      for (const d of arr(b.devices)) {
        if (typeof d?.id !== "string") continue;
        keys.set(d.id, { sub: d.sub, kind: d.kind, sign_key: str(d.sign_key) });
        if (str(d.sign_key) === null) continue;
        const bySigner = signer !== undefined && d.sub === signer.sub && d.id !== signer.id;
        put.set(d.id, { by: bySigner ? signer.id : null, byKey: bySigner ? signedWith : null, since: 0 });
      }
    } else if (e.kind === "device" && typeof b.id === "string") {
      const was = keys.get(b.id)?.sign_key ?? null;
      const key = str(b.sign_key);
      // (itself, keeping its key: what it says of itself, its standing as it was)
      if (key !== null && key === was && e.sig?.key === was) {
        if (typeof b.person_key === "string" && PERSON_KEY.test(b.person_key)) said.set(b.id, b.person_key);
      } else if (key !== was) {
        put.delete(b.id);
        said.delete(b.id);
        if (key !== null) put.set(b.id, { by: holder(e.sig?.key), byKey: str(e.sig?.key), since: i });
      }
      keys.set(b.id, { sub: b.sub, kind: b.kind, sign_key: key });
    } else if (e.kind === "device.remove" && typeof b.id === "string") gone(b.id);
    else if (e.kind === "member.remove") for (const [id, d] of [...keys]) if (d.sub === b.sub) gone(id);
  });
  const labels = fold([...entries]).devices;
  for (const d of lock.devices.values()) {
    const p = put.get(d.id);
    if (d.sub !== sub || d.kind !== "app" || !d.own || typeof d.sign_key !== "string" || live(d, at) === undefined || p === undefined || keys.get(d.id)?.sign_key !== d.sign_key) continue;
    // (the device that signed, as the lock stands: its own, with the key it signed with)
    const by = p.by === null ? undefined : lock.devices.get(p.by);
    const vouched = by !== undefined && by.own && by.kind === "app" && by.sign_key === p.byKey;
    devices.set(d.id, { id: d.id, label: str(get(labels.get(d.id), "label")) ?? "", sign_key: d.sign_key, by: vouched ? by.id : null, bySub: vouched ? by.sub : null, byKey: vouched ? p.byKey : null, since: p.since, said: said.get(d.id) ?? null });
  }
  return { devices };
}

/// The devices up the `by` links from `id` in what a workspace's lock says of a person's (ownStandings), nearest first,
/// each the person's own; none past one that is not among them, or once one comes round again.
export function ancestors(own: OwnStandings, id: string): OwnDevice[] {
  const out: OwnDevice[] = [];
  const passed = new Set([id]);
  let d = own.devices.get(id);
  while (d !== undefined && d.by !== null && !passed.has(d.by)) {
    passed.add(d.by);
    d = own.devices.get(d.by);
    if (d !== undefined) out.push(d);
  }
  return out;
}

/// The workspaces' locks in safe mode this device holds for `sub`, each with what it says of their devices. A chain that
/// moved is read as it moved (its entries before the `moved`, frozen): what the logs have not said yet of those it
/// named it still says (rules/src/lock/state4.mbt `carry_of`, 2026-11-14), so a person's device the chain named and their
/// log does not is put on that log by their other device after the move as before it (`approvedIn`), and so taken off
/// it as any (one whose id or key was ever on the log is never put back).
function ownLocks(inner: Inner, sub: string): { ws: string; h: Held; f: Folded; own: OwnStandings }[] {
  const out: { ws: string; h: Held; f: Folded; own: OwnStandings }[] = [];
  for (const [ws, owner] of inner.workspaces.owned()) {
    const h = held(inner, ws);
    if (owner !== sub || !h?.head) continue;
    const at = h.entries.findIndex((e) => e.kind === "moved");
    const entries = at < 0 ? h.entries : asMoved(h.entries, at);
    const f = fold(entries);
    if (!f.disabled) out.push({ ws, h, f, own: ownStandings(entries, sub, now(inner)) });
  }
  return out;
}
/// A moved chain's entries before its `moved`, the same array each time for the same chain held (ownStandings keeps
/// what it worked out by the array).
const movedChains = new WeakMap<readonly Entry[], readonly Entry[]>();
const asMoved = (entries: readonly Entry[], at: number): readonly Entry[] => {
  let out = movedChains.get(entries);
  if (out === undefined) movedChains.set(entries, (out = entries.slice(0, at)));
  return out;
};

/// What a person's own lock reads of the workspaces' locks (personal-lock.ts `approved`, `vouchers`): the devices to
/// put on it as it stands (`approvedIn`), this device's own id and signing key telling which is this one; the keys said
/// up this device's lineages (`vouchersIn`).
export function ownLockEnv(inner: Inner): Pick<PersonalEnv, "approved" | "vouchers" | "binds" | "begins"> {
  return {
    binds: (sub) => bindsFor(inner, sub),
    begins: (sub) => beginsFor(inner, sub),
    approved: (sub, chain) => approvedIn(ownLocks(inner, sub).map((l) => l.own), sub, { id: bases.get(inner) ?? null, signKey: signerOf(inner) }, chain),
    vouchers: (sub) => {
      const base = bases.get(inner) ?? null;
      return base === null ? new Set<string>() : vouchersIn(ownLocks(inner, sub).map((l) => l.own), sub, base);
    },
  };
}

/// Of what workspaces' locks say of `sub`'s devices (ownStandings): those to put on their own lock as it stands
/// (`chain`), each once (by id and by key). Each said the key it would be on it with; was put in by a device whose
/// signing key, as it signed, is one the chain records for a device on it (`signers`: only that device's holder signs
/// with it, while a device id is anyone's to write under a key of their own); and will take the chain once on it, as
/// `vouchersIn` has it there: up its lineage is this device (`me`, by its id and the key it signs with) or one whose
/// said key signed an entry of the chain (`signed`). One put on that would not take it would be let in by the stations
/// once the lock is bound, yet hold itself as not let in. None whose id or key was `ever` on it.
export function approvedIn(
  locks: readonly OwnStandings[],
  sub: string,
  me: { id: string | null; signKey: string | null },
  chain: { signers: ReadonlySet<string>; signed: ReadonlySet<string>; ever: { ids: ReadonlySet<string>; keys: ReadonlySet<string> } },
): PersonDevice[] {
  const out = new Map<string, PersonDevice>();
  const keys = new Set<string>();
  const takes = (a: OwnDevice) => (me.id !== null && me.signKey !== null && a.id === me.id && a.sign_key === me.signKey) || (a.said !== null && chain.signed.has(a.said));
  for (const own of locks) {
    for (const d of own.devices.values()) {
      if (d.said === null || d.by === null || d.bySub !== sub || d.byKey === null || !chain.signers.has(d.byKey)) continue;
      if (chain.ever.ids.has(d.id) || chain.ever.keys.has(d.said) || out.has(d.id) || keys.has(d.said)) continue;
      if (!ancestors(own, d.id).some(takes)) continue;
      out.set(d.id, { key: d.said, id: d.id, label: d.label, sign_key: d.sign_key });
      keys.add(d.said);
    }
  }
  return [...out.values()];
}

/// Of what workspaces' locks say of a person's devices (ownStandings, of `sub`'s): the keys said by the devices up
/// `base`'s lineage in each (the one that put it in, the one that put that one in, and so on, each theirs). Every
/// lineage of a person's own devices is taken as theirs, a member's too, so that nobody approves their devices again
/// (the user, 2026-11-10). What that costs: a workspace's owner or admin who rewrites its lock (takes a member out and
/// makes them one again, which clears the member's `signed` in rules/src/lock/lock.mbt, puts a device of their own in
/// as the member's first and the member's real devices back in under it: their signing keys are public) gets that
/// device taken as the member's by the member's devices that have no lock pinned yet; the entries that did it stay in
/// the workspace's lock.
export function vouchersIn(locks: readonly OwnStandings[], _sub: string, base: string): Set<string> {
  const out = new Set<string>();
  for (const own of locks) for (const a of ancestors(own, base)) if (a.said !== null) out.add(a.said);
  return out;
}

/// Whether the stations of a workspace listed a device of `sub`'s as come to them lately (GET /lock/devices: the last
/// SEEN_SECS, station/src/mesh/seen-devices.ts); not knowing (no list held) is as seen.
const seenThere = (h: Held, sub: string, id: string): boolean => h.seen == null || h.seen.some((r) => r?.sub === sub && (r.base === id || r.device === id));

/// The one of `sub`'s devices to begin their lock, of the workspaces' locks that hold devices of theirs (`relevant`), as
/// this device (`base`) sees them: of the devices whose standing began first in one of them (since, then id; one that
/// has not come to the stations in SEEN_SECS passed over: an old machine never taken out would keep the person from ever
/// having a lock) that stand in every one, the one with the smallest id. Two devices, each first in a workspace of its
/// own, would each begin a chain; every one counted holds the same locks, so they agree on one. None where no such
/// device stands in them all: nobody begins then (a device approved into the others' workspaces later may).
function firstToBegin(relevant: readonly { h: Held; own: OwnStandings }[], sub: string, base: string): string | null {
  const tops = new Set<string>();
  for (const l of relevant) {
    let top: OwnDevice | null = null;
    for (const d of l.own.devices.values()) {
      if (d.id !== base && !seenThere(l.h, sub, d.id)) continue;
      if (top === null || d.since < top.since || (d.since === top.since && d.id < top.id)) top = d;
    }
    if (top !== null) tops.add(top.id);
  }
  let first: string | null = null;
  for (const id of tops) if (relevant.every((l) => l.own.devices.has(id)) && (first === null || id < first)) first = id;
  return first;
}

/// Every person in safe mode comes to have a lock of their own holding their trusted app devices, nobody asked, and
/// then bindPerson binds it by itself (people are never asked to tell the two apart: the root AGENTS.md, To people there
/// is one safe mode). This device, one of the person's in a workspace's lock that signs for them there, on the
/// still.fail cloud's account system, once every workspace of theirs has its lock read (one not read may hold a device
/// of theirs that comes first, or a lock bound): where they have no lock of their own and none is bound in any of their
/// workspaces, the one of their devices to begin it (`firstToBegin`) begins one (personal-lock.ts `beginQuietly`), its
/// key made now and its seed in hand, once each other device of theirs in those locks said the key it would be on it
/// with or has not come to the stations lately (one that has come and not said would be left off, and keep it from
/// being bound), and once every station of theirs seen lately answered a read of their lock (`personalStations`
/// `answered`). Every device, the one that began once it did too, says there the key it is or would be on that lock
/// with (a device entry of its own, signed with the key the workspace's lock knows it by, `person_key`): the devices on
/// the lock put on those below them in their lineage as they next hold their seed (personal-lock.ts `#addApproved`,
/// `approvedIn`), and each takes the lock as it hears it where a device up its lineage signed an entry of it,
/// knowing their keys by what they said here (`#putOnBy`, `vouchersIn`; a chain's own ids prove nothing). The one to
/// begin says nothing while it waits to: its key made, it could not begin without asking; nor does anyone where they
/// have no lock and no device of theirs is the one to begin, or the one to begin cannot with no one asked. The one that
/// began says its key in each lock where another device of theirs stands, the devices it put on knowing its key only
/// by that; once on the lock, others say it only where another device of theirs said its key, which may take the lock
/// from it. A device not on their lock says nothing where the
/// person bound a lock of their own already: its stations go by that lock for their app devices, and an entry this
/// device signed there since would keep keepToPerson from taking it out. Per person, once for each head of their locks
/// and what holds the first back; one at a time, what asks meanwhile done after. No timer of its own.
const owning = new WeakMap<Inner, Map<string, { again: boolean }>>();
const ownTried = new WeakMap<Inner, Set<string>>();
export function ownLockFor(inner: Inner, ws: string): Effect.Effect<void> {
  return Effect.suspend(() => {
    const sub = inner.workspaces.owner(ws);
    // (a host that seals nothing keeps no key of a person's lock: personal-lock.ts `#madeKey`)
    if (inner.provider.kind !== "stillfail" || sub === null || !inner.host.appKeys || !inner.host.secureSet) return Effect.void;
    let running = owning.get(inner);
    if (running === undefined) owning.set(inner, (running = new Map()));
    const was = running.get(sub);
    if (was !== undefined) {
      was.again = true;
      return Effect.void;
    }
    const state = { again: true };
    const all = running;
    all.set(sub, state);
    return Effect.ensuring(
      Effect.gen(function* () {
        while (state.again) {
          state.again = false;
          yield* Effect.ignore(ownLockOnce(inner, sub), { log: "Unhandled", message: "own lock for a person in safe mode" });
        }
      }),
      Effect.sync(() => void all.delete(sub)),
    );
  });
}

function ownLockOnce(inner: Inner, sub: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    const signer = signerOf(inner);
    const base = bases.get(inner) ?? null;
    const personal = inner.adb.personal();
    if (signer === null || base === null) return;
    // (a workspace of theirs with no lock record is not known, not without a lock: read, it asks again, `hold`)
    if (inner.workspaces.owned().some(([ws, owner]) => owner === sub && held(inner, ws) === null)) return;
    // (a moved chain begins no lock and is said nothing on: it vouches only for what its person's other device puts on
    // their log, `approvedIn`)
    const locks = ownLocks(inner, sub).filter((l) => !movedHere(inner, l.ws));
    const mine = locks.filter((l) => l.own.devices.get(base)?.sign_key === signer);
    if (mine.length === 0) return;
    const relevant = locks.filter((l) => l.own.devices.size > 0);
    // (on the lock already, with nothing to say where no other device of theirs said its key: nothing to do, nothing read)
    const othersSaid = (l: (typeof locks)[number]) => [...l.own.devices.values()].some((d) => d.id !== base && d.said !== null);
    if (personal.standing(sub) === "member" && !mine.some(othersSaid)) return;
    // (once for each head of the locks, the person's own as read, and of the devices not said that came lately)
    let tried = ownTried.get(inner);
    if (tried === undefined) ownTried.set(inner, (tried = new Set()));
    const waiting = (l: (typeof locks)[number]) => [...l.own.devices.values()].filter((d) => d.id !== base && d.said === null && seenThere(l.h, sub, d.id)).map((d) => d.id);
    const key = [sub, personal.entries(sub).length, ...locks.map((l) => `${l.ws}:${l.h.head!.hash}:${waiting(l).join(",")}`)].join("/");
    if (tried.has(key)) return;
    tried.add(key);
    const done = tried;
    yield* Effect.tapError(
      Effect.gen(function* () {
        yield* personal.refresh(sub);
        const bound = locks.some((l) => l.f.persons.has(sub));
        let began = false;
        const none = !bound && personal.standing(sub) === "none";
        // (which of their devices came to the stations lately decides who begins: read now, as it decides, and not with
        // each read of the lock, `readSeen`)
        let ofThem = relevant;
        if (none) {
          yield* Effect.forEach(relevant, (l) => readSeen(inner, l.ws), { concurrency: "unbounded", discard: true });
          // (its locks as they were when this began, else what follows would go by a chain gone by: a device put in or
          // this one taken out meanwhile. The read that changed them tries again)
          const heads = (ls: readonly { ws: string; h: Held }[]) => ls.map((l) => `${l.ws}:${l.h.head?.hash ?? ""}`).join("/");
          const now = ownLocks(inner, sub).filter((l) => !movedHere(inner, l.ws));
          // (and a workspace of theirs come meanwhile, its lock not read yet: as at the start, waited for)
          const unread = inner.workspaces.owned().some(([ws, owner]) => owner === sub && held(inner, ws) === null);
          if (unread || heads(now) !== heads(locks) || locks.some((l) => inner.workspaces.owner(l.ws) !== sub || held(inner, l.ws)?.head?.hash !== l.h.head?.hash)) {
            done.delete(key);
            return;
          }
          ofThem = relevant.map((l) => {
            const seen = held(inner, l.ws)?.seen;
            return seen === undefined || seen === l.h.seen ? l : { ...l, h: { ...l.h, seen } };
          });
        }
        const first = firstToBegin(ofThem, sub, base);
        // (no lock of theirs and no one to begin it: nothing is said, as a key made to say it could begin none later,
        // and no device would put this one on anything. Who comes changes with nothing else changing: tried again as
        // the lock is next read)
        if (none && first === null) {
          // (this device in every lock of theirs, it may be the one once devices of theirs not in them all stop coming)
          if (mine.length === relevant.length) done.delete(key);
          return;
        }
        if (none && first === base) {
          // (the one to begin, unable to with no one asked, its key made before or the lock naming it by another: it
          // begins as its person is next asked for something, personal-lock.ts `signGrant`; said meanwhile, its key
          // would be read by no one)
          if (mine.length !== relevant.length || !personal.mayBeginQuietly(sub)) return;
          // (one that came lately has not said its key yet: tried again as the lock is next read, as it may say it or
          // stop coming with nothing else changing)
          if (ofThem.some((l) => waiting(l).length > 0)) {
            done.delete(key);
            return;
          }
          // (its stations not all answering yet, a lock of theirs not known to be none: tried again as a lock is next read)
          if (!(yield* personal.beginQuietly(sub))) {
            done.delete(key);
            return;
          }
          began = true;
        }
        const said = yield* personal.makeKey();
        const member = personal.standing(sub) === "member";
        let failed: CoreError | null = null;
        for (const l of mine) {
          const me = l.own.devices.get(base)!;
          // (having begun: said wherever another device of theirs stands, those it put on knowing its key only by that.
          // Off their lock, nothing said where it is bound: as said above. On it, said there too: bound before the one
          // that began had said its key (the entry that binds taken first, this one refused for it), the devices it put
          // on never knew the chain theirs, and held themselves as not let in.)
          if (me.said === said || (!member && l.f.persons.has(sub)) || (member && !(began ? l.own.devices.size > 1 : othersSaid(l)))) continue;
          const put = new Lock(inner, l.ws, sub, null).append("device", { id: base, sub, kind: "app", label: me.label, sign_key: me.sign_key, person_key: said });
          const r = yield* Effect.result(Effect.andThen(put, read(inner, l.ws)));
          if (r._tag === "Failure") failed = r.failure;
        }
        if (failed !== null) return yield* Effect.fail(failed);
      }),
      () => Effect.sync(() => void done.delete(key)),
    );
  });
}

/// A person's own lock moved on (a device taken off): each station where it is bound told as it stands.
export function tellStations(inner: Inner, sub: string, chain: Entry[]): void {
  for (const [ws, owner] of inner.workspaces.owned()) {
    const h = held(inner, ws);
    if (owner !== sub || !h?.head || !workspaceLinked(inner, ws)) continue;
    const f = stateOf(inner, ws, h.entries);
    if (!f.persons.has(sub)) continue;
    for (const id of f.stations.keys())
      inner.runner.fork(Effect.ignore(inner.stations.requests.call(new StationAddr(ws, id), "POST", "/lock", { person: chain }, { quiet: true }), { log: "Unhandled", message: "personal lock told" }));
  }
}

/// The chains of each person's own lock the stations that refused this device told (`person`), the latest of each
/// station's, by station: what a device not let in anywhere knows of its person's lock with no cloud (who may let it in
/// face to face), and what a read of them all hears of each that refuses it (`personalStations`), its own word, never
/// another station's.
const refusedChains = new WeakMap<Inner, Map<string, Map<string, Entry[][]>>>();
/// `station`: the one that refused: what it told is its word (`personalStations` `words`), numbered as it lands (a
/// station refuses a device as its link opens, so what it tells is its word as of then, not as of a request's start).
function heardRefused(inner: Inner, ws: string, person: unknown, station: string): void {
  const sub = inner.workspaces.owner(ws);
  if (sub === null || !Array.isArray(person)) return;
  const chains = person.map((c) => arr(get(c, "entries")) as Entry[]).filter((c) => c.length > 0);
  let m = refusedChains.get(inner);
  if (!m) refusedChains.set(inner, (m = new Map()));
  let of = m.get(sub);
  if (!of) m.set(sub, (of = new Map()));
  of.set(station, chains);
  said(inner, sub, `${ws}/${station}`, chains, nextWord(inner));
  inner.runner.fork(Effect.ignore(inner.adb.personal().heardFrom(sub, chains), { log: "Unhandled", message: "personal lock heard of a refusal" }));
}

/// What each station of a person's said last of their own lock this run, its own word, by its address (a station of
/// several workspaces is asked in each): an answer to a read of it, or a refusal of this device telling the chains it
/// keeps (one telling none says nothing). Per core. Each word is put by its number (`nextWord`, `wordNos`): a read's as
/// it began, a refusal's as it landed. An answer to a read begun before another word of the same address, landing
/// after it, is an older word and puts nothing (false), so a station's latest word is never undone by one it said
/// earlier.
const wordsOf = new WeakMap<Inner, Map<string, Map<string, Entry[][]>>>();
/// When each of those words was said (seconds, this device's clock), by address alike.
const wordsAtOf = new WeakMap<Inner, Map<string, Map<string, number>>>();
const wordNos = new WeakMap<Inner, { last: number; by: Map<string, Map<string, number>> }>();
/// The number of a read of a person's own lock begun now, or of a refusal landed now: one counter a core.
/// One station's GET /lock/person for a person, as their reads ask it (`personalStations` `read`): one out at a time a
/// station. A read asked while one is out is answered by the next, sent once that one is in (or has been out OTHERS_MS,
/// as long as a read waits on a station), so what it hears was said after it asked (a `person` event, a link opened
/// again, a call a person waits on: never an answer begun before); those asked meanwhile share it. At a start every
/// account's read, each station's as its link opens and the lock's as it is held asked the same station at once, and a
/// desktop app asked one station's 107 times in 25 minutes. A read as the stations are first reached (`join`: an
/// account known, a link opened, which hears of no change it must not miss) takes the answer of the one out, and asks as
/// any other where that one fails (its link gone). Asked again with the tag of the newest answer (`etag`, kept by when
/// each read began): unchanged, it says so, with no body (station/src/mesh/serve.ts `tagged`).
/// A read as a station's stream opens (`join`) also takes the answer to one sent since it opened that landed already
/// (`personLanded`, `streamOf`): told again as the stream came back, a `person` event read it first, and the
/// read as the link opened asked the station again (each station twice at every return of a phone, 2026-12-04).
type PersonAsked = { answer: unknown; n: number };
const personAsks = new WeakMap<Inner, Map<string, { out: Deferred.Deferred<PersonAsked, CoreError> | null; next: Deferred.Deferred<PersonAsked, CoreError> | null }>>();
/// The last answer of each station to a read of a person's lock, and the station's stream it was sent on (`streamOf`).
const personLanded = new WeakMap<Inner, Map<string, { stream: number; asked: PersonAsked }>>();

/// Whether a read of `sub`'s lock of station `address` sent since its latest stream opened was answered (landed, not
/// one still out, which may yet fail): what a `person` event told again on that stream (a change from before it
/// opened) is heard by it, and taken as that read was.
function personReadSince(inner: Inner, sub: string, address: string): boolean {
  const stream = streamOf(inner, address);
  const landed = personLanded.get(inner)?.get(`${sub}\0${address}`);
  return stream > 0 && landed !== undefined && landed.stream === stream;
}
const personHeld = new WeakMap<Inner, Map<string, { n: number; tag: string | null; answer: unknown }>>();
function personAsk(inner: Inner, sub: string, at: StationAddr, join = false): Effect.Effect<PersonAsked, CoreError> {
  return Effect.suspend(() => {
    let all = personAsks.get(inner);
    if (all === undefined) personAsks.set(inner, (all = new Map()));
    let tags = personHeld.get(inner);
    if (tags === undefined) personHeld.set(inner, (tags = new Map()));
    const k = `${sub}\0${at.toString()}`;
    let q = all.get(k);
    if (q === undefined) all.set(k, (q = { out: null, next: null }));
    const asks = all, held = tags, turn = q;
    // (a read as the stations are first reached takes the answer of one out; where that one fails, it asks as any)
    const out = turn.out;
    if (join && out !== null) return Effect.catch(Deferred.await(out), (e) => (e.code === "lock_unconfirmed" ? Effect.fail(e) : personAsk(inner, sub, at)));
    // (and the answer of one sent since the station's stream opened, landed already)
    if (join && personReadSince(inner, sub, at.toString())) return Effect.succeed(personLanded.get(inner)!.get(k)!.asked);
    if (turn.next === null) turn.next = Deferred.makeUnsafe<PersonAsked, CoreError>();
    const mine = turn.next;
    const send = (): void => {
      const d = turn.next!;
      turn.next = null;
      turn.out = d;
      // (sent on the station's latest stream: what it hears is all that stream tells again)
      const stream = streamOf(inner, at.toString());
      inner.runner.fork(Effect.ensuring(
        Effect.flatMap(Effect.exit(Effect.suspend(() => {
          const n = nextWord(inner);
          const was = held.get(k);
          let tag: string | null = null;
          return Effect.map(
            inner.stations.requests.call(at, "GET", "/lock/person", null, { quiet: true, dial: true, held: was?.tag != null ? { tag: was.tag, answer: was.answer } : null, tagged: (t) => void (tag = t) }),
            (answer): PersonAsked => {
              // (an answer begun before one kept since says nothing of the tag held now)
              if (n >= (held.get(k)?.n ?? 0)) held.set(k, tag !== null ? { n, tag, answer } : { n, tag: null, answer: null });
              let ls = personLanded.get(inner);
              if (ls === undefined) personLanded.set(inner, (ls = new Map()));
              // (the latest sent landed: one sent earlier landing later never takes its place)
              if (n >= (ls.get(k)?.asked.n ?? 0)) ls.set(k, { stream, asked: { answer, n } });
              return { answer, n };
            },
          );
        })), (exit) => Deferred.done(d, exit)),
        // (let go, the read never ran to its end: those waiting on it are told so)
        Effect.sync(() => void Deferred.doneUnsafe(d, Effect.fail(new CoreError("unavailable", "personal lock read let go")))),
      ));
      // The next once this one is in, or has been out as long as a read waits on a station.
      inner.runner.fork(Effect.ensuring(
        Effect.raceFirst(Effect.ignore(Deferred.await(d)), Effect.sleep(OTHERS_MS)), // timer: a deadline
        Effect.sync(() => {
          if (turn.out === d) turn.out = null;
          if (turn.next !== null) send();
          else if (asks.get(k) === turn) asks.delete(k);
        }),
      ));
    };
    if (turn.out === null) send();
    return Deferred.await(mine);
  });
}

function nextWord(inner: Inner): number {
  let w = wordNos.get(inner);
  if (w === undefined) wordNos.set(inner, (w = { last: 0, by: new Map() }));
  return ++w.last;
}
function said(inner: Inner, sub: string, address: string, chains: Entry[][], n: number): boolean {
  let w = wordNos.get(inner);
  if (w === undefined) wordNos.set(inner, (w = { last: 0, by: new Map() }));
  const nos = w.by;
  let no = nos.get(sub);
  if (no === undefined) nos.set(sub, (no = new Map()));
  if (n < (no.get(address) ?? 0)) return false;
  no.set(address, n);
  let a = wordsAtOf.get(inner);
  if (a === undefined) wordsAtOf.set(inner, (a = new Map()));
  let at = a.get(sub);
  if (at === undefined) a.set(sub, (at = new Map()));
  at.set(address, now(inner));
  let m = wordsOf.get(inner);
  if (m === undefined) wordsOf.set(inner, (m = new Map()));
  let of = m.get(sub);
  if (of === undefined) m.set(sub, (of = new Map()));
  of.set(address, chains);
  return true;
}

/// The last entries of the lock a station refusing this device told, as they go on from an entry of the lock held here
/// (the station took each), so a device taken out hears so with no cloud to read it of: held where they go on from its
/// head, else kept with it, the rules choosing (`hold`), as a read's are.
function heardTail(inner: Inner, ws: string, raw: unknown): void {
  const sub = inner.workspaces.owner(ws);
  const was = held(inner, ws);
  const tail = arr(raw) as Entry[];
  if (sub === null || !was?.head || tail.length === 0) return;
  const first = tail[0]!.seq;
  if (!Number.isSafeInteger(first) || first < 0 || first > was.head.seq + 1) return;
  for (let i = 0; i < tail.length; i++) {
    const prev = i === 0 ? (first === 0 ? undefined : was.entries[first - 1]) : tail[i - 1];
    if (tail[i]!.seq !== first + i || (prev !== undefined && tail[i]!.prev !== entryHash(prev))) return;
  }
  const entries = [...was.entries.slice(0, first), ...tail];
  const known = new Set([...was.entries, ...(was.aside ?? [])].map(hashOf));
  if (tail.every((e) => known.has(hashOf(e))) || entryHash(entries[0]!) !== was.head.genesis) return;
  const last = entries[entries.length - 1]!;
  inner.runner.fork(hold(inner, ws, sub, { seq: last.seq, hash: entryHash(last), genesis: was.head.genesis }, entries, SEEN_KEPT));
}

/// A station's refusal of `sub`'s own lock as it is brought, said: one keeping as many locks of theirs as it keeps
/// (`person_full`, station/src/mesh/person-chains.ts `CHAINS_A_PERSON`) names the station and the step its owner takes
/// there; any other is a lock at odds, `lock_refused`, as the station said it.
/// The refusal said of what stations answered: one keeping as many of the person's locks as it keeps first (its step
/// is the one the person can take), else the first lock at odds.
function refusalOf<A>(answers: Result.Result<A, CoreError>[]): Result.Result<A, CoreError> | undefined {
  return answers.find((r) => r._tag === "Failure" && r.failure.code === "person_full") ?? answers.find((r) => r._tag === "Failure" && r.failure.status === 409);
}

function personRefusal(e: CoreError): CoreError {
  return e.code === "person_full" ? e : new CoreError("lock_refused", e.message, 409);
}

/// `sub`'s own lock brought to station `at` (POST /lock/person): its `person_full` said with that station named, as
/// the answers a call gathers are not in the stations' order (`answersOf` leaves out those that did not answer).
function bringPerson(inner: Inner, sub: string, at: StationAddr, body: unknown): Effect.Effect<unknown, CoreError> {
  return Effect.mapError(inner.stations.requests.call(at, "POST", "/lock/person", body, { quiet: true }), (e) => {
    if (e.code !== "person_full") return e;
    const name = str(arr(get(view(inner, at.workspace), "stations")).find((s) => s?.id === at.station)?.name) || at.station.slice(0, 8);
    return new CoreError("person_full", t("core-misc.personal.full", { station: name, account: sub }), 409);
  });
}

/// The stations of `sub`'s linked workspaces here, each once (one in two of them is asked in the first).
export function personStations(inner: Inner, sub: string): StationAddr[] {
  const out = new Map<string, StationAddr>();
  for (const [ws, owner] of inner.workspaces.owned()) {
    if (owner !== sub || !workspaceLinked(inner, ws)) continue;
    for (const s of arr(get(view(inner, ws), "stations"))) if (typeof s?.id === "string" && !out.has(s.id)) out.set(s.id, new StationAddr(ws, s.id));
  }
  return [...out.values()];
}

/// The body of a statement `e` of a person's own log kept here, and its workspace: one of the workspaces that person
/// is signed in to here.
function bodyOfEntry(inner: Inner, e: Entry): { ws: string; body: unknown } | null {
  const h = get(e.body, "h");
  const sub = e.ws.startsWith("person:") ? e.ws.slice(7) : null;
  for (const [ws, owner] of inner.workspaces.owned()) {
    if (owner !== sub) continue;
    const b = bodiesHeld(inner, ws).find((x) => bodyHash(x) === h);
    if (b !== undefined) return { ws, body: b };
  }
  return null;
}

/// 16 random bytes, hex: a statement's salt.
function saltHex(inner: Inner): string {
  const b = new Uint8Array(16);
  inner.host.randomBytes(b);
  return hex(b);
}

/// The stations of `ws` a statement's body goes to (the root AGENTS.md, The cloud is the account system: a body is only
/// its workspace's): those the list in force here names, and one a `station` body among `bodies` takes in, each one the
/// workspace's view lists (what reaches it). Never one the view alone names: the cloud saying a station is the
/// workspace's gives it no statement.
function bodyStations(inner: Inner, ws: string, bodies: readonly unknown[]): string[] {
  const named = new Set(stateOf(inner, ws).stations.keys());
  for (const b of bodies) if (get(b, "kind") === "station" && typeof get(b, "key") === "string") named.add(get(b, "key") as string);
  return arr(get(view(inner, ws), "stations")).flatMap((s) => (typeof s?.id === "string" && named.has(s.id) ? [s.id as string] : []));
}

/// The bodies of statements this device signed in `ws`, kept beside its lock as they are signed (`lockBodies`): it
/// keeps what it said, so the state made here counts each as soon as its entry is on the chain pinned. Returns ONLY the
/// hashes newly added to `lockBodies` (never hashes that already existed).
function keepMine(inner: Inner, ws: string, bodies: readonly unknown[]): Set<string> {
  const kept = bodiesHeld(inner, ws);
  const have = new Set(kept.map((b) => bodyHash(b)));
  const added = new Set<string>();
  const taken = bodies.filter((b) => {
    const h = bodyHash(b);
    if (h === null || have.has(h)) return false;
    have.add(h);
    added.add(h);
    return true;
  });
  if (taken.length > 0) inner.data.put("lockBodies", ws, { bodies: [...kept, ...taken] });
  return added;
}

/// Durably persists `bodies` into `lockBodies`, awaits a real SQLite commit (failing on rollback / disk full), and
/// verifies readback from storage before returning ONLY the newly added hashes — so posting salted `{ t, h }`
/// commitments to Cloud CAS can never proceed if local persistence failed.
function keepMineDurable(inner: Inner, ws: string, bodies: readonly unknown[]): Effect.Effect<ReadonlySet<string>, CoreError> {
  return Effect.gen(function* () {
    const wanted = bodies.map((b) => bodyHash(b)).filter((h): h is string => h !== null);
    const added = keepMine(inner, ws, bodies);
    yield* Effect.mapError(inner.data.writtenDurableForWorkspace(ws), (e) => new CoreError("storage", e.message));
    const stored = new Set(bodiesHeld(inner, ws).map((b) => bodyHash(b)));
    if (wanted.some((h) => !stored.has(h))) {
      return yield* Effect.fail(new CoreError("storage", "failed to persist statement bodies to local storage"));
    }
    return added;
  });
}

/// Removes uncommitted newly-added statement bodies after Cloud definitely rejected the statement, NEVER deleting any
/// body hash still referenced by an entry on any kept log (never called on uncertain transport errors or crashes).
function dropMine(inner: Inner, ws: string, hashes: ReadonlySet<string>): void {
  if (hashes.size === 0) return;
  const referenced = new Set<string>();
  for (const entries of logsOf(inner, ws, true).values()) {
    for (const e of entries) {
      if (e.kind === "ws" && typeof get(e.body, "h") === "string") referenced.add(get(e.body, "h") as string);
    }
  }
  const removable = new Set([...hashes].filter((h) => !referenced.has(h)));
  if (removable.size === 0) return;
  const kept = bodiesHeld(inner, ws);
  const left = kept.filter((b) => !removable.has(bodyHash(b) ?? ""));
  if (left.length !== kept.length) inner.data.put("lockBodies", ws, { bodies: left });
}

/// A person's own lock with statements of `ws` on it brought (personal-lock.ts `say`, `#deliver`): the chain and their
/// bodies to the stations of `ws` (`bodyStations`), each asked on that workspace's address, as only a connection of the
/// workspace is given or takes its bodies; the chain alone to their other stations, not waited on. How many of the
/// workspace's stations took the chain and every body (a body refused there, or a station of another workspace taking
/// the chain, is no taking: pending); 0 where none could be asked, never the cloud's.
function bringStated(inner: Inner, sub: string, chain: Entry[], within: Asked | undefined, stated: Stated): Effect.Effect<number | null | { later: Effect.Effect<number | null, CoreError> }, CoreError> {
  const ids = bodyStations(inner, stated.ws, stated.bodies);
  const at = ids.map((id) => new StationAddr(stated.ws, id));
  const mine = new Set(ids);
  for (const other of personStations(inner, sub)) {
    if (other.workspace === stated.ws && mine.has(other.station)) continue;
    inner.runner.fork(Effect.ignore(inner.stations.requests.call(other, "POST", "/lock/person", { chain }, { quiet: true }), { log: "Unhandled", message: "personal lock brought to a station of another workspace" }));
  }
  const hashes = new Set(stated.bodies.map((b) => bodyHash(b)));
  const answering = answersOf(inner, at.map((a) => bringPerson(inner, sub, a, { chain, bodies: stated.bodies })), tookOrRefused, at.map(String));
  const decide = (answers: Result.Result<unknown, CoreError>[]): Effect.Effect<number | null, CoreError> => {
    const took = answers.filter((r) => r._tag === "Success" && !arr(get(r.success, "refused")).some((x) => hashes.has(get(x, "hash") as string))).length;
    if (took > 0) {
      const shown = personShownOf(inner).shown.get(sub) ?? new Set<string>();
      personShownOf(inner).shown.set(sub, shown);
      for (const e of chain) shown.add(hashOf(e));
      return Effect.succeed(took);
    }
    const refused = refusalOf(answers);
    return refused !== undefined && refused._tag === "Failure" ? Effect.fail(personRefusal(refused.failure)) : Effect.succeed(0);
  };
  if (within === undefined) return Effect.flatMap(answering, decide);
  return Effect.flatMap(within.first(answering), (r): Effect.Effect<number | null | { later: Effect.Effect<number | null, CoreError> }, CoreError> =>
    "now" in r ? decide(r.now) : Effect.succeed({ later: Effect.flatMap(r.later, decide) }));
}

/// The stations that answered a read of each person's own lock this run (`personalStations`), by id, per core.
const answeredOf = new WeakMap<Inner, Map<string, Set<string>>>();
/// Whether every recent station answered during the most recent fresh read of `sub`'s own lock.
const freshAnsweredOf = new WeakMap<Inner, Map<string, boolean>>();
/// Whether every recent station of the workspaces asked (linked now) answered it.
const reachedAnsweredOf = new WeakMap<Inner, Map<string, boolean>>();
/// Per-workspace summaries (`Workspace (st1, st2)`) of recent stations in linked workspaces that did not answer the latest full read.
const unansweredOf = new WeakMap<Inner, Map<string, string[]>>();
const UNANSWERED_STATIONS_MAX = 3;
/// Of each person's own lock, per core (`personalStations` `carry`): what each station showed at its last read (by its
/// address, the hashes of the chains it keeps), the entries a station showed or took this run, what was carried where.
const personShown = new WeakMap<Inner, { last: Map<string, Map<string, Set<string>>>; shown: Map<string, Set<string>>; carried: Set<string> }>();
function personShownOf(inner: Inner) {
  let m = personShown.get(inner);
  if (m === undefined) personShown.set(inner, (m = { last: new Map(), shown: new Map(), carried: new Set() }));
  return m;
}

/// A person's own lock as their stations keep it (personal-lock.ts `stations`), not the cloud: read of each station of
/// their workspaces this device reaches, and brought to each. Each station that answers a read is noted (an answer, or
/// a refusal of this device, `lock_unconfirmed`: a station recent enough to keep such chains tells them as it refuses),
/// as it comes, a late one too: `answered` is whether every station of theirs the control plane saw in SEEN_SECS did,
/// and one at least. A lock of theirs kept only by a station that did not answer would get a second one begun beside
/// it; one the control plane has not seen for a month is not waited for.


/// Whether a background read of the person's own lock asks a station, the one judgement of it: any station the Hub does
/// not carry, else only where something wants the lock now: lock work of this device's not sent out, the workspace in
/// safe mode, a phone grant of the station's live, a pairing of the workspace, its lock or vaults shown. Never a lock
/// pinned here alone (what moves it on is told: a `person` event, the cloud), nor anything the cloud says.
export function shouldReadBackgroundPersonalLock(facts: {
  carried: boolean; localLockWork: boolean; safe: boolean; grant: boolean;
  pairing: boolean; shown: boolean;
}): boolean {
  return !facts.carried || facts.localLockWork || facts.safe || facts.grant || facts.pairing || facts.shown;
}

/// Whether station `at` is carried by its workspace's Hub: its way now the Hub's; its way not known yet (the Hub's
/// socket not up as the app starts, or down a moment), its workspace given a Hub. `all`: for a read of every station of
/// the person's, a station of a workspace given a Hub counts whatever its way. A station reached another way now (one
/// the Hub refused, safe mode turned on) is not, and is read as before.
export function hubCarried(inner: Inner, at: StationAddr, all = false): boolean {
  const wire = inner.stations?.wire;
  const configured = wire?.hubConfigured?.(at.workspace) === true;
  if (all && configured) return true;
  const path = wire?.way?.(at)?.path ?? null;
  return path !== null ? path === "hub" : configured;
}

export function personalStations(inner: Inner): NonNullable<PersonalEnv["stations"]> {
  const heardOf = (sub: string): Set<string> => {
    let m = answeredOf.get(inner);
    if (m === undefined) answeredOf.set(inner, (m = new Map()));
    let heard = m.get(sub);
    if (heard === undefined) m.set(sub, (heard = new Set()));
    return heard;
  };
  const answered = (sub: string): boolean => {
    const heard = answeredOf.get(inner)?.get(sub);
    if (heard === undefined || heard.size === 0) return false;
    const at = now(inner);
    for (const [ws, owner] of inner.workspaces.owned()) {
      if (owner !== sub) continue;
      for (const s of arr(get(view(inner, ws), "stations"))) {
        if (typeof s?.id === "string" && typeof s.last_seen === "number" && at - s.last_seen <= SEEN_SECS && !heard.has(s.id)) return false;
      }
    }
    return true;
  };
  const usesHub = (sub: string) => inner.workspaces.owned().some(([ws, owner]) =>
    sub === owner && inner.stations?.wire?.hubConfigured?.(ws) === true);
  const env: NonNullable<PersonalEnv["stations"]> = {
    usesHub,
    // (as Pion's `personal_background_plan_k`: a station is carried by the way it is reached now, or, not known yet,
    // by its workspace's Hub, never by whether the Hub answers this moment: one blip of it read every station)
    backgroundRead: (sub, only) => Effect.sync(() => {
      const personal = inner.adb.personal();
      if (personal.hasLocalLockWork(sub)) return null;
      const asked = personStations(inner, sub).filter((at) => only === undefined || at.toString() === only);
      // Account bootstrap can precede both workspace metadata and its Hub roster.
      if (asked.length === 0) return [];
      if (!usesHub(sub) && !asked.some((at) => hubCarried(inner, at))) return null;
      const shown = new Set(inner.store.liveTopics().flatMap((topic) =>
        // (a decision shown, `lockLive`: never the `lock` or `vaults` every frame of the app shows)
        topic.topic === "lockLive" && typeof topic.workspace === "string" && inner.store.inUse(topic) ? [topic.workspace] : []));
      const decisions = asked.map((at) => {
        // Keep deferred workspaces behind their existing station-sync lane.
        const later = only === undefined && inner.stations.dialsLaterIn?.(at.workspace) === true;
        return {
          address: at.toString(), later,
          read: later || shouldReadBackgroundPersonalLock({
            carried: hubCarried(inner, at, only === undefined), localLockWork: false, safe: safeMode(inner, at.workspace),
            grant: inner.adb.hasActiveGrant(at.toString()), pairing: pairs.active(inner, at.workspace),
            shown: shown.has(at.workspace),
          }),
        };
      });
      if (decisions.every(({ read }) => read)) return null;
      return decisions.filter(({ later, read }) => !later && read).map(({ address }) => address);
    }),
    afterRead: (sub, only) => {
      for (const [workspace, owner] of inner.workspaces.owned()) {
        if (owner === sub && (only === undefined || ofAddress(only) === workspace)) preRegBox(inner, workspace);
      }
    },
    // (the cloud saying the person keeps no lock, their Hub's stations not read: pre-registered at those of them the
    // Hub carries too, each at most once in `PREREG_RENEW_SECS`, none read first)
    known: (sub) => personStations(inner, sub).length > 0,
    noneSaid: (sub) => {
      for (const [workspace, owner] of inner.workspaces.owned()) {
        if (owner === sub) preRegBox(inner, workspace, true);
      }
    },
    names: (sub) => personStations(inner, sub).map((at) => str(arr(get(view(inner, at.workspace), "stations")).find((s) => s?.id === at.station)?.name) || at.station.slice(0, 8)),
    read: (sub, only, join) => {
      const asked = personStations(inner, sub).filter((at) => only === undefined || at.toString() === only);
      const heard = heardOf(sub);
      const answeredNow = new Set<string>();
      /// Those that refused this device in this read: what each told last is its answer.
      const refusedNow = new Set<string>();
      const m = personShownOf(inner);
      const last = m.last.get(sub) ?? new Map<string, Set<string>>();
      m.last.set(sub, last);
      const shown = m.shown.get(sub) ?? new Set<string>();
      m.shown.set(sub, shown);
      // (what it keeps, for `carry`: the entries of every chain it answered with)
      const kept = (at: StationAddr, answer: unknown, n: number) => Effect.sync(() => {
        // (an answer older than what the station said since tells nothing of what it keeps now)
        if (!said(inner, sub, at.toString(), arr(get(answer, "chains")).map((c) => arr(get(c, "entries")) as Entry[]), n)) return;
        const rawServes = get(answer, "serves");
        if (Array.isArray(rawServes) && typeof inner.workspaces?.of === "function") {
          const dk = part(inner, at.workspace).deviceKeys;
          if (rawServes.includes("device-keys")) dk.add(at.station);
          else dk.delete(at.station);
          part(inner, at.workspace).deviceKeysSaid.add(at.station);
        }
        const has = new Set<string>();
        for (const c of arr(get(answer, "chains"))) for (const e of arr(get(c, "entries"))) {
          try {
            has.add(hashOf(e as Entry));
          } catch {
            // (not an entry: nothing of it is kept)
          }
        }
        last.set(at.toString(), has);
        for (const h of has) shown.add(h);
      });
      const ask = (at: StationAddr) => {
        const noted = Effect.sync(() => {
          answeredNow.add(at.station);
          if (heard.has(at.station)) return;
          const before = answered(sub);
          heard.add(at.station);
          // The last of them to answer (a machine that was asleep, reached again): the one to begin their lock, held
          // back for it alone, is asked again now. Nothing else would ask it until a lock of theirs next moved.
          if (!before && answered(sub)) inner.runner.fork(ownLockFor(inner, at.workspace));
        });
        // (numbered as it begins: what it hears is the station's word as of then, `said`)
        return Effect.tapError(Effect.flatMap(personAsk(inner, sub, at, join === true), ({ answer, n }) => Effect.as(Effect.andThen(noted, kept(at, answer, n)), answer)), (e) => (e.code === "lock_unconfirmed" ? Effect.andThen(Effect.sync(() => void refusedNow.add(at.station)), noted) : Effect.void));
      };
      return Effect.map(answersOf(inner, asked.map(ask), () => OTHERS_MS, asked.map(String)), (answers) => {
        if (only === undefined) {
          let fm = freshAnsweredOf.get(inner);
          if (fm === undefined) freshAnsweredOf.set(inner, (fm = new Map()));
          let allRecent = answeredNow.size > 0;
          // (every station asked that may keep it answered: those of workspaces not linked, not asked, aside)
          let reached = true;
          const unanswered: string[] = [];
          const atSec = now(inner);
          for (const [ws, owner] of inner.workspaces.owned()) {
            if (owner !== sub) continue;
            const linked = workspaceLinked(inner, ws);
            const wsView = view(inner, ws);
            const missing: string[] = [];
            const seenIds = new Set<string>();
            for (const s of arr(get(wsView, "stations"))) {
              if (typeof s?.id === "string" && typeof s.last_seen === "number" && atSec - s.last_seen <= SEEN_SECS && !answeredNow.has(s.id)) {
                allRecent = false;
                if (linked) {
                  reached = false;
                  if (!seenIds.has(s.id)) {
                    seenIds.add(s.id);
                    missing.push(str(s.name) || s.id.slice(0, 8));
                  }
                }
              }
            }
            if (missing.length > 0) {
              const wsName = str(get(wsView, "name")) || ws;
              const shown = missing.length <= UNANSWERED_STATIONS_MAX
                ? missing.join(", ")
                : `${missing.slice(0, UNANSWERED_STATIONS_MAX).join(", ")} +${missing.length - UNANSWERED_STATIONS_MAX}`;
              unanswered.push(`${wsName} (${shown})`);
            }
          }
          fm.set(sub, allRecent);
          let rm = reachedAnsweredOf.get(inner);
          if (rm === undefined) reachedAnsweredOf.set(inner, (rm = new Map()));
          rm.set(sub, reached);
          let um = unansweredOf.get(inner);
          if (um === undefined) unansweredOf.set(inner, (um = new Map()));
          um.set(sub, unanswered);
        }
        const ok = answers.filter((r) => r._tag === "Success");
        const refused = answers.some((r) => r._tag === "Failure" && r.failure.code === "lock_unconfirmed");
        // What the refusals told of it (this device not let in there yet), not the cloud's: alone where all refused, else
        // beside what the others kept, so a chain told only in a refusal is taken now. Each station's own, as it last
        // told: one asked again only as the lock moves on (refused here at once) is not taken to say what another told.
        const toldOf = refusedChains.get(inner)?.get(sub);
        const theirs = [...refusedNow].flatMap((id) => toldOf?.get(id) ?? []);
        const told = refused && theirs.length > 0 ? theirs : undefined;
        if (ok.length === 0) return told ?? null;
        const kept = ok.flatMap((r) => arr(get(r.success, "chains")).map((c) => arr(get(c, "entries")) as Entry[]));
        return told === undefined ? kept : [...kept, ...told];
      });
    },
    answered,
    freshAnswered: (sub) => freshAnsweredOf.get(inner)?.get(sub) === true,
    reachedAnswered: (sub) => reachedAnsweredOf.get(inner)?.get(sub) === true,
    unanswered: (sub) => unansweredOf.get(inner)?.get(sub) ?? [],
    unasked: (sub) => {
      const at = now(inner);
      // (a station also of a workspace linked is asked there)
      const asked = new Set(personStations(inner, sub).map((a) => a.station));
      const out: string[] = [];
      for (const [ws, owner] of inner.workspaces.owned()) {
        if (owner !== sub || workspaceLinked(inner, ws)) continue;
        const recent = arr(get(view(inner, ws), "stations")).some((s) => typeof s?.id === "string" && !asked.has(s.id) && typeof s.last_seen === "number" && at - s.last_seen <= SEEN_SECS);
        if (recent) out.push(str(get(view(inner, ws), "name")) || ws);
      }
      return out;
    },
    words: (sub) => {
      const at = now(inner);
      const required = new Set<string>();
      // (of every workspace of theirs, those this device does not ask now too: one never asked says nothing, and so
      // holds `replaced` back, as one asked that did not answer does)
      for (const [ws, owner] of inner.workspaces.owned()) {
        if (owner !== sub) continue;
        for (const s of arr(get(view(inner, ws), "stations"))) {
          if (typeof s?.id === "string" && typeof s.last_seen === "number" && at - s.last_seen <= SEEN_SECS) required.add(s.id);
        }
      }
      const said = new Map<string, Entry[][]>();
      // (a station of several workspaces may tell each its own: what it keeps is all of what each said last, so one
      // address's word never takes another's out)
      const saidAt = new Map<string, number>();
      const ats = wordsAtOf.get(inner)?.get(sub);
      for (const [address, chains] of wordsOf.get(inner)?.get(sub) ?? []) {
        const id = address.slice(address.lastIndexOf("/") + 1);
        said.set(id, [...(said.get(id) ?? []), ...chains]);
        saidAt.set(id, Math.max(saidAt.get(id) ?? 0, ats?.get(address) ?? 0));
      }
      // (`listed`: the stations on the person's workspaces' lists now, as a read asks them, `personStations`)
      return { required: [...required], said, at: saidAt, listed: personStations(inner, sub).map((a) => a.station) };
    },
    bringBatch: (sub, chain, within) => {
      const asked = personStations(inner, sub);
      const answering = answersOf(
        inner,
        asked.map((at) => Effect.map(bringPerson(inner, sub, at, { chain }), () => at.toString())),
        tookOrRefused,
        asked.map(String),
      );
      const decide = (answers: Result.Result<string, CoreError>[]) => {
        const took = answers.flatMap((r) => (r._tag === "Success" ? [r.success] : []));
        if (took.length > 0) {
          const shown = personShownOf(inner).shown.get(sub) ?? new Set<string>();
          personShownOf(inner).shown.set(sub, shown);
          for (const e of chain) shown.add(hashOf(e));
        }
        const refusedRes = refusalOf(answers);
        const refused = refusedRes !== undefined && refusedRes._tag === "Failure" ? personRefusal(refusedRes.failure) : null;
        return Effect.succeed({ took, asked: asked.length, refused });
      };
      if (within === undefined) return Effect.flatMap(answering, decide);
      return Effect.flatMap(within.first(answering), (r) => ("now" in r ? decide(r.now) : Effect.flatMap(r.later, decide)));
    },
    bring: (sub, chain, within, stated) => {
      if (stated !== undefined) return bringStated(inner, sub, chain, within, stated);
      const asked = personStations(inner, sub);
      // (done once one took it: the others are brought it all the same, and keep each other level)
      const answering = answersOf(inner, asked.map((at) => bringPerson(inner, sub, at, { chain })), tookOrRefused, asked.map(String));
      const decide = (answers: Result.Result<unknown, CoreError>[]): Effect.Effect<number | null, CoreError> => {
        const took = answers.filter((r) => r._tag === "Success").length;
        if (took > 0) {
          const shown = personShownOf(inner).shown.get(sub) ?? new Set<string>();
          personShownOf(inner).shown.set(sub, shown);
          for (const e of chain) shown.add(hashOf(e));
          return Effect.succeed(took);
        }
        // Refused where it was heard (another device's entry got there first): said so, as the cloud's refusal was.
        // Else none took it (0), or none could be asked (null: they are none, a person's lock no station keeps).
        const refused = refusalOf(answers);
        return refused !== undefined && refused._tag === "Failure" ? Effect.fail(personRefusal(refused.failure)) : Effect.succeed(asked.length === 0 ? null : 0);
      };
      if (within === undefined) return Effect.flatMap(answering, decide);
      // A call a person waits on: as the stations stand at its wait's end, else the way to hear them still, the cloud
      // asked meanwhile (personal-lock.ts `#append`, see ASKED_MS).
      return Effect.flatMap(within.first(answering), (r): Effect.Effect<number | null | { later: Effect.Effect<number | null, CoreError> }, CoreError> =>
        "now" in r ? decide(r.now) : Effect.succeed({ later: Effect.flatMap(r.later, decide) }));
    },
    kept: (ws, bodies) => keepMineDurable(inner, ws, bodies),
    unkeep: (ws, hashes) => dropMine(inner, ws, hashes),
    // (the model's `resign` with `reuse`: the same body where its `prev` is a statement of its tag before it on `after`;
    // else what it said, its cancels as signed, with `prev` as `make` names it now and a salt anew)
    restated: (e, after) => {
      const of = bodyOfEntry(inner, e);
      if (of === null || after.length === 0) return null;
      const prev = get(of.body, "prev");
      const t = wsTag(of.ws, entryHash(after[0]!));
      if (prev === null || after.some((x) => x.kind === "ws" && get(x.body, "t") === t && get(x.body, "h") === prev)) return of;
      const { prev: _p, salt: _s, ...said } = of.body as Record<string, unknown>;
      const fresh = { ...said, prev: prevOf(of.ws, after, byHash(bodiesHeld(inner, of.ws))), salt: saltHex(inner) };
      keepMine(inner, of.ws, [fresh]);
      return { ws: of.ws, body: fresh };
    },
    bodyOf: (e) => bodyOfEntry(inner, e),
    wsNames: (ws) => {
      const names = arr(get(view(inner, ws), "stations"));
      return bodyStations(inner, ws, []).map((id) => str(names.find((s) => s?.id === id)?.name) || id.slice(0, 8));
    },
    // Carry the verified pinned chain to any station read last that lacks entries of it (Cloud-coordinated entries
    // committed while a station was offline/asleep are carried as soon as that station is next read). When `at` is
    // named by its workspace's lock list (`bodyStations`), also attach any matching `ws` statement bodies held locally
    // for that workspace (never another workspace's). Once per station and head this run, forked, never on a timer.
    carry: (sub, chain) => {
      if (chain.length === 0) return;
      const m = personShownOf(inner);
      const last = m.last.get(sub);
      if (last === undefined) return;
      const genesis = entryHash(chain[0]!);
      const head = hashOf(chain[chain.length - 1]!);
      const chainHashes = new Set(chain.map(hashOf));
      for (const at of personStations(inner, sub)) {
        const has = last.get(at.toString());
        if (has === undefined || chain.every((e) => has.has(hashOf(e)))) continue;
        const canFork = part(inner, at.workspace).forks.has(at.station);
        const linearAhead = has.size > 0 && has.has(genesis) && [...has].every((h) => chainHashes.has(h));
        if (!canFork && !linearAhead) continue;
        const what = `${sub}/${at.toString()}/${head}`;
        if (m.carried.has(what)) continue;
        m.carried.add(what);
        let bodies: unknown[] = [];
        if (bodyStations(inner, at.workspace, []).includes(at.station)) {
          const tag = wsTag(at.workspace, genesis);
          const wanted = new Set<string>();
          for (const e of chain) {
            if (e.kind === "ws" && !has.has(hashOf(e)) && get(e.body, "t") === tag && typeof get(e.body, "h") === "string") {
              wanted.add(get(e.body, "h") as string);
            }
          }
          if (wanted.size > 0) {
            bodies = bodiesHeld(inner, at.workspace).filter((b) => wanted.has(bodyHash(b) ?? ""));
          }
        }
        const payload = { chain, ...(canFork ? { keep: true } : {}), ...(bodies.length > 0 ? { bodies } : {}) };
        inner.runner.fork(
          Effect.ignore(
            Effect.tapError(inner.stations.requests.call(at, "POST", "/lock/person", payload, { quiet: true }), () => Effect.sync(() => m.carried.delete(what))),
            { log: "Unhandled", message: "personal lock carried to a station" },
          ),
        );
      }
    },
  };
  // A read of them all as the account is known (`join`, the app starting): behind the first screen (`answered`), and, of
  // a workspace whose stations wait to be dialed behind the one in view, once they are: asked as before, every station
  // that may keep the lock (`heardNone` goes by them all), only not dialing them itself first. Meanwhile the stations
  // not waiting are each read at once (a read of one station: what it keeps taken now, `heardNone` left to the read of
  // them all, which then takes their answers, `personAsk` `join`), so the lock in view is not held behind the others'
  // dial (up to `OTHER_WORKSPACE_MOST_MS`).
  const readNow = env.read;
  env.read = (sub, only, join) => {
    if (join !== true || only !== undefined) return readNow(sub, only, join);
    const waits = inner.workspaces.owned().filter(([ws, owner]) => owner === sub && inner.stations?.dialsLaterIn?.(ws) === true).map(([ws]) => ws);
    const answered = inner.store?.answered?.() ?? Effect.void;
    if (waits.length === 0) return Effect.andThen(answered, Effect.suspend(() => readNow(sub, only, join)));
    const readEach = Effect.sync(() => {
      const personal = inner.adb?.personal?.();
      if (personal === undefined) return;
      for (const at of personStations(inner, sub)) {
        if (waits.includes(at.workspace)) continue;
        inner.runner.fork(Effect.ignore(personal.refresh(sub, at.toString(), undefined, true), { log: "Unhandled", message: "personal lock of a station in view read" }));
      }
    });
    return Effect.andThen(
      Effect.andThen(Effect.andThen(answered, readEach), Effect.forEach(waits, (ws) => inner.stations.dialed(ws), { discard: true })),
      Effect.suspend(() => readNow(sub, only, join)),
    );
  };
  return env;
}

/// What a control plane that keeps no lock shows.
const NONE = { available: false, locked: false, notice: false, role: "member", manages: false, owner: false, canSign: false, signs: false, signers: 0, members: [], stations: [], protected: 0, renew: [], attention: 0 };
const NO_PROMPTS = { waiting: [], prompt: null };
const NO_DRAFT = { available: false, loading: false, canSign: false, owner: false, ready: false, members: [], devices: [], stations: [] };

/// Shown: the lock read again now, what is held showing meanwhile; then what its stations keep (`readStations`), the
/// devices that came to them (`readSeen`) and, behind a Hub, the person's own lock.
function readShown(inner: Inner, ws: string): void {
  inner.scheduler.enqueue("cloud", `lock/${ws}`, Priority.shown, Effect.tap(read(inner, ws), () => Effect.sync(() => {
    const sub = inner.workspaces.owner(ws);
    if (sub !== null && inner.stations.wire.hubConfigured?.(ws)) inner.runner.fork(Effect.ignore(inner.adb.personal().refresh(sub)));
    inner.runner.fork(readStations(inner, ws));
    // (and the devices that came to them, each one's last use shown there: `readSeen`)
    inner.runner.fork(readSeen(inner, ws));
  })));
}

/// Whether the `lock` topic subscribed reads nothing of `ws`: a workspace behind a Hub where nothing says there is a
/// lock (none held and the cloud's view saying none or not come yet, or the one held turned off and nothing saying it
/// moved on: `offSettled`). Every frame of the app shows it, so a read there dialed every station of the workspace as
/// the app started (`lock` behind a Hub is read only for a hint at odds with what is held, or a decision: `lockLive`,
/// views/AGENTS.md). A cloud's view saying a lock comes as `readSaid`; one turned on reaches no Hub (`hubConfigured`).
export function lockQuiet(inner: Inner, ws: string): boolean {
  if (inner.stations?.wire?.hubConfigured?.(ws) !== true) return false;
  if (held(inner, ws)?.head) return offSettled(inner, ws);
  const says = cloudSays(view(inner, ws));
  return says === undefined || says === "";
}

/// The topics.
function owner(inner: Inner): Owner {
  return {
    owns: (t: Topic) => t.topic === "lock" || t.topic === "lockLive" || t.topic === "lockDraft" || t.topic === "lockPrompts",
    start: (t: Topic) => {
      if (inner.provider.kind !== "stillfail") return;
      const ws = t.workspace as string;
      // The device's identity can be read without bringing up a transport.
      inner.runner.fork(
        Effect.ignore(
          Effect.map(inner.deviceId(), (deviceId) => {
            bases.set(inner, deviceId);
            if (t.topic !== "lockPrompts") part(inner, ws).base = deviceId;
            lockSeen(inner).touch("self");
          }),
          { log: "Unhandled", message: "device identity read" },
        ),
      );
      // The prompts are of what each workspace's lock holds, read as their workspaces change.
      if (t.topic === "lockPrompts") return;
      if (t.topic === "lockDraft") inner.scheduler.enqueue("cloud", `lock/${ws}/draft`, Priority.shown, draft(inner, ws));
      // A page deciding of the lock shown (设置 › 安全, the vault, waiting to be let in): read of its stations always.
      else if (t.topic === "lockLive") readShown(inner, ws);
      // The lock as every frame of the app shows it (its bars, the settings' list): of a workspace behind a Hub with
      // nothing to say there is a lock, nothing is read, not a station dialed (`lockQuiet`).
      else if (!lockQuiet(inner, ws)) readShown(inner, ws);
    },
    compute: (t: Topic) => {
      // (`lockLive` says only that it is shown)
      if (t.topic === "lockLive") return { ok: true };
      const ws = typeof t.workspace === "string" ? t.workspace : "";
      const seen = lockSeen(inner);
      seen.read("self");
      if (t.topic === "lockPrompts") seen.read("prompts");
      else seen.read(`lock ${ws}`);
      if (t.topic === "lockDraft") seen.read(`draft ${ws}`);
      if (inner.provider.kind !== "stillfail") return { ok: t.topic === "lock" ? NONE : t.topic === "lockPrompts" ? NO_PROMPTS : NO_DRAFT };
      return { ok: t.topic === "lock" ? lockView(inner, ws) : t.topic === "lockPrompts" ? promptsView(inner) : draftView(inner, ws) };
    },
  };
}

/// The person asked by the system before what they should mean (host.ts `secureAsk`): fails with the host's code
/// (`user_cancelled`, …) as the call's (else `code`); a phone with no screen lock has nothing to ask with, and goes on.
export function askPerson(inner: Inner, reason: string, code = "lock_refused"): Effect.Effect<void, CoreError> {
  const ask = inner.host.secureAsk;
  if (!ask) return Effect.void;
  return Effect.catch(ask.call(inner.host, reason), (e) =>
    e.message === "no_device_lock" ? Effect.void : Effect.fail(CoreError.refused(e, code)));
}

/// Alphabet for deterministic 6-character device verification codes (32 chars, omitting 0/O/1/I).
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/// Deterministic 6-character device verification code (`XXX-XXX`) derived from the device's cryptographic id
/// (`stillfail-device-code/v1:<deviceId>`), identical on both requesting and approving devices without wire changes.
export function deviceVerifyCode(deviceId: string): string {
  if (!deviceId) return "";
  const d = sha256(utf8(`stillfail-device-code/v1:${deviceId}`));
  const bits = ((d[0]! << 24) | (d[1]! << 16) | (d[2]! << 8) | d[3]!) >>> 0;
  let out = "";
  for (let i = 0; i < 6; i++) {
    if (i === 3) out += "-";
    out += CODE_ALPHABET[(bits >>> (27 - i * 5)) & 31]!;
  }
  return out;
}

/// A device's name as people know it, in a line of its own: which machine it is, then which app (左子健的 MacBook Air ·
/// still.fail 桌面版); a name of its own as it is; else what kind of client it is (an older client's, said so).
export function deviceText(d: { kind: string; label: string; older?: boolean }): string {
  const { app } = prefs.deviceParts(d.label);
  return app === null ? machineText(d) : `${machineText(d)} · ${app}`;
}

/// Which machine a device is, where its app is said beside it (a member's devices, grouped by app): the machine its
/// name says, else its name, else what kind of client it is.
function machineText(d: { kind: string; label: string; older?: boolean }): string {
  const { app, machine } = prefs.deviceParts(d.label);
  if (app !== null) return machine || t("web-pages.security.unnamed");
  if (d.older) return d.label || t("web-pages.security.olderClient");
  return d.label || (d.kind === "web" ? t("web-pages.security.webDevice") : t("web-pages.security.appDevice"));
}

/// When a device was last used, `secs` ago, as near as its credentials tell (a day).
function usedText(secs: number): string {
  const days = Math.floor(secs / 86400);
  return days <= 0 ? t("web-pages.security.usedLately") : t("web-pages.security.usedDaysAgo", { n: days });
}

/// A line's first letter capital (a line of the device's said parts, any may lead it: "This device · trusted").
const upperFirst = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/// A member's role as the security pages name it.
export function roleText(role: string): string {
  const key = ({ owner: "web-pages.roles.owner", admin: "web-pages.roles.admin", member: "web-pages.roles.member", viewer: "web-pages.security.viewer" } as Record<string, string>)[role];
  return key ? t(key) : role;
}

/// A lock's state naming nobody: what is shown while its stations wait for its settings.
const NOBODY = fold([]);

/// The `lock` topic.
export function lockView(inner: Inner, ws: string): J {
  const p = part(inner, ws);
  // This device's base key: known in another workspace already, the same here.
  const base = p.base ?? bases.get(inner) ?? null;
  const h = held(inner, ws);
  const v = view(inner, ws);
  const force = inForceOf(inner, ws, h?.entries ?? []);
  let f = force.f;
  // A station's `left` refusal says safe mode is on there and does not name this device: even if this device still
  // holds a cached `off` state from before safe mode was turned back on (`reopened`), let it enter the waiting and
  // approval flow rather than stay stuck showing "off" with no way to ask for approval.
  const leftOut = movedHere(inner, ws) && leftIn(inner, ws) !== null;
  const reopened = force.said === "off" && leftOut;
  const locked = h?.head != null && (!f.disabled || reopened);
  // Moved, and its settings not here yet (`waiting`): on, nobody and nothing listed, nothing asked of this device (no
  // pairing: it is not known to be left out). The nearest the topic has to "not read yet": no words of its own.
  // Told by a station that it is left out of the state in force there (`leftIn`): as before a move where it is not
  // confirmed, able to ask, the devices it was told to ask dialled.
  // So too where a station said it waits for the settings (`waitingAt`): it tells no lock head, so the chain held may
  // not show the move (#9067).
  const waits = (force.said === "waiting" || p.waitingAt.size > 0) && !leftOut;
  // (and then the chain held names nobody as in force: its state is the stations' to say)
  if (waits && force.said !== "waiting") f = NOBODY;
  const sub = inner.workspaces.owner(ws);
  const at = now(inner);
  // (the first moment after `at` that what is made here reads otherwise by the clock alone: `shownUntil`)
  let until = Infinity;
  const upto = (x: number) => {
    if (Number.isFinite(x) && x > at && x < until) until = x;
  };
  // A count of whole days `x - at` (ceil), or `at - x` (floor), changes at its next step.
  const dayStep = (x: number, ceil: boolean) => upto(ceil ? x - 86400 * (Math.ceil((x - at) / 86400) - 1) : x + 86400 * (Math.floor((at - x) / 86400) + 1));
  for (const d of f.devices.values()) {
    if (typeof d?.exp !== "number") continue;
    upto(d.exp);
    upto(d.exp - RENEW_SECS);
    dayStep(d.exp, true);
  }
  for (const t of f.added.values()) upto(t + RECENT_SECS);
  const signer = signers.get(inner) ?? null;
  const people = new Map<string, J>(arr(get(v, "members")).map((m) => [m.sub, m]));
  // Its person bound a lock of their own here, and this app is not on it as far as it knows (`own`): what it asks to
  // join is that lock (`run`'s pair). Known to be off it (`off`: their lock read, this device not on it; not merely not
  // read yet, as an app just started is), it waits here whatever this lock names: the stations let it in on that alone.
  const own = base !== null && locked && !waits && offOwnLock(inner, ws);
  // (or that lock begun anew on another device since this one pinned it, `replaced`: not on it either)
  const standing = sub === null ? "none" : inner.adb.personal().standing(sub);
  const off = own && (standing === "outside" || standing === "replaced");
  // Made its person's only trusted device here (`lock.restartOwn`) while the workspace binds the lock of before
  // (`reboundIn`): the stations let it in by that lock alone, so an entry of its own in this one confirms nothing.
  const reboundHere = locked && !waits && reboundIn(inner, ws);
  // (this device's own standing as the chain held says it where it moved nowhere, as before its bound members' logs were
  // read with it: whether its person's own lock lets it in is `own`, `reboundHere` and `onBoundPerson`'s to say)
  const ownOf = force.said === "chain" && force.checked !== undefined ? fold(h?.entries ?? []) : f;
  const ownDev = base ? allFoldedDevices(ownOf).find((d) => d.id === base && (sub === null || d.sub === sub) && live(d, at) !== undefined) : undefined;
  const mine = off || reboundHere || reopened ? undefined : base ? (ownDev ?? (onBoundPerson(inner, ws) ? { id: base, sub: inner.workspaces.owner(ws), kind: "app" } : undefined)) : undefined;
  const role = str(get(v, "role")) ?? "member";
  const manages = role === "owner" || role === "admin";
  const signs = mine !== undefined && typeof mine.sign_key === "string" && mine.sign_key === signer;
  // What each device last told the cloud of itself (the latest of its endpoints'): by its base key, or an older
  // client's by the endpoints it used.
  const seen = h?.seen ?? null;
  const told = (d: J): J | undefined => {
    let latest: J | undefined;
    for (const r of seen ?? []) {
      if (r.base !== d.id && !(Array.isArray(d.endpoints) && d.endpoints.includes(r.device))) continue;
      if (latest === undefined || (r.last_seen ?? 0) > (latest.last_seen ?? 0)) latest = r;
    }
    return latest;
  };
  const device = (d: J) => {
    const kind = d.kind === "web" ? "web" : "app";
    const older = Array.isArray(d.endpoints);
    const trusted = typeof d.sign_key === "string";
    const mine = d.id === base;
    const left = typeof d.exp === "number" ? daysLeft(d.exp - at) : null;
    // A device of the viewer's own added lately, shown on their other devices.
    const recent = d.sub === sub && d.id !== base && at - (f.added.get(d.id) ?? 0) < RECENT_SECS;
    // Which one it is, as people tell their devices apart: what it calls itself now (the machine, in its language
    // now; else as when it was approved), and when it was last used: it asks the cloud for a credential at most once a
    // day, on its way to a station; one the cloud would say of and has not in 31 days, not since.
    const said = told(d);
    const lastSeen = typeof said?.last_seen === "number" ? said.last_seen : null;
    if (lastSeen !== null) dayStep(lastSeen, false);
    const label = str(said?.label) || d.label || "";
    const used = mine ? t("web-pages.security.thisDevice")
      : lastSeen !== null ? usedText(at - lastSeen)
      : seen !== null && (manages || d.sub === sub) ? t("web-pages.security.unused")
      : null;
    const renewSoon = typeof d.exp === "number" && d.exp - at < RENEW_SECS;
    const { group, app } = prefs.deviceParts(label);
    const leftText = left !== null ? t("web-pages.security.daysLeft", { n: left }) : null;
    return {
      id: d.id, kind, label, signs: trusted, older, mine, daysLeft: left,
      renewSoon,
      recent, lastSeen, usedText: used,
      // taken out by this device, where it signs: the viewer's own others. Someone else's is theirs alone to take out
      // (owners and admins take the member out; the user, 2026-11-10: a person's devices are their own lock's, which
      // no one else changes, and 移除 beside another's did nothing where they had bound it)
      removable: signs && !mine && d.sub === sub,
      // which machine (its group says the app), and both in a line (asked about it)
      nameText: machineText({ kind, label, older }),
      fullText: deviceText({ kind, label, older }),
      // the rest in a line: this device or when it was last used, whether it signs, the days a web page has left, new
      // (whether it is a web page or an app its mark says, and its name)
      metaText: upperFirst([
        used,
        trusted ? t("web-pages.security.signs") : null,
        left !== null ? t("web-pages.security.daysLeft", { n: left }) : null,
        recent ? t("web-pages.security.recent") : null,
      ].filter((x) => x !== null).join(" · ")),
      // (an app's machine, a phone or a computer, as the approvers' rows say it; its brand's app; under its name in a
      // line: its app, when it was last used (this device its row marks), whether it signs, the days a web page has
      // left where not soon to run out, said apart then, in amber)
      ...(kind === "app" ? { machine: /^(android|ios) /.test(group ?? "") || /^(android|ios) /i.test(label) ? "phone" : "computer" } : {}),
      ...(app !== null ? { appText: app } : {}),
      // (its app's brand as it is written, still.fail; else the line's first letter capital)
      noteText: ((rest: string) => (app === null ? upperFirst(rest) : rest === "" ? app : `${app} · ${rest}`))([
        mine ? null : used,
        trusted ? t("web-pages.security.signs") : null,
        leftText !== null && !renewSoon ? leftText : null,
      ].filter((x) => x !== null).join(" · ")),
      ...(leftText !== null ? { leftText } : {}),
    };
  };
  // A member's devices counted in words: those that sign, the web pages, the rest (apps not trusted); none, said so.
  const devicesText = (devices: J[]) => {
    const trusted = devices.filter((d) => d.signs).length;
    const web = devices.filter((d) => !d.signs && d.kind === "web").length;
    const rest = devices.length - trusted - web;
    const parts = [
      trusted > 0 ? t("web-pages.security.memberTrustedDevices", { n: trusted }) : null,
      rest > 0 ? t("web-pages.security.memberDevices", { n: rest }) : null,
      web > 0 ? t("web-pages.security.memberWebDevices", { n: web }) : null,
    ].filter((x) => x !== null);
    return parts.length > 0 ? parts.join(" · ") : t("web-pages.security.memberNoDevices");
  };
  // this device first, then the most lately used
  const byUse = (a: J, b: J) => Number(b.mine) - Number(a.mine) || (b.lastSeen ?? -1) - (a.lastSeen ?? -1);
  // A member's devices by the app each is (still.fail 桌面版, still.fail 网页版, those whose name says none together),
  // the group with this device first, then the one used most lately; in each the same.
  const byApp = (devices: J[]) => {
    const groups = new Map<string, { appText: string; devices: J[] }>();
    for (const d of devices.sort(byUse)) {
      const { group, app } = prefs.deviceParts(d.label);
      const key = group ?? "";
      const g = groups.get(key) ?? { appText: app ?? t("web-pages.security.otherApps"), devices: [] };
      g.devices.push(d);
      groups.set(key, g);
    }
    return [...groups.values()];
  };
  const movedNow = locked && movedHere(inner, ws);
  const stations = arr(get(v, "stations")).map((s) => {
    const isProtected = f.stations.has(s.id) && keeps(inner, ws, s.id);
    const tooOld = locked && !isProtected && isStationTooOldForLock(inner, ws, s.id, movedNow, s.version ?? null);
    return {
      id: s.id, name: s.name, version: s.version ?? null, online: s.online !== false, protected: isProtected,
      ...(tooOld ? { tooOld: true } : {}),
      ...(str(s.emoji) ? { emoji: s.emoji } : {}), ...(str(s.icon) ? { icon: s.icon } : {}),
    };
  });
  // (those added who have not signed in yet are the workspace page's, `added`: no one here to show devices of)
  const members = [...f.members].filter(([s]) => !isPending(s)).map(([s, m]) => {
    const theirs = allFoldedDevices(f).filter((d) => d.sub === s).map(device);
    const picture = str(get(people.get(s), "picture"));
    return {
      sub: s, email: m.email, name: str(get(people.get(s), "name")) ?? "", role: m.role, you: s === sub,
      nameText: str(get(people.get(s), "name")) || m.email, roleText: roleText(m.role),
      devicesText: devicesText(theirs),
      ...(picture ? { picture } : {}),
      groups: byApp(theirs),
    };
  });
  const renew = members.flatMap((m) => (m.you ? m.groups.flatMap((g) => g.devices).filter((d) => d.renewSoon) : []));
  const dismissed = get(get(inner.data.shared({ topic: "prefs" }), "lockNotice"), ws) === true;
  // Let in here by its person's own lock (`onBoundPerson`): no approval in this one makes it sign (views/pair.ts
  // `waitingIn` asks it in no workspace of the kind), so it is offered none. Where that lock does not say the signer
  // it keeps (personal-lock.ts `signerUnsaid`: one from before signers were said there), a moved workspace's state
  // does not name it by it: it says so on that lock itself, by a press (`lock.confirmSigner`, the person asked once).
  const boundOwn = locked && !signs && onBoundPerson(inner, ws);
  const confirmSigner = locked && !waits && boundOwn && !signs && sub !== null && inner.adb.personal().signerUnsaid(sub);
  // An app in the lock that does not sign with its key (let in before it kept one, as the devices there when the lock
  // was turned on were; or its key since lost): it may be made one that signs, approved face to face as a new one is
  // (`unsigned`), but where its person's own lock lets it in.
  const lacks = locked && mine !== undefined && mine.kind === "app" && inner.host.appKeys === true && signers.has(inner) && !signs;
  const unsigned = lacks && !boundOwn;
  if (lacks && typeof mine.sign_key === "string") recover(inner, mine.sign_key);
  // Its person taken out of a moved workspace (`outText`): by whom and whom to ask, what it waits for; not to install an
  // app first, which lets nobody back in.
  const out = outText(inner, ws);
  // A web page left out whose person has no app in the list: nobody could approve it (`needsAppIn`), so it asks nobody.
  const needsApp = out === null && needsAppIn(inner, ws);
  // Made its person's only trusted device here (`lock.restartOwn`) while the workspace binds the lock of before: who is
  // to take them out and add them again; nothing to ask meanwhile (`reboundIn`).
  const rebound = reboundHere && !needsApp;
  // Its person's own lock begun anew elsewhere (`replaced`): said so, and the press that says it was them
  // (`lock.forgetOwn`), before it asks anything.
  // Trusted here by the workspace's lock (it signs), while its person's own lock, begun or begun anew on another device
  // since, does not name it (`confirmedOffOwn`): it stays confirmed and signing here, and is offered what joins it to
  // that lock, which what is signed for its person alone needs (a rig's mode, grants: rigs.ts `#person`). Without it
  // the page said 受信任 and offered nothing, and 改为只执行任务 sent it there to ask (FB-45).
  const confirmedOffOwn = locked && !waits && !needsApp && !rebound && base !== null && inner.host.appKeys === true && sub !== null
    && mine !== undefined && !unsigned && !confirmSigner && (standing === "outside" || standing === "replaced");
  const replaced = (own || (locked && !waits && !needsApp && !rebound && base !== null && inner.host.appKeys === true && sub !== null && mine !== undefined && !confirmSigner))
    && standing === "replaced";
  const replacedGenesis = replacedWorkspaceLock(inner, ws);
  const adoptingRoot = pairs.adoptingRoot(inner, ws);
  const pair = adoptingRoot
    ? pairs.mine(inner, ws)
    : locked && !waits && !needsApp && !rebound && !replaced && (mine === undefined || unsigned || confirmedOffOwn)
      ? pairs.mine(inner, (own || confirmedOffOwn) && sub !== null ? personOf(sub) : ws)
      : null;
  // (a try that verifies a replaced root says which root: a page shows its code's steps as that verification only
  // where this names the root it offers, so a try to be approved, begun before the root was replaced, is never taken
  // for it; `LockPair.adoptRoot`)
  if (adoptingRoot && pair !== null) pair.adoptRoot = pairs.adoptingGenesis(inner, ws);
  // None of its person's devices on their own lock answered (or there are none to dial): it may begin their lock anew,
  // this device their only trusted one (`lock.restartOwn`).
  const canRestart = !adoptingRoot && (own || confirmedOffOwn) && standing === "outside" && pair !== null && (pair.state === "none" || pair.state === "failed");
  // Safe mode off, an app its person's own lock (begun on another device, or begun anew elsewhere since) does not name
  // (`ownStep`): 安全 offers what joins it there, as 密钥 does, the pairing itself the `adbShare` topic's, read by the page
  // only then. What is signed for its person alone (a rig's command, grants: rigs.ts `#person`) sends them there, and
  // the page offered nothing (FB-99).
  const ownStep = !locked && inner.host.appKeys === true && sub !== null && (standing === "outside" || standing === "replaced");
  // The devices its try dials here, as people know them (which machine, a phone or a computer), the most lately used
  // first, those showing a code before them: the person opens still.fail on one of those (2026-11-05: "到底是哪个设备会
  // 弹出来呀？", a web page of theirs, or an app not approved, shows nothing). Each a row of the page's list, its name
  // alone (the user, #4213: joined into a sentence, a narrow page broke a name in two; with its app and when it was
  // used under each, 字还是很多).
  if (pair !== null && Array.isArray(pair.approvers)) {
    pair.approvers = pair.approvers
      .map((a: J) => {
        // (one on its person's own lock alone, which the state here does not name, as that lock says it: a moved
        // workspace's state is given no device not let in, and a device lost stays on their lock)
        const on = sub === null ? undefined : pairs.dialled(inner, sub).find((x) => x.id === a.id);
        const d = allFoldedDevices(f).find((x) => x.id === a.id && (x.sub === sub || f.members.get(x.sub)?.role === "owner" || f.members.get(x.sub)?.role === "admin"))
          ?? f.devices.get(a.id)
          ?? (on === undefined ? undefined : { id: a.id, sub, kind: "app", label: on.label });
        const v = d === undefined ? null : device(d);
        const { group } = prefs.deviceParts(v?.label ?? "");
        const ownerPerson = d !== undefined && d.sub !== sub ? people.get(d.sub) : undefined;
        const ownerLock = d !== undefined && d.sub !== sub ? f.members.get(d.sub) : undefined;
        const ownerText = d !== undefined && d.sub !== sub
          ? (str(get(ownerPerson, "name")) || ownerLock?.email || str(get(ownerPerson, "email")) || null)
          : null;
        return {
          id: a.id, showing: a.showing === true,
          kind: group !== null && /^(android|ios) /.test(group) ? "phone" : "computer",
          nameText: v?.nameText ?? t("web-pages.security.appDevice"),
          ...(v?.appText ? { appText: v.appText } : {}),
          ...(ownerText ? { ownerText } : {}),
          lastSeen: v?.lastSeen ?? null,
        };
      })
      .sort((a: J, b: J) => Number(b.showing) - Number(a.showing) || (b.lastSeen ?? -1) - (a.lastSeen ?? -1));
    // (of those, ones the state here does not name, the stations alone naming them as the try began: said so, as the
    // code step says it, views/pair.ts `Trying`'s `unverified`)
    if (sub !== null && pairs.unverified(inner, sub) && pair.approvers.some((a: J) => !f.devices.has(a.id))) pair.approversUnverifiedText = t("core-misc.personal.elsewhereUnverified");
  }
  const upgrade = upgradeOf(inner, ws);
  // (what the state in force, the handover's plan and the chain's check stand for; when chains are handed over by
  // themselves here and by whom: src/lock-handover.ts `mayHandOver`)
  if (p.force !== null && p.force.entries === h?.entries) upto(p.force.until);
  if (p.plan !== null && p.plan.entries === h?.entries) upto(p.plan.until);
  const checked = h ? chainChecks.get(h.entries) : undefined;
  if (checked !== undefined) upto(checked.until);
  // (nothing of it where chains are never handed over by themselves: HAND_OVER_FROM null, on a host that says no
  // `handOverAuto`)
  if (HAND_OVER_FROM !== null) upto(HAND_OVER_FROM);
  if ((HAND_OVER_FROM !== null || handsOver(inner)) && h?.entries[0] !== undefined) upto(Math.max(HAND_OVER_FROM ?? 0, h.entries[0].at) + HAND_OVER_FIRST_SECS);
  p.shownUntil = until;
  const root = movedHere(inner, ws) && role === "owner" && force.said !== "waiting" ? rootOf(inner, ws) : null;
  const rootText = root !== null && root.sub !== sub ? t("core-misc.lock.rootOnlyPage", { name: root.name }) : null;
  const onAgain = root !== null && root.sub === sub && force.said === "off" && !reopened;
  // (moved nowhere: the chain's settings, as its genesis and an owner's `settings` since left them, `chainSettings`)
  const activeOrigins = force.said === "on"
    ? force.settings?.origins
    : force.said === "chain" && locked && h?.head
      ? chainSettings(h.entries)?.origins
      : undefined;
  const legacyOrigin = locked && signs && ((root !== null && root.sub === sub && force.said === "on") || (force.said === "chain" && role === "owner"))
    ? legacyLockOrigin(activeOrigins)
    : null;
  const youDevices = locked ? members.flatMap((m) => (m.you ? m.groups.flatMap((g) => g.devices) : [])) : [];
  let hasMonoidDev = false;
  let hasStillFailDev = false;
  for (const d of youDevices) {
    const b = prefs.deviceBrand(str(d.label) ?? "") ?? (d.mine ? (brand.current().name === "monoid" ? "monoid" : "still.fail") : null);
    if (b === "monoid") hasMonoidDev = true;
    else if (b === "still.fail") hasStillFailDev = true;
  }
  const mixedBrands = locked && youDevices.length >= 2 && hasMonoidDev && hasStillFailDev;
  let monoidHint: "mixed" | "workspace" | null = null;
  if (brand.current().name !== "monoid") {
    let personalMonoid = hasMonoidDev;
    if (!personalMonoid && sub !== null) {
      const personal = inner.adb.personal();
      const ownChain = typeof personal?.chain === "function" ? personal.chain(sub) : null;
      if (ownChain !== null) {
        for (const d of ownChain.devices.values()) {
          const said = told(d);
          if (prefs.deviceBrand(str(said?.label) || d.label || "") === "monoid") {
            personalMonoid = true;
            break;
          }
        }
      }
    }
    if (personalMonoid) {
      monoidHint = "mixed";
    } else if (monoidLockOrigin(activeOrigins)) {
      monoidHint = "workspace";
    } else {
      for (const s of arr(get(v, "stations"))) {
        if (typeof s?.id !== "string") continue;
        const origin = str(inner.data.overviewOrigin(`${ws}/${s.id}`))?.replace(/\/+$/, "") ?? null;
        if (origin !== null && PUBLIC_ORIGINS[origin] === MONOID_ORIGIN) {
          monoidHint = "workspace";
          break;
        }
      }
    }
  }
  return {
    available: true,
    locked,
    // The one-line notice on the settings pages: the owner's, while it is off, until closed.
    notice: role === "owner" && !locked && !dismissed,
    role,
    manages,
    owner: role === "owner",
    // Whether this device signs (an app whose key the lock names), whether it could (an app).
    canSign: inner.host.appKeys === true,
    signs,
    me: {
      device: base, code: base ? shortCode(base) : null, kind: inner.host.appKeys ? "app" : "web",
      confirmed: mine !== undefined, daysLeft: typeof mine?.exp === "number" ? daysLeft(mine.exp - at) : null,
      // Not in the lock: it waits to be confirmed, and asks by hand.
      waiting: locked && !waits && !needsApp && base !== null && mine === undefined,
      ...(unsigned ? { unsigned: true } : {}),
      // (its person's own lock is what it joins: the pair below is that one's)
      ...(!needsApp && !rebound && !replaced && ((own && (mine === undefined || unsigned)) || confirmedOffOwn) ? { ownLock: true } : {}),
      ...(ownStep ? { ownStep: true } : {}),
      // Its try to be approved face to face (views/pair.ts), once it began.
      pair,
      // Its person taken out of a moved workspace: by whom and when, and whom to ask (`outText`).
      ...(out !== null ? { outText: out } : {}),
      // A web page left out that nobody could approve: to install an app first (`needsAppIn`).
      ...(needsApp ? { needsAppText: t("core-misc.lock.needsApp") } : {}),
      // Its person's only trusted device now, the workspace binding the lock of before: whom to ask (`reboundIn`).
      ...(rebound ? { reboundText: t(role === "owner" ? "core-misc.lock.reboundOwner" : "core-misc.lock.reboundMember") } : {}),
      // Its person's own lock begun anew elsewhere: what that means, and the press that says it was them.
      ...(replaced ? { replacedTitleText: t("android-misc.personal.replaced"), replacedNoteText: t("android-misc.personal.replaced.note"), forgetText: t("android-misc.personal.forget") } : {}),
      // None of theirs answered: this device made their only trusted one.
      ...(canRestart ? { restartText: t("android-misc.personal.restart"), restartNoteText: t("core-misc.lock.restartNote") } : {}),
      // On its person's own lock without its signer said there: why it does not sign, and the press that says it.
      ...(confirmSigner ? { stateText: t("core-misc.lock.signerUnsaid"), confirmText: t("core-misc.vault.confirm") } : {}),
    },
    signers: allFoldedDevices(f).filter((d) => typeof d.sign_key === "string").length,
    members,
    stations,
    protected: stations.filter((s) => s.protected).length,
    // What waits on the viewer: their own web devices running out.
    renew,
    attention: renew.length,
    // What this device did that no station took yet: not in effect, and nothing above shows it as if it were.
    // (and of their own lock: to people there is one safe mode, and this is the page that says what is not in effect)
    ...pendingFields(pendingRows(inner, ws)),
    // What the upgrade of safe mode waits for, on the owner's device that is to hand it over (`upgradeOf`).
    ...(upgrade !== null ? { upgrade } : {}),
    // A moved workspace: who alone turns it off or on again, said to another owner (`rootTextOf`); to that person, while
    // it is off, the button that turns it on again (`lock.open`).
    ...(rootText !== null ? { rootText } : {}),
    ...(onAgain ? { onAgainText: t("core-misc.lock.reason.enable") } : {}),
    ...(legacyOrigin !== null ? { legacyOrigin } : {}),
    ...(mixedBrands ? { mixedBrands: true } : {}),
    ...(monoidHint !== null ? { monoidHint } : {}),
    ...(replacedGenesis !== null ? { replacedGenesis } : {}),
  };
}

/// A workspace's `lock` topic's `pending`: what this device did in the workspace's lock that no station took yet, then
/// what it did in its person's own lock (`ownPendingRows`).
function pendingRows(inner: Inner, ws: string): PendingRow[] {
  const mine = pendingHeld(inner, ws).filter((x) => x.act !== null);
  return [...mine.map((x) => pendingRowOf(inner, ws, x)), ...ownPendingRows(inner, ws, mine)];
}

/// Of a row of the person's own lock in a workspace's `lock` topic, what its id begins with: `lock.pendingDismiss`
/// drops it of that lock.
const OWN_PENDING = "own:";

/// What is pending of the signed-in person's own lock (the one they bound here; where this lock is off, still theirs),
/// as rows of a workspace's `lock` topic, its id saying whose (`OWN_PENDING`). To people there is one safe mode (the
/// root AGENTS.md): an own device taken off on 设置 › 安全 is taken off that lock first, and that removal pending there
/// alone was said nowhere the person looks. One done in both (`mine`: the same kind on the same device, as taking an
/// own device off signs it in both) is one row, the workspace's.
function ownPendingRows(inner: Inner, ws: string, mine: readonly Pending[]): PendingRow[] {
  const sub = inner.workspaces.owner(ws);
  if (sub === null) return [];
  const personal = inner.adb.personal();
  const shown = personal.pendingShown(sub);
  if (shown.length === 0) return [];
  const ids = new Map([...(personal.chain(sub)?.devices.values() ?? [])].map((d) => [d.key, d.id]));
  const idOf = (e: Entry) => str(get(e.body, "id")) ?? ids.get(str(get(e.body, "key")) ?? "") ?? null;
  return shown
    .filter(({ item }) => {
      // (a statement on its own workspace's topic alone, as a chain entry is; one whose body is not kept here on none)
      if (item.entry.kind === "ws") return bodyOfEntry(inner, item.entry)?.ws === ws;
      const id = idOf(item.entry);
      return id === null || !mine.some((w) => w.entry.kind === item.entry.kind && get(w.entry.body, "id") === id);
    })
    .map(({ row }) => ({ ...row, id: `${OWN_PENDING}${row.id}` }));
}

/// The `lockPrompts` topic: the new devices showing a code of this one's to type (views/pair.ts), and the members'
/// devices waiting on this one for a vault's key (views/vault.ts `vaultAsks`), wherever the person is.
export function promptsView(inner: Inner): J {
  return { pairing: pairs.shown(inner), asks: vaultAsks(inner) };
}

/// A `lockPrompt.*` call: `deny {device}`, a new device showing this one's code turned away (views/pair.ts); `hide
/// {device}`, its prompt closed; `state`, the topic's value (tests, scripts).
export function runPrompt(inner: Inner, name: string, params: Record<string, unknown>, _ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
  if (name === "state") return Effect.succeed(promptsView(inner));
  if (name === "deny") pairs.deny(inner, str(params.device) ?? "");
  else if (name === "hide") pairs.hide(inner, str(params.device) ?? "");
  else return Effect.fail(CoreError.invalid(`no lockPrompt call ${name}`));
  return Effect.succeed(null);
}

/// What approving face to face adds (views/pair.ts, installed with it): the new devices showing this one's code, this
/// device's own try to be approved, and the calls of that try.
export const pairs: {
  shown(inner: Inner): J[];
  mine(inner: Inner, ws: string): J | null;
  deny(inner: Inner, device: string): void;
  hide(inner: Inner, device: string): void;
  moved(inner: Inner, ws: string): void;
  reading(inner: Inner, ws: string): void;
  run(inner: Inner, name: string, ws: string, params: Record<string, unknown>, firstOnly?: boolean): Effect.Effect<unknown, CoreError>;
  personalBegin(inner: Inner, subs: string[]): Effect.Effect<unknown, CoreError>;
  /// Starts a PAKE-anchored recovery try for a replacement workspace lock genesis (`lock.adoptNewRoot`).
  beginAdoptRoot(inner: Inner, ws: string, expectedGenesis: string, oldGenesis: string, oldHash: string, approvers: string[]): Effect.Effect<unknown, CoreError>;
  /// Whether a `lock.adoptNewRoot` PAKE try is currently active for workspace `ws`.
  adoptingRoot(inner: Inner, ws: string): boolean;
  /// The root that try is to verify (its `expectedGenesis`), null where none is active for `ws`.
  adoptingGenesis(inner: Inner, ws: string): string | null;
  /// Whether this device waits in a workspace that a code shown on a trusted device approves it in by that workspace's
  /// own entry (views/pair.ts `waitingIn`): one asked with the person's own lock then (`begin`'s `personal`).
  waiting(inner: Inner): boolean;
  active(inner: Inner, ws: string): boolean;
  /// Whom this device's try dials, or would, for its person's own lock, and whether the stations alone name them
  /// (views/pair.ts `personalDialled`, `personalUnverified`).
  dialled(inner: Inner, sub: string): readonly PersonDevice[];
  unverified(inner: Inner, sub: string): boolean;
} = { dialled: (inner, sub) => inner.adb.personal().approvers(sub), unverified: () => false, shown: () => [], mine: () => null, deny: () => {}, hide: () => {}, moved: () => {}, reading: () => {}, run: () => Effect.fail(CoreError.invalid("no face-to-face approval here")), personalBegin: () => Effect.fail(CoreError.invalid("no face-to-face approval here")), beginAdoptRoot: () => Effect.fail(CoreError.invalid("no face-to-face approval here")), adoptingRoot: () => false, adoptingGenesis: () => null, waiting: () => false, active: () => false };

/// The draft of turning it on: the devices that came to the stations (that asked the cloud for credentials, where no
/// station says), the stations asked whether they understand a lock (GET /lock: one from before answers 404).
function draft(inner: Inner, ws: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    const sub = inner.workspaces.owner(ws);
    if (sub === null) return;
    const p = part(inner, ws);
    // None held here while the cloud's view says the workspace has a lock: this device is behind, not the workspace
    // unlocked. The lock is read first, and held, this is no draft's page any more: it showed the stations keeping the
    // workspace's own lock as keeping another, to be reset on their machines (#5540).
    if (!held(inner, ws)?.head && cloudSays(view(inner, ws))) yield* Effect.ignore(read(inner, ws));
    // The devices that came to the stations (each says those that came to it); of the cloud only when none says.
    const came: J[][] = [];
    yield* Effect.forEach(
      arr(get(view(inner, ws), "stations")),
      (s) =>
        Effect.gen(function* () {
          const r = yield* Effect.result(inner.stations.requests.call(new StationAddr(ws, s.id), "GET", "/lock", null, { quiet: true, dial: true }));
          // One that answers with a lock of its own keeps another (turned on before, not off there): reset first.
          p.probes.set(s.id, r._tag === "Success" ? (readHead(get(r.success, "head")) === null ? "ok" : "other") : r.failure.status === 404 || /404|no route/.test(r.failure.message) ? "old" : "offline");
          lockSeen(inner).touch(`draft ${ws}`);
          if (r._tag !== "Success" || !arr(get(r.success, "serves")).includes("devices")) return;
          const d = yield* Effect.result(inner.stations.requests.call(new StationAddr(ws, s.id), "GET", "/lock/devices", null, { quiet: true, dial: true }));
          if (d._tag === "Success") came.push(arr(get(d.success, "devices")));
        }),
      { concurrency: 4, discard: true },
    );
    if (came.length > 0) p.devices = mergeSeen(came);
    else {
      const answer = yield* Effect.result(inner.provider.request(sub, "GET", `/v1/workspaces/${encodeURIComponent(ws)}/devices`, null));
      p.devices = answer._tag === "Success" ? arr(get(answer.success, "devices")) : [];
    }
    lockSeen(inner).touch(`draft ${ws}`);
  });
}

/// The devices the draft would sign: this one first, then the others that asked for credentials; older clients by
/// the endpoint they asked for.
function draftDevices(inner: Inner, ws: string): J[] {
  const p = part(inner, ws);
  const sub = inner.workspaces.owner(ws);
  const members = new Set<string>(arr(get(view(inner, ws), "members")).map((m) => m.sub));
  const out: J[] = [];
  if (p.base) out.push({ id: p.base, sub, kind: inner.host.appKeys ? "app" : "web", label: prefs.deviceName(inner.data) ?? "", seen: now(inner), this: true });
  for (const r of p.devices ?? []) {
    if (!members.has(r.sub)) continue;
    const id = typeof r.base === "string" ? r.base : r.device;
    if (out.some((d) => d.id === id)) continue;
    out.push({ id, sub: r.sub, kind: r.kind === "web" ? "web" : "app", label: str(r.label) ?? "", older: typeof r.base !== "string", endpoint: r.device, seen: r.last_seen ?? 0, this: false });
  }
  return out;
}

/// The `lockDraft` topic.
function draftView(inner: Inner, ws: string): J {
  const p = part(inner, ws);
  const v = view(inner, ws);
  const members = arr(get(v, "members")).map((m) => ({ sub: m.sub, email: m.email, name: m.name ?? "", role: m.role, nameText: m.name || m.email, roleText: roleText(m.role) }));
  const bySub = new Map(members.map((m) => [m.sub, m]));
  const devices = draftDevices(inner, ws).map((d) => {
    const person = bySub.get(d.sub)?.name || bySub.get(d.sub)?.email || "";
    const older = d.older === true;
    return {
      id: d.id, person, kind: d.kind, label: d.label, older, current: d.this,
      last_seen: d.seen, on: d.this || !p.excluded.has(d.id), fixed: d.this,
      // whose and which (this one said so), then what it is: an older client's way in, a web page or an app (this app signs)
      nameText: `${person} · ${d.this ? t("web-pages.security.thisDevice") : deviceText({ kind: d.kind, label: d.label, older })}`,
      howText: (older ? t("web-pages.security.olderHow") : t(d.kind === "web" ? "web-pages.security.web" : "web-pages.security.app")) +
        (d.this && d.kind === "app" ? ` · ${t("web-pages.security.signs")}` : ""),
    };
  });
  const stations = arr(get(v, "stations")).map((s) => {
    const probe = p.probes.get(s.id) ?? null;
    const state = probe ?? "asking";
    return {
      id: s.id, name: s.name, version: s.version ?? null, state, on: probe === "ok" && !p.excluded.has(s.id), fixed: probe !== "ok",
      // why it cannot be signed yet (none when it can)
      stateText: state === "ok" ? null : t(state === "asking" ? "web-pages.security.asking" : state === "old" ? "web-pages.security.tooOld" : state === "other" ? "core-misc.lock.stationOtherLock" : "web-pages.security.offline"),
    };
  });
  return {
    available: true,
    loading: p.devices === null,
    canSign: inner.host.appKeys === true,
    owner: get(v, "role") === "owner",
    members,
    devices,
    stations,
    ready: p.base !== null && p.devices !== null && stations.every((s) => s.state !== "asking"),
  };
}

/// A `lock.*` call. One ASKED_MS for the call on the stations alone, what none took by then pending (see `ASKED_MS`), but
/// where it names a station (`addStation`, `joinStation`: that one's answer is what it is for).
function run(inner: Inner, c: Of, ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const sub = inner.workspaces.owner(c.workspace);
    if (sub === null) return yield* Effect.fail(CoreError.invalid("not a workspace of the signed-in accounts"));
    const within = asked(inner);
    const lock = new Lock(inner, c.workspace, sub, ctx, { byHand: true, within });
    const param = (k: string) => str(c.params[k]) ?? "";
    let result: unknown;
    switch (c.name) {
      // The page: as held once its wait is over; what the read brings later is held and tells the topic (`hold`).
      case "state":
        yield* Effect.ignore(lock.base(), { log: "Unhandled", message: "lock base read" });
        yield* within.wait(Effect.ignore(read(inner, c.workspace), { log: "Unhandled", message: "lock read" }));
        return lockView(inner, c.workspace);
      // The notice that the lock is off, closed for good on this device (prefs `lockNotice`).
      case "dismiss":
        prefs.set(inner.data, { lockNotice: { [c.workspace]: true } }, false, inner.host.nowMs());
        touch(inner, c.workspace);
        return null;
      // A failed pending change, read: dropped (a waiting one stays: it is still to take effect).
      case "pendingDismiss": {
        // (one of the person's own lock, as this topic shows it: dropped of that lock)
        if (param("id").startsWith(OWN_PENDING)) {
          inner.adb.personal().dismissPending(sub, param("id").slice(OWN_PENDING.length));
          return null;
        }
        const items = pendingHeld(inner, c.workspace);
        if (items.some((x) => x.id === param("id") && x.state === "failed")) putPending(inner, c.workspace, items.filter((x) => x.id !== param("id")));
        return null;
      }
      case "toggle": {
        const ex = part(inner, c.workspace).excluded;
        if (ex.has(param("id"))) ex.delete(param("id"));
        else ex.add(param("id"));
        lockSeen(inner).touch(`draft ${c.workspace}`);
        return null;
      }
      case "open": {
        const curHeld = held(inner, c.workspace);
        const retryMovedReset =
          curHeld?.head != null
          && curHeld.cloudOnly !== true
          && movedHere(inner, c.workspace)
          && canRetryResetDelete(inner, c.workspace, curHeld.head) !== null;
        result = movedHere(inner, c.workspace) && !retryMovedReset
          ? yield* onOffMoved(inner, sub, c.workspace, true)
          : yield* lock.open(retryMovedReset);
        break;
      }
      // Approved face to face (views/pair.ts): asked, the code typed, given up.
      case "pair":
        // Its person bound a lock of their own here that this device is not on: approved into this one it would still be
        // refused (the stations let their app devices in on that lock alone), so it asks to join that one instead, the
        // same code shown on a device on it (2026-11-10: a new phone approved here went on being refused, 「已经批过了啊」).
        // (where the chain moved, its person having a log of their own this device is not on: so too, `waitingIn`)
        // Asked before this device knows which it is (the lock not held yet, or its person's own lock not heard of):
        // both read first, within the call's wait, as the page that waits would have them (2026-11-14, the side run
        // of f6cfdf7af1: asked a moment after the first refusal, "this device waits in no workspace").
        // So are the person's other workspaces whose lock is not held yet while the cloud says one is: what one code is
        // to let this device into, each by what lets it in there, is known before it is asked (below).
        // (trusted here, its person's own lock not naming it as last read, `confirmedOffOwn`: that lock read again first,
        // which may name it by now; FB-45)
        const firstOnly = inner.host.appKeys === true && leftFirstIn(inner, c.workspace);
        const wasOffOwn = inner.host.appKeys === true && inner.adb.personal().standing(sub) === "outside";
        {
          const unread = firstOnly ? [] : [...inner.workspaces.owned()].filter(([w, o]) => o === sub && w !== c.workspace && !held(inner, w)?.head && cloudSays(view(inner, w)) !== undefined).map(([w]) => w);
          const here = !offOwnLock(inner, c.workspace) && (!held(inner, c.workspace)?.head || inner.adb.personal().standing(sub) === "none");
          const reads = [...(here ? [read(inner, c.workspace), inner.adb.personal().refresh(sub)] : wasOffOwn || offOwnLock(inner, c.workspace) ? [inner.adb.personal().refresh(sub)] : []), ...unread.map((w) => read(inner, w))];
          if (reads.length > 0) yield* within.wait(Effect.ignore(Effect.all(reads, { concurrency: "unbounded", discard: true }), { log: "Unhandled", message: "lock read before asking" }));
        }
        // One code for all of it (2026-11-18: a person whose upgraded workspace lets their devices in by their own lock,
        // beside one whose chain still lets each in by its own entry, typed two codes and was asked twice): their own
        // lock alone where nothing else waits, else the workspaces' exchange carrying it too (views/pair.ts `begin`).
        if (firstOnly) {
          if (offOwnLock(inner, c.workspace) || inner.adb.personal().standing(sub) === "outside") {
            if (!leftFirstIn(inner, c.workspace)) {
              yield* pairs.run(inner, "pairCancel", c.workspace, {});
              return null;
            }
            return yield* pairs.personalBegin(inner, [sub]);
          }
        } else if ((offOwnLock(inner, c.workspace) || (inner.host.appKeys === true && inner.adb.personal().standing(sub) === "outside")) && !pairs.waiting(inner)) {
          return yield* inner.adb.run({ kind: "personalJoin", sub });
        }
        // (its person's own lock, read again, names it already: nothing left to ask)
        if (!firstOnly && wasOffOwn && inner.adb.personal().standing(sub) === "member" && !pairs.waiting(inner)) return null;
        // (its person's only trusted device since it began their lock anew, the workspace binding the one of before: no
        // approval lets it in until they are taken out, `reboundIn`; its page says whom to ask)
        if (reboundIn(inner, c.workspace)) return yield* Effect.fail(new CoreError("lock_rebound", t(get(view(inner, c.workspace), "role") === "owner" ? "core-misc.lock.reboundOwner" : "core-misc.lock.reboundMember")));
        return yield* pairs.run(inner, c.name, c.workspace, c.params, firstOnly);
      case "pairCode":
      case "pairCancel":
        return yield* pairs.run(inner, c.name, c.workspace, c.params);
      // Waiting to join its person's own lock and none of their devices on it answering (`restartText`): this device
      // begins it anew, their only trusted device, as `adb.personalRestart` does (personal-lock.ts `restart`). Only
      // by the person's press: begun by itself where they have devices left elsewhere, those would be told it was
      // `replaced`, as if their account were taken. Every workspace of theirs asked again (their stations go by the lock
      // it is on now), and each says whom to ask meanwhile (`reboundIn`).
      // Its person's own lock begun anew elsewhere (`replaced`): they say it was them (`forgetText`), and this device
      // leaves the one it pinned (personal-lock.ts `forget`), to ask to join the new one.
      case "restartOwn":
      case "forgetOwn": {
        yield* pairs.run(inner, "pairCancel", c.workspace, {});
        const personal = inner.adb.personal();
        if (c.name === "restartOwn") {
          if (personal.standing(sub) !== "outside") return yield* Effect.fail(CoreError.invalid("this device is on its person's own lock, or knows none"));
          result = yield* personal.restart(sub, t("core-misc.personal.reason.restart"));
        } else {
          if (personal.standing(sub) !== "replaced") return yield* Effect.fail(CoreError.invalid("its person's own lock was not begun anew elsewhere"));
          result = yield* personal.forget(sub, t("core-misc.personal.reason.forget"));
        }
        for (const [w, owner] of inner.workspaces.owned()) {
          if (owner !== sub) continue;
          refusedAgain(inner, w);
          touch(inner, w);
        }
        break;
      }
      case "adoptNewRoot":
        result = yield* adoptNewRoot(inner, sub, c.workspace, param("expectedGenesis"));
        break;
      case "addStation":
        result = yield* lock.addStation(param("station"), param("code"));
        break;
      case "joinStation":
        result = movedHere(inner, c.workspace) ? yield* stationMoved(inner, sub, c.workspace, param("station")) : yield* lock.joinStation(param("station"));
        break;
      case "renew":
        result = yield* lock.renew(param("device"));
        break;
      case "removeDevice": {
        // Their own app device, where they bound a lock of their own: that lock is what lets it in, so it is taken off
        // that one, and out of this one after it (`takeOffBound`, which reads this lock after: not read again here).
        // Taken out of this lock alone it was let in still, and put back from another workspace's (2026-11-10: 移除 on
        // 设置 › 安全 did nothing that lasted).
        const own = onOwnLock(inner, c.workspace, param("device"));
        if (own !== null) {
          // (the vaults read first, while the device is still in: views/vault.ts `levelVaults`)
          yield* levelVaultsOf(inner, own.sub, param("device"));
          const off = yield* withBound(inner, own.sub, Effect.tap(inner.adb.personal().removeDevice(own.sub, own.key, t("core-misc.personal.reason.remove")), () => takeOffBound(inner, own.sub, param("device"))));
          // (pending on their own lock, or, taken there by a station of another workspace of theirs, in this one's:
          // said so either way, as this workspace's page shows it)
          const here = pendingHeld(inner, c.workspace).find((x) => x.state === "waiting" && x.entry.kind === "device.remove" && get(x.entry.body, "id") === param("device"));
          if (here !== undefined) return { pending: pendingRowOf(inner, c.workspace, here) };
          // (pending on their own lock alone: its row as this workspace's topic shows it, `ownPendingRows`)
          return off === null ? null : { pending: { ...off.pending, id: `${OWN_PENDING}${off.pending.id}` } };
        }
        // (where the chain moved, an app device of the person's the chain as it moved carries, not on their own log, is
        // taken off it there, `removeCarried`; a web page of theirs, `web.remove`)
        if (movedHere(inner, c.workspace) && carriedOwn(inner, c.workspace, param("device")) !== null) {
          const d = carriedOwn(inner, c.workspace, param("device"))!;
          const name = deviceText({ kind: "app", label: d.label });
          // (the vaults read first, while the device is still in: views/vault.ts `levelVaults`)
          yield* levelVaultsOf(inner, d.sub, param("device"));
          // (the vaults of theirs that held a key for it keyed anew at once, in every moved workspace their log binds, as
          // `takeOffBound` does: `tookOutMoved`)
          result = yield* Effect.tap(inner.adb.personal().removeCarried(d.sub, param("device"), d.label, actText({ act: "removeDevice", name })), () =>
            Effect.sync(() => {
              for (const [ws, owner] of inner.workspaces.owned()) if (owner === d.sub && (movedHere(inner, ws) || !safeNow(inner, ws))) tookOutMoved(inner, ws, param("device"));
              touch(inner, c.workspace);
            }));
          break;
        }
        // (where the chain moved nowhere and binds them to their own log, a web page of theirs that log approved, not the
        // chain: taken off there, as it counts here by that log alone, src/lock-moved.ts `linearOf`)
        if (!movedHere(inner, c.workspace) && boundWeb(inner, c.workspace, sub, param("device"))) {
          result = yield* webMoved(inner, sub, c.workspace, param("device"), "web.remove");
          if (chainWeb(inner, c.workspace, sub, param("device")) !== undefined) yield* lock.append("device.remove", { id: param("device") });
          break;
        }
        // (on the chain, the vaults read first while the device is still in: views/vault.ts `levelVaults`)
        result = movedHere(inner, c.workspace) ? yield* webMoved(inner, sub, c.workspace, param("device"), "web.remove") : yield* Effect.andThen(levelVaults(inner, c.workspace), lock.append("device.remove", { id: param("device") }));
        break;
      }
      case "disable": {
        // Off, the vaults stay as they are, encrypted and kept by each person's own devices (station/src/cloud/
        // vault-lock.ts): nothing is opened or written out unencrypted, and on again later they go on as they were.
        // (where the chain moved: an `off` in the root's own log, by its person alone, which asks them once)
        if (movedHere(inner, c.workspace)) {
          yield* offAllowed(inner, sub, c.workspace);
          result = yield* onOffMoved(inner, sub, c.workspace, false);
          break;
        }
        yield* askPerson(inner, t("core-misc.lock.reason.disable"));
        result = yield* lock.append("disable", {});
        break;
      }
      case "switchToMonoid":
        result = movedHere(inner, c.workspace) ? yield* switchToMonoidMoved(inner, sub, c.workspace) : yield* switchToMonoidLinear(inner, sub, c.workspace, lock);
        break;
      // The chain handed over to its people's own logs: where chains are handed over by themselves (`handsOver`; it moves
      // by itself, `movedBySelf`, asking nobody, so the page offers no button for it), or the host is one made for tests;
      // else as no such call is answered.
      case "handOver":
        if (inner.host.handOverByTests !== true && !handsOver(inner)) return yield* Effect.fail(new CoreError("unknown_call", t("core-misc.call.unknown", { name: "lock.handOver" })));
        result = yield* handOver(inner, sub, c.workspace);
        break;
      // This device's signer said on its person's own log, by itself (personal-lock.ts `confirmSigner`): the vault's
      // page offers it where a moved workspace's state does not name this device by it (views/vault.ts `whyNot`).
      case "confirmSigner":
        result = yield* inner.adb.personal().confirmSigner(sub, t("core-misc.lock.reason.confirmSigner"));
        inner.views?.vaultChanged(null);
        break;
      default:
        return yield* Effect.fail(CoreError.invalid(`no lock call ${c.name}`));
    }
    // What changed is read again before the call answers (the pages show it at once), within the call's wait: what it
    // signed is held already (`append`), and a read that comes later tells the pages as it lands.
    yield* within.wait(Effect.ignore(read(inner, c.workspace), { log: "Unhandled", message: "lock read" }));
    return result;
  });
}

/// Whether `chain` (`entries` and one more, signed with `key`) is one the stations take: why not, said to the person.
function checkSigned(entries: Entry[], chain: Entry[], key: string, at: number): Effect.Effect<void, CoreError> {
  return Effect.try({
    try: () => {
      let kept: Checked;
      try {
        kept = checkLock(entries, at);
      } catch {
        throw new CoreError("lock_invalid", t("core-misc.lock.chainInvalid"));
      }
      const by = signerIn(kept, key, at);
      if (by === null) throw new CoreError("lock_no_signer", t("core-misc.lock.notSigner"));
      // (put in under this person's name by someone else: what it signs changes nothing at a station)
      if (!by.own) throw new CoreError("lock_not_own", t("core-misc.lock.notOwn"));
      try {
        checkLock(chain, at);
      } catch {
        throw new CoreError("forbidden", t("core-misc.lock.notAllowed"));
      }
    },
    catch: (e) => (e instanceof CoreError ? e : new CoreError("lock_invalid", String(e))),
  });
}

/// Whether a workspace has a lock to read again: one held on here, or the workspace's view naming one (a lock turned
/// on meanwhile is told by it), as `install`'s `stations.also.read` asks. Neither: there is nothing to read, and a
/// person's write is not held up asking the stations for it.
function lockToRead(inner: Inner, ws: string): boolean {
  const was = held(inner, ws);
  return (!!was?.head && !fold(was.entries).disabled) || !!cloudSays(view(inner, ws));
}

/// A station's enrollment in a locked workspace: its commands name the lock's head, which it pins (`--lock`), as the
/// stations this device reaches said it, the lock read again for ASKED_MS at most (see `ASKED_MS`), and as held here
/// past that or where none said it (as the workspace's view says it where none is held). A head a little behind does
/// as well: a station pins any entry of the chain (station/src/cloud/presence.ts checks the hash against every entry).
/// A control plane that keeps no lock (Comma, a cloud from before locks): the commands as they were.
export function enrolled(inner: Inner, _sub: string, ws: string, made: unknown, rig = false): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    if (inner.provider.kind !== "stillfail" || !lockToRead(inner, ws)) return made;
    yield* asked(inner).wait(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "lock read for an enrollment" }));
    const h = held(inner, ws);
    // Where a moved workspace is currently turned off (not reopened), a rig (tasks-only station) cannot receive the
    // root's logs/bodies from apps (apps never dial rigs) and whole stations withhold bodies from unvouched rigs
    // (`rig-moved.test.ts`), while safe mode being off means the owner is never prompted to vouch it — pinning `--lock`
    // would permanently deadlock the rig in `waiting` (`NOT_GIVEN`, FB-118). Omit `--lock` for rig enrollments when
    // moved+off (the rig still pins its owner's personal lock via `--rig`, and if safe mode is re-enabled later the
    // owner's vouch `AddBody.lock` pins the workspace lock on demand, FB-45).
    if (rig && !!h?.head && movedHere(inner, ws) && !reopenedIn(inner, ws) && inForceOf(inner, ws, h.entries).said === "off") return made;
    // (where the chain moved its head is pinned all the same, on or off: the station pins the chain, which says where
    // its state is said, and lets in only what that state names; taken into the list by `addStation` after)
    const on = !!h?.head && (movedHere(inner, ws) || !fold(h.entries).disabled);
    // None held on here (a device that has not read it yet, and did not just now) and the workspace's view saying it is
    // locked: its head as the view says it, the cloud's word as where no station answered. Never the commands without
    // it there: they would enroll a station the lock does not protect (#5540).
    const v = view(inner, ws);
    let head = on ? h!.head : get(v, "locked") === true ? readHead(get(v, "lock")) : null;
    if (head === null || !isObject(made)) return made;
    // Held: as a station of the lock last said it this run (part(inner, ws).heads, which the read just made sets for
    // each that answered), where that is on the chain held.
    for (const id of on ? stateOf(inner, ws, h!.entries).stations.keys() : []) {
      const theirs = part(inner, ws).heads.get(id);
      if (theirs != null && onChain(h, theirs)) {
        head = theirs;
        break;
      }
    }
    const out: J = { ...made, lock: head.hash };
    if (typeof out.install === "string") out.install = `${out.install} ${head.hash}`;
    if (typeof out.installWindows === "string") out.installWindows = `${out.installWindows} ${head.hash}`;
    if (typeof out.installDocker === "string") out.installDocker = `${out.installDocker} ${head.hash}`;
    if (typeof out.command === "string") out.command = `${out.command} --lock ${head.hash}`;
    return out;
  });
}

/// Someone added by email who has not signed in yet is held in the lock under this name, with the role the one who
/// added them signed (`added`); it is made theirs as their first device is approved (`Lock.admit`). No account has it
/// (a sub is the cloud's id). The email is in the name alone and the entry's own `email` left empty: a station finds a
/// member by email (station/src/cloud/lock.ts `memberWithEmail`), and would take this name for the person. Kept as
/// `member` and `member.remove` entries, which every station folds already, those from before as well.
const PENDING = "pending:";
export function pendingOf(email: string): string | null {
  const name = PENDING + email.trim().toLowerCase();
  // (a member's sub is 200 long at most: rules/src/lock/lock.mbt `member`)
  return name.length <= 200 ? name : null;
}
export const isPending = (sub: string): boolean => sub.startsWith(PENDING);

/// This device's role in the lock `entries` make, as it signs there with its own key; null where it signs nothing.
function signerRole(inner: Inner, sub: string, entries: Entry[]): string | null {
  const key = signerOf(inner);
  if (key === null || !inner.host.appKeys) return null;
  try {
    const by = signerIn(checkedChain(entries, now(inner)), key, now(inner));
    return by !== null && by.sub === sub && by.own ? by.role : null;
  } catch {
    return null;
  }
}

/// The workspace's lock, read again for ASKED_MS at most (`within`, the call's) and what is held here taken past that,
/// where this device signs it for an owner or an admin of it; null otherwise (a web page, one not let in, no lock or
/// one turned off): the cloud's word is all there is there, as before.
function managed(inner: Inner, sub: string, ws: string, within: Asked): Effect.Effect<{ entries: Entry[]; role: string } | null> {
  return Effect.gen(function* () {
    if (inner.provider.kind !== "stillfail" || inner.workspaces.owner(ws) !== sub) return null;
    // No lock held on here and the workspace's view naming none: nothing to read, and none to sign.
    if (!lockToRead(inner, ws)) return null;
    yield* within.wait(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "lock read before a roster change" }));
    const h = held(inner, ws);
    if (!h?.head || fold(h.entries).disabled || movedHere(inner, ws)) return null;
    const role = signerRole(inner, sub, h.entries);
    return role === "owner" || role === "admin" ? { entries: h.entries, role } : null;
  });
}

/// A member or a station taken out of a locked workspace by this account, or a member given another role: so in its
/// lock first, by this device, where it signs there for an owner or an admin (`member.remove` takes their devices with
/// them; `member` with the role, which the lock's rules decide who may give). The cloud's word alone is not the lock's:
/// it could hold back the end of a member's credential or let a station back in, and the stations would take them as
/// the lock still says; an admin made a member there would still sign as an admin. A role given to someone the lock
/// has not heard of yet (their first device not approved) puts them in it with that role: else the lock made them a
/// member as their device was approved, whatever they had been given (2026-11-11: made an owner, they were one in the
/// cloud alone). Where this device signs nothing there, the cloud's word is all there is, as before; once the lock is
/// to say it, a failure here is the call's, and the cloud is not asked. One ASKED_MS on the stations alone, the lock's
/// cloud asked too past it (see `ASKED_MS`).
export function roster(inner: Inner, sub: string, ws: string, what: Roster): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    if (movedHere(inner, ws)) {
      if (inForceOf(inner, ws).said === "off") return null;
      const within = asked(inner);
      if (lockToRead(inner, ws)) yield* within.wait(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "lock read before a roster change" }));
      if (movedHere(inner, ws)) {
        if (inForceOf(inner, ws).said === "off") return null;
        return yield* rosterMoved(inner, sub, ws, what);
      }
    }
    const within = asked(inner);
    const m = yield* managed(inner, sub, ws, within);
    if (m === null) return null;
    const f = fold(m.entries);
    const lock = new Lock(inner, ws, sub, null, { within, read: true });
    // (the person asked first, as where the chain moved, `rosterMoved`: an unlocked stolen phone changes no roster)
    if ("station" in what) {
      if (!f.stations.has(what.station)) return null;
      yield* askLinear(inner, ws, "removeStation", "station.remove", { key: what.station });
      return yield* lock.append("station.remove", { key: what.station });
    }
    const member = f.members.get(what.member);
    if ("gone" in what) {
      // (the vaults read first, while the member is still in: views/vault.ts `levelVaults`)
      if (member !== undefined) {
        yield* askLinear(inner, ws, "removeMember", "member.remove", { sub: what.member });
        return yield* Effect.andThen(levelVaults(inner, ws), lock.append("member.remove", { sub: what.member }));
      }
      // Only pending (added here while no station was up): that adding dropped, never having taken effect; signed after
      // it, a removal would mean nothing, and the adding would take effect once a station is next up.
      const items = pendingHeld(inner, ws);
      const left = items.filter((x) => !(x.state === "waiting" && x.entry.kind === "member" && get(x.entry.body, "sub") === what.member));
      if (left.length !== items.length) putPending(inner, ws, left);
      return null;
    }
    if (member?.role === what.role) return null;
    const email = member?.email ?? str(get(arr(get(view(inner, ws), "members")).find((x) => x?.sub === what.member), "email"));
    if (email === null) return null;
    yield* askLinear(inner, ws, member !== undefined ? "setRole" : "addMember", "member", { sub: what.member, email }, roleText(what.role));
    return yield* lock.append("member", { sub: what.member, email, role: what.role });
  });
}

/// The person asked before this device signs a roster change of a linear lock they asked for (`askPerson`), in the
/// words of its pending row (`actText` of `whatOf`), as `sayMoved` asks where the chain moved: never for what the core
/// does by itself (`ownLockFor`, `bindsFor`, an entry signed again), which prompts nobody.
function askLinear(inner: Inner, ws: string, act: Act, kind: string, body: J, role?: string): Effect.Effect<void, CoreError> {
  const name = whatOf(inner, ws, { v: 1, ws, seq: 0, prev: null, at: 0, kind, body, sig: { key: "", alg: "Ed25519", sig: "" } });
  return askPerson(inner, actText({ act, name, ...(role !== undefined ? { role } : {}) }));
}

/// A change of a moved workspace's list that needs nothing of another device (`roster`'s, `disable`, `open`, a station
/// taken in): said as statements in this person's own log (src/lock-statements.ts, personal-lock.ts `say`), the person
/// asked once. What is to be signed is worked out first, nobody asked yet: `meant`, with those it would take out besides
/// said again first (`plan`, the model's `adopt`); one that would not do what it means, or would take out someone it
/// cannot say again, is refused in the words of a change not allowed, nothing asked or signed. Taken, the state made
/// here is to show what was meant; where it does not (someone decided otherwise meanwhile), it is told as a change that
/// did not take effect (`notInEffect`). `{pending}` its row where no station of the workspace took it.
function sayMoved(inner: Inner, sub: string, ws: string, meant: Said[], shown: { act: Act | null; name: string; role?: string }, reason: string, guard?: (f: Folded) => CoreError | null): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const personal = inner.adb.personal();
    const blocked = guard?.(stateWithOwn(inner, ws, sub, personal.entriesWithPending(sub)));
    if (blocked) return yield* Effect.fail(blocked);
    const force = inForceOf(inner, ws);
    const root = force.root;
    const notAllowed = () => new CoreError("forbidden", t("core-misc.lock.notAllowed"));
    const isOnOff = meant.some((m) => m.kind === "open" || m.kind === "off");
    let seed: Uint8Array | null = null;
    if (!isOnOff && personal.root(sub) === null && beginsHere(inner, ws, sub)) {
      if (!movedWorks(inner, ws, sub, meant)) return yield* Effect.fail(notAllowed());
      seed = yield* personal.seedFor(sub, reason);
    }
    return yield* Effect.ensuring(
      Effect.gen(function* () {
        const own = personal.root(sub), key = personal.keyId(sub);
        if (own === null || key === null || root === null || personal.standing(sub) !== "member") return yield* Effect.fail(notTrustedHere());
        // (on and off are said in the root's log alone: the rules count them nowhere else)
        if (isOnOff && !saysOnOff(inner, ws, own)) return yield* Effect.fail(rootOnly(inner, ws));
        // (one the chain as it moved bound to no log binds themselves to theirs first, in the same ask: `bindSaid`, said as
        // the seed is in hand, personal-lock.ts `#addBinds`; worked out with it, as its statement lands before this one)
        const bind = yield* bindSaid(inner, ws, sub);
        const moved = held(inner, ws)?.entries ?? [];
        const rootOut = rootOutServed(inner, ws);
        const worked = (after: readonly Entry[], binding: boolean) => {
          const chains = new Map(logsOf(inner, ws, false));
          chains.set(own, after);
          return plan(ws, root, chains, bodiesHeld(inner, ws), { genesis: own, sub, key }, binding && bind !== null ? [bind, ...meant] : meant, now(inner), moved, rootOut);
        };
        const named = rootOut ? rootNamed(root, logsOf(inner, ws, false)) : undefined;
        const first = worked(personal.entriesWithPending(sub), true);
        if ("why" in first) return yield* Effect.fail(notAllowed());
        const salt = () => saltHex(inner);
        const r = yield* personal.say(sub, ws, (after) => {
          const blockedNow = guard?.(stateWithOwn(inner, ws, sub, after));
          if (blockedNow) return blockedNow;
          // (the binding said already, as the seed came in hand: not said again; else said here first)
          const p = worked(after, bindNeeded(inner, ws, sub) !== null);
          if ("why" in p) return notAllowed();
          const bodies = bodiesOf(ws, p.says, after, byHash(bodiesHeld(inner, ws)), salt, named);
          return { bodies, shown: p.says.map((_, i) => (i === p.says.length - 1 ? shown : { act: null, name: shown.name })) };
        }, reason, seed);
        touch(inner, ws);
        if (r !== null) return r;
        // (taken: what is in force here now is what it is made of, this device's bodies and log among it)
        const f = stateOf(inner, ws);
        const last = meant[meant.length - 1]!;
        const done = last.kind === "member" ? f.members.get(last.sub)?.role === last.role
          : last.kind === "member.remove" ? !f.members.has(last.sub)
          : last.kind === "station" ? f.stations.has(last.key)
          : last.kind === "station.remove" ? !f.stations.has(last.key)
          : last.kind === "off" ? inForceOf(inner, ws).said === "off"
          : inForceOf(inner, ws).said === "on";
        const e = personal.entries(sub).at(-1);
        if (!done && e !== undefined && shown.act !== null) personal.notInEffect(sub, e, { ...shown, act: shown.act });
        return null;
      }),
      Effect.sync(() => { seed?.fill(0); }),
    );
  });
}

/// Non-secret in-memory seed used solely by `movedWorks` to simulate a carried member's yet-to-be-begun personal log
/// during dry-run rule evaluation (`plan`, nothing signed or persisted).
const PLAN_SYNTH_SEED = new Uint8Array(32).fill(1);
const PLAN_SYNTH_KEY = `ed25519:${hex(ed25519.getPublicKey(PLAN_SYNTH_SEED))}`;

function synthLog(sub: string, id: string, at: number): { genesis: string; entry: Entry; key: string } {
  const unsigned = next(personOf(sub), null, at, "genesis", { sub, device: { key: PLAN_SYNTH_KEY, id, label: "" } });
  const genesis = entryHash(unsigned);
  const entry: Entry = { ...unsigned, sig: { key: PLAN_SYNTH_KEY, alg: "Ed25519", sig: hex(ed25519.sign(signedBytes(genesis), PLAN_SYNTH_SEED)) } };
  return { genesis, entry, key: PLAN_SYNTH_KEY };
}

/// Whether `meant` said here by `sub`'s device would do what it means in moved workspace `ws` (`plan`, nothing signed,
/// nobody asked): views/pair.ts asks it before a newcomer's code is shown.
export function movedWorks(inner: Inner, ws: string, sub: string, meant: Said[]): boolean {
  const personal = inner.adb.personal();
  const root = inForceOf(inner, ws).root;
  if (root === null) return false;
  const chains = new Map(logsOf(inner, ws, false));
  let own = personal.root(sub), key = personal.keyId(sub);
  let bindKey: string | null = null;
  if (own !== null && key !== null && personal.standing(sub) === "member") {
    chains.set(own, personal.entriesWithPending(sub));
    bindKey = bindNeeded(inner, ws, sub)?.key ?? null;
  } else if (own === null && beginsHere(inner, ws, sub)) {
    const b = bindable(inner, ws, sub);
    const base = bases.get(inner) ?? null;
    if (b === null || base === null) return false;
    const s = synthLog(sub, base, now(inner));
    own = s.genesis;
    key = s.key;
    bindKey = b.key;
    chains.set(own, [s.entry]);
  } else {
    return false;
  }
  // (with the binding this device would say first, as `sayMoved` says it; worked out on the chain as it moved. Its
  // proof is not made here, nobody asked: the plan's crypto takes this device's own statements as signed)
  const all: Said[] = bindKey === null ? meant : [{ kind: "bind", key: bindKey, sig: "0".repeat(128) }, ...meant];
  return !("why" in plan(ws, root, chains, bodiesHeld(inner, ws), { genesis: own, sub, key }, all, now(inner), held(inner, ws)?.entries ?? [], rootOutServed(inner, ws)));
}

/// Where this device binds `sub` to their own log in moved workspace `ws` with a `bind` (rules/src/lock/roster.mbt
/// `binds_of`; the lead, 2026-11-14: a carried member with no log of their own does for themselves what they did before
/// the move): as `bindable` says, this device on their log pinned here (not the root's). None where its body is kept
/// here already (said, pending or taken). What it proves: the `moved` entry's hash, the signer and the log.
function bindNeeded(inner: Inner, ws: string, sub: string): { moved: string; key: string; log: string } | null {
  const b = bindable(inner, ws, sub);
  if (b === null) return null;
  const personal = inner.adb.personal();
  const log = personal.root(sub);
  if (log === null || log === inForceOf(inner, ws).root || personal.standing(sub) !== "member") return null;
  if (bodiesHeld(inner, ws).some((x) => isObject(x) && x.kind === "bind" && x.key === b.key && x.ws === ws)) return null;
  return { ...b, log };
}

/// Where a `bind` of `sub`'s by this device would count in moved workspace `ws`, their log aside: the state in force
/// names them and binds them to no log, the chain as it moved bound them to none, and this device is one it names as
/// an own app device of theirs by the signer it keeps. What it proves: the `moved` entry's hash and the signer.
function bindable(inner: Inner, ws: string, sub: string): { moved: string; key: string } | null {
  if (inner.host.appKeys !== true || !movedHere(inner, ws)) return null;
  const force = inForceOf(inner, ws);
  if ((force.said !== "on" && force.said !== "off") || force.root === null) return null;
  if (!force.f.members.has(sub) || force.f.persons.has(sub)) return null;
  const entries = held(inner, ws)?.entries ?? [];
  const chain = fold(entries);
  const base = bases.get(inner) ?? null;
  const signer = signerOf(inner);
  const d = base === null ? undefined : chain.devices.get(base);
  if (chain.persons.has(sub) || signer === null || d === undefined || d.sub !== sub || d.kind !== "app" || d.sign_key !== signer) return null;
  const last = entries[entries.length - 1];
  return last === undefined || last.kind !== "moved" ? null : { moved: entryHash(last), key: signer };
}

/// Where `sub` has no log of their own yet (none kept anywhere this device read) and this device would bind them in
/// moved workspace `ws` once they have one (`bindable`): what they do there on their own devices (approving a device or
/// a web page of theirs, taking one off) begins it, as views/pair.ts `ownLogFor` begins a newcomer's on their act, with
/// that act's one ask, the `bind` riding it (personal-lock.ts `seedFor`; the lead, 2026-11-14: the common case at a
/// move, members whose apps are from before own logs, who did these for themselves before it).
export const beginsHere = (inner: Inner, ws: string, sub: string): boolean => inner.adb.personal().standing(sub) === "none" && bindable(inner, ws, sub) !== null;

/// `beginsHere` in any moved workspace of `sub`'s (personal-lock.ts's `begins`).
export const beginsFor = (inner: Inner, sub: string): boolean => [...inner.workspaces.owned()].some(([ws, owner]) => owner === sub && beginsHere(inner, ws, sub));

/// Whether this device binds `sub` in `ws` as their next ask comes (`bindNeeded`): views/pair.ts approves their own
/// web page so.
export const bindsHere = (inner: Inner, ws: string, sub: string): boolean => bindNeeded(inner, ws, sub) !== null;

/// The binding `bindNeeded` says is this device's to say in `ws` for `sub`, its proof signed by this device's signer over
/// what the rules name (`bindBytes`, under a tag of its own: never a lock entry's, a vault's or a rig's); null where none.
function bindSaid(inner: Inner, ws: string, sub: string): Effect.Effect<Said | null> {
  return Effect.gen(function* () {
    const need = bindNeeded(inner, ws, sub);
    if (need === null) return null;
    const signer = yield* Effect.orElseSucceed(Signer.load(inner.host), () => null);
    if (signer === null || signer.id !== need.key) return null;
    return { kind: "bind" as const, key: signer.id, sig: signer.signBytes(bindBytes(ws, sub, need.log, need.moved)) };
  });
}

/// What rides the person's next ask of their own lock for something else (personal-lock.ts `#addBinds`; that act asked
/// once before the move, and asks once still): in each moved workspace of `sub`'s where this device is to bind them
/// (`bindSaid`), the statement, made after their log as it is then.
function bindsFor(inner: Inner, sub: string): Effect.Effect<{ ws: string; make: Statements }[]> {
  return Effect.gen(function* () {
    const out: { ws: string; make: Statements }[] = [];
    for (const [ws, owner] of inner.workspaces.owned()) {
      if (owner !== sub) continue;
      const said = yield* bindSaid(inner, ws, sub);
      if (said === null) continue;
      out.push({ ws, make: (after) => ({ bodies: bodiesOf(ws, [said], after, byHash(bodiesHeld(inner, ws)), () => saltHex(inner)), shown: [{ act: null, name: "" }] }) });
    }
    return out;
  });
}

/// Someone's first device let in where the chain moved (views/pair.ts `approve`): `meant` (their `member`, after the
/// removal of what bound them before) said as any change of the list is (`sayMoved`), shown and asked as adding them.
export function sayAdmit(inner: Inner, sub: string, ws: string, meant: Said[], name: string, guard?: (f: Folded) => CoreError | null): Effect.Effect<unknown, CoreError> {
  const shown = { act: "addMember" as const, name };
  return sayMoved(inner, sub, ws, meant, shown, actText(shown), guard);
}

/// Which stations of `ws` last said to this device, in their GET /lock's `serves`, that they serve `bodies` and `logs`
/// (what a moved chain is made of) and `builds` (what its devices ran, `heldBack`), kept beside the lock (`lockServes`, a few ids) as the lock is read: one asleep now
/// that said so before stands; one that answered without them, or was never reached, does not. Never the cloud's word
/// of their version (the cloud is the adversary, and serves the updates).
const SERVES = "lockServes";
/// What a station says it serves before a chain it names is handed over: what a moved chain is made of (`bodies`,
/// `logs`), its devices' builds (`builds`), and that it reads a moved chain as it moved beside its people's logs
/// (`carried`, 2026-11-14: every reader must make the same state, station/src/cloud/lock.ts `state4Moved`), and the
/// same with a carried member's own `bind` and the chain alone where the root's log is not held yet (`bind`).
const SERVES_MOVED = ["bodies", "logs", "builds", "carried", "bind"];
const servesHeld = (inner: Inner, ws: string): string[] => {
  const r = inner.data.record(SERVES, ws);
  return isObject(r) && Array.isArray(r.ready) ? (r.ready as unknown[]).filter((x): x is string => typeof x === "string") : [];
};
/// Which of them said `rootout` (a removal of the root's person naming the root's log takes them out, rules/AGENTS.md;
/// the lead, 2026-11-14), kept beside them (`rootout`).
const rootOutHeld = (inner: Inner, ws: string): string[] => {
  const r = inner.data.record(SERVES, ws);
  return isObject(r) && Array.isArray(r.rootout) ? (r.rootout as unknown[]).filter((x): x is string => typeof x === "string") : [];
};
/// Which of them said `heads` (station/src/mesh/serve.ts: the logs and bodies read by their heads, `givenOf`), kept
/// beside them (`heads`): what a chain binding more than LOGS_BEFORE logs is handed over by (`stationsWaited`).
const headsHeld = (inner: Inner, ws: string): string[] => {
  const r = inner.data.record(SERVES, ws);
  return isObject(r) && Array.isArray(r.heads) ? (r.heads as unknown[]).filter((x): x is string => typeof x === "string") : [];
};
/// What station `id` of `ws` said as it answered a read of the lock: kept, written only where it changed.
function keepServes(inner: Inner, ws: string, id: string, serves: boolean, rootOut: boolean, heads: boolean): void {
  const was = servesHeld(inner, ws), out = rootOutHeld(inner, ws), hs = headsHeld(inner, ws);
  if (was.includes(id) === serves && out.includes(id) === rootOut && hs.includes(id) === heads) return;
  const said = (list: string[], yes: boolean) => (yes ? [...list.filter((x) => x !== id), id] : list.filter((x) => x !== id));
  const r = inner.data.record(SERVES, ws);
  inner.data.put(SERVES, ws, { ...(isObject(r) ? r : {}), ready: said(was, serves), rootout: said(out, rootOut), heads: said(hs, heads) });
}

/// Which stations of `ws` this device saw keeping the moved lock of genesis `genesis` (its GET /lock's head of that
/// genesis, or its taking what this device brought), kept beside `lockServes` (`pinned`, with the genesis it is of; one
/// of another genesis, or none, is none): a station of them that keeps no lock now was reset on its own machine
/// (`stillfail lock reset`), and is never brought the lock again by itself (`bringMoved`), only as an owner protects it
/// again (`lock.joinStation`, `stationMoved`). The stations the chain named as it moved held it then, so count as so.
function pinnedHeld(inner: Inner, ws: string, genesis: string): Set<string> {
  const r = get(inner.data.record(SERVES, ws), "pinned");
  return new Set(isObject(r) && r.genesis === genesis && Array.isArray(r.ids) ? (r.ids as unknown[]).filter((x): x is string => typeof x === "string") : []);
}
function keepPinned(inner: Inner, ws: string, genesis: string, ids: readonly string[]): void {
  const was = pinnedHeld(inner, ws, genesis);
  if (ids.every((id) => was.has(id))) return;
  const r = inner.data.record(SERVES, ws);
  inner.data.put(SERVES, ws, { ...(isObject(r) ? r : {}), pinned: { genesis, ids: [...new Set([...was, ...ids])] } });
}
function letPinnedGo(inner: Inner, ws: string): void {
  const r = inner.data.record(SERVES, ws);
  if (!isObject(r) || r.pinned === undefined) return;
  const { pinned: _, ...rest } = r;
  inner.data.put(SERVES, ws, rest);
}
/// Atomically ends a locally held confirmed lock ONLY when Cloud confirmed ending that exact `(genesis, head)` and
/// `held(ws)` still matches it (preserving the general cross-root guard in `chosen()`). Returns `true` when this call
/// performed the transition, or `false` when local state already changed (cleared or moved to a newer head/root).
function endConfirmedLock(inner: Inner, ws: string, genesis: string, headHash: string): boolean {
  const cur = held(inner, ws);
  if (cur?.head?.genesis !== genesis || cur.head.hash !== headHash) return false;
  letPinnedGo(inner, ws);
  inner.data.put("lock", ws, { head: null, entries: [] });
  moved(inner, ws);
  lockSeen(inner).touch(`lock ${ws}`, `draft ${ws}`, "prompts");
  inner.views?.vaultChanged(ws);
  return true;
}

/// Pure O(stations) fast-path detection for `LockView.replacedGenesis`: returns the replacement 64-hex genesis when
/// this device holds an active station-confirmed workspace lock (`was.cloudOnly !== true`, `!disabled`), at least one
/// currently relevant known station (`lockStations ∪ pinnedHeld`) has reported a valid foreign genesis this run (via
/// `GET /lock` or `hello` refusal), and ZERO relevant reachable stations report `oldGenesis` or a conflicting third
/// genesis. Advisory only — automatic reads stay strictly fail-closed, and `lock.adoptNewRoot` requires a face-to-face
/// PAKE proof from a trusted device on the new root before changing pins.
function replacedWorkspaceLock(inner: Inner, ws: string): string | null {
  const was = held(inner, ws);
  if (!was?.head || was.cloudOnly === true || !HEX64.test(was.head.genesis) || !HEX64.test(was.head.hash)) return null;
  const p = inner.workspaces.get(ws)?.own.get("lock") as Part | undefined;
  if (!p || p.heads.size === 0) return null;
  const oldGenesis = was.head.genesis;
  // Scan ONLY currently relevant stations (`lockStations ∪ pinnedHeld`) before calling `fold`.
  const known = new Set([...lockStations(inner, ws), ...pinnedHeld(inner, ws, oldGenesis)]);
  let candidate: string | null = null;
  for (const id of known) {
    if (p.unreachable.has(id)) continue;
    const h = p.heads.get(id);
    if (h === undefined || h === null) continue;
    if (h.genesis === oldGenesis) return null;
    if (!HEX64.test(h.genesis)) continue;
    if (candidate === null) candidate = h.genesis;
    else if (candidate !== h.genesis) return null;
  }
  if (candidate === null || fold(was.entries).disabled) return null;
  return candidate;
}

/// Validates structure & signatures BEFORE hashing any entry (`verifiedWorkspaceChain` first), ensuring `es` is a
/// complete chain for `(ws, expectedGenesis)` ending at `h`.
function validWorkspaceEntriesForRoot(ws: string, expectedGenesis: string, h: Head, es: Entry[], atNow: number): boolean {
  if (!Array.isArray(es) || es.length === 0 || es.length !== h.seq + 1 || h.genesis !== expectedGenesis) return false;
  if (!verifiedWorkspaceChain(ws, es, atNow)) return false;
  return entryHash(es[0]!) === expectedGenesis && entryHash(es[es.length - 1]!) === h.hash;
}

/// Returns the `{ [logGenesis]: headHash }` map for ONLY the personal logs needed to compute the active moved state of
/// `ws` (root log + active bound member logs + any log holding a `ws` statement for `ws`, matching Node
/// `station/src/cloud/state.ts` `needs` and Pion `whole_daemon_lock_http.pion`), excluding stale cached logs of
/// departed members who never posted a workspace statement.
export function movedRootHeads(inner: Inner, ws: string): Record<string, string> {
  const h = held(inner, ws);
  const root = h?.entries ? movedRoot(h.entries) : null;
  if (root === null) return {};
  const force = inForceOf(inner, ws);
  if (force.said !== "on") return {};
  const allLogs = logsOf(inner, ws, false);
  const needs = new Set<string>([root, ...force.f.persons.values()]);
  for (const [genesis, entries] of allLogs) {
    const tag = wsTag(ws, genesis);
    if (entries.some((e) => e.kind === "ws" && str(get(e.body, "t")) === tag)) {
      needs.add(genesis);
    }
  }
  const out: Record<string, string> = {};
  for (const genesis of needs) {
    const entries = allLogs.get(genesis);
    if (!entries || entries.length === 0 || !HEX64.test(genesis)) continue;
    out[genesis] = hashOf(entries[entries.length - 1]!);
  }
  return out;
}

type AdoptProbe =
  | { id: string; kind: "head"; head: Head; entries: Entry[] | null; serves: string[] }
  | { id: string; kind: "empty" }
  | { id: string; kind: "unreachable" };

function stationNamesOf(inner: Inner, ws: string, ids: readonly string[]): string {
  const listed = arr(get(view(inner, ws), "stations"));
  return ids
    .map((id) => str(listed.find((s) => s.id === id)?.name) || id.slice(0, 8))
    .join(t("core-misc.lock.listSep"));
}

/// Freshly live-probes all known workspace stations (`lockStations ∪ pinnedHeld`), clearing cached `p.refused` so even
/// refusing stations perform a live round-trip and reading each refusal's head directly from its own `CoreError.data`.
/// Fails closed if any station holds `oldGenesis` (`lock_old_root_alive`, naming the station(s) to reset), if any
/// station reports a conflicting third genesis (`lock_refused`), or if zero stations report `expectedGenesis`.
function probeStationsForAdopt(inner: Inner, ws: string, oldGenesis: string, expectedGenesis: string): Effect.Effect<AdoptProbe[], CoreError> {
  return Effect.gen(function* () {
    const p = part(inner, ws);
    const allProbe = [...new Set([...lockStations(inner, ws), ...pinnedHeld(inner, ws, oldGenesis)])];
    if (allProbe.length === 0) {
      return yield* Effect.fail(new CoreError("lock_station_offline", t("core-misc.lock.adoptNoStations")));
    }
    const probed: AdoptProbe[] = yield* Effect.forEach(
      allProbe,
      (id) =>
        Effect.gen(function* () {
          p.refused.delete(id);
          const res = yield* Effect.timeoutOption(
            Effect.result(inner.stations.requests.call(new StationAddr(ws, id), "GET", "/lock", null, { quiet: true, dial: true })),
            ASKED_MS,
          );
          if (res._tag === "None") {
            p.unreachable.add(id);
            return { id, kind: "unreachable" as const };
          }
          if (res.value._tag === "Success") {
            const classified = classifyLockHead(res.value.success);
            if (classified.kind === "empty") {
              p.unreachable.delete(id);
              p.heads.set(id, null);
              return { id, kind: "empty" as const };
            }
            if (classified.kind === "head") {
              p.unreachable.delete(id);
              p.heads.set(id, classified.head);
              const serves = arr(get(res.value.success, "serves")).filter((x): x is string => typeof x === "string");
              return { id, kind: "head" as const, head: classified.head, entries: arr(get(res.value.success, "entries")) as Entry[], serves };
            }
            p.unreachable.add(id);
            return { id, kind: "unreachable" as const };
          }
          const saidHead = readHead(get(res.value.failure.data, "head"));
          if (saidHead !== null && HEX64.test(saidHead.genesis) && HEX64.test(saidHead.hash) && saidHead.seq >= 0) {
            p.unreachable.delete(id);
            return { id, kind: "head" as const, head: saidHead, entries: null, serves: [] };
          }
          p.unreachable.add(id);
          return { id, kind: "unreachable" as const };
        }),
      { concurrency: "unbounded" },
    );
    touch(inner, ws);
    const oldHolding = probed.filter((r) => r.kind === "head" && r.head.genesis === oldGenesis).map((r) => r.id);
    if (oldHolding.length > 0) {
      return yield* Effect.fail(new CoreError("lock_old_root_alive", t("core-misc.lock.adoptOldRootAlive", { names: stationNamesOf(inner, ws, oldHolding) }), 409));
    }
    if (probed.some((r) => r.kind === "head" && r.head.genesis !== expectedGenesis)) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
    }
    if (!probed.some((r) => r.kind === "head" && r.head.genesis === expectedGenesis)) {
      return yield* Effect.fail(new CoreError("lock_station_offline", t("core-misc.lock.adoptStationMissing")));
    }
    return probed;
  });
}

/// Starts PAKE-anchored recovery (`lock.adoptNewRoot`) for an offline device pinned to an active confirmed workspace
/// lock whose stations were reset (`stillfail lock reset`) and re-opened on `expectedGenesis`:
/// - Does NOT replace the local pin on its own (Cloud and stations cannot self-certify a new genesis).
/// - Live-probes stations to confirm zero stations still hold `oldGenesis` and at least one station holds `expectedGenesis`.
/// - Reads Cloud `GET /v1/workspaces/:ws/lock` strictly as an untrusted hint to discover candidate approving app devices
///   (verifying structure, signatures, and non-disabled state first).
/// - Starts a PAKE pairing try (`pairs.beginAdoptRoot`) with a minimal `later` hello; only after the user types the
///   6-digit PAKE code from a trusted device on `expectedGenesis` does `commitAdoptedRoot` atomically swap the pin.
function adoptNewRoot(inner: Inner, sub: string, ws: string, expectedGenesis: string): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    if (inner.provider.kind !== "stillfail") return yield* Effect.fail(CoreError.invalid("workspace locks are not available for this provider"));
    if (!HEX64.test(expectedGenesis)) return yield* Effect.fail(CoreError.invalid("expectedGenesis must be a 64-character lowercase hex hash"));
    const was = held(inner, ws);
    if (!was?.head || was.cloudOnly === true || fold(was.entries).disabled || !HEX64.test(was.head.genesis) || !HEX64.test(was.head.hash)) {
      return yield* Effect.fail(CoreError.invalid("no active confirmed workspace lock to replace"));
    }
    if (was.head.genesis === expectedGenesis) {
      return { adopted: false, genesis: expectedGenesis, head: was.head };
    }
    const oldGenesis = was.head.genesis;
    const oldHash = was.head.hash;
    const probed = yield* probeStationsForAdopt(inner, ws, oldGenesis, expectedGenesis);
    const cloudGot = yield* Effect.timeoutOption(
      Effect.result(inner.provider.request(sub, "GET", `/v1/workspaces/${encodeURIComponent(ws)}/lock`, null, null)),
      ASKED_MS,
    );
    if (cloudGot._tag !== "Some" || cloudGot.value._tag !== "Success") {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch")));
    }
    const cloudClassified = classifyLockHead(cloudGot.value.success);
    if (cloudClassified.kind !== "head" || cloudClassified.head.genesis !== expectedGenesis) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
    }
    const cloudEntries = arr(get(cloudGot.value.success, "entries")) as Entry[];
    if (!validWorkspaceEntriesForRoot(ws, expectedGenesis, cloudClassified.head, cloudEntries, now(inner)) || fold(cloudEntries).disabled) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
    }
    const isMoved = movedRoot(cloudEntries) !== null;
    const p = part(inner, ws);
    const base = p.base ?? bases.get(inner) ?? (yield* Effect.orElseSucceed(inner.deviceId(), () => null));
    const leftHints = probed.flatMap((r) => (r.kind === "head" && r.head.genesis === expectedGenesis && r.entries === null ? (p.left.get(r.id) ?? []) : []));
    const fCloud = fold(cloudEntries);
    const chainHints = [...fCloud.devices.values()]
      .filter((d) => {
        if (d.kind !== "app" || typeof d.sign_key !== "string") return false;
        // On a moved workspace, `fCloud` is the frozen pre-move chain (a member promoted to admin after the move still
        // shows `role: "member"` there), so keep all pre-move signing apps as pure discovery hints; live role checking
        // runs on the approver post-PAKE (`adoptRootLaterOf`/`approve`) and in `commitAdoptedRoot` when admitting.
        if (isMoved) return true;
        const r = fCloud.members.get(d.sub)?.role;
        return d.sub === sub || r === "owner" || r === "admin";
      })
      .map((d) => d.id);
    const personalHints = isMoved
      ? inner.adb.personal().approvers(sub).map((d) => d.id)
      : [];
    // On a moved workspace where admitting stations exist (`leftHints` empty), discover current live approver app
    // devices (including admins who replaced their phone after the move) read-only from the admitting stations'
    // verified moved logs & bodies, without writing any local pin or cache before PAKE succeeds.
    const movedLiveHints: string[] = [];
    if (isMoved) {
      const admitting = probed.filter(
        (r): r is Extract<AdoptProbe, { kind: "head" }> =>
          r.kind === "head"
          && r.head.genesis === expectedGenesis
          && r.entries !== null
          && (r.serves.includes("heads") || (r.serves.includes("bodies") && r.serves.includes("logs"))),
      );
      if (admitting.length > 0) {
        const fetched = yield* Effect.forEach(
          admitting,
          (r) =>
            Effect.timeoutOption(
              givenOf(inner, ws, r.id, {
                heads: r.serves.includes("heads"),
                bodies: r.serves.includes("bodies"),
                logs: r.serves.includes("logs"),
                always: true,
                fresh: true,
              }),
              ASKED_MS,
            ),
          { concurrency: "unbounded" },
        );
        const hintLogs = new Map<string, { entries: Entry[]; aside: Entry[] }>();
        const mergeHintLog = (entries: readonly Entry[]) => {
          if (entries.length === 0 || entries.length > CHAIN_MOST) return;
          const first = entries[0]!;
          const who = get(first.body, "sub");
          if (first.kind !== "genesis" || typeof who !== "string") return;
          let genesis: string;
          try {
            genesis = hashOf(first);
          } catch {
            return;
          }
          if (!HEX64.test(genesis)) return;
          const curLog = hintLogs.get(genesis) ?? { entries: [], aside: [] };
          try {
            const kept = keep(curLog, entries as Entry[], personRules(who, genesis));
            hintLogs.set(genesis, { entries: kept.kept.entries, aside: kept.kept.aside });
          } catch {}
        };
        const ownPinnedHint = inner.adb.personal().pinnedOf(sub);
        if (ownPinnedHint.length > 0) mergeHintLog(ownPinnedHint);
        for (const item of fetched) {
          if (item._tag !== "Some") continue;
          for (const c of item.value.logs) mergeHintLog(arr(get(c, "entries")) as Entry[]);
        }
        const chainsForHint = new Map<string, readonly Entry[]>();
        const storedForHint = new Map<string, readonly Entry[]>();
        for (const [g, l] of hintLogs) {
          chainsForHint.set(g, l.entries);
          storedForHint.set(g, [...l.entries, ...l.aside]);
        }
        const seenHintBodies = new Set<string>();
        const bodiesForHint: unknown[] = [];
        for (const item of fetched) {
          if (item._tag !== "Some") continue;
          for (const b of item.value.bodies) {
            const br = bodyRefused(ws, b, storedForHint, hashOf);
            if (br.hash === null || br.why !== null || seenHintBodies.has(br.hash)) continue;
            seenHintBodies.add(br.hash);
            bodiesForHint.push(b);
          }
        }
        const atHint = now(inner);
        const effHint = inForce(ws, cloudEntries, chainsForHint, bodiesForHint, inner.host.nowMs());
        if (effHint.said === "on") {
          for (const d of allFoldedDevices(effHint.f)) {
            const liveDev = live(d, atHint);
            if (!liveDev || liveDev.kind !== "app") continue;
            const r = effHint.f.members.get(liveDev.sub)?.role;
            if (liveDev.sub === sub || r === "owner" || r === "admin") movedLiveHints.push(liveDev.id);
          }
        }
      }
    }
    const approvers = [...new Set([...leftHints, ...movedLiveHints, ...personalHints, ...chainHints])].filter((id) => id !== base && HEX64.test(id));
    if (approvers.length === 0) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
    }
    yield* pairs.beginAdoptRoot(inner, ws, expectedGenesis, oldGenesis, oldHash, approvers);
    return { started: true, genesis: expectedGenesis, approvers };
  });
}

export type AdoptTargetHead = Head & { movedRoots?: Record<string, string> };

/// Atomically commits a PAKE-verified replacement workspace lock root (`client/core-ts/src/views/pair.ts` `approvedNow`),
/// ONLY after a trusted device `approvedBy` proved possession of the 6-digit PAKE code and committed `targetHead`:
/// - Never mutates any personal lock or admits devices (root confirmation alone; unadmitted devices then use standard
///   `lock.pair` / `adb.personalJoin` on the newly pinned root).
/// - Live-probes stations under `p.turn` (failing closed if any station holds `oldGenesis`, conflicts, or none holds
///   `expectedGenesis`).
/// - Fetches Cloud `GET /v1/workspaces/:ws/lock` (extending linearly from admitted station entries if longer, rejecting
///   any verified `disable`) and locally verifies signatures (`validWorkspaceEntriesForRoot`).
/// - Cryptographically binds `targetHead` (from PAKE `approvedBy`) AND every live station head on `expectedGenesis` to
///   lie on `bestEntries` (zero Cloud truncation / revocation rollback).
/// - On unmoved locks, verifies `approvedBy` is an active authorized signing app on `bestEntries`.
/// - On moved locks where admitting stations serve logs/bodies (Node or Pion `/lock/heads`+`/lock/given`), fetches &
///   cryptographically verifies logs + bodies (`bodyRefused(...).why === null` and `lackingOf === []`), binds every
///   `(logGenesis, headHash)` in `targetHead.movedRoots` using the actually persisted `personal.pinnedOf(sub)` for
///   `ownRoot`, verifies `inForce.said === "on"` with active `approvedBy` and active `base` (`sub === localSub`), and
///   atomically persists `lockLogs` & `lockBodies` so Pion-only moved workspaces never stall in `waiting`.
/// - Re-checks `isStillActive()`, `held(ws)`, live station targets, final `agreedStations.length > 0`, fresh `p.heads`,
///   and persisted own personal-lock head synchronously with ZERO `yield`s before writing.
export function commitAdoptedRoot(
  inner: Inner,
  sub: string,
  ws: string,
  expectedGenesis: string,
  oldGenesis: string,
  oldHash: string,
  approvedBy: string,
  targetHead: AdoptTargetHead,
  opts?: { isStillActive?: () => boolean },
): Effect.Effect<void, CoreError> {
  const p = part(inner, ws);
  return p.turn.withPermits(1)(Effect.gen(function* () {
    if (
      !HEX64.test(expectedGenesis)
      || targetHead.genesis !== expectedGenesis
      || !HEX64.test(targetHead.hash)
      || !Number.isSafeInteger(targetHead.seq)
      || targetHead.seq < 0
    ) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
    }
    const probed = yield* probeStationsForAdopt(inner, ws, oldGenesis, expectedGenesis);
    const cloudGot = yield* Effect.timeoutOption(
      Effect.result(inner.provider.request(sub, "GET", `/v1/workspaces/${encodeURIComponent(ws)}/lock`, null, null)),
      ASKED_MS,
    );
    if (cloudGot._tag !== "Some" || cloudGot.value._tag !== "Success") {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch")));
    }
    const cloudClassified = classifyLockHead(cloudGot.value.success);
    if (cloudClassified.kind !== "head" || cloudClassified.head.genesis !== expectedGenesis) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
    }
    const cloudEntries = arr(get(cloudGot.value.success, "entries")) as Entry[];
    const atNow = now(inner);
    if (!validWorkspaceEntriesForRoot(ws, expectedGenesis, cloudClassified.head, cloudEntries, atNow) || fold(cloudEntries).disabled) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
    }
    let bestHead: Head = cloudClassified.head;
    let bestEntries: Entry[] = cloudEntries;
    for (const r of probed) {
      if (r.kind !== "head" || r.entries === null || r.entries.length === 0) continue;
      if (!validWorkspaceEntriesForRoot(ws, expectedGenesis, r.head, r.entries, atNow)) continue;
      if (fold(r.entries).disabled) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
      }
      if (r.entries.length > bestEntries.length && entryHash(r.entries[bestHead.seq]!) === bestHead.hash) {
        bestHead = r.head;
        bestEntries = r.entries;
      }
    }
    // Every live station head on `expectedGenesis` AND the PAKE-authenticated `targetHead` from `approvedBy` MUST lie on
    // `bestEntries` so Cloud can never withhold revocations or present a stale/divergent chain.
    if (targetHead.seq >= bestEntries.length || entryHash(bestEntries[targetHead.seq]!) !== targetHead.hash) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
    }
    for (const r of probed) {
      if (r.kind !== "head" || r.head.genesis !== expectedGenesis) continue;
      if (r.head.seq >= bestEntries.length || entryHash(bestEntries[r.head.seq]!) !== r.head.hash) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
      }
    }
    const base = p.base ?? bases.get(inner) ?? inner.meshNow()?.deviceId() ?? null;
    if (base === null) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
    }
    let verifiedMovedLogs: { genesis: string; entries: Entry[]; aside?: Entry[] }[] | null = null;
    let verifiedMovedBodies: unknown[] | null = null;
    let verifiedOwnSnap: { root: string | null; head: string | null } | null = null;
    if (movedRoot(bestEntries) === null) {
      const f = fold(bestEntries);
      const byDev = live(f.devices.get(approvedBy), atNow);
      const byRole = byDev ? f.members.get(byDev.sub)?.role : undefined;
      if (!byDev || byDev.kind !== "app" || typeof byDev.sign_key !== "string" || (byDev.sub !== sub && byRole !== "owner" && byRole !== "admin")) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
      }
    } else {
      // Moved workspace: require PAKE `movedRoots` commitment. Fetch admitting Node/Pion logs & bodies first so any
      // valid station-served `ownRoot` entry newer than both approver and local pin is ALSO enforced as a minimum
      // head on `ownPinned` (via monotonic `personal.refresh`). When `admitting.length === 0` (unadmitted device on
      // `newGenesis`), wipe stale moved logs/bodies and swap ONLY the workspace chain pin so the device lands in the
      // exact same baseline `waiting` state as a brand-new device joining `newGenesis` (relying on standard `lock.pair`
      // / `adb.personalJoin` and honest-station sync, without introducing a separate persistent floor state machine).
      const movedRoots = targetHead.movedRoots;
      if (!isObject(movedRoots) || Object.keys(movedRoots).length === 0) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
      }
      for (const [g, minHead] of Object.entries(movedRoots)) {
        if (!HEX64.test(g) || typeof minHead !== "string" || !HEX64.test(minHead)) {
          return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
        }
      }
      const admitting = probed.filter(
        (r): r is Extract<AdoptProbe, { kind: "head" }> =>
          r.kind === "head"
          && r.head.genesis === expectedGenesis
          && r.entries !== null
          && (r.serves.includes("heads") || (r.serves.includes("bodies") && r.serves.includes("logs"))),
      );
      const fetched = admitting.length > 0
        ? yield* Effect.forEach(
            admitting,
            (r) =>
              Effect.timeoutOption(
                givenOf(inner, ws, r.id, {
                  heads: r.serves.includes("heads"),
                  bodies: r.serves.includes("bodies"),
                  logs: r.serves.includes("logs"),
                  always: true,
                  fresh: true,
                }),
                ASKED_MS,
              ),
            { concurrency: "unbounded" },
          )
        : [];
      const stationOwnHead = (root: string | null): string | null => {
        if (root === null) return null;
        let ownState: { entries: Entry[]; aside: Entry[] } = { entries: [], aside: [] };
        for (const item of fetched) {
          if (item._tag !== "Some") continue;
          for (const c of item.value.logs) {
            const entries = arr(get(c, "entries")) as Entry[];
            if (entries.length === 0 || entries.length > CHAIN_MOST) continue;
            const first = entries[0]!;
            if (first.kind !== "genesis" || get(first.body, "sub") !== sub) continue;
            let g: string;
            try {
              g = hashOf(first);
            } catch {
              continue;
            }
            if (g !== root) continue;
            try {
              const kept = keep(ownState, entries, personRules(sub, root));
              ownState = { entries: kept.kept.entries, aside: kept.kept.aside };
            } catch {}
          }
        }
        return ownState.entries.length > 0 ? hashOf(ownState.entries[ownState.entries.length - 1]!) : null;
      };
      const requiredOwnHeads = (root: string | null): string[] => {
        if (root === null) return [];
        const req = new Set<string>();
        if (movedRoots[root] !== undefined) req.add(movedRoots[root]!);
        const stHead = stationOwnHead(root);
        if (stHead !== null) req.add(stHead);
        return [...req];
      };
      const personal = inner.adb.personal();
      const ownRootInitial = personal.root(sub);
      const initialReqs = requiredOwnHeads(ownRootInitial);
      if (initialReqs.some((h) => !personal.pinnedOf(sub).some((e) => hashOf(e) === h))) {
        yield* Effect.result(personal.refresh(sub, undefined, personal.asked()));
      }
      const ownRoot = personal.root(sub);
      const ownPinned = personal.pinnedOf(sub);
      const finalReqs = requiredOwnHeads(ownRoot);
      if (finalReqs.some((h) => !ownPinned.some((e) => hashOf(e) === h))) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.personal.unknown"), 409));
      }
      verifiedOwnSnap = { root: ownRoot, head: ownPinned.length > 0 ? hashOf(ownPinned[ownPinned.length - 1]!) : null };
      if (admitting.length > 0) {
        const mergedLogs = new Map<string, { entries: Entry[]; aside: Entry[] }>();
        const mergeCandidateLog = (entries: readonly Entry[]) => {
          if (entries.length === 0 || entries.length > CHAIN_MOST) return;
          const first = entries[0]!;
          const who = get(first.body, "sub");
          if (first.kind !== "genesis" || typeof who !== "string") return;
          let genesis: string;
          try {
            genesis = hashOf(first);
          } catch {
            return;
          }
          if (!HEX64.test(genesis) || genesis === ownRoot) return;
          const wasLog = mergedLogs.get(genesis) ?? { entries: [], aside: [] };
          try {
            const kept = keep(wasLog, entries as Entry[], personRules(who, genesis));
            mergedLogs.set(genesis, { entries: kept.kept.entries, aside: kept.kept.aside });
          } catch {}
        };
        for (const item of fetched) {
          if (item._tag !== "Some") continue;
          for (const c of item.value.logs) {
            mergeCandidateLog(arr(get(c, "entries")) as Entry[]);
          }
        }
        // Build `chainsForForce` using the EXACT persisted `ownPinned` for `ownRoot` plus `mergedLogs` for all others,
        // so verified state is 100% identical to what `inForceOf` and cold-restart will read after commit.
        const chainsForForce = new Map<string, readonly Entry[]>();
        const storedChains = new Map<string, readonly Entry[]>();
        for (const [g, l] of mergedLogs) {
          chainsForForce.set(g, l.entries);
          storedChains.set(g, [...l.entries, ...l.aside]);
        }
        if (ownRoot !== null && ownPinned.length > 0) {
          chainsForForce.set(ownRoot, ownPinned);
          storedChains.set(ownRoot, ownPinned);
        }
        for (const [g, minHead] of Object.entries(movedRoots)) {
          const entries = chainsForForce.get(g);
          if (!entries || !entries.some((e) => hashOf(e) === minHead)) {
            return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
          }
        }
        // Keep only valid bodies committed by verified `ws { t, h }` log entries (`bodyRefused(...).why === null`),
        // and require `lackingOf === []` so no referenced workspace statement body is missing.
        const seenBodies = new Set<string>();
        const bodiesForForce: unknown[] = [];
        for (const item of fetched) {
          if (item._tag !== "Some") continue;
          for (const b of item.value.bodies) {
            const br = bodyRefused(ws, b, storedChains, hashOf);
            if (br.hash === null || br.why !== null || seenBodies.has(br.hash)) continue;
            seenBodies.add(br.hash);
            bodiesForForce.push(b);
          }
        }
        if (lackingOf(ws, chainsForForce, (h) => seenBodies.has(h)).length > 0) {
          return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptCloudMismatch"), 409));
        }
        const eff = inForce(ws, bestEntries, chainsForForce, bodiesForForce, inner.host.nowMs());
        if (eff.said !== "on") {
          return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
        }
        const allDevs = allFoldedDevices(eff.f);
        const byOk = allDevs.some((cand) => {
          if (cand?.id !== approvedBy) return false;
          const ld = live(cand, atNow);
          if (!ld || ld.kind !== "app") return false;
          const byRole = eff.f.members.get(ld.sub)?.role;
          return ld.sub === sub || byRole === "owner" || byRole === "admin";
        });
        if (!byOk) {
          return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
        }
        const baseOk = allDevs.some((cand) => {
          if (cand?.id !== base) return false;
          const ld = live(cand, atNow);
          return ld !== undefined && ld.sub === sub;
        });
        if (!baseOk) {
          return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
        }
        verifiedMovedLogs = [...mergedLogs.entries()].map(([genesis, l]) => ({
          genesis,
          entries: l.entries,
          ...(l.aside.length > 0 ? { aside: l.aside } : {}),
        }));
        verifiedMovedBodies = bodiesForForce;
      } else if (ownRoot !== null && ownPinned.length > 0) {
        // Ensure a withholding station cannot drop other members' `movedRoots` logs or bodies while still letting
        // an already-admitted device evaluate to `said === "on"` locally.
        const ownOnly = new Map<string, readonly Entry[]>([[ownRoot, ownPinned]]);
        const effOwn = inForce(ws, bestEntries, ownOnly, [], inner.host.nowMs());
        if (
          effOwn.said === "on"
          && allFoldedDevices(effOwn.f).some((cand) => cand?.id === base && live(cand, atNow)?.sub === sub)
          && (Object.keys(movedRoots).some((g) => g !== ownRoot) || lackingOf(ws, ownOnly, () => false).length > 0)
        ) {
          return yield* Effect.fail(new CoreError("lock_station_offline", t("core-misc.lock.adoptStationMissing")));
        }
      }
    }
    // Zero-TOCTOU atomic commit: re-check pairing liveness, `held(ws)`, live station targets, final `agreedStations`,
    // fresh `p.heads`, and persisted own personal-lock head synchronously with ZERO `yield`s before writing.
    if (opts?.isStillActive && !opts.isStillActive()) {
      return yield* Effect.fail(new CoreError("pair_ended", t("core-misc.lock.pairGone")));
    }
    const cur = held(inner, ws);
    if (
      cur?.head?.genesis !== oldGenesis
      || cur.head.hash !== oldHash
      || cur.cloudOnly === true
      || fold(cur.entries).disabled
    ) {
      return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.changedMeanwhile", { what: t("core-misc.lock.reason.adoptNewRoot") }), 409));
    }
    if (verifiedOwnSnap !== null) {
      const personalNow = inner.adb.personal();
      const ownPinnedNow = personalNow.pinnedOf(sub);
      const ownHeadNow = ownPinnedNow.length > 0 ? hashOf(ownPinnedNow[ownPinnedNow.length - 1]!) : null;
      if (personalNow.root(sub) !== verifiedOwnSnap.root || ownHeadNow !== verifiedOwnSnap.head) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.changedMeanwhile", { what: t("core-misc.lock.reason.adoptNewRoot") }), 409));
      }
    }
    const probedIds = new Set(probed.map((r) => r.id));
    const currentTargets = [...new Set([...lockStations(inner, ws), ...pinnedHeld(inner, ws, oldGenesis)])];
    const newlyOld: string[] = [];
    const agreedStations: string[] = [];
    for (const id of currentTargets) {
      if (!probedIds.has(id)) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.changedMeanwhile", { what: t("core-misc.lock.reason.adoptNewRoot") }), 409));
      }
      if (p.unreachable.has(id)) continue;
      const liveH = p.heads.get(id);
      if (liveH === undefined || liveH === null) continue;
      if (liveH.genesis === oldGenesis) {
        newlyOld.push(id);
      } else if (liveH.genesis !== expectedGenesis || liveH.seq >= bestEntries.length || entryHash(bestEntries[liveH.seq]!) !== liveH.hash) {
        return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.adoptConflict"), 409));
      } else {
        agreedStations.push(id);
      }
    }
    if (newlyOld.length > 0) {
      return yield* Effect.fail(new CoreError("lock_old_root_alive", t("core-misc.lock.adoptOldRootAlive", { names: stationNamesOf(inner, ws, newlyOld) }), 409));
    }
    if (agreedStations.length === 0) {
      return yield* Effect.fail(new CoreError("lock_station_offline", t("core-misc.lock.adoptStationMissing")));
    }
    letPinnedGo(inner, ws);
    clearResetGenesis(inner, ws);
    clearUncertainOpen(inner, ws, oldGenesis);
    inner.data.put("lockLogs", ws, verifiedMovedLogs !== null && verifiedMovedLogs.length > 0 ? { logs: verifiedMovedLogs } : undefined);
    inner.data.put("lockBodies", ws, verifiedMovedBodies !== null && verifiedMovedBodies.length > 0 ? { bodies: verifiedMovedBodies } : undefined);
    inner.data.put("lockPending", ws, undefined);
    p.force = null;
    p.plan = null;
    p.left.clear();
    p.leftApps.clear();
    p.waitingAt.clear();
    p.leftFirst.clear();
    p.approved = false;
    p.behind.clear();
    p.shown.clear();
    p.carried.clear();
    p.handled.clear();
    p.tries.clear();
    p.again.clear();
    p.unreachable.clear();
    for (const e of bestEntries) p.shown.add(hashOf(e));
    inner.data.put("lock", ws, { head: bestHead, entries: bestEntries, ...(cur.seen ? { seen: cur.seen } : {}) });
    keepPinned(inner, ws, expectedGenesis, agreedStations);
    keepSafe(inner, ws);
    inner.syncWorkspaceAuth?.(ws);
    vaultCome(inner, ws);
    moved(inner, ws);
    lockSeen(inner).touch(`lock ${ws}`, `draft ${ws}`, "prompts");
    inner.views?.vaultChanged(ws);
    inner.runner.fork(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "lock read after adoptNewRoot" }));
  }));
}
/// Returns `true` iff `entries`'s live `inForceOf` state is complete (known `said !== "waiting"`, zero `lackingOf`
/// missing statement bodies across known workspace logs, every active `owner`/`admin`'s bound personal log held
/// locally), names >= 1 station, and EVERY in-force station is present in `receipts` (verified for `(ws, id, genesis)`).
function movedRosterCovered(
  inner: Inner,
  ws: string,
  entries: readonly Entry[],
  receipts: ReadonlySet<string>,
): boolean {
  if (receipts.size === 0) return false;
  const f = inForceOf(inner, ws, entries);
  if (f.said === "waiting" || f.f.stations.size === 0 || ![...f.f.stations.keys()].every((id) => receipts.has(id))) return false;
  const chains = logsOf(inner, ws, false);
  const kept = new Set<string>();
  for (const b of bodiesHeld(inner, ws)) {
    const h = bodyHash(b);
    if (h !== null) kept.add(h);
  }
  if (lackingOf(ws, chains, (h) => kept.has(h)).length > 0) return false;
  for (const [mSub, member] of f.f.members) {
    if (member.role === "owner" || member.role === "admin") {
      const pRoot = f.f.persons.get(mSub);
      if (typeof pRoot === "string" && !chains.has(pRoot)) return false;
    }
  }
  return true;
}
const HEX64 = /^[0-9a-f]{64}$/;

/// What a station's `reset` says of a linear lock of `genesis` it keeps none of: its receipt for that lock (`receipt`);
/// none (`none`: a station from before receipts, or one that holds a true receipt of its own for an earlier lock it was
/// reset of, kept until it pins another, which says nothing of this one); else `forged` (no receipt's shape, another
/// workspace's or station's, or a signature that does not hold).
function linearReset(ws: string, station: string, genesis: string, raw: unknown): { receipt: LockResetReceipt } | "none" | "forged" {
  if (raw == null) return "none";
  const receipt = verifyLockResetReceipt(ws, station, genesis, raw);
  if (receipt !== null) return { receipt };
  const r = parseLockResetReceipt(raw);
  return r !== null && r.ws === ws && r.station === station && r.genesis !== genesis && verifyLockResetReceipt(ws, station, r.genesis, raw) !== null ? "none" : "forged";
}
/// Strict head classifier shared across `readLockOnce`, `open()` probes, and `#allCloudNamedReset`:
/// explicit `head: null` is `"empty"`, a complete valid `Head` (`seq >= 0` with 64-hex `hash` and `genesis`) is
/// `"head"`, and missing/malformed `head` (negative seq, empty/non-hex hash or genesis) is `"unknown"`.
function classifyLockHead(v: unknown): { kind: "empty" } | { kind: "head"; head: Head } | { kind: "unknown" } {
  if (!isObject(v) || !("head" in v)) return { kind: "unknown" };
  if (v.head === null) return { kind: "empty" };
  const h = readHead(v.head);
  return h !== null && h.seq >= 0 && HEX64.test(h.hash) && HEX64.test(h.genesis)
    ? { kind: "head", head: h }
    : { kind: "unknown" };
}
/// Tracks geneses committed by `open()` that have an in-flight, interrupted, or uncertain/timed-out station POST,
/// persisted durably beside `lockServes` BEFORE sending any station POST so neither direct cleanup nor 409-retry can
/// auto-DELETE a genesis whose station POST outcome is not proven terminally refused.
function isUncertainOpen(inner: Inner, ws: string, genesis: string): boolean {
  const u = get(inner.data.record(SERVES, ws), "uncertainOpens");
  return Array.isArray(u) && u.includes(genesis);
}
function markUncertainOpen(inner: Inner, ws: string, genesis: string): void {
  const r = inner.data.record(SERVES, ws);
  const obj = isObject(r) ? r : {};
  const prev = Array.isArray(obj.uncertainOpens) ? (obj.uncertainOpens as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const reset = resetGenesisHeld(inner, ws);
  const dropReset = reset !== null && reset.genesis === genesis;
  if (prev.includes(genesis) && !dropReset) return;
  const nextUncertain = prev.includes(genesis) ? prev : [...prev.slice(-63), genesis];
  const next: Record<string, unknown> = { ...obj, uncertainOpens: nextUncertain };
  // Atomically invalidate any prior cleanup credential for the same genesis before re-posting to stations.
  if (dropReset) delete next.resetGenesis;
  inner.data.put(SERVES, ws, next);
}
function clearUncertainOpen(inner: Inner, ws: string, genesis: string): void {
  const r = inner.data.record(SERVES, ws);
  if (!isObject(r) || !Array.isArray(r.uncertainOpens) || !r.uncertainOpens.includes(genesis)) return;
  const nextUncertain = (r.uncertainOpens as unknown[]).filter((x): x is string => typeof x === "string" && x !== genesis);
  const next: Record<string, unknown> = { ...r };
  if (nextUncertain.length > 0) next.uncertainOpens = nextUncertain;
  else delete next.uncertainOpens;
  inner.data.put(SERVES, ws, next);
}
/// Exact `(genesis, head)` of a workspace lock that THIS device is authorized to conditionally DELETE on `409 lock_exists`
/// (binding the exact head version that produced the reset/refusal evidence so a newer same-root head on Cloud is never deleted).
/// `allowOther` is true ONLY for definite-refusal seq-0 `open()` cleanups where stations hold a different genesis.
function resetGenesisHeld(inner: Inner, ws: string): { genesis: string; head: string; allowOther: boolean } | null {
  const g = get(inner.data.record(SERVES, ws), "resetGenesis");
  if (isObject(g) && typeof g.genesis === "string" && HEX64.test(g.genesis) && typeof g.head === "string" && HEX64.test(g.head)) {
    return { genesis: g.genesis, head: g.head, allowOther: g.allowOther === true };
  }
  return null;
}
function keepResetGenesis(inner: Inner, ws: string, genesis: string, head: string, allowOther = false): void {
  if (!HEX64.test(genesis) || !HEX64.test(head) || isUncertainOpen(inner, ws, genesis)) return;
  const cur = resetGenesisHeld(inner, ws);
  if (cur !== null && cur.genesis === genesis && cur.head === head && cur.allowOther === allowOther) return;
  const r = inner.data.record(SERVES, ws);
  inner.data.put(SERVES, ws, { ...(isObject(r) ? r : {}), resetGenesis: allowOther ? { genesis, head, allowOther: true } : { genesis, head } });
}
function clearResetGenesis(inner: Inner, ws: string): void {
  const r = inner.data.record(SERVES, ws);
  if (!isObject(r) || r.resetGenesis === undefined) return;
  const { resetGenesis: _, ...rest } = r;
  inner.data.put(SERVES, ws, rest);
}
/// Unified eligibility predicate for 409-retry cleanup DELETE: requires a matching `(genesis, head)` `resetGenesis`
/// credential AND proof that `cloudHead.genesis` is NOT marked uncertain in `uncertainOpens`.
function canRetryResetDelete(inner: Inner, ws: string, cloudHead: Head): { genesis: string; head: string; allowOther: boolean } | null {
  if (isUncertainOpen(inner, ws, cloudHead.genesis)) return null;
  const resetRec = resetGenesisHeld(inner, ws);
  if (resetRec === null || resetRec.genesis !== cloudHead.genesis || resetRec.head !== cloudHead.hash) return null;
  return resetRec;
}
/// Whether a removal of the root's person said here names the root's log (lock-statements.ts `cancelsOf`): only where
/// every station the state in force names said `rootout` (a reader from before reads it as nothing, so one of them
/// would make another state); else it names what it named before, the act as it was (refused: it would not do what
/// it means).
function rootOutServed(inner: Inner, ws: string): boolean {
  const said = new Set(rootOutHeld(inner, ws));
  const stations = [...stateOf(inner, ws).stations.keys()];
  return stations.length > 0 && stations.every((id) => said.has(id));
}

/// What holds back the handover of `ws`'s chain `entries` by `sub`'s device besides the stations (`stationsWaited`),
/// saying nothing to anyone (the user, 2026-11-14: 无感迁移, nobody told to update; `handOverState`'s `held` names them
/// for the tests): this device itself, by the build it says to the stations (`ownBuild`, `0.1.0` where it says none),
/// not able (`ableBuild`: it moves the chain, and a station of a moved workspace tells a device under MOVED_FROM_BUILD to
/// update, station/src/mesh/serve.ts `movedTooOld`; the lead, 2026-11-14: builds between this code's and
/// MOVED_FROM_BUILD have it and must move nothing), and of a chain binding more than LOGS_BEFORE logs not from
/// LOGS_ANY_FROM_BUILD (`ableLarge`: such a moved workspace's stations tell a core under it to update). How many members
/// a chain binds holds nothing back (2026-11-15: a device keeps every log its stations give, `keepLogs`). A member with only a web page holds nothing back (the owner, 2026-11-13: 「开了安全模式那就需要 app」, web
/// pages not waited for): the chain as it moved carries their page until its `exp`, after which it is one nobody can
/// approve there and says to install an app (`needsAppIn`), their first app coming in as a newcomer's. The
/// handover writes nothing in anyone's log (no `writer`, no bound on the root's log's length). No other app device is
/// waited for (the user, 2026-11-14, of a phone of his own not used any more that held his workspace for seven days:
/// 「用户要是有个设备离线不用了要等 7 天？」; his first word of it had been 「不要等设备全更新」): one on a build that does
/// not take a moved chain is told to update by a station of the workspace as it next asks (`movedTooOld`), and is in
/// again once it has, nothing approved anew.
function heldBack(inner: Inner, ws: string, _sub: string, entries: readonly Entry[]): string[] {
  if (entries.length === 0) return [];
  const at = now(inner);
  try {
    checkedChain(entries, at);
  } catch {
    return ["chain"];
  }
  const own = buildOf(ownBuild() || "0.1.0") ?? -1;
  return !ableBuild(own) || (large(entries) && !ableLarge(own)) ? ["own build"] : [];
}

/// The stations the chain `entries` names that have not said to this device they serve `bodies`, `logs` and `builds`
/// (`servesHeld`): a `moved` waits for them (the lead's decision, 2026-11-14; `builds` the owner's, 2026-11-14: one that
/// holds the move back is shown, as these are). A station whose rules do not know
/// `moved` refuses that entry and goes on letting people in by the chain of before (a member taken out after the move
/// too, whose device is the one that talks to it): so `moved` is signed only once every station the chain names said
/// so. No deadline: one gone for good is taken out of the workspace by an owner, and is then not named.
/// Of a chain binding more than LOGS_BEFORE logs (`large`), each must have said `heads` too (`headsHeld`): a station from
/// before it gives a core of before the logs, which keeps no more than LOGS_BEFORE, and tells it nothing (it holds no
/// floor for it, station/src/mesh/serve.ts `movedFloor`). Waited for and shown as one not serving `carried` is.
export function stationsWaited(inner: Inner, ws: string, entries: readonly Entry[]): string[] {
  if (entries.length === 0) return [];
  const ready = new Set(servesHeld(inner, ws));
  const heads = large(entries) ? new Set(headsHeld(inner, ws)) : null;
  return [...fold(entries).stations.keys()].filter((id) => !ready.has(id) || (heads !== null && !heads.has(id)));
}
/// Whether the chain `entries` binds more than LOGS_BEFORE logs (station/src/api/moved-from.ts).
const large = (entries: readonly Entry[]): boolean => new Set(fold(entries).persons.values()).size > LOGS_BEFORE;
/// What `handOver` answers where its `moved` waits for stations (`stationsWaited`): the lines the owner's page shows of
/// them (`waitedLines`), joined.
export const stationsNotReady = (inner: Inner, ws: string, ids: readonly string[]): CoreError =>
  new CoreError("lock_stations_not_ready", waitedLines(inner, ws, { stations: ids }).map((l) => l.text).join(t("core-misc.lock.listSep")), 409);

/// Whether chains are handed over by themselves here: never on an app's own host (HAND_OVER_FROM is null,
/// src/lock-handover.ts), whatever its clock; only on a host made for tests that says so (`Host.handOverAuto`), each
/// workspace once what uses it takes a moved one (`heldBack`).
export function handsOver(inner: Inner): boolean {
  return inner.host.handOverAuto === true || (HAND_OVER_FROM !== null && now(inner) >= HAND_OVER_FROM);
}

/// How many times one call of `handOver` signs its `moved` at most: each time again where the one before lost its place
/// (`#lost`), worked out again from the head.
const HAND_OVER_ROUNDS = 3;
/// What `lock.handOver` answers where only what says nothing holds it back (`heldBack`): waiting as `lock_not_ready`
/// waits, in the words the page says of an upgrade not done (none of what holds it back is said: nobody is told to
/// update, the user, 2026-11-14).
const heldNotReady = (): CoreError => new CoreError("lock_not_ready", t("core-misc.lock.upgrade.title"), 409);

/// How many of those a handover waits for the owner's page names, one a line (`waitedLines`); the rest in a last line.
const WAITED_LINES = 6;

/// A line of the upgrade of safe mode (the `lock` topic's `upgrade.lines`): its sentence and what it is of; a station's
/// its address (the workspace it is asked in and its id) and, by its overview as last told, how its update goes while it
/// does, else whether this person may update it from here (`stationLine`). (Since the chain as it moved is carried,
/// 2026-11-14, only stations are waited for: no line of a member's or a device's is made, `of` keeps them for the app.)
type UpgradeLine = { text: string; of: "member" | "device" | "station" | "more"; station?: string; canUpdate?: true; updating?: true; percent?: number };

/// What a handover of `ws` waits for, a line each, its sentence saying what to do (the owner's page, `upgradeOf`, and the
/// refusal `lock_stations_not_ready`): each station by its name; WAITED_LINES at most, the rest counted in a last line.
function waitedLines(inner: Inner, ws: string, w: { stations: readonly string[] }): UpgradeLine[] {
  const chain = fold(held(inner, ws)?.entries ?? []);
  const lines: UpgradeLine[] = [];
  const stations = arr(get(view(inner, ws), "stations"));
  for (const id of w.stations) lines.push(stationLine(inner, new StationAddr(ws, id), t("core-misc.lock.upgrade.station", { name: str(stations.find((s) => s?.id === id)?.name) || chain.stations.get(id) || id.slice(0, 8) })));
  return capped(lines);
}

/// WAITED_LINES of `lines` at most, the rest counted in a last line.
const capped = (lines: UpgradeLine[]): UpgradeLine[] =>
  lines.length <= WAITED_LINES ? lines : [...lines.slice(0, WAITED_LINES), { text: t("core-misc.lock.upgrade.more", { n: lines.length - WAITED_LINES }), of: "more" }];

/// The line of station `at` saying `text`: its address, and by what its overview last said of its own software, its
/// update under way (how much of it is in, where said), else whether this person may update it from here, as the
/// station's own page offers its update (the app's sfpages/station_node.mbt `software_end_node`: an owner or admin of
/// its workspace, the station online, its software `updatable` and newer, or its update failed). Nothing asked of it:
/// what the device holds of it, which the sync keeps current for every station of every workspace it reaches.
function stationLine(inner: Inner, at: StationAddr, text: string): UpgradeLine {
  const station = at.toString();
  const u = arr(get(inner.data.shared({ topic: "overview", station }), "updates")).find((x) => get(x, "id") === "station");
  if (get(u, "state") === "updating") {
    const p = get(u, "percent");
    return { text, of: "station", station, updating: true, ...(typeof p === "number" ? { percent: Math.max(0, Math.min(100, Math.round(p))) } : {}) };
  }
  const v = view(inner, at.workspace);
  const manages = get(v, "role") === "owner" || get(v, "role") === "admin";
  const online = arr(get(v, "stations")).find((s) => s?.id === at.station)?.online !== false;
  const can = manages && online && get(u, "updatable") === true && (get(u, "newer") === true || get(u, "state") === "failed");
  return { text, of: "station", station, ...(can ? { canUpdate: true as const } : {}) };
}

/// What the owner's device that is to hand `ws` over says of it (the `lock` topic's `upgrade`): the stations it waits
/// for (`handOverState`'s `stations`). None while nothing but what says nothing holds it back, while the `moved` is on
/// its way, once moved, and on any other device. (No button: the handover asks nobody, 2026-11-14.)
function upgradeOf(inner: Inner, ws: string): J | null {
  const s = handOverWhere(inner, ws);
  if (s === null || !("stations" in s)) return null;
  return { titleText: t("core-misc.lock.upgrade.title"), lines: waitedLines(inner, ws, s) };
}
/// A handover's `moved` that lost its place, or one by itself refused in its turn: worked out again (`handOver`).
const LACKING = "lock_handover_lacking";

/// The logs a workspace's chain binds its members by, as its stations give them before it moved (GET /lock/logs, which
/// of a chain not moved gives those too: station/src/cloud/state.ts `logsOf`), kept as any logs given are (`keepLogs`):
/// read by `handOver` before it works out its plan, and again before its `moved`, so that a member's app device that
/// signs on the chain and is not on their log is waited for (src/lock-handover.ts `waits`), not dropped. One station
/// that answers is enough, the others had OTHERS_MS more; what none gave is not held, and its member waits. Of one that
/// said `heads`, only the logs this device lacks (`givenOf`).
function readBound(inner: Inner, ws: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const stations = lockStations(inner, ws);
    const heads = new Set(headsHeld(inner, ws));
    // (one that did not answer is no answer: the others are waited for as before)
    const ask = (id: string) => Effect.flatMap(givenOf(inner, ws, id, { heads: heads.has(id), bodies: false, logs: true, always: true }), (g) => (g.answered ? Effect.succeed(g) : Effect.fail(null)));
    const answers = yield* answersOf(inner, stations.map(ask), () => OTHERS_MS, stations.map((id) => `${ws}/${id}`));
    keepLogs(inner, ws, answers.flatMap((r) => (r._tag === "Success" ? r.success.logs : [])));
  });
}

/// The workspace's chain handed over to its people's own logs by this device (the operation `lock.handOver`, which only
/// a host made for tests offers: `Host.handOverByTests`): an owner's own app device, by the signer the chain names it
/// with, its person bound there to their own log pinned here with this device on it (else refused as a change not
/// allowed, nobody asked). Nothing is said in anyone's log and nobody is asked or waited for (the lead, 2026-11-14): the
/// chain as it moved still says what the logs have not (rules/src/lock/state4.mbt `state4_moved`), so `moved {root}` is
/// signed on the chain by the workspace signer (`Lock.append`'s path) once the state as if moved is the chain's list at
/// its head (src/lock-handover.ts `handOverPlan`, made again in the turn from the head held: `guard`), every station of
/// the chain serves what a moved chain is made of (`stationsWaited`) and nothing that says nothing holds it back
/// (`heldBack`). Pending (`{pending}`) while no station took the `moved`. Null: handed over (or it was).
export function handOver(inner: Inner, sub: string, ws: string): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const personal = inner.adb.personal();
    const notAllowed = () => new CoreError("forbidden", t("core-misc.lock.notAllowed"));
    const within = asked(inner);
    yield* within.wait(Effect.ignore(read(inner, ws), { log: "Unhandled", message: "lock read before a handover" }));
    if (movedHere(inner, ws)) return null;
    yield* within.wait(readBound(inner, ws));
    const signer = yield* Signer.load(inner.host);
    const own = personal.root(sub), key = personal.keyId(sub);
    if (signer === null || own === null || key === null || personal.standing(sub) !== "member") return yield* Effect.fail(notAllowed());
    const base = yield* new Lock(inner, ws, sub, null).base();
    const who = { sub, genesis: own, key, base, signer: signer.id };
    const guard = (entries: readonly Entry[]): CoreError | null => {
      // (moved meanwhile by itself, `movedBySelf`: handed over, as asked, below)
      if (movedRoot(entries) !== null) return lockMoved();
      const p = planHere(inner, ws, who, entries, personal.entries(sub));
      if ("refused" in p) return p.differs === true ? heldNotReady() : notAllowed();
      const waited = stationsWaited(inner, ws, entries);
      if (waited.length > 0) return stationsNotReady(inner, ws, waited);
      return heldBack(inner, ws, sub, entries).length > 0 ? heldNotReady() : null;
    };
    for (let round = 0; round < HAND_OVER_ROUNDS; round++) {
      if (movedHere(inner, ws)) return null;
      const no = guard(held(inner, ws)?.entries ?? []);
      if (no !== null) return yield* Effect.fail(no);
      // (the logs it binds read again, and the chain first in the turn, within the wait)
      yield* within.wait(readBound(inner, ws));
      const lock = new Lock(inner, ws, sub, null, { within });
      const out = yield* Effect.catch(lock.append("moved", { root: own }, [], false, guard), (e) => (e.code === LACKING ? Effect.succeed(LACKING) : e.code === "lock_moved" && movedHere(inner, ws) ? Effect.succeed(null) : Effect.fail(e)));
      if (out === LACKING) continue;
      touch(inner, ws);
      return isObject(out) && isObject(out.pending) ? { pending: out.pending } : null;
    }
    return yield* Effect.fail(new CoreError("lock_refused", t("core-misc.lock.changedMeanwhile", { what: nameOf(inner, ws) }), 409));
  });
}

/// Whether `sub`'s device here is the one to hand `ws` over by itself now: chains handed over so (`handsOver`), the
/// chain held not moved, `sub` the person to (src/lock-handover.ts `mayHandOver`, by the chain held and this clock).
export function handingOver(inner: Inner, ws: string, sub: string): boolean {
  if (!handsOver(inner) || inner.workspaces.owner(ws) !== sub) return false;
  const h = held(inner, ws);
  return !!h?.head && mayHandOver(h.entries, sub, HAND_OVER_FROM ?? 0, now(inner));
}

/// Who would hand `ws` over here, as `handOver` makes one, of what is in memory alone (this device's id and chain
/// signer as the lock last read them): null where any of it is not known, or this device is not on its person's log.
function whoHere(inner: Inner, sub: string): Who | null {
  const personal = inner.adb.personal();
  const own = personal.root(sub), key = personal.keyId(sub), base = bases.get(inner) ?? null, signer = signerOf(inner);
  if (own === null || key === null || base === null || signer === null || personal.standing(sub) !== "member") return null;
  return { sub, genesis: own, key, base, signer };
}

/// The handover's plan of `ws` by `who`, of the chain `entries` and this person's log `log` (`handOver`'s `planOf`).
///
/// It checks the chain and makes the rules' state of every log held as if moved, and it is asked at every make of the
/// owner's `lock` topic while the chain waits (`upgradeOf`) and at every read (`movedBySelf`): so it is made once and
/// kept in memory while what it is made of is the objects it was made of and this device's clock is in the span it
/// stands for, as `inForceOf` keeps the state in force (2026-11-14: made again at every make, 236–279 ms each in Hermes
/// on an owner's phone whose chain was held back, rounds of them a minute).
function planHere(inner: Inner, ws: string, who: Who, entries: readonly Entry[], log: readonly Entry[]): HandOverPlan {
  const logs = inner.data.record("lockLogs", ws);
  const bodies = inner.data.record("lockBodies", ws);
  const sub = inner.workspaces.owner(ws);
  const own = sub === null ? [] : inner.adb.personal().pinnedOf(sub);
  const by = `${who.sub} ${who.genesis} ${who.key} ${who.base} ${who.signer}`;
  const at = now(inner);
  const p = part(inner, ws);
  const was = p.plan;
  if (was !== null && was.entries === entries && was.logs === logs && was.bodies === bodies && was.log === log && was.own === own && was.who === by && at >= was.from && at < was.until) return was.made;
  const chains = new Map(logsOf(inner, ws, false));
  chains.set(who.genesis, log);
  const made = handOverPlan(ws, entries, who, chains, bodiesHeld(inner, ws), at, checkedChain);
  p.plan = { entries, logs, bodies, log, own, who: by, ...spanOf(entries, chains.values(), at), made };
  return made;
}

/// From when until when (unix seconds, `[from, until)`) what the rules make of the chain `entries` and the logs `chains`
/// at `at` stands by the clock alone: the logs' web devices and the chain's as it ends (`goodFor`), and every `exp` of
/// a device the chain ever named (the rules ask whether each entry's signer is live at the clock, not at the entry).
function spanOf(entries: readonly Entry[], chains: Iterable<readonly Entry[]>, at: number): { from: number; until: number } {
  let { from, until } = goodFor(chains, at, entries);
  for (const e of entries) {
    const b = e.body as J;
    for (const d of e.kind === "genesis" ? arr(b?.devices) : e.kind === "device" ? [b] : []) {
      const x = Number(d?.exp);
      if (!Number.isFinite(x)) continue;
      if (x <= at) from = Math.max(from, x);
      else until = Math.min(until, x);
    }
  }
  return { from, until };
}

/// The chain `entries` checked by the rules at `at` (vault/lock-check.ts `checkLock`; throws as it does), kept in
/// memory by the chain's array (a chain held is replaced whole, never changed in place) while `at` is in the span it
/// stands for: the handover's plan and what holds it back (`heldBack`) check the chain held at every make otherwise.
const chainChecks = new WeakMap<readonly Entry[], { from: number; until: number; out: { ok: Checked } | { error: unknown } }>();
function checkedChain(entries: readonly Entry[], at: number): Checked {
  let c = chainChecks.get(entries);
  if (c === undefined || at < c.from || at >= c.until) {
    let out: { ok: Checked } | { error: unknown };
    try {
      out = { ok: checkLock([...entries], at) };
    } catch (error) {
      out = { error };
    }
    chainChecks.set(entries, (c = { ...spanOf(entries, [], at), out }));
  }
  if ("error" in c.out) throw c.out.error;
  return c.out.ok;
}

/// The workspaces whose `moved` is being signed here by itself (`movedBySelf`): one at a time a workspace.
const moving = new WeakMap<Inner, Set<string>>();

/// `ws`'s chain handed over with no key in hand (as the lock is held, a turn after, as views/vault.ts `vaultCome` is
/// run; as the person's own lock changes, a station having taken what was pending): where this device hands it over
/// by itself (`handingOver`), its own signer on its log, nothing of it pending, and the plan of the chain held and the
/// log as the stations took it says nothing more and waits for nobody, `moved {root}` is signed by the chain's signer
/// through `handOver`'s path (`Lock.append` with the same `guard`). Nothing sealed is read, nobody asked; what is not
/// so waits for the next time (the logs the chain binds are the sync's read of the lock: `readLockOnce`).
export function movedBySelf(inner: Inner, ws: string): Effect.Effect<void> {
  return Effect.gen(function* () {
    const sub = inner.workspaces.owner(ws);
    if (sub === null || movedHere(inner, ws) || !handingOver(inner, ws, sub)) return;
    const busy = moving.get(inner) ?? new Set<string>();
    moving.set(inner, busy);
    if (busy.has(ws)) return;
    const personal = inner.adb.personal();
    const who = whoHere(inner, sub);
    if (who === null) return;
    const guard = (entries: readonly Entry[]): CoreError | null =>
      "refused" in planHere(inner, ws, who, entries, personal.entries(sub)) || stationsWaited(inner, ws, entries).length > 0 || heldBack(inner, ws, sub, entries).length > 0 ? new CoreError(LACKING, "not to be moved by itself now") : null;
    if (guard(held(inner, ws)?.entries ?? []) !== null) return;
    busy.add(ws);
    yield* Effect.ensuring(
      Effect.ignore(new Lock(inner, ws, sub, null).append("moved", { root: who.genesis }, [], false, guard), { log: "Unhandled", message: "a handover's moved signed by itself" }),
      Effect.sync(() => void busy.delete(ws)),
    );
    touch(inner, ws);
  });
}

/// Where the handover of `ws` stands on this device (read by tests; the owner's page reads it, `upgradeOf`): null, not
/// this device's to hand over by itself (`handingOver`; moved already, the switch off; refused by the plan); `stations`,
/// those the chain names that have not said they serve what a moved chain is made of (`stationsWaited`: the `moved`
/// waits for them, no deadline); `held`, held back by what says nothing to anyone (`heldBack`); `moving`, nothing holds
/// it back, the `moved` not taken yet. Nothing is ever waited for of a member, nothing asked (2026-11-14). Worked out as
/// read, of what is held.
export function handOverState(inner: Inner, ws: string): null | { stations: string[] } | { held: string[] } | { moving: true } {
  return handOverWhere(inner, ws);
}

function handOverWhere(inner: Inner, ws: string): null | { stations: string[] } | { held: string[] } | { moving: true } {
  const sub = inner.workspaces.owner(ws);
  if (sub === null || movedHere(inner, ws) || !handingOver(inner, ws, sub)) return null;
  const who = whoHere(inner, sub);
  if (who === null) return null;
  const entries = held(inner, ws)?.entries ?? [];
  const p = planHere(inner, ws, who, entries, inner.adb.personal().entries(sub));
  if ("refused" in p && p.differs !== true) return null;
  const stations = stationsWaited(inner, ws, entries);
  if (stations.length > 0) return { stations };
  const back = [...heldBack(inner, ws, sub, entries), ...("refused" in p ? ["list"] : [])];
  return back.length > 0 ? { held: back } : { moving: true };
}

/// Turning a moved workspace off or on again by anyone but the root's person: refused, saying who and the way out
/// (`stillfail lock reset` on a station's machine lets go of that station's lock alone).
const rootOnly = (inner: Inner, ws: string) => new CoreError("lock_root_only", t("core-misc.lock.rootOnly", { name: rootOf(inner, ws)?.name ?? "" }));

/// The person whose log a moved workspace's state is rooted in (the root's genesis's `sub`), by the name the workspace's
/// view gives them, else the email the list in force gives them, else the one their latest `open` kept here says;
/// null where the root's log is not held.
function rootOf(inner: Inner, ws: string): { sub: string; name: string } | null {
  const root = inForceOf(inner, ws).root;
  if (root === null) return null;
  const sub = str(get(logsOf(inner, ws, false).get(root)?.[0]?.body, "sub"));
  if (sub === null) return null;
  const named = str(get(arr(get(view(inner, ws), "members")).find((m) => m?.sub === sub), "name"));
  const opened = bodiesHeld(inner, ws).filter((b) => get(b, "kind") === "open").map((b) => str(get(b, "email"))).filter((x) => x !== null).at(-1);
  return { sub, name: named || stateOf(inner, ws).members.get(sub)?.email || opened || sub };
}

/// Whether a moved workspace may be turned off here, before anyone is asked (its secrets opened, `sayMoved`): this
/// device on its person's own lock, that person the root's.
function offAllowed(inner: Inner, sub: string, ws: string): Effect.Effect<void, CoreError> {
  return Effect.suspend(() => {
    if (!saysHere(inner, sub)) return Effect.fail(notTrustedHere());
    const own = inner.adb.personal().root(sub);
    return own !== null && saysOnOff(inner, ws, own) ? Effect.void : Effect.fail(rootOnly(inner, ws));
  });
}

/// Whether a device on log `own` says `open` and `off` of moved workspace `ws` (the rules count them there): on the
/// root's log, or on the one the list binds the root's person by now (a real admit once `~root` is out: they follow
/// the person, rules/src/lock/roster.mbt; the lead, 2026-11-14), whose word stands once it says any.
function saysOnOff(inner: Inner, ws: string, own: string): boolean {
  const root = inForceOf(inner, ws).root;
  if (root === null) return false;
  if (own === root) return true;
  const named = rootNamed(root, logsOf(inner, ws, false));
  return named !== undefined && stateOf(inner, ws).persons.get(named.sub) === own;
}

/// Whether this device can say a statement of a moved workspace: on its person's own lock, pinned here. Else nothing
/// is signed there, as before statements (`lockMoved`), whatever the change.
function saysHere(inner: Inner, sub: string): boolean {
  const personal = inner.adb.personal();
  return personal.root(sub) !== null && personal.keyId(sub) !== null && personal.standing(sub) === "member";
}

/// `roster`'s change where the chain moved: a member out (`member.remove`), a member's role (`member.remove`, then
/// `member` with the log that binds them now: the highest admit in force binds, so a lower role given later changes
/// nothing without the removal; raising too), a station out (`station.remove`). Someone the list has not heard of (added,
/// their first device not let in yet) has nothing said: the role chosen is noted here for that admission (`note`).
function rosterMoved(inner: Inner, sub: string, ws: string, what: Roster): Effect.Effect<unknown, CoreError> {
  return Effect.suspend(() => {
    if (!saysHere(inner, sub)) return Effect.fail(notTrustedHere());
    const f = stateOf(inner, ws);
    const name = (e: Entry) => whatOf(inner, ws, e);
    const as = (kind: string, body: unknown) => name({ v: 1, ws, seq: 0, prev: null, at: 0, kind, body, sig: { key: "", alg: "Ed25519", sig: "" } });
    if ("station" in what) {
      if (!f.stations.has(what.station)) return Effect.succeed(null);
      const n = as("station", { key: what.station });
      return sayMoved(inner, sub, ws, [{ kind: "station.remove", key: what.station }], { act: "removeStation", name: n }, actText({ act: "removeStation", name: n }));
    }
    const m = f.members.get(what.member);
    const lock = f.persons.get(what.member);
    const n = as("member", { sub: what.member });
    // (what this person noted as they added them goes with them: `unnote`)
    if ("gone" in what) unnote(inner, ws, what.member, m?.email ?? str(get(arr(get(view(inner, ws), "members")).find((x) => x?.sub === what.member), "email")));
    // (the vaults read first, while the member is still in: views/vault.ts `levelVaults`)
    if ("gone" in what) return m === undefined ? Effect.succeed(null) : Effect.andThen(levelVaults(inner, ws, what.member), sayMoved(inner, sub, ws, [{ kind: "member.remove", sub: what.member }], { act: "removeMember", name: n }, actText({ act: "removeMember", name: n })));
    if (m?.role === what.role) return Effect.succeed(null);
    // (someone added whose first device has not come: nothing in the lock to change, the cloud's part alone; the role
    // chosen here now is what their admission here says, `note`, an owner's only by an owner)
    if (m === undefined) {
      if (what.role !== "owner" || f.members.get(sub)?.role === "owner") note(inner, ws, sub, what.member, what.role);
      return Effect.succeed(null);
    }
    if (lock === undefined) return Effect.fail(lockMoved());
    const shown = { act: "setRole" as const, name: n, role: roleText(what.role) };
    return sayMoved(inner, sub, ws, [{ kind: "member.remove", sub: what.member }, { kind: "member", sub: what.member, email: m.email, lock, role: what.role }], shown, actText(shown));
  });
}

/// A web page of this person's renewed (`web`, its id with `exp` WEB_DEVICE_SECS from now) or taken off (`web.remove`)
/// where the chain moved: on their own log, which lets it into every moved workspace of theirs, the person asked once
/// (personal-lock.ts `web`). Only theirs, by a device on the log that binds them there: an owner or admin renews or
/// takes off no one else's page (a person's devices are theirs alone, the root AGENTS.md); one not listed there, or
/// another's, is refused in the words of a change not allowed, nobody asked. An app device is not one of these: it is
/// taken off its person's own log (`onOwnLock`), else `lock_moved` as before.
function webMoved(inner: Inner, sub: string, ws: string, id: string, kind: "web" | "web.remove"): Effect.Effect<unknown, CoreError> {
  return Effect.suspend(() => {
    // (or one with no log yet, which renewing or taking off their page begins: `beginsHere`)
    const begins = beginsHere(inner, ws, sub);
    if (!saysHere(inner, sub) && !begins) return Effect.fail(notTrustedHere());
    const f = stateOf(inner, ws);
    const d = f.devices.get(id);
    if (d === undefined) {
      if (kind === "web.remove") {
        // Idempotent retry (e.g. after an uncertain cloud_silent timeout whose removal committed and synced back):
        // if this person's own log already records a removal of `id`, treat the removal as already completed.
        const own = inner.adb.personal().entries(sub);
        const keysOfId = new Set<string>();
        for (const e of own) {
          if (e.kind === "genesis") {
            const dev = get(e.body, "device");
            if (isObject(dev) && dev.id === id && typeof dev.key === "string") keysOfId.add(dev.key);
          } else if (e.kind === "device" && get(e.body, "id") === id && typeof get(e.body, "key") === "string") {
            keysOfId.add(get(e.body, "key") as string);
          }
        }
        const alreadyRemoved = own.some(
          (e) =>
            (e.kind === "web.remove" && get(e.body, "id") === id)
            || (e.kind === "device.remove" && (get(e.body, "id") === id || (typeof get(e.body, "key") === "string" && keysOfId.has(get(e.body, "key") as string)))),
        );
        if (alreadyRemoved) {
          touch(inner, ws);
          return Effect.succeed(null);
        }
      }
      return Effect.fail(CoreError.invalid("no such device in the lock"));
    }
    // (an app device of this person's own, renewed: its log lets it in with no expiry, so nothing is to be done;
    // 2026-11-14, the locks' end to end after #6102 had it refused as another member's)
    if (d.kind !== "web" && kind === "web" && d.sub === sub) return Effect.succeed(null);
    // (another's app device: theirs alone to take off or renew, on their own log; an owner takes the person out)
    if (d.kind !== "web") return Effect.fail(new CoreError("lock_moved", t("core-misc.lock.othersDevice"), 409));
    // (theirs, by the log that binds them, or by the one this device binds them to as it asks: `bindNeeded`)
    if (d.sub !== sub || (!begins && f.persons.get(sub) !== inner.adb.personal().root(sub) && bindNeeded(inner, ws, sub) === null)) return Effect.fail(new CoreError("forbidden", t("core-misc.lock.notAllowed")));
    const name = deviceText({ kind: "web", label: str(d.label) ?? "" });
    const reason = actText({ act: kind === "web" ? "renew" : "removeDevice", name });
    const body = kind === "web" ? { id, label: str(d.label) ?? "", exp: now(inner) + WEB_DEVICE_SECS } : { id };
    return Effect.tap(inner.adb.personal().web(sub, kind, body, reason), () => Effect.sync(() => touch(inner, ws)));
  });
}

const MONOID_ORIGIN = "https://app.monoid.build";
const MONOID_RP_ID = "app.monoid.build";
const PUBLIC_ORIGINS: Record<string, string> = {
  "https://app.still.fail": "https://app.still.fail",
  "https://app.youdid.wtf": "https://app.still.fail",
  "https://ember.3720.org": "https://app.still.fail",
  "https://app.monoid.build": MONOID_ORIGIN,
  "https://app.monoid.zone": MONOID_ORIGIN,
};

/// Returns the first public origin pinned by a workspace's safe mode if it is still a legacy still.fail origin
/// (matching `station/src/sessions/page.ts` `pageOrigin`), or null once monoid / another cloud is first.
function legacyLockOrigin(origins: readonly string[] | undefined): string | null {
  if (!origins) return null;
  for (const raw of origins) {
    const norm = raw.replace(/\/+$/, "");
    const mapped = PUBLIC_ORIGINS[norm];
    if (mapped !== undefined) return mapped === "https://app.still.fail" ? norm : null;
  }
  return null;
}

/// Returns true when the first public origin pinned by a workspace's safe mode is monoid (`app.monoid.build` / `app.monoid.zone`).
function monoidLockOrigin(origins: readonly string[] | undefined): boolean {
  if (!origins) return false;
  for (const raw of origins) {
    const norm = raw.replace(/\/+$/, "");
    const mapped = PUBLIC_ORIGINS[norm];
    if (mapped !== undefined) return mapped === MONOID_ORIGIN;
  }
  return false;
}

/// A moved workspace turned off (`off`) or on again (`open`, with the settings in force and the root's person's email),
/// by the root's person alone (`offAllowed`, either way: another owner's `open` on their own log would count for
/// nothing, and was signed there all the same).
function onOffMoved(inner: Inner, sub: string, ws: string, on: boolean): Effect.Effect<unknown, CoreError> {
  return Effect.andThen(offAllowed(inner, sub, ws), () => {
    const force = inForceOf(inner, ws);
    const name = nameOf(inner, ws);
    if (!on) return sayMoved(inner, sub, ws, [{ kind: "off" }], { act: "disable", name }, t("core-misc.lock.reason.disable"));
    const st = force.settings;
    const email = force.f.members.get(sub)?.email;
    if (st === undefined || email === undefined) return Effect.fail(new CoreError("forbidden", t("core-misc.lock.notAllowed")));
    return sayMoved(inner, sub, ws, [{ kind: "open", origins: st.origins, rp_id: st.rp_id, cloud_keys: st.cloud_keys, email }], { act: "enable", name }, t("core-misc.lock.reason.enable"));
  });
}

/// Update an upgraded workspace's active safe-mode origin/rp_id from a legacy still.fail origin to monoid
/// (`https://app.monoid.build` / `app.monoid.build`). Refuses if safe mode is off so it never re-enables safe mode.
function switchToMonoidMoved(inner: Inner, sub: string, ws: string): Effect.Effect<unknown, CoreError> {
  return Effect.andThen(offAllowed(inner, sub, ws), () => {
    const force = inForceOf(inner, ws);
    if (force.said !== "on") return Effect.fail(new CoreError("forbidden", t("core-misc.lock.notAllowed")));
    const st = force.settings;
    const email = force.f.members.get(sub)?.email;
    if (st === undefined || email === undefined) return Effect.fail(new CoreError("forbidden", t("core-misc.lock.notAllowed")));
    const nextOrigins = monoidOrigins(st.origins);
    if (nextOrigins === null) return Effect.succeed(null);
    const name = nameOf(inner, ws);
    return sayMoved(
      inner,
      sub,
      ws,
      [{ kind: "open", origins: nextOrigins, rp_id: MONOID_RP_ID, cloud_keys: st.cloud_keys, email }],
      { act: "switchToMonoid", name },
      t("core-misc.lock.reason.switchToMonoid"),
    );
  });
}

/// The origins a lock switched to monoid says: monoid's first, then each of `origins` that is neither still.fail's nor
/// monoid's; null where its first public origin is not still.fail's (nothing to switch).
function monoidOrigins(origins: readonly string[]): string[] | null {
  if (legacyLockOrigin(origins) === null) return null;
  const next: string[] = [MONOID_ORIGIN];
  for (const raw of origins) {
    const norm = raw.replace(/\/+$/, "");
    if (PUBLIC_ORIGINS[norm] === "https://app.still.fail" || norm === MONOID_ORIGIN) continue;
    if (!next.includes(raw)) next.push(raw);
  }
  return next;
}

/// Where the chain moved nowhere, an owner switches the lock's active origin from still.fail's to monoid's on the chain
/// itself (`settings`, the same origins, `rp_id` and control plane's keys a moved workspace's `open` says:
/// `switchToMonoidMoved`), asked once, committed to the cloud first as every entry is (`Lock.append`). Only once every
/// station of the lock says it takes such an entry: one that does not would refuse it, and every entry after it (as
/// `bindPerson` waits for `person`). Refused where the lock is off or the person is no owner; nothing where its first
/// origin is not still.fail's.
function switchToMonoidLinear(inner: Inner, sub: string, ws: string, lock: Lock): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const h = held(inner, ws);
    const f = h?.head ? fold(h.entries) : null;
    const st = f === null ? null : chainSettings(h!.entries);
    if (f === null || f.disabled || f.members.get(sub)?.role !== "owner" || st === null) return yield* Effect.fail(new CoreError("forbidden", t("core-misc.lock.notAllowed")));
    const origins = monoidOrigins(st.origins);
    if (origins === null) return null;
    for (const id of f.stations.keys()) {
      const r = yield* Effect.result(inner.stations.requests.call(new StationAddr(ws, id), "GET", "/lock?after=999999999", null, { quiet: true, dial: true }));
      const name = stationNamesOf(inner, ws, [id]);
      if (r._tag !== "Success") return yield* Effect.fail(new CoreError("lock_station_offline", t("core-misc.lock.stationOffline", { name })));
      if (!arr(get(r.success, "takes")).includes("settings")) return yield* Effect.fail(new CoreError("lock_station_old", t("core-misc.lock.upgrade.station", { name })));
    }
    yield* askPerson(inner, t("core-misc.lock.reason.switchToMonoid"));
    return yield* lock.append("settings", { origins, rp_id: MONOID_RP_ID, cloud_keys: st.cloud_keys });
  });
}

/// A station of the workspace taken in where the chain moved (`station {key}`): one the workspace's view lists and the
/// list in force does not.
function stationMoved(inner: Inner, sub: string, ws: string, station: string): Effect.Effect<unknown, CoreError> {
  return Effect.suspend(() => {
    if (!saysHere(inner, sub)) return Effect.fail(notTrustedHere());
    const s = arr(get(view(inner, ws), "stations")).find((x) => x?.id === station);
    if (!s) return Effect.fail(CoreError.invalid("not a station of this workspace"));
    const name = str(s.name) || station.slice(0, 8);
    // Named by the state in force already, and keeping no lock (reset on its own machine, `stillfail lock reset`, as
    // 设置 › 安全 shows it, not protected, 保护 beside it): the owner says to protect it again, so it is brought the
    // lock now, as nothing brings one reset so by itself (`bringMoved`). One keeping another lock is reset first.
    if (stateOf(inner, ws).stations.has(station)) return protectAgain(inner, ws, station, name);
    // Said, and the state in force here naming it: the chain as it moved brought to that station with the logs and
    // bodies its state is made of, as `joinStation` brings a station the whole chain before a move (the door a station
    // keeping no lock pins one by: its owner's device, station/src/mesh/moved-pin.ts `pinBrought`, which pins only
    // where that state names it and lets this device in as an owner's). One that keeps the lock already takes nothing
    // of it; one that refuses it stays as the security page shows it, not protected.
    // (not reached now, or refusing it as the statement had not reached the state it checked: brought again as this
    // device next reads that station and finds it keeps none, `bringMoved`)
    return Effect.tap(sayMoved(inner, sub, ws, [{ kind: "station", key: station }], { act: "protectStation", name }, actText({ act: "protectStation", name })), () => Effect.sync(() => {
      bringMoved(inner, ws, [{ id: station, head: null }]);
      inner.stations?.cameOnline(`${ws}/${station}`);
    }));
  });
}

/// A station the state in force of moved workspace `ws` names that keeps no lock now, brought the chain as it moved
/// with the logs and bodies its state is made of (POST /lock, `pinBrought` there), as `bringMoved` brings one it never
/// held: by the owner's press alone (`stationMoved`). Not reached, it says so; one that keeps the lock already takes
/// nothing; one that keeps another is to be reset on its own machine first (`otherLock`).
function protectAgain(inner: Inner, ws: string, station: string, name: string): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const at = new StationAddr(ws, station);
    const asked = yield* Effect.result(inner.stations.requests.call(at, "GET", "/lock", null, { quiet: true, dial: true }));
    if (asked._tag === "Failure") return yield* Effect.fail(new CoreError("lock_station_offline", t("core-misc.lock.stationOffline", { name })));
    const h = held(inner, ws);
    const p = part(inner, ws);
    const theirs = readHead(get(asked.success, "head"));
    p.heads.set(station, theirs);
    if (!h?.head) return null;
    if (theirs !== null && !sameLock(h, theirs)) return yield* Effect.fail(otherLock(inner, ws, station, theirs));
    if (theirs === null) {
      const brought = yield* Effect.result(inner.stations.requests.call(at, "POST", "/lock", { entries: h.entries, logs: [...logsOf(inner, ws, false).values()], bodies: bodiesHeld(inner, ws) }, { quiet: true }));
      if (brought._tag === "Failure") return yield* Effect.fail(new CoreError("lock_station_refused", brought.failure.message || t("core-misc.lock.stationOffline", { name })));
      p.heads.set(station, readHead(get(brought.success, "head")) ?? h.head);
    }
    keepPinned(inner, ws, h.head.genesis, [station]);
    touch(inner, ws);
    keepSafe(inner, ws);
    return null;
  });
}

/// Whom the person on this device added to a moved workspace and as what (`added`): their own choice, made here, kept
/// on this device alone beside the lock (`lockAdded`, a record of its own in the workspace's) and never read from the
/// workspace's view, which is the control plane's word. Where the chain moved adding someone signs nothing, so this is
/// what their first admission said here gives them (views/pair.ts `admitOf`): the view's role never raises one (a cloud
/// calling a newcomer an owner would have an owner's device sign them in as one, the ask not showing the role). `who`
/// their sub, or `pendingOf` their email until they have an account; `by` the account that added them. Each person's
/// last only, at most ADDED_KEPT, the oldest let go; one goes once used or as the member is taken out (`unnote`).
type Noted = { by: string; who: string; role: string };
const ADDED_KEPT = 64;
const notesHeld = (inner: Inner, ws: string): Noted[] => {
  const r = inner.data.record("lockAdded", ws);
  const notes = isObject(r) && Array.isArray(r.notes) ? r.notes : [];
  return notes.filter((n): n is Noted => isObject(n) && typeof n.by === "string" && typeof n.who === "string" && typeof n.role === "string");
};
function note(inner: Inner, ws: string, by: string, who: string, role: string): void {
  const notes = notesHeld(inner, ws).filter((n) => n.who !== who);
  inner.data.put("lockAdded", ws, { notes: [...notes, { by, who, role }].slice(-ADDED_KEPT) });
}
/// The role the person of account `by` gave `sub` (or their email's pending name) as they added them on this device.
export function notedRole(inner: Inner, ws: string, by: string, sub: string, email: string): string | null {
  const name = pendingOf(email);
  const notes = notesHeld(inner, ws).filter((n) => n.by === by);
  return (notes.find((n) => n.who === sub) ?? notes.find((n) => name !== null && n.who === name))?.role ?? null;
}
export function unnote(inner: Inner, ws: string, sub: string, email: string | null): void {
  const name = email === null ? null : pendingOf(email);
  const notes = notesHeld(inner, ws);
  const left = notes.filter((n) => n.who !== sub && n.who !== name);
  if (left.length !== notes.length) inner.data.put("lockAdded", ws, { notes: left });
}

/// People added to a locked workspace (`workspace.addMembers`, `role`; `answer` the cloud's): in its lock as well, with
/// that role, by this device's signature where it signs there for an owner or an admin. One with an account under their
/// sub, as the answer's view names them; one who has not signed in yet under `pendingOf` their email. One the cloud
/// had already is left as the lock has them, unless it has not heard of them. As `roster`, a failure is the call's (the
/// cloud has them then: added again, the lock is asked again). One ASKED_MS on the stations alone, the lock's cloud
/// asked too past it (see `ASKED_MS`).
export function added(inner: Inner, sub: string, ws: string, role: string, answer: unknown): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    // (where the chain moved: the cloud's word alone, nothing said in the lock until their first device is let in,
    // which an owner's or admin's device names with the log of their own it brings; a credential lets nobody in. The
    // role chosen here is noted here alone, `note`, for that admission: as on a chain, an owner's only by an owner)
    if (movedHere(inner, ws)) {
      if (inForceOf(inner, ws).said === "off") return null;
      if (role === "owner" && stateOf(inner, ws).members.get(sub)?.role !== "owner") return null;
      const listed = stateOf(inner, ws).members;
      const members = arr(get(get(answer, "view"), "members"));
      for (const k of ["joined", "already", "added"]) {
        for (const email of arr(get(answer, k)).flatMap((e) => (typeof e === "string" ? [e.toLowerCase()] : []))) {
          const subs = k === "added" ? [] : members.filter((x) => typeof x?.sub === "string" && str(x.email)?.toLowerCase() === email).map((x) => x.sub as string);
          const name = pendingOf(email);
          for (const who of k === "added" ? (name === null ? [] : [name]) : subs) if (!listed.has(who)) note(inner, ws, sub, who, role);
        }
      }
      return null;
    }
    const within = asked(inner);
    const m = yield* managed(inner, sub, ws, within);
    if (m === null || (role === "owner" && m.role !== "owner")) return null;
    const members = arr(get(get(answer, "view"), "members"));
    const emails = (k: string) => arr(get(answer, k)).flatMap((e) => (typeof e === "string" ? [e.toLowerCase()] : []));
    const subsOf = (email: string) => members.filter((x) => typeof x?.sub === "string" && str(x.email)?.toLowerCase() === email).map((x) => ({ sub: x.sub as string, email: x.email as string }));
    const known = fold(m.entries).members;
    const wanted = [
      ...emails("joined").flatMap(subsOf),
      ...emails("already").flatMap(subsOf).filter((x) => !known.has(x.sub)),
      // (a member needs no name held: their first device approved makes them one)
      ...emails("added").flatMap((email) => {
        const name = role === "member" ? null : pendingOf(email);
        return name === null ? [] : [{ sub: name, email: "" }];
      }),
    ];
    const lock = new Lock(inner, ws, sub, null, { within, read: true });
    // (the person asked once for all of them, before the first is signed: none where nobody is to be signed)
    const toSign = wanted.filter((w) => fold(held(inner, ws)?.entries ?? m.entries).members.get(w.sub)?.role !== role);
    if (toSign.length > 0) {
      const names = toSign.map((w) => whatOf(inner, ws, { v: 1, ws, seq: 0, prev: null, at: 0, kind: "member", body: { sub: w.sub, email: w.email }, sig: { key: "", alg: "Ed25519", sig: "" } }));
      yield* askPerson(inner, actText({ act: "addMember", name: names.join(", ") }));
    }
    // (the first of them pending, if any: `{pending}`, its row, which the call's answer carries; the page lists them all)
    let first: unknown = null;
    for (const w of wanted) {
      const has = fold(held(inner, ws)?.entries ?? m.entries).members.get(w.sub);
      if (has?.role === role) continue;
      const said = yield* lock.append("member", { sub: w.sub, email: w.email, role });
      if (first === null && isObject(said) && isObject(said.pending)) first = { pending: said.pending };
    }
    return first;
  });
}

/// A station that joined a locked workspace from its home taken into that workspace's lock, as
/// one enrolled with its hash is, by this device's signature: its code is worked out here, the same person having asked
/// it to join.
export function takeInJoined(inner: Inner, sub: string, ws: string, station: string): Effect.Effect<unknown, CoreError> {
  return new Lock(inner, ws, sub, null).addStation(station, shortCode(station));
}

/// Whether a station's answer to `entries` brought it says it took the last, a `disable`, and so let go of the lock: it
/// keeps none after it (its head none, station/src/mesh/serve.ts: `taken` and no head), so no head of it can say so by
/// hash. Taken all the same: without this, a lock turned off with its stations up was held pending, and brought again
/// refused ("turned off by its owner here"), the lock on here for good (2026-11-12, found by the lock world's model).
function letGo(entries: readonly Entry[], answer: unknown): boolean {
  return entries[entries.length - 1]?.kind === "disable" && readHead(get(answer, "head")) === null && Number(get(answer, "taken") ?? 0) > 0;
}

/// What the stations brought an entry did: one took it, or none did (`refused`: one that keeps this lock refused it,
/// and which).
type Brought = { took: boolean; refused: Refused | null };
type Refused = { error: CoreError; station: string };

/// This device's entries signed in a call a person waited on (`#within`), or signed again for one that was, by hash,
/// the last ASKED_KEPT: one of these that lost its place and is not signed again is told them (`#letBe`); the core's own
/// entries are not (a person's lock bound, their devices kept to it).
const ASKED_KEPT = 64;
const askedHeld = (inner: Inner, ws: string): readonly string[] => {
  const r = inner.data.record("lockAsked", ws);
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string") : [];
};
function noteAsked(inner: Inner, ws: string, hash: string): void {
  const was = askedHeld(inner, ws);
  if (!was.includes(hash)) inner.data.put("lockAsked", ws, [...was, hash].slice(-ASKED_KEPT));
}

/// The acts an entry of this device's is, by hash: itself, and each it was signed again for (`Part.again`), back to
/// the first signed.
function actsOf(p: Part, e: Entry): string[] {
  const out = [hashOf(e)];
  for (let up = p.again.get(out[0]!); up !== undefined && !out.includes(up); up = p.again.get(up)) out.push(up);
  return out;
}

/// What an entry of a workspace's lock is about, for one that lost its place (src/lock-keep.ts `againOf`): the device
/// of `device` and `device.remove` (its base key), the member of `member`, `member.remove` and `person` (their sub), the
/// station of `station` and `station.remove` (its key), the lock itself of `disable`.
function subjectOf(e: Entry): string | null {
  const b = (e.body ?? {}) as J;
  switch (e.kind) {
    case "device":
    case "device.remove":
      return typeof b.id === "string" ? `device ${b.id}` : null;
    case "member":
    case "member.remove":
    case "person":
      return typeof b.sub === "string" ? `member ${b.sub}` : null;
    case "station":
    case "station.remove":
      return typeof b.key === "string" ? `station ${b.key}` : null;
    case "disable":
    case "settings":
      return "lock";
  }
  return null;
}

/// What an entry is about, as the person knows it (the words of `core-misc.lock.changedMeanwhile`): a device by its name
/// (`deviceText`), a member by theirs or their email, a station by its name, the lock by its workspace's name.
function whatOf(inner: Inner, ws: string, e: Entry): string {
  const b = (e.body ?? {}) as J;
  const f = stateOf(inner, ws);
  const v = view(inner, ws);
  switch (subjectOf(e)?.split(" ")[0]) {
    case "device": {
      const d = f.devices.get(b.id) ?? b;
      return deviceText({ kind: d.kind === "web" ? "web" : "app", label: str(d.label) ?? "", older: Array.isArray(d.endpoints) });
    }
    case "member": {
      const m = arr(get(v, "members")).find((x) => x?.sub === b.sub);
      // (one added who has not signed in yet: held under their email, `pendingOf`)
      if (typeof b.sub === "string" && isPending(b.sub)) return b.sub.slice(PENDING.length);
      return str(get(m, "name")) || str(get(m, "email")) || f.members.get(b.sub)?.email || str(b.email) || t("web-pages.security.members");
    }
    case "station":
      return str(arr(get(v, "stations")).find((x) => x?.id === b.key)?.name) || f.stations.get(b.key) || str(b.name) || b.key.slice(0, 8);
  }
  return nameOf(inner, ws);
}

export class Lock {
  readonly #inner: Inner;
  readonly ws: string;
  readonly sub: string;
  readonly #ctx: SpanContext | null;
  /// What a person does (a call): the cloud's "too many requests" waited out (the account's devices share a budget a
  /// minute), not said at once as the call's failure.
  readonly #byHand: boolean;
  /// A call a person waits on (`run`, a device approved face to face in views/pair.ts `approve`, `roster`, `added`):
  /// its reads end with that call's ASKED_MS, what no station took by then is pending (see `ASKED_MS`) and shown as
  /// what the person did (`actOf`). None: a change no one waits on (a person's own lock bound, their devices kept to
  /// it), which waits for the stations by TAKEN_MS (pending past it, not shown) and reads the cloud as long as it takes
  /// where no station answers.
  readonly #within: Asked | null;
  /// Whether the lock is still to be read before the first entry signed (within that wait): not where the call that
  /// made it read it already (`managed`).
  #toRead: boolean;
  /// The chain with this maker's last entry on, where that is pending (`#pend`): the next it signs goes on from it, as
  /// one call signs one entry after another reading nothing between (`added` one for each person, `admit` a member
  /// before their device), the second meaning nothing without the first.
  #mine: { head: Head; entries: Entry[] } | null = null;

  /// `read`: the maker read the lock already, within `within`.
  constructor(inner: Inner, ws: string, sub: string, ctx: SpanContext | null, how: { byHand?: boolean; within?: Asked; read?: boolean } = {}) {
    this.#inner = inner;
    this.ws = ws;
    this.sub = sub;
    this.#ctx = ctx;
    this.#byHand = how.byHand === true;
    this.#within = how.within ?? null;
    this.#toRead = this.#within !== null && how.read !== true;
  }

  #cloud(method: string, path: string, body: unknown = null) {
    const asked = this.#inner.provider.request(this.sub, method, `/v1/workspaces/${encodeURIComponent(this.ws)}${path}`, body, this.#ctx);
    return this.#byHand ? Effect.retry(asked, { times: LIMITED_TRIES, schedule: Schedule.spaced(LIMITED_WAIT), while: (e) => e.code === "rate_limited" }) : asked;
  }

  /// (what a lock's own act waits on: its reads may dial, requests.ts `P2P_DIAL`)
  #station(id: string, method: string, path: string, body: unknown = null) {
    return this.#inner.stations.requests.call(new StationAddr(this.ws, id), method, path, body, { ctx: this.#ctx, dial: true });
  }

  /// This device's base key: the mesh's device key.
  base(): Effect.Effect<string, CoreError> {
    return this.#base();
  }

  #base(): Effect.Effect<string, CoreError> {
    return Effect.map(this.#inner.deviceId(), (deviceId) => {
      knowBase(this.#inner, this.ws, deviceId);
      return deviceId;
    });
  }

  #kind(): "app" | "web" {
    return this.#inner.host.appKeys ? "app" : "web";
  }

  /// What is read before an entry is signed, outside the turn to sign (`append`): for a call a person waits on (`within`),
  /// the lock read once within its wait (or by its maker), and after that nothing (what is held is what it signs after,
  /// each entry it signs held); else the chain as the stations keep it (the longest that goes on from the one held), read
  /// now, or as the cloud does where none of them answers. Null: what is held as the turn begins is what it signs after.
  #before(): Effect.Effect<{ head: Head | null; entries: Entry[] } | null, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (self.#within !== null) {
        if (self.#toRead) {
          self.#toRead = false;
          yield* self.#within.wait(Effect.ignore(read(self.#inner, self.ws), { log: "Unhandled", message: "lock read before an entry is signed" }));
        }
        return null;
      }
      if (yield* readLockOf(self.#inner, self.ws, lockStations(self.#inner, self.ws))) return null;
      const r = yield* self.#cloud("GET", "/lock");
      return { head: readHead(get(r, "head")), entries: arr(get(r, "entries")) as Entry[] };
    });
  }

  /// The chain an entry would be signed after now (`#before`, or what is held).
  #chain(): Effect.Effect<{ head: Head | null; entries: Entry[] }, CoreError> {
    return Effect.map(this.#before(), (c) => {
      if (c !== null) return c;
      const h = held(this.#inner, this.ws);
      return { head: h?.head ?? null, entries: h?.entries ?? [] };
    });
  }

  /// Extracts conflict entries from a 409 `CoreError.data` (1-RTT) or falls back to `GET /lock`.
  #cloudConflictEntries(err: CoreError, timeoutMs = ASKED_MS): Effect.Effect<Entry[] | null> {
    if (isObject(err.data) && Array.isArray(err.data.entries)) {
      return Effect.succeed(err.data.entries as Entry[]);
    }
    const waitMs = Math.max(1, timeoutMs);
    return Effect.map(
      Effect.timeoutOption(Effect.orElseSucceed(this.#cloud("GET", "/lock"), () => null), waitMs),
      (o) => {
        if (o._tag !== "Some" || o.value === null) return null;
        const es = get(o.value, "entries");
        return Array.isArray(es) ? (es as Entry[]) : null;
      },
    );
  }

  /// Probes every station named by `cloudEntries` (or `inForceOf(...).f.stations` for a moved lock) to verify it
  /// explicitly answers `head: null` — and for a moved lock, also presents a cryptographically verified
  /// `LockResetReceipt` bound to `(ws, station, genesis)`. For an unmoved lock, a receipt given must verify too (one
  /// that does not fails the proof), and where every named station gave one they are returned as `resets` for the
  /// cloud's check; a station from before receipts giving none leaves `{}`. Accepts a different valid genesis only on
  /// unmoved locks when `allowOtherGenesis` is set for seq-0 `open()` definite-refusal cleanups.
  #allCloudNamedReset(
    cloudEntries: readonly Entry[],
    timeoutMs: number,
    allowOtherGenesis?: string,
  ): Effect.Effect<{ resets?: LockResetReceipt[] } | null> {
    const self = this;
    const inner = this.#inner;
    const isMoved = movedRoot(cloudEntries) !== null;
    if (isMoved && allowOtherGenesis !== undefined) return Effect.succeed(null);
    const force = isMoved ? inForceOf(inner, self.ws, cloudEntries) : null;
    if (isMoved && (force === null || force.said === "waiting")) return Effect.succeed(null);
    const named = isMoved ? [...force!.f.stations.keys()] : [...fold(cloudEntries).stations.keys()];
    if (named.length === 0) return Effect.succeed(null);
    const genesis = entryHash(cloudEntries[0]!);
    const waitMs = Math.max(1, Math.min(OTHERS_MS, timeoutMs));
    return Effect.map(
      Effect.timeoutOption(
        Effect.forEach(
          named,
          (id) =>
            Effect.map(
              Effect.result(inner.stations.requests.call(new StationAddr(self.ws, id), "GET", "/lock?after=999999999", null, { quiet: true, dial: true })),
              (r): { ok: true; receipt?: LockResetReceipt } | null => {
                if (r._tag !== "Success") return null;
                const c = classifyLockHead(r.success);
                if (c.kind === "empty") {
                  // (of a linear lock, a station giving none of this lock, from before receipts or holding a true
                  // one of an earlier lock, still counts; a forged one is no proof at all: `linearReset`)
                  const raw = get(r.success, "reset");
                  if (!isMoved) {
                    const said = linearReset(self.ws, id, genesis, raw);
                    return said === "forged" ? null : said === "none" ? { ok: true } : { ok: true, receipt: said.receipt };
                  }
                  const receipt = verifyLockResetReceipt(self.ws, id, genesis, raw);
                  return receipt !== null ? { ok: true, receipt } : null;
                }
                return !isMoved && allowOtherGenesis !== undefined && c.kind === "head" && c.head.genesis !== allowOtherGenesis
                  ? { ok: true }
                  : null;
              },
            ),
          { concurrency: 4 },
        ),
        waitMs,
      ),
      (o) => {
        if (o._tag !== "Some" || !o.value.every((x) => x !== null)) return null;
        if (!isMoved) {
          // (every station it names gave its receipt: sent with the conditional DELETE, which the cloud then checks)
          const linear = o.value.map((x) => x!.receipt);
          return linear.every((x) => x !== undefined) ? { resets: linear as LockResetReceipt[] } : {};
        }
        const resets = o.value.map((x) => x!.receipt!);
        return movedRosterCovered(inner, self.ws, cloudEntries, new Set(resets.map((r) => r.station)))
          ? { resets }
          : null;
      },
    );
  }

  /// Commits `adding` (linear tail of `chain`, or `[genesis]`) to Cloud linear CAS FIRST (`cas: true`).
  /// - Zero trust in Cloud: any conflict/recovery chain returned by Cloud is verified locally with
  ///   `verifiedWorkspaceChain(ws, ...)` (checking both `ws` scope and `checkLock` signatures) before `hold()`.
  /// - Overall deadline: the entire commit (initial POST, chunked rolling-upgrade catch-up, and lost-response GET) is
  ///   bounded by a single `CLOUD_WRITE_MS` deadline.
  /// - Rolling upgrade support: if Cloud is strictly behind our verified `held` chain on the same genesis, catches
  ///   Cloud up in bounded linear CAS chunks (<= 128 entries, <= 192 KiB per POST).
  /// - Lost-response recovery: on `HostError` (`host`), timeout, network error, or 5xx on either the initial POST or a
  ///   catch-up POST, checks `GET /lock` once to verify whether Cloud already committed the entries.
  /// - Genesis conflicts (`seq === 0`): always fail closed (`lock_exists`) without holding or auto-adopting Cloud's
  ///   chain and without sending `DELETE /lock`.
  #commitToCloud(chain: Entry[], adding: Entry[]): Effect.Effect<"ok" | { conflict: true; error: CoreError }, CoreError> {
    const self = this;
    const inner = this.#inner;
    const prefixLen = adding[0]!.seq;
    const allPresent = (entries: readonly Entry[], wanted: readonly Entry[] = adding) =>
      wanted.every((a) => entries[a.seq] !== undefined && entryHash(entries[a.seq]!) === entryHash(a));
    const isConflict = (e: CoreError) => e.code === "lock_exists" || e.code === "lock_fork" || e.code === "lock_does_not_follow" || e.code === "lock_refused";
    return Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + CLOUD_WRITE_MS;
      const remaining = () => Effect.map(Clock.currentTimeMillis, (nowMs) => Math.max(0, deadline - nowMs));
      const post = (entries: Entry[], reserveGetMs: number): Effect.Effect<unknown, CoreError> =>
        Effect.gen(function* () {
          const rem = yield* remaining();
          if (rem <= 0) return yield* Effect.fail(cloudSilent());
          const budget = rem > reserveGetMs + 1_000 ? rem - reserveGetMs : rem;
          const o = yield* Effect.timeoutOption(self.#cloud("POST", "/lock", { entries, cas: true }), budget); // timer: shared deadline reserving room for lost-response GET within CLOUD_WRITE_MS
          return o._tag === "Some" ? o.value : yield* Effect.fail(cloudSilent());
        });
      const verifyCommitted = (err: CoreError, wanted: readonly Entry[]): Effect.Effect<boolean> =>
        Effect.gen(function* () {
          if (!isUncertainCloudTransport(err)) return false;
          const rem = yield* remaining();
          if (rem <= 0) return false;
          const got = yield* self.#cloudConflictEntries(new CoreError("check", ""), Math.min(ASKED_MS, rem));
          if (got === null || !verifiedWorkspaceChain(self.ws, got, now(inner)) || !allPresent(got, wanted)) return false;
          const cloudHead: Head = { seq: got.length - 1, hash: entryHash(got.at(-1)!), genesis: entryHash(got[0]!) };
          const was = held(inner, self.ws);
          if (adding[0]!.seq > 0 && was?.head != null && cloudHead.genesis !== was.head.genesis) return false;
          if (got.length > chain.length && chain.every((e, i) => entryHash(e) === entryHash(got[i]!))) {
            yield* hold(inner, self.ws, self.sub, cloudHead, got, SEEN_KEPT, [], false, false, true);
          }
          return true;
        });

      // Shared precondition for any seq-0 genesis POST: if this device still holds a different active confirmed old
      // root, we MUST complete an authorized Cloud-confirmed `endConfirmedLock` transition FIRST (or observe a
      // concurrent clear) before issuing ANY new-genesis POST; any probe/DELETE failure fails closed with 0 POSTs.
      const newGenesisHash = adding[0]!.seq === 0 ? entryHash(adding[0]!) : null;
      const hasBlockingLocalRoot = () => {
        if (newGenesisHash === null) return null;
        const cur = held(inner, self.ws);
        return cur?.head != null && cur.cloudOnly !== true && !fold(cur.entries).disabled && cur.head.genesis !== newGenesisHash ? cur : null;
      };
      const blockingBefore = hasBlockingLocalRoot();
      if (blockingBefore !== null && blockingBefore.head !== null) {
        const resetRec = canRetryResetDelete(inner, self.ws, blockingBefore.head);
        const remPre = yield* remaining();
        const resetProof = resetRec !== null && remPre > 1_000
          ? yield* self.#allCloudNamedReset(blockingBefore.entries, remPre, resetRec.allowOther ? blockingBefore.head.genesis : undefined)
          : null;
        const proofIds = resetProof?.resets !== undefined && movedRoot(blockingBefore.entries) !== null ? new Set(resetProof.resets.map((r) => r.station)) : null;
        if (
          resetRec === null
          || resetProof === null
          || (proofIds !== null && !movedRosterCovered(inner, self.ws, blockingBefore.entries, proofIds))
        ) {
          return yield* Effect.fail(new CoreError("lock_exists", "workspace lock is still active", 409));
        }
        const delPath = `/lock?genesis=${encodeURIComponent(blockingBefore.head.genesis)}&head=${encodeURIComponent(resetRec.head)}`;
        const delBody = resetProof.resets !== undefined ? { resets: resetProof.resets } : null;
        const del = yield* Effect.timeoutOption(
          Effect.result(self.#cloud("DELETE", delPath, delBody)),
          Math.min(ASKED_MS, yield* remaining()),
        );
        if (del._tag === "None") return yield* Effect.fail(cloudSilent());
        if (del.value._tag === "Failure") return yield* Effect.fail(del.value.failure);
        const curAfterDel = held(inner, self.ws);
        if (
          proofIds !== null
          && curAfterDel?.head?.genesis === blockingBefore.head.genesis
          && !movedRosterCovered(inner, self.ws, curAfterDel.entries, proofIds)
        ) {
          return yield* Effect.fail(new CoreError("lock_exists", "workspace lock is still active", 409));
        }
        clearResetGenesis(inner, self.ws);
        endConfirmedLock(inner, self.ws, blockingBefore.head.genesis, resetRec.head);
        if (hasBlockingLocalRoot() !== null) {
          return yield* Effect.fail(new CoreError("lock_exists", "workspace lock is still active", 409));
        }
      }

      const first = yield* Effect.result(post(adding, ASKED_MS));
      if (first._tag === "Success") return "ok" as const;
      let err = first.failure;
      if (!isConflict(err)) {
        if (yield* verifyCommitted(err, adding)) return "ok" as const;
        return yield* Effect.fail(err);
      }
      const remConflict = yield* remaining();
      let cloudEntries = yield* self.#cloudConflictEntries(err, Math.min(ASKED_MS, Math.max(1, remConflict)));
      const was = held(inner, self.ws);
      // Rolling upgrade / stale-Cloud catch-up: when the missing historical prefix + `adding` fits in one POST, send
      // them together in 1 RTT; otherwise chunk ONLY the historical prefix (`< prefixLen`) and submit `adding` as one
      // atomic CAS POST so multi-entry writes never split across chunks.
      if (
        adding[0]!.seq > 0
        && cloudEntries !== null
        && was?.head != null
        && cloudEntries.length < prefixLen
        && cloudEntries.every((c, i) => entryHash(c) === entryHash(chain[i]!))
      ) {
        const combined = chunkLockEntries(chain.slice(cloudEntries.length));
        const catchupChunks = combined.length <= 1 ? combined : [...chunkLockEntries(chain.slice(cloudEntries.length, prefixLen)), adding];
        let catchupOk = true;
        for (const chunk of catchupChunks) {
          const step = yield* Effect.result(post(chunk, ASKED_MS));
          if (step._tag === "Success") continue;
          err = step.failure;
          if (!isConflict(err)) {
            if (yield* verifyCommitted(err, chunk)) continue;
            return yield* Effect.fail(err);
          }
          const remStep = yield* remaining();
          cloudEntries = yield* self.#cloudConflictEntries(err, Math.min(ASKED_MS, Math.max(1, remStep)));
          catchupOk = false;
          break;
        }
        if (catchupOk) return "ok" as const;
      }
      if (cloudEntries === null || !verifiedWorkspaceChain(self.ws, cloudEntries, now(inner))) return yield* Effect.fail(err);
      const cloudHead: Head = { seq: cloudEntries.length - 1, hash: entryHash(cloudEntries.at(-1)!), genesis: entryHash(cloudEntries[0]!) };
      if (adding[0]!.seq === 0) {
        // Retry a missed conditional `DELETE /lock?genesis=...&head=...` ONLY when THIS device recorded `resetGenesis`
        // (verified station reset or own unconfirmed seq-0 `open()`), exact `(genesis, head)` still matches Cloud's
        // current head, and every named station explicitly answers `head: null` (with verified signed reset receipts
        // for moved locks). Never auto-delete or auto-adopt any other genesis.
        const remReset = yield* remaining();
        const resetRec = canRetryResetDelete(inner, self.ws, cloudHead);
        const resetProof = resetRec !== null && remReset > 1_000
          ? yield* self.#allCloudNamedReset(cloudEntries, remReset, resetRec.allowOther ? cloudHead.genesis : undefined)
          : null;
        const proofIds = resetProof?.resets !== undefined && movedRoot(cloudEntries) !== null ? new Set(resetProof.resets.map((r) => r.station)) : null;
        if (
          resetRec !== null
          && resetProof !== null
          && (proofIds === null || movedRosterCovered(inner, self.ws, cloudEntries, proofIds))
        ) {
          const delPath = `/lock?genesis=${encodeURIComponent(cloudHead.genesis)}&head=${encodeURIComponent(resetRec.head)}`;
          const delBody = resetProof.resets !== undefined ? { resets: resetProof.resets } : null;
          const del = yield* Effect.result(
            Effect.timeoutOption(self.#cloud("DELETE", delPath, delBody), Math.min(ASKED_MS, yield* remaining())),
          );
          if (del._tag === "Success" && del.success._tag === "Some") {
            const curAfterDel = held(inner, self.ws);
            if (
              proofIds !== null
              && curAfterDel?.head?.genesis === cloudHead.genesis
              && !movedRosterCovered(inner, self.ws, curAfterDel.entries, proofIds)
            ) {
              return yield* Effect.fail(err);
            }
            clearResetGenesis(inner, self.ws);
            endConfirmedLock(inner, self.ws, cloudHead.genesis, resetRec.head);
            if (hasBlockingLocalRoot() !== null) return yield* Effect.fail(err);
            const retry = yield* Effect.result(post(adding, ASKED_MS));
            if (retry._tag === "Success") return "ok" as const;
            const rErr = retry.failure;
            if (!isConflict(rErr) && (yield* verifyCommitted(rErr, adding))) return "ok" as const;
            return yield* Effect.fail(rErr);
          }
        }
        return yield* Effect.fail(err);
      }
      if (was?.head != null && cloudHead.genesis !== was.head.genesis) return yield* Effect.fail(err);
      if (allPresent(cloudEntries)) {
        yield* hold(inner, self.ws, self.sub, cloudHead, cloudEntries, SEEN_KEPT, [], false, false, true);
        return "ok" as const;
      }
      const beforeHash = was?.head?.hash ?? null;
      yield* hold(inner, self.ws, self.sub, cloudHead, cloudEntries, SEEN_KEPT, [], false, false, true);
      const afterHeld = held(inner, self.ws);
      const afterHash = afterHeld?.head?.hash ?? null;
      if (
        afterHash !== beforeHash
        || (afterHeld?.head != null && afterHeld.head.genesis === cloudHead.genesis && afterHeld.entries.length > prefixLen)
      ) {
        return { conflict: true as const, error: err };
      }
      return yield* Effect.fail(err);
    });
  }

  /// Someone the cloud has made a member, in the lock now, as a person approves their first device: a member, whatever
  /// the cloud calls them (it lowers roles and raises none; a role above that takes someone's signature saying so, as
  /// the one who added them signed it under their email, `added`). One the lock has heard of since (another device got
  /// there first) is left as they are.
  admit(sub: string, email: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      const { entries } = yield* self.#chain();
      const f = fold(entries);
      if (f.members.has(sub)) return null;
      // Added by email before they had an account (`added`): the role the one who added them signed, the name it was
      // held under taken out. An admin makes no owner: a member then, the name left for an owner's device to make theirs.
      const name = pendingOf(email);
      const pending = name === null ? undefined : f.members.get(name);
      // (held under that name only pending here, no station up as they were added: that adding dropped, and the role it
      // gave theirs, the name never taking effect)
      const added = pending !== undefined || name === null ? undefined : pendingHeld(self.#inner, self.ws).find((x) => x.state === "waiting" && x.entry.kind === "member" && get(x.entry.body, "sub") === name);
      const role = pending?.role ?? str(get(added?.entry.body, "role")) ?? "member";
      const gives = (pending !== undefined || added !== undefined) && (role !== "owner" || signerRole(self.#inner, self.sub, entries) === "owner");
      if (added !== undefined) putPending(self.#inner, self.ws, pendingHeld(self.#inner, self.ws).filter((x) => x.id !== added.id));
      yield* self.append("member", { sub, email, role: gives ? role : "member" });
      return gives && pending !== undefined ? yield* self.append("member.remove", { sub: name }) : null;
    });
  }

  /// The owner turns the lock on, as the draft stands: the workspace's members, the devices left in (this one always,
  /// as the first signer), and the stations that answered understanding a lock and are left in (an older one, or one
  /// offline, is never in: one the lock names that does not hold it could be used against the rest). The genesis
  /// goes to the cloud and to each of those stations.
  open(forceDraft = false): Effect.Effect<unknown, CoreError> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      const v = view(inner, self.ws);
      if (get(v, "role") !== "owner") return yield* Effect.fail(new CoreError("forbidden", "only the workspace's owner turns its lock on"));
      const signer = yield* Signer.make(inner.host);
      signerKnown(inner, signer.id);
      const base = yield* self.#base();
      const p = part(inner, self.ws);
      if (forceDraft || p.devices === null || arr(get(v, "stations")).some((s) => !p.probes.has(s.id))) yield* draft(inner, self.ws);
      const origin = inner.host.cloudOrigin();
      const keysAnswer = yield* Effect.mapError(inner.host.fetch({ method: "GET", url: `${origin}/.well-known/stillfail-grant-keys`, headers: [], body: null }), (e) => CoreError.plainly("network", e));
      const cloudKeys = JSON.parse(new TextDecoder().decode(keysAnswer.body));
      const members = arr(get(v, "members")).map((m) => ({ sub: m.sub, email: m.email, role: m.role }));
      const devices: J[] = [];
      for (const d of draftDevices(inner, self.ws)) {
        if (d.id === base) devices.push({ id: base, sub: self.sub, kind: self.#kind(), label: d.label, sign_key: signer.id });
        else if (!p.excluded.has(d.id)) devices.push({ id: d.id, sub: d.sub, kind: d.kind, label: d.label, ...(d.older ? { endpoints: [d.endpoint] } : {}) });
      }
      const stations = arr(get(v, "stations"))
        .filter((s) => p.probes.get(s.id) === "ok" && !p.excluded.has(s.id))
        .map((s) => ({ key: s.id as string, name: s.name as string }));
      const u = new URL(origin);
      // (in the turn to sign, as every entry of this device's is: `append`)
      return yield* p.turn.withPermits(1)(Effect.gen(function* () {
        const genesis = signer.sign(next(self.ws, null, inner.host.nowMs() / 1000, "genesis", {
          owner: self.sub, origins: [u.origin], rp_id: u.hostname, cloud_keys: cloudKeys, members, devices, passkeys: [], stations, gateways: [],
        }));
        if (!verifiedWorkspaceChain(self.ws, [genesis], now(inner))) {
          return yield* Effect.fail(new CoreError("lock_invalid", t("core-misc.lock.chainInvalid")));
        }
        const head: Head = { seq: 0, hash: entryHash(genesis), genesis: entryHash(genesis) };
        // Workspace lock genesis MUST pass Cloud linear CAS BEFORE any station sees it so concurrent owners/devices
        // cannot fork two competing roots across stations. Never auto-adopt or auto-delete on `409 lock_exists`, and
        // only hold locally once at least one station confirms holding `head.genesis` (so a normal refresh never
        // re-installs a genesis onto a station that was reset via `stillfail lock reset`).
        yield* self.#commitToCloud([genesis], [genesis]);
        const targetIds = stations.map((s) => s.key);
        const pinned: Record<string, unknown> = {};
        if (targetIds.length === 0) {
          // Zero-station lock: Cloud CAS succeeded, so clear any stale unconfirmed `cloudOnly` view of a prior root
          // and store locally as Cloud-only so subsequent signed writes work immediately even when an excluded online
          // station answers `head: null`.
          const prior = held(inner, self.ws);
          if (prior?.head != null && prior.cloudOnly === true && prior.head.genesis !== head.genesis) {
            inner.data.put("lock", self.ws, { head: null, entries: [] });
          }
          yield* self.#taken(head, [genesis], true);
        } else {
          const wasUncertainBefore = isUncertainOpen(inner, self.ws, head.genesis);
          // Durably persist `uncertainOpens` (and atomically invalidate any prior `resetGenesis` for this same genesis)
          // BEFORE sending any station POST, so a crash/restart mid-POST OR a timed-out POST permanently blocks
          // automatic cleanup DELETE (both direct and 409-retry) for `head.genesis`.
          markUncertainOpen(inner, self.ws, head.genesis);
          yield* Effect.mapError(inner.data.writtenDurableForWorkspace(self.ws), (e) => new CoreError("storage", e.message));
          const isDefiniteRefusal = (e: CoreError) =>
            e.code === "lock_refused"
            || e.code === "lock_station"
            || e.code === "forbidden"
            || e.code === "invalid_params"
            || (typeof e.status === "number" && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429);
          const outcomes = yield* Effect.forEach(
            targetIds,
            (id) =>
              Effect.map(
                Effect.result(self.#station(id, "POST", "/lock", { entries: [genesis] })),
                (r) => {
                  if (r._tag === "Success") {
                    const h = readHead(get(r.success, "head")) ?? readHead(r.success);
                    if (h !== null && h.seq >= 0 && HEX64.test(h.hash) && h.genesis === head.genesis) {
                      pinned[id] = h;
                      return "pinned" as const;
                    }
                    pinned[id] = null;
                    return "uncertain" as const;
                  }
                  pinned[id] = { error: r.failure.message };
                  return isDefiniteRefusal(r.failure) ? ("refused" as const) : ("uncertain" as const);
                },
              ),
            { concurrency: 4 },
          );
          const pinnedIds = targetIds.filter((_, i) => outcomes[i] === "pinned");
          if (pinnedIds.length > 0) {
            if (!wasUncertainBefore && outcomes.every((o) => o !== "uncertain")) clearUncertainOpen(inner, self.ws, head.genesis);
            keepPinned(inner, self.ws, head.genesis, pinnedIds);
            yield* self.#taken(head, [genesis], false);
          } else {
            // Probe target stations with strict head parsing: only explicit `head: null` counts as `"empty"`,
            // a complete valid different-genesis `Head` counts as `"other"`, and missing/malformed `head` counts as `"unknown"`.
            const probes = yield* Effect.forEach(
              targetIds,
              (id) =>
                Effect.map(
                  Effect.result(Effect.timeoutOption(inner.stations.requests.call(new StationAddr(self.ws, id), "GET", "/lock?after=999999999", null, { quiet: true, dial: true }), ASKED_MS)),
                  (r): { kind: "pinned"; head: Head } | { kind: "empty" | "other" | "unknown" } => {
                    if (r._tag !== "Success" || r.success._tag !== "Some") return { kind: "unknown" };
                    const c = classifyLockHead(r.success.value);
                    if (c.kind === "empty") return { kind: "empty" };
                    if (c.kind === "unknown") return { kind: "unknown" };
                    return c.head.genesis === head.genesis ? { kind: "pinned", head: c.head } : { kind: "other" };
                  },
                ),
              { concurrency: 4 },
            );
            const confirmedAfter: string[] = [];
            for (let i = 0; i < targetIds.length; i++) {
              const pr = probes[i]!;
              if (pr.kind === "pinned") {
                confirmedAfter.push(targetIds[i]!);
                pinned[targetIds[i]!] = pr.head;
              }
            }
            if (confirmedAfter.length > 0) {
              if (!wasUncertainBefore && outcomes.every((o) => o !== "uncertain")) clearUncertainOpen(inner, self.ws, head.genesis);
              keepPinned(inner, self.ws, head.genesis, confirmedAfter);
              yield* self.#taken(head, [genesis], false);
            } else {
              const allDefiniteRefusal = outcomes.every((o) => o === "refused");
              if (!wasUncertainBefore && allDefiniteRefusal && probes.every((x) => x.kind === "empty" || x.kind === "other")) {
                // Every target station deterministically refused and probes confirmed none holds `head.genesis`:
                // clear the pre-POST uncertain mark and atomically delete ONLY our exact seq-0 genesis (`genesis` + `head`),
                // so if another device already advanced the chain past seq 0, Cloud rejects DELETE with 409.
                clearUncertainOpen(inner, self.ws, head.genesis);
                const del = yield* Effect.result(
                  Effect.timeoutOption(
                    self.#cloud("DELETE", `/lock?genesis=${encodeURIComponent(head.genesis)}&head=${encodeURIComponent(head.hash)}`),
                    ASKED_MS,
                  ),
                );
                const delOk = del._tag === "Success" && del.success._tag === "Some";
                const delConflict = del._tag === "Failure" && (del.failure.status === 409 || del.failure.code === "lock_exists");
                if (!delOk && !delConflict) {
                  keepResetGenesis(inner, self.ws, head.genesis, head.hash, true);
                  yield* Effect.ignore(inner.data.writtenDurableForWorkspace(self.ws));
                }
                return yield* Effect.fail(new CoreError("lock_station_refused", "no station accepted the new workspace lock"));
              }
              // `head.genesis` remains durably marked in `uncertainOpens` (and any prior `resetGenesis` for it was
              // already cleared before posting to stations), blocking both direct and 409-retry automatic DELETE.
              return yield* Effect.fail(new CoreError("lock_station_offline", "no station confirmed the new workspace lock"));
            }
          }
        }
        p.excluded.clear();
        return { head, stations: stations.map((s) => ({ id: s.key, name: s.name, pinned: pinned[s.key] ?? null })), devices: devices.length, members: members.length };
      }));
    });
  }

  /// A web page's device, 30 days more from now.
  renew(device: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      // (where the chain moved its web pages are its people's own logs': a later `web` of the same id there)
      if (movedHere(self.#inner, self.ws)) return yield* webMoved(self.#inner, self.sub, self.ws, device, "web");
      // (moved nowhere, one their own lock approved where the chain binds them to it: renewed there, and on the chain
      // too where it names the same page, `boundWeb`)
      if (boundWeb(self.#inner, self.ws, self.sub, device)) {
        const out = yield* webMoved(self.#inner, self.sub, self.ws, device, "web");
        const was = chainWeb(self.#inner, self.ws, self.sub, device);
        if (was !== undefined) yield* self.append("device", { ...was, exp: now(self.#inner) + WEB_DEVICE_SECS });
        return out;
      }
      const d = fold(held(self.#inner, self.ws)?.entries ?? []).devices.get(device);
      if (!d) return yield* Effect.fail(CoreError.invalid("no such device in the lock"));
      // (only a web page's device runs out: #8629 refuses an app's device with `exp`, so reject it here rather than
      // signing an entry checkSigned would turn into `forbidden`)
      if (d.kind !== "web") return yield* Effect.fail(CoreError.invalid("only a web page's device runs out"));
      return yield* self.append("device", { ...d, exp: now(self.#inner) + WEB_DEVICE_SECS });
    });
  }

  /// A station enrolled with the lock's hash (`--lock`), confirmed by the code it printed.
  addStation(station: string, code: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      if (shortCode(station) !== code.trim().toUpperCase()) return yield* Effect.fail(CoreError.invalid("the code does not match that station's"));
      // (where the chain moved: `station {key}` said in this person's own log, as `joinStation` says it there)
      if (movedHere(self.#inner, self.ws)) return yield* stationMoved(self.#inner, self.sub, self.ws, station);
      const s = arr(get(view(self.#inner, self.ws), "stations")).find((x) => x.id === station);
      yield* askLinear(self.#inner, self.ws, "protectStation", "station", { key: station, name: s?.name ?? "" });
      return yield* self.append("station", { key: station, name: s?.name ?? "" }, [station]);
    });
  }

  /// A station the workspace already had, not in the lock (offline or too old when it was turned on, updated since):
  /// asked whether it understands a lock, signed in, and given the whole chain, which it pins (the owner brings it: a
  /// station without a lock pins only one its owner brings, on a device the genesis names).
  joinStation(station: string): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      // The workspace as the cloud has it now: the station may have come back to it a moment ago.
      const now = yield* self.#cloud("GET", "");
      const s = arr(get(now, "stations")).find((x) => x.id === station);
      if (!s) return yield* Effect.fail(CoreError.invalid("not a station of this workspace"));
      const asked = yield* Effect.result(self.#station(station, "GET", "/lock"));
      if (asked._tag === "Failure") {
        // It takes none of this workspace's members, the lock turned on after it joined (and it not in it then): it
        // pins the lock itself once the lock names it, from the cloud (station/src/cloud/presence.ts takeFromPlane), as
        // no device of this workspace may reach it to bring it.
        if (asked.failure.code === "lock_station" && asked.failure.message === t("core-logic.mesh.lock_station.unpinned")) {
          // (the cloud is that station's only way to it: pending until it shows it took it, and sent to the cloud too)
          const f = fold(held(self.#inner, self.ws)?.entries ?? []);
          if (f.stations.has(station)) return { head: null, stations: {} };
          yield* askLinear(self.#inner, self.ws, "protectStation", "station", { key: station, name: s.name ?? "" });
          return yield* self.append("station", { key: station, name: s.name ?? "" }, [], true);
        }
        // It takes none of them for another reason (its own workspace locked and this one not): why, as it said.
        if (asked.failure.code === "lock_station") return yield* Effect.fail(asked.failure);
        const old = asked.failure.status === 404 || /404|no route/.test(asked.failure.message);
        if (old) {
          part(self.#inner, self.ws).probes.set(station, "old");
          touch(self.#inner, self.ws);
        }
        return yield* Effect.fail(new CoreError(old ? "lock_station_old" : "lock_station_offline", old ? t("core-misc.lock.stationOld", { name: s.name }) : t("core-misc.lock.stationOffline", { name: s.name })));
      }
      // It keeps another lock (another genesis): none of this one's entries would follow its own.
      const theirs = readHead(get(asked.success, "head"));
      part(self.#inner, self.ws).heads.set(station, theirs);
      if (theirs !== null && !sameLock(held(self.#inner, self.ws), theirs)) return yield* Effect.fail(otherLock(self.#inner, self.ws, station, theirs));
      yield* askLinear(self.#inner, self.ws, "protectStation", "station", { key: station, name: s.name ?? "" });
      const done = yield* self.append("station", { key: station, name: s.name ?? "" }, [station]);
      const pinned = get(get(done, "stations"), station);
      if (isObject(pinned) && typeof pinned.error === "string") return yield* Effect.fail(new CoreError("lock_station_refused", pinned.error));
      part(self.#inner, self.ws).heads.set(station, readHead(pinned));
      return done;
    });
  }

  /// One more entry, signed by this app's key, after the chain as the stations keep it: to each station of the lock,
  /// done once one of them took it (they bring each other level, lock-sync.ts), the call not waiting on the rest: one
  /// offline held an approval up until asking it gave up, some ten seconds to minutes. Sent to the cloud once a station
  /// took it, for the stations and devices from before that read it there, never waited on. Taken by none and refused by
  /// none by the call's ASKED_MS (`within`; a background signer's: TAKEN_MS), it is pending (`#pend`): the call answers
  /// at once with its row (`{pending}`), and it is brought to the stations as one is next read (`deliver`). The cloud's
  /// taking an entry never counts, but where the lock names no station at all (`#cloudOnly`). `waitFor`: the stations
  /// whose answers the call waits for, however long (one just taken in pins only what this device brings it); taken
  /// by none of them, the call fails.
  ///
  /// One entry at a time (the lock's `turn`, its part's, a Semaphore of one): whoever signs here (a person's call, and
  /// the background's `bindPerson`, `keepToPerson`, `ownLockFor`, `again`) reads first, outside the turn (`#before`),
  /// then takes its turn, signs after the head held as it begins (or the cloud's, where no station answered the read),
  /// brings it, and gives the turn up once it is on the chain held (a station took it: held then, `#taken`), refused, or
  /// pending: so no two entries of this device are ever signed after the same parent while a station may still take the
  /// first but one pending (which `deliver` signs again where it lost its place) and one signed after a pending one of
  /// the same call (`#mine`). The worst a call waits for its turn is another's bring: TAKEN_MS behind a background
  /// signer or a delivery, ASKED_MS behind another call, and a station named in `waitFor`
  /// as long as it takes to answer (an enrollment's, pressed by hand); that wait counts against the call's ASKED_MS
  /// (`within.begin`). The turn of a person's own lock (personal-lock.ts `#append`) is never held while this one is
  /// waited for, nor this one while that one is: neither is taken inside the other (what one does inside its turn forks
  /// what signs in the other); were one ever to be, it is the person's lock's first.
  ///
  /// An entry a station that keeps this lock refused (its 409: not on its head, beaten, below; or the rules), taken by
  /// none, is the turn's still (`#lost`): that station read, it is done where the chain held has it or the same said
  /// since its parent; refused where its subject was decided otherwise since, or the rules take it no more after the head
  /// (`core-misc.lock.changedMeanwhile`); else signed again after the head, AGAIN_MOST times at most; where the read
  /// moved nothing (its parent the head still), refused in the station's words, as before.
  ///
  /// `guard`: asked in the turn, of the chain the entry would be signed after, just before it is signed: a CoreError
  /// there is the call's, nothing signed (a handover's `moved`, its target made again from that head, `handOver`).
  append(kind: string, body: unknown, waitFor: string[] = [], viaCloud = false, guard?: (entries: readonly Entry[]) => CoreError | null): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      // (where the chain moved nothing follows it: nothing signed, nothing pending)
      if (movedHere(self.#inner, self.ws)) return yield* Effect.fail(lockMoved());
      const signer = yield* Signer.load(self.#inner.host);
      if (signer === null) return yield* Effect.fail(new CoreError("lock_no_signer", "this device signs nothing for the workspace lock"));
      // (a device or a member taken out at a person's asking: the vaults that held a key for them keyed anew as part of
      // it, the box key read if it must be; views/vault.ts `tookOut`)
      const out = kind === "device.remove" ? get(body, "id") : kind === "member.remove" ? get(body, "sub") : null;
      if (self.#within !== null && typeof out === "string") tookOut(self.#inner, self.ws, out);
      const after = yield* self.#before();
      if (self.#within !== null) yield* self.#within.begin();
      const guarded = (): Effect.Effect<Effect.Effect<unknown, CoreError>, CoreError> | null => {
        const why = guard?.((after ?? self.#mine)?.entries ?? held(self.#inner, self.ws)?.entries ?? []) ?? null;
        return why === null ? null : Effect.fail(why);
      };
      const rest = yield* part(self.#inner, self.ws).turn.withPermits(1)(Effect.suspend(() => self.#ahead(kind, body) ?? guarded() ?? self.#signed(signer, kind, body, waitFor, after ?? self.#mine, 0, null, viaCloud)));
      return yield* rest;
    });
  }

  /// In the turn, before an entry is signed: one that would only say again what a pending one says answers as that one
  /// (pending, nothing signed twice); past PENDING_MOST pending, none more is signed, and the call is told to wait for
  /// the stations. Null: signed.
  #ahead(kind: string, body: unknown): Effect.Effect<Effect.Effect<unknown, CoreError>, CoreError> | null {
    const waiting = pendingHeld(this.#inner, this.ws).filter((x) => x.state === "waiting");
    const same = waiting.find((x) => repeats(x, kind, body));
    if (same !== undefined) return Effect.succeed(Effect.succeed({ pending: pendingRowOf(this.#inner, this.ws, same) }));
    if (waiting.length >= PENDING_MOST) return Effect.fail(new CoreError("lock_pending_full", pastBound(stationNames(this.#inner, this.ws))));
    return null;
  }

  /// An entry of this device's the chain held went off (a read moved it to another branch, `hold`): signed again after
  /// the head, in the turn, as `#lost` does for one a station refused, by the same rules, nothing said to anyone (no one
  /// waits on it; one let be just stops). Each entry once (`hold` notes it, `handled`). `earlier`: those of this
  /// device's that lost their place with it and were made before it (`hold`'s, by hash): what it signed again of them
  /// is looked past (`againOf`'s `before`), never another entry of its own (a later act, taken directly, decides).
  again(lost: Entry, earlier: ReadonlySet<string> = new Set()): Effect.Effect<unknown, CoreError> {
    const self = this;
    return Effect.gen(function* () {
      // (nor a handover's `moved`, which is worked out again from the head by the next `handOver`)
      if (movedHere(self.#inner, self.ws) || lost.kind === "moved") return null;
      const signer = yield* Signer.load(self.#inner.host);
      if (signer === null || lost.sig?.key !== signer.id) return null;
      const p = part(self.#inner, self.ws);
      const inTurn: Effect.Effect<Effect.Effect<unknown, CoreError>, CoreError> = Effect.suspend(() => {
        const h = held(self.#inner, self.ws);
        const tries = p.tries.get(hashOf(lost)) ?? 0;
        const before = (e: Entry) => actsOf(p, e).some((x) => earlier.has(x));
        const none = Effect.succeed(Effect.succeed(null));
        if (!h?.head || fold(h.entries).disabled) return none;
        const how = againOf(h.entries, h.aside ?? [], lost, subjectOf, before);
        // (decided otherwise since by this device's own later acts alone: what the person did last stands, nothing to tell)
        const others = () => againOf(h.entries, h.aside ?? [], lost, (e) => (e !== lost && e.sig?.key === signer.id ? null : subjectOf(e)), before) === "otherwise";
        if (how === "otherwise") return Effect.as(Effect.sync(() => others() && self.#letBe(lost, {})), Effect.succeed(null));
        if (how !== "sign") return none;
        if (tries >= AGAIN_MOST) return Effect.as(Effect.sync(() => self.#letBe(lost, {})), Effect.succeed(null));
        // (signed again and refused: decided otherwise or the rules take it no more after the head, `#changed`; else in a
        // station's words, the last of AGAIN_MOST)
        return Effect.catch(self.#signed(signer, lost.kind, lost.body, [], null, tries + 1, hashOf(lost)), (err) =>
          Effect.as(Effect.sync(() => self.#letBe(lost, err.message === self.#changed(lost).message ? {} : { why: err.message })), Effect.succeed(null)));
      });
      const rest = yield* p.turn.withPermits(1)(inTurn);
      return yield* rest;
    });
  }

  /// In the turn: an entry of this device's that lost its place, taken before (the person answered it was done), not
  /// signed again: decided otherwise since by someone else, signed again AGAIN_MOST times, or refused as it was signed
  /// again (`how`: `why` a station's words). Told as a pending one that failed is (`deliver`'s `failed`: what changed
  /// meanwhile, or why), where a person asked for it (`askedHeld`); the core's own are not. Its row's id the entry as
  /// first signed; failed ones count apart from those waiting (`bounded`), so it never holds a new change back.
  #letBe(lost: Entry, how: { why?: string }): void {
    const inner = this.#inner;
    const acts = actsOf(part(inner, this.ws), lost);
    const mine = askedHeld(inner, this.ws);
    if (!acts.some((x) => mine.includes(x))) return;
    const id = acts[acts.length - 1]!;
    const items = pendingHeld(inner, this.ws);
    const row: Pending = { id, entry: lost, ...actOf(inner, this.ws, lost, true), at: lost.at * 1000, state: "failed", ...(how.why !== undefined ? { why: how.why } : { what: whatOf(inner, this.ws, lost) }) };
    putPending(inner, this.ws, items.some((x) => x.id === id) ? items.map((x) => (x.id === id ? row : x)) : [...items, row]);
  }

  /// In the turn: `kind` and `body` signed after `after` (null: what is held now), brought, and what is left of it once
  /// the turn is given up (a lock that names no station: the cloud's taking, waited on by the caller). `tries`: how many signings again of one that
  /// lost its place this is (0: the first signing).
  #signed(signer: Signer, kind: string, body: unknown, waitFor: string[], after: { head: Head | null; entries: Entry[] } | null, tries: number, of: string | null, viaCloud = false): Effect.Effect<Effect.Effect<unknown, CoreError>, CoreError> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      const h = held(inner, self.ws);
      const { head, entries } = after ?? { head: h?.head ?? null, entries: h?.entries ?? [] };
      if (head === null) return yield* Effect.fail(new CoreError("lock_none", "the workspace has no lock"));
      const entry = signer.sign(next(self.ws, head, inner.host.nowMs() / 1000, kind, body));
      const hash = entryHash(entry);
      // The whole chain: a station that is behind takes what it lacks, and skips what it has.
      const chain = [...entries, entry];
      // Checked as the stations check it before it goes: one they refuse, kept at the cloud, leaves every entry after
      // it refused there too (2026-10-28: a device the lock names without its key approved one, and a station kept
      // turning the devices approved after it away for days). Signed again, one the rules take no more after the head
      // is not: the lock changed meanwhile.
      const checked = checkSigned(entries, chain, signer.id, now(inner));
      yield* tries === 0 ? checked : Effect.mapError(checked, () => self.#changed(entry));
      const p = part(inner, self.ws);
      if (tries > 0) p.tries.set(hash, tries);
      if (tries > 0 && of !== null) p.again.set(hash, of);
      // (signed for a person, or again for one that was: theirs to be told of if it is undone, `#letBe`)
      if (self.#within !== null || (of !== null && askedHeld(inner, self.ws).includes(of))) noteAsked(inner, self.ws, hash);
      // (the stations of the lock before it and after it: one it takes out is brought it too, and one it takes in; whose
      // taking counts are those it names after it, `named`: a station taken out is brought it behind, as one gone for
      // good never would take it, and its removal would wait for it for ever)
      const named = [...fold(chain).stations.keys()];
      const stations = [...new Set([...fold(entries).stations.keys(), ...named])];
      const behind = stations.filter((s) => !named.includes(s));
      const signed: Head = { seq: entry.seq, hash, genesis: head.genesis };
      const takenBy = (id: string, said: unknown) => self.#takenBy(id, said, entry);
      // Every workspace lock mutation MUST pass Cloud linear CAS BEFORE any station delivery or local hold.
      // Fail closed when Cloud is unreachable; on 409 conflict, Cloud's returned chain was already verified locally
      // and held via `hold()` — re-evaluate with `againOf` and re-sign up to `AGAIN_MOST` times.
      const committed = yield* self.#commitToCloud(chain, [entry]);
      if (committed !== "ok") {
        p.handled.add(hash);
        const nowHeld = held(inner, self.ws);
        const how = nowHeld?.head ? againOf(nowHeld.entries, nowHeld.aside ?? [], entry, subjectOf) : "unmoved";
        if (how === "done") return Effect.succeed({ head: nowHeld!.head, stations: {} });
        if (entry.kind === "moved") return yield* Effect.fail(new CoreError(LACKING, "the chain moved on before the handover's moved"));
        if (how === "otherwise") return yield* Effect.fail(self.#changed(entry));
        if (how === "unmoved" || tries >= AGAIN_MOST) return yield* Effect.fail(committed.error);
        return yield* self.#signed(signer, entry.kind, entry.body, waitFor, null, tries + 1, of, viaCloud);
      }
      yield* self.#taken(signed, chain);
      const latestChain = held(inner, self.ws)?.entries ?? chain;
      const latestHead = held(inner, self.ws)?.head ?? signed;
      if (behind.length > 0) inner.runner.fork(Effect.ignore(self.#bring(latestChain, behind), { log: "Unhandled", message: "lock chain brought to a station taken out" }));
      if (named.length === 0) {
        return Effect.succeed({ head: latestHead, stations: {} });
      }
      if (waitFor.length > 0) {
        const pinned = yield* self.#bring(latestChain, stations.filter((s) => waitFor.includes(s)));
        const others = stations.filter((s) => !waitFor.includes(s));
        if (others.length > 0) inner.runner.fork(Effect.ignore(self.#bring(latestChain, others), { log: "Unhandled", message: "lock chain brought" }));
        const took = (yield* Effect.forEach(Object.entries(pinned), ([id, said]) => takenBy(id, said))).some((x) => x);
        if (!took) {
          const said = Object.values(pinned).map((x) => str(get(x, "error"))).find((x) => x !== null);
          const name = str(arr(get(view(inner, self.ws), "stations")).find((s) => waitFor.includes(s?.id))?.name) ?? waitFor[0]!.slice(0, 8);
          return yield* Effect.fail(new CoreError("lock_station_refused", said ?? t("core-misc.lock.stationOffline", { name })));
        }
        return Effect.succeed({ head: latestHead, stations: pinned });
      }
      // Best-effort fast-path delivery to reachable stations after Cloud linear CAS commit (offline/asleep stations
      // never stall past the call's wait and never create offline pending queues). If ZERO stations took the entry and
      // an online station explicitly refused (`lock_refused`, e.g. mixed-version fork before Wave 3 station sync),
      // read that station to converge via `carry` and surface the refusal instead of falsely claiming station receipt.
      const serving = p.serving;
      const later = named.filter((s) => !serving.has(s));
      if (later.length > 0) inner.runner.fork(Effect.ignore(self.#bring(latestChain, later), { log: "Unhandled", message: "lock chain brought" }));
      const first = yield* self.#firstTaken(latestChain, named.filter((s) => serving.has(s)), takenBy, head.genesis, self.#within ?? asked(inner));
      if ("now" in first && !first.now.took && first.now.refused !== null) {
        inner.runner.fork(Effect.ignore(readLockOf(inner, self.ws, [first.now.refused.station])));
        return yield* Effect.fail(first.now.refused.error);
      }
      if ("later" in first) {
        inner.runner.fork(
          Effect.flatMap(first.later, (b): Effect.Effect<void> => (b.refused !== null && !b.took ? Effect.ignore(readLockOf(inner, self.ws, [b.refused.station])) : Effect.void)),
        );
      }
      return Effect.succeed({ head: latestHead, stations: {} });
    });
  }

  /// In the turn: legacy pre-CAS pending entries committed via Cloud linear CAS, oldest first (`deliver`).
  deliver(): Effect.Effect<void, CoreError> {
    const self = this;
    const inner = this.#inner;
    const ws = this.ws;
    const once = Effect.gen(function* () {
      // Where the chain moved, nothing pending will be taken after it: each a person asked for is told them as one that
      // did not take effect, in the words of one let be (`#letBe`), the core's own dropped, none waiting for ever.
      if (movedHere(inner, ws)) {
        const items = pendingHeld(inner, ws);
        if (items.some((x) => x.state === "waiting")) {
          putPending(inner, ws, items.flatMap((x) => (x.state !== "waiting" ? [x] : x.act === null ? [] : [{ ...x, state: "failed" as const, what: whatOf(inner, ws, x.entry) }])));
        }
        return;
      }
      const signer = yield* Signer.load(inner.host);
      const passes = new Map<string, number>();
      for (;;) {
        const h = held(inner, ws);
        const item = pendingHeld(inner, ws).find((x) => x.state === "waiting" && (passes.get(x.id) ?? 0) < 2);
        if (item === undefined || !h?.head) return;
        passes.set(item.id, (passes.get(item.id) ?? 0) + 1);
        const fail = (how: { what?: string; why?: string; as?: "off" }) => Effect.sync(() => putPending(inner, ws, pendingHeld(inner, ws).map((x) => (x.id === item.id ? { ...x, state: "failed" as const, ...how } : x))));
        const drop = Effect.sync(() => putPending(inner, ws, pendingHeld(inner, ws).filter((x) => x.id !== item.id)));
        if (h.entries.some((e) => hashOf(e) === hashOf(item.entry))) {
          yield* drop;
          continue;
        }
        if (fold(h.entries).disabled) {
          yield* fail({ as: "off" });
          continue;
        }
        let entry = item.entry;
        // (a handover's `moved` off the head is let go: the next `handOver` works out from the head what it hands over)
        if (entry.prev !== h.head.hash && entry.kind === "moved") {
          yield* drop;
          continue;
        }
        if (entry.prev !== h.head.hash) {
          // (what this device had pending, made before it and taken since, is no decision against it: made in that
          // order; made after it, it is the later act; at the same ms, taken as the later act, the side where nothing
          // made after it is undone)
          // (one of these lost its place since and signed again, `again`, is still that act)
          const took = new Set(tookHeld(inner, ws).filter((x) => x.at < item.at).map((x) => x.hash));
          const p = part(inner, ws);
          const how = againOf(h.entries, h.aside ?? [], entry, (e) => (actsOf(p, e).some((x) => took.has(x)) ? null : subjectOf(e)));
          if (how === "done") {
            yield* drop;
            continue;
          }
          const tries = item.tries ?? 0;
          const again = how === "sign" && tries < AGAIN_MOST && signer !== null && entry.sig?.key === signer.id ? signer.sign(next(ws, h.head, inner.host.nowMs() / 1000, entry.kind, entry.body)) : null;
          const ok = again === null ? null : yield* Effect.result(checkSigned(h.entries, [...h.entries, again], signer!.id, now(inner)));
          if (again === null || ok?._tag !== "Success") {
            yield* fail({ what: whatOf(inner, ws, entry) });
            continue;
          }
          p.again.set(entryHash(again), hashOf(entry));
          if (item.act !== null) noteAsked(inner, ws, entryHash(again));
          entry = again;
          // (a new entry: the cloud not sent it, `sent` no more)
          putPending(inner, ws, pendingHeld(inner, ws).map((x) => {
            if (x.id !== item.id) return x;
            const { sent: _sent, ...rest } = x;
            return { ...rest, entry: again, tries: tries + 1 };
          }));
        }
        const chain = [...h.entries, entry];
        const signed: Head = { seq: entry.seq, hash: entryHash(entry), genesis: h.head.genesis };
        const named = [...fold(chain).stations.keys()];
        const behind = [...fold(h.entries).stations.keys()].filter((s) => !named.includes(s));
        // Legacy pre-CAS pending drain: commit via Cloud linear CAS first, then hold and fast-path forward to stations.
        const committed = yield* Effect.result(self.#commitToCloud(chain, [entry]));
        if (committed._tag === "Success" && committed.success === "ok") {
          putPending(inner, ws, pendingHeld(inner, ws).map((x) => (x.id === item.id ? { ...x, entry, sent: true } : x)));
          yield* self.#taken(signed, chain);
          const latestChain = held(inner, ws)?.entries ?? chain;
          if (behind.length > 0) inner.runner.fork(Effect.ignore(self.#bring(latestChain, behind), { log: "Unhandled", message: "pending lock entry brought to a station taken out" }));
          if (named.length > 0) inner.runner.fork(Effect.ignore(self.#bring(latestChain, named), { log: "Unhandled", message: "pending lock entry brought" }));
          continue;
        }
        if (committed._tag === "Success" && committed.success !== "ok") {
          continue;
        }
        const err = committed._tag === "Failure" ? committed.failure : null;
        if (err !== null && (err.code === "lock_refused" || err.code === "lock_fork" || err.code === "lock_does_not_follow" || err.code === "lock_exists")) {
          yield* fail({ why: err.message });
          continue;
        }
        return;
      }
    });
    return part(inner, ws).turn.withPermits(1)(once);
  }

  /// What was committed to Cloud or taken by a station (`#signed`, `open`), held here and known shown (`carry`):
  /// defaults `cloudOnly = true` so Cloud-side commits/readbacks never promote a Cloud-only root to station-confirmed
  /// (only station ACKs / matching station reads pass `cloudOnly = false`).
  #taken(signed: Head, chain: Entry[], cloudOnly = true): Effect.Effect<void> {
    return Effect.suspend(() => {
      part(this.#inner, this.ws).shown.add(signed.hash);
      this.#mine = null;
      return hold(this.#inner, this.ws, this.sub, signed, chain, SEEN_KEPT, [], false, false, cloudOnly);
    });
  }

  /// An entry that lost its place not signed again, the lock having changed meanwhile: what the person is told, what
  /// to do (look how it stands, do it again if still wanted), as `lock_refused`.
  #changed(entry: Entry): CoreError {
    return new CoreError("lock_refused", t("core-misc.lock.changedMeanwhile", { what: whatOf(this.#inner, this.ws, entry) }), 409);
  }

  /// Whether a station took `entry`, by its answer's head (`said`): by hash, that head the entry itself, or one after it
  /// on a chain that holds it at its place (the station's chain after the entry's parent read then). A head as far on
  /// another entry took none of it (an older station's answer says only how far its chain goes).
  #takenBy(id: string, said: unknown, entry: Entry): Effect.Effect<boolean> {
    const h = readHead(said);
    const hash = entryHash(entry);
    if (h === null || h.seq < entry.seq || (h.seq === entry.seq && h.hash !== hash)) return Effect.succeed(false);
    if (h.hash === hash) return Effect.succeed(true);
    return Effect.map(Effect.result(this.#station(id, "GET", `/lock?after=${entry.seq - 1}`)), (r) => {
      if (r._tag !== "Success") return false;
      return arr(get(r.success, "entries")).some((e) => {
        try {
          return e?.seq === entry.seq && entryHash(e as Entry) === hash;
        } catch {
          return false;
        }
      });
    });
  }

  /// Entries brought to each of `stations`, each on its own (one offline hears of them later): whether one of them
  /// took them (`taken`, by its answer, `#takenBy`), as soon as one did; not once none did, there are none, or none
  /// answered by TAKEN_MS. `refused`, where none took them: the refusal of one that keeps this lock (`#refusedBy`),
  /// seen once all answered or the wait ended. One refusal does not end the wait: another station may take the entry a
  /// moment after, and a taking wins. For a call a person waits on (`within`): as it stands at the end of its ASKED_MS
  /// (`now`), else the way to wait for the stations still (`later`, by TAKEN_MS from when they were brought it) and
  /// the refusal seen so far, the cloud being asked too meanwhile (`append`).
  #firstTaken(entries: Entry[], stations: string[], taken: (id: string, head: unknown) => Effect.Effect<boolean>, genesis: string, bound: Asked | null = this.#within): Effect.Effect<{ now: Brought } | { later: Effect.Effect<Brought>; refused: () => Refused | null }> {
    const self = this;
    return Effect.gen(function* () {
      if (stations.length === 0) return { now: { took: false, refused: null } };
      const done = Deferred.makeUnsafe<boolean>();
      let left = stations.length;
      let refused: Refused | null = null;
      for (const id of stations)
        self.#inner.runner.fork(Effect.flatMap(Effect.result(self.#station(id, "POST", "/lock", { entries })), (r) =>
          Effect.flatMap(r._tag === "Success" ? (letGo(entries, r.success) ? Effect.succeed(true) : taken(id, get(r.success, "head"))) : self.#letGoBefore(id, entries, r.failure), (took) => Effect.sync(() => {
            if (took) return void Deferred.doneUnsafe(done, Effect.succeed(true));
            refused ??= self.#refusedBy(id, r, genesis);
            if (--left === 0) Deferred.doneUnsafe(done, Effect.succeed(false));
          }))));
      // (the stations are brought it still, each in a fiber of its own)
      const brought = Effect.map(Effect.timeoutOption(Deferred.await(done), TAKEN_MS), (o): Brought => { // timer: a deadline
        const took = o._tag === "Some" && o.value;
        return { took, refused: took ? null : refused };
      });
      if (bound === null) return { now: yield* brought };
      const r = yield* bound.first(brought);
      return "now" in r ? r : { later: r.later, refused: () => refused };
    });
  }

  /// A station's answer to entries brought to it, where it refused them on this lock (`genesis`, the chain signed on):
  /// its 409 (another entry at their place, or the lock's rules: station/src/mesh/serve.ts), as `lock_refused` with
  /// its words, as the person's own lock says it (`personalStations.bring`); null for anything else: one keeping
  /// another lock or none, one refusing this device (`lock_unconfirmed`) or the station (`lock_station`), one from
  /// before (404), the network. Which lock it keeps is as it last said this run (`part.heads`, its GET /lock): its 409
  /// carries its head, but a station's refusal reaches the core as its code, words and status alone
  /// (station/requests.ts `httpError`). What becomes of the entry then is `#lost`'s.
  /// A `disable` a station refused (409) and that keeps no lock when asked after: it took the `disable` first another
  /// way (the cloud's push) and let this lock go, which is what was asked (`letGo`), never a refusal.
  #letGoBefore(id: string, entries: readonly Entry[], failure: CoreError): Effect.Effect<boolean> {
    if (failure.status !== 409 || entries[entries.length - 1]?.kind !== "disable") return Effect.succeed(false);
    return Effect.map(Effect.result(this.#station(id, "GET", "/lock?after=999999999")), (r) => r._tag === "Success" && get(r.success, "head") === null);
  }

  #refusedBy(id: string, r: Result.Result<unknown, CoreError>, genesis: string): Refused | null {
    if (r._tag !== "Failure" || r.failure.status !== 409) return null;
    const theirs = part(this.#inner, this.ws).heads.get(id);
    if (theirs == null || theirs.genesis !== genesis) return null;
    return { error: new CoreError("lock_refused", r.failure.message, 409), station: id };
  }

  /// Entries brought to stations (each one's answer, or why not: one offline hears of them later).
  #bring(entries: Entry[], stations: string[]): Effect.Effect<Record<string, unknown>, CoreError> {
    const self = this;
    return Effect.map(
      Effect.forEach(stations, (id) => Effect.map(Effect.result(self.#station(id, "POST", "/lock", { entries })), (r) => [id, r._tag === "Success" ? get(r.success, "head") : { error: r.failure.message }] as const), { concurrency: 4 }),
      (pairs) => Object.fromEntries(pairs),
    );
  }
}
