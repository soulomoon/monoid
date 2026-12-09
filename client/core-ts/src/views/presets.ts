// A person's presets and the models they starred, the same on all their devices and every station of the workspace,
// carried by their own devices (the user, 2026-11-14: 「预设同步用户自己客户端同步」「预设和模型收藏会在整个 workspace
// 同步」). The device keeps its person's records (presets-kept.ts, in the workspace's database), each made, changed or
// deleted here at once (a change one `rev` more, a deletion a record of its own) and carried: as a station's link opens,
// as it tells `presets` (or `stars`, its person's alone), and as something changes here, the device reads the station's
// (GET /presets/kept, GET /stars), keeps the newer of each by the one rule (preset-records.ts) and brings it only what
// it lacks or holds older (PUT /presets/kept, PUT /stars), so nothing goes round. Never on a timer: what failed is
// brought at the next of those. Stations never bring them level with each other.
//
// A station from before (its GET /presets/kept answers `no route`) is read as before (GET /presets, its link's
// `presets`) and never PUT to (it would take PUT /presets/kept for PUT /presets/:id): what it lists that its person
// made (by their email) is theirs, shown, and taken into the device's records once they change it here; what the device
// holds of an id wins over what it lists. So that its agents and apps from before do not go stale, a change of one it
// lists is written to it the old way too (PUT, DELETE /presets/:id), and one made with it as the page's station is made
// on it as before (POST /presets). All of that goes once the floor (OLDEST_STATION) rises past
// the stations that serve /presets/kept.
//
// People see their own presets by default; others' after a press (the user, 2026-11-14: 「用户默认只能看到自己的预设，
// 想要查看别人的预设需要额外操作」; a default, not a permission): the `otherPresets` topic, read of the stations
// reachable as it is shown (GET /presets/others; of one from before, its list without one's own), the newer of each id,
// kept in memory alone (but for one picked for the new chat's page: choose.ts keeps its content with the pick). Another
// person's preset is looked at (`preset`), opened a chat with and copied into one's own (`preset.copy`); never changed
// or deleted from here (each person's are carried by their own devices alone; the lead, 2026-11-14).
import { Effect } from "effect";
import { presetMeta } from "../choose.ts";
import type { Inner } from "../core.ts";
import type { Call } from "../core/calls.ts";
import { type Handler, handlers } from "../core/execute.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError } from "../error.ts";
import { hasEligibleProjectsStation, isProjectsStationEligible, viewerRoleIn } from "./projects.ts";
import { stationHasCapability } from "../features.ts";
import { t } from "../i18n.ts";
import { noRoute } from "../notice-code.ts";
import * as ops from "../ops.ts";
import {
  type KeptRecord,
  type PresetProjects,
  type PresetRecord,
  RecordRefusal,
  type Stars,
  canonical,
  isGone,
  mergePresetProjects,
  mergeStars,
  newerRecord,
  presetProjectsOf,
  recordOf,
  recordsKept,
  starsOf,
} from "../preset-records.ts";
import {
  type Held,
  TABLE,
  type Who,
  adopted,
  fromBefore,
  heldOf,
  lacking,
  presetId,
  presetProjectsHeld,
  presetProjectsLacking,
  recordsOf,
  starsHeld,
  starsLacking,
  taken,
  theirs,
  turns,
} from "../presets-kept.ts";
import type { Topic } from "../protocol.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import type { Value } from "../store.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr as arrU, get, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];

type Of = Extract<Call, { kind: "presets" }>;

const stationId = (address: string) => address.slice(address.lastIndexOf("/") + 1);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/// Whether a station's refusal says it has no such route: a station from before it (station/requests.ts).
export const fromBeforeRoute = (e: CoreError) => e.status === 404 && noRoute(e);

/// The `choice` record the stars are kept in.
export const likedKey = (ws: string) => `ws:${ws}:liked`;
/// The `choice` record the preset project preferences are kept in.
export const presetProjectsKey = (ws: string) => `ws:${ws}:presetProjects`;

/// Who the device is in `ws`: the account that reaches it, its sub and email; null while none does.
export function whoIn(inner: Inner, ws: string): Who | null {
  const sub = inner.workspaces.owner(ws);
  if (sub === null || sub === "") return null;
  return { sub, email: inner.accounts.list().find((a) => a.sub === sub)?.email ?? "" };
}

/// The stations of `ws` as its view lists them: id, name, address.
function stationsOf(inner: Inner, ws: string): { id: string; name: string; address: string; rig: boolean }[] {
  return arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")).flatMap((s: J) =>
    typeof get(s, "id") === "string"
      ? [{ id: s.id as string, name: typeof s.name === "string" ? s.name : "", address: `${ws}/${s.id}`, rig: get(s, "mode") === "tasks" || get(s, "mode") === "rig" }]
      : [],
  );
}

/// Whether station `address` is a full (non-rig) station that advertises the `projects` feature.
/// Returns `null` when the station is non-rig but its features list is not yet cached.
function stationProjectsEligible(inner: Inner, ws: string, address: string): boolean | null {
  const s = stationsOf(inner, ws).find((x) => x.address === address);
  if (s === undefined || s.rig) return false;
  const part = inner.data.overviewPart(address);
  const ov = isObject(part) && Array.isArray(part.features) ? part : inner.store.get({ topic: "overview", station: address });
  if (!isObject(ov) || !Array.isArray(ov.features)) return null;
  return stationHasCapability(ov, "projects");
}

