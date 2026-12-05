import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// `stillfail admin` (bin/stillfail, bin/stillfail.ps1) runs Node's admin CLI, a release's or a clone's: there is no other
// engine. A release without Node or the admin CLI says to update or reinstall, and never runs the `stillfail-reader` an
// older release left beside it.

const root = fileURLToPath(new URL("..", import.meta.url));
const unix = process.platform !== "win32";
const skipUnix = unix ? false : "bin/stillfail is the Unix command (bin/stillfail.ps1 is Windows')";

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function run(file: string, args: string[], env: Record<string, string>, cwd?: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

// A PATH with only what bin/stillfail's admin branch calls, so that no node is found on it unless a test puts one.
function toolsDir(base: string): string {
  const dir = join(base, "tools");
  mkdirSync(dir);
  for (const tool of ["readlink", "dirname", "basename"]) {
    const at = ["/usr/bin", "/bin"].map((d) => join(d, tool)).find((p) => existsSync(p));
    assert.ok(at, `${tool} is on this machine`);
    symlinkSync(at, join(dir, tool));
  }
  return dir;
}

// What a fake entry saw: which one ran, its arguments, the two variables the command gives it.
const reportJs = (who: string) => `
const out = { who: ${JSON.stringify(who)}, args: process.argv.slice(2), cmd: process.env.STILLFAIL_CMD ?? null, data: process.env.STILLFAIL_DATA ?? null, ...(process.env.FAKE_CWD ? { cwd: process.cwd() } : {}) };
process.stdout.write(JSON.stringify(out) + "\\n");
process.stderr.write("to stderr from " + ${JSON.stringify(who)} + "\\n");
process.exitCode = Number(process.env.FAKE_EXIT ?? "0");
`;

const readerSh = `#!/bin/sh
{
  printf '%s\\n' "reader"
  printf 'cmd=%s\\n' "\${STILLFAIL_CMD:-}"
  printf 'data=%s\\n' "\${STILLFAIL_DATA:-}"
  for a in "$@"; do printf 'arg=%s\\n' "$a"; done
} > "$FAKE_READER_LOG"
echo "reader ran" >&2
exit "\${FAKE_EXIT:-0}"
`;

interface Layout {
  app: string;
  data: string;
  readerLog: string;
  base: string;
  tools: string;
}

// An app directory laid out as a release (station/admin-cli.js, station/stillfail-reader, node/bin/node) or as a clone
// (bin/admin-cli.ts), each part only when asked for.
function layout(t: TestContext, parts: { js?: boolean; ts?: boolean; reader?: boolean; node?: boolean }): Layout {
  const base = mkdtempSync(join(tmpdir(), "sf-admin-wrapper-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = join(base, "app");
  mkdirSync(join(app, "bin"), { recursive: true });
  mkdirSync(join(app, "station"), { recursive: true });
  copyFileSync(join(root, "bin", "stillfail"), join(app, "bin", "stillfail"));
  chmodSync(join(app, "bin", "stillfail"), 0o755);
  if (parts.js) writeFileSync(join(app, "station", "admin-cli.js"), reportJs("admin-cli.js"));
  // Type annotations: Node runs the clone's TypeScript as it is.
  if (parts.ts) writeFileSync(join(app, "bin", "admin-cli.ts"), `const typed: string = "ts";\nvoid typed;\n${reportJs("admin-cli.ts")}`);
  if (parts.reader) {
    writeFileSync(join(app, "station", "stillfail-reader"), readerSh);
    chmodSync(join(app, "station", "stillfail-reader"), 0o755);
  }
  if (parts.node) {
    mkdirSync(join(app, "node", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(app, "node", "bin", "node"));
  }
  const data = join(base, "data dir");
  mkdirSync(data);
  return { app, data, readerLog: join(base, "reader.log"), base, tools: toolsDir(base) };
}

function envFor(l: Layout, more: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: l.tools,
    HOME: l.base,
    STILLFAIL_DATA: l.data,
    FAKE_READER_LOG: l.readerLog,
    ...more,
  };
}

const args = ["users", "get", "a b@example.test", "--json", "--origin", "http://x y"];

function parseReport(stdout: string): { who: string; args: string[]; cmd: string | null; data: string | null } {
  const line = stdout.trim().split("\n")[0]!;
  return JSON.parse(line);
}

test("a release with Node, admin-cli.js and the reader runs admin-cli.js, never the reader", { skip: skipUnix }, async (t) => {
  const l = layout(t, { js: true, reader: true, node: true });
  const r = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l, { FAKE_EXIT: "3" }));
  assert.equal(r.code, 3, r.stderr);
  assert.deepEqual(parseReport(r.stdout), { who: "admin-cli.js", args, cmd: "stillfail", data: l.data });
  assert.equal(r.stderr, "to stderr from admin-cli.js\n");
  assert.equal(existsSync(l.readerLog), false, "the reader did not run");
});

test("Node is taken from STILLFAIL_NODE or the PATH where the release has none of its own", { skip: skipUnix }, async (t) => {
  const l = layout(t, { js: true, reader: true });
  const byEnv = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l, { STILLFAIL_NODE: process.execPath }));
  assert.equal(byEnv.code, 0, byEnv.stderr);
  assert.equal(parseReport(byEnv.stdout).who, "admin-cli.js");
  symlinkSync(process.execPath, join(l.tools, "node"));
  const byPath = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l));
  assert.equal(byPath.code, 0, byPath.stderr);
  assert.deepEqual(parseReport(byPath.stdout), { who: "admin-cli.js", args, cmd: "stillfail", data: l.data });
  assert.equal(existsSync(l.readerLog), false, "the reader did not run");
});

