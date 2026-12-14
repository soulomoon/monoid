// The operator's console: one Google account, the deployment's ADMIN_EMAIL, signs in to still.fail
// like anyone and may then list every user and workspace and hand out the
// invite codes that let new people create a workspace. Everyone else gets 404
// on these paths, so the console does not show that it exists. (The scripts'
// /v1/admin/accounts and /v1/admin/relay routes use ADMIN_TOKEN instead; see index.ts.)
// A cloud with Cloudflare Access in front of the console's host (ACCESS_TEAM_DOMAIN, ACCESS_AUD: monoid's) lets in
// its team instead, whoever Access's policy lets through, signed in to that cloud as themselves.
import { createRemoteJWKSet, jwtVerify } from "jose";
import { clock, nowSeconds } from "./auth";
import type { Env } from "./env";
import type { AdminKeyScope } from "./types";

export const ADMIN_KEY_PREFIX = "sfa_";
/** An Admin API key as directory/admin.ts makes it: `sfa_` and 32 bytes, base64url. */
export const ADMIN_KEY_FORMAT = /^sfa_[A-Za-z0-9_-]{43}$/;

/** Every valid Admin API key scope. Default when omitted on creation is least-privilege `["read"]`. */
export const ADMIN_KEY_SCOPES: readonly AdminKeyScope[] = [
  "read",
  "feedback",
  "users",
  "users:block",
  "workspaces:provision",
  "workspaces:admin",
  "infra",
  "*",
] as const;
const ADMIN_KEY_SCOPE_SET = new Set<string>(ADMIN_KEY_SCOPES);
export const DEFAULT_ADMIN_KEY_SCOPES: readonly AdminKeyScope[] = ["read"];

/**
 * Validates and normalizes `scopes` on `POST /v1/admin/keys`.
 * Omitted (`undefined`) defaults to least-privilege `["read"]`; any explicit value must be a non-empty array of valid
 * scopes (deduplicated and sorted), else returns `null` so the caller fails 400 `invalid_scopes`.
 */
export function parseAdminKeyScopes(input: unknown): AdminKeyScope[] | null {
  if (input === undefined) return [...DEFAULT_ADMIN_KEY_SCOPES];
  if (!Array.isArray(input) || input.length === 0) return null;
  const out = new Set<AdminKeyScope>();
  for (const item of input) {
    if (typeof item !== "string" || !ADMIN_KEY_SCOPE_SET.has(item)) return null;
    out.add(item as AdminKeyScope);
  }
  return [...out].sort();
}

/**
 * Decodes stored `admin_keys.scopes`. Legacy rows created before the `scopes` column (`NULL`) decode to `["*"]` so
 * existing keys do not break on upgrade; any non-null value must be a non-empty JSON array where every element is a
 * valid scope, else it fails closed to `[]`.
 */
export function decodeAdminKeyScopes(raw: unknown): AdminKeyScope[] {
  if (raw === null || raw === undefined) return ["*"];
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return [];
    const out = new Set<AdminKeyScope>();
    for (const item of parsed) {
      if (typeof item !== "string" || !ADMIN_KEY_SCOPE_SET.has(item)) return [];
      out.add(item as AdminKeyScope);
    }
    return [...out];
  } catch {
    return [];
  }
}

export type AdminRouteScope = {
  /** Scope name reported in 403 `{ error: "insufficient_scope", required }`. */
  required: AdminKeyScope;
  /** Any of these scopes satisfies the route (plus `"*"` and `workspaces:admin` -> `workspaces:provision`). */
  allow: readonly AdminKeyScope[];
};

const RE_FEEDBACK_ITEM = /^\/v1\/admin\/feedback\/[A-Za-z0-9_-]{1,32}$/;
const RE_FEEDBACK_MUTATE = /^\/v1\/admin\/feedback\/[0-9A-Z]{26}\/(status|reply)$/;
const RE_INVITE_REVOKE = /^\/v1\/admin\/invite-codes\/[A-Za-z0-9-]{1,32}\/revoke$/;
const RE_USER_FLAG = /^\/v1\/admin\/users\/[A-Za-z0-9_-]{1,128}\/(beta|may-create)$/;
const RE_USER_BLOCK = /^\/v1\/admin\/users\/[A-Za-z0-9_-]{1,128}\/block$/;
const RE_WS_PROVISION_KEYS = /^\/v1\/admin\/workspaces\/[A-Za-z0-9_-]{1,64}\/provision-keys$/;
const RE_WS_PROVISION = /^\/v1\/admin\/workspaces\/[A-Za-z0-9_-]{1,64}\/(limits|added\/remove|enrollments|provision-keys)$/;
const RE_WS_PROVISION_REVOKE = /^\/v1\/admin\/workspaces\/[A-Za-z0-9_-]{1,64}\/provision-keys\/[A-Za-z0-9_-]{1,64}\/revoke$/;
const RE_WS_ADMIN = /^\/v1\/admin\/workspaces\/[A-Za-z0-9_-]{1,64}\/(owners|delete|hub)$/;
const RE_KEYS_REVOKE = /^\/v1\/admin\/keys\/[A-Za-z0-9_-]{1,64}\/revoke$/;
const RE_ACCOUNTS_SUB = /^\/v1\/admin\/accounts\/[^/]+$/;
/** One user's page (its sub, or `email:<address>` URL-encoded: an email given rights, up to 64@190 characters each
 * written as nine), one workspace's. */
