// `stillfail-job` as jobs run it: the station's real `stillfail-cli` (pion/cli, STILLFAIL_CLI: `native.ts run cli`)
// installed as the station installs it (processes.ts `installJobCli`), run by name with no shell (Node's execFile, as
// a script in Node, Python or Go runs it) and, on Windows, from Git Bash through its trampoline, against a stand-in
// for the station's door (`/jobs/notify`, `/jobs/screen`). Windows' CI runs it on x64 and ARM64 (pipeline.yml).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, test } from "node:test";
import { platform, WINDOWS } from "../src/platform/index.ts";
import { installJobCli } from "../src/platform/processes.ts";

const cli = process.env.STILLFAIL_CLI ?? "";
const dir = mkdtempSync(join(tmpdir(), "job-cli-"));
const bin = join(dir, "bin");
/// What the stand-in heard, in order: `<path> <body>`.
const heard: string[] = [];
let server: Server;
let base = "";

before(async () => {
  assert.ok(cli !== "", "STILLFAIL_CLI names the station's stillfail-cli (node scripts/native.ts run cli -- …)");
  installJobCli(bin, cli, WINDOWS);
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      assert.equal(req.headers.authorization, "Bearer tok-1");
      heard.push(`${req.url} ${body}`);
      res.setHeader("content-type", "application/json");
      if (req.url === "/jobs/screen") res.end(body.startsWith("take ") ? '{"screen":"yours"}' : '{"screen":"given"}');
      else res.end('{"ok":true}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = server.address();
  assert.ok(at !== null && typeof at === "object");
  base = `http://127.0.0.1:${at.port}`;
});
after(() => {
  server?.close();
  rmSync(dir, { recursive: true, force: true });
});

/// The job's environment: its bin first on PATH, the door's endpoints and its token.
const jobEnv = (more: Record<string, string> = {}) => ({
  ...process.env,
  PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
  STILLFAIL_JOB_TOKEN: "tok-1",
  STILLFAIL_JOB_NOTIFY: `${base}/jobs/notify`,
  STILLFAIL_JOB_SCREEN: `${base}/jobs/screen`,
  ...more,
});

/// Runs `file` with `args`, no shell: its exit code, stdout and stderr.
const runAll = (file: string, args: string[], env: NodeJS.ProcessEnv = jobEnv()) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(file, args, { env, shell: false, encoding: "utf8" }, (error, stdout, stderr) => {
      resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr });
    });
  });

/// Runs `file` with `args`, no shell: its exit code and stderr.
const run = async (file: string, args: string[], env: NodeJS.ProcessEnv = jobEnv()) => {
  const { code, stderr } = await runAll(file, args, env);
  return { code, stderr };
};

test("notify by name with no shell: the words as given, cmd's and the shell's special characters too", async () => {
  heard.length = 0;
  const words = 'direct & 100% "ok" ^ <done> | $HOME `id` \\ \'q\'';
  assert.deepEqual(await run("stillfail-job", ["notify", words]), { code: 0, stderr: "" });
  assert.deepEqual(await run("stillfail-job", ["notify", "half", "way"]), { code: 0, stderr: "" });
  assert.deepEqual(heard, [`/jobs/notify ${words}`, "/jobs/notify half way"]);
});

test("screen and show by name: the screen taken, the command's code passed on, the screen given back", async () => {
  heard.length = 0;
  assert.equal((await run("stillfail-job", ["screen", process.execPath, "-e", "process.exit(3)"])).code, 3);
  assert.deepEqual(heard.map((h) => h.split(" ")[1]), ["take", "give"]);
  heard.length = 0;
  assert.equal((await run("stillfail-job", ["show", process.execPath, "-e", "process.exit(4)"])).code, 4);
  assert.deepEqual(heard.map((h) => h.split(" ")[1]), ["take", "give"]);
  // A station from before the screen: the command as it is.
  assert.equal((await run("stillfail-job", ["screen", process.execPath, "-e", "process.exit(5)"], jobEnv({ STILLFAIL_JOB_SCREEN: "" }))).code, 5);
  const usage = await run("stillfail-job", []);
  assert.equal(usage.code, 2);
  assert.equal(usage.stderr.trim(), "usage: stillfail-job notify <words> | stillfail-job screen <command>... | stillfail-job show <command>...");
});

test("Git Bash runs the trampoline: a /tmp path reaches the .exe as typed, not turned into a Windows one", { skip: !WINDOWS && "Git Bash is Windows'" }, async () => {
  heard.length = 0;
  const sh = platform.posixShell();
  assert.deepEqual(await run(sh, ["-c", "stillfail-job notify /tmp/out.log ready && MSYS2_ARG_CONV_EXCL= stillfail-job screen sh -c 'exit 6'; echo $? >&2"]), { code: 0, stderr: "6\n" });
  assert.equal(heard.length, 3, heard.join("\n"));
  assert.equal(heard[0], "/jobs/notify /tmp/out.log ready");
  const take = /^\/jobs\/screen take (\d+)$/.exec(heard[1] ?? "");
  assert.ok(take !== null, heard[1]);
  assert.equal(heard[2], `/jobs/screen give ${take[1]}`);
});

test("on Windows a name with no extension runs PATHEXT's program, never the POSIX script beside it (npm, pnpm)", { skip: !WINDOWS && "PATHEXT is Windows'" }, async () => {
  const shims = join(dir, "shims");
  mkdirSync(shims, { recursive: true });
  // (as npm's directory holds them: `npm` for Git Bash and `npm.cmd` for Windows)
  writeFileSync(join(shims, "demo-shim"), "#!/bin/sh\necho POSIX_SCRIPT \"$@\"\n");
  writeFileSync(join(shims, "demo-shim.cmd"), "@echo off\r\necho SHIM_OK %*\r\n");
  const env = jobEnv({ PATH: `${shims}${delimiter}${bin}${delimiter}${process.env.PATH ?? ""}` });
  const direct = await runAll("stillfail-job", ["screen", "demo-shim", "/tmp/arg1"], env);
  assert.equal(direct.code, 0, direct.stderr);
  assert.match(direct.stdout, /SHIM_OK "?\/tmp\/arg1"?/);
  const bash = await runAll(platform.posixShell(), ["-c", "stillfail-job screen demo-shim /tmp/arg1"], env);
  assert.equal(bash.code, 0, bash.stderr);
  assert.match(bash.stdout, /SHIM_OK "?\/tmp\/arg1"?/);
});

test("Git Bash's trampoline gives the caller's MSYS2_ARG_CONV_EXCL back to the command, unset or set", { skip: !WINDOWS && "Git Bash is Windows'" }, async () => {
  const script = 'stillfail-job screen "$NODE_BIN" -e "console.log(JSON.stringify(process.env.MSYS2_ARG_CONV_EXCL))"';
  const unset: NodeJS.ProcessEnv = { ...jobEnv({ NODE_BIN: process.execPath }) };
  delete unset.MSYS2_ARG_CONV_EXCL;
  const none = await runAll(platform.posixShell(), ["-c", script], unset);
  assert.equal(none.code, 0, none.stderr);
  assert.equal(none.stdout.trim(), "undefined");
  const set = await runAll(platform.posixShell(), ["-c", script], jobEnv({ NODE_BIN: process.execPath, MSYS2_ARG_CONV_EXCL: "FOO;BAR" }));
  assert.equal(set.code, 0, set.stderr);
  assert.equal(set.stdout.trim(), '"FOO;BAR"');
});
