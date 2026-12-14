// The archive (views/archive.rs): the archived chats of a scope's stations online in one list, newest first by the
// day they were archived; only those whose title or last line has `q` in it or in which their station finds it (every
// message), and only the newest `limit` of them (it can be very long: the page asks for more as it is scrolled to its end). One on its way out of the archive from here is gone from it at once (local.ts).
import * as format from "../format.ts";
import type { Host } from "../host.ts";
import { t } from "../i18n.ts";
import { waitNote } from "../looks.ts";
import type { Topic } from "../protocol.ts";
import * as refs from "../refs.ts";
import type { Value } from "../store.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import type { Local } from "./local.ts";
import type { Views } from "./views.ts";
import { CHAT_READS } from "../db/chat-reads.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

/// How many of each kind a station is asked to find in its archive.
const FOUND = 200;

/// What a station is asked for words looked for in its archive.
export const archiveSearch = (station: string, q: string): Topic => ({ topic: "stationSearch", station, q: q.trim(), kind: "chat,message", limit: FOUND, archived: true });

/// Whether `word` (already lowercased) can be safely pushed as a SQLite `instr(lower(replace(...)))` prefilter
/// against `title` and `last.text` (with U+0130 `İ` → `i` and U+212A `K` → `k` folded in SQL) without ever missing a
/// match due to Unicode case-folding.
function isLikeSafeWord(word: string): boolean {
  if (word.length === 0 || word.length > 256) return false;
  for (let i = 0; i < word.length; i++) {
    const code = word.charCodeAt(i);
    if (code < 0x20 || code === 0x22 || code === 0x5c) return false;
    if (code < 0x80) continue;
    // Caseless CJK/Kana/Hangul BMP ranges: invariant under case-folding.
    const caselessCjk =
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xff20) ||
      (code >= 0xff5b && code <= 0xffef);
    if (!caselessCjk) return false;
  }
  return true;
}

/// Up to 3 longest safe lowercased words for SQLite `instr(lower(replace(...)))` prefiltering.
function archiveLikePatterns(words: readonly string[]): [string, string, string] {
  const safe: string[] = [];
  for (const w of words) {
    if (isLikeSafeWord(w) && !safe.includes(w)) safe.push(w);
  }
  safe.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
  return [safe[0] ?? "", safe[1] ?? "", safe[2] ?? ""];
}

type Candidate = {
  place: [number, number, number];
  station: string;
  id: string;
  at: number;
  session: string;
  thread: J;
  title: string;
  lastLine: string;
  by: J;
  alone: boolean;
  /// Its agents opened chats of their own (its JSON's `opened`): deleting it asks first what becomes of them.
  opened: boolean;
  found: string | undefined;
};

/// What the page filters the archive by (its project and tag chips, as the list's: `project` "" the unclassified, a
/// project's name that project's alone; absent, any).
export type ArchiveOf = { project?: string; tag?: string };

/// Whether a chat's record is of `filter` (views.ts `matchesClassification`'s project and tag).
function isOf(record: J, filter: ArchiveOf): boolean {
  if (filter.project !== undefined) {
    const proj = get(record, "project");
    if ((typeof proj === "string" ? proj : "") !== filter.project) return false;
  }
  if (filter.tag !== undefined) {
    const tags = get(record, "tags");
    if (!Array.isArray(tags) || !tags.includes(filter.tag)) return false;
  }
  return true;
}

