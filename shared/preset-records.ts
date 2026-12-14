import { modelSpeed, type ModelSpeed } from "./model-speed.ts";
// A person's presets and starred models as their devices carry them between the stations of a workspace (the user,
// 2026-11-14: 「预设和模型收藏会在整个 workspace 同步」, the person's own devices doing it): one rule for the station
// (station/src/sessions/presets.ts, station/src/api/routes/stars.ts) and the core, as titles.ts is for a chat's name.
// Stations do not bring these level with each other: a device reads each station's, keeps the newer of each record and
// brings a station what it lacks. No clock decides: a record counts its changes (`rev`), the higher wins, and a
// deletion is a record of its own, so a station that was off does not bring a deleted preset back. Pure, and run by
// Hermes too (no `Intl`, no `toSorted`).

/// A folder of a preset as carried: its path, the repository it is a clone of, and the station it is on (that
/// station's address, `<workspace>/<station id>`, as the app writes it for another station's folder).
export type RecordDir = { path: string; repo: string | null; station: string };

/// How a preset runs its chats' model, where it names one (as station/src/sessions/presets.ts `PresetModel`).
export type RecordModel = { model: string; runtime?: string; effort?: string; fast?: boolean; speed?: ModelSpeed; tui?: boolean; context?: number; profile?: string; profiles?: string[] };

/// A preset as kept and carried. `owner`: the `sub` of the person it is of ("" on one from before, until their device
/// says it); `rev`: how many times it was changed, from 1; `home`: the id of the station it was made on (the one that
/// lists it to apps from before).
export type PresetRecord = {
  id: string;
  name: string;
  dirs: RecordDir[];
  instructions: string;
  autoStation?: boolean;
  station?: string;
  stations?: string[];
  model?: RecordModel;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  owner: string;
  rev: number;
  home: string;
};

/// A preset deleted: nothing else of it kept.
export type GoneRecord = { id: string; owner: string; rev: number; gone: true; updatedAt: number };

export type KeptRecord = PresetRecord | GoneRecord;

export const isGone = (r: KeptRecord): r is GoneRecord => (r as GoneRecord).gone === true;

/// A preset's name is so many characters at most; its instructions so long; so many folders.
export const NAME_MAX = 60;
export const INSTRUCTIONS_MAX = 20_000;
export const DIRS_MAX = 20;
/// A folder's path, a station's address, a person's `sub` and email, an id: so long at most.
const PATH_MOST = 4096;
const ADDRESS_MOST = 300;
const WHO_MOST = 320;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

