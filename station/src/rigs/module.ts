// The workspace's rigs as a part of the station (a station that only runs tasks, 2026-11-10; parts.ts): machines that only run what stations
// send them, each its person's (cloud/state.ts `Rig`; the rig's own side is rig/). This station sends them tasks as
// it sends another station's (jobs/remote.ts, by the rig's name), asks their person for a chat's grant (requests.ts,
// `station_use`), carries what that person signs to the rig (grants, settings, a grant taken back, the rig taken into a
// workspace in security mode: adds.ts), and shows how each rig is to the agents (`station_list`) and the app.
//
// How a rig is, is the rig's own word: it tells every station as it comes on the mesh and as it changes (`rig.hello`,
// `rig.changed`); this station asks once as it starts or first hears of a rig (`rig.describe`), never on a timer. What
// could not be brought to a rig waits here (`rig_outbox`, a granted request not delivered): brought again with a
// backoff after a failure, and at once as the rig is heard or answers station_list (carry.ts).
import { Effect, Layer } from "effect";
import type { Route } from "../api/admin.ts";
import { type Answer, type Request, error, json } from "../api/request.ts";
import { code, errorCodeOf } from "../ops/notice-code.ts";
import { rigRefusalCode } from "./refusal-codes.ts";
import type { Device, GrantBody, Signed, Timeout } from "../../../shared/rig-form.ts";
import { wellFormed } from "../../../shared/rig-form.ts";
import { grantChatTitle } from "../adb/title.ts";
import { threadAddress } from "../agents/instructions.ts";
import { activePersonKeys, shortCode } from "../../../shared/lock.ts";
import { RIG_ADD_NEEDS_PIN } from "../rig/grants.ts";
import { type Cloud, NOT_GIVEN, type Rig } from "../cloud/state.ts";
import { Refused as PeerRefused } from "../mesh/bus.ts";
import { PeerStopped } from "../mesh/peer.ts";
import { managesStation } from "../mesh/credential.ts";
import { nameOf } from "../mesh/peer-http.ts";
import { personChainsOf } from "../mesh/serve.ts";
import type { PersonChains } from "../mesh/person-chains.ts";
import { Fibers, wall } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";
import { ControlPlane, type DeviceEntry, DeviceSources, Events, Parts, Store } from "../services.ts";
import { Agents } from "../sessions/agents.ts";
import { starterOf } from "../sessions/starter.ts";
import type { Json, Opened } from "../store/store.ts";
import { RigAdds } from "./adds.ts";
import { type RigCarry, RigOutbox, carrying, isTransientRigRefusal } from "./carry.ts";
import { Refused, type RigRequest, RigRequests, endedWhy, lasting, said, saidForParent } from "./requests.ts";
import { rigTools } from "./tool.ts";

/// Match a caller-supplied chat identifier (session id, chat_create key, or exact link) against the caller's direct children.
export function resolveDirectChild(children: readonly Opened[], rawChat: string): Opened {
  const q = rawChat.trim();
  const matches = children.filter((o) => o.child === q || o.key === q || (o.link !== null && o.link === q));
  if (matches.length === 0) throw new Refused("chat is not a direct child chat you opened (give the link, key, or session id from chat_create)");
  if (matches.length > 1) throw new Refused(`multiple direct child chats match "${q}": give the chat link or session id`);
  return matches[0]!;
}

/// Pure authorization check for `rig.child.info` / `rig.delegate.grant` / `rig.delegate.release` peer RPCs.
export function verifyDelegateParent(
  isRigPeer: boolean,
  opener: Opened | null,
  peer: string,
  row: { archivedAt?: number | null; ws?: string | null } | null,
  homeWs: string | null,
  ws: string,
  allowArchived = false,
): string | null {
  if (isRigPeer) return "tasks-only stations cannot delegate rig requests";
  if (opener === null || opener.parentStation !== peer) return "not the parent station of this child chat";
  if (row === null || (!allowArchived && row.archivedAt != null)) return "child chat is archived or gone";
  if ((row.ws ?? homeWs) !== ws) return "child chat is in another workspace";
  return null;
}

/// Find the owner's personal lock chain kept on this station that actually contains `sigKey`, preferring the
/// workspace-bound genesis when it matches and falling back across all of `owner`'s kept personal logs.
export function chainForRigAdd(chains: PersonChains, owner: string, sigKey: string, boundGenesis?: string): unknown[] | null {
  const matches = (chain: unknown[] | null): boolean => activePersonKeys(chain, owner).has(sigKey);
  if (boundGenesis !== undefined) {
    const bound = chains.kept(boundGenesis);
    if (matches(bound)) return bound;
  }
  for (const [, chain] of chains.of(owner)) {
    if (matches(chain)) return chain;
  }
  return null;
}

/// Queue a persisted `rig.added` recovery row (with stored `pin` and matching owner personal-lock `chain`) when a
/// vouched rig rejects `rig.describe` with `NOT_GIVEN` (e.g. still `unpinned` or `waiting` after an older station
/// dropped the initial outbox entry). Idempotent: no-ops if an `added` row is already queued.
export function enqueueRigAddRecovery(ws: string, rig: Rig, adds: RigAdds, outbox: RigOutbox, cloud: Cloud): boolean {
  if (outbox.hasAdded(ws, rig.id)) return false;
  const held = adds.get(ws, rig.id);
  if (held === null) return false;
  const pin = adds.getPin(ws, rig.id);
  const sigKey = pin?.sig?.key ?? held.sig.key;
  const bound = cloud.locked(ws === cloud.home() ? null : ws)?.state?.persons.get(rig.owner);
  const chain = chainForRigAdd(personChainsOf(cloud), rig.owner, sigKey, bound);
  outbox.queue(ws, rig.id, "added", { signed: held, ...(pin !== null ? { pin } : {}), ...(chain !== null ? { chain } : {}) });
  return true;
}

/// What a rig says of itself (rig/module.ts `described`): who may use it.
type Described = {
  owner: string; person: string; open: boolean; settings: number; owner_email?: string; owner_name?: string; proof?: boolean;
  grants: { request: string; station: string; session: string; chat: string; title: string; by: string; timeout: Timeout; exp: number; until: number; device?: string }[];
  /// Its devices (rig/grants.ts), each with its own 免批准; none from a rig from before devices.
  devices?: (Device & { open: boolean; settings: number })[];
};
/// A rig as this station last heard it (`rig`: null, it answered as no rig), and whether it was reached then.
type Heard = { workspace: string; rig: Described | null; load?: Json; at: number; reached: boolean };

/// How a rig said a grant ended (its `why`), in the chat's words: the station's language.
const ENDED = new Set(["expired", "idle", "revoked", "released", "closed"]);
const endedWords = (why: unknown): string => endedWhy(ENDED.has(String(why)) ? (String(why) as "expired") : "over");
/// A rig asked how it is answers within this, or is shown as not reached (as station_list's stations: jobs/remote.ts).
const ASK_MS = 5000;
/// Maximum concurrent initial `meet` (`rig.proof` / `rig.describe`) dials across all workspaces so large rig rosters
/// (up to RIGS_PER_WORKSPACE) do not flood QUIC dials on boot or reconnect.
export const MEET_CONCURRENCY = 8;
/// Coalesce burst `tell(ws)` SSE pushes emitted by initial `meet` discovery into one full-list snapshot per window.
export const MEET_TELL_DEBOUNCE_MS = 50;
/// The most a statement with its person's lock takes (bytes of JSON).
const SIGNED_MAX = 512 * 1024;

