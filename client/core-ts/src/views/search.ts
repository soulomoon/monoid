// The search: what a few words find in a workspace, from wherever it is, as ⌘K and the phones' search
// list it. What the device holds is looked through here (the chats as the sidebar has them, the messages it keeps, the
// stations, the members); what each station holds it says itself (its `stationSearch`: its chats archived or not, every
// message, its services and tasks, its files), each as it answers, the rest shown meanwhile. The messages found here and
// there are one list, each once. The execution histories, skills and memory, profiles are the agents' to search.
import * as format from "../format.ts";
import { kindOf } from "../drive.ts";
import { t } from "../i18n.ts";
import { waitNote } from "../looks.ts";
import * as present from "../present.ts";
import * as refs from "../refs.ts";
import type { Topic } from "../protocol.ts";
import type { Value } from "../store.ts";
import { openOf } from "../search-open.ts";
import { arr as arrU, get as getU } from "../util.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/// The kinds found, in the order they are listed.
export const KINDS = ["chat", "message", "file", "job", "station", "member"] as const;
/// How many of each kind the list shows with all of them; one kind alone (`kind`) shows this many.
export const SHOWN = 5;
export const ONE_KIND = 50;
/// The chats listed with nothing typed, and those whose title or line has the words with all kinds.
export const RECENT = 30;
export const CHATS_SHOWN = 8;

/// What the search reads of the views.
export type SearchSource = {
  value(topic: Topic): Value | undefined;
  ok(topic: Topic): J;
  stations(scope: string): { address: string; name: string; emoji: string | null; icon: string | null; online: boolean }[] | undefined;
  /// The messages the device holds that have the words, in the workspace's stations (newest first, at most `wanted`).
  foundMessages(stations: readonly string[], view: Topic): J[];
  /// One listed chat row by `(station, thread)`, for a station search hit (no whole-list read).
  chatOfThread(station: string, thread: number): J | undefined;
  /// A list's row whole, as its chat's own row says it (views.ts wholeFor): what it shows of the list's rows.
  whole(row: J): J;
  me(scope: string): J;
  clock(): present.Clock;
  /// Whether the chat of `thread` on `station` is one it said went to another station (views/moved.ts): what it finds
  /// of it is not shown, the station it went to finds it.
  moved?(station: string, thread: number): boolean;
};

/// What each station is asked for a search (`kind`: that kind alone, more of it).
export function stationTopic(station: string, view: Topic): Topic {
  const q = String(view.query ?? "").trim();
  const kind = typeof view.kind === "string" ? view.kind : undefined;
  return { topic: "stationSearch", station, q, ...(kind ? { kind } : {}), limit: kind ? ONE_KIND : SHOWN + 1 };
}

/// How far into a chat's title the words may be and still be seen where it is listed.
const SEEN_CHARS = 12;

/// A chat found by words its title shows late (cut where it is listed) or not at all: the part of it that has them
/// (what its station said of it, else its title), shown first, so chats alike are told apart by why they were found.
function foundChat(item: J, said: string | undefined, words: string[]): J {
  const title = String(item.title ?? "");
  const lowerTitle = title.toLowerCase();
  if (words.length > 0 && words.every((w) => { const i = lowerTitle.indexOf(w); return i >= 0 && i <= SEEN_CHARS; })) return item;
  const source = said ?? title;
  if (!words.every((w) => source.toLowerCase().includes(w))) return item;
  const found = refs.excerpt(source, words);
  if (found.text === "") return item;
  return { ...item, foundText: found.text, foundMarks: found.marks };
}

/// A chat found archived: marked so, its second line saying so where a list's says where it stands.
const archived = () => ({ archived: true, stateText: t("core-views.search.archived") });

const titled = (title: string, words: string[]) => {
  if (words.length === 0) return false;
  const low = title.toLowerCase();
  return words.every((w) => low.includes(w));
};

/// A chat a station found that the device's list does not have (archived, or not read yet): drawn as a row of it.
function chatRow(hit: J, s: { address: string; name: string }, chatTitle: string): J {
  const id = str(hit.chat) ?? "";
  return {
    id, session: id, thread: num(hit.thread), title: chatTitle || t("core-views.new_chat"), agents: [], unread: false, mine: false,
    lastActiveAt: num(hit.at) ?? 0, station: s.address, stationName: s.name, ...(hit.archived === true ? archived() : {}),
  };
}

