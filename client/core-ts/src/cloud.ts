// still.fail cloud's account API, called as one of the signed-in accounts. Errors come back as
// {error: code}; the codes and their words mirror web/src/cloud/api.ts.
import { Effect } from "effect";
import { encodeComponent, type Accounts } from "./accounts.ts";
import * as brand from "./brand.ts";
import { CoreError, asCoreError } from "./error.ts";
import { header, type Host } from "./host.ts";
import { t } from "./i18n.ts";
import { CLOUD, cloudWhat, type Status } from "./status.ts";
import { route } from "./route.ts";
import { Kind, type SpanContext, type Tracer } from "./trace.ts";
import { isObject, parseJson, toJsonBytes } from "./util.ts";

/// A member credential for this device (POST /v1/workspaces/:ws/credential {device}): valid until `expires_at` (s).
/// `lock`: what the device says of itself with it, to a station with a workspace lock (lock.ts); never kept.
/// `relay_token` (with `relay_token_expires_at`, s): the device endpoint's relay token, which still.fail's relays ask of
/// it (cloud/src/grants.ts `signRelayToken`), given with the credential by a cloud that has them; handed to the mesh
/// (station/mesh-wire.ts `credentialsFor`).
export type Credential = { credential: string; issued_at: number; expires_at: number; relay_url: string; relay_token?: string; relay_token_expires_at?: number; lock?: import("./lock.ts").LockClaim };
/// What a newer client tells the cloud of the device it asks for: its base key and the proof the endpoint is its own,
/// whether it is an app or a web page, its name (listed for a workspace lock's owner to check).
export type DeviceSaid = { base: string; proof: string; kind: string; label: string };

/// still.fail cloud's answer to a beta app used by an account not let into the beta.
export const NOT_BETA = "not_beta";

export function notBetaText(): string {
  return t("core-misc.cloud.not_beta");
}

export class Cloud {
  readonly #host: Host;
  readonly #accounts: Accounts;
  readonly #tracer: Tracer;
  readonly #status: Status;

  constructor(host: Host, accounts: Accounts, tracer: Tracer, status: Status) {
    this.#host = host;
    this.#accounts = accounts;
    this.#tracer = tracer;
    this.#status = status;
  }

