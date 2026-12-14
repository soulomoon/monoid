// Compact tuple codec, prefix SHA-256, bounds extraction, and tail/full merge for `GET /profiles/pace`.
// 1:1 with `pion/client-core/packages/sync/src/pace_codec.pion` and `station/src/accounts/pace.ts`.
import { equal, hex, isObject, sha256, utf8 } from "../util.ts";

export type PaceWindowTuple =
  | [number, number | null, number | null, string | null]
  | [number, number | null, number | null, string | null, string | null]
  | [number, number | null, number | null, string | null, string | null, string | null]
  | [number, number | null, number | null, string | null, string | null, string | null, string | null];
export type PaceQuotaTuple = [number, number, PaceWindowTuple[]];
export type PaceSpendTuple = [number, string, number];
export type PaceProfileTuple = [PaceQuotaTuple[], PaceSpendTuple[]];
export type PaceSpeedTuple = [number, string, number, number];
export type PaceCacheTuple =
  | [number, string, string, number, number, number, number, number, number, number, number, number]
  | [number, string, string, number, number, number, number, number, number, number, number, number, number];

export type PaceCompact = {
  compact: 1;
  nowAt?: number;
  fromHour: number;
  profiles: Record<string, PaceProfileTuple>;
  speedHours: PaceSpeedTuple[];
  speedQuarters: PaceSpeedTuple[];
  cacheHours: PaceCacheTuple[];
  cacheQuarters: PaceCacheTuple[];
};

export type PaceBounds = {
  fromHour: number;
  maxHour: number;
  maxQuarter: number;
};

export type PaceTailReq = {
  fromHour: number;
  sinceHour: number;
  sinceQuarter: number;
  prefix: string;
};

export type MergePaceResult =
  | { kind: "unchanged"; value: unknown; rev: string | null }
  | { kind: "refetch" }
  | { kind: "merged"; changed: boolean; value: unknown; rev: string | null };

const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;
const asNum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const asInt = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);

function encodeWindowTuple(w: unknown): PaceWindowTuple | null {
  if (!isObject(w)) return null;
  const usedPercent = asNum(w.usedPercent);
  if (usedPercent === null) return null;
  const resetsAt = w.resetsAt === null || w.resetsAt === undefined ? null : asNum(w.resetsAt);
  const minutes = w.minutes === null || w.minutes === undefined ? null : asNum(w.minutes);
  const scope = typeof w.scope === "string" ? w.scope : null;
  const label = typeof w.label === "string" ? w.label : null;
  const kind = typeof w.kind === "string" ? w.kind : null;
  const group = typeof w.group === "string" ? w.group : null;
  if (group !== null) return [usedPercent, resetsAt, minutes, scope, label, kind, group];
  if (kind !== null) return [usedPercent, resetsAt, minutes, scope, label, kind];
  if (label !== null) return [usedPercent, resetsAt, minutes, scope, label];
  return [usedPercent, resetsAt, minutes, scope];
}

function decodeWindowTuple(t: unknown): Record<string, unknown> | null {
  if (!Array.isArray(t) || t.length < 4 || t.length > 7) return null;
  const usedPercent = asNum(t[0]);
  if (usedPercent === null) return null;
  const resetsAt = t[1] === null ? null : asNum(t[1]);
  if (t[1] !== null && resetsAt === null) return null;
  const minutes = t[2] === null ? null : asNum(t[2]);
  if (t[2] !== null && minutes === null) return null;
  const scope = t[3] === null ? null : typeof t[3] === "string" ? t[3] : undefined;
  if (scope === undefined) return null;
  const out: Record<string, unknown> = {};
  if (typeof t[4] === "string") out.label = t[4];
  if (typeof t[5] === "string") out.kind = t[5];
  if (typeof t[6] === "string") out.group = t[6];
  out.scope = scope;
  out.usedPercent = usedPercent;
  out.resetsAt = resetsAt;
  out.minutes = minutes;
  return out;
}