test("called as another product's command, admin-cli is told that command's name", { skip: skipUnix }, async (t) => {
  const l = layout(t, { js: true, reader: true, node: true });
  const link = join(l.base, "links", "monoid");
  mkdirSync(dirname(link));
  symlinkSync(join(l.app, "bin", "stillfail"), link);
  const r = await run(link, ["admin", ...args], envFor(l));
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(parseReport(r.stdout), { who: "admin-cli.js", args, cmd: "monoid", data: l.data });
});

test("a clone (bin/admin-cli.ts, no station/admin-cli.js) runs admin-cli.ts", { skip: skipUnix }, async (t) => {
  const l = layout(t, { ts: true, reader: true, node: true });
  const r = await run(join(l.app, "bin", "stillfail"), ["admin", ...args], envFor(l, { FAKE_EXIT: "2" }));
  assert.equal(r.code, 2, r.stderr);
  assert.deepEqual(parseReport(r.stdout), { who: "admin-cli.ts", args, cmd: "stillfail", data: l.data });
  assert.equal(r.stderr, "to stderr from admin-cli.ts\n");
  assert.equal(existsSync(l.readerLog), false, "the reader did not run");
});

test("station/admin-cli.js is taken before bin/admin-cli.ts where both are there", { skip: skipUnix }, async (t) => {
  const l = layout(t, { js: true, ts: true, node: true });
  const r = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(parseReport(r.stdout).who, "admin-cli.js");
});

test("a release without Node or the admin CLI says to update or reinstall, exit 1, and never runs a reader left there", { skip: skipUnix }, async (t) => {
  for (const parts of [{ reader: true, node: true }, { js: true, reader: true }, { node: true }]) {
    const l = layout(t, parts);
    const r = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l));
    assert.equal(r.code, 1, JSON.stringify(parts));
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^stillfail admin: no Node with admin-cli in .*\/station or .*\/bin; update \(stillfail update\) or reinstall still\.fail\n$/);
    assert.equal(existsSync(l.readerLog), false, "the reader did not run");
  }
});

