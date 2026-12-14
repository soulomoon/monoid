import { ulid } from "ulid";
import { b64url, digest, nowSeconds, pastedSecret } from "../auth";
import { publicOrigins } from "../compat";
import { langOf, type Lang } from "../i18n.ts";
import { showsOf, type Shows } from "../noticeText";
import type { ProvisionKeyView, Role, WorkspaceView } from "../types";
import type { DirectoryDb, DirectoryHost } from "./db";
import { ENROLLMENT_TTL_SEC, LIMITS, LIST, MANAGERS, REVOCATION_DAYS, cleanEmoji, cleanIcon, cleanName, fail, type PushDevice, type PushRegistration, type Row } from "./types";

/** A provisioning key's beginning, which only `/v1/provision/*` takes (api.ts). */
export const PROVISION_KEY_PREFIX = "sfpk_";
/** Keys a workspace may have working at once (neither revoked nor expired). */
const PROVISION_KEYS_MAX = 20;
/** How often using a key is noted (`last_used_at`): a console enrolling many machines writes the row once a while. */
const PROVISION_USED_EVERY_S = 300;
/** A key's columns as ProvisionKeyView names them. */
const PROVISION_COLUMNS = "k.id, k.workspace, k.name, k.prefix, k.created_by, k.created_at, k.expires_at, k.last_used_at, k.revoked_at";

// ── stations, revocations, and push registrations ───────────────────────

export class DirectoryStations {
  #db: DirectoryDb;
  #host: DirectoryHost;

  constructor(db: DirectoryDb, host: DirectoryHost) {
    this.#db = db;
    this.#host = host;
  }

  /** A person no longer in a workspace: their rigs and unused rig enrollment tokens leave it with them. Returns whether any removed rig was shared with another workspace. */
  rigsGone(workspace: string, sub: string): boolean {
    this.#db.run("DELETE FROM enrollments WHERE workspace = ? AND created_by = ? AND rig = 1", workspace, sub);
    let removedShared = false;
    for (const r of this.#db.rows("SELECT station FROM station_members WHERE workspace = ? AND rig = 1 AND enrolled_by = ?", workspace, sub)) {
      const station = r.station as string;
      const was = this.#db.memberships(station);
      const home = was[0]!;
      if (was.length > 1) removedShared = true;
      this.#db.run("DELETE FROM station_members WHERE station = ? AND workspace = ?", station, workspace);
      this.left(station, home);
    }
    return removedShared;
  }

  async createEnrollment(sub: string, workspace: string, name: string): Promise<{ token: string; expires_at: number }> {
    this.#db.role(sub, workspace, MANAGERS);
    return this.enrollment(sub, workspace, name);
  }

  /**
   * A rig's enrollment: any member adds one, which is theirs (a rig holds nothing of the workspace and asks nothing
   * of its stations; what runs on it is its person's to grant). A station is its managers' to add.
   */
  async createRigEnrollment(sub: string, workspace: string, name: string): Promise<{ token: string; expires_at: number }> {
    this.#db.role(sub, workspace);
    return this.enrollment(sub, workspace, name, true);
  }

  async enrollment(sub: string, workspace: string, name: unknown, rig = false): Promise<{ token: string; expires_at: number }> {
    const clean = cleanName(name) ?? fail(400, "invalid_name");
    if (rig ? this.#rigsFull(workspace) : this.#stationsFull(workspace)) fail(429, rig ? "too_many_rigs" : "too_many_stations");
    // (pasted after a command: never beginning with `-`, auth.ts pastedSecret)
    const token = pastedSecret();
    const expires = nowSeconds() + ENROLLMENT_TTL_SEC;
    const hash = await digest(token);
    // They may have left while the token's hash was made: leave no new rig token after #rigsGone took theirs.
    if (rig) this.#db.role(sub, workspace);
    this.#db.run("DELETE FROM enrollments WHERE expires_at <= ?", nowSeconds());
    this.#db.run("INSERT INTO enrollments (token_hash, workspace, name, created_by, expires_at, rig) VALUES (?, ?, ?, ?, ?, ?)", hash, workspace, clean, sub, expires, rig ? 1 : null);
    return { token, expires_at: expires };
  }

  // ── provisioning keys ───────────────────────────────────────────────────
  // A console that makes machines for a workspace on its own (Monoid Machine's auto-provisioning) holds a key of the
  // workspace's, which an owner or admin made for it by Connect (`/connect/station?mode=provision`, web). With it the
  // console asks for one station enrollment at a time (`/v1/provision/enrollments`), each the same one-hour, one-use
  // token an owner's 添加 station makes, of a whole station (never a rig: a rig is its person's, which no console
  // is). The key is the maker's say: it works while they still manage the workspace, and the station limit holds.

  /** Checks that `sub` manages `workspace`. On admin routes (`revealWorkspace`), an existing workspace where `sub` is not a member fails 403 instead of 404. */
  #requireManager(sub: string, workspace: string, revealWorkspace: boolean): void {
    const row = this.#db.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
    if (!row) {
      if (revealWorkspace && this.#db.one("SELECT 1 AS x FROM workspaces WHERE id = ?", workspace)) fail(403, "forbidden");
      fail(404, "workspace_not_found");
    }
    if (!MANAGERS.includes(row!.role as Role)) fail(403, "forbidden");
  }

  /** Checks that `sub`'s account still exists and is not blocked. */
  #requireUnblockedUser(sub: string): void {
    const row = this.#db.one("SELECT blocked FROM users WHERE sub = ?", sub);
    if (!row || row.blocked !== null) fail(403, "forbidden");
  }