export const RE_USER_ITEM = /^\/v1\/admin\/users\/([^/]{1,2400})$/;
export const RE_WS_ITEM = /^\/v1\/admin\/workspaces\/([A-Za-z0-9_-]{1,64})$/;
const RELAY_ADMIN_CALLS = new Set(["list", "put", "remove", "mesh-remove", "mesh-token", "token", "token/revoke"]);

/**
 * Single authoritative (method, path) -> required scope mapping for Admin API keys (`sfa_`).
 * Returns `null` for any unmapped route so callers fail closed with 403 `insufficient_scope`.
 */
export function adminRouteScope(method: string, path: string): AdminRouteScope | null {
  if (method === "GET") {
    if (path === "/v1/admin/me") return { required: "read", allow: ADMIN_KEY_SCOPES };
    if (
      path === "/v1/admin/users" ||
      path === "/v1/admin/audit" ||
      path === "/v1/admin/workspaces" ||
      path === "/v1/admin/overview" ||
      RE_USER_ITEM.test(path) ||
      RE_WS_ITEM.test(path) ||
      path === "/v1/admin/hub/load" ||
      path === "/v1/admin/client-metrics"
    ) {
      return { required: "read", allow: ["read"] };
    }
    if (path === "/v1/admin/hub" || path === "/v1/admin/relays") return { required: "read", allow: ["read", "infra"] };
    if (path === "/v1/admin/invite-codes") return { required: "read", allow: ["read", "users"] };
    if (path === "/v1/admin/feedback" || RE_FEEDBACK_ITEM.test(path)) {
      return { required: "read", allow: ["read", "feedback"] };
    }
    if (RE_WS_PROVISION_KEYS.test(path)) {
      return { required: "workspaces:provision", allow: ["read", "workspaces:provision"] };
    }
    return null;
  }
  if (method !== "POST") return null;
  if (RE_FEEDBACK_MUTATE.test(path)) {
    return { required: "feedback", allow: ["feedback"] };
  }
  if (
    path === "/v1/admin/pending" ||
    path === "/v1/admin/pending/remove" ||
    path === "/v1/admin/invite-codes" ||
    RE_INVITE_REVOKE.test(path) ||
    RE_USER_FLAG.test(path)
  ) {
    return { required: "users", allow: ["users"] };
  }
  if (RE_USER_BLOCK.test(path)) {
    return { required: "users:block", allow: ["users:block"] };
  }
  if (path === "/v1/admin/workspaces" || RE_WS_PROVISION.test(path) || RE_WS_PROVISION_REVOKE.test(path)) {
    return { required: "workspaces:provision", allow: ["workspaces:provision"] };
  }
  if (RE_WS_ADMIN.test(path)) {
    return { required: "workspaces:admin", allow: ["workspaces:admin"] };
  }
  if (path === "/v1/admin/hub" || path === "/v1/admin/hub/rotate-key") {
    return { required: "infra", allow: ["infra"] };
  }
  if (path.startsWith("/v1/admin/relays/") && RELAY_ADMIN_CALLS.has(path.slice("/v1/admin/relays/".length))) {
    return { required: "infra", allow: ["infra"] };
  }
  return null;
}

/** Whether `granted` satisfies at least one scope in `allow` (`*` matches all; `workspaces:admin` implies `workspaces:provision`). */
export function scopeSatisfies(
  granted: readonly AdminKeyScope[] | null | undefined,
  allow: readonly AdminKeyScope[] | null | undefined,
): boolean {
  if (!Array.isArray(granted) || granted.length === 0 || !Array.isArray(allow) || allow.length === 0) return false;
  if (granted.includes("*")) return true;
  for (const scope of granted) {
    if (allow.includes(scope)) return true;
    if (scope === "workspaces:admin" && allow.includes("workspaces:provision")) return true;
  }
  return false;
}

/** Extracts a safe non-secret prefix for structured denial logs; never returns a full secret or short token. */
export function safeKeyPrefix(supplied: string | null | undefined): string | null {
  if (!supplied) return null;
  if (supplied.startsWith("sfa_") && supplied.length >= 16) return supplied.slice(0, 12);
  if (supplied.startsWith("sfpk_") && supplied.length >= 17) return supplied.slice(0, 13);
  return null;
}

