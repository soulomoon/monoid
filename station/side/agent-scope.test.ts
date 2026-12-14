// What the station starts for its agents in cgroup scopes of their own (src/jobs/agent-scope.ts), on a real systemd user
// manager: the probe passes for a station in the manager's app.slice; a runner (on pipes and on a pty) and a Farview
// host (src/browser/farview.ts HostStart, both its starts) run in a scope of stillfail-agents.slice with the pid, group
// and session they have when started as before, their ready line and end as before, their environment as asked
// (INVOCATION_ID as the target had it: a value, empty, none; the bus variables given for systemd-run alone gone) and
// a scope whose description holds none of the command; a start whose systemd-run fails before its shell (no bus) is
// started again as before, once; one that ran and failed, or is no longer wanted, is not.
//
// The station must be in the user manager for the probe to pass, so where this process is not (an SSH session, CI) it
// runs itself again as a transient service of the manager in app.slice (`systemd-run --user --wait --pipe`), as the
// installed station's unit is: with KillMode=process all of it runs there and it passes or fails with it; with
// KillMode=control-group the probe must say no. Skipped where there is no user manager to reach (not Linux, no
// systemd-run, no XDG_RUNTIME_DIR or no manager answering there), saying which; nothing of Linux is read before that.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { endRunner } from "../src/agents/process.ts";
import { runnersDir, startRunner } from "../src/agents/runner.ts";
import { HostStart } from "../src/browser/farview.ts";
import { AGENTS_SLICE, SCOPE_DESCRIPTION, agentScopes, liveScopeIo, probeScope } from "../src/jobs/agent-scope.ts";
import { wall } from "../src/ops/fibers.ts";
import { killGroupOf } from "../test/kill-groups.ts";

const INSIDE = "STILLFAIL_AGENT_SCOPE_SIDE_INSIDE";

function missing(): string | false {
  if (process.platform !== "linux") return "not Linux";
  if (spawnSync("sh", ["-c", "command -v systemd-run"]).status !== 0) return "no systemd-run";
  if (!process.env.XDG_RUNTIME_DIR) return "no XDG_RUNTIME_DIR (no user manager's bus to reach)";
  const up = spawnSync("systemctl", ["--user", "is-system-running"], { encoding: "utf8" });
  if (!/^(running|degraded)/.test(up.stdout)) return `the user manager does not answer (${(up.stdout + up.stderr).trim().slice(0, 80)})`;
  return false;
}
const skip = missing();
// (only where it is not skipped: elsewhere, macOS's side run, there is no /proc to read)
const self = skip === false ? readFileSync("/proc/self/cgroup", "utf8").trim() : "";
/// How this run was started again inside the manager: "process", "control-group", or "" (not inside).
const inside = /\/user@\d+\.service\//.test(self) ? (process.env[INSIDE] ?? "") : "";

/// This test file run again as a transient service of the user manager in app.slice, its KillMode `killMode`, this
/// process's environment and folder given to it: its exit status and output, written through.
function runInside(killMode: string) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => k !== "NODE_TEST_CONTEXT" && v !== undefined)), [INSIDE]: killMode };
  const r = spawnSync("systemd-run", [
    "--user", "--wait", "--pipe", "--quiet", "--collect", "--same-dir", "--slice=app.slice", "-p", `KillMode=${killMode}`,
    ...Object.keys(env).map((k) => `--setenv=${k}`),
    "--", process.execPath, "--import", "./test/setup-env.mjs", "--test", "--test-reporter=spec", "side/agent-scope.test.ts",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env });
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  return r;
}

const cgroupOf = (pid: number) => readFileSync(`/proc/${pid}/cgroup`, "utf8").trim().replace(/^0::/, "");
const statOf = (pid: number) => {
  const s = readFileSync(`/proc/${pid}/stat`, "utf8");
  const f = s.slice(s.lastIndexOf(")") + 2).split(" ");
  return { pgid: Number(f[2]), sid: Number(f[3]) };
};
const unitOf = (pid: number) => cgroupOf(pid).split("/").at(-1)!;
const show = (unit: string, prop: string) => execFileSync("systemctl", ["--user", "show", "-p", prop, "--value", unit], { encoding: "utf8" }).trim();
const until = async (f: () => boolean, ms = 10_000) => {
  for (let waited = 0; !f(); waited += 20) {
    if (waited > ms) throw new Error("timed out");
    await wall.sleep(20);
  }
};
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const scratch = () => {
  const d = mkdtempSync(join(tmpdir(), "agent-scope-side-"));
  dirs.push(d);
  return d;
};

