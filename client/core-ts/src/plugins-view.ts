// What the `plugins` and `plugin` topics show of a station's answer to `GET /plugins` (pion/station-host host_plugins
// `read_here`): a page of rows, and one plugin whole, each held to what a topic may send (32 KB a value) whatever the
// registry holds, 1:1 with the Pion core's `plugins_view.pion`. Neither ever carries the registry's or a manifest's
// text: a row says only what it shows, made of the plugin's entry, its manifest's name and summary (taken where they
// fit, else left empty: never cut), its grants (each parameter cut to fit, a budget for them all) and what the station
// says of it here (its state, why, its quarantine). Lengths are counted in UTF-8 bytes, each character as it would be
// escaped at most (`cost`), so both cores cut at the same place.
import { MAX_PLUGINS, type PluginRegistry, parseRegistry } from "./plugin-registry.ts";
import { utf8 } from "./util.ts";

/// Rows a page holds at most.
export const PAGE_SIZE = 64;
/// Grants a plugin's page lists at most, the parameters a grant lists at most, the bytes a parameter keeps at most, and
/// the bytes all the listed parameters keep at most.
export const MOST_PERMISSIONS = 32;
const MOST_PARAMS = 16;
const PARAM_BYTES = 128;
const PARAMS_BUDGET = 8192;
/// The bytes a name, a summary, a key and the station's words of why keep at most.
const NAME_BYTES = 64;
const SUMMARY_BYTES = 280;
const KEY_BYTES = 64;
const WHY_BYTES = 1024;
/// The sidebar applets a row names, at most (the rail shows each; a page of 64 rows stays in its 32 KB).
export const ROW_VIEWS = 2;
/// A view's id (`plugin_proto` manifest.pion `is_ident`).
const VIEW_ID = /^[a-z][a-z0-9_]{0,63}$/;
const REASON_BYTES = 512;

const STATES = ["ready", "disabled", "quarantined", "needs_reapproval", "invalid"];
/// What a speech-to-text provider may say of its audio (`plugin_proto` manifest.pion `STT_MODES`, `STT_FORMATS`,
/// `MAX_STT_DURATION_SEC`, `DEFAULT_STT_DURATION_SEC`).
const STT_MODES = ["stream", "batch"];
const STT_FORMATS = ["pcm_s16le", "wav", "ogg/opus", "webm/opus", "mp4", "m4a", "mp3", "flac"];
const STT_MOST_SEC = 3600;
const STT_DEFAULT_SEC = 300;

/// What a station said of its plugins, as the topics read it.
export type PluginsRead = {
  readonly registry: PluginRegistry;
  readonly headOk: boolean;
  /// Each plugin's state here and why, by id.
  readonly states: ReadonlyMap<string, { readonly state: string; readonly why: string }>;
  /// Each plugin quarantined here, by id.
  readonly quarantines: ReadonlyMap<string, { readonly reason: string; readonly trapCount: number; readonly atMs: number }>;
};

/// What this device may do with them: the workspace in safe mode, and whether it may change them or sign for an owner.
export type PluginsViewer = { readonly locked: boolean; readonly canWrite: boolean; readonly canSign: boolean };

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const nat = (v: unknown): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/// A station's answer to `GET /plugins` of workspace `ws`, read; null where it is not one (another workspace's, or a
/// registry that is not its one text).
export function readOf(answer: unknown, ws: string): PluginsRead | null {
  const a = obj(answer);
  if (a === null || typeof a.registry !== "string") return null;
  const registry = parseRegistry(a.registry);
  if (registry === null || registry.workspace !== ws) return null;
  // (what is kept of the rest is bounded whatever the station said: the first MAX_PLUGINS of each list, of plugins
  // the registry has alone, their words cut as they are shown)
  const installed = new Set(registry.entries.map((e) => e.id));
  const states = new Map<string, { state: string; why: string }>();
  for (const p of Array.isArray(a.plugins) ? a.plugins.slice(0, MAX_PLUGINS) : []) {
    const o = obj(p);
    if (o === null || typeof o.id !== "string" || !installed.has(o.id)) continue;
    states.set(o.id, { state: STATES.includes(str(o.state)) ? str(o.state) : "invalid", why: cut(str(o.why), WHY_BYTES) });
  }
  const quarantines = new Map<string, { reason: string; trapCount: number; atMs: number }>();
  const local = obj(a.local);
  for (const p of local !== null && Array.isArray(local.plugins) ? local.plugins.slice(0, MAX_PLUGINS) : []) {
    const o = obj(p);
    const q = obj(o?.quarantined);
    if (o === null || typeof o.id !== "string" || q === null || !installed.has(o.id)) continue;
    quarantines.set(o.id, { reason: cut(str(q.reason), REASON_BYTES), trapCount: nat(q.trap_count), atMs: nat(q.at_ms) });
  }
  return { registry, headOk: a.headOk === true, states, quarantines };
}

// ---- lengths ----

/// What a character costs: its UTF-8 bytes, a quote or backslash 2, a control 6 (as JSON escapes them at most).
const cost = (c: number): number => (c < 32 || c === 127 ? 6 : c === 34 || c === 92 ? 2 : c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4);

