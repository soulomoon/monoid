// What each workspace has waiting for its person, for where workspaces are switched: of the chats
// they take part in, those that want them and those with something unread; the chat last open in it. Only how many
// and how urgent goes past a workspace.
import { decodeComponent } from "../accounts.ts";
import { keptShape, shapedBeside } from "../conform.ts";
import * as decisions from "../decisions.ts";
import * as format from "../format.ts";
import { tr, current, type Lang } from "../i18n.ts";
import { badgeKindsOf, type BadgeKinds } from "../prefs.ts";
import * as present from "../present.ts";
import { computed, type Derived } from "../reactive.ts";
import type { Value } from "../store.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import { work } from "../work.ts";
import { PENDING_PREFIX, type Local } from "./local.ts";
import { applyInboxPhase2Mark, collectSystemInboxItems } from "./inbox-marks.ts";
import type { Views } from "./views.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

/// The workspaces' ids, as the accounts' `/v1/me` list them: each once, where the first account to list it lists it (a
/// workspace two accounts signed in here share is its owner's alone, `recomputeOwners`, and counted once in the badge).
export function workspaceIds(workspaces: J): string[] {
  const seen = new Set<string>();
  return arr(workspaces)
    .flatMap((a) => arr(get(a, "workspaces")))
    .flatMap((w) => {
      const id = get(w, "id");
      if (typeof id !== "string" || seen.has(id)) return [];
      seen.add(id);
      return [id];
    });
}

/// What a chat's row asks of its person besides a card or need of theirs (decisions.attention with what it asks left
/// out, as though let go): alert when an agent of a chat they started (or, a row that does not say who started it, take
/// part in) went wrong, done when it is unread with nobody at work. A row waiting for someone is counted by whom it
/// waits for (`decisions.forViewer`), not here: an agent needing whoever started a chat of someone else's waits for
/// them. With no viewer (`me` null: the `chat.tone` column, db/account.ts), what any viewer's could be, so the rows
/// found by it hold every one the bell counts.
export function rowTone(row: J, me: J = null): string | null {
  const a = decisions.attention(row, me, present.rowState(arr(get(row, "agents"))), false);
  return a === "alert" || a === "done" ? a : null;
}

/// A failure of a chat's (its row's tone alert), as 待处理 names it to be let go (`failsGone`): the chat, and when its
/// agents that went wrong last ended. The same chat failing again is another.
export function failureOf(station: string, row: J): string {
  let at = 0;
  for (const a of arr(get(row, "agents"))) {
    if (present.markOf(a) !== "failed") continue;
    const turn = get(a, "lastTurn");
    const when = [get(turn, "endedAt"), get(turn, "startedAt"), get(a, "lastActiveAt")].find((n) => typeof n === "number");
    if (typeof when === "number" && when > at) at = when;
  }
  const thread = get(row, "thread");
  return `${station}/${str(get(row, "id")) ?? `thread:${typeof thread === "number" ? thread : ""}`}@${at}`;
}

