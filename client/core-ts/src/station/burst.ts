// What of a burst of a station's events (a chunk of its stream: what it told while the app was away, a busy station)
// is told on (link.ts). An event a later one of the same burst makes nothing of is not: an overview, and a patch of it,
// before a whole overview; a station's screens or terminals (each the whole list) before another of them; a word to read
// a page again (`move`, `workload`) before another. What the latest says is told in the place of the first, so what
// comes after it in the burst sees it as it is now, and a stream that ends in the middle of the burst (its id written
// down at a slice, link.ts) leaves nothing told that its next tells again on top of something older. Runs of patches
// after the last whole overview are told as one, in the place of the first, as setting what the last of them sets of
// each key and taking away what it takes away: each patch made the whole overview into text again, wrote it and made
// its parts again (data.ts `patchOverview`).
//
// A phone's chat waited 1,051 ms on `event.overview` and 236 ms on `event.overview-patch` in one burst, 2026-12-04.
import { isObject } from "../util.ts";

/// An event as the stream's parser gives it: its name, its data, its id.
export type Heard = readonly [name: string, data: string, id?: string];

/// Each a whole of what it says: of several in a burst, the latest says all of them.
const WHOLE = new Set(["screens", "terminals", "move", "workload"]);

/// What each event of `burst` is told as: its name and data (as it came, or what later ones of the burst make of it), or
/// null: nothing (a later one of the burst says it). Events of other names are told as they came, in their places.
/// Nothing is made one across a `missed`: what the station is read again for (link.ts `afresh`) is read as of where
/// the `missed` stands, so an event after it told before it would be undone by what that read brings.
export function coalesced(burst: readonly Heard[]): ([string, string] | null)[] {
  const out: ([string, string] | null)[] = [];
  let from = 0;
  for (let i = 0; i <= burst.length; i++) {
    if (i < burst.length && burst[i]![0] !== "missed") continue;
    for (const told of between(burst.slice(from, i))) out.push(told);
    if (i < burst.length) out.push([burst[i]![0], burst[i]![1]]);
    from = i + 1;
  }
  return out;
}

/// `coalesced` of events with no `missed` among them.
function between(burst: readonly Heard[]): ([string, string] | null)[] {
  const out: ([string, string] | null)[] = burst.map(([name, data]) => [name, data]);
  if (burst.length < 2) return out;
  // (the latest of each kind that says it whole, in the place of the first of that kind)
  const first = new Map<string, number>();
  const last = new Map<string, number>();
  burst.forEach(([name], i) => {
    if (!WHOLE.has(name)) return;
    if (!first.has(name)) first.set(name, i);
    last.set(name, i);
  });
  for (const [name, at] of first) {
    const latest = last.get(name)!;
    if (latest === at) continue;
    out[at] = [name, burst[latest]![1]];
    burst.forEach(([n], i) => {
      if (n === name && i !== at) out[i] = null;
    });
  }
  // The overview: the last whole one in the place of the first of the overview's events up to it.
  let whole = -1;
  for (let i = burst.length - 1; i >= 0 && whole < 0; i--) if (burst[i]![0] === "overview") whole = i;
  if (whole >= 0) {
    let from = -1;
    for (let i = 0; i <= whole; i++) {
      const name = burst[i]![0];
      if (name !== "overview" && name !== "overview-patch") continue;
      if (from < 0) {
        from = i;
        out[i] = ["overview", burst[whole]![1]];
      } else out[i] = null;
    }
  }
  // Patches after it: one, where there are several and each can be read.
  const patches: number[] = [];
  for (let i = whole + 1; i < burst.length; i++) if (burst[i]![0] === "overview-patch") patches.push(i);
  if (patches.length < 2) return out;
  const set = new Map<string, unknown>();
  const del = new Set<string>();
  const profilesPatch = new Map<string, unknown>();
  let positions: Map<string, number> | undefined;
  for (const i of patches) {
    let data: unknown;
    try {
      data = JSON.parse(burst[i]![1]);
    } catch {
      return out;
    }
    if (!isObject(data)) return out;
    // (as sync.ts reads one: a `set` that is no object sets nothing, a `del` that is no list takes nothing away)
    const s = data.set;
    const d = data.del;
    if (isObject(s)) {
      for (const [k, v] of Object.entries(s)) {
        set.set(k, v);
        del.delete(k);
        if (k === "profiles") {
          profilesPatch.clear();
          positions = undefined;
        }
      }
    }
    if (Array.isArray(d)) {
      for (const k of d) {
        if (typeof k !== "string") continue;
        del.add(k);
        set.delete(k);
        if (k === "profiles") {
          profilesPatch.clear();
          positions = undefined;
        }
      }
    }
    const pp = data.profilesPatch;
    if (pp !== undefined) {
      if (!isObject(pp) || !Array.isArray(pp.set)) return out;
      const items: [string, unknown][] = [];
      for (const item of pp.set) {
        if (!isObject(item) || typeof item.id !== "string" || item.id === "") return out;
        items.push([item.id, item]);
      }
      if (items.length > 0) {
        if (del.has("profiles")) return out;
        if (set.has("profiles")) {
          const base = set.get("profiles");
          if (!Array.isArray(base)) return out;
          // JSON.parse gave this burst its own array. Index it once, even across many one-row frames.
          if (!positions) {
            positions = new Map();
            for (let j = 0; j < base.length; j++) {
              const row = base[j];
              if (isObject(row) && typeof row.id === "string" && !positions.has(row.id)) positions.set(row.id, j);
            }
          }
          for (const [id, item] of items) {
            const idx = positions.get(id);
            if (idx === undefined) return out;
            base[idx] = item;
          }
        } else {
          for (const [id, item] of items) profilesPatch.set(id, item);
        }
      }
    }
  }
  const merged: Record<string, unknown> = { set: Object.fromEntries(set), del: [...del] };
  if (profilesPatch.size > 0) merged.profilesPatch = { set: [...profilesPatch.values()] };
  out[patches[0]!] = ["overview-patch", JSON.stringify(merged)];
  for (const i of patches.slice(1)) out[i] = null;
  return out;
}
