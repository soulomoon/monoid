// What the station starts for its agents in cgroup scopes of their own (src/jobs/agent-scope.ts): the probe's every pass
// line and way out over a made-up machine (the Pion station's agent_scope_test.pion has the same cases), the argv, one
// probe at a time and none again within PROBE_AGAIN_MS, the switch, and the scope's shell run for real under a
// stand-in for systemd-run (one that execs what follows `--` as --scope does and sets its own INVOCATION_ID, one that
// fails before it): the target keeps the spawned pid, its environment is as asked, and a start whose shell never ran
// is started again as before, once, while one that ran is not.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import {
  AGENTS_SLICE, AgentScopes, PROBE_AGAIN_MS, PROBE_WORD, SCOPE_PROBE_SCRIPT, SCOPE_SCRIPT, agentScopeArgv, commonAncestor, markerMissing, parseProbe, probeScope,
  type ScopeProbeIo, agentScopes, scopedStart, userManagerOf, writesTasksMax,
} from "../src/jobs/agent-scope.ts";
import { endRunner } from "../src/agents/process.ts";
import { runnersDir, startRunner } from "../src/agents/runner.ts";
import { HostStart } from "../src/browser/farview.ts";
import { wall } from "../src/ops/fibers.ts";
import { WINDOWS } from "../src/platform/index.ts";
import { finishGroups, killGroupOf } from "./kill-groups.ts";
import { requireTestFile } from "./left-running.ts";

const UM = "/user.slice/user-1000.slice/user@1000.service";
const STATION = `${UM}/app.slice/stillfail-station.service`;
const SCOPE = `${UM}/stillfail.slice/stillfail-agents.slice/run-p9-i10.scope`;

/// A machine as the pool machines are: the station unit's pids.max its manager's DefaultTasksMax, nothing else limited.
function world() {
  const files = new Map<string, string>([
    [`/sys/fs/cgroup${UM}/cgroup.subtree_control`, "cpu memory pids"],
    [`/sys/fs/cgroup${UM}/app.slice/memory.max`, "max"],
    [`/sys/fs/cgroup${UM}/app.slice/memory.high`, "max"],
    [`/sys/fs/cgroup${UM}/app.slice/pids.max`, "max"],
    [`/sys/fs/cgroup${UM}/app.slice/cpu.max`, "max 100000"],
    [`/sys/fs/cgroup${STATION}/memory.max`, "max"],
    [`/sys/fs/cgroup${STATION}/memory.high`, "max"],
    [`/sys/fs/cgroup${STATION}/cpu.max`, "max 100000"],
    [`/sys/fs/cgroup${STATION}/pids.max`, "34767"],
  ]);
  const probe = new Map<string, string>();
  for (const d of [`${UM}/stillfail.slice`, `${UM}/stillfail.slice/stillfail-agents.slice`]) for (const f of ["memory.max", "memory.high", "pids.max"]) probe.set(`${d}\t${f}`, "max");
  probe.set(`${SCOPE}\tmemory.max`, "max");
  probe.set(`${SCOPE}\tmemory.high`, "max");
  probe.set(`${SCOPE}\tpids.max`, "34767");
  return {
    files, probe, probePath: SCOPE, station: STATION, defaultTasks: "34767", killMode: "process" as string | null, controlGroup: null as string | null,
    unitText: "# /home/u/.config/systemd/user/stillfail-station.service\n[Service]\nExecStart=/x start\n# TasksMax=100\n; TasksMax=200\n",
    runFails: "", env: {} as NodeJS.ProcessEnv, without: "", os: "linux", asked: [] as string[][], systemdRun: "/usr/bin/systemd-run",
    // systemd-run before 254 (no --expand-environment); one expanding a scope's words unless told not to (258 on); the
    // cgroups the probe's shell does not say it got to
    oldRun: false, expands: false, notAt: new Set<string>(),
  };
}
type World = ReturnType<typeof world>;