/// What `s` costs whole (`cost` of each character).
export function costOf(s: string): number {
  let used = 0;
  for (const ch of s) used += cost(ch.codePointAt(0)!);
  return used;
}

/// `s` as long as it costs at most `most`, cut before the first character that would cost more.
export function cut(s: string, most: number): string {
  let used = 0;
  let at = 0;
  for (const ch of s) {
    const c = cost(ch.codePointAt(0)!);
    if (used + c > most) return s.slice(0, at);
    used += c;
    at += ch.length;
  }
  return s;
}

/// `s` where it is printable text of at most `most` UTF-8 bytes, else empty.
function fits(s: unknown, most: number): string {
  if (typeof s !== "string") return "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 32 || c === 127) return "";
  }
  return utf8(s).length <= most ? s : "";
}

/// The titles of the sidebar applets `granted` (an entry's `granted_caps`) gives: `ui.view` of two words, the slot and
/// the title (`plugin_proto` grants.pion `grant_key`).
function appletsGranted(granted: string): Set<string> {
  const out = new Set<string>();
  let j: unknown;
  try {
    j = JSON.parse(granted);
  } catch {
    return out;
  }
  for (const g of Array.isArray(j) ? j : []) {
    const o = obj(g);
    const params = o?.params;
    if (o?.key !== "ui.view" || !Array.isArray(params) || params.length !== 2 || params[0] !== "sidebar_applet") continue;
    if (typeof params[1] === "string") out.add(params[1]);
  }
  return out;
}

/// What a manifest says of the plugin to show: its name and summary, where they fit, and the ids of the sidebar applets
/// it was granted (`contributes.views[]` of slot `sidebar_applet`, each an id as `plugin_proto`'s manifest has one, as
/// `plugin_proto` `effective_manifest` cuts them: by its title, none of two that share one), ROW_VIEWS at most.
function shownOf(manifest: string, granted: string): { name: string; summary: string; views: string[] } {
  let m: unknown;
  try {
    m = JSON.parse(manifest);
  } catch {
    return { name: "", summary: "", views: [] };
  }
  const o = obj(m);
  const views: string[] = [];
  const all = obj(o?.contributes)?.views;
  const applets = (Array.isArray(all) ? all : []).map(obj).filter((x) => x?.slot === "sidebar_applet");
  // (a view that names no title has the empty one)
  const titleOf = (x: Record<string, unknown> | null): unknown => (x?.title === undefined ? "" : x.title);
  const given = applets.length === 0 ? new Set<string>() : appletsGranted(granted);
  for (const x of applets) {
    if (views.length >= ROW_VIEWS) break;
    const title = titleOf(x);
    if (typeof title !== "string" || !given.has(title) || applets.filter((y) => titleOf(y) === title).length !== 1) continue;
    if (typeof x?.id === "string" && VIEW_ID.test(x.id)) views.push(x.id);
  }
  return { name: fits(o?.name, NAME_BYTES), summary: fits(o?.summary, SUMMARY_BYTES), views };
}

/// Whether `granted` (an entry's `granted_caps`) gives a provider of kind `kind` (`plugin_proto` `perm("provider", [kind])`).
function providerGranted(granted: string, kind: string): boolean {
  let j: unknown;
  try {
    j = JSON.parse(granted);
  } catch {
    return false;
  }
  return (Array.isArray(j) ? j : []).some((g) => {
    const o = obj(g);
    return o?.key === "provider" && Array.isArray(o.params) && o.params.length === 1 && o.params[0] === kind;
  });
}

export type PluginStt = { mode: string; formats: string[]; maxDurationSec: number };

/// What a speech-to-text provider the manifest names and `granted` gives says of its audio (`plugin_proto`
/// manifest.pion `parse_stt`, its defaults where it says none); null where it has none granted, or says what that
/// manifest reader would refuse.
export function sttOf(manifest: string, granted: string): PluginStt | null {
  let m: unknown;
  try {
    m = JSON.parse(manifest);
  } catch {
    return null;
  }
  const p = obj(obj(obj(m)?.contributes)?.provider);
  if (p === null || p.kind !== "stt" || !providerGranted(granted, "stt")) return null;
  const mode = p.mode === undefined ? "stream" : p.mode;
  if (typeof mode !== "string" || !STT_MODES.includes(mode)) return null;
  let formats: string[] = ["pcm_s16le"];
  if (p.formats !== undefined) {
    if (!Array.isArray(p.formats) || p.formats.length === 0 || p.formats.length > STT_FORMATS.length) return null;
    const seen = new Set<string>();
    for (const f of p.formats) {
      if (typeof f !== "string" || !STT_FORMATS.includes(f) || seen.has(f)) return null;
      seen.add(f);
    }
    formats = p.formats as string[];
  }
  const most = p.maxDurationSec === undefined ? STT_DEFAULT_SEC : p.maxDurationSec;
  if (typeof most !== "number" || !Number.isSafeInteger(most) || most < 1 || most > STT_MOST_SEC) return null;
  return { mode, formats, maxDurationSec: most };
}

