// runner.test.ts's case on Windows, where the runner's socket is a named pipe: agents are Node scripts (no sh, no
// fifos); a station lets go (`leave`, a pipe having no one-way close) and the next reads on where it acknowledged; and
// ending an agent takes what it started with it (its job); the same read by the reader (mb-agents.ts), its
// pipe opened by the shell.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { findRunner } from "../src/agents/process.ts";
import { AgentProcess } from "./reference/process.ts";
import { AgentsHost, HostedProcess, type HostedOptions } from "../src/agents/mb-agents.ts";
import { RunnerConnection, allLeft, runnerBinary, startRunner } from "../src/agents/runner.ts";
import { existingRunners } from "./runners-kept.ts";
import { pionBinary } from "../src/read/mb-reader.ts";
import { keepRunnerIn } from "../src/platform/processes.ts";

const skip = process.platform !== "win32" && "Windows only";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/// Looks every 20 ms until `f` holds (no deadline: it happens, whatever the machine's speed, or the test hangs).
const until = async (f: () => boolean) => {
  while (!f()) await sleep(20);
};
const node = (script: string) => [process.execPath, ["-e", script]] as const;
const powershell = (command: string) => execFileSync("powershell.exe", ["-NoProfile", "-Command", command], { encoding: "utf8" }).trim();
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("lines in order; a station that lets go and comes back reads on where it acknowledged", { skip }, async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-test-"));
  const go = join(data, "go");
  const said = join(data, "said");
  // Says two lines; once let go (`go` there), four more and marks them said; then echoes a line it is sent, then exits 3.
  const script = `
    const fs = require("fs");
    console.log("line1"); console.log("line2");
    const wait = () => fs.existsSync(${JSON.stringify(go)}) ? more() : setTimeout(wait, 20);
    const more = () => {
      for (const i of [3, 4, 5, 6]) console.log("line" + i);
      fs.writeFileSync(${JSON.stringify(said)}, "");
      process.stdin.once("data", (b) => { console.log("got:" + String(b).trim()); console.error("oops"); process.exit(3); });
    };
    wait();`;
  const [program, args] = node(script);
  const info = await startRunner(data, "t1", program, [...args], process.env, data);
  assert.equal(info.id, "t1");
  assert.match(info.socket, /^\\\\\.\\pipe\\stillfail-runner-/);

  const first: string[] = [];
  const a = new RunnerConnection(info, (stream, text) => void (stream === "out" && first.push(text)));
  await until(() => first.length === 2);
  await a.detach();

  writeFileSync(go, "");
  await until(() => existsSync(said));
  assert.equal(existingRunners(data).length, 1, "the runner outlives the connection");
  assert.equal((await findRunner(data, "t1"))?.runner, info.runner, "found again without opening its pipe");
  const second: string[] = [];
  const b = new RunnerConnection(info, (stream, text) => void second.push(`${stream}:${text.replace(/\r$/, "")}`));
  await until(() => second.includes("out:line6"));
  b.write("hello\n");
  const exit = await b.exited;
  assert.deepEqual(exit, { code: 3, signal: null });
  const all = [...first.map((l) => l.replace(/\r$/, "")), ...second.filter((l) => l.startsWith("out:")).map((l) => l.slice(4))];
  assert.deepEqual(all, ["line1", "line2", "line3", "line4", "line5", "line6", "got:hello"], "no line twice, none lost");
  assert.ok(second.includes("err:oops"));
  b.done();
  await until(() => existingRunners(data).length === 0);
});

test("read by the reader: a station that lets go (leave) and comes back reads on where it acknowledged", { skip: skip || (pionBinary() === null && "no stillfail-pion built") }, async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-test-"));
  const go = join(data, "go");
  const said = join(data, "said");
  const script = `
    const fs = require("fs");
    console.log("line1"); console.log("line2");
    const wait = () => fs.existsSync(${JSON.stringify(go)}) ? more() : setTimeout(wait, 20);
    const more = () => {
      for (const i of [3, 4, 5, 6]) console.log("line" + i);
      fs.writeFileSync(${JSON.stringify(said)}, "");
      process.stdin.once("data", (b) => { console.log("got:" + String(b).trim()); process.exit(3); });
    };
    wait();`;
  const [program, args] = node(script);
  const host = AgentsHost.where(data);
  assert.ok(host !== null, "the program reads agents on Windows too");
  const owner = {};
  host.use(owner);
  try {
    const lines: string[] = [];
    let exit = "";
    const options: HostedOptions = {
      label: "test",
      kind: "codex",
      heard: (heard) => void lines.push(...(heard.lines ?? []).map((l) => l.text.replace(/\r$/, ""))),
      exit: (s) => void (exit = s),
    };
    const a = await HostedProcess.start(host, data, "h1", program, [...args], process.env as Record<string, string>, data, options, null);
    await until(() => lines.length === 2);
    a.detach();
    // (the runner closes the pipe once it reads `leave`: a pipe has no one-way close)
    await allLeft();
    assert.equal(host.program(), null, "nothing left to read: the program let go");

    writeFileSync(go, "");
    await until(() => existsSync(said));
    assert.ok(alive(a.info.runner), "the runner outlives the connection");
    assert.equal((await findRunner(data, "h1"))?.runner, a.info.runner);
    const b = HostedProcess.adopt(host, a.info, options, null, null);
    await until(() => lines.includes("line6"));
    b.write("hello");
    assert.equal(await b.exited, "3");
    await until(() => exit !== "");
    assert.deepEqual(lines, ["line1", "line2", "line3", "line4", "line5", "line6", "got:hello"], "no line twice, none lost");
    await until(() => existingRunners(data).length === 0);
  } finally {
    await host.close(owner);
  }
});

