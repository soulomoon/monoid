import { nowSeconds } from "../auth";
import { verifyKeySignature } from "../grants";
import { advanceLock, asEntry, extendLock, fold, LockAppendRefused, LockRuleError, releaseLock, lockResetMessage, parseLockResetReceipt, shortCode, type Entry, type LockEntry, type LockResetReceipt, type LockState, type LockStations } from "../lock";
import { relays } from "../relays";
import type { DeviceView, LockHead, LockRequestView, Role } from "../types";
import type { PushRegistration } from "../directory";
import { PUSH_COLUMNS, pushRegistration } from "./stations";
import type { DirectoryDb, DirectoryHost } from "./db";
import { LOCK_REQUEST_TTL_SEC, MANAGERS, fail, sockets } from "./types";

/** What the kept chain's fold says of its stations and members' roles (`#lockState`). */
type LockFolded = { stations: Set<string>; members: Map<string, Role> };

/** The kept chain's last entry (`lockAllowsStation`: its kind and hash in one read, by the primary key backwards). */
export const LOCK_LAST_SQL = "SELECT hash, entry FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1";

const CONFLICT_CODES = new Set(["lock_exists", "lock_fork", "lock_does_not_follow"]);

/** How long a device's `last_seen` may lag behind its last credential (`recordDevice`), in seconds. */
const DEVICE_SEEN_WINDOW = 3600;
/** How many devices `recordDevice` remembers before it forgets them all. */
const DEVICES_SEEN_CAP = 10_000;
type DeviceSeen = { base: string | null; kind: string | null; label: string | null; seen: number };
/** How often the cron's minute writes the devices `recordDevice` holds (flushDevices), in seconds, as keepCounts does. */
const KEEP_DEVICES_INTERVAL = 600;
/** How many devices `recordDevice` holds unwritten before it writes them at once. */
const PENDING_DEVICES_CAP = 500;
type PendingDevice = { workspace: string; sub: string; device: string; base: string | null; kind: string | null; label: string | null; firstSeen: number; lastSeen: number };

// ── the workspace lock (lock.ts): kept and carried, not trusted ─────────────────────────

/** What a lock request's push says and to whom (push.ts `lockRequestPush`). */
export type LockRequestNotify = { devices: PushRegistration[]; title: string; name: string; tag: string };
/** How often a waiting device's owners and admins are pushed to of it, and its person told one of them is there. */
const LOCK_REQUEST_PUSH_SEC = 10 * 60;
const LOCK_READY_PUSH_SEC = 60;
/** The pushes of one such notice at most, and the keys held of when they went. */
const LOCK_PUSHES_MOST = 200;
/// The requests one read lists at most, the latest (each with its short code made).
const LOCK_REQUESTS_MOST = 200;
/// How long an owner's or admin's word that they are there to let a request in is kept over the same person's same
/// device asking again (`ready_at`).
const LOCK_READY_KEPT_SEC = 10 * 60;
const PUSHED_CAP = 10_000;

export class DirectoryLocks {
  #db: DirectoryDb;
  #host: DirectoryHost;
  /** When each lock request's push last went (`#pushDue`). */
  #pushed = new Map<string, number>();
  #lockSeen: Set<string>;
  /**
   * What `devices` says of each device that asked for a credential while this object lives (by workspace, sub and
   * device), so that one asking again within DEVICE_SEEN_WINDOW, saying nothing new, is not written: `last_seen` is
   * only read by the day (`devices`, the last 31 days), and a write on every credential held each answer of this
   * object behind the storage's output gate, a burst of them waiting seconds on each other's (2026-11-24).
   */
  #devicesSeen = new Map<string, DeviceSeen>();
  /**
   * What `recordDevice` has to write to `devices` and has not yet (by the same key as #devicesSeen): written together,
   * in one transaction, by flushDevices, so that a credential writes nothing. A burst of a person's endpoints asking
   * at once (each relay its own device) still waited seconds behind the output gate, one write each (2026-11-24). An
   * object restarted loses at most KEEP_DEVICES_INTERVAL of them, as keepCounts loses its counts: `last_seen` is only
   * read by the day, and a device asks again within the hour.
   */
  #pendingDevices = new Map<string, PendingDevice>();
  /** When flushDevices last wrote (null: not since this object started, or since a move). */
  #lastDevicesKeptAt: number | null = null;

  constructor(db: DirectoryDb, host: DirectoryHost, lockSeen: Set<string>) {
    this.#db = db;
    this.#host = host;
    this.#lockSeen = lockSeen;
  }

  /** The kept chain checked once a workspace while this object lives (#lockState): what it reads after is what checks out. */
  #lockChecked(workspace: string): void {
    if (this.#lockSeen.has(workspace)) return;
    this.#lockState(workspace);
    this.#lockSeen.add(workspace);
  }

