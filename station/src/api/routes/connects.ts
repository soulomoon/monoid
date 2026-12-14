// Every connect through the pages, whatever its kind (admin/mod.rs `route`, admin/edits.rs `put_connect`/
// `delete_connect`): a connect edited, deleted, pointed at a session, connected again; the config edits every connect's
// routes make (`connectEdits`: Slack's routes/slack.ts and Feishu's routes/feishu.ts add their own connects with them).
// What is a kind's own (its platform's part of a connect: Slack's tokens, Feishu's app) is said by that kind's part
// (connects/connections.ts `ConnectKind`). Config edits go through config.json (ConfigFile.update); what answers with
// the overview is given it (`overview`).
import { type Answer, type Request, codedRefusal, error, Refused, input, ok, refusedAnswer, segment, thrownRefusal } from "../request.ts";
import type { Route } from "../admin.ts";
import type { Viewer } from "../../mesh/credential.ts";
import type { ConfigFile } from "../../ops/config.ts";
import { type Lang, tr } from "../../ops/i18n.ts";
import { log } from "../../ops/log.ts";
import { defaultVisibilityOf, hubConfig, runtimeTitle } from "../../sessions/config.ts";
import { serves } from "../../sessions/pool.ts";
import type { Hub } from "../../sessions/hub.ts";
import type { SessionChange } from "../../sessions/accounts.ts";
import { bindSingle, configure } from "../../sessions/lifecycle.ts";
import { runtimeKind, type RuntimeKind } from "../../agents/runtime.ts";
import type { EntryEdit } from "../../connects/connections.ts";

type Json = any;
export type Input = Record<string, unknown>;

// (the request helpers, as Slack's and Feishu's routes take them from here)
export { Refused, input, ok, segment };

export const isObject = (v: unknown): v is Record<string, Json> => v !== null && typeof v === "object" && !Array.isArray(v);
/// `Input::str`: a string field, as given.
export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
/// `Input::text`: JavaScript's String(x ?? "") as serde writes it.
export const text = (v: unknown): string => (v === undefined || v === null ? "" : typeof v === "string" ? v : JSON.stringify(v));
/// serde's `Value::get`: a field of an object, nothing of anything else.
export const get = (v: unknown, key: string): unknown => (isObject(v) ? v[key] : undefined);

/// Who asks: their id (an email), their name, whether they manage the workspace.
export const idOf = (v: Viewer) => v.email;
export const nameOf = (v: Viewer) => (v.name === "" ? v.email : v.name);
export const manages = (v: Viewer) => v.role === "owner" || v.role === "admin";

/// A connect id from its bot's name: lower case, runs of anything else as one dash.
export function connectSlug(name: string, fallback = "slack"): string {
  let out = "";
  for (const c of name.toLowerCase()) {
    if (/^[a-z0-9]$/.test(c)) out += c;
    else if (!out.endsWith("-")) out += "-";
  }
  const slug = [...out.replace(/^-+|-+$/g, "")].slice(0, 32).join("").replace(/-+$/, "");
  return slug === "" ? fallback : slug;
}

/// A field given as a string, trimmed and not empty; null when absent (`given` says whether it was).
export function field(object: unknown, key: string): [boolean, string | null] {
  const v = get(object, key);
  if (v === undefined) return [false, null];
  const t = typeof v === "string" ? v.trim() : "";
  return [true, t === "" ? null : t];
}