function encodeProfileTuple(p: unknown): PaceProfileTuple {
  if (!isObject(p)) return [[], []];
  const quotas: PaceQuotaTuple[] = [];
  if (Array.isArray(p.quotas)) {
    for (const q of p.quotas) {
      if (!isObject(q)) continue;
      const hour = asInt(q.hour);
      const at = asNum(q.at);
      if (hour === null || at === null || !Array.isArray(q.windows)) continue;
      const ws: PaceWindowTuple[] = [];
      for (const w of q.windows) {
        const wt = encodeWindowTuple(w);
        if (wt !== null) ws.push(wt);
      }
      quotas.push([hour, at, ws]);
    }
    quotas.sort((a, b) => a[0] - b[0]);
  }
  const spend: PaceSpendTuple[] = [];
  if (Array.isArray(p.spend)) {
    for (const s of p.spend) {
      if (!isObject(s)) continue;
      const hour = asInt(s.hour);
      const weight = asNum(s.weight);
      if (hour === null || typeof s.scope !== "string" || weight === null) continue;
      spend.push([hour, s.scope, round6(weight)]);
    }
    spend.sort((a, b) => a[0] - b[0] || cmpStr(a[1], b[1]));
  }
  return [quotas, spend];
}

export function decodeCompactProfile(t: unknown): { quotas: Record<string, unknown>[]; spend: Record<string, unknown>[] } | null {
  if (!Array.isArray(t) || t.length !== 2 || !Array.isArray(t[0]) || !Array.isArray(t[1])) return null;
  const quotas: Record<string, unknown>[] = [];
  for (const q of t[0]) {
    if (!Array.isArray(q) || q.length !== 3 || !Array.isArray(q[2])) return null;
    const hour = asInt(q[0]);
    const at = asNum(q[1]);
    if (hour === null || at === null) return null;
    const windows: Record<string, unknown>[] = [];
    for (const w of q[2]) {
      const dec = decodeWindowTuple(w);
      if (dec === null) return null;
      windows.push(dec);
    }
    quotas.push({ hour, at, windows });
  }
  const spend: Record<string, unknown>[] = [];
  for (const s of t[1]) {
    if (!Array.isArray(s) || s.length !== 3) return null;
    const hour = asInt(s[0]);
    const weight = asNum(s[2]);
    if (hour === null || typeof s[1] !== "string" || weight === null) return null;
    spend.push({ hour, scope: s[1], weight });
  }
  return { quotas, spend };
}

function encodeSpeedList(list: unknown): PaceSpeedTuple[] {
  if (!Array.isArray(list)) return [];
  const out: PaceSpeedTuple[] = [];
  for (const r of list) {
    if (!isObject(r)) continue;
    const at = asInt(r.at);
    const output = asNum(r.output);
    const ms = asNum(r.ms);
    if (at === null || typeof r.model !== "string" || output === null || ms === null) continue;
    out.push([at, r.model, output, ms]);
  }
  out.sort((a, b) => a[0] - b[0] || cmpStr(a[1], b[1]));
  return out;
}

export function decodeCompactSpeedList(list: unknown): Record<string, unknown>[] | null {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return null;
  const out: Record<string, unknown>[] = [];
  for (const r of list) {
    if (!Array.isArray(r) || r.length !== 4) return null;
    const at = asInt(r[0]);
    const output = asNum(r[2]);
    const ms = asNum(r[3]);
    if (at === null || typeof r[1] !== "string" || output === null || ms === null) return null;
    out.push({ at, model: r[1], output, ms });
  }
  return out;
}

function encodeCacheList(list: unknown): PaceCacheTuple[] {
  if (!Array.isArray(list)) return [];
  const out: PaceCacheTuple[] = [];
  for (const r of list) {
    if (!isObject(r)) continue;
    const at = asInt(r.at);
    const totalIn = asNum(r.totalIn);
    const cacheRead = asNum(r.cacheRead);
    const cont = asNum(r.cont);
    const drop = asNum(r.drop);
    const dropHot = asNum(r.dropHot);
    const dropTtl = asNum(r.dropTtl);
    const dropSwitch = asNum(r.dropSwitch);
    const expTok = asNum(r.expTok);
    const lostTok = asNum(r.lostTok);
    if (
      at === null || typeof r.model !== "string" || typeof r.runtime !== "string" ||
      totalIn === null || cacheRead === null || cont === null || drop === null ||
      dropHot === null || dropTtl === null || dropSwitch === null || expTok === null || lostTok === null
    ) continue;
    const pen = asNum(r.penaltyUsd);
    if (pen !== null) {
      out.push([at, r.model, r.runtime, totalIn, cacheRead, cont, drop, dropHot, dropTtl, dropSwitch, expTok, lostTok, round6(pen)]);
    } else {
      out.push([at, r.model, r.runtime, totalIn, cacheRead, cont, drop, dropHot, dropTtl, dropSwitch, expTok, lostTok]);
    }
  }
  out.sort((a, b) => a[0] - b[0] || cmpStr(a[2], b[2]) || cmpStr(a[1], b[1]));
  return out;
}