  /**
   * The kept chain's state as a station takes it (null: none), what does not check out cut off with everything after
   * it: entries kept before the cloud checked them (until 2026-10-29), which every station refused, and every entry
   * after them with them (a workspace's new devices turned away for days). Its stations and members are told.
   */
  #lockState(workspace: string): LockFolded | null {
    let state: LockState | null = null;
    try {
      for (const r of this.#db.rows("SELECT seq, entry FROM lock_entries WHERE workspace = ? ORDER BY seq", workspace)) {
        let entry: Entry;
        const text = r.entry as string;
        try {
          entry = JSON.parse(text) as Entry;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          this.#cutLock(workspace, r.seq, error);
          break;
        }
        try {
          state = advanceLock(state, entry, null);
        } catch (error) {
          if (!(error instanceof LockRuleError)) throw error;
          this.#cutLock(workspace, r.seq, error);
          break;
        }
      }
      return state === null ? null : { stations: new Set(state.stations.keys()), members: new Map([...state.members].map(([sub, m]) => [sub, m.role as Role])) };
    } finally {
      if (state !== null) releaseLock(state);
    }
  }

  #cutLock(workspace: string, seq: SqlStorageValue, error: Error): void {
    this.#db.run("DELETE FROM lock_entries WHERE workspace = ? AND seq >= ?", workspace, seq);
    this.#lockFolded.delete(workspace);
    console.warn(`lock: ${workspace}'s kept lock cut back before entry ${String(seq)}, which no station takes: ${error.message}`);
    // Not from inside what is being told (a state frame reads the head).
    queueMicrotask(() => this.#host.changed(workspace, false, [], "lock"));
  }

  lockHead(workspace: string): LockHead | null {
    this.#lockChecked(workspace);
    const last = this.#db.one("SELECT seq, hash FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
    if (!last) return null;
    const first = this.#db.one("SELECT hash FROM lock_entries WHERE workspace = ? AND seq = 0", workspace);
    return { seq: last.seq as number, hash: last.hash as string, genesis: (first?.hash as string) ?? "" };
  }

  /** How many devices wait to be confirmed, of those the caller sees (all for owners and admins, their own for others). */
  lockRequestCount(workspace: string, sub: string, role: Role): number {
    return this.#lockRequestRows(workspace, sub, role).length;
  }

  /**
   * The devices waiting to be confirmed that the caller sees, oldest first: not past their time, and of one person's
   * devices with the same kind and name (the same browser on the same computer, its storage cleared; an app installed
   * again) only the latest.
   */
  #lockRequestRows(workspace: string, sub: string, role: Role): Record<string, unknown>[] {
    const rows = this.#db.rows(
      `SELECT r.base, r.sub, COALESCE(u.email, '') AS email, r.request, r.created_at FROM lock_requests r LEFT JOIN users u ON u.sub = r.sub
        WHERE r.workspace = ? AND (? OR r.sub = ?) AND r.created_at > ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?`,
      workspace, MANAGERS.includes(role) ? 1 : 0, sub, nowSeconds() - LOCK_REQUEST_TTL_SEC, LOCK_REQUESTS_MOST,
    );
    const seen = new Set<string>();
    return rows.filter((r) => {
      const { kind, label } = JSON.parse(r.request as string) as { kind: string; label: string };
      if (!label) return true;
      const same = JSON.stringify([r.sub, kind, label]);
      if (seen.has(same)) return false;
      seen.add(same);
      return true;
    }).reverse();
  }

  /** Whether a workspace is locked: it has a chain, not turned off. */
  locked(workspace: string): boolean {
    this.#lockChecked(workspace);
    const last = this.#db.one("SELECT entry FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
    return last !== undefined && (JSON.parse(last.entry as string) as LockEntry).kind !== "disable";
  }

  /** The stations and members' roles the kept chain holds, by the head it was read at (`#linearFold`). */
  #lockFolded = new Map<string, { hash: string } & LockFolded>();

  /**
   * What a linear lock on now holds (its stations, its members' roles as signed there, `pending:<email>` among them),
   * by its head; null where none is on (none kept, turned off) or the chain moved to its people's logs, which the
   * cloud does not read (`"moved"`). Folded once a head (`#lockFolded`).
   */
  #linearFold(workspace: string): LockFolded | "moved" | null {
    // (`locked`, `moved` and `lockHead` each read the same last entry: read once, as each would)
    this.#lockChecked(workspace);
    const head = this.#db.one(LOCK_LAST_SQL, workspace);
    if (!head) return null;
    const kind = (JSON.parse(head.entry as string) as LockEntry).kind;
    if (kind === "disable") return null;
    if (kind === "moved") return "moved";
    const hash = head.hash as string;
    let kept = this.#lockFolded.get(workspace);
    if (kept?.hash !== hash) {
      const state = this.#lockState(workspace);
      kept = { hash, stations: state?.stations ?? new Set(), members: state?.members ?? new Map() };
      this.#lockFolded.set(workspace, kept);
    }
    return kept;
  }

  /**
   * Whether the workspace's lock lets station `station` in, as a station of it takes the lock: any where none is on;
   * where one is, only one its chain holds; never where the chain moved to its people's logs, which the cloud does not
   * read (a station's membership token names no such workspace: grants.ts `membershipFrame`).
   */
  lockAllowsStation(workspace: string, station: string): boolean {
    const kept = this.#linearFold(workspace);
    return kept === null || (kept !== "moved" && kept.stations.has(station));
  }

  /** `#linearFold` where it is a linear lock on now. */
  #linear(workspace: string): LockFolded | null {
    const kept = this.#linearFold(workspace);
    return kept === "moved" ? null : kept;
  }

  /**
   * The members' roles a linear lock on now signs (`pending:<email>` for one added who has not signed in), so the
   * cloud's roster never parts from it (directory/members.ts): null where none is on or the chain moved.
   */
  lockMembers(workspace: string): Map<string, Role> | null {
    return this.#linear(workspace)?.members ?? null;
  }

  /** The stations a linear lock on now holds (directory/stations.ts `removeStation`): null where none is on or moved. */
  lockStations(workspace: string): Set<string> | null {
    return this.#linear(workspace)?.stations ?? null;
  }

  /** Whether a workspace's chain moved to its people's logs (`moved {root}`, its last entry for good): whether it is on
   * is said there, never here, and `#locked` stays true. */
  moved(workspace: string): boolean {
    this.#lockChecked(workspace);
    const last = this.#db.one("SELECT entry FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
    return last !== undefined && (JSON.parse(last.entry as string) as LockEntry).kind === "moved";
  }

  /** The entries after `after` of a chain of the workspace's turned off (its genesis' hash), none if none is kept. */
  lockTurnedOff(workspace: string, genesis: string, after: number): unknown[] {
    return this.#db.rows("SELECT entry FROM lock_turned_off WHERE workspace = ? AND genesis = ? AND seq > ? ORDER BY seq", workspace, genesis, after).map((r) => JSON.parse(r.entry as string));
  }

  lockAfter(workspace: string, after: number): unknown[] {
    this.#lockChecked(workspace);
    return this.#db.rows("SELECT entry FROM lock_entries WHERE workspace = ? AND seq > ? ORDER BY seq", workspace, after).map((r) => JSON.parse(r.entry as string));
  }

  /** The lock's head and its entries after `after`, for any member. */
  lock(sub: string, workspace: string, after: number): { head: LockHead | null; entries: unknown[] } {
    this.#db.role(sub, workspace);
    return { head: this.lockHead(workspace), entries: this.lockAfter(workspace, after) };
  }

  /** Stations and devices can only extend the verified chain or repeat entries already on it. */
  async appendLockInternal(workspace: string, raw: unknown, capStations = false): Promise<LockHead | null> {
    const entries = (Array.isArray(raw) ? raw : []).map(asEntry);
    if (entries.length === 0 || entries.length > 256 || entries.some((e) => e === null || e.ws !== workspace)) fail(400, "invalid_lock_entries");
    // Nothing else runs on this object between the reads and the writes below (no await between them), so they are
    // one step. What is refused throws before anything is written.
    const kept = this.lockAfter(workspace, -1) as LockEntry[];
    let plan: ReturnType<typeof extendLock>;
    try {
      plan = extendLock(kept, entries as LockEntry[], nowSeconds());
    } catch (e) {
      if (e instanceof LockAppendRefused) fail(e.status, e.code);
      throw e;
    }
    const { restart, adding, states } = plan!;
    if (states) {
      // Replays of an existing moved entry add nothing. Only test clouds can accept a new one.
      if (this.#db.env.ALLOW_MOVED_FOR_TESTS !== "1" && adding.some(({ e }) => e.kind === "moved")) fail(403, "handover_disabled");
      if (capStations) this.#withinStationCap(workspace, states.after, states.before);
      this.#db.ctx.storage.transactionSync(() => {
        if (restart) {
          // A chain turned off, kept for the stations that missed its end (lockTurnedOff).
          const genesisHash = this.#db.one("SELECT hash FROM lock_entries WHERE workspace = ? AND seq = 0", workspace)?.hash;
          if (typeof genesisHash === "string") this.#db.run("INSERT OR IGNORE INTO lock_turned_off (workspace, genesis, seq, entry) SELECT workspace, ?, seq, entry FROM lock_entries WHERE workspace = ?", genesisHash, workspace);
          this.#db.run("DELETE FROM lock_entries WHERE workspace = ?", workspace);
          this.#lockFolded.delete(workspace);
        }
        for (const { e, hash } of adding) {
          this.#db.run("INSERT INTO lock_entries (workspace, seq, hash, entry) VALUES (?, ?, ?, ?)", workspace, e.seq, hash, JSON.stringify(e));
        }
      });
      this.#host.changed(workspace, false, [], "lock");
    }
    return this.lockHead(workspace);
  }

  /**
   * Refuses (429 `too_many_stations`, before anything is written) a device's write that leaves the workspace's lock
   * holding a station it did not hold past its station cap. The rules' own states of the chain before and after
   * come from extendLock. After a cap falls, writes that add no station can still proceed.
   *
   * Defense in depth only: the hard cap on a workspace's stations is enrollment's and joining's
   * (`directory/stations.ts`). A station's presence `lock.put` is never refused by it (a chain the stations already
   * took, refused, would part the cloud from them, the station putting it again on every state frame), and until
   * stations stop passing locks to each other and `moved` is retired, a station reached directly, or a moved lock,
   * is not held to it. The cloud makes and changes no entry; it only declines to order one.
   */
  #withinStationCap(workspace: string, after: LockStations, before: LockStations | null): void {
    const next = after.stations;
    if (next.size <= this.#host.stationCap(workspace)) return;
    const prev = before?.stations;
    // (a chain holding only stations it held is no larger; one that holds a new one past the cap is refused)
    for (const k of next.keys()) if (!prev?.has(k)) fail(429, "too_many_stations");
  }

  /**
   * Coordinates workspace lock entries. On 409 conflicts (`lock_exists`, `lock_fork`, `lock_does_not_follow`),
   * returns `{ refused, status, head, entries }` for 1-RTT client convergence.
   */
  async appendLock(
    sub: string,
    workspace: string,
    entries: unknown,
  ): Promise<{ head: LockHead | null } | { refused: string; status: number; head: LockHead | null; entries: any[] }> {
    this.#db.role(sub, workspace);
    try {
      return { head: await this.appendLockInternal(workspace, entries, true) };
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      if (CONFLICT_CODES.has(code)) {
        return { refused: code, status: 409, head: this.lockHead(workspace), entries: this.lockAfter(workspace, -1) };
      }
      throw error;
    }
  }

  /**
   * Sends a stateless `person_lock` wakeup hint to every station in workspaces where `sub` is a member (and, when
   * `notifyAccount` is true, to primary-mode `/v1/events` sockets for `sub`). Holds no secondary head table in
   * Directory: stations read the authoritative chain directly from `Account` DO via `person_lock.get`.
   */
  personalLockChanged(sub: string, head: LockHead | null, notifyAccount = true): void {
    if (notifyAccount && sockets.where(this.#db.env) === "primary") {
      this.#host.sendPrimaryAccount(sub, { type: "personal_lock", head });
    }
    const stations = this.#db
      .rows(
        "SELECT DISTINCT s.station FROM station_members s JOIN members m ON m.workspace = s.workspace WHERE m.sub = ?",
        sub,
      )
      .map((r) => r.station as string);
    if (stations.length === 0) return;
    this.#host.wakePersonLocks(stations, [sub]);
  }

  /** Whether `station` is enrolled in a workspace (or specifically `workspace`) where `sub` is a member. */
  stationSeesSub(station: string, sub: string, workspace?: string): boolean {
    if (workspace !== undefined) {
      return !!this.#db.one(
        "SELECT 1 AS x FROM station_members s JOIN members m ON m.workspace = s.workspace WHERE s.station = ? AND s.workspace = ? AND m.sub = ?",
        station,
        workspace,
        sub,
      );
    }
    return !!this.#db.one(
      "SELECT 1 AS x FROM station_members s JOIN members m ON m.workspace = s.workspace WHERE s.station = ? AND m.sub = ?",
      station,
      sub,
    );
  }

  /**
   * The owner lets the kept lock go (its signers lost: each station is reset on its own machine). When `genesis` is
   * given, deletes only if the current lock's genesis matches (or none exists), returning 409 `{ head, entries }`
   * otherwise so a concurrent owner's new genesis is never clobbered. When `head` is also given, additionally requires
   * the current head hash to equal `head` (atomically refusing cleanup if another device already advanced the chain).
   * Conditional deletes on a moved workspace lock (`kind === "moved"`), and on a linear one when `resets` is given at all,
   * require at least one cryptographically verified station reset receipt
   * (`stillfail-lock-reset-v1:<ws>:<station>:<genesis>:<at>`) from a workspace station (currently enrolled full station
   * or a station of the kept chain), with every supplied receipt valid for `(workspace, genesis)` and re-checked
   * atomically inside the SQLite transaction after WebCrypto verification. A conditional delete of a linear lock without
   * `resets` (clients from before receipts) still clears by genesis and head alone; unconditional owner `DELETE /lock`
   * still clears as before. As for a moved lock, this is defense in depth: the cloud checks only that at least one
   * receipt is a valid one from an allowed station; that every station of the lock was reset is the client core's to
   * check before it asks (`client/core-ts/src/views/lock.ts` `endConfirmedLock`, `movedRosterCovered` for a moved one).
   */
  async clearLock(
    sub: string,
    workspace: string,
    genesis?: string,
    head?: string,
    resets?: unknown,
  ): Promise<{ ok: true } | { refused: string; status: number; head: LockHead | null; entries: any[] }> {
    this.#db.role(sub, workspace, ["owner"]);
    const hex64 = /^[0-9a-f]{64}$/;
    const conflict = () => ({ refused: "lock_exists", status: 409, head: this.lockHead(workspace), entries: this.lockAfter(workspace, -1) });
    const conditional = genesis !== undefined || head !== undefined;
    if (genesis !== undefined && (typeof genesis !== "string" || !hex64.test(genesis))) return conflict();
    if (head !== undefined && (typeof head !== "string" || !hex64.test(head))) return conflict();

    const isMovedEntry = (entryJson: unknown): boolean => {
      if (typeof entryJson !== "string") return false;
      try {
        return (JSON.parse(entryJson) as { kind?: unknown })?.kind === "moved";
      } catch {
        return false;
      }
    };
    const allowedResetStations = (): Set<string> => {
      const allowed = new Set<string>(this.#db.fullStationsIn(workspace));
      const entries = this.lockAfter(workspace, -1) as Entry[];
      if (entries.length > 0) {
        let state: LockState | undefined;
        try {
          state = fold(entries, null);
          for (const id of state.stations.keys()) allowed.add(id);
        } catch (error) {
          if (!(error instanceof LockRuleError)) throw error;
        } finally {
          if (state) releaseLock(state);
        }
      }
      return allowed;
    };

    // Whether a conditional delete of this head needs verified reset receipts: always for a moved lock, and for a linear
    // one whenever the caller sent `resets` (a client that has them is held to them).
    const needsReceipts = (entryJson: unknown): boolean => isMovedEntry(entryJson) || resets !== undefined;

    // Pre-verify Ed25519 reset receipts outside `transactionSync`.
    let verifiedForGenesis: string | null = null;
    const verifiedStations = new Set<string>();
    if (conditional) {
      const preHead = this.#db.one("SELECT hash, entry FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
      const preGen = this.#db.one("SELECT hash FROM lock_entries WHERE workspace = ? AND seq = 0", workspace);
      if (preHead !== undefined && preHead !== null && needsReceipts(preHead.entry)) {
        const curGenesis = typeof preGen?.hash === "string" ? preGen.hash : "";
        if ((genesis !== undefined && curGenesis !== genesis) || (head !== undefined && preHead.hash !== head)) return conflict();
        if (!Array.isArray(resets) || resets.length === 0 || resets.length > 64) return conflict();
        const allowed = allowedResetStations();
        const parsed: LockResetReceipt[] = [];
        for (const item of resets) {
          const r = parseLockResetReceipt(item);
          if (r === null || r.ws !== workspace || r.genesis !== curGenesis || !allowed.has(r.station)) return conflict();
          parsed.push(r);
        }
        const ok = await Promise.all(
          parsed.map((r) => verifyKeySignature(r.station, r.sig, lockResetMessage(workspace, r.station, curGenesis, r.at))),
        );
        if (ok.includes(false)) return conflict();
        verifiedForGenesis = curGenesis;
        for (const r of parsed) verifiedStations.add(r.station);
      }
    }

    let mismatch = false;
    this.#db.ctx.storage.transactionSync(() => {
      this.#db.role(sub, workspace, ["owner"]);
      const curGen = this.#db.one("SELECT hash FROM lock_entries WHERE workspace = ? AND seq = 0", workspace);
      const curHead = this.#db.one("SELECT hash, entry FROM lock_entries WHERE workspace = ? ORDER BY seq DESC LIMIT 1", workspace);
      const hasLock = curHead !== undefined && curHead !== null;
      if (genesis !== undefined && curGen !== undefined && curGen !== null && curGen.hash !== genesis) {
        mismatch = true;
        return;
      }
      if (head !== undefined && hasLock && curHead.hash !== head) {
        mismatch = true;
        return;
      }
      if (conditional && hasLock && needsReceipts(curHead.entry)) {
        const curGenesis = typeof curGen?.hash === "string" ? curGen.hash : "";
        const allowedNow = allowedResetStations();
        if (
          verifiedForGenesis !== curGenesis
          || verifiedStations.size === 0
          || ![...verifiedStations].every((id) => allowedNow.has(id))
        ) {
          mismatch = true;
          return;
        }
      }
      this.#db.run("DELETE FROM lock_entries WHERE workspace = ?", workspace);
      this.#lockFolded.delete(workspace);
    });
    if (mismatch) return conflict();
    // Tell lock-only: `appendLockInternal` updates no `told` row, so a full view diff sees `lock: null` against a stale
    // pre-lock `told` view and emits a no-op rev, leaving clients' cached `lock` stale.
    this.#host.changed(workspace, false, [], "lock");
    return { ok: true };
  }

  /** A device asked for a credential: kept for the owner to check when the lock is turned on, written later
   * (flushDevices). The relays it is told with the credential. */
  recordDevice(sub: string, workspace: string, device: string, said: { base?: string; kind?: string; label?: string }): ReturnType<typeof relays> {
    const now = nowSeconds();
    const key = `${workspace}\n${sub}\n${device}`;
    const pending = this.#pendingDevices.get(key);
    // (what waits to be written is read before what is kept: #devicesSeen may have forgotten it)
    const prev = this.#devicesSeen.get(key) ?? (pending ? { base: pending.base, kind: pending.kind, label: pending.label, seen: pending.lastSeen } : this.#deviceKept(workspace, sub, device));
    const next = { base: said.base ?? prev?.base ?? null, kind: said.kind ?? prev?.kind ?? null, label: said.label ?? prev?.label ?? null };
    const same = prev !== undefined && prev.base === next.base && prev.kind === next.kind && prev.label === next.label;
    if (same && now >= prev.seen && now - prev.seen < DEVICE_SEEN_WINDOW) {
      this.#noteDeviceSeen(key, prev);
    } else {
      this.#pendingDevices.set(key, { workspace, sub, device, ...next, firstSeen: pending?.firstSeen ?? now, lastSeen: now });
      this.#noteDeviceSeen(key, { ...next, seen: now });
      if (this.#pendingDevices.size >= PENDING_DEVICES_CAP) this.flushDevices(true);
    }
    return relays(this.#db.relays(this.#host.meshRelays()), true);
  }

  /**
   * The devices `recordDevice` holds written, in one transaction: by what reads them (`devices`, a move's export,
   * `force`), and by the cron's minute (tellAdmins) once KEEP_DEVICES_INTERVAL passed. Forgotten only once written.
   */
  flushDevices(force = false): void {
    if (this.#pendingDevices.size === 0) return;
    const now = nowSeconds();
    if (!force && this.#lastDevicesKeptAt !== null && now >= this.#lastDevicesKeptAt && now - this.#lastDevicesKeptAt < KEEP_DEVICES_INTERVAL) return;
    this.#db.ctx.storage.transactionSync(() => {
      for (const d of this.#pendingDevices.values()) {
        this.#db.run(
          `INSERT INTO devices (workspace, sub, device, base, kind, label, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (workspace, sub, device) DO UPDATE SET base = COALESCE(excluded.base, base), kind = COALESCE(excluded.kind, kind), label = COALESCE(excluded.label, label), last_seen = excluded.last_seen`,
          d.workspace, d.sub, d.device, d.base, d.kind, d.label, d.firstSeen, d.lastSeen,
        );
      }
    });
    this.#pendingDevices.clear();
    this.#lastDevicesKeptAt = now;
  }

  /** How many devices wait to be written (the tests'). */
  pendingDevicesCount(): number {
    return this.#pendingDevices.size;
  }

  /** What `devices` keeps of a device, as `recordDevice` remembers it. */
  #deviceKept(workspace: string, sub: string, device: string): DeviceSeen | undefined {
    const row = this.#db.one("SELECT base, kind, label, last_seen FROM devices WHERE workspace = ? AND sub = ? AND device = ?", workspace, sub, device);
    if (!row) return undefined;
    return { base: (row.base as string | null) ?? null, kind: (row.kind as string | null) ?? null, label: (row.label as string | null) ?? null, seen: row.last_seen as number };
  }

  #noteDeviceSeen(key: string, seen: DeviceSeen): void {
    if (!this.#devicesSeen.has(key) && this.#devicesSeen.size >= DEVICES_SEEN_CAP) this.#devicesSeen.clear();
    this.#devicesSeen.set(key, seen);
  }

  /**
   * What `recordDevice` remembers and holds unwritten forgotten: of one workspace (gone), of one account (deleted), or
   * all (`devices` replaced by a move), so nothing written later brings back a row taken out.
   */
  resetDevicesSeen(of?: { workspace: string } | { sub: string }): void {
    if (of === undefined) {
      this.#devicesSeen.clear();
      this.#pendingDevices.clear();
      this.#lastDevicesKeptAt = null;
      return;
    }
    const gone = "workspace" in of ? (key: string) => key.startsWith(`${of.workspace}\n`) : (key: string) => key.split("\n")[1] === of.sub;
    for (const map of [this.#devicesSeen, this.#pendingDevices]) for (const key of map.keys()) if (gone(key)) map.delete(key);
  }

  /** The devices that asked for credentials in the workspace in the last 31 days: its owners and admins see everyone's
   * (what turning the lock on lists, when each was last used), a member their own. */
  devices(sub: string, workspace: string): { devices: DeviceView[] } {
    const manages = MANAGERS.includes(this.#db.role(sub, workspace));
    this.flushDevices(true);
    const devices = this.#db.rows(
      `SELECT d.sub, COALESCE(u.email, '') AS email, d.device, d.base, d.kind, d.label, d.first_seen, d.last_seen FROM devices d LEFT JOIN users u ON u.sub = d.sub
        WHERE d.workspace = ? AND d.last_seen >= ? AND d.sub IN (SELECT sub FROM members WHERE workspace = ?) AND (? OR d.sub = ?) ORDER BY d.sub, d.last_seen DESC`,
      workspace, nowSeconds() - 31 * 86400, workspace, manages ? 1 : 0, sub,
    ) as unknown as DeviceView[];
    return { devices };
  }

  /** A member's new device asks to be confirmed into the lock: its owners and admins, and the member's other devices, are told. */
  async requestLock(sub: string, workspace: string, input: Record<string, unknown>): Promise<LockRequestView> {
    this.#db.role(sub, workspace);
    const base = typeof input.base === "string" && /^[0-9a-f]{64}$/.test(input.base) ? input.base : fail(400, "invalid_device");
    const kind = input.kind === "app" || input.kind === "web" ? input.kind : fail(400, "invalid_kind");
    const label = typeof input.label === "string" ? input.label.slice(0, 120) : "";
    const sign_key = typeof input.sign_key === "string" && input.sign_key.length <= 200 ? input.sign_key : null;
    const endpoints = Array.isArray(input.endpoints) ? input.endpoints.filter((e): e is string => typeof e === "string" && /^[0-9a-f]{64}$/.test(e)).slice(0, 16) : [];
    const code = await shortCode(base);
    // (asked again by the same person's same device: an owner's or admin's word that they are there, still fresh, kept;
    // never another person's)
    const was = this.#db.one("SELECT sub, request FROM lock_requests WHERE workspace = ? AND base = ?", workspace, base);
    const wasSaid = was && was.sub === sub ? (JSON.parse(was.request as string) as { ready_at?: unknown; ready_by?: unknown }) : null;
    const ready = wasSaid && typeof wasSaid.ready_at === "number" && typeof wasSaid.ready_by === "string" && nowSeconds() - wasSaid.ready_at < LOCK_READY_KEPT_SEC
      ? { ready_at: wasSaid.ready_at, ready_by: wasSaid.ready_by } : {};
    const request = { kind, label, sign_key, endpoints };
    // Asked again, it waits anew; those past their time, and the person's others it now stands for (the same kind and
    // name: see #lockRequestRows), go.
    this.#db.run("DELETE FROM lock_requests WHERE workspace = ? AND created_at <= ?", workspace, nowSeconds() - LOCK_REQUEST_TTL_SEC);
    if (label) {
      this.#db.run("DELETE FROM lock_requests WHERE workspace = ? AND sub = ? AND base != ? AND json_extract(request, '$.kind') = ? AND json_extract(request, '$.label') = ?", workspace, sub, base, kind, label);
    }
    this.#db.run(
      "INSERT INTO lock_requests (workspace, base, sub, request, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (workspace, base) DO UPDATE SET sub = excluded.sub, request = excluded.request, created_at = excluded.created_at",
      workspace, base, sub, JSON.stringify({ ...request, ...ready }), nowSeconds(),
    );
    // (its requests alone changed: said in the event, so a device of today, which shows none, asks for nothing)
    this.#host.changed(workspace, false, [], "requests");
    return { base, sub, email: (this.#db.one("SELECT email FROM users WHERE sub = ?", sub)?.email as string) ?? "", ...request, code, created_at: nowSeconds() };
  }

  /**
   * Whom the API Worker pushes a request `sub` just made (`requestLock`, device `base`) to: the workspace's owners and
   * admins, the asker apart. A call of its own, so `requestLock`'s answer, which a Worker from before sends on as it is,
   * never carries anyone's push registrations. Asked of a device of a person the lock does not let in yet (a newcomer
   * of safe mode), it is only a hint of whom to let in, never of what: a device is let in only by a code compared face
   * to face, signed by a trusted device (client/core-ts/src/views/pair.ts). None while the workspace is not in safe mode,
   * for a request not there, with nobody to push to, or within `LOCK_REQUEST_PUSH_SEC` of the last push of that
   * person's asks (by person, never by device: a member making up devices pushes nobody more often).
   */
  lockRequestNotify(sub: string, workspace: string, base: string): { notify?: LockRequestNotify; cooled?: true } {
    this.#db.role(sub, workspace);
    if (!this.#asksTold(workspace)) return {};
    const row = this.#db.one("SELECT 1 AS here FROM lock_requests WHERE workspace = ? AND base = ? AND sub = ? AND created_at > ?", workspace, base, sub, nowSeconds() - LOCK_REQUEST_TTL_SEC);
    if (!row) return {};
    const devices = this.#pushesOf(workspace, "m.role IN ('owner', 'admin') AND m.sub != ?", sub);
    if (devices.length === 0) return {};
    if (!this.#pushDue(`ask\n${workspace}\n${sub}`, LOCK_REQUEST_PUSH_SEC)) return { cooled: true };
    const who = this.#db.one("SELECT email, name FROM users WHERE sub = ?", sub);
    return { notify: { devices, title: this.#workspaceName(workspace), name: (who?.name as string) || ((who?.email as string) ?? ""), tag: `approve:${sub}` } };
  }

  /**
   * An owner or admin of the workspace says they are there to let a waiting device in (`base`, one of its requests):
   * noted on the request (`ready_at`, `ready_by`, which its person's devices read of `lockRequests` as the
   * workspace's `requests` event tells them, a page in front included) and its person's devices pushed to (`notify`), so
   * they ask again while a trusted device is open. Once a request each `LOCK_READY_PUSH_SEC` at most (`cooled` within).
   */
  readyLockRequest(sub: string, workspace: string, base: string): { notify?: LockRequestNotify; cooled?: true; off?: true } {
    const role = this.#db.role(sub, workspace);
    if (!MANAGERS.includes(role)) fail(403, "forbidden");
    const row = this.#db.one("SELECT sub FROM lock_requests WHERE workspace = ? AND base = ? AND created_at > ?", workspace, base, nowSeconds() - LOCK_REQUEST_TTL_SEC);
    if (!row) fail(404, "request_not_found");
    if (!this.#asksTold(workspace)) return { off: true };
    const who = this.#db.one("SELECT email, name FROM users WHERE sub = ?", sub);
    const name = (who?.name as string) || ((who?.email as string) ?? "");
    // (noted and told whatever is pushed: its page reads it as the event says, the wait only between pushes)
    this.#db.run("UPDATE lock_requests SET request = json_set(request, '$.ready_at', ?, '$.ready_by', ?) WHERE workspace = ? AND base = ?", nowSeconds(), name, workspace, base);
    this.#host.changed(workspace, false, [], "requests");
    const devices = this.#pushesOf(workspace, "m.sub = ?", row!.sub as string);
    if (devices.length === 0) return {};
    if (!this.#pushDue(`ready\n${workspace}\n${base}`, LOCK_READY_PUSH_SEC)) return { cooled: true };
    return { notify: { devices, title: this.#workspaceName(workspace), name, tag: `ready:${base}` } };
  }

  /**
   * Whether asks to be let in are told (pushed, and an owner's or admin's word that they are there noted): only while
   * the workspace is in safe mode, as its chain says (`locked`: never turned on, or turned off, tells none). A chain that
   * moved says whether it is on in its root's log, which the cloud does not read (`moved`): taken as on there, a hint
   * at most pushed where none was needed, rather than a newcomer left with nobody told.
   */
  #asksTold(workspace: string): boolean {
    return this.locked(workspace);
  }

  /** Whether a push keyed `key` is due (none in the last `secs`), noted as made where it is. Held in memory alone (a
   * restart of the Directory may push once more), at most `PUSHED_CAP` keys: those past every wait go first, then the
   * oldest noted. */
  #pushDue(key: string, secs: number): boolean {
    const now = nowSeconds();
    const last = this.#pushed.get(key);
    if (last !== undefined && now - last < secs) return false;
    if (this.#pushed.size >= PUSHED_CAP) {
      for (const [k, at] of this.#pushed) if (now - at >= LOCK_REQUEST_PUSH_SEC) this.#pushed.delete(k);
      for (const k of this.#pushed.keys()) {
        if (this.#pushed.size < PUSHED_CAP) break;
        this.#pushed.delete(k);
      }
    }
    this.#pushed.delete(key);
    this.#pushed.set(key, now);
    return true;
  }

  /** The push registrations of the workspace's members that `where` (over `m`, its members) names. */
  #pushesOf(workspace: string, where: string, ...args: SqlStorageValue[]): PushRegistration[] {
    return this.#db.rows(
      `SELECT ${PUSH_COLUMNS} FROM push p JOIN members m ON m.sub = p.sub AND m.workspace = ? WHERE ${where} ORDER BY p.id LIMIT ?`,
      workspace, ...args, LOCK_PUSHES_MOST,
    ).map(pushRegistration);
  }

  #workspaceName(workspace: string): string {
    return (this.#db.one("SELECT name FROM workspaces WHERE id = ?", workspace)?.name as string) ?? "";
  }

  /** Devices waiting to be confirmed: all of them for owners and admins, a member's own for a member. */
  async lockRequests(sub: string, workspace: string): Promise<{ requests: LockRequestView[] }> {
    const rows = this.#lockRequestRows(workspace, sub, this.#db.role(sub, workspace));
    const requests = await Promise.all(rows.map(async (r) => ({ base: r.base as string, sub: r.sub as string, email: r.email as string, ...(JSON.parse(r.request as string) as { kind: string; label: string; sign_key: string | null; endpoints: string[] }), code: await shortCode(r.base as string), created_at: r.created_at as number })));
    return { requests };
  }

  /** A request answered (confirmed or turned down): gone from the list. Its member's own, or an owner's or admin's. */
  dropLockRequest(sub: string, workspace: string, base: string): void {
    const role = this.#db.role(sub, workspace);
    const row = this.#db.one("SELECT sub FROM lock_requests WHERE workspace = ? AND base = ?", workspace, base);
    if (!row) return;
    if (row.sub !== sub && !MANAGERS.includes(role)) fail(403, "forbidden");
    this.#db.run("DELETE FROM lock_requests WHERE workspace = ? AND base = ?", workspace, base);
    // (its requests alone changed: said in the event, so a device of today, which shows none, asks for nothing)
    this.#host.changed(workspace, false, [], "requests");
  }
}
