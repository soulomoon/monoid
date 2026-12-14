// The usage page's summary, after Codex's usage summary (openai/codex codex-rs/tui/src/analytics/summary_panel.rs,
// activity_chart.rs), with still.fail's own figures (2026-11-02 用户：「缺了我们自己的特色数据，比如跨 station 任务执行」「归档
// chat 数量」「决策点击率」「连续多少天那个没用」): from every station's `history` (GET /usage?history=1, station
// read/usage.ts usageHistory), five figures (the tokens in all, the chats archived, the tasks run across devices, the
// share of decision cards answered by an option pressed, the devices that worked); a year of days, each its level of the
// most of a day (Codex's graded levels), or each week's tokens, or their running total; what each device did and where
// the chats came from. A station from before (no `history`) or one not read leaves its part out, said in `partial`.
import { t } from "../i18n.ts";
import * as format from "../format.ts";
import { arr as arrU, get as getU } from "../util.ts";
import { count, localDay, type Source } from "./usage.ts";
import { USAGE_WEEKS } from "../station/usage-part.ts";
import { isOwnSurface } from "../titles.ts";
import * as brand from "../brand.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

const DAY_MS = 86_400_000;
/// The year's weeks, each a column of its seven days, Sunday first (Codex's WEEK_COUNT, DAY_COUNT).
export const WEEKS = USAGE_WEEKS;
const WEEK_DAYS = 7;
/// Where chats come from, by their surface's kind: the station's own (by the product's name), Slack, Feishu, WeChat.
function placeName(place: string): string {
  if (isOwnSurface(place)) return brand.name();
  if (place === "slack") return "Slack";
  if (place === "feishu") return t("core-views.usage.summary.feishu");
  if (place === "weixin") return t("core-views.usage.summary.weixin");
  if (place === "telegram") return t("core-views.usage.summary.telegram");
  return place;
}

/// A day's level of the most of a day (Codex's graded_levels): none 0, then 1 to 4 by quarters of the most.
export function level(value: number, most: number): number {
  if (value <= 0 || most <= 0) return 0;
  if (value * 4 > most * 3) return 4;
  if (value * 2 > most) return 3;
  if (value * 4 > most) return 2;
  return 1;
}

/// How many of a week's seven rows a bar fills, of the tallest (Codex's bar_levels): at least one for any at all.
function height(value: number, most: number): number {
  if (value <= 0 || most <= 0) return 0;
  return Math.ceil((value * WEEK_DAYS) / most);
}

/// The day `n` days after `day` (YYYY-MM-DD).
function plus(day: string, n: number): string {
  const ms = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10))) + n * DAY_MS;
  return localDay(ms, 0);
}

/// The weekday of `day`, Sunday 0.
function weekday(day: string): number {
  const ms = Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)));
  return (Math.floor(ms / DAY_MS) + 4) % 7;
}