const ioOf = (w: World): ScopeProbeIo => ({
  os: w.os,
  env: w.env,
  find: async (name) => (name === w.without ? null : name === "systemd-run" ? w.systemdRun : `/usr/bin/${name}`),
  run: async (program, args) => {
    w.asked.push([program, ...args]);
    if (program === w.runFails) throw new Error("Failed to connect to user scope bus via local transport\nmore");
    if (program === w.systemdRun) {
      const keep = args.includes("--expand-environment=no");
      if (keep && w.oldRun) throw new Error("systemd-run: unrecognized option '--expand-environment=no'");
      const word = w.expands && !keep ? "/home/u" : args.at(-1)!;
      const at = [];
      for (let p = w.probePath; ; p = p.slice(0, p.lastIndexOf("/"))) {
        if (!w.notAt.has(p)) at.push(`at\t${p}\n`);
        if (p === "") break;
      }
      return `word\t${word}\npath\t${w.probePath}\n${at.join("")}${[...w.probe].map(([k, v]) => `${k}\t${v}\n`).join("")}`;
    }
    if (args.includes("DefaultTasksMax")) return `${w.defaultTasks}\n`;
    if (args.includes("KillMode")) {
      assert.equal(args.at(-1), w.station.slice(w.station.lastIndexOf("/") + 1));
      assert.deepEqual(args.slice(0, -1), ["--user", "show", "-p", "KillMode", "-p", "ControlGroup"]);
      if (w.killMode === null) throw new Error("Failed to get properties");
      return `KillMode=${w.killMode}\nControlGroup=${w.controlGroup ?? w.station}\n`;
    }
    if (args.includes("cat")) return w.unitText;
    throw new Error(`unexpected ${program} ${args.join(" ")}`);
  },
  read: async (path) => {
    if (path === "/proc/self/cgroup") return `0::${w.station}`;
    const v = w.files.get(path);
    if (v === "!") throw new Error("EACCES");
    return v ?? null;
  },
});

const why = async (w: World) => (await probeScope(ioOf(w))).why;

