// What the agents spent (views/usage.rs): every station's usage as last read (an offline one's held) put together for a scope's last 7 or 30
// days, as the usage page shows it: a few totals against the days before as many, each day's cost split by the people,
// chats, accounts or models picked (`split`), and who, which chats, which accounts and which models spent the most; all
// of it of one person, account or model where one is picked (`only`).
import type { CoreError } from "../error.ts";
import { current, t, tr, type Lang } from "../i18n.ts";
import * as format from "../format.ts";
import { waitNote } from "../looks.ts";
import { person as presentPerson } from "../present-person.ts";
import * as model from "../shapes/model.ts";
import { find as provider } from "../shapes/providers.ts";
import type { Value } from "../store.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import { scale } from "./scale.ts";
import { isOwnSurface } from "../titles.ts";
import { isUsageRollupTag, type RollupSum } from "./usage-rollup.ts";

export { scale };

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

const DAY_MS = 86_400_000;
/// How many people the days are split by; the rest are 其他.
const SERIES = 4;

/// A station's usage as read, for the view: `value` as last read, held while the station is offline.
export type Source = { address: string; name: string; online: boolean; value: Value | undefined };

const okOf = (v: Value | undefined): J => (v !== undefined && "ok" in v ? v.ok : undefined);

/// What an offline station last said, where it can be counted: read whole (not an error, not still preparing).
const heldOffline = (s: Source): J => {
  if (s.online) return undefined;
  const value = okOf(s.value);
  return value !== undefined && get(value, "detailsPreparing") !== true ? value : undefined;
};
/// Whether a station's usage is counted: online, or offline with what it last said.
const counted = (s: Source): boolean => s.online || heldOffline(s) !== undefined;

const two = (n: number) => String(n).padStart(2, "0");

/// `YYYY-MM-DD` of a moment, on a clock `offset` minutes east of UTC.
export function localDay(ms: number, offset: number): string {
  const [y, m, d] = format.local(ms, offset);
  return `${String(y).padStart(4, "0")}-${two(m)}-${two(d)}`;
}

/// 10/1 for 2026-10-01.
function dayLabel(day: string): string {
  const part = (a: number, b: number) => {
    const n = Number(day.slice(a, b));
    return Number.isInteger(n) ? n : 0;
  };
  return `${part(5, 7)}/${part(8, 10)}`;
}

/// Dollars: $1,911 · $191 · $12.34 · $0.42 · <$0.01.
export function money(dollars: number): string {
  if (dollars <= 0) return "$0";
  if (dollars < 0.01) return "<$0.01";
  if (dollars < 100) return `$${dollars.toFixed(2)}`;
  return `$${grouped(Math.round(dollars))}`;
}

function grouped(n: number): string {
  const digits = String(Math.abs(n));
  let out = "";
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ",";
    out += digits[i];
  }
  return n < 0 ? `-${out}` : out;
}

/// A count as people read it here: 9,850 · 2.9 万 · 1715 万 · 49.1 亿.
export function count(n: number): string {
  return countIn(current(), n);
}

export function countIn(lang: Lang, n: number): string {
  const cut = (v: number, unit: string) => {
    let s = v >= 100 ? v.toFixed(0) : v.toFixed(1);
    if (s.endsWith(".0")) s = s.slice(0, -2);
    return lang === "en" ? `${s}${unit}` : `${s} ${unit}`;
  };
  if (lang === "en") {
    if (n >= 1e9) return cut(n / 1e9, "B");
    if (n >= 1e6) return cut(n / 1e6, "M");
    if (n >= 1e4) return cut(n / 1e3, "K");
  } else if (lang === "zh-TW") {
    if (n >= 1e8) return cut(n / 1e8, "億");
    if (n >= 1e4) return cut(n / 1e4, "萬");
  } else if (lang === "ja") {
    if (n >= 1e8) return cut(n / 1e8, "億");
    if (n >= 1e4) return cut(n / 1e4, "万");
  } else if (lang === "ko") {
    if (n >= 1e8) return cut(n / 1e8, "억");
    if (n >= 1e4) return cut(n / 1e4, "만");
  } else {
    if (n >= 1e8) return cut(n / 1e8, "亿");
    if (n >= 1e4) return cut(n / 1e4, "万");
  }
  return grouped(Math.round(n));
}

function percent(part: number, whole: number): string {
  if (whole <= 0) return "0%";
  const p = (part / whole) * 100;
  return p > 0 && p < 1 ? "<1%" : `${p.toFixed(0)}%`;
}

export type BillingKind = "api" | "subscription" | "other";

/// Classify an account's billing category from `workspaceProfiles` or `stationProfiles` metadata,
/// aligned with `station/src/agents/profiles.ts` `billedPerUse`:
/// Subscription, OpenCode Go, Kimi Code membership, and login accounts are `subscription`;
/// pay-as-you-go API keys and non-served API providers are `api`;
/// local model servers (`served`), `service` accounts, and deleted/unknown accounts stay in `other`.
export function profileBilling(account: J, stationProfile: J): BillingKind {
  const accAccess = get(get(account, "profile"), "access");
  const stAccess = get(stationProfile, "access");
  const access = isObject(accAccess) ? accAccess : isObject(stAccess) ? stAccess : null;
  if (access !== null && (typeof get(access, "kind") === "string" || get(access, "login") === true)) {
    const kind = typeof get(access, "kind") === "string" ? (access.kind as string) : "";
    const prov = typeof get(access, "provider") === "string" ? (access.provider as string) : "";
    if (kind === "subscription" || kind === "opencode-go" || (kind === "api-provider" && (prov === "kimi-code" || prov === "kimi-code-global")) || get(access, "login") === true) {
      return "subscription";
    }
    if (kind === "service") return "other";
    if (kind === "api-provider" && provider(prov)?.served === true) return "other";
    if (kind === "anthropic-api" || kind === "env" || kind === "api-provider") return "api";
    return "other";
  }
  const grp = get(account, "group");
  if (typeof grp === "string" && grp !== "") {
    if (grp === "key") return "api";
    if (grp === "local" || grp === "service" || grp === "colab") return "other";
    return "subscription";
  }
  return "other";
}

/// Prefer forward-compatible per-row `row.billing` when recorded by the station, falling back to `profileBilling`.
export function rowBilling(row: J, fallback: BillingKind): BillingKind {
  const rb = get(row, "billing");
  if (rb === "api" || rb === "subscription" || rb === "other") return rb;
  return fallback;
}

/// Compute honest `tile[0].sub` and `basis` copy across all 6 billing-bucket combinations.
export function costSplitTexts(hasApi: boolean, hasSub: boolean, hasOther: boolean, unpriced: number): { costSub: string; basisText: string } {
  const u = unpriced > 0;
  const n = count(unpriced);
  if (hasApi && !hasSub && !hasOther) {
    return {
      costSub: u ? t("core-views.usage.tile.cost_sub_api_unpriced", { n }) : t("core-views.usage.tile.cost_sub_api"),
      basisText: t("core-views.usage.basis_api"),
    };
  }
  if (hasApi && hasSub) {
    return {
      costSub: u ? t("core-views.usage.tile.cost_sub_mixed_unpriced", { n }) : t("core-views.usage.tile.cost_sub_mixed"),
      basisText: t("core-views.usage.basis_mixed"),
    };
  }
  if (hasApi && !hasSub && hasOther) {
    return {
      costSub: u ? t("core-views.usage.tile.cost_sub_api_other_unpriced", { n }) : t("core-views.usage.tile.cost_sub_api_other"),
      basisText: t("core-views.usage.basis_api_other"),
    };
  }
  if (!hasApi && hasSub && hasOther) {
    return {
      costSub: u ? t("core-views.usage.tile.cost_sub_sub_other_unpriced", { n }) : t("core-views.usage.tile.cost_sub_sub_other"),
      basisText: t("core-views.usage.basis_sub_other"),
    };
  }
  if (!hasApi && !hasSub && hasOther) {
    return {
      costSub: u ? t("core-views.usage.tile.cost_sub_other_unpriced", { n }) : t("core-views.usage.tile.cost_sub_other"),
      basisText: t("core-views.usage.basis_other"),
    };
  }
  return {
    costSub: u ? t("core-views.usage.tile.cost_sub_unpriced", { n }) : t("core-views.usage.tile.cost_sub"),
    basisText: t("core-views.usage.basis"),
  };
}

/// A cost in billionths of a dollar, a whole number: what is spent is added up so, in whatever order and grouping (a
/// rollup adds a day's calls before the days, the 60-day view call by call), to the same total, said in dollars after.
export const nano = (cost: number): number => Math.floor(cost * 1e9 + 0.5);