export function decodeCompactCacheList(list: unknown): Record<string, unknown>[] | null {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return null;
  const out: Record<string, unknown>[] = [];
  for (const r of list) {
    if (!Array.isArray(r) || (r.length !== 12 && r.length !== 13)) return null;
    const at = asInt(r[0]);
    const totalIn = asNum(r[3]);
    const cacheRead = asNum(r[4]);
    const cont = asNum(r[5]);
    const drop = asNum(r[6]);
    const dropHot = asNum(r[7]);
    const dropTtl = asNum(r[8]);
    const dropSwitch = asNum(r[9]);
    const expTok = asNum(r[10]);
    const lostTok = asNum(r[11]);
    if (
      at === null || typeof r[1] !== "string" || typeof r[2] !== "string" ||
      totalIn === null || cacheRead === null || cont === null || drop === null ||
      dropHot === null || dropTtl === null || dropSwitch === null || expTok === null || lostTok === null
    ) return null;
    const row: Record<string, unknown> = {
      at,
      model: r[1],
      runtime: r[2],
      totalIn,
      cacheRead,
      cont,
      drop,
      dropHot,
      dropTtl,
      dropSwitch,
      expTok,
      lostTok,
    };
    if (r.length === 13) {
      const pen = asNum(r[12]);
      if (pen === null) return null;
      row.penaltyUsd = pen;
    }
    out.push(row);
  }
  return out;
}

/// Encodes a canonical PaceView into the deterministic `compact=1` tuple form (omitting empty profiles, sorted keys).
export function encodePaceCompact(view: unknown): PaceCompact {
  const v = isObject(view) ? view : {};
  const fromHour = asInt(v.fromHour) ?? 0;
  const profiles: Record<string, PaceProfileTuple> = {};
  if (isObject(v.profiles)) {
    const raw = v.profiles as Record<string, unknown>;
    const keys = Object.keys(raw).sort(cmpStr);
    for (const id of keys) {
      const encoded = encodeProfileTuple(raw[id]);
      if (encoded[0].length > 0 || encoded[1].length > 0) profiles[id] = encoded;
    }
  }
  const out: PaceCompact = {
    compact: 1,
    fromHour,
    profiles,
    speedHours: encodeSpeedList(v.speedHours),
    speedQuarters: encodeSpeedList(v.speedQuarters),
    cacheHours: encodeCacheList(v.cacheHours),
    cacheQuarters: encodeCacheList(v.cacheQuarters),
  };
  const nowAt = asNum(v.nowAt);
  if (nowAt !== null) out.nowAt = nowAt;
  return out;
}

/// Unpacks a `compact=1` full response or persisted compact body into a canonical PaceView object.
export function decodePaceCompact(said: unknown): Record<string, unknown> | null {
  if (!isObject(said) || said.compact !== 1 || !isObject(said.profiles)) return null;
  const rawProfiles = said.profiles as Record<string, unknown>;
  const profiles: Record<string, unknown> = {};
  for (const id of Object.keys(rawProfiles)) {
    const dec = decodeCompactProfile(rawProfiles[id]);
    if (dec === null) return null;
    profiles[id] = dec;
  }
  const speedHours = decodeCompactSpeedList(said.speedHours);
  const speedQuarters = decodeCompactSpeedList(said.speedQuarters);
  const cacheHours = decodeCompactCacheList(said.cacheHours);
  const cacheQuarters = decodeCompactCacheList(said.cacheQuarters);
  if (speedHours === null || speedQuarters === null || cacheHours === null || cacheQuarters === null) return null;
  const out: Record<string, unknown> = { profiles };
  if (said.nowAt !== undefined) out.nowAt = said.nowAt;
  if (said.fromHour !== undefined) out.fromHour = said.fromHour;
  out.speedHours = speedHours;
  out.speedQuarters = speedQuarters;
  out.cacheHours = cacheHours;
  out.cacheQuarters = cacheQuarters;
  return out;
}