export type ConnectEditDeps = {
  config: ConfigFile;
  data: string;
  /// The hub, for pointing a single-session connect at a session and for the efforts a model takes; none while the
  /// station starts.
  hub: () => Hub | undefined;
  /// The decision models the station has verified now (accounts' `decisionModels`): what a connect's automatic run may
  /// ask. Absent: none, and no automatic run is taken.
  decisionModels?: (workspace: string | null) => readonly { id: string }[];
  /// The overview as the viewer sees it, in their language: what the edits answer with.
  overview: (viewer: Viewer, lang: Lang) => unknown;
  /// Where the station is in still.fail cloud, when it is in a workspace (its home workspace's connects say none).
  place?: () => { origin: string; workspace: string; station: string } | null;
  /// How a kind's part of a connect is edited (none: a kind this station does not know, kept as it was).
  entry: (kind: string) => EntryEdit | undefined;
  /// The station of workspace `ws` a connect of `kind` with this part (its tokens) runs on already, by its name (null:
  /// none): one being added there is refused (connects/workspace.ts). Absent: none is asked.
  heldBy?: (ws: string | null, kind: string, own: unknown, hubOnly?: boolean) => Promise<string | null>;
  /// Whether a connect is moving now (connects/workspace.ts `busy`): not edited nor deleted meanwhile (409).
  busy?: (id: string) => boolean;
  /// The station of `ws` that holds a connect of this id added here, as the workspace's directory says (connects/
  /// workspace.ts `claimedElsewhere`; null: none): one added again here is refused.
  claimedElsewhere?: (ws: string | null, id: string) => string | null;
};

