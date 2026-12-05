// The disk of the station's data running low, in two steps (agents.ts `relieving`). Every DISK_EVERY_MS it is looked at;
// under the soft mark (`diskSoft`: DISK_SOFT_BYTES, or a tenth of the disk where that is more) every DISK_SOFT_EVERY_MS,
// and what is made again when asked for goes first: thumbnails, half-done downloads, old copies of the config,
// readings of transcripts gone (ops/storage.ts `Upkeep.renewables`), then the mirrors of other stations' tasks not in use
// (jobs/remote.ts `relieve`). Under the low mark (`diskLow`: DISK_LOW_BYTES, or a tenth of the disk where that is less),
// a full reclamation pass runs (throttled to once per RELIEVE_FULL_EVERY_MS = 30 min) across all four steps without
// stopping early between steps: idle unarchived rebuildables (1h threshold, sessions/lifecycle.ts `relieveIdleRebuildable`),
// archived workspaces before their time (`relieveArchived`), orphaned UUID transcripts under `<data>` older than 7 days
// (ops/storage.ts `relieveOrphanTranscripts`), and unreferenced shared clones in `<data>/repos` untouched for 3 days
// (`relieveRepos`, cleaning local branches and bundling >14d stale unpushed branches first). Only the mirrors went at first: a station, which runs no one's tasks, had
// none, and its 89G disk was down to 2.3G free with 10G of archived workspaces waiting out their week (2026-10-25). And
// only under 20 GiB at all, every five minutes, while remote/sessions grew to 63 GiB in five days (2026-11-15).

import { lstat, readFile, realpath, statfs } from "node:fs/promises";
import { platform } from "../platform/index.ts";
import { inside } from "./paths.ts";

export type MachineRole = "personal" | "dedicated";

export type MachineRoleResolution = {
  machine: MachineRole;
  source: "config" | "monoid-vm" | "default";
};

/// Whether a Linux `/proc/cmdline` string contains a standalone `monoid.vm=<non-empty>` kernel parameter token.
export function hasMonoidVmCmdlineToken(cmdline: string): boolean {
  for (const tok of cmdline.trim().split(/\s+/)) {
    if (tok.startsWith("monoid.vm=") && tok.length > "monoid.vm=".length) return true;
  }
  return false;
}

/// Pure deterministic machine-role resolver:
/// 1. Explicit `config.json` `"machine": "personal" | "dedicated"` wins unconditionally;
/// 2. Unset: `"dedicated"` ONLY when `isLinux`, `/proc/cmdline` has standalone `monoid.vm=<val>`,
///    `/data/.monoid/system` is a regular non-symlink file, and `realData` lies strictly inside `/data`;
/// 3. Everything else defaults to `"personal"`.
export function resolveMachineRolePure(input: {
  rawConfig: unknown;
  isLinux: boolean;
  procCmdline: string | null;
  monoidSystemRegularFile: boolean;
  realData: string | null;
}): MachineRoleResolution {
  const cfgMachine =
    input.rawConfig !== null && typeof input.rawConfig === "object" && !Array.isArray(input.rawConfig)
      ? (input.rawConfig as Record<string, unknown>).machine
      : undefined;
  if (cfgMachine === "dedicated") return { machine: "dedicated", source: "config" };
  if (cfgMachine === "personal") return { machine: "personal", source: "config" };
  if (cfgMachine !== undefined && cfgMachine !== null) return { machine: "personal", source: "default" };
  if (
    input.isLinux &&
    input.monoidSystemRegularFile &&
    input.procCmdline !== null &&
    hasMonoidVmCmdlineToken(input.procCmdline) &&
    input.realData !== null &&
    inside(input.realData, "/data")
  ) {
    return { machine: "dedicated", source: "monoid-vm" };
  }
  return { machine: "personal", source: "default" };
}

/// Resolves the host machine role (`"personal"` vs `"dedicated"`), probing `/data/.monoid/system` and
/// `/proc/cmdline` only on Linux when `config.json` leaves `"machine"` unset.
export async function resolveMachineRole(
  rawConfig: unknown,
  dataDir: string,
  probes?: {
    os?: string;
    procCmdlinePath?: string;
    monoidSystemPath?: string;
  },
): Promise<MachineRoleResolution> {
  const cfgMachine =
    rawConfig !== null && typeof rawConfig === "object" && !Array.isArray(rawConfig)
      ? (rawConfig as Record<string, unknown>).machine
      : undefined;
  if (cfgMachine === "dedicated") return { machine: "dedicated", source: "config" };
  if (cfgMachine === "personal") return { machine: "personal", source: "config" };
  if (cfgMachine !== undefined && cfgMachine !== null) return { machine: "personal", source: "default" };

  const osName = probes?.os ?? platform.os;
  if (osName !== "linux") return { machine: "personal", source: "default" };

  const markerPath = probes?.monoidSystemPath ?? "/data/.monoid/system";
  const markerSt = await lstat(markerPath).catch(() => null);
  if (markerSt === null || !markerSt.isFile() || markerSt.isSymbolicLink()) {
    return { machine: "personal", source: "default" };
  }
  const [cmdline, realData] = await Promise.all([
    readFile(probes?.procCmdlinePath ?? "/proc/cmdline", "utf8").catch(() => null),
    realpath(dataDir).catch(() => null),
  ]);
  return resolveMachineRolePure({
    rawConfig,
    isLinux: true,
    procCmdline: cmdline,
    monoidSystemRegularFile: true,
    realData,
  });
}

