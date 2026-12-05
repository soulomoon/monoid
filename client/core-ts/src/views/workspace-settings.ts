// Workspace-wide settings shared across a workspace's stations and members (the rule both sides keep is
// workspace-settings.ts, the station's side station/src/api/routes/workspace-settings.ts and
// historical `git show 487d755fb9:pion/station-main/packages/station_whole/src/whole_api_readops.pion`). Kept in each workspace's own database
// (`workspaceSettings`, never shared across workspaces): a manager's change (`workspaceSettings.set`) takes effect on
// this device at once and is carried to every station of that workspace as links open, as a station tells
// `workspaceSettings`, as a stream resumes owed it, and on change here. Never on a timer. Read via `workspaceWays`.
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import type { Call } from "../core/calls.ts";
import { handlers } from "../core/execute.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { canonical } from "../preset-records.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr, get, isObject } from "../util.ts";
import { ofAddress } from "../workspace.ts";
import {
  WORKSPACE_SETTINGS_DEFAULT,
  type WorkspaceSettings,
  type WorkspaceSettingsChoice,
  newerWorkspaceSettings,
  workspaceSettingsOf,
} from "../workspace-settings.ts";
import { fromBeforeRoute, whoIn } from "./presets.ts";
import { viewerRoleIn } from "./projects.ts";

type Of = Extract<Call, { kind: "workspaceSettings" }>;

export const TABLE = "workspaceSettings";

/// What the device keeps for a workspace: its shared settings (null never said); the ids of its stations owed a carry,
/// and of those read at least once (`met`).
export type Held = { sub: string; settings: WorkspaceSettings | null; owed: string[]; met: string[] };

const ids = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

const said = (raw: unknown): WorkspaceSettings | null => {
  try {
    return raw === null || raw === undefined ? null : workspaceSettingsOf(raw);
  } catch {
    return null;
  }
};

/// What is kept of workspace `ws` for person `sub`: another account's that reached it before is not theirs.
export function heldOf(data: { record(table: string, key: string): unknown }, ws: string, sub: string): Held {
  const raw = data.record(TABLE, ws);
  if (!isObject(raw) || raw.sub !== sub) return { sub, settings: null, owed: [], met: [] };
  return { sub, settings: said(raw.settings), owed: ids(raw.owed), met: ids(raw.met) };
}

const stationId = (address: string) => address.slice(address.lastIndexOf("/") + 1);

function stationsOf(inner: Inner, ws: string): { id: string; address: string }[] {
  return (arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")) ?? []).flatMap((s) => {
    const id = get(s, "id");
    return typeof id === "string" ? [{ id, address: `${ws}/${id}` }] : [];
  });
}

const canManage = (inner: Inner, ws: string): boolean => {
  const role = viewerRoleIn(inner, ws);
  return role === "owner" || role === "admin";
};

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), method, path, body, { quiet: true });

const reached = (inner: Inner, address: string) => inner.provider.kind === "stillfail" && inner.stations.link(address) !== undefined && inner.stations.reachable(address);

export class WorkspaceSettingsViews {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  #seq = 1;

  constructor(inner: Inner) {
    this.#inner = inner;
  }

