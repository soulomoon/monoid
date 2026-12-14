// A station's usage as held (GET /usage over the page's 60 days, with its history), brought up to date by reading again
// only the days a change touched: the station says when the earliest call it recorded was made (its `usage` event's
// `from`), and those days alone are read (GET /usage from that day, without the history). Read whole at every change
// while a page showed it, it was some 200 KB a minute while agents worked, and 2 to 23 s of the station's time a read on
// a station (2026-11-02), every other read of its devices' waiting behind it.
import { key as modelKey } from "../shapes/model-key.ts";
import { get, isObject } from "../util.ts";

type J = Record<string, unknown>;

const DAY_MS = 86_400_000;
export const USAGE_WEEKS = 52;

/// The day (YYYY-MM-DD, as the station names them) `at` (ms) is in, `offset` minutes east of UTC, and when it began.
export function dayOf(at: number, offset: number): { day: string; from: number } {
  const local = Math.trunc(at) + offset * 60_000;
  const start = local - (((local % DAY_MS) + DAY_MS) % DAY_MS);
  return { day: new Date(start).toISOString().slice(0, 10), from: start - offset * 60_000 };
}

/// The chart starts on Sunday, 51 weeks before this one, and ends at the next local midnight.
export function usageHistoryRange(now: number, offset: number): { from: number; to: number } {
  const today = dayOf(now, offset).from;
  const weekday = new Date(today + offset * 60_000).getUTCDay();
  return { from: today - (weekday + (USAGE_WEEKS - 1) * 7) * DAY_MS, to: today + DAY_MS };
}

/// Whether what is held is a whole read of the usage from `from` (the page's 60 days as they are now, in this time zone:
/// another day or zone reads another `from`), with its history: what a part can be put into.
export function holdsWhole(held: unknown, from: number): held is J {
  return isObject(held) && Number(get(held, "from")) === from && Array.isArray(get(held, "rows"))
    && get(held, "detailsPreparing") !== true && get(held, "historyPending") !== true
    && (isObject(get(held, "history")) || get(held, "historyUnavailable") === true);
}

const arr = (v: unknown): J[] => (Array.isArray(v) ? (v.filter(isObject) as J[]) : []);
const n = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/// An update from a different statistics generation cannot be spliced into what was held from the old one.
export function sameDetailCoverage(held: unknown, part: unknown): boolean {
  return (get(held, "detailSince") ?? null) === (get(part, "detailSince") ?? null);
}

/// A station upgraded to emit `owners` cannot splice its first partial refresh into a pre-upgrade held read
/// that still carries earlier unowned automated rows: read whole once so those days get their owners too.
export function sameOwnersCoverage(held: unknown, part: unknown, day: string): boolean {
  if (isObject(get(held, "owners")) || !isObject(get(part, "owners"))) return true;
  for (const r of arr(get(held, "rows"))) {
    if (String(get(r, "day")) >= day) continue;
    if (get(r, "person") !== "system:auto") continue;
    const session = get(r, "session");
    if (typeof session === "string" && session !== "" && !session.startsWith("channel:")) return false;
  }
  return true;
}

/// Trim a held usage document forward to a new 60-day start (`from`, ms) across midnight rollover,
/// dropping rows before `dayOf(from, offset).day` and pruning unreferenced `threads`, `owners`, and `people`.
export function trimHeldUsage(held: J, from: number, offset: number): J {
  if (!isObject(held)) return held;
  const firstDay = dayOf(from, offset).day;
  const rows = arr(get(held, "rows")).filter((r) => String(get(r, "day")) >= firstDay);
  const keepThreads = new Set<string>();
  const keepSessions = new Set<string>();
  const keepPeople = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const th = get(r, "thread");
    if (typeof th === "number" && Number.isInteger(th)) keepThreads.add(String(th));
    const sk = get(r, "session");
    if (typeof sk === "string" && sk !== "") keepSessions.add(sk);
    const p = get(r, "person");
    if (typeof p === "string") keepPeople.add(p);
  }
  const oldThreads = get(held, "threads");
  const threads: J = {};
  if (isObject(oldThreads)) {
    for (const k of Object.keys(oldThreads)) {
      if (keepThreads.has(k)) threads[k] = oldThreads[k];
    }
  }
  const oldOwners = get(held, "owners");
  let owners: J | undefined;
  if (isObject(oldOwners)) {
    owners = {};
    for (const k of Object.keys(oldOwners)) {
      if (keepSessions.has(k)) {
        const v = oldOwners[k];
        owners[k] = v;
        if (typeof v === "string") keepPeople.add(v);
      }
    }
  }
  const oldPeople = get(held, "people");
  const people: J = {};
  if (isObject(oldPeople)) {
    for (const k of Object.keys(oldPeople)) {
      if (keepPeople.has(k)) people[k] = oldPeople[k];
    }
  }
  const { owners: _oldOwners, ...rest } = held;
  return {
    ...rest,
    from,
    rows,
    threads,
    people,
    ...(owners !== undefined ? { owners } : {}),
  };
}

