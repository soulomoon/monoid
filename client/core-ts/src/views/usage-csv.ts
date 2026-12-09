// Full untruncated CSV export for the `usage.csv` local read-only RPC,
// 1:1 with `pion/client-core/packages/present/src/usage_csv.pion`.
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { person as presentPerson } from "../present-person.ts";
import * as model from "../shapes/model.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import {
  AUTOMATED,
  CMFT_MANAGED,
  DELETED_CHATS,
  costSplitTexts,
  count,
  localDay,
  personRef,
  profileBilling,
  rowBilling,
  type BillingKind,
  type Source,
  type UsagePick,
} from "./usage.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);

const DAY_MS = 86_400_000;
const ONLY = ["people", "profiles", "models"];
const CMFT_SESSION = "channel:";

const okOf = (v: Source["value"]): J => (v !== undefined && "ok" in v ? v.ok : undefined);
const heldOffline = (s: Source): J => {
  if (s.online) return undefined;
  const value = okOf(s.value);
  return value !== undefined && get(value, "detailsPreparing") !== true ? value : undefined;
};
const counted = (s: Source): boolean => s.online || heldOffline(s) !== undefined;

function dayLabel(day: string): string {
  const part = (a: number, b: number) => {
    const n = Number(day.slice(a, b));
    return Number.isInteger(n) ? n : 0;
  };
  return `${part(5, 7)}/${part(8, 10)}`;
}