export function connectEdits(deps: ConnectEditDeps) {
  const { config } = deps;
  const overview = async (r: Request) => await deps.overview(r.viewer, r.lang);
  /// Edits the config for the viewer (said in the log as `what`); its refusals are the asker's (400 unless already Refused).
  const change = async (r: Request, what: string, f: (raw: Json) => void) => {
    try {
      await config.updateSoon(f);
    } catch (e) {
      throw thrownRefusal(e, 400);
    }
    log.info("admin", "config changed from the admin page", { what, by: idOf(r.viewer) });
  };
  /// `save`: an edit, answered with the overview as it is then.
  const save = async (r: Request, what: string, f: (raw: Json) => void) => {
    await change(r, what, f);
    return overview(r);
  };
  const raw = () => config.raw();
  const connectsRaw = (raw: Json): Json[] => (Array.isArray(raw.connects) ? raw.connects : (raw.connects = []));
  /// A connect is of the workspace it was added in (none said: the station's home one), and
  /// only that workspace's people see and change it. One of another workspace is no connect of theirs (404).
  const home = () => deps.place?.()?.workspace ?? null;
  const ofViewer = (r: Request, c: Json) => home() === null || ((typeof c?.workspace === "string" && c.workspace !== "" ? c.workspace : home()) === r.viewer.workspace);
  const mine = (r: Request, id: string) => {
    const c = (Array.isArray(raw().connects) ? raw().connects : []).find((c: Json) => c?.id === id);
    if (c !== undefined && !ofViewer(r, c)) throw new Refused(404, `unknown connect ${id}`);
    return id;
  };

  const listed = (v: unknown): string[] | null => {
    if (!Array.isArray(v)) return null;
    const out = [...new Set(v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()))];
    return out.length > 0 ? out : null;
  };
  const validateAcpBinding = (bind: Json) => {
    const tiers = bind?.auto?.tiers;
    for (const run of [bind, tiers?.low, tiers?.medium, tiers?.high]) {
      if (run?.runtime !== "acp") continue;
      const single = typeof run.profile === "string" && run.profile.trim() !== "" ? run.profile : null;
      const ids = run.profiles === undefined ? (single === null ? [] : [single]) : run.profiles;
      if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== "string" || ids[0].trim() === "" || (single !== null && single !== ids[0])) {
        throw new Refused(400, "An ACP connect must bind exactly one profile");
      }
    }
  };
  type Made = { bind: Json; runtime: RuntimeKind; moved: boolean; model: string | null; effort: string | null; profiles: string[] | null; oldProfiles: string[] | null; oldBind: Json };
  /// A connect's `bind` (or a Comma connect's `workerBind`) from what was given (`bind`) and what it had (`oldBind`; none:
  /// `was0` is the runtime it is taken to have run on): a runtime, model, effort or profile(s) not given kept as they were
  /// (but what went with a runtime left), each checked against the station's profiles. Never a `cwd`: none is taken over
  /// the pages.
  const bindOf = (raw: Json, lang: Lang, bind: unknown, oldBind: Json, was0: RuntimeKind | null, tier = false, seed: Json = null, ws: string | null = null): Made => {
    const named = get(bind, "runtime");
    const was = oldBind === null ? was0 : (runtimeKind(oldBind.runtime) ?? "claude");
    const givenAuto = tier ? undefined : get(bind, "auto");
    if (givenAuto !== undefined && givenAuto !== null) {
      const auto = autoOf(raw, lang, givenAuto, isObject(oldBind?.auto) ? oldBind.auto : null, oldBind ?? seed, ws);
      const medium = auto.made.medium;
      const oldProfiles = listed(oldBind?.profiles) ?? (typeof oldBind?.profile === "string" && oldBind.profile !== "" ? [oldBind.profile] : null);
      return { ...medium, moved: was !== null && medium.runtime !== was, bind: { ...medium.bind, auto: auto.auto }, oldProfiles, oldBind };
    }
    let runtime: RuntimeKind;
    if (named !== undefined) {
      const kind = runtimeKind(named);
      if (kind === undefined) throw new Error(`unknown runtime ${typeof named === "string" ? named : JSON.stringify(named)}`);
      runtime = kind;
    } else if (was !== null) runtime = was;
    else throw new Error("runtime is required");
    const moved = was !== null && runtime !== was;
    // (what went with the old runtime is not kept on another)
    const kept = (key: string) => {
      const [given, value] = field(bind, key);
      return given ? value : !moved && typeof oldBind?.[key] === "string" ? (oldBind[key] as string) : null;
    };
    const model = kept("model");
    const effort = kept("effort");
    const listOf = listed;
    const oldProfiles = listOf(oldBind?.profiles) ?? (typeof oldBind?.profile === "string" && oldBind.profile !== "" ? [oldBind.profile] : null);
    const rawBindProfiles = get(bind, "profiles");
    if (rawBindProfiles !== undefined && rawBindProfiles !== null && (!Array.isArray(rawBindProfiles) || rawBindProfiles.some((x) => typeof x !== "string"))) {
      throw new Refused(400, "profiles must be a list of profile ids or null");
    }
    const [profileGiven, profileValue] = field(bind, "profile");
    const profiles = rawBindProfiles !== undefined
      ? listOf(rawBindProfiles)
      : profileGiven
        ? (profileValue !== null ? [profileValue] : null)
        : !moved
          ? oldProfiles
          : null;
    if (runtime === "acp" && (profiles?.length !== 1 ||
        (Array.isArray(rawBindProfiles) && rawBindProfiles.length !== 1) ||
        (profileValue !== null && profileValue !== profiles[0]))) {
      throw new Refused(400, "An ACP connect must bind exactly one profile");
    }
    if (moved) {
      const available = (deps.hub()?.config() ?? hubConfig(raw, deps.data)).profiles.filter((p) => p.enabled !== false && p.runtimes.includes(runtime));
      if (available.length === 0) throw new Error(tr(lang, "station.session.noProfileHere", { runtime: runtimeTitle(runtime) }));
      if (!available.some((p) => serves(p, model))) {
        if (model === null) throw codedRefusal(400, `no profile has any model enabled for ${runtimeTitle(runtime)}`, "station.refused.profile.noModelEnabled", { runtime: runtimeTitle(runtime) });
        throw new Error(tr(lang, "station.session.noProfileForModel", { model, runtime: runtimeTitle(runtime) }));
      }
    }
    // The profile(s) its sessions keep to (null: the pool's pick), each running its runtime and model. Only a bind this
    // edit gives is checked: one left as it was (a `workerBind: null` beside it) stands as kept, even where an account
    // of it since stopped running it.
    if (profiles !== null && bind !== undefined && bind !== null) {
      const allProfiles = (deps.hub()?.config() ?? hubConfig(raw, deps.data)).profiles;
      const explicit = moved || rawBindProfiles !== undefined || get(bind, "profile") !== undefined;
      for (const id of profiles) {
        const p = allProfiles.find((x) => x.id === id);
        if (!p || !p.runtimes.includes(runtime)) throw new Error(tr(lang, "station.profile.cannotRun", { profile: id, runtime }));
        if (p.enabled === false && explicit) throw new Error(tr(lang, "station.profile.disabled", { profile: p.name }));
        if (!serves(p, model)) {
          throw new Error(model !== null ? tr(lang, "station.profile.modelOff", { profile: p.name, model }) : `profile "${p.name}" has all models disabled`);
        }
      }
    }
    if (effort !== null && (moved || ["model", "effort", "profile", "profiles"].some((f) => get(bind, f) !== undefined))) {
      const allowed = deps.hub()?.accounts.modelEfforts(runtime, model, profiles);
      if (allowed !== undefined && !allowed.includes(effort)) {
        throw new Error(tr(lang, "station.profile.efforts", { runtime, efforts: allowed.join(tr(lang, "station.list.separator")) }));
      }
    }
    const b: Json = { runtime };
    if (model !== null) b.model = model;
    if (effort !== null) b.effort = effort;
    if (profiles !== null && profiles.length === 1) b.profile = profiles[0]!;
    else if (profiles !== null && profiles.length > 1) b.profiles = profiles;
    // Its automatic run (sessions/model-tiers.ts): given, each tier checked as a bind is and its runtime, model,
    // effort and profile(s) those above (`medium`'s, what a station or core from before reads); null, gone; not given,
    // kept, with what this edit gave above as its `medium` (an app from before changing the model changes that tier).
    if (!tier && get(bind, "auto") === undefined && isObject(oldBind?.auto) && isObject(oldBind.auto.tiers)) {
      b.auto = { decisionModel: oldBind.auto.decisionModel, tiers: { ...oldBind.auto.tiers, medium: { ...b } } };
    }
    return { bind: b, runtime, moved, model, effort, profiles, oldProfiles, oldBind };
  };

  /// A bind's automatic run as given (`{decisionModel, tiers: {low, medium, high}}`): its decision model one the station
  /// has verified now (accounts' `decisionModels`), each tier a whole bind checked as `bind` is, from what it was.
  /// Tiers not given are kept as they were, else each the run it had (`seed`: what the bind ran on, its own or, for
  /// Workers with none, the connect's), so a page turns it on by naming its decision model alone and changes one tier
  /// by naming it alone: two pages changing two tiers at once both stand, each put on the config as it is then.
  const autoOf = (raw: Json, lang: Lang, given: unknown, old: Json, seed: Json, ws: string | null): { auto: Json; made: Record<"low" | "medium" | "high", Made> } => {
    if (isObject(given) && (given.tiers === undefined || isObject(given.tiers))) {
      const was: Json = isObject(seed) ? { ...seed } : { runtime: "claude" };
      delete was.auto;
      const tiers: Json = {};
      for (const tier of ["low", "medium", "high"] as const) {
        tiers[tier] = given.tiers?.[tier] ?? (isObject(old?.tiers?.[tier]) ? old.tiers[tier] : was);
      }
      given = { ...given, tiers };
    }
    if (!isObject(given) || !isObject(given.tiers)) throw new Refused(400, "auto must be {decisionModel, tiers: {low, medium, high}} or null");
    // (none named: the one it has)
    const named = given.decisionModel === undefined ? old?.decisionModel : given.decisionModel;
    const decisionModel = typeof named === "string" ? named.trim() : "";
    // (one it ran on already stands, whatever is verified now: a tier's edit never fails for it; another must be one the
    // station verified now on a profile the connect's workspace may use)
    const models = old?.decisionModel === decisionModel ? [{ id: decisionModel }] : (deps.decisionModels?.(ws) ?? []);
    if (decisionModel === "" || !models.some((m) => m.id === decisionModel)) throw new Refused(400, tr(lang, "station.decisions.pickVerified"));
    const made = {} as Record<"low" | "medium" | "high", Made>;
    const tiers: Json = {};
    for (const tier of ["low", "medium", "high"] as const) {
      const t = given.tiers[tier];
      if (!isObject(t)) throw new Refused(400, `auto.tiers.${tier} must be a bind`);
      const before = isObject(old?.tiers?.[tier]) ? old.tiers[tier] : null;
      made[tier] = bindOf(raw, lang, t, before, null, true);
      tiers[tier] = made[tier].bind;
    }
    return { auto: { decisionModel, tiers }, made };
  };

  /// A connect added or edited: its kind's part as `deps.entry` makes it. Another runtime, model,
  /// effort or profile is what its new sessions start on, and reaches a single-session connect's session too, from its
  /// next turn on, as a chat's own change does (lifecycle.ts `configure`).
  /// `guard` runs on the config as it is where the connect is written (after any wait), to refuse what a check made
  /// earlier could no longer see.
  const putConnect = async (r: Request, id: string, i: Input, guard?: (raw: Json) => void) => {
    const hub = deps.hub();
    // A connect runs on one station of its workspace: one added here that runs on another already is refused.
    const current = (Array.isArray(raw().connects) ? raw().connects : []).find((c: Json) => c?.id === id);
    if (current?.hubTransfer !== undefined) throw new Refused(409, "Finish or cancel this connector's Hub move first");
    const adding = current === undefined;
    const nextKind = str(i.kind) ?? current?.kind ?? "slack";
    const enabling = current?.enabled === false && i.enabled === true;
    if (adding) {
      const there = deps.claimedElsewhere?.(r.viewer.workspace || home(), id) ?? null;
      if (there !== null) throw new Refused(409, tr(r.lang, "station.connect.heldElsewhere", { station: there }));
    }
    if (!adding && deps.busy?.(id) === true) throw new Refused(409, `connect ${id} is moving to another station: edit it once it is there`);
    if ((adding || enabling) && deps.heldBy !== undefined) {
      const own = deps.entry(nextKind)?.(i[nextKind], current?.[nextKind] ?? null) ?? null;
      const held = await deps.heldBy(r.viewer.workspace || home(), nextKind, own, !adding);
      if (held !== null) throw new Refused(409, tr(r.lang, "station.connect.heldElsewhere", { station: held }));
    }
    const follow: { session?: string; run?: SessionChange } = {};
    await change(r, `connect ${id}`, (raw) => {
      const lang = r.lang;
      guard?.(raw);
      const connects = connectsRaw(raw);
      const existing = connects.find((c) => c?.id === id);
      if (existing !== undefined && !ofViewer(r, existing)) throw new Refused(404, `unknown connect ${id}`);
      if (existing?.hubTransfer !== undefined) throw new Refused(409, "Finish or cancel this connector's Hub move first");
      // (what was looked at before the waits above is looked at again where it is written: another station may have claimed
      // the id, or a move may have begun, meanwhile)
      if (existing === undefined) {
        const there = deps.claimedElsewhere?.(r.viewer.workspace || home(), id) ?? null;
        if (there !== null) throw new Refused(409, tr(lang, "station.connect.heldElsewhere", { station: there }));
      } else if (deps.busy?.(id) === true) throw new Refused(409, `connect ${id} is moving to another station: edit it once it is there`);
      // (the workspace whose profiles its automatic run may ask: its own, else the one it is added in)
      const autoWs: string | null = typeof existing?.workspace === "string" && existing.workspace !== "" ? existing.workspace : existing === undefined && home() !== null && r.viewer.workspace !== home() ? r.viewer.workspace : null;
      const made = bindOf(raw, lang, i.bind, existing && isObject(existing.bind) ? existing.bind : null, null, false, null, autoWs);
      const { runtime, moved, model, effort, profiles, oldProfiles, oldBind } = made;
      const next: Json = { id };
      const owner = ownerOf(existing?.createdBy ?? null, i.owner, r.viewer, lang);
      next.enabled = typeof i.enabled === "boolean" ? i.enabled : typeof existing?.enabled === "boolean" ? existing.enabled : true;
      next.kind = str(i.kind) ?? (typeof existing?.kind === "string" ? existing.kind : "slack");
      next.mode = i.mode === "multi-session" || i.mode === "single-session" ? i.mode : existing?.mode === "multi-session" || existing?.mode === "single-session" ? existing.mode : "multi-session";
      next.requireMention = typeof i.requireMention === "boolean" ? i.requireMention : typeof existing?.requireMention === "boolean" ? existing.requireMention : true;
      // Its kind's own part (its platform's tokens or app, who it is there): from what was given, and what it had.
      const entry = deps.entry(next.kind);
      if (entry !== undefined) {
        const own = entry(i[next.kind], isObject(existing?.[next.kind]) ? existing[next.kind] : null);
        if (own !== null) next[next.kind] = own;
      }
      if (owner !== null) next.createdBy = owner;
      // The station(s) of its workspace a new conversation of it runs on (connects/workspace.ts); absent: this one.
      // `stations` is an explicit manual allowlist: [] clears both; [s] writes `station` alone; >=2 writes `stations`
      // and sets `station` to its first entry so older clients still read `startsOn`.
      // Normalize `<workspace>/<station_id>` addresses from older clients down to bare station ids.
      const bareStationId = (s: string): string => {
        const t = s.trim();
        const slash = t.lastIndexOf("/");
        return slash >= 0 ? t.slice(slash + 1).trim() : t;
      };
      const stationListOf = (v: unknown): string[] | null => {
        if (!Array.isArray(v)) return null;
        const out = [...new Set(v.filter((x): x is string => typeof x === "string").map(bareStationId).filter((x) => x !== ""))];
        return out.length > 0 ? out : null;
      };
      if (i.autoStation !== undefined && i.autoStation !== null && typeof i.autoStation !== "boolean") {
        throw new Refused(400, "autoStation must be a boolean or null");
      }
      if (i.stations !== undefined && i.stations !== null && (!Array.isArray(i.stations) || i.stations.some((x) => typeof x !== "string"))) {
        throw new Refused(400, "stations must be a list of station ids or null");
      }
      const oldAuto = existing?.autoStation === true;
      const oldStations: string[] = oldAuto
        ? []
        : (stationListOf(existing?.stations) ?? (typeof existing?.station === "string" && bareStationId(existing.station) !== "" ? [bareStationId(existing.station)] : []));
      if (i.autoStation === true) {
        next.autoStation = true;
      } else if (i.stations !== undefined) {
        const pickedStations = stationListOf(i.stations);
        if (pickedStations !== null && pickedStations.length === 1) {
          next.station = pickedStations[0]!;
        } else if (pickedStations !== null && pickedStations.length > 1) {
          next.stations = pickedStations;
          next.station = pickedStations[0]!;
        }
      } else if (i.station !== undefined) {
        if (typeof i.station === "string") {
          const s = bareStationId(i.station);
          if (s !== "") next.station = s;
        }
      } else if (i.autoStation === false) {
        // Explicit opt-out of autoStation with no manual stations specified: defaults to running here.
      } else if (oldAuto) {
        next.autoStation = true;
      } else {
        if (typeof existing?.station === "string") {
          const s = bareStationId(existing.station);
          if (s !== "") next.station = s;
        }
        const keptStations = stationListOf(existing?.stations);
        if (keptStations !== null && keptStations.length > 1) {
          next.stations = keptStations;
          if (next.station === undefined) next.station = keptStations[0]!;
        } else if (keptStations !== null && keptStations.length === 1 && next.station === undefined) {
          next.station = keptStations[0]!;
        }
      }
      const nextAuto = next.autoStation === true;
      const nextStations: string[] = nextAuto
        ? []
        : (stationListOf(next.stations) ?? (typeof next.station === "string" && bareStationId(next.station) !== "" ? [bareStationId(next.station)] : []));
      const routingChanged = existing === undefined
        ? (nextAuto || nextStations.length > 0)
        : (oldAuto !== nextAuto || oldStations.length !== nextStations.length || oldStations.some((s, idx) => s !== nextStations[idx]));
      if (routingChanged && !manages(r.viewer)) {
        throw new Refused(403, tr(lang, "station.connect.stationManagersOnly"));
      }
      // Added in a workspace the station joined: that workspace's (one of the home workspace says none, as before).
      if (existing === undefined && home() !== null && r.viewer.workspace !== home()) next.workspace = r.viewer.workspace;
      const b = made.bind;
      next.bind = b;
      // A Comma connect's Workers' own run (comma/cmft.ts): kept as it was unless given (gone once it is no Comma
      // connect), cleared by null, else checked as `bind` is, from what they ran on before (none: from `bind`).
      const oldWorker: Json = isObject(existing?.workerBind) ? existing.workerBind : null;
      if (i.workerBind === null) {
        // (cleared: its Workers follow `bind` again)
      } else if (i.workerBind !== undefined) {
        if (!isObject(i.workerBind)) throw new Refused(400, "workerBind must be an object or null");
        if (next.kind !== "comma") throw new Refused(400, "workerBind is for a Comma connect");
        next.workerBind = bindOf(raw, lang, i.workerBind, oldWorker, oldWorker === null ? runtime : null, false, b, autoWs).bind;
      } else if (oldWorker !== null && next.kind === "comma") next.workerBind = oldWorker;
      validateAcpBinding(next.bind);
      validateAcpBinding(next.workerBind);
      // (checked before it is saved: a model its session cannot run is refused for both)
      const bound = hub !== undefined && oldBind !== null && next.mode === "single-session" ? hub.store.binding(id) : null;
      if (hub !== undefined && bound !== null) {
        const profileChange = (): Partial<SessionChange> =>
          profiles === null ? { profile: null, profiles: null } : profiles.length === 1 ? { profile: profiles[0]!, profiles } : { profiles };
        const run: SessionChange = moved ? { runtime, model, effort, ...profileChange() } : {};
        const differs = (key: string) => !moved && (oldBind[key] ?? null) !== (b[key] ?? null);
        if (differs("model")) run.model = model;
        if (differs("model") || differs("effort")) run.effort = effort;
        if (!moved && JSON.stringify(oldProfiles) !== JSON.stringify(profiles)) Object.assign(run, profileChange());
        if (Object.keys(run).length > 0) {
          hub.accounts.change(bound, run, lang);
          Object.assign(follow, { session: bound, run });
        }
      }
      // Whether its new conversations show in the lists (sessions/visibility.ts): kept unless given, `show` or null
      // written as none (what a station or core from before reads). A new `auto` asks a decision model, so only one its
      // workspace has verified now takes it; one it had stands, so the rest of it is never refused for it.
      const visibility = i.defaultVisibility === undefined ? (defaultVisibilityOf(existing?.defaultVisibility) ?? null) : i.defaultVisibility;
      if (visibility !== null && visibility !== "show" && visibility !== "hide" && visibility !== "auto") throw new Refused(400, "defaultVisibility must be show, hide, auto or null");
      if (visibility === "auto" && existing?.defaultVisibility !== "auto" && (deps.decisionModels?.(autoWs) ?? []).length === 0) throw new Refused(400, tr(lang, "station.connect.visibilityNeedsModel"));
      if (visibility === "hide" || visibility === "auto") next.defaultVisibility = visibility;
      // What this station does not know of it is kept (but its kind's part, and the part of a kind it was).
      const known = new Set(["id", "enabled", "kind", "mode", "requireMention", "createdBy", "bind", "workerBind", "defaultVisibility", "station", "stations", "autoStation", next.kind, typeof existing?.kind === "string" ? existing.kind : "slack"]);
      for (const [k, v] of Object.entries(existing ?? {})) if (!known.has(k)) next[k] = v;
      const at = connects.findIndex((c) => c?.id === id);
      if (at >= 0) connects[at] = next;
      else connects.push(next);
    });
    if (hub !== undefined && follow.session !== undefined && follow.run !== undefined) {
      await configure(hub, follow.session, follow.run, r.lang);
      log.info("admin", "single-session connect's session follows its run", { connect: id, session: follow.session });
    }
    return overview(r);
  };

  return { overview, change, save, raw, connectsRaw, home, ofViewer, mine, putConnect };
}

