// Monoid Hub configuration, dynamic ML-DSA-87 signing key lifecycle, and per-workspace allowlist,
// all managed in Directory SQLite (zero Cloudflare Workers env vars).
import { ulid } from "ulid";
import { nowSeconds, randomSecret } from "../auth";
import { generateHubSigningSeed, hubPublicKeyFromSeed, normalizeHubUrl } from "../grants";
import { hubReportTokenHash, hubReportUrl } from "../hub-load";
import type { AdminHubConfig, AdminHubMode, AdminHubReportToken, HubPublicKeyEntry } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { LIST, fail } from "./types";

/** Previous ML-DSA-87 public key stays published for 24 h after rotation (2× the 12 h Hub JWT TTL). */
export const HUB_KEY_ROTATION_GRACE_SEC = 24 * 60 * 60;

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
  report_token_prefix: string | null;
  report_token_at: number | null;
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
      "SELECT url, mode, signing_seed, key_id, prev_public_key, prev_key_id, prev_expires_at, updated_at, updated_by, report_token_prefix, report_token_at FROM hub_config WHERE id = 1",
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
        report_token_prefix: existing.report_token_prefix as string | null,
        report_token_at: existing.report_token_at as number | null,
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
      keys_url: `${publicOrigin.replace(/\/+$/, "")}/.well-known/monoid-hub-keys`,
      prev_key_id: prevLive ? row.prev_key_id : null,
      prev_expires_at: prevLive ? row.prev_expires_at : null,
      enabled_workspaces: enabledCount,
      updated_at: row.updated_at,
      updated_by: row.updated_by,
      report_url: hubReportUrl(publicOrigin),
      report_token_configured: row.report_token_prefix !== null,
      report_token_prefix: row.report_token_prefix,
      report_token_at: row.report_token_at,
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
      }
    }
    let nextMode = row.mode;
    if (input.mode !== undefined) {
      if (typeof input.mode !== "string" || !MODES.includes(input.mode as AdminHubMode)) fail(400, "invalid_hub_mode");
      nextMode = input.mode as AdminHubMode;
    }
    const changed = nextUrl !== row.url || nextMode !== row.mode;
    const now = nowSeconds();
    this.#db.run("UPDATE hub_config SET url = ?, mode = ?, updated_at = ?, updated_by = ? WHERE id = 1", nextUrl, nextMode, now, by);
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

  /** Rotates the dynamically generated ML-DSA-87 signing seed, keeping the previous public key live for 24 h grace. */
  rotateKey(by: string, publicOrigin: string): AdminHubConfig {
    const row = this.#row();
    const prevPub = this.#publicKeyFor(row);
    const nextSeed = generateHubSigningSeed();
    const nextKeyId = `hub-${ulid()}`;
    const now = nowSeconds();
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

  async rotateReportToken(publicOrigin: string): Promise<AdminHubReportToken> {
    const report_token = `mhrep_${randomSecret()}`;
    const hash = await hubReportTokenHash(report_token);
    const report_token_prefix = report_token.slice(0, 14);
    const report_token_at = nowSeconds();
    this.#row();
    this.#db.run("UPDATE hub_config SET report_token_hash = ?, report_token_prefix = ?, report_token_at = ? WHERE id = 1", hash, report_token_prefix, report_token_at);
    this.#host.adminChanged("hub");
    return { report_token, report_token_prefix, report_token_at, report_url: hubReportUrl(publicOrigin) };
  }

  verifyHubReportToken(hashHex: string): boolean {
    const stored = this.#db.one("SELECT report_token_hash FROM hub_config WHERE id = 1")?.report_token_hash;
    if (typeof stored !== "string" || !/^[0-9a-f]{64}$/.test(hashHex) || stored.length !== 64) return false;
    const encoder = new TextEncoder();
    return crypto.subtle.timingSafeEqual(encoder.encode(stored), encoder.encode(hashHex));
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