class Sum {
  /// What was spent, in billionths of a dollar (`nano`).
  costNanos = 0;
  get cost(): number {
    return this.costNanos / 1e9;
  }
  calls = 0;
  input = 0;
  cacheRead = 0;
  cacheWrite = 0;
  output = 0;
  /// Calls of a model with no price: not in `cost`.
  unpriced = 0;

  addValues(cost: number | null, calls: number, input: number, cacheRead: number, cacheWrite: number, output: number): void {
    if (cost !== null) this.costNanos += nano(cost);
    else this.unpriced += calls;
    this.calls += calls;
    this.input += input;
    this.cacheRead += cacheRead;
    this.cacheWrite += cacheWrite;
    this.output += output;
  }

  addSum(other: Sum): void {
    this.costNanos += other.costNanos;
    this.calls += other.calls;
    this.input += other.input;
    this.cacheRead += other.cacheRead;
    this.cacheWrite += other.cacheWrite;
    this.output += other.output;
    this.unpriced += other.unpriced;
  }

  addRollup(rs: RollupSum): void {
    this.costNanos += nano(rs[0]);
    this.calls += rs[1];
    this.unpriced += rs[2];
    this.input += rs[3];
    this.cacheRead += rs[4];
    this.cacheWrite += rs[5];
    this.output += rs[6];
  }

  add(row: J): void {
    const cost = typeof get(row, "cost") === "number" ? (row.cost as number) : null;
    const calls = typeof get(row, "calls") === "number" ? (row.calls as number) : 0;
    const input = typeof get(row, "input") === "number" ? (row.input as number) : 0;
    const cacheRead = typeof get(row, "cacheRead") === "number" ? (row.cacheRead as number) : 0;
    const cacheWrite = typeof get(row, "cacheWrite") === "number" ? (row.cacheWrite as number) : 0;
    const output = typeof get(row, "output") === "number" ? (row.output as number) : 0;
    this.addValues(cost, calls, input, cacheRead, cacheWrite, output);
  }

  costText(): string {
    if (this.unpriced > 0 && this.unpriced >= this.calls) return t("core-views.usage.unpriced");
    if (this.unpriced > 0) return `≥${money(this.cost)}`;
    return money(this.cost);
  }

  tokens(): number {
    return this.input + this.cacheRead + this.cacheWrite + this.output;
  }
}

type Item = { key: string; title: string; sub: string | null; plan?: string; extra: Record<string, J>; sum: Sum };

function itemLabel(item: Item): string {
  return item.plan ? `${item.title} · ${item.plan}` : item.title;
}

/// The key of the one row every chat no station names any more is counted in (its station deleted it, or it is of
/// before the station kept its chats' names): one row, not one a chat that cannot be told apart.
export const DELETED_CHATS = "deleted/all";

/// Whom a turn no person started works for (station/src/store/rows.ts AUTOMATED_PERSON: a job ending, a watch or
/// notice waking it, another agent's letter): one row of its own among the people, never the last person who spoke.
export const AUTOMATED = "system:auto";

/// The key of the one row Comma for Teams' managed chats are counted in (their sessions `channel:…`,
/// station/src/comma/cmft.ts CLOUD_CHANNEL_PREFIX) where no person or chat of the station's names them: among the
/// people and the chats, never 未知用户 or 已删除的对话. The accounts' list keeps them as they are, whose they are.
export const CMFT_MANAGED = "cmft/managed";
const CMFT_SESSION = "channel:";

/// Where a chat that is not still.fail's own is, in a word for its subtitle: Slack, 飞书, Comma, Group.
export function surfaceName(surface: unknown): string | null {
  if (typeof surface !== "string" || surface === "" || isOwnSurface(surface)) return null;
  switch (format.placeKind(surface, "")) {
    case "feishu":
      return t("core-views.feishu");
    case "comma":
      return "Comma";
    case "group":
      return t("core-views.group");
    default:
      return "Slack";
  }
}

/// A person's reference as every station of the workspace says it: a platform's user by its connect, the station a
/// connect came from let go (`slack:<connect>@<station>:<user>`, as a station that took a connect over from another says
/// it: station/src/connects/remote.ts localOf), so that one person is one wherever their words were heard.
export function personRef(ref: string): string {
  const m = /^([a-z]+):([^:]*):(.*)$/.exec(ref);
  if (m === null) return ref;
  const at = m[2]!.indexOf("@");
  return at < 0 ? ref : `${m[1]}:${m[2]!.slice(0, at)}:${m[3]}`;
}

type StationUsageIndex = { byDay: Map<string, J[]>; daySum: Map<string, Sum> };

/// Per-station day-bucket index cached by immutable frozen `stationUsage` document reference so multi-station fan-in,
/// day/filter toggles, and `before`-period rollups skip untouched days and never re-scan 60 days of rows on 7-day views.
/// Precondition: rows for the same `day` are contiguous (guaranteed by station `ORDER BY day` queries and `withPart`).
const stationUsageIndexCache = new WeakMap<object, StationUsageIndex>();

function stationUsageIndexOf(doc: J): StationUsageIndex | null {
  if (!isObject(doc) || !Object.isFrozen(doc)) return null;
  let hit = stationUsageIndexCache.get(doc);
  if (hit !== undefined) return hit;
  const byDay = new Map<string, J[]>();
  const daySum = new Map<string, Sum>();
  for (const row of arr(get(doc, "rows"))) {
    const day = get(row, "day");
    if (typeof day !== "string" || day === "") continue;
    let list = byDay.get(day);
    let sum = daySum.get(day);
    if (list === undefined || sum === undefined) {
      list = [];
      sum = new Sum();
      byDay.set(day, list);
      daySum.set(day, sum);
    }
    list.push(row);
    const rowCost: number | null = typeof get(row, "cost") === "number" ? (row.cost as number) : null;
    const rowCalls = typeof get(row, "calls") === "number" ? (row.calls as number) : 0;
    const rowInput = typeof get(row, "input") === "number" ? (row.input as number) : 0;
    const rowCacheRead = typeof get(row, "cacheRead") === "number" ? (row.cacheRead as number) : 0;
    const rowCacheWrite = typeof get(row, "cacheWrite") === "number" ? (row.cacheWrite as number) : 0;
    const rowOutput = typeof get(row, "output") === "number" ? (row.output as number) : 0;
    sum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
  }
  hit = { byDay, daySum };
  stationUsageIndexCache.set(doc, hit);
  return hit;
}

function formatShownItem(i: Item, total: Sum, byCost: boolean): J {
  const share = byCost
    ? i.sum.calls === total.calls && i.sum.unpriced === total.unpriced && total.calls > 0 && Math.abs(i.sum.cost - total.cost) <= 1e-9 * Math.max(1, total.cost)
      ? 1
      : i.sum.cost / total.cost
    : total.calls > 0
      ? i.sum.calls / total.calls
      : 0;
  return {
    key: i.key,
    title: i.title,
    sub: i.sub,
    cost: i.sum.cost,
    costText: i.sum.costText(),
    share,
    shareText: percent(share, 1),
    calls: i.sum.calls,
    callsText: count(i.sum.calls),
    tokensText: count(i.sum.tokens()),
    detail: t("core-views.usage.detail", { n: count(i.sum.calls), tokens: count(i.sum.tokens()) }),
    ...i.extra,
  };
}

