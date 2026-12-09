// What this device keeps of how its person likes it (the `prefs` topic): one record in the data center
// (table `prefs`, key `device`), written by `prefs.set`; with it, what the device is (`client.device`) and what follows.
import * as brand from "./brand.ts";
import * as fonts from "./fonts.ts";
import { conform } from "./conform.ts";
import { experimentalItemsOf, experimentalOf, featuresOf, isExperimentalFeature } from "./features.ts";
import { railView } from "./rail.ts";
import type { Data } from "./data.ts";
import { CoreError } from "./error.ts";
import { LANGS, current, fromLocale, follows, isLang, setCurrent, t, tr, type Lang } from "./i18n.ts";
import * as keymap from "./keymap.ts";
import { SCREEN_BITRATES, SCREEN_FPS, type ScreenBitrate, type ScreenFps } from "./station/wire.ts";
import { ofAddress } from "./workspace.ts";
import { equal, isObject } from "./util.ts";
import { isBuildStale, ownBuiltAt, setOwnBuild, setOwnBuiltAt, STALE_BUILD_MS } from "./station/oldest.ts";

const FIELDS = ["onlyMine", "onlyWatching", "listFilter", "listGroups", "listScope", "groupCollapsed", "boardViews", "boardGroups", "boardShowEmpty", "boardDrafts", "appearance", "accent", "groundTint", "profileProviderGroups", "windowZoom", "terminalZoom", "motion", "glass", "glassFrost", "haptics", "swipeArchive", "dht", "meshDscp", "otherWorkspaces", "appUpdate", "rowPicture", "absoluteTime", "language", "keys", "workspace", "lastChat", "chatTabs", "dropFiles", "dropAs", "openLinks", "archiveHint", "screenTouch", "screenQuality", "screenBitrate", "screenChroma444", "screenGamepadMouse", "screenHoldMenu", "screenAutoFit", "screenBrowserDesktop", "screenFps", "screenCodec", "screenMouse", "screenKeyMap", "screenKeepCtrl", "driveViews", "filesTabs", "remoteTabs", "driveFavorites", "driveFavoritesHidden", "hiddenWorkspaces", "workspaceOrder", "workspaceWindows", "resume", "invite", "badge", "badgeKinds", "reader", "lockNotice", "monoidHintDismissed", "rail", "rails", "bars", "barsBy", "fonts", "typography", "previewSizes", "sidebars", "trouble", "jobsSeen", "failsGone", "fillOff", "fillMax", "shareLook", "cpuDial", "rateOverlay", "sendKey", "pokeModel", "moveTo", "saveTo", "webPartitions", "experimental", "reports"];
const MAPS = ["listFilter", "listGroups", "listScope", "groupCollapsed", "boardViews", "boardGroups", "boardShowEmpty", "boardDrafts", "keys", "lastChat", "chatTabs", "dropFiles", "driveViews", "filesTabs", "remoteTabs", "driveFavorites", "driveFavoritesHidden", "hiddenWorkspaces", "resume", "lockNotice", "rails", "barsBy", "previewSizes", "sidebars", "trouble", "jobsSeen", "failsGone", "moveTo", "saveTo", "webPartitions", "experimental"];
const TABS_KEPT = 200;
/// At most this many jobs kept as looked at in one workspace's bell.
const JOBS_SEEN_KEPT = 200;
/// At most this many failures kept as let go in one workspace's 待处理.
const FAILS_GONE_KEPT = 200;
/// At most this many per-group collapse exceptions kept per workspace in `prefs.groupCollapsed`.
const GROUP_COLLAPSED_KEPT = 200;
const GROUP_COLLAPSED_BYTES_MAX = 16384;
const UTF8 = new TextEncoder();
/// The drafts a workspace's 待派发 keeps on this device: the newest of them.
const BOARD_DRAFTS_KEPT = 200;
const BOARD_GROUPS = ["state", "station", "person", "project"];
const LIST_GROUPS = ["project"];
/// The model Poke asks (`pokeModel`): a runtime, one space, then a model id of 1 to 200 ASCII characters that begins with
/// a letter or digit (no leading `-`, no shell metacharacter, as the stations take `--model <m>`).
const POKE_MODEL = /^(claude|codex|agy|dsh) [A-Za-z0-9][A-Za-z0-9._:/@\[\]+-]{0,199}$/;

/// Validated serialized `groupCollapsed` entry per workspace: JSON `{"d":bool,"x":string[]}`.
/// Returns `""` when equivalent to default (all expanded, no exceptions), or `null` when malformed.
function groupCollapsedOf(v: unknown): string | null {
  if (typeof v !== "string" || UTF8.encode(v).length > GROUP_COLLAPSED_BYTES_MAX) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return null;
  }
  if (!isObject(parsed) || typeof parsed.d !== "boolean" || !Array.isArray(parsed.x)) return null;
  const seen = new Set<string>();
  const xs: string[] = [];
  for (const k of parsed.x) {
    if (typeof k !== "string" || k === "" || k.length > 120) return null;
    if (!seen.has(k)) {
      seen.add(k);
      xs.push(k);
    }
  }
  const kept = xs.slice(-GROUP_COLLAPSED_KEPT);
  if (!parsed.d && kept.length === 0) return "";
  const out = JSON.stringify({ d: parsed.d, x: kept });
  if (UTF8.encode(out).length > GROUP_COLLAPSED_BYTES_MAX) return null;
  return out;
}

