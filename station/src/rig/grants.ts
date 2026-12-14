// Who may use this rig (a station that only runs tasks, 2026-11-10): its own record, which nothing but its person's signature changes. A rig
// runs what the workspace's stations send it, for the chats its person granted it to (as a vault's secret is granted:
// a chat, for a time) or, with 免批准 on, for every chat of the workspace, as a station does. The stations bring what
// the person signed (a grant, one taken back, the settings: client/core-ts/src/rig-form.ts) with that person's own
// lock; the rig checks each against the lock it pinned as it joined (`enroll --rig <hash>`), so neither a station's
// database, an agent on it, nor the cloud gives a chat this machine.
//
// Multi-workspace rigs keep all state (settings, adds, devices, deviceSettings) partitioned by workspace, and personal
// lock chains partitioned by the owner's pinned `person` root hash.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import {
  type AddBody, type DeviceBody, type Device, type GrantBody, type JoinBody, type RevokeBody, type SettingsBody, type Signed, type Kind, TIMEOUT_MAX, signedBytes, wellFormed,
  FULL_FOR, type FullBody,
} from "../../../shared/rig-form.ts";
import { type Entry, activePersonKeys, entryHash, personChain, personFold, signatureOk } from "../../../shared/lock.ts";
import { preservesRevocations } from "../../../shared/revocations.ts";
import { PrivateFile } from "../ops/files.ts";
import { Fibers } from "../ops/fibers.ts";
import { log } from "../ops/log.ts";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

/// Whether `signed`'s signature is its key's over its body, as a statement of `kind`.
export function signatureHolds(kind: Kind, signed: Signed<unknown>): boolean {
  try {
    return /^([0-9a-f]{2})+$/.test(signed.sig.sig) && signatureOk(signed.sig.key, Buffer.from(signed.sig.sig, "hex"), Buffer.from(signedBytes(kind, signed.body, sha256)));
  } catch {
    return false;
  }
}

/// What this machine is in one rig workspace: its key's id, its workspace, whose it is and that person's own lock.
export type RigWs = { id: string; workspace: string; owner: string; person: string };
export type Self = RigWs;

/// A grant in force: what was signed, and when the chat last used the rig (ms).
export type Live = { signed: Signed<GrantBody>; usedAt: number };
export type Ended = { workspace: string; request: string; station: string; session: string; why: "expired" | "idle" | "revoked" | "released" | "closed" | "removed"; device?: string };

type Kept = {
  /// Each owner's personal lock chain, keyed by its genesis hash (`person`).
  chains: Record<string, Entry[]>;
  /// Rig settings per workspace.
  settings: Record<string, Signed<SettingsBody>>;
  /// Safe-mode add proofs per workspace.
  adds: Record<string, Signed<AddBody>>;
  /// Flat projection of grants in force (keyed by request id) for backward compatibility with older Node readers.
  grants: Record<string, Live>;
  /// Flat projection of grants taken back (request -> exp, unix seconds) for backward compatibility.
  revoked: Record<string, number>;
  /// Authoritative workspace-scoped grants in force (`ws -> request -> Live`), matching Pion `grants.pion`.
  scopedGrants: Record<string, Record<string, Live>>;
  /// Authoritative workspace-scoped revocations (`ws -> request -> exp`, unix seconds).
  scopedRevoked: Record<string, Record<string, number>>;
  /// Legacy unscoped revocations loaded from older flat `revoked` snapshots (`request -> exp`).
  globalRevoked: Record<string, number>;
  /// Workspace-scoped voluntary release / device-removal tombstones (`ws -> request -> exp`, unix seconds),
  /// shared 1:1 with Pion `grants.pion` so cross-engine handovers never resurrect released grants.
  scopedReleased: Record<string, Record<string, number>>;
  /// Devices attached per workspace, keyed by `ws -> deviceId`.
  devices: Record<string, Record<string, Signed<DeviceBody>>>;
  /// Device settings per workspace, keyed by `ws -> deviceId`.
  deviceSettings: Record<string, Record<string, Signed<SettingsBody>>>;
  /// Bound personal lock genesis per workspace (passed through 1:1 with Pion `grants.pion`).
  wsPersons: Record<string, string>;
  /// Monotonic anti-replay `seq` floor per `(ws, person)` for rig-wide settings.
  settingsFloors: Record<string, Record<string, number>>;
  /// Monotonic anti-replay `seq` floor per `(ws, person, device)` for device settings.
  deviceSettingsFloors: Record<string, Record<string, Record<string, number>>>;
  /// Monotonic anti-replay `at` floor per `(ws, person, device)` for removed devices.
  deviceFloors: Record<string, Record<string, Record<string, number>>>;
};

function emptyKept(): Kept {
  return {
    chains: {},
    settings: {},
    adds: {},
    grants: {},
    revoked: {},
    scopedGrants: {},
    scopedRevoked: {},
    globalRevoked: {},
    scopedReleased: {},
    devices: {},
    deviceSettings: {},
    wsPersons: {},
    settingsFloors: {},
    deviceSettingsFloors: {},
    deviceFloors: {},
  };
}

function recordSettingsFloor(kept: Kept, ws: string, person: string, seq: number): void {
  if (!person || seq <= 0) return;
  const wsMap = (kept.settingsFloors[ws] ??= {});
  if (seq > (wsMap[person] ?? 0)) wsMap[person] = seq;
}

function recordDeviceSettingsFloor(kept: Kept, ws: string, person: string, devId: string, seq: number): void {
  if (!person || !devId || seq <= 0) return;
  const wsMap = (kept.deviceSettingsFloors[ws] ??= {});
  const pMap = (wsMap[person] ??= {});
  if (seq > (pMap[devId] ?? 0)) pMap[devId] = seq;
}

function recordDeviceFloor(kept: Kept, ws: string, person: string, devId: string, at: number): void {
  if (!person || !devId || at < 0) return;
  const wsMap = (kept.deviceFloors[ws] ??= {});
  const pMap = (wsMap[person] ??= {});
  if (pMap[devId] === undefined || at > pMap[devId]!) pMap[devId] = at;
}

