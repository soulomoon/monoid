// What the console shows, kept in this tab without the core: each operator list of still.fail cloud
// (`GET /v1/admin/<list>`) as it last answered, read while a page shows it (once at a time, again after a write that
// changed it or as the cloud says it changed), its last answer shown while the next is read. The pages' views are the
// found, filtered, sorted and counted from the lists they name (views/admin.ts), their times
// in words (time.ts), made again each minute while shown.
//
// A cloud that serves them is read a page at a time (pages.ts): the first page's counts (`overview`), a list's pages
// as far as shown (`page:<list>?<search>`, more read on as asked), and a user's or workspace's own (`users/<id>`,
// `workspaces/<id>`); each read again as the lists it rests on are told changed. A cloud from before answers none of
// them as such (a 404, a whole list): its whole lists are read instead, by that sign-in, till its socket opens again.
//
// What is kept is one sign-in's (auth.ts `session`): an account signed out, or signed in again, takes what was kept
// and asked for it with it, and an answer to the one before is dropped as it comes.
//
// What changed is told on the account's `/v1/events` socket (cloud/src/directory/admin.ts: `{ type: "admin", lists }`,
// `{ type: "relays" }`): nothing is polled; a socket that
// opens reads again what is shown, since nothing is replayed.
//
// Whose console it is: `/v1/admin/me`, which the cloud answers 404 to anyone else, and to a token it did not take, a
// call it limited or an account not let into the test channel too (cloud/src/api.ts): a 404 is asked of `/v1/me`
// before it is believed, which refreshes a token the cloud no longer takes and fails as what it is otherwise.
import { useEffect, useMemo, useSyncExternalStore } from "preact/compat";
import { admin as adminView, sources, type Topic, type Value } from "./views/admin.ts";
import { accessToken, accounts, onAccounts } from "./auth.ts";
import { ApiError, call, passing } from "./api.ts";
import { decorateTimes } from "./time.ts";
import { isOverviewCounts, isPage, overviewOf, PAGED, pagedView, pagesValue, userLists, workspaceLists, type OverviewCounts, type Page } from "./pages.ts";

export type { Topic } from "./views/admin.ts";

/** The operator lists the overview reads on clouds without pages. */
export const ADMIN_LISTS = ["users", "workspaces", "invite-codes", "feedback"];
/** A list whose refusal to the operator means it may be no longer: any but an item's own (a report's, `feedback/<id>`,
 * which a report gone answers 404 to). */
const whole = (list: string) => !list.includes("/") || list === "hub/load";

/** Reads begun, counted: what each began after. */
let begun = 0;

/**
 * Which of an operator's lists a write to `at` changes (test/admin-runtime.test.ts): a report's status its reports; a code its codes; someone pending, or one's leave to
 * make workspaces, the users and the workspaces; another user's mark the users; a workspace's change the workspaces and
 * the users. A path not known here reads them all.
 */
export function adminListsForWrite(at: string): string[] {
  if (at === "/v1/admin/me") return [];
  if (at.startsWith("/v1/admin/keys")) return [];
  if (at.startsWith("/v1/admin/hub")) return [];
  if (at.startsWith("/v1/admin/feedback")) return ["feedback"];
  if (at.startsWith("/v1/admin/invite-codes")) return ["invite-codes"];
  if (at.startsWith("/v1/admin/pending")) return ["users", "workspaces"];
  if (at.startsWith("/v1/admin/users/")) return at.endsWith("/may-create") ? ["users", "workspaces"] : ["users"];
  if (at.startsWith("/v1/admin/workspaces")) return ["workspaces", "users"];
  return ADMIN_LISTS;
}

/** The first wait before a failed read or a dropped socket is tried again; doubling to a minute (sync/cloud.ts). */
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** A socket that heard nothing this long is opened again (sync/cloud.ts SOCKET_IDLE_MS); a ping every 25 s keeps it. */
const IDLE_MS = 2 * 25_000 + 10_000;
const PING_MS = 25_000;

/** Which sign-in of `sub` is signed in now (auth.ts `session`); null where it is not signed in. */
function instanceOf(sub: string): string | null {
  const a = accounts()?.find((x) => x.sub === sub);
  return a ? `${sub}\u0000${a.session}` : null;
}

type Entry = {
  instance: string;
  sub: string;
  list: string;
  value: unknown;
  error: ApiError | null;
  reading: Promise<void> | null;
  again: boolean;
  /** Changed since it was read (or its last read failed): read again as it is next shown. */
  stale: boolean;
  shown: number;
  wait: number;
  retry: ReturnType<typeof setTimeout> | null;
  /** How many times it was told it changed; a read begun at `wanted` answers the waits up to it. */
  wanted: number;
  waits: { epoch: number; done: () => void }[];
  /** A refusal of it already asked about (`reprobe`): not asked again till it is read. */
  asked: boolean;
  /** `wanted` as the read under way began. */
  readingEpoch: number;
  /** The read begun last, by `begun` (a socket opening reads again what was begun before it). */
  begun: number;
  /** A list's pages: how many rows are shown, and whether the next read reads on from the last page (more asked). */
  want: number;
  extend: boolean;
  /** `wanted` as the last read from the first page began (reading on from a page never answers a change told). */
  fullEpoch: number;
  /** When it was last read (ms), and, of the codes' pages, when one of them shown open is no longer (ms). */
  readAt: number;
  expires: number | null;
};

const entries = new Map<string, Entry>();
const keyOf = (instance: string, list: string) => `${instance}\u0001${list}`;