// This clone's own command and admin CLI against a cloud on 127.0.0.1: what `stillfail admin` prints and exits with is
// what admin-cli.ts run directly prints and exits with.
test("bin/stillfail admin is bin/admin-cli.ts run directly, against a local cloud", { skip: skipUnix }, async (t) => {
  const calls: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    calls.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== "Bearer sfa_wrapper_key") return send(401, { error: "unauthorized" });
    if (req.method === "GET" && req.url === "/v1/admin/me") return send(200, { email: "ops@example.test", key: { id: "ak_1", name: "Ops", prefix: "sfa_wrapper" } });
    return send(404, { error: "not_found" });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const base = mkdtempSync(join(tmpdir(), "sf-admin-wrapper-real-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const data = join(base, "data");
  mkdirSync(data);
  // No proxy of this machine's in between.
  const env = {
    PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
    HOME: base,
    STILLFAIL_NODE: process.execPath,
    STILLFAIL_DATA: data,
  };
  const cases: { argv: string[]; env?: Record<string, string> }[] = [
    { argv: ["--origin", origin, "--key", "sfa_wrapper_key", "whoami"] },
    { argv: ["--origin", origin, "--key", "sfa_wrapper_key", "--json", "whoami"] },
    { argv: ["--origin", origin, "whoami"], env: { STILLFAIL_ADMIN_KEY: "sfa_wrong" } },
    { argv: ["--origin", origin, "--key", "sfa_wrapper_key", "feedback", "get", "FB-1"] },
    { argv: ["--origin", origin, "whoami"] },
    { argv: ["--origin"] },
    { argv: ["--key", "sfa_wrapper_key", "users", "list", "--bogus"] },
    { argv: ["--help"] },
  ];
  for (const c of cases) {
    const caseEnv = { ...env, ...c.env };
    const viaCommand = await run(join(root, "bin", "stillfail"), ["admin", ...c.argv], caseEnv);
    const direct = await run(process.execPath, [join(root, "bin", "admin-cli.ts"), ...c.argv], { ...caseEnv, STILLFAIL_CMD: "stillfail" });
    assert.deepEqual(viaCommand, direct, c.argv.join(" "));
  }
  const [ok, okJson, wrong, missing, noKey, noOrigin, bogus, help] = await Promise.all(
    cases.map((c) => run(join(root, "bin", "stillfail"), ["admin", ...c.argv], { ...env, ...c.env })),
  );
  assert.equal(ok!.code, 0, ok!.stderr);
  assert.match(ok!.stdout, /ops@example\.test/);
  assert.equal(okJson!.code, 0, okJson!.stderr);
  assert.equal(JSON.parse(okJson!.stdout).email, "ops@example.test");
  assert.notEqual(wrong!.code, 0);
  assert.notEqual(missing!.code, 0);
  assert.equal(noKey!.code, 1);
  assert.match(noKey!.stderr, /missing Admin API key/);
  assert.equal(noOrigin!.code, 2);
  assert.equal(bogus!.code, 2);
  assert.equal(help!.code, 0);
  assert.match(help!.stdout, /^Usage: stillfail admin/);
  assert.ok(calls.includes("GET /v1/admin/me Bearer sfa_wrapper_key"), calls.join("\n"));
  assert.ok(calls.includes("GET /v1/admin/me Bearer sfa_wrong"), calls.join("\n"));
});

test("STILLFAIL_CMD the caller gave is kept, to admin-cli", { skip: skipUnix }, async (t) => {
  const l = layout(t, { js: true, node: true });
  const byNode = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l, { STILLFAIL_CMD: "monoid" }));
  assert.equal(byNode.code, 0, byNode.stderr);
  assert.equal(parseReport(byNode.stdout).cmd, "monoid");
});

test("a STILLFAIL_NODE that is not there gives way to the release's Node before the PATH's", { skip: skipUnix }, async (t) => {
  const l = layout(t, { js: true, reader: true, node: true });
  // A node on the PATH that must not run.
  writeFileSync(join(l.tools, "node"), "#!/bin/sh\necho path-node\nexit 9\n");
  chmodSync(join(l.tools, "node"), 0o755);
  const r = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l, { STILLFAIL_NODE: join(l.base, "no-node") }));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(parseReport(r.stdout).who, "admin-cli.js");
  // STILLFAIL_NODE a directory: not a Node either.
  const dir = await run(join(l.app, "bin", "stillfail"), ["admin", "whoami"], envFor(l, { STILLFAIL_NODE: l.base }));
  assert.equal(dir.code, 0, dir.stderr);
  assert.equal(parseReport(dir.stdout).who, "admin-cli.js");
  assert.equal(existsSync(l.readerLog), false, "the reader did not run");
});