/// Whose a record is as people read it: the member's name where the workspace's members say it, else their email.
export function whoseOf(inner: Inner, ws: string, r: PresetRecord): string {
  const members = arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "members"));
  const by = members.find((m: J) => (r.owner !== "" && get(m, "sub") === r.owner) || (r.createdBy !== "" && typeof get(m, "email") === "string" && m.email.toLowerCase() === r.createdBy.toLowerCase()));
  return str(get(by, "name")) ?? str(get(by, "email")) ?? r.createdBy;
}

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), method, path, body, { quiet: true });

/// Whether station `address` is worth asking now.
const reached = (inner: Inner, address: string) => inner.provider.kind === "stillfail" && inner.stations.link(address) !== undefined && inner.stations.reachable(address);

function write(inner: Inner, ws: string, held: Held): void {
  inner.data.put(TABLE, ws, held);
}

/// Station `id` of `ws` said to be from before (or not): kept beside the records, where it changed.
function markBefore(inner: Inner, ws: string, id: string, before: boolean): void {
  const held = heldOf(inner.data, ws);
  if (held.before.includes(id) === before) return;
  write(inner, ws, { ...held, before: before ? [...held.before, id] : held.before.filter((x) => x !== id) });
}

/// Station `id` of `ws` owed a carry of the records (`presets`), stars or presetProjects (or not any more): kept beside
/// the records, where it changed, so that it holds across a restart.
export function markOwed(inner: Inner, ws: string, id: string, what: "presets" | "stars" | "presetProjects", owed: boolean): void {
  const held = heldOf(inner.data, ws);
  const key = what === "presets" ? "owed" : what === "stars" ? "owedStars" : "owedPresetProjects";
  if (held[key].includes(id) === owed) return;
  write(inner, ws, { ...held, [key]: owed ? [...held[key], id] : held[key].filter((x) => x !== id) });
}

/// Station `id` of `ws` read once of its records (`presets`), stars or presetProjects: met, kept beside the records.
function markMet(inner: Inner, ws: string, id: string, what: "presets" | "stars" | "presetProjects"): void {
  const held = heldOf(inner.data, ws);
  const key = what === "presets" ? "met" : what === "stars" ? "metStars" : "metPresetProjects";
  if (!held[key].includes(id)) write(inner, ws, { ...held, [key]: [...held[key], id] });
}

/// Whether station `address` is owed a carry of any, or not met yet (never read here of it: so a core that updated
/// to this, coming back on the cursor its last one kept, reads each station once): views/presets.ts `resumed`.
export function owedTo(inner: Inner, address: string): { presets: boolean; stars: boolean; presetProjects: boolean } {
  const held = heldOf(inner.data, ofAddress(address));
  const id = stationId(address);
  const before = held.before.includes(id);
  return {
    presets: held.owed.includes(id) || (!before && !held.met.includes(id)),
    stars: held.owedStars.includes(id) || (!before && !held.metStars.includes(id)),
    presetProjects: held.owedPresetProjects.includes(id) || (!before && !held.metPresetProjects.includes(id)),
  };
}

/// `given` taken into what is kept of `ws` where newer (read anew: nothing waits between this read and its write).
function take(inner: Inner, ws: string, given: readonly KeptRecord[], who: Who): boolean {
  const held = heldOf(inner.data, ws);
  const records = taken(held.records, given, who);
  if (records === held.records) return false;
  write(inner, ws, { ...held, records });
  return true;
}

/// The person's records carried to station `address`: its own read and the newer of each kept, then brought what it
/// lacks or holds older, in turns. A station from before is said so and read as before.
export function carry(inner: Inner, address: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!reached(inner, address)) return;
    const ws = ofAddress(address);
    const who = whoIn(inner, ws);
    if (who === null) return;
    const id = stationId(address);
    const said = yield* Effect.result(ask(inner, address, "GET", "/presets/kept"));
    if (said._tag === "Failure") {
      // (its list read as before, as a page shows it: what it lists of theirs is shown; one from before is owed
      // nothing, never carried to)
      if (fromBeforeRoute(said.failure)) {
        markBefore(inner, ws, id, true);
        markMet(inner, ws, id, "presets");
        markOwed(inner, ws, id, "presets", false);
      } else markOwed(inner, ws, id, "presets", true);
      return;
    }
    markBefore(inner, ws, stationId(address), false);
    markMet(inner, ws, id, "presets");
    const there = recordsOf(get(said.success, "records"));
    // (what this station had newer goes on to the others reached now, as a change made here does)
    if (take(inner, ws, there, who)) carryAll(inner, ws, "presets", address);
    const byId = new Map(there.map((r) => [r.id, r]));
    for (const part of turns(lacking(heldOf(inner.data, ws).records, byId, who))) {
      const put = yield* Effect.result(ask(inner, address, "PUT", "/presets/kept", { records: part }));
      // (one not taken now is owed: brought at the next carry, a stream coming back among them)
      if (put._tag === "Failure") return markOwed(inner, ws, id, "presets", true);
      take(inner, ws, recordsOf(get(put.success, "records")), who);
    }
    markOwed(inner, ws, id, "presets", false);
  });
}

