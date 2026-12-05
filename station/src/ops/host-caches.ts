// Host rebuildable build-cache governance on `"dedicated"` machines (`station/src/ops/disk.ts` `MachineRole`).
//
// Invariants:
// - `"personal"` machines perform ZERO syscalls outside `<data>` (even `~/stillfail-ci` is untouched).
// - `"dedicated"` machines clean ONLY hardcoded producer-contract caches owned by the station's OS UID:
//   `<home>/stillfail-ci/mbui/mbc/<2hex>/<40hex>` (`libs/ui/tools/mbc/mbc.mbt` touches unit dirs on hit
//   and holds POSIX `flock(LOCK_EX)` on `<40hex>.lock` while compiling; idle `ok=12h`, `soft=3h`, `low=1h`).
//   Skipped on Windows where `mbc_lock` is a no-op.
// - Never unlinks `<40hex>.lock` (preserves POSIX inode identity for concurrent `mbc_lock` waiters); acquires
//   non-blocking `flock(LOCK_EX | LOCK_NB)` with `O_NOFOLLOW`, re-stats unit mtime under the lock, removes only
//   the `<40hex>/` unit directory, and releases the lock.
// - Cross-volume pressure safety: if `<data>` is on `"soft"`/`"low"` pressure while `mbui/mbc` lives on a
//   different filesystem (or `<data>` device ID is unknown), clamps to the `"ok"` (12h) window rather than
//   skipping or accelerating eviction on an unrelated volume.
// - Suppresses pressure-shortened windows for 6h (`EXTERNAL_NO_GAIN_BACKOFF_MS`) when removing >= 64 MiB of
//   logical cache files increases free disk space by < 64 MiB (e.g. blocks pinned by external Btrfs snapshots).
import { lstat, readdir, realpath, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { platform } from "../platform/index.ts";
import { diskFree, type MachineRole } from "./disk.ts";
import { wall } from "./fibers.ts";
import { log } from "./log.ts";
import { endCommand, startCommand } from "./processes.ts";
import { yieldLoop } from "./walk.ts";

const MiB = 1024 ** 2;
const HOUR = 3_600_000;

export const EXTERNAL_CACHES_EVERY_MS = HOUR;
export const EXTERNAL_CACHES_PRESSURE_MS = 30 * 60_000;
export const EXTERNAL_NO_GAIN_BYTES = 64 * MiB;
export const EXTERNAL_NO_GAIN_BACKOFF_MS = 6 * HOUR;

export const MBC_IDLE_OK_MS = 12 * HOUR;
export const MBC_IDLE_SOFT_MS = 3 * HOUR;
export const MBC_IDLE_LOW_MS = HOUR;

const HEX2_RE = /^[0-9a-f]{2}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const LOCK_HELPER_TIMEOUT_MS = 5_000;

export type FlockAttempt =
  | { status: "acquired"; release: () => Promise<void> }
  | { status: "missing" }
  | { status: "busy" }
  | { status: "error" };

export type TryFlockFn = (lockPath: string, create: boolean) => Promise<FlockAttempt>;

export type NoGainState = { until: number };

export type DedicatedCacheCleanResult = {
  mbcUnitsRemoved: number;
  logicalBytesRemoved: number;
  noGainBackoffTriggered: boolean;
};

const PYTHON_FLOCK_HELPER = `
import errno, fcntl, os, stat, sys
held = {}
seq = 0
for raw in sys.stdin:
    line = raw.rstrip("\\r\\n")
    if not line:
        continue
    parts = line.split("\\t")
    op = parts[0]
    if op == "LOCK":
        create = parts[1] == "1"
        path = parts[2]
        flags = (os.O_CREAT | os.O_RDWR if create else os.O_RDWR) | os.O_APPEND | getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            fd = os.open(path, flags, 0o600)
        except OSError as e:
            if not create and e.errno in (errno.ENOENT, errno.ENOTDIR):
                sys.stdout.write("MISSING\\n")
            else:
                sys.stdout.write("ERR\\n")
            sys.stdout.flush()
            continue
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                os.close(fd)
                sys.stdout.write("ERR\\n")
                sys.stdout.flush()
                continue
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as e:
            os.close(fd)
            if e.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
                sys.stdout.write("BUSY\\n")
            else:
                sys.stdout.write("ERR\\n")
            sys.stdout.flush()
            continue
        seq += 1
        tok = str(seq)
        held[tok] = fd
        sys.stdout.write("OK\\t" + tok + "\\n")
        sys.stdout.flush()
    elif op == "UNLOCK":
        tok = parts[1]
        fd = held.pop(tok, None)
        if fd is not None:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except OSError:
                pass
            try:
                os.close(fd)
            except OSError:
                pass
        sys.stdout.write("DONE\\n")
        sys.stdout.flush()
`;

class SubprocessFlockSession {
  readonly #child;
  #buffer = "";
  #pending: ((line: string | null) => void) | null = null;
  #closed = false;

  private constructor(child: ReturnType<typeof startCommand>) {
    this.#child = child;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      this.#buffer += chunk;
      this.#drain();
    });
    const markClosed = () => {
      this.#closed = true;
      const waiter = this.#pending;
      this.#pending = null;
      waiter?.(null);
    };
    child.once("error", (err) => {
      log.warn("upkeep", "python3 flock helper failed for dedicated mbc cache cleanup", {
        error: (err as Error).message,
      });
      markClosed();
    });
    child.on("close", markClosed);
  }

  static open(): SubprocessFlockSession | null {
    if (platform.os === "windows") return null;
    try {
      const child = startCommand("python3", ["-I", "-u", "-c", PYTHON_FLOCK_HELPER], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      return new SubprocessFlockSession(child);
    } catch {
      return null;
    }
  }

  #drain(): void {
    if (this.#pending === null) return;
    const nl = this.#buffer.indexOf("\n");
    if (nl < 0) return;
    const line = this.#buffer.slice(0, nl).replace(/\r$/, "");
    this.#buffer = this.#buffer.slice(nl + 1);
    const waiter = this.#pending;
    this.#pending = null;
    waiter(line);
  }

  #ask(cmd: string): Promise<string | null> {
    if (this.#closed || !this.#child.stdin || this.#pending !== null) return Promise.resolve(null);
    return new Promise((resolve) => {
      // timer: a deadline to a process (non-blocking flock helper reply)
      const cancel = wall.after(LOCK_HELPER_TIMEOUT_MS, () => {
        if (this.#pending !== finish) return;
        this.#pending = null;
        this.close();
        resolve(null);
      });
      const finish = (line: string | null) => {
        cancel();
        resolve(line);
      };
      this.#pending = finish;
      this.#child.stdin!.write(`${cmd}\n`, (err) => {
        if (err && this.#pending === finish) {
          this.#pending = null;
          cancel();
          resolve(null);
        }
      });
      this.#drain();
    });
  }

  tryLock: TryFlockFn = async (lockPath, create) => {
    if (lockPath.includes("\n") || lockPath.includes("\r") || lockPath.includes("\t")) return { status: "error" };
    const reply = await this.#ask(`LOCK\t${create ? "1" : "0"}\t${lockPath}`);
    if (reply === null) return { status: "error" };
    if (reply.startsWith("OK\t")) {
      const tok = reply.slice(3);
      let released = false;
      return {
        status: "acquired",
        release: async () => {
          if (released) return;
          released = true;
          await this.#ask(`UNLOCK\t${tok}`);
        },
      };
    }
    if (reply === "MISSING") return { status: "missing" };
    if (reply === "BUSY") return { status: "busy" };
    return { status: "error" };
  };

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#child.stdin?.end();
    } catch {}
    endCommand(this.#child, "SIGTERM");
  }
}