/// Its row's state line, and the same without its lead (待处理 · , 需要你处理：, 出错：): what the dot before it does not say.
function stateText(row: J): [string, string] {
  work.markTexts++;
  const shown = isObject(row) && Array.isArray(row.agents) ? { ...row, agents: row.agents.map(present.agentStated) } : row;
  const line = present.rowStateLine(shown);
  return line === null ? ["", ""] : [line[0], line[2]];
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/// What a login's card waiting for them says in 待处理: 需要你登录 gh (only 需要你登录 where its program is not told yet).
function loginWords(name: string | null): string {
  work.markTexts++;
  return name !== null ? tr(current(), "core-views.marks.login", { name }) : tr(current(), "core-views.marks.loginAny");
}

/// What a message that did not go says in 待处理 (未发送：…, as its row's line: views.ts #unsentRow), and without its lead.
function unsentText(m: J): [string, string] {
  work.markTexts++;
  const said = format.cleanText(format.plainText(str(get(m, "text")) ?? ""));
  const what = said === "" ? tr(current(), "core-views.file") : said;
  return [tr(current(), "core-views.unsent", { text: what }), what];
}

/// What the badge counts (the prefs' `badgeKinds`, or as their `badge` says), of `c` (`said`: of its unread, those
/// someone else said last): the cards and needs waiting for them and the chats of theirs that went wrong, looked at or
/// not, until they are answered or let go (chat-stage.ts `needsViewer`: the bell's 待处理 holds the same); the unread an
/// agent said last, the unread someone else did.
export function badgeOf(prefs: J, c: Counts, said = 0): number {
  const k = badgeKindsOf(prefs);
  if (!k.on) return 0;
  return (k.wait ? c.wait : 0) + (k.failed ? c.alert : 0) + (k.done ? c.unread - said : 0) + (k.message ? said : 0);
}

/// Whether the last thing said in a row is someone else's (not an agent's or the station's): what the badge's `message`
/// counts of the unread.
function saidByPerson(row: J): boolean {
  const last = get(row, "last");
  return isObject(last) && (str(last.authorKind) ?? "person") === "person";
}

/// The chat last open in a workspace, from the prefs.
export function lastChat(prefs: J, workspace: string): J {
  const open = get(get(prefs, "openChat"), workspace);
  if (isObject(open)) return structuredClone(open);
  const path = get(get(prefs, "lastChat"), workspace);
  if (typeof path !== "string") return null;
  const prefix = `/w/${workspace}/s/`;
  if (!path.startsWith(prefix)) return null;
  const rest = path.slice(prefix.length);
  const at = rest.indexOf("/chats/");
  if (at < 0) return null;
  const station = rest.slice(0, at);
  const key = decodeComponent(rest.slice(at + 7).split(/[?#/]/)[0]);
  return station !== "" && key !== "" && !key.startsWith(PENDING_PREFIX) ? { station: `${workspace}/${station}`, key } : null;
}

export class Counts {
  alert: number;
  wait: number;
  unread: number;
  constructor(alert = 0, wait = 0, unread = 0) {
    this.alert = alert;
    this.wait = wait;
    this.unread = unread;
  }
  tone(): string | null {
    return this.alert > 0 ? "alert" : this.wait > 0 ? "wait" : this.unread > 0 ? "done" : null;
  }
  label(): string {
    return this.labelIn(current());
  }
  labelIn(lang: Lang): string {
    const parts: string[] = [];
    if (this.alert > 0) parts.push(tr(lang, "core-views.marks.alert", { n: this.alert }));
    if (this.wait > 0) parts.push(tr(lang, "core-views.marks.wait", { n: this.wait }));
    if (this.unread > 0) parts.push(tr(lang, "core-views.marks.unread", { n: this.unread }));
    return parts.join(" · ");
  }
}


const okOf = (v: Value | undefined): J => (v !== undefined && "ok" in v ? v.ok : undefined);

/// What of the prefs the workspaces' marks are put together with (`marks`): what the badge counts, and the language
/// their words are in (a language chosen is written to the prefs: what was said in the last is made again). Read alone
/// (Views `prefsPart`), so that a pref written at every switch of workspace (`workspace`) makes none of it again.
export function marksPrefs(v: Value | undefined): { kinds: BadgeKinds; lang: unknown } {
  const p = okOf(v);
  return { kinds: badgeKindsOf(p), lang: get(p, "lang") };
}

/// The workspaces' ids, picked from the `workspaces` topic alone so renaming a workspace does not wake list-level readers.
export function workspaceIdsPick(v: Value | undefined): string[] {
  return workspaceIds(okOf(v));
}

// Store.select gives all pickers the same immutable accounts list. A later occurrence of an id supplies
// all three fields, even when it leaves one out.
const workspacesById = new WeakMap<J[], Map<string, J>>();
function workspaceById(accounts: J, id: string): J {
  if (!Array.isArray(accounts)) return undefined;
  let index = workspacesById.get(accounts);
  if (index === undefined) {
    index = new Map<string, J>();
    for (const a of accounts) {
      for (const w of arr(get(a, "workspaces"))) {
        const key = get(w, "id");
        if (typeof key === "string") index.set(key, w);
      }
    }
    workspacesById.set(accounts, index);
  }
  return index.get(id);
}

/// One workspace's name/emoji/icon, picked from the `workspaces` topic alone so editing another workspace does not wake it.
export function workspaceMetaOf(workspace: string): (v: Value | undefined) => { name: string; emoji: string | null; icon: string | null } {
  return (v) => {
    const w = workspaceById(okOf(v), workspace);
    return { name: str(get(w, "name")) ?? workspace, emoji: str(get(w, "emoji")), icon: str(get(w, "icon")) };
  };
}

/// What of the prefs one workspace's mark is made with (`workspaceMark`), as a prefs record of that alone: what the
/// badge counts, the language, and the chat last open in it (per-station `failsGone` is read by each station's slice).
/// Made once for each workspace and kept (Views `markOf`): the store keeps a part read by the function that picks it.
export function prefsOf(workspace: string): (v: Value | undefined) => J {
  return (v) => {
    const p = okOf(v);
    if (!isObject(p)) return null;
    // (another workspace's opened is nothing of it, nor whether any is)
    const one = (field: string) => {
      const v = isObject(p[field]) ? p[field][workspace] : undefined;
      return v === undefined ? undefined : { [workspace]: v };
    };
    return { badge: p.badge, badgeKinds: p.badgeKinds, lang: p.lang, openChat: one("openChat"), lastChat: one("lastChat") };
  };
}

/// What of the prefs one station's mark slice reads: language, and ONLY the `failsGone` keys for this station
/// (`${station}/...`), so dismissing a failure on one station does not re-evaluate sibling stations. (What the badge
/// counts is not read: it is the workspace's sum alone, `badgeOf`, never what 待处理 lists.)
function prefsOfStation(workspace: string, station: string): (v: Value | undefined) => { lang: unknown; gone: string[] } {
  const prefix = `${station}/`;
  return (v) => {
    const p = okOf(v);
    const lang = get(p, "lang");
    const raw = isObject(p) && isObject(p.failsGone) ? p.failsGone[workspace] : undefined;
    const gone: string[] = [];
    if (Array.isArray(raw)) {
      for (let i = 0; i < raw.length; i++) {
        const s = raw[i];
        if (typeof s === "string" && s.startsWith(prefix)) gone.push(s);
      }
    }
    return { lang, gone };
  };
}

/// What a marked row says of itself to its viewer, made of the row alone: whether it waits for them (and what it asks),
/// its tone and failure as its own, the lists it is in, whether someone else said its last, which card it is.
/// Kept with the row (one is the same frozen object while its record is unchanged: db/account.ts
/// `#cached`), made again for a row that changed, another viewer or another language: every row of every workspace
/// made again at every switch of workspace was most of what that took (13-20 ms of 14-22 in Hermes, 2 workspaces of
/// 420 chats, 2026-11-11). What it comes to with what is kept here and not in the row (being archived, answered from
/// here, a failure let go, what the badge counts) is not kept.
type RowMade = {
  station: string;
  id: unknown;
  email: unknown;
  lang: Lang;
  asks: boolean;
  system: boolean;
  seq: unknown;
  tone: string | null;
  failure: string | null;
  watch: boolean;
  block: boolean;
  card: J;
  byPerson: boolean;
};
const rowsMade = new WeakMap<object, RowMade>();

function rowMade(station: string, row: J, me: J): RowMade {
  const lang = current();
  const id = get(me, "id");
  const email = get(me, "email");
  const kept = isObject(row) ? rowsMade.get(row) : undefined;
  if (kept !== undefined && kept.station === station && kept.id === id && kept.email === email && kept.lang === lang) return kept;
  work.marked++;
  // (one rule with the sidebar's mark: decisions.attention; what it is once answered from here, rowTone)
  const shown = decisions.attention(row, me);
  const d = shown === "wait" ? decisions.readForViewer(row, me) : null;
  const tone = shown === "alert" || shown === "done" ? shown : d !== null ? rowTone(row, me) : null;
  const agents = arr(get(row, "agents"));
  const card = get(d, "card");
  const made: RowMade = {
    station,
    id,
    email,
    lang,
    asks: d !== null,
    system: decisions.system(card),
    seq: get(d, "seq"),
    tone,
    failure: tone === "alert" ? failureOf(station, row) : null,
    card,
    watch: present.rowWatch(agents) !== null,
    block: get(row, "mine") === true && present.rowState(agents) === "block",
    byPerson: saidByPerson(row),
  };
  if (isObject(row)) rowsMade.set(row, made);
  return made;
}

// Only the open panel needs these. Key them by the same row, viewer and language as the classification,
// without writing into the shared RowMade. A card without quick answers is a cache hit too.
const lines = new WeakMap<RowMade, [string, string]>();
const answers = new WeakMap<RowMade, decisions.Quick | null>();

function rowText(row: J, made: RowMade): [string, string] {
  let line = lines.get(made);
  if (line === undefined) {
    line = stateText(row);
    lines.set(made, line);
  }
  return line;
}

function rowOptions(made: RowMade): decisions.Quick | null {
  let options = answers.get(made);
  if (options === undefined) {
    work.markOptions++;
    options = decisions.quickOptions(made.card);
    answers.set(made, options);
  }
  return options;
}

type KeptMarkItem = {
  workspace: string;
  station: string;
  stationName: string;
  kind: string;
  session: unknown;
  thread: number | null;
  title: string;
  text: string;
  what: string;
  at: number;
  seq: number | null;
  failure: string | null;
  login: string | null;
  loginEnds: number | null;
  options: decisions.Quick | null;
  item: J;
};

/// Frozen `MarkItem` kept beside its source chat row (when unchanged, the exact same object reference goes out so
/// `Output.#build` hits `byItem` in O(1) without keying or deep-comparing).
const rowItems = new WeakMap<object, KeptMarkItem>();

function buildMarkItem(
  kind: string,
  workspace: string,
  station: string,
  stationName: string,
  session: unknown,
  thread: number | null,
  title: string,
  text: string,
  what: string,
  at: number,
  seq: number | null,
  failure: string | null,
  login: string | null,
  loginEnds: number | null,
  options: decisions.Quick | null,
  sourceRow?: unknown,
): J {
  if (isObject(sourceRow)) {
    const k = rowItems.get(sourceRow);
    if (
      k !== undefined &&
      k.workspace === workspace &&
      k.station === station &&
      k.stationName === stationName &&
      k.kind === kind &&
      k.session === session &&
      k.thread === thread &&
      k.title === title &&
      k.text === text &&
      k.what === what &&
      k.at === at &&
      k.seq === seq &&
      k.failure === failure &&
      k.login === login &&
      k.loginEnds === loginEnds &&
      k.options === options
    ) {
      return k.item;
    }
  }
  work.markItems++;
  const item: J = {
    kind,
    workspace,
    station,
    stationName,
    session,
    thread,
    title,
    text,
    what,
    at,
  };
  if (seq !== null) item.seq = seq;
  if (login !== null) item.login = login;
  if (loginEnds !== null) item.loginEnds = loginEnds;
  if (failure !== null) item.failure = failure;
  if (options !== null) {
    item.options = options.labels;
    if (options.details !== undefined) item.optionDetails = options.details;
  }
  Object.freeze(item);
  // Pre-build the conformed `MarkItem` (shapes/prefs.ts) beside `item` when all fields fit `MarkItem` so `Output`
  // skips per-item `Derived` creation and `conformTy` on cold open and hot updates.
  const validSession = session === null || typeof session === "string";
  const validThread = thread === null || (Number.isInteger(thread) && thread >= 0);
  const validSeq = seq === null || (Number.isInteger(seq) && seq >= 0);
  const validLoginEnds = loginEnds === null || Number.isInteger(loginEnds);
  const validAt = Number.isInteger(at);
  if (validSession && validThread && validSeq && validLoginEnds && validAt) {
    const conformed: J = {
      kind,
      workspace,
      station,
      stationName,
      ...(typeof session === "string" ? { session } : {}),
      ...(thread !== null ? { thread } : {}),
      title,
      what,
      ...(seq !== null ? { seq } : {}),
      ...(failure !== null ? { failure } : {}),
      ...(login !== null ? { login } : {}),
      ...(loginEnds !== null ? { loginEnds } : {}),
      ...(options !== null ? { options: options.labels } : {}),
      ...(options?.details !== undefined ? { optionDetails: options.details } : {}),
      at,
    };
    shapedBeside(item, "MarkItem", Object.freeze(conformed));
  }
  if (isObject(sourceRow)) {
    rowItems.set(sourceRow, { workspace, station, stationName, kind, session, thread, title, text, what, at, seq, failure, login, loginEnds, options, item });
  }
  return item;
}

export type StationMarkSlice = {
  alert: number;
  wait: number;
  unread: number;
  mineAlert: number;
  mineWait: number;
  mineUnread: number;
  watchAlert: number;
  watchWait: number;
  watchUnread: number;
  freshAlert: number;
  freshWait: number;
  freshUnread: number;
  said: number;
  elsewhere: number;
  itemCount: number;
  itemTone: string | null;
  details: Derived<{ markedItems: J[]; unsentItems: J[] }>;
};

const mergeItemTone = (cur: string | null, kind: string): string =>
  kind === "alert" || cur === "alert" ? "alert" : kind === "wait" || cur === "wait" ? "wait" : "done";

export type StationMarkEntry = {
  name: string;
  derived: Derived<StationMarkSlice>;
};

// Keep the selection made while counting. Rows found only through the outbox go after all stations'
// marked rows on a tie. They have no RowMade and always have an unsent message.
type SelectedRow = {
  row: J;
  thread: number | null;
  made: RowMade | null;
  waits: boolean;
  unsent: J;
  tone: string;
  failure: string | null;
};

function stationItems(views: Views, id: string, address: string, stationName: string, selected: SelectedRow[]) {
  const markedItems: J[] = [];
  const unsentItems: J[] = [];
  for (const { row, thread, made, waits, unsent, tone, failure } of selected) {
    const asking = waits ? made : null;
    const card = asking?.card;
    const loginId = decisions.kind(card) === "login" ? str(get(card, "login")) : null;
    // Read the program and expiry inside the panel's computation so changes update it without recounting rows.
    const login = loginId !== null && unsent === undefined ? views.loginOf(address, loginId) : null;
    let text: string;
    let what: string;
    if (unsent !== undefined || made === null) [text, what] = unsentText(unsent);
    else if (loginId !== null) text = what = loginWords(login?.name ?? null);
    else [text, what] = rowText(row, made);
    const seq = tone === "done" ? get(get(row, "last"), "seq") : asking?.seq;
    const at = get(row, "lastActiveAt");
    const items = made === null ? unsentItems : markedItems;
    items.push(
      buildMarkItem(
        tone,
        id,
        address,
        stationName,
        get(row, "id") ?? null,
        thread,
        str(get(row, "title")) ?? "",
        text,
        what,
        typeof at === "number" ? at : 0,
        typeof seq === "number" ? seq : null,
        failure,
        loginId,
        typeof login?.ends === "number" ? login.ends : null,
        asking !== null && unsent === undefined ? rowOptions(asking) : null,
        row,
      ),
    );
  }
  return { markedItems, unsentItems };
}

function computeStationMark(
  views: Views,
  local: Local,
  id: string,
  address: string,
  stationName: string,
  stationPrefs: { lang: unknown; gone: string[] },
): StationMarkSlice {
  const { gone: goneList } = stationPrefs;
  const gone = goneList.length > 0 ? new Set(goneList) : null;
  const me = views.me(id);
  const failed = local.failedOutboxes(address);
  const unsentSaid = failed.size > 0 ? new Set<number>() : null;
  let alert = 0;
  let wait = 0;
  let unread = 0;
  let mineAlert = 0;
  let mineWait = 0;
  let mineUnread = 0;
  let watchAlert = 0;
  let watchWait = 0;
  let watchUnread = 0;
  let freshAlert = 0;
  let freshWait = 0;
  let freshUnread = 0;
  let said = 0;
  let elsewhere = 0;
  let itemTone: string | null = null;
  const selected: SelectedRow[] = [];
  const rows = views.markedOf(address);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (local.beingArchived(address, row)) continue;
    // (a chat an agent leads asks that agent: no person is told of it, counted or listed)
    if (decisions.led(row)) continue;
    const made = rowMade(address, row, me);
    const thread = get(row, "thread");
    const threadNum = typeof thread === "number" ? thread : null;
    // (words sent here settle no system card: its station keeps it waiting, and so do the badge and pending list)
    const cardSeq = typeof made.seq === "number" ? made.seq : 0;
    // (a card let go or closed here asks no more, of any kind, until its row says so: pion `card_settled`)
    const settled = made.asks && threadNum !== null && local.cardSettled(address, threadNum, cardSeq);
    const waits = made.asks && !settled && (made.system || !(threadNum !== null && local.answered(address, threadNum, cardSeq)));
    const unsent = threadNum !== null && failed.size > 0 ? failed.get(threadNum) : undefined;
    if (unsent !== undefined && unsentSaid !== null) unsentSaid.add(threadNum!);
    // A chat they silenced (`chat.mute`) wants them only for what asks them by name: a card or need of theirs, a
    // message of theirs that did not go. Its unread and its failures are not counted, on the badge or in 待处理 (its
    // own row still says them); notices.ts tells none of it.
    const muted = get(row, "muted") === true;
    const asked = unsent !== undefined ? "alert" : waits ? "wait" : muted ? null : made.tone;
    // a failure let go (忽略) wants them no more, here or in 待处理, until the chat fails again
    const failure = asked === "alert" && unsent === undefined ? made.failure : null;
    const tone = failure !== null && gone !== null && gone.has(failure) ? null : asked;
    const seen = get(row, "unread") !== true;
    const isMine = get(row, "mine") === true;
    if (tone === "alert") {
      alert++;
      if (isMine) mineAlert++;
      if (made.watch) watchAlert++;
      freshAlert++;
    } else if (tone === "wait") {
      wait++;
      if (isMine) mineWait++;
      if (made.watch) watchWait++;
      freshWait++;
    } else if (tone === "done") {
      unread++;
      if (isMine) mineUnread++;
      if (made.watch) watchUnread++;
      if (!seen) freshUnread++;
    }
    const byPerson = !seen && tone === "done" && made.byPerson;
    if (byPerson) said++;
    else if (made.block && !muted) elsewhere++;
    // 待处理 (`items`): its failures until they run again, are archived or let go, read or not (a chat read is still
    // broken: pengxiao, 2026-10-28), as the workspace's mark counts them; its cards and needs until answered or let go,
    // looked at or not (2026-11-16: one looked at and not answered left the list while the sidebar still counted it),
    // whatever the badge counts: what the badge counts is the app icon's number alone, and a card left out of it still
    // waits for its person (2026-12-09: turning off the badge's cards took them out of 待处理 too); its unread all the
    // same (已完成 lists them whatever the badge counts of them).
    if (tone === "alert" || tone === "wait" || (!seen && tone === "done")) {
      itemTone = mergeItemTone(itemTone, tone);
      selected.push({ row, thread: threadNum, made, waits, unsent, tone, failure });
    }
  }
  // (a chat whose message did not go and that asks nothing else, unread or not: not among those found by their columns)
  if (failed.size > 0) {
    for (const [thread, unsent] of failed) {
      if (unsentSaid !== null && unsentSaid.has(thread)) continue;
      const row = views.chatOfThread(address, thread);
      if (!isObject(row) || local.beingArchived(address, row) || decisions.led(row)) continue;
      alert++;
      if (get(row, "mine") === true) mineAlert++;
      if (present.rowWatch(arr(get(row, "agents"))) !== null) watchAlert++;
      freshAlert++;
      itemTone = "alert";
      selected.push({ row, thread, made: null, waits: false, unsent, tone: "alert", failure: null });
    }
  }
  return {
    alert,
    wait,
    unread,
    mineAlert,
    mineWait,
    mineUnread,
    watchAlert,
    watchWait,
    watchUnread,
    freshAlert,
    freshWait,
    freshUnread,
    said,
    elsewhere,
    itemCount: selected.length,
    itemTone,
    details: computed(() => stationItems(views, id, address, stationName, selected)),
  };
}

/// An item of 待处理 past the first that carry their answers (`decisions.QUICK_ITEMS`): the same without them, the same
/// object while the item is (as it is kept beside its row, its `MarkItem` beside it).
const withoutAnswers = new WeakMap<object, J>();
function withoutOptions(item: J): J {
  const kept = withoutAnswers.get(item);
  if (kept !== undefined) return kept;
  const { options: _o, optionDetails: _d, ...rest } = item;
  const out = Object.freeze(rest);
  const shaped = keptShape(item, "MarkItem");
  if (shaped !== undefined) {
    const { options: _s, optionDetails: _sd, ...shapedRest } = shaped as J;
    shapedBeside(out, "MarkItem", Object.freeze(shapedRest));
  }
  withoutAnswers.set(item, out);
  return out;
}

const itemUrgency = (item: J): number => (typeof item.login === "string" ? -1 : item.kind === "alert" ? 0 : item.kind === "wait" ? 1 : item.kind === "done" ? 2 : -1);

/// One workspace's mark (`marks`'s `workspaces[id]`), made of its own stations' memoized slices and `prefs`, what of the
/// prefs it reads (`prefsOf`). Views keeps it for the workspace (`markOf`): which workspace is shown is nothing of it.
export function workspaceMark(views: Views, local: Local, id: string, prefs: J, byStation?: Map<string, StationMarkEntry>, summary = false): J {
  work.workspaceMarks++;
  const meta = views.workspaceMeta(id);
  const name = meta.name;
  const look: { workspaceEmoji?: string; workspaceIcon?: string } = {
    ...(meta.emoji !== null ? { workspaceEmoji: meta.emoji } : {}),
    ...(meta.icon !== null ? { workspaceIcon: meta.icon } : {}),
  };
  const counts = new Counts();
  // The same of the lists the rail leads to besides the whole one (我参与的, 监控中).
  const mine = new Counts();
  const watching = new Counts();
  // Of those, the ones not looked at since they came to want them: what the badge counts.
  const fresh = new Counts();
  let said = 0;
  let elsewhere = 0;
  let itemCount = 0;
  let itemTone: string | null = null;
  const inboxState = views.inboxStateOf?.(id);
  const hasInboxState = inboxState !== undefined && (Object.keys(inboxState.dismissed).length > 0 || Object.keys(inboxState.snoozed).length > 0);
  const needDetails = !summary || hasInboxState;
  const items: J[] = [];
  const unsentTail: J[] = [];
  // (their addresses and names alone: not each one's link, which comes and goes: Views `stationsNamed`)
  const stations = views.stationsNamed(id);
  for (let i = 0; i < stations.length; i++) {
    const s = stations[i]!;
    let slice: StationMarkSlice;
    if (byStation !== undefined) {
      let entry = byStation.get(s.address);
      if (entry === undefined || entry.name !== s.name) {
        const addr = s.address;
        const stName = s.name;
        const pickStationPrefs = prefsOfStation(id, addr);
        entry = {
          name: stName,
          derived: computed(() => computeStationMark(views, local, id, addr, stName, views.prefsPart(pickStationPrefs))),
        };
        byStation.set(addr, entry);
      }
      slice = entry.derived.get();
    } else {
      const pickStationPrefs = prefsOfStation(id, s.address);
      slice = computeStationMark(views, local, id, s.address, s.name, views.prefsPart(pickStationPrefs));
    }
    counts.alert += slice.alert;
    counts.wait += slice.wait;
    counts.unread += slice.unread;
    mine.alert += slice.mineAlert;
    mine.wait += slice.mineWait;
    mine.unread += slice.mineUnread;
    watching.alert += slice.watchAlert;
    watching.wait += slice.watchWait;
    watching.unread += slice.watchUnread;
    fresh.alert += slice.freshAlert;
    fresh.wait += slice.freshWait;
    fresh.unread += slice.freshUnread;
    said += slice.said;
    elsewhere += slice.elsewhere;
    itemCount += slice.itemCount;
    if (slice.itemTone !== null) itemTone = mergeItemTone(itemTone, slice.itemTone);
    if (needDetails) {
      const { markedItems, unsentItems } = slice.details.get();
      for (let j = 0; j < markedItems.length; j++) items.push(markedItems[j]);
      for (let j = 0; j < unsentItems.length; j++) unsentTail.push(unsentItems[j]);
    }
  }
  if (byStation !== undefined && byStation.size > stations.length) {
    const active = new Set(stations.map((s) => s.address));
    for (const addr of byStation.keys()) if (!active.has(addr)) byStation.delete(addr);
  }
  if (needDetails) {
    for (let j = 0; j < unsentTail.length; j++) items.push(unsentTail[j]);
    if (!summary) {
      // A login waiting first (it ends by itself in minutes), then the most urgent, the latest first within.
      if (items.length > 1) items.sort((a, b) => itemUrgency(a) - itemUrgency(b) || b.at - a.at);
      // (the first `QUICK_ITEMS` answered in their rows carry their answers; those after, theirs left out)
      let quick = 0;
      for (let j = 0; j < items.length; j++) {
        if (items[j].options === undefined) continue;
        if (quick < decisions.QUICK_ITEMS) quick++;
        else items[j] = withoutOptions(items[j]);
      }
    }
  }
  const badge = badgeOf(prefs, fresh, said);
  // (its name and mark once, for 待处理's group of it: not on each of its items, 2026-11-16)
  const mark: J = {
    alert: counts.alert,
    unread: counts.unread,
    badge,
    items,
    // (the bell's count without the list: what is failed and what waits, never the unread)
    ...(summary ? { itemCount, ...(itemTone !== null ? { itemTone } : {}), actionCount: counts.alert + counts.wait } : {}),
    workspaceName: name,
    ...look,
  };
  if (counts.wait > 0) mark.wait = counts.wait;
  if (elsewhere > 0) mark.elsewhere = elsewhere;
  const tone = counts.tone();
  if (tone !== null) {
    mark.tone = tone;
    mark.label = counts.label();
  }
  if (mine.tone() !== null) mark.mineTone = mine.tone();
  if (watching.tone() !== null) mark.watchingTone = watching.tone();
  const chat = lastChat(prefs, id);
  if (chat !== null) mark.chat = chat;
  if (inboxState !== undefined) {
    const inboxOn = views.inboxEnabled?.() === true;
    const sysItems = inboxOn ? collectSystemInboxItems(views.systemInboxInputs(id)) : [];
    return applyInboxPhase2Mark(mark, inboxState, sysItems, prefs, views.nowMs(), summary);
  }
  return mark;
}

/// A workspace's mark with what the others have waiting (`others`, `othersLabel`: their most urgent and in words, as
/// the place where workspaces are switched shows them while it is the one shown), the same object while they and the
/// mark are as they were.
const withOthers = new WeakMap<object, { tone: string | null; label: string | null; muted: boolean; out: J }>();

/// Every workspace's mark (`workspaceMark`, each kept for its workspace), what the app's badge comes to, and in each
/// what the others have waiting. One value whichever workspace is shown, so the app holds it across a switch of
/// workspace: asked of the one shown (`workspace`), a new subscription at every switch went out whole (24.6 KB of the
/// real-size two, shaped again, 2.4 ms in Hermes on a Mac Studio before 大屏's list could be made) for the one field
/// that differed.
export function marks(views: Views, summary = false): Value {
  const { kinds } = views.prefsPart(marksPrefs);
  const ids = views.workspaceIds();
  const counts = new Counts();
  const made = ids.map((id) => {
    const mark = views.markOf(id, summary);
    counts.alert += mark.alert;
    counts.wait += mark.wait ?? 0;
    counts.unread += mark.unread;
    return mark;
  });
  const lang = current();
  const all: Record<string, J> = {};
  let total = 0;
  // workspaceIds lists each workspace once, including those whose badge is silenced.
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const mark = made[i];
    const others = new Counts(counts.alert - mark.alert, counts.wait - (mark.wait ?? 0), counts.unread - mark.unread);
    const tone = others.tone();
    const label = tone === null ? null : tr(lang, "core-views.marks.others", { label: others.labelIn(lang) });
    // (a workspace turned off on the notifications page adds nothing to the app's badge, and says so (`muted`) for
    // the bell and 待处理 to leave it out unless it is asked for; its own mark stays)
    const heard = views.heard(id);
    const muted = !heard;
    const was = withOthers.get(mark);
    let out: J = mark;
    if (was !== undefined && was.tone === tone && was.label === label && was.muted === muted) out = was.out;
    else if (tone !== null || muted) {
      out = { ...mark, ...(tone !== null ? { others: tone, othersLabel: label } : {}), ...(muted ? { muted: true } : {}) };
      withOthers.set(mark, { tone, label, muted, out });
    }
    if (heard) total += mark.badge;
    all[id] = out;
  }
  return { ok: { workspaces: all, badge: total, badgeKinds: kinds } };
}
