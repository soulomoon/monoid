import { Effect, type Fiber } from "effect";
import { ulid } from "../accounts.ts";
import type { Inner } from "../core.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import type { HubConnectOperation } from "../ops.ts";
import { connect as presentConnect } from "../present.ts";
import { qr } from "../qr.ts";
import { SignalMap } from "../reactive.ts";
import { laterSleep } from "../runtime.ts";
import { equal, get, isObject } from "../util.ts";
import { StationAddr } from "./addr.ts";
import { deleteHubConnect, listRows, moveToHub, moveToStation } from "./hub-connect-move.ts";
import { HubStationWire, type HubConnectorMethod } from "./hub-wire.ts";

type Summary = Record<string, unknown>;
type Snapshot = { account: string; generation: number; rows: Summary[] };
type Discovery = { key: string; attempt: number; retry?: Fiber.Fiber<void, never> };

// timer: back off after a failed Hub handshake or a lost connection.
const PROBE_BACKOFF_MS = [2000, 5000, 15000, 30000] as const;

function workspaceTopic(workspace: string) {
  return { topic: "workspace", workspace } as const;
}

function unavailable(): CoreError {
  return new CoreError("hub_connectors_unavailable", t("core-logic.hubConnect.unavailable"));
}

export class HubConnectors {
  readonly #core: Inner;
  readonly #snapshots = new SignalMap<string, Snapshot>();
  readonly #reading = new Set<string>();
  readonly #reread = new Set<string>();
  readonly #discovered = new Map<string, Discovery>();
  readonly #moving = new Set<string>();

  constructor(core: Inner) {
    this.#core = core;
  }