export function archive(views: Views, local: Local, scope: string, host: Host, q = "", limit = 0, filter: ArchiveOf = {}): Value {
  const ws = views.value({ topic: "workspace", workspace: scope });
  if (ws === undefined) return { ok: { days: [], errors: [], note: t("core-views.archive.reading_stations"), total: 0, more: false, wait: waitNote(null) } };
  if ("err" in ws) return ws;
  const stations = views.stations(scope) ?? [];
  const online = stations.filter((s) => s.online);
  // (a station not reached whose archive this device read before: what it keeps of it shown, said so, never an empty
  // page for a station that is only away)
  const kept = stations.filter((s) => !s.online && views.data.listed(s.address, "archived"));
  const named = online.length + kept.length > 1;
  const errors: J[] = [];
  let loading = false;
  const waiting: string[] = [];
  const failing: { station: string; name: string; message: string }[] = [];
  const needle = q.trim().toLowerCase();
  const filtered = filter.project !== undefined || filter.tag !== undefined;
  const words = needle.split(/\s+/).filter((w) => w !== "");
  const has = (text: string) => words.every((w) => text.toLowerCase().includes(w));
  // What each station found, by chat and by thread (`hits`), and the stations whose archive is read (`read`).
  const hitsOf = new Map<string, Map<unknown, string>>();
  const read: string[] = [];
  for (const s of online) {
    const place = named ? s.name : null;
    // What the station finds in its archive, by chat and by thread: what a message said, "" for a chat found by its name.
    const hits = new Map<unknown, string>();
    if (needle) {
      const answer = views.value(archiveSearch(s.address, q));
      if (answer === undefined) {
        loading = true;
        if (!waiting.includes(s.name)) waiting.push(s.name);
      } else if ("err" in answer) {
        if (answer.err.status !== 404) failing.push({ station: s.address, name: s.name, message: answer.err.message });
      } else {
        for (const group of arr(get(answer.ok, "groups"))) {
          for (const hit of arr(get(group, "hits"))) {
            // A station from before finds in every chat, not only the archived.
            if (get(hit, "archived") !== true) continue;
            const said = get(group, "kind") === "message" ? String(get(hit, "text") ?? "") : "";
            for (const key of [get(hit, "chat"), get(hit, "thread")]) if (key != null && !hits.get(key)) hits.set(key, said);
          }
        }
      }
    }
    // The archive's pages still coming: what is not found yet may be in them. One that stopped short: said so.
    // Read only `archiveReading` (when searching or filtered: what is not read yet may be what they find) and
    // `archiveFailed` via `archiveLink` so unrelated link updates never recompute `archive`.
    const alink = views.archiveLink(s.address, needle !== "" || filtered);
    if (alink.reading) {
      loading = true;
      if (!waiting.includes(s.name)) waiting.push(s.name);
    }
    if (alink.failed !== null) errors.push({ station: s.address, text: place !== null ? t("core-views.named_error", { name: place, error: alink.failed }) : alink.failed });
    const v = views.listKnown(s.address, "archived");
    if (v === undefined) {
      loading = true;
      waiting.push(s.name);
      continue;
    }
    if ("err" in v) {
      failing.push({ station: s.address, name: s.name, message: v.err.message });
      errors.push({ station: s.address, text: place !== null ? t("core-views.named_error", { name: place, error: v.err.message }) : v.err.message });
      continue;
    }
    hitsOf.set(s.address, hits);
    read.push(s.address);
  }
  for (const s of kept) {
    hitsOf.set(s.address, new Map());
    read.push(s.address);
  }
  // The archived chats of the stations read, newest first, of their columns (db/chat-reads.ts `archived` when unfiltered,
  // or per-station SQL LIKE-prefiltered `stationArchivedSearch` + PK/thread remote-hit lookups when searching so one
  // station's archive pagination never re-scans unchanged stations); those overlaid here read apart by their keys.
  const sorted: Candidate[] = [];
  const data = views.data;
  const threads: string[] = [];
  const sessions: string[] = [];
  for (const a of read) {
    const o = local.overlaid(a);
    for (const t0 of o.threads) threads.push(`${a}\u0001${t0}`);
    for (const k of o.sessions) sessions.push(`${a}\u0001${k}`);
  }
  const stationOf = new Map([...online, ...kept].map((s) => [s.address, s]));
  const readIdx = new Map(read.map((a, i) => [a, i]));
  const text = (x: J) => (typeof x === "string" ? x : "");
  const put = (station: string, id: string, at: number, session: string, thread: J, title: string, lastLine: string, by: J, alone: boolean, ord: number, opened = false) => {
    const hits = hitsOf.get(station);
    const found = hits === undefined ? undefined : hits.get(id) ?? (thread == null ? undefined : hits.get(thread));
    if (needle && !has(title) && !has(lastLine) && found === undefined) return;
    sorted.push({
      place: [-at, readIdx.get(station) ?? -1, ord],
      station,
      id,
      at,
      session,
      thread: thread ?? null,
      title,
      lastLine,
      by,
      alone,
      opened,
      found,
    });
  };
  let total = 0;
  // (filtered by a project or a tag with words looked for: each station's of it alone, by
  // `chat_station_archive_project`, else `chat_station_archive` with its rows of the tag, read whole and counted as
  // found, the words found among them by `put`, what its station found of them by id or thread too, so none read apart
  // for it. With no words: each station's newest `limit` of it alone, counted by its index, as the archive unfiltered)
  if (read.length > 0) {
    if (filtered && !needle) {
      const each = limit <= 0 ? -1 : limit;
      for (const station of read) {
        const p = { station, threads, sessions, project: filter.project, tag: filter.tag, limit: each };
        const rows = filter.tag !== undefined ? data.chatCounted(CHAT_READS.stationArchivedTag, p) : data.chatCounted(CHAT_READS.stationArchivedProject, p);
        for (const f of rows) {
          const [st, , id, at, session, thread, title, lastLine, by, alone, ord, opened] = f;
          put(String(st), String(id), Number(at), text(session), thread, text(title), text(lastLine), by, alone === 1, Number(ord), opened === 1);
        }
        const counted = filter.tag !== undefined ? data.chatCounted(CHAT_READS.stationArchivedTagCount, p) : data.chatCounted(CHAT_READS.stationArchivedProjectCount, p);
        for (const r of counted) total += Number(r[0]);
      }
    } else if (needle) {
      const [p1, p2, p3] = archiveLikePatterns(words);
      for (const station of read) {
        const seenIds = new Set<string>();
        const seenThreads = new Set<number>();
        const rows = !filtered
          ? data.chatCounted(CHAT_READS.stationArchivedSearch, { station, threads, sessions, p1, p2, p3, limit: -1 })
          : filter.tag !== undefined
            ? data.chatCounted(CHAT_READS.stationArchivedTag, { station, threads, sessions, project: filter.project, tag: filter.tag, p1, p2, p3, limit: -1 })
            : data.chatCounted(CHAT_READS.stationArchivedProject, { station, threads, sessions, project: filter.project, p1, p2, p3, limit: -1 });
        for (const f of rows) {
          const [st, , id, at, session, thread, title, lastLine, by, alone, ord, opened] = f;
          const sid = String(id);
          seenIds.add(sid);
          if (typeof thread === "number") seenThreads.add(thread);
          put(String(st), sid, Number(at), text(session), thread, text(title), text(lastLine), by, alone === 1, Number(ord), opened === 1);
        }
        // Remote `stationSearch` message hits may match an older message absent from `title`/`last.text`: fetch any
        // not already returned above by primary key `(station, archived, id)` or `chat_thread`, constrained by the
        // active `project`/`tag` filter so hits never leak outside the selected scope.
        const hits = hitsOf.get(station);
        if (hits !== undefined && hits.size > 0 && p1 !== "") {
          const missIds: string[] = [];
          const missThreads: number[] = [];
          for (const k of hits.keys()) {
            if (typeof k === "string") {
              if (!seenIds.has(k)) missIds.push(k);
            } else if (typeof k === "number") {
              if (!seenThreads.has(k)) missThreads.push(k);
            }
          }
          const matchesMissFilter = (projCol: J, tagsCol: J): boolean => {
            if (filter.project !== undefined && (typeof projCol === "string" ? projCol : "") !== filter.project) return false;
            if (filter.tag !== undefined) {
              if (typeof tagsCol !== "string") return false;
              try {
                const parsed = JSON.parse(tagsCol);
                if (!Array.isArray(parsed) || !parsed.includes(filter.tag)) return false;
              } catch {
                return false;
              }
            }
            return true;
          };
          if (missIds.length > 0) {
            missIds.sort();
            for (const f of data.chatCounted(CHAT_READS.stationArchivedByIds, { station, ids: missIds, threads, sessions })) {
              const [st, , id, at, session, thread, title, lastLine, by, alone, ord, projCol, tagsCol, opened] = f;
              if (!matchesMissFilter(projCol, tagsCol)) continue;
              const sid = String(id);
              if (seenIds.has(sid)) continue;
              seenIds.add(sid);
              if (typeof thread === "number") seenThreads.add(thread);
              put(String(st), sid, Number(at), text(session), thread, text(title), text(lastLine), by, alone === 1, Number(ord), opened === 1);
            }
          }
          if (missThreads.length > 0) {
            const remThreads = missThreads.filter((th) => !seenThreads.has(th));
            if (remThreads.length > 0) {
              remThreads.sort((a, b) => a - b);
              for (const f of data.chatCounted(CHAT_READS.stationArchivedByThreads, { station, threadIds: remThreads, threads, sessions })) {
                const [st, , id, at, session, thread, title, lastLine, by, alone, ord, projCol, tagsCol, opened] = f;
                if (!matchesMissFilter(projCol, tagsCol)) continue;
                const sid = String(id);
                if (seenIds.has(sid)) continue;
                seenIds.add(sid);
                put(String(st), sid, Number(at), text(session), thread, text(title), text(lastLine), by, alone === 1, Number(ord), opened === 1);
              }
            }
          }
        }
      }
    } else {
      const p = { stations: read, threads, sessions, limit: limit <= 0 ? -1 : limit };
      for (const f of data.chatCounted(CHAT_READS.archived, p)) {
        const [station, , id, at, session, thread, title, lastLine, by, alone, ord, opened] = f;
        put(String(station), String(id), Number(at), text(session), thread, text(title), text(lastLine), by, alone === 1, Number(ord), opened === 1);
      }
      // (each station's counted and kept by itself: a chat archived on one counts no other again)
      for (const station of read) {
        for (const r of data.chatCounted(CHAT_READS.archivedCount, { station, threads, sessions, from: Number.MAX_SAFE_INTEGER, offset: 0, day: 1 })) if (r[1] === null) total += Number(r[2]);
      }
    }
    if (threads.length > 0 || sessions.length > 0) {
      for (const f of data.chatFound(CHAT_READS.overlaid, { stations: read, archived: true, threads, sessions })) {
        const chat = f.record;
        if (!isObject(get(chat, "archived")) || local.restoring(f.station, chat) || !isOf(chat, filter)) continue;
        const mark = chat.archived;
        const atRaw = get(mark, "at") ?? get(chat, "lastActiveAt");
        const before = sorted.length;
        put(f.station, text(get(chat, "id")), typeof atRaw === "number" ? atRaw : 0, text(get(chat, "session")), get(chat, "thread"), text(get(chat, "title")), text(get(get(chat, "last"), "text")), get(mark, "by"), get(mark, "alone") === true, typeof f.cols[0] === "number" ? f.cols[0] : 0, Array.isArray(get(chat, "opened")) && get(chat, "opened").length > 0);
        if (!needle && sorted.length > before) total++;
      }
    }
  }
  sorted.sort((a, b) => {
    for (let i = 0; i < a.place.length; i++) if (a.place[i] !== b.place[i]) return a.place[i] - b.place[i];
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  if (needle) total = sorted.length;
  const shownRows = limit > 0 ? sorted.slice(0, limit) : sorted;
  // Format clock / i18n / excerpt only for the `<= limit` rows actually shown (never for unmatched or truncated tails).
  const shown: J[] = shownRows.map((c) => {
    const s = stationOf.get(c.station)!;
    return {
      station: c.station,
      id: c.id,
      session: c.session,
      thread: c.thread,
      title: c.title,
      // Found by a message of it: that message, where the words are, not its last line that has none of them.
      last: c.found && !has(c.lastLine) ? refs.excerpt(c.found, words).text : c.lastLine,
      at: c.at,
      clock: format.clock(c.at, host.utcOffsetMin(c.at)),
      how: c.by === "auto" ? t("core-views.archive.auto") : t("core-views.archive.manual"),
      deletable: !c.alone,
      ...(c.opened ? { hasOpened: true } : {}),
      place: named ? s.name : null,
      ...(named && s.emoji ? { stationEmoji: s.emoji } : {}),
      ...(named && s.icon ? { stationIcon: s.icon } : {}),
    };
  });
  const now = host.nowMs();
  const offset = host.utcOffsetMin(now);
  const days: [string, J[]][] = [];
  for (const item of shown) {
    const label = dayLabel(item.at, now, offset);
    const last = days[days.length - 1];
    if (last && last[0] === label) last[1].push(item);
    else days.push([label, [item]]);
  }
  const note = archiveNote(online.length, kept.map((s) => s.name), days.length, loading, errors.length, needle !== "", filtered);
  const of = archiveFilters(views, read);
  return { ok: { days: days.map(([label, list]) => ({ label, items: list })), errors, note, total, more: shown.length < total, wait: waitNote(waiting, failing, total === 0), ...of } };
}

/// How many top projects and top tags the `archive` topic carries directly as quick chips: keeps the topic value well
/// within the 32 KB wire cap even with hundreds of long names. All remaining items are read on demand via `archive.filters`.
export const ARCHIVE_FILTERS_SHOWN = 4;

/// Default and max page sizes for on-demand `archive.filters` queries.
export const ARCHIVE_FILTERS_PAGE_DEFAULT = 50;
export const ARCHIVE_FILTERS_PAGE_MAX = 100;

export type ArchiveFilterItem = { kind: "project" | "unclassified" | "tag"; name: string; count: number };

/// Compare strings by Unicode code point order, matching Pion's native UTF-8 byte order (avoiding UTF-16 surrogate
/// vs BMP ordering differences such as `"📦"` U+1F4E6 vs `"Ａ"` U+FF21).
function compareCodePoints(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length) {
    const ca = a.codePointAt(i)!;
    const cb = b.codePointAt(i)!;
    if (ca !== cb) return ca - cb;
    i += ca > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/// Deterministic 64-bit (dual 32-bit FNV-1a) content digest over ranked `(named, unclassified, tagged)` so both
/// `ArchiveView.filtersVersion` and `archive.filters` `version` are byte-identical across TS and Pion cores and
/// change if and only if the workspace's archived project/tag counts change.
function archiveFiltersVersion(
  named: readonly [string, number][],
  unclassified: number,
  tagged: readonly [string, number][],
): string {
  let h1 = 2166136261 >>> 0;
  let h2 = 335903614 >>> 0;
  const mix = (v: number) => {
    const u = v >>> 0;
    h1 = Math.imul(h1 ^ u, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ u, 1597334677) >>> 0;
  };
  const mixStr = (s: string) => {
    for (let i = 0; i < s.length; ) {
      const cp = s.codePointAt(i)!;
      mix(cp);
      i += cp > 0xffff ? 2 : 1;
    }
    mix(0xfffe);
  };
  mix(named.length);
  mix(unclassified);
  mix(tagged.length);
  for (const [name, count] of named) {
    mixStr(name);
    mix(count);
  }
  mix(0xffff);
  for (const [name, count] of tagged) {
    mixStr(name);
    mix(count);
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/// Collect ranked archived projects, unclassified count, tags, and content snapshot version across `read` stations
/// using per-station cached counts (`Data.archiveFiltersOf`, shared with `archive.filters`).
function collectArchiveFilters(views: Views, read: readonly string[]): { projects: [string, number][]; unclassified: number; tags: [string, number][]; version: string } {
  const projects = new Map<string, number>();
  const tags = new Map<string, number>();
  for (const station of read) {
    const st = views.data.archiveFiltersOf(station);
    for (const [name, n] of st.projects) {
      projects.set(name, (projects.get(name) ?? 0) + n);
    }
    for (const [name, n] of st.tags) {
      if (name !== "") tags.set(name, (tags.get(name) ?? 0) + n);
    }
  }
  const byRank = (a: [string, number], b: [string, number]) => b[1] - a[1] || compareCodePoints(a[0], b[0]);
  const unclassified = projects.get("") ?? 0;
  const named = [...projects.entries()].filter(([name]) => name !== "").sort(byRank);
  const tagged = [...tags.entries()].sort(byRank);
  return { projects: named, unclassified, tags: tagged, version: archiveFiltersVersion(named, unclassified, tagged) };
}

/// What the archive's filter offers on the `archive` topic (`projects`, `unclassified`, `tags`, `moreFilters`,
/// `filtersVersion`): only the top ARCHIVE_FILTERS_SHOWN projects and tags (whatever the page is filtered by now),
/// the most chats first, then by name; `moreFilters: true` when more exist for the on-demand `archive.filters` picker.
export function archiveFilters(views: Views, read: readonly string[]): { projects?: string[]; unclassified?: boolean; tags?: string[]; moreFilters?: boolean; filtersVersion?: string } {
  const { projects: named, unclassified, tags: tagged, version } = collectArchiveFilters(views, read);
  if (named.length === 0 && tagged.length === 0) return {};
  const topProjects = named.slice(0, ARCHIVE_FILTERS_SHOWN).map(([name]) => name);
  const topTags = tagged.slice(0, ARCHIVE_FILTERS_SHOWN).map(([name]) => name);
  const moreFilters = named.length > ARCHIVE_FILTERS_SHOWN || tagged.length > ARCHIVE_FILTERS_SHOWN;
  return {
    ...(topProjects.length > 0 ? { projects: topProjects } : {}),
    ...(topProjects.length > 0 && unclassified > 0 ? { unclassified: true } : {}),
    ...(topTags.length > 0 ? { tags: topTags } : {}),
    ...(moreFilters ? { moreFilters: true } : {}),
    filtersVersion: version,
  };
}

/// On-demand bounded query (`archive.filters { scope, q?, limit?, offset?, version? }`) over the workspace's cached
/// per-station archived project/tag counts: supports live search, localized unclassified matching, and snapshot-versioned
/// pagination (returning `reset: true` from offset 0 when archive sync changed counts between pages).
export function archiveFiltersQuery(
  views: Views,
  scope: string,
  q = "",
  limit = ARCHIVE_FILTERS_PAGE_DEFAULT,
  offset = 0,
  version = "",
): { items: ArchiveFilterItem[]; total: number; more: boolean; version: string; reset?: boolean } {
  const stations = views.stations(scope) ?? [];
  const read: string[] = [];
  for (const s of stations) {
    if (s.online) {
      const v = views.listKnown(s.address, "archived");
      if (v !== undefined && !("err" in v)) read.push(s.address);
    } else if (views.data.listed(s.address, "archived")) {
      read.push(s.address);
    }
  }
  const { projects: named, unclassified, tags: tagged, version: curVersion } = collectArchiveFilters(views, read);
  const all: ArchiveFilterItem[] = [];
  for (const [name, count] of named) all.push({ kind: "project", name, count });
  if (named.length > 0 && unclassified > 0) all.push({ kind: "unclassified", name: "", count: unclassified });
  for (const [name, count] of tagged) all.push({ kind: "tag", name, count });
  const words = q.trim().toLowerCase().split(/\s+/).filter((w) => w !== "");
  const unclassifiedLabel = t("core-views.projects.unclassified").toLowerCase();
  const matched =
    words.length === 0
      ? all
      : all.filter((it) => {
          if (it.kind === "project") {
            const lower = it.name.toLowerCase();
            return words.every((w) => lower.includes(w));
          }
          if (it.kind === "tag") {
            const lower = it.name.toLowerCase();
            const hash = "#" + lower;
            return words.every((w) => {
              const stripped = w.startsWith("#") ? w.slice(1) : w;
              return stripped === "" || lower.includes(stripped) || hash.includes(w);
            });
          }
          return words.every((w) => "unclassified".includes(w) || unclassifiedLabel.includes(w));
        });
  const lim = Math.max(1, Math.min(ARCHIVE_FILTERS_PAGE_MAX, Math.floor(limit)));
  const off = Math.max(0, Math.floor(offset));
  if (off > 0 && version !== "" && version !== curVersion) {
    const items = matched.slice(0, lim);
    return { items, total: matched.length, more: items.length < matched.length, version: curVersion, reset: true };
  }
  const items = matched.slice(off, off + lim);
  return { items, total: matched.length, more: off + items.length < matched.length, version: curVersion };
}

/// What the archive page says over its list: of an empty or still coming list first (no station reached and none
/// kept here, still reading, nothing found or nothing archived); with something shown, that some of it is this
/// device's cache of the stations not reached (`kept`, their names). Nothing under a project's or a tag's filter is said
/// so (`filtered`), not as an empty archive.
export function archiveNote(online: number, kept: string[], days: number, loading: boolean, errors: number, searched: boolean, filtered = false): string | null {
  if (online === 0 && kept.length === 0) return t("core-views.archive.none_online");
  if (days === 0 && loading) return t("core-views.archive.reading");
  if (days === 0 && errors === 0) return t(searched ? "core-views.archive.no_match" : filtered ? "core-views.archive.no_match_filter" : "core-views.archive.empty");
  if (kept.length > 0) return t("core-views.archive.cached", { names: kept.join("、") }); // non-ui: the list separator search.ts joins station names with
  return null;
}

/// The chat list's day headings, with the year before this one's.
export function dayLabel(at: number, now: number, offset: number): string {
  const label = format.dayLabel(at, now, offset);
  const year = format.local(at, offset)[0];
  const dated = format.localDay(now, offset) - format.localDay(at, offset) >= 7;
  return dated && year !== format.local(now, offset)[0] ? t("core-views.archive.day_with_year", { year, day: label }) : label;
}