// Every change of anything kept, one count: what draws re-reads its view when it moves.
let version = 0;
const watchers = new Set<() => void>();
function changed(): void {
  version++;
  for (const f of [...watchers]) f();
}
const onChange = (f: () => void) => { watchers.add(f); return () => { watchers.delete(f); }; };

/** What is kept, its count: moved by every change (for `useSyncExternalStore`). */
export const storeVersion = (): number => version;

function entry(sub: string, list: string): Entry {
  const instance = instanceOf(sub) ?? `${sub}\u0000?`;
  const key = keyOf(instance, list);
  let e = entries.get(key);
  if (!e) {
    e = { instance, sub, list, value: undefined, error: null, reading: null, again: false, stale: false, shown: 0, wait: RETRY_MS, retry: null, wanted: 0, waits: [], asked: false, readingEpoch: 0, begun: 0, want: STEP, extend: false, fullEpoch: 0, readAt: 0, expires: null };
    entries.set(key, e);
  }
  return e;
}

const current = (e: Entry) => entries.get(keyOf(e.instance, e.list)) === e;

// ── what a cloud that serves them is read by (pages.ts) ────────────────────

/** The rows a list's page shows first, and its pages read on by. */
const STEP = 50;
/** The most rows one page holds (cloud/src/directory/admin-pages.ts PAGE_MOST). */
const PAGE_MOST = 200;
type Kind = "overview" | "pages" | "items";
/** By sign-in, whether its cloud said it serves these (`/v1/admin/me` `pages`: true; answered without it: false; not
 * known, its `/v1/admin/me` refused and `/v1/me` asked: none). Only a cloud known not to is read whole on a 404. */
const serving = new Map<string, boolean>();
const serves = (e: Entry) => serving.get(e.instance) === true;
/** By sign-in, the reads its cloud answered as a cloud from before them does: their whole lists read instead. */
const older = new Map<string, Set<Kind>>();
const fromBefore = (sub: string, kind: Kind): boolean => {
  const instance = instanceOf(sub);
  return instance !== null && (older.get(instance)?.has(kind) ?? false);
};
function seenBefore(e: Entry, kind: Kind): void {
  const set = older.get(e.instance) ?? new Set<Kind>();
  set.add(kind);
  older.set(e.instance, set);
}

/** A list's pages as one search, filter and sort ask them. */
export function pageKey(list: string, topic: Record<string, unknown>): string {
  const p = new URLSearchParams();
  if (typeof topic.query === "string" && topic.query !== "") p.set("q", topic.query);
  if (typeof topic.filter === "string" && topic.filter !== "") p.set("filter", topic.filter);
  if (typeof topic.sort === "string" && topic.sort !== "") p.set("sort", topic.sort);
  return `page:${list}?${p}`;
}
const pageList = (key: string) => key.slice("page:".length, key.indexOf("?"));
const itemOf = (list: string) => /^(users|workspaces)\/[^/]+$/.exec(list)?.[1] ?? null;
/** Kept, read again as told (not each time shown): the whole lists, the first page's counts, a list's pages. */
const kept = (list: string) => ADMIN_LISTS.includes(list) || list === "overview" || list.startsWith("page:");
/** The whole lists what is read of a page rests on: told one changed, it is read again. */
function restsOn(list: string): string[] {
  if (list === "overview") return ADMIN_LISTS;
  if (list.startsWith("page:")) return [pageList(list)];
  const item = itemOf(list);
  if (item === "users") return ["users", "workspaces", "invite-codes"];
  if (item === "workspaces") return ["workspaces", "users"];
  return [];
}

/** A list's pages read, and when a code each said open is no longer (ms, of the clock as it was asked: undefined where
 * the cloud said nothing of it, a cloud from before). */
type Pages = { pages: Page[]; expiresAt: (number | null | undefined)[] };
const rowsIn = (list: string, pages: Page[]) => pages.reduce((n, p) => n + (PAGED[list as keyof typeof PAGED] ?? []).reduce((m, k) => m + (Array.isArray(p[k]) ? (p[k] as unknown[]).length : 0), 0), 0);
/** A cloud from before answered a page with its whole list. */
const NOT_PAGES = Symbol("not pages");

/**
 * A list's pages read (`e.list`): from the first, as many rows as are shown (`want`) and as were read, a page of up to
 * PAGE_MOST at a time; or on from the last page read (more shown: `extend`).
 */
async function readPages(sub: string, e: Entry, extend: boolean, again = true): Promise<Pages | typeof NOT_PAGES> {
  const list = pageList(e.list);
  const held = (e.value as Pages | undefined)?.pages ?? [];
  const pages = extend ? [...held] : [];
  // (each page's own, kept as more are read on: a page read later never puts off when an earlier one's code expires)
  const expiresAt: Pages["expiresAt"] = extend ? [...((e.value as Pages | undefined)?.expiresAt ?? held.map(() => undefined))] : [];
  let got = rowsIn(list, pages);
  // (as many as are shown now, asked again after each page: a page let go of, or shown fewer, reads no more)
  const want = () => Math.max(e.want, extend ? 0 : rowsIn(list, held), STEP);
  let cursor = extend ? (held.at(-1)?.next_cursor ?? null) : null;
  if (extend && cursor === null) return { pages, expiresAt };
  const search = e.list.slice(e.list.indexOf("?") + 1);
  for (;;) {
    const p = new URLSearchParams(search);
    p.set("limit", String(Math.min(PAGE_MOST, Math.max(1, want() - got))));
    if (cursor) p.set("cursor", cursor);
    const asked = Date.now();
    const page = await call(sub, "GET", `/v1/admin/${list}?${p}`);
    if (!isPage(page)) return NOT_PAGES;
    pages.push(page);
    expiresAt.push(!("next_expiry" in page) ? undefined : typeof page.next_expiry === "number" ? asked + Math.max(0, (page.next_expiry - page.now) * 1000) : null);
    const rows = rowsIn(list, [page]);
    got += rows;
    if (!page.has_more || !page.next_cursor || rows === 0 || got >= want() || !current(e) || e.shown === 0) break;
    cursor = page.next_cursor;
  }
  // Read on to the end and not as many as the cloud counts: one not read moved before the cursor meanwhile, or one read
  // left the list (a code expired). Read again from the first, once.
  const last = pages.at(-1)!;
  const read = Object.values(pagesValue(list as never, pages)).reduce((n, rows) => n + rows.length, 0);
  if (pages.length > 1 && again && !last.has_more && read !== last.total && current(e) && e.shown > 0) return readPages(sub, e, false, false);
  return { pages, expiresAt };
}