  #wire(): HubStationWire | null {
    const wire = this.#core.stations.requests.wire;
    return wire instanceof HubStationWire ? wire : null;
  }

  #role(workspace: string): unknown {
    return get(this.#core.data.shared(workspaceTopic(workspace)), "role");
  }

  #account(workspace: string): string | null {
    return this.#core.workspaces.owner(workspace);
  }

  #allowed(workspace: string): boolean {
    return this.#account(workspace) !== null && !this.#core.pendingAuthConfirm.has(workspace) &&
      get(this.#core.data.shared(workspaceTopic(workspace)), "locked") !== true &&
      this.#core.store.isAuthorized(workspaceTopic(workspace));
  }

  #mayManage(workspace: string): boolean {
    const role = this.#role(workspace);
    return role === "owner" || role === "admin";
  }

  canResume(workspace: string): boolean {
    return this.#allowed(workspace) && this.#mayManage(workspace);
  }

  #gen(workspace: string): number {
    return this.#core.store.authGen.workspaceAuthGen(workspace);
  }

  shown(workspace: string): { hubConnectorsAvailable: boolean; hubCanManage: boolean; rows: Summary[] } {
    const snapshot = this.#snapshots.get(workspace);
    const available = snapshot !== undefined && snapshot.generation === this.#gen(workspace) &&
      snapshot.account === this.#account(workspace) && this.#allowed(workspace) &&
      this.#wire()?.connectorsAvailable(workspace) === true;
    return available
      ? { hubConnectorsAvailable: true, hubCanManage: this.#mayManage(workspace), rows: snapshot.rows }
      : { hubConnectorsAvailable: false, hubCanManage: false, rows: [] };
  }

  #discoveryKey(workspace: string): string | null {
    const config = this.#core.cloudSync.workspaceHub(workspace);
    const account = this.#account(workspace);
    const linked = this.#core.stations?.linksWorkspace ? this.#core.stations.linksWorkspace(workspace) : true;
    return this.#core.runner.closed || !linked || config === null || config.account !== account || !this.#allowed(workspace)
      ? null : JSON.stringify([account, config.url, this.#gen(workspace)]);
  }

  #cancelRetry(discovery: Discovery | undefined): void {
    if (discovery?.retry === undefined) return;
    this.#core.runner.interrupt(discovery.retry);
    delete discovery.retry;
  }

  discover(workspace: string): void {
    const wire = this.#wire();
    const key = this.#discoveryKey(workspace);
    const previous = this.#discovered.get(workspace);
    if (wire === null || key === null) {
      this.#cancelRetry(previous);
      this.#discovered.delete(workspace);
      this.#snapshots.delete(workspace);
    } else if (previous?.key !== key) {
      this.#cancelRetry(previous);
      this.#snapshots.delete(workspace);
      const discovery = { key, attempt: 0 };
      this.#discovered.set(workspace, discovery);
      this.#probe(workspace, discovery, wire);
    }
  }

  /// Drops connector discovery for unlinked workspaces and starts discovery for newly linked ones.
  reconcile(): void {
    const seen = new Set<string>();
    for (const workspace of [...this.#discovered.keys()]) {
      seen.add(workspace);
      this.discover(workspace);
    }
    for (const [workspace] of this.#core.workspaces.owned()) {
      if (!seen.has(workspace) && (!this.#core.stations?.linksWorkspace || this.#core.stations.linksWorkspace(workspace))) {
        this.discover(workspace);
      }
    }
  }

  #probe(workspace: string, discovery: Discovery, wire: HubStationWire): void {
    const current = () => this.#discovered.get(workspace) === discovery && this.#discoveryKey(workspace) === discovery.key;
    this.#core.runner.fork(wire.probeConnectors(workspace, current).pipe(
      Effect.match({
        onSuccess: () => { if (current()) discovery.attempt = 0; },
        onFailure: () => { if (current()) this.#retry(workspace, discovery, wire); },
      }),
    ));
  }

  #retry(workspace: string, discovery: Discovery, wire: HubStationWire): void {
    if (discovery.retry !== undefined || this.#discoveryKey(workspace) !== discovery.key) return;
    const delay = PROBE_BACKOFF_MS[discovery.attempt];
    discovery.attempt = Math.min(discovery.attempt + 1, PROBE_BACKOFF_MS.length - 1);
    discovery.retry = this.#core.runner.fork(laterSleep(delay).pipe(Effect.andThen(Effect.sync(() => {
      delete discovery.retry;
      if (this.#discovered.get(workspace) === discovery && this.#discoveryKey(workspace) === discovery.key) {
        this.#probe(workspace, discovery, wire);
      }
    }))));
  }

  changed(workspace: string, available: boolean): void {
    const discovery = this.#discovered.get(workspace);
    if (!available || !this.#allowed(workspace)) {
      this.#snapshots.delete(workspace);
      this.#reread.delete(workspace);
      const wire = this.#wire();
      if (discovery !== undefined && wire !== null) this.#retry(workspace, discovery, wire);
      return;
    }
    this.#cancelRetry(discovery);
    if (discovery !== undefined) discovery.attempt = 0;
    const wire = this.#wire();
    const account = this.#account(workspace);
    if (wire === null || account === null) return;
    if (this.#reading.has(workspace)) {
      this.#reread.add(workspace);
      return;
    }
    const generation = this.#gen(workspace);
    const current = () => this.#account(workspace) === account && this.#gen(workspace) === generation && this.#allowed(workspace);
    this.#reading.add(workspace);
    this.#core.runner.fork(wire.connector(workspace, "connect.list", {}, current).pipe(
      Effect.tap((frame) => Effect.sync(() => {
        if (!current() || !wire.connectorsAvailable(workspace) || !Array.isArray(get(frame, "connects"))) return;
        const rows = listRows(frame).filter((row) => typeof row.connectId === "string" &&
          (row.kind === "slack" || row.kind === "feishu" || row.kind === "lark"));
        const snapshot = { account, generation, rows };
        if (!equal(this.#snapshots.get(workspace), snapshot)) this.#snapshots.set(workspace, snapshot);
      })),
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => {
        this.#reading.delete(workspace);
        if (this.#reread.delete(workspace)) this.changed(workspace, wire.connectorsAvailable(workspace));
      })),
    ));
  }

  run(op: HubConnectOperation): Effect.Effect<unknown, CoreError> {
    return Effect.suspend(() => {
      const { workspace } = op;
      const wire = this.#wire();
      const account = this.#account(workspace);
      const generation = this.#gen(workspace);
      const current = () => account !== null && this.#account(workspace) === account &&
        this.#gen(workspace) === generation && this.canResume(workspace);
      if (!current() || (wire === null && op.action !== "resume")) return Effect.fail(unavailable());
      const hub = (method: HubConnectorMethod, body: Summary = {}) =>
        wire === null ? Effect.fail(unavailable()) : wire.connector(workspace, method, body, current);
      const refresh = Effect.sync(() => {
        if (wire?.connectorsAvailable(workspace) === true) this.changed(workspace, true);
      });
      if (op.action === "admin") {
        return hub("connect.admin", op.body).pipe(Effect.map((reply) => {
          const result = get(reply, "result");
          if (op.body.action !== "register.start" && op.body.action !== "register.status") return result;
          return isObject(result) && typeof result.url === "string" ? { ...result, qr: qr(result.url) } : result;
        }), Effect.ensuring(refresh));
      }
      if (op.action === "upsert") {
        const connectId = op.id || ulid(this.#core.host);
        let config = op.config;
        if (op.id !== "" && isObject(config.settings)) {
          const previous = this.shown(workspace).rows.find((row) => row.connectId === op.id && row.revision === op.revision);
          if (previous === undefined) {
            return Effect.fail(new CoreError("hub_connector_changed", t("core-logic.hubConnect.changed")));
          }
          config = mergeHubConnectSettings(config, previous);
        }
        return hub("connect.upsert", { connectId, config, expectedRev: op.revision }).pipe(
          Effect.map(() => ({ id: connectId })), Effect.ensuring(refresh),
        );
      }
      if (op.action === "delete") {
        return deleteHubConnect(hub, op.id, op.revision).pipe(Effect.as(null), Effect.ensuring(refresh));
      }
      if (op.action === "verify" || op.action === "reconnect") {
        return hub(`connect.${op.action}`, { connectId: op.id }).pipe(Effect.as(null), Effect.ensuring(refresh));
      }
      const target = StationAddr.parse(op.station);
      if (target.workspace !== workspace || !this.#core.store.isAuthorized({ topic: "overview", station: op.station })) {
        return Effect.fail(CoreError.invalid(t("core-logic.hubConnect.invalid")));
      }
      const key = op.action === "toStation" ? `${workspace}/hub/${op.id}` : `${op.station}/${op.id}`;
      if (this.#moving.has(key)) return Effect.fail(new CoreError("hub_migration_pending", t("core-logic.hubConnect.pending")));
      this.#moving.add(key);
      const station = (id: string, stage: string, body: Summary) => this.#core.stations.requests.call(
        target, "POST", `/connects/${encodeURIComponent(id)}/hub/${stage}`, body, { guard: current },
      );
      const work = op.action === "toHub" ? moveToHub(hub, station, op.id, target.station) :
        op.action === "toStation" ? moveToStation(hub, station, op.id, op.revision) :
          station(op.id, op.resume, { resume: true }).pipe(Effect.mapError((error) =>
            error.status === 409 && error.message === "Prepare this connector move again"
              ? new CoreError("hub_resume_old_station", t("core-logic.hubConnect.resumeOld"), 409)
              : error));
      return work.pipe(Effect.ensuring(Effect.sync(() => {
        this.#moving.delete(key);
        this.#core.stations.refreshWorkspace(workspace);
        if (wire?.connectorsAvailable(workspace) === true) this.changed(workspace, true);
      })));
    });
  }
}