/// What is held, with the days from `day` on (the part's, read from `since`, ms) as `part` has them: its rows and the
/// tasks run here from then on in place of those held, the threads, people and prices it names added, the profiles as
/// it says them; and the history's days from then on changed as the rows changed (the tokens read and written, the
/// cache's too, and the calls). When `part` carries a full `history` (or `historyUnavailable: true`), it replaces the
/// held history directly.
export function withPart(held: J, part: unknown, day: string, since: number, remoteSince?: number, remoteFloor?: number): J {
  if (!isObject(part)) return held;
  const rows = [...arr(get(held, "rows")).filter((r) => String(get(r, "day")) < day), ...arr(get(part, "rows"))];
  const partFullHistory = get(part, "history");
  const partHistoryUnavailable = get(part, "historyUnavailable") === true;
  let nextHistoryField: { history?: J; partialHistory?: J; historyUnavailable?: true } = {};
  if (isObject(partFullHistory)) {
    nextHistoryField = { history: partFullHistory };
  } else if (partHistoryUnavailable) {
    nextHistoryField = { historyUnavailable: true };
  } else {
    // The history's days from `day` on, each what it held less what the rows held of it, plus what the part's rows say:
    // the calls the rows do not cover (a day's before the station's detail began) stay counted. By day alone, however
    // the station split its days (by model before; not at all since).
    const change = new Map<string, { tokens: number; calls: number }>();
    const accumulate = (records: J[], sign: number) => { for (const r of records) {
      const d = String(get(r, "day"));
      if (d < day) continue;
      const at = change.get(d) ?? { tokens: 0, calls: 0 };
      at.tokens += sign * (n(get(r, "input")) + n(get(r, "cacheRead")) + n(get(r, "cacheWrite")) + n(get(r, "output")));
      at.calls += sign * n(get(r, "calls"));
      change.set(d, at);
    } };
    accumulate(arr(get(held, "rows")), -1);
    accumulate(arr(get(part, "rows")), 1);
    const full = get(held, "history");
    const history = isObject(full) ? full : get(held, "partialHistory");
    if (isObject(history)) {
      const byDay = new Map<string, { day: string; runtime: string; model: null; tokens: number; calls: number }>();
      const kept: J[] = [];
      for (const d of arr(get(history, "days"))) {
        const at = String(get(d, "day"));
        if (at < day) { kept.push(d); continue; }
        const sum = byDay.get(at) ?? { day: at, runtime: "", model: null, tokens: 0, calls: 0 };
        sum.tokens += n(get(d, "tokens"));
        sum.calls += n(get(d, "calls"));
        byDay.set(at, sum);
      }
      for (const [d, c] of change) {
        const sum = byDay.get(d) ?? { day: d, runtime: "", model: null, tokens: 0, calls: 0 };
        sum.tokens += c.tokens;
        sum.calls += c.calls;
        byDay.set(d, sum);
      }
      let updatedDays: J[] = [...kept, ...[...byDay.values()].filter((d) => d.tokens !== 0 || d.calls !== 0)];
      updatedDays.sort((a, b) => {
        const first = String(get(a, "day")), second = String(get(b, "day"));
        return first < second ? -1 : first > second ? 1 : 0;
      });
      const beforeDay = get(history, "beforeDay");
      const previousTotal = get(history, "tokens");
      let total: number | undefined;
      if (typeof beforeDay === "string" && typeof previousTotal === "number" && Number.isFinite(previousTotal)) {
        const tokensOf = (records: J[]) => records.filter((r) => String(get(r, "day")) >= day && String(get(r, "day")) < beforeDay)
          .reduce((sum, r) => sum + n(get(r, "input")) + n(get(r, "cacheRead")) + n(get(r, "cacheWrite")) + n(get(r, "output")), 0);
        total = previousTotal - tokensOf(arr(get(held, "rows"))) + tokensOf(arr(get(part, "rows")));
        updatedDays = updatedDays.filter((d) => String(get(d, "day")) < beforeDay);
      }
      nextHistoryField = { [isObject(full) ? "history" : "partialHistory"]: { ...history, ...(total !== undefined ? { tokens: total } : {}), days: updatedDays } };
    }
  }
  // (the prices of the models the part's rows use are the part's to say: one it no longer prices is no longer priced;
  // those of models of older days alone, which a part does not say, stay as held)
  const partPriced = isObject(get(part, "prices"));
  const partModels = new Set<string>();
  if (partPriced) for (const r of arr(get(part, "rows"))) { const m = get(r, "model"); if (typeof m === "string" && m !== "") partModels.add(priceModelKey(m)); }
  const priced = new Map<string, J>();
  for (const p of arr(get(get(held, "prices"), "rows"))) {
    const m = get(p, "model");
    if (!(typeof m === "string" && partModels.has(priceModelKey(m)))) priced.set(String(m), p);
  }
  for (const p of arr(get(get(part, "prices"), "rows"))) priced.set(String(get(p, "model")), p);
  const { remoteRuns: _remoteRuns, history: _history, partialHistory: _partialHistory, historyUnavailable: _historyUnavailable, ...rest } = held;
  const detailSince = get(part, "detailSince") ?? get(held, "detailSince");
  const heldRemoteRuns = get(held, "remoteRuns");
  const partRemoteRuns = get(part, "remoteRuns");
  const remoteCut = remoteSince ?? since;
  const remoteMin = remoteFloor ?? -Infinity;
  const remoteRuns = Array.isArray(partRemoteRuns)
    ? Array.isArray(heldRemoteRuns)
      ? [...arr(heldRemoteRuns).filter((r) => { const at = n(get(r, "at")); return at >= remoteMin && at < remoteCut; }), ...arr(partRemoteRuns)]
      : arr(partRemoteRuns)
    : undefined;
  const keepThreads = new Set<string>();
  const keepSessions = new Set<string>();
  const keepPeople = new Set<string>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const th = get(r, "thread");
    if (typeof th === "number" && Number.isInteger(th)) keepThreads.add(String(th));
    const sk = get(r, "session");
    if (typeof sk === "string" && sk !== "") keepSessions.add(sk);
    const p = get(r, "person");
    if (typeof p === "string") keepPeople.add(p);
  }
  const mergedThreads: J = { ...(get(held, "threads") as J | undefined), ...(get(part, "threads") as J | undefined) };
  const threads: J = {};
  for (const k of Object.keys(mergedThreads)) {
    if (keepThreads.has(k)) threads[k] = mergedThreads[k];
  }
  let owners: J | undefined;
  if (isObject(get(held, "owners")) || isObject(get(part, "owners"))) {
    const mergedOwners: J = { ...(isObject(get(held, "owners")) ? (get(held, "owners") as J) : {}), ...(isObject(get(part, "owners")) ? (get(part, "owners") as J) : {}) };
    owners = {};
    for (const k of Object.keys(mergedOwners)) {
      if (keepSessions.has(k)) {
        const v = mergedOwners[k];
        owners[k] = v;
        if (typeof v === "string") keepPeople.add(v);
      }
    }
  }
  const mergedPeople: J = { ...(get(held, "people") as J | undefined), ...(get(part, "people") as J | undefined) };
  const people: J = {};
  for (const k of Object.keys(mergedPeople)) {
    if (keepPeople.has(k)) people[k] = mergedPeople[k];
  }
  return {
    ...rest,
    since: get(part, "since") ?? get(held, "since") ?? null,
    ...(typeof detailSince === "number" ? { detailSince } : {}),
    reading: get(part, "reading") ?? get(held, "reading"),
    prices: { ...(isObject(get(held, "prices")) ? (get(held, "prices") as J) : {}), ...(isObject(get(part, "prices")) ? (get(part, "prices") as J) : {}), rows: [...priced.values()] },
    rows,
    threads,
    people,
    profiles: get(part, "profiles") ?? get(held, "profiles"),
    ...(owners !== undefined ? { owners } : {}),
    ...(remoteRuns !== undefined ? { remoteRuns } : {}),
    ...(get(held, "historyUnavailable") === true && !isObject(partFullHistory) && !partHistoryUnavailable ? { historyUnavailable: true } : {}),
    ...nextHistoryField,
  };
}

