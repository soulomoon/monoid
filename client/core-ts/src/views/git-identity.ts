// A person's Git commit identity (`user.name` and `user.email`) within one workspace: kept on this device per
// workspace and carried to that workspace's stations only via `/git-identities` (station/src/git-identity/module.ts).
// Two workspaces of the same person keep completely independent commit identities (e.g. company email vs personal email).
//
// Sync rule (per workspace):
// - Stations hold the truth; the device holds only its own unconfirmed edit (`pending` + per-station `owed`),
//   plus per-station `held` (stations this device has seen hold a non-empty value) and `met` (stations synced).
// - A device pushes `pending` (`PUT` or `DELETE`) only to stations in `owed`, reading back the station's returned
//   `updatedAt` (never the device's local clock). Once every station in the workspace has confirmed, `pending` is cleared.
// - An empty station is treated as "cleared elsewhere" ONLY if that station is in `held` (it previously held a value
//   this device saw): in that case we adopt empty and propagate a clear (with `baseUpdatedAt`) to remaining stations of
//   that workspace so a partial clear across online/offline stations never flip-flops.
// - An empty station NOT in `held` (a newly joined station, or one just upgraded from 404) receives `confirmed` via
//   `PUT` and joins `held`. A 404 marks `outdated` only — never `held` and never `met`.
// - Between stations in the same workspace holding non-empty values, the newest station `updatedAt` wins and converges
//   older stations.
// - Runs only on explicit edits/retry, station link open (`also.read`), `resumed` (only for stations that are `owed`,
//   not yet `met`, or errored), and first show of the workspace's Settings page (`firstShow`). Never on a timer.
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import type { Call } from "../core/calls.ts";
import { handlers } from "../core/execute.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr, get, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import { fromBeforeRoute, whoIn } from "./presets.ts";

type Of = Extract<Call, { kind: "gitIdentity" }>;

export const TABLE = "gitIdentityPrefs";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FIELD_LEN = 256;

/// Station-confirmed identity, ordered strictly by the station's own `updatedAt` (never the device's local clock).
export type ConfirmedIdentity = {
  gitName: string;
  gitEmail: string;
  updatedAt: number;
};

/// This device's own unconfirmed edit (`set` or `clear`) for one workspace, kept until every station in `owed` confirms
/// and at least one station has accepted it (`delivered === true`).
export type PendingEdit = {
  kind: "set" | "clear";
  gitName: string;
  gitEmail: string;
  /// Station `updatedAt` already observed before this edit (null if none); if a station has moved strictly past this
  /// while we were offline, that station's newer write wins instead of being overwritten by a stale offline edit.
  baseUpdatedAt: number | null;
  /// True once at least one station in this workspace has accepted (or matched) this edit. While false, `pending` is
  /// kept even if `owed` becomes empty (0 stations or only outdated 404 stations) so the edit carries once a station
  /// joins or upgrades.
  delivered?: boolean;
};

/// What the device keeps in a workspace for person `sub`.
export type Held = {
  sub: string;
  confirmed: ConfirmedIdentity | null;
  pending: PendingEdit | null;
  owed: string[];
  met: string[];
  /// Stations that have held a non-empty value this device observed (via GET or PUT); only stations in `held`
  /// treat a subsequent empty GET as "cleared elsewhere". A 404 never enters `held` or `met`.
  held: string[];
  outdated: string[];
};

/// What the workspace settings view exposes for the signed-in person's own commit identity in that workspace.
export type GitIdentityShown = {
  gitName: string;
  gitEmail: string;
  outdated: string[];
  error: string;
  seq: number;
};

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const isSingleLine = (s: string): boolean => s.length <= MAX_FIELD_LEN && !/[\r\n\0]/.test(s);

const isValidEmail = (s: string): boolean => s.length > 0 && s.length <= MAX_FIELD_LEN && !s.includes("\0") && EMAIL_RE.test(s);