/// `v` as one text whatever order its keys were put in: an object's keys sorted (by their UTF-16 code units, the same
/// in every engine), what JSON leaves out left out.
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined || typeof x === "function" ? "null" : canonical(x))).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined && typeof o[k] !== "function").sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/// The newer of two records of one preset: the higher `rev`; of the same, the deleted one; then the later `updatedAt`;
/// then the larger as canonical text. A total order: keepers holding the same records choose the same one whatever
/// order they came in.
export function newerRecord<T extends KeptRecord>(a: T, b: T): T {
  if (a.rev !== b.rev) return a.rev > b.rev ? a : b;
  const ga = isGone(a);
  if (ga !== isGone(b)) return ga ? a : b;
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

/// Active presets and deletion tombstones are bounded in separate pools: 2000 active presets, 500 deletions per owner
/// (`goneKept`), the station as it writes and the device as it keeps, so a device never brings a deletion a station
/// would drop as it takes it.
export const PRESETS_MOST = 2000;
export const GONE_KEPT = 500;

/// Of `gone`, those kept (GONE_KEPT of each owner's: the latest by `updatedAt`, then the higher `rev`, then the lower
/// id, the same whatever their order), in the order given; `gone` itself where all are.
export function goneKept<T extends GoneRecord>(gone: readonly T[]): readonly T[] {
  const byOwner = new Map<string, T[]>();
  for (const g of gone) byOwner.set(g.owner, [...(byOwner.get(g.owner) ?? []), g]);
  if ([...byOwner.values()].every((list) => list.length <= GONE_KEPT)) return gone;
  const order = (a: T, b: T) => b.updatedAt - a.updatedAt || b.rev - a.rev || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const kept = new Set<T>();
  for (const list of byOwner.values()) for (const g of [...list].sort(order).slice(0, GONE_KEPT)) kept.add(g);
  return gone.filter((g) => kept.has(g));
}

/// `records` (by id) with the deletions `goneKept` does not keep left out; the same object where none is.
export function recordsKept<T extends KeptRecord>(records: Record<string, T>): Record<string, T> {
  const gone = Object.values(records).filter((r): r is T & GoneRecord => isGone(r));
  const kept = goneKept(gone);
  if (kept.length === gone.length) return records;
  const keep = new Set<KeptRecord>(kept);
  const out: Record<string, T> = {};
  for (const [id, r] of Object.entries(records)) if (!isGone(r) || keep.has(r)) out[id] = r;
  return out;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const count = (v: unknown, least: number): boolean => typeof v === "number" && Number.isSafeInteger(v) && v >= least;

/// A model configuration as a preset is given one: each field trimmed, what is empty left out; none without a model.
export function modelOf(v: unknown): RecordModel | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const m = (str(o.model) ?? "").trim();
  if (m === "") return undefined;
  const out: RecordModel = { model: m };
  const rt = (str(o.runtime) ?? "").trim();
  if (rt !== "") out.runtime = rt;
  const eff = (str(o.effort) ?? "").trim();
  if (eff !== "") out.effort = eff;
  if (typeof o.fast === "boolean") out.fast = o.fast;
  if (o.tui === true) out.tui = true;
  const speed = modelSpeed(o.speed);
  if (speed !== null) out.speed = speed;
  if (typeof o.context === "number" && Number.isInteger(o.context) && o.context > 0) out.context = o.context;
  const prof = (str(o.profile) ?? "").trim();
  if (prof !== "") out.profile = prof;
  if (Array.isArray(o.profiles)) {
    const ps: string[] = [];
    for (const x of o.profiles) if (typeof x === "string" && x.trim() !== "" && !ps.includes(x.trim())) ps.push(x.trim());
    if (ps.length > 0) out.profiles = ps;
  }
  return out;
}

/// Where a preset's chats are opened, as it is given: several stations (`stations`), one (`station`), any of those up
/// (`autoStation`), or none said.
export function stationsOf(o: Record<string, unknown>): { autoStation?: boolean; station?: string; stations?: string[] } {
  if (Array.isArray(o.stations)) {
    const list: string[] = [];
    for (const x of o.stations) if (typeof x === "string" && x.trim() !== "" && !list.includes(x.trim())) list.push(x.trim());
    if (list.length === 1) return { station: list[0]! };
    if (list.length > 1) return { stations: list };
    return {};
  }
  const s = (str(o.station) ?? "").trim();
  if (s !== "") return { station: s };
  if (o.autoStation === true) return { autoStation: true };
  return {};
}

/// Why a record is not taken: what is wrong with it.
export class RecordRefusal extends Error {}

/// A record as a device or a station says it, checked and made what both sides keep: its name and instructions
/// trimmed, its folders each named once, its station policy and model as a preset's are given (`stationsOf`,
/// `modelOf`), its keys in one order. Its folders are taken as said, never looked for. The same record made of what
/// it makes. Throws a RecordRefusal saying what is wrong.
export function recordOf(raw: unknown): KeptRecord {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new RecordRefusal("a record is an object");
  const o = raw as Record<string, unknown>;
  const id = str(o.id);
  if (id === null || !ID.test(id)) throw new RecordRefusal("id: 1 to 64 letters, digits, - or _");
  const owner = str(o.owner);
  if (owner === null || owner.length > WHO_MOST) throw new RecordRefusal("owner: the sub of the person it is of");
  if (!count(o.rev, 1)) throw new RecordRefusal("rev: how many times it was changed, from 1");
  if (!count(o.updatedAt, 0)) throw new RecordRefusal("updatedAt: a time in ms");
  const rev = o.rev as number;
  const updatedAt = o.updatedAt as number;
  if (o.gone === true) return { id, owner, rev, gone: true, updatedAt };
  const name = (str(o.name) ?? "").trim();
  if (name === "") throw new RecordRefusal("a preset needs a name");
  if (Array.from(name).length > NAME_MAX) throw new RecordRefusal(`a preset's name is ${NAME_MAX} characters at most`);
  const instructions = (str(o.instructions) ?? "").trim();
  if (instructions.length > INSTRUCTIONS_MAX) throw new RecordRefusal("its instructions are too long");
  const given = o.dirs === undefined || o.dirs === null ? [] : o.dirs;
  if (!Array.isArray(given)) throw new RecordRefusal("dirs: a list of folders");
  const dirs: RecordDir[] = [];
  for (const d of given) {
    const path = str((d as { path?: unknown } | null)?.path);
    if (path === null || path.trim() === "" || path.length > PATH_MOST) throw new RecordRefusal("a folder needs a path");
    const station = str((d as { station?: unknown }).station);
    if (station === null || station.trim() === "" || station.length > ADDRESS_MOST) throw new RecordRefusal(`folder ${path}: station, the address of the station it is on`);
    const repo = str((d as { repo?: unknown }).repo);
    if (repo !== null && repo.length > PATH_MOST) throw new RecordRefusal(`folder ${path}: repo is too long`);
    if (!dirs.some((x) => x.path === path && x.station === station)) dirs.push({ path, repo: repo === "" ? null : repo, station });
  }
  if (dirs.length > DIRS_MAX) throw new RecordRefusal(`a preset has ${DIRS_MAX} folders at most`);
  const st = stationsOf(o);
  const model = modelOf(o.model);
  const createdBy = str(o.createdBy) ?? "";
  if (createdBy.length > WHO_MOST) throw new RecordRefusal("createdBy is too long");
  const createdAt = o.createdAt === undefined ? 0 : o.createdAt;
  if (!count(createdAt, 0)) throw new RecordRefusal("createdAt: a time in ms");
  const home = str(o.home);
  if (home === null || home === "" || home.length > ADDRESS_MOST) throw new RecordRefusal("home: the id of the station it was made on");
  return {
    id,
    name,
    dirs,
    instructions,
    ...(st.autoStation ? { autoStation: true } : {}),
    ...(st.station ? { station: st.station } : {}),
    ...(st.stations ? { stations: st.stations } : {}),
    ...(model ? { model } : {}),
    createdBy,
    createdAt: createdAt as number,
    updatedAt,
    owner,
    rev,
    home,
  };
}

// ── starred models ──

/// A model starred or unstarred by a person: `on` false is the unstarring, kept so that it is not starred back; `rev`
/// how many times its star was changed; `at` when it was starred (the order they are shown in).
export type Star = { on: boolean; rev: number; at: number };
export type Stars = Record<string, Star>;

/// A person keeps so many active starred models and so many unstarred tombstones in separate pools, each model's key so long.
export const STARS_MOST = 2000;
export const GONE_STARS_MOST = 500;
export const STAR_KEY_MOST = 200;

/// The newer of two stars of one model: the higher `rev`; then the unstarring; then the later `at`.
export function newerStar(a: Star, b: Star): Star {
  if (a.rev !== b.rev) return a.rev > b.rev ? a : b;
  if (a.on !== b.on) return a.on ? b : a;
  return b.at > a.at ? b : a;
}

/// Stars as a device or a station says them, checked: throws a RecordRefusal saying what is wrong.
export function starsOf(raw: unknown): Stars {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new RecordRefusal("stars: an object of models' stars");
  const out: Stars = {};
  const keys = Object.keys(raw as object);
  if (keys.length > STARS_MOST + GONE_STARS_MOST) {
    throw new RecordRefusal(`stars: ${STARS_MOST} active models and ${GONE_STARS_MOST} tombstones at most`);
  }
  let live = 0;
  let gone = 0;
  for (const k of keys) {
    const s = (raw as Record<string, any>)[k];
    if (k === "" || k.length > STAR_KEY_MOST) throw new RecordRefusal(`stars: a model's key is 1 to ${STAR_KEY_MOST} characters`);
    if (s === null || typeof s !== "object" || typeof s.on !== "boolean" || !count(s.rev, 1) || !count(s.at, 0)) throw new RecordRefusal(`stars: ${k} is {on, rev, at}`);
    if (s.on) {
      if (++live > STARS_MOST) throw new RecordRefusal(`stars: ${STARS_MOST} models at most`);
    } else {
      if (++gone > GONE_STARS_MOST) throw new RecordRefusal(`stars: ${GONE_STARS_MOST} unstarred tombstones at most`);
    }
    out[k] = { on: s.on, rev: s.rev, at: s.at };
  }
  return out;
}

/// `given` merged into `kept` model by model, the newer of each kept. Active stars (`on: true`, up to STARS_MOST) and
/// unstarred tombstones (`on: false`, up to GONE_STARS_MOST) are kept in separate pools: exceeding STARS_MOST throws
/// RecordRefusal instead of evicting active stars or tombstones; past GONE_STARS_MOST only the oldest tombstones are
/// evicted. Keys are sorted for deterministic output.
export function mergeStars(kept: Stars, given: Stars): Stars {
  const all: Stars = { ...kept };
  for (const k of Object.keys(given)) all[k] = all[k] === undefined ? given[k]! : newerStar(all[k]!, given[k]!);
  const keys = Object.keys(all).sort();
  let live = 0;
  const gone: string[] = [];
  for (const k of keys) {
    if (all[k]!.on) live++;
    else gone.push(k);
  }
  if (live > STARS_MOST) throw new RecordRefusal(`stars: ${STARS_MOST} models at most`);
  let keptKeys = keys;
  if (gone.length > GONE_STARS_MOST) {
    const going = [...gone].sort((a, b) => all[a]!.at - all[b]!.at || all[a]!.rev - all[b]!.rev || (a < b ? -1 : a > b ? 1 : 0));
    const dropped = new Set(going.slice(0, gone.length - GONE_STARS_MOST));
    keptKeys = keys.filter((k) => !dropped.has(k));
  }
  const out: Stars = {};
  for (const k of keptKeys) out[k] = all[k]!;
  return out;
}

// ── preset default project preferences ──

/// A person's default project preference for a preset: `project` null = auto (let agent decide), "" = explicit
/// cross-project (no project), non-empty = pre-filled project name; `rev` counts explicit edits from 1;
/// `at` is the immutable wall-clock time of the user's choice; optional `ren` is the server logical rename watermark.
export type PresetProject = { project: string | null; rev: number; at: number; ren?: number };
export type PresetProjects = Record<string, PresetProject>;

/// A person keeps at most this many active preset project preferences and cleared (`project: null`) tombstones in
/// separate pools; project names at most 80 UTF-16 code units.
export const PRESET_PROJECTS_MOST = 2000;
export const GONE_PRESET_PROJECTS_MOST = 500;
export const PRESET_PROJECT_MAX = 80;
const FORBIDDEN_PROJECT_CHAR = /[\x00-\x1f\x7f,]/;

/// Total order for two preferences of one preset: `(rev, at, ren ?? 0, canonical JSON)`.
export function newerPresetProject(a: PresetProject, b: PresetProject): PresetProject {
  if (a.rev !== b.rev) return a.rev > b.rev ? a : b;
  if (a.at !== b.at) return a.at > b.at ? a : b;
  const aRen = a.ren ?? 0;
  const bRen = b.ren ?? 0;
  if (aRen !== bRen) return aRen > bRen ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

/// Validates and normalizes a person's preset project preferences; throws `RecordRefusal` on invalid input.
export function presetProjectsOf(raw: unknown): PresetProjects {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new RecordRefusal("presetProjects: an object of presets' project preferences");
  const out: PresetProjects = Object.create(null);
  const keys = Object.keys(raw as object);
  if (keys.length > PRESET_PROJECTS_MOST + GONE_PRESET_PROJECTS_MOST) {
    throw new RecordRefusal(`presetProjects: ${PRESET_PROJECTS_MOST} active presets and ${GONE_PRESET_PROJECTS_MOST} tombstones at most`);
  }
  let live = 0;
  let gone = 0;
  for (const k of keys) {
    if (!Object.hasOwn(raw as object, k)) continue;
    if (!ID.test(k)) throw new RecordRefusal("presetProjects: preset id must be 1 to 64 letters, digits, - or _");
    const v = (raw as Record<string, any>)[k];
    if (v === null || typeof v !== "object" || Array.isArray(v) || !count(v.rev, 1) || !count(v.at, 0)) {
      throw new RecordRefusal(`presetProjects: ${k} is {project, rev, at}`);
    }
    let ren: number | undefined;
    if (v.ren !== undefined) {
      if (!count(v.ren, 0)) throw new RecordRefusal(`presetProjects: ${k}.ren must be a non-negative integer`);
      ren = v.ren;
    }
    let project: string | null;
    if (v.project === null) {
      project = null;
      if (++gone > GONE_PRESET_PROJECTS_MOST) throw new RecordRefusal(`presetProjects: ${GONE_PRESET_PROJECTS_MOST} cleared tombstones at most`);
    } else if (typeof v.project === "string") {
      const trimmed = v.project.trim();
      if (trimmed.length > PRESET_PROJECT_MAX) throw new RecordRefusal(`presetProjects: ${k} project is ${PRESET_PROJECT_MAX} characters at most`);
      if (FORBIDDEN_PROJECT_CHAR.test(trimmed)) throw new RecordRefusal(`presetProjects: ${k} project must not contain control characters or commas`);
      project = trimmed;
      if (++live > PRESET_PROJECTS_MOST) throw new RecordRefusal(`presetProjects: ${PRESET_PROJECTS_MOST} presets at most`);
    } else {
      throw new RecordRefusal(`presetProjects: ${k}.project must be a string or null`);
    }
    out[k] = ren !== undefined ? { project, rev: v.rev, at: v.at, ren } : { project, rev: v.rev, at: v.at };
  }
  return out;
}

/// Merges `given` into `kept` preset by preset using `newerPresetProject`. Active preferences (`project !== null`, up
/// to `PRESET_PROJECTS_MOST`) and cleared tombstones (`project === null`, up to `GONE_PRESET_PROJECTS_MOST`) are kept
/// in separate pools: exceeding `PRESET_PROJECTS_MOST` throws `RecordRefusal`; past `GONE_PRESET_PROJECTS_MOST` only
/// the oldest cleared tombstones are evicted. Output keys are sorted for stability.
export function mergePresetProjects(kept: PresetProjects, given: PresetProjects): PresetProjects {
  const all: PresetProjects = Object.create(null);
  for (const k of Object.keys(kept)) {
    if (Object.hasOwn(kept, k)) all[k] = kept[k]!;
  }
  for (const k of Object.keys(given)) {
    if (!Object.hasOwn(given, k)) continue;
    all[k] = Object.hasOwn(all, k) ? newerPresetProject(all[k]!, given[k]!) : given[k]!;
  }
  const keys = Object.keys(all).sort();
  let live = 0;
  const gone: string[] = [];
  for (const k of keys) {
    if (all[k]!.project === null) gone.push(k);
    else live++;
  }
  if (live > PRESET_PROJECTS_MOST) throw new RecordRefusal(`presetProjects: ${PRESET_PROJECTS_MOST} presets at most`);
  let keptKeys = keys;
  if (gone.length > GONE_PRESET_PROJECTS_MOST) {
    const going = [...gone].sort((a, b) => all[a]!.at - all[b]!.at || all[a]!.rev - all[b]!.rev || (a < b ? -1 : a > b ? 1 : 0));
    const dropped = new Set(going.slice(0, gone.length - GONE_PRESET_PROJECTS_MOST));
    keptKeys = keys.filter((k) => !dropped.has(k));
  }
  const out: PresetProjects = Object.create(null);
  for (const k of keptKeys) out[k] = all[k]!;
  return out;
}