/// What is known of the usage held without reading it (data.ts `stationUsageMeta`, the rollup kept beside it).
export type UsageHeldMeta = {
  from: number | null;
  detailsPreparing: boolean;
  historyPending: boolean;
  hasHistory: boolean;
  historyUnavailable: boolean;
  hasRemoteRuns: boolean;
  confirmed: number | null;
  /// The station was still reading what was spent as it answered what is held (`docs.ts` `UsageDocMeta.reading`).
  reading?: boolean;
  /// When what is held was last read whole (ms, its `usage_meta` row), never moved by a part or a 304 of one.
  wholeAt?: number | null;
  /// The zone it was read whole in (minutes).
  tz?: number | null;
};

/// A read of the usage held came whole: its details and its history (or the station saying it has none).
export function usageMetaComplete(m: UsageHeldMeta | null): m is UsageHeldMeta {
  return m !== null && !m.detailsPreparing && !m.historyPending && (m.hasHistory || m.historyUnavailable);
}

/// How long what was held may go unread and still be brought up to date by its last days alone, and how far the page's
/// 60 days may have moved on since (a day rolled over, or a week away).
export const USAGE_DELTA_MOST_MS = 7 * DAY_MS;
/// Calls recorded a little after the read that confirmed what is held may be stamped a little before it.
export const USAGE_DELTA_SLACK_MS = 60_000;