const confirmedOf = (raw: unknown): ConfirmedIdentity | null => {
  if (!isObject(raw)) return null;
  const gitName = typeof raw.gitName === "string" ? raw.gitName.trim() : "";
  const gitEmail = typeof raw.gitEmail === "string" ? raw.gitEmail.trim() : "";
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  if (gitName === "" && gitEmail === "") return null;
  return { gitName, gitEmail, updatedAt };
};

const pendingOf = (raw: unknown): PendingEdit | null => {
  if (!isObject(raw)) return null;
  if (raw.kind !== "set" && raw.kind !== "clear") return null;
  const gitName = typeof raw.gitName === "string" ? raw.gitName.trim() : "";
  const gitEmail = typeof raw.gitEmail === "string" ? raw.gitEmail.trim() : "";
  const baseUpdatedAt = typeof raw.baseUpdatedAt === "number" && Number.isFinite(raw.baseUpdatedAt) ? raw.baseUpdatedAt : null;
  return { kind: raw.kind, gitName, gitEmail, baseUpdatedAt, delivered: raw.delivered === true };
};

const isUnsupported = (err: CoreError): boolean =>
  fromBeforeRoute(err) || err.status === 404 || err.code === "http_404" || err.code === "not_found";

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

const sameConfirmed = (a: ConfirmedIdentity | null, b: ConfirmedIdentity | null): boolean =>
  a === b || (a !== null && b !== null && a.gitName === b.gitName && a.gitEmail === b.gitEmail && a.updatedAt === b.updatedAt);

const samePending = (a: PendingEdit | null, b: PendingEdit | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.kind === b.kind &&
    a.gitName === b.gitName &&
    a.gitEmail === b.gitEmail &&
    a.baseUpdatedAt === b.baseUpdatedAt &&
    Boolean(a.delivered) === Boolean(b.delivered));

const sameHeld = (a: Held, b: Held): boolean =>
  a.sub === b.sub &&
  sameConfirmed(a.confirmed, b.confirmed) &&
  samePending(a.pending, b.pending) &&
  sameList(a.owed, b.owed) &&
  sameList(a.met, b.met) &&
  sameList(a.held, b.held) &&
  sameList(a.outdated, b.outdated);

const setFlag = (list: string[], id: string, on: boolean): string[] => {
  const has = list.includes(id);
  if (has === on) return list;
  return on ? [...list, id] : list.filter((x) => x !== id);
};

/// What is kept of workspace `ws` for person `sub`: another account's that reached it before is not theirs.
export function heldOf(data: { record(table: string, key: string): unknown }, ws: string, sub: string): Held {
  const raw = data.record(TABLE, ws);
  if (!isObject(raw) || raw.sub !== sub) {
    return { sub, confirmed: null, pending: null, owed: [], met: [], held: [], outdated: [] };
  }
  return {
    sub,
    confirmed: confirmedOf(raw.confirmed),
    pending: pendingOf(raw.pending),
    owed: ids(raw.owed),
    met: ids(raw.met),
    held: ids(raw.held),
    outdated: ids(raw.outdated),
  };
}

const stationId = (address: string) => address.slice(address.lastIndexOf("/") + 1);

function stationsOf(inner: Inner, ws: string): { id: string; name: string; address: string }[] {
  return (arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")) ?? []).flatMap((s) => {
    const id = get(s, "id");
    const name = get(s, "name");
    return typeof id === "string" ? [{ id, name: typeof name === "string" && name !== "" ? name : id, address: `${ws}/${id}` }] : [];
  });
}

const isViewer = (inner: Inner, ws: string): boolean =>
  get(inner.data.shared({ topic: "workspace", workspace: ws }), "role") === "viewer";

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), method, path, body, { quiet: true });

const reached = (inner: Inner, address: string) =>
  inner.provider.kind === "stillfail" && inner.stations.link(address) !== undefined && inner.stations.reachable(address);