describe("agents' scopes on a real user manager", { skip }, () => {
  if (inside === "") {
    test("run again inside the user manager as a service with KillMode=process, as the installed station is", () => {
      const r = runInside("process");
      assert.equal(r.status, 0);
      assert.match(r.stdout, /ℹ pass [1-9]/, "the tests inside ran");
      assert.match(r.stdout, /ℹ fail 0/);
    });
    test("run again inside the user manager as a service with KillMode=control-group: the probe says no", () => {
      const r = runInside("control-group");
      assert.equal(r.status, 0);
      assert.match(r.stdout, /ℹ pass 1\b/, "the one test inside ran");
      assert.match(r.stdout, /ℹ fail 0/);
    });
    return;
  }
  if (inside === "control-group") {
    test("a station whose unit stops whole is not moved", async () => {
      const { scope, why } = await probeScope(liveScopeIo());
      assert.equal(scope, null);
      assert.match(why, /^run-[^ ]+\.service has KillMode=control-group: what it holds stops with it$/);
    });
    return;
  }

  // The station's scopes probed here, as main.ts does.
  agentScopes.configure({ enabled: () => true });

  test("the probe passes for a station in a service of app.slice with KillMode=process", async () => {
    assert.match(self, /\/app\.slice\/run-[^/]+\.service$/);
    const scope = await agentScopes.probe();
    assert.notEqual(scope, null, "the probe said no (see the log line above)");
    assert.notEqual(agentScopes.now(), null);
  });

  test("a runner in a scope: pid, group and session as before, ready, its environment as asked, its scope's description fixed", async () => {
    const data = scratch();
    const out = join(data, "env");
    const marker = "FAKE-MARKER-c0ffee";
    const program = ["-c", `env >${out}.tmp && mv ${out}.tmp ${out}; exec sleep 300 # ${marker}`];
    const target = (inv?: string): NodeJS.ProcessEnv => ({ PATH: process.env.PATH, HOME: process.env.HOME, ...(inv !== undefined ? { INVOCATION_ID: inv } : {}) });
    for (const inv of ["abc", "", undefined]) {
      rmSync(out, { force: true });
      const info = await startRunner(data, `s-${inv ?? "none"}`, "/bin/sh", program, target(inv), data);
      try {
        const scope = cgroupOf(info.runner);
        assert.match(scope, new RegExp(`/stillfail\\.slice/${AGENTS_SLICE.replace(".", "\\.")}/run-[^/]+\\.scope$`));
        assert.equal(cgroupOf(info.pid), scope, "the agent in its runner's scope");
        const st = statOf(info.runner);
        assert.equal(st.sid, info.runner, "the runner leads its session, as when started as before");
        assert.equal(st.pgid, info.runner);
        assert.equal(statOf(info.pid).pgid, info.pgid);
        assert.equal(show(unitOf(info.runner), "Description"), SCOPE_DESCRIPTION);
        assert.ok(!show(unitOf(info.runner), "Description").includes(marker));
        assert.equal(show(unitOf(info.runner), "OOMPolicy"), "continue");
        await until(() => existsSync(out));
        const env = readFileSync(out, "utf8");
        assert.equal(/^XDG_RUNTIME_DIR=/m.test(env), false, "the bus variable given for systemd-run alone is gone");
        if (inv === undefined) assert.equal(/^INVOCATION_ID=/m.test(env), false);
        else assert.match(env, new RegExp(`^INVOCATION_ID=${inv}$`, "m"));
        assert.deepEqual(readdirSync(runnersDir(data)).filter((n) => n.endsWith(".scope")), [], "its marker gone once ready");
      } finally {
        await endRunner(data, info.id, "side", info);
      }
    }
  });

  test("a runner stopped: its scope is gone", async () => {
    const data = scratch();
    const info = await startRunner(data, "stop1", "/bin/sh", ["-c", "exec sleep 300"], { PATH: process.env.PATH }, data);
    const unit = unitOf(info.runner);
    assert.equal(show(unit, "ActiveState"), "active");
    await endRunner(data, "stop1", "side", info);
    await until(() => show(unit, "ActiveState") !== "active");
  });

  test("a runner on a pty in a scope", async () => {
    const data = scratch();
    const info = await startRunner(data, "term-pty1", "/bin/sh", ["-c", "exec sleep 300"], { PATH: process.env.PATH, TERM: "xterm" }, data, { cols: 80, rows: 24 });
    try {
      assert.equal(info.pty, true);
      assert.match(cgroupOf(info.runner), new RegExp(`/${AGENTS_SLICE.replace(".", "\\.")}/`));
      assert.equal(cgroupOf(info.pid), cgroupOf(info.runner));
    } finally {
      await endRunner(data, "term-pty1", "side", info);
    }
  });

  test("a runner that ran and failed is not started again; one no longer wanted is not either", async () => {
    const data = scratch();
    await assert.rejects(startRunner(data, "bad1", "/bin/sh", ["-c", "true"], { PATH: process.env.PATH }, join(data, "not-there")), /did not start/);
    assert.notEqual(agentScopes.now(), null, "not a fall back");
  });

  test("a Farview host in a scope: the pid it says of itself is the spawned one; its two starts alike", async () => {
    const tools = scratch();
    const host = join(tools, "farview-host");
    writeFileSync(host, `#!/bin/sh\nprintf '{"pid":%s,"port":1,"agent":2,"frame":3}' $$ >"$FV_STATE_DIR/host.json"\nexec sleep 300\n`);
    chmodSync(host, 0o755);
    assert.notEqual(agentScopes.now(), null);
    for (const name of ["tab", "clean"]) {
      const dir = scratch();
      const h = new HostStart(host, ["--tab", "0", "about:blank"], dir, { ...process.env, FV_STATE_DIR: dir });
      try {
        await until(() => existsSync(join(dir, "host.json")));
        const said = JSON.parse(readFileSync(join(dir, "host.json"), "utf8"));
        assert.equal(said.pid, h.pid, name);
        assert.match(cgroupOf(h.pid!), new RegExp(`/${AGENTS_SLICE.replace(".", "\\.")}/`), name);
        assert.equal(statOf(h.pid!).pgid, h.pid, name);
      } finally {
        await h.done();
        killGroupOf(h.pid);
      }
      assert.deepEqual(readdirSync(dir).filter((n) => n.endsWith(".scope")), []);
    }
  });
  test("no bus for systemd-run (its shell never ran): started again as before, once; not when no longer wanted", async () => {
    const data = scratch();
    // (systemd-run's two ways to the bus, neither in the station's environment: neither is given it)
    const bus = { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS };
    const busGone = (env: NodeJS.ProcessEnv) => {
      delete env.XDG_RUNTIME_DIR;
      delete env.DBUS_SESSION_BUS_ADDRESS;
    };
    const busBack = () => {
      for (const [name, value] of Object.entries(bus)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    busGone(process.env);
    try {
      await assert.rejects(startRunner(data, "nw1", "/bin/sh", ["-c", "exec sleep 300"], { PATH: process.env.PATH }, data, undefined, undefined, () => false), /did not start/);
      assert.notEqual(agentScopes.now(), null, "not wanted: no fall back");
      const info = await startRunner(data, "fb1", "/bin/sh", ["-c", "exec sleep 300"], { PATH: process.env.PATH }, data);
      try {
        assert.equal(cgroupOf(info.runner), self.replace(/^0::/, ""), "as before: in the station's cgroup");
        assert.equal(agentScopes.now(), null, "the scope dropped until probed again");
      } finally {
        await endRunner(data, "fb1", "side", info);
      }
    } finally {
      busBack();
    }
    // Probed again (as after PROBE_AGAIN_MS): a Farview host whose systemd-run has no bus is started again as before too.
    agentScopes.configure({ enabled: () => true, io: liveScopeIo });
    assert.notEqual(await agentScopes.probe(), null);
    const tools = scratch();
    const host = join(tools, "farview-host");
    writeFileSync(host, `#!/bin/sh\nprintf '{"pid":%s,"port":1,"agent":2,"frame":3}' $$ >"$FV_STATE_DIR/host.json"\nexec sleep 300\n`);
    chmodSync(host, 0o755);
    const dir = scratch();
    const env: NodeJS.ProcessEnv = { ...process.env, FV_STATE_DIR: dir };
    busGone(env);
    busGone(process.env);
    let h!: HostStart;
    try {
      h = new HostStart(host, ["--tab", "0", "about:blank"], dir, env);
    } finally {
      busBack();
    }
    try {
      await until(() => h.ended !== undefined);
      assert.equal(await h.fellBack(() => true), true);
      await until(() => existsSync(join(dir, "host.json")));
      assert.equal(JSON.parse(readFileSync(join(dir, "host.json"), "utf8")).pid, h.pid);
      assert.equal(cgroupOf(h.pid!), self.replace(/^0::/, ""), "as before: in the station's cgroup");
      assert.equal(agentScopes.now(), null);
    } finally {
      await h.done();
      killGroupOf(h.pid);
    }
  });
});