/// The tier a grant needs (`plugin_proto` `permissions`): an unknown one the highest.
export function tierOfGrant(key: string, params: readonly string[]): string {
  switch (key) {
    case "ui.view":
      return params[0] === "message_card" ? "Tier0Ephemeral" : "Tier1PureWorkspace";
    case "sched.hooks":
    case "provider":
    case "kv":
    case "workspace.read":
      return "Tier1PureWorkspace";
    case "tool":
    case "hooks.events":
    case "sched.signal":
    case "net.http":
    case "net.ws":
    case "secret.inject":
    case "connect":
      return "Tier2Networked";
    default:
      return "Tier3Privileged";
  }
}

type Permission = { key: string; params: string[]; tier: string; truncated?: true };

/// What a plugin was granted, to show: `MOST_PERMISSIONS` grants, their parameters within the budget, and how many in all.
function permissionsOf(granted: string): { permissions: Permission[]; total: number } {
  let j: unknown;
  try {
    j = JSON.parse(granted);
  } catch {
    return { permissions: [], total: 0 };
  }
  if (!Array.isArray(j)) return { permissions: [], total: 0 };
  let left = PARAMS_BUDGET;
  const permissions: Permission[] = [];
  for (const g of j) {
    if (permissions.length >= MOST_PERMISSIONS) break;
    const o = obj(g);
    const key = str(o?.key);
    const all = Array.isArray(o?.params) ? (o!.params as unknown[]).map(str) : [];
    const params: string[] = [];
    let truncated = cut(key, KEY_BYTES) !== key;
    for (const p of all) {
      if (params.length >= MOST_PARAMS) {
        truncated = true;
        break;
      }
      const c = cut(p, PARAM_BYTES);
      let n = 0;
      for (const ch of c) n += cost(ch.codePointAt(0)!);
      if (n > left) {
        truncated = true;
        break;
      }
      if (c !== p) truncated = true;
      left -= n;
      params.push(c);
    }
    const row: Permission = { key: cut(key, KEY_BYTES), params, tier: tierOfGrant(key, all) };
    if (truncated) row.truncated = true;
    permissions.push(row);
  }
  return { permissions, total: j.length };
}

// ---- the topics ----

function rowOf(read: PluginsRead, e: PluginRegistry["entries"][number]) {
  const shown = shownOf(e.manifest_json, e.granted_caps);
  const row: Record<string, unknown> = {
    id: e.id,
    name: shown.name,
    version: e.version,
    tier: e.tier,
    enabled: e.enabled,
    state: read.states.get(e.id)?.state ?? (read.headOk ? "invalid" : "needs_reapproval"),
    views: shown.views,
  };
  const stt = sttOf(e.manifest_json, e.granted_caps);
  if (stt !== null) row.stt = stt;
  return row;
}

/// The last page there can be (`MAX_PLUGINS` / `PAGE_SIZE`): a page asked past it is said as it.
export const LAST_PAGE = MAX_PLUGINS / PAGE_SIZE;

/// The `plugins` topic's value (`PluginsView`): page `asked` of the station's plugins (`LAST_PAGE` at most), by id.
export function pluginsValue(station: string, read: PluginsRead, viewer: PluginsViewer, asked: number) {
  const entries = read.registry.entries;
  const page = Math.min(Math.max(0, Math.floor(asked)), LAST_PAGE);
  const from = page * PAGE_SIZE;
  return {
    station,
    epoch: read.registry.epoch,
    locked: viewer.locked,
    canWrite: viewer.canWrite,
    canSign: viewer.canSign,
    headOk: read.headOk,
    total: entries.length,
    page,
    pageSize: PAGE_SIZE,
    plugins: entries.slice(from, from + PAGE_SIZE).map((e) => rowOf(read, e)),
  };
}

/// The `plugin` topic's value (`PluginView`): plugin `id` whole as it is installed on the station; null where it is not.
export function pluginValue(station: string, read: PluginsRead, viewer: PluginsViewer, id: string) {
  const e = read.registry.entries.find((x) => x.id === id);
  if (e === undefined) return null;
  const { permissions, total } = permissionsOf(e.granted_caps);
  const q = read.quarantines.get(id);
  const out: Record<string, unknown> = {
    ...rowOf(read, e),
    station,
    epoch: read.registry.epoch,
    locked: viewer.locked,
    canWrite: viewer.canWrite,
    canSign: viewer.canSign,
    headOk: read.headOk,
    summary: shownOf(e.manifest_json, e.granted_caps).summary,
    why: cut(read.states.get(id)?.why ?? "", WHY_BYTES),
    wasmSha256: e.wasm_sha256,
    wasmSize: e.wasm_size,
    installedBy: e.installed_by,
    installedEpoch: e.installed_epoch,
    permissions,
    permissionsTotal: total,
  };
  if (q !== undefined) out.quarantine = { reason: cut(q.reason, REASON_BYTES), trapCount: q.trapCount, atMs: q.atMs };
  return out;
}