/** A list's pages shown, `rows` of them: read on where fewer are read and more there are. */
export function wantRows(sub: string, list: string, rows: number): void {
  const e = entry(sub, list);
  e.want = Math.max(rows, 1);
  const pages = (e.value as Pages | undefined)?.pages;
  if (!pages || rowsIn(pageList(list), pages) >= e.want || !pages.at(-1)?.has_more) return;
  // (a read under way reads on as far as is shown after each page, and once more after it where it fell short)
  if (e.reading) return;
  e.extend = true;
  void read(sub, list);
}

/** The waits a read begun at `epoch` answers. */
function settle(e: Entry, epoch: number, all = false): void {
  const left: Entry["waits"] = [];
  for (const w of e.waits) (all || w.epoch <= epoch ? w.done() : left.push(w));
  e.waits = left;
}

/** Reads `list` as `sub`: once at a time; asked again meanwhile, once more after. */
export function read(sub: string, list: string): Promise<void> {
  const e = entry(sub, list);
  if (e.reading) {
    e.again = true;
    return e.reading;
  }
  // (a retry waiting is this read's now: what it answers sets the next wait, if any)
  if (e.retry) {
    clearTimeout(e.retry);
    e.retry = null;
  }
  // (more of a list's pages read on from its last only where nothing was told since it was read from its first: a change
  // told is read from the first, as far as is shown, and only that answers what waits on it)
  const extend = e.extend && e.value !== undefined && e.list.startsWith("page:") && !e.stale && e.wanted === e.fullEpoch;
  e.extend = false;
  // (a time the cloud said, passed, is this read's: what it answers says the next; failing, it is not read again for it)
  if (!extend && e.expires !== null && Date.now() >= e.expires) e.expires = null;
  e.stale = false;
  const epoch = extend ? e.fullEpoch : e.wanted;
  e.readingEpoch = epoch;
  e.begun = ++begun;
  // (whether it was read, and how many of a list's rows were read before: a list's pages are read on after a read only
  // where it read more and more are shown, never after a failure, which waits as a failure does)
  let ok = false;
  const before = list.startsWith("page:") ? rowsIn(pageList(list), (e.value as Pages | undefined)?.pages ?? []) : 0;
  const reading = (async () => {
    try {
      const asked = Date.now();
      const value = list.startsWith("page:") ? await readPages(sub, e, extend) : await call(sub, "GET", `/v1/admin/${list}`);
      // (an answer for a sign-in that is no longer this one's: dropped)
      if (!current(e)) return;
      // (a cloud from before: its whole lists read instead; one that serves them answered wrong)
      if (value === NOT_PAGES || (list === "overview" && !isOverviewCounts(value))) {
        if (serves(e)) throw new ApiError("invalid_response", "invalid_response");
        return seenBefore(e, value === NOT_PAGES ? "pages" : "overview");
      }
      e.value = value;
      e.error = null;
      e.readAt = Date.now();
      if (!extend) e.fullEpoch = epoch;
      // (read again as what it counts by the clock next changes: a cloud from before says when only of codes)
      if (list.startsWith("page:")) e.expires = expiresOf(value as Pages, list.startsWith("page:invite-codes?"));
      else if (list === "overview") e.expires = expiryAt(value as OverviewCounts, asked);
      ok = true;
      e.wait = RETRY_MS;
      e.asked = false;
    } catch (error) {
      if (!current(e)) return;
      const err = error instanceof ApiError ? error : new ApiError("network", String(error));
      // A read a cloud from before does not serve (its 404 says no code), to its operator: its whole lists instead.
      const kind: Kind | null = list === "overview" ? "overview" : itemOf(list) !== null ? "items" : null;
      if (kind !== null && err.status === 404 && err.code === "http_404" && operators.get(e.instance) === "yes") {
        if (serving.get(e.instance) === false) return seenBefore(e, kind);
        // (not known to serve them, or known to: whose console it is, and what it serves, asked again; read again then)
        if (!e.asked) {
          e.asked = true;
          void reprobe(sub);
        }
      }
      // One gone (a user, a workspace): said so, what was read of it before no longer shown.
      if (itemOf(list) !== null && (err.code === "user_not_found" || err.code === "workspace_not_found")) {
        e.value = undefined;
        e.error = err;
        return;
      }
      e.stale = true;
      // (what was read before stays shown; a failure is said only where nothing is)
      if (e.value === undefined) e.error = err;
      // A list refused to the operator: whether it still is, asked once (again only once it is read, or the asking failed).
      if ((err.status === 403 || err.status === 404) && whole(list) && operators.get(e.instance) === "yes" && !e.asked) {
        e.asked = true;
        void reprobe(sub);
      }
      // A whole list that failed for a while is read again while it is shown.
      if (kept(list) && passing(err) && e.shown > 0 && !e.retry) {
        // (as long as the cloud said, where it said: a 429's Retry-After)
        const wait = err.retryAfterMs ?? e.wait;
        if (err.retryAfterMs === undefined) e.wait = Math.min(e.wait * 2, RETRY_MAX_MS);
        e.retry = setTimeout(() => { e.retry = null; if (e.shown > 0 && current(e)) void read(sub, list); }, wait); // timer: a retry after a failure, with a backoff
      }
    }
  })().finally(() => {
    e.reading = null;
    settle(e, epoch);
    changed();
    if (e.list.startsWith("page:")) {
      // A list's pages no longer shown are let go of, read no more; shown, read again where told meanwhile, or read on
      // where fewer are read than are shown now and more there are.
      if (e.shown === 0 || !current(e)) {
        e.again = false;
        if (current(e)) forget(e);
        else settle(e, 0, true);
        return;
      }
      const pages = (e.value as Pages | undefined)?.pages;
      const rows = pages ? rowsIn(pageList(list), pages) : 0;
      if (ok && !e.again && pages && rows > before && rows < e.want && pages.at(-1)?.has_more) {
        e.extend = true;
        e.again = true;
      }
    }
    if (e.again) {
      e.again = false;
      if (current(e)) void read(sub, list);
      else settle(e, 0, true);
    }
  });
  e.reading = reading;
  changed();
  return reading;
}