/// Validated serialized `listScope` entry per workspace (the chat list's project, tag and unread filters as last chosen
/// on this device): JSON `{"p"?:string,"c"?:true,"t"?:string,"r"?:true}` (a project by name, or `c` the unclassified;
/// a tag; unread alone), written again in that order with what is not said left out. Returns `""` where it says none
/// (the whole list), or `null` when malformed (a project and `c` both, a name too long, anything else).
export function listScopeOf(v: unknown): string | null {
  if (typeof v !== "string" || v.length > LIST_SCOPE_MOST) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(v);
  } catch {
    return null;
  }
  if (!isObject(parsed)) return null;
  const out: Record<string, unknown> = {};
  if (parsed.p !== undefined) {
    if (typeof parsed.p !== "string" || parsed.p === "" || parsed.p.length > 80) return null;
    out.p = parsed.p;
  }
  if (parsed.c !== undefined) {
    if (parsed.c !== true || out.p !== undefined) return null;
    out.c = true;
  }
  if (parsed.t !== undefined) {
    if (typeof parsed.t !== "string" || parsed.t === "" || parsed.t.length > 48) return null;
    out.t = parsed.t;
  }
  if (parsed.r !== undefined) {
    if (parsed.r !== true) return null;
    out.r = true;
  }
  return Object.keys(out).length === 0 ? "" : JSON.stringify(out);
}
const LIST_SCOPE_MOST = 512;

/// A workspace's drafts as given, each whole and within its bounds (newest first, the newest kept), or null where one
/// is not.
function boardDraftsOf(v: unknown): Map_[] | null {
  if (!Array.isArray(v)) return null;
  const out: Map_[] = [];
  for (const d of v) {
    if (!isObject(d)) return null;
    const { id, title, station, stationName, files } = d;
    if (typeof id !== "string" || id === "" || id.length > 120) return null;
    const attached: Map_[] = [];
    if (files !== undefined) {
      if (!Array.isArray(files)) return null;
      for (const f of files) {
        if (!isObject(f) || typeof f.id !== "string" || !f.id || typeof f.name !== "string" || !f.name) return null;
        attached.push({ id: f.id, name: f.name });
      }
    }
    if (typeof title !== "string" || (title.trim() === "" && !attached.length) || title.length > 4000) return null;
    if (typeof station !== "string" || station === "" || station.length > 200) return null;
    if (typeof stationName !== "string" || stationName.length > 200) return null;
    out.push({ id, title, station, stationName, ...(attached.length ? { files: attached } : {}) });
  }
  return out.slice(0, BOARD_DRAFTS_KEPT);
}
const PREFS = { topic: "prefs" };
/// The app's colour themes other than still.fail's orange (`accent`; none: the orange), `rainbow` (picks a colour
/// automatically each time the app opens), or a hue of one's own (`custom:<0..359>`, the app makes the theme of it).
const ACCENTS = ["blue", "teal", "purple", "pink", "rainbow"];
const CUSTOM = /^custom:([0-9]{1,3})$/;

function customHue(v: unknown): number | null {
  const m = typeof v === "string" ? CUSTOM.exec(v) : null;
  return m && Number(m[1]) < 360 ? Number(m[1]) : null;
}

type Map_ = Record<string, unknown>;

/// How the drive's reader lays text out on this device: each number within its bounds, its default
/// where none is kept; the papers, faces and widths there are.
const READER_NUMBERS = { size: [12, 32, 16], line: [1.2, 2.4, 1.7], margin: [8, 44, 22] } as const;
const PAPERS = ["follow", "white", "green", "grey", "night"];
const FACES = ["serif", "sans"];
const WIDTHS = ["standard", "wide", "full"];

export function readerOf(v: unknown): Map_ {
  const r = isObject(v) ? v : {};
  const num = (k: keyof typeof READER_NUMBERS, step: number) => {
    const [min, max, fallback] = READER_NUMBERS[k];
    const n = r[k];
    return typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n / step) * step)) : fallback;
  };
  return {
    size: num("size", 1),
    line: Math.round(num("line", 0.1) * 10) / 10,
    margin: num("margin", 1),
    face: FACES.includes(r.face as string) ? r.face : "sans",
    indent: typeof r.indent === "boolean" ? r.indent : true,
    paper: PAPERS.includes(r.paper as string) ? r.paper : "follow",
    width: WIDTHS.includes(r.width as string) ? r.width : "standard",
  };
}

/// How text is set on this device (`typography`, `prefs.set {typography: {…}}`): kept only as chosen, each number a
/// percent `[min, max, step, default]`; each CJK face's weight a step lighter or heavier (`-100`, `100`).
const TYPOGRAPHY_NUMBERS = {
  textSize: [85, 130, 5, 100],
  codeScale: [85, 110, 5, 100],
  uiCjkScale: [85, 115, 5, 100],
  textCjkScale: [85, 115, 5, 100],
  codeCjkScale: [85, 115, 5, 100],
} as const;
const TYPOGRAPHY_WEIGHTS = ["uiCjkWeight", "textCjkWeight", "codeCjkWeight"];
const CJK_WEIGHTS = [-100, 0, 100];
const LINE_HEIGHTS = ["compact", "normal", "relaxed"];
const TYPOGRAPHY_BOOLS = ["cjkAutoSpace", "codeLigatures"];

const hasOwn = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/// Whether `v` is a value `key` of `typography` can be; an unknown key none.
function typographyValid(key: string, v: unknown): boolean {
  if (hasOwn(TYPOGRAPHY_NUMBERS, key)) {
    const [min, max, step] = TYPOGRAPHY_NUMBERS[key as keyof typeof TYPOGRAPHY_NUMBERS];
    return typeof v === "number" && Number.isInteger(v) && v >= min && v <= max && (v - min) % step === 0;
  }
  if (TYPOGRAPHY_WEIGHTS.includes(key)) return CJK_WEIGHTS.includes(v as number);
  if (key === "lineHeight") return LINE_HEIGHTS.includes(v as string);
  if (TYPOGRAPHY_BOOLS.includes(key)) return typeof v === "boolean";
  return false;
}

/// What is kept of `typography`: the settings chosen, those that are not dropped.
function typographyKept(v: unknown): Map_ {
  const out: Map_ = {};
  if (isObject(v)) for (const key of Object.keys(v)) if (typographyValid(key, v[key])) out[key] = v[key];
  return out;
}

