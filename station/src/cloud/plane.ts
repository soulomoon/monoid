// The station's control plane: what it is told by, and tells, whoever keeps its workspace ("Control planes").
// One shape for every provider (provider.ts): cloud.json and its changes, the presence socket, notices, traces, where
// its releases are and which member credentials it takes. still.fail cloud's is what the station always did; Comma's
// speaks its contract (v1). The service (services.ts `ControlPlane`) follows cloud.json's provider, read anew at each
// use, so a station enrolled elsewhere while it runs follows without a restart.
import { Effect, Stream, SubscriptionRef } from "effect";
import type { Notice } from "../read/notices.ts";
import { otlpBody } from "../mesh/traces.ts";
import { nowSecs } from "../ops/files.ts";
import { type StationKey, sha256hex } from "./key.ts";
import { presence } from "./presence.ts";
import { type Accepted, type Provider, type ProviderSpec, signedHeaders, specOf, telemetryOrigin } from "./provider.ts";
import { signedPost } from "./signed.ts";
import type { Cloud as CloudState } from "./state.ts";

export type ControlPlaneShape = {
  /// cloud.json in memory, and its changes as they happen.
  readonly state: CloudState;
  readonly changes: Stream.Stream<void>;
  /// The provider spoken to now.
  readonly spec: () => ProviderSpec;
  /// The presence socket, kept for good (until interrupted) while the station answers.
  readonly presence: Effect.Effect<never>;
  /// Notices for people's devices, split to at most 20 recipients per notice and 50 notices per post.
  /// `workspace`: a joined one's notices; absent, the home one's, as planes before that read.
  readonly notify: (notices: Notice[], workspace?: string) => Effect.Effect<void, Error>;
  /// Obtains a Cloud-signed post-quantum ML-DSA-87 `monoid-hub+jwt` bound to this station's ML-DSA-87 `pkSha256`.
  readonly hubToken: (pkSha256: string) => Effect.Effect<{ hub_url: string; token: string; expires_at: number; workspaces: string[] }, Error>;
  /// A batch of the mesh's spans; dropped where the provider takes none.
  readonly traces: (spans: unknown[]) => Effect.Effect<void, Error>;
  /// A batch of the station's log (OTLP JSON, ops/log-export.ts); dropped where the provider takes none.
  readonly logs: (body: string) => Effect.Effect<void, Error>;
  /// Where the station's releases and installer are (`<base>/releases/station.json`, `<base>/install.sh`), while in a
  /// workspace.
  readonly releaseBase: () => string | null;
  /// Which member credentials the station takes now.
  readonly credential: () => Accepted;
  /// What the provider tells the station on its presence socket besides its state, as it does: a release is out
  /// (`release`), the models' catalog changed (`models`, with its ETag). Each is read again then, never on a timer.
  readonly told: (what: CloudSaid["type"], f: (said: CloudSaid) => void) => void;
  /// Retires the presence socket at once (closing it and preventing further reconnects) without changing `Up`;
  /// when `handover` is true, presence.json is the next process's from now on and never written here again.
  readonly retirePresence: (handover: boolean) => void;
};

/// What still.fail cloud tells a station of (cloud/src/types.ts StationEvent).
export type CloudSaid = { type: "release" } | { type: "models"; etag?: string };

export type PlaneParts = {
  state: CloudState;
  changes: Stream.Stream<void>;
  key: StationKey;
  up: SubscriptionRef.SubscriptionRef<boolean>;
  /// The provider: fixed, or as cloud.json says (the live station's).
  provider?: Provider;
  /// What describes the station's spans besides its id (`service.version`, `os.type`, …).
  traceResource?: [string, string][];
};

const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 120_000;
/// Cloud's hard limits per `POST /v1/stations/notify` request (`cloud/src/push.ts`).
export const NOTIFY_MAX_NOTICES = 50;
export const NOTIFY_MAX_TO = 20;

/// Splits notices so each notice has at most `NOTIFY_MAX_TO` recipients and each batch has at most `NOTIFY_MAX_NOTICES` notices.
export function splitNotifyBatches(notices: Notice[]): Notice[][] {
  const expanded: Notice[] = [];
  for (const notice of notices) {
    if (Array.isArray(notice.to) && notice.to.length > NOTIFY_MAX_TO) {
      for (let i = 0; i < notice.to.length; i += NOTIFY_MAX_TO) {
        expanded.push({ ...notice, to: notice.to.slice(i, i + NOTIFY_MAX_TO) });
      }
    } else {
      expanded.push(notice);
    }
  }
  const batches: Notice[][] = [];
  for (let i = 0; i < expanded.length; i += NOTIFY_MAX_NOTICES) {
    batches.push(expanded.slice(i, i + NOTIFY_MAX_NOTICES));
  }
  return batches;
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const secs = Number(trimmed);
  if (!Number.isFinite(secs)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, secs * 1_000));
}