/// Extracts `(fromHour, maxHour, maxQuarter)` bounds from a canonical or compact PaceView.
export function paceBounds(view: unknown): PaceBounds {
  const v = isObject(view) ? view : {};
  const fromHour = asInt(v.fromHour) ?? 0;
  let maxHour = fromHour;
  let maxQuarter = (fromHour + 184) * 4;
  if (isObject(v.profiles)) {
    for (const p of Object.values(v.profiles as Record<string, unknown>)) {
      if (Array.isArray(p) && p.length === 2) {
        if (Array.isArray(p[0])) {
          for (const q of p[0]) if (Array.isArray(q) && typeof q[0] === "number" && q[0] > maxHour) maxHour = q[0];
        }
        if (Array.isArray(p[1])) {
          for (const s of p[1]) if (Array.isArray(s) && typeof s[0] === "number" && s[0] > maxHour) maxHour = s[0];
        }
      } else if (isObject(p)) {
        if (Array.isArray(p.quotas)) {
          for (const q of p.quotas) if (isObject(q) && typeof q.hour === "number" && q.hour > maxHour) maxHour = q.hour;
        }
        if (Array.isArray(p.spend)) {
          for (const s of p.spend) if (isObject(s) && typeof s.hour === "number" && s.hour > maxHour) maxHour = s.hour;
        }
      }
    }
  }
  const scanAt = (list: unknown, isQuarter: boolean) => {
    if (!Array.isArray(list)) return;
    for (const r of list) {
      const at = Array.isArray(r) ? r[0] : isObject(r) ? r.at : undefined;
      if (typeof at !== "number") continue;
      if (isQuarter) { if (at > maxQuarter) maxQuarter = at; }
      else if (at > maxHour) maxHour = at;
    }
  };
  scanAt(v.speedHours, false);
  scanAt(v.cacheHours, false);
  scanAt(v.speedQuarters, true);
  scanAt(v.cacheQuarters, true);
  return { fromHour, maxHour, maxQuarter };
}

/// Computes the 16-hex prefix SHA-256 over the canonical compact prefix `[fromHour, sinceHour)` and
/// `[(fromHour + 184) * 4, sinceQuarter)` (spec § 1.4). Identical across Node Station, Pion Station, TS Core, Pion Core.
export function pacePrefixSha(compact: PaceCompact, fromHour: number, sinceHour: number, sinceQuarter: number): string {
  const fromQuarter = (fromHour + 184) * 4;
  const ids = Object.keys(compact.profiles).sort(cmpStr);
  const profiles: Record<string, PaceProfileTuple> = {};
  for (const id of ids) {
    const tuple = compact.profiles[id];
    if (!tuple) continue;
    const qs = tuple[0].filter((q) => q[0] >= fromHour && q[0] < sinceHour);
    const sp = tuple[1].filter((s) => s[0] >= fromHour && s[0] < sinceHour);
    if (qs.length > 0 || sp.length > 0) profiles[id] = [qs, sp];
  }
  const prefixObj = {
    fromHour,
    sinceHour,
    sinceQuarter,
    ids,
    profiles,
    speedHours: compact.speedHours.filter((r) => r[0] >= fromHour && r[0] < sinceHour),
    speedQuarters: compact.speedQuarters.filter((r) => r[0] >= fromQuarter && r[0] < sinceQuarter),
    cacheHours: compact.cacheHours.filter((r) => r[0] >= fromHour && r[0] < sinceHour),
    cacheQuarters: compact.cacheQuarters.filter((r) => r[0] >= fromQuarter && r[0] < sinceQuarter),
  };
  return hex(sha256(utf8(JSON.stringify(prefixObj)))).slice(0, 16);
}

function mergeArrayWindow(
  prev: unknown,
  tail: Record<string, unknown>[],
  lo: number,
  hi: number,
  key: "hour" | "at",
): Record<string, unknown>[] {
  const prevArr = Array.isArray(prev) ? (prev as Record<string, unknown>[]) : [];
  let trim = false;
  for (const r of prevArr) {
    const v = isObject(r) ? (r[key] as number) : -1;
    if (v < lo || v >= hi) { trim = true; break; }
  }
  if (!trim && tail.length === 0) return prevArr;
  const kept = trim ? prevArr.filter((r) => isObject(r) && (r[key] as number) >= lo && (r[key] as number) < hi) : prevArr;
  const next = tail.length === 0 ? kept : kept.concat(tail);
  return equal(prevArr, next) ? prevArr : next;
}

