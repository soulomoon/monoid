// The workspace's scheduling policy as a member reads it, and what it would decide now, read-only: what
// pion/station-host scheduling_door.pion answers. `scheduling.policy {stations}` asks `GET /scheduling/policy` (the
// policy, its epoch and hash, with none kept the default it stands by, `defaultPolicy`, and what it would have done
// in shadow, `shadowStats`) of the first of `stations` (the
// workspace's up, in the order the page lists them) that serves it; `scheduling.explain {stations, request}` asks
// `POST /scheduling/explain` what pion/sched would decide for `request` over the workspace as it stands, and why
// (`lines`). A station from before them (404, 405, 501) is passed over for the next; none serving them answers
// `{supported: false}`, never an error, so the page says so in place. A request the station refuses (400) is its
// answer (`ok: false` with the station's words). Nothing is kept or written, and nothing changes the policy here.
// pion/client-core cc_calls_scheduling.pion is 1:1 with it.
import { Effect } from "effect";
import type { Inner } from "./core.ts";
import { handlers } from "./core/execute.ts";
import type { Call } from "./core/calls.ts";
import { CoreError, asCoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { StationAddr } from "./station/addr.ts";
import { READS } from "./station/requests.ts";
import type { SpanContext } from "./trace.ts";
import { get, isObject } from "./util.ts";
import { ofAddress } from "./workspace.ts";

export type SchedulingCall =
  | { kind: "policy"; stations: string[] }
  | { kind: "explain"; stations: string[]; request: Record<string, unknown> };

/// What a station from before `/scheduling/*` answers them.
const BEFORE = [404, 405, 501];

const missing = (field: string) => CoreError.invalid(t("core-misc.params.missing", { field }));

/// `stations`: addresses of one workspace, at least one.
function stationsOf(params: unknown): string[] {
  const v = get(params, "stations");
  if (!Array.isArray(v) || v.length === 0) throw missing("stations");
  const out: string[] = [];
  for (const s of v) {
    if (typeof s !== "string" || s === "") throw missing("stations");
    StationAddr.parse(s);
    if (ofAddress(s) !== ofAddress(v[0] as string)) throw missing("stations");
    out.push(s);
  }
  return out;
}

export function parseScheduling(name: string, params: unknown): SchedulingCall | null {
  switch (name) {
    case "scheduling.policy":
      return { kind: "policy", stations: stationsOf(params) };
    case "scheduling.explain": {
      const stations = stationsOf(params);
      const request = get(params, "request");
      if (!isObject(request)) throw missing("request");
      return { kind: "explain", stations, request: request as Record<string, unknown> };
    }
    default:
      return null;
  }
}

export function install(): void {
  handlers.scheduling = (inner, call, _progress, _at, ctx) => run(inner, (call as Extract<Call, { kind: "scheduling" }>).call, ctx);
}

/// The answer of the first station of `c.stations` serving it, read as `answered` says.
export function run(inner: Inner, c: SchedulingCall, ctx: SpanContext | null): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const ws = ofAddress(c.stations[0]!);
    const gen = inner.store.authGen.workspaceAuthGen(ws);
    const method = c.kind === "policy" ? "GET" : "POST";
    const path = c.kind === "policy" ? "/scheduling/policy" : "/scheduling/explain";
    const body = c.kind === "policy" ? null : { request: c.request };
    let failed: CoreError | null = null;
    for (const station of c.stations) {
      const got = yield* Effect.result(Effect.flatMap(
        Effect.try({ try: () => inner.stations.link(station)?.addr ?? StationAddr.parse(station), catch: asCoreError }),
        // (explain changes nothing there: said as a read, never waking a sleeping station or kept as a write; asked only
        // while what it was asked under stands)
        (addr) => inner.stations.requests.call(addr, method, path, body, { quiet: true, ctx, guard: () => inner.store.authGen.workspaceAuthGen(ws) === gen, ...(c.kind === "explain" ? { headers: [[READS, "1"]] as [string, string][] } : {}) }),
      ));
      // (what it was asked under gone meanwhile: its answer dropped)
      if (inner.store.authGen.workspaceAuthGen(ws) !== gen) return yield* Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale")));
      if (got._tag === "Success") return answered(c.kind, station, got.success);
      const e = got.failure;
      if (e.status !== undefined && BEFORE.includes(e.status)) continue;
      if (c.kind === "explain" && e.status === 400) return { supported: true, station, ok: false, decision: null, trace: null, lines: [], error: e.message };
      // (another of them may serve it: the first failure said only where none did)
      failed ??= e;
    }
    if (failed !== null) return yield* Effect.fail(failed);
    return { supported: false };
  });
}

/// A station's answer as the page reads it: the fields it says, each of its own shape or none.
export function answered(kind: SchedulingCall["kind"], station: string, a: unknown): Record<string, unknown> {
  const obj = (k: string) => (isObject(get(a, k)) ? get(a, k) : null);
  if (kind === "policy") {
    const epoch = get(a, "epoch");
    const hash = get(a, "policyHash");
    return {
      supported: true,
      station,
      epoch: typeof epoch === "number" && Number.isFinite(epoch) ? epoch : 0,
      policyHash: typeof hash === "string" ? hash : "",
      policy: obj("policy"),
      defaultPolicy: obj("defaultPolicy"),
      shadowStats: obj("shadowStats"),
    };
  }
  const lines = get(a, "lines");
  const error = get(a, "error");
  return {
    supported: true,
    station,
    ok: get(a, "ok") === true,
    decision: obj("decision"),
    trace: obj("trace"),
    lines: Array.isArray(lines) ? lines.filter((l): l is string => typeof l === "string") : [],
    ...(typeof error === "string" ? { error } : {}),
  };
}
