import { Effect } from "effect";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { get, isObject } from "../util.ts";
import { laterSleep } from "../runtime.ts";
import { HubConnectorRefused, type HubConnectorMethod } from "./hub-wire.ts";

type Fields = Record<string, unknown>;
type HubCall = (method: HubConnectorMethod, body?: Fields) => Effect.Effect<unknown, CoreError>;
type StationCall = (id: string, stage: "prepare" | "finish" | "abort" | "import", body: Fields) => Effect.Effect<unknown, CoreError>;

function changed(): CoreError {
  return new CoreError("hub_connector_changed", t("core-logic.hubConnect.changed"));
}

function incomplete(): CoreError {
  return new CoreError("hub_migration_pending", t("core-logic.hubConnect.pending"));
}

export function listRows(frame: unknown): Fields[] {
  const rows = get(frame, "connects");
  return Array.isArray(rows) ? rows.filter(isObject) : [];
}

function revisionOf(row: unknown): number {
  const revision = get(row, "revision");
  return typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0 ? revision : 0;
}

function connector(hub: HubCall, id: string) {
  return Effect.flatMap(hub("connect.list"), (frame) => Array.isArray(get(frame, "connects"))
    ? Effect.succeed(listRows(frame).find((row) => row.connectId === id))
    : Effect.fail(new CoreError("hub_protocol", t("core-logic.hubConnect.unavailable"))));
}

const ACTIVATION_REFUSALS = new Set(["conflict", "duplicate", "forbidden", "invalid", "not_found"]);

const STALE_ROUTE_MESSAGE = "target station is not in this workspace";

export function moveToHub(hub: HubCall, station: StationCall, localId: string, sourceStation = "") {
  return Effect.gen(function* () {
    const prepared = yield* station(localId, "prepare", {});
    const id = get(prepared, "id");
    const token = get(prepared, "token");
    const config = get(prepared, "config");
    const routes = get(prepared, "threads");
    if (typeof id !== "string" || typeof token !== "string" || !isObject(config) || !Array.isArray(routes)) {
      return yield* Effect.fail(incomplete());
    }
    let revision = 0;
    let activationSent = false;
    const stage = yield* Effect.result(Effect.gen(function* () {
      const existing = yield* connector(hub, id);
      if (existing !== undefined && (existing.enabled !== false || existing.leaseHeld !== false || revisionOf(existing) === 0)) {
        return yield* Effect.fail(changed());
      }
      revision = revisionOf(yield* hub("connect.upsert", {
        connectId: id, expectedRev: revisionOf(existing), config: { ...config, enabled: false },
      }));
      if (revision === 0) return yield* Effect.fail(changed());
      const feishuThreads = get(prepared, "feishuThreads");
      if (isObject(feishuThreads)) {
        yield* hub("connect.admin", { connectId: id, action: "importThreads", params: feishuThreads });
      }
      for (const route of routes) {
        if (!isObject(route)) return yield* Effect.fail(changed());
        const { channel, threadTs, station: target } = route;
        if (typeof channel !== "string" || typeof threadTs !== "string" || typeof target !== "string" || target === "") {
          return yield* Effect.fail(changed());
        }
        const key = { connectId: id, channel, threadTs };
        const added = yield* Effect.result(hub("connect.route", { ...key, station: target, expectedRev: 0 }));
        if (added._tag === "Failure") {
          const current = yield* hub("connect.route", { ...key, read: true });
          if (get(current, "found") === true && get(current, "station") === target) continue;
          const staleStation = added.failure instanceof HubConnectorRefused
            && added.failure.code === "invalid"
            && added.failure.message === STALE_ROUTE_MESSAGE
            && target !== sourceStation
            && get(current, "found") !== true;
          if (staleStation) continue;
          return yield* Effect.fail(added.failure);
        }
      }
      activationSent = true;
      yield* hub("connect.upsert", { connectId: id, expectedRev: revision, config: { enabled: true } });
    }));
    if (stage._tag === "Failure") {
      if (activationSent && !(stage.failure instanceof HubConnectorRefused && ACTIVATION_REFUSALS.has(stage.failure.code))) {
        // A timed-out activation can still be committing. A revision change fences it before Station resumes.
        const seen = yield* Effect.result(connector(hub, id));
        if (seen._tag === "Success" && seen.success?.enabled === true) {
          yield* station(localId, "finish", { token });
          return { id };
        }
        const fenced = yield* Effect.result(hub("connect.upsert", { connectId: id, expectedRev: revision, config: { enabled: false } }));
        if (fenced._tag === "Failure") {
          return yield* Effect.fail(incomplete());
        }
        revision = revisionOf(fenced.success);
      }
      yield* station(localId, "abort", { token });
      if (revision > 0) yield* Effect.ignore(hub("connect.delete", { connectId: id, expectedRev: revision, cleanup: true }));
      return yield* Effect.fail(stage.failure);
    }
    yield* station(localId, "finish", { token });
    return { id };
  });
}