/// The person's starred models carried to station `address`, as their records are.
export function carryStars(inner: Inner, address: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!reached(inner, address)) return;
    const ws = ofAddress(address);
    if (whoIn(inner, ws) === null) return;
    const id = stationId(address);
    const said = yield* Effect.result(ask(inner, address, "GET", "/stars"));
    // (one from before keeps none: owed nothing)
    if (said._tag === "Failure") {
      if (fromBeforeRoute(said.failure)) markMet(inner, ws, id, "stars");
      return markOwed(inner, ws, id, "stars", !fromBeforeRoute(said.failure));
    }
    markMet(inner, ws, id, "stars");
    const there = starsSaid(get(said.success, "stars"));
    keepStars(inner, ws, there);
    const held = starsHeld(inner.data.record("choice", likedKey(ws)));
    const bring = held === null ? {} : starsLacking(held, there);
    if (Object.keys(bring).length > 0) {
      const put = yield* Effect.result(ask(inner, address, "PUT", "/stars", { stars: bring }));
      if (put._tag === "Failure") return markOwed(inner, ws, id, "stars", true);
      keepStars(inner, ws, starsSaid(get(put.success, "stars")));
    }
    markOwed(inner, ws, id, "stars", false);
  });
}

const starsSaid = (raw: unknown): Stars => {
  try {
    return starsOf(raw ?? {});
  } catch {
    return {};
  }
};

/// `given` merged into the stars kept of `ws`: none kept and none given stays none (the defaults shown, choose.ts).
function keepStars(inner: Inner, ws: string, given: Stars): void {
  const held = starsHeld(inner.data.record("choice", likedKey(ws)));
  if (held === null && Object.keys(given).length === 0) return;
  const raw = inner.data.record("choice", likedKey(ws));
  const merged = mergeStars(held ?? {}, given);
  if (held !== null && !Array.isArray(raw) && canonical(merged) === canonical(held)) return;
  inner.data.put("choice", likedKey(ws), merged, false);
}

/// The person's preset project preferences carried to station `address`, mirroring `carryStars`.
export function carryPresetProjects(inner: Inner, address: string): Effect.Effect<void, CoreError> {
  return Effect.gen(function* () {
    if (!reached(inner, address)) return;
    const ws = ofAddress(address);
    if (whoIn(inner, ws) === null) return;
    if (stationProjectsEligible(inner, ws, address) !== true) return;
    const id = stationId(address);
    const said = yield* Effect.result(ask(inner, address, "GET", "/preset-projects"));
    if (said._tag === "Failure") {
      if (fromBeforeRoute(said.failure) || said.failure.status === 403) {
        markMet(inner, ws, id, "presetProjects");
        return markOwed(inner, ws, id, "presetProjects", false);
      }
      return markOwed(inner, ws, id, "presetProjects", true);
    }
    markMet(inner, ws, id, "presetProjects");
    const there = presetProjectsSaid(get(said.success, "presetProjects"));
    const took = keepPresetProjects(inner, ws, there);
    if (took) {
      inner.presets?.changed(ws);
      carryAll(inner, ws, "presetProjects", address);
    }
    const held = presetProjectsHeld(inner.data.record("choice", presetProjectsKey(ws)));
    const bring = held === null ? {} : presetProjectsLacking(held, there);
    if (Object.keys(bring).length > 0) {
      const wsSharedNow = inner.data.shared({ topic: "workspace", workspace: ws });
      const whoNow = whoIn(inner, ws);
      const roleNow = viewerRoleIn(inner, ws) ?? (whoNow === null ? null : str(get(arr(get(wsSharedNow, "members")).find((m: J) => get(m, "sub") === whoNow.sub), "role")));
      if (roleNow === "viewer") {
        // Demoted to viewer after GET: roll back rejected local keys without issuing PUT.
        const nowHeld = presetProjectsHeld(inner.data.record("choice", presetProjectsKey(ws))) ?? Object.create(null);
        const reconciled: PresetProjects = Object.create(null);
        for (const k of Object.keys(nowHeld)) {
          if (Object.hasOwn(nowHeld, k)) reconciled[k] = nowHeld[k]!;
        }
        for (const k of Object.keys(bring)) {
          if (!Object.hasOwn(bring, k)) continue;
          if (Object.hasOwn(reconciled, k) && canonical(reconciled[k]!) === canonical(bring[k]!)) {
            if (Object.hasOwn(there, k)) reconciled[k] = there[k]!;
            else delete reconciled[k];
          }
        }
        if (canonical(reconciled) !== canonical(nowHeld)) {
          inner.data.put("choice", presetProjectsKey(ws), reconciled, false);
          inner.presets?.changed(ws);
        }
        return markOwed(inner, ws, id, "presetProjects", false);
      }
      if (!isProjectsStationEligible(inner, ws, address)) {
        return markOwed(inner, ws, id, "presetProjects", true);
      }
      const put = yield* Effect.result(ask(inner, address, "PUT", "/preset-projects", { presetProjects: bring }));
      if (put._tag === "Failure") {
        if (put.failure.status === 403) {
          // Read-only / demoted viewer: roll back ONLY the rejected keys in `bring` whose local value has not moved on,
          // preserving any concurrent local edits on unrelated keys.
          const nowHeld = presetProjectsHeld(inner.data.record("choice", presetProjectsKey(ws))) ?? Object.create(null);
          const reconciled: PresetProjects = Object.create(null);
          for (const k of Object.keys(nowHeld)) {
            if (Object.hasOwn(nowHeld, k)) reconciled[k] = nowHeld[k]!;
          }
          for (const k of Object.keys(bring)) {
            if (!Object.hasOwn(bring, k)) continue;
            if (Object.hasOwn(reconciled, k) && canonical(reconciled[k]!) === canonical(bring[k]!)) {
              if (Object.hasOwn(there, k)) reconciled[k] = there[k]!;
              else delete reconciled[k];
            }
          }
          if (canonical(reconciled) !== canonical(nowHeld)) {
            inner.data.put("choice", presetProjectsKey(ws), reconciled, false);
            inner.presets?.changed(ws);
          }
          return markOwed(inner, ws, id, "presetProjects", false);
        }
        return markOwed(inner, ws, id, "presetProjects", true);
      }
      if (keepPresetProjects(inner, ws, presetProjectsSaid(get(put.success, "presetProjects")))) inner.presets?.changed(ws);
    }
    markOwed(inner, ws, id, "presetProjects", false);
  });
}

