// Phase 2 inbox projection: applies cross-device `inboxState` (dismissed + snoozed) and, when `features.inbox` is ON,
// projects the system items answered in place (`lock_pair`/`lock_pending`, `vault_ask`: each opens its sheet over the
// inbox) into `WorkspaceMark`. Nothing that would lead away from the inbox (an account to sign in again, a connect, a
// station down, an invitation, a billed fallback) is an item: those stay on their own pages and the chat list's foot.
import { type InboxState } from "../inbox-state.ts";
import { arr as arrU, get as getU, isObject } from "../util.ts";
import { badgeOf, Counts } from "./marks.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];
const get = (v: unknown, k: string): J => getU(v, k);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/// Normalizes unix timestamps that may arrive in seconds (`< 1e12`) or milliseconds to milliseconds.
function toMs(v: unknown, fallback: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return fallback;
  return v < 1e12 ? Math.trunc(v * 1000) : Math.trunc(v);
}

function promptTargetsWorkspace(
  workspaces: unknown,
  ws: string,
  joined: ReadonlySet<string> | undefined,
  isPrimary: boolean,
): boolean {
  const list = arr(workspaces);
  let matchedAnyJoined = false;
  for (const w of list) {
    const wid = typeof w === "string" ? w : str(get(w, "id"));
    if (wid === ws) return true;
    if (wid !== null && joined !== undefined && joined.has(wid)) matchedAnyJoined = true;
  }
  return !matchedAnyJoined && isPrimary;
}

/// Simple deterministic FNV-1a 32-bit hex hash for connect error messages (shared 1:1 with Pion).
export function shortErrHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i) & 0xff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function chatDismissKey(item: J): string {
  const existing = str(get(item, "dismissKey"));
  if (existing !== null) return existing;
  const failure = str(get(item, "failure"));
  if (failure !== null) return `fail:${failure}`;
  const station = str(get(item, "station")) ?? "";
  const session = str(get(item, "session"));
  if (session !== null) return `chat:${station}/${session}`;
  const thread = get(item, "thread");
  return `chat:${station}/thread:${typeof thread === "number" ? thread : ""}`;
}

function isDismissedKey(state: InboxState, key: string, legacyFailure: string | null): boolean {
  const e = state.dismissed[key];
  if (e !== undefined) return e.deleted !== true;
  if (legacyFailure !== null) {
    const leg = state.dismissed[legacyFailure];
    if (leg !== undefined) return leg.deleted !== true;
  }
  return false;
}

function activeSnoozeUntil(state: InboxState, key: string, now: number, seq: number | null): number | null {
  const e = state.snoozed[key];
  if (e === undefined || e.until <= now) return null;
  if (e.wakeSeq !== undefined && seq !== null && seq > e.wakeSeq) return null;
  return e.until;
}

export type SystemInboxInputs = {
  workspace: string;
  now: number;
  isPrimaryWorkspace?: boolean;
  joinedWorkspaces?: ReadonlySet<string>;
  lockPrompts?: J;
};

/// Collects the system items answered in place for `workspace` (only called when `features.inbox` is ON): device
/// pairing, pending approvals and vault key asks, each opening its sheet over the inbox.
export function collectSystemInboxItems(inp: SystemInboxInputs): J[] {
  const out: J[] = [];
  const ws = inp.workspace;
  const now = inp.now;
  const isPrimary = inp.isPrimaryWorkspace ?? true;
  const joined = inp.joinedWorkspaces;

  // 1 & 2. Device pairing (`pairing[]`), pending approvals (`pendingApprovals[]`), and vault key asks (`asks[]`)
  // matching `LockPromptsView` in `shapes/lock.ts` and `VaultKeyAsk` in `shapes/vault.ts`.
  const lp = inp.lockPrompts;
  if (isObject(lp)) {
    for (const pairing of arr(get(lp, "pairing"))) {
      if (!isObject(pairing)) continue;
      if (!promptTargetsWorkspace(pairing.workspaces, ws, joined, isPrimary)) continue;
      const id = str(pairing.device) ?? str(pairing.code) ?? "pair";
      const title = str(pairing.deviceText) ?? str(pairing.label) ?? str(pairing.name) ?? "Device pairing";
      const code = str(pairing.code) ?? str(pairing.deviceCode);
      out.push({
        kind: "wait",
        source: "lock_pair",
        workspace: ws,
        station: "",
        stationName: "",
        title,
        what: code !== null ? `Code ${code}` : (str(pairing.email) ?? ""),
        dismissKey: `lock_pair:${ws}:${id}`,
        target: { route: "security", id },
        at: toMs(pairing.created_at, now),
      });
    }
    for (const pa of arr(get(lp, "pendingApprovals"))) {
      if (!isObject(pa)) continue;
      if (!promptTargetsWorkspace(pa.workspaces, ws, joined, isPrimary)) continue;
      const id = str(pa.id) ?? str(pa.device) ?? "pending";
      out.push({
        kind: "wait",
        source: "lock_pending",
        workspace: ws,
        station: "",
        stationName: "",
        title: str(pa.deviceText) ?? str(pa.label) ?? str(pa.name) ?? "Pending approval",
        what: str(pa.email) ?? str(pa.deviceCode) ?? "",
        dismissKey: `lock_pending:${ws}:${id}`,
        target: { route: "security", id },
        at: toMs(pa.created_at, now),
      });
    }
    for (const ask of arr(get(lp, "asks"))) {
      if (!isObject(ask)) continue;
      const askWs = str(ask.workspace);
      if (askWs !== null && askWs !== ws) {
        if (joined === undefined || joined.has(askWs) || !isPrimary) continue;
      } else if (askWs === null && !isPrimary) {
        continue;
      }
      const vault = str(ask.vault) ?? "";
      const device = str(ask.device) ?? "";
      const rawAt = typeof ask.at === "number" && Number.isFinite(ask.at) ? Math.trunc(ask.at) : 0;
      const askId = `${vault}:${device}`;
      out.push({
        kind: "wait",
        source: "vault_ask",
        workspace: ws,
        station: "",
        stationName: "",
        title: str(ask.vaultName) ?? (vault || "Vault key request"),
        what: str(ask.deviceText) ?? str(ask.ownerName) ?? str(ask.ownerEmail) ?? "",
        dismissKey: `vault_ask:${ws}:${vault}:${device}:${rawAt}`,
        target: { route: "security", id: askId },
        at: toMs(ask.at, now),
      });
    }
  }

  return out;
}