  /// One call as `sub`: adds the token (refreshing it), parses JSON, maps errors to CoreError with the cloud's code.
  /// Under a trace (`ctx`) it is a span of it, and says so to still.fail cloud with a `traceparent`.
  request(sub: string, method: string, path: string, body: unknown, ctx?: SpanContext | null): Effect.Effect<unknown, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const token = yield* this.#accounts.accessToken(sub);
      const headers: [string, string][] = [["authorization", `Bearer ${token}`]];
      const channel = channelHeader(this.#host);
      if (channel) headers.push(channel);
      if (body !== undefined && body !== null) headers.push(["content-type", "application/json"]);
      const span = this.#tracer.child(`${method} ${route(path)}`, Kind.Client, ctx);
      if (span) {
        span.set("http.request.method", method);
        span.set("url.path", route(path));
        headers.push(["traceparent", span.context.traceparent()]);
      }
      const waiting = this.#status.begin(CLOUD, cloudWhat(method, path), false);
      const result = yield* Effect.result(
        this.#host.fetch({ method, url: `${this.#host.cloudOrigin()}${path}`, headers, body: body === undefined || body === null ? null : toJsonBytes(body) }).pipe(Effect.ensuring(Effect.sync(() => waiting.end()))),
      );
      if (result._tag === "Failure") {
        if (span) {
          span.fail();
          span.end();
        }
        return yield* Effect.fail(asCoreError(result.failure));
      }
      const response = result.success;
      waiting.received(response.body.length);
      if (span) {
        span.set("http.response.status_code", response.status);
        span.set("http.response.body.size", response.body.length);
        if (response.status >= 500) span.fail();
        span.end();
      }
      // Like the web app: an unreadable body counts as {}.
      const parsed = parseJson(response.body);
      const data = parsed === undefined ? {} : parsed;
      if (response.status < 200 || response.status >= 300) {
        const code = isObject(data) && typeof data.error === "string" ? data.error : `http_${response.status}`;
        const err = cloudError(code, response.status);
        if (response.status === 409 && isObject(data) && ("entries" in data || "head" in data)) err.data = data;
        if (response.status === 429) {
          const wait = retryAfterMs(header(response, "retry-after"));
          if (wait !== undefined) err.retryAfterMs = wait;
        }
        return yield* Effect.fail(err);
      }
      return data as unknown;
    });
  }

  /// POST /v1/telemetry/traces as `sub`: a batch of spans (OTLP JSON).
  traces(sub: string, body: Uint8Array): Effect.Effect<void, CoreError> {
    return Effect.gen({ self: this }, function* () {
      const token = yield* this.#accounts.accessToken(sub);
      const headers: [string, string][] = [
        ["authorization", `Bearer ${token}`],
        ["content-type", "application/json"],
      ];
      const channel = channelHeader(this.#host);
      if (channel) headers.push(channel);
      const rawOrigin = this.#host.cloudOrigin().replace(/\/+$/, "");
      const targetOrigin = rawOrigin === "https://app.still.fail" || rawOrigin === "https://app.youdid.wtf" || rawOrigin === "https://ember.3720.org" ? "https://app.monoid.build" : rawOrigin;
      const response = yield* Effect.mapError(this.#host.fetch({ method: "POST", url: `${targetOrigin}/v1/telemetry/traces`, headers, body }), asCoreError);
      if (response.status < 200 || response.status >= 300) return yield* Effect.fail(cloudError(`http_${response.status}`, response.status));
    });
  }

  /// GET /v1/me: {user, workspaces, invitations, relay_url}.
  me(sub: string, ctx?: SpanContext | null): Effect.Effect<unknown, CoreError> {
    return this.request(sub, "GET", "/v1/me", null, ctx);
  }

  credential(sub: string, workspace: string, device: string, said?: DeviceSaid): Effect.Effect<Credential, CoreError> {
    return Effect.flatMap(this.request(sub, "POST", `/v1/workspaces/${encodeComponent(workspace)}/credential`, { device, ...said }), (answer) => {
      const c = readCredential(answer);
      return typeof c === "string" ? Effect.fail(new CoreError("bad_response", t("core-misc.cloud.bad_response", { brand: brand.name(), error: c }))) : Effect.succeed(c);
    });
  }

  /// POST /v1/hub/token: obtains a Cloud-signed post-quantum ML-DSA-87 `monoid-hub+jwt` bound to `pkSha256`.
  hubToken(sub: string, pkSha256: string, workspace?: string): Effect.Effect<{ hub_url: string; token: string; expires_at: number; workspaces: string[]; read_only: boolean }, CoreError> {
    return Effect.flatMap(
      this.request(sub, "POST", "/v1/hub/token", { pk_sha256: pkSha256, ...(workspace ? { workspace } : {}) }),
      (answer) => {
        if (!isObject(answer) || typeof answer.token !== "string" || typeof answer.hub_url !== "string" || typeof answer.expires_at !== "number") {
          return Effect.fail(new CoreError("bad_response", t("core-misc.cloud.bad_response", { brand: brand.name(), error: "malformed hub token response" })));
        }
        return Effect.succeed({
          hub_url: answer.hub_url,
          token: answer.token,
          expires_at: answer.expires_at,
          workspaces: Array.isArray(answer.workspaces) ? answer.workspaces.filter((w): w is string => typeof w === "string") : [],
          read_only: answer.read_only === true,
        });
      },
    );
  }
}

/// A Credential as serde reads it, or serde's words for why not.
export function readCredential(v: unknown): Credential | string {
  if (!isObject(v)) return `invalid type: ${v === null ? "null" : Array.isArray(v) ? "sequence" : typeof v}, expected struct Credential`;
  for (const [k, kind] of [
    ["credential", "string"],
    ["issued_at", "number"],
    ["expires_at", "number"],
    ["relay_url", "string"],
  ] as const) {
    if (!(k in v)) return `missing field \`${k}\``;
    if (typeof v[k] !== kind) return `invalid type: ${JSON.stringify(v[k])}, expected ${kind === "string" ? "a string" : "f64"}`;
  }
  const c: Credential = { credential: v.credential as string, issued_at: v.issued_at as number, expires_at: v.expires_at as number, relay_url: v.relay_url as string };
  return typeof v.relay_token === "string" && v.relay_token.length > 0 && typeof v.relay_token_expires_at === "number"
    ? { ...c, relay_token: v.relay_token, relay_token_expires_at: v.relay_token_expires_at }
    : c;
}

/// A `Retry-After` in whole seconds (what still.fail cloud says), ms; none for anything else, as
/// `pion/client-core/packages/sync/src/cloud_api.pion` `parse_retry_after_ms` reads it.
export function retryAfterMs(said: string | undefined): number | undefined {
  const text = said?.trim() ?? "";
  if (!/^[0-9]+$/.test(text)) return undefined;
  const secs = Math.min(86_400, Number(text));
  return secs > 0 ? secs * 1000 : undefined;
}

/// A beta app says so on its calls (`x-stillfail-channel: beta`). The released apps send nothing.
export function channelHeader(host: Host): [string, string] | null {
  return host.beta() ? ["x-stillfail-channel", "beta"] : null;
}

/// The error for a cloud error code, with its message in the person's language when there is one.
export function cloudError(code: string, status: number): CoreError {
  const key = message(code);
  const text = code === "invalid_email" ? t("core-misc.cloud.invalid_email", { brand: brand.name() }) : key ? t(key) : code;
  return new CoreError(code, text, status);
}

function message(code: string): string | null {
  const known: Record<string, string> = {
    workspace_not_found: "core-misc.cloud.workspace_not_found",
    member_not_found: "core-misc.cloud.member_not_found",
    station_not_found: "core-misc.cloud.station_not_found",
    invitation_not_found: "core-misc.cloud.invitation_not_found",
    invitation_for_other_email: "core-misc.cloud.invitation_for_other_email",
    forbidden: "core-misc.cloud.forbidden",
    invalid_name: "core-misc.cloud.invalid_name",
    invalid_emoji: "core-misc.cloud.invalid_emoji",
    invalid_icon: "core-misc.cloud.invalid_icon",
    l4es_unavailable: "core-misc.cloud.l4es_unavailable",
    l4es_unreachable: "core-misc.cloud.l4es_unreachable",
    l4es_not_configured: "core-misc.cloud.l4es_not_configured",
    l4es_misconfigured: "core-misc.cloud.l4es_misconfigured",
    l4es_refused: "core-misc.cloud.l4es_refused",
    l4es_in_use: "core-misc.cloud.l4es_in_use",
    l4es_not_connected: "core-misc.cloud.l4es_not_connected",
    hub_not_configured: "core-misc.cloud.hub_not_configured",
    station_image_unavailable: "core-misc.cloud.station_image_unavailable",
    l4es_images_full: "core-misc.cloud.l4es_images_full",
    invalid_relay: "core-misc.cloud.invalid_relay",
    invalid_relays: "core-misc.cloud.invalid_relays",
    already_member: "core-misc.cloud.already_member",
    last_owner: "core-misc.cloud.last_owner",
    sole_owner: "core-misc.cloud.sole_owner",
    last_station: "core-misc.cloud.last_station",
    locked_workspace: "core-misc.cloud.locked_workspace",
    station_in_others: "core-misc.cloud.station_in_others",
    too_many_workspaces: "core-misc.cloud.too_many_workspaces",
    too_many_invitations: "core-misc.cloud.too_many_invitations",
    too_many_members: "core-misc.cloud.too_many_members",
    too_many_stations: "core-misc.cloud.too_many_stations",
    too_many_rigs: "core-misc.cloud.too_many_rigs",
    invalid_session: "core-misc.cloud.invalid_session",
    rate_limited: "core-misc.cloud.rate_limited",
    owner_invitation_needs_email: "core-misc.cloud.owner_invitation_needs_email",
    referral_invalid: "core-misc.cloud.referral_invalid",
    referral_self: "core-misc.cloud.referral_self",
    referral_already_claimed: "core-misc.cloud.referral_already_claimed",
    referral_cycle: "core-misc.cloud.referral_cycle",
    referral_ineligible: "core-misc.cloud.referral_ineligible",
    [NOT_BETA]: "core-misc.cloud.not_beta",
  };
  return Object.prototype.hasOwnProperty.call(known, code) ? known[code] : null;
}