/**
 * `list` (or, ending in "/", every list under it) changed for `sub`: read again where shown, the rest when next shown.
 * Answers once each shown one was read by a read begun after this (one under way when told is not enough).
 */
export function told(sub: string, list: string): Promise<void> {
  return toldMany(sub, [list]);
}

/** `told` of several lists at once: each read again once, however many of them it rests on. */
export function toldMany(sub: string, lists: string[]): Promise<void> {
  const instance = instanceOf(sub);
  const reads: Promise<void>[] = [];
  for (const e of entries.values()) {
    if (e.instance !== instance || !lists.some((list) => e.list === list || (list.endsWith("/") && e.list.startsWith(list)) || restsOn(e.list).includes(list))) continue;
    const epoch = ++e.wanted;
    if (e.shown > 0) {
      reads.push(new Promise<void>((done) => e.waits.push({ epoch, done })));
      void read(sub, e.list);
    } else e.stale = true;
  }
  return Promise.all(reads).then(() => undefined);
}

/** What a write as `sub` (`method` on `at`) changed, read again: the lists it changes waited on, the pages read only
 * while shown (a report's own, the keys, the Hub, the operators' changes, the relays) told (sync/cloud.ts afterWrite). */
export async function afterWrite(sub: string, method: string, at: string): Promise<void> {
  const waited: Promise<void>[] = [];
  if (at.startsWith("/v1/admin/relays/")) void told(sub, "relays");
  else if (at.startsWith("/v1/admin/")) {
    waited.push(toldMany(sub, adminListsForWrite(at)));
    const also = [
      ...(at.startsWith("/v1/admin/feedback") ? ["feedback/"] : []),
      ...(at.startsWith("/v1/admin/keys") ? ["keys"] : []),
      ...(at.startsWith("/v1/admin/hub") || (at.startsWith("/v1/admin/workspaces/") && at.endsWith("/hub")) ? ["hub"] : []),
    ];
    if (also.length > 0) void toldMany(sub, also);
  }
  if (at.startsWith("/v1/admin/") && at !== "/v1/admin/me" && method !== "GET") void told(sub, "audit");
  await Promise.all(waited);
}

/** Shows `list` of `sub`: read now unless it is held and current (a page read only while shown: read again as it is
 * shown again, its last answer shown meanwhile); returns how to stop. */
export function show(sub: string, list: string): () => void {
  const e = entry(sub, list);
  e.shown++;
  // (a read under way begun before it was told it changed: once more after it)
  if (e.reading) { if (e.wanted > e.readingEpoch || e.stale) e.again = true; }
  else if (e.value === undefined || e.stale || (e.shown === 1 && (!kept(list) || due(e)))) void read(sub, list);
  return () => {
    e.shown--;
    if (e.shown === 0 && e.retry) {
      clearTimeout(e.retry);
      e.retry = null;
      // (its failure not read past: read again as it is next shown)
      e.stale = true;
    }
    // (a list's pages of a search no longer shown: let go of, as its read ends if one is under way)
    if (e.shown === 0 && list.startsWith("page:") && !e.reading && current(e)) forget(e);
  };
}

/** A list read again as it is shown again, or as the minute turns while shown, though nothing was told: the first
 * page's counts a minute after (what they count of the times goes on), a code's page past a code shown open expiring. */
const due = (e: Entry) => (e.list === "overview" && Date.now() - e.readAt > 60_000) || (e.expires !== null && Date.now() >= e.expires);

/** When what a list counts or shows by the clock next holds otherwise (ms: a code open now no longer, someone a week
 * since seen): the list read again then, as the minute turns. As the cloud says (`next_expiry`, of its own clock: of a
 * row not shown too), else, of a cloud from before, of the codes read (`codes`), of other lists never. */
function expiresOf({ pages, expiresAt }: Pages, codes: boolean): number | null {
  // (the first of each page's own: one expiring after the first page came is not forgotten by a later page saying none)
  let at: number | null = null;
  let said = false;
  for (const when of expiresAt) {
    if (when === undefined) continue;
    said = true;
    if (when !== null && (at === null || when < at)) at = when;
  }
  return said ? at : codes ? expiresNext(pages) : null;
}

/** When the first page's counts by the clock next change (ms, of this clock as it was asked at `asked`); never, as a
 * cloud from before says nothing of it (read again a minute after as it is shown again: `due`). */