function urgencyOf(item: J): number {
  return typeof item.login === "string" && item.login !== ""
    ? -1
    : item.kind === "alert"
      ? 0
      : item.kind === "wait"
        ? 1
        : item.kind === "done"
          ? 2
          : -1;
}

function badgeCountsKind(prefs: J, kind: string): boolean {
  const bk = isObject(prefs) && isObject(prefs.badgeKinds) ? prefs.badgeKinds : null;
  if (bk !== null && bk.on === false) return false;
  if (kind === "alert") return bk === null || bk.failed !== false;
  if (kind === "wait") return bk === null || bk.wait !== false;
  return bk === null || bk.done !== false;
}

/// Applies `inboxState` filtering (dismiss + snooze) and optional system items to a `WorkspaceMark`.
/// Returns `mark` unchanged (0 allocations) when `inboxState` is empty and `systemItems` is empty.
export function applyInboxPhase2Mark(
  mark: J,
  state: InboxState,
  systemItems: J[],
  prefs: J,
  now: number,
  summary: boolean,
): J {
  const hasState = Object.keys(state.dismissed).length > 0 || Object.keys(state.snoozed).length > 0;
  if (!hasState && systemItems.length === 0) return mark;

  const baseItems = arr(mark.items);
  const kept: J[] = [];
  const snoozedItems: J[] = [];
  let deltaAlert = 0;
  let deltaWait = 0;
  let deltaUnread = 0;
  let deltaBadge = 0;

  for (const it of baseItems) {
    const dk = chatDismissKey(it);
    const leg = str(get(it, "failure"));
    const seq = typeof get(it, "seq") === "number" ? (it.seq as number) : null;
    if (isDismissedKey(state, dk, leg)) {
      if (it.kind === "alert") deltaAlert--;
      else if (it.kind === "wait") deltaWait--;
      else deltaUnread--;
      if (badgeCountsKind(prefs, it.kind)) deltaBadge--;
      continue;
    }
    const until = activeSnoozeUntil(state, dk, now, seq);
    if (until !== null) {
      if (it.kind === "alert") deltaAlert--;
      else if (it.kind === "wait") deltaWait--;
      else deltaUnread--;
      if (badgeCountsKind(prefs, it.kind)) deltaBadge--;
      snoozedItems.push({ ...it, dismissKey: dk, snoozedUntil: until });
      continue;
    }
    if (!summary) kept.push(it.dismissKey === undefined ? { ...it, dismissKey: dk } : it);
  }

  for (const sys of systemItems) {
    const dk = str(sys.dismissKey) ?? "";
    if (dk !== "" && isDismissedKey(state, dk, null)) continue;
    const until = dk !== "" ? activeSnoozeUntil(state, dk, now, null) : null;
    if (until !== null) {
      snoozedItems.push({ ...sys, snoozedUntil: until });
      continue;
    }
    if (sys.kind === "alert") deltaAlert++;
    else if (sys.kind === "wait") deltaWait++;
    else deltaUnread++;
    if (badgeCountsKind(prefs, sys.kind)) deltaBadge++;
    if (!summary) kept.push(sys);
  }

  if (!summary && systemItems.length > 0 && kept.length > 1) {
    kept.sort((a, b) => urgencyOf(a) - urgencyOf(b) || b.at - a.at);
  }

  const alert = Math.max(0, (mark.alert ?? 0) + deltaAlert);
  const wait = Math.max(0, (mark.wait ?? 0) + deltaWait);
  const unread = Math.max(0, (mark.unread ?? 0) + deltaUnread);
  const counts = new Counts(alert, wait, unread);
  const tone = counts.tone();
  const baseBadge = typeof mark.badge === "number" ? mark.badge : badgeOf(prefs, counts, 0);
  const next: J = {
    ...mark,
    alert,
    unread,
    items: summary ? [] : kept,
    badge: Math.max(0, baseBadge + deltaBadge),
  };
  if (wait > 0) next.wait = wait;
  else delete next.wait;
  if (tone !== null) {
    next.tone = tone;
    next.label = counts.label();
  } else {
    delete next.tone;
    delete next.label;
  }
  if (summary) {
    const itemCount = Math.max(0, (mark.itemCount ?? baseItems.length) + deltaAlert + deltaWait + deltaUnread);
    next.itemCount = itemCount;
    next.actionCount = alert + wait;
    if (itemCount > 0 && tone !== null) next.itemTone = tone;
    else delete next.itemTone;
  }
  if (snoozedItems.length > 0) {
    next.snoozedCount = snoozedItems.length;
    if (!summary) next.snoozedItems = snoozedItems;
  } else {
    delete next.snoozedCount;
    delete next.snoozedItems;
  }
  return next;
}