  /// The workspace's shared settings as known here, with a monotonic publication sequence.
  shown(ws: string): WorkspaceSettingsChoice & { seq: number } {
    this.#marks.read();
    const who = whoIn(this.#inner, ws);
    const choice = (who === null ? null : heldOf(this.#inner.data, ws, who.sub).settings) ?? WORKSPACE_SETTINGS_DEFAULT;
    return { agyFileInput: choice.agyFileInput, seq: this.#seq };
  }

  /// Whether experimental Antigravity pasted-text file input is turned on for workspace `ws`.
  agyFileInput(ws: string): boolean {
    const who = whoIn(this.#inner, ws);
    if (who === null) return false;
    return heldOf(this.#inner.data, ws, who.sub).settings?.agyFileInput === true;
  }

  #write(ws: string, held: Held): void {
    this.#inner.data.put(TABLE, ws, held);
    this.#marks.touch();
  }

  #mark(ws: string, sub: string, key: "owed" | "met", id: string, on: boolean): void {
    const held = heldOf(this.#inner.data, ws, sub);
    if (held[key].includes(id) === on) return;
    this.#write(ws, { ...held, [key]: on ? [...held[key], id] : held[key].filter((x) => x !== id) });
  }

  /// `given` kept in workspace `ws` where newer, and brought to its stations when the viewer can write (but `besides`,
  /// that said it).
  #take(ws: string, sub: string, given: WorkspaceSettings, besides: string | null): void {
    const held = heldOf(this.#inner.data, ws, sub);
    const was = held.settings;
    if (was !== null && canonical(newerWorkspaceSettings(was, given)) === canonical(was)) return;
    this.#seq += 1;
    this.#write(ws, { ...held, settings: given });
    if (!canManage(this.#inner, ws)) return;
    for (const s of stationsOf(this.#inner, ws)) {
      if (s.address === besides) continue;
      // (one not reached is owed it: brought as its link opens or its stream comes back)
      if (!reached(this.#inner, s.address)) this.#mark(ws, sub, "owed", s.id, true);
      else this.enqueue(s.address);
    }
  }

  enqueue(address: string): void {
    this.#inner.scheduler.enqueue(address, `workspaceSettings/${address}`, Priority.background, Effect.ignore(this.carry(address)));
  }

  /// Whether station `address` is owed a carry, or was never read here.
  owedTo(address: string): boolean {
    const ws = ofAddress(address);
    const who = whoIn(this.#inner, ws);
    if (who === null) return false;
    const held = heldOf(this.#inner.data, ws, who.sub);
    return held.owed.includes(stationId(address)) || !held.met.includes(stationId(address));
  }

  /// The workspace's settings carried with station `address`: its own read and the newer kept, then brought where it
  /// lacks it (managers only).
  carry(address: string): Effect.Effect<void, CoreError> {
    const self = this;
    const inner = this.#inner;
    return Effect.gen(function* () {
      if (!reached(inner, address)) return;
      const ws = ofAddress(address);
      const who = whoIn(inner, ws);
      if (who === null) return;
      const id = stationId(address);
      const got = yield* Effect.result(ask(inner, address, "GET", "/workspace-settings"));
      if (got._tag === "Failure") {
        // (one from before keeps none, or access denied: owed nothing)
        const none = fromBeforeRoute(got.failure) || got.failure.status === 403;
        if (none) self.#mark(ws, who.sub, "met", id, true);
        return self.#mark(ws, who.sub, "owed", id, !none);
      }
      self.#mark(ws, who.sub, "met", id, true);
      const there = said(get(got.success, "workspaceSettings"));
      if (there !== null) self.#take(ws, who.sub, there, address);
      const now = heldOf(inner.data, ws, who.sub).settings;
      if (canManage(inner, ws) && now !== null && (there === null || canonical(newerWorkspaceSettings(there, now)) !== canonical(there))) {
        const put = yield* Effect.result(ask(inner, address, "PUT", "/workspace-settings", { workspaceSettings: now }));
        // (a non-manager's is not taken: nothing to bring again)
        if (put._tag === "Failure") return self.#mark(ws, who.sub, "owed", id, put.failure.status !== 403 && !fromBeforeRoute(put.failure));
        const kept = said(get(put.success, "workspaceSettings"));
        if (kept !== null) self.#take(ws, who.sub, kept, address);
      }
      self.#mark(ws, who.sub, "owed", id, false);
    });
  }

  /// A workspace's settings changed here by an owner/admin: kept and brought to its stations.
  set(ws: string, params: Record<string, unknown>): number {
    const who = whoIn(this.#inner, ws);
    if (who === null) throw CoreError.invalid(t("core-misc.presets.signedOut"));
    if (!canManage(this.#inner, ws)) throw new CoreError("http_403", t("core-misc.cloud.forbidden"), 403);
    const was = heldOf(this.#inner.data, ws, who.sub).settings;
    const { agyFileInput } = was ?? WORKSPACE_SETTINGS_DEFAULT;
    const at = this.#inner.host.nowMs();
    let now: WorkspaceSettings;
    try {
      now = workspaceSettingsOf({
        agyFileInput: params.agyFileInput ?? agyFileInput,
        rev: Math.max((was?.rev ?? 0) + 1, at),
        at,
      });
    } catch (e) {
      throw CoreError.invalid(t("core-misc.params.invalid", { error: (e as Error).message }));
    }
    if (now.agyFileInput === agyFileInput) return this.#seq;
    this.#take(ws, who.sub, now, null);
    return this.#seq;
  }
}

export function install(inner: Inner): WorkspaceSettingsViews {
  const views = new WorkspaceSettingsViews(inner);
  handlers.workspaceSettings = (core, call) =>
    Effect.try({
      try: () => {
        const c = call as Of;
        const seq = core.workspaceSettings.set(c.workspace, c.params);
        return { ok: true, seq };
      },
      catch: (e) => (e instanceof CoreError ? e : CoreError.invalid(String(e))),
    });
  inner.stations.also.push({
    read: (address) => Effect.ignore(views.carry(address)),
    event: (address, name, data) => {
      if (name === "workspaceSettings" && get(data, "workspace") === ofAddress(address)) views.enqueue(address);
    },
    // (a stream come back resumed is told again the `workspaceSettings` it missed: asked only what it is owed)
    resumed: (address) => Effect.suspend(() => (views.owedTo(address) ? Effect.ignore(views.carry(address)) : Effect.void)),
  });
  return views;
}