/// A thing found with where it opens.
const opened = (item: J): J => {
  const open = openOf(item);
  return open === null ? item : { ...item, open };
};

export { openOf };

/// `outside`: with `elsewhere`, the chats of the viewer's other workspaces the words find (views.ts `#outsideFound`), put
/// among this workspace's as the `@` menu puts them (refs.withOutside): after those whose title has the words, before the
/// rest, at most refs.OUTSIDE_SHOWN.
export function searchView(src: SearchSource, localChats: J[], view: Topic, outside: J[] = [], indexReading = false): Value {
  const scope = view.scope as string;
  const query = String(view.query ?? "");
  const words = refs.terms(query);
  const kind = typeof view.kind === "string" ? view.kind : null;
  const wants = (k: string) => kind === null || kind === k;
  const limit = typeof view.limit === "number" && view.limit > 0 ? view.limit : kind ? ONE_KIND : SHOWN;
  const clock = src.clock();
  if (words.length === 0) {
    return { ok: { items: localChats.slice(0, RECENT).map((i) => src.whole(i)), words: [], messages: [], groups: [], wait: waitNote([]) } };
  }
  const stations = src.stations(scope) ?? [];
  const several = stations.length > 1;
  const items: J[] = wants("chat") ? [...localChats] : [];
  // What each station said of a chat it found: where its words are.
  const saidOf = new Map<string, string>();
  const seenChats = new Set(items.map((i) => `${i.station}\u0001${i.id}`));
  const localChatKeys = new Set(seenChats);
  const messages: J[] = wants("message") ? src.foundMessages(stations.map((s) => s.address), { ...view, messages: limit }) : [];
  const pendingMessages: { s: { address: string; name: string }; hit: J; thread: number; seq: number; createdAt: number }[] = [];
  const seenMessages = new Set(messages.map((m) => `${m.station}\u0001${m.thread}\u0001${m.seq}`));
  const found = new Map<string, J[]>();
  const more = new Set<string>();
  const waiting: string[] = [];
  const failing: { station: string; name: string; message: string }[] = [];
  const older: string[] = [];
  const members = arr(get(src.ok({ topic: "workspace", workspace: scope }), "members"));
  const me = src.me(scope);
  const rowCache = new Map<string, J | undefined>();
  const rowOf = (station: string, thread: number): J | undefined => {
    const rk = `${station}\u0001${thread}`;
    if (rowCache.has(rk)) return rowCache.get(rk);
    const r = src.chatOfThread(station, thread);
    rowCache.set(rk, r);
    return r;
  };
  for (const s of stations) {
    if (!s.online) continue;
    const answer = src.value(stationTopic(s.address, view));
    if (answer === undefined) {
      waiting.push(s.name);
      continue;
    }
    if ("err" in answer) {
      if (answer.err.status === 404) older.push(s.name);
      else failing.push({ station: s.address, name: s.name, message: answer.err.message });
      continue;
    }
    const mark = { station: s.address, stationName: s.name, ...(several && s.emoji ? { stationEmoji: s.emoji } : {}), ...(several && s.icon ? { stationIcon: s.icon } : {}) };
    for (const group of arr(get(answer.ok, "groups"))) {
      const k = str(get(group, "kind"));
      if (k === null || !wants(k)) continue;
      const hits = arr(get(group, "hits"));
      if (get(group, "more") === true || hits.length > (kind ? ONE_KIND : k === "chat" ? CHATS_SHOWN : SHOWN)) more.add(k);
      for (const hit of hits) {
        const thread = num(hit.thread);
        if (thread !== null && src.moved?.(s.address, thread) === true) continue;
        if (k === "chat") {
          const hitId = str(hit.chat);
          if (hitId !== null && seenChats.has(`${s.address}\u0001${hitId}`)) {
            if (typeof hit.text === "string" && hit.text !== "") saidOf.set(`${s.address}\u0001${hitId}`, hit.text);
            const at = hit.archived === true ? items.findIndex((i) => i.station === s.address && i.id === hitId) : -1;
            if (at >= 0 && items[at].archived !== true) items[at] = { ...items[at], ...archived() };
            continue;
          }
          if (hitId !== null) {
            if (typeof hit.text === "string" && hit.text !== "") saidOf.set(`${s.address}\u0001${hitId}`, hit.text);
            seenChats.add(`${s.address}\u0001${hitId}`);
            const placeholder = chatRow(hit, s, str(hit.title) ?? "");
            if (thread !== null && hit.archived !== true) placeholder._resolveThread = thread;
            items.push(placeholder);
            continue;
          }
          const row = thread === null ? undefined : rowOf(s.address, thread);
          const id = str(row?.id);
          if (id === null) continue;
          if (typeof hit.text === "string" && hit.text !== "") saidOf.set(`${s.address}\u0001${id}`, hit.text);
          if (seenChats.has(`${s.address}\u0001${id}`)) {
            const at = hit.archived === true ? items.findIndex((i) => i.station === s.address && i.id === id) : -1;
            if (at >= 0 && items[at].archived !== true) items[at] = { ...items[at], ...archived() };
            continue;
          }
          seenChats.add(`${s.address}\u0001${id}`);
          items.push(row ?? chatRow(hit, s, str(hit.title) ?? ""));
          continue;
        }
        if (k === "message") {
          const seq = num(hit.seq);
          if (thread === null || seq === null || seenMessages.has(`${s.address}\u0001${thread}\u0001${seq}`)) continue;
          seenMessages.add(`${s.address}\u0001${thread}\u0001${seq}`);
          pendingMessages.push({ s, hit, thread, seq, createdAt: num(hit.at) ?? 0 });
          continue;
        }
        const item: J = {
          kind: k, key: `${s.address}\u0001${String(hit.key)}`, ...mark,
          title: str(hit.title) ?? "", ...refs.excerpt(String(hit.text ?? ""), words),
        };
        for (const f of ["chat", "chatTitle", "job", "path", "root", "rel"] as const) if (typeof hit[f] === "string" && hit[f] !== "") item[f] = hit[f];
        if (k === "file") {
          item.dir = hit.dir === true;
          item.fileKind = hit.dir === true ? "folder" : kindOf(String(hit.title ?? ""));
          if (num(hit.size) !== null && hit.dir !== true) {
            item.size = hit.size;
            item.sizeText = format.bytes(hit.size);
          }
        }
        for (const f of ["thread", "seq", "port"] as const) if (num(hit[f]) !== null) item[f] = hit[f];
        if (hit.archived === true) item.archived = true;
        if (num(hit.at) !== null) item.createdAt = hit.at;
        const list = found.get(k) ?? [];
        list.push(present.times(opened(item), clock));
        found.set(k, list);
      }
    }
  }
  // The stations whose name has the words: the device knows them.
  if (wants("station")) {
    const named = stations.filter((s) => words.every((w) => s.name.toLowerCase().includes(w)));
    if (named.length > 0) {
      found.set("station", named.map((s) => opened({
        kind: "station", key: s.address, station: s.address, stationName: s.name, ...(s.emoji ? { stationEmoji: s.emoji } : {}), ...(s.icon ? { stationIcon: s.icon } : {}),
        title: s.name, text: s.online ? "" : t("core-views.search.offline"), marks: [],
      })));
    }
  }
  // The workspace's members whose name or email has the words: the device knows them.
  if (wants("member")) {
    const named = members.filter((m: J) => {
      const said = `${str(m.name) ?? ""}\n${str(m.email) ?? ""}`.toLowerCase();
      return str(m.email) !== null && words.every((w) => said.includes(w));
    });
    if (named.length > 0) {
      found.set("member", named.map((m: J) => {
        const email = str(m.email)!;
        const name = str(m.name) || email;
        return opened({ kind: "member", key: `member\u0001${email}`, station: "", stationName: "", title: name, email, ...refs.excerpt(name === email ? "" : email, words) });
      }));
    }
  }
  // Those whose title has the first word first, then the newest; one list across stations.
  const order = (a: J, b: J) => Number(titled(String(b.title ?? ""), words)) - Number(titled(String(a.title ?? ""), words)) || (num(b.createdAt) ?? 0) - (num(a.createdAt) ?? 0);
  // Only resolve `chatOfThread` for the top `limit` station message hits that can actually appear in the final slice.
  if (pendingMessages.length > 0) {
    pendingMessages.sort((a, b) => b.createdAt - a.createdAt);
    for (const pm of pendingMessages.slice(0, limit)) {
      const row = rowOf(pm.s.address, pm.thread);
      const chat = row !== undefined ? src.whole(row) : chatRow(pm.hit, pm.s, str(pm.hit.chatTitle) ?? "");
      const said = { last: { authorKind: pm.hit.authorKind, author: pm.hit.author, agentIdentity: pm.hit.agentIdentity }, agents: chat.agents };
      const by = present.lastBy(said, me, [], members);
      const message: J = { station: pm.s.address, thread: pm.thread, seq: pm.seq, by: str(get(by, "name")) ?? "", ...refs.excerpt(String(pm.hit.text ?? ""), words) };
      if (num(pm.hit.at) !== null) message.createdAt = pm.hit.at;
      messages.push({ chat, ...(present.times(message, clock) as J) });
    }
  }
  const totalMessages = messages.length + Math.max(0, pendingMessages.length - limit);
  messages.sort((a, b) => (num(b.createdAt) ?? 0) - (num(a.createdAt) ?? 0));
  const groups: J[] = [];
  for (const k of KINDS) {
    const list = (found.get(k) ?? []).sort(order);
    if (list.length === 0) continue;
    groups.push({ kind: k, title: t(`core-views.search.kind.${k}`), items: list.slice(0, limit), more: more.has(k) || list.length > limit });
  }
  const notes: string[] = [];
  if (older.length > 0) notes.push(t("core-views.search.older", { names: older.join("、") }));
  const offline = stations.filter((s) => !s.online).map((s) => s.name);
  // (none of them reached: what is found is only what this device keeps, said so rather than as a station's silence)
  if (offline.length > 0) notes.push(offline.length === stations.length ? t("core-views.search.cacheOnly") : t("core-views.search.offlineStations", { names: offline.join("、") }));
  // Those whose title has all words first, then active before archived; among non-title hits, local matches stay
  // ahead of station-only body hits; then the newest; one list across stations.
  items.sort((a, b) => {
    const ta = titled(String(a.title ?? ""), words);
    const tb = titled(String(b.title ?? ""), words);
    if (ta !== tb) return Number(tb) - Number(ta);
    const aa = a.archived === true;
    const ab = b.archived === true;
    if (aa !== ab) return Number(aa) - Number(ab);
    if (!ta) {
      const la = localChatKeys.has(`${a.station}\u0001${a.id}`);
      const lb = localChatKeys.has(`${b.station}\u0001${b.id}`);
      if (la !== lb) return Number(lb) - Number(la);
    }
    return (num(b.lastActiveAt) ?? 0) - (num(a.lastActiveAt) ?? 0);
  });
  const ranked = wants("chat") && outside.length > 0 ? refs.withOutside(items, outside, query, scope, undefined) : items;
  const shownItems = ranked.slice(0, kind === "chat" ? limit : kind ? 0 : CHATS_SHOWN).map((item) => {
    let resolved = item;
    if (typeof item._resolveThread === "number") {
      const { _resolveThread: th, ...rest } = item;
      resolved = rowOf(item.station, th) ?? rest;
    }
    return foundChat(src.whole(resolved), saidOf.get(`${resolved.station}\u0001${resolved.id}`), words);
  });
  const baseWait = waitNote(waiting, failing, shownItems.length === 0 && messages.length === 0 && groups.length === 0);
  const reading = baseWait.reading || (words.length > 0 && wants("chat") && indexReading);
  const wait = reading === baseWait.reading ? baseWait : { ...baseWait, reading: true, empty: false };
  return {
    ok: {
      items: shownItems,
      chatsMore: ranked.length > shownItems.length || more.has("chat"),
      words,
      messages: messages.slice(0, limit),
      messagesMore: totalMessages > limit || more.has("message"),
      groups,
      wait,
      ...(notes.length > 0 ? { note: notes.join(" · ") } : {}),
    },
  };
}