const expiryAt = (o: OverviewCounts, asked: number): number | null =>
  typeof o.next_expiry === "number" ? asked + Math.max(0, (o.next_expiry - o.now) * 1000) : null;

function expiresNext(pages: Page[]): number | null {
  let next: number | null = null;
  const now = Date.now();
  for (const p of pages) {
    for (const c of Array.isArray(p.codes) ? (p.codes as Record<string, unknown>[]) : []) {
      const at = typeof c.expires_at === "number" ? c.expires_at * 1000 : null;
      if (at === null || at <= now || c.used_at || c.revoked_at || c.used_by) continue;
      if (next === null || at < next) next = at;
    }
  }
  return next;
}

/** What is kept of one list let go of (its waits answered). */
function forget(e: Entry): void {
  if (e.retry) clearTimeout(e.retry);
  settle(e, 0, true);
  entries.delete(keyOf(e.instance, e.list));
}

/** What a view reads of a list: its answer, its failure, or nothing yet. */
function valueOf(sub: string, list: string): Value | undefined {
  const instance = instanceOf(sub);
  const e = instance === null ? undefined : entries.get(keyOf(instance, list));
  if (!e) return undefined;
  if (e.value !== undefined) return { ok: e.value };
  if (e.error) return { err: e.error };
  return undefined;
}

/** All that is kept of a sign-in let go of: its lists (their retries stopped, their waits answered) and its answer. */
function drop(instance: string): void {
  for (const [key, e] of entries) {
    if (e.instance !== instance) continue;
    if (e.retry) clearTimeout(e.retry);
    settle(e, 0, true);
    entries.delete(key);
  }
  operators.delete(instance);
  older.delete(instance);
  serving.delete(instance);
  asking.delete(instance);
  const r = recovering.get(instance);
  if (r?.timer) clearTimeout(r.timer);
  recovering.delete(instance);
}

/** What is kept of a sign-in that is no longer one let go of (signed out, or signed in again). */
function followAccounts(): () => void {
  return onAccounts(() => {
    const live = new Set((accounts() ?? []).map((a) => `${a.sub}\u0000${a.session}`));
    const gone = new Set([...entries.values()].map((e) => e.instance).concat([...operators.keys()]).filter((i) => !live.has(i) && !i.endsWith("\u0000?")));
    if (gone.size === 0) return;
    for (const instance of gone) drop(instance);
    changed();
  });
}
let unfollow = followAccounts();

// ── whether an account is the console's operator ─────────────────────────

type Known = "yes" | "no";
const operators = new Map<string, Known>();
/** The one ask of each sign-in under way (never two at once): `fresh`, asked again since it began, so what it began
 * with decides nothing and it asks once more. */
type Asking = { answer: Promise<Known>; fresh: boolean };
const asking = new Map<string, Asking>();
/** A sign-in whose ask failed for a while (limited, down) as its console shows: asked again once it may pass. */
const recovering = new Map<string, { timer: ReturnType<typeof setTimeout> | null; wait: number }>();
/** The waits before an account not known yet is asked again after a failure that may pass. */
let AGAIN_MS = [1000, 2500];

/** Tests: those waits. */
export function setAgainForTests(ms: number[]): void {
  AGAIN_MS = ms;
}

/** Whether `sub` is the console's operator, as `/v1/admin/me` answered (undefined: not known yet). */
export const operator = (sub: string): Known | undefined => {
  const instance = instanceOf(sub);
  return instance === null ? undefined : operators.get(instance);
};

/** What `/v1/admin/me` said its cloud serves: pages, its whole lists read no more instead (a cloud updated since). */
function servesOf(sub: string, me: { pages?: unknown }): void {
  const instance = instanceOf(sub);
  if (instance === null) return;
  serving.set(instance, me.pages === true);
  if (me.pages === true && older.delete(instance)) changed();
}

/**
 * `/v1/admin/me` once. Its 404 (or 403) is asked of `/v1/me`, which says `operator` itself (a cloud from before does
 * not: then a token refreshed on the way is asked of /v1/admin/me again, one that was not believed), and fails as
 * what it is otherwise (limited, down, signed out).
 */
async function whose(sub: string): Promise<Known> {
  let used = "";
  try {
    servesOf(sub, await call<{ pages?: unknown }>(sub, "GET", "/v1/admin/me", undefined, (token) => { used = token; }));
    return "yes";
  } catch (e) {
    const status = (e as ApiError).status;
    if (status !== 404 && status !== 403) throw e;
  }
  let after = "";
  const me = await call<{ operator?: unknown }>(sub, "GET", "/v1/me", undefined, (token) => { after = token; });
  if (typeof me.operator === "boolean") return me.operator ? "yes" : "no";
  if (after === used) return "no";
  try {
    servesOf(sub, await call<{ pages?: unknown }>(sub, "GET", "/v1/admin/me"));
    return "yes";
  } catch (e) {
    const status = (e as ApiError).status;
    if (status === 404 || status === 403) return "no";
    throw e;
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)); // timer: a retry after a failure, with a backoff

/**
 * Whose console it is, asked once at a time for each sign-in (`fresh`: something since the ask under way began says
 * to ask again, as a socket opening again does; a list refused meanwhile does not). Its answer, while the sign-in is
 * still the account's: no, and what was kept of it goes; yes, and every list shown that was refused or failed is read
 * again. A failure: not known yet, asked twice more and then said (the console says it cannot reach the cloud); known
 * to be the operator, a failure that may pass is asked again once it may have (a 429's Retry-After), the lists then.
 */