function buildUsageList(key: string, title: string, listed: Item[], total: Sum, showAll: boolean, extraCount = 0): J {
  // (the chats no station names any more last, whatever they cost together: a list of chats is of those there are)
  const sorted = [...listed].sort((a, b) => (a.extra.deleted ? 1 : 0) - (b.extra.deleted ? 1 : 0) || b.sum.cost - a.sum.cost || b.sum.calls - a.sum.calls || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  const byCost = total.cost > 0;
  const totalCount = sorted.length + extraCount;
  const truncated = !showAll && totalCount > USAGE_LIST_LIMIT;
  const shownCount = truncated ? Math.min(USAGE_LIST_LIMIT, sorted.length) : sorted.length;
  const items: J[] = new Array(shownCount);
  for (let idx = 0; idx < shownCount; idx++) items[idx] = formatShownItem(sorted[idx]!, total, byCost);
  let parts: J[];
  if (totalCount <= 1) {
    parts = [];
  } else {
    const firstLen = totalCount > PARTS + 1 ? PARTS : Math.min(totalCount, PARTS + 1);
    parts = [];
    let topNanos = 0;
    let topCalls = 0;
    for (let idx = 0; idx < firstLen && idx < items.length; idx++) {
      const s = items[idx]!;
      topNanos += sorted[idx]!.sum.costNanos;
      topCalls += s.calls;
      parts.push({ key: s.key, title: s.title, cost: s.cost, costText: s.costText, share: s.share, shareText: s.shareText });
    }
    if (totalCount > firstLen) {
      // (costs added in whole nano-dollars, as `Sum` adds them)
      let nanos = 0;
      let share = 0;
      if (extraCount > 0) {
        nanos = Math.max(0, total.costNanos - topNanos);
        share = byCost ? (total.cost > 0 ? nanos / 1e9 / total.cost : 0) : total.calls > 0 ? Math.max(0, total.calls - topCalls) / total.calls : 0;
      } else {
        for (let idx = firstLen; idx < sorted.length; idx++) {
          const it = sorted[idx]!;
          nanos += it.sum.costNanos;
          share += byCost ? it.sum.cost / total.cost : total.calls > 0 ? it.sum.calls / total.calls : 0;
        }
      }
      const cost = nanos / 1e9;
      parts.push({ key: "", title: t("core-views.usage.others"), cost, costText: money(cost), share, shareText: percent(share, 1) });
    }
  }
  return { key, title, items, ...(truncated ? { total: totalCount } : {}), parts };
}

/// Each station's prices for the models counted in the period, apart.
export function priceTables(sources: Source[], first: string, last: string): J[] {
  return sources.map((s) => {
    const value = okOf(s.value);
    const table = get(value, "prices");
    const note = !counted(s)
      ? t("core-views.usage.prices.offline")
      : table === undefined
        ? t("core-views.usage.prices.missing")
        : typeof get(table, "note") === "string"
          ? table.note
          : t("station.usage.priceNote");
    const used = new Set<string>();
    if (isUsageRollupTag(value)) {
      for (const r of value.rows) {
        if (r[0] >= first && r[0] <= last && r[9] > 0) {
          used.add(typeof r[5] === "string" ? model.key(r[5]) : t("core-views.usage.unknown_model"));
        }
      }
    } else {
      const idx = stationUsageIndexOf(value);
      if (idx !== null) {
        for (const [day, dayRows] of idx.byDay) {
          if (day < first || day > last) continue;
          for (const r of dayRows) {
            if ((typeof get(r, "calls") === "number" ? r.calls : 0) > 0) {
              used.add(typeof get(r, "model") === "string" ? model.key(r.model) : t("core-views.usage.unknown_model"));
            }
          }
        }
      } else {
        for (const r of arr(get(value, "rows"))) {
          const day = get(r, "day");
          if (typeof day === "string" && day >= first && day <= last && (typeof get(r, "calls") === "number" ? r.calls : 0) > 0) {
            used.add(typeof get(r, "model") === "string" ? model.key(r.model) : t("core-views.usage.unknown_model"));
          }
        }
      }
    }
    const prices = arr(get(table, "rows"));
    const matched = [...used].sort().map((m) => {
      const rate = prices.find((p) => typeof get(p, "model") === "string" && (m === p.model || (m.startsWith(p.model) && m.slice(p.model.length).startsWith("["))));
      return [m, rate] as [string, J];
    });
    const columns = (
      [
        ["input", t("core-views.usage.prices.input")],
        ["cacheRead", t("core-views.usage.prices.cache_read")],
        ["cacheWrite", t("core-views.usage.prices.cache_write")],
        ["cacheWriteLong", t("core-views.usage.prices.cache_write_long")],
        ["output", t("core-views.usage.prices.output")],
      ] as [string, string][]
    ).filter(([key]) => !key.startsWith("cacheWrite") || matched.some(([, p]) => typeof get(p, key) === "number"));
    const rows = counted(s)
      ? matched.map(([m, r]) => ({
          model: r !== undefined ? m : t("core-views.usage.prices.model_unpriced", { model: m }),
          rates: columns.map(([key, label]) => ({ label, value: typeof get(r, key) === "number" ? `$${r[key]}` : "—" })),
        }))
      : [];
    return { station: s.name, note, rows };
  });
}

/// What a list's first few spent and the rest (其他), as its share of the whole: what it is made of at a glance; none
/// for a list of one (one person, one model: nothing to tell apart).
const PARTS = 3;

/// The lists a day's bar can be split by, and what can be picked to see alone (a chat opens instead).
const SPLITS = ["people", "chats", "profiles", "models"];
const ONLY = ["people", "profiles", "models"];

/// Default cap per usage breakdown list when `all` is not requested (`usage_node` shows 8 rows until expanded).
export const USAGE_LIST_LIMIT = 16;

/// What the page picked: the list the days' bars are split by (else the people's where there are several, the models'
/// where one), the one person, account or model to see alone, whether full lists are requested (`all`), and whether
/// the station price tables are requested (`prices`).
export type UsagePick = { split?: unknown; only?: unknown; day?: unknown; all?: unknown; prices?: unknown; autoToOwner?: unknown };

/// `now` against `before`, the days before as many: ↑18% and up, 持平 and none; nothing where nothing was spent before.
function change(now: number, before: number): { change: string | null; trend: string } {
  if (!(before > 0)) return { change: null, trend: "" };
  const p = ((now - before) / before) * 100;
  if (Math.abs(p) < 0.5) return { change: t("core-views.usage.tile.same"), trend: "" };
  const n = Math.abs(p) >= 10 ? Math.round(Math.abs(p)).toFixed(0) : Math.abs(p).toFixed(1).replace(/\.0$/, "");
  return { change: `${p > 0 ? "↑" : "↓"}${n}%`, trend: p > 0 ? "up" : "down" };
}

/// Signature of the non-quota account metadata that affects `usageView` row aggregation (so quota/pace updates on
/// `overview` / `profilePace` reuse the aggregated usage view and only recompute `usageAllowances`).
export function usageAccountMetaSig(accounts: J[]): string {
  if (accounts.length === 0) return "";
  let out = "";
  for (let i = 0; i < accounts.length; i++) {
    const a = accounts[i];
    const p = get(a, "profile");
    const acc = get(p, "access");
    const accObj = isObject(acc);
    const accKind = accObj && typeof get(acc, "kind") === "string" ? `s:${acc.kind}` : "";
    const accProv = accObj && typeof get(acc, "provider") === "string" ? (acc.provider as string) : "";
    out += `${String(get(a, "key") ?? "")}\u0002${String(get(a, "title") ?? "")}\u0002${typeof get(p, "planText") === "string" ? p.planText : ""}\u0002${typeof get(a, "group") === "string" ? a.group : ""}\u0002${accObj ? "1" : "0"}\u0002${accKind}\u0002${accProv}\u0002${accObj && get(acc, "login") === true ? "1" : "0"}`;
    for (const m of arr(get(a, "members"))) out += `\u0003${String(get(m, "station") ?? "")}/${String(get(m, "profileId") ?? "")}`;
    out += "\u0001";
  }
  return out;
}

/// Subscription allowance cards joined with per-profile spend sums from `usageViewCore`.
export function usageAllowances(accounts: J[], spentBy: Map<string, Sum>): J[] {
  return accounts
    .filter((a) => get(get(get(a, "profile"), "quota"), "state") === "ok" && arr(get(get(get(a, "profile"), "quota"), "windows")).length > 0)
    .map((a) => {
      // (what it spent as one account, its key's; else its members', each once, as a station's own)
      const one = spentBy.get(String(get(a, "key") ?? ""));
      const sum = new Sum();
      if (one !== undefined) sum.addSum(one);
      else {
        const seen = new Set<string>();
        for (const m of arr(get(a, "members"))) {
          const key = `${get(m, "station")}/${get(m, "profileId")}`;
          const spent = spentBy.get(key);
          if (spent !== undefined && !seen.has(key)) {
            seen.add(key);
            sum.addSum(spent);
          }
        }
      }
      return { key: String(get(a, "key") ?? ""), title: String(get(a, "title") ?? ""), quota: a.profile.quota, cost: sum.cost, costText: sum.costText() };
    })
    .sort((a, b) => b.cost - a.cost || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
}

export type UsageViewCore = { view: J; spentBy: Map<string, Sum> };

/// The view: `days` local days to `now`, the viewer `me` among the workspace's `members`, as `pick` asks; `accounts` the
/// workspace's accounts as the profiles page lists them (views/profiles.ts workspaceProfiles), for each subscription's
/// allowance beside what it spent.
export function usageView(sources: Source[], daysAsked: number, now: number, offset: number, me: J, members: J[], pick: UsagePick = {}, accounts: J[] = []): J {
  const core = usageViewCore(sources, daysAsked, now, offset, me, members, pick, accounts);
  return { ...core.view, accounts: usageAllowances(accounts, core.spentBy) };
}

export function usageViewCore(sources: Source[], daysAsked: number, now: number, offset: number, me: J, members: J[], pick: UsagePick = {}, accounts: J[] = []): UsageViewCore {
  const days = Math.min(Math.max(daysAsked, 1), 30);
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(localDay(now - i * DAY_MS, offset));
  const first = dayList[0];
  // A station that began a new, incremental statistic says what happened from that point on (`detailSince`): its own
  // rows are of those days alone, and every station's rows are added up as they are, so a station come lately never
  // takes the days before it away from the others (2026-11-16: a station joined six days before left 24 of 30 days and
  // the week before empty). A station that says it began within the days shown is said to (`note.partial`).
  // the days before as many, to say each total against
  const before = new Set<string>();
  for (let i = 2 * days - 1; i >= days; i--) before.add(localDay(now - i * DAY_MS, offset));
  const beforeFirst = localDay(now - (2 * days - 1) * DAY_MS, offset);
  const onlyList = get(pick.only, "list");
  const onlyKey = get(pick.only, "key");
  const only: { list: string; key: string } | null = typeof onlyList === "string" && ONLY.includes(onlyList) && typeof onlyKey === "string" ? { list: onlyList, key: onlyKey } : null;
  const splitAsked = typeof pick.split === "string" && SPLITS.includes(pick.split) ? pick.split : null;
  // the one day everything but the days' bars is of, where one is picked (one of the days)
  const dayOnly = typeof pick.day === "string" && dayList.includes(pick.day) ? pick.day : null;
  const autoToOwner = pick.autoToOwner === true;
  const several = sources.filter(counted).length > 1;
  let reading = false;
  let detailsPreparing = false;
  let hasAutoOwner = false;
  const waiting: string[] = [];
  const failing: { station: string; name: string; message: string }[] = [];
  const notes: string[] = [];
  let since: number | null = null;
  const total = new Sum();
  const apiSum = new Sum();
  const subSum = new Sum();
  const otherSum = new Sum();
  const earlier = new Sum();
  // whether every station's rows reach back over the days before (an older one read only 30 days; one recording since)
  let compared = true;
  // each chat's cost by who it was for and by model (its words: the most of each), and the people it was for (not the
  // automated or managed rows): several said as the most of them and how many
  const chatWho = new Map<string, Map<string, number>>();
  const chatPeople = new Map<string, Map<string, number>>();
  const chatModel = new Map<string, Map<string, number>>();
  const most = (m: Map<string, number> | undefined): string | null => {
    let best: [string, number] | null = null;
    for (const [k, v] of m ?? []) if (best === null || v > best[1] || (v === best[1] && k < best[0])) best = [k, v];
    return best === null ? null : best[0];
  };
  const bump = (m: Map<string, Map<string, number>>, key: string, name: string, by: number) => {
    let at = m.get(key);
    if (at === undefined) {
      at = new Map<string, number>();
      m.set(key, at);
    }
    at.set(name, (at.get(name) ?? 0) + by);
  };
  // each day's sum and its cost by each list's keys
  const byDay = new Map<string, [Sum, Record<string, Map<string, number>>]>(dayList.map((d) => [d, [new Sum(), { people: new Map(), chats: new Map(), profiles: new Map(), models: new Map() }]]));
  const people = new Map<string, Item>();
  const chats = new Map<string, Item>();
  const profiles = new Map<string, Item>();
  // Each account's tokens by model (its key: its name, its tokens), for the one it used most.
  const profileModels = new Map<string, Map<string, [string, number]>>();
  const models = new Map<string, Item>();
  // Who each person is, of all the stations' word together (personRef): a station that has not heard a Slack person's
  // email yet takes it of one that has, so their calls are one person's on every station.
  const heard = new Map<string, J>();
  for (const s of sources) {
    if (!counted(s)) continue;
    const people_ = get(get(s.value, "ok"), "people");
    if (!isObject(people_)) continue;
    for (const [ref, p] of Object.entries(people_ as Record<string, J>)) {
      if (!isObject(p)) continue;
      const k = personRef(ref);
      const was = heard.get(k);
      const said = (x: J, f: string) => typeof get(x, f) === "string" && x[f] !== "";
      // (the one that says the most: an email, then a name, then a picture)
      const score = (x: J) => (said(x, "email") ? 4 : 0) + (said(x, "name") && x.name !== x.id ? 2 : 0) + (said(x, "picture") ? 1 : 0);
      if (was === undefined || score(p) > score(was)) heard.set(k, p);
    }
  }
  const personOf = (stationPeople: J, ref: string | null): J | undefined => {
    if (ref === null) return undefined;
    const here = isObject(get(stationPeople, ref)) ? stationPeople[ref] : undefined;
    const there = heard.get(personRef(ref));
    if (here === undefined) return there;
    if (there === undefined || (typeof get(here, "email") === "string" && here.email !== "")) return here;
    // (its own word, the email and what else the others know of it added)
    return { ...there, ...here, email: there.email ?? null, ...(typeof get(here, "picture") === "string" ? {} : typeof get(there, "picture") === "string" ? { picture: there.picture } : {}) };
  };
  // Each station's account as the accounts' page has it (views/profiles.ts workspaceProfiles: an account shared across
  // stations, or signed in on several, one item with a member a station): what it spent counted as one account.
  const accountOf = new Map<string, J>();
  for (const a of accounts) for (const m of arr(get(a, "members"))) accountOf.set(`${get(m, "station")}/${get(m, "profileId")}`, a);
  // Memoize per-model key/name and hoisted i18n labels across all rows (tens of thousands of rows share ~20 models and ~10 people).
  const modelCache = new Map<string, { key: string; name: string }>();
  const modelInfo = (m: string): { key: string; name: string } => {
    let hit = modelCache.get(m);
    if (hit === undefined) {
      hit = { key: model.key(m), name: m === "" ? "" : model.name(m) };
      modelCache.set(m, hit);
    }
    return hit;
  };
  const cmftManagedOwn: [string, string, string] = [CMFT_MANAGED, t("core-views.usage.cmft_managed"), t("core-views.usage.cmft_managed_sub")];
  const automatedOwn: [string, string, string] = [AUTOMATED, t("core-views.usage.automated"), t("core-views.usage.automated_sub")];
  const unknownPersonName = t("core-views.usage.unknown_person");
  // the stations each account spent on, by their names, in the order met
  const accountPlaces = new Map<string, string[]>();
  // per-profile billing bitmask (1=api, 2=subscription, 4=other) so mixed accounts never depend on row order
  const profileBillingMask = new Map<string, number>();
  // the chats no station names any more, counted in DELETED_CHATS
  const deletedChats = new Set<string>();
  let deletedChatCount = 0;
  let extraChatCount = 0;
  for (const s of sources) {
    if (s.value !== undefined && "ok" in s.value && get(s.value.ok, "_rollupPending") === true) {
      waiting.push(s.name);
      continue;
    }
    if (!s.online) {
      // (what it said last is counted while it is away: a link that drops for a moment takes nothing out)
      const held = heldOffline(s) !== undefined;
      notes.push(t(held ? "core-views.usage.note.offline_held" : "core-views.usage.note.offline", { name: s.name }));
      if (!held) continue;
    }
    if (s.value === undefined) {
      waiting.push(s.name);
      continue;
    }
    if ("err" in s.value) {
      const e: CoreError = s.value.err;
      if (e.status !== 404) failing.push({ station: s.address, name: s.name, message: e.message });
      notes.push(e.status === 404 ? t("core-views.usage.note.outdated", { name: s.name }) : t("core-views.named_error", { name: s.name, error: e.message }));
      continue;
    }
    const value = s.value.ok as J;
    if (get(value, "detailsPreparing") === true) {
      // Its history can already be shown, but no recent totals have been read yet. Do not count an empty row set as
      // zero, including when another station has already answered.
      detailsPreparing = true;
      waiting.push(s.name);
      continue;
    }
    reading ||= get(value, "reading") === true;
    const from = get(value, "from");
    if (typeof from !== "number" || localDay(from, offset) > beforeFirst) compared = false;
    if (typeof get(value, "since") === "number") since = since === null ? value.since : Math.min(since, value.since);
    const place = several ? s.name : null;
    const threads = get(value, "threads") ?? null;
    const stationPeople = get(value, "people") ?? null;
    const stationProfiles = get(value, "profiles") ?? null;
    const stationOwners = get(value, "owners") ?? null;
    // Per-station memo for `personOf` + `present.person` so repeated rows for the same person do O(1) lookup instead of scanning `members`.
    const resolvedPeople = new Map<string | null, { knownPerson: J; person: J; personKey: string; name: string }>();
    const resolvePerson = (reference: string | null) => {
      let hit = resolvedPeople.get(reference);
      if (hit !== undefined) return hit;
      const knownPerson = personOf(stationPeople, reference);
      const person = presentPerson(knownPerson !== undefined ? knownPerson : { id: reference ?? "", name: unknownPersonName, email: null }, me, members);
      const personKey = (typeof person.email === "string" && person.email !== "" ? person.email : reference !== null ? personRef(reference) : typeof person.id === "string" ? person.id : "").toLowerCase();
      const name = typeof person.shown?.display === "string" ? person.shown.display : "";
      hit = { knownPerson, person, personKey, name };
      resolvedPeople.set(reference, hit);
      return hit;
    };
    const detailSince = get(value, "detailSince");
    const firstDetailDay = typeof detailSince === "number" && Number.isFinite(detailSince) ? localDay(detailSince, offset) : null;
    if (firstDetailDay !== null && firstDetailDay > first) {
      const [month, day] = dayLabel(firstDetailDay).split("/");
      notes.push(t("core-views.usage.note.partial", { name: s.name, month, day }));
    }
    const text = (r: J, k: string): string | null => (typeof get(r, k) === "string" ? r[k] : null);
    const stationProfilePlacesSeen = new Set<string>();
    const stationPrefix = `${s.address}/`;
    const threadCache = new Map<number, { known: J; ownChatKey: string; titled: boolean }>();
    const profileCache = new Map<string, { account: J; profileKey: string; baseBilling: BillingKind }>();
    const processRow = (row: J, day: string, at: [Sum, Record<string, Map<string, number>>] | undefined) => {
      if (!at && only === null) {
        const rowCost: number | null = typeof get(row, "cost") === "number" ? (row.cost as number) : null;
        const rowCalls = typeof get(row, "calls") === "number" ? (row.calls as number) : 0;
        const rowInput = typeof get(row, "input") === "number" ? (row.input as number) : 0;
        const rowCacheRead = typeof get(row, "cacheRead") === "number" ? (row.cacheRead as number) : 0;
        const rowCacheWrite = typeof get(row, "cacheWrite") === "number" ? (row.cacheWrite as number) : 0;
        const rowOutput = typeof get(row, "output") === "number" ? (row.output as number) : 0;
        earlier.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
        return;
      }
      const rawReference = text(row, "person");
      const session = text(row, "session") ?? "";
      // (Comma for Teams' managed chats: of no person here, and their chats none the station names)
      const managed = session.startsWith(CMFT_SESSION);
      const rawAutomated = rawReference === AUTOMATED;
      const ownerRef = rawAutomated && !managed && session !== "" ? text(stationOwners, session) : null;
      const resolvedOwner = ownerRef !== null && ownerRef !== "" && ownerRef !== AUTOMATED ? ownerRef : null;
      if (at && resolvedOwner !== null) hasAutoOwner = true;
      const reference = autoToOwner && resolvedOwner !== null ? resolvedOwner : rawReference;
      const automated = reference === AUTOMATED;
      let own: [string, string, string] | null = null;
      let knownPerson: J = undefined;
      let person: J = null;
      let personKey: string;
      let name: string;
      if (automated) {
        own = managed ? cmftManagedOwn : automatedOwn;
        personKey = own[0];
        name = own[1];
      } else {
        const resolved = resolvePerson(reference);
        knownPerson = resolved.knownPerson;
        if (managed && knownPerson === undefined) {
          own = cmftManagedOwn;
          personKey = own[0];
          name = own[1];
        } else {
          person = resolved.person;
          personKey = resolved.personKey;
          name = resolved.name;
        }
      }
      const thread = typeof get(row, "thread") === "number" && Number.isInteger(row.thread) && row.thread >= 0 ? (row.thread as number) : null;
      let known: J;
      let ownChatKey: string;
      let titled: boolean;
      if (thread !== null) {
        let th = threadCache.get(thread);
        if (th === undefined) {
          const id = String(thread);
          const doc = get(threads, id);
          th = { known: doc, ownChatKey: `${stationPrefix}${id}`, titled: typeof get(doc, "title") === "string" };
          threadCache.set(thread, th);
        }
        known = th.known;
        ownChatKey = th.ownChatKey;
        titled = th.titled;
      } else {
        known = undefined;
        ownChatKey = `${stationPrefix}${session}`;
        titled = false;
      }
      // (a chat its station names no more: counted with every other such, DELETED_CHATS; a managed one with the
      // managed chats, CMFT_MANAGED)
      const chatKey = titled ? ownChatKey : managed ? CMFT_MANAGED : DELETED_CHATS;
      const profile = text(row, "profile") ?? "";
      let pf = profileCache.get(profile);
      if (pf === undefined) {
        const localKey = `${stationPrefix}${profile}`;
        const acc = accountOf.get(localKey);
        const pk = acc !== undefined && typeof get(acc, "key") === "string" && acc.key !== "" ? (acc.key as string) : localKey;
        pf = { account: acc, profileKey: pk, baseBilling: profileBilling(acc, get(stationProfiles, profile)) };
        profileCache.set(profile, pf);
      }
      const { account, profileKey, baseBilling } = pf;
      const m = text(row, "model") ?? "";
      const mi = modelInfo(m);
      if (only !== null) {
        const matched = only.list === "people" ? personKey : only.list === "profiles" ? profileKey : mi.key;
        if (matched !== only.key) return;
      }
      const rowCost: number | null = typeof get(row, "cost") === "number" ? (row.cost as number) : null;
      const rowCalls = typeof get(row, "calls") === "number" ? (row.calls as number) : 0;
      const rowInput = typeof get(row, "input") === "number" ? (row.input as number) : 0;
      const rowCacheRead = typeof get(row, "cacheRead") === "number" ? (row.cacheRead as number) : 0;
      const rowCacheWrite = typeof get(row, "cacheWrite") === "number" ? (row.cacheWrite as number) : 0;
      const rowOutput = typeof get(row, "output") === "number" ? (row.output as number) : 0;
      if (!at) {
        earlier.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
        return;
      }
      const [daySum, dayParts] = at;
      daySum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
      const cost = rowCost ?? 0;
      if (splitAsked === "people") dayParts.people.set(personKey, (dayParts.people.get(personKey) ?? 0) + nano(cost));
      else if (splitAsked === "chats") dayParts.chats.set(chatKey, (dayParts.chats.get(chatKey) ?? 0) + nano(cost));
      else if (splitAsked === "profiles") dayParts.profiles.set(profileKey, (dayParts.profiles.get(profileKey) ?? 0) + nano(cost));
      else if (splitAsked !== null) dayParts.models.set(mi.key, (dayParts.models.get(mi.key) ?? 0) + nano(cost));
      else {
        dayParts.people.set(personKey, (dayParts.people.get(personKey) ?? 0) + nano(cost));
        dayParts.models.set(mi.key, (dayParts.models.get(mi.key) ?? 0) + nano(cost));
      }
      // (a day picked: the days' bars all of them, the rest of it alone)
      if (dayOnly !== null && day !== dayOnly) return;
      total.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
      const billing = rowBilling(row, baseBilling);
      if (billing === "api") apiSum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
      else if (billing === "subscription") subSum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
      else otherSum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
      // (by cost, else by calls where none was priced)
      const weight = cost > 0 ? cost : rowCalls * 1e-9;
      bump(chatWho, chatKey, name, weight);
      if (own === null) bump(chatPeople, chatKey, personKey, weight);
      if (m !== "") bump(chatModel, chatKey, mi.name, weight);
      let personItem = people.get(personKey);
      if (personItem === undefined) {
        personItem = { key: personKey, title: name, sub: own !== null ? own[2] : null, extra: { person: knownPerson !== undefined ? person : null }, sum: new Sum() };
        people.set(personKey, personItem);
      }
      personItem.sum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);

      if (chatKey === DELETED_CHATS) deletedChats.add(ownChatKey);
      let chatItem = chats.get(chatKey);
      if (chatItem === undefined) {
        if (chatKey === DELETED_CHATS) chatItem = { key: chatKey, title: t("core-views.usage.deleted_chat"), sub: null, extra: { chat: null, deleted: true }, sum: new Sum() };
        else if (chatKey === CMFT_MANAGED) chatItem = { key: chatKey, title: t("core-views.usage.cmft_managed"), sub: null, extra: { chat: null }, sum: new Sum() };
        else {
          // ("" where its station leaves its name to the client: a chat with no name)
          const title = known.title || t("core-views.new_chat");
          const archived = get(known, "archived") === true;
          const sub = [place, managed ? "Comma for Teams" : surfaceName(get(known, "surface")), archived ? t("core-views.usage.archived") : null].filter((x) => x !== null);
          // (opened by its agent's session, as the app's chats are: its home, else the one that spent)
          const home = typeof get(known, "home") === "string" && known.home !== "" ? (known.home as string) : session;
          const page: J = known !== undefined && home !== "" ? { station: s.address, session: home } : null;
          chatItem = { key: chatKey, title, sub: sub.length > 0 ? sub.join(" · ") : null, extra: { chat: page }, sum: new Sum() };
        }
        chats.set(chatKey, chatItem);
      }
      chatItem.sum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);

      let profileItem = profiles.get(profileKey);
      if (profileItem === undefined) {
        const pname = get(get(stationProfiles, profile), "name");
        const atitle = get(account, "title");
        const title = typeof atitle === "string" && atitle !== "" ? atitle
          : typeof pname === "string" && pname !== "" ? pname
          : profile === "" ? t("core-views.usage.unknown_account") : t("core-views.usage.deleted_account", { profile });
        const plan = get(get(account, "profile"), "planText");
        profileItem = { key: profileKey, title, sub: place, plan: typeof plan === "string" ? plan : undefined, extra: {}, sum: new Sum() };
        profiles.set(profileKey, profileItem);
      }
      const bBit = billing === "api" ? 1 : billing === "subscription" ? 2 : 4;
      profileBillingMask.set(profileKey, (profileBillingMask.get(profileKey) ?? 0) | bBit);
      profileItem.sum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
      if (!stationProfilePlacesSeen.has(profileKey)) {
        stationProfilePlacesSeen.add(profileKey);
        let placesOf = accountPlaces.get(profileKey);
        if (placesOf === undefined) {
          placesOf = [s.name];
          accountPlaces.set(profileKey, placesOf);
        } else if (!placesOf.includes(s.name)) {
          placesOf.push(s.name);
        }
      }
      if (m !== "") {
        let used = profileModels.get(profileKey);
        if (used === undefined) {
          used = new Map<string, [string, number]>();
          profileModels.set(profileKey, used);
        }
        const rowTokens = rowInput + rowCacheRead + rowCacheWrite + rowOutput;
        const was = used.get(mi.key);
        if (was === undefined) used.set(mi.key, [mi.name, rowTokens]);
        else was[1] += rowTokens;
      }
      let modelItem = models.get(mi.key);
      if (modelItem === undefined) {
        const priced = rowCost !== null;
        modelItem = { key: mi.key, title: m === "" ? t("core-views.usage.unknown_which_model") : mi.name, sub: priced ? null : t("core-views.usage.no_price"), extra: {}, sum: new Sum() };
        models.set(mi.key, modelItem);
      }
      modelItem.sum.addValues(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput);
    };
    if (isUsageRollupTag(value)) {
      for (const bd of before) {
        const dt = value.dayTotals[bd];
        if (dt !== undefined) earlier.addRollup(dt);
      }
      for (const rr of value.rows) {
        const at = byDay.get(rr[0]);
        if (!at) continue;
        const rawReference = rr[1];
        const managed = rr[2] === 1;
        const resolvedOwner = rr[3] !== null && rr[3] !== "" && rr[3] !== AUTOMATED ? rr[3] : null;
        if (resolvedOwner !== null) hasAutoOwner = true;
        const reference = autoToOwner && resolvedOwner !== null ? resolvedOwner : rawReference;
        const automated = reference === AUTOMATED;
        let own: [string, string, string] | null = null;
        let knownPerson: J = undefined;
        let person: J = null;
        let personKey: string;
        let name: string;
        if (automated) {
          own = managed ? cmftManagedOwn : automatedOwn;
          personKey = own[0];
          name = own[1];
        } else {
          const resolved = resolvePerson(reference);
          knownPerson = resolved.knownPerson;
          if (managed && knownPerson === undefined) {
            own = cmftManagedOwn;
            personKey = own[0];
            name = own[1];
          } else {
            person = resolved.person;
            personKey = resolved.personKey;
            name = resolved.name;
          }
        }
        const profile = rr[4];
        let pf = profileCache.get(profile);
        if (pf === undefined) {
          const localKey = `${stationPrefix}${profile}`;
          const acc = accountOf.get(localKey);
          const pk = acc !== undefined && typeof get(acc, "key") === "string" && acc.key !== "" ? (acc.key as string) : localKey;
          pf = { account: acc, profileKey: pk, baseBilling: profileBilling(acc, get(stationProfiles, profile)) };
          profileCache.set(profile, pf);
        }
        const { account, profileKey, baseBilling } = pf;
        const m = rr[5] ?? "";
        const mi = modelInfo(m);
        const rrSum: RollupSum = [rr[8], rr[9], rr[10], rr[11], rr[12], rr[13], rr[14]];
        const [daySum, dayParts] = at;
        daySum.addRollup(rrSum);
        const cost = rr[8];
        if (splitAsked === "people") dayParts.people.set(personKey, (dayParts.people.get(personKey) ?? 0) + nano(cost));
        else if (splitAsked === "profiles") dayParts.profiles.set(profileKey, (dayParts.profiles.get(profileKey) ?? 0) + nano(cost));
        else if (splitAsked === "models") dayParts.models.set(mi.key, (dayParts.models.get(mi.key) ?? 0) + nano(cost));
        else if (splitAsked === null) {
          dayParts.people.set(personKey, (dayParts.people.get(personKey) ?? 0) + nano(cost));
          dayParts.models.set(mi.key, (dayParts.models.get(mi.key) ?? 0) + nano(cost));
        }
        total.addRollup(rrSum);
        const billing = rr[6] ?? baseBilling;
        if (billing === "api") apiSum.addRollup(rrSum);
        else if (billing === "subscription") subSum.addRollup(rrSum);
        else otherSum.addRollup(rrSum);
        let personItem = people.get(personKey);
        if (personItem === undefined) {
          personItem = { key: personKey, title: name, sub: own !== null ? own[2] : null, extra: { person: knownPerson !== undefined ? person : null }, sum: new Sum() };
          people.set(personKey, personItem);
        }
        personItem.sum.addRollup(rrSum);
        let profileItem = profiles.get(profileKey);
        if (profileItem === undefined) {
          const pname = get(get(stationProfiles, profile), "name");
          const atitle = get(account, "title");
          const title = typeof atitle === "string" && atitle !== "" ? atitle
            : typeof pname === "string" && pname !== "" ? pname
            : profile === "" ? t("core-views.usage.unknown_account") : t("core-views.usage.deleted_account", { profile });
          const plan = get(get(account, "profile"), "planText");
          profileItem = { key: profileKey, title, sub: place, plan: typeof plan === "string" ? plan : undefined, extra: {}, sum: new Sum() };
          profiles.set(profileKey, profileItem);
        }
        const bBit = billing === "api" ? 1 : billing === "subscription" ? 2 : 4;
        profileBillingMask.set(profileKey, (profileBillingMask.get(profileKey) ?? 0) | bBit);
        profileItem.sum.addRollup(rrSum);
        if (!stationProfilePlacesSeen.has(profileKey)) {
          stationProfilePlacesSeen.add(profileKey);
          let placesOf = accountPlaces.get(profileKey);
          if (placesOf === undefined) {
            placesOf = [s.name];
            accountPlaces.set(profileKey, placesOf);
          } else if (!placesOf.includes(s.name)) {
            placesOf.push(s.name);
          }
        }
        if (m !== "") {
          let used = profileModels.get(profileKey);
          if (used === undefined) {
            used = new Map<string, [string, number]>();
            profileModels.set(profileKey, used);
          }
          const rowTokens = rr[11] + rr[12] + rr[13] + rr[14];
          const was = used.get(mi.key);
          if (was === undefined) used.set(mi.key, [mi.name, rowTokens]);
          else was[1] += rowTokens;
        }
        let modelItem = models.get(mi.key);
        if (modelItem === undefined) {
          modelItem = { key: mi.key, title: m === "" ? t("core-views.usage.unknown_which_model") : mi.name, sub: rr[7] === 1 ? null : t("core-views.usage.no_price"), extra: {}, sum: new Sum() };
          models.set(mi.key, modelItem);
        }
        modelItem.sum.addRollup(rrSum);
      }
      let stationActiveChats = 0;
      for (const [d, cnt] of Object.entries(value.chatMaxDayCounts)) {
        if (d >= first) stationActiveChats += cnt;
      }
      let emittedChats = 0;
      const orderedChats: { rc: (typeof value.chats)[number]; winOrd: number; firstSession: string | undefined }[] = [];
      for (const rc of value.chats) {
        let winOrd = Number.MAX_SAFE_INTEGER;
        let firstSession: string | undefined;
        for (const [d, cday] of Object.entries(rc.days)) {
          if (!byDay.has(d)) continue;
          const ord = typeof cday.ord === "number" ? cday.ord : 0;
          if (ord < winOrd) {
            winOrd = ord;
            firstSession = typeof cday.firstSession === "string" ? cday.firstSession : undefined;
          }
        }
        if (winOrd !== Number.MAX_SAFE_INTEGER) orderedChats.push({ rc, winOrd, firstSession });
      }
      orderedChats.sort((a, b) => a.winOrd - b.winOrd);
      for (const { rc, firstSession } of orderedChats) {
        let chatItem: Item | undefined;
        const chatKey = `${stationPrefix}${rc.thread}`;
        for (const [d, cday] of Object.entries(rc.days)) {
          const at = byDay.get(d);
          if (!at) continue;
          if (chatItem === undefined) {
            const title = rc.title || t("core-views.new_chat");
            const winManaged = firstSession?.startsWith(CMFT_SESSION) ?? rc.managed;
            const winHome = rc.home !== "" ? rc.home : firstSession ?? "";
            const sub = [place, winManaged ? "Comma for Teams" : surfaceName(rc.surface), rc.archived ? t("core-views.usage.archived") : null].filter((x) => x !== null);
            const page: J = winHome !== "" ? { station: s.address, session: winHome } : null;
            chatItem = { key: chatKey, title, sub: sub.length > 0 ? sub.join(" · ") : null, extra: { chat: page }, sum: new Sum() };
            chats.set(chatKey, chatItem);
            emittedChats++;
          }
          chatItem.sum.addRollup(cday.sum);
          if (splitAsked === "chats") {
            at[1].chats.set(chatKey, (at[1].chats.get(chatKey) ?? 0) + nano(cday.sum[0]));
          }
          for (const [rawPerson, owner, managed, weight] of cday.who) {
            const reference = autoToOwner && owner !== null ? owner : rawPerson;
            const automated = reference === AUTOMATED;
            let own: [string, string, string] | null = null;
            let personKey: string;
            let name: string;
            if (automated) {
              own = managed ? cmftManagedOwn : automatedOwn;
              personKey = own[0];
              name = own[1];
            } else {
              const resolved = resolvePerson(reference);
              if (managed && resolved.knownPerson === undefined) {
                own = cmftManagedOwn;
                personKey = own[0];
                name = own[1];
              } else {
                personKey = resolved.personKey;
                name = resolved.name;
              }
            }
            bump(chatWho, chatKey, name, weight);
            if (own === null) bump(chatPeople, chatKey, personKey, weight);
          }
          for (const [m, weight] of Object.entries(cday.models)) {
            if (m !== "") bump(chatModel, chatKey, modelInfo(m).name, weight);
          }
        }
      }
      extraChatCount += Math.max(0, stationActiveChats - emittedChats);
      let stationDeletedCount = 0;
      for (const [d, cnt] of Object.entries(value.deletedMaxDayCounts)) {
        if (d >= first) stationDeletedCount += cnt;
      }
      if (stationDeletedCount > 0) deletedChatCount += stationDeletedCount;
      for (const [d, dsum] of Object.entries(value.deletedDays)) {
        const at = byDay.get(d);
        if (!at) continue;
        let chatItem = chats.get(DELETED_CHATS);
        if (chatItem === undefined) {
          chatItem = { key: DELETED_CHATS, title: t("core-views.usage.deleted_chat"), sub: null, extra: { chat: null, deleted: true }, sum: new Sum() };
          chats.set(DELETED_CHATS, chatItem);
        }
        chatItem.sum.addRollup(dsum);
        if (splitAsked === "chats") {
          at[1].chats.set(DELETED_CHATS, (at[1].chats.get(DELETED_CHATS) ?? 0) + nano(dsum[0]));
        }
      }
      for (const [d, cday] of Object.entries(value.cmftDays)) {
        const at = byDay.get(d);
        if (!at) continue;
        let chatItem = chats.get(CMFT_MANAGED);
        if (chatItem === undefined) {
          chatItem = { key: CMFT_MANAGED, title: t("core-views.usage.cmft_managed"), sub: null, extra: { chat: null }, sum: new Sum() };
          chats.set(CMFT_MANAGED, chatItem);
        }
        chatItem.sum.addRollup(cday.sum);
        if (splitAsked === "chats") {
          at[1].chats.set(CMFT_MANAGED, (at[1].chats.get(CMFT_MANAGED) ?? 0) + nano(cday.sum[0]));
        }
        for (const [m, weight] of Object.entries(cday.models)) {
          if (m !== "") bump(chatModel, CMFT_MANAGED, modelInfo(m).name, weight);
        }
      }
      continue;
    }
    const idx = stationUsageIndexOf(value);
    if (idx !== null) {
      for (const [day, dayRows] of idx.byDay) {
        if (firstDetailDay !== null && day < firstDetailDay) continue;
        const at = byDay.get(day);
        if (at !== undefined) {
          for (let i = 0; i < dayRows.length; i++) processRow(dayRows[i], day, at);
        } else if (before.has(day)) {
          if (only === null) {
            const sum = idx.daySum.get(day);
            if (sum !== undefined) earlier.addSum(sum);
          } else {
            for (let i = 0; i < dayRows.length; i++) processRow(dayRows[i], day, undefined);
          }
        }
      }
    } else {
      for (const row of arr(get(value, "rows"))) {
        const day = typeof get(row, "day") === "string" ? row.day : "";
        if (firstDetailDay !== null && day < firstDetailDay) continue;
        const at = byDay.get(day);
        if (!at && !before.has(day)) continue;
        processRow(row, day, at);
      }
    }
  }

  // (recorded only since within the days before: no telling what they spent; a day picked: none to say it against)
  if (since !== null && localDay(since, offset) > beforeFirst) compared = false;
  if (dayOnly !== null) compared = false;
  // who a chat was for: the person it cost the most, and of several how many they were (so what it cost is never taken
  // for theirs alone); where no person, the automated or managed row it was
  const whoOf = (key: string): string | null => {
    // (the managed chats' row is named for whom it is already)
    if (key === CMFT_MANAGED) return null;
    const them = chatPeople.get(key);
    const first = most(them);
    const shown = first !== null ? people.get(first)?.title : undefined;
    if (them !== undefined && shown !== undefined && shown !== "") return them.size > 1 ? t("core-views.usage.chat_people", { name: shown, n: them.size }) : shown;
    return most(chatWho.get(key));
  };
  // each chat said with who it was for and its model, the most of each, before where it is (who only where several
  // spent, the model only where several were used: one of them says nothing)
  for (const [key, item] of chats) {
    if (key === DELETED_CHATS) {
      item.sub = t("core-views.usage.deleted_chats", { n: deletedChats.size + deletedChatCount });
      continue;
    }
    const said = [people.size > 1 ? whoOf(key) : null, models.size > 1 ? most(chatModel.get(key)) : null, item.sub].filter((x): x is string => x !== null && x !== "");
    item.sub = said.length > 0 ? said.join(" · ") : null;
  }
  // an account that spent on several stations: their names under it (its own station's alone where it is one of several)
  for (const [key, item] of profiles) {
    const placesOf = accountPlaces.get(key) ?? [];
    const place = placesOf.length > 1 ? placesOf.join(t("core-views.list_separator")) : item.sub;
    item.sub = [item.plan, place].filter(Boolean).join(" · ") || null;
    const mask = profileBillingMask.get(key) ?? 0;
    if (mask === 1) item.extra.billing = "api";
    else if (mask === 2) item.extra.billing = "subscription";
    else if (mask === 4) item.extra.billing = "other";
  }
  const lists_: Record<string, Map<string, Item>> = { people, chats, profiles, models };
  const split = splitAsked ?? (people.size > 1 ? "people" : "models");
  const ranked = [...lists_[split]].sort((a, b) => b[1].sum.cost - a[1].sum.cost || (a[1].title < b[1].title ? -1 : a[1].title > b[1].title ? 1 : 0));
  const splitTotalLen = split === "chats" ? ranked.length + extraChatCount : ranked.length;
  const top = ranked.slice(0, splitTotalLen > SERIES + 1 ? SERIES : SERIES + 1).map(([k, i]) => [k, itemLabel(i)] as [string, string]);
  const rest = splitTotalLen > top.length;
  // each part's cost over the days (or the picked day alone), as its legend says it beside its name
  // (in whole nano-dollars, as `Sum` adds them: the same days added in any order or grouping say the same)
  const partNanos = (key: string | null): number => {
    if (key === null && split === "chats" && extraChatCount > 0) {
      let topSum = 0;
      for (const [tk] of top) topSum += partNanos(tk);
      return Math.max(0, total.costNanos - topSum);
    }
    let n = 0;
    for (const [d, [, byList]] of byDay) {
      if (dayOnly !== null && d !== dayOnly) continue;
      for (const [k, v] of byList[split]) if (key === null ? !top.some(([x]) => x === k) : k === key) n += v;
    }
    return n;
  };
  const series: J[] = top.map(([key, name]) => ({ key, name, costText: money(partNanos(key) / 1e9) }));
  if (rest) series.push({ key: "", name: t("core-views.usage.others"), costText: money(partNanos(null) / 1e9) });
  const today = localDay(now, offset);
  // Too many days for each to say its date under its bar: today's and one a week back from the last.
  const many = byDay.size > 10;
  const daily = [...byDay].map(([day, [sum, byList]], i) => {
    const split_ = byList[split];
    const parts = top.map(([k]) => (split_.get(k) ?? 0) / 1e9);
    if (rest) {
      let other = 0;
      if (split === "chats" && extraChatCount > 0) {
        let topDay = 0;
        for (const [k] of top) topDay += split_.get(k) ?? 0;
        other = Math.max(0, sum.costNanos - topDay);
      } else {
        for (const [k, v] of split_) if (!top.some(([x]) => x === k)) other += v;
      }
      parts.push(other / 1e9);
    }
    const name = day === today ? t("core-views.usage.today") : dayLabel(day);
    return {
      day,
      label: dayLabel(day),
      today: day === today,
      name,
      tick: !many || day === today || (byDay.size - 1 - i) % 7 === 0 ? name : "",
      shares: parts.map((p) => (sum.cost > 0 ? Math.min(1, Math.max(p > 0 ? 0.01 : 0, p / sum.cost)) : 0)),
      cost: sum.cost,
      costText: sum.costText(),
      calls: sum.calls,
      callsText: t("core-views.usage.calls", { n: count(sum.calls) }),
      partsText: parts.map(money),
      sharesText: parts.map((p) => percent(p, sum.cost)),
      parts,
    };
  });
  const max = [...byDay.values()].reduce((m, [s]) => Math.max(m, s.cost), 0);
  const input = total.input + total.cacheRead + total.cacheWrite;
  const vs = (now_: number, before_: number) => (compared ? change(now_, before_) : { change: null, trend: "" });
  const hasApi = apiSum.calls > 0 || apiSum.cost > 0;
  const hasSub = subSum.calls > 0 || subSum.cost > 0;
  const hasOther = otherSum.calls > 0 || otherSum.cost > 0;
  const { costSub, basisText } = costSplitTexts(hasApi, hasSub, hasOther, total.unpriced);
  const costSplit =
    total.calls > 0
      ? {
          api: { cost: apiSum.cost, costText: apiSum.costText(), calls: apiSum.calls },
          subscription: { cost: subSum.cost, costText: subSum.costText(), calls: subSum.calls },
          ...(hasOther ? { other: { cost: otherSum.cost, costText: otherSum.costText(), calls: otherSum.calls } } : {}),
        }
      : undefined;
  const tiles = [
    // (an estimate, said beside it; calls of a model with no price said there too, as what it leaves out)
    { label: t("core-views.usage.tile.cost"), value: total.costText(), sub: costSub, ...(total.unpriced > 0 || earlier.unpriced > 0 ? { change: null, trend: "" } : vs(total.cost, earlier.cost)) },
    { label: t("core-views.usage.tile.calls"), value: t("core-views.usage.tile.calls_value", { n: count(total.calls) }), sub: dayOnly !== null || days <= 1 ? null : t("core-views.usage.tile.calls_sub", { n: count(total.calls / days) }), ...vs(total.calls, earlier.calls) },
    { label: t("core-views.usage.tile.input"), value: count(input), sub: t("core-views.usage.tile.input_sub", { percent: percent(total.cacheRead, input) }), ...vs(input, earlier.input + earlier.cacheRead + earlier.cacheWrite) },
    { label: t("core-views.usage.tile.output"), value: count(total.output), sub: t("core-views.usage.tile.output_sub", { n: count(total.calls > 0 ? total.output / total.calls : 0) }), ...vs(total.output, earlier.output) },
  ];
  for (const [key, used] of profileModels) {
    const most = [...used.values()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))[0];
    const item = profiles.get(key);
    if (item !== undefined && most !== undefined && most[1] > 0) item.extra.topModel = t("core-views.usage.top_model", { model: most[0] });
  }
  const showAll = pick.all === true;
  const wantPrices = pick.prices === true;
  const lists = [
    buildUsageList("people", t("core-views.usage.by.people"), [...people.values()], total, showAll),
    buildUsageList("chats", t("core-views.usage.by.chats"), [...chats.values()], total, showAll, extraChatCount),
    buildUsageList("profiles", t("core-views.usage.by.profiles"), [...profiles.values()], total, showAll),
    buildUsageList("models", t("core-views.usage.by.models"), [...models.values()], total, showAll),
  ];
  // each subscription with an allowance: what is left of it, and what it spent (its copies' on every station)
  const spentBy = new Map<string, Sum>();
  for (const [k, i] of profiles) spentBy.set(k, i.sum);
  if (reading || detailsPreparing) notes.unshift(t("core-views.usage.note.reading"));
  if (since !== null && localDay(since, offset) > first) {
    const label = dayLabel(localDay(since, offset));
    const [month, day] = label.split("/");
    notes.push(t("core-views.usage.note.since", { month, day }));
  }
  if (total.unpriced > 0) notes.push(t("core-views.usage.note.unpriced", { n: count(total.unpriced) }));
  const { top: scaleTop, ticks } = scale(max);
  // the one seen alone, by its name in its list (none spent in the days: its key)
  const onlyItem = only !== null ? lists_[only.list].get(only.key) : undefined;
  const onlyShown = only !== null ? { list: only.list, key: only.key, title: onlyItem !== undefined ? itemLabel(onlyItem) : only.key } : null;
  const dayShown = dayOnly !== null ? (dayOnly === today ? t("core-views.usage.today") : dayLabel(dayOnly)) : null;
  const empty = detailsPreparing || total.calls === 0;
  return {
    view: { days, day: dayOnly, accounts: [], split, only: onlyShown, ...(wantPrices ? { prices: priceTables(sources, first, today) } : {}), wait: waitNote(waiting, failing, empty), empty, ...(detailsPreparing ? { detailsPreparing: true } : {}), ...(hasAutoOwner ? { hasAutoOwner: true } : {}), ...(costSplit !== undefined ? { costSplit } : {}), tiles, versus: t("core-views.usage.tile.versus", { n: days }), period: dayShown ?? t("core-views.usage.period", { n: days }), series, daily, many, max, top: scaleTop, ticks, lists, notes, basis: basisText },
    spentBy,
  };
}

/// Price tables alone for `{ topic: "usage", prices: true }` (`UsagePricesView`), skipping usage aggregation and summary.
export function usagePricesView(sources: Source[], daysAsked: number, now: number, offset: number): J {
  const days = Math.min(Math.max(daysAsked, 1), 30);
  const first = localDay(now - (days - 1) * DAY_MS, offset);
  const today = localDay(now, offset);
  const waiting: string[] = [];
  const failing: { station: string; name: string; message: string }[] = [];
  for (const s of sources) {
    if (s.value !== undefined && "ok" in s.value && get(s.value.ok, "_rollupPending") === true) {
      waiting.push(s.name);
      continue;
    }
    if (!s.online && heldOffline(s) === undefined) continue;
    if (s.value === undefined) {
      waiting.push(s.name);
      continue;
    }
    if ("err" in s.value) {
      if (s.value.err.status !== 404) failing.push({ station: s.address, name: s.name, message: s.value.err.message });
      continue;
    }
    if (get(s.value.ok, "detailsPreparing") === true) waiting.push(s.name);
  }
  const prices = priceTables(sources, first, today);
  return { wait: waitNote(waiting, failing, prices.length === 0), prices };
}

export { tr };