describe("the probe", () => {
  test("a pool machine's layout is moved, its station's pids.max the manager's default", async () => {
    const w = world();
    const { scope, why: said } = await probeScope(ioOf(w));
    assert.equal(said, "");
    assert.deepEqual(scope?.argv, agentScopeArgv("/usr/bin/systemd-run", true));
    assert.ok(scope?.argv.includes("--expand-environment=no"));
    assert.deepEqual(w.asked[0]!.slice(-4), ["-c", SCOPE_PROBE_SCRIPT, "_", PROBE_WORD]);
    assert.ok(w.asked[0]!.includes("--expand-environment=no"));
    assert.ok(w.asked[0]!.includes(`--slice=${AGENTS_SLICE}`) && w.asked[0]!.includes("OOMPolicy=continue"));
    assert.deepEqual(w.asked[1], ["/usr/bin/systemctl", "--user", "show", "-p", "KillMode", "-p", "ControlGroup", "stillfail-station.service"]);
    assert.deepEqual(w.asked[3], ["/usr/bin/systemctl", "--user", "cat", "stillfail-station.service"]);
  });

  test("the station's pids.max none needs no manager's default; DefaultTasksMax infinity is max", async () => {
    const w = world();
    w.files.set(`/sys/fs/cgroup${STATION}/pids.max`, "max");
    w.probe.set(`${SCOPE}\tpids.max`, "max");
    assert.equal(await why(w), "");
    assert.equal(w.asked.length, 2);
    const w2 = world();
    w2.files.set(`/sys/fs/cgroup${STATION}/pids.max`, "max");
    w2.probe.set(`${SCOPE}\tpids.max`, "max");
    w2.defaultTasks = "infinity";
    assert.equal(await why(w2), "");
  });

  test("a pids.max equal to the default but written in the unit or a drop-in stays; one not the default stays", async () => {
    const w = world();
    w.unitText = "# /etc/x.service\n[Service]\n# /home/u/.config/systemd/user/stillfail-station.service.d/t.conf\n[Service]\n  TasksMax = 34767\n";
    assert.equal(await why(w), "stillfail-station.service sets TasksMax=");
    const w2 = world();
    w2.defaultTasks = "4868";
    assert.equal(await why(w2), "the station's pids.max 34767 is not the user manager's DefaultTasksMax 4868");
  });

  test("no cpu.max file is no limit", async () => {
    const w = world();
    w.files.delete(`/sys/fs/cgroup${STATION}/cpu.max`);
    w.files.delete(`/sys/fs/cgroup${UM}/app.slice/cpu.max`);
    assert.equal(await why(w), "");
  });

  test("a budget on the station's branch is not left behind", async () => {
    const cases: [string, string, string][] = [
      [`/sys/fs/cgroup${STATION}/memory.max`, "8589934592", `memory.max 8589934592 on ${STATION}`],
      [`/sys/fs/cgroup${UM}/app.slice/cpu.max`, "200000 100000", `cpu.max 200000 100000 on ${UM}/app.slice`],
      [`/sys/fs/cgroup${UM}/app.slice/pids.max`, "1000", `pids.max 1000 on ${UM}/app.slice`],
    ];
    for (const [path, value, said] of cases) {
      const w = world();
      w.files.set(path, value);
      assert.equal(await why(w), said);
    }
    const w = world();
    w.files.set(`/sys/fs/cgroup${STATION}/memory.high`, "!");
    assert.match(await why(w), /^the cgroups do not read/);
  });

  test("the agents' branch is never tighter", async () => {
    const cases: [string, string, string][] = [
      [`${UM}/stillfail.slice/stillfail-agents.slice\tmemory.max`, "4294967296", `memory.max 4294967296 on ${UM}/stillfail.slice/stillfail-agents.slice`],
      [`${SCOPE}\tpids.max`, "4868", "the agents' pids.max 4868 is below the station's"],
      [`${SCOPE}\tcpu.max`, "?", `cpu.max on ${SCOPE} does not read`],
      [`${UM}/stillfail.slice\tcpu.max`, "50000 100000", `cpu.max 50000 100000 on ${UM}/stillfail.slice`],
    ];
    for (const [key, value, said] of cases) {
      const w = world();
      w.probe.set(key, value);
      assert.equal(await why(w), said);
    }
  });

  test("no cpu controller at the common ancestor", async () => {
    const w = world();
    w.files.set(`/sys/fs/cgroup${UM}/cgroup.subtree_control`, "memory pids");
    assert.equal(await why(w), `the cpu controller is not on below ${UM}`);
  });

  test("a station in a system unit is not moved, a root user manager running or not; nor one of another manager", async () => {
    const w = world();
    w.station = "/system.slice/monoid-station.service";
    w.probePath = "/user.slice/user-0.slice/user@0.service/stillfail.slice/stillfail-agents.slice/run-p9-i10.scope";
    assert.equal(await why(w), "the station is not under this user manager (/system.slice/monoid-station.service)");
    const w2 = world();
    w2.station = "/user.slice/user-1001.slice/user@1001.service/app.slice/stillfail-station.service";
    assert.match(await why(w2), /^the station is not under this user manager/);
  });

  test("a station whose unit stops whole is not moved; nor one whose KillMode does not read", async () => {
    for (const mode of ["control-group", "mixed", "none", ""]) {
      const w = world();
      w.killMode = mode;
      assert.equal(await why(w), `stillfail-station.service has KillMode=${mode || "?"}: what it holds stops with it`);
    }
    const w = world();
    w.killMode = null;
    assert.equal(await why(w), "the KillMode of stillfail-station.service does not read");
    const w2 = world();
    w2.without = "systemctl";
    assert.equal(await why(w2), "no systemctl");
  });

  test("a unit named as the station's cgroup but holding another cgroup (a station in a delegated subgroup) is not the station's: not moved", async () => {
    const w = world();
    w.station = `${UM}/app.slice/other.service/stillfail-station.service`;
    w.files.set(`/sys/fs/cgroup${w.station}/pids.max`, "34767");
    w.controlGroup = STATION;
    assert.equal(await why(w), `stillfail-station.service's ControlGroup ${STATION} is not the station's cgroup`);
    const w2 = world();
    w2.controlGroup = "";
    assert.equal(await why(w2), "stillfail-station.service's ControlGroup ? is not the station's cgroup");
    const w3 = world();
    w3.controlGroup = `${STATION}/`;
    assert.equal(await why(w3), "", "a trailing slash is the same cgroup");
  });

  test("a probe scope under the station's cgroup", async () => {
    const w = world();
    w.probePath = `${STATION}/run-p9-i10.scope`;
    assert.equal(await why(w), "the probe scope is under the station's cgroup");
  });

  test("off, not Linux, no systemd-run, no user scope", async () => {
    const w = world();
    w.env = { STILLFAIL_AGENT_CGROUP: "0" };
    assert.equal(await why(w), "STILLFAIL_AGENT_CGROUP=0");
    const w2 = world();
    w2.without = "systemd-run";
    assert.equal(await why(w2), "no systemd-run");
    const w3 = world();
    w3.runFails = "/usr/bin/systemd-run";
    assert.equal(await why(w3), "no user scope: Failed to connect to user scope bus via local transport");
    const w4 = world();
    w4.os = "darwin";
    assert.equal(await why(w4), "not Linux");
  });

  test("systemd-run's words: kept with --expand-environment=no, else as given by one before it, never expanded", async () => {
    // (a systemd-run refusing the option: probed again without it, its starts without it, the word said back intact)
    const old = world();
    old.oldRun = true;
    const { scope, why: said } = await probeScope(ioOf(old));
    assert.equal(said, "");
    assert.deepEqual(scope?.argv, agentScopeArgv("/usr/bin/systemd-run", false));
    assert.ok(old.asked[0]!.includes("--expand-environment=no") && !old.asked[1]!.includes("--expand-environment=no"));
    // (one expanding without it and taking it: kept with it)
    const kept = world();
    kept.expands = true;
    assert.equal(await why(kept), "");
    // (one expanding and refusing the option, as no systemd-run should: not moved)
    const both = world();
    both.expands = true;
    both.oldRun = true;
    assert.equal(await why(both), `systemd-run changed the scope's words: ${PROBE_WORD} came as "/home/u"`);
    const s = scopedStart({ argv: agentScopeArgv("/usr/bin/systemd-run", true) }, "/m", "/bin/x", ["${HOME}", "$NAME"], {}, {});
    assert.deepEqual(s.args.slice(0, 5), ["--user", "--scope", "--quiet", "--collect", "--expand-environment=no"]);
    assert.deepEqual(s.args.slice(-2), ["${HOME}", "$NAME"]);
  });

  test("a cgroup between the probe scope and the common ancestor its shell did not get to is not moved", async () => {
    for (const skipped of [`${UM}/stillfail.slice`, `${UM}/stillfail.slice/stillfail-agents.slice`, SCOPE, UM]) {
      const w = world();
      w.notAt.add(skipped);
      assert.equal(await why(w), `the probe scope did not get to ${skipped}`);
    }
    // (above the common ancestor: not looked at)
    const w = world();
    w.notAt.add("/user.slice");
    assert.equal(await why(w), "");
  });

  test("paths, the user manager and drop-in comments", () => {
    assert.equal(userManagerOf(SCOPE), UM);
    assert.equal(userManagerOf("/system.slice/x.service"), null);
    assert.equal(userManagerOf("/user.slice/user@x.service/a"), null);
    assert.equal(commonAncestor(STATION, SCOPE), UM);
    assert.equal(parseProbe("path\t/a/b/\n/a\tpids.max\tmax\n")?.path, "/a/b");
    const p = parseProbe("word\t${HOME}\npath\t/a\nat\t/a\nat\t\n");
    assert.equal(p?.word, "${HOME}");
    assert.deepEqual([...(p?.at ?? [])], ["/a", ""]);
    assert.equal(writesTasksMax("#TasksMax=1\n;TasksMax=2\nTasksMaxX=3\n"), false);
    assert.equal(writesTasksMax("[Scope]\nTasksMax=4\n"), true);
  });
});

