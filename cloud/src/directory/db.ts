import type { DirectoryCompute } from "./l4es";
import { nowSeconds } from "../auth";
import type { Env } from "../env";
import type { MeshRelay } from "../mesh-relay-registry";
import { ownRelay, type Relays } from "../relays";
import type { AccountEvent, AdminList, InviteCodeView, LockHead, RigView, Role, StationEvent, StationMembershipItem, StationMembershipsEntry, StationView, WorkspaceOwnerView, WorkspaceView } from "../types";
import { ROLES, fail, type AccountCaps, type AddedMail, type ChangedView, type Delivery, type Row } from "./types";

// Only the admin list spans workspaces. Keep the equality visible to SQLite so it can seek by (workspace, station).
/** Of every workspace (null), of one, or of those listed (the console's page of them: one bound for any number). */
function stationScope(workspace: string | readonly string[] | null) {
  if (workspace === null) return { sql: "", args: [] };
  if (typeof workspace === "string") return { sql: " AND m.workspace = ?", args: [workspace] };
  return { sql: " AND m.workspace IN (SELECT value FROM json_each(?))", args: [JSON.stringify(workspace)] };
}

/** The read of DirectoryDb `stationViews` (its plan held by test/admin-scale.test.ts). */
export function stationViewsQuery(workspace: string | readonly string[] | null): [string, SqlStorageValue[]] {
  const scope = stationScope(workspace);
  // With many equal enrollment times, SQLite can otherwise scan and sort the whole index for each row.
  return [`SELECT m.workspace, m.station AS id, m.name, m.emoji, m.icon, m.enrolled_at, m.enrolled_by, s.last_seen, s.version,
      m.rowid <> (SELECT o.rowid FROM station_members o INDEXED BY station_members_whole_by_station
        WHERE o.station = m.station AND o.rig IS NULL ORDER BY o.enrolled_at, o.rowid LIMIT 1) AS joined
    FROM station_members m LEFT JOIN stations s ON s.id = m.station
    WHERE m.rig IS NULL${scope.sql} ORDER BY m.enrolled_at, m.rowid`, scope.args];
}

/** Rows SQLite returned to this isolate's Directory so far, into JavaScript (test/admin-scale.test.ts holds the
 * console's reads to a page's worth by it: no table brought back whole; what SQLite reads within a query is not counted). */
export const rowsRead = { n: 0 };

/** Shared SQLite access and read-only queries used across directory domain modules. */
export class DirectoryDb {
  readonly ctx: DurableObjectState;
  readonly env: Env;
  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  rows(query: string, ...args: SqlStorageValue[]): Row[] {
    const rows = this.ctx.storage.sql.exec(query, ...args).toArray() as Row[];
    rowsRead.n += rows.length;
    return rows;
  }

  one(query: string, ...args: SqlStorageValue[]): Row | undefined {
    return this.rows(query, ...args)[0];
  }

  run(query: string, ...args: SqlStorageValue[]): void {
    this.ctx.storage.sql.exec(query, ...args);
  }

  /** The caller's role in a workspace; fails unless it has one of `allowed`. */
  role(sub: string, workspace: string, allowed: readonly Role[] = ROLES): Role {
    const row = this.one("SELECT role FROM members WHERE workspace = ? AND sub = ?", workspace, sub);
    if (!row) fail(404, "workspace_not_found");
    const role = row!.role as Role;
    if (!allowed.includes(role)) fail(403, "forbidden");
    return role;
  }

  members(workspace: string): string[] {
    return this.rows("SELECT sub FROM members WHERE workspace = ?", workspace).map((r) => r.sub as string);
  }

  /** The stations in a workspace, its rigs among them (each holds a presence socket and is told its state). */
  stationsIn(workspace: string): string[] {
    return this.rows("SELECT station FROM station_members WHERE workspace = ?", workspace).map((r) => r.station as string);
  }

  /** Only the full stations in a workspace (excluding tasks-only rigs, whose state frames carry no `rigs` list). */
  fullStationsIn(workspace: string): string[] {
    return this.rows("SELECT station FROM station_members WHERE workspace = ? AND rig IS NULL", workspace).map((r) => r.station as string);
  }