/// The summary of `sources`' histories, `now` on a clock `offset` minutes east of UTC; `title` whose it is (the
/// workspace's name). Null where no station has a history to say.
export function usageSummary(sources: Source[], now: number, offset: number, title: string): J | null {
  const today = localDay(now, offset);
  const byDay = new Map<string, number>();
  const byStation: [string, number][] = [];
  const places = new Map<string, number>();
  let total = 0;
  let archived = 0;
  let remote = 0;
  let cards = 0;
  let picked = 0;
  let read = 0;
  let missing = 0;
  let incomplete = 0;
  let incompleteTokens = 0;
  let incompleteCards = false;
  let unknownAllDays = false;
  let lastIncompleteDay: string | null = null;
  // A station still filling its chat or remote-task statistics does not say them: their figures are not known.
  let archivedUnknown = false;
  let remoteUnknown = false;
  const num = (v: unknown, k: string): number => (typeof get(v, k) === "number" ? get(v, k) : 0);
  for (const s of sources) {
    const value = s.value !== undefined && "ok" in s.value ? s.value.ok : undefined;
    const full = get(value, "history");
    const history = full ?? get(value, "partialHistory");
    if (history === undefined || history === null) {
      missing++;
      unknownAllDays = true;
      continue;
    }
    if (get(history, "cardsIncomplete") === true) incompleteCards = true;
    // A history counted from a time on (a station whose statistics before did not hold every call): the days until
    // then are not known.
    const countedFrom = get(full, "since");
    if (typeof countedFrom === "number" && Number.isFinite(countedFrom)) {
      incomplete++;
      incompleteTokens++;
      const day = localDay(countedFrom, offset);
      if (lastIncompleteDay === null || day > lastIncompleteDay) lastIncompleteDay = day;
    } else if (full === undefined || full === null) {
      // A station from before its history was counted by quarter hour (2026-11-04) says what it has apart; this goes
      // after 2026-11-11.
      incomplete++;
      if (get(history, "tokensComplete") !== true) {
        incompleteTokens++;
        const since = get(value, "detailSince");
        if (typeof since !== "number" || !Number.isFinite(since)) unknownAllDays = true;
        else {
          const day = localDay(since, offset);
          if (lastIncompleteDay === null || day > lastIncompleteDay) lastIncompleteDay = day;
        }
      }
    }
    read++;
    if (typeof get(history, "archived") !== "number") archivedUnknown = true;
    if (typeof get(history, "remoteRuns") !== "number") remoteUnknown = true;
    archived += num(history, "archived");
    remote += num(history, "remoteRuns");
    cards += num(history, "cards");
    picked += num(history, "picked");
    const placed = get(history, "places");
    if (placed !== null && typeof placed === "object") for (const [k, n] of Object.entries(placed)) if (typeof n === "number") places.set(k, (places.get(k) ?? 0) + n);
    let mine = 0;
    for (const d of arr(get(history, "days"))) {
      const day = typeof get(d, "day") === "string" ? d.day : "";
      const tokens = num(d, "tokens");
      if (day === "" || day > today || tokens <= 0) continue;
      byDay.set(day, (byDay.get(day) ?? 0) + tokens);
      mine += tokens;
    }
    const boundedTotal = get(history, "tokens");
    if (typeof boundedTotal === "number" && Number.isFinite(boundedTotal)) mine = boundedTotal;
    total += mine;
    if (mine > 0) byStation.push([s.name, mine]);
  }
  if (read === 0) return null;
  const share = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : "—");
  const figures = [
    { label: t(incompleteTokens > 0 || missing > 0 ? "core-views.usage.summary.counted" : "core-views.usage.summary.lifetime"), value: count(total) },
    { label: t("core-views.usage.summary.archived"), value: archivedUnknown ? "—" : count(archived) },
    { label: t("core-views.usage.summary.remote"), value: remoteUnknown ? "—" : count(remote) },
    { label: t("core-views.usage.summary.picked"), value: incompleteCards || missing > 0 ? "—" : share(picked, cards) },
    { label: t("core-views.usage.summary.stations"), value: String(byStation.length) },
  ];
  // the year: 52 weeks of days, Sunday first, the last week today's (Codex's chart_start); a day after today none
  const totalDays = WEEKS * WEEK_DAYS;
  const start = plus(today, -weekday(today) - (WEEKS - 1) * WEEK_DAYS);
  const startMs = Date.UTC(Number(start.slice(0, 4)), Number(start.slice(5, 7)) - 1, Number(start.slice(8, 10)));
  const calDays: string[] = new Array(totalDays);
  const values: number[] = new Array(totalDays);
  let most = 0;
  for (let i = 0; i < totalDays; i++) {
    const day = localDay(startMs + i * DAY_MS, 0);
    calDays[i] = day;
    const v = byDay.get(day) ?? 0;
    values[i] = v;
    if (v > most) most = v;
  }
  const unknown = missing > 0 || incompleteTokens > 0;
  // The cutover day can contain earlier, unrecorded calls. Later days have full coverage only if every station
  // supplies a complete history or a known cutover; a missing station makes every day uncertain.
  const unknownDays: boolean[] = new Array(totalDays);
  const cells: number[] = new Array(totalDays);
  for (let i = 0; i < totalDays; i++) {
    const day = calDays[i]!;
    const afterToday = day > today;
    const u = !afterToday && (unknownAllDays || (lastIncompleteDay !== null && day <= lastIncompleteDay));
    unknownDays[i] = u;
    const v = values[i]!;
    cells[i] = afterToday || (u && v === 0) ? -1 : level(v, most);
  }
  const weeks: number[] = new Array(WEEKS);
  const running: number[] = new Array(WEEKS);
  const weekHasUnknown: boolean[] = new Array(WEEKS);
  const runningHasUnknown: boolean[] = new Array(WEEKS);
  let tallest = 0;
  let runningSum = 0;
  let anyUnknownSoFar = false;
  for (let w = 0; w < WEEKS; w++) {
    let wSum = 0;
    let wUnk = false;
    const base = w * WEEK_DAYS;
    for (let d = 0; d < WEEK_DAYS; d++) {
      wSum += values[base + d]!;
      if (unknownDays[base + d]) wUnk = true;
    }
    weeks[w] = wSum;
    if (wSum > tallest) tallest = wSum;
    runningSum += wSum;
    running[w] = runningSum;
    weekHasUnknown[w] = wUnk;
    if (wUnk) anyUnknownSoFar = true;
    runningHasUnknown[w] = anyUnknownSoFar;
  }
  const top = running[WEEKS - 1] ?? 0;
  // each month's name over the week its first days are in (Codex's month_labels)
  const months: J[] = [];
  const names = t("core-views.usage.summary.months").split(",");
  for (let w = 0; w < WEEKS; w++) {
    const day = calDays[w * WEEK_DAYS]!;
    if (Number(day.slice(8, 10)) <= 7) months.push({ week: w, label: names[Number(day.slice(5, 7)) - 1] ?? "" });
  }
  const year = most > 0;
  // what each is, said as the pointer rests on it: a day its date and tokens, a week its first day and tokens, the
  // running total as of the week's last day so far
  const noTokensLabel = t("core-views.usage.summary.no_tokens");
  const unknownLabel = t("core-views.usage.summary.unknown");
  const tokens = (n: number) => (n > 0 ? t("core-views.usage.summary.tokens", { n: count(n) }) : noTokensLabel);
  const tips: string[] = new Array(totalDays);
  for (let i = 0; i < totalDays; i++) {
    const day = calDays[i]!;
    if (day > today) {
      tips[i] = "";
    } else {
      const v = values[i]!;
      tips[i] = t("core-views.usage.summary.day_tip", { date: format.monthDayOf(day), tokens: unknownDays[i] && v === 0 ? unknownLabel : tokens(v) });
    }
  }
  const weekTips: string[] = new Array(WEEKS);
  const runningTips: string[] = new Array(WEEKS);
  for (let w = 0; w < WEEKS; w++) {
    const v = weeks[w]!;
    weekTips[w] = t("core-views.usage.summary.week_tip", { date: format.monthDayOf(calDays[w * WEEK_DAYS]!), tokens: weekHasUnknown[w] && v === 0 ? unknownLabel : tokens(v) });
    const rv = running[w]!;
    const last = calDays[w * WEEK_DAYS + WEEK_DAYS - 1]!;
    runningTips[w] = t("core-views.usage.summary.running_tip", { date: format.monthDayOf(last > today ? today : last), tokens: runningHasUnknown[w] && rv === 0 ? unknownLabel : tokens(rv) });
  }
  byStation.sort((x, y) => y[1] - x[1]);
  const placed = [...places].sort((x, y) => y[1] - x[1]);
  const partial = [
    ...(incompleteTokens > 0 ? [t("core-views.usage.summary.incomplete")] : missing > 0 ? [t("core-views.usage.summary.partial")] : []),
    ...(incompleteCards ? [t("core-views.usage.summary.decisions_unavailable")] : []),
  ].join(" ") || null;
  return {
    title,
    figures,
    activity: {
      title: t("core-views.usage.summary.activity"),
      sub: t("core-views.usage.summary.year"),
      views: [t("core-views.usage.summary.view.daily"), t("core-views.usage.summary.view.weekly"), t("core-views.usage.summary.view.cumulative")],
      weekdays: t("core-views.usage.summary.weekdays").split(","),
      months,
      cells,
      weekly: weeks.map((v) => height(v, tallest)),
      cumulative: running.map((v) => height(v, top)),
      tips,
      weekTips,
      runningTips,
      less: t("core-views.usage.summary.less"),
      more: t("core-views.usage.summary.more"),
      captions: year
        ? ["", t("core-views.usage.summary.weekly_caption", { n: count(tallest) }), t("core-views.usage.summary.cumulative_caption", { n: count(top) })]
        : Array(3).fill(t(unknown ? "core-views.usage.summary.no_year_incomplete" : "core-views.usage.summary.no_year")),
    },
    stations: {
      title: t("core-views.usage.summary.by_station"),
      items: byStation.map(([name, tokens]) => ({ name, value: `${t("core-views.usage.summary.tokens", { n: count(tokens) })} · ${share(tokens, total)}` })),
    },
    // (said only where the chats came from more than one place)
    ...(placed.length > 1
      ? {
          places: {
            title: t("core-views.usage.summary.places"),
            items: placed.map(([place, n]) => ({ name: placeName(place), value: t("core-views.usage.summary.chats_n", { n }) })),
          },
        }
      : {}),
    asOf: t("core-views.usage.summary.as_of", { date: format.monthDayOf(today) }),
    partial: partial ?? (incomplete > 0 ? t("core-views.usage.summary.incomplete") : null),
  };
}