export type GrantsDeps = {
  /// Where it is kept (<data>/rig/grants.json).
  path: string;
  /// Look up this machine's rig identity in `workspace`.
  selfFor: (workspace: string) => RigWs | null;
  /// All rig workspaces this machine currently participates in.
  workspaces: () => RigWs[];
  /// Whether a chat (a station's session in `workspace`) has a task running here.
  busy: (workspace: string, station: string, session: string) => boolean;
  /// A chat lost the rig: what it runs here stops.
  stop: (workspace: string, station: string, session: string) => void | Promise<void>;
  /// The chats (workspace, station, session) with something running here.
  running: () => { workspace: string; station: string; session: string }[];
  /// A grant ended here: its station is told.
  ended: (ended: Ended) => void;
  /// A chat (or every chat: none named) may have lost a device of this rig in `workspace`: connections are re-checked and cut.
  cut?: (workspace: string, device: string, station: string | null, session: string | null) => void;
  /// Anything a station shows of this rig in `workspace` changed (grants, settings, devices).
  changed: (workspace: string) => void;
  /// Optional workspace-lock check for promoting an unverified dual-signature outer `rig.added` proof once the
  /// workspace lock is ready: `null` = lock still pending/waiting, `true` = valid, `false` = invalid/refused.
  verifyAdd?: (workspace: string, signed: Signed<AddBody>) => boolean | null;
  /// The process before this one still runs (a launcher's handover) and may change the record yet: what is read now is
  /// only held, not acted on (no grant ends, nothing is written), until `reload` reads it again once that one is gone.
  held?: boolean;
  fibers?: Fibers;
};

export class Refusal extends Error {}

/// Explicit refusal returned by an unpinned rig on bootstrap when a pin-less `rig.added` is not signed by the
/// owner's personal lock (proves the peer is upgraded and genuinely needs a fresh owner `pin` rather than being an
/// old pre-fix rig during rolling upgrade or a transient handover refusal).
export const RIG_ADD_NEEDS_PIN = "this rig has not pinned the workspace lock yet: its owner's personal lock signature (pin) is required";

export class RigGrants {
  readonly #d: GrantsDeps;
  readonly #fibers: Fibers;
  #kept: Kept = emptyKept();
  #armed: (() => void) | null = null;
  readonly #file: PrivateFile;
  /// Ephemeral dual-signature outer `rig.added` proofs held in memory until `verifyAdd` confirms them against the
  /// workspace lock (never persisted or exposed by `proof()` unverified).
  readonly #pendingAdds = new Map<string, Signed<AddBody>>();
  /// Read while the process before this one may still change the record (`GrantsDeps.held`), until `reload`.
  #held: boolean;
  #closed = false;
  /// Monotonic state revision for this process; stations ignore older snapshots that arrive out of order.
  #rev = 0;
  /// Memoized active personal-lock keys by `(person, owner)` validated against `(chain.length, tipHash)`.
  readonly #keysCache = new Map<string, { len: number; tip: string; keys: Set<string> }>();

  constructor(deps: GrantsDeps) {
    this.#d = deps;
    this.#file = new PrivateFile(deps.path);
    this.#fibers = deps.fibers ?? new Fibers("rig");
    this.#held = deps.held === true;
    let text: string | null = null;
    try {
      text = readFileSync(deps.path, "utf8"); // sync: read once, before the station serves
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("rig", "the rig's grants could not be read; none holds until they are signed again", { error: (error as Error).message });
    }
    this.#take(text);
    this.#look();
  }