// --data, as the reader's port takes it (station/mb/src/station_main/admin_cli.mbt): the data directory whose
// mesh/cloud.json names the cloud, over STILLFAIL_DATA; the last one given counts.
test("admin-cli takes --data, the last one given, over STILLFAIL_DATA; --data with no value exits 2", { skip: skipUnix }, async (t) => {
  const seen: string[] = [];
  const server = (name: string) => {
    const s = createServer((req: IncomingMessage, res: ServerResponse) => {
      seen.push(`${name} ${req.url}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ email: `${name}@example.test` }));
    });
    return new Promise<string>((resolve) => s.listen(0, "127.0.0.1", () => {
      t.after(() => s.close());
      resolve(`http://127.0.0.1:${(s.address() as { port: number }).port}`);
    }));
  };
  const base = mkdtempSync(join(tmpdir(), "sf-admin-cli-data-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dataWith = async (name: string) => {
    const dir = join(base, `${name} data`);
    mkdirSync(join(dir, "mesh"), { recursive: true });
    writeFileSync(join(dir, "mesh", "cloud.json"), JSON.stringify({ origin: await server(name) }));
    return dir;
  };
  const [envData, first, last] = [await dataWith("env"), await dataWith("first"), await dataWith("last")];
  const env = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: base, STILLFAIL_NODE: process.execPath, STILLFAIL_DATA: envData, STILLFAIL_ADMIN_KEY: "sfa_k" };
  const cli = join(root, "bin", "admin-cli.ts");
  const byEnv = await run(process.execPath, [cli, "whoami"], env);
  assert.equal(byEnv.code, 0, byEnv.stderr);
  assert.match(byEnv.stdout, /env@example\.test/);
  const byFlag = await run(process.execPath, [cli, "--data", first, "whoami"], env);
  assert.equal(byFlag.code, 0, byFlag.stderr);
  assert.match(byFlag.stdout, /first@example\.test/);
  const lastWins = await run(process.execPath, [cli, "--data", first, "whoami", "--data", last], env);
  assert.equal(lastWins.code, 0, lastWins.stderr);
  assert.match(lastWins.stdout, /last@example\.test/);
  const noValue = await run(process.execPath, [cli, "whoami", "--data"], env);
  assert.deepEqual(noValue, { code: 2, stdout: "", stderr: "--data requires a value\n" });
  // Through the command: the person's --data over the data it was given.
  const viaCommand = await run(join(root, "bin", "stillfail"), ["admin", "--data", last, "whoami"], env);
  assert.equal(viaCommand.code, 0, viaCommand.stderr);
  assert.match(viaCommand.stdout, /last@example\.test/);
  assert.deepEqual(seen, ["env /v1/admin/me", "first /v1/admin/me", "last /v1/admin/me", "last /v1/admin/me"]);
});

test("admin-cli run through a link to it runs, as it does by its own path", { skip: skipUnix }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "sf-admin-cli-link-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const link = join(base, "admin-cli.ts");
  symlinkSync(join(root, "bin", "admin-cli.ts"), link);
  const env = { PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter), HOME: base };
  const linked = await run(process.execPath, [link, "--help"], env);
  const direct = await run(process.execPath, [join(root, "bin", "admin-cli.ts"), "--help"], env);
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, /^Usage: stillfail admin/);
  assert.deepEqual(linked, direct);
  // A clone whose bin/admin-cli.ts is a link, run by the command.
  const app = join(base, "app");
  mkdirSync(join(app, "bin"), { recursive: true });
  copyFileSync(join(root, "bin", "stillfail"), join(app, "bin", "stillfail"));
  chmodSync(join(app, "bin", "stillfail"), 0o755);
  symlinkSync(join(root, "bin", "admin-cli.ts"), join(app, "bin", "admin-cli.ts"));
  const viaCommand = await run(join(app, "bin", "stillfail"), ["admin", "--help"], { ...env, STILLFAIL_NODE: process.execPath, STILLFAIL_DATA: base });
  assert.deepEqual(viaCommand, direct);
});