  provisionKeys(sub: string, workspace: string, revealWorkspace = false): ProvisionKeyView[] {
    this.#requireManager(sub, workspace, revealWorkspace);
    return this.#db.rows(`SELECT ${PROVISION_COLUMNS} FROM provision_keys k WHERE k.workspace = ? ORDER BY k.created_at DESC, k.id DESC`, workspace).map(provisionView);
  }

  async createProvisionKey(sub: string, workspace: string, name: unknown, days?: unknown, revealWorkspace = false): Promise<ProvisionKeyView & { key: string }> {
    this.#requireUnblockedUser(sub);
    this.#requireManager(sub, workspace, revealWorkspace);
    const clean = cleanName(name) ?? fail(400, "invalid_name");
    const now = nowSeconds();
    let expiresAt: number | null = null;
    if (days !== undefined && days !== null) {
      if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 3650) fail(400, "invalid_days");
      expiresAt = now + (days as number) * 24 * 60 * 60;
    }
    if (this.#activeProvisionKeys(workspace, now) >= PROVISION_KEYS_MAX) fail(409, "too_many_keys");
    const id = `pk_${ulid()}`;
    const key = `${PROVISION_KEY_PREFIX}${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    const prefix = key.slice(0, 13);
    const keyHash = await digest(key);
    // (its maker may have been blocked, deleted, or demoted, or other keys been made, while the hash was made)
    this.#db.ctx.storage.transactionSync(() => {
      this.#requireUnblockedUser(sub);
      this.#requireManager(sub, workspace, revealWorkspace);
      if (this.#activeProvisionKeys(workspace, nowSeconds()) >= PROVISION_KEYS_MAX) fail(409, "too_many_keys");
      this.#db.run("INSERT INTO provision_keys (id, workspace, name, prefix, key_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", id, workspace, clean, prefix, keyHash, sub, now, expiresAt);
    });
    return { id, workspace, name: clean, prefix, created_by: sub, created_at: now, expires_at: expiresAt, last_used_at: null, revoked_at: null, key };
  }

  #activeProvisionKeys(workspace: string, now: number): number {
    return this.#db.one("SELECT COUNT(*) AS n FROM provision_keys WHERE workspace = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)", workspace, now)!.n as number;
  }

  /** Revokes a key; `revoked` says whether this call did (false: it was already), which api.ts keeps out of its answer. With `auditBy`, writes the single audit row in the same SQLite transaction. */
  revokeProvisionKey(sub: string, workspace: string, keyId: unknown, revealWorkspace = false, auditBy?: string): { id: string; name: string; prefix: string; revoked: boolean } {
    const done = this.#db.ctx.storage.transactionSync(() => {
      this.#requireManager(sub, workspace, revealWorkspace);
      const row = typeof keyId === "string" && keyId ? this.#db.one("SELECT id, name, prefix, revoked_at FROM provision_keys WHERE id = ? AND workspace = ?", keyId, workspace) : undefined;
      if (!row) fail(404, "key_not_found");
      let revoked = false;
      let written: { at: number; target: string; detail: string } | null = null;
      if (row!.revoked_at === null) {
        const updated = this.#db.rows("UPDATE provision_keys SET revoked_at = ? WHERE id = ? AND workspace = ? AND revoked_at IS NULL RETURNING id", nowSeconds(), row!.id, workspace);
        revoked = updated.length > 0;
        if (revoked && auditBy) {
          const workspaceName = (this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace)?.name as string | undefined) ?? workspace;
          written = this.#host.recordAuditRow(auditBy, "workspace.provision_key_revoke", workspaceName, [row!.prefix as string, row!.id as string, row!.name as string].join(" · "));
        }
      }
      return { id: row!.id as string, name: row!.name as string, prefix: row!.prefix as string, revoked, written };
    });
    if (done.revoked && auditBy && done.written) {
      this.#host.emitAudit(auditBy, "workspace.provision_key_revoke", done.written.target, done.written.detail, done.written.at);
    }
    return { id: done.id, name: done.name, prefix: done.prefix, revoked: done.revoked };
  }

  /** The working key of this hash: neither revoked nor expired, its workspace there, its maker managing it still and not blocked. */
  #provisionKey(keyHash: string): Row | null {
    const now = nowSeconds();
    const row = this.#db.one(
      `SELECT ${PROVISION_COLUMNS}, w.name AS workspace_name FROM provision_keys k JOIN workspaces w ON w.id = k.workspace
       JOIN members m ON m.workspace = k.workspace AND m.sub = k.created_by AND m.role IN ('owner', 'admin')
       JOIN users u ON u.sub = k.created_by
       WHERE k.key_hash = ? AND k.revoked_at IS NULL AND (k.expires_at IS NULL OR k.expires_at > ?) AND u.blocked IS NULL`,
      keyHash, now,
    );
    if (!row) return null;
    const last = row.last_used_at as number | null;
    if (last === null || now - last >= PROVISION_USED_EVERY_S) this.#db.run("UPDATE provision_keys SET last_used_at = ? WHERE id = ?", now, row.id);
    return row;
  }

  verifyProvisionKey(keyHash: string): { key_id: string; name: string; prefix: string; workspace: string; workspace_name: string; expires_at: number | null } | null {
    const row = this.#provisionKey(keyHash);
    if (!row) return null;
    return { key_id: row.id as string, name: row.name as string, prefix: row.prefix as string, workspace: row.workspace as string, workspace_name: row.workspace_name as string, expires_at: (row.expires_at as number | null) ?? null };
  }

  /** One station's enrollment by a key (null: no working key), as its maker's 添加 station would make it. */
  async createProvisionedEnrollment(keyHash: string, name: unknown): Promise<{ workspace: string; token: string; expires_at: number } | null> {
    const row = this.#provisionKey(keyHash);
    if (!row) return null;
    const made = await this.enrollment(row.created_by as string, row.workspace as string, name, false);
    return { workspace: row.workspace as string, ...made };
  }

  #stationsFull(workspace: string): boolean {
    const stations = this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig IS NULL", workspace)!.n as number;
    return stations >= this.#host.stationCap(workspace);
  }

  #rigsFull(workspace: string): boolean {
    const rigs = this.#db.one("SELECT COUNT(*) AS n FROM station_members WHERE workspace = ? AND rig = 1", workspace)!.n as number;
    return rigs >= this.#host.rigCap(workspace);
  }

  /**
   * A station redeems an enrollment token. The caller has checked that the station holds the key for `station`.
   * Re-enrolling moves the station: it leaves every other workspace it is in. Joining (`join`, POST /v1/stations/join)
   * it stays in them and joins this one too; a station whose home is locked joins locked
   * workspaces only (an unlocked one's members are this cloud's word, which the home's lock took away). It pins each
   * locked workspace's lock there. `home` is the workspace it joined first, whose say goes for the machine.
   * `rig`: the machine enrolls as a rig, which a rig's token alone makes (a station's program from before rigs would
   * serve the workspace as a station under a rig's name) and no other does; a rig is in one workspace, so it never
   * joins. Its answer names its person (`rig`).
   */
  async enroll(token: string, station: string, version: string | null, join = false, locks = false, rig = false): Promise<{ workspace: string; workspace_name: string; name: string; home: string; rig?: { owner: string; owner_email: string; owner_name: string } }> {
    const hash = await digest(token);
    const row = this.#db.one("SELECT workspace, name, created_by, rig FROM enrollments WHERE token_hash = ? AND expires_at > ?", hash, nowSeconds());
    if (!row) fail(404, "enrollment_not_found");
    if ((row!.rig === 1) !== rig) fail(409, row!.rig === 1 ? "rig_enrollment" : "station_enrollment");
    const workspace = row!.workspace as string;
    // A token kept by a Directory from before #rigsGone took unused tokens must not bring a departed person's rig back.
    if (rig && !this.#db.one("SELECT 1 AS x FROM members WHERE workspace = ? AND sub = ?", workspace, row!.created_by)) fail(404, "enrollment_not_found");
    const was = this.#db.memberships(station);
    const member = was.includes(workspace);
    const existing = member ? this.#db.one("SELECT rig FROM station_members WHERE workspace = ? AND station = ?", workspace, station) : undefined;
    if (join && member && (existing?.rig === 1) !== rig) fail(409, row!.rig === 1 ? "rig_enrollment" : "station_enrollment");
    // Across a lock: any locked workspace into an unlocked workspace; or into a locked one, by a station that would not pin it.
    // A chain moved is on or off by its root's log, which this cloud never reads: into one as into a locked one; out
    // of one as the home, no refusal on a guess (the asker's own check comes first, the station's own after: it takes
    // no members of a workspace that is off while any workspace is on, station/src/cloud/state.ts `leftOut`).
    const anyLockedOn = was.some((w) => this.#host.locked(w) && !this.#host.moved(w));
    if (join && !member && was.length > 0 && (anyLockedOn ? !this.#host.locked(workspace) : this.#host.locked(workspace) && !locks)) fail(409, "locked_workspace");
    // Several tokens may be out at once: the last free place goes to the first redeemed.
    // Re-enrolling in the same workspace under the other mode counts toward that mode's cap.
    const sameKind = member && (existing?.rig === 1) === rig;
    if (!sameKind && (rig ? this.#rigsFull(workspace) : this.#stationsFull(workspace))) fail(429, rig ? "too_many_rigs" : "too_many_stations");
    const left = join ? [] : was.filter((w) => w !== workspace);
    // A whole station whose identity this cloud never enrolled before, enrolled by one who claimed a referral: the
    // claim counts (referrals.ts). Each identity is noted as enrolled for good, and the account as having begun.
    let raised: string[] = [];
    this.#db.ctx.storage.transactionSync(() => {
      const known = Boolean(this.#db.one("SELECT 1 AS x FROM enrolled_stations WHERE station = ?", station));
      if (!known) this.#db.run("INSERT INTO enrolled_stations (station, at) VALUES (?, ?)", station, nowSeconds());
      if (!rig) this.#db.run("UPDATE users SET first_station_at = COALESCE(first_station_at, ?) WHERE sub = ?", nowSeconds(), row!.created_by);
      this.#db.run("DELETE FROM enrollments WHERE token_hash = ?", hash);
      if (!rig) this.#host.managedEnrolled(hash, station);
      this.#db.run("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version", station, nowSeconds(), version);
      for (const other of left) this.#db.run("DELETE FROM station_members WHERE workspace = ? AND station = ?", other, station);
      if (join && member) this.#db.run("UPDATE station_members SET name = ? WHERE workspace = ? AND station = ?", row!.name, workspace, station);
      else {
        // Enrolled again where it is (moving), it keeps its emoji and icon there.
        this.#db.run(`INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (workspace, station) DO UPDATE SET name = excluded.name, enrolled_at = excluded.enrolled_at, enrolled_by = excluded.enrolled_by, rig = excluded.rig`,
          workspace, station, row!.name, nowSeconds(), row!.created_by, rig ? 1 : null);
      }
      if (!rig && was.length === 0 && !known) raised = this.#host.activateReferral(row!.created_by as string, station);
    });
    if (raised.length > 0) {
      this.#host.tell(raised, LIST);
      this.#host.adminChanged("users", "workspaces");
    }
    const w = this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace)!;
    const now = this.#db.memberships(station);
    const home = now[0]!;
    const shared = was.length > 1 || now.length > 1;
    // Already connected (re-enrolled while running): deliver its new state before notifying peer workspaces so a
    // peer refresh reads the updated station state.
    this.#host.sendState(station, left.length > 0 || was.length > 0);
    // Newly sharing `workspace` with its members: wake any already-kept personal locks on an open presence socket.
    if (!member) this.#host.wakePersonLocks([station], this.#db.members(workspace));
    const owner = rig ? this.#db.one("SELECT email, name FROM users WHERE sub = ?", row!.created_by) : undefined;
    await this.#host.delivered();
    // A pure rig enrollment/rename does not change the workspace's full-station roster (`peers`), and rigs receive no
    // `rigs` list in their state frames; notify full stations only (the enrolling rig got `sendState(station)` above).
    const rigOnlyChange = rig && (!member || existing?.rig === 1);
    const after = this.#db.memberships(station);
    this.#host.changed(workspace, true, [], null, rigOnlyChange ? "full" : "all", shared);
    for (const other of left) this.#host.changed(other, true, [], null, "all", shared);
    const notified = new Set<string>([workspace, ...left]);
    if (join && was.length > 0 && home !== was[0] && was[0] !== workspace && after.includes(was[0]!)) {
      this.#host.changed(was[0]!, true, [], null, "all", shared);
      notified.add(was[0]!);
    }
    for (const other of after) {
      if (!notified.has(other)) this.#host.changed(other, false, [], null, "none", true);
    }
    return {
      workspace, workspace_name: w.name as string, name: row!.name as string, home,
      ...(rig ? { rig: { owner: row!.created_by as string, owner_email: (owner?.email as string | undefined) ?? "", owner_name: (owner?.name as string | undefined) ?? "" } } : {}),
    };
  }

  /** A new name, a new emoji, a new icon (null or "" takes either away), or several; what is not given stays. */
  updateStation(sub: string, workspace: string, station: string, input: { name?: unknown; emoji?: unknown; icon?: unknown }): WorkspaceView {
    if (!MANAGERS.includes(this.#db.role(sub, workspace)) && !this.#db.one("SELECT 1 AS x FROM station_members WHERE station = ? AND workspace = ? AND rig = 1 AND enrolled_by = ?", station, workspace, sub)) fail(403, "forbidden");
    const name = input.name === undefined ? undefined : cleanName(input.name) ?? fail(400, "invalid_name");
    const emoji = input.emoji === undefined ? undefined : input.emoji === null || input.emoji === "" ? null : cleanEmoji(input.emoji) ?? fail(400, "invalid_emoji");
    const icon = input.icon === undefined ? undefined : input.icon === null || input.icon === "" ? null : cleanIcon(input.icon, publicOrigins(this.#db.env)) ?? fail(400, "invalid_icon");
    if (name === undefined && emoji === undefined && icon === undefined) fail(400, "invalid_name");
    const existing = this.#db.one("SELECT rig FROM station_members WHERE station = ? AND workspace = ?", station, workspace);
    if (name !== undefined) this.#db.run("UPDATE station_members SET name = ? WHERE station = ? AND workspace = ?", name, station, workspace);
    if (emoji !== undefined) this.#db.run("UPDATE station_members SET emoji = ? WHERE station = ? AND workspace = ?", emoji, station, workspace);
    if (icon !== undefined) this.#db.run("UPDATE station_members SET icon = ? WHERE station = ? AND workspace = ?", icon, station, workspace);
    const kept = this.#host.changed(workspace, false, [], null, existing?.rig === 1 ? "full" : "all");
    if (name !== undefined) this.#host.sendState(station);
    return this.#host.view(sub, workspace, kept);
  }

  /**
   * What a station is here: a whole one (`full`), or one that only runs tasks (`tasks`: a rig). A whole station the
   * member who added it (`enrolled_by`) or any workspace owner or admin may make one that runs tasks, and it is the
   * one who did it's then (`enrolled_by` becomes them). A rig is whose it is: an existing one is never taken over, and
   * only that person makes it whole again, and only where they manage the workspace, as a member adds no whole
   * station. The machine itself becomes it only by what that person's device asked of it (tasks) or they signed
   * (full), which the app brings it first: this lists it so. A station in several workspaces stays whole (a rig is in
   * one), and a workspace keeps one whole station at least.
   */
  async setStationMode(sub: string, workspace: string, station: string, mode: unknown): Promise<WorkspaceView> {
    const role = this.#db.role(sub, workspace);
    if (mode !== "full" && mode !== "tasks") fail(400, "invalid_name");
    const row = this.#db.one("SELECT rig, enrolled_by FROM station_members WHERE station = ? AND workspace = ?", station, workspace) ?? fail(404, "station_not_found");
    if ((row.rig === 1) !== (mode === "tasks")) {
      const oldMemberships = this.#db.memberships(station);
      const oldHome = oldMemberships[0];
      const mine = row.enrolled_by === sub;
      if (mode === "tasks") {
        if (!mine && !MANAGERS.includes(role)) fail(403, "forbidden");
        if (!this.#db.one("SELECT 1 AS x FROM station_members WHERE workspace = ? AND rig IS NULL AND station != ?", workspace, station)) fail(409, "last_station");
        // Demoting a locked home workspace to tasks-only would promote another full workspace to home; refuse if that
        // successor workspace is unlocked (a locked station's `succeed()` refuses an unpinned home and would split-brain).
        if (oldHome === workspace && this.#host.locked(oldHome) && !this.#host.moved(oldHome)) {
          const nextHome = this.#db.one("SELECT workspace FROM station_members WHERE station = ? AND workspace != ? AND rig IS NULL ORDER BY enrolled_at, rowid LIMIT 1", station, workspace)?.workspace as string | undefined;
          if (nextHome !== undefined && !this.#host.locked(nextHome)) fail(409, "locked_workspace");
        }
        if (this.#rigsFull(workspace)) fail(429, "too_many_rigs");
        // Theirs already, or (an owner's or admin's doing) theirs now: the rig's owner is who made it one.
        this.#db.run("UPDATE station_members SET rig = 1, enrolled_by = ? WHERE station = ? AND workspace = ?", sub, station, workspace);
      } else {
        if (!mine || !MANAGERS.includes(role)) fail(403, "forbidden");
        if (this.#stationsFull(workspace)) fail(429, "too_many_stations");
        this.#db.run("UPDATE station_members SET rig = NULL WHERE station = ? AND workspace = ?", station, workspace);
      }
      // Deliver urgent state to the station BEFORE queueing workspace / peer notifications so a peer client's
      // `GET /workspaces` refresh reads the station after the mode transition has been delivered.
      this.#host.sendState(station, true);
      await this.#host.delivered();
      const afterMemberships = this.#db.memberships(station);
      const newHome = afterMemberships[0];
      const shared = oldMemberships.length > 1 || afterMemberships.length > 1;
      this.#host.changed(workspace, true, [], null, "all", shared);
      const notified = new Set<string>([workspace]);
      if (newHome !== oldHome) {
        if (oldHome && oldHome !== workspace && afterMemberships.includes(oldHome)) {
          this.#host.changed(oldHome, true, [], null, "all", shared);
          notified.add(oldHome);
        }
        if (newHome && newHome !== workspace && afterMemberships.includes(newHome)) {
          this.#host.changed(newHome, true, [], null, "all", shared);
          notified.add(newHome);
        }
      }
      for (const other of afterMemberships) {
        if (!notified.has(other)) this.#host.changed(other, false, [], null, "none", true);
      }
    }
    return this.#host.view(sub, workspace);
  }

  /**
   * Takes a station out of this workspace only; it stays in the others it is in. A rig: its person may too. `gone`: a
   * managed station whose sandbox its provider already deleted (directory/l4es.ts `deleted`), let go whatever the lock
   * says (it can never come back to say otherwise).
   */
  async removeStation(sub: string, workspace: string, station: string, gone = false): Promise<void> {
    const mine = this.#db.role(sub, workspace);
    const row = this.#db.one("SELECT rig, enrolled_by FROM station_members WHERE station = ? AND workspace = ?", station, workspace);
    if (!MANAGERS.includes(mine) && !(row?.rig === 1 && row.enrolled_by === sub)) fail(403, "forbidden");
    const was = this.#db.memberships(station);
    const home = was[0];
    if (!row) return;
    // (a whole station a linear lock on holds is taken out of it first, by a manager's device there: else the cloud's
    // list would part from the lock's; a rig is no station of the lock)
    if (!gone && row.rig !== 1 && this.#host.lockStations(workspace)?.has(station)) fail(409, "lock_station_required");
    const shared = was.length > 1;
    this.#db.run("DELETE FROM station_members WHERE station = ? AND workspace = ?", station, workspace);
    const now = this.#db.memberships(station);
    if (now.length === 0) {
      this.#db.run("DELETE FROM stations WHERE id = ?", station);
      this.#host.disconnect(station);
    } else {
      // Until it hears it, it takes that workspace's members still.
      this.#host.sendState(station, true);
    }
    await this.#host.delivered();
    this.#host.changed(workspace, true, [], null, row.rig === 1 ? "full" : "all", shared);
    const after = this.#db.memberships(station);
    if (after.length > 0) {
      const promoted = after[0] !== home ? after[0]! : null;
      if (promoted) this.#host.changed(promoted, true, [], null, "all", true);
      for (const other of after) {
        if (other !== promoted) this.#host.changed(other, false, [], null, "none", true);
      }
    }
  }

  /**
   * A station has left a workspace (its row gone already; `home` its home before): in none now, it is let go (4004, as
   * when a station was in one); else it hears where it is now, and, its home gone, the workspace taking over (whose
   * views now name it home) is changed too.
   */
  left(station: string, home: string): void {
    const now = this.#db.memberships(station);
    if (now.length === 0) {
      this.#db.run("DELETE FROM stations WHERE id = ?", station);
      this.#host.disconnect(station);
      return;
    }
    const promoted = now[0] !== home ? now[0]! : null;
    if (promoted) this.#host.changed(promoted, true, [], null, "all", true);
    for (const other of now) {
      if (other !== promoted) this.#host.changed(other, false, [], null, "none", true);
    }
    // Until it hears it, it takes that workspace's members still.
    this.#host.sendState(station, true);
  }

  /** Whether a station is enrolled (in some workspace). */
  isStation(station: string): boolean {
    return this.#db.one("SELECT 1 AS found FROM station_members WHERE station = ?", station) !== undefined;
  }

  // ── what a station's own object asks (station.ts) ──────────────────────

  /**
   * A station's presence socket opens on its object: when it was here noted, it is live, and what to tell it (`frame`,
   * null for one in no workspace, which is turned away).
   */
  stationConnected(station: string, version: string | null): { frame: string | null; gen: number } {
    if (this.#db.memberships(station).length === 0) return { frame: null, gen: 0 };
    this.#db.run("UPDATE stations SET last_seen = ?, version = COALESCE(?, version) WHERE id = ?", nowSeconds(), version, station);
    return { frame: this.#host.frame(station), gen: this.#host.opened("station", station) };
  }

  /** What a station is told as it changed: its state frame, null in no workspace now (it is let go). */
  stationState(station: string): string | null {
    return this.#host.frame(station);
  }

  /** A station's presence socket, opened as `gen`, closed or went silent on its object: when it was here. */
  stationLeft(station: string, gen: number): void {
    this.#db.run("UPDATE stations SET last_seen = ? WHERE id = ?", nowSeconds(), station);
    this.#db.run("DELETE FROM live WHERE kind = 'station' AND key = ? AND gen = ?", station, gen);
  }

  /** What a station said on its socket (on its object), and the frames that answer it. */
  async stationSaid(station: string, message: string): Promise<string[]> {
    const out: string[] = [];
    await this.#host.said(station, message, (frame) => out.push(frame));
    return out;
  }

  /** Synchronously validates and returns authorized `person_lock.get` asks for `Station` DO independent fan-out. */
  stationPersonLockAsks(station: string, message: string) {
    return this.#host.authorizePersonLockAsks(station, message);
  }

  /** A mstill.fail's role, which its credential names (grants.ts). */
  memberRole(sub: string, workspace: string): Role {
    return this.#db.role(sub, workspace);
  }

  // ── revocations ─────────────────────────────────────────────────────────
  // A mstill.fail's credential lasts 30 days and stations check it offline, so what takes one back is told to them: every
  // credential of an account (`sub`) or of a sign-in session (`sid`) issued up to `at` is refused from then on. Each
  // station hears it at once if connected, and all of its workspaces' (of the last 31 days) when it connects.

  /** Takes back an account's credentials in a workspace, or one session's. */
  revoke(workspace: string, kind: "sub" | "sid", id: string): void {
    const at = nowSeconds();
    this.#db.run("INSERT INTO revocations (workspace, kind, id, at) VALUES (?, ?, ?, ?) ON CONFLICT (workspace, kind, id) DO UPDATE SET at = excluded.at", workspace, kind, id, at);
    this.#db.run("DELETE FROM revocations WHERE at < ?", at - REVOCATION_DAYS * 86400);
    // Which workspace's: a station in several takes it back there alone (one from before them reads no such field).
    const frame = JSON.stringify({ type: "revoke", kind, id, at, workspace });
    for (const station of this.#db.stationsIn(workspace)) {
      this.#host.deliver("station", station, { frames: [frame] }, { urgent: true });
      for (const ws of this.#host.presence(station)) {
        try {
          ws.send(frame);
        } catch {
          // Closing already: it hears all of them when it connects again.
        }
      }
    }
  }

  /** Sessions signed out (all of an account's with none named): their credentials go, in every workspace of the account. */
  async revokeSessions(sub: string, sids: string[] | null): Promise<void> {
    for (const ws of this.#db.ctx.getWebSockets(`sub:${sub}`)) {
      const { sid } = ws.deserializeAttachment() as { sid?: string };
      if (ws.readyState === WebSocket.OPEN && (sids === null || sid === undefined || sids.includes(sid))) ws.close(1008, "session ended");
    }
    if (sids === null) this.#db.run("DELETE FROM push WHERE sub = ?", sub);
    else for (const sid of sids) this.#db.run("DELETE FROM push WHERE sub = ? AND sid = ?", sub, sid);
    for (const row of this.#db.rows("SELECT workspace FROM members WHERE sub = ?", sub)) {
      const workspace = row.workspace as string;
      if (sids === null) this.revoke(workspace, "sub", sub);
      else for (const sid of sids) this.revoke(workspace, "sid", sid);
    }
    await this.#host.delivered();
  }

  // ── push registrations ──────────────────────────
  // A device's push subscription (Web Push) or token (FCM, APNs) is registered with each account signed in on it, one row
  // each, which belongs to the sign-in session that registered it last; signing that session out takes it
  // (revokeSessions).

  /** Registers a device's push subscription or token to an account's session (moving it there from the account's other). */
  registerPush(sub: string, sid: string, device: PushDevice, lang: Lang = "zh", shows: Shows | null = null): void {
    const [column, value] = device.kind === "web" ? ["endpoint", device.endpoint] : ["token", device.token];
    this.#db.run(`DELETE FROM push WHERE sub = ? AND ${column} = ?`, sub, value);
    const said = shows ? JSON.stringify(shows) : null;
    if (device.kind === "web") {
      this.#db.run("INSERT INTO push (id, sub, sid, kind, endpoint, p256dh, auth, created, lang, shows) VALUES (?, ?, ?, 'web', ?, ?, ?, ?, ?, ?)", ulid(), sub, sid, device.endpoint, device.p256dh, device.auth, nowSeconds(), lang, said);
    } else if (device.kind === "apns") {
      this.#db.run("INSERT INTO push (id, sub, sid, kind, token, sandbox, created, lang, shows) VALUES (?, ?, ?, 'apns', ?, ?, ?, ?, ?)", ulid(), sub, sid, device.token, device.sandbox ? 1 : 0, nowSeconds(), lang, said);
    } else {
      this.#db.run("INSERT INTO push (id, sub, sid, kind, token, created, lang, shows) VALUES (?, ?, ?, 'fcm', ?, ?, ?, ?)", ulid(), sub, sid, device.token, nowSeconds(), lang, said);
    }
    // An account's oldest go past a few dozen devices.
    this.#db.run("DELETE FROM push WHERE sub = ? AND id NOT IN (SELECT id FROM push WHERE sub = ? ORDER BY id DESC LIMIT ?)", sub, sub, LIMITS.pushPerUser);
  }

  /** Takes a device's registration off an account (another account's is left alone). */
  unregisterPush(sub: string, device: { endpoint: string } | { token: string }): void {
    if ("endpoint" in device) this.#db.run("DELETE FROM push WHERE sub = ? AND endpoint = ?", sub, device.endpoint);
    else this.#db.run("DELETE FROM push WHERE sub = ? AND token = ?", sub, device.token);
  }

  /** The credential that took each of these tokens (push.ts), kept with their registrations. */
  pushApps(took: { token: string; app: string }[]): void {
    for (const { token, app } of took) this.#db.run("UPDATE push SET app = ? WHERE token = ?", app, token);
  }

  /** Devices whose push service said they are gone: their registrations with every account. */
  dropPush(devices: PushDevice[]): void {
    for (const device of devices) {
      if (device.kind === "web") this.#db.run("DELETE FROM push WHERE endpoint = ?", device.endpoint);
      else this.#db.run("DELETE FROM push WHERE token = ?", device.token);
    }
  }

  /**
   * Where a station's notices go: the workspace they are of (`wanted`, else the station's home), and for each email
   * (lowercased) the registrations of the workspace's members signed in with it. When `includeManagers` is true, also
   * returns push registrations of workspace owners and admins. Null for a station not in it.
   */
  pushTargets(station: string, emails: string[], wanted: string | null = null, includeManagers = false): { workspace: string; devices: Record<string, PushRegistration[]>; managers?: PushRegistration[] } | null {
    const memberships = this.#db.memberships(station);
    const workspace = wanted ?? memberships[0];
    if (!workspace || !memberships.includes(workspace)) return null;
    const registration = pushRegistration;
    const devices: Record<string, PushRegistration[]> = {};
    if (emails.length > 0) this.#db.lowerEmails();
    for (const email of new Set(emails.map((e) => e.toLowerCase()))) {
      devices[email] = this.#db.rows(
        `SELECT p.id, p.kind, p.endpoint, p.p256dh, p.auth, p.token, p.sandbox, p.lang, p.shows, p.app FROM push p JOIN users u ON u.sub = p.sub JOIN members m ON m.sub = p.sub AND m.workspace = ?
         WHERE u.email_lower = ? ORDER BY p.id LIMIT ?`,
        workspace, email, LIMITS.pushPerUser,
      ).map(registration);
    }
    const managers = includeManagers
      ? this.#db.rows(
          `SELECT p.id, p.kind, p.endpoint, p.p256dh, p.auth, p.token, p.sandbox, p.lang, p.shows, p.app FROM push p JOIN members m ON m.sub = p.sub AND m.workspace = ?
           WHERE m.role IN ('owner', 'admin') ORDER BY p.id LIMIT ?`,
          workspace, 200,
        ).map(registration)
      : undefined;
    return { workspace, devices, ...(includeManagers ? { managers } : {}) };
  }
}

/** A row of `push` (its columns as `PUSH_COLUMNS` reads them) as a registration to push to. */
export function pushRegistration(r: Record<string, unknown>): PushRegistration {
  const lang = langOf(r.lang as string | null);
  const shows = typeof r.shows === "string" ? showsOf(JSON.parse(r.shows) as Record<string, unknown>) : null;
  const id = r.id as string;
  if (r.kind === "web") return { id, lang, shows, kind: "web", endpoint: r.endpoint as string, p256dh: r.p256dh as string, auth: r.auth as string };
  const app = typeof r.app === "string" ? { app: r.app } : {};
  if (r.kind === "apns") return { id, lang, shows, kind: "apns", token: r.token as string, sandbox: r.sandbox === 1, ...app };
  return { id, lang, shows, kind: "fcm", token: r.token as string, ...app };
}

/** The columns of `push` a registration is made of (`pushRegistration`), as `p`. */
export const PUSH_COLUMNS = "p.id, p.kind, p.endpoint, p.p256dh, p.auth, p.token, p.sandbox, p.lang, p.shows, p.app";

function provisionView(r: Row): ProvisionKeyView {
  return {
    id: r.id as string,
    workspace: r.workspace as string,
    name: r.name as string,
    prefix: r.prefix as string,
    created_by: r.created_by as string,
    created_at: r.created_at as number,
    expires_at: (r.expires_at as number | null) ?? null,
    last_used_at: (r.last_used_at as number | null) ?? null,
    revoked_at: (r.revoked_at as number | null) ?? null,
  };
}
