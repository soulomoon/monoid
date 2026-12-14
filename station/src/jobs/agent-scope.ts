// What the station starts for its agents (their runtimes, terminals and model servers under a runner, its Chrome, its
// Farview tabs) kept out of the station's own cgroup (Linux, cgroup v2, a systemd user manager): each start runs as a
// transient scope in AGENTS_SLICE, so a build an agent runs no longer competes with the station's own threads inside
// one cgroup, where only nice told them apart. It is cooperative: an agent runs as the station's user and can leave.
// No unit's resource property is set or changed (no CPUWeight, no MemoryMax): the slice only groups.
//
// The whole start is one exec chain, with no shell waiting outside it: `systemd-run --scope` moves itself into the new
// scope and execs, the scope's shell writes the marker, puts the environment back as it was asked and execs what was
// asked. The pid the caller spawned is the target's, with its group, session and stdio: what reads its ready line, waits
// for its exit or compares the pid a target says of itself sees no difference. The marker says whether the chain got as
// far as the target: where the start failed and the marker is not there (ENOENT), the target never ran, and the caller
// starts it again the way it did before (`fallBackFor`), once, the probe dropped. A marker there means it ran: it failed
// as itself, and is never started again for this.
//
// Off unless config.json says `"agentCgroup": true` (read at each start: `configure`), and always off with
// STILLFAIL_AGENT_CGROUP=0. Independent of the jobs' fence (linux-cgroup.ts): it reads and changes nothing of it.
//
// Whether it is used is probed (`probeScope`), as the station starts and again after a start fell back (one probe at a
// time, its answer kept, none again within PROBE_AGAIN_MS): a probe scope is started in AGENTS_SLICE, and the agents'
// branch is compared with the station's own cgroup. systemd-run may expand `$NAME` and `${NAME}` in a scope's command
// line (a scope's default from systemd 258; `--expand-environment=no` since 254 keeps the words as given): the probe is
// started with `--expand-environment=no` and, where that fails, without it, and every start then as the probe went. Moved
// only where all of it holds:
// - the probe's shell got its words as given (PROBE_WORD said back) and said each cgroup from its own to the common
//   ancestor below (an expanded script would skip some, and a cgroup not said is no proof of no limit);
// - the station's cgroup is in the same user manager as the probe scope (a system unit's processes end with it);
// - the probe scope is not under the station's cgroup, and their lowest common ancestor has the cpu controller on for
//   its children (else the two branches share nothing to tell apart);
// - nothing on the station's branch would be left behind: no finite memory.max, memory.high, cpu.max or pids.max on the
//   slices between the ancestor and the station's own cgroup, none of the first three on it, and its pids.max either
//   none or the user manager's DefaultTasksMax with no TasksMax= written in its unit or drop-ins (a budget an admin set
//   is kept);
// - nothing on the agents' branch is tighter: no finite limit on the slices between the ancestor and the probe scope, none
//   but pids.max on the scope, and that not below the station's.
// Each scope has a DefaultTasksMax of its own where all of them shared the station unit's: the user manager's slice above
// both still bounds the whole.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { log } from "../ops/log.ts";
import { wall } from "../ops/fibers.ts";
import { platform } from "../platform/index.ts";

/// The slice of the station's user manager every agent's scope is in (beside linux-cgroup.ts JOBS_SLICE, under the
/// stillfail.slice systemd makes for both).
export const AGENTS_SLICE = "stillfail-agents.slice";

/// Each scope's description: fixed, never the command (systemd-run writes the whole command line there by default).
export const SCOPE_DESCRIPTION = "still.fail agent process";

/// How long a probe's command may take.
export const SCOPE_PROBE_MS = 5000;

/// How long after a probe the next one waits, however that one went.
export const PROBE_AGAIN_MS = 5 * 60_000;

/// What the scope's shell is given, and its words: $0 the marker, $1 "1" where the target's environment had
/// INVOCATION_ID (the scope sets its own), $2 its value, then the variables added only for systemd-run (removed again)
/// up to `--`, then the target's command. The target's own values come as words, never inside the script, and it sets
/// no variable of its own but INVOCATION_ID: one the target has of the same name (`m`, `n`) reaches it as it was.
export const SCOPE_SCRIPT = `: >"$0" && { if [ "$1" = 1 ]; then INVOCATION_ID=$2; export INVOCATION_ID; else unset INVOCATION_ID; fi; shift 2; while [ "$1" != -- ]; do unset "$1"; shift; done; shift; } && exec "$@"`;