// timer: bounded retry of a destructive handoff while the runner releases its lease.
const LEASE_RETRY_MS = 250;
const LEASE_TRIES = 24;

function waitForStopped(hub: HubCall, id: string, previousRevision: number, deleting = false) {
  return Effect.gen(function* () {
    let revision = previousRevision;
    for (let attempt = 0; attempt < LEASE_TRIES; attempt++) {
      const row = yield* connector(hub, id);
      if (deleting && row === undefined) return undefined;
      const next = revisionOf(row);
      if (row?.enabled !== false || (deleting && attempt === 0 ? next < revision : next !== revision)) {
        return yield* Effect.fail(changed());
      }
      revision = next;
      if (row.leaseHeld === false) return revision;
      if (attempt + 1 < LEASE_TRIES) yield* laterSleep(LEASE_RETRY_MS);
    }
    return yield* Effect.fail(new CoreError("hub_connector_stopping", t("core-logic.hubConnect.stopping")));
  });
}

export function deleteHubConnect(hub: HubCall, id: string, expectedRev: number) {
  const remove = (revision: number) => hub("connect.delete", { connectId: id, expectedRev: revision, cleanup: true });
  return remove(expectedRev).pipe(Effect.catch((error) => {
    if (!(error instanceof HubConnectorRefused) || error.code !== "unavailable") return Effect.fail(error);
    return waitForStopped(hub, id, expectedRev, true).pipe(
      Effect.flatMap((revision) => revision === undefined ? Effect.void : remove(revision)),
    );
  }));
}

export function moveToStation(hub: HubCall, station: StationCall, id: string, expectedRev: number) {
  return Effect.gen(function* () {
    const initial = yield* connector(hub, id);
    if (initial === undefined || revisionOf(initial) !== expectedRev) return yield* Effect.fail(changed());
    const revision = initial.enabled === false
      ? expectedRev
      : revisionOf(yield* hub("connect.upsert", { connectId: id, expectedRev, config: { enabled: false } }));
    if (revision === 0) return yield* Effect.fail(changed());
    if (initial.enabled !== false || initial.leaseHeld !== false) yield* waitForStopped(hub, id, revision);
    const answer = yield* hub("connect.admin", { connectId: id, action: "exportForStation" });
    const exported = get(answer, "result");
    const config = get(exported, "config");
    if (get(exported, "connectId") !== id || revisionOf(exported) !== revision || !isObject(config)) return yield* Effect.fail(changed());
    const feishuThreads = get(exported, "feishuThreads");
    const imported = yield* station(id, "import", { config, ...(isObject(feishuThreads) ? { feishuThreads } : {}) });
    const deletion = yield* Effect.result(hub("connect.delete", { connectId: id, expectedRev: revision, cleanup: true }));
    if (deletion._tag === "Failure" && (yield* connector(hub, id)) !== undefined) return yield* Effect.fail(deletion.failure);
    return imported;
  });
}