function ask(sub: string, fresh: boolean): Promise<Known> {
  const instance = instanceOf(sub);
  if (instance === null) return Promise.reject(new ApiError("signed_out", "signed out", 401));
  const under = asking.get(instance);
  if (under) {
    if (fresh) under.fresh = true;
    return under.answer;
  }
  const state: Asking = { answer: Promise.resolve<Known>("no"), fresh: false };
  state.answer = (async () => {
    for (let i = 0; ; ) {
      state.fresh = false;
      let known: Known;
      try {
        known = await whose(sub);
      } catch (e) {
        const err = e as ApiError;
        if (instanceOf(sub) !== instance) throw e;
        if (state.fresh) continue;
        if (operators.get(instance) === undefined && passing(err) && i < AGAIN_MS.length) {
          await pause(Math.min(err.retryAfterMs ?? AGAIN_MS[i]!, 30_000));
          i++;
          continue;
        }
        // (a refusal seen meanwhile may ask again; the console, known to be the operator's, is asked again by itself)
        for (const entry of entries.values()) if (entry.instance === instance) entry.asked = false;
        if (operators.get(instance) === "yes" && passing(err)) recover(sub, instance, err);
        throw e;
      }
      if (instanceOf(sub) !== instance) return known;
      // (asked again since it began: what it answered was asked too soon to decide)
      if (state.fresh) continue;
      recovering.delete(instance);
      if (known === "no") drop(instance);
      operators.set(instance, known);
      if (known === "yes") for (const e of entries.values()) if (e.instance === instance && e.shown > 0 && (e.stale || e.error !== null)) void read(sub, e.list);
      changed();
      return known;
    }
  })().finally(() => { if (asking.get(instance) === state) asking.delete(instance); });
  asking.set(instance, state);
  return state.answer;
}

/** The operator's ask failed with what may pass: asked again once it may have (its Retry-After, else a doubling wait
 * to a minute), while anything of the sign-in is shown. */
function recover(sub: string, instance: string, error: ApiError): void {
  let r = recovering.get(instance);
  if (!r) recovering.set(instance, (r = { timer: null, wait: RETRY_MS }));
  if (r.timer) return;
  const wait = error.retryAfterMs ?? r.wait;
  r.wait = Math.min(r.wait * 2, RETRY_MAX_MS);
  const it = r;
  it.timer = setTimeout(() => { // timer: a retry after a failure, with a backoff (a 429's Retry-After)
    it.timer = null;
    if (instanceOf(sub) !== instance || recovering.get(instance) !== it) return;
    if ([...entries.values()].some((e) => e.instance === instance && e.shown > 0)) void ask(sub, false).catch(() => undefined);
    else {
      // (nothing shown any more: nothing asked; a refusal as a list is shown again asks, as from the first wait)
      for (const e of entries.values()) if (e.instance === instance) e.asked = false;
      recovering.delete(instance);
    }
  }, wait);
}

/** Asks once for every caller (a failure that may pass asked twice more, then said); answered, kept. */
export function probe(sub: string): Promise<Known> {
  const instance = instanceOf(sub);
  const known = instance === null ? undefined : operators.get(instance);
  return known ? Promise.resolve(known) : ask(sub, false);
}

/**
 * Whose console it is asked again: a list refused (joining an ask under way: one for all of them), or `fresh` (the
 * socket opened again: an ask begun before it asks once more). A write is never made again by this.
 */
export function reprobe(sub: string, fresh = false): Promise<void> {
  const instance = instanceOf(sub);
  const cooling = instance === null ? undefined : recovering.get(instance);
  // (waiting out a limit, or a failure: a list refused meanwhile waits for that ask; the socket opening again asks now)
  if (cooling?.timer) {
    if (!fresh) return Promise.resolve();
    clearTimeout(cooling.timer);
    cooling.timer = null;
  }
  return ask(sub, fresh).then(() => undefined, () => undefined);
}

/** `sub` is the operator (a socket or a list said so) or is not. */
export function knownOperator(sub: string, answer: Known): void {
  const instance = instanceOf(sub);
  if (instance === null || operators.get(instance) === answer) return;
  operators.set(instance, answer);
  changed();
}

// ── the views ─────────────────────────────────────────────────────────────

/** A user's or a workspace's own read (`users/<id>`, `workspaces/<id>`). */
const itemKey = (list: string, id: unknown) => `${list}/${encodeURIComponent(String(id))}`;

/** A view's lists: read a page at a time where the cloud serves it (pages.ts), else the lists the views name
 * (views/admin.ts `sources`); a list is its own. */
export function listsOf(topic: Topic): string[] {
  const list = String(topic.list);
  if (topic.topic === "admin") return [list];
  if (topic.topic === "adminOverview" && !fromBefore(topic.account, "overview")) return ["overview"];
  if (topic.topic === "adminList" && PAGED[list as keyof typeof PAGED] && !fromBefore(topic.account, "pages")) return [pageKey(list, topic)];
  if (topic.topic === "adminItem" && (list === "users" || list === "workspaces") && !fromBefore(topic.account, "items")) return [itemKey(list, topic.id)];
  return sources(topic).map((s) => String(s.list));
}

/** A view made of what is read a page at a time (pages.ts), as the console makes it of the whole lists; null where the
 * view is not one of these, or its cloud is one from before them. */