/// A change to `typography`: each setting said replaces what is kept (null: back to its default; `fill`: only one not
/// kept); the rest stays. The key of one that is not a setting or not a value it can be, as an error.
function typographyPut(kept: unknown, patch: Map_, fill: boolean): Map_ | string {
  const now = typographyKept(kept);
  for (const key of Object.keys(patch).sort()) {
    if (fill && hasOwn(now, key)) continue;
    const v = patch[key];
    if (v === null) {
      if (hasOwn(TYPOGRAPHY_NUMBERS, key) || TYPOGRAPHY_WEIGHTS.includes(key) || key === "lineHeight" || TYPOGRAPHY_BOOLS.includes(key)) delete now[key];
      else return key;
    } else if (typographyValid(key, v)) now[key] = v;
    else return key;
  }
  return now;
}

/// `typography` whole, as text is set: what is not kept takes its default, except text's CJK face's size and weight,
/// which follow ui's where text's CJK face does (`fonts`: no `textCjk` and a `uiCjk`).
export function typographyOf(v: unknown, fontsKept: unknown): Map_ {
  const k = typographyKept(v);
  const num = (key: keyof typeof TYPOGRAPHY_NUMBERS) => (hasOwn(k, key) ? k[key] : TYPOGRAPHY_NUMBERS[key][3]) as number;
  const weight = (key: string) => (hasOwn(k, key) ? k[key] : 0) as number;
  const c = fonts.choicesOf(fontsKept);
  const follows = c.textCjk === null && c.uiCjk !== null;
  return {
    textSize: num("textSize"),
    codeScale: num("codeScale"),
    lineHeight: hasOwn(k, "lineHeight") ? k.lineHeight : "normal",
    uiCjkScale: num("uiCjkScale"),
    textCjkScale: hasOwn(k, "textCjkScale") || !follows ? num("textCjkScale") : num("uiCjkScale"),
    textCjkScaleOwn: hasOwn(k, "textCjkScale"),
    codeCjkScale: num("codeCjkScale"),
    uiCjkWeight: weight("uiCjkWeight"),
    textCjkWeight: hasOwn(k, "textCjkWeight") || !follows ? weight("textCjkWeight") : weight("uiCjkWeight"),
    textCjkWeightOwn: hasOwn(k, "textCjkWeight"),
    codeCjkWeight: weight("codeCjkWeight"),
    cjkAutoSpace: hasOwn(k, "cjkAutoSpace") ? k.cjkAutoSpace : true,
    codeLigatures: hasOwn(k, "codeLigatures") ? k.codeLigatures : true,
  };
}

export type BadgeKinds = { on: boolean; wait: boolean; failed: boolean; done: boolean; message: boolean; services: boolean };

/// What the badge counts, kind by kind: as kept (`badgeKinds`, what it does not say as before), or as the older
/// `badge` says (decisions: the cards; attention: and what went wrong; all, the default: and the unread). `services`
/// is the rail's bell's alone: the services and jobs left up long light it until looked at (never the app's number).
export function badgeKindsOf(prefs: unknown): BadgeKinds {
  const by = isObject(prefs) ? prefs.badge : null;
  const unread = by !== "decisions" && by !== "attention";
  const base = { on: true, wait: true, failed: by !== "decisions", done: unread, message: unread, services: true };
  const k = isObject(prefs) && isObject(prefs.badgeKinds) ? prefs.badgeKinds : {};
  const flag = (name: keyof BadgeKinds) => (typeof k[name] === "boolean" ? k[name] as boolean : base[name]);
  return { on: flag("on"), wait: flag("wait"), failed: flag("failed"), done: flag("done"), message: flag("message"), services: flag("services") };
}

/// The jobs left up long in a workspace that its bell has shown (`jobsSeen`, by workspace: each `<station>/<id>`, as
/// the `longJobs` view's `ids` were when it opened).
export function jobsSeenOf(prefs: unknown, workspace: string): Set<string> {
  const by = isObject(prefs) && isObject(prefs.jobsSeen) ? prefs.jobsSeen[workspace] : null;
  return new Set(Array.isArray(by) ? by.filter((k): k is string => typeof k === "string") : []);
}

/// The failures let go in a workspace's 待处理 (`failsGone`, by workspace: each as its item's `failure` said it).
export function failsGoneOf(prefs: unknown, workspace: string): Set<string> {
  const by = isObject(prefs) && isObject(prefs.failsGone) ? prefs.failsGone[workspace] : null;
  return new Set(Array.isArray(by) ? by.filter((k): k is string => typeof k === "string") : []);
}

/// A look the card shared is drawn in (`shareLook`, chosen under it): the app's own key for it (its table of looks is
/// the app's, which draws the first while none is kept or one it does not know).
const SHARE_LOOK = /^[a-z][a-z0-9-]{0,31}$/;

export type ArchiveHint = "off" | "done" | "reviewed";

/// When a done chat is offered to archive (`archiveHint`, the appearance page): off, never; reviewed, only once its
/// station's archive review recommended it (never where the review is off); done, the default (none kept), whenever
/// nothing is left in it, going by the review where its station has one on.
export function archiveHintOf(prefs: unknown): ArchiveHint {
  const v = isObject(prefs) ? prefs.archiveHint : null;
  return v === "off" || v === "reviewed" ? v : "done";
}

/// The places a phone's bottom bar can hold, in no order.
export const BAR_PLACES = ["chats", "files", "remote", "stations", "profiles", "connects", "usage", "archive", "vault"];
/// At most this many places in one bar.
export const BAR_SIZE = 4;
const BARS_DEFAULT = { sets: [["chats", "profiles", "stations", "files"], ["remote", "archive", "usage", "connects"]], current: 0 };

/// A phone's bottom bars as kept, whole: each bar one to four known places, none twice in a bar; at least one bar; the
/// one in view one of them. What is not that (nothing kept, a place this build does not know) reads as the default or
/// is left out.
export function barsOf(v: unknown): { sets: string[][]; current: number } {
  if (!isObject(v) || !Array.isArray(v.sets)) return { sets: BARS_DEFAULT.sets.map((s) => [...s]), current: BARS_DEFAULT.current };
  const sets = v.sets
    .map((set) => (Array.isArray(set) ? [...new Set(set.filter((k): k is string => typeof k === "string" && BAR_PLACES.includes(k)))].slice(0, BAR_SIZE) : []))
    .filter((set) => set.length > 0);
  if (!sets.length) return { sets: BARS_DEFAULT.sets.map((s) => [...s]), current: BARS_DEFAULT.current };
  const n = typeof v.current === "number" && Number.isFinite(v.current) ? Math.round(v.current) : 0;
  return { sets, current: Math.min(sets.length - 1, Math.max(0, n)) };
}

