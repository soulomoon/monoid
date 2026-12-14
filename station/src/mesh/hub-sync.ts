// What the workspace's stations keep level among them (the lock, each person's own lock and the statements' bodies, the
// ways, the stations' marks, the agents' memory), kept level through the hub (mesh/hub-protocol.ts `state`) rather than
// with each other station: the hub is one more station of the workspace to bring level with, and the only one.
//
// `HubMirror` keeps what the hub keeps of each workspace's state (filled by `state.sync` as the connection opens and by
// each `state.event` after) and answers the requests a station would answer of the same (`lock.kept`, `lock.get`,
// `lock.offer`, `lock.person.*`, `lock.bodies.*`, `ways.*`, `stationMarks.*`, `memory.*`) from it, an offer or a put
// becoming one `state.put` of what the hub lacks. So the stations' own sync (`syncWith`, `personSyncWith`,
// `bodiesSyncWith`, ways' and marks' `level`, `MemorySync`'s `#level`) runs as it is, against this one peer
// (`HUB_PEER`): a change made here costs one write to the hub and is told by it to the N-1 others, which take it the
// same way, comparing with what the hub keeps (none is written back that the hub has).
//
// The tasks-only stations (rigs) are not on the hub: the stations go on bringing their rigs level over iroh, as before
// (lock-sync.ts, person-sync.ts, ways.ts `rigsOnly`).
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Exit, Scope, Stream } from "effect";
import { log } from "../ops/log.ts";
import { working } from "../ops/awake.ts";
import { wall } from "../ops/fibers.ts";
import { type Cloud, meshDir } from "../cloud/state.ts";
import type { MeshSideShape } from "../services.ts";
import { asEntry, bodyHash, type Entry } from "../../../shared/lock.ts";
import { hashOf } from "../../../shared/log-keep.ts";
import type { Json } from "../store/store.ts";
import { type PeerBus, Refused, type PeerCall, type Rtt } from "./bus.ts";
import { HubClient, type HubDial, HubError, type HubTokenResult, loadHubPqKey } from "./hub-client.ts";
import { HubStreamBridge } from "./hub-stream-bridge.ts";
import { HUB_PEER, type HubSettings, type StateEvent, type StateItem, type StateKind, hubModeOf, hubSettingsOf, hubUrl } from "./hub-protocol.ts";
import type { Admin } from "../api/admin.ts";
import type { Accepted } from "../cloud/provider.ts";
import type { ControlPlaneShape } from "../cloud/plane.ts";
import { HubSleep } from "./hub-sleep.ts";
import { attachHubInbound, wrapPeerCallWithHub } from "./hub-transport.ts";
import { answerPeerRequest } from "./peer.ts";
import { personChainsOf } from "./serve.ts";
import { offerOff, syncWith } from "./lock-sync.ts";
import { bodiesSyncWith, personSyncWith } from "./person-sync.ts";
import type { PersonChains } from "./person-chains.ts";
import { levelMarks, stationMarksOf, type StationMarks } from "./station-marks.ts";
import { levelWays, waysOf, type Ways } from "./ways.ts";

export { HUB_PEER };

/// The kinds the stations keep level through the hub, and which of them a station brings level itself (`memory` is
/// MemorySync's, which asks HUB_PEER as any other).
export const SYNCED_KINDS: StateKind[] = ["lock", "person", "bodies", "ways", "marks", "memory", "scope", "relays", "describe"];

type Kept = { seq: number; from: string; value: Json; deleted: boolean };

const isObj = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);

/// The hub's state as this station heard it, by workspace and kind and key.
export class HubMirror {
  readonly #hub: HubClient;
  readonly #home: () => string | null;
  readonly #kept = new Map<string, Map<StateKind, Map<string, Kept>>>();
  readonly #heads = new Map<string, number>();
  /// Workspaces read whole from the hub at least once (events heard before that are kept, but are not all it keeps).
  readonly #loaded = new Set<string>();
  readonly #listeners = new Set<(ws: string, kind: StateKind) => void>();
  /// Counters (tests): puts sent, by kind.
  readonly puts = new Map<StateKind, number>();

  constructor(hub: HubClient, home: () => string | null) {
    this.#hub = hub;
    this.#home = home;
  }

  /// Told whenever what the hub keeps of `kind` in `ws` changed (by another station, or as the connection opened).
  listen(f: (ws: string, kind: StateKind) => void): () => void {
    this.#listeners.add(f);
    return () => this.#listeners.delete(f);
  }

  #told(ws: string, kind: StateKind): void {
    for (const f of [...this.#listeners]) {
      try {
        f(ws, kind);
      } catch (e) {
        log.warn("hub", "a hub state listener failed", { kind, error: (e as Error).message });
      }
    }
  }