function pagedOf(topic: Topic, nowMs: number, offset: number): Value | undefined | null {
  const [sub, list] = [topic.account, String(topic.list)];
  const [key] = listsOf(topic);
  if (topic.topic === "adminOverview" && key === "overview") {
    const v = valueOf(sub, key);
    return v === undefined || "err" in v ? v : { ok: overviewOf(v.ok as never, offset) };
  }
  if (topic.topic === "adminList" && key?.startsWith("page:")) {
    const v = valueOf(sub, key);
    if (v === undefined || "err" in v) return v;
    const pages = (v.ok as Pages).pages;
    const last = pages.at(-1);
    if (!last) return undefined;
    const read = (_: string, l: string): Value | undefined => (l === list ? { ok: pagesValue(list as never, pages) } : undefined);
    const made = adminView({ topic: "adminList", account: sub, list, query: "", sort: last.sort, ...(topic.limit !== undefined ? { limit: topic.limit } : {}) }, read, nowMs, offset);
    return made === undefined || "err" in made ? made : { ok: pagedView(made.ok as never, last) };
  }
  if (topic.topic === "adminItem" && key !== undefined && itemOf(key) !== null) {
    const v = valueOf(sub, key);
    if (v === undefined) return undefined;
    // (one not there: the detail view says so of lists without it)
    const gone = "err" in v && (v.err.code === "user_not_found" || v.err.code === "workspace_not_found");
    if ("err" in v && !gone) return v;
    const lists: Record<string, unknown> | null = gone
      ? { users: { users: [], pending: [] }, workspaces: { workspaces: [] }, "invite-codes": { codes: [] } }
      : list === "users" ? userLists((v as { ok: unknown }).ok) : workspaceLists((v as { ok: unknown }).ok);
    if (lists === null) return { err: new ApiError("invalid_response", "invalid_response") };
    return adminView(topic, (_, l) => (l in lists ? { ok: lists[l] } : undefined), nowMs, offset);
  }
  return null;
}

/** What a view shows now: its times in words for now. */
export function viewOf<T>(topic: Topic, nowMs = Date.now()): { value: T | undefined; error: ApiError | null } {
  const offset = -new Date(nowMs).getTimezoneOffset();
  const paged = topic.topic === "admin" ? null : pagedOf(topic, nowMs, offset);
  const made = topic.topic === "admin"
    ? valueOf(topic.account, String(topic.list))
    : paged !== null ? paged : adminView(topic, valueOf, nowMs, offset);
  if (made === undefined) return { value: undefined, error: null };
  if ("err" in made) {
    const error = made.err;
    // (an account not known yet to be the operator: its refusal is not said as a failure, the console says whose it is)
    if ((error.status === 401 || error.status === 403 || error.status === 404) && operator(topic.account) !== "yes") return { value: undefined, error: null };
    return { value: undefined, error };
  }
  return { value: decorateTimes(made.ok, nowMs, offset) as T, error: null };
}

// Times in words move on each minute while anything is shown: every view made again at the minute's turn.
let ticking: ReturnType<typeof setTimeout> | null = null;
let showing = 0;
function tick(): void {
  ticking = setTimeout(() => { minute(); tick(); }, 60_000 - (Date.now() % 60_000) + 50); // timer: the minute turns (times said in words), this tab's clock alone
}

/** The minute turned: every view made again, and a page read again where what it counts by the clock changed: once
 * for each time the cloud said (what that read answers says the next), never over a failure's wait (its backoff, a
 * 429's Retry-After: that read stands for it). */
export function minute(): void {
  for (const e of entries.values()) {
    if (e.shown === 0 || e.reading || e.retry || e.expires === null || Date.now() < e.expires) continue;
    e.expires = null;
    void read(e.sub, e.list);
  }
  changed();
}

/** What is kept, drawn again as it changes (the words loaded too: `refreshViews`). */
export function useStoreVersion(): number {
  return useSyncExternalStore(onChange, storeVersion, storeVersion);
}

/** Every view made again (the words of another language came). */
export const refreshViews = (): void => changed();

/** A view of the console, drawn again as what it is made of changes and as the minute turns. */
export function useView<T>(topic: Topic): { value: T | undefined; error: ApiError | null } {
  const key = JSON.stringify(Object.entries(topic).sort(([a], [b]) => (a < b ? -1 : 1)));
  const at = useStoreVersion();
  // (made again as its cloud is found to be one from before: its whole lists then)
  const lists = listsOf(topic);
  // (shown by the lists it rests on: another sort, page or range of the same lists asks nothing again, but where they
  // are read a page at a time, another search, filter or sort)
  const listsKey = `${topic.account}\u0000${lists.join("\u0001")}`;
  const rows = topic.topic === "adminList" && typeof topic.limit === "number" ? topic.limit : STEP;
  useEffect(() => {
    for (const list of lists) if (list.startsWith("page:")) wantRows(topic.account, list, rows);
  }, [listsKey, rows]);
  useEffect(() => {
    const stops = lists.map((list) => show(topic.account, list));
    if (showing++ === 0) tick();
    return () => {
      for (const stop of stops) stop();
      if (--showing === 0 && ticking) {
        clearTimeout(ticking);
        ticking = null;
      }
    };
  }, [listsKey]);
  return useMemo(() => viewOf<T>(topic), [key, at]);
}

/** Changes told to every view (tests, and the account's operator answer). */
export { onChange as onStoreChange };

// ── the account's events ─────────────────────────────────────────────────

const sockets = new Set<() => void>();
/** Each sign-in's socket, shared by all that follow it. */
const followed = new Map<string, { count: number; stop: () => void }>();

/** Follows `sub`'s `/v1/events` (one socket for every follower of its sign-in; started as early as the page can, so it
 * is open before the lists are read where it can be). Returns how to stop following. */