function mergePaceTail(prev: unknown, said: Record<string, unknown>, reqTail: PaceTailReq | null): MergePaceResult {
  if (
    reqTail === null ||
    !isObject(prev) ||
    !isObject(prev.profiles) ||
    !isObject(said.profiles) ||
    said.fromHour !== reqTail.fromHour ||
    said.sinceHour !== reqTail.sinceHour ||
    said.sinceQuarter !== reqTail.sinceQuarter ||
    said.prefix !== reqTail.prefix
  ) {
    return { kind: "refetch" };
  }
  const fromHour = reqTail.fromHour;
  const sinceHour = reqTail.sinceHour;
  const fromQuarter = (fromHour + 184) * 4;
  const sinceQuarter = reqTail.sinceQuarter;
  const rev = typeof said.rev === "string" && said.rev !== "" ? said.rev : null;

  const tailSpeedHours = decodeCompactSpeedList(said.speedHours);
  const tailSpeedQuarters = decodeCompactSpeedList(said.speedQuarters);
  const tailCacheHours = decodeCompactCacheList(said.cacheHours);
  const tailCacheQuarters = decodeCompactCacheList(said.cacheQuarters);
  if (tailSpeedHours === null || tailSpeedQuarters === null || tailCacheHours === null || tailCacheQuarters === null) {
    return { kind: "refetch" };
  }

  const prevProfiles = prev.profiles as Record<string, unknown>;
  const tailProfiles = said.profiles as Record<string, unknown>;
  const nextProfiles: Record<string, unknown> = {};
  let profilesSame = true;

  for (const [id, prevP] of Object.entries(prevProfiles)) {
    const hasTail = Object.prototype.hasOwnProperty.call(tailProfiles, id);
    if (!hasTail) {
      if (isObject(prevP)) {
        const prevQ = Array.isArray(prevP.quotas) ? (prevP.quotas as Record<string, unknown>[]) : [];
        const prevS = Array.isArray(prevP.spend) ? (prevP.spend as Record<string, unknown>[]) : [];
        let outOfRange = false;
        for (const q of prevQ) if (!isObject(q) || (q.hour as number) < fromHour || (q.hour as number) >= sinceHour) { outOfRange = true; break; }
        if (!outOfRange) {
          for (const s of prevS) if (!isObject(s) || (s.hour as number) < fromHour || (s.hour as number) >= sinceHour) { outOfRange = true; break; }
        }
        if (!outOfRange) {
          // Strictly preserve unchanged profile reference (`===`).
          nextProfiles[id] = prevP;
          continue;
        }
        const nextQ = mergeArrayWindow(prevQ, [], fromHour, sinceHour, "hour");
        const nextS = mergeArrayWindow(prevS, [], fromHour, sinceHour, "hour");
        if (nextQ.length > 0 || nextS.length > 0) {
          profilesSame = false;
          nextProfiles[id] = { quotas: nextQ, spend: nextS };
        } else {
          profilesSame = false;
        }
      }
      continue;
    }
    const dec = decodeCompactProfile(tailProfiles[id]);
    if (dec === null) return { kind: "refetch" };
    if (isObject(prevP)) {
      const nextQ = mergeArrayWindow(prevP.quotas, dec.quotas, fromHour, sinceHour, "hour");
      const nextS = mergeArrayWindow(prevP.spend, dec.spend, fromHour, sinceHour, "hour");
      if (nextQ === prevP.quotas && nextS === prevP.spend) {
        nextProfiles[id] = prevP;
      } else if (nextQ.length > 0 || nextS.length > 0) {
        profilesSame = false;
        nextProfiles[id] = { quotas: nextQ, spend: nextS };
      } else {
        profilesSame = false;
      }
    } else if (dec.quotas.length > 0 || dec.spend.length > 0) {
      profilesSame = false;
      nextProfiles[id] = dec;
    }
  }

  for (const [id, raw] of Object.entries(tailProfiles)) {
    if (Object.prototype.hasOwnProperty.call(prevProfiles, id)) continue;
    const dec = decodeCompactProfile(raw);
    if (dec === null) return { kind: "refetch" };
    if (dec.quotas.length > 0 || dec.spend.length > 0) {
      profilesSame = false;
      nextProfiles[id] = dec;
    }
  }

  if (profilesSame && Object.keys(prevProfiles).length !== Object.keys(nextProfiles).length) {
    profilesSame = false;
  }

  const speedHours = mergeArrayWindow(prev.speedHours, tailSpeedHours, fromHour, sinceHour, "at");
  const speedQuarters = mergeArrayWindow(prev.speedQuarters, tailSpeedQuarters, fromQuarter, sinceQuarter, "at");
  const cacheHours = mergeArrayWindow(prev.cacheHours, tailCacheHours, fromHour, sinceHour, "at");
  const cacheQuarters = mergeArrayWindow(prev.cacheQuarters, tailCacheQuarters, fromQuarter, sinceQuarter, "at");

  const same =
    profilesSame &&
    prev.fromHour === fromHour &&
    speedHours === prev.speedHours &&
    speedQuarters === prev.speedQuarters &&
    cacheHours === prev.cacheHours &&
    cacheQuarters === prev.cacheQuarters;
  if (same) return { kind: "merged", changed: false, value: prev, rev };

  const value: Record<string, unknown> = { profiles: nextProfiles };
  if (said.nowAt !== undefined) value.nowAt = said.nowAt;
  else if (prev.nowAt !== undefined) value.nowAt = prev.nowAt;
  value.fromHour = fromHour;
  value.speedHours = speedHours;
  value.speedQuarters = speedQuarters;
  value.cacheHours = cacheHours;
  value.cacheQuarters = cacheQuarters;
  return { kind: "merged", changed: true, value, rev };
}

