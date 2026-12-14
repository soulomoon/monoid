// References to other chats in what is written, and finding chats by a few words: the `chatSearch` view
// (the composer's `@` menu and ⌘K's switcher). In the composer a reference is a short mark, `@[its title]`; sent, a
// link, `[its title](its page)`. The link of each title picked (`chat.ref`) is kept on the device, the latest 200 of
// each workspace, and a mark is made its link as it is sent in a chat of the same workspace.
//
// The menu lists the chats the viewer opened on this device most recently first, the latest first (kept here too, the
// latest 50 of each workspace), then the rest by when they were last active, pinned or not: the owner found the order
// before, the pinned chats always first and the rest by whichever an agent last touched, useless (the user,
// 2026-11-10: 「现在引用对话…到底是什么排序」).
import type { Data } from "./data.ts";
import { t } from "./i18n.ts";
import { encode } from "./ops.ts";
import { REF_MARK, chatLinkId } from "./refLinks.ts";
import { ofAddress } from "./workspace.ts";
import { arr as arrU, get as getU } from "./util.ts";
import { work } from "./work.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

const TABLE = "chat_ref";
const KEY = "links";
export const KEPT = 200;
const OPENED = "opened";
/// At most this many chats opened are kept, each workspace's.
export const OPENED_KEPT = 50;
const TITLE = 24;
const MARK_MAX = 120;