// Hub applies a shallow patch at the config level.
export function mergeHubConnectSettings(config: Summary, previous: Summary): Summary {
  if (!isObject(config.settings)) return config;
  const settings = isObject(previous.settings) ? previous.settings : {};
  return { ...config, settings: { ...settings, ...config.settings } };
}

/// Present a public Hub summary, which can omit settings and bindings for members.
export function hubConnectShown(row: Summary): Summary {
  const kind = row.kind === "slack" ? "slack" : "feishu";
  const settings = isObject(row.settings) ? row.settings : {};
  const bind = isObject(row.bind) ? row.bind : {};
  const haveRuntime = typeof bind.runtime === "string" && bind.runtime !== "";
  const team = get(get(settings, "team"), "name");
  const status = typeof row.state === "string" ? row.state : "offline";
  const feishu = {
    appId: "", appSecret: "",
    domain: row.kind === "lark" || settings.domain === "lark" ? "lark" : "feishu",
    threads: settings.threads === true, directThreads: settings.directThreads === true,
  };
  const platform = kind === "slack" ? "Slack" : feishu.domain === "lark" ? "Lark" : t("web-pages.connect.feishu.name");
  const shown = presentConnect({
    id: row.connectId, kind, name: get(settings, "botName") || team || platform,
    team: typeof team === "string" ? team : null,
    botImage: get(settings, "botImage") ?? null,
    enabled: row.enabled ?? status !== "disabled",
    mode: row.mode ?? "multi-session", requireMention: row.requireMention !== false,
    bind: haveRuntime ? bind : { runtime: "claude" }, slack: { appToken: "", botToken: "" },
    ...(kind === "feishu" ? { feishu } : {}),
    connection: { state: status, lastError: row.lastError ?? null, error: row.lastError ?? null },
    sessions: 0,
  });
  if (!haveRuntime) Object.assign(shown, { runtimeText: "", runText: "" });
  if (row.mode === undefined) Object.assign(shown, { modeText: "", modeShort: "" });
  return shown;
}
