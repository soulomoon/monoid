// Times and sizes shared by the client and the operator's console. The caller supplies its own words.
import { local, localDay, remEuclid } from "./calendar.ts";

type Translate = (key: string, args?: Record<string, string | number>) => string;
const MINUTE = 60_000;

/// Rust's `{:.1}`: one decimal, rounded half to even on the binary value as Rust's formatting does.
export function fixed1(v: number): string {
  return v.toFixed(1);
}

/// Rust's `as i64` of a rounded f64: `f64::round` rounds half away from zero.
export function round(v: number): number {
  return v < 0 ? -Math.round(-v) : Math.round(v);
}

export function monthDay(t: Translate, month: number, day: number): string {
  return t(`core-logic.format.date.${month}`, { day });
}

export function durationIn(t: Translate, ms: number): string {
  if (ms < 1000) return `${round(ms)}ms`;
  const s = round(ms / 1000);
  if (s < 60) return t("core-logic.format.duration.s", { s });
  const m = Math.trunc(s / 60);
  if (m < 60) return t("core-logic.format.duration.ms", { m, s: s % 60 });
  return t("core-logic.format.duration.hm", { h: Math.trunc(m / 60), m: m % 60 });
}

const two = (n: number) => String(n).padStart(2, "0");

/// 14:05, local.
export function clock(ms: number, offsetMin: number): string {
  const [, , , , h, m] = local(ms, offsetMin);
  return `${two(h)}:${two(m)}`;
}

export function relativeTimeIn(t: Translate, ms: number, now: number, offsetMin: number): string {
  const seconds = round((now - ms) / 1000);
  if (seconds < 45) return t("core-logic.format.ago.now");
  const minutes = round(seconds / 60);
  if (minutes < 60) return t("core-logic.format.ago.minutes", { n: minutes });
  const hours = round(minutes / 60);
  if (hours < 24) return t("core-logic.format.ago.hours", { n: hours });
  const [, month, day] = local(ms, offsetMin);
  const time = clock(ms, offsetMin);
  // Yesterday is the calendar day before today, not 24 to 48 hours ago: 11/3 18:12 seen on 11/5 at noon is two days back.
  if (localDay(now, offsetMin) - localDay(ms, offsetMin) === 1) return t("core-logic.format.ago.yesterday", { time });
  return t("core-logic.format.date_time", { date: monthDay(t, month, day), time });
}

/// 9/20 14:05:09, local: a time in full, for a tip.
export function absoluteTime(ms: number, offsetMin: number): string {
  const [, month, day, , h, m] = local(ms, offsetMin);
  const s = remEuclid(Math.floor(ms / 1000), 60);
  return `${month}/${day} ${two(h)}:${two(m)}:${two(s)}`;
}

export function timeUntilIn(t: Translate, ms: number, now: number): string {
  const minutes = Math.max(round((ms - now) / MINUTE), 0);
  if (minutes < 60) return minutes <= 1 ? t("core-logic.format.until.minute") : t("core-logic.format.until.minutes", { n: minutes });
  const hours = round(minutes / 60);
  if (hours < 48) return t("core-logic.format.until.hours", { n: hours });
  return t("core-logic.format.until.days", { n: round(hours / 24) });
}

/// Bytes in the unit that suits them, one decimal below 10.
export function bytes(value: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = Math.max(value, 0);
  let unit = 0;
  while (n >= 1000 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return unit === 0 || n >= 10 ? `${round(n)} ${units[unit]}` : `${fixed1(n)} ${units[unit]}`;
}

export function dayLabelIn(t: Translate, ms: number, now: number, offsetMin: number): string {
  const diff = localDay(now, offsetMin) - localDay(ms, offsetMin);
  if (diff === 0) return t("core-logic.format.day.today");
  if (diff === 1) return t("core-logic.format.day.yesterday");
  const [, month, day, weekday] = local(ms, offsetMin);
  if (diff < 7) return t(`core-logic.format.weekday.${weekday}`);
  return monthDay(t, month, day);
}
