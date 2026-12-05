import { bearerToken, readJson, reply } from "./auth";
import type { Env } from "./env";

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

export const hubReportUrl = (origin: string) => `${origin.replace(/\/+$/, "")}/v1/hub/load`;

export async function hubReportTokenHash(token: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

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
  const token = bearerToken(request);
  const directory = env.DIRECTORY.getByName("primary");
  if (!token || !await directory.verifyHubReportToken(await hubReportTokenHash(token))) return reply({ error: "forbidden" }, 403);
  if (Number(request.headers.get("content-length")) > MAX_REPORT_BYTES) return reply({ error: "body_too_large" }, 413);
  let input: Record<string, unknown>;
  try {
    input = await readJson(request, MAX_REPORT_BYTES);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "body_too_large";
    return reply({ error: tooLarge ? "body_too_large" : "invalid_request" }, tooLarge ? 413 : 400);
  }
  const load = parseHubLoad(input);
  if (load === null) return reply({ error: "invalid_request" }, 400);
  await env.RELAY_LOAD.getByName("primary").recordHubLoad(load);
  return reply({ ok: true });
}
