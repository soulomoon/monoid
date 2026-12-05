// What the platforms and the rest of the station both use and that is the same on every machine, in a module that
// imports nothing of the station's (so platform/windows.ts can use it without importing platform/index.ts back).
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/// The runner binary: STILLFAIL_RUNNER, else beside the station's code in a release, else where cargo built it. On
/// Windows, once `keepRunnerIn` has named a directory, a copy of it there (see `keepRunnerIn`).
export function runnerBinary(): string {
  const found = runnerFound();
  return kept ? kept.copyOf(found) : found;
}

/// Where the runner was found, by the STILLFAIL_RUNNER it was looked for with: looked for once, not at every agent's
/// start on the main thread (a release's runner beside its code stays there while its station runs).
let runnerAt: { env: string; path: string } | null = null;
function runnerFound(): string {
  const env = process.env.STILLFAIL_RUNNER ?? "";
  if (runnerAt !== null && runnerAt.env === env) return runnerAt.path;
  const name = process.platform === "win32" ? "stillfail-runner.exe" : "stillfail-runner";
  const candidates = [
    process.env.STILLFAIL_RUNNER,
    fileURLToPath(new URL(`./${name}`, import.meta.url)),
    fileURLToPath(new URL(`../../native/runner/target/release/${name}`, import.meta.url)),
  ];
  const found = candidates.find((p) => p && existsSync(p)); // sync: once for the process (and each STILLFAIL_RUNNER a test gives)
  if (!found) throw new Error(`stillfail-runner is not there (looked at ${candidates.filter(Boolean).join(", ")})`);
  runnerAt = { env, path: found };
  return found;
}

/// Where runners run from on Windows, when not from where the station's release is. The desktop app's installer (NSIS,
/// electron-builder's `_CHECK_APP_RUNNING`) ends every process whose executable is in the app's directory before it
/// replaces it: runners started from there went with it, and their agents, outside it, went on without one (a station
/// after the update could not take them up and started another beside them). Started from a copy here instead, a
/// runner and its agent are left be and taken up again, as on macOS and Linux.
let kept: RunnerCopies | null = null;
/// The DLL a runner links where its terminal library is not static (Windows on ARM64's), carried beside it.
const RUNNER_DLL = "ghostty-vt.dll";

/// Runners run from copies in `dir` (Windows; elsewhere nothing changes). Copies no runner runs from are removed.
export function keepRunnerIn(dir: string) {
  if (process.platform !== "win32") return;
  kept = new RunnerCopies(dir);
  kept.prune();
  // Copied now, as the station starts, not as its first agent starts on the main thread.
  try {
    kept.copyOf(runnerFound());
  } catch {}
}

class RunnerCopies {
  private copies = new Map<string, string>();
  private dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  /// `source`'s copy, named by what it holds: one release's runner is one file, whichever station copied it. One that
  /// cannot be made leaves the runner where it is (as before). A runner with the DLL it links beside it (Windows on
  /// ARM64's `ghostty-vt.dll`: scripts/native.ts withGhosttyVt) is copied with it, into a directory of its own named
  /// by both: each release's DLL stays its runner's, and one a running runner holds is never written over.
  copyOf(source: string): string {
    const known = this.copies.get(source);
    if (known && existsSync(known)) return known;
    try {
      const dll = join(dirname(source), RUNNER_DLL);
      if (existsSync(dll)) return this.copyWithDll(source, dll); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      const hash = createHash("sha256").update(readFileSync(source)).digest("hex").slice(0, 16);
      const copy = join(this.dir, `stillfail-runner-${hash}.exe`);
      if (!existsSync(copy)) {
        mkdirSync(this.dir, { recursive: true });
        // Whole or not there: written beside it, then renamed (another station copying the same one meanwhile is
        // the same file).
        const part = `${copy}.${process.pid}.part`;
        copyFileSync(source, part);
        try {
          renameSync(part, copy);
        } catch (error) {
          if (!existsSync(copy)) throw error;
          unlinkSync(part);
        }
      }
      this.copies.set(source, copy);
      return copy;
    } catch {
      return source;
    }
  }

  /// The runner and its DLL in `<dir>/stillfail-runner-<hash>/`, whole or not there: made beside it, then renamed.
  private copyWithDll(source: string, dll: string): string {
    const hash = createHash("sha256").update(readFileSync(source)).update(readFileSync(dll)).digest("hex").slice(0, 16); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
    const home = join(this.dir, `stillfail-runner-${hash}`);
    const copy = join(home, "stillfail-runner.exe");
    if (!existsSync(copy)) { // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      const part = `${home}.${process.pid}.part`;
      rmSync(part, { recursive: true, force: true }); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      mkdirSync(part, { recursive: true }); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      copyFileSync(source, join(part, "stillfail-runner.exe")); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      copyFileSync(dll, join(part, RUNNER_DLL)); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      try {
        renameSync(part, home); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      } catch (error) {
        if (!existsSync(copy)) throw error; // sync: a runner copied once a release, as the station starts (keepRunnerIn)
        rmSync(part, { recursive: true, force: true }); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
      }
    }
    this.copies.set(source, copy);
    return copy;
  }

  /// Removes the copies of other releases no runner runs from: Windows does not let a running executable's file go,
  /// nor a DLL a running runner loaded, so a directory one runs from stays.
  prune() {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (/^stillfail-runner-[0-9a-f]+\.exe(\.\d+\.part)?$/.test(name)) {
        try {
          unlinkSync(join(this.dir, name)); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
        } catch {}
      } else if (/^stillfail-runner-[0-9a-f]+(\.\d+\.part)?$/.test(name)) {
        const home = join(this.dir, name);
        // (the runner first: while it runs, it and its DLL are held, and the directory is left whole)
        try {
          unlinkSync(join(home, "stillfail-runner.exe")); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue;
        }
        try {
          rmSync(home, { recursive: true, force: true }); // sync: a runner copied once a release, as the station starts (keepRunnerIn)
        } catch {}
      }
    }
  }
}

/// Whether one process is there.
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/// A holder (platform `holdAwake`): `child` kept until the returned function ends it. Its stdin, when a pipe, is the
/// station's end: the holder reads it to its end, so it goes when the station does, however that ends. It keeps the
/// station's process up no more than a timer of `wall`'s would.
export function holder(child: ChildProcess): () => void {
  child.on("error", () => {});
  child.unref();
  (child.stdin as unknown as { unref?: () => void } | null)?.unref?.();
  child.stdin?.on("error", () => {});
  return () => {
    child.stdin?.end();
    child.kill();
  };
}

/// Busy and all CPU time since boot, as Node's os counts it (the counters Task Manager and HOST_CPU_LOAD_INFO read, in
/// ms rather than ticks: the share is the same); null where it says none.
export function osCpuTicks(): [number, number] | null {
  const all = cpus();
  if (all.length === 0) return null;
  let [busy, total] = [0, 0];
  for (const { times: t } of all) {
    busy += t.user + t.sys + t.nice;
    total += t.user + t.sys + t.idle + t.nice;
  }
  return [busy, total];
}

/// Whether a child just spawned started: null once it has, the error that kept it from starting otherwise.
export const started = (child: ChildProcess): Promise<Error | null> =>
  new Promise((resolve) => {
    child.once("spawn", () => resolve(null));
    child.once("error", (e) => resolve(e));
  });