const describedOf = (answer: Json): Described | null => {
  const r = answer?.rig;
  return r !== null && typeof r === "object" && typeof r.owner === "string" && Array.isArray(r.grants) ? (r as Described) : null;
};

/// What a rig takes a repeat of as the same (rig/grants.ts): what only reads it, and the statements its person signed
/// (a grant or settings taken again change nothing; one taken back, handed back or a device's again is refused there,
/// as one older than what it has, and dropped as refused). Not `rig.full` nor `rig.join`, which start a change of the
/// machine itself.
const SAME_AGAIN = new Set(["rig.describe", "rig.proof", "rig.log", "rig.grant", "rig.revoke", "rig.release", "rig.settings", "rig.device", "rig.added"]);
/// Bounded backoff delays (ms) while retrying a rig read after `PeerStopped`: a whole-station-to-rig handover closes
/// the old process's mesh connections (`STOPPING`) briefly before the new rig process finishes binding the front.
const HANDOVER_RETRY_MS = [50, 150, 300] as const;

/// `request` of rig `rig` by `ask`; one the rig takes a repeat of as the same (`SAME_AGAIN`) is retried with short bounded backoff, on a
/// connection dialed anew, while the rig's process is stopping or handing over to its next (mesh/peer.ts
/// `PeerStopped`): a whole station made one that only runs tasks hands over to its rig process just after it is listed
/// so, leaving a brief gap (~30-150 ms) between the old process closing (`STOPPING`) and the new rig process binding
/// the front, where a single zero-delay retry still met "no station reached" (side rigs, made so, 2026-11-26..30).
/// Anything else (`rig.full`, `rig.join`) is not asked again, as whether the process that stopped took it is not known.
export async function askRig(
  ask: (rig: string, request: Json) => Promise<Json>,
  rig: string,
  request: Json,
  wait: (ms: number) => Promise<void> = (ms) => wall.sleep(ms),
): Promise<Json> {
  const method = String(request?.method ?? "");
  for (let attempt = 0; ; attempt++) {
    try {
      return await ask(rig, request);
    } catch (error) {
      if (!(error instanceof PeerStopped) || !SAME_AGAIN.has(method) || attempt >= HANDOVER_RETRY_MS.length) throw error;
      const delayMs = HANDOVER_RETRY_MS[attempt]!;
      log.info("rigs", "a rig's process was stopping or handing over as it was asked: waiting to ask again, dialed anew", {
        rig: rig.slice(0, 12),
        method,
        attempt: attempt + 1,
        delayMs,
      });
      await wait(delayMs);
    }
  }
}

/// Drops stale out-of-order rig snapshots (`rig.hello`, `rig.describe`, `rig.changed`) that arrive over concurrent
/// streams after a newer `rig.grant` or `rig.changed` from the same rig process, or from a superseded previous process.
export class RigSnapshotOrder {
  readonly #seen = new Map<string, { boot: string; rev: number; retired: string[] }>();

  accept(key: string, boot: unknown, rev: unknown): boolean {
    if (typeof boot !== "string" || boot === "" || !Number.isSafeInteger(rev)) return true;
    const n = rev as number;
    const cur = this.#seen.get(key);
    if (cur === undefined) {
      this.#seen.set(key, { boot, rev: n, retired: [] });
      return true;
    }
    if (cur.boot === boot) {
      if (n < cur.rev) return false;
      cur.rev = n;
      return true;
    }
    if (cur.retired.includes(boot)) return false;
    cur.retired.push(cur.boot);
    if (cur.retired.length > 16) cur.retired.shift();
    cur.boot = boot;
    cur.rev = n;
    return true;
  }

  forget(key: string): void {
    this.#seen.delete(key);
  }
}

/// Production rig-discovery & proof-fetch scheduler (`look` / `meet` / `kickUnvouched`), exported for direct
/// end-to-end testing of multi-station recovery when a third station comes online before proof promotion.
/// Strictly event-driven (zero polling timers): re-probes only on roster changes or inbound unvouched rig contact.
export class RigMeetLoop {
  readonly #cloud: Cloud;
  readonly #adds: RigAdds;
  readonly #ask: (rig: string, request: Json) => Promise<Json>;
  readonly #onDescribed: (ws: string, rig: string, answer: Json) => void;
  readonly #onDescribeRefused: (ws: string, rig: Rig, error: unknown) => void;
  readonly #onUnreached: (ws: string, rig: Rig, error: unknown) => void;
  readonly #onNoProof: (ws: string) => void;
  readonly #onForget: (ws: string, rig: string) => void;
  readonly #askMs: number;
  readonly #asked = new Set<string>();
  readonly #queue: { ws: string; rig: Rig; k: string }[] = [];
  #meeting = 0;

  constructor(opts: {
    cloud: Cloud;
    adds: RigAdds;
    ask: (rig: string, request: Json) => Promise<Json>;
    onDescribed: (ws: string, rig: string, answer: Json) => void;
    onDescribeRefused: (ws: string, rig: Rig, error: unknown) => void;
    onUnreached: (ws: string, rig: Rig, error: unknown) => void;
    onNoProof: (ws: string) => void;
    onForget: (ws: string, rig: string) => void;
    askMs?: number;
  }) {
    this.#cloud = opts.cloud;
    this.#adds = opts.adds;
    this.#ask = opts.ask;
    this.#onDescribed = opts.onDescribed;
    this.#onDescribeRefused = opts.onDescribeRefused;
    this.#onUnreached = opts.onUnreached;
    this.#onNoProof = opts.onNoProof;
    this.#onForget = opts.onForget;
    this.#askMs = opts.askMs ?? ASK_MS;
  }

  static key(ws: string, rig: string): string {
    return `${ws}\0${rig}`;
  }

  markAsked(ws: string, rig: string): void {
    this.#asked.add(RigMeetLoop.key(ws, rig));
  }

  forget(ws: string, rig: string): void {
    this.#asked.delete(RigMeetLoop.key(ws, rig));
  }