  /// The record as `text` says (none: nothing kept).
  #take(text: string | null): void {
    this.#kept = emptyKept();
    this.#keysCache.clear();
    if (text === null) return;
    try {
      this.#kept = parseKept(JSON.parse(text));
    } catch (error) {
      log.warn("rig", "the rig's grants could not be read; none holds until they are signed again", { error: (error as Error).message });
    }
  }

  /// Whether the record is only held yet (`GrantsDeps.held`).
  held(): boolean {
    return this.#held;
  }

  /// Current state revision of this rig process.
  rev(): number {
    return this.#rev;
  }

  /// The record read again, as the process before this one left it once it is gone (a grant taken back, 免批准 turned
  /// on while this one started), and from then on acted on.
  async reload(): Promise<void> {
    let text: string | null = null;
    try {
      text = await readFile(this.#d.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("rig", "the rig's grants could not be read; none holds until they are signed again", { error: (error as Error).message });
    }
    // (stopped meanwhile: what it held is let go as it is, nothing written, no grant ended)
    if (this.#closed) return;
    this.#take(text);
    this.#held = false;
    this.#rev += 1;
    this.#look();
  }

  #secs(): number {
    return Math.floor(this.#fibers.now() / 1000);
  }

  #save(): void {
    // (held, the record is the process before's to write: one read before its last change is never written over it)
    if (this.#held) return;
    // Rebuild flat compatibility projections from authoritative workspace-scoped maps before writing.
    const flatGrants: Record<string, Live> = {};
    for (const bucket of Object.values(this.#kept.scopedGrants)) {
      for (const [req, live] of Object.entries(bucket)) flatGrants[req] = live;
    }
    const flatRevoked: Record<string, number> = { ...this.#kept.globalRevoked };
    for (const bucket of Object.values(this.#kept.scopedRevoked)) {
      for (const [req, exp] of Object.entries(bucket)) {
        if (exp > (flatRevoked[req] ?? -Infinity)) flatRevoked[req] = exp;
      }
    }
    this.#kept.grants = flatGrants;
    this.#kept.revoked = flatRevoked;
    this.#rev += 1;
    void this.#file.write(JSON.stringify(this.#kept)).catch((error) => log.warn("rig", "the rig's grants were not written", { error: (error as Error).message }));
  }

  written(): Promise<void> {
    return this.#file.written();
  }

  #selfFor(workspace: string): RigWs {
    const self = this.#d.selfFor(workspace);
    if (self === null) throw new Refusal("this machine is no rig of a workspace now");
    return self;
  }

  /// The person's own lock as brought (`chain`, the longest a station has): taken when it is the lock pinned for
  /// `workspace` and goes on from the one kept, or reconciles via `personChain` + `preservesRevocations` (e.g. a
  /// valid recovery-signed `chain.retire` fork).
  takeChain(workspace: string, chain: unknown): void {
    if (!Array.isArray(chain) || chain.length === 0) return;
    const self = this.#selfFor(workspace);
    const kept = this.#kept.chains[self.person] ?? [];
    const brought = chain as Entry[];
    let genesis: string;
    try {
      genesis = entryHash(brought[0]!);
    } catch {
      throw new Refusal("the lock brought is malformed");
    }
    if (genesis !== self.person) throw new Refusal("the lock brought is not the one this rig's person pinned on it");
    const common = Math.min(brought.length, kept.length);
    let diverges = false;
    for (let i = 0; i < common; i++) {
      if (!same(brought[i], kept[i])) {
        diverges = true;
        break;
      }
    }
    if (!diverges) {
      if (brought.length <= kept.length) return;
      try {
        personFold(brought, self.owner);
      } catch (error) {
        throw new Refusal(`the lock brought does not hold: ${(error as Error).message}`);
      }
      this.#kept.chains[self.person] = [...brought];
      this.#keysCache.clear();
      this.#purgeStalePersonState(workspace, self.person);
      return;
    }
    try {
      personFold(brought, self.owner);
    } catch (error) {
      throw new Refusal(`the lock brought does not hold: ${(error as Error).message}`);
    }
    let chosen: Entry[];
    try {
      const combined = [...kept, ...brought];
      chosen = personChain(combined, self.person).at.map((i) => combined[i]!);
      personFold(chosen, self.owner);
    } catch (error) {
      throw new Refusal(`the lock brought does not hold: ${(error as Error).message}`);
    }
    const sameAsKept = chosen.length === kept.length && chosen.every((e, i) => same(e, kept[i]));
    if (sameAsKept || !preservesRevocations(kept, chosen, entryHash)) {
      throw new Refusal("the lock brought is at odds with the one this rig has of its person");
    }
    this.#kept.chains[self.person] = [...chosen];
    this.#keysCache.clear();
    this.#purgeStalePersonState(workspace, self.person);
  }

  /// Purge grants, open settings, and devices signed by keys no longer active on `person` (including after
  /// `chain.retire`), stopping running tasks and cutting device connections across all workspaces sharing `person`.
  #purgeStalePersonState(workspace: string, person: string): void {
    const targets = new Set<string>([workspace]);
    for (const w of this.#d.workspaces()) {
      if (w.person === person) targets.add(w.workspace);
    }
    for (const [w, bound] of Object.entries(this.#kept.wsPersons)) {
      if (bound === person) targets.add(w);
    }
    const purged: { ws: string; removedDevs: string[] }[] = [];
    for (const tw of targets) {
      const sw = this.#d.selfFor(tw);
      if (sw === null || sw.person !== person) continue;
      const keys = this.#keys(sw);
      let wsChanged = false;
      const removedDevs: string[] = [];
      const s = this.#kept.settings[tw];
      if (s !== undefined && !keys.has(s.sig.key)) {
        if (s.body.sub === sw.owner) recordSettingsFloor(this.#kept, tw, sw.person, s.body.seq);
        delete this.#kept.settings[tw];
        wsChanged = true;
      }
      const wsGrants = this.#kept.scopedGrants[tw];
      if (wsGrants !== undefined) {
        for (const [req, live] of Object.entries(wsGrants)) {
          if (!keys.has(live.signed.sig.key)) {
            delete wsGrants[req];
            wsChanged = true;
          }
        }
        if (Object.keys(wsGrants).length === 0) delete this.#kept.scopedGrants[tw];
      }
      const wsDevs = this.#kept.devices[tw];
      if (wsDevs !== undefined) {
        for (const [devId, dev] of Object.entries(wsDevs)) {
          if (!keys.has(dev.sig.key)) {
            delete wsDevs[devId];
            removedDevs.push(devId);
            wsChanged = true;
          }
        }
        if (Object.keys(wsDevs).length === 0) delete this.#kept.devices[tw];
      }
      const wsDevSettings = this.#kept.deviceSettings[tw];
      if (wsDevSettings !== undefined) {
        for (const [devId, ds] of Object.entries(wsDevSettings)) {
          if (!keys.has(ds.sig.key)) {
            if (ds.body.sub === sw.owner) recordDeviceSettingsFloor(this.#kept, tw, sw.person, devId, ds.body.seq);
            delete wsDevSettings[devId];
            wsChanged = true;
          }
        }
        if (Object.keys(wsDevSettings).length === 0) delete this.#kept.deviceSettings[tw];
      }
      if (wsChanged) purged.push({ ws: tw, removedDevs });
    }
    this.#save();
    if (purged.length > 0) {
      for (const { ws: tw, removedDevs } of purged) {
        if (!this.open(tw)) {
          for (const r of this.#d.running()) {
            if (r.workspace === tw && this.#grantOf(tw, r.station, r.session) === null) void this.#d.stop(tw, r.station, r.session);
          }
        }
        for (const devId of removedDevs) this.#d.cut?.(tw, devId, null, null);
        for (const devId of Object.keys(this.#kept.devices[tw] ?? {})) {
          if (!this.open(tw) && !this.#deviceOpen(tw, devId)) this.#d.cut?.(tw, devId, null, null);
        }
        this.#d.changed(tw);
      }
      this.#look();
    }
  }

  #keys(self: RigWs): Set<string> {
    const chain = this.#kept.chains[self.person];
    if (chain === undefined || chain.length === 0) return new Set();
    let tip: string;
    try {
      tip = entryHash(chain[chain.length - 1]!);
    } catch {
      return new Set();
    }
    const ck = `${self.person}\0${self.owner}`;
    const hit = this.#keysCache.get(ck);
    if (hit !== undefined && hit.len === chain.length && hit.tip === tip) return hit.keys;
    const keys = activePersonKeys(chain, self.owner);
    this.#keysCache.set(ck, { len: chain.length, tip, keys });
    return keys;
  }

  #checked<B extends { sub: string; ws: string; rig: string }>(workspace: string, kind: Kind, signed: unknown): Signed<B> {
    const self = this.#selfFor(workspace);
    if (!wellFormed(kind, signed)) throw new Refusal(`not a rig's ${kind}`);
    const s = signed as Signed<B>;
    if (s.body.rig !== self.id || s.body.ws !== self.workspace) throw new Refusal("signed for another rig or workspace");
    if (s.body.sub !== self.owner) throw new Refusal("not signed by this rig's person");
    if (!this.#keys(self).has(s.sig.key)) throw new Refusal("signed by a key that is not on this rig's person's own lock");
    if (!signatureHolds(kind, s)) throw new Refusal("the signature does not hold");
    return s;
  }

  /// A grant its station brings: in force from now, until it ends. Until when at the latest (unix seconds).
  grant(workspace: string, peer: string, signed: unknown, chain?: unknown): { until: number } {
    this.takeChain(workspace, chain);
    const s = this.#checked<GrantBody>(workspace, "grant", signed);
    const b = s.body;
    if (b.station !== peer) throw new Refusal("a grant is brought by its chat's own station");
    const now = this.#secs();
    if (b.exp <= now) throw new Refusal("the grant has expired");
    if (
      b.request in (this.#kept.scopedRevoked[workspace] ?? {}) ||
      b.request in this.#kept.globalRevoked ||
      b.request in (this.#kept.scopedReleased[workspace] ?? {})
    ) {
      throw new Refusal("the grant was taken back");
    }
    const wsDevices = this.#kept.devices[workspace] ?? {};
    if (b.device !== undefined && !(b.device in wsDevices)) throw new Refusal("no such device on this rig");
    const wsGrants = (this.#kept.scopedGrants[workspace] ??= {});
    const was = wsGrants[b.request];
    wsGrants[b.request] = { signed: s, usedAt: was?.usedAt ?? this.#fibers.now() };
    this.#save();
    this.#look();
    this.#d.changed(workspace);
    return { until: b.exp };
  }

  /// A grant taken back by the person (signed), brought by any station of `workspace`.
  revoke(workspace: string, signed: unknown, chain?: unknown): void {
    this.takeChain(workspace, chain);
    const s = this.#checked<RevokeBody>(workspace, "revoke", signed);
    const live = this.#kept.scopedGrants[workspace]?.[s.body.request];
    (this.#kept.scopedRevoked[workspace] ??= {})[s.body.request] = live?.signed.body.exp ?? this.#secs() + TIMEOUT_MAX;
    if (live && live.signed.body.ws === workspace) this.#end(live, "revoked");
    else this.#save();
  }

  /// A grant given back by its own station (the chat archived, or its agent done with the rig).
  release(workspace: string, peer: string, request: string): boolean {
    const live = this.#kept.scopedGrants[workspace]?.[request];
    if (!live || live.signed.body.ws !== workspace || live.signed.body.station !== peer) return false;
    this.#end(live, "released");
    return true;
  }

  /// The settings as signed: taken when newer than those kept in `workspace`.
  settings(workspace: string, signed: unknown, chain?: unknown): void {
    this.takeChain(workspace, chain);
    const self = this.#selfFor(workspace);
    const s = this.#checked<SettingsBody>(workspace, "settings", signed);
    if (s.body.device !== undefined) return this.#deviceSettings(workspace, self, s);
    const had = this.#kept.settings[workspace] ?? null;
    const floor = this.#kept.settingsFloors[workspace]?.[self.person] ?? 0;
    if (had !== null && s.body.seq === had.body.seq && had.sig.sig === s.sig.sig) return;
    const minSeq = Math.max(had?.body.seq ?? 0, floor);
    if (s.body.seq <= minSeq) throw new Refusal("older than the settings this rig has");
    this.#kept.settings[workspace] = s;
    recordSettingsFloor(this.#kept, workspace, self.person, s.body.seq);
    this.#save();
    if (had?.body.open === true && !s.body.open) {
      for (const { workspace: rw, station, session } of this.#d.running()) {
        if (rw === workspace && this.#grantOf(workspace, station, session) === null) void this.#d.stop(workspace, station, session);
      }
      for (const id of Object.keys(this.#kept.devices[workspace] ?? {})) {
        if (!this.#deviceOpen(workspace, id)) this.#d.cut?.(workspace, id, null, null);
      }
    }
    this.#d.changed(workspace);
  }

  #deviceSettings(workspace: string, self: RigWs, s: Signed<SettingsBody>): void {
    const id = s.body.device!;
    const wsDevices = this.#kept.devices[workspace] ?? {};
    if (!(id in wsDevices)) throw new Refusal("no such device on this rig");
    const wsDevSettings = (this.#kept.deviceSettings[workspace] ??= {});
    const had = wsDevSettings[id];
    const floor = this.#kept.deviceSettingsFloors[workspace]?.[self.person]?.[id] ?? 0;
    if (had !== undefined && s.body.seq === had.body.seq && had.sig.sig === s.sig.sig) return;
    const minSeq = Math.max(had?.body.seq ?? 0, floor);
    if (s.body.seq <= minSeq) throw new Refusal("older than the settings this device has");
    wsDevSettings[id] = s;
    recordDeviceSettingsFloor(this.#kept, workspace, self.person, id, s.body.seq);
    this.#save();
    if (had?.body.open === true && !s.body.open && !this.open(workspace)) this.#d.cut?.(workspace, id, null, null);
    this.#d.changed(workspace);
  }

  /// A device attached to this rig in `workspace` by its person, or (`removed`) taken off it.
  device(workspace: string, signed: unknown, chain?: unknown): void {
    this.takeChain(workspace, chain);
    const self = this.#selfFor(workspace);
    const s = this.#checked<DeviceBody>(workspace, "device", signed);
    const id = s.body.device.id;
    const devFloor = this.#kept.deviceFloors[workspace]?.[self.person]?.[id];
    if (devFloor !== undefined) {
      if (s.body.removed) {
        if (s.body.at < devFloor) throw new Refusal("older than what this rig has of the device");
      } else if (s.body.at <= devFloor) {
        throw new Refusal("older than what this rig has of the device");
      }
    }
    const wsDevices = (this.#kept.devices[workspace] ??= {});
    const had = wsDevices[id];
    if (had !== undefined && s.body.at < had.body.at) throw new Refusal("older than what this rig has of the device");
    if (s.body.removed) {
      delete wsDevices[id];
      const existingDs = this.#kept.deviceSettings[workspace]?.[id];
      if (existingDs !== undefined) {
        recordDeviceSettingsFloor(this.#kept, workspace, self.person, id, existingDs.body.seq);
        delete this.#kept.deviceSettings[workspace]![id];
      }
      recordDeviceFloor(this.#kept, workspace, self.person, id, s.body.at);
      const removedGrants: Live[] = [];
      const wsGrants = this.#kept.scopedGrants[workspace];
      if (wsGrants !== undefined) {
        for (const [req, live] of Object.entries(wsGrants)) {
          if (live.signed.body.device === id) {
            delete wsGrants[req];
            const relBucket = (this.#kept.scopedReleased[workspace] ??= {});
            if (live.signed.body.exp > (relBucket[live.signed.body.request] ?? 0)) {
              relBucket[live.signed.body.request] = live.signed.body.exp;
            }
            removedGrants.push(live);
          }
        }
        if (Object.keys(wsGrants).length === 0) delete this.#kept.scopedGrants[workspace];
      }
      this.#save();
      this.#d.cut?.(workspace, id, null, null);
      for (const live of removedGrants) {
        const b = live.signed.body;
        this.#d.ended({ workspace, request: b.request, station: b.station, session: b.session, why: "removed", device: b.device });
      }
      this.#look();
    } else {
      wsDevices[id] = s;
      this.#save();
    }
    this.#d.changed(workspace);
  }

  /// The devices attached in `workspace`.
  devices(workspace: string): Device[] {
    return Object.values(this.#kept.devices[workspace] ?? {}).map((d) => d.body.device);
  }

  #deviceOpen(workspace: string, id: string): boolean {
    const self = this.#d.selfFor(workspace);
    const s = this.#kept.deviceSettings[workspace]?.[id];
    return self !== null && s !== undefined && s.body.open && this.#keys(self).has(s.sig.key);
  }

  /// Why a chat may not reach device `id` here now, or null.
  deviceRefusal(workspace: string, station: string, session: string, id: string, use = true): string | null {
    const self = this.#d.selfFor(workspace);
    if (self === null) return "this rig is of another workspace";
    const dev = this.#kept.devices[workspace]?.[id];
    if (dev === undefined || !this.#keys(self).has(dev.sig.key)) return "no such device on this rig";
    if (this.open(workspace) || this.#deviceOpen(workspace, id)) return null;
    if (use) this.#look();
    const live = this.#grantOf(workspace, station, session) ?? this.#deviceGrantOf(workspace, station, session, id);
    if (live === null) return "this chat has no grant of this device: ask for one with device_use (its owner approves it in still.fail)";
    if (use) this.#used(live);
    return null;
  }

  #deviceGrantOf(workspace: string, station: string, session: string, id: string): Live | null {
    const self = this.#d.selfFor(workspace);
    if (self === null) return null;
    const keys = this.#keys(self);
    for (const live of Object.values(this.#kept.scopedGrants[workspace] ?? {})) {
      const b = live.signed.body;
      if (b.ws === workspace && b.station === station && b.session === session && b.device === id && keys.has(live.signed.sig.key)) return live;
    }
    return null;
  }

  /// Unified authorization gate for storing an outer `rig.added` proof (`adds[workspace]`):
  /// only persists `s` when authorized by `self.person` (`personVerified`) OR by `verifyAdd` (`addRefusal` against the
  /// ready workspace lock). When the workspace lock is not ready yet (`verifyAdd === null`), holds `s` ephemerally in
  /// `#pendingAdds` (never persisted/exposed unverified) until `promotePendingAdd` verifies it. When the ready
  /// workspace lock rejects `s` (`verifyAdd === false`), never overwrites any existing proof and throws if `rejectInvalid`.
  #storeAdd(workspace: string, s: Signed<AddBody>, personVerified: boolean, requirePersonTrust: boolean, rejectInvalid: boolean): void {
    if (personVerified) {
      this.#pendingAdds.delete(workspace);
      this.#kept.adds[workspace] = s;
      this.#save();
      return;
    }
    if (this.#d.verifyAdd === undefined) {
      if (!requirePersonTrust) {
        this.#pendingAdds.delete(workspace);
        this.#kept.adds[workspace] = s;
        this.#save();
      }
      return;
    }
    const verdict = this.#d.verifyAdd(workspace, s);
    if (verdict === true) {
      this.#pendingAdds.delete(workspace);
      this.#kept.adds[workspace] = s;
      this.#save();
    } else if (verdict === false) {
      if (rejectInvalid) throw new Refusal("signed by a key the workspace's lock does not know as that member's own");
    } else {
      this.#pendingAdds.set(workspace, s);
    }
  }

  /// What the person signed taking this rig into `workspace` in security mode (`AddBody`).
  /// Every persisted proof must pass either owner personal-lock verification or workspace-lock `verifyAdd`.
  added(workspace: string, signed: unknown, pin?: unknown, chain?: unknown, requirePersonTrust = false): { lock: string | null } {
    const self = this.#selfFor(workspace);
    if (!wellFormed("add", signed)) throw new Refusal("not a rig's add");
    const s = signed as Signed<AddBody>;
    if (s.body.rig !== self.id || s.body.ws !== self.workspace || s.body.sub !== self.owner) throw new Refusal("signed for another rig, workspace or person");
    if (!signatureHolds("add", s)) throw new Refusal("the signature does not hold");
    const given = pin !== undefined && pin !== null;
    if (given) {
      if (!wellFormed("add", pin) || typeof (pin as Signed<AddBody>).body.lock !== "string") throw new Refusal("the pin names no lock");
      const p = pin as Signed<AddBody>;
      if (s.body.lock !== undefined && p.body.lock !== s.body.lock) throw new Refusal("the pin names another lock");
      if (chain !== undefined && chain !== null) this.takeChain(workspace, chain);
      const checked = this.#checked<AddBody>(workspace, "add", p);
      let outerPersonVerified = false;
      try {
        this.#checked<AddBody>(workspace, "add", s);
        outerPersonVerified = true;
      } catch {
        outerPersonVerified = false;
      }
      this.#storeAdd(workspace, s, outerPersonVerified, requirePersonTrust, false);
      return { lock: checked.body.lock ?? null };
    }
    let lock: string | null = null;
    let personVerified = false;
    let chainOk = true;
    let personError: unknown = null;
    try {
      if (chain !== undefined && chain !== null) this.takeChain(workspace, chain);
    } catch (error) {
      chainOk = false;
      personError = error;
    }
    if (chainOk) {
      try {
        const checked = this.#checked<AddBody>(workspace, "add", s);
        personVerified = true;
        lock = typeof checked.body.lock === "string" ? checked.body.lock : null;
      } catch (error) {
        personError = error;
      }
    }
    if (!personVerified && requirePersonTrust) {
      // Only return `RIG_ADD_NEEDS_PIN` when `takeChain` did not fail (no wrong-log mismatch) AND either the rig
      // already has `self.person`'s chain and the signing key is not on it, or no chain was brought for a brand-new
      // unpinned rig (a workspace-lock-signed legacy add where `chainForRigAdd` found no personal log).
      const hasKeptChain = (this.#kept.chains[self.person]?.length ?? 0) > 0;
      const keyNotOnLock = personError instanceof Refusal && personError.message.includes("not on this rig's person's own lock");
      const missingChain = (chain === undefined || chain === null) && !hasKeptChain;
      if (chainOk && ((hasKeptChain && keyNotOnLock) || missingChain)) throw new Refusal(RIG_ADD_NEEDS_PIN);
      throw personError ?? new Refusal("signed by a key not on this rig's person's own lock");
    }
    this.#storeAdd(workspace, s, personVerified, requirePersonTrust, true);
    return { lock };
  }

  /// Its person's word that this machine is to be a whole station again in `workspace` (`FullBody`).
  full(workspace: string, signed: unknown, chain?: unknown): Signed<FullBody> {
    this.takeChain(workspace, chain);
    const s = this.#checked<FullBody>(workspace, "full", signed);
    const now = this.#secs();
    if (s.body.at > now + 300 || now - s.body.at > FULL_FOR) throw new Refusal("signed too long ago: switch it again");
    return s;
  }

  /// Its person's word that this rig should join another workspace (`JoinBody`), forwarded via `workspace`.
  /// Note: `s.body.ws` is the target workspace to join, not `workspace`.
  join(workspace: string, signed: unknown, chain?: unknown): Signed<JoinBody> {
    const self = this.#selfFor(workspace);
    this.takeChain(workspace, chain);
    if (!wellFormed("join", signed)) throw new Refusal("not a rig's join");
    const s = signed as Signed<JoinBody>;
    if (s.body.rig !== self.id) throw new Refusal("signed for another rig");
    if (s.body.ws === self.workspace) throw new Refusal("already a rig in that workspace");
    if (s.body.sub !== self.owner) throw new Refusal("not signed by this rig's person");
    if (!this.#keys(self).has(s.sig.key)) throw new Refusal("signed by a key that is not on this rig's person's own lock");
    if (!signatureHolds("join", s)) throw new Refusal("the signature does not hold");
    const now = this.#secs();
    if (s.body.at > now + 300 || now - s.body.at > FULL_FOR) throw new Refusal("signed too long ago: join it again");
    return s;
  }

  /// Clears all state, stops running tasks, and cuts device connections for `ws` (when leaving or becoming full).
  clearWorkspace(ws: string): void {
    for (const r of this.#d.running()) {
      if (r.workspace === ws) void this.#d.stop(ws, r.station, r.session);
    }
    for (const id of Object.keys(this.#kept.devices[ws] ?? {})) {
      this.#d.cut?.(ws, id, null, null);
    }
    const person = this.#d.selfFor(ws)?.person ?? this.#kept.wsPersons[ws];
    if (person !== undefined) {
      const existingS = this.#kept.settings[ws];
      if (existingS !== undefined) recordSettingsFloor(this.#kept, ws, person, existingS.body.seq);
      for (const [devId, ds] of Object.entries(this.#kept.deviceSettings[ws] ?? {})) {
        recordDeviceSettingsFloor(this.#kept, ws, person, devId, ds.body.seq);
      }
    }
    let changed = false;
    if (ws in this.#kept.scopedGrants) { delete this.#kept.scopedGrants[ws]; changed = true; }
    if (ws in this.#kept.settings) { delete this.#kept.settings[ws]; changed = true; }
    if (ws in this.#kept.adds) { delete this.#kept.adds[ws]; changed = true; }
    this.#pendingAdds.delete(ws);
    if (ws in this.#kept.devices) { delete this.#kept.devices[ws]; changed = true; }
    if (ws in this.#kept.deviceSettings) { delete this.#kept.deviceSettings[ws]; changed = true; }
    if (ws in this.#kept.wsPersons) { delete this.#kept.wsPersons[ws]; changed = true; }
    if (changed) {
      this.#save();
      this.#look();
    }
  }

  /// Promote a pending dual-signature outer `rig.added` proof once the workspace lock can verify it via `verifyAdd`.
  /// Discards invalid/forged pending proofs without touching any existing stored proof.
  promotePendingAdd(workspace: string): boolean {
    const pending = this.#pendingAdds.get(workspace);
    if (pending === undefined || this.#held) return false;
    const verdict = this.#d.verifyAdd?.(workspace, pending) ?? null;
    if (verdict === null) return false;
    this.#pendingAdds.delete(workspace);
    if (!verdict) return false;
    this.#kept.adds[workspace] = pending;
    this.#save();
    return true;
  }

  proof(workspace: string): Signed<AddBody> | null {
    this.promotePendingAdd(workspace);
    return this.#kept.adds[workspace] ?? null;
  }

  open(workspace: string): boolean {
    const self = this.#d.selfFor(workspace);
    const s = this.#kept.settings[workspace];
    return (
      self !== null &&
      s !== undefined &&
      s.body.device === undefined &&
      s.body.open &&
      s.body.rig === self.id &&
      s.body.ws === self.workspace &&
      this.#keys(self).has(s.sig.key)
    );
  }

  #grantOf(workspace: string, station: string, session: string): Live | null {
    const self = this.#d.selfFor(workspace);
    if (self === null) return null;
    const keys = this.#keys(self);
    for (const live of Object.values(this.#kept.scopedGrants[workspace] ?? {})) {
      const b = live.signed.body;
      if (b.ws === workspace && b.station === station && b.session === session && b.device === undefined && keys.has(live.signed.sig.key)) return live;
    }
    return null;
  }

  /// Why a chat (`session` of `station` in `workspace`) may not use this rig now, or null.
  refusal(workspace: string, station: string, session: string): string | null {
    const self = this.#d.selfFor(workspace);
    if (self === null) return "this rig is of another workspace";
    if (this.open(workspace)) return null;
    this.#look();
    const live = this.#grantOf(workspace, station, session);
    if (live === null) return "this chat has no grant of this station, which only runs tasks: ask for one with station_use (its owner approves it in still.fail)";
    this.#used(live);
    return null;
  }

  #used(live: Live): void {
    const now = this.#fibers.now();
    const write = now - live.usedAt >= 60_000;
    live.usedAt = now;
    if (write) {
      this.#save();
      this.#look();
    }
  }

  /// Why a station in `workspace` may not reach a service on this rig now, or null.
  stationRefusal(workspace: string, station: string): string | null {
    const self = this.#d.selfFor(workspace);
    if (self === null) return "this rig is of another workspace";
    if (this.open(workspace)) return null;
    this.#look();
    const keys = this.#keys(self);
    const lives = Object.values(this.#kept.scopedGrants[workspace] ?? {}).filter(
      (g) => g.signed.body.ws === workspace && g.signed.body.station === station && g.signed.body.device === undefined && keys.has(g.signed.sig.key),
    );
    if (lives.length === 0) return "no chat of that station has a grant of this one";
    for (const live of lives) this.#used(live);
    return null;
  }

  /// What a station in `workspace` is told of this rig (`describe`).
  view(workspace: string): {
    owner: string; person: string; open: boolean; settings: number;
    grants: { request: string; station: string; session: string; chat: string; title: string; by: string; timeout: GrantBody["timeout"]; exp: number; until: number; device?: string }[];
    devices: (Device & { open: boolean; settings: number })[];
  } | null {
    const self = this.#d.selfFor(workspace);
    if (self === null) return null;
    this.#look();
    const keys = this.#keys(self);
    const wsDevices = this.#kept.devices[workspace] ?? {};
    const wsDevSettings = this.#kept.deviceSettings[workspace] ?? {};
    return {
      owner: self.owner,
      person: self.person,
      open: this.open(workspace),
      settings: this.#kept.settings[workspace] && keys.has(this.#kept.settings[workspace]!.sig.key) ? this.#kept.settings[workspace]!.body.seq : 0,
      grants: Object.values(this.#kept.scopedGrants[workspace] ?? {})
        .filter((g) => g.signed.body.ws === workspace && keys.has(g.signed.sig.key))
        .map((g) => {
          const b = g.signed.body;
          return { request: b.request, station: b.station, session: b.session, chat: b.chat, title: b.title, by: b.by, timeout: b.timeout, exp: b.exp, until: this.#until(g), ...(b.device !== undefined ? { device: b.device } : {}) };
        }),
      devices: Object.values(wsDevices)
        .filter((d) => keys.has(d.sig.key))
        .map((d) => ({ ...d.body.device, open: this.#deviceOpen(workspace, d.body.device.id), settings: wsDevSettings[d.body.device.id] && keys.has(wsDevSettings[d.body.device.id]!.sig.key) ? wsDevSettings[d.body.device.id]!.body.seq : 0 })),
    };
  }

  #until(g: Live): number {
    const b = g.signed.body;
    return b.timeout.kind === "idle" ? Math.min(b.exp, Math.floor(g.usedAt / 1000) + b.timeout.seconds) : b.exp;
  }

  #end(live: Live, why: Ended["why"]): void {
    const b = live.signed.body;
    const ws = b.ws;
    const wsBucket = this.#kept.scopedGrants[ws];
    if (wsBucket !== undefined) {
      delete wsBucket[b.request];
      if (Object.keys(wsBucket).length === 0) delete this.#kept.scopedGrants[ws];
    }
    if (why === "released" || why === "removed") {
      const bucket = (this.#kept.scopedReleased[ws] ??= {});
      const prev = bucket[b.request] ?? 0;
      if (b.exp > prev) bucket[b.request] = b.exp;
    }
    this.#save();
    if (b.device !== undefined) {
      if (this.#grantOf(ws, b.station, b.session) === null && !this.open(ws) && !this.#deviceOpen(ws, b.device)) this.#d.cut?.(ws, b.device, b.station, b.session);
    } else if (this.#grantOf(ws, b.station, b.session) === null && !this.open(ws)) {
      void this.#d.stop(ws, b.station, b.session);
      for (const id of Object.keys(this.#kept.devices[ws] ?? {})) {
        if (this.#deviceGrantOf(ws, b.station, b.session, id) === null && !this.#deviceOpen(ws, id)) this.#d.cut?.(ws, id, b.station, b.session);
      }
    }
    this.#d.ended({ workspace: ws, request: b.request, station: b.station, session: b.session, why, ...(b.device !== undefined ? { device: b.device } : {}) });
    this.#d.changed(ws);
    this.#look();
  }

  #look(): void {
    this.#armed?.();
    this.#armed = null;
    // (held, no grant ends by what may be out of date: the process before ends it, or this one once it reads the record again)
    if (this.#held) return;
    const now = this.#secs();
    let next = Infinity;
    for (const bucket of Object.values(this.#kept.scopedGrants)) {
      for (const live of Object.values(bucket)) {
        const b = live.signed.body;
        if (b.exp <= now) {
          this.#end(live, "expired");
          return;
        }
        if (b.timeout.kind === "idle") {
          if (this.#d.busy(b.ws, b.station, b.session)) live.usedAt = this.#fibers.now();
          else if (Math.floor(live.usedAt / 1000) + b.timeout.seconds <= now) {
            this.#end(live, "idle");
            return;
          }
        }
        next = Math.min(next, this.#until(live));
      }
    }
    for (const [request, exp] of Object.entries(this.#kept.globalRevoked)) if (exp <= now) delete this.#kept.globalRevoked[request];
    for (const [ws, bucket] of Object.entries(this.#kept.scopedRevoked)) {
      for (const [request, exp] of Object.entries(bucket)) if (exp <= now) delete bucket[request];
      if (Object.keys(bucket).length === 0) delete this.#kept.scopedRevoked[ws];
    }
    for (const [ws, bucket] of Object.entries(this.#kept.scopedReleased)) {
      for (const [request, exp] of Object.entries(bucket)) if (exp <= now) delete bucket[request];
      if (Object.keys(bucket).length === 0) delete this.#kept.scopedReleased[ws];
    }
    if (next !== Infinity) this.#armed = this.#fibers.after(Math.max(1, next - now) * 1000, () => this.#look());
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#armed?.();
    if (this.#d.fibers === undefined) await this.#fibers.close();
    await this.#file.written();
  }
}

/// Parses `grants.json` supporting both the per-workspace format and the legacy single-workspace format.
function parseKept(raw: any): Kept {
  const chains: Record<string, Entry[]> = {};
  if (raw?.chains !== null && typeof raw?.chains === "object" && !Array.isArray(raw?.chains)) {
    for (const [person, list] of Object.entries(raw.chains)) {
      if (Array.isArray(list) && list.length > 0) chains[person] = list as Entry[];
    }
  } else if (Array.isArray(raw?.chain) && raw.chain.length > 0) {
    try {
      const genesis = entryHash(raw.chain[0] as Entry);
      chains[genesis] = raw.chain as Entry[];
    } catch {}
  }

  const settings: Record<string, Signed<SettingsBody>> = {};
  if (wellFormed("settings", raw?.settings) && (raw.settings as Signed<SettingsBody>).body.device === undefined) {
    settings[(raw.settings as Signed<SettingsBody>).body.ws] = raw.settings;
  } else if (raw?.settings !== null && typeof raw?.settings === "object" && !Array.isArray(raw?.settings)) {
    for (const [ws, s] of Object.entries(raw.settings)) {
      if (wellFormed("settings", s) && (s as Signed<SettingsBody>).body.ws === ws && (s as Signed<SettingsBody>).body.device === undefined) {
        settings[ws] = s as Signed<SettingsBody>;
      }
    }
  }

  const adds: Record<string, Signed<AddBody>> = {};
  if (wellFormed("add", raw?.add)) {
    adds[(raw.add as Signed<AddBody>).body.ws] = raw.add;
  } else if (raw?.adds !== null && typeof raw?.adds === "object" && !Array.isArray(raw?.adds)) {
    for (const [ws, a] of Object.entries(raw.adds)) {
      if (wellFormed("add", a) && (a as Signed<AddBody>).body.ws === ws) adds[ws] = a as Signed<AddBody>;
    }
  }

  const scopedGrants: Record<string, Record<string, Live>> = {};
  if (raw?.scopedGrants !== null && typeof raw?.scopedGrants === "object" && !Array.isArray(raw?.scopedGrants)) {
    for (const [ws, bucket] of Object.entries(raw.scopedGrants)) {
      if (bucket !== null && typeof bucket === "object" && !Array.isArray(bucket)) {
        const clean: Record<string, Live> = {};
        for (const [req, g] of Object.entries(bucket as Record<string, Live>)) {
          if (wellFormed("grant", g?.signed) && Number.isSafeInteger(g.usedAt) && g.signed.body.ws === ws && g.signed.body.request === req) {
            clean[req] = g;
          }
        }
        if (Object.keys(clean).length > 0) scopedGrants[ws] = clean;
      }
    }
  } else if (raw?.grants !== null && typeof raw?.grants === "object" && !Array.isArray(raw?.grants)) {
    for (const [, g] of Object.entries(raw.grants as Record<string, Live>)) {
      if (wellFormed("grant", g?.signed) && Number.isSafeInteger(g.usedAt)) {
        (scopedGrants[g.signed.body.ws] ??= {})[g.signed.body.request] = g;
      }
    }
  }
  const grants: Record<string, Live> = {};
  for (const bucket of Object.values(scopedGrants)) {
    for (const [req, g] of Object.entries(bucket)) grants[req] = g;
  }

  const scopedRevoked: Record<string, Record<string, number>> = {};
  const globalRevoked: Record<string, number> = {};
  if (raw?.scopedRevoked !== null && typeof raw?.scopedRevoked === "object" && !Array.isArray(raw?.scopedRevoked)) {
    const covered = new Set<string>();
    for (const [ws, bucket] of Object.entries(raw.scopedRevoked)) {
      if (bucket !== null && typeof bucket === "object" && !Array.isArray(bucket)) {
        const clean: Record<string, number> = {};
        for (const [req, exp] of Object.entries(bucket as Record<string, unknown>)) {
          if (typeof exp === "number" && Number.isSafeInteger(exp)) {
            clean[req] = exp;
            covered.add(req);
          }
        }
        if (Object.keys(clean).length > 0) scopedRevoked[ws] = clean;
      }
    }
    if (raw?.globalRevoked !== null && typeof raw?.globalRevoked === "object" && !Array.isArray(raw?.globalRevoked)) {
      for (const [req, exp] of Object.entries(raw.globalRevoked as Record<string, unknown>)) {
        if (typeof exp === "number" && Number.isSafeInteger(exp)) globalRevoked[req] = exp;
      }
    }
    if (raw?.revoked !== null && typeof raw?.revoked === "object" && !Array.isArray(raw?.revoked)) {
      for (const [req, exp] of Object.entries(raw.revoked as Record<string, unknown>)) {
        if (typeof exp === "number" && Number.isSafeInteger(exp) && !covered.has(req)) globalRevoked[req] = exp;
      }
    }
  } else if (raw?.revoked !== null && typeof raw?.revoked === "object" && !Array.isArray(raw?.revoked)) {
    for (const [req, exp] of Object.entries(raw.revoked as Record<string, unknown>)) {
      if (typeof exp === "number" && Number.isSafeInteger(exp)) globalRevoked[req] = exp;
    }
  }
  const revoked: Record<string, number> = { ...globalRevoked };
  for (const bucket of Object.values(scopedRevoked)) {
    for (const [req, exp] of Object.entries(bucket)) {
      if (exp > (revoked[req] ?? -Infinity)) revoked[req] = exp;
    }
  }

  const devices: Record<string, Record<string, Signed<DeviceBody>>> = {};
  if (raw?.devices !== null && typeof raw?.devices === "object" && !Array.isArray(raw?.devices)) {
    for (const [k, v] of Object.entries(raw.devices)) {
      if (wellFormed("device", v)) {
        const d = v as Signed<DeviceBody>;
        if (d.body.device.id === k && !d.body.removed) (devices[d.body.ws] ??= {})[k] = d;
      } else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        const bucket: Record<string, Signed<DeviceBody>> = {};
        for (const [id, dv] of Object.entries(v as Record<string, unknown>)) {
          if (wellFormed("device", dv)) {
            const d = dv as Signed<DeviceBody>;
            if (d.body.ws === k && d.body.device.id === id && !d.body.removed) bucket[id] = d;
          }
        }
        if (Object.keys(bucket).length > 0) devices[k] = bucket;
      }
    }
  }

  const deviceSettings: Record<string, Record<string, Signed<SettingsBody>>> = {};
  if (raw?.deviceSettings !== null && typeof raw?.deviceSettings === "object" && !Array.isArray(raw?.deviceSettings)) {
    for (const [k, v] of Object.entries(raw.deviceSettings)) {
      if (wellFormed("settings", v)) {
        const s = v as Signed<SettingsBody>;
        if (s.body.device === k) (deviceSettings[s.body.ws] ??= {})[k] = s;
      } else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
        const bucket: Record<string, Signed<SettingsBody>> = {};
        for (const [id, sv] of Object.entries(v as Record<string, unknown>)) {
          if (wellFormed("settings", sv)) {
            const s = sv as Signed<SettingsBody>;
            if (s.body.ws === k && s.body.device === id) bucket[id] = s;
          }
        }
        if (Object.keys(bucket).length > 0) deviceSettings[k] = bucket;
      }
    }
  }

  const scopedReleased: Record<string, Record<string, number>> = {};
  if (raw?.scopedReleased !== null && typeof raw?.scopedReleased === "object" && !Array.isArray(raw?.scopedReleased)) {
    for (const [ws, bucket] of Object.entries(raw.scopedReleased)) {
      if (bucket !== null && typeof bucket === "object" && !Array.isArray(bucket)) {
        const clean: Record<string, number> = {};
        for (const [req, exp] of Object.entries(bucket as Record<string, unknown>)) {
          if (typeof exp === "number" && Number.isSafeInteger(exp)) clean[req] = exp;
        }
        if (Object.keys(clean).length > 0) scopedReleased[ws] = clean;
      }
    }
  }

  const parseTwoLevelFloors = (obj: unknown): Record<string, Record<string, number>> => {
    const out: Record<string, Record<string, number>> = {};
    if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [ws, pmap] of Object.entries(obj)) {
        if (pmap !== null && typeof pmap === "object" && !Array.isArray(pmap)) {
          const clean: Record<string, number> = {};
          for (const [p, v] of Object.entries(pmap as Record<string, unknown>)) {
            if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) clean[p] = v;
          }
          if (Object.keys(clean).length > 0) out[ws] = clean;
        }
      }
    }
    return out;
  };
  const parseThreeLevelFloors = (obj: unknown): Record<string, Record<string, Record<string, number>>> => {
    const out: Record<string, Record<string, Record<string, number>>> = {};
    if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
      for (const [ws, pmap] of Object.entries(obj)) {
        if (pmap !== null && typeof pmap === "object" && !Array.isArray(pmap)) {
          const cleanP: Record<string, Record<string, number>> = {};
          for (const [p, dmap] of Object.entries(pmap as Record<string, unknown>)) {
            if (dmap !== null && typeof dmap === "object" && !Array.isArray(dmap)) {
              const cleanD: Record<string, number> = {};
              for (const [d, v] of Object.entries(dmap as Record<string, unknown>)) {
                if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) cleanD[d] = v;
              }
              if (Object.keys(cleanD).length > 0) cleanP[p] = cleanD;
            }
          }
          if (Object.keys(cleanP).length > 0) out[ws] = cleanP;
        }
      }
    }
    return out;
  };

  const wsPersons: Record<string, string> = {};
  if (raw?.wsPersons !== null && typeof raw?.wsPersons === "object" && !Array.isArray(raw?.wsPersons)) {
    for (const [ws, p] of Object.entries(raw.wsPersons as Record<string, unknown>)) {
      if (typeof p === "string" && p.length > 0) wsPersons[ws] = p;
    }
  }
  const settingsFloors = parseTwoLevelFloors(raw?.settingsFloors);
  const deviceSettingsFloors = parseThreeLevelFloors(raw?.deviceSettingsFloors);
  const deviceFloors = parseThreeLevelFloors(raw?.deviceFloors);

  return {
    chains,
    settings,
    adds,
    grants,
    revoked,
    scopedGrants,
    scopedRevoked,
    globalRevoked,
    scopedReleased,
    devices,
    deviceSettings,
    wsPersons,
    settingsFloors,
    deviceSettingsFloors,
    deviceFloors,
  };
}

const same = (a: unknown, b: unknown) => {
  try {
    return entryHash(a as Entry) === entryHash(b as Entry);
  } catch {
    return false;
  }
};
