// Google Colab service profile adapter: pure Node HTTP implementation of Google OAuth2 PKCE + Colab
// `/tun/m/ccu-info` (zero Python/venv dependency, works on macOS/Linux/Windows and is fully unit-testable).
// Credentials are stored in `homes/<id>/colab-auth.json` (0600) in a format compatible with
// `google.oauth2.credentials.Credentials.to_json()` so PR 3 can reuse it directly.
import { createHash, randomBytes } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { join } from "node:path";
import { profileFetch } from "../ops/agent-env.ts";
import { wall } from "../ops/fibers.ts";
import { writePrivateSoon } from "../ops/files.ts";
import { type Lang, tr } from "../ops/i18n.ts";
import { postForm } from "./console.ts";
import type { ProfileCheck, ProfileQuota, QuotaMachine } from "./profiles.ts";
import { defaultServiceShareRefusal, type ServiceProfileAdapter } from "./services.ts";

export const COLAB_SERVICE_ID = "colab";
export const COLAB_AUTH_FILE = "colab-auth.json";
export const COLAB_CLIENT_ID = "764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com";
export const COLAB_CLIENT_SECRET = "d-FL95Q19q7MQmFpd7hHD0Ty";
export const COLAB_REDIRECT_URI = "https://sdk.cloud.google.com/applicationdefaultauthcode.html";
export const COLAB_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/colaboratory",
  "https://www.googleapis.com/auth/drive.file",
] as const;
export const COLAB_REQUIRED_SCOPE = "https://www.googleapis.com/auth/colaboratory";
export const COLAB_XSSI_PREFIX = ")]}'\n";

const REFRESH_MARGIN_MS = 60_000;
const FETCH_TIMEOUT_MS = 20_000;
/// The machines a quota lists at most, and the bytes read of Colab's list and of the pool's records for them.
export const COLAB_MACHINES_MOST = 32;
const ASSIGNMENTS_MOST_BYTES = 256 * 1024;
const POOL_STATE_MOST_BYTES = 1024 * 1024;
const VM_RECORD_MOST_BYTES = 64 * 1024;

export type ColabUrls = {
  authUri: string;
  tokenUri: string;
  userinfoUri: string;
  colabDomain: string;
};

export const COLAB_URLS: ColabUrls = {
  authUri: "https://accounts.google.com/o/oauth2/auth",
  tokenUri: "https://oauth2.googleapis.com/token",
  userinfoUri: "https://www.googleapis.com/oauth2/v2/userinfo",
  colabDomain: "https://colab.research.google.com",
};

/// Compatible with `google.oauth2.credentials.Credentials.to_json()`, plus `email` for `identity()`.
export type ColabAuth = {
  token: string;
  refresh_token: string;
  token_uri: string;
  client_id: string;
  client_secret: string;
  scopes: string[];
  expiry: string | null;
  email: string | null;
};

export type CcuInfo = {
  currentBalance: number;
  consumptionRateHourly: number;
  assignmentsCount: number;
};

export type TokenResult =
  | { ok: true; token: string; auth: ColabAuth }
  | { ok: false; signedOut: true; detail: string }
  | { ok: false; signedOut: false; detail: string };

