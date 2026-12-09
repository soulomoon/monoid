// Monoid Hub configuration, dynamic ML-DSA-87 signing key lifecycle, per-workspace allowlist,
// and zero-secret ML-DSA-87 Hub identity verification — all managed in Directory SQLite.
import { ulid } from "ulid";
import { clock, nowSeconds } from "../auth";
import { generateHubSigningSeed, hubPublicKeyFromSeed, normalizeHubUrl } from "../grants";
import {
  fetchHubIdentityKeys,
  hubIdentityOrigin,
  normalizeCloudOrigin,
  parseHubServiceJwt,
  verifyHubServiceJwtSignature,
} from "../hub-identity";
import type { AdminHubConfig, AdminHubMode, HubPublicKeyEntry } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { LIST, fail } from "./types";

/** Previous ML-DSA-87 public key stays published for 24 h after rotation (2× the 12 h Hub JWT TTL). */
export const HUB_KEY_ROTATION_GRACE_SEC = 24 * 60 * 60;

const HUB_IDENTITY_TTL_MS = 5 * 60 * 1000;
const HUB_IDENTITY_REFRESH_COOLDOWN_MS = 10 * 1000;
const HUB_WAKE_JTI_SKEW_SEC = 30;

type HubKeyLookup =
  | { status: "ok"; publicKey: string }
  | { status: "unknown" }
  | { status: "unavailable" };

export type HubServiceVerifyResult = "ok" | "unauthorized" | "unavailable";

const MODES: readonly AdminHubMode[] = ["off", "allowlist", "all"];

type HubRow = {
  url: string;
  mode: AdminHubMode;
  signing_seed: string;
  key_id: string;
  prev_public_key: string | null;
  prev_key_id: string | null;
  prev_expires_at: number | null;
  updated_at: number;
  updated_by: string;
};

export interface HubTokenMaterial {
  hubUrl: string;
  seed: string;
  keyId: string;
  workspaces: string[];
  adminWorkspaces?: string[];
  readOnly?: boolean;
}

export class DirectoryHub {
  #db: DirectoryDb;
  #host: DirectoryHost;
  #pubCache: { keyId: string; publicKey: string } | null = null;
  #identityGen = 0;
  #identityCache: { origin: string; gen: number; fetchedAtMs: number; keys: Map<string, string> } | null = null;
  #identityInFlight: { origin: string; gen: number; promise: Promise<Map<string, string> | null> } | null = null;
  #identityLastAttemptMs = 0;
  #identityLastRefreshFailed = false;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  #publicKeyFor(row: HubRow): string {
    if (this.#pubCache && this.#pubCache.keyId === row.key_id) return this.#pubCache.publicKey;
    const publicKey = hubPublicKeyFromSeed(row.signing_seed);
    this.#pubCache = { keyId: row.key_id, publicKey };
    return publicKey;
  }