test("bin/stillfail does not concatenate partial stdout when readlink -f fails", { skip: skipUnix }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "sf-readlink-fail-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = join(base, "app");
  const tools = toolsDir(base);
  mkdirSync(join(app, "bin"), { recursive: true });
  copyFileSync(join(root, "bin", "stillfail"), join(app, "bin", "stillfail"));
  chmodSync(join(app, "bin", "stillfail"), 0o755);
  symlinkSync(join(root, "bin", "admin-cli.ts"), join(app, "bin", "admin-cli.ts"));
  // Model macOS BSD `readlink -f` printing a partial path to stdout and exiting 1.
  rmSync(join(tools, "readlink"));
  writeFileSync(join(tools, "readlink"), "#!/bin/sh\nprintf '%s\\n' '/nonexistent/.stillfail/app'\nexit 1\n");
  chmodSync(join(tools, "readlink"), 0o755);
  const env = { PATH: [tools, dirname(process.execPath)].join(delimiter), HOME: base, STILLFAIL_NODE: process.execPath, STILLFAIL_DATA: base };
  const r = await run(join(app, "bin", "stillfail"), ["admin", "--help"], env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^Usage: stillfail admin/);
});

// Windows' command, read for the same order everywhere, and run under every PowerShell there (CI's ui-windows).
function adminBlock(): string {
  const ps1 = readFileSync(join(root, "bin", "stillfail.ps1"), "utf8");
  const start = ps1.indexOf("{ $a[0] -eq 'admin' } {");
  const end = ps1.indexOf("default { [Console]::Error.WriteLine($usage)", start);
  assert.ok(start > 0 && end > start, "bin/stillfail.ps1 has its admin branch");
  return ps1.slice(start, end);
}

test("bin/stillfail.ps1's admin branch runs Node's admin CLI alone, as bin/stillfail does", () => {
  const block = adminBlock();
  const at = (s: string) => {
    const i = block.indexOf(s);
    assert.ok(i >= 0, `the admin branch says ${s}`);
    return i;
  };
  const cmd = at("if (-not $env:STILLFAIL_CMD) { $env:STILLFAIL_CMD = ");
  const rest = at("$rest = @(if ($a.Count -gt 1)");
  const native = at("$start.UseShellExecute = $false");
  const nodeOrder = at("@($env:STILLFAIL_NODE, (Join-Path $here 'node\\node.exe'))");
  const byPath = at("Get-Command node");
  const built = at("Join-Path $here 'station\\admin-cli.js'");
  const src = at("Join-Path $here 'bin\\admin-cli.ts'");
  const byNode = at("RunNative $node (@($entry) + $rest)");
  const told = at("update ($($env:STILLFAIL_CMD) update) or reinstall still.fail");
  assert.ok(cmd < rest && rest < native && native < nodeOrder && nodeOrder < byPath && byPath < built && built < src && src < byNode && byNode < told);
  assert.equal(block.split("RunNative ").length, 2, "Node is called in one place, and nothing else is");
  assert.doesNotMatch(block, /stillfail-reader|STILLFAIL_ADMIN_ENGINE|STILLFAIL_MB_READER/);
});

test("bin/stillfail.ps1 guards every trailing argument slice so short invocations never pass $null", () => {
  const ps1 = readFileSync(join(root, "bin", "stillfail.ps1"), "utf8");
  assert.doesNotMatch(ps1, /\$a\[\d+\.\.\(\$a\.Count\)\]/, "no unguarded slice ending at $a.Count");
  for (const needle of [
    "if ($a.Count -gt 1) { $a[1..($a.Count - 1)]",
    "if ($a.Count -gt 2) { $a[2..($a.Count - 1)]",
  ]) {
    assert.ok(ps1.includes(needle), `expected guarded slice: ${needle}`);
  }
});

const onWindows = process.platform === "win32";

// A PowerShell literal: single-quoted, its quotes doubled.
const psLiteral = (s: string) => `'${s.replace(/'/g, "''")}'`;