export class GitIdentityViews {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  readonly #errors = new Map<string, string>();
  readonly #shownOnce = new Set<string>();
  #seq = 1;

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  /// What workspace `ws`'s settings page shows for the signed-in person's own commit identity.
  shown(ws: string): GitIdentityShown {
    this.#marks.read();
    const who = whoIn(this.#inner, ws);
    if (who === null) {
      return { gitName: "", gitEmail: "", outdated: [], error: "", seq: this.#seq };
    }
    const held = heldOf(this.#inner.data, ws, who.sub);
    const pending = held.pending;
    let gitName = "";
    let gitEmail = "";
    if (pending !== null) {
      gitName = pending.kind === "set" ? pending.gitName : "";
      gitEmail = pending.kind === "set" ? pending.gitEmail : "";
    } else if (held.confirmed !== null) {
      gitName = held.confirmed.gitName;
      gitEmail = held.confirmed.gitEmail;
    }
    const outdated: string[] = [];
    const seenOutdated = new Set<string>();
    let error = "";
    for (const s of stationsOf(this.#inner, ws)) {
      if (held.outdated.includes(s.id) && !seenOutdated.has(s.name)) {
        seenOutdated.add(s.name);
        outdated.push(s.name);
      }
      if (error === "") {
        const e = this.#errors.get(s.address);
        if (e) error = e;
      }
    }
    return { gitName, gitEmail, outdated, error, seq: this.#seq };
  }

  /// Put a workspace record only when it actually changed; caller calls `this.#marks.touch()` once after batching.
  #putIfChanged(ws: string, prev: Held, next: Held): boolean {
    if (sameHeld(prev, next)) return false;
    this.#inner.data.put(TABLE, ws, next);
    return true;
  }

  /// Update `#errors` without touching `#marks`; returns true if the error map changed.
  #updateError(address: string, message: string): boolean {
    if (message === "") return this.#errors.delete(address);
    if (this.#errors.get(address) === message) return false;
    this.#errors.set(address, message);
    return true;
  }

  /// Clear `pending` in workspace `ws` once every owed station is done and at least one station accepted it.
  #finishOwed(next: Held): Held {
    return next.owed.length === 0 && next.pending !== null && next.pending.delivered === true
      ? { ...next, pending: null }
      : next;
  }

  /// Enqueue all other reachable non-outdated stations in `ws` so older/new stations converge.
  #enqueueOtherStations(ws: string, outdated: string[], besides: string | null): void {
    for (const s of stationsOf(this.#inner, ws)) {
      if (s.address === besides) continue;
      if (!outdated.includes(s.id) && reached(this.#inner, s.address)) {
        this.enqueue(s.address);
      }
    }
  }

  enqueue(address: string): void {
    this.#inner.scheduler.enqueue(address, `gitIdentity/${address}`, Priority.background, Effect.ignore(this.carry(address)));
  }

  /// On `resumed`, only re-read stations that are `owed`, not yet `met`, waiting on an undelivered edit, or errored — never every station on reconnect.
  shouldCarryOnResume(address: string): boolean {
    const ws = ofAddress(address);
    const who = whoIn(this.#inner, ws);
    if (who === null) return false;
    const held = heldOf(this.#inner.data, ws, who.sub);
    const id = stationId(address);
    if (held.outdated.includes(id) && !held.owed.includes(id)) return false;
    return (
      held.owed.includes(id) ||
      (held.pending !== null && !held.pending.delivered) ||
      !held.met.includes(id) ||
      this.#errors.has(address)
    );
  }

  /// Called when workspace `ws`'s settings page opens (`workspaceWays` starts): sync reachable stations of `ws` once without a timer.
  firstShow(ws: string): void {
    const who = whoIn(this.#inner, ws);
    if (who === null) return;
    const held = heldOf(this.#inner.data, ws, who.sub);
    for (const s of stationsOf(this.#inner, ws)) {
      if (!reached(this.#inner, s.address)) continue;
      if (
        !this.#shownOnce.has(s.address) ||
        held.owed.includes(s.id) ||
        (held.pending !== null && !held.pending.delivered && !held.outdated.includes(s.id)) ||
        (!held.met.includes(s.id) && !held.outdated.includes(s.id)) ||
        this.#errors.has(s.address)
      ) {
        this.#shownOnce.add(s.address);
        this.enqueue(s.address);
      }
    }
  }

  /// Push `value` (`PUT /git-identities`) to `address`, recording `held=true, met=true` on success and keeping
  /// the station's returned `updatedAt`.
  #pushConfirmed(
    ws: string,
    sub: string,
    id: string,
    address: string,
    value: ConfirmedIdentity,
  ): Effect.Effect<boolean, never> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      let dirty = false;
      const write = yield* Effect.result(
        ask(inner, address, "PUT", "/git-identities", {
          gitName: value.gitName === "" ? null : value.gitName,
          gitEmail: value.gitEmail === "" ? null : value.gitEmail,
        }),
      );
      const curPrev = heldOf(inner.data, ws, sub);
      if (write._tag === "Failure") {
        if (isUnsupported(write.failure)) {
          dirty = self.#updateError(address, "") || dirty;
          const next = self.#finishOwed({
            ...curPrev,
            met: setFlag(curPrev.met, id, false),
            held: setFlag(curPrev.held, id, false),
            outdated: setFlag(curPrev.outdated, id, true),
            owed: setFlag(curPrev.owed, id, false),
          });
          dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
        } else {
          dirty = self.#updateError(address, write.failure.message || String(write.failure)) || dirty;
        }
        return dirty;
      }

      dirty = self.#updateError(address, "") || dirty;
      const member = get(write.success, "member");
      const savedAtRaw = get(member, "updatedAt");
      const savedAt = typeof savedAtRaw === "number" && Number.isFinite(savedAtRaw) ? savedAtRaw : value.updatedAt;
      const nextConfirmed =
        curPrev.confirmed === null || savedAt > curPrev.confirmed.updatedAt
          ? { gitName: value.gitName, gitEmail: value.gitEmail, updatedAt: savedAt }
          : curPrev.confirmed;
      const next: Held = {
        ...curPrev,
        confirmed: nextConfirmed,
        met: setFlag(curPrev.met, id, true),
        held: setFlag(curPrev.held, id, true),
        outdated: setFlag(curPrev.outdated, id, false),
        owed: setFlag(curPrev.owed, id, false),
      };
      if (self.#putIfChanged(ws, curPrev, next)) {
        if (!sameConfirmed(curPrev.confirmed, nextConfirmed)) self.#seq += 1;
        dirty = true;
      }
      return dirty;
    });
  }

  /// Sync this person's Git commit identity for workspace `ws` with station `address`:
  /// - Scoped strictly to `ws = ofAddress(address)` (never reads or writes any other workspace).
  /// - If this device has a `pending` local edit owed to `address`, push it (`PUT` / `DELETE`) unless the station
  ///   already moved strictly past `pending.baseUpdatedAt` while we were offline (in which case adopt the station's newer value).
  /// - If the station is empty:
  ///   - Only when the station was in `held` (previously held a value this device saw) treat empty as "cleared elsewhere"
  ///     and propagate the clear to remaining stations in `ws` so partial clears never flip-flop.
  ///   - Otherwise (a brand-new station or one upgraded from 404) push `confirmed` if present.
  /// - If the station holds a non-empty value: newest station `updatedAt` wins and converges older stations in `ws`.
  carry(address: string): Effect.Effect<void, CoreError> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      if (!reached(inner, address)) return;
      const ws = ofAddress(address);
      const who = whoIn(inner, ws);
      if (who === null) return;
      const id = stationId(address);

      const got = yield* Effect.result(ask(inner, address, "GET", "/git-identities"));
      if (got._tag === "Failure") {
        let dirty = false;
        const prev = heldOf(inner.data, ws, who.sub);
        if (isUnsupported(got.failure)) {
          dirty = self.#updateError(address, "") || dirty;
          // A 404 marks `outdated` only — never `held` and never `met` — so upgrading later delivers `confirmed` or `pending`.
          const next = self.#finishOwed({
            ...prev,
            met: setFlag(prev.met, id, false),
            held: setFlag(prev.held, id, false),
            outdated: setFlag(prev.outdated, id, true),
            owed: setFlag(prev.owed, id, false),
          });
          dirty = self.#putIfChanged(ws, prev, next) || dirty;
        } else {
          dirty = self.#updateError(address, got.failure.message || String(got.failure)) || dirty;
        }
        if (dirty) self.#marks.touch();
        return;
      }

      const me = get(got.success, "me");
      const thereName = typeof get(me, "gitName") === "string" ? (get(me, "gitName") as string).trim() : "";
      const thereEmail = typeof get(me, "gitEmail") === "string" ? (get(me, "gitEmail") as string).trim() : "";
      const rawAt = get(me, "updatedAt");
      const thereUpdatedAt = typeof rawAt === "number" && Number.isFinite(rawAt) ? rawAt : 0;
      const thereEmpty = thereName === "" && thereEmail === "";

      let dirty = self.#updateError(address, "");
      const prev = heldOf(inner.data, ws, who.sub);
      const wasHeld = prev.held.includes(id);
      const isOwed = prev.owed.includes(id);
      const pending = prev.pending;

      // 1. This device has an unconfirmed local edit owed to this station (or an undelivered edit meeting a newly
      //    joined/upgraded station, or a pending clear meeting a stale value).
      const needsPending =
        pending !== null &&
        (isOwed ||
          !pending.delivered ||
          !prev.met.includes(id) ||
          prev.outdated.includes(id) ||
          (pending.kind === "clear" && !thereEmpty));
      if (needsPending) {
        // If this station already moved strictly past the station timestamp we edited from while offline,
        // another device's newer station write wins: adopt it and cancel our stale offline edit.
        if (!thereEmpty && pending.baseUpdatedAt !== null && thereUpdatedAt > pending.baseUpdatedAt) {
          const adopted: ConfirmedIdentity = { gitName: thereName, gitEmail: thereEmail, updatedAt: thereUpdatedAt };
          const next: Held = {
            ...prev,
            confirmed: adopted,
            pending: null,
            owed: [],
            met: setFlag(prev.met, id, true),
            held: setFlag(prev.held, id, true),
            outdated: setFlag(prev.outdated, id, false),
          };
          if (self.#putIfChanged(ws, prev, next)) {
            self.#seq += 1;
            dirty = true;
          }
          self.#enqueueOtherStations(ws, next.outdated, address);
          if (dirty) self.#marks.touch();
          return;
        }

        // Check if station already matches our pending edit.
        const alreadyMatches =
          pending.kind === "clear" ? thereEmpty : thereName === pending.gitName && thereEmail === pending.gitEmail;
        if (alreadyMatches) {
          const confirmed = thereEmpty ? null : { gitName: thereName, gitEmail: thereEmail, updatedAt: thereUpdatedAt };
          const nextConfirmed =
            pending.kind === "clear"
              ? null
              : confirmed !== null && (prev.confirmed === null || confirmed.updatedAt > prev.confirmed.updatedAt)
                ? confirmed
                : prev.confirmed;
          const next = self.#finishOwed({
            ...prev,
            confirmed: nextConfirmed,
            pending: { ...pending, delivered: true },
            met: setFlag(prev.met, id, true),
            held: setFlag(prev.held, id, !thereEmpty),
            outdated: setFlag(prev.outdated, id, false),
            owed: setFlag(prev.owed, id, false),
          });
          if (self.#putIfChanged(ws, prev, next)) {
            if (!sameConfirmed(prev.confirmed, next.confirmed)) self.#seq += 1;
            dirty = true;
          }
          if (dirty) self.#marks.touch();
          return;
        }

        // Push this device's pending edit (no `email` field -> station writes viewer's own record in this workspace only).
        const write =
          pending.kind === "set"
            ? yield* Effect.result(
                ask(inner, address, "PUT", "/git-identities", {
                  gitName: pending.gitName === "" ? null : pending.gitName,
                  gitEmail: pending.gitEmail === "" ? null : pending.gitEmail,
                }),
              )
            : yield* Effect.result(ask(inner, address, "DELETE", "/git-identities"));

        const curPrev = heldOf(inner.data, ws, who.sub);
        if (write._tag === "Failure") {
          if (isUnsupported(write.failure)) {
            dirty = self.#updateError(address, "") || dirty;
            const next = self.#finishOwed({
              ...curPrev,
              met: setFlag(curPrev.met, id, false),
              held: setFlag(curPrev.held, id, false),
              outdated: setFlag(curPrev.outdated, id, true),
              owed: setFlag(curPrev.owed, id, false),
            });
            dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
          } else if (write.failure.status === 403) {
            // Never swallow 403: surface the permission error and drop the rejected local edit if no station accepted it.
            dirty = self.#updateError(address, write.failure.message || String(write.failure)) || dirty;
            const nextOwed = setFlag(curPrev.owed, id, false);
            const next: Held = {
              ...curPrev,
              pending: nextOwed.length === 0 ? null : curPrev.pending,
              met: setFlag(curPrev.met, id, true),
              held: setFlag(curPrev.held, id, false),
              outdated: setFlag(curPrev.outdated, id, false),
              owed: nextOwed,
            };
            if (self.#putIfChanged(ws, curPrev, next)) {
              if (!samePending(curPrev.pending, next.pending)) self.#seq += 1;
              dirty = true;
            }
          } else {
            dirty = self.#updateError(address, write.failure.message || String(write.failure)) || dirty;
            const next: Held = {
              ...curPrev,
              met: setFlag(curPrev.met, id, true),
              outdated: setFlag(curPrev.outdated, id, false),
            };
            dirty = self.#putIfChanged(ws, curPrev, next) || dirty;
          }
          if (dirty) self.#marks.touch();
          return;
        }