  /// Called when an unvouched control-plane-listed rig tries to contact this station (`servePeer` or `rig.hello`):
  /// immediately re-probes `rig.proof` while the inbound call stays refused fail-closed.
  kickUnvouched(ws: string, rig: string): void {
    if (!this.#cloud.rigsNamed(ws).some((r) => r.id === rig)) return;
    this.#asked.delete(RigMeetLoop.key(ws, rig));
    this.look();
  }

  #pump(): void {
    while (this.#meeting < MEET_CONCURRENCY && this.#queue.length > 0) {
      const next = this.#queue.shift()!;
      if (!this.#asked.has(next.k)) continue;
      this.#meeting++;
      void this.#meet(next.ws, next.rig).finally(() => {
        this.#meeting--;
        this.#pump();
      });
    }
  }

  look(): void {
    if (!this.#cloud.peersCurrent) return;
    const now = new Set<string>();
    for (const m of this.#cloud.fullMemberships()) {
      for (const rig of this.#cloud.rigsNamed(m.workspace)) {
        const k = RigMeetLoop.key(m.workspace, rig.id);
        now.add(k);
        if (this.#asked.has(k)) continue;
        this.#asked.add(k);
        this.#queue.push({ ws: m.workspace, rig, k });
      }
    }
    for (const k of this.#asked) {
      if (now.has(k)) continue;
      this.#asked.delete(k);
      const [ws, rig] = k.split("\0") as [string, string];
      this.#onForget(ws, rig);
    }
    this.#pump();
  }

  async #meet(ws: string, rig: Rig): Promise<void> {
    const k = RigMeetLoop.key(ws, rig.id);
    try {
      if (this.#cloud.locked(ws === this.#cloud.home() ? null : ws) !== null && !this.#adds.holds(ws, rig)) {
        const got = await wall.within(this.#askMs, this.#ask(rig.id, { method: "rig.proof", workspace: ws }), "the rig did not answer");
        const why = got?.add == null ? "it has none" : this.#adds.take(ws, rig, got.add);
        if (why !== null) {
          log.info("rigs", "a rig the control plane names is not taken: its person has not signed for it here", { rig: rig.id.slice(0, 12), why });
          if (got?.add == null) this.#asked.delete(k);
          this.#onNoProof(ws);
          return;
        }
      }
      try {
        this.#onDescribed(ws, rig.id, await wall.within(this.#askMs, this.#ask(rig.id, { method: "rig.describe", workspace: ws }), "the rig did not answer"));
      } catch (error) {
        this.#onDescribeRefused(ws, rig, error);
        throw error;
      }
    } catch (error) {
      if (this.#cloud.locked(ws === this.#cloud.home() ? null : ws) !== null && !this.#adds.holds(ws, rig)) this.#asked.delete(k);
      this.#onUnreached(ws, rig, error);
    }
  }
}

export const RigsLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const plane = yield* ControlPlane;
    const cloud = plane.state;
    const parts = yield* Parts;
    const store = yield* Store;
    const events = yield* Events;
    const { hub, cardOutcomes, remote, forwards } = yield* Agents;
    const sources = yield* DeviceSources;
    const db = store.db;
    const self = () => cloud.state?.station ?? "";
    const secs = () => Math.floor(wall.now() / 1000);

    // Security mode: a rig is the workspace's once its person signed for it (adds.ts).
    const adds = new RigAdds({ db, cloud, chain: (genesis) => personChainsOf(cloud).kept(genesis), now: secs });
    cloud.rigVouched = (ws, rig) => adds.holds(ws, rig);
    yield* Effect.addFinalizer(() => Effect.sync(() => (cloud.rigVouched = () => false)));

    const heard = new Map<string, Heard>();
    const order = new RigSnapshotOrder();
    const key = (ws: string, rig: string) => `${ws}\0${rig}`;
    const ask = (rig: string, request: Json): Promise<Json> => askRig(remote.ask.bind(remote), rig, request);
    // What runs on a clock here: retries of what could not be brought to a rig.
    const time = new Fibers("rigs", hub.clock);
    yield* Effect.addFinalizer(() => Effect.promise(() => time.close()));

    // What waits for a rig (what its person signed, a grant it has not taken), brought again until it gets there.
    const outbox = new RigOutbox(
      db,
      ask,
      (ws, rig) => carry.later(ws, rig),
      (ws, rig, kind, body, errMsg) => {
        // Only clear an undeliverable legacy pin-less `rig_adds` row when an upgraded unpinned rig explicitly replies
        // `RIG_ADD_NEEDS_PIN` AND the sent payload had no `pin` AND the stored row still has `pin IS NULL` (never on
        // rolling-upgrade refusals from older rigs, transient handover refusals, or rows already updated with a pin).
        if (
          kind === "added"
          && errMsg === RIG_ADD_NEEDS_PIN
          && (body?.pin === undefined || body?.pin === null)
          && adds.dropIfMatches(ws, rig, body?.signed, true)
        ) {
          meetLoop.forget(ws, rig);
          tell(ws);
        }
      },
    );
    const queue = outbox.queue.bind(outbox);
    const flush = outbox.flush.bind(outbox);
    const carry: RigCarry = carrying(outbox, () => requests, time);
    yield* Effect.addFinalizer(() => Effect.sync(() => carry.close()));

    const requests = new RigRequests({
      db, hub: hub as any, cardOutcomes, home: () => cloud.home(), self, now: () => wall.now(),
      title: (r) => grantChatTitle(store, r as any),
      bring: async (r) => {
        try {
          if (r.targetStation !== undefined) {
            const got = await ask(r.targetStation, {
              method: "rig.delegate.grant",
              workspace: r.ws,
              request: {
                id: r.id, rig: r.rig, rigName: r.rigName, owner: r.owner, ownerEmail: r.ownerEmail,
                session: r.session, chat: r.chat, title: r.title, by: r.by, reason: r.reason, timeout: r.timeout, at: r.at,
              },
              signed: r.signed as unknown as Json,
              chain: (r.chain ?? null) as Json,
            });
            if (got?.delivered !== true) throw new Error("child station adopted grant but rig is not reached yet");
            return { until: Number.isSafeInteger(got?.until) ? got.until : (r.signed?.body.exp ?? 0) };
          }
          const got = await ask(r.rig, { method: "rig.grant", workspace: r.ws, signed: r.signed as unknown as Json, chain: (r.chain ?? null) as Json });
          order.accept(key(r.ws, r.rig), got?.boot, got?.rev);
          return { until: Number.isSafeInteger(got?.until) ? got.until : (r.signed?.body.exp ?? 0) };
        } catch (error) {
          if (error instanceof PeerRefused && !isTransientRigRefusal(error.message)) throw new Refused(error.message);
          throw error;
        }
      },
      unreached: (r) => carry.later(r.ws, r.rig),
      reached: (r) => carry.settled(r.ws, r.rig),
      release: (r, revoke) => {
        queue(r.ws, r.rig, revoke === null ? "release" : "revoke", (revoke === null ? { request: r.id } : { signed: revoke.signed, chain: revoke.chain ?? null }) as unknown as Json);
        void flush(r.ws, r.rig);
      },
      told: (r) => {
        // A chat's grant of a device (or of the rig, with its devices) over: its ports here close.
        if (r.status === "ended" || r.status === "denied") {
          if (r.device !== undefined) forwards.closeDevice(r.session, r.device, "its grant ended");
          else for (const d of heard.get(key(r.ws, r.rig))?.rig?.devices ?? []) if (requests.of(r.session, r.rig, d.id).length === 0) forwards.closeDevice(r.session, d.id, "its station's grant ended");
        }
        tell(r.ws);
      },
    });

    /// A workspace's rigs as the app shows them: what the control plane names, whether each is taken here (security
    /// mode), how it last said it is, and the requests of this station's chats still asked of its person.
    const listed = (ws: string): Json[] =>
      cloud.rigsNamed(ws).map((rig) => {
        const vouched = cloud.locked(ws === cloud.home() ? null : ws) === null ? undefined : adds.holds(ws, rig);
        const h = heard.get(key(ws, rig.id));
        const d = h?.rig ?? null;
        return {
          id: rig.id, name: rig.name, owner: rig.owner, owner_email: rig.owner_email, owner_name: rig.owner_name, code: shortCode(rig.id),
          ...(vouched === undefined ? {} : { vouched }),
          reached: h === undefined ? null : h.reached, at: h?.at ?? null,
          ...(d === null ? {} : { open: d.open, settings: d.settings, person: d.person, grants: d.grants.map((g) => ({ ...g, stationName: nameOf(cloud, g.station) })), devices: d.devices ?? [] }),
          requests: requests.ofRig(ws, rig.id).filter((r) => r.status === "pending" || r.delivered !== true)
            .map((r) => ({
              id: r.id, station: self(), session: r.session, chat: r.chat, title: r.title, by: r.by, reason: r.reason, timeout: r.signed?.body.timeout ?? r.timeout, at: r.at, status: r.status,
              ...(r.targetStation !== undefined ? { targetStation: r.targetStation } : {}),
              ...(r.device !== undefined ? { device: r.device, deviceName: r.deviceName ?? "" } : {}),
            })),
        } as Json;
      });
    const tellTimers = new Map<string, () => void>();
    const tell = (ws: string) => {
      const pending = tellTimers.get(ws);
      if (pending !== undefined) {
        pending();
        tellTimers.delete(ws);
      }
      events.tell("rigs", { workspace: ws, rigs: listed(ws) }, `rigs\0${ws}`, { workspace: ws });
    };
    const tellSoon = (ws: string) => {
      if (tellTimers.has(ws)) return;
      // timer: coalesce a burst of rig discovery updates into one rigs SSE snapshot per workspace
      const cancel = wall.after(MEET_TELL_DEBOUNCE_MS, () => {
        tellTimers.delete(ws);
        events.tell("rigs", { workspace: ws, rigs: listed(ws) }, `rigs\0${ws}`, { workspace: ws });
      });
      tellTimers.set(ws, cancel);
    };
    yield* Effect.addFinalizer(() => Effect.promise(() => requests.close()));
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      for (const cancel of tellTimers.values()) cancel();
      tellTimers.clear();
    }));

    const proofHealed = new Set<string>();
    const healMissingProof = (ws: string, rigId: string, d: Described | null, boot: unknown) => {
      if (d === null || d.proof === true) return;
      if (cloud.locked(ws === cloud.home() ? null : ws) === null) return;
      const rigObj = cloud.rigsNamed(ws).find((r) => r.id === rigId);
      if (rigObj === undefined || !adds.holds(ws, rigObj)) return;
      const pk = `${ws}\0${rigId}\0${String(boot ?? "")}`;
      if (proofHealed.has(pk)) return;
      proofHealed.add(pk);
      enqueueRigAddRecovery(ws, rigObj, adds, outbox, cloud);
    };

    /// How a rig says it is (it told, or was asked): kept; what waited for it brought; this station's grants it no
    /// longer lists ended, with why when it said.
    const take = (ws: string, rig: string, answer: Json, coalesce = false) => {
      if (!order.accept(key(ws, rig), answer?.boot, answer?.rev)) return;
      const d = describedOf(answer);
      heard.set(key(ws, rig), { workspace: ws, rig: d, load: answer?.load ?? null, at: wall.now(), reached: true });
      const ended = answer?.ended;
      if (ended !== null && typeof ended === "object" && typeof ended.request === "string") {
        const hit = requests.get(ended.request);
        if (hit !== null && ended.station === (hit.targetStation ?? self())) requests.endedThere(ended.request, endedWords(ended.why));
      }
      if (d !== null) {
        const byReq = new Map(d.grants.map((g) => [g.request, g]));
        for (const r of requests.ofRig(ws, rig)) {
          if (r.status !== "granted") continue;
          const wantStation = r.targetStation ?? self();
          const there = byReq.get(r.id);
          const matched = there !== undefined && there.station === wantStation ? there : undefined;
          if (r.delivered === true && matched === undefined) requests.endedThere(r.id, endedWords("over"));
          else if (r.delivered === true && matched !== undefined) requests.heldThere(r.id, matched.until);
        }
        // If a vouched rig reports no stored proof after entering trusted mode (e.g. dual-sig bootstrap followed by
        // restart before proof promotion), re-send `rig.added` over the now-verified workspace channel so other stations
        // can verify `rig.proof`.
        healMissingProof(ws, rig, d, answer?.boot);
      }
      void carry.now(ws, rig);
      if (coalesce) tellSoon(ws);
      else tell(ws);
    };

    const meetLoop = new RigMeetLoop({
      cloud,
      adds,
      ask,
      onDescribed: (ws, rigId, answer) => take(ws, rigId, answer, true),
      onDescribeRefused: (ws, rig, error) => {
        // If the rig answered NOT_GIVEN (still pinning its workspace lock or waiting for moved-lock state) and this
        // station already holds its owner-signed add, persist a recovery `rig.added` into `rig_outbox` and hand it to
        // `RigCarry` (retries with backoff, survives restarts, and flushes immediately on `station_list`).
        if (error instanceof PeerRefused && error.message === NOT_GIVEN) {
          if (enqueueRigAddRecovery(ws, rig, adds, outbox, cloud)) {
            carry.later(ws, rig.id);
            void outbox.flush(ws, rig.id);
          }
        }
      },
      onUnreached: (ws, rig, error) => {
        const was = heard.get(key(ws, rig.id));
        heard.set(key(ws, rig.id), { workspace: ws, rig: was?.rig ?? null, at: was?.at ?? 0, reached: false });
        log.info("rigs", "a rig was not reached; it tells when it is back", { rig: rig.id.slice(0, 12), error: (error as Error).message });
        tellSoon(ws);
      },
      onNoProof: (ws) => tellSoon(ws),
      onForget: (ws, rig) => {
        const k = key(ws, rig);
        heard.delete(k);
        order.forget(k);
        for (const pk of proofHealed) if (pk.startsWith(`${ws}\0${rig}\0`)) proofHealed.delete(pk);
        carry.forget(ws, rig);
      },
    });
    cloud.onUnvouchedRig = (ws, peer) => meetLoop.kickUnvouched(ws, peer);
    yield* Effect.addFinalizer(() => Effect.sync(() => { cloud.onUnvouchedRig = undefined; }));
    const look = () => meetLoop.look();
    remote.bus.whenAttached(look);
    yield* Effect.acquireRelease(Effect.sync(() => cloud.listen(look)), (off) => Effect.sync(off));

    // What a rig tells of itself: taken only from a machine that is a rig of that workspace.
    remote.bus.on(["rig.hello", "rig.changed"], async (peer, request, workspace) => {
      const ws = workspace ?? "";
      if (cloud.rigOf(peer, ws) === null) {
        meetLoop.kickUnvouched(ws, peer);
        throw new Error("not a rig of this workspace");
      }
      meetLoop.markAsked(ws, peer);
      take(ws, peer, request);
      return { ok: true };
    });

    /// The rig an agent or the app names in workspace `ws`: by its id, or its name (as cased anywhere).
    const named = (ws: string, given: string): Rig => {
      const rigs = cloud.rigsNamed(ws);
      const lower = given.toLowerCase();
      const found = rigs.filter((r) => r.id === given);
      const same = found.length > 0 ? found : rigs.filter((r) => r.name.toLowerCase() === lower);
      if (same.length > 1) throw new Refused(`${same.length} tasks-only stations are named ${given}: give the id station_list shows for the one meant`);
      if (same.length === 0) throw new Refused(`no tasks-only station ${given} in this workspace${rigs.length > 0 ? `; those it has: ${rigs.map((r) => r.name || r.id).join(", ")}` : " (it has none; a whole station needs no grant)"}`);
      if (cloud.rigOf(same[0]!.id, ws) === null) {
        const owner = same[0]!.owner_email || same[0]!.owner_name || "";
        // (coded only where there is someone to name: no email and no name, no code)
        throw new Refused(`the station ${given} is not taken into this workspace yet: its owner ${same[0]!.owner_email || same[0]!.owner} has to check its security code in still.fail first`, owner === "" ? {} : { errorCode: code("station.refused.rig.notTaken", { owner }) });
      }
      return same[0]!;
    };
    const workspaceOf = (session: string): string => {
      const row = store.getSession(session);
      if (!row) throw new Error("unknown session");
      const ws = row.ws ?? cloud.home();
      if (ws === null) throw new Refused("this station is in no workspace");
      return ws;
    };

    const resolveChild = (parentSession: string, rawChat: string): Opened => resolveDirectChild(store.openedBy(parentSession), rawChat);

    parts.tools(rigTools({
      ask: async (session, rigName, reason, timeout, signal, forChat) => {
        const ws = workspaceOf(session);
        const rig = named(ws, rigName);
        const h = heard.get(key(ws, rig.id));
        if (forChat === undefined) {
          if (h?.rig?.open === true && requests.of(session, rig.id).length === 0) return `The station ${rig.name} takes every chat of this workspace with no grant (免批准 is on): use it as any station, by its name, with station_task, station_file, peer_forward and secret_use's station.`;
          return said(await requests.ask(session, rig, ws, reason, timeout, signal));
        }
        if (store.openerOf(session)?.led === true) {
          throw new Refused("this chat is led by another chat, so approval cards here are not shown in people's pending list: ask your leader chat to request this station instead");
        }
        const child = resolveChild(session, forChat);
        const remoteStation = child.childStation !== "" && child.childStation !== self() ? child.childStation : undefined;
        if (h?.rig?.open === true && requests.of(child.child, rig.id, undefined, remoteStation).length === 0) {
          return `The station ${rig.name} takes every chat of this workspace with no grant (open access is on): your child chat can use it directly by its name.`;
        }
        if (remoteStation === undefined) {
          const childWs = workspaceOf(child.child);
          if (childWs !== ws) throw new Refused("child chat is in another workspace");
          return saidForParent(await requests.ask(child.child, rig, ws, reason, timeout, signal, undefined, { cardSession: session }));
        }
        let info: { chat: string; title: string; by: string; granted?: { id: string; timeout: Timeout } };
        try {
          info = await wall.within(ASK_MS, ask(remoteStation, { method: "rig.child.info", workspace: ws, session: child.child, rig: rig.id }), "the child chat's station did not answer");
        } catch (error) {
          throw new Refused(error instanceof PeerRefused ? error.message : `could not reach the child chat's station: ${(error as Error).message}`);
        }
        if (info?.granted !== undefined) {
          const label = info.title ? `“${info.title}” (${child.child})` : child.child;
          return `Child chat ${label} already holds grant ${info.granted.id} for ${rig.name} (${lasting(info.granted.timeout)}).`;
        }
        return saidForParent(await requests.ask(child.child, rig, ws, reason, timeout, signal, undefined, {
          cardSession: session,
          targetStation: remoteStation,
          targetInfo: { chat: String(info?.chat || child.child), title: String(info?.title || child.title || ""), by: String(info?.by ?? "") },
        }));
      },
      done: async (session, rigName, forChat) => {
        const ws = workspaceOf(session);
        const rigId = rigName === "" ? null : named(ws, rigName).id;
        if (forChat === undefined) {
          // (the rig's own grants: its devices' are device_use's to hand back)
          const ended = requests.release(session, rigId, undefined);
          return ended.length === 0 ? "This chat holds no grant of a tasks-only station and asks for none." : `Handed back: ${ended.map((r) => `${r.rigName} (${r.id})`).join(", ")}. What this chat ran there is stopped.`;
        }
        const child = resolveChild(session, forChat);
        const remoteStation = child.childStation !== "" && child.childStation !== self() ? child.childStation : undefined;
        if (remoteStation === undefined) {
          const ended = requests.release(child.child, rigId, undefined);
          return ended.length === 0
            ? `Child chat ${child.title || child.child} holds no grant of a tasks-only station and asks for none.`
            : `Handed back for child chat ${child.title || child.child}: ${ended.map((r) => `${r.rigName} (${r.id})`).join(", ")}. What it ran there is stopped.`;
        }
        const open = requests.openOf(child.child, rigId, undefined, remoteStation);
        const ended: RigRequest[] = [];
        for (const r of open) {
          if (r.status === "pending") {
            const rel = requests.releaseById(child.child, r.id, remoteStation, false);
            if (rel !== null) ended.push(rel);
            continue;
          }
          try {
            await wall.within(ASK_MS, ask(remoteStation, { method: "rig.delegate.release", workspace: ws, session: child.child, rig: r.rig, request: r.id }), "the child chat's station did not answer");
          } catch (error) {
            throw new Refused(error instanceof PeerRefused ? error.message : `could not reach the child chat's station to hand back ${r.rigName} (${r.id}): ${(error as Error).message}`);
          }
          const rel = requests.releaseById(child.child, r.id, remoteStation, false);
          if (rel !== null) ended.push(rel);
        }
        if (open.length === 0) {
          try {
            const got = await wall.within(ASK_MS, ask(remoteStation, { method: "rig.delegate.release", workspace: ws, session: child.child, rig: rigId }), "the child chat's station did not answer");
            const count = Number(got?.released ?? 0);
            if (count > 0) return `Handed back ${count} grant(s) for child chat ${child.title || child.child}. What it ran there is stopped.`;
          } catch (error) {
            throw new Refused(error instanceof PeerRefused ? error.message : `could not reach the child chat's station: ${(error as Error).message}`);
          }
        }
        return ended.length === 0
          ? `Child chat ${child.title || child.child} holds no grant of a tasks-only station and asks for none.`
          : `Handed back for child chat ${child.title || child.child}: ${ended.map((r) => `${r.rigName} (${r.id})`).join(", ")}. What it ran there is stopped.`;
      },
    }));

    // station_list: each rig after the stations, with whose it is, whether this chat may use it and who may.
    remote.setRigs(async (workspace, session, rig, answer) => {
      // (it answered: what waits for it is brought now, not waited for here; if it was unreached while vouched,
      // ensure a recovery `rig.added` is queued and retried so rolling upgrades self-heal without waiting for restart)
      if (answer !== null) {
        healMissingProof(workspace, rig.id, describedOf(answer), answer?.boot);
        void carry.now(workspace, rig.id);
      } else if (adds.holds(workspace, rig) && enqueueRigAddRecovery(workspace, rig, adds, outbox, cloud)) void carry.now(workspace, rig.id);
      else if (outbox.has(workspace, rig.id)) void carry.now(workspace, rig.id);
      const d = answer === null ? heard.get(key(workspace, rig.id))?.rig ?? null : describedOf(answer);
      const whose = `${rig.owner_name || rig.owner_email || rig.owner}${rig.owner_name && rig.owner_email ? ` <${rig.owner_email}>` : ""}`;
      const mine = requests.of(session, rig.id);
      const pending = mine.find((r) => r.status === "pending");
      const granted = mine.find((r) => r.status === "granted");
      const access = d?.open === true
        ? "open to every chat of the workspace (免批准): use it as a station, by its name"
        : granted?.delivered === true ? `granted to this chat (${lasting(granted.signed?.body.timeout ?? granted.timeout)})`
        : granted !== undefined ? "approved for this chat; it has not taken the grant yet (it was away): you are told when it has"
        : pending !== undefined ? `asked: waits for its owner to approve request ${pending.id} on the card in your chat`
        : `no grant: ask with station_use {station: "${rig.name || rig.id}", reason}; its card goes to ${rig.owner_email || whose}`;
      const until = (u: number) => new Date(u * 1000).toISOString();
      return {
        mode: "tasks", owner: whose, thisChat: access,
        ...(d === null ? { hasAccess: "unknown: it was not reached" } : {
          hasAccess: d.open ? "every chat of the workspace" : d.grants.map((g) => `${g.title ? `"${g.title}"` : g.chat}${g.by ? ` (started by ${g.by})` : ""} on ${nameOf(cloud, g.station)}, ${g.timeout.kind} ${g.timeout.seconds / 60} min, until ${until(g.until)}`),
        }),
      } as Json;
    });

    // The devices attached to the rigs, as device_list shows them and device_use asks for them (devices/module.ts).
    const deviceEntries = (ws: string, session: string): DeviceEntry[] =>
      cloud.rigsNamed(ws).flatMap((rig) => {
        if (cloud.rigOf(rig.id, ws) === null) return [];
        const h = heard.get(key(ws, rig.id));
        const d = h?.rig ?? null;
        const whole = requests.of(session, rig.id).find((r) => r.status === "granted" && r.delivered === true);
        return (d?.devices ?? []).map((dev): DeviceEntry => {
          const mine = requests.of(session, rig.id, dev.id);
          const pending = mine.find((r) => r.status === "pending");
          const granted = mine.find((r) => r.status === "granted");
          const thisChat = d!.open || dev.open ? "open to every chat of the workspace (免批准): device_use gives it at once"
            : whole !== undefined ? `this chat holds a grant of ${rig.name}, its station: device_use gives it at once`
            : granted?.delivered === true ? `granted to this chat (${lasting(granted.signed?.body.timeout ?? granted.timeout)}): device_use gives it`
            : granted !== undefined ? "approved for this chat; its station has not taken the grant yet (it was away): you are told when it has"
            : pending !== undefined ? `asked: waits for its owner to approve request ${pending.id} on the card in your chat`
            : `no grant: ask with device_use {device: "${dev.name}", reason}; its card goes to ${rig.owner_email || rig.owner}`;
          const holders = d!.grants.filter((g) => g.device === undefined || g.device === dev.id).map((g) => `${g.title ? `"${g.title}"` : g.chat}${g.by ? ` (started by ${g.by})` : ""} on ${nameOf(cloud, g.station)}${g.device === undefined ? " (a grant of the station)" : ""}`);
          return {
            id: dev.id, name: dev.name, kind: dev.kind, target: dev.target, ...(dev.baud !== undefined ? { baud: dev.baud } : {}),
            via: "rig", station: rig.id, stationName: rig.name, owner: rig.owner, ownerEmail: rig.owner_email, ownerName: rig.owner_name,
            online: h?.reached === true, thisChat, hasAccess: d!.open || dev.open ? "every chat of the workspace" : holders,
          };
        });
      });
    const mayUse = (ws: string, session: string, e: DeviceEntry): boolean => {
      const d = heard.get(key(ws, e.station))?.rig ?? null;
      const dev = d?.devices?.find((x) => x.id === e.id);
      if (d === null || dev === undefined) return false;
      if (d.open || dev.open) return true;
      return [...requests.of(session, e.station), ...requests.of(session, e.station, e.id)].some((r) => r.status === "granted" && r.delivered === true);
    };
    sources.rigs = {
      list: async (ws, session) => deviceEntries(ws, session),
      use: async (ws, session, e, reason, timeout, signal) => {
        if (mayUse(ws, session, e)) {
          if (sources.forward === null) return "Devices cannot be forwarded on this station yet.";
          return sources.forward(session, e);
        }
        const rig = named(ws, e.station);
        const t = timeout !== null && typeof timeout === "object" ? ({ kind: (timeout as Json).kind, seconds: (timeout as Json).seconds } as Timeout) : undefined;
        return said(await requests.ask(session, rig, ws, reason, t, signal, { id: e.id, name: e.name }));
      },
      // (a grant of a rig itself is station_use's to hand back)
      done: (_ws, session, e) => requests.release(session, e === null ? null : e.station, e === null ? "*" : e.id).map((r) => r.deviceName ?? r.device ?? ""),
    };
    yield* Effect.addFinalizer(() => Effect.sync(() => void (sources.rigs = null)));

    // A rig its person signed for here is signed for at the workspace's other stations too: each checks it itself.
    const vouchedElsewhere = (ws: string, rig: string, signed: Json) => {
      for (const p of cloud.membership(ws)?.peers ?? []) {
        if (typeof p?.id !== "string" || p.id === self()) continue;
        void ask(p.id, { method: "rig.add", workspace: ws, rig, signed }).catch(() => {
          // Away, or from before rigs: it asks the rig itself as it next starts (`rig.proof`).
        });
      }
    };
    remote.bus.on("rig.add", async (_peer, request, workspace) => {
      const ws = workspace ?? "";
      const rig = cloud.rigsNamed(ws).find((r) => r.id === request?.rig);
      if (rig === undefined) throw new Error("no such rig in this workspace");
      const why = adds.take(ws, rig, request.signed);
      if (why !== null) throw new Error(why);
      meetLoop.forget(ws, rig.id);
      look();
      tell(ws);
      return { vouched: true };
    });

    const assertParentPeer = (peer: string, ws: string, childSession: string, allowArchived = false) => {
      const why = verifyDelegateParent(cloud.rigOf(peer, ws) !== null, store.openerOf(childSession), peer, store.getSession(childSession), cloud.home(), ws, allowArchived);
      if (why !== null) throw new PeerRefused(why);
    };

    remote.bus.on("rig.child.info", async (peer, request, workspace) => {
      const ws = workspace ?? "";
      const childSession = typeof request?.session === "string" ? request.session : "";
      const rigId = typeof request?.rig === "string" ? request.rig : "";
      assertParentPeer(peer, ws, childSession);
      const thread = store.latestThread(childSession);
      const chat = thread !== null ? threadAddress(thread.thread.channel, thread.thread.threadTs) : childSession;
      const title = grantChatTitle(store, { session: childSession, chat } as any) ?? "";
      const by = starterOf(hub as any, childSession) ?? "";
      const open = rigId !== "" ? requests.of(childSession, rigId).find((r) => r.status === "granted" && r.delivered === true) : undefined;
      return {
        chat, title, by,
        ...(open !== undefined ? { granted: { id: open.id, timeout: open.signed?.body.timeout ?? open.timeout } } : {}),
      };
    });

    remote.bus.on("rig.delegate.grant", async (peer, request, workspace) => {
      const ws = workspace ?? "";
      const meta = request?.request;
      const childSession = typeof meta?.session === "string" ? meta.session : "";
      assertParentPeer(peer, ws, childSession);
      if (!wellFormed("grant", request?.signed)) throw new PeerRefused("not a rig's grant");
      const signed = request.signed as Signed<GrantBody>;
      const b = signed.body;
      if (b.ws !== ws || b.station !== self() || b.session !== childSession || b.request !== String(meta?.id ?? "")) {
        throw new PeerRefused("signed grant does not match delegated child chat");
      }
      const adopted = await requests.adopt({
        id: b.request, ws, session: childSession, chat: b.chat, rig: b.rig,
        rigName: typeof meta?.rigName === "string" ? meta.rigName : b.rig,
        owner: typeof meta?.owner === "string" ? meta.owner : b.sub,
        ownerEmail: typeof meta?.ownerEmail === "string" ? meta.ownerEmail : "",
        reason: typeof meta?.reason === "string" ? meta.reason : "",
        timeout: b.timeout, at: Number.isSafeInteger(meta?.at) ? meta.at : b.at,
        title: b.title, by: b.by, signed,
        ...(Array.isArray(request?.chain) ? { chain: request.chain } : {}),
      });
      if (adopted.status === "denied") throw new PeerRefused(adopted.why || "refused by rig");
      return { delivered: adopted.delivered === true, until: adopted.until ?? b.exp };
    });

    remote.bus.on("rig.delegate.release", async (peer, request, workspace) => {
      const ws = workspace ?? "";
      const childSession = typeof request?.session === "string" ? request.session : "";
      assertParentPeer(peer, ws, childSession, true);
      const reqId = typeof request?.request === "string" && request.request !== "" ? request.request : null;
      if (reqId !== null) {
        const one = requests.releaseById(childSession, reqId);
        return { released: one === null ? 0 : 1 };
      }
      const rigId = typeof request?.rig === "string" && request.rig !== "" ? request.rig : null;
      const ended = requests.release(childSession, rigId, undefined);
      return { released: ended.length };
    });

    // What a member's app asks of the rigs (the admin API: a read-only member reads, and changes nothing).
    const body = (r: Request): Json => {
      try {
        const parsed = JSON.parse(r.body.toString("utf8") || "{}");
        return parsed !== null && typeof parsed === "object" ? parsed : {};
      } catch {
        return {};
      }
    };
    const answered = (value: unknown): Answer => json(200, JSON.stringify(value));
    /// A refusal's answer: its words as they were, with the code of those words (rigs/refusal-codes.ts), none for any other.
    const rigError = (status: number, text: string) => error(status, text, rigRefusalCode(text));
    const refusing = async (run: () => Promise<Answer>): Promise<Answer> => {
      try {
        return await run();
      } catch (e) {
        if (e instanceof Refused) return error(422, e.message, errorCodeOf(e) ?? rigRefusalCode(e.message));
        throw e;
      }
    };
    const routes: Route[] = [
      { method: "GET", pattern: /^\/rigs$/, handle: async (r) => answered({ workspace: r.viewer.workspace, rigs: listed(r.viewer.workspace) }) },
      {
        // What the rig was told to run, the last of it (kept on the rig, read through this station).
        method: "GET", pattern: /^\/rigs\/([0-9a-f]{64})\/log$/,
        handle: (r, [id]) => refusing(async () => {
          const ws = r.viewer.workspace;
          const rig = named(ws, id!);
          const limit = Number(r.query.find(([k]) => k === "limit")?.[1] ?? 50);
          let got: Json;
          try {
            got = await wall.within(ASK_MS, ask(rig.id, { method: "rig.log", workspace: ws, limit: Number.isSafeInteger(limit) ? limit : 50 }), "the rig did not answer");
          } catch (e) {
            return rigError(504, (e as Error).message);
          }
          return answered({ commands: (Array.isArray(got?.commands) ? got.commands : []).map((c: Json) => ({ ...c, stationName: nameOf(cloud, String(c?.station ?? "")) })) });
        }),
      },
      {
        // A chat's request decided by the rig's person: `{allow, signed, chain}` (what their device signed, with their
        // own lock); refused with `allow: false`.
        method: "POST", pattern: /^\/rigs\/requests\/([^/]+)\/decide$/,
        handle: (r, [id]) => refusing(async () => {
          const op = body(r);
          if (r.body.length > SIGNED_MAX) return error(413, "too large");
          const why = await requests.decide(r.viewer.sub, id!, r.viewer.workspace, op.allow === true ? op.signed : null, op.chain);
          return why === null ? answered({ request: publicOf(requests.get(id!)) }) : rigError(422, why);
        }),
      },
      {
        // A grant taken back by the rig's person: `{rig, signed, chain}`. One of another station's chat is carried
        // to the rig all the same, which tells that station.
        method: "POST", pattern: /^\/rigs\/requests\/([^/]+)\/revoke$/,
        handle: (r, [id]) => refusing(async () => {
          const op = body(r);
          const ws = r.viewer.workspace;
          if (r.body.length > SIGNED_MAX) return error(413, "too large");
          const local = requests.get(id!);
          if (local !== null && local.ws === ws) {
            const why = requests.revoke(r.viewer.sub, id!, ws, op.signed, op.chain);
            return why === null ? answered({ request: publicOf(requests.get(id!)) }) : rigError(422, why);
          }
          const rig = named(ws, String(op.rig ?? ""));
          if (rig.owner !== r.viewer.sub) return rigError(403, "only the rig's owner takes a grant of it back");
          if (!wellFormed("revoke", op.signed) || op.signed.body.rig !== rig.id || op.signed.body.ws !== ws || op.signed.body.request !== id) return error(422, "not this grant's revoke");
          queue(ws, rig.id, "revoke", { signed: op.signed, chain: op.chain ?? null });
          return answered({ delivered: await flush(ws, rig.id) });
        }),
      },
      {
        // The rig's settings as its person signed them (免批准): `{signed, chain}`. Kept for a rig that is away.
        method: "POST", pattern: /^\/rigs\/([0-9a-f]{64})\/settings$/,
        handle: (r, [id]) => refusing(async () => {
          const op = body(r);
          const ws = r.viewer.workspace;
          if (r.body.length > SIGNED_MAX) return error(413, "too large");
          const rig = named(ws, id!);
          if (rig.owner !== r.viewer.sub) return rigError(403, "only the rig's owner changes its settings");
          if (!wellFormed("settings", op.signed) || op.signed.body.rig !== rig.id || op.signed.body.ws !== ws || op.signed.body.sub !== r.viewer.sub) return error(422, "not this rig's settings");
          queue(ws, rig.id, "settings", { signed: op.signed, chain: op.chain ?? null });
          return answered({ delivered: await flush(ws, rig.id) });
        }),
      },
      {
        // A device attached to the rig, or taken off it, as its person signed it: `{signed, chain}`. Kept for a rig
        // that is away; the rig checks it itself.
        method: "POST", pattern: /^\/rigs\/([0-9a-f]{64})\/devices$/,
        handle: (r, [id]) => refusing(async () => {
          const op = body(r);
          const ws = r.viewer.workspace;
          if (r.body.length > SIGNED_MAX) return error(413, "too large");
          const rig = named(ws, id!);
          if (rig.owner !== r.viewer.sub) return rigError(403, "only the station's owner attaches devices to it");
          if (!wellFormed("device", op.signed) || op.signed.body.rig !== rig.id || op.signed.body.ws !== ws || op.signed.body.sub !== r.viewer.sub) return error(422, "not this station's device");
          queue(ws, rig.id, "device", { signed: op.signed, chain: op.chain ?? null });
          return answered({ delivered: await flush(ws, rig.id) });
        }),
      },
      {
        // Security mode: the rig taken into the workspace by its person, who compared its code: `{signed}`, with what
        // the rig pins the workspace's lock by where it pins none (FB-45: `pin`, their own lock's statement where the
        // add is the workspace lock's, and `chain`, their own lock), carried to the rig as they came.
        method: "POST", pattern: /^\/rigs\/([0-9a-f]{64})\/add$/,
        handle: async (r, [id]) => {
          const op = body(r);
          const ws = r.viewer.workspace;
          if (r.body.length > SIGNED_MAX) return error(413, "too large");
          const rig = cloud.rigsNamed(ws).find((x) => x.id === id);
          if (rig === undefined) return rigError(404, "no such rig in this workspace");
          if (rig.owner !== r.viewer.sub) return rigError(403, "only the rig's owner takes it into the workspace");
          const why = adds.take(ws, rig, op.signed, op.pin ?? null);
          if (why !== null) return rigError(422, why);
          queue(ws, rig.id, "added", { signed: op.signed, ...(op.pin != null ? { pin: op.pin } : {}), ...(op.chain != null ? { chain: op.chain } : {}) });
          vouchedElsewhere(ws, rig.id, op.signed);
          meetLoop.forget(ws, rig.id);
          look();
          tell(ws);
          return answered({ vouched: true });
        },
      },
      {
        // A rig made a whole station again by its person, where they are one of the workspace's managers: `{signed,
        // chain}`, carried to the rig, which keeps it until the control plane lists it as a station (the app asks that
        // next).
        method: "POST", pattern: /^\/rigs\/([0-9a-f]{64})\/full$/,
        handle: (r, [id]) => refusing(async () => {
          const op = body(r);
          const ws = r.viewer.workspace;
          if (r.body.length > SIGNED_MAX) return error(413, "too large");
          const rig = named(ws, id!);
          if (rig.owner !== r.viewer.sub) return rigError(403, "only its owner makes it a whole station");
          if (!managesStation(r.viewer)) return rigError(403, "only the workspace's owners and admins add a whole station");
          if (!wellFormed("full", op.signed) || op.signed.body.rig !== rig.id || op.signed.body.ws !== ws || op.signed.body.sub !== r.viewer.sub) return error(422, "not signed for this station");
          try {
            await wall.within(ASK_MS, ask(rig.id, { method: "rig.full", workspace: ws, signed: op.signed, chain: op.chain ?? null }), "it did not answer");
          } catch (e) {
            if (e instanceof PeerRefused) throw new Refused(e.message);
            return rigError(504, (e as Error).message);
          }
          return answered({ ok: true });
        }),
      },
      {
        // A rig asked by its owner to join another workspace as a rig: `{signed, chain}`, forwarded to the rig.
        method: "POST", pattern: /^\/rigs\/([0-9a-f]{64})\/join$/,
        handle: (r, [id]) => refusing(async () => {
          const op = body(r);
          const ws = r.viewer.workspace;
          if (r.body.length > SIGNED_MAX) return error(413, "too large");
          const rig = named(ws, id!);
          if (rig.owner !== r.viewer.sub) return rigError(403, "only its owner adds it to another workspace");
          if (!wellFormed("join", op.signed) || op.signed.body.rig !== rig.id || op.signed.body.sub !== r.viewer.sub || op.signed.body.ws === ws) return error(422, "not signed for this station");
          try {
            const got = await wall.within(ASK_MS, ask(rig.id, { method: "rig.join", workspace: ws, signed: op.signed, chain: op.chain ?? null }), "it did not answer");
            return answered(got ?? { ok: true });
          } catch (e) {
            if (e instanceof PeerRefused) throw new Refused(e.message);
            return rigError(504, (e as Error).message);
          }
        }),
      },
      {
        // This station to run only tasks in `r.viewer.workspace` from now on (`{mode: "tasks", person}`), asked of it by a member's device:
        // `person` their own lock's hash, which it will pin.
        method: "POST", pattern: /^\/mode$/,
        handle: async (r) => {
          const op = body(r);
          if (op.mode !== "tasks" || typeof op.person !== "string" || !/^[0-9a-f]{64}$/.test(op.person)) return error(400, "mode tasks, with its person's own lock");
          const ws = r.viewer.workspace;
          if (cloud.membership(ws) === null || cloud.rigIn(ws) !== null) return rigError(409, "this station is not a whole station in this workspace");
          const sub = r.viewer.sub;
          cloud.update((st) => {
            st.rig_pending = { ...(st.rig_pending ?? {}), [ws]: { owner: sub, owner_email: r.viewer.email, owner_name: r.viewer.name ?? "", person: op.person, at: Math.floor(wall.now() / 1000) } };
            if (st.rig_due) {
              st.rig_due = st.rig_due.filter((w) => w !== ws);
              if (st.rig_due.length === 0) delete st.rig_due;
            }
          });
          return answered({ ok: true });
        },
      },
    ];
    parts.routes(routes);
  }),
);

/// A request as its person's app is given it back: without the lock that came with what they signed.
function publicOf(r: RigRequest | null): unknown {
  if (r === null) return null;
  const { chain: _, signed, ...rest } = r;
  return { ...rest, ...(signed ? { timeout: (signed.body as GrantBody).timeout } : {}) };
}