  /** The workspaces a station is in, its home first: the earliest full workspace, or earliest rig workspace if rig-only. */
  memberships(station: string): string[] {
    return this.rows("SELECT workspace FROM station_members WHERE station = ? ORDER BY (rig IS NOT NULL), enrolled_at, rowid", station).map((r) => r.workspace as string);
  }

  /** Other workspaces that share at least one station (full or rig) with `workspace`. */
  peerWorkspaces(workspace: string): string[] {
    return this.rows(
      `SELECT DISTINCT m2.workspace FROM station_members m1
       JOIN station_members m2 ON m2.station = m1.station
       WHERE m1.workspace = ? AND m2.workspace != ?`,
      workspace,
      workspace,
    ).map((r) => r.workspace as string);
  }

  /**
   * For every station (full or rig) in `workspace` that is shared with at least one other workspace, every workspace it
   * belongs to (home first) with its name and owners (omitting peer marks, IDs, modes, aliases, and single-workspace
   * stations to keep `WorkspaceView` compact and privacy-scoped).
   */
  stationMemberships(workspace: string): StationMembershipsEntry[] {
    const rows = this.rows(
      `SELECT m2.station, m2.workspace, w.name AS workspace_name
       FROM station_members m1
       JOIN station_members m2 ON m2.station = m1.station
       JOIN workspaces w ON w.id = m2.workspace
       WHERE m1.workspace = ?
         AND EXISTS (
           SELECT 1 FROM station_members m3
           WHERE m3.station = m1.station AND m3.workspace != m1.workspace
         )
       ORDER BY m1.enrolled_at, m1.rowid, (m2.rig IS NOT NULL), m2.enrolled_at, m2.rowid`,
      workspace,
    );
    if (rows.length === 0) return [];
    // Single fixed-parameter join (never binds one placeholder per workspace, avoiding DO SQL's 100-parameter cap).
    const ownerRows = this.rows(
      `SELECT mem.workspace, COALESCE(u.name, '') AS name, COALESCE(u.email, '') AS email
       FROM members mem
       LEFT JOIN users u ON u.sub = mem.sub
       WHERE mem.role = 'owner'
         AND mem.workspace IN (
           SELECT DISTINCT m2.workspace
           FROM station_members m1
           JOIN station_members m2 ON m2.station = m1.station
           WHERE m1.workspace = ?
             AND EXISTS (
               SELECT 1 FROM station_members m3
               WHERE m3.station = m1.station AND m3.workspace != m1.workspace
             )
         )
       ORDER BY mem.added_at, mem.sub`,
      workspace,
    );
    const ownersByWs = new Map<string, WorkspaceOwnerView[]>();
    for (const r of ownerRows) {
      const ws = r.workspace as string;
      const list = ownersByWs.get(ws) ?? [];
      list.push({ name: r.name as string, email: r.email as string });
      ownersByWs.set(ws, list);
    }
    const byStation = new Map<string, StationMembershipItem[]>();
    for (const r of rows) {
      const station = r.station as string;
      const list = byStation.get(station) ?? [];
      const ws = r.workspace as string;
      list.push({
        workspace_name: r.workspace_name as string,
        home: list.length === 0,
        ...(ws === workspace ? { here: true as const } : {}),
        owners: ownersByWs.get(ws) ?? [],
      });
      byStation.set(station, list);
    }
    return [...byStation.entries()].map(([id, workspaces]) => ({ id, workspaces }));
  }

  /**
   * Each account's email lowered as JavaScript lowers it (`email_lower`), where it is not yet: accounts from before the
   * column, or put in another way (a move's import, a test's rows). Accounts are found by email along `email_lower`
   * alone (SQLite's lower() lowers ASCII alone, and an index on it is one more to write), so every such read runs this
   * first: read of those not lowered alone (their own index), nothing once done.
   */
  lowerEmails(): void {
    for (const r of this.rows("SELECT sub, email FROM users INDEXED BY users_email_lower_null WHERE email_lower IS NULL")) {
      this.run("UPDATE users SET email_lower = ? WHERE sub = ?", String(r.email).toLowerCase(), r.sub);
    }
  }

  /** Accounts signed in with this email (invitations are addressed by email). */
  byEmail(email: string | null): string[] {
    if (!email) return [];
    this.lowerEmails();
    return this.rows("SELECT sub FROM users WHERE email_lower = ?", email.toLowerCase()).map((r) => r.sub as string);
  }