/** Irreversibly redacts a redeemable invite code for logs and read-only views (keeps at most a 4-char prefix). */
export function redactInviteCode(code: string): string {
  const normalized = normalizeCode(code);
  if (normalized) return `${normalized.slice(0, 4)}-****-****`;
  const trimmed = code.trim();
  if (!trimmed) return "";
  const head = trimmed.replace(/[\s-]/g, "").slice(0, 4).toUpperCase();
  return head.length > 0 ? `${head}-****-****` : "****";
}

/** Redacts sensitive targets (redeemable invite codes) before writing external logs or read-only audit responses. */
export function redactAuditTarget(action: string, target: string): string {
  if (action === "code.create" || action === "code.revoke") return redactInviteCode(target);
  return target;
}

/** Normalizes `/v1/admin/*` paths to route templates so denial logs never record invite codes or other dynamic params. */
export function adminRouteTemplate(path: string): string {
  if (
    path === "/v1/admin/me" ||
    path === "/v1/admin/users" ||
    path === "/v1/admin/pending" ||
    path === "/v1/admin/pending/remove" ||
    path === "/v1/admin/audit" ||
    path === "/v1/admin/workspaces" ||
    path === "/v1/admin/overview" ||
    path === "/v1/admin/hub" ||
    path === "/v1/admin/hub/rotate-key" ||
    path === "/v1/admin/hub/load" ||
    path === "/v1/admin/client-metrics" ||
    path === "/v1/admin/invite-codes" ||
    path === "/v1/admin/feedback" ||
    path === "/v1/admin/relays" ||
    path === "/v1/admin/keys" ||
    path === "/v1/admin/keys/scoped" ||
    path === "/v1/admin/move/export" ||
    path === "/v1/admin/move/import" ||
    path === "/v1/admin/load"
  ) {
    return path;
  }
  if (path.startsWith("/v1/admin/relays/") && RELAY_ADMIN_CALLS.has(path.slice("/v1/admin/relays/".length))) return path;
  if (RE_KEYS_REVOKE.test(path)) return "/v1/admin/keys/:id/revoke";
  if (path.startsWith("/v1/admin/keys/")) return "/v1/admin/keys/:path";
  if (RE_INVITE_REVOKE.test(path)) return "/v1/admin/invite-codes/:code/revoke";
  if (path.startsWith("/v1/admin/invite-codes/")) return "/v1/admin/invite-codes/:code";
  if (RE_USER_FLAG.test(path)) return path.endsWith("/beta") ? "/v1/admin/users/:sub/beta" : "/v1/admin/users/:sub/may-create";
  if (RE_USER_BLOCK.test(path)) return "/v1/admin/users/:sub/block";
  if (RE_USER_ITEM.test(path) || path.startsWith("/v1/admin/users/")) return "/v1/admin/users/:sub";
  if (RE_WS_PROVISION_KEYS.test(path)) return "/v1/admin/workspaces/:id/provision-keys";
  if (RE_WS_PROVISION_REVOKE.test(path)) return "/v1/admin/workspaces/:id/provision-keys/:keyId/revoke";
  if (RE_WS_PROVISION.test(path)) {
    if (path.endsWith("/limits")) return "/v1/admin/workspaces/:id/limits";
    if (path.endsWith("/added/remove")) return "/v1/admin/workspaces/:id/added/remove";
    return "/v1/admin/workspaces/:id/enrollments";
  }
  if (RE_WS_ADMIN.test(path)) {
    if (path.endsWith("/owners")) return "/v1/admin/workspaces/:id/owners";
    if (path.endsWith("/delete")) return "/v1/admin/workspaces/:id/delete";
    return "/v1/admin/workspaces/:id/hub";
  }
  if (RE_WS_ITEM.test(path) || path.startsWith("/v1/admin/workspaces/")) return "/v1/admin/workspaces/:id";
  if (RE_FEEDBACK_MUTATE.test(path)) return path.endsWith("/status") ? "/v1/admin/feedback/:id/status" : "/v1/admin/feedback/:id/reply";
  if (RE_FEEDBACK_ITEM.test(path)) return "/v1/admin/feedback/:id";
  if (path.startsWith("/v1/admin/feedback/")) return "/v1/admin/feedback/:id";
  if (RE_ACCOUNTS_SUB.test(path)) return "/v1/admin/accounts/:sub";
  if (path.startsWith("/v1/admin/")) return "/v1/admin/:unknown";
  return "/:unknown";
}

