import { reply } from "./auth";
import type { Env } from "./env";
import { hubBearerToken, readRequestBytes, sha256B64Url } from "./hub-identity";

export const HUB_COUNTERS = [
  "bytes_in", "bytes_out", "messages_routed", "inbox_delivered", "fanout_frames", "client_life_fanned",
  "streams_opened", "streams_mdata_fanned", "streams_rst", "outbox_overflows", "wake_dispatched", "wake_failed",
] as const;

export const HUB_METRICS = [
  "connections", "active_stations", "active_clients", "active_wakers", "active_workspaces", "active_streams",
  ...HUB_COUNTERS,
] as const;

export type HubLoad = { hub_id: string; time: number; nats_connected: boolean } & Record<(typeof HUB_METRICS)[number], number>;

const MAX_REPORT_BYTES = 64 * 1024;

function parseHubLoad(input: Record<string, unknown>): HubLoad | null {
  const { hub_id, time, nats_connected } = input;
  if (typeof hub_id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(hub_id)) return null;
  if (typeof time !== "number" || !Number.isSafeInteger(time) || typeof nats_connected !== "boolean") return null;
  const metrics = {} as Record<(typeof HUB_METRICS)[number], number>;
  for (const key of HUB_METRICS) {
    const value = input[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
    metrics[key] = value;
  }
  return { hub_id, time, nats_connected, ...metrics };
}

export async function receiveHubLoad(request: Request, env: Env): Promise<Response> {
  const token = hubBearerToken(request);
  if (!token) return reply({ error: "forbidden" }, 403);
  let rawBytes: Uint8Array;
  try {
    rawBytes = await readRequestBytes(request, MAX_REPORT_BYTES);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "body_too_large";
    return reply({ error: tooLarge ? "body_too_large" : "invalid_request" }, tooLarge ? 413 : 400);
  }
  const bsh = await sha256B64Url(rawBytes);
  const directory = env.DIRECTORY.getByName("primary");
  const authResult = await directory.verifyHubLoad(token, bsh);
  if (authResult === "unavailable") return reply({ error: "hub_identity_unavailable" }, 503);
  if (authResult !== "ok") return reply({ error: "forbidden" }, 403);
  let input: unknown;
  try {
    input = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(rawBytes));
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) return reply({ error: "invalid_request" }, 400);
  const load = parseHubLoad(input as Record<string, unknown>);
  if (load === null) return reply({ error: "invalid_request" }, 400);
  await env.RELAY_LOAD.getByName("primary").recordHubLoad(load);
  return reply({ ok: true });
}