export function follow(sub: string): () => void {
  const instance = instanceOf(sub) ?? `${sub}\u0000?`;
  let f = followed.get(instance);
  if (!f) {
    const stop = connect(sub);
    f = { count: 0, stop: () => { followed.delete(instance); stop(); } };
    followed.set(instance, f);
  }
  f.count++;
  let done = false;
  const it = f;
  return () => {
    if (done) return;
    done = true;
    if (--it.count === 0) it.stop();
  };
}

/** Follows `sub`'s `/v1/events`: what it says changed read again; opened again after a drop (backing off), after a
 * minute of silence, and at once when the page shows again; let go of for good once the account is signed out.
 * Returns how to stop. */
function connect(sub: string): () => void {
  let socket: WebSocket | null = null;
  let stopped = false;
  let opened = 0;
  let wait = RETRY_MS;
  /** A token a socket was refused with before it opened: refreshed before the next. */
  let refused: string | undefined;
  let again: ReturnType<typeof setTimeout> | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;
  let ping: ReturnType<typeof setInterval> | null = null;
  const quiet = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => socket?.close(), IDLE_MS); // timer: a socket that heard nothing for a minute is opened again
  };
  const clear = () => {
    if (idle) clearTimeout(idle);
    if (ping) clearInterval(ping);
    idle = ping = null;
  };
  const later = () => {
    if (stopped || again) return;
    const ms = wait;
    wait = Math.min(wait * 2, RETRY_MAX_MS);
    again = setTimeout(() => { again = null; void open(); }, ms); // timer: a dropped socket opened again, with a backoff
  };
  const open = async () => {
    if (stopped || socket) return;
    let token: string;
    try {
      token = await accessToken(sub, refused);
    } catch (e) {
      // (signed out: nothing to follow any more)
      if ((e as { code?: string }).code === "signed_out") return stop();
      return later();
    }
    refused = undefined;
    if (stopped || socket) return;
    const origin = location.origin;
    const url = origin.startsWith("https://") ? `wss://${origin.slice(8)}/v1/events` : `ws://${origin.replace(/^http:\/\//, "")}/v1/events`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url, ["stillfail-events", `stillfail-token.${token}`]);
    } catch {
      return later();
    }
    socket = ws;
    let up = false;
    ws.onopen = () => {
      up = true;
      wait = RETRY_MS;
      quiet();
      ping = setInterval(() => { if (ws.readyState === WebSocket.OPEN) ws.send("ping"); }, PING_MS); // timer: the socket's heartbeat
      // Nothing is replayed: every list read before it opened is read again (as it first opens too: what was read
      // while it opened; begun after, it misses nothing); opened again, whose console it is asked again.
      const instance = instanceOf(sub);
      const before = begun;
      for (const e of entries.values()) if (e.instance === instance && e.begun > 0 && e.begun <= before) void told(sub, e.list);
      if (opened++ > 0) {
        // (its cloud may serve pages now: asked again as what is shown is read again)
        if (instance !== null && older.delete(instance)) changed();
        void reprobe(sub, true);
      }
    };
    ws.onmessage = (event) => {
      quiet();
      heard(sub, typeof event.data === "string" ? event.data : "");
    };
    ws.onclose = () => {
      clear();
      if (socket === ws) socket = null;
      // (turned away before it opened: the token, perhaps, which the next is not)
      if (!up) refused = token;
      later();
    };
    ws.onerror = () => ws.close();
  };
  const visible = () => {
    if (document.visibilityState !== "visible" || socket || stopped) return;
    if (again) clearTimeout(again);
    again = null;
    wait = RETRY_MS;
    void open();
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    sockets.delete(stop);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
    if (again) clearTimeout(again);
    clear();
    const ws = socket;
    socket = null;
    ws?.close();
  };
  sockets.add(stop);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
  void open();
  return stop;
}

/** What the cloud said on `sub`'s socket (sync/cloud.ts #onEvent): the lists it names read again, all where it names none. */
export function heard(sub: string, text: string): void {
  let event: unknown;
  try { event = JSON.parse(text); } catch { return; }
  if (event === null || typeof event !== "object") return;
  const { type, lists } = event as { type?: unknown; lists?: unknown };
  if (type === "relays") void told(sub, "relays");
  else if (type === "admin") {
    const named: unknown[] | null = Array.isArray(lists) ? lists : null;
    const whole = named !== null ? named.filter((l): l is string => typeof l === "string" && ADMIN_LISTS.includes(l)) : ADMIN_LISTS;
    void toldMany(sub, [
      ...(named === null || named.includes("feedback") ? ["feedback/"] : []),
      ...["audit", "keys", "hub", "hub/load", "client-metrics"].filter((list) => named === null || named.includes(list)),
      ...whole,
    ]);
  }
}

/** Tests: once nothing is read or asked any more (each read and ask, and what they set going, done). */
export async function settledForTests(): Promise<void> {
  for (;;) {
    const under = [...[...entries.values()].map((e) => e.reading), ...[...asking.values()].map((a) => a.answer.catch(() => undefined))].filter(Boolean);
    if (under.length === 0) return;
    await Promise.all(under);
  }
}

/** Tests: everything kept forgotten, every socket closed, every timer stopped. */
export function resetStoreForTests(): void {
  for (const stop of [...sockets]) stop();
  followed.clear();
  for (const e of entries.values()) {
    if (e.retry) clearTimeout(e.retry);
    settle(e, 0, true);
  }
  entries.clear();
  operators.clear();
  older.clear();
  serving.clear();
  asking.clear();
  for (const r of recovering.values()) if (r.timer) clearTimeout(r.timer);
  recovering.clear();
  AGAIN_MS = [1000, 2500];
  if (ticking) clearTimeout(ticking);
  ticking = null;
  showing = 0;
  unfollow();
  unfollow = followAccounts();
  changed();
}