/// The variables systemd-run needs to find the user manager's bus: given from the station's own where the target's
/// environment lacks them, and unset before the target runs.
export const BUS_VARIABLES = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"] as const;

/// systemd-run and its words up to and including `--`; `keepWords`: with `--expand-environment=no`.
export const agentScopeArgv = (systemdRun: string, keepWords: boolean): string[] => [
  systemdRun, "--user", "--scope", "--quiet", "--collect", ...(keepWords ? ["--expand-environment=no"] : []), `--description=${SCOPE_DESCRIPTION}`,
  `--slice=${AGENTS_SLICE}`, "-p", "OOMPolicy=continue", "--",
];

/// The probe's shell's $1, said back: one systemd-run would expand.
export const PROBE_WORD = "${HOME}";

/// The files read on each cgroup of the two branches.
const LIMIT_FILES = ["memory.max", "memory.high", "cpu.max", "pids.max"] as const;
type LimitFile = (typeof LIMIT_FILES)[number];

/// What the probe scope says: its $1 as it came, its own cgroup's path, then for it and each cgroup above it (that it
/// got there, then a line each file there: path, name, first line), what its limits and controllers are ("?" for one
/// there and unreadable).
export const SCOPE_PROBE_SCRIPT = [
  `printf 'word\\t%s\\n' "$1"`,
  `p=$(sed -n 's/^0:://p' /proc/self/cgroup)`,
  `printf 'path\\t%s\\n' "$p"`,
  `d=$p`,
  `while :; do printf 'at\\t%s\\n' "$d"; for f in cgroup.subtree_control ${LIMIT_FILES.join(" ")}; do x="/sys/fs/cgroup$d/$f"; if [ -r "$x" ]; then printf '%s\\t%s\\t%s\\n' "$d" "$f" "$(head -n 1 "$x")"; elif [ -e "$x" ]; then printf '%s\\t%s\\t?\\n' "$d" "$f"; fi; done; if [ -z "$d" ] || [ "$d" = / ]; then break; fi; d=\${d%/*}; done`,
].join("\n");

export type ScopeProbeIo = {
  os: string;
  env: NodeJS.ProcessEnv;
  find: (name: string) => Promise<string | null>;
  /// Runs a command, its stdout; rejects when it fails or takes over SCOPE_PROBE_MS.
  run: (program: string, args: string[]) => Promise<string>;
  /// A file's first line; null where it is not there (ENOENT); rejects where it cannot be read.
  read: (path: string) => Promise<string | null>;
};

/// How agents' processes are started where they are moved (`agentScopeArgv`, with `--expand-environment=no` where the
/// probe went with it).
export type AgentScope = { argv: string[] };

/// The cgroup v2 path in /proc/self/cgroup (`0::<path>`), "" for the root; null where there is none.
export function cgroupPathOf(procCgroup: string): string | null {
  for (const line of procCgroup.split("\n")) if (line.startsWith("0::")) return line.slice(3).trim().replace(/\/+$/, "");
  return null;
}

/// The cgroups from `path` up to the root, its own first ("" the root).
const chainOf = (path: string): string[] => {
  const out = [path];
  for (let p = path; p !== ""; ) {
    p = p.slice(0, p.lastIndexOf("/"));
    out.push(p);
  }
  return out;
};

const under = (path: string, top: string): boolean => top === "" || path === top || path.startsWith(`${top}/`);

/// The user manager's cgroup a path is in (`…/user@<uid>.service`), null where it is in none.
export const userManagerOf = (path: string): string | null => /^(.*\/user@\d+\.service)(?:\/|$)/.exec(path)?.[1] ?? null;

/// The lowest cgroup both are in.
export function commonAncestor(a: string, b: string): string {
  const as = a.split("/");
  const bs = b.split("/");
  let n = 0;
  while (n < as.length && n < bs.length && as[n] === bs[n]) n++;
  return as.slice(0, n).join("/");
}

/// Whether a limit file says no limit: not there, "max", or cpu.max's quota "max".
export function unlimited(file: LimitFile, said: string | null): boolean {
  if (said === null) return true;
  const first = said.trim().split(/\s+/)[0] ?? "";
  return first === "max";
}