/// A chat's title, as a reference shows it: its start, on one line.
export function title(full: string): string {
  const plain = full.replace(/[[\]\n`\\]/g, " ");
  const words = plain.split(/\s+/).filter((w) => w !== "").join(" ");
  const chars = Array.from(words);
  const shown = chars.length > TITLE ? `${chars.slice(0, TITLE).join("").trimEnd()}…` : words;
  return shown === "" ? t("core-logic.refs.untitled") : shown;
}

/// A chat's page: under `base` (still.fail cloud), its station's pages, then the chat.
export function link(base: string, station: string, id: string): string {
  const at = station.indexOf("/");
  const under = at >= 0 ? `/w/${station.slice(0, at)}/s/${station.slice(at + 1)}` : "";
  return `${base.replace(/\/+$/, "")}${under}/chats/${encode(id).replace(/\)/g, "%29")}`;
}

function workspaceOf(l: string, origin?: string): string | null {
  const cid = chatLinkId(l, origin);
  if (cid !== null) return cid.workspace;
  const parts = l.split("/");
  for (let i = 0; i + 2 < parts.length; i++) if (parts[i] === "w" && parts[i + 2] === "s") return parts[i + 1];
  return null;
}

function record(data: Data, key: string): [string, string][] {
  return arr(data.record(TABLE, key)).flatMap((pair) => (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "string" ? [[pair[0], pair[1]] as [string, string]] : []));
}

function links(data: Data, workspace: string, origin?: string): [string, string][] {
  return [...record(data, KEY).filter(([, l]) => workspaceOf(l, origin) === workspace), ...record(data, `${KEY}:${workspace}`)];
}

/// Keeps these links (title, link), each with its workspace's (or, `into`, with that workspace's: a chat of another
/// workspace referred to from one of its chats), the latest, the oldest going past 200.
export function keep(data: Data, added: Iterable<[string, string]>, into?: string | null, origin?: string): void {
  const by = new Map<string, [string, string][]>();
  for (const [ti, l] of added) {
    const workspace = into ?? workspaceOf(l, origin);
    if (workspace === null || ti === "") continue;
    let all = by.get(workspace);
    if (!all) {
      all = record(data, `${KEY}:${workspace}`);
      by.set(workspace, all);
    }
    const kept = all.filter(([x]) => x !== ti);
    kept.push([ti, l]);
    by.set(workspace, kept);
  }
  for (const [workspace, all] of [...by].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    data.put(TABLE, `${KEY}:${workspace}`, all.slice(Math.max(all.length - KEPT, 0)));
  }
}

/// The mark for a chat picked, its link kept until the mark is sent: with the chat's workspace, and with `into` (the
/// workspace written in) when that is another.
export function mark(data: Data, base: string, station: string, id: string, fullTitle: string, into?: string | null): string {
  const ti = title(fullTitle);
  const l = link(base, station, id);
  keep(data, [[ti, l]], undefined, base);
  if (into != null && into !== workspaceOf(l, base)) keep(data, [[ti, l]], into, base);
  return `@[${ti}]`;
}

function linksIndex(all: [string, string][]): (name: string) => string | undefined {
  let byTitle: Map<string, string> | null = null;
  let seen = 0;
  return (name: string): string | undefined => {
    if (byTitle) return byTitle.get(name);
    if (seen++ === 0) {
      for (let i = all.length - 1; i >= 0; i--) {
        if (all[i]![0] === name) return all[i]![1];
      }
      return undefined;
    }
    byTitle = new Map(all);
    return byTitle.get(name);
  };
}

/// The chats a text written on `station` refers to by its marks, as links (each once, in order).
export function marked(data: Data, station: string, text: string, origin?: string): string[] {
  const find = linksIndex(links(data, ofAddress(station), origin));
  const out: string[] = [];
  for (const m of text.matchAll(REF_MARK)) {
    const hit = find(m[1]!);
    if (hit !== undefined && !out.includes(hit)) out.push(hit);
  }
  return out;
}

/// The station (`<workspace>/<station>`) and chat a chat's page link names, or null.
export function linkedChat(l: string): { station: string; id: string } | null {
  const m = /\/w\/([^/?#\s]+)\/s\/([^/?#\s]+)\/chats\/([^/?#\s]+)/.exec(l);
  if (!m) return null;
  try {
    return { station: `${m[1]}/${m[2]}`, id: decodeURIComponent(m[3]!) };
  } catch {
    return null;
  }
}

/// What is written in a chat on `station`, its marks made links to chats of its workspace.
export function expand(data: Data, station: string, text: string, origin?: string): string {
  if (!text.includes("@[")) return text;
  const find = linksIndex(links(data, ofAddress(station), origin));
  let out = "";
  let rest = text;
  for (;;) {
    const at = rest.indexOf("@[");
    if (at < 0) break;
    out += rest.slice(0, at);
    const after = rest.slice(at + 2);
    const m = after.search(/[\]\n]/);
    const found = m >= 0 && after[m] === "]" ? after.slice(0, m) : null;
    if (found !== null && found !== "" && Array.from(found).length <= MARK_MAX) {
      const hit = find(found);
      out += hit !== undefined ? `[${found}](${hit})` : `@[${found}]`;
      rest = after.slice(found.length + 1);
    } else {
      out += "@[";
      rest = after;
    }
  }
  return out + rest;
}

/// The chats opened on this device in `workspace` (`[station, key]`), the latest first.
export function openedIn(data: Data, workspace: string): [string, string][] {
  return [...record(data, `${OPENED}:${workspace}`)].reverse();
}

/// A chat opened (`client.focus`): kept as the latest opened in its workspace, each once, the oldest going past 50.
/// Nothing is written when it already is the latest, as the app tells its focus often.
export function opened(data: Data, station: string, key: string): void {
  const at = `${OPENED}:${ofAddress(station)}`;
  const all = record(data, at);
  const last = all[all.length - 1];
  if (last && last[0] === station && last[1] === key) return;
  const kept = all.filter(([s, k]) => !(s === station && k === key));
  kept.push([station, key]);
  data.put(TABLE, at, kept.slice(Math.max(kept.length - OPENED_KEPT, 0)));
}

type RankedRow = { row: J; index: number; rank: number; active: number };

function openedPlaces(opened: readonly (readonly [string, string])[]): Map<string, number> {
  // Each opened's place, looked up once: a row by its id and by its key, the lower place.
  const places = new Map<string, number>();
  opened.forEach(([s, k], at) => {
    const name = `${s}\u0001${k}`;
    if (!places.has(name)) places.set(name, at);
  });
  return places;
}

function rankOf(i: J, places: Map<string, number>, fallback: number): number {
  const s = get(i, "station");
  let best = fallback;
  const check = (k: unknown) => {
    if (typeof k !== "string") return;
    const at = places.get(`${s}\u0001${k}`);
    if (at !== undefined && at < best) best = at;
  };
  check(get(i, "id"));
  check(get(i, "session"));
  for (const a of arr(get(i, "agents"))) check(get(a, "key"));
  return best;
}

function activeOf(i: J): number {
  return typeof get(i, "lastActiveAt") === "number" ? (get(i, "lastActiveAt") as number) : 0;
}

function compareRanked(aRank: number, aActive: number, aIndex: number, b: RankedRow): number {
  return aRank - b.rank || b.active - aActive || aIndex - b.index;
}

function keepTopRanked(bucket: RankedRow[], row: J, rank: number, active: number, index: number, limit: number): void {
  if (limit <= 0) return;
  const n = bucket.length;
  if (n >= limit && compareRanked(rank, active, index, bucket[n - 1]!) >= 0) return;
  let pos = n;
  while (pos > 0 && compareRanked(rank, active, index, bucket[pos - 1]!) < 0) pos--;
  const entry: RankedRow = { row, index, rank, active };
  if (n < limit) bucket.push(entry);
  for (let i = bucket.length - 1; i > pos; i--) bucket[i] = bucket[i - 1]!;
  bucket[pos] = entry;
}

/// What `query` finds among a `chats` view's rows, on every station of theirs: written on `station`, those of the others
/// say so (`otherStation`), as an agent reads a chat of any. Those whose title has it first, then those it finds only
/// in what else they say; each in the order the menu has them: those `opened` (`[station, key]`, the latest first),
/// then the rest by when they were last active, the latest first, pinned chats as any other.
export function search(chats: J, query: string, station: string | null | undefined, exclude: string | null | undefined, limit: number | null | undefined, opened: readonly (readonly [string, string])[] = []): J {
  const words = terms(query);
  const rows = arr(get(chats, "days")).flatMap((d) => arr(get(d, "items")));
  const places = openedPlaces(opened);
  const rank = (i: J): number => rankOf(i, places, opened.length);
  const matchesExclude = (i: J): boolean => {
    if (exclude == null) return false;
    if (get(i, "id") === exclude || get(i, "session") === exclude) return true;
    return arr(get(i, "agents")).some((a) => get(a, "key") === exclude);
  };
  // (only what it finds is ranked, cut to `limit` and copied: a letter typed in the `@` menu walked every chat of the
  // workspace's and its others' whole, each copied, 2026-11-17)
  const titledOf = (i: J) => words.length === 0 || hasAll(get(i, "title"), words);
  const restOf = (i: J) => {
    if (words.length === 0) return false;
    const parts: string[] = [];
    const add = (v: unknown) => {
      if (typeof v === "string" && v !== "") parts.push(v);
    };
    add(get(i, "title"));
    for (const a of arr(get(i, "agents"))) add(get(a, "agentText"));
    add(get(i, "stationName"));
    add(get(i, "originText"));
    add(get(get(i, "last"), "preview"));
    // (its project and tags: a project's or a tag's name finds the chats it has)
    add(get(i, "project"));
    for (const tag of arr(get(i, "tags"))) add(tag);
    if (parts.length === 0) return false;
    const combined = parts.join("\n").toLowerCase();
    return words.every((w) => combined.includes(w));
  };
  const titled: RankedRow[] = [];
  const rest: RankedRow[] = [];
  rows.forEach((row, index) => {
    if (get(row, "pending") === true || matchesExclude(row)) return;
    const into = titledOf(row) ? titled : restOf(row) ? rest : null;
    into?.push({ row, index, rank: rank(row), active: activeOf(row) });
  });
  const order = (a: RankedRow, b: RankedRow) => a.rank - b.rank || b.active - a.active || a.index - b.index;
  titled.sort(order);
  rest.sort(order);
  const found = [...titled, ...rest].slice(0, limit ?? Infinity);
  return { items: found.map(({ row: i }) => (station != null && get(i, "station") !== station ? { ...i, otherStation: true } : i)) };
}

/// At most this many chats of the viewer's other workspaces the `@` menu offers at once.
export const OUTSIDE_SHOWN = 3;

/// Bounded title-only search of one other workspace's `chats` for `scope`, keeping at most `sharedLimit` rows already
/// shared with `scope` and `restLimit` unshared rows (in `search`'s order: `opened` latest first, then `lastActiveAt`
/// descending, then list order). Skips `pending` rows and never ranks, sorts, or copies rows whose title does not hold
/// every word of `query` (mirrors Pion `listed_search_outside_bounded`).
export function searchOutside(
  chats: J,
  query: string,
  scope: string,
  opened: readonly (readonly [string, string])[] | (() => readonly (readonly [string, string])[]) = [],
  sharedLimit = OUTSIDE_SHOWN,
  restLimit = OUTSIDE_SHOWN,
): { shared: J[]; rest: J[] } {
  const words = terms(query);
  if (words.length === 0 || (sharedLimit <= 0 && restLimit <= 0)) return { shared: [], rest: [] };
  let openedRows: readonly (readonly [string, string])[] | null = null;
  let places: Map<string, number> | null = null;
  const rank = (i: J): number => {
    if (openedRows === null) {
      openedRows = typeof opened === "function" ? opened() : opened;
      if (openedRows.length > 0) places = openedPlaces(openedRows);
    }
    if (places === null) return 0;
    return rankOf(i, places, openedRows.length);
  };
  const shared: RankedRow[] = [];
  const rest: RankedRow[] = [];
  let index = 0;
  for (const d of arr(get(chats, "days"))) {
    for (const row of arr(get(d, "items"))) {
      const at = index++;
      if (get(row, "pending") === true || !hasAll(get(row, "title"), words)) continue;
      const isShared = arr(get(get(row, "xshare"), "to")).includes(scope);
      if (isShared) {
        if (sharedLimit <= 0) continue;
        work.outsideRanked++;
        keepTopRanked(shared, row, rank(row), activeOf(row), at, sharedLimit);
      } else {
        if (restLimit <= 0) continue;
        work.outsideRanked++;
        keepTopRanked(rest, row, rank(row), activeOf(row), at, restLimit);
      }
    }
  }
  return { shared: shared.map((e) => e.row), rest: rest.map((e) => e.row) };
}

/// The `@` menu with the viewer's other workspaces' chats (`outside`, each saying whose), as they are offered without
/// crowding this workspace's: none until something is typed; then only those whose title has it, after this workspace's
/// whose title has it and before the rest of this workspace's, those already shared with it (`scope`) first, at most
/// OUTSIDE_SHOWN.
export function withOutside(local: J[], outside: J[], query: string, scope: string, limit: number | null | undefined): J[] {
  const words = terms(query);
  if (words.length === 0) return local;
  const titled = (i: J) => hasAll(get(i, "title"), words);
  const shared = (i: J) => arr(get(get(i, "xshare"), "to")).includes(scope);
  const theirs = outside.filter(titled);
  const offered = [...theirs.filter(shared), ...theirs.filter((i) => !shared(i))].slice(0, OUTSIDE_SHOWN);
  return [...local.filter(titled), ...offered, ...local.filter((i) => !titled(i))].slice(0, limit ?? Infinity);
}

function hasAll(v: unknown, words: readonly string[]): boolean {
  if (typeof v !== "string") return false;
  const low = v.toLowerCase();
  return words.every((w) => low.includes(w));
}

/// The words a search looks for: what is typed, split at spaces, each to be found (case aside).
export function terms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter((w) => w !== ""))];
}

/// How much of a line goes before the first word found, at most, when the line is cut to show it: little, so a phone's
/// narrow row still shows the words.
const LEAD = 8;
/// How much of a line a found message gives (the page fits it to its width).
const LINE_MAX = 240;

/// The line of a message's text that has what was looked for, as a found message shows it: Markdown's marks out, on one
/// line, its start cut (`…`) when the word found lies far into it (more than `lead` before it), at most `max` long after
/// that; and where the words are in it, as UTF-16 ranges.
export function excerpt(text: string, words: string[], lead = LEAD, max = LINE_MAX): { text: string; marks: { from: number; to: number }[] } {
  const plain = text
    .replace(/^ {0,3}(```|~~~).*$/gm, "")
    .replace(/!?\[([^\]\n]*)\]\([^)\s]*\)/g, "$1")
    .replace(/<((?:https?|mailto):[^>\s]+)>/g, "$1")
    .replace(/(\*\*|__|~~|`)/g, "")
    .replace(/^ {0,3}(#{1,6} |> ?|[-*+] |\d+[.)] )/gm, "");
  const lines = plain.split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter((l) => l !== "");
  const has = (line: string, w: string) => line.toLowerCase().includes(w);
  const line = lines.find((l) => words.every((w) => has(l, w))) ?? lines.find((l) => words.some((w) => has(l, w))) ?? lines[0] ?? "";
  const lower = line.toLowerCase();
  const first = Math.min(...words.map((w) => lower.indexOf(w)).filter((i) => i >= 0), Infinity);
  let start = 0;
  if (first !== Infinity && first > lead) {
    start = first - lead;
    // At a word's start where there is one near.
    const space = line.indexOf(" ", start);
    if (space >= 0 && space < first) start = space + 1;
  }
  const shown = (start > 0 ? "…" : "") + line.slice(start, start + max);
  const low = shown.toLowerCase();
  const found: [number, number][] = [];
  if (low.length === shown.length) {
    for (const w of words) {
      for (let at = low.indexOf(w); at >= 0; at = low.indexOf(w, at + w.length)) found.push([at, at + w.length]);
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  const marks: { from: number; to: number }[] = [];
  for (const [from, to] of found) {
    const last = marks[marks.length - 1];
    if (last && from <= last.to) last.to = Math.max(last.to, to);
    else marks.push({ from, to });
  }
  return { text: shown, marks };
}

/// The chat a draft's key names, as the pages key them: `new:<workspace>` the workspace's new chat (kept by the
/// workspace, as its own `new`), else `<station>:<chat>`.
export function draftAt(key: string): [string, string] | null {
  if (key.startsWith("new:")) {
    const workspace = key.slice(4);
    // Each queued board task has its own new-chat composer, kept in its workspace's database.
    const board = workspace.indexOf(":board:");
    if (board > 0 && board + 7 < workspace.length) return [workspace.slice(0, board), workspace.slice(board + 1)];
    return workspace !== "" ? [workspace, "new"] : null;
  }
  const at = key.indexOf(":");
  if (at < 0) return null;
  const station = key.slice(0, at);
  const chat = key.slice(at + 1);
  return station !== "" && chat !== "" ? [station, chat] : null;
}