test("killing an agent ends what it started too", { skip }, async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-test-"));
  // Starts a Node that lives on, says its pid, and waits.
  const script = `
    const { spawn } = require("child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    console.log(child.pid);
    setInterval(() => {}, 1000);`;
  const [program, args] = node(script);
  const lines: string[] = [];
  let said = "";
  const proc = await AgentProcess.start(data, "k1", program, [...args], process.env as Record<string, string>, data, {
    label: "test",
    line: (text) => void lines.push(text),
    exit: (s) => void (said = s),
  });
  await until(() => lines.length === 1);
  const grandchild = Number(lines[0]);
  assert.ok(alive(grandchild));
  await proc.kill(5000);
  assert.equal(said, "SIGTERM");
  await until(() => !alive(grandchild));
  await until(() => existingRunners(data).length === 0);
});

test("runners run from a copy beside the data, which the desktop installer's sweep of its directory leaves be", { skip }, async () => {
  const data = mkdtempSync(join(tmpdir(), "runner-test-"));
  // A release's directory of its own, as the desktop app's is to its installer.
  const release = join(data, "release");
  mkdirSync(release);
  const shipped = join(release, "stillfail-runner.exe");
  copyFileSync(runnerBinary(), shipped);
  // Windows on ARM64's runner links ghostty-vt.dll beside it, as its release has it (scripts/station-bundle.sh)
  const dll = join(dirname(runnerBinary()), "ghostty-vt.dll");
  const withDll = existsSync(dll);
  if (withDll) copyFileSync(dll, join(release, "ghostty-vt.dll"));
  const before = process.env.STILLFAIL_RUNNER;
  process.env.STILLFAIL_RUNNER = shipped;
  const bin = join(data, "bin");
  try {
    keepRunnerIn(bin);
    const [program, args] = node("setInterval(() => {}, 1000)");
    const info = await startRunner(data, "c1", program, [...args], process.env, data);
    // Query the runner's executable path (as the installer reads it) and run electron-builder's NSIS
    // installer sweep (allowOnlyOneInstallerInstance.nsh, KILL_PROCESS) in a single PowerShell/WMI
    // invocation (each cold powershell.exe + Get-CimInstance takes ~25-35 s on windows-11-arm).
    const releasePs = release.replace(/'/g, "''");
    const runnerExe = powershell(
      `$ErrorActionPreference = 'Stop'; ` +
      `$procs = @(Get-CimInstance -ClassName Win32_Process); ` +
      `$exe = ($procs | Where-Object { $_.ProcessId -eq ${info.runner} } | Select-Object -First 1).ExecutablePath; ` +
      `$procs | Where-Object { $_.Path -and $_.Path.StartsWith('${releasePs}', 'CurrentCultureIgnoreCase') } | ForEach-Object { Stop-Process -Id $_.ProcessId } | Out-Null; ` +
      `Write-Output $exe`,
    );
    assert.ok(runnerExe.toLowerCase().startsWith(bin.toLowerCase()), "the runner runs from its copy");
    // (with its DLL, in a directory of its own)
    if (withDll) assert.ok(existsSync(join(dirname(runnerExe), "ghostty-vt.dll")), "the runner's DLL is beside its copy");
    assert.ok(alive(info.runner) && alive(info.pid), "runner and agent outlive the sweep");
    assert.equal((await findRunner(data, "c1"))?.runner, info.runner, "a station after the update finds it");

    // Another release's copy no runner runs from goes; the one running stays.
    const stale = join(bin, "stillfail-runner-0123456789abcdef.exe");
    copyFileSync(shipped, stale);
    const staleHome = join(bin, "stillfail-runner-fedcba9876543210");
    mkdirSync(staleHome);
    copyFileSync(shipped, join(staleHome, "stillfail-runner.exe"));
    if (withDll) copyFileSync(dll, join(staleHome, "ghostty-vt.dll"));
    keepRunnerIn(bin);
    assert.ok(!existsSync(stale));
    assert.ok(!existsSync(staleHome), "another release's directory goes too");
    assert.ok(existsSync(runnerExe));

    const c = new RunnerConnection(info, () => {});
    process.kill(info.pid);
    await c.exited;
    c.done();
    await until(() => existingRunners(data).length === 0);
  } finally {
    if (before === undefined) delete process.env.STILLFAIL_RUNNER;
    else process.env.STILLFAIL_RUNNER = before;
  }
});