/// The lists a workspace's chat list can show (`listFilter`'s words).
const LIST_FILTERS = ["all", "mine", "watching", "hidden", "archive"];

/// The list filters as kept, without those this build does not know (奏, gone: the list it shows then is all).
function listFiltersOf(v: unknown): Map_ {
  return isObject(v) ? Object.fromEntries(Object.entries(v).filter(([, f]) => LIST_FILTERS.includes(f as string))) : {};
}

/// Whether this core sends what people use (use-counts.ts `sends`: a build given still.fail's project, on its own
/// cloud), said with the prefs as `counted`: the app then tells it whether to (`client.reports`) and what it shows.
let counted = false;
export function setCounted(on: boolean): void {
  counted = on;
}

/// Whether the prefs kept say this device sends no usage statistics, error reports or traces (`reports: off`: set where
/// the host keeps no switch of its own; none says nothing, a host's switch may be off).
export function reportsOff(data: Data): boolean {
  return kept(data).reports === "off";
}

/// Whether this core sends its traces (trace.ts: one that records any), said with the prefs as `traced`: the app then
/// tells it whether to (`client.reports`), on any cloud.
let traced = false;
export function setTraced(on: boolean): void {
  traced = on;
}

/// The prefs as they go out: the current product name, the reader's settings whole, the bottom bars (each workspace's
/// too), the faces, and the keymap and the rail.
export function shown(v: unknown, c?: { now: number; reached?: (at: number, later?: boolean) => boolean }): unknown {
  if (!isObject(v)) return v;
  const by = isObject(v.barsBy) ? Object.fromEntries(Object.entries(v.barsBy).map(([ws, b]) => [ws, barsOf(b)])) : {};
  const test = brand.isTestChannel();
  const built = ownBuiltAt();
  const staleBuild = built > 0 && (c?.reached ? c.reached(built + STALE_BUILD_MS, true) : isBuildStale(built, c?.now ?? 0));
  return { ...v, productName: brand.name(), product: brand.current().name, testChannel: test, experimental: experimentalOf(v), features: featuresOf(v, test), experimentalItems: experimentalItemsOf(v, test), listFilter: listFiltersOf(v.listFilter), reader: readerOf(v.reader), typography: typographyOf(v.typography, v.fonts), bars: barsOf(v.bars), barsBy: by, fonts: fonts.chosen(v.fonts), faces: fonts.shown(v.fonts), keymap: keymap.view(v), railView: railView(v), ...(counted ? { counted: true } : {}), ...(traced ? { traced: true } : {}), ...(staleBuild ? { staleBuild: true } : {}) };
}

/// What is kept, as kept (no defaults filled in).
function kept(data: Data): Map_ {
  const v = data.get(PREFS);
  return isObject(v) ? (v as Map_) : {};
}