test("argv: the scope's, its shell's, the target's own values as words", () => {
  const s = scopedStart({ argv: agentScopeArgv("/usr/bin/systemd-run", false) }, "/d/x.1.scope", "/bin/runner", ["--id", "x"], { INVOCATION_ID: "" }, { XDG_RUNTIME_DIR: "/run/user/1000" });
  assert.equal(s.command, "/usr/bin/systemd-run");
  assert.deepEqual(s.args, [
    "--user", "--scope", "--quiet", "--collect", "--description=still.fail agent process", "--slice=stillfail-agents.slice", "-p", "OOMPolicy=continue", "--",
    "/bin/sh", "-c", SCOPE_SCRIPT, "/d/x.1.scope", "1", "", "XDG_RUNTIME_DIR", "--", "/bin/runner", "--id", "x",
  ]);
  assert.equal(s.env.XDG_RUNTIME_DIR, "/run/user/1000");
  const none = scopedStart({ argv: ["/sr", "--"] }, "/m", "/bin/x", [], { XDG_RUNTIME_DIR: "/mine" }, { XDG_RUNTIME_DIR: "/run/user/1000" });
  assert.deepEqual(none.args, ["--", "/bin/sh", "-c", SCOPE_SCRIPT, "/m", "0", "", "--", "/bin/x"]);
  assert.equal(none.env.XDG_RUNTIME_DIR, "/mine");
});