        // Confirmed! Keep the station's returned `updatedAt` (never local clock).
        let returnedConfirmed: ConfirmedIdentity | null = null;
        if (pending.kind === "set") {
          const member = get(write.success, "member");
          const savedName = typeof get(member, "gitName") === "string" ? (get(member, "gitName") as string).trim() : pending.gitName;
          const savedEmail = typeof get(member, "gitEmail") === "string" ? (get(member, "gitEmail") as string).trim() : pending.gitEmail;
          const savedAtRaw = get(member, "updatedAt");
          const savedAt = typeof savedAtRaw === "number" && Number.isFinite(savedAtRaw) ? savedAtRaw : 0;
          if (savedName !== "" || savedEmail !== "") {
            returnedConfirmed = { gitName: savedName, gitEmail: savedEmail, updatedAt: savedAt };
          }
        }
        const nextConfirmed =
          pending.kind === "clear"
            ? null
            : returnedConfirmed !== null && (curPrev.confirmed === null || returnedConfirmed.updatedAt > curPrev.confirmed.updatedAt)
              ? returnedConfirmed
              : curPrev.confirmed;
        const next = self.#finishOwed({
          ...curPrev,
          confirmed: nextConfirmed,
          pending: { ...pending, delivered: true },
          met: setFlag(curPrev.met, id, true),
          held: setFlag(curPrev.held, id, pending.kind === "set" && returnedConfirmed !== null),
          outdated: setFlag(curPrev.outdated, id, false),
          owed: setFlag(curPrev.owed, id, false),
        });
        if (self.#putIfChanged(ws, curPrev, next)) {
          if (!sameConfirmed(curPrev.confirmed, next.confirmed)) self.#seq += 1;
          dirty = true;
        }
        if (dirty) self.#marks.touch();
        return;
      }

      // 2. Nothing pending for this station.
      const baseNext: Held = {
        ...prev,
        met: setFlag(prev.met, id, true),
        held: setFlag(prev.held, id, !thereEmpty),
        outdated: setFlag(prev.outdated, id, false),
        owed: setFlag(prev.owed, id, false),
      };

      const best = prev.confirmed;

      if (thereEmpty) {
        if (wasHeld && best !== null && pending === null) {
          // This station previously held a value we saw and is now empty -> cleared elsewhere.
          // Propagate clear to any other non-outdated station in `ws` that still holds or has not yet been met.
          const clearEdit: PendingEdit = { kind: "clear", gitName: "", gitEmail: "", baseUpdatedAt: best.updatedAt };
          const owed: string[] = [];
          const toEnqueue: string[] = [];
          for (const s of stationsOf(inner, ws)) {
            if (s.address === address) continue;
            if (baseNext.outdated.includes(s.id)) continue;
            if (baseNext.held.includes(s.id) || !baseNext.met.includes(s.id)) {
              owed.push(s.id);
              if (reached(inner, s.address)) toEnqueue.push(s.address);
            }
          }
          const next: Held = {
            ...baseNext,
            confirmed: null,
            pending: owed.length > 0 ? clearEdit : null,
            owed,
          };
          if (self.#putIfChanged(ws, prev, next)) {
            self.#seq += 1;
            dirty = true;
          }
          for (const addr of toEnqueue) self.enqueue(addr);
        } else {
          dirty = self.#putIfChanged(ws, prev, baseNext) || dirty;
          if (!wasHeld && best !== null && pending === null && !isViewer(inner, ws)) {
            // Station has never held a value we saw (new station, or just upgraded from 404) -> deliver confirmed identity.
            dirty = (yield* self.#pushConfirmed(ws, who.sub, id, address, best)) || dirty;
          }
        }
        if (dirty) self.#marks.touch();
        return;
      }

      // Station holds a non-empty value (`thereName`, `thereEmail`, `thereUpdatedAt`).
      if (best === null || thereUpdatedAt > best.updatedAt) {
        const adopted: ConfirmedIdentity = { gitName: thereName, gitEmail: thereEmail, updatedAt: thereUpdatedAt };
        const next: Held = { ...baseNext, confirmed: adopted };
        if (self.#putIfChanged(ws, prev, next)) {
          self.#seq += 1;
          dirty = true;
        }
        self.#enqueueOtherStations(ws, next.outdated, address);
        if (dirty) self.#marks.touch();
        return;
      }

      dirty = self.#putIfChanged(ws, prev, baseNext) || dirty;

      // Between stations in the same workspace, the newest station `updatedAt` wins:
      // if this station holds a strictly older non-empty value than `best`, bring it up to `best`.
      if (
        thereUpdatedAt < best.updatedAt &&
        (thereName !== best.gitName || thereEmail !== best.gitEmail) &&
        !isViewer(inner, ws)
      ) {
        dirty = (yield* self.#pushConfirmed(ws, who.sub, id, address, best)) || dirty;
      }

      if (dirty) self.#marks.touch();
    });
  }

  /// Record this device's own edit (`set` or `clear`) for workspace `ws` in a single batched write and one `#marks.touch()`,
  /// then enqueue sync to every reachable station of `ws` only.
  #beginEdit(ws: string, sub: string, edit: PendingEdit): number {
    this.#seq += 1;
    const prev = heldOf(this.#inner.data, ws, sub);
    const stations = stationsOf(this.#inner, ws);
    const owed: string[] = [];
    const toEnqueue: string[] = [];
    for (const s of stations) {
      this.#updateError(s.address, "");
      if (!prev.outdated.includes(s.id)) {
        owed.push(s.id);
        if (reached(this.#inner, s.address)) toEnqueue.push(s.address);
      }
    }
    const next: Held = {
      ...prev,
      confirmed: edit.kind === "clear" ? null : prev.confirmed,
      // Always keep `pending` (with `delivered: false`) even when `owed` is empty (0 stations or only outdated 404 ones),
      // so the edit is preserved and carried as soon as a station joins or upgrades.
      pending: { ...edit, delivered: false },
      owed,
    };
    this.#putIfChanged(ws, prev, next);
    this.#marks.touch();
    for (const addr of toEnqueue) this.enqueue(addr);
    return this.#seq;
  }

  /// Set the signed-in person's own Git commit identity for workspace `ws` and carry it to `ws`'s stations only.
  setMine(ws: string, params: Record<string, unknown>): number {
    const who = whoIn(this.#inner, ws);
    if (who === null) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    if (isViewer(this.#inner, ws)) {
      throw new CoreError("http_403", t("core-misc.cloud.forbidden"), 403);
    }
    const rawName = params.gitName;
    const rawEmail = params.gitEmail;
    const gitName = typeof rawName === "string" ? rawName.trim() : "";
    const gitEmail = typeof rawEmail === "string" ? rawEmail.trim() : "";
    if (gitName === "" && gitEmail === "") {
      throw CoreError.invalid(t("core-misc.gitIdentity.valueRequired"));
    }
    if (!isSingleLine(gitName)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.nameInvalid"));
    }
    if (gitEmail !== "" && !isValidEmail(gitEmail)) {
      throw CoreError.invalid(t("core-misc.gitIdentity.emailInvalid"));
    }
    const baseUpdatedAt = heldOf(this.#inner.data, ws, who.sub).confirmed?.updatedAt ?? null;
    return this.#beginEdit(ws, who.sub, { kind: "set", gitName, gitEmail, baseUpdatedAt });
  }

  /// Clear the signed-in person's own Git commit identity for workspace `ws` and across `ws`'s stations only.
  clearMine(ws: string): number {
    const who = whoIn(this.#inner, ws);
    if (who === null) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    if (isViewer(this.#inner, ws)) {
      throw new CoreError("http_403", t("core-misc.cloud.forbidden"), 403);
    }
    const baseUpdatedAt = heldOf(this.#inner.data, ws, who.sub).confirmed?.updatedAt ?? null;
    return this.#beginEdit(ws, who.sub, { kind: "clear", gitName: "", gitEmail: "", baseUpdatedAt });
  }

  /// Explicitly retry syncing across all reachable stations of workspace `ws` (clears prior errors and re-checks outdated too).
  retry(ws: string): number {
    const who = whoIn(this.#inner, ws);
    if (who === null) {
      throw CoreError.invalid(t("core-misc.gitIdentity.signedOut"));
    }
    let dirty = false;
    const toEnqueue: string[] = [];
    for (const s of stationsOf(this.#inner, ws)) {
      if (this.#updateError(s.address, "")) dirty = true;
      if (reached(this.#inner, s.address)) toEnqueue.push(s.address);
    }
    if (dirty) this.#marks.touch();
    for (const addr of toEnqueue) this.enqueue(addr);
    return this.#seq;
  }
}

export function install(inner: Inner): GitIdentityViews {
  const views = new GitIdentityViews(inner);
  handlers.gitIdentity = (core, call) =>
    Effect.try({
      try: () => {
        const c = call as Of;
        const seq =
          c.action === "setMine"
            ? core.gitIdentity.setMine(c.workspace, c.params)
            : c.action === "clearMine"
              ? core.gitIdentity.clearMine(c.workspace)
              : core.gitIdentity.retry(c.workspace);
        return { ok: true, seq };
      },
      catch: (e) => (e instanceof CoreError ? e : CoreError.invalid(String(e))),
    });
  inner.stations.also.push({
    read: (address) => Effect.ignore(views.carry(address)),
    event: () => {},
    resumed: (address) =>
      Effect.suspend(() => (views.shouldCarryOnResume(address) ? Effect.ignore(views.carry(address)) : Effect.void)),
  });
  return views;
}
