// Times in words beside the times, as the core puts them in every value it sends (client/core-ts/src/present.ts
// `times`, `stamp`): an object with one of the cloud's times (seconds) or a station's (milliseconds) gets
// `time: { <field>: Stamp }`, which the console's `Time` draws. The console's values are made here, without the core.
import { t } from "../../ui/src/words.ts";
import * as format from "../../../client/format.ts";
import type { Stamp } from "../core/shapes.ts";

/** Times kept in seconds (still.fail cloud's) and in milliseconds (the station's): present.ts SECONDS, MILLIS. */
const SECONDS = new Set(["created_at", "expires_at", "used_at", "last_used_at", "revoked_at", "last_seen", "lastSeen", "updated_at", "delivered_at", "added_at"]);
const MILLIS = new Set(["createdAt", "lastActiveAt", "lastUsedAt", "checkedAt", "resetsAt", "seenAt"]);

/** A moment in words (present.ts `stamp`). */
export function stampOf(ms: number, now: number, offsetMin: number): Stamp {
  return { past: ms <= now, at: ms, ago: format.relativeTimeIn(t, ms, now, offsetMin), full: format.absoluteTime(ms, offsetMin), until: format.timeUntilIn(t, ms, now) };
}

/** Every time in `value` in words beside it; a part with none is the part as it was. */
export function decorateTimes(value: unknown, now: number, offsetMin: number): unknown {
  if (Array.isArray(value)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const v = decorateTimes(value[i], now, offsetMin);
      if (v !== value[i]) (out ??= [...value])[i] = v;
    }
    return out ?? value;
  }
  if (value === null || typeof value !== "object") return value;
  const from = value as Record<string, unknown>;
  let map: Record<string, unknown> | null = null;
  let stamps: Record<string, Stamp> | null = null;
  for (const key of Object.keys(from)) {
    const v = from[key];
    if (typeof v === "number" && v > 0) {
      if (SECONDS.has(key)) (stamps ??= {})[key] = stampOf(v * 1000, now, offsetMin);
      else if (MILLIS.has(key)) (stamps ??= {})[key] = stampOf(v, now, offsetMin);
    } else if (key !== "time") {
      const shown = decorateTimes(v, now, offsetMin);
      if (shown !== v) (map ??= { ...from })[key] = shown;
    }
  }
  if (stamps) {
    map ??= { ...from };
    const had = from.time !== null && typeof from.time === "object" ? from.time as Record<string, unknown> : {};
    map.time = { ...had, ...stamps };
  }
  return map ?? value;
}

/** A field's time in words, as the value has it (`time.<field>`). */
export function stamp(of: object, field: string): Stamp | undefined {
  return (of as { time?: Record<string, Stamp> }).time?.[field];
}