export function makeControlPlane({ state, changes, key, up, provider, traceResource = [] }: PlaneParts): ControlPlaneShape {
  const spec = () => specOf(provider ?? state.provider());
  const presenceRetired = Effect.runSync(SubscriptionRef.make(false));
  let handedOver = false;
  const listeners: [CloudSaid["type"], (said: CloudSaid) => void][] = [];
  const said = (event: CloudSaid) => {
    for (const [type, f] of listeners) {
      if (type !== event.type) continue;
      try {
        f(event);
      } catch {}
    }
  };
  type Telemetry = NonNullable<ProviderSpec["telemetry"]>;
  /// A batch of telemetry posted where `path` says, signed like the presence socket over its body's hash.
  const telemetry = (path: (t: Telemetry) => string | null, made: (station: string) => string) =>
    Effect.tryPromise({
      try: async () => {
        const plane = spec();
        const s = state.state;
        const to = plane.telemetry === null ? null : path(plane.telemetry);
        if (s === null || plane.telemetry === null || to === null) return;
        const body = made(s.station);
        const ts = nowSecs();
        const digest = sha256hex(body);
        const targetOrigin = plane.provider === "stillfail" ? telemetryOrigin(s.origin) : s.origin;
        const headers = { "content-type": "application/json", ...signedHeaders(plane.telemetry.prefixes, s.station, ts, (prefix) => key.sign(`${prefix}-station-telemetry-v1:${targetOrigin}:${s.station}:${ts}:${digest}`)) };
        const response = await (plane.provider === "stillfail" ? state.request : fetch)(`${targetOrigin}${to}`, { method: "POST", headers, body, signal: AbortSignal.timeout(30_000) });
        await response.body?.cancel();
        if (!response.ok) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
          throw Object.assign(new Error(`${plane.name} answered ${response.status}`), {
            status: response.status,
            ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
          });
        }
      },
      catch: (e) => e as Error,
    });
  return {
    state,
    changes,
    spec,
    presence: presence({ cloud: { state, changes }, key, up, retired: presenceRetired, spec, said, handedOver: () => handedOver }),
    told: (type, f) => void listeners.push([type, f]),
    retirePresence: (handover) => {
      if (handover) handedOver = true;
      Effect.runFork(SubscriptionRef.set(presenceRetired, true));
    },
    notify: (notices, workspace) =>
      Effect.tryPromise({
        try: async () => {
          const batches = splitNotifyBatches(notices);
          if (batches.length === 0) return;
          const plane = spec();
          const transport = plane.provider === "stillfail" ? state.request : fetch;
          // Signed over "<tag>:<origin>:<station>:<ts>:<sha256 of the body, hex>".
          for (const batch of batches) {
            await signedPost(state, key, plane.notifyPath, plane.notifyTag, workspace === undefined ? { notices: batch } : { notices: batch, workspace }, plane.name, transport);
          }
        },
        catch: (e) => e as Error,
      }),
    hubToken: (pkSha256) =>
      Effect.tryPromise({
        try: async () => {
          const plane = spec();
          if (plane.provider !== "stillfail") throw new Error("hub token is only issued by still.fail cloud");
          const answer = await signedPost(state, key, "/v1/stations/hub/token", "stillfail-station-hub-token-v1", { pk_sha256: pkSha256 }, plane.name, state.request);
          if (!answer || typeof answer.token !== "string" || typeof answer.hub_url !== "string" || typeof answer.expires_at !== "number") {
            throw new Error("malformed station hub token response");
          }
          return {
            hub_url: answer.hub_url,
            token: answer.token,
            expires_at: answer.expires_at,
            workspaces: Array.isArray(answer.workspaces) ? answer.workspaces.filter((w: unknown): w is string => typeof w === "string") : [],
          };
        },
        catch: (e) => e as Error,
      }),
    traces: (spans) => telemetry((t) => t.path, (station) => otlpBody(station, spans, traceResource)),
    logs: (body) => telemetry((t) => t.logs, () => body),
    releaseBase: () => {
      const origin = state.state?.origin;
      return origin ? spec().releaseBase(origin) : null;
    },
    credential: () => spec().credential,
  };
}