describe("one probe at a time", () => {
  test("never waits, probes once, none again within PROBE_AGAIN_MS after a fall back, and the switch", async () => {
    let now = 1_000;
    let probes = 0;
    let release = () => {};
    const w = world();
    const io = ioOf(w);
    const scopes = new AgentScopes(() => ({ ...io, run: async (p, a) => {
      if (p === w.systemdRun) {
        probes++;
        await new Promise<void>((r) => (release = r));
      }
      return io.run(p, a);
    } }), () => now);
    let on = false;
    scopes.configure({ enabled: () => on });
    assert.equal(scopes.now(), null);
    assert.equal(probes, 0, "off: not probed");
    on = true;
    assert.equal(scopes.now(), null, "not probed yet: as before, never waiting");
    assert.equal(scopes.now(), null);
    const probing = scopes.probe();
    await new Promise((r) => setImmediate(r));
    assert.equal(probes, 1, "one probe for all who asked meanwhile");
    release();
    assert.notEqual(await probing, null);
    assert.notEqual(scopes.now(), null);
    scopes.fellBack("runner x", "Failed");
    assert.equal(scopes.now(), null, "fell back: as before");
    now += PROBE_AGAIN_MS - 1;
    assert.equal(scopes.now(), null);
    assert.equal(probes, 1, "not again within PROBE_AGAIN_MS");
    now += 1;
    assert.equal(scopes.now(), null, "due: probed beside this start, which goes as before");
    await new Promise((r) => setImmediate(r));
    assert.equal(probes, 2);
    release();
    await scopes.probe();
    assert.notEqual(scopes.now(), null);
    process.env.STILLFAIL_AGENT_CGROUP = "0";
    try {
      assert.equal(scopes.now(), null, "STILLFAIL_AGENT_CGROUP=0 turns it off whatever config.json says");
    } finally {
      delete process.env.STILLFAIL_AGENT_CGROUP;
    }
    on = false;
    assert.equal(scopes.now(), null);
  });

  test("a failed probe is kept as none until due", async () => {
    let now = 0;
    const w = world();
    w.runFails = w.systemdRun;
    const scopes = new AgentScopes(() => ioOf(w), () => now);
    scopes.configure({ enabled: () => true });
    assert.equal(await scopes.probe(), null);
    assert.equal(await scopes.probe(), null);
    assert.equal(w.asked.length, 2, "with --expand-environment=no, then without");
    now += PROBE_AGAIN_MS;
    await scopes.probe();
    assert.equal(w.asked.length, 4);
  });
});

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-scope-"));
  dirs.push(dir);
  return dir;
};

