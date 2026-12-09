// What the platforms and the rest of the station both use and that is the same on every machine, in a module that
// imports nothing of the station's (so platform/windows.ts can use it without importing platform/index.ts back).
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { access, copyFile, mkdir, readFile, rename, rm, unlink } from "node:fs/promises";
import { cpus } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fileExists = (path: string): Promise<boolean> => access(path).then(() => true, () => false);

/// The runner binary: STILLFAIL_RUNNER, else beside the station's code in a release, else where cargo built it. On
/// Windows, once `keepRunnerIn` has named a directory, a copy of it there (see `keepRunnerIn`).
export function runnerBinary(): string {
  const found = runnerFound();
  return kept ? kept.copyOf(found) : found;
}

/// As `runnerBinary`, off the main thread: on Windows, checks and (if absent) copies into `keepRunnerIn`'s directory
/// via `node:fs/promises` instead of blocking the event loop on `existsSync`/`copyFileSync`.
export async function runnerBinarySoon(): Promise<string> {
  const found = await runnerFoundSoon();
  return kept ? kept.copyOfSoon(found) : found;
}

/// Where the runner was found, by the STILLFAIL_RUNNER it was looked for with: looked for once, not at every agent's
/// start on the main thread (a release's runner beside its code stays there while its station runs).
let runnerAt: { env: string; path: string } | null = null;
function runnerCandidates(): (string | undefined)[] {
  const name = process.platform === "win32" ? "stillfail-runner.exe" : "stillfail-runner";
  return [
    process.env.STILLFAIL_RUNNER,
    fileURLToPath(new URL(`./${name}`, import.meta.url)),
    fileURLToPath(new URL(`../../native/runner/target/release/${name}`, import.meta.url)),
  ];
}
function runnerFound(): string {
  const env = process.env.STILLFAIL_RUNNER ?? "";
  if (runnerAt !== null && runnerAt.env === env) return runnerAt.path;
  const candidates = runnerCandidates();
  const found = candidates.find((p) => p && existsSync(p)); // sync: once for the process (and each STILLFAIL_RUNNER a test gives)
  if (!found) throw new Error(`stillfail-runner is not there (looked at ${candidates.filter(Boolean).join(", ")})`);
  runnerAt = { env, path: found };
  return found;
}
async function runnerFoundSoon(): Promise<string> {
  const env = process.env.STILLFAIL_RUNNER ?? "";
  if (runnerAt !== null && runnerAt.env === env) return runnerAt.path;
  const candidates = runnerCandidates();
  for (const p of candidates) {
    if (p && (await fileExists(p))) {
      runnerAt = { env, path: p };
      return p;
    }
  }
  throw new Error(`stillfail-runner is not there (looked at ${candidates.filter(Boolean).join(", ")})`);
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

/// The station's `stillfail-cli` (pion/cli: what `jobs/bin/stillfail-job` is, on every platform): STILLFAIL_CLI, else
/// beside the station's code in a release; null where there is none (a checkout that did not build it).
export function jobCliFound(): string | null {
  const name = process.platform === "win32" ? "stillfail-cli.exe" : "stillfail-cli";
  const candidates = [process.env.STILLFAIL_CLI, fileURLToPath(new URL(`./${name}`, import.meta.url))];
  return candidates.find((p) => p && existsSync(p)) ?? null; // sync: once, as Jobs is made, before the station serves
}

/// What Git Bash runs for `stillfail-job` on Windows (an extensionless file is found before the `.exe` there): the
/// `.exe` with MSYS2's argument conversion off, so `/tmp/x` reaches it as typed. The caller's own setting goes along in
/// STILLFAIL_JOB_MSYS2_ARG_CONV_EXCL and is given back to the commands it runs (pion/cli job_cli `restore_msys_env`).
export const JOB_TRAMPOLINE = `#!/bin/sh
STILLFAIL_JOB_MSYS2_ARG_CONV_EXCL="\${MSYS2_ARG_CONV_EXCL-}" MSYS2_ARG_CONV_EXCL='*' exec "\${0}.exe" "$@"
`;

/// Removes `path` if it can: on Windows a file a running process holds (`EBUSY`, `EPERM`) stays, to go next time.
function removeIfFree(path: string) {
  try {
    rmSync(path, { force: true }); // sync: once, as Jobs is made, before the station serves
  } catch {}
}

/// `bytes` at `dst` unless they are there already: written beside and renamed into place, so a job running it
/// meanwhile finds the one before or this one whole; on Windows, where a running `.exe` cannot be replaced, the one
/// there is moved aside first (`*.old`, removed when it can be, else as the next install starts).
function installBytes(bytes: Buffer, dst: string, mode: number) {
  try {
    if (readFileSync(dst).equals(bytes)) return; // sync: once, as Jobs is made, before the station serves
  } catch {}
  const tag = `${process.pid}.${randomBytes(4).toString("hex")}`;
  const tmp = `${dst}.${tag}.tmp`;
  writeFileSync(tmp, bytes, { mode }); // sync: once, as Jobs is made, before the station serves
  try {
    renameSync(tmp, dst); // sync: once, as Jobs is made, before the station serves
  } catch (first) {
    const old = `${dst}.${tag}.old`;
    try {
      renameSync(dst, old); // sync: once, as Jobs is made, before the station serves
    } catch {
      removeIfFree(tmp);
      throw first;
    }
    try {
      renameSync(tmp, dst); // sync: once, as Jobs is made, before the station serves
    } catch (error) {
      try {
        renameSync(old, dst); // sync: once, as Jobs is made, before the station serves
      } catch {}
      removeIfFree(tmp);
      throw error;
    }
    // (the one replaced, still running a job on Windows: left for the next install's sweep)
    removeIfFree(old);
  }
}

/// Installs `stillfail-job` into `binDir` from `cli` (`jobCliFound`): the native command itself on macOS and Linux; on
/// Windows `stillfail-job.exe` (what CreateProcess, cmd, PowerShell and every runtime's spawn find) and, for Git Bash,
/// the trampoline `stillfail-job` (JOB_TRAMPOLINE). What earlier stations left there goes: the `.cmd` wrapper, the
/// runner's `ghostty-vt.dll`, a move's leftovers. Returns the path a program is given.
export function installJobCli(binDir: string, cli: string, windows: boolean): string {
  const bytes = readFileSync(cli); // sync: once, as Jobs is made, before the station serves
  mkdirSync(binDir, { recursive: true }); // sync: once, as Jobs is made, before the station serves
  let names: string[] = [];
  try {
    names = readdirSync(binDir); // sync: once, as Jobs is made, before the station serves
  } catch {}
  for (const name of names) {
    if (/^stillfail-job.*\.(old|tmp)$/.test(name) || (windows && (name === "stillfail-job.cmd" || name === RUNNER_DLL))) {
      removeIfFree(join(binDir, name));
    }
  }
  const path = join(binDir, "stillfail-job");
  if (!windows) {
    installBytes(bytes, path, 0o755);
    chmodSync(path, 0o755); // sync: once, as Jobs is made, before the station serves (one an older station wrote)
    return path;
  }
  installBytes(bytes, `${path}.exe`, 0o755);
  installBytes(Buffer.from(JOB_TRAMPOLINE), path, 0o755);
  return `${path}.exe`;
}

export class RunnerCopies {
  private copies = new Map<string, string>();
  private inflight = new Map<string, Promise<string>>();
  private dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }

  /// As `copyOf`, off the main thread: checks an existing copy via `access` and deduplicates concurrent copies of the
  /// same `source` without blocking the event loop on `existsSync`/`copyFileSync`.
  async copyOfSoon(source: string): Promise<string> {
    const known = this.copies.get(source);
    if (known && (await fileExists(known))) return known;
    let work = this.inflight.get(source);
    if (work === undefined) {
      work = this.copyUncachedSoon(source).finally(() => {
        if (this.inflight.get(source) === work) this.inflight.delete(source);
      });
      this.inflight.set(source, work);
    }
    return work;
  }

  private async copyUncachedSoon(source: string): Promise<string> {
    try {
      const dll = join(dirname(source), RUNNER_DLL);
      if (await fileExists(dll)) return await this.copyWithDllSoon(source, dll);
      const hash = createHash("sha256").update(await readFile(source)).digest("hex").slice(0, 16);
      const copy = join(this.dir, `stillfail-runner-${hash}.exe`);
      if (!(await fileExists(copy))) {
        await mkdir(this.dir, { recursive: true });
        const part = `${copy}.${process.pid}.part`;
        await copyFile(source, part);
        try {
          await rename(part, copy);
        } catch (error) {
          if (!(await fileExists(copy))) throw error;
          await unlink(part).catch(() => {});
        }
      }
      this.copies.set(source, copy);
      return copy;
    } catch {
      return source;
    }
  }

  private async copyWithDllSoon(source: string, dll: string): Promise<string> {
    const [srcBuf, dllBuf] = await Promise.all([readFile(source), readFile(dll)]);
    const hash = createHash("sha256").update(srcBuf).update(dllBuf).digest("hex").slice(0, 16);
    const home = join(this.dir, `stillfail-runner-${hash}`);
    const copy = join(home, "stillfail-runner.exe");
    if (!(await fileExists(copy))) {
      const part = `${home}.${process.pid}.part`;
      await rm(part, { recursive: true, force: true });
      await mkdir(part, { recursive: true });
      await Promise.all([
        copyFile(source, join(part, "stillfail-runner.exe")),
        copyFile(dll, join(part, RUNNER_DLL)),
      ]);
      try {
        await rename(part, home);
      } catch (error) {
        if (!(await fileExists(copy))) throw error;
        await rm(part, { recursive: true, force: true }).catch(() => {});
      }
    }
    this.copies.set(source, copy);
    return copy;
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