  #of(ws: string, kind: StateKind): Map<string, Kept> {
    let byKind = this.#kept.get(ws);
    if (byKind === undefined) this.#kept.set(ws, (byKind = new Map()));
    let byKey = byKind.get(kind);
    if (byKey === undefined) byKind.set(kind, (byKey = new Map()));
    return byKey;
  }

  /// The highest seq heard of `ws` (what the next `state.sync` goes on from).
  head(ws: string): number {
    return this.#heads.get(ws) ?? 0;
  }

  /// Whether what the hub keeps of `ws` was read whole yet.
  knows(ws: string): boolean {
    return this.#loaded.has(ws);
  }

  /// Every live (not deleted) value of `kind` in `ws`, by key.
  values(ws: string, kind: StateKind): Map<string, Kept> {
    const out = new Map<string, Kept>();
    for (const [k, v] of this.#of(ws, kind)) if (!v.deleted) out.set(k, v);
    return out;
  }

  /// One key's, as heard (deleted ones too).
  get(ws: string, kind: StateKind, key: string): Kept | null {
    return this.#of(ws, kind).get(key) ?? null;
  }

  /// Items heard (a sync's answer, an event): kept where newer than what was; told, by kind.
  /// `#heads` advances only from `state.sync.ok.headSeq` in `load()`, never from out-of-band events or puts,
  /// so a gap across a Hub/NATS disconnect is always healed on the next `state.sync`.
  take(ws: string, items: StateItem[], tell = true): void {
    const changed = new Set<StateKind>();
    for (const i of items) {
      const was = this.#of(ws, i.kind).get(i.key);
      if (was !== undefined && was.seq >= i.seq) continue;
      this.#of(ws, i.kind).set(i.key, { seq: i.seq, from: i.from, value: i.value ?? null, deleted: i.deleted === true });
      changed.add(i.kind);
    }
    if (tell) for (const k of changed) this.#told(ws, k);
  }

  event(e: StateEvent): void {
    this.take(e.workspace, [e]);
  }

  /// Brings what is kept of `ws` up to the hub's (everything when nothing was heard of it, else what came after).
  async load(ws: string): Promise<void> {
    const full = !this.knows(ws);
    const got = await this.#hub.stateSync(ws, full ? 0 : this.head(ws), SYNCED_KINDS, full);
    this.take(ws, got.items, false);
    if (got.headSeq > this.head(ws)) this.#heads.set(ws, got.headSeq);
    this.#loaded.add(ws);
    for (const k of SYNCED_KINDS) this.#told(ws, k);
  }

  /// Writes `kind/key` to the hub: kept here at once (what this station's next sync compares with), let go if the hub
  /// refuses it. A compare-and-set (`cas`) that lost takes the hub's value as it is and says so (a HubError
  /// `cas_mismatch`), its listeners told to bring level again.
  async put(ws: string, kind: StateKind, key: string, value: Json, cas = false): Promise<void> {
    const was = this.#of(ws, kind).get(key);
    const me = this.#hub.station;
    this.#of(ws, kind).set(key, { seq: was?.seq ?? 0, from: me, value, deleted: false });
    this.puts.set(kind, (this.puts.get(kind) ?? 0) + 1);
    try {
      const seq = await this.#hub.statePut(ws, kind, key, value, cas ? { expectedSeq: was?.seq ?? 0 } : {});
      const now = this.#of(ws, kind).get(key);
      if (now !== undefined && now.value === value && now.seq < seq) now.seq = seq;
    } catch (e) {
      if (e instanceof HubError && e.code === "cas_mismatch" && Number.isSafeInteger(e.detail?.currentSeq)) {
        this.#of(ws, kind).set(key, { seq: e.detail.currentSeq, from: "", value: e.detail.currentValue ?? null, deleted: e.detail.currentValue == null });
        queueMicrotask(() => this.#told(ws, kind));
      } else if (was === undefined) this.#of(ws, kind).delete(key);
      else this.#of(ws, kind).set(key, was);
      throw e;
    }
  }

  /// A directory exchange (scope-exchange.ts) answered as a station answers it: the versions kept, the records wanted
  /// (16 at most, matching scope-exchange.ts's wire batch), those given written where newer.
  async #exchange(ws: string, kind: "scope" | "relays", field: "revision" | "generation", request: any): Promise<Json> {
    const versionOf = (signed: any): { node: string; v: number } | null => {
      try {
        const body = JSON.parse(String(signed?.body ?? ""));
        return typeof body?.node === "string" && Number.isSafeInteger(body?.[field]) ? { node: body.node, v: body[field] } : null;
      } catch {
        return null;
      }
    };
    const byKey = this.#of(ws, kind);
    for (const signed of Array.isArray(request?.give) ? request.give.slice(0, 16) : []) {
      const said = versionOf(signed);
      if (said === null) continue;
      const kept = byKey.get(said.node);
      if (kept !== undefined && !kept.deleted && (versionOf(kept.value)?.v ?? 0) >= said.v) continue;
      await this.put(ws, kind, said.node, signed);
    }
    const versions: Record<string, number> = {};
    const records: unknown[] = [];
    const want = new Set(Array.isArray(request?.want) ? request.want : []);
    for (const [node, k] of byKey) {
      if (k.deleted) continue;
      const v = versionOf(k.value);
      if (v === null) continue;
      versions[node] = v.v;
      if (want.has(node) && records.length < 16) records.push(k.value);
    }
    return { versions, records };
  }

  // ── the hub as a peer ──

  /// A request to HUB_PEER in `workspace` (null: the home one), answered from what the hub keeps; an offer or a put
  /// written to it. As a station answers it (lock-sync.ts `answerLock`, person-sync.ts, ways.ts, station-marks.ts,
  /// share/memory.ts `handle`), so each sync runs against it unchanged.
  readonly call: PeerCall = async (_station, workspace, request) => {
    const ws = workspace ?? this.#home() ?? "";
    if (ws === "") throw new Refused("no workspace");
    const method = typeof request?.method === "string" ? request.method : "";
    switch (method) {
      // The workspace lock: every entry kept by any station, by its hash (lock-sync.ts).
      case "lock.kept": {
        let seq = 0;
        let genesis: string | null = null;
        const hashes: string[] = [];
        for (const k of this.#of(ws, "lock").values()) {
          if (k.deleted) continue;
          const e = k.value as Entry;
          if (Number.isSafeInteger(e?.seq) && e.seq > seq) seq = e.seq;
          const h = hashOf(e);
          if (genesis === null && e?.prev === null) genesis = h;
          hashes.push(h);
        }
        // (none yet is a lock with nothing in it, which every station gives what it keeps: never one with no lock)
        return { seq, hash: null, genesis, hashes };
      }
      case "lock.get": {
        const byKey = this.#of(ws, "lock");
        const entries: unknown[] = [];
        const seen = new Set<string>();
        for (const h of Array.isArray(request.hashes) ? request.hashes : []) {
          if (typeof h !== "string" || seen.has(h)) continue;
          seen.add(h);
          const k = byKey.get(h);
          if (k !== undefined && !k.deleted) entries.push(k.value);
        }
        return { entries };
      }
      case "lock.offer": {
        const entries = (Array.isArray(request.entries) ? request.entries : []).map(asEntry).filter((e: Entry | null): e is Entry => e !== null);
        const fresh = entries.filter((e: Entry) => this.get(ws, "lock", hashOf(e)) === null);
        await Promise.all(fresh.map((e: Entry) => this.put(ws, "lock", hashOf(e), e)));
        return { taken: fresh.length, seq: 0, hash: null };
      }
      // Each person's own lock heard in the workspace: every entry of each log, by its genesis and hash.
      case "lock.person.kept": {
        const logs: Record<string, string[]> = {};
        for (const [key, k] of this.#of(ws, "person")) {
          if (k.deleted) continue;
          const [genesis, hash] = key.split(":");
          if (genesis && hash) (logs[genesis] ??= []).push(hash);
        }
        return { logs };
      }
      case "lock.person.get": {
        const genesis = String(request.genesis ?? "");
        const byKey = this.#of(ws, "person");
        const entries: unknown[] = [];
        const seen = new Set<string>();
        for (const h of Array.isArray(request.hashes) ? request.hashes : []) {
          if (typeof h !== "string" || seen.has(h)) continue;
          seen.add(h);
          const k = byKey.get(`${genesis}:${h}`);
          if (k !== undefined && !k.deleted) entries.push(k.value);
        }
        return { entries };
      }
      case "lock.person.offer": {
        const genesis = String(request.genesis ?? "");
        if (genesis === "") throw new Refused("a person's log names its genesis");
        const entries = (Array.isArray(request.entries) ? request.entries : []).map(asEntry).filter((e: Entry | null): e is Entry => e !== null);
        const fresh = entries.filter((e: Entry) => this.get(ws, "person", `${genesis}:${hashOf(e)}`) === null);
        await Promise.all(fresh.map((e: Entry) => this.put(ws, "person", `${genesis}:${hashOf(e)}`, e)));
        return { taken: fresh.length, head: { seq: -1, hash: null } };
      }
      // The statements' bodies, by their hash.
      case "lock.bodies.kept": {
        const hashes: string[] = [];
        for (const [h, k] of this.#of(ws, "bodies")) if (!k.deleted) hashes.push(h);
        return { hashes };
      }
      case "lock.bodies.get": {
        const byKey = this.#of(ws, "bodies");
        const bodies: unknown[] = [];
        const seen = new Set<string>();
        for (const h of Array.isArray(request.hashes) ? request.hashes : []) {
          if (typeof h !== "string" || seen.has(h)) continue;
          seen.add(h);
          const k = byKey.get(h);
          if (k !== undefined && !k.deleted) bodies.push(k.value);
        }
        return { bodies };
      }
      case "lock.bodies.offer": {
        const fresh: [string, unknown][] = [];
        for (const b of Array.isArray(request.bodies) ? request.bodies : []) {
          const h = bodyHash(b);
          if (h !== null && this.get(ws, "bodies", h) === null) fresh.push([h, b]);
        }
        await Promise.all(fresh.map(([h, b]) => this.put(ws, "bodies", h, b)));
        return { taken: fresh.length };
      }
      // The workspace's ways: one record.
      case "ways.get": {
        const rec = this.#of(ws, "ways").get("record");
        return { record: rec !== undefined && !rec.deleted ? rec.value : null };
      }
      case "ways.put":
        await this.put(ws, "ways", "record", request.record ?? null);
        return { taken: true };
      // The stations' marks: one record a station.
      case "stationMarks.get": {
        const marks: Record<string, unknown> = {};
        for (const [id, k] of this.#of(ws, "marks")) if (!k.deleted) marks[id] = k.value;
        return { marks };
      }
      case "stationMarks.put": {
        const given = isObj(request.marks) ? request.marks : {};
        await Promise.all(Object.entries(given).map(([id, r]) => this.put(ws, "marks", id, r)));
        return { taken: Object.keys(given) };
      }
      // The mesh directory (scope-sync.ts): each node's signed announcement (`meshScopes`, by revision) and each relay's
      // signed registration (`meshRelays`, by generation), the newest of each kept.
      case "meshScopes.exchange":
        return this.#exchange(ws, "scope", "revision", request);
      case "meshRelays.exchange":
        return this.#exchange(ws, "relays", "generation", request);
      // The agents' memory: each file's record and content (base64), by its path, written only over the version it
      // was made from (a compare-and-set): one written meanwhile by another station is taken and merged first.
      case "memory.get": {
        const files: Record<string, unknown> = {};
        for (const [path, k] of this.#of(ws, "memory")) if (!k.deleted && isObj(k.value?.rec)) files[path] = k.value.rec;
        return { files, supports: ["PROJECTS.jsonl"] };
      }
      case "memory.blobs": {
        const want = new Set(Array.isArray(request.hashes) ? request.hashes : []);
        const blobs: Record<string, string> = {};
        for (const k of this.#of(ws, "memory").values()) {
          if (k.deleted) continue;
          const h = k.value?.rec?.hash;
          if (typeof h === "string" && want.has(h) && typeof k.value?.content === "string") blobs[h] = k.value.content;
        }
        return { blobs };
      }
      case "memory.put": {
        const files = isObj(request.files) ? request.files : {};
        const blobs = isObj(request.blobs) ? request.blobs : {};
        for (const [path, rec] of Object.entries(files)) {
          const h = (rec as any)?.hash;
          const content = typeof h === "string" && h !== "" ? blobs[h] : null;
          await this.put(ws, "memory", path, { rec, ...(typeof content === "string" ? { content } : {}) }, true);
        }
        return { taken: true };
      }
    }
    throw new Refused(`unknown ${method.split(".")[0] || "hub"} method`);
  };
}

/// Backoff of a kind's sync with the hub that failed: as lock-sync.ts's peers'.
const RETRY_MS = 5_000;
const RETRY_MOST_MS = 10 * 60_000;

/// What a station keeps level through the hub, and with what.
export type HubSyncParts = {
  cloud: Cloud;
  chains: PersonChains;
  ways: Ways;
  marks: StationMarks;
  /// This station's `describe` in a workspace (remote.ts), written to the hub as it connects and as it changes.
  describe?: (ws: string) => Promise<Json>;
  /// Authoritative list of workspaces carried by this hub (defaults to `hubWorkspaces(cloud)`).
  workspaces?: () => string[];
  cloudManaged?: boolean;
  after?: (ms: number, f: () => void) => () => void;
};

type Lane = { going: boolean; again: boolean; wait: number; cancel: (() => void) | null };

/// Brings this station and the hub level, kind by kind and workspace by workspace: whenever what this station keeps
/// changes, whenever the hub tells of another's change, and as the connection opens. One failed (the hub gone
/// meanwhile, a refusal) is tried again after a backoff, or as the connection opens again.
export class HubSyncBridge {
  readonly mirror: HubMirror;
  readonly #hub: HubClient;
  readonly #p: HubSyncParts;
  readonly #after: (ms: number, f: () => void) => () => void;
  readonly #lanes = new Map<string, Lane>();
  readonly #stops: (() => void)[] = [];
  readonly #described = new Map<string, string>();
  /// Workspaces whose state is being read from the hub now.
  readonly #loading = new Set<string>();
  #stopped = false;
  /// Counters (tests): sync runs, by kind.
  readonly runs = new Map<string, number>();

  constructor(hub: HubClient, parts: HubSyncParts) {
    this.#hub = hub;
    this.#p = parts;
    this.#after = parts.after ?? wall.after;
    this.mirror = new HubMirror(hub, () => parts.cloud.home());
  }

  start(): void {
    const { cloud, chains, ways, marks } = this.#p;
    this.#stops.push(
      this.#hub.onStateEvent((e) => this.mirror.event(e)),
      this.#hub.onConnected(() => void this.#opened()),
      // (another station's describe is its own: nothing of this one's to bring level)
      this.mirror.listen((ws, kind) => void (kind === "describe" || this.#kick(kind, ws))),
      cloud.listen(() => {
        // Reconciliation closes a disabled cloud Hub. Leave its connection alone until then.
        if (this.#p.cloudManaged && cloud.state?.hub === undefined) return;
        // (a workspace joined or left, or the roster current at last: the hub told, and what it keeps read)
        this.#hub.workspacesChanged();
        this.#all();
      }),
      chains.watch(() => this.#each("person")),
      ways.listen((ws) => this.#kick("ways", ws)),
      marks.listen(() => this.#each("marks")),
    );
    if (this.#hub.connected()) void this.#opened();
  }

  stop(): void {
    this.#stopped = true;
    for (const s of this.#stops.splice(0)) s();
    for (const l of this.#lanes.values()) l.cancel?.();
    this.#lanes.clear();
  }

  /// Every lane of every workspace settled (tests): none going, none due again.
  idle(): boolean {
    return [...this.#lanes.values()].every((l) => !l.going && !l.again);
  }

  #workspaces(): string[] {
    if (this.#p.workspaces) return this.#p.workspaces();
    return hubWorkspaces(this.#p.cloud);
  }

  async #opened(): Promise<void> {
    await Promise.all(this.#workspaces().map((ws) => this.#load(ws)));
  }

  /// What the hub keeps of `ws` read (all of it the first time, what came after since), then this station's describe
  /// written; once at a time a workspace.
  async #load(ws: string): Promise<void> {
    if (this.#loading.has(ws) || this.#stopped) return;
    this.#loading.add(ws);
    try {
      await this.mirror.load(ws);
    } catch (e) {
      log.info("hub", "the hub's state was not read", { workspace: ws, error: (e as Error).message });
      return;
    } finally {
      this.#loading.delete(ws);
    }
    this.#describe(ws, true);
  }

  #all(): void {
    // (a workspace not read yet, the connection opened before the roster came: read now, each kind brought level then)
    if (this.#hub.connected()) for (const ws of this.#workspaces()) if (!this.mirror.knows(ws)) void this.#load(ws);
    for (const kind of ["lock", "person", "ways", "marks", "describe"] as const) this.#each(kind);
  }

  describeChanged(): void {
    for (const ws of this.#workspaces()) if (this.#hub.carriesConnectors(ws)) this.#describe(ws, false);
  }

  #each(kind: StateKind): void {
    for (const ws of this.#workspaces()) this.#kick(kind, ws);
  }

  /// `kind` in `ws` brought level now, or again once the one going ends.
  #kick(kind: StateKind, ws: string): void {
    if (this.#stopped) return;
    if (kind === "bodies") kind = "person";
    if (kind === "memory" || kind === "scope" || kind === "relays") return;
    if (kind === "describe") return this.#describe(ws, false);
    if (!this.#workspaces().includes(ws)) return;
    const key = `${kind}|${ws}`;
    let lane = this.#lanes.get(key);
    if (lane === undefined) this.#lanes.set(key, (lane = { going: false, again: false, wait: 0, cancel: null }));
    if (lane.going || lane.cancel !== null) {
      lane.again = true;
      if (lane.cancel !== null && !lane.going) {
        // (a retry waiting: the hub told of a change, or this station made one, so it is tried now)
        lane.cancel();
        lane.cancel = null;
        this.#run(kind, ws, lane);
      }
      return;
    }
    this.#run(kind, ws, lane);
  }

  #run(kind: StateKind, ws: string, lane: Lane): void {
    if (!this.#hub.connected() || !this.mirror.knows(ws)) {
      // (as the connection opens, every workspace is read and each kind brought level)
      lane.again = false;
      return;
    }
    lane.going = true;
    lane.again = false;
    this.runs.set(kind, (this.runs.get(kind) ?? 0) + 1);
    this.#level(kind, ws).then(
      () => {
        lane.wait = 0;
      },
      (e) => {
        if (this.#stopped) return;
        log.info("hub", "not brought level with the hub", { kind, workspace: ws, error: (e as Error).message });
        lane.wait = lane.wait === 0 ? RETRY_MS : Math.min(lane.wait * 2, RETRY_MOST_MS);
        lane.cancel = this.#after(lane.wait, () => { // timer: a retry after a failure, with a backoff
          lane.cancel = null;
          this.#run(kind, ws, lane);
        });
      },
    ).finally(() => {
      lane.going = false;
      if (lane.again && lane.cancel === null && !this.#stopped) this.#run(kind, ws, lane);
    });
  }

  /// The sync of `kind` this station runs with any other, run with the hub.
  async #level(kind: StateKind, ws: string): Promise<void> {
    const { cloud, chains, ways, marks } = this.#p;
    const call = this.mirror.call;
    const home = ws === cloud.home();
    const w = home ? null : ws;
    switch (kind) {
      case "lock": {
        // (a chain that did not move is the control plane's to keep level, as between stations: lock-sync.ts)
        if (cloud.cloudLevel?.(w) === true) return;
        if (cloud.chain(w)?.state) return syncWith(cloud, call, HUB_PEER, w);
        const off = cloud.lockOff(w);
        if (off !== null) return offerOff(cloud, call, HUB_PEER, w, off);
        // (none pinned here: what the hub keeps pins none either, as no station's does)
        return;
      }
      case "person":
        // (the people's logs wherever the chain did not move, the bodies where it is pinned: the control plane's)
        if (cloud.personCloudLevel?.(w) === true || cloud.cloudLevel?.(w, false) === true) return;
        await personSyncWith(chains, call, HUB_PEER, ws);
        return bodiesSyncWith(cloud, call, HUB_PEER, ws);
      case "ways":
        await levelWays(ways, call, HUB_PEER, ws, home);
        return;
      case "marks":
        if (cloud.rigIn(ws) !== null) return;
        await levelMarks(marks, call, HUB_PEER, ws, home);
        return;
    }
  }

  /// This station's `describe` in `ws`, written to the hub where it changed (`force`: as the connection opens).
  #describe(ws: string, force: boolean): void {
    const describe = this.#p.describe;
    const me = this.#hub.station;
    if (describe === undefined || !this.#hub.connected()) return;
    void describe(ws).then(async (said) => {
      // (its load changes as it is asked: what tells another station apart is the rest; the load is a moment's)
      const { load: _load, ...rest } = isObj(said) ? said : { said };
      const word = JSON.stringify(rest);
      if (!force && this.#described.get(ws) === word) return;
      this.#described.set(ws, word);
      await this.mirror.put(ws, "describe", me, said);
    }).catch((e) => log.info("hub", "this station's describe was not written to the hub", { workspace: ws, error: (e as Error).message }));
  }
}

// ── the hub as the mesh starts it ──

/// The workspaces a station is heard in at its hub: its unlocked whole ones, once its roster is current (as it is kept
/// level in them: HubSyncBridge); none before. Safe-mode (locked) workspaces fail closed and never join Hub so Cloud
/// cannot bypass device-signed lock trust. When `allowed` is provided (Cloud-announced allowlist), intersected with it.
export const hubWorkspaces = (cloud: Cloud, allowed?: readonly string[] | null): string[] => {
  if (!cloud.state || !cloud.peersCurrent) return [];
  const set = allowed === undefined || allowed === null ? null : new Set(allowed);
  const home = cloud.home();
  return cloud
    .fullMemberships()
    .map((m) => m.workspace)
    .filter((ws) => {
      if (set !== null && !set.has(ws)) return false;
      const wsKey = ws === home ? null : ws;
      if (cloud.locked(wsKey) !== null) return false;
      return true;
    });
};

/// Distinct persisted cursor file per Hub URL so switching Hub URLs never reuses an unrelated NATS inbox sequence.
export const hubCursorPath = (data: string, url: string): string => {
  const tag = createHash("sha256").update(url).digest("hex").slice(0, 16);
  return join(meshDir(data), `hub-cursor-${tag}.json`);
};

/// Resolves effective Hub settings: explicit local config (`hub.url` / `STILLFAIL_HUB_URL`) wins; otherwise uses
/// Cloud-announced `cloud.state.hub` (managed in the admin console). Returns null when Hub is off.
export function effectiveHubSettings(
  configRaw: any,
  cloud: Cloud,
  env: Record<string, string | undefined> = process.env,
): { settings: HubSettings; cloudManaged: boolean } | null {
  const local = hubSettingsOf(configRaw, env);
  if (local !== null) return { settings: local, cloudManaged: false };
  const cloudHub = cloud.state?.hub;
  if (!cloudHub || cloudHub.workspaces.length === 0) return null;
  if (hubWorkspaces(cloud, cloudHub.workspaces).length === 0) return null;
  const checked = hubUrl(cloudHub.url);
  if (checked === null) return null;
  return {
    settings: { url: checked, mode: hubModeOf(configRaw, env), fallback: true },
    cloudManaged: true,
  };
}

export type HubStart = {
  cloud: Cloud;
  station: string;
  data: string;
  /// The station transport over iroh (peer.ts `peerCall`): what the hub does not carry goes by it.
  iroh: PeerCall & { rtts?: () => Rtt[]; connected?: (key: string) => boolean; close?: () => void; arrived?: (conn: any) => void };
  peers: PeerBus;
  side: MeshSideShape;
  /// What answers a station's mesh directory exchange (scope-sync.ts `answer`).
  answerDirectory: (peer: string, workspace: string, request: any) => Promise<unknown>;
  /// Optional admin API: when provided, bridges user clients on the hub (`role: "client"`).
  admin?: Admin;
  up?: () => boolean;
  accepted?: () => Accepted;
  /// When true, Hub URL and allowed workspaces come from `cloud.state.hub` and JWTs come from `tokenProvider`.
  cloudManaged?: boolean;
  tokenProvider?: (pkSha256: string) => Promise<HubTokenResult | null>;
  dial?: HubDial;
  sleep?: { store: Parameters<typeof working>[0]; onSleep: () => void };
};

export function hubIdle(busy: Iterable<() => boolean>, store: Parameters<typeof working>[0], now: number): boolean {
  for (const active of busy) if (active()) return false;
  return !working(store, now);
}

/// Follow the effective Hub for as long as the mesh runs.
export const followHub = Effect.fnUntraced(function* (
  plane: Pick<ControlPlaneShape, "state" | "changes" | "hubToken">,
  config: () => unknown,
  parts: Omit<HubStart, "cloud" | "cloudManaged" | "tokenProvider">,
  directoryChanged?: (ws: string) => void,
) {
  let active: {
    key: string;
    scope: Scope.Closeable;
    hub: Effect.Success<ReturnType<typeof startHub>>;
    unsubscribe: () => void;
  } | null = null;
  const close = Effect.gen(function* () {
    const cur = active;
    if (cur === null) return;
    active = null;
    log.info("hub", "disconnecting from the workspace's hub", { url: cur.hub.client.url.split("?", 1)[0] });
    cur.unsubscribe();
    yield* Scope.close(cur.scope, Exit.void);
  });
  const reconcile = Effect.gen(function* () {
    const eff = effectiveHubSettings(config(), plane.state);
    const key = eff
      ? `${eff.cloudManaged ? "cloud" : "local"}:${eff.settings.url}:${eff.settings.mode}:${eff.settings.fallback}:${eff.settings.token ?? ""}`
      : "";
    if (active !== null && active.key === key) {
      const side = parts.side.hub;
      if (active.hub.client.workspacesChanged() && side?.current) {
        for (const f of [...side.listeners]) f(side.current);
      }
      return;
    }
    yield* close;
    if (eff === null) return;
    const scope = yield* Scope.make();
    const hub = yield* startHub(eff.settings, {
      ...parts,
      cloud: plane.state,
      cloudManaged: eff.cloudManaged,
      ...(eff.cloudManaged ? {
        tokenProvider: async (pkSha256) => {
          const r = await Effect.runPromise(plane.hubToken(pkSha256));
          if (hubUrl(r.hub_url) !== eff.settings.url) throw new Error("station Hub token is for a different Hub");
          return { token: r.token, expiresAt: r.expires_at, workspaces: r.workspaces };
        },
      } : {}),
    }).pipe(Scope.provide(scope));
    const unsubscribe = hub.bridge.mirror.listen((ws, kind) => {
      if (kind === "scope" || kind === "relays") directoryChanged?.(ws);
    });
    active = { key, scope, hub, unsubscribe };
  });
  yield* Effect.addFinalizer(() => close);
  yield* reconcile.pipe(Effect.catch((e) => Effect.sync(() => log.warn("hub", "initial hub reconcile failed (continuing on mesh)", { error: String(e) }))));
  yield* Effect.forkScoped(plane.changes.pipe(
    Stream.runForEach(() => reconcile.pipe(Effect.catch((e) => Effect.sync(() => log.warn("hub", "hub reconcile failed", { error: String(e) }))))),
  ));
  return () => active?.hub;
});

/// The station connected through its hub for as long as the scope lasts: its requests to the workspace's stations
/// asked through it (`call`, attached to PeerBus in place of iroh's), theirs answered as they come through it, its
/// state kept level through it, and a serverless one let sleep when idle.
export function startHub(settings: HubSettings, s: HubStart) {
  return Effect.gen(function* () {
    const { cloud, peers, side } = s;
    const allowedWorkspaces = () => (s.cloudManaged ? (cloud.state?.hub?.workspaces ?? []) : null);
    const workspaces = () => hubWorkspaces(cloud, allowedWorkspaces());
    const client = yield* Effect.acquireRelease(
      Effect.sync(() => new HubClient({
        url: settings.url, station: s.station, mode: settings.mode,
        ...(settings.token ? { token: settings.token } : {}),
        ...(s.tokenProvider ? { tokenProvider: s.tokenProvider } : {}),
        pqKey: loadHubPqKey(join(meshDir(s.data), "hub-mldsa87.key")),
        workspaces,
        cursorPath: hubCursorPath(s.data, settings.url),
        wakeHandleFile: process.env.STILLFAIL_HUB_WAKE_HANDLE_FILE,
        ...(s.dial ? { dial: s.dial } : {}),
      })),
      (c) => Effect.promise(async () => {
        c.stop();
        await c.written();
      }),
    );
    const carries = (ws: string) => client.connected() && workspaces().includes(ws);
    const bridge = new HubSyncBridge(client, {
      cloud, chains: personChainsOf(cloud), ways: waysOf(cloud), marks: stationMarksOf(cloud),
      workspaces, cloudManaged: s.cloudManaged,
      describe: async (ws) => (await peers.handle(ws, s.station, { method: "describe", workspace: ws })) as Json,
    });
    const call = wrapPeerCallWithHub(client, s.iroh, {
      home: () => cloud.home(),
      inWorkspace: (station, ws) => workspaces().includes(ws) && cloud.membership(ws)?.peers.some((p) => p?.id === station) === true,
      fallback: settings.fallback,
      mirror: bridge.mirror.call,
    });
    attachHubInbound(client, (peer, ws, request) => {
      if (!carries(ws)) return Promise.reject(new Refused("workspace is not enabled on this hub"));
      if (peer === HUB_PEER && client.carriesConnectors(ws)) {
        if (request?.method === "connect.event" || (request?.method === "connect.list" && request.workspace === ws)) {
          return peers.handle(ws, peer, request);
        }
      }
      return answerPeerRequest(cloud, peers, s.answerDirectory, peer, ws, request);
    });
    const clientBridge = s.admin !== undefined
      ? new HubStreamBridge(client, { cloud, admin: s.admin, workspaces, ...(s.up ? { up: s.up } : {}), ...(s.accepted ? { accepted: s.accepted } : {}) })
      : null;
    let offConn: (() => void) | null = null;
    let offDisc: (() => void) | null = null;
    const notifyHub = () => {
      const hub = side.hub;
      if (hub !== undefined && hub.current?.mirror === bridge.mirror) {
        for (const f of [...hub.listeners]) f(hub.current);
      }
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const hub = side.hub;
        if (hub !== undefined) {
          hub.current = { mirror: bridge.mirror, client, carries, describeChanged: () => bridge.describeChanged() };
          for (const f of [...hub.listeners]) f(hub.current);
        }
        offConn = client.onConnected(notifyHub);
        offDisc = client.onDisconnected(notifyHub);
        clientBridge?.start();
        bridge.start();
        client.start();
        log.info("hub", "connecting through the workspace's hub", { url: settings.url, mode: settings.mode });
      }),
      () => Effect.sync(() => {
        offConn?.();
        offDisc?.();
        offConn = null;
        offDisc = null;
        clientBridge?.stop();
        bridge.stop();
        const hub = side.hub;
        if (hub !== undefined && hub.current?.mirror === bridge.mirror) {
          hub.current = null;
          for (const f of [...hub.listeners]) f(null);
        }
      }),
    );
    const sleepHost = s.sleep;
    if (settings.mode === "serverless" && sleepHost !== undefined) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const sleep = new HubSleep(client, {
            idle: () => hubIdle(side.busy ?? [], sleepHost.store, wall.now()),
            onSleep: sleepHost.onSleep,
          });
          sleep.start();
          return sleep;
        }),
        (sleep) => Effect.sync(() => sleep.stop()),
      );
    }
    return { client, bridge, call, carries };
  });
}