/// Puts `patch` into what is kept: a field given replaces it and null removes it; a map's entries are each put so.
/// `fill`: only what is not kept yet.
export function set(data: Data, patch: unknown, fill: boolean, now: number): void {
  if (!isObject(patch)) throw CoreError.invalid(t("core-misc.params.not_object"));
  const prefs = kept(data);
  // What an older build kept for 奏, or for experimental features since graduated, is not kept on.
  if ("listFilter" in prefs) prefs.listFilter = listFiltersOf(prefs.listFilter);
  // 外观's 试用新对话页 of 0.1.9524-0.1.9625 (`chatPage: "nodes"`): the new chat page is the only one now.
  delete prefs.chatPage;
  if ("experimental" in prefs) {
    const cleaned = experimentalOf({ experimental: prefs.experimental });
    if (Object.keys(cleaned).length) prefs.experimental = cleaned;
    else delete prefs.experimental;
  }
  delete prefs.onlyDecisions;
  delete prefs.decisionsDeferred;
  delete prefs.railUsage;
  // serde_json's Map iterates in key order.
  for (const field of Object.keys(patch).sort()) {
    const value = patch[field];
    if (!FIELDS.includes(field)) throw CoreError.invalid(t("core-misc.params.unknown_field", { field }));
    if (field === "bars" && value !== null) {
      // Kept as it reads: what this build does not know is not kept.
      prefs.bars = barsOf(value);
    } else if (field === "reader" && isObject(value)) {
      // Keep only settings actually chosen. Filling in the others here would freeze their defaults whenever someone
      // changed an unrelated setting (for example, choosing paper would also save the current default text size).
      const chosen = { ...(isObject(prefs.reader) ? prefs.reader : {}), ...value };
      prefs.reader = Object.fromEntries(Object.entries(readerOf(chosen)).filter(([key]) => key in chosen));
    } else if (field === "fonts" && isObject(value)) {
      // Only the places said change; a face not there is an error.
      const put = fonts.put(prefs.fonts, value);
      if (typeof put === "string") throw CoreError.invalid(t("core-misc.params.invalid", { error: `fonts.${put}` }));
      if (Object.keys(put).length) prefs.fonts = put;
      else delete prefs.fonts;
    } else if (field === "typography" && value !== null) {
      // Kept only as chosen (null: a setting back to its default), each checked; none chosen: none kept.
      const put = isObject(value) ? typographyPut(prefs.typography, value, fill) : "";
      if (typeof put === "string") throw CoreError.invalid(t("core-misc.params.invalid", { error: put ? `typography.${put}` : "typography" }));
      if (Object.keys(put).length) prefs.typography = put;
      else delete prefs.typography;
    } else if (field === "badgeKinds" && isObject(value)) {
      // Kept whole: what is not said stays as the badge counts now (as the older `badge` says, first).
      prefs.badgeKinds = badgeKindsOf({ ...prefs, badgeKinds: { ...(isObject(prefs.badgeKinds) ? prefs.badgeKinds : {}), ...value } });
    } else if (isObject(value) && MAPS.includes(field)) {
      if (!(field in prefs)) prefs[field] = {};
      const map = prefs[field];
      if (!isObject(map)) continue;
      for (const key of Object.keys(value).sort()) {
        let entry: unknown = value[key];
        if (fill && key in map) continue;
        if (entry === null) {
          delete map[key];
          continue;
        }
        if (field === "experimental") {
          if (!isExperimentalFeature(key) || typeof entry !== "boolean") {
            throw CoreError.invalid(t("core-misc.params.invalid", { error: `experimental.${key}` }));
          }
          if (!entry) {
            delete map[key];
            continue;
          }
        }
        // The jobs a bell has shown: the newest of them.
        if (field === "jobsSeen" && Array.isArray(entry)) entry = entry.slice(-JOBS_SEEN_KEPT);
        // The failures let go: added to those kept, the newest of them.
        if (field === "failsGone" && Array.isArray(entry)) {
          const was = Array.isArray(map[key]) ? (map[key] as unknown[]) : [];
          entry = [...new Set([...was, ...entry])].slice(-FAILS_GONE_KEPT);
        }
        // A workspace's list grouping: `project` (none: default `time`).
        if (field === "listGroups" && !LIST_GROUPS.includes(entry as string)) throw CoreError.invalid(t("core-misc.params.invalid", { error: `listGroups.${key}` }));
        // A workspace's list filters on this device (none: the whole list deletes its entry).
        if (field === "listScope") {
          const norm = listScopeOf(entry);
          if (norm === null) throw CoreError.invalid(t("core-misc.params.invalid", { error: `listScope.${key}` }));
          if (norm === "") {
            delete map[key];
            continue;
          }
          entry = norm;
        }
        // A workspace's collapsed project groups on this device: JSON `{"d":bool,"x":[groupKey,...]}` (empty default deletes entry).
        if (field === "groupCollapsed") {
          const norm = groupCollapsedOf(entry);
          if (norm === null) throw CoreError.invalid(t("core-misc.params.invalid", { error: `groupCollapsed.${key}` }));
          if (norm === "") {
            delete map[key];
            continue;
          }
          entry = norm;
        }
        // A workspace's board: shown as one, grouped otherwise than by state, its drafts (none: as without).
        if (field === "boardViews" && entry !== "board") throw CoreError.invalid(t("core-misc.params.invalid", { error: `boardViews.${key}` }));
        if (field === "boardGroups" && !BOARD_GROUPS.includes(entry as string)) throw CoreError.invalid(t("core-misc.params.invalid", { error: `boardGroups.${key}` }));
        // (its empty columns left out: `false`; shown is none)
        if (field === "hiddenWorkspaces" && entry !== true) throw CoreError.invalid(t("core-misc.params.invalid", { error: `hiddenWorkspaces.${key}` }));
        if (field === "boardShowEmpty" && entry !== false) throw CoreError.invalid(t("core-misc.params.invalid", { error: `boardShowEmpty.${key}` }));
        if (field === "boardDrafts") {
          const drafts = boardDraftsOf(entry);
          if (drafts === null) throw CoreError.invalid(t("core-misc.params.invalid", { error: `boardDrafts.${key}` }));
          if (drafts.length === 0) {
            delete map[key];
            continue;
          }
          entry = drafts;
        }
        // A workspace's bottom bars, kept as they read (as `bars`).
        if (field === "barsBy") entry = barsOf(entry);
        // An action's keys, each a binding as the keymap has it (keymap.ts); one that is none is refused.
        if (field === "keys") {
          const keys = Array.isArray(entry) ? entry.map(keymap.binding) : [null];
          if (keys.includes(null)) throw CoreError.invalid(t("core-misc.params.invalid", { error: `keys.${key}` }));
          entry = [...new Set(keys)];
        }
        if (field === "chatTabs" && isObject(entry)) {
          const last = Object.values(map).reduce<number>((m, v) => (isObject(v) && typeof v.at === "number" ? Math.max(m, v.at) : m), 0);
          entry = { ...entry, at: Math.max(now, last + 1) };
        }
        map[key] = entry as never;
      }
      if (field === "experimental" && Object.keys(map).length === 0) delete prefs.experimental;
    } else if (fill && field in prefs) {
      // kept
    } else if (value === null) {
      delete prefs[field];
    } else {
      const ONE_OF = ["onlyMine", "onlyWatching"];
      if (ONE_OF.includes(field) && value === true && !fill) for (const other of ONE_OF) if (other !== field) delete prefs[other];
      prefs[field] = value;
    }
  }
  const tabs = prefs.chatTabs;
  if (isObject(tabs) && Object.keys(tabs).length > TABS_KEPT) {
    const byUse = Object.entries(tabs).map(([k, v]) => [isObject(v) && typeof v.at === "number" ? v.at : 0, k] as [number, string]);
    byUse.sort((a, b) => a[0] - b[0]);
    for (const [, key] of byUse.slice(0, byUse.length - TABS_KEPT)) delete tabs[key];
  }
  if ("badge" in prefs && !["decisions", "attention", "all"].includes(prefs.badge as string)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "badge" }));
  if ("motion" in prefs && prefs.motion !== "reduce" && prefs.motion !== "full") throw CoreError.invalid(t("core-misc.params.invalid", { error: "motion" }));
  if ("glass" in prefs && prefs.glass !== "frosted" && prefs.glass !== "solid") throw CoreError.invalid(t("core-misc.params.invalid", { error: "glass" }));
  if ("glassFrost" in prefs && !(typeof prefs.glassFrost === "string" && /^(0|[1-9][0-9]?|100)$/.test(prefs.glassFrost))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "glassFrost" }));
  if ("accent" in prefs && !(ACCENTS.includes(prefs.accent as string) || customHue(prefs.accent) !== null)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "accent" }));
  if ("profileProviderGroups" in prefs && prefs.profileProviderGroups !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "profileProviderGroups" }));
  if ("groundTint" in prefs && prefs.groundTint !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "groundTint" }));
  if ("haptics" in prefs && prefs.haptics !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "haptics" }));
  if ("swipeArchive" in prefs && prefs.swipeArchive !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "swipeArchive" }));
  if ("dht" in prefs && prefs.dht !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "dht" }));
  if ("meshDscp" in prefs && !(typeof prefs.meshDscp === "string" && /^([1-9]|[1-5][0-9]|6[0-3])$/.test(prefs.meshDscp))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "meshDscp" }));
  if ("workspaceOrder" in prefs && (!Array.isArray(prefs.workspaceOrder) || prefs.workspaceOrder.some((id) => typeof id !== "string"))) {
    throw CoreError.invalid(t("core-misc.params.invalid", { error: "workspaceOrder" }));
  }
  if ("workspaceWindows" in prefs && (!Array.isArray(prefs.workspaceWindows) || prefs.workspaceWindows.some((id) => typeof id !== "string"))) {
    throw CoreError.invalid(t("core-misc.params.invalid", { error: "workspaceWindows" }));
  }
  if ("otherWorkspaces" in prefs && prefs.otherWorkspaces !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "otherWorkspaces" }));
  if ("appUpdate" in prefs && prefs.appUpdate !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "appUpdate" }));
  if ("windowZoom" in prefs && !["50", "67", "75", "80", "90", "110", "125", "150", "175", "200"].includes(prefs.windowZoom as string)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "windowZoom" }));
  if ("terminalZoom" in prefs && !(typeof prefs.terminalZoom === "string" && /^(6[0-9]|[7-9][0-9]|1[0-9]{2}|200)$/.test(prefs.terminalZoom))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "terminalZoom" }));
  if (isObject(prefs.remoteTabs) && Object.values(prefs.remoteTabs).some((v) => typeof v !== "string" || v.length > 16384)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "remoteTabs" }));
  if ("pokeModel" in prefs && !(typeof prefs.pokeModel === "string" && POKE_MODEL.test(prefs.pokeModel))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "pokeModel" }));
  if ("sendKey" in prefs && prefs.sendKey !== "mod") throw CoreError.invalid(t("core-misc.params.invalid", { error: "sendKey" }));
  if ("reports" in prefs && prefs.reports !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "reports" }));
  if ("dropAs" in prefs && prefs.dropAs !== "file" && prefs.dropAs !== "path") throw CoreError.invalid(t("core-misc.params.invalid", { error: "dropAs" }));
  if ("openLinks" in prefs && prefs.openLinks !== "app" && prefs.openLinks !== "system") throw CoreError.invalid(t("core-misc.params.invalid", { error: "openLinks" }));
  if ("cpuDial" in prefs && prefs.cpuDial !== "busy") throw CoreError.invalid(t("core-misc.params.invalid", { error: "cpuDial" }));
  if ("rateOverlay" in prefs && !(typeof prefs.rateOverlay === "string" && /^(mini|compact|expanded),(tl|tr|bl|br)$/.test(prefs.rateOverlay))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "rateOverlay" }));
  if ("shareLook" in prefs && !(typeof prefs.shareLook === "string" && SHARE_LOOK.test(prefs.shareLook))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "shareLook" }));
  if ("archiveHint" in prefs && !["off", "done", "reviewed"].includes(prefs.archiveHint as string)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "archiveHint" }));
  if ("screenTouch" in prefs && prefs.screenTouch !== "direct" && prefs.screenTouch !== "pad") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenTouch" }));
  if ("screenQuality" in prefs && !["smooth", "hd", "qhd", "uhd", "original"].includes(prefs.screenQuality as string)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenQuality" }));
  if ("screenBitrate" in prefs && !SCREEN_BITRATES.includes(prefs.screenBitrate as ScreenBitrate)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenBitrate" }));
  if ("screenChroma444" in prefs && prefs.screenChroma444 !== "on") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenChroma444" }));
  if ("screenGamepadMouse" in prefs && prefs.screenGamepadMouse !== "on") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenGamepadMouse" }));
  if ("screenHoldMenu" in prefs && prefs.screenHoldMenu !== "on") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenHoldMenu" }));
  if ("screenAutoFit" in prefs && prefs.screenAutoFit !== "on") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenAutoFit" }));
  if ("screenBrowserDesktop" in prefs && prefs.screenBrowserDesktop !== "on") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenBrowserDesktop" }));
  if ("screenFps" in prefs && !SCREEN_FPS.includes(prefs.screenFps as ScreenFps)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenFps" }));
  if ("screenCodec" in prefs && prefs.screenCodec !== "h264") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenCodec" }));
  if ("screenMouse" in prefs && prefs.screenMouse !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenMouse" }));
  if ("screenKeyMap" in prefs && prefs.screenKeyMap !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenKeyMap" }));
  if ("screenKeepCtrl" in prefs && prefs.screenKeepCtrl !== "off") throw CoreError.invalid(t("core-misc.params.invalid", { error: "screenKeepCtrl" }));
  if (isObject(prefs.previewSizes) && Object.values(prefs.previewSizes).some((v) => typeof v !== "string" || !/^[0-9]{1,4}(x[0-9]{1,4})?$/.test(v))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "previewSizes" }));
  if (isObject(prefs.sidebars) && Object.values(prefs.sidebars).some((v) => typeof v !== "string" || !/^([0-9]{1,4}|[0-9]{1,4},closed|closed)$/.test(v))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "sidebars" }));
  if (isObject(prefs.trouble) && (Object.keys(prefs.trouble).some((k) => !/\n(seen|gone)$/.test(k)) || Object.values(prefs.trouble).some((v) => v !== null && (typeof v !== "string" || v.length > 2000)))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "trouble" }));
  if (isObject(prefs.jobsSeen) && Object.values(prefs.jobsSeen).some((v) => !Array.isArray(v) || v.some((k) => typeof k !== "string" || k.length > 300))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "jobsSeen" }));
  if (isObject(prefs.failsGone) && Object.values(prefs.failsGone).some((v) => !Array.isArray(v) || v.some((k) => typeof k !== "string" || k.length > 400))) throw CoreError.invalid(t("core-misc.params.invalid", { error: "failsGone" }));
  if ("badgeKinds" in prefs && prefs.badgeKinds !== null && !isObject(prefs.badgeKinds)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "badgeKinds" }));
  if ("fillOff" in prefs && typeof prefs.fillOff !== "boolean") throw CoreError.invalid(t("core-misc.params.invalid", { error: "fillOff" }));
  if ("fillMax" in prefs && (typeof prefs.fillMax !== "number" || !Number.isSafeInteger(prefs.fillMax) || prefs.fillMax < 0)) throw CoreError.invalid(t("core-misc.params.invalid", { error: "fillMax" }));
  if ("language" in prefs && !isLang(prefs.language)) throw CoreError.invalid(t("core-misc.params.language"));
  withLang(prefs);
  // The view's reader and typography are whole; the stored choices may omit fields that still follow the default.
  const shaped = conform("PrefsView", { ...prefs, ...(isObject(prefs.reader) ? { reader: readerOf(prefs.reader) } : {}), typography: typographyOf(prefs.typography, prefs.fonts) });
  if ("error" in shaped) throw CoreError.invalid(t("core-misc.params.invalid", { error: shaped.error }));
  data.set(PREFS, prefs);
}