  /** Accounts with an open invitation to this workspace; they see its name. */
  invitees(workspace: string): string[] {
    this.lowerEmails();
    return this.rows("SELECT u.sub FROM invitations i JOIN users u ON u.email_lower = i.email WHERE i.workspace = ? AND i.expires_at > ?", workspace, nowSeconds()).map((r) => r.sub as string);
  }

  /**
   * The stations of a workspace (of every workspace, grouped by the caller, without one), as its views list them: named
   * there, `joined` where it is not the station's home (a station in one workspace says nothing of it).
   */
  stationViews(workspace: string | readonly string[] | null): (StationView & { workspace: string })[] {
    const [sql, args] = stationViewsQuery(workspace);
    return this.rows(sql, ...args)
      .map(({ joined, ...row }) => ({ ...row, ...(joined ? { joined: true } : {}) })) as unknown as (StationView & { workspace: string })[];
  }

  /** A workspace's rigs as its stations are told them (`rigs`); nothing said with none, as before there were any. */
  rigsTold(workspace: string): { rigs?: Pick<RigView, "id" | "name" | "owner" | "owner_email" | "owner_name" | "version">[] } {
    const rigs = this.rigViews(workspace).map(({ id, name, owner, owner_email, owner_name, version }) => ({ id, name, owner, owner_email, owner_name, version }));
    return rigs.length ? { rigs } : {};
  }

  /** The rigs of a workspace (of every workspace, grouped by the caller, without one), each with its person (who added it). */
  rigViews(workspace: string | readonly string[] | null): RigView[] {
    const scope = stationScope(workspace);
    const rows = this.rows(`SELECT m.workspace, m.station AS id, m.name, m.enrolled_at, m.enrolled_by AS owner, COALESCE(u.email, '') AS owner_email, COALESCE(u.name, '') AS owner_name, s.last_seen, s.version
      FROM station_members m LEFT JOIN stations s ON s.id = m.station LEFT JOIN users u ON u.sub = m.enrolled_by
      WHERE m.rig = 1${scope.sql} ORDER BY m.enrolled_at, m.rowid`, ...scope.args);
    return (typeof workspace !== "string" ? rows : rows.map(({ workspace: _, ...rig }) => rig)) as unknown as RigView[];
  }

  meshRelays(): MeshRelay[] {
    return this.rows("SELECT node, name, generation, revision, address FROM mesh_relays WHERE revoked = 0 ORDER BY node").map((row) => ({
      node: row.node as string, name: row.name as string, generation: row.generation as number,
      revision: row.revision as number, address: JSON.parse(row.address as string),
    }));
  }

  /** The relays as this cloud has them: its own, and its list in the order its relays were put on it. */
  relays(mesh: MeshRelay[] = this.meshRelays()): Relays {
    const listed = this.rows("SELECT url, name, target, quarantined_at FROM relays ORDER BY added_at, rowid").map((r) => ({
      url: r.url as string,
      name: r.name as string,
      target: (r.target as string | null) ?? null,
      ...(r.quarantined_at !== null ? { quarantined: true } : {}),
    }));
    return { own: ownRelay(this.env), listed, mesh };
  }
}