/// A pids.max as a number, Infinity for none; null where it says neither.
const pidsOf = (said: string | null): number | null => {
  if (said === null || said.trim() === "max") return Infinity;
  const n = Number(said.trim());
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/// `systemctl show`'s `Name=value` lines, by name.
export function unitProperties(said: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of said.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) out.set(line.slice(0, eq), line.slice(eq + 1).trim());
  }
  return out;
}

/// Whether a unit's text (`systemctl --user cat`: its file and drop-ins) sets TasksMax= itself.
export const writesTasksMax = (unitText: string): boolean =>
  unitText.split("\n").some((line) => /^\s*TasksMax\s*=/.test(line) && !/^\s*[#;]/.test(line));

/// The probe scope's words: its $1, its path, the cgroups it got to, and each file of its branch (path → file → first
/// line, "?" unreadable).
export function parseProbe(said: string): { word: string | null; path: string; at: Set<string>; files: Map<string, Map<string, string>> } | null {
  let path: string | null = null;
  let word: string | null = null;
  const at = new Set<string>();
  const files = new Map<string, Map<string, string>>();
  for (const line of said.split("\n")) {
    const parts = line.split("\t");
    if (parts[0] === "path" && parts.length === 2) path = parts[1]!.trim().replace(/\/+$/, "");
    else if (parts[0] === "word" && parts.length === 2) word = parts[1]!;
    else if (parts[0] === "at" && parts.length === 2) at.add(parts[1]!.replace(/\/+$/, ""));
    else if (parts.length === 3) {
      const at = files.get(parts[0]!) ?? new Map<string, string>();
      at.set(parts[1]!, parts[2]!);
      files.set(parts[0]!, at);
    }
  }
  return path === null ? null : { word, path, at, files };
}

/// Whether agents' processes are moved here, and how; null with why not.
export async function probeScope(io: ScopeProbeIo): Promise<{ scope: AgentScope | null; why: string }> {
  const no = (why: string) => ({ scope: null, why });
  if (io.os !== "linux") return no("not Linux");
  if (io.env.STILLFAIL_AGENT_CGROUP === "0") return no("STILLFAIL_AGENT_CGROUP=0");
  const systemdRun = await io.find("systemd-run");
  if (systemdRun === null) return no("no systemd-run");
  // (a systemd-run before 254 refuses --expand-environment: it expands nothing, which the word said back shows)
  let argv = agentScopeArgv(systemdRun, true);
  const probeIn = (a: string[]) => io.run(a[0]!, [...a.slice(1), "/bin/sh", "-c", SCOPE_PROBE_SCRIPT, "_", PROBE_WORD]);
  let said: string;
  try {
    said = await probeIn(argv);
  } catch {
    argv = agentScopeArgv(systemdRun, false);
    try {
      said = await probeIn(argv);
    } catch (error) {
      return no(`no user scope: ${((error as Error).message.split("\n")[0] ?? "").slice(0, 200)}`);
    }
  }
  const probe = parseProbe(said);
  if (probe === null) return no("the probe scope said no cgroup");
  if (probe.word !== PROBE_WORD) return no(`systemd-run changed the scope's words: ${PROBE_WORD} came as ${probe.word === null ? "none" : JSON.stringify(probe.word.slice(0, 60))}`);
  let selfText: string | null;
  try {
    selfText = await io.read("/proc/self/cgroup");
  } catch {
    selfText = null;
  }
  const station = selfText === null ? null : cgroupPathOf(selfText);
  if (station === null) return no("the station's cgroup cannot be read");
  const manager = userManagerOf(probe.path);
  if (manager === null || !under(station, manager)) return no(`the station is not under this user manager (${station.slice(0, 120)})`);
  if (under(probe.path, station)) return no("the probe scope is under the station's cgroup");
  // A unit stopped whole (KillMode other than process) takes what is in its cgroup with it: moved out, they would
  // outlive it. Only a station whose unit stops itself alone (the installed one's KillMode=process) is moved. The unit
  // is named by the cgroup's last part, so it is that unit only where its ControlGroup is the station's cgroup (a
  // station in a unit's delegated subgroup may share that part's name with another unit).
  const unit = station.slice(station.lastIndexOf("/") + 1);
  const systemctl = await io.find("systemctl");
  if (systemctl === null) return no("no systemctl");
  let shown: Map<string, string>;
  try {
    shown = unitProperties(await io.run(systemctl, ["--user", "show", "-p", "KillMode", "-p", "ControlGroup", unit]));
  } catch {
    return no(`the KillMode of ${unit} does not read`);
  }
  const group = (shown.get("ControlGroup") ?? "").replace(/\/+$/, "");
  if (group !== station) return no(`${unit}'s ControlGroup ${group.slice(0, 120) || "?"} is not the station's cgroup`);
  const killMode = shown.get("KillMode") ?? "";
  if (killMode !== "process") return no(`${unit} has KillMode=${killMode.slice(0, 20) || "?"}: what it holds stops with it`);
  const top = commonAncestor(station, probe.path);
  for (const path of chainOf(probe.path)) if (under(path, top) && !probe.at.has(path)) return no(`the probe scope did not get to ${path || "/"}`);
  const sys = (path: string, file: string) => io.read(`/sys/fs/cgroup${path}/${file}`);
  try {
    const controllers = (await sys(top, "cgroup.subtree_control")) ?? "";
    if (!controllers.split(/\s+/).includes("cpu")) return no(`the cpu controller is not on below ${top || "/"}`);
    // The station's branch: what it would leave behind.
    const stationChain = chainOf(station).filter((p) => p !== top && under(p, top));
    for (const path of stationChain) {
      for (const file of LIMIT_FILES) {
        if (path === station && file === "pids.max") continue;
        const value = await sys(path, file);
        if (!unlimited(file, value)) return no(`${file} ${value?.trim().slice(0, 40)} on ${path}`);
      }
    }
    const stationPids = pidsOf(await sys(station, "pids.max"));
    if (stationPids === null) return no("the station's pids.max does not read");
    if (stationPids !== Infinity) {
      const shown = (await io.run(systemctl, ["--user", "show", "-p", "DefaultTasksMax", "--value"])).trim();
      const defaultMax = shown === "infinity" ? Infinity : Number(shown);
      if (defaultMax !== stationPids) return no(`the station's pids.max ${stationPids} is not the user manager's DefaultTasksMax ${shown.slice(0, 20)}`);
      if (writesTasksMax(await io.run(systemctl, ["--user", "cat", unit]))) return no(`${unit} sets TasksMax=`);
    }
    // The agents' branch: nothing tighter.
    for (const path of chainOf(probe.path).filter((p) => p !== top && under(p, top))) {
      const files = probe.files.get(path) ?? new Map<string, string>();
      for (const file of LIMIT_FILES) {
        const value = files.get(file) ?? null;
        if (value === "?") return no(`${file} on ${path} does not read`);
        if (path === probe.path && file === "pids.max") {
          const pids = pidsOf(value);
          if (pids === null || pids < stationPids) return no(`the agents' pids.max ${value} is below the station's`);
          continue;
        }
        if (!unlimited(file, value)) return no(`${file} ${value?.trim().slice(0, 40)} on ${path}`);
      }
    }
  } catch (error) {
    return no(`the cgroups do not read: ${((error as Error).message.split("\n")[0] ?? "").slice(0, 200)}`);
  }
  return { scope: { argv }, why: "" };
}

/// A start under a scope: what to spawn, and the marker to look at after (null: not in a scope).
export type ScopedStart = { command: string; args: string[]; env: NodeJS.ProcessEnv; marker: string | null };

/// `command` with `args`, its environment `env`, started in `scope`, its marker at `marker`; `own`: the station's
/// environment (what systemd-run is given to find the bus where `env` has not).
export function scopedStart(scope: AgentScope, marker: string, command: string, args: string[], env: NodeJS.ProcessEnv, own: NodeJS.ProcessEnv): ScopedStart {
  const given: NodeJS.ProcessEnv = { ...env };
  const added: string[] = [];
  for (const name of BUS_VARIABLES) {
    if (given[name] === undefined && own[name] !== undefined) {
      given[name] = own[name];
      added.push(name);
    }
  }
  const had = env.INVOCATION_ID;
  return {
    command: scope.argv[0]!,
    args: [...scope.argv.slice(1), "/bin/sh", "-c", SCOPE_SCRIPT, marker, had === undefined ? "0" : "1", had ?? "", ...added, "--", command, ...args],
    env: given,
    marker,
  };
}

/// A new marker's path in `dir` (one of the directories the station keeps for what it starts), `name` its start.
export const markerIn = (dir: string, name: string): string => join(dir, `${name}.${randomBytes(6).toString("hex")}.scope`);

/// Whether the marker is surely not there (ENOENT): the target never ran. Unreadable is not knowing: false. No marker
/// (not started in a scope): false.
export async function markerMissing(marker: string | null): Promise<boolean> {
  if (marker === null) return false;
  try {
    await stat(marker);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

export const dropMarker = (marker: string | null): Promise<void> => (marker === null ? Promise.resolve() : rm(marker, { force: true }).catch(() => undefined));

/// The probe and its answer, one at a time (tests make their own).
export class AgentScopes {
  #io: () => ScopeProbeIo;
  #now: () => number;
  #enabled: () => boolean = () => false;
  #scope: AgentScope | null = null;
  #probing: Promise<AgentScope | null> | null = null;
  #probedAt: number | null = null;

  constructor(io: () => ScopeProbeIo, now: () => number = wall.now) {
    this.#io = io;
    this.#now = now;
  }

  /// `enabled`: whether config.json turns it on now, read at each start; `io`: what the probe looks and runs with (a
  /// test's own), whose machine is probed anew.
  configure(o: { enabled: () => boolean; io?: () => ScopeProbeIo }): void {
    this.#enabled = o.enabled;
    if (o.io !== undefined) {
      this.#io = o.io;
      this.#scope = null;
      this.#probedAt = null;
    }
  }

  #on(): boolean {
    if (process.env.STILLFAIL_AGENT_CGROUP === "0") return false;
    try {
      return this.#enabled();
    } catch {
      return false;
    }
  }

  /// The scope a start goes in now; null to start it as before. Never waits: one not probed yet (or due again) is
  /// probed meanwhile, and this start goes as before.
  now(): AgentScope | null {
    if (!this.#on()) return null;
    if (this.#probedAt === null || (this.#scope === null && this.#now() - this.#probedAt >= PROBE_AGAIN_MS)) void this.probe();
    return this.#scope;
  }

  /// Probes (as the station starts, where it is on), one at a time.
  probe(): Promise<AgentScope | null> {
    if (this.#probing !== null) return this.#probing;
    if (!this.#on()) return Promise.resolve(null);
    if (this.#probedAt !== null && this.#now() - this.#probedAt < PROBE_AGAIN_MS) return Promise.resolve(this.#scope);
    this.#probedAt = this.#now();
    const probing = probeScope(this.#io()).then(
      ({ scope, why }) => {
        if (scope !== null) log.info("agents", "agents' processes start in cgroup scopes", { slice: AGENTS_SLICE });
        else log.info("agents", "agents' processes start in the station's cgroup", { why });
        return scope;
      },
      (error) => {
        log.warn("agents", "agents' processes start in the station's cgroup", { why: String(error).slice(0, 200) });
        return null;
      },
    ).then((scope) => {
      this.#scope = scope;
      this.#probedAt = this.#now();
      this.#probing = null;
      return scope;
    });
    this.#probing = probing;
    return probing;
  }

  /// A start in a scope failed before its target ran: none goes in one until a probe says so again (not before
  /// PROBE_AGAIN_MS after the last).
  fellBack(what: string, why: string): void {
    log.warn("agents", "a start in a cgroup scope failed before it ran; started as before", { what, why: why.slice(0, 200) });
    this.#scope = null;
  }

  /// `command` started as it is now: in a scope (its marker in `markerDir`, named for `name`) or as before.
  start(markerDir: string, name: string, command: string, args: string[], env: NodeJS.ProcessEnv): ScopedStart {
    const scope = this.now();
    if (scope === null) return { command, args, env, marker: null };
    return scopedStart(scope, markerIn(markerDir, name), command, args, env, process.env);
  }
}

/// What the station probes with.
export const liveScopeIo = (): ScopeProbeIo => ({
  os: platform.os,
  env: process.env,
  find: async (name) => (await platform.findCommandSoon(name, process.env))?.onPath ?? null,
  run: (program, args) => new Promise((resolve, reject) => {
    execFile(program, args, { timeout: SCOPE_PROBE_MS, encoding: "utf8", env: process.env }, (error, stdout, stderr) => {
      if (error !== null) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
  }),
  read: async (path) => {
    try {
      return (await readFile(path, "utf8")).split("\n")[0] ?? "";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  },
});

/// The station's: configured as it starts (main.ts).
export const agentScopes = new AgentScopes(liveScopeIo);