/// A chat opened (`client.focus`): kept as the one last open in its workspace (`openChat`).
export function chatOpened(data: Data, station: string, key: string): void {
  const workspace = ofAddress(station);
  const chat = { station, key };
  const prefs = kept(data);
  if (isObject(prefs.openChat) && equal(prefs.openChat[workspace], chat)) return;
  if (!isObject(prefs.openChat)) prefs.openChat = {};
  (prefs.openChat as Map_)[workspace] = chat;
  data.set(PREFS, prefs);
}

/// A new chat shown in `workspace` (`client.focus {newChat}`): it is what the workspace goes back to, so no chat is kept
/// as the one last open there (`openChat`, nor the path an older core kept: `lastChat`).
export function newChatOpened(data: Data, workspace: string): void {
  const prefs = kept(data);
  const open = isObject(prefs.openChat) && workspace in prefs.openChat;
  const path = isObject(prefs.lastChat) && workspace in prefs.lastChat;
  if (!open && !path) return;
  if (open) delete (prefs.openChat as Map_)[workspace];
  if (path) delete (prefs.lastChat as Map_)[workspace];
  data.set(PREFS, prefs);
}

/// One version dismissed on this device, by workspace/station.
export function dismissStationUpdate(data: Data, station: string, version: string): void {
  const prefs = kept(data);
  if (!isObject(prefs.stationUpdatesDismissed)) prefs.stationUpdatesDismissed = {};
  (prefs.stationUpdatesDismissed as Map_)[station] = version;
  data.set(PREFS, prefs);
}

