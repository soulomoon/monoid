// Push notifications: devices register where they can be pushed to (a browser's Web Push
// subscription, the Android app's FCM token, the iOS app's APNs token) with the signed-in account and session; a station sends the notices of
// its chats, signed with its key, naming who they are for by email; still.fail cloud makes each one's text and pushes it
// to the devices of those people who are members of the station's workspace (the one the notices say, for a station in
// several), each device once. A device its push
// service says is gone is dropped (with every account); any other failure is logged and forgotten (the person hears of
// it the next time a client runs).
import { clock, readJson, readText, reply } from "./auth";
import type { PushDevice, PushRegistration } from "./directory";
import type { Env } from "./env";
import { apnsKeys, apnsPushAny } from "./apns";
import { fcmPushAny, serviceAccounts } from "./fcm";
import { langOf, requestLang, type Lang } from "./i18n.ts";
import { line, noticeBodyFor, shown, showsOf, type Shows } from "./noticeText";
import { cloudLogToTelemetry, stationSender } from "./tracing";
import { errorText, validAuthSecret, validPoint, webPush, type Outcome, type PushFailure, type Vapid } from "./webpush";

const MAX_BYTES = 256 * 1024;
/** Notices one request may carry, people one notice may name, and pushes one request may make in all. */
const MAX_NOTICES = 50;
const MAX_TO = 20;
const MAX_PUSHES = 200;

function vapid(env: Env): Vapid | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return null;
  return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT || env.PUBLIC_ORIGIN };
}

/** GET /v1/push/key: the VAPID public key a browser subscribes with; 404 without one. */
export function pushKey(env: Env): Response {
  const keys = vapid(env);
  return keys ? reply({ vapid: keys.publicKey }) : reply({ error: "push_not_configured" }, 404);
}

/** A push subscription's endpoint: an https URL of its push service. */
function validEndpoint(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}
const validToken = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9_:.-]{1,4096}$/.test(value);
/** An APNs device token: hex (32 bytes today; Apple says it may grow). */
const validApnsToken = (value: unknown): value is string => typeof value === "string" && /^[0-9a-fA-F]{64,200}$/.test(value);
/** Browsers give base64url keys, some with padding. */
const unpadded = (value: unknown) => (typeof value === "string" ? value.replace(/=+$/, "") : value);