/// The days to read again of what is held, rather than all 60 (null: read them whole). `changed`: the earliest call a
/// live `usage` event of this link said was recorded since. None: a cold start, a stream opened afresh or a day rolled
/// over, read from the day before the one what is held was confirmed on (a call recorded late across midnight), with
/// the history (`history`), whose days before the part must say what is held says (`usageSameHistoryPrefix`), and never
/// where the station was still reading what was spent. `pending`: an event's day no read has covered yet, whatever link
/// it came on: read too. `rolled`: the page's 60 days moved on whole days since what is held was read: what is held is
/// trimmed to them. A time zone moved (the 60 days not whole days apart) reads whole.
export function usageDelta(
  meta: UsageHeldMeta | null,
  at: { from: number; now: number; offset: number; changed: number | null; pending?: number | null; wantRemoteRuns: boolean; tag?: string | null },
): { part: { day: string; from: number }; rolled: boolean; history: boolean } | null {
  if (!usageMetaComplete(meta) || meta.from === null) return null;
  // (read in another zone, or one not known (a held read from before, its tag saying none): whole; a zone a whole day
  // away keeps the 60 days' `from` a whole number of days off)
  const tz = typeof meta.tz === "number" ? meta.tz : usageTagTz(at.tag);
  if (tz !== at.offset) return null;
  // (read whole at least once a week: a part never says again what an older day's calls cost at a price changed since,
  // a title or an owner; a 304 of the 60 days' own path stands for a whole read as it was confirmed)
  const wholeTag = tagParam(at.tag, "from") === meta.from;
  const wholeAt = Math.max(typeof meta.wholeAt === "number" ? meta.wholeAt : -Infinity, wholeTag && meta.confirmed !== null ? meta.confirmed : -Infinity);
  if (!(at.now - wholeAt <= USAGE_DELTA_MOST_MS)) return null;
  // (a part read for an event carries the remote runs from `remoteFrom` whole, whatever is held of them; one read on
  // what was confirmed is held to what was)
  if (at.changed === null && at.wantRemoteRuns && !meta.hasRemoteRuns) return null;
  if (meta.from > at.from || at.from - meta.from > USAGE_DELTA_MOST_MS || (at.from - meta.from) % DAY_MS !== 0) return null;
  let anchor: number;
  if (at.changed !== null) {
    anchor = at.changed;
  } else {
    // (a station still catching up on its transcripts may record a call made long before the read that confirmed what
    // is held; and what is held is checked against the history: read whole without one)
    if (meta.reading === true || !meta.hasHistory) return null;
    const confirmed = meta.confirmed;
    if (confirmed === null || confirmed < at.from || at.now - confirmed > USAGE_DELTA_MOST_MS) return null;
    anchor = dayOf(dayOf(Math.min(confirmed, at.now) - USAGE_DELTA_SLACK_MS, at.offset).from - 1, at.offset).from;
  }
  if (typeof at.pending === "number" && at.pending < anchor) anchor = at.pending;
  if (anchor < at.from) anchor = at.from;
  const part = dayOf(anchor, at.offset);
  const rolled = meta.from < at.from;
  return { part: part.from < at.from ? dayOf(at.from, at.offset) : part, rolled, history: at.changed === null || rolled };
}