/// A workspace made: the invite code kept is done with.
export function inviteUsed(data: Data): void {
  if ("invite" in kept(data)) {
    try {
      set(data, { invite: null }, false, 0);
    } catch {}
  }
}

/// What the device is, from what its host says (`client.device`: app, build, userAgent, model, locale, `machine`, the
/// name its owner knows it by (a computer's name, a phone's as its settings say), and `client`, the name of an app other
/// than still.fail's own that runs this core).
export function device(data: Data, facts: unknown): void {
  const said = (k: string) => {
    const v = isObject(facts) ? facts[k] : undefined;
    return typeof v === "string" ? v.trim() : "";
  };
  const app = said("app");
  if (!["web", "desktop", "android", "ios"].includes(app)) throw CoreError.invalid(t("core-misc.params.app"));
  const build = said("build");
  setOwnBuild(build);
  const builtAt = isObject(facts) ? facts.builtAt : undefined;
  if (typeof builtAt === "number" && Number.isFinite(builtAt) && builtAt > 0) setOwnBuiltAt(builtAt);
  const agent = said("userAgent");
  const model = said("model");
  const machine = said("machine").slice(0, 60);
  const has = (words: string[]) => words.some((w) => agent.toLowerCase().includes(w.toLowerCase()));
  const phone = app === "android" || app === "ios" || (app === "web" && has(["Android", "iPhone", "iPad"]));
  const os = has(["iPhone", "iPad"]) ? "iOS" : agent.includes("Mac OS X") ? "macOS" : agent.includes("Windows") ? "Windows" : agent.includes("Android") ? "Android" : agent.includes("Linux") ? "Linux" : "";
  const browser = agent.includes("Edg/") ? "Edge" : agent.includes("Chrome/") ? "Chrome" : agent.includes("Firefox/") ? "Firefox" : agent.includes("Safari/") ? "Safari" : "";
  const withMore = (s: string) => (s === "" ? "" : ` · ${s}`);
  const b = build === "" ? "" : ` ${build}`;
  const from = app === "web" ? `web${b} (${phone ? "phone" : "pc"})` : `${app}${b}`;
  const prefs = kept(data);
  // `mac`: keys are said as on a Mac (⌘, ⌥), as an Apple device's keyboard has them (keymap.ts)
  const told: Map_ = { app, phone, handoff: app === "web" && !phone, sentFrom: from, mac: app === "ios" || has(["Mac OS X", "iPhone", "iPad"]) };
  const locale = said("locale");
  if (locale !== "") told.locale = locale;
  prefs.device = told;
  const lang = withLang(prefs);
  // `client` also identifies an app of its own for its update channel. The legacy per-commit app identity is still
  // sent by installed builds, but its device is named for the product.
  const client = said("client").slice(0, 40);
  if (client !== "") told.client = client;
  brand.setOwnApp(client === "");
  const name = client !== "" ? brand.clientName(client) : brand.name();
  // which machine it is where it says (the person's several Macs, their phone as they named it), else what kind
  let deviceName: string;
  if (app === "android") deviceName = tr(lang, "core-misc.device.android", { brand: name, more: withMore(machine || model) });
  else if (app === "ios") deviceName = tr(lang, "core-misc.device.ios", { brand: name, more: withMore(machine || model) });
  else if (app === "desktop") deviceName = tr(lang, "core-misc.device.desktop", { brand: name, more: withMore(machine || os) });
  else deviceName = tr(lang, "core-misc.device.web", { brand: name, browser: browser === "" ? tr(lang, "core-misc.device.browser") : browser, more: withMore(os) });
  told.name = deviceName;
  data.set(PREFS, prefs);
}