/// A stand-in for systemd-run: `ok` runs what follows `--` in its own process with an INVOCATION_ID of its own (as
/// --scope does), else fails as systemd-run does without a bus, before running anything.
function standIn(dir: string, ok: boolean): string {
  const path = join(dir, ok ? "systemd-run-ok" : "systemd-run-fails");
  writeFileSync(path, ok
    ? `#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nINVOCATION_ID=scope-own; export INVOCATION_ID\nexec "$@"\n`
    : `#!/bin/sh\necho "Failed to connect to user scope bus via local transport" >&2\nexit 1\n`);
  chmodSync(path, 0o755);
  return path;
}

/// Runs a start to its end: its pid, exit code and stdout.
function ran(start: { command: string; args: string[]; env: NodeJS.ProcessEnv }): Promise<{ pid: number; code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(start.command, start.args, { env: start.env, stdio: ["ignore", "pipe", "inherit"], detached: true });
    let out = "";
    child.stdout.on("data", (b) => (out += b));
    child.on("error", reject);
    child.on("close", (code) => resolve({ pid: child.pid!, code, out }));
  });
}

describe("the scope's shell, for real under a stand-in", { skip: WINDOWS ? "no POSIX shell" : false }, () => {
  const show = ["/bin/sh", "-c", `echo "pid=$$ pgid=$(ps -o pgid= -p $$ | tr -d ' ')"; echo "inv=\${INVOCATION_ID-unset}"; echo "xdg=\${XDG_RUNTIME_DIR-unset}"`];

  test("one exec chain: the target's pid is the spawned one, its group its own; the marker written", async () => {
    const dir = scratch();
    const marker = join(dir, "t.1.scope");
    const s = scopedStart({ argv: [standIn(dir, true), "--user", "--"] }, marker, show[0]!, show.slice(1), { PATH: process.env.PATH }, {});
    const { pid, code, out } = await ran(s);
    assert.equal(code, 0);
    assert.match(out, new RegExp(`^pid=${pid} pgid=${pid}$`, "m"));
    assert.ok(existsSync(marker));
    assert.equal(await markerMissing(marker), false);
  });

  test("INVOCATION_ID as the target had it: a value, empty, or none; bus variables given for systemd-run alone unset", async () => {
    const dir = scratch();
    const runIn = standIn(dir, true);
    for (const [had, want] of [["abc", "inv=abc"], ["", "inv="], [undefined, "inv=unset"]] as const) {
      const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, ...(had !== undefined ? { INVOCATION_ID: had } : {}) };
      const s = scopedStart({ argv: [runIn, "--"] }, join(dir, `i.${had ?? "none"}.scope`), show[0]!, show.slice(1), env, { XDG_RUNTIME_DIR: "/run/user/1000" });
      assert.equal(s.env.XDG_RUNTIME_DIR, "/run/user/1000", "given to systemd-run");
      const { out } = await ran(s);
      assert.match(out, new RegExp(`^${want}$`, "m"));
      assert.match(out, /^xdg=unset$/m, "not the target's");
    }
    const own = scopedStart({ argv: [runIn, "--"] }, join(dir, "o.scope"), show[0]!, show.slice(1), { PATH: process.env.PATH, XDG_RUNTIME_DIR: "/mine" }, { XDG_RUNTIME_DIR: "/run/user/1000" });
    assert.match((await ran(own)).out, /^xdg=\/mine$/m, "the target's own kept");
  });

  test("the target's variables named as the shell's words (m, n, u, s, v) reach it as they were", async () => {
    const dir = scratch();
    const names = ["m", "n", "u", "s", "v", "p", "x"];
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, ...Object.fromEntries(names.map((k) => [k, `keep-${k}`])) };
    const s = scopedStart({ argv: [standIn(dir, true), "--"] }, join(dir, "w.scope"), "/usr/bin/env", [], env, { XDG_RUNTIME_DIR: "/run/user/1000", DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" });
    const { code, out } = await ran(s);
    assert.equal(code, 0);
    for (const k of names) assert.match(out, new RegExp(`^${k}=keep-${k}$`, "m"));
    assert.doesNotMatch(out, /^(XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS)=/m, "the bus variables given to systemd-run alone");
  });

  test("a value with shell words in it stays a value", async () => {
    const dir = scratch();
    const s = scopedStart({ argv: [standIn(dir, true), "--"] }, join(dir, "q.scope"), show[0]!, show.slice(1), { PATH: process.env.PATH, INVOCATION_ID: "$(touch pwned); `x` 'y'" }, {});
    const { out } = await ran(s);
    assert.ok(out.includes("inv=$(touch pwned); `x` 'y'"));
    assert.equal(existsSync(join(process.cwd(), "pwned")), false);
  });

  test("systemd-run failing before it runs anything leaves no marker; an unwritable marker never runs the target", async () => {
    const dir = scratch();
    const marker = join(dir, "f.1.scope");
    const s = scopedStart({ argv: [standIn(dir, false), "--"] }, marker, "/bin/sh", ["-c", `echo ran >${join(dir, "ran")}`], { PATH: process.env.PATH }, {});
    assert.equal((await ran(s)).code, 1);
    assert.equal(await markerMissing(marker), true);
    const blocked = scopedStart({ argv: [standIn(dir, true), "--"] }, join(dir, "none", "x.scope"), "/bin/sh", ["-c", `echo ran >${join(dir, "ran")}`], { PATH: process.env.PATH }, {});
    assert.notEqual((await ran(blocked)).code, 0);
    assert.equal(existsSync(join(dir, "ran")), false);
    assert.equal(await markerMissing(join(dir, "none", "x.scope")), true);
    assert.equal(await markerMissing(null), false);
    assert.equal(readFileSync(standIn(dir, true), "utf8").includes("exec"), true);
  });
});