async function verifyOwnedRealDir(
  dirPath: string,
  expectedUid: number | null,
  expectedDev?: number,
): Promise<{ dev: number; mtimeMs: number } | null> {
  const st = await lstat(dirPath).catch(() => null);
  if (st === null || !st.isDirectory() || st.isSymbolicLink()) return null;
  if (expectedDev !== undefined && Number(st.dev) !== expectedDev) return null;
  if (expectedUid !== null && Number(st.uid) !== expectedUid) return null;
  return { dev: Number(st.dev), mtimeMs: Number(st.mtimeMs) };
}

export async function cleanDedicatedCaches(
  dataDir: string,
  role: MachineRole,
  tier: "ok" | "soft" | "low",
  now: number,
  options?: {
    homeDir?: string;
    uid?: number | null;
    tryLock?: TryFlockFn;
    freeBytes?: (path: string) => Promise<number>;
    noGain?: NoGainState;
    isDedicated?: () => Promise<boolean> | boolean;
  },
): Promise<DedicatedCacheCleanResult> {
  if (role !== "dedicated" || (platform.os === "windows" && !options?.tryLock)) {
    return { mbcUnitsRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }

  const home = options?.homeDir ?? homedir();
  if (!home) {
    return { mbcUnitsRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }
  const uid = options?.uid !== undefined ? options.uid : (typeof process.getuid === "function" ? process.getuid() : null);
  const homeSt = await verifyOwnedRealDir(home, uid);
  if (homeSt === null) {
    return { mbcUnitsRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }

  const ciDir = join(home, "stillfail-ci");
  const mbuiDir = join(ciDir, "mbui");
  const mbcDir = join(mbuiDir, "mbc");
  const [ciSt, mbuiSt, mbcSt] = await Promise.all([
    verifyOwnedRealDir(ciDir, uid, homeSt.dev),
    verifyOwnedRealDir(mbuiDir, uid, homeSt.dev),
    verifyOwnedRealDir(mbcDir, uid, homeSt.dev),
  ]);
  if (ciSt === null || mbuiSt === null || mbcSt === null) {
    return { mbcUnitsRemoved: 0, logicalBytesRemoved: 0, noGainBackoffTriggered: false };
  }

  const realData = await realpath(dataDir).catch(() => dataDir);
  const dataSt = await lstat(realData).catch(() => null);
  const dataDev = dataSt !== null ? Number(dataSt.dev) : null;
  const sameVolumeAsData = dataDev !== null && mbcSt.dev === dataDev;

  const isPressure = (tier === "soft" || tier === "low") && sameVolumeAsData;
  const noGainActive = options?.noGain !== undefined && now < options.noGain.until;
  const effTier = isPressure && !noGainActive ? tier : "ok";

  const readFree = options?.freeBytes ?? diskFree;
  const freeBefore = isPressure && !noGainActive ? await readFree(dataDir).catch(() => null) : null;
  const mbcIdleMs = effTier === "low" ? MBC_IDLE_LOW_MS : effTier === "soft" ? MBC_IDLE_SOFT_MS : MBC_IDLE_OK_MS;

  const helperRef: { session: SubprocessFlockSession | null; warnedMissing: boolean } = {
    session: null,
    warnedMissing: false,
  };
  const getTryLock = (): TryFlockFn => {
    if (options?.tryLock) return options.tryLock;
    if (helperRef.session === null && !helperRef.warnedMissing) {
      helperRef.session = SubprocessFlockSession.open();
      if (helperRef.session === null) {
        helperRef.warnedMissing = true;
        log.warn("upkeep", "could not start python3 flock helper for dedicated mbc cache cleanup");
      }
    }
    if (helperRef.session !== null) return helperRef.session.tryLock;
    return async () => ({ status: "error" });
  };

  let mbcUnitsRemoved = 0;
  let logicalBytesRemoved = 0;

  try {
    const buckets = (await readdir(mbcDir).catch(() => [] as string[])).sort();
    for (const bucket of buckets) {
      if (options?.isDedicated && !(await options.isDedicated())) break;
      if (!HEX2_RE.test(bucket)) continue;
      const bucketPath = join(mbcDir, bucket);
      if ((await verifyOwnedRealDir(bucketPath, uid, mbcSt.dev)) === null) continue;
      const entries = await readdir(bucketPath).catch(() => [] as string[]);
      for (const unit of entries) {
        if (!HEX40_RE.test(unit) || !unit.startsWith(bucket)) continue;
        const unitPath = join(bucketPath, unit);
        const unitSt = await verifyOwnedRealDir(unitPath, uid, mbcSt.dev);
        if (unitSt === null || now - unitSt.mtimeMs < mbcIdleMs) continue;

        const lockPath = join(bucketPath, `${unit}.lock`);
        const lockSt = await lstat(lockPath).catch(() => null);
        if (lockSt !== null && (!lockSt.isFile() || lockSt.isSymbolicLink() || (uid !== null && Number(lockSt.uid) !== uid))) {
          continue;
        }

        const attempt = await getTryLock()(lockPath, true);
        if (attempt.status !== "acquired") continue;
        try {
          if (options?.isDedicated && !(await options.isDedicated())) break;
          const reSt = await verifyOwnedRealDir(unitPath, uid, mbcSt.dev);
          if (reSt !== null && now - reSt.mtimeMs >= mbcIdleMs) {
            const children = await readdir(unitPath).catch(() => null);
            if (children !== null) {
              let unitBytes = 0;
              let validUnit = true;
              const verifiedFiles: string[] = [];
              for (const child of children) {
                if (child !== "obj" && child !== "deps") {
                  validUnit = false;
                  break;
                }
                const cpath = join(unitPath, child);
                const cst = await lstat(cpath).catch(() => null);
                if (
                  cst === null ||
                  !cst.isFile() ||
                  cst.isSymbolicLink() ||
                  Number(cst.dev) !== mbcSt.dev ||
                  (uid !== null && Number(cst.uid) !== uid)
                ) {
                  validUnit = false;
                  break;
                }
                unitBytes += Number(cst.size);
                verifiedFiles.push(cpath);
              }
              if (validUnit) {
                let allUnlinked = true;
                for (const fp of verifiedFiles) {
                  if (!(await unlink(fp).then(() => true, () => false))) {
                    allUnlinked = false;
                    break;
                  }
                }
                if (allUnlinked && (await rmdir(unitPath).then(() => true, () => false))) {
                  mbcUnitsRemoved++;
                  logicalBytesRemoved += unitBytes;
                }
              }
            }
          }
        } finally {
          await attempt.release();
        }
      }
      await yieldLoop();
    }
  } finally {
    helperRef.session?.close();
  }

  let noGainBackoffTriggered = false;
  if (isPressure && !noGainActive && logicalBytesRemoved >= EXTERNAL_NO_GAIN_BYTES && freeBefore !== null) {
    const freeAfter = await readFree(dataDir).catch(() => null);
    if (freeAfter !== null && freeAfter - freeBefore < EXTERNAL_NO_GAIN_BYTES) {
      if (options?.noGain) options.noGain.until = now + EXTERNAL_NO_GAIN_BACKOFF_MS;
      noGainBackoffTriggered = true;
      log.warn("upkeep", "dedicated host cache pressure reclaim freed no physical disk space; backing off pressure window", {
        logicalBytesRemoved,
        freeDeltaBytes: freeAfter - freeBefore,
        backoffMs: EXTERNAL_NO_GAIN_BACKOFF_MS,
      });
    }
  }

  if (mbcUnitsRemoved > 0) {
    log.info("upkeep", "cleaned idle dedicated host build caches", {
      tier: effTier,
      mbcUnitsRemoved,
      logicalBytesRemoved,
    });
  }

  return { mbcUnitsRemoved, logicalBytesRemoved, noGainBackoffTriggered };
}