/// The apps a device names itself as (`device`, core-misc.device.*).
const APPS = ["desktop", "android", "ios", "web"] as const;

/// An app's words in a device's name, after its brand, in `lang`: " 桌面版" ("{brand} 桌面版 · {machine}"), " Web".
function appWords(lang: Lang, app: (typeof APPS)[number]): string {
  return tr(lang, `core-misc.device.${app}`, { brand: "", browser: "\u0000", more: "" }).split(" · ")[0] ?? "";
}

/// Finds the brand prefix and app token in a device label made by `device`, or null when the label names no known app.
function deviceLabelMatch(label: string): { at: number; words: string; app: (typeof APPS)[number]; rawBrand: string } | null {
  // (its brand is what comes before the first of the apps' words in it: a web page's machine may end in Android)
  let found: { at: number; words: string; app: (typeof APPS)[number] } | null = null;
  for (const lang of LANGS) {
    for (const app of APPS) {
      const words = appWords(lang, app);
      const before = label.indexOf(`${words} · `);
      const at = before >= 0 ? before : label.endsWith(words) ? label.length - words.length : -1;
      if (at > 0 && (found === null || at < found.at)) found = { at, words, app };
    }
  }
  if (found === null) return null;
  const rawBrand = label.slice(0, found.at);
  if (rawBrand.includes(" · ")) return null;
  return { ...found, rawBrand };
}

/// Which product a device's label belongs to (`monoid` or `still.fail`), or null when the label names no known brand.
/// Keeps legacy `"still.fail mbui"` classified as `"still.fail"` regardless of the current app's product.
export function deviceBrand(label: string): "monoid" | "still.fail" | null {
  const m = deviceLabelMatch(label);
  if (m === null) return null;
  if (m.rawBrand === "monoid" || m.rawBrand === "monoid.zone") return "monoid";
  if (m.rawBrand === "still.fail" || m.rawBrand === "youdid.wtf" || m.rawBrand === "still.fail mbui") return "still.fail";
  return null;
}

/// A device's name as `device` makes it, taken apart: which app it is (`group`, the same whichever language it was
/// named in; `app`, its brand's in this language: still.fail 桌面版) and the machine it is on (左子健的 MacBook Air,
/// Chrome · macOS; empty where it said none). A name `device` did not make (one given when it was approved, an older
/// client's) is all machine, its app not known.
export function deviceParts(label: string): { group: string | null; app: string | null; machine: string } {
  const found = deviceLabelMatch(label);
  if (found === null) return { group: null, app: null, machine: label };
  const appBrand = brand.clientName(found.rawBrand);
  return { group: `${found.app} ${appBrand}`, app: appBrand + appWords(current(), found.app), machine: label.slice(found.at + found.words.length + 3) };
}

/// The language things are said in (`lang`): as chosen, else as the device is; the core says its words in it.
function withLang(prefs: Map_): Lang {
  const chosen = typeof prefs.language === "string" ? prefs.language : undefined;
  const dev = isObject(prefs.device) && typeof prefs.device.locale === "string" ? prefs.device.locale : undefined;
  const lang = fromLocale(chosen ?? dev ?? "");
  prefs.lang = lang;
  if (follows()) setCurrent(lang);
  return lang;
}

/// Whether this device looks stations up in the Mainline DHT (`dht`: `off`, or none for on): off where a company's
/// filter marks the DHT as risky, the LAN's mDNS kept either way (mesh-wire.ts `meshEnv`).
export function dhtOn(data: Data): boolean {
  return kept(data).dht !== "off";
}

/// The DSCP (1 to 63) this device marks its iroh packets with (`meshDscp`), or null when off.
export function meshDscpOf(data: Data): number | null {
  const v = kept(data).meshDscp;
  return typeof v === "string" && /^([1-9]|[1-5][0-9]|6[0-3])$/.test(v) ? Number(v) : null;
}

/// Whether this device keeps workspaces other than the one in view linked (`otherWorkspaces`: `off`, or none for on):
/// off where a workspace too big to follow from afar costs battery and traffic each time the app comes back.
export function otherWorkspacesOn(data: Data): boolean {
  return kept(data).otherWorkspaces !== "off";
}

/// The workspace the apps last had open (`workspace`), if they said.
export function lastWorkspace(data: Data): string | null {
  const w = kept(data).workspace;
  return typeof w === "string" && w !== "" ? w : null;
}

/// The core says its words in the language kept (at start).
export function followLang(data: Data): void {
  const lang = kept(data).lang;
  if (typeof lang === "string" && follows()) setCurrent(fromLocale(lang));
}

/// The brand as the device last said what app it is (at start, till it says so again): still.fail's, or one of its own.
export function followApp(data: Data): void {
  brand.setOwnApp(deviceSaid(data, "client") === null);
}

function deviceSaid(data: Data, field: string): string | null {
  const d = kept(data).device;
  const v = isObject(d) ? d[field] : undefined;
  return typeof v === "string" && v !== "" ? v : null;
}

/// The app a message is sent from ("web 0.1.1150 (phone)"); none until told.
export function sentFrom(data: Data): string | null {
  return deviceSaid(data, "sentFrom");
}

/// Which kind of app this is (`desktop`, `ios`, `android`, `web`); none until told.
export function deviceApp(data: Data): string | null {
  return deviceSaid(data, "app");
}

/// Whether this device is a phone or mobile app (iOS, Android, or mobile web).
export function devicePhone(data: Data): boolean {
  const d = kept(data).device;
  return isObject(d) && d.phone === true;
}

/// The name the device signs in as.
export function deviceName(data: Data): string | null {
  return deviceSaid(data, "name");
}