describe("a runner started in a scope", { skip: WINDOWS ? "no POSIX shell" : false }, () => {
  /// The station's scopes probed over a made-up machine whose systemd-run is `runIn` (a stand-in run for real).
  async function scopedBy(runIn: string) {
    const w = world();
    w.systemdRun = runIn;
    agentScopes.configure({ enabled: () => true, io: () => ioOf(w) });
    await agentScopes.probe();
    assert.notEqual(agentScopes.now(), null);
  }
  after(() => agentScopes.configure({ enabled: () => false }));

  test("its scope's shell never ran: started again as before, once, the scope dropped", async () => {
    const data = scratch();
    const tools = scratch();
    await scopedBy(standIn(tools, false));
    const info = await startRunner(data, "fb1", "/bin/sh", ["-c", "sleep 30"], { PATH: process.env.PATH ?? "" }, data);
    try {
      assert.ok(info.pid > 0);
      assert.equal(agentScopes.now(), null, "fell back: no scope until probed again");
      assert.deepEqual(readdirSync(runnersDir(data)).filter((n) => n.endsWith(".scope")), [], "its marker gone");
    } finally {
      await endRunner(data, "fb1", "test", info);
    }
  });

  test("in the scope: the runner's pid and group are the target's; it ran, so a failure is not started again", async () => {
    const data = scratch();
    const tools = scratch();
    const runIn = standIn(tools, true);
    writeFileSync(runIn, readFileSync(runIn, "utf8").replace("#!/bin/sh\n", `#!/bin/sh\necho x >>${join(tools, "count")}\n`));
    await scopedBy(runIn);
    const info = await startRunner(data, "in1", "/bin/sh", ["-c", "sleep 30"], { PATH: process.env.PATH ?? "" }, data);
    try {
      assert.equal(readFileSync(join(tools, "count"), "utf8"), "x\n");
      assert.notEqual(agentScopes.now(), null);
      assert.deepEqual(readdirSync(runnersDir(data)).filter((n) => n.endsWith(".scope")), []);
    } finally {
      await endRunner(data, "in1", "test", info);
    }
    // A runner that fails as itself (its working directory not there): told as it is, never started again.
    await assert.rejects(startRunner(data, "in2", "/bin/sh", ["-c", "true"], { PATH: process.env.PATH ?? "" }, join(data, "not-there")), /did not start/);
    assert.equal(readFileSync(join(tools, "count"), "utf8"), "x\nx\n");
    assert.notEqual(agentScopes.now(), null, "not a fall back");
  });

  test("a runner wanted for the first spawn but not the fallback is not started again", async () => {
    const data = scratch();
    await scopedBy(standIn(scratch(), false));
    let asked = 0;
    const wanted = () => ++asked === 1;
    await assert.rejects(startRunner(data, "nw1", "/bin/sh", ["-c", "sleep 30"], { PATH: process.env.PATH ?? "" }, data, undefined, undefined, wanted), /did not start/);
    assert.equal(asked, 2);
    assert.notEqual(agentScopes.now(), null, "not a fall back");
    assert.deepEqual(readdirSync(runnersDir(data)).filter((n) => n.endsWith(".scope")), [], "its marker gone");
  });

  test("a Farview host whose scope's shell never ran: started again only while wanted (its time not up)", async () => {
    const dir = scratch();
    await scopedBy(standIn(scratch(), false));
    const h = new HostStart("/bin/sh", ["-c", "sleep 30"], dir, { PATH: process.env.PATH ?? "", STILLFAIL_TEST_FILE: requireTestFile() });
    const first = h.pid;
    for (let waited = 0; h.ended === undefined; waited += 10) {
      assert.ok(waited < 10_000, "the stand-in ended");
      await wall.sleep(10);
    }
    assert.equal(await h.fellBack(() => false), false, "its last round: not started again");
    assert.equal(h.pid, first);
    assert.notEqual(agentScopes.now(), null, "not a fall back");
    assert.equal(await h.fellBack(() => true), true);
    assert.notEqual(h.pid, first);
    assert.equal(agentScopes.now(), null);
    await h.done();
    killGroupOf(h.pid);
  });
});