/// Each day's tokens and calls a history says (its days split by runtime and model added up).
function historyByDay(history: unknown): Map<string, string> {
  const sums = new Map<string, { tokens: number; calls: number }>();
  for (const d of arr(get(history, "days"))) {
    const day = String(get(d, "day"));
    const at = sums.get(day) ?? { tokens: 0, calls: 0 };
    at.tokens += n(get(d, "tokens"));
    at.calls += n(get(d, "calls"));
    sums.set(day, at);
  }
  const out = new Map<string, string>();
  for (const [day, v] of sums) if (v.tokens !== 0 || v.calls !== 0) out.set(day, `${v.tokens}\u0001${v.calls}`);
  return out;
}

/// Whether the station's history says of each day from `fromDay` until `partDay` (not read again) what what is held says
/// of it: a call recorded late on one of them, or one taken off, makes the part not one to stitch.
/// A number parameter of a tag's path (`tz`, `from`), null where it says none.
function tagParam(scope: string | null | undefined, name: string): number | null {
  if (scope === null || scope === undefined) return null;
  const m = new RegExp(`[?&]${name}=(-?\\d+)(?:&|$)`).exec(scope);
  return m === null ? null : Number(m[1]);
}

/// The zone what is held was read in, as its tag's path says it (`tz`): null where it says none.
export function usageTagTz(scope: string | null | undefined): number | null {
  return tagParam(scope, "tz");
}

export function usageSameHistoryPrefix(held: unknown, answer: unknown, fromDay: string, partDay: string): boolean {
  const h = get(held, "history"), a = get(answer, "history");
  if (!isObject(h) || !isObject(a)) return false;
  const mine = historyByDay(h), theirs = historyByDay(a);
  for (const [day, v] of mine) if (day >= fromDay && day < partDay && theirs.get(day) !== v) return false;
  for (const [day, v] of theirs) if (day >= fromDay && day < partDay && mine.get(day) !== v) return false;
  return true;
}

/// The key a model is priced under, as the station keys its price table (`models.pion`): its model key, less any `[…]`
/// it carries (`anthropic/claude-sonnet-4-6[1m]` is `claude-sonnet-4-6`).
export function priceModelKey(raw: string): string {
  const k = modelKey(raw);
  const at = k.indexOf("[");
  return at >= 0 ? k.slice(0, at) : k;
}

/// Whether `answer` prices each model the days held before the part (`partDay`) were spent on as what is held prices
/// it: the station says a call's cost by its price table as it is read, so a price changed since makes those days'
/// costs another, which a part (its rows from `partDay` on) never says again. A model priced now that was not is one
/// changed; one priced before that the answer leaves out is lost only where its own rows use it (the station says the
/// prices of the models it shows, a model of older days alone left to the weekly whole read). An answer saying no prices
/// says nothing against it.
export function usageSamePricesPrefix(held: unknown, answer: unknown, partDay: string): boolean {
  const answerPrices = get(answer, "prices");
  if (!isObject(answerPrices)) return true;
  const keysOf = (rows: unknown[], before?: string) => {
    const out = new Set<string>();
    for (const r of rows) {
      const m = get(r, "model");
      if (typeof m === "string" && m !== "" && (before === undefined || String(get(r, "day")) < before)) out.add(priceModelKey(m));
    }
    return out;
  };
  const old = keysOf(arr(get(held, "rows")), partDay);
  if (old.size === 0) return true;
  const inPart = keysOf(arr(get(answer, "rows")));
  const of = (prices: unknown) => {
    const by = new Map<string, string>();
    for (const p of arr(get(prices, "rows"))) {
      const m = get(p, "model");
      if (typeof m !== "string") continue;
      const k = priceModelKey(m);
      if (old.has(k)) by.set(k, JSON.stringify({ ...(p as Record<string, unknown>), model: k }));
    }
    return by;
  };
  const was = of(get(held, "prices"));
  const now = of(answerPrices);
  for (const k of old) {
    const hp = was.get(k);
    const ap = now.get(k);
    if (ap !== undefined ? hp !== ap : hp !== undefined && inPart.has(k)) return false;
  }
  return true;
}