  /** Reads the singleton `hub_config` row, lazily generating a fresh 32-byte ML-DSA-87 seed on first access. */
  #row(): HubRow {
    const existing = this.#db.one(
      "SELECT url, mode, signing_seed, key_id, prev_public_key, prev_key_id, prev_expires_at, updated_at, updated_by FROM hub_config WHERE id = 1",
    );
    if (existing) {
      return {
        url: existing.url as string,
        mode: MODES.includes(existing.mode as AdminHubMode) ? (existing.mode as AdminHubMode) : "allowlist",
        signing_seed: existing.signing_seed as string,
        key_id: existing.key_id as string,
        prev_public_key: (existing.prev_public_key as string | null) ?? null,
        prev_key_id: (existing.prev_key_id as string | null) ?? null,
        prev_expires_at: (existing.prev_expires_at as number | null) ?? null,
        updated_at: existing.updated_at as number,
        updated_by: existing.updated_by as string,
      };
    }
    const seed = generateHubSigningSeed();
    const keyId = `hub-${ulid()}`;
    const now = nowSeconds();
    this.#db.run(
      `INSERT OR IGNORE INTO hub_config (id, url, mode, signing_seed, key_id, updated_at, updated_by)
       VALUES (1, '', 'allowlist', ?, ?, ?, '')`,
      seed,
      keyId,
      now,
    );
    return this.#row();
  }

  /** Fast read-only snapshot of routing settings without generating a key if Hub has never been configured. */
  #routing(): { url: string; mode: AdminHubMode } | null {
    const existing = this.#db.one("SELECT url, mode FROM hub_config WHERE id = 1");
    if (!existing) return null;
    const url = (existing.url as string) || "";
    const mode = MODES.includes(existing.mode as AdminHubMode) ? (existing.mode as AdminHubMode) : "allowlist";
    if (!url || mode === "off") return null;
    return { url, mode };
  }

  #configuredUrl(): string {
    const existing = this.#db.one("SELECT url FROM hub_config WHERE id = 1");
    return existing && typeof existing.url === "string" ? existing.url : "";
  }

  #invalidateIdentityCache(): void {
    this.#identityGen += 1;
    this.#identityCache = null;
    this.#identityInFlight = null;
    this.#identityLastAttemptMs = 0;
    this.#identityLastRefreshFailed = false;
  }

  /** Whether a workspace with `hubEnabled` (0/1/null) gets a Hub URL under the current rollout policy. */
  urlForWorkspace(hubEnabled: unknown): string | undefined {
    const r = this.#routing();
    if (!r) return undefined;
    if (r.mode === "all") return r.url;
    return hubEnabled === 1 || hubEnabled === true ? r.url : undefined;
  }

  /** Hub routing summary for a station's `state` frame (full memberships only; rigs never connect to Hub). */
  stationHubFor(rows: ReadonlyArray<{ workspace: unknown; rig: unknown; hub_enabled: unknown }>): { url: string; workspaces: string[] } | null {
    const r = this.#routing();
    if (!r) return null;
    const workspaces: string[] = [];
    for (const row of rows) {
      if (row.rig === 1) continue;
      if (r.mode === "all" || row.hub_enabled === 1) {
        const ws = row.workspace as string;
        if (ws && !workspaces.includes(ws)) workspaces.push(ws);
      }
    }
    return workspaces.length > 0 ? { url: r.url, workspaces } : null;
  }

  /** Public ML-DSA-87 verification keys served at `GET /.well-known/monoid-hub-keys` (active + grace previous key). */
  keys(): { keys: HubPublicKeyEntry[] } {
    const row = this.#row();
    const now = nowSeconds();
    const keys: HubPublicKeyEntry[] = [
      { kid: row.key_id, alg: "ML-DSA-87", use: "sig", public_key: this.#publicKeyFor(row) },
    ];
    if (row.prev_public_key && row.prev_key_id && row.prev_expires_at !== null && row.prev_expires_at > now) {
      keys.push({ kid: row.prev_key_id, alg: "ML-DSA-87", use: "sig", public_key: row.prev_public_key });
    }
    return { keys };
  }

  /** Admin Console view of Monoid Hub configuration (never exposes `signing_seed`). */
  adminConfig(publicOrigin: string): AdminHubConfig {
    const row = this.#row();
    const now = nowSeconds();
    const prevLive = row.prev_public_key !== null && row.prev_key_id !== null && row.prev_expires_at !== null && row.prev_expires_at > now;
    const enabledCount = this.#db.one("SELECT COUNT(*) AS n FROM workspaces WHERE hub_enabled = 1")!.n as number;
    return {
      url: row.url,
      mode: row.mode,
      key_id: row.key_id,
      public_key: this.#publicKeyFor(row),
      cloud_url: normalizeCloudOrigin(publicOrigin),
      prev_key_id: prevLive ? row.prev_key_id : null,
      prev_expires_at: prevLive ? row.prev_expires_at : null,
      enabled_workspaces: enabledCount,
      updated_at: row.updated_at,
      updated_by: row.updated_by,
    };
  }

  /** Updates Hub URL and/or rollout mode from the Admin Console, pushing changes to affected stations & clients. */
  setConfig(by: string, input: { url?: unknown; mode?: unknown }, allowInsecure: boolean, publicOrigin: string): AdminHubConfig {
    const row = this.#row();
    let nextUrl = row.url;
    if (input.url !== undefined) {
      if (input.url === null || (typeof input.url === "string" && input.url.trim() === "")) {
        nextUrl = "";
      } else {
        nextUrl = normalizeHubUrl(input.url, allowInsecure) ?? fail(400, "invalid_hub_url");
        if (!hubIdentityOrigin(nextUrl, allowInsecure)) fail(400, "invalid_hub_url");
      }
    }
    let nextMode = row.mode;
    if (input.mode !== undefined) {
      if (typeof input.mode !== "string" || !MODES.includes(input.mode as AdminHubMode)) fail(400, "invalid_hub_mode");
      nextMode = input.mode as AdminHubMode;
    }
    if (nextUrl && nextMode !== "off" && !hubIdentityOrigin(nextUrl, allowInsecure)) {
      fail(400, "invalid_hub_url");
    }
    const urlChanged = nextUrl !== row.url;
    const changed = urlChanged || nextMode !== row.mode;
    const now = nowSeconds();
    this.#db.run("UPDATE hub_config SET url = ?, mode = ?, updated_at = ?, updated_by = ? WHERE id = 1", nextUrl, nextMode, now, by);
    if (urlChanged) {
      this.#invalidateIdentityCache();
    }
    if (changed) {
      // Push updated Hub state to every affected workspace's stations and members (zero polling).
      const affectedWorkspaces = this.#db
        .rows(
          row.mode === "all" || nextMode === "all"
            ? "SELECT id FROM workspaces"
            : "SELECT id FROM workspaces WHERE hub_enabled = 1",
        )
        .map((r) => r.id as string);
      const stations = new Set<string>();
      const members = new Set<string>();
      for (const ws of affectedWorkspaces) {
        for (const st of this.#db.fullStationsIn(ws)) stations.add(st);
        for (const sub of this.#db.members(ws)) members.add(sub);
      }
      for (const st of stations) this.#host.sendState(st);
      if (members.size > 0) this.#host.tell(members, LIST);
    }
    this.#host.adminChanged("hub", "workspaces");
    return this.adminConfig(publicOrigin);
  }

  /** Rotates the dynamically generated ML-DSA-87 signing seed, keeping the previous public key live for 24 h grace.
   * Refuses 409 `rotation_in_progress` if a previous key is still within its grace window unless `force` is true. */
  rotateKey(by: string, publicOrigin: string, force = false): AdminHubConfig {
    const row = this.#row();
    const now = nowSeconds();
    if (!force && row.prev_public_key && row.prev_expires_at !== null && row.prev_expires_at > now) {
      fail(409, "rotation_in_progress");
    }
    const prevPub = this.#publicKeyFor(row);
    const nextSeed = generateHubSigningSeed();
    const nextKeyId = `hub-${ulid()}`;
    const prevExpiresAt = now + HUB_KEY_ROTATION_GRACE_SEC;
    this.#db.run(
      `UPDATE hub_config
       SET signing_seed = ?, key_id = ?, prev_public_key = ?, prev_key_id = ?, prev_expires_at = ?, updated_at = ?, updated_by = ?
       WHERE id = 1`,
      nextSeed,
      nextKeyId,
      prevPub,
      row.key_id,
      prevExpiresAt,
      now,
      by,
    );
    this.#pubCache = { keyId: nextKeyId, publicKey: hubPublicKeyFromSeed(nextSeed) };
    this.#host.adminChanged("hub");
    return this.adminConfig(publicOrigin);
  }

  async #hubPublicKey(origin: string, gen: number, kid: string): Promise<HubKeyLookup> {
    const nowMs = clock.now();
    const cached =
      this.#identityCache && this.#identityCache.origin === origin && this.#identityCache.gen === gen
        ? this.#identityCache
        : null;
    const fresh = cached && nowMs - cached.fetchedAtMs < HUB_IDENTITY_TTL_MS ? cached : null;
    if (fresh) {
      const hit = fresh.keys.get(kid);
      if (hit) return { status: "ok", publicKey: hit };
    }
    const canRefresh =
      this.#identityLastAttemptMs === 0 || nowMs - this.#identityLastAttemptMs >= HUB_IDENTITY_REFRESH_COOLDOWN_MS;
    if (!canRefresh && !this.#identityInFlight) {
      return !fresh || this.#identityLastRefreshFailed ? { status: "unavailable" } : { status: "unknown" };
    }
    let inflight = this.#identityInFlight;
    if (!inflight || inflight.origin !== origin || inflight.gen !== gen) {
      this.#identityLastAttemptMs = nowMs;
      const promise = fetchHubIdentityKeys(origin).then((keys) => {
        if (this.#identityInFlight?.promise === promise) {
          this.#identityInFlight = null;
        }
        if (this.#identityGen === gen) {
          if (keys) {
            this.#identityCache = { origin, gen, fetchedAtMs: clock.now(), keys };
            this.#identityLastRefreshFailed = false;
          } else {
            this.#identityLastRefreshFailed = true;
          }
        }
        return keys;
      });
      inflight = { origin, gen, promise };
      this.#identityInFlight = inflight;
    }
    const refreshed = await inflight.promise;
    if (this.#identityGen !== gen) return { status: "unknown" };
    if (refreshed) {
      const hit = refreshed.get(kid);
      return hit ? { status: "ok", publicKey: hit } : { status: "unknown" };
    }
    // Never serve cached keys past HUB_IDENTITY_TTL_MS when discovery fails.
    const stillFresh =
      this.#identityCache &&
      this.#identityCache.origin === origin &&
      this.#identityCache.gen === gen &&
      clock.now() - this.#identityCache.fetchedAtMs < HUB_IDENTITY_TTL_MS
        ? this.#identityCache
        : null;
    const fallback = stillFresh?.keys.get(kid);
    return fallback ? { status: "ok", publicKey: fallback } : { status: "unavailable" };
  }

  async #verifyServiceJwt(
    jwt: string,
    publicOrigin: string,
    method: string,
    path: string,
    bodySha256B64: string,
    allowInsecure: boolean,
  ): Promise<
    | { status: "ok"; jti: string; exp: number; gen: number }
    | { status: "unauthorized" }
    | { status: "unavailable" }
  > {
    const hubUrl = this.#configuredUrl();
    if (!hubUrl) return { status: "unauthorized" };
    const identityOrigin = hubIdentityOrigin(hubUrl, allowInsecure);
    if (!identityOrigin) return { status: "unauthorized" };
    const gen = this.#identityGen;
    const expectedAud = normalizeCloudOrigin(publicOrigin);
    const parsed = parseHubServiceJwt(jwt, expectedAud, method, path, bodySha256B64, nowSeconds());
    if (!parsed) return { status: "unauthorized" };
    const lookup = await this.#hubPublicKey(identityOrigin, gen, parsed.kid);
    if (lookup.status === "unavailable") return { status: "unavailable" };
    if (lookup.status !== "ok" || this.#identityGen !== gen) return { status: "unauthorized" };
    // Re-check expiry after async key discovery so a slow fetch cannot push an expired token past the window.
    if (parsed.exp + HUB_WAKE_JTI_SKEW_SEC <= nowSeconds()) return { status: "unauthorized" };
    if (!verifyHubServiceJwtSignature(parsed, lookup.publicKey)) return { status: "unauthorized" };
    return { status: "ok", jti: parsed.jti, exp: parsed.exp, gen };
  }

  async verifyHubLoad(jwt: string, bodySha256B64: string, publicOrigin: string, allowInsecure: boolean): Promise<HubServiceVerifyResult> {
    const verified = await this.#verifyServiceJwt(jwt, publicOrigin, "POST", "/v1/hub/load", bodySha256B64, allowInsecure);
    return verified.status;
  }

  async wakeTarget(
    jwt: string,
    bodySha256B64: string,
    workspace: string,
    station: string,
    publicOrigin: string,
    allowInsecure: boolean,
  ) {
    const verified = await this.#verifyServiceJwt(jwt, publicOrigin, "POST", "/v1/hub/wake", bodySha256B64, allowInsecure);
    if (verified.status === "unavailable") return { error: "identity_unavailable" } as const;
    if (verified.status !== "ok") return { error: "unauthorized" } as const;
    // Atomic replay protection & authorization check inside Directory SQLite after signature verification.
    const now = nowSeconds();
    if (verified.exp + HUB_WAKE_JTI_SKEW_SEC <= now) return { error: "unauthorized" } as const;
    this.#db.run("DELETE FROM hub_wake_jtis WHERE expires_at <= ?", now);
    const inserted = this.#db.ctx.storage.sql.exec(
      "INSERT OR IGNORE INTO hub_wake_jtis (jti, expires_at) VALUES (?, ?)",
      verified.jti,
      verified.exp + HUB_WAKE_JTI_SKEW_SEC,
    );
    if (inserted.rowsWritten === 0) return { error: "unauthorized" } as const;
    if (this.#identityGen !== verified.gen) return { error: "unauthorized" } as const;

    const member = this.#db.one(
      `SELECT w.hub_enabled FROM station_members m JOIN workspaces w ON w.id = m.workspace
       WHERE m.workspace = ? AND m.station = ? AND m.rig IS NULL`,
      workspace,
      station,
    );
    if (!member || !this.urlForWorkspace(member.hub_enabled)) return { error: "station_not_member" } as const;
    const binding = this.#db.one("SELECT l4es_url, l4es_org_id, wake_token FROM workspace_l4es WHERE workspace = ?", workspace);
    if (!binding) return { error: "l4es_not_bound" } as const;
    return { url: binding.l4es_url as string, org_id: binding.l4es_org_id as number, wake_token: binding.wake_token as string };
  }

  /** Toggles a workspace on or off the Hub allowlist from the Admin Console, immediately pushing to stations & members. */
  setWorkspaceHub(workspace: string, enabled: boolean): { id: string; hub_enabled: boolean } {
    if (!this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", workspace)) fail(404, "workspace_not_found");
    this.#db.run("UPDATE workspaces SET hub_enabled = ? WHERE id = ?", enabled ? 1 : null, workspace);
    for (const st of this.#db.fullStationsIn(workspace)) this.#host.sendState(st);
    const members = this.#db.members(workspace);
    if (members.length > 0) this.#host.tell(members, LIST);
    this.#host.adminChanged("workspaces", "hub");
    return { id: workspace, hub_enabled: enabled };
  }

  /** Returns signing material for a signed-in user's Hub-enabled workspaces (`POST /v1/hub/token`). */
  tokenMaterialForUser(sub: string, requestedWs: string | null): HubTokenMaterial {
    const row = this.#row();
    if (!row.url || row.mode === "off") fail(404, "hub_not_configured");
    const list = this.#db.rows(
      "SELECT w.id, m.role, w.hub_enabled FROM members m JOIN workspaces w ON w.id = m.workspace WHERE m.sub = ? ORDER BY w.created_at",
      sub,
    );
    const matched = requestedWs ? list.filter((w) => w.id === requestedWs) : list;
    if (requestedWs && matched.length === 0) fail(403, "forbidden");
    const enabled = row.mode === "all" ? matched : matched.filter((w) => w.hub_enabled === 1);
    if (enabled.length === 0) fail(403, "hub_not_enabled");
    const workspaces = enabled.map((w) => w.id as string);
    const readOnly = enabled.some((w) => w.role === "viewer");
    const adminWorkspaces = readOnly ? [] : enabled.filter((w) => w.role === "admin" || w.role === "owner").map((w) => w.id as string);
    return { hubUrl: row.url, seed: row.signing_seed, keyId: row.key_id, workspaces, adminWorkspaces, readOnly };
  }

  /** Returns signing material for a station's Hub-enabled full workspaces (`POST /v1/stations/hub/token`). */
  tokenMaterialForStation(station: string): HubTokenMaterial {
    const row = this.#row();
    if (!row.url || row.mode === "off") fail(404, "hub_not_configured");
    const rows = this.#db.rows(
      `SELECT m.workspace, w.hub_enabled
       FROM station_members m
       JOIN workspaces w ON w.id = m.workspace
       WHERE m.station = ? AND m.rig IS NULL
       ORDER BY m.enrolled_at, m.rowid`,
      station,
    );
    const enabled = row.mode === "all" ? rows : rows.filter((r) => r.hub_enabled === 1);
    if (enabled.length === 0) fail(403, "hub_not_enabled");
    return {
      hubUrl: row.url,
      seed: row.signing_seed,
      keyId: row.key_id,
      workspaces: enabled.map((r) => r.workspace as string),
    };
  }
}