const presetProjectsSaid = (raw: unknown): PresetProjects => {
  try {
    return presetProjectsOf(raw ?? {});
  } catch {
    return {};
  }
};

function keepPresetProjects(inner: Inner, ws: string, given: PresetProjects): boolean {
  const held = presetProjectsHeld(inner.data.record("choice", presetProjectsKey(ws)));
  if (held === null && Object.keys(given).length === 0) return false;
  const merged = mergePresetProjects(held ?? {}, given);
  if (held !== null && canonical(merged) === canonical(held)) return false;
  inner.data.put("choice", presetProjectsKey(ws), merged, false);
  return true;
}

/// Everything of the person's carried to every station of `ws` reached now (a change made here).
export function carryAll(inner: Inner, ws: string, what: "presets" | "stars" | "presetProjects", besides: string | null = null): void {
  if (what === "presetProjects" && viewerRoleIn(inner, ws) === "viewer") return;
  for (const s of stationsOf(inner, ws)) {
    if (s.address === besides) continue;
    if (what === "presetProjects" && (s.rig || stationProjectsEligible(inner, ws, s.address) === false)) continue;
    // (one not reached is owed it: brought as its link opens or its stream comes back)
    if (!reached(inner, s.address)) {
      if (!heldOf(inner.data, ws).before.includes(s.id)) markOwed(inner, ws, s.id, what, true);
      continue;
    }
    if (what === "presetProjects" && !isProjectsStationEligible(inner, ws, s.address)) continue;
    const work = what === "presets" ? carry(inner, s.address) : what === "stars" ? carryStars(inner, s.address) : carryPresetProjects(inner, s.address);
    inner.scheduler.enqueue(s.address, `${what}/${s.address}`, Priority.background, Effect.ignore(work));
  }
}

// ── what is shown ──

/// What a station from before lists, as the link last read it (its `presets`).
const listedBefore = (inner: Inner, address: string): unknown[] => arr(get(inner.store.get({ topic: "presets", station: address }), "presets"));

/// A preset of the person's: the device's record of `id` where it holds one (a deleted one: none), else one a station
/// from before of `ws` lists that they made (`at`: that station's address, the one asked first where it lists it).
export function ownRecord(inner: Inner, ws: string, id: string, who: Who, held: Held = heldOf(inner.data, ws), at: string | null = null): { r: PresetRecord; before: string | null } | null {
  const kept = held.records[id];
  if (kept !== undefined) return isGone(kept) ? null : { r: kept, before: null };
  const order = at !== null && held.before.includes(stationId(at)) ? [stationId(at), ...held.before.filter((x) => x !== stationId(at))] : held.before;
  for (const sid of order) {
    const address = `${ws}/${sid}`;
    const p = listedBefore(inner, address).find((x) => get(x, "id") === id);
    const r = p === undefined ? null : fromBefore(p, address);
    if (r !== null && theirs(r, who)) return { r, before: address };
  }
  return null;
}

/// The stations of `ws` from before that list `id`.
function listing(inner: Inner, ws: string, held: Held, id: string): string[] {
  return held.before.map((sid) => `${ws}/${sid}`).filter((a) => listedBefore(inner, a).some((x) => get(x, "id") === id));
}

/// What others' presets were read of each station of a workspace, while the `otherPresets` topic is shown or since.
/// `reading`: the stations still waited for, each by the read it is waited for in (a later read's is not let go by an
/// earlier one's deadline).
type OthersRead = { at: Map<string, PresetRecord[]>; reading: Map<string, number>; dirty: Set<string> };

/// How long others' presets wait for a station as a press reads them (`otherPresets`'s `reading`): one linked but slow
/// or hung no longer holds the press past it; what it says later still comes into the list while it is held.
export const OTHERS_WAIT_MS = 1500;

export class PresetViews implements Owner {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  readonly #others = new Map<string, OthersRead>();
  readonly #activeOthers = new Set<string>();
  #reads = 0;