test("the Pion station's scope shell and description are these, byte for byte", () => {
  const pion = readFileSync(join(import.meta.dirname, "../../pion/station-main/packages/station_jobs/src/agent_scope.pion"), "utf8");
  const literal = (name: string) => JSON.parse(new RegExp(`pub let ${name} : String = ("(?:[^"\\\\]|\\\\.)*")\\n`).exec(pion)![1]!);
  assert.equal(literal("AGENT_SCOPE_SCRIPT"), SCOPE_SCRIPT);
  assert.equal(literal("AGENT_SCOPE_DESCRIPTION"), "still.fail agent process");
  assert.equal(literal("AGENTS_SLICE"), AGENTS_SLICE);
});

test("group cleanup verifies each member and never signals a group number", () => {
  const sent: [number, string][] = [];
  const row = { pid: 4323, ppid: 1, pgid: 4321, start: "123" };
  let live = true;
  const get = () => ({
    self: 30, parent: 29, owns: () => true, list: () => live ? [row] : [],
    read: () => live ? row : undefined,
    kill: (pid: number, signal: NodeJS.Signals) => { sent.push([pid, signal]); live = false; },
  });
  const fail = (e: unknown) => assert.fail(String(e));
  finishGroups([null, undefined, 0, 1, -1, -4321, 1.5, Number.NaN, 2 ** 31, "4321" as never], 5000,
    () => assert.fail("invalid group"), fail);
  assert.deepEqual(sent, []);
  finishGroups([4321, 4321], 5000, (id) => { assert.equal(id, 4321); return get(); }, fail);
  assert.deepEqual(sent, [[4323, "SIGKILL"]]);
  live = true;
  finishGroups([4321], 5000, () => ({ ...get(), kill() {
    live = false;
    throw Object.assign(new Error("gone"), { code: "ESRCH" });
  } }), fail);
});