export async function readColabAuth(home: string): Promise<ColabAuth | null> {
  try {
    const raw = JSON.parse(await readFile(join(home, COLAB_AUTH_FILE), "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const token = typeof raw.token === "string" ? raw.token : "";
    const refresh_token = typeof raw.refresh_token === "string" ? raw.refresh_token : "";
    if (token === "" && refresh_token === "") return null;
    const scopes = Array.isArray(raw.scopes) ? raw.scopes.filter((s: unknown): s is string => typeof s === "string" && s !== "") : [];
    const expiry = typeof raw.expiry === "string" && raw.expiry !== "" ? raw.expiry : null;
    const email = typeof raw.email === "string" && raw.email.trim() !== "" ? raw.email.trim() : null;
    return {
      token,
      refresh_token,
      token_uri: typeof raw.token_uri === "string" && raw.token_uri !== "" ? raw.token_uri : COLAB_URLS.tokenUri,
      client_id: typeof raw.client_id === "string" && raw.client_id !== "" ? raw.client_id : COLAB_CLIENT_ID,
      client_secret: typeof raw.client_secret === "string" && raw.client_secret !== "" ? raw.client_secret : COLAB_CLIENT_SECRET,
      scopes,
      expiry,
      email,
    };
  } catch {
    return null;
  }
}

export function writeColabAuth(home: string, auth: ColabAuth): Promise<void> {
  return writePrivateSoon(join(home, COLAB_AUTH_FILE), `${JSON.stringify(auth, null, 2)}\n`);
}

export async function colabEmail(home: string): Promise<string | null> {
  return (await readColabAuth(home))?.email ?? null;
}

export function generateColabPkce(): { state: string; codeVerifier: string; codeChallenge: string } {
  const state = randomBytes(24).toString("base64url");
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { state, codeVerifier, codeChallenge };
}

export function colabAuthorizeUrl(urls: ColabUrls, state: string, codeChallenge: string, email?: string | null): string {
  const url = new URL(urls.authUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", COLAB_REDIRECT_URI);
  url.searchParams.set("client_id", COLAB_CLIENT_ID);
  url.searchParams.set("scope", COLAB_SCOPES.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent");
  url.searchParams.set("token_usage", "remote");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (typeof email === "string" && email.trim() !== "") url.searchParams.set("login_hint", email.trim());
  return url.toString();
}

/// Extracts the authorization code from either a pasted raw code or the full Google callback URL.
export function colabCodeOf(rawInput: string, expectedState: string, lang: Lang): string {
  const trimmed = rawInput.trim();
  if (trimmed === "") throw new Error(tr(lang, "station.login.emptyCode"));
  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(tr(lang, "station.colab.invalidCode"));
    }
    const err = parsed.searchParams.get("error")?.trim();
    if (err) throw new Error(tr(lang, "station.colab.oauthError", { error: err }));
    const code = parsed.searchParams.get("code")?.trim() ?? "";
    const state = parsed.searchParams.get("state")?.trim() ?? "";
    if (code === "") throw new Error(tr(lang, "station.colab.invalidCode"));
    if (state !== "" && expectedState !== "" && state !== expectedState) {
      throw new Error(tr(lang, "station.colab.wrongState"));
    }
    return code;
  }
  return trimmed;
}

/// Captures the authorization code automatically when the station browser lands on Google's callback URL.
export function colabCallbackCode(tabUrl: string | null, expectedState: string): string | null {
  if (tabUrl === null) return null;
  let parsed: URL;
  try {
    parsed = new URL(tabUrl);
  } catch {
    return null;
  }
  const target = new URL(COLAB_REDIRECT_URI);
  if (parsed.origin !== target.origin || parsed.pathname.replace(/\/+$/, "") !== target.pathname.replace(/\/+$/, "")) {
    return null;
  }
  const code = parsed.searchParams.get("code")?.trim() ?? "";
  if (code === "") return null;
  const state = parsed.searchParams.get("state")?.trim() ?? "";
  if (expectedState !== "" && state !== expectedState) return null;
  return code;
}

function oauthErrorText(status: number, body: unknown): string {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const rec = body as Record<string, unknown>;
    const desc = typeof rec.error_description === "string" && rec.error_description.trim() !== "" ? rec.error_description.trim() : null;
    const err = typeof rec.error === "string" && rec.error.trim() !== "" ? rec.error.trim() : null;
    if (desc && err) return `${err}: ${desc}`;
    if (desc) return desc;
    if (err) return err;
  }
  return `HTTP ${status}`;
}

function parseScopes(raw: unknown): string[] {
  if (typeof raw === "string") return raw.split(/\s+/).filter(Boolean);
  if (Array.isArray(raw)) return raw.filter((s): s is string => typeof s === "string" && s !== "");
  return [];
}

function expiryIso(expiresInSec: unknown, nowMs: number): string | null {
  if (typeof expiresInSec !== "number" || !Number.isFinite(expiresInSec) || expiresInSec <= 0) return null;
  return new Date(nowMs + expiresInSec * 1000).toISOString();
}

export async function exchangeColabCode(urls: ColabUrls, code: string, codeVerifier: string, lang: Lang, nowMs: number = wall.now()): Promise<ColabAuth> {
  const { status, body } = await postForm(
    urls.tokenUri,
    {
      code,
      client_id: COLAB_CLIENT_ID,
      client_secret: COLAB_CLIENT_SECRET,
      redirect_uri: COLAB_REDIRECT_URI,
      grant_type: "authorization_code",
      code_verifier: codeVerifier,
    },
    {},
  );
  if (status < 200 || status >= 300 || !body || typeof body !== "object") {
    throw new Error(tr(lang, "station.colab.oauthError", { error: oauthErrorText(status, body) }));
  }
  const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token.trim() : "";
  const scopes = parseScopes(body.scope);
  if (accessToken === "" || refreshToken === "") {
    throw new Error(tr(lang, "station.colab.missingTokens"));
  }
  if (!scopes.includes(COLAB_REQUIRED_SCOPE)) {
    throw new Error(tr(lang, "station.colab.missingScope"));
  }
  let email: string | null = null;
  try {
    const infoRes = await profileFetch(urls.userinfoUri, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (infoRes.ok) {
      const info = (await infoRes.json()) as Record<string, unknown>;
      if (typeof info?.email === "string" && info.email.trim() !== "") email = info.email.trim();
    }
  } catch {
    // Email is optional metadata; keep sign-in working if userinfo is briefly unreachable.
  }
  return {
    token: accessToken,
    refresh_token: refreshToken,
    token_uri: urls.tokenUri,
    client_id: COLAB_CLIENT_ID,
    client_secret: COLAB_CLIENT_SECRET,
    scopes,
    expiry: expiryIso(body.expires_in, nowMs),
    email,
  };
}

function tokenExpired(expiry: string | null, nowMs: number): boolean {
  if (expiry === null) return false;
  const ms = Date.parse(expiry);
  if (Number.isNaN(ms)) return true;
  return ms - nowMs <= REFRESH_MARGIN_MS;
}

export async function ensureColabToken(home: string, urls: ColabUrls = COLAB_URLS, nowMs: number = wall.now(), forceRefresh = false): Promise<TokenResult> {
  const auth = await readColabAuth(home);
  if (!auth) return { ok: false, signedOut: true, detail: "no credentials" };
  if (!forceRefresh && auth.token !== "" && !tokenExpired(auth.expiry, nowMs)) {
    return { ok: true, token: auth.token, auth };
  }
  if (auth.refresh_token === "") {
    return { ok: false, signedOut: true, detail: "missing refresh token" };
  }
  let status: number;
  let body: any;
  try {
    ({ status, body } = await postForm(
      urls.tokenUri,
      {
        client_id: auth.client_id || COLAB_CLIENT_ID,
        client_secret: auth.client_secret || COLAB_CLIENT_SECRET,
        refresh_token: auth.refresh_token,
        grant_type: "refresh_token",
      },
      {},
    ));
  } catch (e) {
    return { ok: false, signedOut: false, detail: (e as Error).message };
  }
  const errCode = typeof body?.error === "string" ? body.error : "";
  if (status === 401 || errCode === "invalid_grant") {
    return { ok: false, signedOut: true, detail: oauthErrorText(status, body) };
  }
  if (status < 200 || status >= 300 || typeof body?.access_token !== "string" || body.access_token.trim() === "") {
    return { ok: false, signedOut: false, detail: oauthErrorText(status, body) };
  }
  const granted = parseScopes(body.scope);
  const next: ColabAuth = {
    ...auth,
    token: body.access_token.trim(),
    refresh_token: typeof body.refresh_token === "string" && body.refresh_token.trim() !== "" ? body.refresh_token.trim() : auth.refresh_token,
    scopes: granted.length > 0 ? granted : auth.scopes,
    expiry: expiryIso(body.expires_in, nowMs) ?? auth.expiry,
  };
  await writeColabAuth(home, next);
  return { ok: true, token: next.token, auth: next };
}

function stripXssi(raw: string): string {
  if (raw.startsWith(COLAB_XSSI_PREFIX)) return raw.slice(COLAB_XSSI_PREFIX.length);
  if (raw.startsWith(")]}'\r\n")) return raw.slice(6);
  if (raw.startsWith(")]}'")) return raw.slice(4).trimStart();
  return raw;
}

export type CcuResult =
  | { ok: true; info: CcuInfo }
  | { ok: false; status: number | null; signedOut: boolean; detail: string };

export async function fetchCcuInfo(urls: ColabUrls, accessToken: string): Promise<CcuResult> {
  const base = urls.colabDomain.replace(/\/+$/, "");
  let response: Response;
  try {
    response = await profileFetch(`${base}/tun/m/ccu-info?authuser=0`, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "x-colab-client-agent": "colab-cli",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (e) {
    return { ok: false, status: null, signedOut: false, detail: (e as Error).message };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, status: response.status, signedOut: true, detail: `HTTP ${response.status}` };
  }
  if (!response.ok) {
    return { ok: false, status: response.status, signedOut: false, detail: `HTTP ${response.status}` };
  }
  const text = await response.text();
  let parsed: any;
  try {
    parsed = JSON.parse(stripXssi(text));
  } catch (e) {
    return { ok: false, status: response.status, signedOut: false, detail: (e as Error).message };
  }
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const assignments =
    typeof parsed?.assignmentsCount === "number" && Number.isFinite(parsed.assignmentsCount)
      ? Math.max(0, Math.trunc(parsed.assignmentsCount))
      : Array.isArray(parsed?.assignments)
        ? parsed.assignments.length
        : 0;
  return {
    ok: true,
    info: {
      currentBalance: num(parsed?.currentBalance),
      consumptionRateHourly: num(parsed?.consumptionRateHourly),
      assignmentsCount: assignments,
    },
  };
}

/// One VM Colab lists for the account (`GET /tun/m/assignments`, the CLI's `list_assignments`). Its
/// `runtimeProxyInfo` (a live proxy token) is never taken.
export type ColabAssignment = { endpoint: string; accelerator: string; machineShape: number };

/// At most `most` bytes of a response's body, or null past them.
async function boundedText(response: Response, most: number): Promise<string | null> {
  if (response.body === null) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > most) {
      await response.body.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/// The account's VMs as Colab lists them; null when the list could not be read (it then says nothing of them).
export async function fetchColabAssignments(urls: ColabUrls, accessToken: string): Promise<ColabAssignment[] | null> {
  const base = urls.colabDomain.replace(/\/+$/, "");
  try {
    const response = await profileFetch(`${base}/tun/m/assignments?authuser=0`, {
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        "x-colab-client-agent": "colab-cli",
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const text = await boundedText(response, ASSIGNMENTS_MOST_BYTES);
    if (text === null) return null;
    const parsed = JSON.parse(stripXssi(text));
    if (!Array.isArray(parsed?.assignments)) return null;
    const out: ColabAssignment[] = [];
    for (const a of parsed.assignments) {
      if (out.length >= COLAB_MACHINES_MOST) break;
      if (typeof a?.endpoint !== "string" || a.endpoint === "") continue;
      out.push({
        endpoint: a.endpoint,
        accelerator: typeof a.accelerator === "string" ? a.accelerator : "NONE",
        machineShape: typeof a.machineShape === "number" ? a.machineShape : 0,
      });
    }
    return out;
  } catch {
    return null;
  }
}

/// A regular file's text, or null when it is not there, not one, or past `most` bytes.
async function readSmallFile(path: string, most: number): Promise<string | null> {
  let fh;
  try {
    fh = await open(path, "r");
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > most) return null;
    const buf = Buffer.alloc(most + 1);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return got > most ? null : buf.subarray(0, got).toString("utf8");
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

/// Names colab-sandbox.mjs gives its VMs (`<gpu>-<hex>`): nothing else is read as a file name under the pool.
const POOL_VM_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/// Where the station keeps its Colab pool (colab-sandbox.mjs: its CLI venv, synced CLI homes and VM records;
/// bounded-ephemeral, no authoritative credentials), for the sandboxes (agents/sandbox.ts) and the quota alike.
export const colabPool = (data: string) => join(data, "colab");

/// The VMs of this station's Colab pool (`pool`: colab-sandbox.mjs's state.json and the CLI's `vms/<vm>.json`, whose
/// `endpoint` is the name Colab lists) on `account` that `take` takes of their state.json record, by endpoint: at most
/// COLAB_MACHINES_MOST of the account's looked at, a record left out without an endpoint of its own.
async function colabPoolRead<T>(pool: string, account: string, take: (v: Record<string, unknown>) => T | undefined): Promise<Map<string, T>> {
  const out = new Map<string, T>();
  const raw = await readSmallFile(join(pool, "state.json"), POOL_STATE_MOST_BYTES);
  if (raw === null) return out;
  let vms: Record<string, any>;
  try {
    const st = JSON.parse(raw);
    vms = st && typeof st.vms === "object" && !Array.isArray(st.vms) && st.vms !== null ? st.vms : {};
  } catch {
    return out;
  }
  let read = 0;
  for (const [vm, v] of Object.entries(vms)) {
    if (read >= COLAB_MACHINES_MOST) break;
    if (!POOL_VM_RE.test(vm) || v?.account !== account) continue;
    read++;
    const taken = take(v);
    if (taken === undefined) continue;
    const record = await readSmallFile(join(pool, "vms", `${vm}.json`), VM_RECORD_MOST_BYTES);
    if (record === null) continue;
    let endpoint: unknown;
    try {
      endpoint = JSON.parse(record)?.[vm]?.endpoint;
    } catch {
      continue;
    }
    if (typeof endpoint !== "string" || endpoint === "") continue;
    out.set(endpoint, taken);
  }
  return out;
}

/// The VMs this station's Colab pool started on `account`, by endpoint: when it started each (one with no time of its
/// own is left out). Not the chat it is held for: a quota is one answer for every viewer of the profile, in each
/// workspace it serves, and that chat may be another station's or another workspace's (`colabPoolHeld` says it, to
/// each viewer apart: `colabQuotaSeen`).
export function colabPoolVms(pool: string, account: string): Promise<Map<string, number>> {
  return colabPoolRead(pool, account, (v) => {
    const started = v.started;
    return typeof started === "number" && Number.isFinite(started) && started > 0 ? started : undefined;
  });
}

/// A pool VM's task as the pool says it: the chat whose task holds it now (colab-sandbox.mjs `acquire`: this station's
/// session key, or `<station>:<key>` for another station's) and the workspace that chat is of (`ws`, "": the home
/// one).
export type ColabHeld = { chat: string; ws: string };

/// The longest chat key a pool record is taken with.
const HELD_CHAT_MOST = 512;

/// The VMs of this station's Colab pool on `account` a chat's task holds now, by endpoint: a holder process still
/// running (`alive`), and the chat and its workspace written with it. One taken by a pool from before workspaces were
/// written with it (no `ws`) says no chat, so no chat is ever told to a workspace that cannot be told apart.
export function colabPoolHeld(pool: string, account: string, alive: (pid: number) => boolean): Promise<Map<string, ColabHeld>> {
  return colabPoolRead(pool, account, (v) => {
    const { holder, chat, ws } = v;
    if (typeof holder !== "number" || !Number.isSafeInteger(holder) || holder <= 0) return undefined;
    if (typeof chat !== "string" || chat === "" || chat.length > HELD_CHAT_MOST || typeof ws !== "string" || ws.length > HELD_CHAT_MOST) return undefined;
    return alive(holder) ? { chat, ws } : undefined;
  });
}

/// Another station's chat as the pool names it: `<station>:<key>`, a station by its mesh id.
const OTHER_STATIONS_CHAT_RE = /^([0-9a-f]{64}):(.+)$/;

/// A quota as a viewer is told it: each of its machines the pool holds for a chat (`held`, by endpoint) says that
/// chat (`pool.chat`: its session key, and the station it is on where that is not this one) only where the viewer
/// sees the chat's workspace (`sees`, given its `ws`; "": the home one, null). Every other viewer, and one of another
/// workspace above all, is told nothing of it: not its key, its station or that a chat holds it. The quota itself is
/// never written: a new one where a chat is told.
export function colabQuotaSeen<Q extends { machines?: QuotaMachine[] }>(quota: Q, held: ReadonlyMap<string, ColabHeld> | undefined, sees: (ws: string | null) => boolean): Q {
  if (held === undefined || held.size === 0 || !Array.isArray(quota.machines)) return quota;
  let machines: QuotaMachine[] | null = null;
  quota.machines.forEach((m, i) => {
    const h = m.pool === undefined ? undefined : held.get(m.id);
    if (m.pool === undefined || h === undefined || !sees(h.ws === "" ? null : h.ws)) return;
    const other = OTHER_STATIONS_CHAT_RE.exec(h.chat);
    const chat = other !== null ? { station: other[1]!, session: other[2]! } : { session: h.chat };
    (machines ??= [...quota.machines!])[i] = { ...m, pool: { ...m.pool, chat } };
  });
  return machines === null ? quota : { ...quota, machines };
}

/// An active or warm-kept pool VM on this station's Colab pool (`colab-sandbox.mjs` state.json + `vms/<vm>.json`),
/// keyed by Colab endpoint id. Includes VMs with a live holder process as well as warm keep-alive VMs (`state: "ready"`,
/// `holder: null`); excludes `starting`, `stopping`, dead non-null holders, and records missing `chat` or `ws`.
export type ColabPoolEntry = { id: string; gpu: string | null; startedAt: number; chat: string; ws: string };

/// Active and warm-kept pool VMs on `account`, by endpoint.
export async function colabPoolActive(pool: string, account: string, alive: (pid: number) => boolean): Promise<Map<string, ColabPoolEntry>> {
  const entries = await colabPoolRead(pool, account, (v) => {
    const state = v.state;
    if (state === "starting" || state === "stopping") return undefined;
    const { holder, chat, ws, started } = v;
    if (typeof started !== "number" || !Number.isFinite(started) || started <= 0) return undefined;
    if (typeof chat !== "string" || chat === "" || chat.length > HELD_CHAT_MOST || typeof ws !== "string" || ws.length > HELD_CHAT_MOST) return undefined;
    const liveHolder = typeof holder === "number" && Number.isSafeInteger(holder) && holder > 0 && alive(holder);
    const warmReady = holder === null && state === "ready";
    if (!liveHolder && !warmReady) return undefined;
    const gpu = typeof v.gpu === "string" && v.gpu !== "" && v.gpu !== "NONE" ? v.gpu : null;
    return { gpu, startedAt: started, chat, ws };
  });
  const out = new Map<string, ColabPoolEntry>();
  for (const [id, entry] of entries) out.set(id, { id, ...entry });
  return out;
}

function colabChatRef(rawChat: string): { station?: string; session: string } {
  const other = OTHER_STATIONS_CHAT_RE.exec(rawChat);
  return other !== null ? { station: other[1]!, session: other[2]! } : { session: rawChat };
}

/// A Colab quota as a viewer is told it, merged with this station's active/warm pool entries:
/// - Matching listed machines receive `pool.chat` (and `pool.startedAt` when absent) only where `sees(ws)` is true.
/// - Active/warm pool VMs not yet listed in `quota.machines` are synthesized on `quota.state === "ok"` (up to
///   `COLAB_MACHINES_MOST`) only where `sees(ws)` is true.
/// - Never mutates `quota`; returns `quota` unchanged when nothing is visible to the viewer.
export function colabQuotaWithPool<Q extends { state?: string; machines?: QuotaMachine[] }>(
  quota: Q,
  active: ReadonlyMap<string, ColabPoolEntry> | undefined,
  sees: (ws: string | null) => boolean,
): Q {
  if (active === undefined || active.size === 0) return quota;
  const existing = Array.isArray(quota.machines) ? quota.machines : [];
  let machines: QuotaMachine[] | null = null;
  const seenIds = new Set<string>();
  existing.forEach((m, i) => {
    seenIds.add(m.id);
    const entry = active.get(m.id);
    if (entry === undefined || !sees(entry.ws === "" ? null : entry.ws)) return;
    const chat = colabChatRef(entry.chat);
    const pool = {
      ...(m.pool ?? {}),
      startedAt: m.pool?.startedAt ?? entry.startedAt,
      chat,
    };
    (machines ??= [...existing])[i] = { ...m, pool };
  });
  if (quota.state === "ok") {
    for (const [id, entry] of active) {
      if (seenIds.has(id)) continue;
      if (!sees(entry.ws === "" ? null : entry.ws)) continue;
      const list = (machines ??= [...existing]);
      if (list.length >= COLAB_MACHINES_MOST) break;
      list.push({
        id,
        gpu: entry.gpu,
        highRam: false,
        pool: {
          startedAt: entry.startedAt,
          chat: colabChatRef(entry.chat),
        },
      });
      seenIds.add(id);
    }
  }
  return machines === null ? quota : { ...quota, machines };
}

/// A listed machine's accelerator as Colab names it; null for none (`NONE`).
const colabGpu = (a: ColabAssignment): string | null => (a.accelerator === "" || a.accelerator === "NONE" ? null : a.accelerator);

/// What each listed machine uses an hour, where it can be told from the account's total alone: the list holds every
/// machine the total counts (as many as `count`) and all of one kind, so each takes an even share. Hundredths.
export function colabMachineRate(listed: readonly ColabAssignment[], count: number, totalHourly: number): number | undefined {
  // (a total past any real one is taken as none, as no machine's share of it can be written in hundredths)
  if (listed.length === 0 || listed.length !== count || !(totalHourly > 0 && totalHourly <= 1e15)) return undefined;
  const kind = (a: ColabAssignment) => `${colabGpu(a)}|${a.machineShape === 1}`;
  if (listed.some((a) => kind(a) !== kind(listed[0]!))) return undefined;
  return Math.round((totalHourly / listed.length) * 100) / 100;
}

/// The account's machines for its quota: Colab's list, each matched to this station's pool where it started it.
export function colabMachines(listed: readonly ColabAssignment[], pooled: ReadonlyMap<string, number>, rateHourly?: number): QuotaMachine[] {
  return listed.slice(0, COLAB_MACHINES_MOST).map((a) => {
    const startedAt = pooled.get(a.endpoint);
    return {
      id: a.endpoint,
      gpu: colabGpu(a),
      highRam: a.machineShape === 1,
      ...(rateHourly !== undefined ? { rateHourly } : {}),
      ...(startedAt !== undefined ? { pool: { startedAt } } : {}),
    };
  });
}

async function queryCcuWithRefresh(
  home: string,
  urls: ColabUrls,
): Promise<
  | { ok: true; info: CcuInfo; auth: ColabAuth; token: string }
  | { ok: false; missingScope: true }
  | { ok: false; missingScope: false; signedOut: boolean; detail: string }
> {
  const first = await ensureColabToken(home, urls);
  if (!first.ok) return { ok: false, missingScope: false, signedOut: first.signedOut, detail: first.detail };
  if (first.auth.scopes.length > 0 && !first.auth.scopes.includes(COLAB_REQUIRED_SCOPE)) {
    return { ok: false, missingScope: true };
  }
  const res = await fetchCcuInfo(urls, first.token);
  if (res.ok) return { ok: true, info: res.info, auth: first.auth, token: first.token };
  if (res.status === 401) {
    const refreshed = await ensureColabToken(home, urls, wall.now(), true);
    if (!refreshed.ok) return { ok: false, missingScope: false, signedOut: refreshed.signedOut, detail: refreshed.detail };
    if (refreshed.auth.scopes.length > 0 && !refreshed.auth.scopes.includes(COLAB_REQUIRED_SCOPE)) {
      return { ok: false, missingScope: true };
    }
    const retry = await fetchCcuInfo(urls, refreshed.token);
    if (retry.ok) return { ok: true, info: retry.info, auth: refreshed.auth, token: refreshed.token };
    return { ok: false, missingScope: false, signedOut: retry.signedOut, detail: retry.detail };
  }
  return { ok: false, missingScope: false, signedOut: res.signedOut, detail: res.detail };
}

export function makeColabServiceAdapter(urls?: ColabUrls): ServiceProfileAdapter {
  const resolved = () => urls ?? COLAB_URLS;
  return {
    id: "colab",
    name: "Google Colab",
    capabilities: () => ["compute"],
    signInFiles: () => [COLAB_AUTH_FILE],
    shareRefusal: () => defaultServiceShareRefusal(COLAB_SERVICE_ID),
    identity: (home) => colabEmail(home),

    async check(profile, { lang }): Promise<ProfileCheck> {
      const auth = await readColabAuth(profile.home);
      if (!auth) {
        return { state: "login", detail: tr(lang, "station.profile.signedOut"), models: null, checkedAt: 0 };
      }
      if (auth.scopes.length > 0 && !auth.scopes.includes(COLAB_REQUIRED_SCOPE)) {
        return { state: "login", detail: tr(lang, "station.colab.missingScope"), models: null, checkedAt: 0 };
      }
      const res = await queryCcuWithRefresh(profile.home, resolved());
      if (!res.ok) {
        if (res.missingScope) {
          return { state: "login", detail: tr(lang, "station.colab.missingScope"), models: null, checkedAt: 0 };
        }
        if (res.signedOut) {
          return { state: "login", detail: tr(lang, "station.profile.signedOut"), models: null, checkedAt: 0 };
        }
        return { state: "failed", detail: res.detail, models: null, checkedAt: 0 };
      }
      const detail = [tr(lang, "station.profile.signedIn"), res.auth.email ?? ""].filter(Boolean).join(tr(lang, "station.list.comma"));
      return { state: "ok", detail, models: null, checkedAt: 0 };
    },

    async quota(profile, { lang, data }): Promise<ProfileQuota> {
      const res = await queryCcuWithRefresh(profile.home, resolved());
      if (!res.ok) {
        if (res.missingScope) {
          return { state: "unavailable", windows: [], detail: tr(lang, "station.colab.missingScope"), checkedAt: 0, signedOut: true };
        }
        if (res.signedOut) {
          return { state: "unavailable", windows: [], detail: tr(lang, "station.quota.signInExpired"), checkedAt: 0, signedOut: true };
        }
        return { state: "unavailable", windows: [], detail: res.detail, checkedAt: 0, unanswered: true };
      }
      const { currentBalance, consumptionRateHourly, assignmentsCount } = res.info;
      const detail =
        assignmentsCount > 0 || consumptionRateHourly > 0
          ? tr(lang, "station.colab.activeVms", { n: assignmentsCount, rate: consumptionRateHourly.toFixed(2) })
          : null;
      // Each machine, where Colab lists them: none asked for when it says it runs none, and a list it does not give
      // leaves the quota as it is.
      const listed = assignmentsCount > 0 ? await fetchColabAssignments(resolved(), res.token) : null;
      const pooled = listed !== null && listed.length > 0 && data !== undefined ? await colabPoolVms(colabPool(data), profile.id) : new Map<string, number>();
      return {
        state: "ok",
        windows: [],
        credits: {
          hasCredits: currentBalance > 0,
          unlimited: false,
          balance: `${currentBalance.toFixed(2)} CU`,
        },
        ...(listed !== null ? { machines: colabMachines(listed, pooled, colabMachineRate(listed, assignmentsCount, consumptionRateHourly)) } : {}),
        detail,
        checkedAt: 0,
      };
    },

    async login(profile, { lang, logins }) {
      const { state, codeVerifier, codeChallenge } = generateColabPkce();
      const authUrl = colabAuthorizeUrl(resolved(), state, codeChallenge, profile.email);
      return logins.startOAuthCode(
        { id: profile.id, home: profile.home, service: COLAB_SERVICE_ID },
        {
          authUrl,
          callbackCode: (tabUrl) => colabCallbackCode(tabUrl, state),
          validate: (rawCode, validateLang) => colabCodeOf(rawCode, state, validateLang),
          exchange: async (code, exchangeLang) => {
            const auth = await exchangeColabCode(resolved(), code, codeVerifier, exchangeLang);
            await writeColabAuth(profile.home, auth);
          },
        },
        lang,
      );
    },
  };
}