/** Emits a structured warning log for every 401/403 denial on `/v1/admin/*` using route templates and never logging secrets. */
export function logAdminDenied(entry: {
  path: string;
  method: string;
  status: number;
  reason: string;
  actor?: string | null;
  key_prefix?: string | null;
}): void {
  console.warn(
    JSON.stringify({
      kind: "admin_denied",
      at: nowSeconds(),
      path: adminRouteTemplate(entry.path),
      method: entry.method,
      status: entry.status,
      reason: entry.reason,
      actor: entry.actor ?? null,
      key_prefix: entry.key_prefix ?? null,
    }),
  );
}

/** Unlinked Apple (`apple_`) and password review (`pw-`) accounts are never allowed as operator console or Admin API key principals. */
export function isAllowedAdminAccount(sub?: string): boolean {
  return !sub?.startsWith("apple_") && !sub?.startsWith("pw-");
}

/** Whether this verified email is the admin's; without ADMIN_EMAIL, nobody is. Unlinked Apple (`apple_`) and password review (`pw-`) accounts are never the admin. */
export function isAdmin(env: Env, email: string, sub?: string): boolean {
  return (
    !!env.ADMIN_EMAIL &&
    isAllowedAdminAccount(sub) &&
    email.toLowerCase() === env.ADMIN_EMAIL.toLowerCase()
  );
}

/** Whether Cloudflare Access is enabled (`on`), absent (`off`), or half-configured (`misconfigured`, which fails closed). */
export function accessConfigState(env: Env): "on" | "off" | "misconfigured" {
  const hasTeam = Boolean(env.ACCESS_TEAM_DOMAIN?.trim());
  const hasAud = Boolean(env.ACCESS_AUD?.trim());
  if (hasTeam && hasAud) return "on";
  if (!hasTeam && !hasAud) return "off";
  return "misconfigured";
}

const accessKeys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

/** Whether `request` came through the console's Cloudflare Access application: the token Access adds
 * (Cf-Access-Jwt-Assertion) signed by the team's keys, for that application, not expired. Without Access set up, never. */
export async function throughAccess(request: Request, env: Env): Promise<{ ok: true; email: string | null } | { ok: false }> {
  const team = env.ACCESS_TEAM_DOMAIN?.trim().replace(/\/+$/, ""), aud = env.ACCESS_AUD?.trim();
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!team || !aud || !token) return { ok: false };
  let keys = accessKeys.get(team);
  if (!keys) accessKeys.set(team, (keys = createRemoteJWKSet(new URL(`${team}/cdn-cgi/access/certs`))));
  try {
    const { payload } = await jwtVerify(token, keys, { issuer: team, audience: aud, algorithms: ["RS256"], currentDate: new Date(clock.now()) });
    const email = typeof payload.email === "string" && payload.email.trim() !== "" ? payload.email.trim() : null;
    return { ok: true, email };
  } catch {
    return { ok: false };
  }
}

/** Authorizes a signed-in account for the operator console, failing closed on single-sided Access misconfiguration and disallowing `apple_` / `pw-` accounts. */
export async function consoleAdminResult(
  request: Request,
  env: Env,
  email: string,
  sub?: string,
): Promise<{ ok: true; accessEmail: string | null } | { ok: false; reason: string }> {
  if (!isAllowedAdminAccount(sub)) return { ok: false, reason: "disallowed_account_kind" };
  const state = accessConfigState(env);
  if (state === "misconfigured") return { ok: false, reason: "access_misconfigured" };
  if (state === "on") {
    const access = await throughAccess(request, env);
    return access.ok ? { ok: true, accessEmail: access.email } : { ok: false, reason: "access_denied" };
  }
  return isAdmin(env, email, sub) ? { ok: true, accessEmail: null } : { ok: false, reason: "not_admin" };
}

/** Whether the console answers this signed-in account: through Access where it is set up, else the admin's email. */
export async function consoleAdmin(request: Request, env: Env, email: string, sub?: string): Promise<boolean> {
  return (await consoleAdminResult(request, env, email, sub)).ok;
}

export const CODE_TTL_DAYS = 14;
// No 0/O, 1/I/L or U: codes are read aloud and typed by hand.
const ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** A new code, XXXX-XXXX-XXXX: 12 characters of 30, about 59 bits. */
export function newCode(): string {
  const chars: string[] = [];
  while (chars.length < 12) {
    for (const byte of crypto.getRandomValues(new Uint8Array(16))) {
      // 240 = 8 × 30: rejecting the rest keeps every character equally likely.
      if (byte < 240 && chars.length < 12) chars.push(ALPHABET[byte % 30]!);
    }
  }
  return formatCode(chars.join(""));
}

/** A code as typed (any case, spaces or dashes) in its stored form, or null if it cannot be one. */
export function normalizeCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const bare = value.toUpperCase().replace(/[\s-]/g, "");
  return bare.length === 12 && [...bare].every((c) => ALPHABET.includes(c)) ? formatCode(bare) : null;
}

const formatCode = (bare: string) => `${bare.slice(0, 4)}-${bare.slice(4, 8)}-${bare.slice(8)}`;