export type ConnectRoutesDeps = ConnectEditDeps & {
  /// A connect connected again as its kind does it, who its bot is read again.
  reconnect: (kind: string, id: string) => Promise<void>;
};

/// The routes of every connect: PUT and DELETE /connects/:id, POST /connects/:id/session and /reconnect.
export const connectRoutes = (deps: ConnectRoutesDeps): Route[] => {
  const answer = (f: (r: Request, args: string[]) => Promise<Answer> | Answer) => async (r: Request, args: string[]) => {
    try {
      return await f(r, args);
    } catch (e) {
      if (e instanceof Refused) return refusedAnswer(e);
      log.error("admin", "admin request failed", { path: r.path, error: (e as Error).message });
      return error(500, (e as Error).message);
    }
  };
  const { save, raw, connectsRaw, mine, putConnect } = connectEdits(deps);
  const hub = () => {
    const h = deps.hub();
    if (!h) throw new Refused(503, "station starting");
    return h;
  };
  return [
    { method: "PUT", pattern: /^\/*connects\/+([^/]+)\/*$/, handle: answer(async (r, [id]) => ok(await putConnect(r, mine(r, segment(id!)), input(r)))) },
    {
      method: "DELETE",
      pattern: /^\/*connects\/+([^/]+)\/*$/,
      handle: answer(async (r, [raw]) => {
        const id = mine(r, segment(raw!));
        if (deps.busy?.(id) === true) throw new Refused(409, `connect ${id} is moving to another station: delete it once it is there`);
        const out = await save(r, `delete connect ${id}`, (raw) => {
          const connects = connectsRaw(raw);
          if (!connects.some((c) => c?.id === id)) throw new Error(`unknown connect ${id}`);
          if (connects.find((c) => c?.id === id)?.hubTransfer !== undefined) throw new Refused(409, "Finish or cancel this connector's Hub move first");
          raw.connects = connects.filter((c) => c?.id !== id);
        });
        // Clear any single-session binding so a future connect reusing this id never inherits the old session.
        deps.hub()?.store.setBinding(id, null);
        return ok(out);
      }),
    },
    {
      method: "POST",
      pattern: /^\/*connects\/+([^/]+)\/+session(?:\/.*)?$/,
      handle: answer(async (r, [raw]) => {
        const id = mine(r, segment(raw!));
        const i = input(r);
        const target = str(i.session);
        const key = await bindSingle(hub(), id, target !== undefined && target !== "" ? target : null, str(i.title) ?? null, idOf(r.viewer));
        log.info("admin", "single-session binding changed from the admin page", { connect: id, session: key, by: idOf(r.viewer) });
        return ok({ session: key });
      }),
    },
    {
      method: "POST",
      pattern: /^\/*connects\/+([^/]+)\/+reconnect(?:\/.*)?$/,
      handle: answer(async (r, [at]) => {
        const id = mine(r, segment(at!));
        const kind = (Array.isArray(raw().connects) ? raw().connects : []).find((c: Json) => c?.id === id)?.kind;
        await deps.reconnect(typeof kind === "string" ? kind : "slack", id);
        return ok({ ok: true });
      }),
    },
  ];
};

/// Who a connect belongs to: whoever added it, unless `requested` hands it to someone else. Only
/// a workspace owner or admin, or the current owner, may do that.
function ownerOf(current: Json, requested: unknown, viewer: Viewer, lang: Lang): { id: string; name: string } | null {
  if (requested === undefined) return isObject(current) ? (current as { id: string; name: string }) : { id: idOf(viewer), name: nameOf(viewer) };
  const given = get(requested, "id");
  const id = typeof given === "string" ? given.trim().toLowerCase() : "";
  const at = id.indexOf("@");
  const [a, b] = at >= 0 ? [id.slice(0, at), id.slice(at + 1)] : ["", ""];
  const email = at >= 0 && a !== "" && b !== "" && !/\s/.test(id) && !b.includes("@");
  if (id !== "local" && !email) throw new Error(tr(lang, "station.connect.ownerEmail"));
  if (!manages(viewer) && (!isObject(current) || current.id !== idOf(viewer))) throw new Error(tr(lang, "station.connect.ownerWho"));
  const name = get(requested, "name");
  return { id, name: typeof name === "string" ? [...name].slice(0, 120).join("") : id };
}
