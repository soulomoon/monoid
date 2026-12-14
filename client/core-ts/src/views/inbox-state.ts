// Per-person inbox triage state (dismissed alerts/failures and snoozed items) carried across a workspace's stations
// (inbox-state.ts, station/src/api/routes/inbox-state.ts), following the same pattern as views/progress.ts.
// Local changes apply at once, carry on link open, `inboxState` events, resumed streams when owed, and local edits.
// A single deadline timer wakes the earliest snoozed item; never polls.
import { Effect, Fiber } from "effect";
import type { Inner } from "../core.ts";
import type { Call } from "../core/calls.ts";
import { handlers } from "../core/execute.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import {
  type InboxState,
  canonicalInboxState,
  emptyInboxState,
  inboxStateOf,
  mergeInboxState,
} from "../inbox-state.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr, get, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import { fromBeforeRoute, whoIn } from "./presets.ts";

type Of = Extract<Call, { kind: "inboxState" }>;

export const TABLE = "inboxState";

export type Held = { sub: string; state: InboxState | null; owed: string[]; met: string[] };

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const said = (raw: unknown): InboxState | null => {
  try {
    return raw === null || raw === undefined ? null : inboxStateOf(raw);
  } catch {
    return null;
  }
};

export function heldOf(data: { record(table: string, key: string): unknown }, ws: string, sub: string): Held {
  const raw = data.record(TABLE, ws);
  if (!isObject(raw) || raw.sub !== sub) return { sub, state: null, owed: [], met: [] };
  return { sub, state: said(raw.state), owed: ids(raw.owed), met: ids(raw.met) };
}

const stationId = (address: string) => address.slice(address.lastIndexOf("/") + 1);

function stationsOf(inner: Inner, ws: string): { id: string; address: string }[] {
  return (arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")) ?? []).flatMap((s) => {
    const id = get(s, "id");
    return typeof id === "string" ? [{ id, address: `${ws}/${id}` }] : [];
  });
}

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), method, path, body, { quiet: true });

const reached = (inner: Inner, address: string) =>
  inner.provider.kind === "stillfail" && inner.stations.link(address) !== undefined && inner.stations.reachable(address);