/// Merges a `GET /profiles/pace` (compact full/tail, or legacy v1/v2 full/unchanged/delta) answer into the previous
/// cached PaceView, preserving unchanged profile and speed/cache object references so downstream WeakMaps stay warm.
export function mergePace(prev: unknown, said: unknown, prevRev: string | null, reqTail: PaceTailReq | null = null): MergePaceResult {
  if (isObject(said) && said.compact === 1) {
    if (said.tail === true) return mergePaceTail(prev, said, reqTail);
    const decoded = decodePaceCompact(said);
    if (decoded === null) return { kind: "refetch" };
    if (typeof said.rev === "string") decoded.rev = said.rev;
    return mergePace(prev, decoded, null, null);
  }
  if (isObject(said) && said.unchanged === true) {
    if (prevRev !== null && prevRev !== "" && typeof said.rev === "string" && said.rev === prevRev && isObject(prev) && isObject(prev.profiles)) {
      return { kind: "unchanged", value: prev, rev: prevRev };
    }
    return { kind: "refetch" };
  }
  if (isObject(said) && said.delta === true) {
    if (
      !isObject(prev) ||
      !isObject(prev.profiles) ||
      typeof said.base !== "string" ||
      typeof said.rev !== "string" ||
      said.rev === "" ||
      said.rev === said.base ||
      prevRev === null ||
      prevRev === "" ||
      said.base !== prevRev ||
      !Array.isArray(said.keep) ||
      !isObject(said.profiles)
    ) {
      return { kind: "refetch" };
    }
    const prevProfiles = prev.profiles as Record<string, unknown>;
    const nextProfiles: Record<string, unknown> = {};
    for (const id of said.keep) {
      if (typeof id !== "string" || !(id in prevProfiles)) return { kind: "refetch" };
      nextProfiles[id] = prevProfiles[id];
    }
    for (const [id, val] of Object.entries(said.profiles as Record<string, unknown>)) {
      nextProfiles[id] = val;
    }
    const nextSpeedHours = "speedHours" in said ? said.speedHours : prev.speedHours;
    const nextSpeedQuarters = "speedQuarters" in said ? said.speedQuarters : prev.speedQuarters;
    const nextCacheHours = "cacheHours" in said ? said.cacheHours : prev.cacheHours;
    const nextCacheQuarters = "cacheQuarters" in said ? said.cacheQuarters : prev.cacheQuarters;
    const nextFromHour = "fromHour" in said ? said.fromHour : prev.fromHour;
    const nextNowAt = "nowAt" in said ? said.nowAt : prev.nowAt;
    const prevKeys = Object.keys(prevProfiles);
    const nextKeys = Object.keys(nextProfiles);
    let profilesSame = prevKeys.length === nextKeys.length;
    if (profilesSame) {
      for (const k of nextKeys) {
        if (prevProfiles[k] !== nextProfiles[k]) { profilesSame = false; break; }
      }
    }
    const same =
      profilesSame &&
      prev.fromHour === nextFromHour &&
      prev.speedHours === nextSpeedHours &&
      prev.speedQuarters === nextSpeedQuarters &&
      prev.cacheHours === nextCacheHours &&
      prev.cacheQuarters === nextCacheQuarters;
    const rev = said.rev;
    if (same) return { kind: "merged", changed: false, value: prev, rev };
    const value: Record<string, unknown> = { profiles: nextProfiles };
    if (nextNowAt !== undefined) value.nowAt = nextNowAt;
    if (nextFromHour !== undefined) value.fromHour = nextFromHour;
    if (nextSpeedHours !== undefined) value.speedHours = nextSpeedHours;
    if (nextSpeedQuarters !== undefined) value.speedQuarters = nextSpeedQuarters;
    if (nextCacheHours !== undefined) value.cacheHours = nextCacheHours;
    if (nextCacheQuarters !== undefined) value.cacheQuarters = nextCacheQuarters;
    return { kind: "merged", changed: true, value, rev };
  }
  if (!isObject(said) || !isObject(said.profiles)) {
    return { kind: "refetch" };
  }
  const rev = typeof said.rev === "string" && said.rev !== "" ? said.rev : null;
  const prevObj = isObject(prev) ? (prev as Record<string, unknown>) : null;
  const prevProfiles = prevObj !== null && isObject(prevObj.profiles) ? (prevObj.profiles as Record<string, unknown>) : null;
  const saidProfiles = said.profiles as Record<string, unknown>;
  const nextProfiles: Record<string, unknown> = {};
  let allProfilesRefSame = prevProfiles !== null && Object.keys(prevProfiles).length === Object.keys(saidProfiles).length;
  for (const [id, nextP] of Object.entries(saidProfiles)) {
    const prevP = prevProfiles?.[id];
    if (isObject(prevP) && isObject(nextP)) {
      const sameQuotas = equal(prevP.quotas, nextP.quotas);
      const sameSpend = equal(prevP.spend, nextP.spend);
      if (sameQuotas && sameSpend) {
        nextProfiles[id] = prevP;
        continue;
      }
      allProfilesRefSame = false;
      nextProfiles[id] = {
        ...nextP,
        ...(sameQuotas ? { quotas: prevP.quotas } : {}),
        ...(sameSpend ? { spend: prevP.spend } : {}),
      };
    } else {
      allProfilesRefSame = false;
      nextProfiles[id] = nextP;
    }
  }
  const speedHours = prevObj !== null && equal(prevObj.speedHours, said.speedHours) ? prevObj.speedHours : said.speedHours;
  const speedQuarters = prevObj !== null && equal(prevObj.speedQuarters, said.speedQuarters) ? prevObj.speedQuarters : said.speedQuarters;
  // (a station from before the cache statistic says neither)
  const cacheHours = prevObj !== null && equal(prevObj.cacheHours, said.cacheHours) ? prevObj.cacheHours : said.cacheHours;
  const cacheQuarters = prevObj !== null && equal(prevObj.cacheQuarters, said.cacheQuarters) ? prevObj.cacheQuarters : said.cacheQuarters;
  const same =
    prevObj !== null &&
    allProfilesRefSame &&
    prevObj.fromHour === said.fromHour &&
    speedHours === prevObj.speedHours &&
    speedQuarters === prevObj.speedQuarters &&
    cacheHours === prevObj.cacheHours &&
    cacheQuarters === prevObj.cacheQuarters;
  if (same) return { kind: "merged", changed: false, value: prevObj, rev };
  const value: Record<string, unknown> = { profiles: nextProfiles };
  if (said.nowAt !== undefined) value.nowAt = said.nowAt;
  if (said.fromHour !== undefined) value.fromHour = said.fromHour;
  if (speedHours !== undefined) value.speedHours = speedHours;
  if (speedQuarters !== undefined) value.speedQuarters = speedQuarters;
  if (cacheHours !== undefined) value.cacheHours = cacheHours;
  if (cacheQuarters !== undefined) value.cacheQuarters = cacheQuarters;
  return { kind: "merged", changed: true, value, rev };
}
