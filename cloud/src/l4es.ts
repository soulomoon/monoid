import { readText, reply } from "./auth";
import type { Env } from "./env";
import { validKeyHex } from "./grants";
import { hubBearerToken, readRequestBytes, sha256B64Url } from "./hub-identity";

const DEFAULT_L4ES = "https://sandbox.l4es.dev";
const MAX_RESPONSE_BYTES = 16 * 1024;

function l4esOrigin(input: unknown, env: Env): string | null {
  const defaultUrl = env.L4ES_DEFAULT_URL ?? DEFAULT_L4ES;
  const raw = input === undefined || input === "" ? defaultUrl : input;
  if (typeof raw !== "string" || raw.length > 2048 || !/^https?:\/\//i.test(raw.trim())) return null;
  const url = URL.parse(raw.trim());
  if (!url || url.username || url.password || url.origin.length > 256) return null;
  const allowed = (env.L4ES_ALLOWED_ORIGINS?.split(",") ?? [defaultUrl]).map((entry) => URL.parse(entry.trim())?.origin);
  if (!allowed.includes(url.origin)) return null;
  const host = url.hostname.replace(/\.$/, "");
  const loopback = host === "127.0.0.1" || host === "localhost";
  if (loopback) return url.protocol === "http:" && env.L4ES_ALLOWED_ORIGINS !== undefined ? url.origin : null;
  // Workerd also enforces public-only DNS/IP egress by default on self-hosted Cloud.
  if (url.protocol !== "https:" || !host.includes(".") || /^[\d.]+$/.test(host) || host.endsWith(".localhost")) return null;
  return url.origin;
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

async function l4esJson(url: string, token: string, path: string, body?: object): Promise<{ status: number; data: Record<string, unknown> }> {
  // timer: bound the entire upstream call, including consumption of the response stream.
  const signal = AbortSignal.timeout(10_000);
  const headers = new Headers({ authorization: `Bearer ${token}` });
  if (body) headers.set("content-type", "application/json");
  const response = await fetch(url + path, {
    method: body ? "POST" : "GET", headers, body: body ? JSON.stringify(body) : undefined, redirect: "manual", signal,
  });
  if ((response.status >= 300 && response.status < 400) || (!body && response.status !== 200)) {
    void response.body?.cancel();
    if (body || response.status < 400) throw new Error("l4es_response");
    return { status: response.status, data: {} };
  }
  if (!response.headers.get("content-type")?.split(";")[0]?.trim().match(/^application\/json$/i)) {
    void response.body?.cancel();
    throw new Error("l4es_response");
  }
  const data: unknown = JSON.parse(await readText(response, MAX_RESPONSE_BYTES));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("l4es_response");
  return { status: response.status, data: data as Record<string, unknown> };
}

export async function verifyWorkspaceL4es(input: Record<string, unknown>, env: Env) {
  const url = l4esOrigin(input.url, env);
  if (!url) return reply({ error: "l4es_invalid_url", message: "Enter an allowed HTTPS L4ES service URL." }, 400);
  const wake_token = typeof input.wake_token === "string" ? input.wake_token.trim() : "";
  if (!/^[A-Za-z0-9._-]{1,4096}$/.test(wake_token)) {
    return reply({ error: "l4es_token_required", message: "Enter a new L4ES wake token for this service." }, 400);
  }
  try {
    const { status, data } = await l4esJson(url, wake_token, "/v1/wake/whoami");
    if (status === 401 || status === 403) {
      return reply({ error: "l4es_token_rejected", message: "L4ES rejected the wake token. Check its scope and service URL." }, 403);
    }
    const { workspace_id, workspace_name } = data;
    if (status !== 200 || !positiveId(workspace_id) || typeof workspace_name !== "string" || !workspace_name.trim() || workspace_name.length > 256 || workspace_name.includes(wake_token)) {
      throw new Error("l4es_response");
    }
    return { url, org_id: workspace_id, org_name: workspace_name, wake_token };
  } catch {
    return reply({ error: "l4es_unavailable", message: "Could not verify the token with L4ES. Check the service URL and try again." }, 502);
  }
}

const refuse = (status: number, code: string, error: string) => reply({ status: "failed", code, error }, status);
const unauthorized = () => refuse(401, "unauthorized", "Hub wake credential is invalid");
const upstreamError = () => reply({ status: "retry", code: "upstream_error", retry_after_ms: 10_000 }, 502);

export async function receiveHubWake(request: Request, env: Env): Promise<Response> {
  const token = hubBearerToken(request);
  if (!token) return unauthorized();
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readRequestBytes(request, 4096);
  } catch (error) {
    if (error instanceof Error && error.message === "body_too_large") {
      return refuse(413, "body_too_large", "wake request body is too large");
    }
    return refuse(400, "invalid_request", "wake request body is invalid");
  }
  const bsh = await sha256B64Url(rawBytes);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBytes));
  } catch {
    parsed = null;
  }
  const input = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  const workspace = typeof input?.workspace === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(input.workspace) ? input.workspace : "";
  const rawStation = input?.station;
  const station = validKeyHex(rawStation) ? rawStation : "";
  const found = await env.DIRECTORY.getByName("primary").hubWakeTarget(token, bsh, workspace, station);
  if (found.error === "identity_unavailable") {
    return reply({ status: "retry", code: "hub_identity_unavailable", retry_after_ms: 5_000 }, 503);
  }
  if (found.error === "unauthorized") return unauthorized();
  if (!input || !workspace || !station) return refuse(400, "invalid_request", "workspace and station are required");
  if (found.error === "station_not_member") return refuse(403, found.error, "station is not a full member of a Hub-enabled workspace");
  if (found.error === "l4es_not_bound") return refuse(404, found.error, "workspace has no L4ES binding");

  const target = input.target;
  if (target === undefined || target === null || (typeof target === "string" && target.trim() === "")) {
    return refuse(400, "no_wake_handle", "station has no wake handle");
  }
  const ids = typeof target === "string" ? /^([1-9][0-9]{0,15}):([1-9][0-9]{0,15})$/.exec(target) : null;
  if (!ids || !positiveId(Number(ids[2])) || !positiveId(Number(ids[1]))) {
    return refuse(400, "bad_wake_handle", "expected an L4ES org:sandbox ID");
  }
  if (Number(ids[1]) !== found.org_id) {
    return refuse(403, "l4es_org_mismatch", "sandbox org does not match workspace binding");
  }
  const url = l4esOrigin(found.url, env);
  if (!url) return upstreamError();
  try {
    const { status, data } = await l4esJson(url, found.wake_token, "/v1/wake", { sandbox_id: Number(ids[2]), wait_ms: 5000 });
    const state = data.status;
    const safeWord = (value: unknown): value is string =>
      typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value) && !value.includes(found.wake_token);
    if (status < 200 || status === 204 || status === 205 || status > 599 || !safeWord(state)) return upstreamError();
    return reply({
      status: state,
      ...(safeWord(data.code) ? { code: data.code } : {}),
      ...(typeof data.error === "string" && data.error.length <= 1024 && !data.error.includes(found.wake_token) ? { error: data.error } : {}),
      ...(positiveId(data.retry_after_ms) ? { retry_after_ms: data.retry_after_ms } : {}),
    }, status);
  } catch {
    return upstreamError();
  }
}