/** POST /v1/push and DELETE /v1/push, for a signed-in account's session. */
export async function registration(request: Request, env: Env, sub: string, sid: string): Promise<Response> {
  let input: Record<string, unknown>;
  try {
    input = await readJson(request);
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  const dir = env.DIRECTORY.getByName("primary");
  if (request.method === "DELETE") {
    if (validEndpoint(input.endpoint)) await dir.unregisterPush(sub, { endpoint: input.endpoint });
    else if (validApnsToken(input.token)) await dir.unregisterPush(sub, { token: input.token.toLowerCase() });
    else if (validToken(input.token)) await dir.unregisterPush(sub, { token: input.token });
    else return reply({ error: "invalid_request" }, 400);
    return new Response(null, { status: 204 });
  }
  let device: PushDevice;
  if (input.kind === "web") {
    const keys = (input.keys ?? {}) as Record<string, unknown>;
    const p256dh = unpadded(keys.p256dh), auth = unpadded(keys.auth);
    if (!validEndpoint(input.endpoint) || !validPoint(p256dh) || !validAuthSecret(auth)) return reply({ error: "invalid_request" }, 400);
    if (!vapid(env)) return reply({ error: "push_not_configured" }, 503);
    device = { kind: "web", endpoint: input.endpoint, p256dh, auth };
  } else if (input.kind === "fcm") {
    if (!validToken(input.token)) return reply({ error: "invalid_request" }, 400);
    device = { kind: "fcm", token: input.token };
  } else if (input.kind === "apns") {
    if (!validApnsToken(input.token) || (input.sandbox !== undefined && typeof input.sandbox !== "boolean")) return reply({ error: "invalid_request" }, 400);
    device = { kind: "apns", token: input.token.toLowerCase(), sandbox: input.sandbox === true };
  } else {
    return reply({ error: "invalid_request" }, 400);
  }
  // The language its notifications are said in: the one the client says, else its request's.
  const lang = typeof input.lang === "string" && input.lang ? langOf(input.lang) : requestLang(request);
  // What it shows of notices (its kinds, whether what was said), as its settings say: none said, all in full.
  await dir.registerPush(sub, sid, device, lang, showsOf(input));
  return new Response(null, { status: 204 });
}

interface Notice {
  to: string[];
  audience?: "managers";
  kind: string;
  session: string;
  title: string;
  by?: string;
  text: string;
  at: number;
  /** The message it is about (its number in the chat), which a notification opens the chat at; older stations give none. */
  seq?: number;
}

/** A notice as a station sends it, or null for one that is not (it is skipped). Kinds it does not know read as `done`. */
function notice(value: unknown): Notice | null {
  if (!value || typeof value !== "object") return null;
  const n = value as Record<string, unknown>;
  const to = Array.isArray(n.to) ? n.to.filter((e): e is string => typeof e === "string" && e.includes("@") && e.length <= 320).slice(0, MAX_TO) : [];
  const audience = n.audience === "managers" ? "managers" : undefined;
  if ((!to.length && audience !== "managers") || typeof n.kind !== "string" || !/^[a-z_]{1,32}$/.test(n.kind)) return null;
  const allowEmptySession = audience === "managers" && n.kind === "billed";
  if (typeof n.session !== "string" || (!allowEmptySession && !n.session) || n.session.length > 512) return null;
  if (typeof n.text !== "string" || (n.title !== undefined && typeof n.title !== "string") || (n.by !== undefined && n.by !== null && typeof n.by !== "string")) return null;
  const at = typeof n.at === "number" && Number.isFinite(n.at) ? Math.floor(n.at) : clock.now();
  const seq = typeof n.seq === "number" && Number.isSafeInteger(n.seq) && n.seq >= 0 ? n.seq : undefined;
  return { to, ...(audience ? { audience } : {}), kind: n.kind, session: n.session, title: (n.title as string | undefined) ?? "", by: (n.by as string | null | undefined) || undefined, text: n.text, at, seq };
}

/** POST /v1/stations/notify `{ notices, workspace? }`: a station's notices, pushed to the members they name → `{ sent }`. */
export async function stationNotify(request: Request, env: Env): Promise<Response> {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") return reply({ error: "invalid_request" }, 400);
  let body: string;
  try {
    body = await readText(request, MAX_BYTES);
  } catch {
    return reply({ error: "too_large" }, 413);
  }
  const station = await stationSender(request, env, body, "station-notify-v1");
  if (!station) return reply({ error: "invalid_signature" }, 401);
  let notices: Notice[];
  let workspace: string | null = null;
  try {
    const value = JSON.parse(body) as { notices?: unknown; workspace?: unknown };
    if (!Array.isArray(value.notices)) throw new Error("shape");
    notices = value.notices.slice(0, MAX_NOTICES).map(notice).filter((n): n is Notice => n !== null);
    // The workspace whose chats they are (a station in several says; its home if it says none).
    if (value.workspace !== undefined && value.workspace !== null) {
      if (typeof value.workspace !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(value.workspace)) throw new Error("shape");
      workspace = value.workspace;
    }
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  const dir = env.DIRECTORY.getByName("primary");
  const includeManagers = notices.some((n) => n.audience === "managers");
  const targets = await dir.pushTargets(station, notices.flatMap((n) => n.to), workspace, includeManagers);
  // Enrolled (stationSender says so), but not in the workspace it named.
  if (!targets) return workspace ? reply({ error: "not_in_workspace" }, 403) : reply({ error: "invalid_signature" }, 401);
  const sends: Send[] = [];
  for (const n of notices) {
    const base = `${targets.workspace}/${station}`;
    // In each device's language, saying what was said only where it shows that.
    const opensProfiles = n.kind === "billed" || (n.audience === "managers" && n.session.startsWith("profile:"));
    const payload = (lang: Lang, shows: Shows | null): Record<string, string> =>
      opensProfiles
        ? {
            type: "notice",
            kind: n.kind,
            title: line(n.title),
            body: noticeBodyFor(shows, n.kind, n.text, n.by, lang),
            tag: `${base}/${n.session || "billed"}`,
            url: `/w/${targets.workspace}/s/${station}/profiles`,
            workspace: targets.workspace,
            station,
            at: String(n.at),
          }
        : {
            type: "notice",
            kind: n.kind,
            title: line(n.title),
            body: noticeBodyFor(shows, n.kind, n.text, n.by, lang),
            tag: `${base}/${n.session}`,
            url: `/o/${base}/${encodeURIComponent(n.session)}${n.seq === undefined ? "" : `?message=${n.seq}`}`,
            workspace: targets.workspace,
            station,
            session: n.session,
            at: String(n.at),
            ...(n.seq === undefined ? {} : { seq: String(n.seq) }),
          };
    // A device signed in with several of the people named gets it once.
    const devices = new Map<string, PushRegistration>();
    const addDevice = (device: PushRegistration) => devices.set(device.kind === "web" ? `web ${device.endpoint}` : `${device.kind} ${device.token}`, device);
    if (n.audience === "managers") {
      for (const device of targets.managers ?? []) addDevice(device);
    } else {
      for (const email of n.to) for (const device of targets.devices[email.toLowerCase()] ?? []) addDevice(device);
    }
    for (const device of devices.values()) {
      // (a kind it does not show, or of a workspace it turned off, is not sent)
      if (!shown(device.shows, n.kind, targets.workspace)) continue;
      // (made only for those pushed: a burst past MAX_PUSHES makes no more of them, as before)
      sends.push({ device, said: () => payload(device.lang, device.shows) });
    }
  }
  return reply({ sent: await deliver(env, dir, sends) });
}

/** A device to push to and what it is told, made as it is pushed (in its language). */
type Send = { device: PushRegistration; said: () => Record<string, string> };

/**
 * Pushes each of `sends` (a device and what it is told, made in its language), MAX_PUSHES at most: the services'
 * failures logged once each, a device its service says is gone dropped, the credentials that took an app's token kept
 * to be tried first. How many were sent.
 */
async function deliver(env: Env, dir: ReturnType<Env["DIRECTORY"]["getByName"]>, sends: Send[]): Promise<number> {
  const keys = vapid(env);
  const fcm = serviceAccounts(env.FCM_SERVICE_ACCOUNT, env.FCM_SERVICE_ACCOUNT_MORE);
  const apns = apnsKeys(env.APNS_KEY, env.APNS_KEY_MORE);
  const pushes: Promise<{ device: PushRegistration; outcome: Outcome; app?: string }>[] = [];
  // (the push services' failures worth the operator's eye, by service and status or error: one line each, PushFailure)
  const failures = new Map<string, { provider: string; failure: PushFailure; count: number }>();
  const failedBy = (provider: string) => (failure: PushFailure) => {
    const key = `${provider} ${failure.status ?? ""} ${failure.error ?? ""}`;
    const was = failures.get(key);
    if (was) was.count++;
    else failures.set(key, { provider, failure, count: 1 });
  };
  for (const { device, said: make } of sends) {
    if (pushes.length >= MAX_PUSHES) break;
    const said = make();
    // (an app's push: by whichever of its product's credentials takes its token, the one that took it last first)
    const push: Promise<{ outcome: Outcome; app?: string }> | null =
      device.kind === "web" ? (keys ? webPush(keys, device, JSON.stringify(said), said.tag!, undefined, failedBy("webpush")).then((outcome) => ({ outcome })) : null)
      : device.kind === "apns" ? (apns.length ? apnsPushAny(apns, device.token, device.sandbox, device.app, said, failedBy("apns")) : null)
      : fcm.length ? fcmPushAny(fcm, device.token, device.app, said, failedBy("fcm")) : null;
    if (!push) continue;
    pushes.push(push.then(({ outcome, app }) => ({ device, outcome, app }), (error) => {
      console.warn(`push: ${error}`);
      failedBy(device.kind === "web" ? "webpush" : device.kind)({ error: errorText(error) });
      return { device, outcome: "failed" as const };
    }));
  }
  const results = await Promise.all(pushes);
  await Promise.all([...failures.values()].map(({ provider, failure, count }) =>
    cloudLogToTelemetry(env, "WARN", "push", "push delivery failed", { provider, status: failure.status, error: failure.error, count })));
  const gone = results.filter((r) => r.outcome === "gone").map((r) => r.device);
  if (gone.length) await dir.dropPush(gone);
  // What took each app's token, where it is not the one kept: tried first next time.
  const took = new Map<string, string>();
  for (const r of results) if (r.app && r.device.kind !== "web" && r.device.app !== r.app) took.set(r.device.token, r.app);
  if (took.size) await dir.pushApps([...took].map(([token, app]) => ({ token, app })));
  return results.filter((r) => r.outcome === "sent").length;
}

/**
 * A safe-mode newcomer's device waiting to be let in (`cloud.notice.approveAsk`, to the workspace's owners and admins),
 * or an owner or admin there to let it in now (`cloud.notice.approveReady`, to the newcomer): pushed to `devices`, each
 * in its language, opening 设置 › 安全 of the workspace (`/w/<workspace>/security`). The words name the person alone:
 * nothing of the lock, which only the devices decide. How many were sent.
 */
export async function lockRequestPush(env: Env, devices: PushRegistration[], workspace: string, title: string, words: "cloud.notice.approveAsk" | "cloud.notice.approveReady", name: string, tag: string): Promise<number> {
  const dir = env.DIRECTORY.getByName("primary");
  const seen = new Set<string>();
  const sends: Send[] = [];
  for (const device of devices) {
    const key = device.kind === "web" ? `web ${device.endpoint}` : `${device.kind} ${device.token}`;
    if (seen.has(key) || !shown(device.shows, "approve", workspace)) continue;
    seen.add(key);
    sends.push({ device, said: () => ({ type: "notice", kind: "approve", title: line(title), body: noticeBodyFor(device.shows, "approve", name, undefined, device.lang, words), tag: `${workspace}/${tag}`, url: `/w/${workspace}/security`, workspace, at: String(clock.now()) }) });
  }
  return deliver(env, dir, sends);
}