  constructor(inner: Inner) {
    this.#inner = inner;
    inner.store?.authGen?.onBoundary((event) => {
      if (event.kind === "global") {
        const scopes = new Set([...this.#others.keys(), ...this.#activeOthers]);
        this.#others.clear();
        for (const ws of scopes) this.#marks.touch(ws);
        for (const ws of this.#activeOthers) this.readOthers(ws);
      } else if (event.kind === "workspace") {
        const had = this.#others.delete(event.workspace);
        const active = this.#activeOthers.has(event.workspace);
        if (had || active) this.#marks.touch(event.workspace);
        if (active) this.readOthers(event.workspace);
      }
    });
  }

  owns(topic: Topic): boolean {
    return topic.topic === "otherPresets" || topic.topic === "preset";
  }

  start(topic: Topic): void {
    if (topic.topic === "otherPresets") {
      const ws = topic.scope as string;
      this.#activeOthers.add(ws);
      this.readOthers(ws);
    }
  }

  stop(topic: Topic): void {
    if (topic.topic === "otherPresets") {
      this.#activeOthers.delete(topic.scope as string);
    }
  }

  compute(topic: Topic): Value | undefined {
    this.#marks.read(String(topic.scope));
    const ws = String(topic.scope);
    try {
      if (topic.topic === "otherPresets") return { ok: this.#othersView(ws) };
      return this.#one(ws, String(topic.id));
    } catch (e) {
      if (!(e instanceof CoreError)) throw e;
      return { err: e };
    }
  }

  /// Others' presets read again of every station of `ws` reached now, each as it answers.
  readOthers(ws: string): void {
    const inner = this.#inner;
    const startGen = inner.store?.authGen?.workspaceAuthGen(ws) ?? 0;
    const startOwner = whoIn(inner, ws);
    // Keep existing `at` across routine refreshes within the same auth generation (only onBoundary clears `#others`).
    let read = this.#others.get(ws);
    if (!read) {
      read = { at: new Map(), reading: new Map(), dirty: new Set() };
      this.#others.set(ws, read);
    }
    const slot = read;
    const stations = stationsOf(inner, ws);
    const valid = new Set(stations.map((s) => s.address));
    // Prune stations that have left `ws` so stale entries never linger in `at`.
    for (const addr of [...slot.at.keys()]) if (!valid.has(addr)) slot.at.delete(addr);
    for (const addr of [...slot.reading.keys()]) if (!valid.has(addr)) slot.reading.delete(addr);
    for (const addr of [...slot.dirty]) if (!valid.has(addr)) slot.dirty.delete(addr);

    const scheduleOne = (address: string) => {
      const n = ++this.#reads;
      const done = Effect.sync(() => {
        if (this.#others.get(ws) !== slot) return;
        if (slot.reading.get(address) !== n) return;
        slot.reading.delete(address);
        this.#marks.touch(ws);
        // Consume dirty flag if a routine refresh arrived while this station was in flight.
        if (slot.dirty.delete(address)) {
          if (stationsOf(inner, ws).some((x) => x.address === address) && reached(inner, address)) {
            scheduleOne(address);
          }
        }
      });
      slot.reading.set(address, n);
      inner.scheduler.enqueue(
        address,
        `otherPresets/${startGen}/${address}`,
        Priority.shown,
        Effect.ensuring(Effect.ignore(this.#readOthersOf(ws, address, startGen, startOwner, slot)), done),
      );
      inner.runner.fork(Effect.andThen(Effect.sleep(OTHERS_WAIT_MS), done)); // timer: a deadline on a station's answer
    };

    for (const s of stations) {
      if (!reached(inner, s.address)) continue;
      if (slot.reading.has(s.address)) {
        slot.dirty.add(s.address);
        continue;
      }
      scheduleOne(s.address);
    }
    this.#marks.touch(ws);
  }

  #readOthersOf(
    ws: string,
    address: string,
    startGen: number,
    startOwner: Who | null,
    read: OthersRead,
  ): Effect.Effect<void, CoreError> {
    const self = this;
    const inner = this.#inner;
    const ownerSame = () => {
      const cur = whoIn(inner, ws);
      return cur !== null && startOwner !== null && cur.sub === startOwner.sub && cur.email === startOwner.email;
    };
    return Effect.gen(function* () {
      if (startOwner === null) return;
      const said = yield* Effect.result(ask(inner, address, "GET", "/presets/others"));
      // Verify generation, owner, and active read slot before applying any response.
      if (
        (inner.store?.authGen?.workspaceAuthGen(ws) ?? 0) !== startGen ||
        !ownerSame() ||
        self.#others.get(ws) !== read
      ) {
        return;
      }
      let found: PresetRecord[];
      if (said._tag === "Success") {
        found = recordsOf(get(said.success, "records")).filter((r): r is PresetRecord => !isGone(r) && !theirs(r, startOwner));
      } else if (fromBeforeRoute(said.failure)) {
        const listed = yield* Effect.result(ask(inner, address, "GET", "/presets"));
        if (
          (inner.store?.authGen?.workspaceAuthGen(ws) ?? 0) !== startGen ||
          !ownerSame() ||
          self.#others.get(ws) !== read
        ) {
          return;
        }
        if (listed._tag === "Failure") {
          read.at.delete(address);
          self.#marks.touch(ws);
          return;
        }
        found = arr(get(listed.success, "presets")).flatMap((p) => fromBefore(p, address) ?? []).filter((r) => !theirs(r, startOwner));
      } else {
        read.at.delete(address);
        self.#marks.touch(ws);
        return;
      }
      if (!stationsOf(inner, ws).some((s) => s.address === address)) return;
      self.heard(ws, address, found);
    });
  }

  /// Others' presets as station `address` of `ws` said them now.
  heard(ws: string, address: string, found: PresetRecord[]): void {
    const read = this.#others.get(ws) ?? { at: new Map(), reading: new Map(), dirty: new Set() };
    this.#others.set(ws, read);
    read.at.set(address, found);
    this.#refreshPicked(ws, found);
    this.#marks.touch(ws);
  }

  /// A preset of someone else's picked for the new chat's page, kept with its content as read then: as read now.
  #refreshPicked(ws: string, found: PresetRecord[]): void {
    const key = `ws:${ws}:preset`;
    const kept = this.#inner.data.record("choice", key);
    const was = get(kept, "record");
    if (!isObject(kept) || !isObject(was)) return;
    const now = found.find((r) => r.id === (was as J).id);
    if (now === undefined || canonical(now) === canonical(was) || newerRecord(was as unknown as PresetRecord, now) !== now) return;
    this.#inner.data.put("choice", key, { ...kept, record: now }, false);
  }

  /// Someone else's preset `id` as last read of `ws`'s stations (the newer of each station's): undefined for none.
  othersFound(ws: string, id: string): PresetRecord | undefined {
    const valid = new Set(stationsOf(this.#inner, ws).map((s) => s.address));
    let out: PresetRecord | undefined;
    for (const [addr, list] of this.#others.get(ws)?.at.entries() ?? []) {
      if (!valid.has(addr)) continue;
      for (const r of list) if (r.id === id) out = out === undefined ? r : newerRecord(out, r);
    }
    return out;
  }

  /// The `otherPresets` topic: the newer of each id read, none the device holds of its own, by when they were made.
  #othersView(ws: string): J {
    const inner = this.#inner;
    const read = this.#others.get(ws);
    const held = heldOf(inner.data, ws);
    const stations = stationsOf(inner, ws);
    const valid = new Set(stations.map((s) => s.address));
    const all = new Map<string, PresetRecord>();
    for (const [addr, list] of read?.at.entries() ?? []) {
      if (!valid.has(addr)) continue;
      for (const r of list) {
        if (held.records[r.id] !== undefined) continue;
        const was = all.get(r.id);
        all.set(r.id, was === undefined ? r : newerRecord(was, r));
      }
    }
    const names = new Map<string, string>();
    for (const s of stations) {
      names.set(s.id, s.name);
      names.set(s.address, s.name);
    }
    const presets = [...all.values()]
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((r) => ({
        id: r.id,
        name: r.name,
        whose: whoseOf(inner, ws, r),
        station: `${ws}/${r.home}`,
        stationName: names.get(r.home) ?? "",
        ...presetMeta(r, names),
      }));
    return { reading: (read?.reading.size ?? 0) > 0, presets };
  }

  /// The `preset` topic: one preset whole, the person's own (from the device) or someone else's (as last read, or as
  /// picked), as a page shows and edits it.
  #one(ws: string, id: string): Value | undefined {
    const inner = this.#inner;
    const who = whoIn(inner, ws);
    if (who === null) return undefined;
    const own = ownRecord(inner, ws, id, who);
    const picked = get(inner.data.record("choice", `ws:${ws}:preset`), "record");
    const r = own?.r ?? this.othersFound(ws, id) ?? (isObject(picked) && picked.id === id ? (picked as unknown as PresetRecord) : undefined);
    if (r === undefined) {
      if ((this.#others.get(ws)?.reading.size ?? 0) > 0) return undefined;
      return { err: new CoreError("http_404", t("core-misc.presets.none"), 404) };
    }
    const names = new Map<string, string>();
    for (const s of stationsOf(inner, ws)) {
      names.set(s.id, s.name);
      names.set(s.address, s.name);
    }
    const nameOf = (address: string) => names.get(address) ?? stationId(address);
    const meta = presetMeta(r, names);
    const prefs = presetProjectsHeld(inner.data.record("choice", presetProjectsKey(ws)));
    const prefProject = prefs?.[r.id]?.project ?? null;
    return {
      ok: {
        id: r.id,
        name: r.name,
        dirs: r.dirs.map((d) => ({ path: d.path, repo: d.repo ?? "", station: d.station, stationName: nameOf(d.station) })),
        instructions: r.instructions,
        autoStation: r.autoStation === true,
        station: r.station ?? "",
        stations: r.stations ?? [],
        ...(r.model ? { model: r.model } : {}),
        ...(prefProject !== null ? { project: prefProject } : {}),
        ...(meta.summary !== undefined ? { summary: meta.summary } : {}),
        ...(meta.maker !== undefined ? { maker: meta.maker } : {}),
        mine: own !== null,
        whose: whoseOf(inner, ws, r),
        home: `${ws}/${r.home}`,
        homeName: nameOf(`${ws}/${r.home}`),
      },
    };
  }

  /// What the device holds changed: the topics made again.
  changed(ws: string): void {
    this.#marks.touch(ws);
  }
}

// ── the calls ──

/// A preset's folders as the app gives them (`dirs`): one of station `address`'s by its path (its repository as that
/// station offers it, or as the preset named it), another station's with its `station` (its address).
function dirsGiven(inner: Inner, address: string, given: unknown, was: PresetRecord | null): unknown[] {
  if (!Array.isArray(given)) throw CoreError.invalid(t("core-misc.params.missing", { field: "dirs" }));
  const offered = arr(get(inner.store.get({ topic: "presets", station: address }), "candidates"));
  return given.map((d) => {
    const path = typeof d === "string" ? d : str(get(d, "path"));
    const at = typeof d === "string" ? address : (str(get(d, "station")) ?? address);
    const repoSaid = typeof d === "string" ? undefined : get(d, "repo");
    const repo =
      typeof repoSaid === "string" && repoSaid !== ""
        ? repoSaid
        : (was?.dirs.find((x) => x.path === path && x.station === at)?.repo ?? str(get(offered.find((o) => get(o, "path") === path), "repo")) ?? null);
    return { path, repo, station: at };
  });
}

/// A record made of what a call gives (`p`) over `base` (what of it stays), checked as both sides check one.
function made(base: Record<string, unknown>, p: Record<string, unknown>, dirs: unknown[]): PresetRecord {
  const raw: Record<string, unknown> = { ...base, name: p.name, dirs, instructions: typeof p.instructions === "string" ? p.instructions : "" };
  delete raw.autoStation;
  delete raw.station;
  delete raw.stations;
  if (p.autoStation === true) raw.autoStation = true;
  if (Array.isArray(p.stations)) raw.stations = p.stations;
  if ("model" in p) raw.model = p.model;
  else delete raw.model;
  try {
    const r = recordOf(raw);
    if (isGone(r)) throw new RecordRefusal("a preset");
    return r;
  } catch (e) {
    throw CoreError.invalid(e instanceof Error ? e.message : String(e));
  }
}

/// A change of a preset a station from before lists, written there the old way too, as an app from before would (its
/// own folders by their paths, another station's with its `station`): best effort, for its agents and apps from
/// before. Goes once the floor rises past the stations that serve /presets/kept.
function writeBefore(inner: Inner, ws: string, held: Held, r: KeptRecord): void {
  const names = new Map(stationsOf(inner, ws).map((s) => [s.address, s.name]));
  for (const address of listing(inner, ws, held, r.id)) {
    const op = isGone(r)
      ? ops.request("preset.delete", { station: address, id: r.id })
      : ops.request("preset.put", {
          station: address,
          id: r.id,
          name: r.name,
          dirs: r.dirs.map((d) => (d.station === address ? { path: d.path, repo: d.repo } : { path: d.path, repo: d.repo, station: d.station, stationName: names.get(d.station) ?? "" })),
          instructions: r.instructions,
          ...(r.autoStation ? { autoStation: true } : {}),
          ...(r.station ? { stations: [r.station] } : r.stations ? { stations: r.stations } : {}),
          ...(r.model ? { model: r.model } : {}),
        });
    if (op !== null) inner.runner.fork(Effect.ignore(inner.stations.perform(op, null), { log: "Unhandled", message: "a preset's change written to a station from before" }));
  }
}

/// The record answered to the app: what it was made as (its `id` among it).
const answered = (r: PresetRecord) => ({ ...r });

function run(inner: Inner, views: PresetViews, c: Of, progress: Parameters<Handler>[2], at: Parameters<Handler>[3], ctx: Parameters<Handler>[4]): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const address = c.station;
    const ws = c.name === "setProject"
      ? (c.scope ?? (typeof c.params.scope === "string" ? c.params.scope : ofAddress(address)))
      : ofAddress(address);
    const who = whoIn(inner, ws);
    if (who === null) return yield* Effect.fail(CoreError.invalid(t("core-misc.presets.signedOut")));
    const now = inner.host.nowMs();
    const p = c.params;
    const held = heldOf(inner.data, ws);
    const keep = (r: KeptRecord) => {
      const now_ = heldOf(inner.data, ws);
      write(inner, ws, { ...now_, records: recordsKept({ ...now_.records, [r.id]: r }) });
      views.changed(ws);
      carryAll(inner, ws, "presets");
    };
    switch (c.name) {
      case "add": {
        // (on a station from before as the page's: made there as before; it lists it as theirs, taken into the
        // device's records once they change it)
        if (held.before.includes(stationId(address))) {
          const op = ops.request("preset.add", p);
          if (op === null) return yield* Effect.fail(CoreError.invalid("preset.add"));
          return yield* handlers.op!(inner, { kind: "op", op }, progress, at, ctx);
        }
        const r = made({ id: presetId(), createdBy: who.email, createdAt: now, updatedAt: now, owner: who.sub, rev: 1, home: stationId(address) }, p, dirsGiven(inner, address, p.dirs, null));
        keep(r);
        return answered(r);
      }
      case "put": {
        const id = typeof p.id === "string" ? p.id : "";
        const own = ownRecord(inner, ws, id, who, held, address);
        if (own === null) return yield* Effect.fail(views.othersFound(ws, id) !== undefined ? new CoreError("http_403", t("core-misc.presets.notYours"), 403) : new CoreError("http_404", t("core-misc.presets.none"), 404));
        const base = adopted(own.r, who) as PresetRecord;
        const r = made({ ...base, updatedAt: now, owner: who.sub, rev: own.r.rev + 1 }, p, dirsGiven(inner, address, p.dirs, own.r));
        keep(r);
        writeBefore(inner, ws, held, r);
        return answered(r);
      }
      case "delete": {
        const id = typeof p.id === "string" ? p.id : "";
        const own = ownRecord(inner, ws, id, who, held, address);
        if (own === null) return yield* Effect.fail(views.othersFound(ws, id) !== undefined ? new CoreError("http_403", t("core-misc.presets.notYours"), 403) : new CoreError("http_404", t("core-misc.presets.none"), 404));
        const gone: KeptRecord = { id, owner: who.sub, rev: own.r.rev + 1, gone: true, updatedAt: now };
        keep(gone);
        writeBefore(inner, ws, held, gone);
        return { ok: true };
      }
      case "copy": {
        const id = typeof p.id === "string" ? p.id : "";
        const picked = get(inner.data.record("choice", `ws:${ws}:preset`), "record");
        const from = ownRecord(inner, ws, id, who, held)?.r ?? views.othersFound(ws, id) ?? (isObject(picked) && picked.id === id ? (picked as unknown as PresetRecord) : undefined);
        if (from === undefined) return yield* Effect.fail(new CoreError("http_404", t("core-misc.presets.none"), 404));
        const name = typeof p.name === "string" && p.name.trim() !== "" ? p.name : from.name;
        const r = made(
          { ...from, id: presetId(), createdBy: who.email, createdAt: now, updatedAt: now, owner: who.sub, rev: 1, home: stationId(address) },
          { ...from, name, ...(from.station ? { stations: [from.station] } : {}) },
          from.dirs,
        );
        keep(r);
        return answered(r);
      }
      case "setProject": {
        const wsShared = inner.data.shared({ topic: "workspace", workspace: ws });
        const viewerRole = viewerRoleIn(inner, ws) ?? arr(get(wsShared, "members")).find((m: J) => get(m, "sub") === who.sub)?.role;
        if (viewerRole === "viewer") {
          return yield* Effect.fail(new CoreError("http_403", t("core-misc.presets.readOnly"), 403));
        }
        if (!hasEligibleProjectsStation(inner, ws)) {
          return yield* Effect.fail(new CoreError("offline", t("core-misc.projects.noStation")));
        }
        const roleKnown = typeof viewerRole === "string" && viewerRole !== "";
        const presetIdVal = typeof p.presetId === "string" ? p.presetId : "";
        const projectVal = p.project === undefined ? null : p.project;
        const current = presetProjectsHeld(inner.data.record("choice", presetProjectsKey(ws))) ?? Object.create(null);
        const prev = Object.hasOwn(current, presetIdVal) ? current[presetIdVal] : undefined;
        const nextRev = (prev?.rev ?? 0) + 1;
        let checked: PresetProjects;
        try {
          checked = presetProjectsOf({ [presetIdVal]: { project: projectVal, rev: nextRev, at: now } });
        } catch (e) {
          return yield* Effect.fail(CoreError.invalid(e instanceof Error ? e.message : String(e)));
        }
        const entry = checked[presetIdVal]!;
        const merged = mergePresetProjects(current, { [presetIdVal]: entry });
        inner.data.put("choice", presetProjectsKey(ws), merged, false);
        views.changed(ws);
        carryAll(inner, ws, "presetProjects");
        return { ok: true, presetId: presetIdVal, project: entry.project, rev: entry.rev, ...(!roleKnown ? { synced: false } : {}) };
      }
    }
  });
}

export function install(inner: Inner): PresetViews {
  const views = new PresetViews(inner);
  inner.router.owners.push(views);
  handlers.presets = (core, call, progress, at, ctx) => run(core, views, call as Of, progress, at, ctx);
  inner.stations.also.push({
    read: (address) =>
      Effect.andThen(
        Effect.andThen(Effect.ignore(carry(inner, address)), Effect.ignore(carryStars(inner, address))),
        Effect.ignore(carryPresetProjects(inner, address)),
      ),
    event: (address, name, data) => {
      const ws = ofAddress(address);
      if (name === "presets") {
        inner.scheduler.enqueue(address, `presets/${address}`, Priority.background, Effect.ignore(carry(inner, address)));
        if (inner.store.inUse({ topic: "otherPresets", scope: ws })) views.readOthers(ws);
      }
      if (name === "stars" && get(data, "workspace") === ws) inner.scheduler.enqueue(address, `stars/${address}`, Priority.background, Effect.ignore(carryStars(inner, address)));
      if (name === "presetProjects" && get(data, "workspace") === ws && stationProjectsEligible(inner, ws, address) === true) {
        inner.scheduler.enqueue(address, `presetProjects/${address}`, Priority.background, Effect.ignore(carryPresetProjects(inner, address)));
      }
    },
    // A stream come back resumed is told again what it missed (the station logs `presets` and `stars`, events.ts), so
    // it is asked only what this device owes it (a change made here while it was not reached, a carry that failed) or
    // where it never read it (`met`: a core updated to this, its stream restored from the cursor its last one kept).
    resumed: (address) =>
      Effect.suspend(() => {
        const owed = owedTo(inner, address);
        return Effect.andThen(
          Effect.andThen(
            owed.presets ? Effect.ignore(carry(inner, address)) : Effect.void,
            owed.stars ? Effect.ignore(carryStars(inner, address)) : Effect.void,
          ),
          owed.presetProjects && stationProjectsEligible(inner, ofAddress(address), address) === true
            ? Effect.ignore(carryPresetProjects(inner, address))
            : Effect.void,
        );
      }),
  });
  return views;
}
