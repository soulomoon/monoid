// How a person's inbox triage state (dismissed alerts/failures and snoozed items) is carried across their devices
// and stations (station/src/api/routes/inbox-state.ts, client/core-ts/src/views/inbox-state.ts, and Pion equivalents).
// Pure, deterministic LWW per key with bounded entry count and automatic GC of expired snoozes and oldest tombstones.
import { RecordRefusal, canonical } from "./preset-records.ts";

/// One dismissed key: `at` is the client/server timestamp (ms); `deleted: true` is a tombstone undoing the dismissal.
export type InboxDismissed = { at: number; deleted?: true };

/// One snoozed key: hidden until `until` (ms, `0` = explicit unsnooze tombstone); `at` is LWW timestamp; `wakeSeq`
/// allows early wake when a chat receives a newer card/message seq.
export type InboxSnoozed = { until: number; at: number; wakeSeq?: number };

/// A person's inbox state for one workspace (`GET/PUT /inbox-state`).
export type InboxState = {
  v: 1;
  dismissed: Record<string, InboxDismissed>;
  snoozed: Record<string, InboxSnoozed>;
};

/// Maximum HTTP request body size (64 KiB) for `PUT /inbox-state`.
export const INBOX_STATE_BODY_MOST = 65_536;
/// Maximum total entries across `dismissed` and `snoozed`.
export const INBOX_STATE_ENTRIES_MOST = 256;
const KEY_MOST = 256;

const count = (v: unknown, least: number): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= least;

export function emptyInboxState(): InboxState {
  return { v: 1, dismissed: {}, snoozed: {} };
}

/// Validates and normalizes an `InboxState` payload; throws `RecordRefusal` on invalid shape or fields.
export function inboxStateOf(raw: unknown): InboxState {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RecordRefusal("inboxState: {v: 1, dismissed, snoozed}");
  }
  const o = raw as Record<string, unknown>;
  if (o.v !== 1) throw new RecordRefusal("inboxState: v must be 1");
  if (o.dismissed === null || typeof o.dismissed !== "object" || Array.isArray(o.dismissed)) {
    throw new RecordRefusal("inboxState: dismissed must be an object");
  }
  if (o.snoozed === null || typeof o.snoozed !== "object" || Array.isArray(o.snoozed)) {
    throw new RecordRefusal("inboxState: snoozed must be an object");
  }
  const dismissed: Record<string, InboxDismissed> = {};
  for (const [k, v] of Object.entries(o.dismissed as Record<string, unknown>)) {
    if (k.length === 0 || k.length > KEY_MOST) throw new RecordRefusal("inboxState: invalid dismissed key");
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new RecordRefusal("inboxState: invalid dismissed entry");
    const e = v as Record<string, unknown>;
    if (!count(e.at, 0)) throw new RecordRefusal("inboxState: dismissed.at must be a whole number");
    if (e.deleted !== undefined && typeof e.deleted !== "boolean") {
      throw new RecordRefusal("inboxState: dismissed.deleted must be a boolean");
    }
    dismissed[k] = e.deleted === true ? { at: e.at, deleted: true } : { at: e.at };
  }
  const snoozed: Record<string, InboxSnoozed> = {};
  for (const [k, v] of Object.entries(o.snoozed as Record<string, unknown>)) {
    if (k.length === 0 || k.length > KEY_MOST) throw new RecordRefusal("inboxState: invalid snoozed key");
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new RecordRefusal("inboxState: invalid snoozed entry");
    const e = v as Record<string, unknown>;
    if (!count(e.until, 0) || !count(e.at, 0)) {
      throw new RecordRefusal("inboxState: snoozed.until and at must be whole numbers");
    }
    if (e.wakeSeq !== undefined && !count(e.wakeSeq, 0)) {
      throw new RecordRefusal("inboxState: snoozed.wakeSeq must be a whole number");
    }
    snoozed[k] = e.wakeSeq !== undefined ? { until: e.until, at: e.at, wakeSeq: e.wakeSeq } : { until: e.until, at: e.at };
  }
  return trimInboxState({ v: 1, dismissed, snoozed }, 0);
}

function newerDismissed(a: InboxDismissed, b: InboxDismissed): InboxDismissed {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

function newerSnoozed(a: InboxSnoozed, b: InboxSnoozed): InboxSnoozed {
  if (a.at !== b.at) return a.at > b.at ? a : b;
  return canonical(a) >= canonical(b) ? a : b;
}

/// Drops naturally expired snoozes (`0 < until <= now` when `now > 0`) and trims total entries to `INBOX_STATE_ENTRIES_MOST`,
/// evicting expired/tombstone entries oldest-first before active entries.
export function trimInboxState(state: InboxState, now = 0): InboxState {
  const dismissed: Record<string, InboxDismissed> = {};
  for (const k of Object.keys(state.dismissed).sort()) dismissed[k] = state.dismissed[k]!;
  const snoozed: Record<string, InboxSnoozed> = {};
  for (const k of Object.keys(state.snoozed).sort()) {
    const e = state.snoozed[k]!;
    if (now > 0 && e.until > 0 && e.until <= now) continue;
    snoozed[k] = e;
  }
  type Tagged = { kind: "d" | "s"; key: string; at: number; tier: number };
  const items: Tagged[] = [];
  for (const [key, e] of Object.entries(snoozed)) {
    const tier = e.until === 0 ? 0 : (now > 0 && e.until <= now ? 0 : 2);
    items.push({ kind: "s", key, at: e.at, tier });
  }
  for (const [key, e] of Object.entries(dismissed)) {
    const tier = e.deleted === true ? 1 : 2;
    items.push({ kind: "d", key, at: e.at, tier });
  }
  if (items.length <= INBOX_STATE_ENTRIES_MOST) return { v: 1, dismissed, snoozed };
  // Evict lower tier first (0 = unsnooze/expired tombstone, 1 = dismissed tombstone, 2 = active),
  // then oldest `at`, then lexicographically smallest kind+key for total determinism.
  items.sort((a, b) => a.tier - b.tier || a.at - b.at || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const dropCount = items.length - INBOX_STATE_ENTRIES_MOST;
  for (let i = 0; i < dropCount; i++) {
    const it = items[i]!;
    if (it.kind === "d") delete dismissed[it.key];
    else delete snoozed[it.key];
  }
  return { v: 1, dismissed, snoozed };
}

/// Deterministic per-key LWW merge of two `InboxState` values, followed by bounded GC.
export function mergeInboxState(a: InboxState, b: InboxState, now = 0): InboxState {
  const dismissed: Record<string, InboxDismissed> = { ...a.dismissed };
  for (const [k, eb] of Object.entries(b.dismissed)) {
    const ea = dismissed[k];
    dismissed[k] = ea === undefined ? eb : newerDismissed(ea, eb);
  }
  const snoozed: Record<string, InboxSnoozed> = { ...a.snoozed };
  for (const [k, eb] of Object.entries(b.snoozed)) {
    const ea = snoozed[k];
    snoozed[k] = ea === undefined ? eb : newerSnoozed(ea, eb);
  }
  return trimInboxState({ v: 1, dismissed, snoozed }, now);
}

export function canonicalInboxState(s: InboxState): string {
  return canonical(s);
}