/// Sanitize a workspace scope string into a safe filename token by Unicode code points.
export function sanitizeCsvScope(scope: string): string {
  let out = "";
  for (const ch of scope) {
    const cp = ch.codePointAt(0)!;
    const ok = (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || cp === 45 || cp === 95;
    out += ok ? ch : "_";
  }
  return out === "" ? "workspace" : out;
}

const isCsvSpace = (c: number): boolean =>
  c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0d || c === 0x0b || c === 0x0c || c === 0xa0 || c === 0x3000;

const isFormulaLead = (c: number): boolean =>
  c === 0x3d || c === 0x2b || c === 0x2d || c === 0x40 || c === 0xff1d || c === 0xff0b || c === 0xff0d || c === 0xff20;

/// RFC-4180 CSV text cell escaping with OWASP spreadsheet formula injection defense.
/// Any non-empty text starting with `\t`/`\r`/`\n`, or whose first non-whitespace character is
/// ASCII `=`, `+`, `-`, `@` or fullwidth `＝`, `＋`, `－`, `＠`, is prefixed with `'`.
export function csvText(raw: string): string {
  let s = raw;
  if (s.length > 0) {
    const c0 = s.charCodeAt(0);
    let danger = c0 === 0x09 || c0 === 0x0a || c0 === 0x0d;
    if (!danger) {
      let i = 0;
      while (i < s.length && isCsvSpace(s.charCodeAt(i))) i++;
      if (i < s.length && isFormulaLead(s.charCodeAt(i))) danger = true;
    }
    if (danger) s = `'${s}`;
  }
  if (s.includes(",") || s.includes('"') || s.includes("\n") || s.includes("\r")) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function csvInt(n: number): string {
  const r = Math.round(n);
  return r === 0 ? "0" : String(r);
}

/// Format a USD estimate to 6 decimals with half-away-from-zero integer micro-dollar rounding,
/// identical to Pion `usage_csv_usd`.
export function csvUsd(n: number): string {
  if (Math.abs(n) < 1e-12) return "0.000000";
  const neg = n < 0;
  const v = neg ? -n : n;
  const scaled = Math.floor(v * 1e6 + 0.5);
  const whole = Math.floor(scaled / 1e6);
  const frac = String(scaled % 1e6).padStart(6, "0");
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

class CsvBucket {
  calls = 0;
  unpriced = 0;
  input = 0;
  cacheRead = 0;
  cacheWrite = 0;
  output = 0;
  totalCost = 0;
  apiCost = 0;
  subCost = 0;
  otherCost = 0;
  apiCalls = 0;
  subCalls = 0;
  otherCalls = 0;

  add(cost: number | null, calls: number, input: number, cacheRead: number, cacheWrite: number, output: number, billing: BillingKind): void {
    if (cost !== null) {
      this.totalCost += cost;
      if (billing === "api") this.apiCost += cost;
      else if (billing === "subscription") this.subCost += cost;
      else this.otherCost += cost;
    } else {
      this.unpriced += calls;
    }
    if (billing === "api") this.apiCalls += calls;
    else if (billing === "subscription") this.subCalls += calls;
    else this.otherCalls += calls;
    this.calls += calls;
    this.input += input;
    this.cacheRead += cacheRead;
    this.cacheWrite += cacheWrite;
    this.output += output;
  }

  tokens(): number {
    return this.input + this.cacheRead + this.cacheWrite + this.output;
  }
}

type CsvRowItem = {
  key: string;
  title: string;
  billing: string;
  deleted: boolean;
  bucket: CsvBucket;
};

function formatRow(section: string, key: string, name: string, billing: string, b: CsvBucket): string {
  return [
    csvText(section),
    csvText(key),
    csvText(name),
    csvText(billing),
    csvInt(b.calls),
    csvInt(b.unpriced),
    csvInt(b.input),
    csvInt(b.cacheRead),
    csvInt(b.cacheWrite),
    csvInt(b.output),
    csvInt(b.tokens()),
    csvUsd(b.totalCost),
    csvUsd(b.apiCost),
    csvUsd(b.subCost),
    csvUsd(b.otherCost),
  ].join(",");
}

function formatNoteRow(key: string, text: string): string {
  return `${csvText("note")},${csvText(key)},${csvText(text)},,,,,,,,,,,,`;
}

function sortItems(items: CsvRowItem[]): CsvRowItem[] {
  return [...items].sort(
    (a, b) =>
      (a.deleted ? 1 : 0) - (b.deleted ? 1 : 0) ||
      b.bucket.totalCost - a.bucket.totalCost ||
      b.bucket.calls - a.bucket.calls ||
      (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
  );
}

const CSV_HEADER =
  "section,key,name,billing,calls,unpriced_calls,input_tokens,cache_read_tokens,cache_write_tokens,output_tokens,total_tokens,total_est_usd,payg_api_est_usd,subscription_est_usd,other_est_usd";

const MAX_USAGE_CSV_DAYS = 2147483647;

export type UsageCsvParams = {
  scope: string;
  days: number;
  day: string | undefined;
  only: { list: string; key: string } | undefined;
  autoToOwner: boolean;
};

/// Zero-dependency parameter parser for the `usage.csv` local read-only RPC,
/// 1:1 with `pion/client-core/packages/sync/src/cc_topics_usage.pion` `call_usage_csv`.
export function parseUsageCsvParams(params: unknown): UsageCsvParams {
  if (!isObject(params)) throw CoreError.invalid("invalid params");
  const rawScope = get(params, "scope");
  if (rawScope === undefined) throw CoreError.invalid("missing field `scope`");
  if (typeof rawScope !== "string") throw CoreError.invalid("invalid type for `scope`, expected a string");
  const scope = rawScope.trim();
  if (scope === "") throw CoreError.invalid("missing field `scope`");

  const rawDays = get(params, "days");
  let days = 7;
  if (rawDays !== undefined && rawDays !== null) {
    if (typeof rawDays !== "number") throw CoreError.invalid("invalid type for `days`, expected u64");
    if (!Number.isFinite(rawDays) || Math.floor(rawDays) !== rawDays || rawDays < 1 || rawDays > MAX_USAGE_CSV_DAYS) {
      throw CoreError.invalid("invalid value: `days` must be a positive integer");
    }
    days = rawDays;
  }

  const rawDay = get(params, "day");
  let day: string | undefined;
  if (rawDay !== undefined && rawDay !== null) {
    if (typeof rawDay !== "string") throw CoreError.invalid("invalid type for `day`, expected a string");
    if (rawDay !== "") day = rawDay;
  }

  const rawOnly = get(params, "only");
  let only: { list: string; key: string } | undefined;
  if (rawOnly !== undefined && rawOnly !== null) {
    if (!isObject(rawOnly)) throw CoreError.invalid("invalid type: expected object for `only`");
    const ol = get(rawOnly, "list");
    const ok = get(rawOnly, "key");
    if ((ol !== "people" && ol !== "profiles" && ol !== "models") || typeof ok !== "string") {
      throw CoreError.invalid("invalid value for `only`");
    }
    only = { list: ol, key: ok };
  }

  const rawAuto = get(params, "autoToOwner");
  let autoToOwner = false;
  if (rawAuto !== undefined) {
    if (typeof rawAuto !== "boolean") throw CoreError.invalid("invalid type for `autoToOwner`, expected a boolean");
    autoToOwner = rawAuto;
  }

  return { scope, days, day, only, autoToOwner };
}

function bucketBilling(b: CsvBucket): string {
  const hasApi = b.apiCalls > 0 || b.apiCost > 0;
  const hasSub = b.subCalls > 0 || b.subCost > 0;
  const hasOther = b.otherCalls > 0 || b.otherCost > 0;
  const kinds = (hasApi ? 1 : 0) + (hasSub ? 1 : 0) + (hasOther ? 1 : 0);
  if (kinds > 1) return "mixed";
  if (hasApi) return "api";
  if (hasSub) return "subscription";
  if (hasOther) return "other";
  return "";
}

/// Generate a complete, untruncated UTF-8 BOM CSV export matching the current usage filter.
export function usageCsv(
  sources: Source[],
  scope: string,
  daysAsked: number,
  now: number,
  offset: number,
  me: J,
  members: J[],
  pick: UsagePick = {},
  accounts: J[] = [],
): { filename: string; csv: string } {
  const days = Math.min(Math.max(daysAsked, 1), 30);
  const dayList: string[] = [];
  for (let i = days - 1; i >= 0; i--) dayList.push(localDay(now - i * DAY_MS, offset));
  const first = dayList[0]!;
  const today = localDay(now, offset);
  const onlyList = get(pick.only, "list");
  const onlyKey = get(pick.only, "key");
  const only: { list: string; key: string } | null =
    typeof onlyList === "string" && ONLY.includes(onlyList) && typeof onlyKey === "string" ? { list: onlyList, key: onlyKey } : null;
  const dayOnly = typeof pick.day === "string" && dayList.includes(pick.day) ? pick.day : null;
  const autoToOwner = pick.autoToOwner === true;

  const summary = new CsvBucket();
  const byDay = new Map<string, CsvBucket>(dayList.map((d) => [d, new CsvBucket()]));
  const people = new Map<string, CsvRowItem>();
  const chats = new Map<string, CsvRowItem>();
  const profiles = new Map<string, CsvRowItem>();
  const models = new Map<string, CsvRowItem>();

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
    return {
      ...there,
      ...here,
      email: there.email ?? null,
      ...(typeof get(here, "picture") === "string" ? {} : typeof get(there, "picture") === "string" ? { picture: there.picture } : {}),
    };
  };
  const accountOf = new Map<string, J>();
  for (const a of accounts) for (const m of arr(get(a, "members"))) accountOf.set(`${get(m, "station")}/${get(m, "profileId")}`, a);

  const modelCache = new Map<string, { key: string; name: string }>();
  const modelInfo = (m: string): { key: string; name: string } => {
    let hit = modelCache.get(m);
    if (hit === undefined) {
      hit = { key: model.key(m), name: m === "" ? "" : model.name(m) };
      modelCache.set(m, hit);
    }
    return hit;
  };
  const cmftManagedName = t("core-views.usage.cmft_managed");
  const automatedName = t("core-views.usage.automated");
  const unknownPersonName = t("core-views.usage.unknown_person");

  let readableCount = 0;
  let unreadCount = 0;
  let firstErr: string | null = null;
  let reading = false;
  let detailsPreparing = false;
  let since: number | null = null;
  const notes: string[] = [];

  for (const s of sources) {
    if (!s.online) {
      const held = heldOffline(s) !== undefined;
      notes.push(t(held ? "core-views.usage.note.offline_held" : "core-views.usage.note.offline", { name: s.name }));
      if (!held) continue;
    }
    if (s.value === undefined) {
      unreadCount++;
      continue;
    }
    if ("err" in s.value) {
      const e = s.value.err;
      const note = e.status === 404 ? t("core-views.usage.note.outdated", { name: s.name }) : t("core-views.named_error", { name: s.name, error: e.message });
      if (firstErr === null) firstErr = note;
      notes.push(note);
      continue;
    }
    const value = s.value.ok as J;
    if (get(value, "detailsPreparing") === true) {
      detailsPreparing = true;
      continue;
    }
    readableCount++;
    reading ||= get(value, "reading") === true;
    if (typeof get(value, "since") === "number") since = since === null ? value.since : Math.min(since, value.since);
    const threads = get(value, "threads") ?? null;
    const stationPeople = get(value, "people") ?? null;
    const stationProfiles = get(value, "profiles") ?? null;
    const stationOwners = get(value, "owners") ?? null;
    const resolvedPeople = new Map<string | null, { knownPerson: J; personKey: string; name: string }>();
    const resolvePerson = (reference: string | null) => {
      let hit = resolvedPeople.get(reference);
      if (hit !== undefined) return hit;
      const knownPerson = personOf(stationPeople, reference);
      const person = presentPerson(knownPerson !== undefined ? knownPerson : { id: reference ?? "", name: unknownPersonName, email: null }, me, members);
      const personKey = (
        typeof person.email === "string" && person.email !== ""
          ? person.email
          : reference !== null
            ? personRef(reference)
            : typeof person.id === "string"
              ? person.id
              : ""
      ).toLowerCase();
      const name = typeof person.shown?.display === "string" ? person.shown.display : "";
      hit = { knownPerson, personKey, name };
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

    for (const row of arr(get(value, "rows"))) {
      const day = typeof get(row, "day") === "string" ? row.day : "";
      if (firstDetailDay !== null && day < firstDetailDay) continue;
      const dayBucket = byDay.get(day);
      if (dayBucket === undefined) continue;
      if (dayOnly !== null && day !== dayOnly) continue;

      const rawReference = text(row, "person");
      const session = text(row, "session") ?? "";
      const managed = session.startsWith(CMFT_SESSION);
      const rawAutomated = rawReference === AUTOMATED;
      const ownerRef = rawAutomated && !managed && session !== "" ? text(stationOwners, session) : null;
      const resolvedOwner = ownerRef !== null && ownerRef !== "" && ownerRef !== AUTOMATED ? ownerRef : null;
      const reference = autoToOwner && resolvedOwner !== null ? resolvedOwner : rawReference;
      const automated = reference === AUTOMATED;

      let personKey: string;
      let name: string;
      if (automated) {
        personKey = managed ? CMFT_MANAGED : AUTOMATED;
        name = managed ? cmftManagedName : automatedName;
      } else {
        const resolved = resolvePerson(reference);
        if (managed && resolved.knownPerson === undefined) {
          personKey = CMFT_MANAGED;
          name = cmftManagedName;
        } else {
          personKey = resolved.personKey;
          name = resolved.name;
        }
      }

      const thread = typeof get(row, "thread") === "number" && Number.isInteger(row.thread) && row.thread >= 0 ? (row.thread as number) : null;
      const known = thread !== null ? get(threads, String(thread)) : undefined;
      const ownChatKey = `${s.address}/${thread !== null ? thread : session}`;
      const chatKey = typeof get(known, "title") === "string" ? ownChatKey : managed ? CMFT_MANAGED : DELETED_CHATS;
      const profile = text(row, "profile") ?? "";
      const account = accountOf.get(`${s.address}/${profile}`);
      const profileKey = account !== undefined && typeof get(account, "key") === "string" && account.key !== "" ? (account.key as string) : `${s.address}/${profile}`;
      const m = text(row, "model") ?? "";
      const mi = modelInfo(m);

      if (only !== null) {
        const matched = only.list === "people" ? personKey : only.list === "profiles" ? profileKey : mi.key;
        if (matched !== only.key) continue;
      }

      const rowCost: number | null = typeof get(row, "cost") === "number" ? (row.cost as number) : null;
      const rowCalls = typeof get(row, "calls") === "number" ? (row.calls as number) : 0;
      const rowInput = typeof get(row, "input") === "number" ? (row.input as number) : 0;
      const rowCacheRead = typeof get(row, "cacheRead") === "number" ? (row.cacheRead as number) : 0;
      const rowCacheWrite = typeof get(row, "cacheWrite") === "number" ? (row.cacheWrite as number) : 0;
      const rowOutput = typeof get(row, "output") === "number" ? (row.output as number) : 0;
      const billing = rowBilling(row, profileBilling(account, get(stationProfiles, profile)));

      summary.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);
      dayBucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let pItem = people.get(personKey);
      if (pItem === undefined) {
        pItem = { key: personKey, title: name, billing: "", deleted: false, bucket: new CsvBucket() };
        people.set(personKey, pItem);
      }
      pItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let cItem = chats.get(chatKey);
      if (cItem === undefined) {
        if (chatKey === DELETED_CHATS) {
          cItem = { key: chatKey, title: t("core-views.usage.deleted_chat"), billing: "", deleted: true, bucket: new CsvBucket() };
        } else if (chatKey === CMFT_MANAGED) {
          cItem = { key: chatKey, title: cmftManagedName, billing: "", deleted: false, bucket: new CsvBucket() };
        } else {
          const title = known.title || t("core-views.new_chat");
          cItem = { key: chatKey, title, billing: "", deleted: false, bucket: new CsvBucket() };
        }
        chats.set(chatKey, cItem);
      }
      cItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let prItem = profiles.get(profileKey);
      if (prItem === undefined) {
        const pname = get(get(stationProfiles, profile), "name");
        const atitle = get(account, "title");
        const title =
          typeof atitle === "string" && atitle !== ""
            ? atitle
            : typeof pname === "string" && pname !== ""
              ? pname
              : profile === ""
                ? t("core-views.usage.unknown_account")
                : t("core-views.usage.deleted_account", { profile });
        prItem = { key: profileKey, title, billing, deleted: false, bucket: new CsvBucket() };
        profiles.set(profileKey, prItem);
      }
      prItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);

      let mItem = models.get(mi.key);
      if (mItem === undefined) {
        mItem = { key: mi.key, title: m === "" ? t("core-views.usage.unknown_which_model") : mi.name, billing: "", deleted: false, bucket: new CsvBucket() };
        models.set(mi.key, mItem);
      }
      mItem.bucket.add(rowCost, rowCalls, rowInput, rowCacheRead, rowCacheWrite, rowOutput, billing);
    }
  }

  if (readableCount === 0 && firstErr !== null) {
    throw new CoreError("unavailable", firstErr);
  }
  if (readableCount === 0 && (unreadCount > 0 || detailsPreparing)) {
    throw new CoreError("unavailable", t("core-views.usage.note.reading"));
  }

  const lines: string[] = [CSV_HEADER];
  const dayShown = dayOnly !== null ? (dayOnly === today ? t("core-views.usage.today") : dayLabel(dayOnly)) : null;
  const periodKey = dayOnly ?? `${first}..${today}`;
  const periodName = dayShown ?? t("core-views.usage.period", { n: days });
  lines.push(formatRow("summary", periodKey, periodName, "", summary));

  for (const d of dayList) {
    if (dayOnly !== null && d !== dayOnly) continue;
    const b = byDay.get(d)!;
    lines.push(formatRow("daily", d, dayLabel(d), "", b));
  }
  for (const item of sortItems([...profiles.values()])) {
    lines.push(formatRow("profiles", item.key, item.title, bucketBilling(item.bucket), item.bucket));
  }
  for (const item of sortItems([...people.values()])) {
    lines.push(formatRow("people", item.key, item.title, "", item.bucket));
  }
  for (const item of sortItems([...models.values()])) {
    lines.push(formatRow("models", item.key, item.title, "", item.bucket));
  }
  for (const item of sortItems([...chats.values()])) {
    lines.push(formatRow("chats", item.key, item.title, "", item.bucket));
  }

  const finalNotes: string[] = [];
  if (reading || detailsPreparing || unreadCount > 0) finalNotes.push(t("core-views.usage.note.reading"));
  for (const n of notes) finalNotes.push(n);
  if (since !== null && localDay(since, offset) > first) {
    const [month, day] = dayLabel(localDay(since, offset)).split("/");
    finalNotes.push(t("core-views.usage.note.since", { month, day }));
  }
  if (summary.unpriced > 0) finalNotes.push(t("core-views.usage.note.unpriced", { n: count(summary.unpriced) }));
  for (let i = 0; i < finalNotes.length; i++) {
    lines.push(formatNoteRow(`note_${i + 1}`, finalNotes[i]!));
  }
  const hasApi = summary.apiCalls > 0 || summary.apiCost > 0;
  const hasSub = summary.subCalls > 0 || summary.subCost > 0;
  const hasOther = summary.otherCalls > 0 || summary.otherCost > 0;
  const { basisText } = costSplitTexts(hasApi, hasSub, hasOther, summary.unpriced);
  lines.push(formatNoteRow("basis", basisText));

  const safeScope = sanitizeCsvScope(scope);
  const filename = dayOnly !== null ? `usage-${safeScope}-${dayOnly}.csv` : `usage-${safeScope}-${days}d-${today}.csv`;
  return { filename, csv: `\uFEFF${lines.join("\r\n")}\r\n` };
}