test("bin/stillfail.ps1 admin under Windows PowerShell 5.1 and PowerShell 7", { skip: onWindows ? false : "PowerShell's paths (station\\admin-cli.js) are Windows'" }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "sf-admin-wrapper-ps-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const app = join(base, "app");
  mkdirSync(join(app, "bin"), { recursive: true });
  mkdirSync(join(app, "station"), { recursive: true });
  const script = join(app, "bin", "stillfail.ps1");
  copyFileSync(join(root, "bin", "stillfail.ps1"), script);
  const adminJs = join(app, "station", "admin-cli.js");
  writeFileSync(adminJs, reportJs("admin-cli.js"));
  const data = join(base, "data dir");
  mkdirSync(data);
  // (Windows' own variables kept, cmd.exe's among them; none of the station's)
  const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^STILLFAIL_|^FAKE_/i.test(e[0])));
  Object.assign(env, { STILLFAIL_DATA: data, STILLFAIL_NODE: process.execPath });

  const shells: { exe: string; version: string }[] = [];
  for (const exe of ["powershell.exe", "pwsh.exe"]) {
    const probe = await run(exe, ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"], env).catch(() => null);
    if (probe && probe.code === 0) shells.push({ exe, version: probe.stdout.trim() });
  }
  assert.ok(shells.some((s) => s.exe === "powershell.exe" && s.version.startsWith("5.1")), `Windows PowerShell 5.1 is on every Windows: ${JSON.stringify(shells)}`);
  // CI's Windows has both: neither is let off there.
  if (process.env.CI) assert.ok(shells.some((s) => s.exe === "pwsh.exe" && Number(s.version.split(".")[0]) >= 7), `PowerShell 7 is on CI's Windows: ${JSON.stringify(shells)}`);

  for (const { exe, version } of shells) {
    await t.test(`${exe} (${version})`, async () => {
      // As stillfail.cmd runs it.
      const byFile = (argv: string[], more: Record<string, string> = {}) =>
        run(exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "admin", ...argv], { ...env, ...more });
      // Each argument exactly as PowerShell holds it (no command line of powershell.exe's own in between).
      const byCall = (argv: string[], more: Record<string, string> = {}) => {
        const command = `& ${psLiteral(script)} admin ${argv.map(psLiteral).join(" ")}; exit $LASTEXITCODE`;
        return run(exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { ...env, ...more });
      };
      for (const argv of [[], ["whoami"], ["--help"], ["whoami", "--json", "a b"]]) {
        const r = await byFile(argv);
        assert.equal(r.code, 0, `${argv.join(" ")}: ${r.stderr}`);
        assert.deepEqual(parseReport(r.stdout), { who: "admin-cli.js", args: argv, cmd: "stillfail", data }, argv.join(" "));
      }
      const exact = ["pre", "", "post", 'a"b', 'say "hi there"', "C:\\dir with space\\", "back\\\\\"slash", "tab\there", "a\\\n", "--json"];
      for (const argv of [[], ["whoami"], exact]) {
        const r = await byCall(argv);
        assert.equal(r.code, 0, `${JSON.stringify(argv)}: ${r.stderr}`);
        assert.deepEqual(parseReport(r.stdout).args, argv);
      }
      // Started from one folder, moved to another: Node runs in the one PowerShell is at, where a relative --data (cfg)
      // is found.
      const started = join(base, "started");
      const moved = join(base, "moved");
      mkdirSync(started, { recursive: true });
      mkdirSync(moved, { recursive: true });
      const command = `Set-Location -LiteralPath ${psLiteral(moved)}; & ${psLiteral(script)} admin --data cfg whoami; exit $LASTEXITCODE`;
      const inMoved = await run(exe, ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")], { ...env, FAKE_CWD: "1" }, started);
      assert.equal(inMoved.code, 0, inMoved.stderr);
      const report = parseReport(inMoved.stdout) as { cwd?: string; args: string[] };
      assert.equal(realpathSync.native(report.cwd!).toLowerCase(), realpathSync.native(moved).toLowerCase());
      assert.deepEqual(report.args.slice(-3), ["--data", "cfg", "whoami"]);
      const kept = await byFile(["whoami"], { STILLFAIL_CMD: "monoid" });
      assert.equal(parseReport(kept.stdout).cmd, "monoid");
      const failed = await byFile(["whoami"], { FAKE_EXIT: "3" });
      assert.equal(failed.code, 3, failed.stderr);
      assert.equal(failed.stderr.trim(), "to stderr from admin-cli.js");
      rmSync(adminJs);
      try {
        const missing = await byFile(["whoami"]);
        assert.equal(missing.code, 1);
        assert.match(missing.stderr.trim(), /^stillfail admin: no Node with admin-cli in .*; update \(stillfail update\) or reinstall still\.fail$/);
      } finally {
        writeFileSync(adminJs, reportJs("admin-cli.js"));
      }
    });
  }
});