/// The low mark's most: under it (or a tenth of the disk, where that is less) what can go goes.
export const DISK_LOW_BYTES = 20 * 1024 ** 3;
/// The soft mark's least: under it (or a tenth of the disk, where that is more) the station starts making room.
export const DISK_SOFT_BYTES = 30 * 1024 ** 3;
/// How often the station looks at its free space.
export const DISK_EVERY_MS = 5 * 60_000;
/// How often while under the soft mark.
export const DISK_SOFT_EVERY_MS = 30_000;
/// Short cache TTL for on-demand low-disk admission checks (remote tasks, mirror sync, uploads).
export const DISK_CHECK_CACHE_MS = 10_000;

/// The bytes free for the station on the disk holding `path`.
export async function diskFree(path: string): Promise<number> {
  const st = await statfs(path);
  return st.bavail * st.bsize;
}

/// The low mark of a disk of `total` bytes: a disk of less than 200 GiB is low under a tenth of it, not under 20 GiB,
/// which on a small disk would be low (archived workspaces emptied early) all the time.
export const diskLow = (total: number): number => Math.min(DISK_LOW_BYTES, total / 10);

/// The soft mark of a disk of `total` bytes.
export const diskSoft = (total: number): number => Math.max(DISK_SOFT_BYTES, total / 10);

export type DiskTier = "ok" | "soft" | "low";

/// Where a disk with `free` of `total` bytes free stands: well, under the soft mark, or low.
export function diskTier(free: number, total: number): DiskTier {
  if (free < diskLow(total)) return "low";
  return free < diskSoft(total) ? "soft" : "ok";
}

/// Hysteresis for pausing new incoming work under low disk: enters paused on `"low"`,
/// clears only on `"ok"`, and holds its current state across the `"soft"` band (`diskLow..diskSoft`).
export function nextDiskLowPaused(paused: boolean, tier: DiskTier): boolean {
  if (tier === "low") return true;
  if (tier === "ok") return false;
  return paused;
}

/// Caches local disk-tier probes for `cacheMs` (default `DISK_CHECK_CACHE_MS`) with hysteresis
/// (`nextDiskLowPaused`), single-flighting concurrent checks and failing open on probe errors.
export class DiskLowGate {
  #paused = false;
  #hasChecked = false;
  #checkedAt = 0;
  #inflight: Promise<boolean> | null = null;
  readonly #probe: () => Promise<DiskTier>;
  readonly #now: () => number;
  readonly #cacheMs: number;

  constructor(probe: () => Promise<DiskTier>, opts?: { now?: () => number; cacheMs?: number }) {
    this.#probe = probe;
    this.#now = opts?.now ?? (() => 0);
    this.#cacheMs = opts?.cacheMs ?? DISK_CHECK_CACHE_MS;
  }

  /// Apply an externally sampled `tier` (for example from periodic `relieving()`).
  update(tier: DiskTier, at = this.#now()): boolean {
    this.#paused = nextDiskLowPaused(this.#paused, tier);
    this.#hasChecked = true;
    this.#checkedAt = at;
    return this.#paused;
  }

  /// Last observed pause state without probing disk.
  paused(): boolean {
    return this.#paused;
  }

  /// Returns whether incoming writes should be refused, refreshing at most once per `cacheMs`.
  async isPaused(): Promise<boolean> {
    const now = this.#now();
    if (this.#hasChecked && now - this.#checkedAt < this.#cacheMs) {
      return this.#paused;
    }
    if (this.#inflight !== null) return await this.#inflight;
    const run = this.#probe()
      .then((tier) => this.update(tier, this.#now()))
      .catch(() => {
        this.#hasChecked = true;
        this.#checkedAt = this.#now();
        return this.#paused;
      })
      .finally(() => {
        if (this.#inflight === run) this.#inflight = null;
      });
    this.#inflight = run;
    return await run;
  }
}
/// How long until the disk is looked at again, as it stands.
export const diskEvery = (tier: DiskTier): number => (tier === "ok" ? DISK_EVERY_MS : DISK_SOFT_EVERY_MS);