/** Cross-domain callbacks wired by `Directory` so domain modules stay acyclic. */
export interface DirectoryHost {
  tell(subs: Iterable<string>, ...events: AccountEvent[]): void;
  tellEphemeral(subs: Iterable<string>, ...events: AccountEvent[]): void;
  tellAll(event: AccountEvent, station: StationEvent | null, how?: { ephemeral?: boolean }): void;
  tellStations(event: StationEvent): void;
  sendPrimaryAccount(sub: string, event: AccountEvent): void;
  deliver(kind: "account" | "station", key: string, body: Delivery, how?: { urgent?: boolean; always?: boolean }): void;
  delivered(): Promise<void>;
  send(kind: "account" | "station", key: string, body: Delivery): Promise<{ live: boolean }>;
  opened(kind: "account" | "station", key: string): number;
  presence(station: string): WebSocket[];
  sendState(station: string, urgent?: boolean): void;
  disconnect(station: string): void;
  frame(station: string): string | null;
  said(station: string, message: string, send: (frame: string) => void): Promise<void>;
  authorizePersonLockAsks(station: string, raw: string): import("./types").PersonLockAsk[];
  wakePersonLocks(stations: Iterable<string>, subs: Iterable<string>): void;
  adminChanged(...lists: AdminList[]): void;
  recordAuditRow(actor: string, action: string, target?: string, detail?: string): { at: number; target: string; detail: string };
  emitAudit(actor: string, action: string, target: string, detail: string, at: number): void;
  revokeAdminKeysOf(sub: string): number;
  adminSubs(): string[];
  betaTold(sub: string): void;
  setBeta(sub: string, on: boolean): { sub: string; beta: boolean };
  setMayCreate(sub: string, on: boolean): { sub: string; may_create: boolean };
  inviteCodes(usedBy?: string | null, codes?: readonly string[] | null): InviteCodeView[];
  keepCounts(force?: boolean): void;
  changed(workspace: string, list: boolean, also?: Iterable<string>, only?: "lock" | "requests" | null, stations?: "all" | "full" | "none", membershipsChanged?: boolean): ChangedView | null;
  notifyStationPeers(workspace: string, skip?: Iterable<string>): void;
  view(sub: string, id: string, kept?: ChangedView | null, includeMemberships?: boolean): WorkspaceView;
  /** `force`: its serverless stations' records go with it (directory/l4es.ts `managedGuard`). */
  removeWorkspace(id: string, force?: boolean): void;
  standard(sub: string): boolean;
  accountCaps(sub: string, admin: boolean): AccountCaps;
  activateReferral(invitee: string, station: string): string[];
  forgetReferrals(sub: string): void;
  memberCap(workspace: string): number;
  stationCap(workspace: string): number;
  rigCap(workspace: string): number;
  seats(workspace: string, invited?: boolean): number;
  addEmails(by: string, workspace: string, role: Role, wanted: string[]): { joined: string[]; added: string[]; already: string[]; view: ChangedView | null };
  addEmailsTx(by: string, workspace: string, role: Role, wanted: string[]): { joined: string[]; joinedSubs: string[]; added: string[]; already: string[] };
  notifyEmailsAdded(workspace: string, role: Role, joined: string[], joinedSubs: string[]): ChangedView | null;
  toMail(by: string, workspace: string, joined: string[], added: string[], already: string[], reportsSent: boolean): AddedMail;
  forgetMailRetry(workspace: string, email: string): void;
  enrollment(sub: string, workspace: string, name: unknown, rig?: boolean): Promise<{ token: string; expires_at: number }>;
  left(station: string, home: string): void;
  rigsGone(workspace: string, sub: string): boolean;
  isStation(station: string): boolean;
  revoke(workspace: string, kind: "sub" | "sid", id: string): void;
  meshRelays(): MeshRelay[];
  lockHead(workspace: string): LockHead | null;
  locked(workspace: string): boolean;
  moved(workspace: string): boolean;
  lockAllowsStation(workspace: string, station: string): boolean;
  /** A linear lock on now: its members' roles (`pending:<email>` too); null where none is on or the chain moved. */
  lockMembers(workspace: string): Map<string, Role> | null;
  /** A linear lock on now: its stations; null where none is on or the chain moved. */
  lockStations(workspace: string): Set<string> | null;
  lockRequestCount(workspace: string, sub: string, role: Role): number;
  lockTurnedOff(workspace: string, genesis: string, after: number): unknown[];
  lockAfter(workspace: string, after: number): unknown[];
  appendLockInternal(workspace: string, raw: unknown): Promise<LockHead | null>;
  stationSeesSub(station: string, sub: string, workspace?: string): boolean;
  resetFixesMarked(): void;
  resetDevicesSeen(of?: { workspace: string } | { sub: string }): void;
  flushDevices(force?: boolean): void;
  hubUrlFor(hubEnabled: unknown): string | undefined;
  /** Turns Hub on for a workspace (hub.ts `setWorkspaceHub`), as a managed station needs it to be woken. */
  enableHub(workspace: string): void;
  /** A station enrolled with a managed station's enrollment (`token_hash`): directory/l4es.ts `enrolled`. */
  managedEnrolled(enrollment: string, station: string): void;
  managedWakeTarget(workspace: string, station: string): ReturnType<DirectoryCompute["wakeTarget"]>;
  stationHubFor(rows: ReadonlyArray<{ workspace: unknown; rig: unknown; hub_enabled: unknown }>): { url: string; workspaces: string[] } | null;
}