export class InboxStateViews {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  #wakeFiber: Fiber.Fiber<void, never> | null = null;
  #wakeAt: number | null = null;

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  /// Current merged inbox state for workspace `ws` (folds legacy `prefs.failsGone[ws]` on read without writing).
  shown(ws: string): InboxState {
    this.#marks.read();
    const who = whoIn(this.#inner, ws);
    const held = who === null ? null : heldOf(this.#inner.data, ws, who.sub).state;
    const base = held ?? emptyInboxState();
    // Fold legacy `prefs.failsGone[ws]` into dismissed for backward compatibility (read-only, 0 cold-open writes).
    const prefsVal = this.#inner.data.shared({ topic: "prefs" });
    const rawGone = isObject(prefsVal) && isObject(prefsVal.failsGone) ? prefsVal.failsGone[ws] : undefined;
    if (!Array.isArray(rawGone) || rawGone.length === 0) return base;
    let dismissed: Record<string, { at: number; deleted?: true }> | null = null;
    for (const k of rawGone) {
      if (typeof k !== "string" || k === "") continue;
      if (base.dismissed[k] !== undefined || base.dismissed[`fail:${k}`] !== undefined) continue;
      if (dismissed === null) dismissed = { ...base.dismissed };
      dismissed[k] = { at: 0 };
      dismissed[`fail:${k}`] = { at: 0 };
    }
    return dismissed === null ? base : { v: 1, dismissed, snoozed: base.snoozed };
  }

  /// Whether `key` is currently dismissed in `state`.
  isDismissed(state: InboxState, key: string): boolean {
    const e = state.dismissed[key];
    return e !== undefined && e.deleted !== true;
  }

  /// Active snooze deadline (`> now`) for `key`, or `null` if not snoozed / expired / woken by `seq > wakeSeq`.
  snoozedUntil(state: InboxState, key: string, now: number, currentSeq?: number): number | null {
    const e = state.snoozed[key];
    if (e === undefined || e.until <= now) return null;
    if (e.wakeSeq !== undefined && currentSeq !== undefined && currentSeq > e.wakeSeq) return null;
    return e.until;
  }

  #write(ws: string, held: Held): void {
    this.#inner.data.put(TABLE, ws, held);
    this.#marks.touch();
    this.#armWake();
  }

  #mark(ws: string, sub: string, key: "owed" | "met", id: string, on: boolean): void {
    const held = heldOf(this.#inner.data, ws, sub);
    if (held[key].includes(id) === on) return;
    this.#inner.data.put(TABLE, ws, { ...held, [key]: on ? [...held[key], id] : held[key].filter((x) => x !== id) });
  }

  #take(ws: string, sub: string, given: InboxState, besides: string | null): void {
    const held = heldOf(this.#inner.data, ws, sub);
    const now = this.#inner.host.nowMs();
    const merged = held.state === null ? mergeInboxState(given, given, now) : mergeInboxState(held.state, given, now);
    if (held.state !== null && canonicalInboxState(merged) === canonicalInboxState(held.state)) return;
    this.#write(ws, { ...held, state: merged });
    for (const s of stationsOf(this.#inner, ws)) {
      if (s.address === besides) continue;
      if (!reached(this.#inner, s.address)) this.#mark(ws, sub, "owed", s.id, true);
      else this.enqueue(s.address);
    }
  }

  /// Single deadline timer pointing at `min(snoozed.until > now)` across owned workspaces (zero polling).
  #armWake(): void {
    const now = this.#inner.host.nowMs();
    let earliest: number | null = null;
    for (const [ws, sub] of this.#inner.workspaces.owned()) {
      const st = heldOf(this.#inner.data, ws, sub).state;
      if (st === null) continue;
      for (const e of Object.values(st.snoozed)) {
        if (e.until > now && (earliest === null || e.until < earliest)) earliest = e.until;
      }
    }
    if (earliest === this.#wakeAt) return;
    if (this.#wakeFiber !== null) {
      this.#inner.runner.fork(Fiber.interrupt(this.#wakeFiber));
      this.#wakeFiber = null;
    }
    this.#wakeAt = earliest;
    if (earliest === null) return;
    const delay = Math.max(1, earliest - now);
    // timer: deadline to wake earliest snoozed inbox item
    this.#wakeFiber = this.#inner.runner.fork(
      Effect.andThen(Effect.sleep(delay), () =>
        Effect.sync(() => {
          this.#wakeFiber = null;
          this.#wakeAt = null;
          this.#marks.touch();
          this.#armWake();
        }),
      ),
    );
  }

  /// Re-checks snoozed deadlines on foreground (`attend.inView(true)` -> `views.checkMoments()`).
  checkMoments(): void {
    const now = this.#inner.host.nowMs();
    let expired = false;
    for (const [ws, sub] of this.#inner.workspaces.owned()) {
      const st = heldOf(this.#inner.data, ws, sub).state;
      if (st === null) continue;
      for (const e of Object.values(st.snoozed)) {
        if (e.until > 0 && e.until <= now) {
          expired = true;
          break;
        }
      }
      if (expired) break;
    }
    if (expired) this.#marks.touch();
    this.#armWake();
  }

  enqueue(address: string): void {
    this.#inner.scheduler.enqueue(address, `inboxState/${address}`, Priority.background, Effect.ignore(this.carry(address)));
  }

  owedTo(address: string): boolean {
    const ws = ofAddress(address);
    const who = whoIn(this.#inner, ws);
    if (who === null) return false;
    const held = heldOf(this.#inner.data, ws, who.sub);
    return held.owed.includes(stationId(address)) || !held.met.includes(stationId(address));
  }

  carry(address: string): Effect.Effect<void, CoreError> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      if (!reached(inner, address)) return;
      const ws = ofAddress(address);
      const who = whoIn(inner, ws);
      if (who === null) return;
      const id = stationId(address);
      const got = yield* Effect.result(ask(inner, address, "GET", "/inbox-state"));
      if (got._tag === "Failure") {
        // Older station (404 no route) or forbidden (403): silently stay local-only.
        const none = fromBeforeRoute(got.failure) || got.failure.status === 403;
        if (none) self.#mark(ws, who.sub, "met", id, true);
        return self.#mark(ws, who.sub, "owed", id, !none);
      }
      self.#mark(ws, who.sub, "met", id, true);
      const there = said(get(got.success, "state"));
      if (there !== null) self.#take(ws, who.sub, there, address);
      const now = heldOf(inner.data, ws, who.sub).state;
      const nowMs = inner.host.nowMs();
      if (now !== null && (there === null || canonicalInboxState(mergeInboxState(there, now, nowMs)) !== canonicalInboxState(there))) {
        const put = yield* Effect.result(ask(inner, address, "PUT", "/inbox-state", { state: now }));
        if (put._tag === "Failure") return self.#mark(ws, who.sub, "owed", id, put.failure.status !== 403 && !fromBeforeRoute(put.failure));
        const kept = said(get(put.success, "state"));
        if (kept !== null) self.#take(ws, who.sub, kept, address);
      }
      self.#mark(ws, who.sub, "owed", id, false);
    });
  }

  /// `inbox.dismiss { workspace, key, undo? }`
  dismiss(ws: string, params: Record<string, unknown>): void {
    const who = whoIn(this.#inner, ws);
    if (who === null) throw CoreError.invalid(t("core-misc.presets.signedOut"));
    const key = typeof params.key === "string" ? params.key.trim() : "";
    if (key === "" || key.length > 256) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid key" }));
    const undo = params.undo === true;
    const nowAt = this.#inner.host.nowMs();
    const cur = heldOf(this.#inner.data, ws, who.sub).state ?? emptyInboxState();
    const prev = cur.dismissed[key];
    const at = prev !== undefined && prev.at >= nowAt ? prev.at + 1 : nowAt;
    const next: InboxState = {
      v: 1,
      dismissed: { ...cur.dismissed, [key]: undo ? { at, deleted: true } : { at } },
      snoozed: cur.snoozed,
    };
    this.#take(ws, who.sub, next, null);
    // Mirror failure dismissals to legacy `prefs.failsGone` for 7-day compatibility with older clients.
    if (!undo && (key.startsWith("fail:") || (!key.includes(":") && key.includes("/") && key.includes("@")))) {
      const legacyKey = key.startsWith("fail:") ? key.slice(5) : key;
      const curPrefs = this.#inner.data.shared({ topic: "prefs" });
      const fg = isObject(curPrefs) && isObject(curPrefs.failsGone) ? curPrefs.failsGone : {};
      const list = Array.isArray(fg[ws]) ? (fg[ws] as unknown[]).filter((x): x is string => typeof x === "string") : [];
      if (!list.includes(legacyKey)) {
        this.#inner.data.put("prefs", "device", { ...(isObject(curPrefs) ? curPrefs : {}), failsGone: { ...fg, [ws]: [...list, legacyKey] } });
      }
    }
  }

  /// `inbox.snooze { workspace, key, until, wakeSeq? }` (`until <= 0` or `null` unsnoozes immediately).
  snooze(ws: string, params: Record<string, unknown>): void {
    const who = whoIn(this.#inner, ws);
    if (who === null) throw CoreError.invalid(t("core-misc.presets.signedOut"));
    const key = typeof params.key === "string" ? params.key.trim() : "";
    if (key === "" || key.length > 256) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid key" }));
    const rawUntil = params.until;
    const until =
      rawUntil === null || rawUntil === undefined
        ? 0
        : typeof rawUntil === "number" && Number.isSafeInteger(rawUntil) && rawUntil >= 0
          ? rawUntil
          : -1;
    if (until < 0) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid until" }));
    const rawWake = params.wakeSeq;
    const wakeSeq =
      rawWake === undefined || rawWake === null
        ? undefined
        : typeof rawWake === "number" && Number.isSafeInteger(rawWake) && rawWake >= 0
          ? rawWake
          : -1;
    if (wakeSeq === -1) throw CoreError.invalid(t("core-misc.params.invalid", { error: "invalid wakeSeq" }));
    const nowAt = this.#inner.host.nowMs();
    const cur = heldOf(this.#inner.data, ws, who.sub).state ?? emptyInboxState();
    const prev = cur.snoozed[key];
    const at = prev !== undefined && prev.at >= nowAt ? prev.at + 1 : nowAt;
    const entry = until > 0 && wakeSeq !== undefined ? { until, at, wakeSeq } : { until, at };
    const next: InboxState = {
      v: 1,
      dismissed: cur.dismissed,
      snoozed: { ...cur.snoozed, [key]: entry },
    };
    this.#take(ws, who.sub, next, null);
  }
}

export function install(inner: Inner): InboxStateViews {
  const views = new InboxStateViews(inner);
  handlers.inboxState = (core, call) =>
    Effect.try({
      try: () => {
        const c = call as Of;
        if (c.action === "dismiss") core.inboxState.dismiss(c.workspace, c.params);
        else core.inboxState.snooze(c.workspace, c.params);
        return { ok: true };
      },
      catch: (e) => (e instanceof CoreError ? e : CoreError.invalid(String(e))),
    });
  inner.stations.also.push({
    read: (address) => Effect.ignore(views.carry(address)),
    event: (address, name, data) => {
      if (name === "inboxState" && get(data, "workspace") === ofAddress(address)) views.enqueue(address);
    },
    resumed: (address) => Effect.suspend(() => (views.owedTo(address) ? Effect.ignore(views.carry(address)) : Effect.void)),
  });
  return views;
}
