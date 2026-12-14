import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { promisify } from "node:util";
import { bundledWindowsInstallScript, windowsInstallScript } from "../src/install-windows.ts";

const hasWinPowershell = spawnSync("powershell", ["-NoProfile", "-Command", "exit 0"]).status === 0;
/** PowerShell here, if any: Windows' own, or pwsh (STILLFAIL_PWSH names one elsewhere). */
const powershell =
  (process.env.STILLFAIL_PWSH && spawnSync(process.env.STILLFAIL_PWSH, ["-NoProfile", "-Command", "exit 0"]).status === 0
    ? process.env.STILLFAIL_PWSH
    : undefined) ??
  (hasWinPowershell ? "powershell" : undefined) ??
  (spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0 ? "pwsh" : undefined);
const hasCmd = Boolean(powershell) && spawnSync("cmd", ["/d", "/c", "exit 0"]).status === 0;
const execFileAsync = promisify(execFile);
const q = (s: string) => s.replaceAll("'", "''");

async function runPs(
  exe: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(exe, args, {
      encoding: "utf8" as const,
      maxBuffer: 10 * 1024 * 1024,
      ...options,
    });
    return { status: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return {
      status: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr || err.message || String(e),
    };
  }
}

describe("Windows installer", { concurrency: 4 }, () => {

test("the Windows installer has every placeholder filled, in both languages and channels", () => {
  for (const lang of ["zh", "en"] as const) {
    for (const channel of ["stable", "beta"] as const) {
      const script = windowsInstallScript("https://ember.test", channel, lang);
      assert.doesNotMatch(script, /__[A-Z]+_*/);
      assert.match(script, new RegExp(`\\$channel = if \\(\\$env:STILLFAIL_CHANNEL\\) \\{ \\$env:STILLFAIL_CHANNEL \\} else \\{ '${channel}' \\}`));
    }
  }
  // A message with values is PowerShell's -f over them, its quotes doubled.
  assert.match(windowsInstallScript("https://ember.test", "stable", "en"), /\('[^']*\{0\}[^']*' -f \$nodeVersion\)/);
});

test("the installer a Windows release carries is the cloud's, its cloud the one the station names", () => {
  for (const lang of ["zh", "en"] as const) {
    const script = bundledWindowsInstallScript(lang);
    assert.ok(script.startsWith(String.fromCharCode(0xfeff)), "with a BOM");
    assert.doesNotMatch(script, /__[A-Z]+_*/);
    assert.match(script, /^\$origin = \$env:STILLFAIL_ORIGIN\nif \(-not \$origin\) \{/m);
    assert.match(script, new RegExp(`\\$lang = if \\(\\$env:STILLFAIL_INSTALL_LANG\\) \\{ \\$env:STILLFAIL_INSTALL_LANG \\} else \\{ '${lang}' \\}`));
  }
  const script = windowsInstallScript("https://ember.test");
  // The release's hash, when the station gives it, checked before it is opened; its own installer handed it, once.
  assert.match(script, /if \(\$env:STILLFAIL_RELEASE_SHA256 -and \(Get-FileHash -Algorithm SHA256 \$zip\)\.Hash -ne \$env:STILLFAIL_RELEASE_SHA256\) \{ Fail/);
  assert.ok(script.indexOf("STILLFAIL_RELEASE_SHA256 -and (Get-FileHash") < script.indexOf("Expand-Archive -Path $zip"));
  assert.ok(script.includes("-match '[\\\\/]stillfail-handed-[0-9a-f]+[\\\\/]stillfail\\.zip$'"));
  assert.match(script, /if \(\$env:STILLFAIL_RELEASE_SHA256 -and -not \$env:STILLFAIL_INSTALLER_HANDED -and \(Test-Path -LiteralPath \$itsOwn\)\)/);
  // node.exe checked by its signed hash when there is one.
  assert.match(script, /if \(\$signedNode -and \(Get-FileHash -Algorithm SHA256 \(Join-Path \$part 'node\.exe'\)\)\.Hash -ne \$signedNode\) \{ Fail/);
});

test("the station's logon task runs elevated only when -Admin is asked for, and keeps it over updates", () => {
  const script = windowsInstallScript("https://ember.test");
  // Opt-in: the -Admin switch, STILLFAIL_ADMIN, or a windows.json that kept admin.
  assert.match(script, /param\(\[string\]\$Token = '', \[string\]\$Lock = '', \[string\]\$Rig = '', \[switch\]\$Admin\)/);
  assert.match(script, /\$adminRun = \$Admin -or \(\$apart\.admin -eq \$true\) -or \(\$env:STILLFAIL_ADMIN -eq '1'\)/);
  assert.match(script, /\$runLevel = if \(\$adminRun\) \{ 'Highest' \} else \{ 'Limited' \}/);
  // The one place the run level is set is the parameter, never a hard-coded Limited/Highest.
  assert.match(script, /-LogonType Interactive -RunLevel \$runLevel\b/);
  assert.doesNotMatch(script, /-RunLevel (Highest|Limited)\b/);
  // Kept in windows.json so the station's own updates stay elevated, and carried over the release handoff.
  assert.match(script, /if \(\$adminRun\) \{ \$kept\.admin = \$true \}/);
  assert.match(script, /if \(\$adminRun\) \{ \$env:STILLFAIL_ADMIN = '1' \}/);
});

test("the Windows installer keeps its state in its own scope", () => {
  // It runs as a script block (`& ([scriptblock]::Create(...))`): $script: and $global: there are its caller's, so a
  // function setting one leaves the installer's variable as it was.
  assert.deepEqual(windowsInstallScript("https://ember.test").match(/\$(script|global):\w+/gi) ?? [], []);
});

test("what the installer and the uninstaller stop is every program a Windows release runs from its directory, the Pion reader too", () => {
  // `$ours`: the processes of the release, by name, ended before its files are replaced or taken away; one left running
  // holds its .exe open, and the swap or the removal fails (stillfail-cli.exe too: `stillfail start` waits in it).
  const names = (script: string) => [...script.match(/\$ours = \{[^\n]*-and \$_\.Name -in ([^}]*) \}/)![1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  const installer = names(windowsInstallScript("https://ember.test"));
  assert.deepEqual(installer, [
    "node.exe",
    "stillfail-station.exe",
    "stillfail-station-w.exe",
    "stillfail-reader.exe",
    "stillfail-pion.exe",
    "stillfail-station-pion.exe",
    "stillfail-cli.exe",
  ]);
  // bin/stillfail.ps1's `uninstall` stops the same plus stillfail-rescue.exe (pion/app/native/station_uninstall.h
  // carries it word for word, pion/app/native/station_uninstall_test.c holds them the same).
  assert.deepEqual(names(readFileSync(new URL("../../bin/stillfail.ps1", import.meta.url), "utf8")), [
    ...installer,
    "stillfail-rescue.exe",
  ]);
});

test("the Windows installer checks for Git Bash and warns before and after install when missing (FB-54, FB-143)", () => {
  for (const lang of ["zh", "en"] as const) {
    const script = windowsInstallScript("https://ember.test", "stable", lang);
    assert.match(script, /^function Test-GitBash \{/m);
    assert.match(script, /CLAUDE_CODE_GIT_BASH_PATH/);
    assert.match(script, /Git\\bin\\sh\.exe/);
    assert.match(script, /git-scm\.com\/download\/win/);
    assert.match(script, /Get-Command winget/);
    assert.match(script, /winget install --id Git\.Git -e --source winget/);
    // Pre-install reminder runs before download, skipped on handoff and silent self-updates (STILLFAIL_RELEASE_SHA256).
    const preIdx = script.indexOf("if (-not $env:STILLFAIL_INSTALLER_HANDED -and -not $env:STILLFAIL_RELEASE_SHA256 -and -not (Test-GitBash))");
    const dlIdx = script.indexOf("Step 'download'");
    const postIdx = script.indexOf("if (-not (Test-GitBash))");
    assert.ok(preIdx > 0, "pre-install Git Bash check missing");
    assert.ok(dlIdx > preIdx, "pre-install Git Bash check must run before download");
    assert.ok(postIdx > dlIdx, "post-install Git Bash check must run after install");
    const noGitCount = script.match(/git-scm\.com\/download\/win/g)?.length ?? 0;
    assert.equal(noGitCount, 2, "expected both pre-install and post-install Git Bash reminders");
  }
});

test("the monoid Windows installer preserves still.fail task and command identity for ~/.stillfail", () => {
  const script = windowsInstallScript("https://app.monoid.build", "beta", "zh");
  assert.match(script, /\$leafData -eq '\.stillfail'.*\$product = 'stillfail'; \$productName = 'still\.fail'/);
  assert.match(script, /\$leafData -eq '\.monoid'.*\$product = 'monoid'; \$productName = 'monoid'/);
  // Both pre-lock and in-lock task derivation use $productName after home-based ownership resolution.
  assert.ok(script.indexOf("$leafData -eq '.stillfail'") < script.indexOf('else { $task = "$productName station" }'));
});

test("the stillfail command the installer writes runs the release under a home with other than ASCII in its path", { skip: (!hasWinPowershell || !hasCmd) && "no PowerShell and cmd" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-cmd-"));
  try {
    const home = join(dir, "张三");
    const release = join(home, ".stillfail", "app", "bin");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "stillfail.cmd"), "@echo the release's stillfail %*\r\n");
    // The installer's own functions, as it has them, with its Fail.
    const script = windowsInstallScript("https://ember.test");
    const fn = (name: string) => script.match(new RegExp(`^function ${name}\\(.*?^}$`, "ms"))![0];
    const file = join(dir, "write.ps1");
    writeFileSync(file, "﻿" + ["function Fail([string]$t) { throw $t }", fn("CmdPath"), fn("WriteCmd"),
      `WriteCmd (Join-Path $env:TEST_DIR 'stillfail.cmd') (Join-Path $env:USERPROFILE '.stillfail\\app\\bin\\stillfail.cmd')`].join("\n"));
    const env = { ...process.env, USERPROFILE: home, TEST_DIR: dir };
    const wrote = await runPs("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { env });
    assert.equal(wrote.status, 0, wrote.stdout + wrote.stderr);
    assert.equal(readFileSync(join(dir, "stillfail.cmd"), "utf8").trim(), '@"%USERPROFILE%\\.stillfail\\app\\bin\\stillfail.cmd" %*');
    const ran = await runPs("cmd", ["/d", "/c", join(dir, "stillfail.cmd"), "status"], { env });
    assert.equal(ran.stdout.trim(), "the release's stillfail status", ran.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("another product's command sets its own data directory only where none is set, named as its release is", () => {
  const fn = windowsInstallScript("https://app.monoid.build").match(/^function WriteCmd\(.*?^}$/ms)![0];
  // As bin/stillfail's ${STILLFAIL_DATA:-...}: one the caller set is kept.
  assert.match(fn, /'@if not defined STILLFAIL_DATA set "STILLFAIL_DATA=' \+ \$dir \+ '"'/);
  assert.doesNotMatch(fn, /'@set "STILLFAIL_DATA=/);
  // The data directory through the variable it is under too, so a home with other than ASCII in its path does not
  // send another product's command to the code page still.fail's never needs.
  assert.match(fn, /\$namedData = if \(\$product -ne 'stillfail'\) \{ CmdPath \$data \}/);
  assert.match(fn, /if \(\$named -and \$null -ne \$namedData\) \{ Set-Content -Path \$file -Encoding ASCII /);
});

test("another product's command the installer writes runs its release on its own data under a home no code page can say", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-cmd-"));
  try {
    // (an emoji: in no OEM code page, so the file is ASCII or refused whatever the system's)
    const home = join(dir, "张😀");
    const release = join(home, ".monoid", "app", "bin");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "stillfail.cmd"), '@if "%STILLFAIL_DATA%"=="%USERPROFILE%\\.monoid" (echo own data %*) else (echo data %STILLFAIL_DATA% %*)\r\n');
    const script = windowsInstallScript("https://app.monoid.build");
    const fn = (name: string) => script.match(new RegExp(`^function ${name}\\(.*?^}$`, "ms"))![0];
    const file = join(dir, "write.ps1");
    // (the paths as Windows has them, joined by hand so that PowerShell elsewhere joins them the same)
    writeFileSync(file, "﻿" + ["function Fail([string]$t) { throw $t }", "$product = 'monoid'", "$data = $env:USERPROFILE + '\\.monoid'", fn("CmdPath"), fn("WriteCmd"),
      `WriteCmd (Join-Path $env:TEST_DIR 'monoid.cmd') ($env:USERPROFILE + '\\.monoid\\app\\bin\\stillfail.cmd')`].join("\n"));
    const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: home, TEST_DIR: dir };
    delete env.STILLFAIL_DATA;
    const wrote = await runPs(powershell!, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], { env });
    assert.equal(wrote.status, 0, wrote.stdout + wrote.stderr);
    const written = readFileSync(join(dir, "monoid.cmd"));
    assert.ok(written.every((b) => b < 0x80), "ASCII");
    assert.deepEqual(written.toString("ascii").trim().split(/\r?\n/), ["@setlocal", '@if not defined STILLFAIL_DATA set "STILLFAIL_DATA=%USERPROFILE%\\.monoid"', '@"%USERPROFILE%\\.monoid\\app\\bin\\stillfail.cmd" %*']);
    // What uninstalling takes for its command (bin/stillfail.ps1).
    assert.ok(written.toString("ascii").includes("%USERPROFILE%\\.monoid\\app"));
    if (!hasCmd) return; // (run only where there is cmd)
    const ran = await runPs("cmd", ["/d", "/c", join(dir, "monoid.cmd"), "status"], { env });
    assert.equal(ran.stdout.trim(), "own data status", ran.stderr);
    const told = await runPs("cmd", ["/d", "/c", join(dir, "monoid.cmd"), "status"], { env: { ...env, STILLFAIL_DATA: "C:\\elsewhere" } });
    assert.equal(told.stdout.trim(), "data C:\\elsewhere status", told.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer is one PowerShell parses", { skip: !hasWinPowershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-ps1-"));
  try {
    const entries = (["zh", "en"] as const).map((lang) => {
      const file = join(dir, `install-${lang}.ps1`);
      // With a BOM, as PowerShell 5.1 reads a file of non-ASCII words.
      writeFileSync(file, "﻿" + windowsInstallScript("https://it's.ember.test", "stable", lang));
      return `@('${lang}','${q(file)}')`;
    });
    // Parse both in one PowerShell without Join-Path (avoids loading Microsoft.PowerShell.Management, ~22 s on ARM64).
    const parsed = await runPs("powershell", [
      "-NoProfile",
      "-Command",
      `@(${entries.join(",")}) | ForEach-Object { $e = $null; $l = $_[0]; [void][System.Management.Automation.Language.Parser]::ParseFile($_[1], [ref]$null, [ref]$e); $e | ForEach-Object { ('{0}:{1}: {2}' -f $l, $_.Extent.StartLineNumber, $_.Message) } }`,
    ]);
    assert.equal(parsed.status, 0, parsed.stderr);
    assert.equal(parsed.stdout.trim(), "", parsed.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer reports the new process's handover reason, falling back to the launcher", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "handoff-why-"));
  try {
    const script = windowsInstallScript("https://ember.test", "stable", "en");
    const fn = script.match(/^function HandoffWhy \{.*?^\}/ms)?.[0];
    assert.ok(fn);
    const failedDir = join(dir, "failed");
    const bothDir = join(dir, "both");
    mkdirSync(failedDir, { recursive: true });
    mkdirSync(bothDir, { recursive: true });
    writeFileSync(join(failedDir, "handoff-failed"), "the new station exited with 1\n");
    writeFileSync(join(bothDir, "handoff-failed"), "the new station exited with 1\n");
    writeFileSync(join(bothDir, "handoff-error"), "Cannot read config: encrypted or damaged\n");
    const file = join(dir, "why.ps1");
    writeFileSync(
      file,
      "\ufeff" +
        [
          fn,
          `$run = '${q(failedDir)}'; HandoffWhy`,
          `$run = '${q(bothDir)}'; HandoffWhy`,
        ].join("\n") +
        "\n",
    );
    const result = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file]);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
      "the new station exited with 1",
      "Cannot read config: encrypted or damaged",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Windows station updating itself installs only the release its signed words name, by that release's own installer", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-signed-"));
  const { createHash } = await import("node:crypto");
  const { execFile, execFileSync } = await import("node:child_process");
  const { createServer } = await import("node:http");
  const server = createServer((req, res) => {
    if (req.url === "/releases/stillfail-station-win32-x64.zip") return void res.end(readFileSync(join(dir, "release.zip")));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    // The release, carrying its installer: here one that says it ran, handed the download.
    const release = join(dir, "release", "stillfail", "bin");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "install.en.ps1"), "Set-Content -Path (Join-Path $env:STILLFAIL_DATA 'handed') -Value ('handed ' + $env:STILLFAIL_INSTALLER_HANDED + ' ' + (Test-Path -LiteralPath $env:STILLFAIL_ARCHIVE))\nexit 0\n");
    execFileSync("zip", ["-qr", join(dir, "release.zip"), "stillfail"], { cwd: join(dir, "release") });
    const sha = createHash("sha256").update(readFileSync(join(dir, "release.zip"))).digest("hex");
    const data = join(dir, "data");
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), "{}");
    const script = join(dir, "install.ps1");
    writeFileSync(script, bundledWindowsInstallScript("en"));
    const run = (sha256: string) =>
      new Promise<{ code: number; out: string }>((resolve) =>
        execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script], {
          env: { ...process.env, STILLFAIL_ORIGIN: `http://127.0.0.1:${(server.address() as { port: number }).port}`, STILLFAIL_DATA: data, STILLFAIL_RELEASE_SHA256: sha256, STILLFAIL_INSTALL_LANG: "en", PROCESSOR_ARCHITECTURE: "AMD64", USERPROFILE: dir },
          timeout: 120_000,
        }, (e, out, err) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: out + err })),
      );
    const bad = await run("0".repeat(64));
    assert.equal(bad.code, 1, bad.out);
    assert.match(bad.out, /doesn't match its signature/);
    assert.ok(!existsSync(join(data, "handed")) && !existsSync(join(data, "app")));
    const good = await run(sha);
    assert.equal(good.code, 0, good.out);
    assert.equal(readFileSync(join(data, "handed"), "utf8").trim(), "handed 1 True");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer downloads only through Download, which tries again on the way and not on a refusal", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = script.match(/^function Download\(.*?^}$/ms)?.[0];
  assert.ok(fn);
  // Every download is its: none left to Invoke-WebRequest once.
  assert.equal(script.replace(fn, "").match(/Invoke-WebRequest/g), null);
  assert.match(fn, /\$status -notin 502, 503, 504/);
  assert.match(fn, /@\(1, 2, 4, 4, 8, 8, 10, 10\)/);
  assert.match(fn, /If-Range/);
  assert.match(fn, /RunspaceFactory/);
});

test("a Windows download broken on the way or by a gateway is tried again; a refusal, or one broken every time, fails", { skip: !powershell && "no PowerShell" }, async (t) => {
  const { createServer } = await import("node:http");
  /// The server answering, in turn: a status, or "broken" (the connection closed with no answer); 200 once they run out,
  /// or with `broken` every time. (.NET may itself ask again once on a connection closed so: only how many times
  /// Download asked is counted where the connection breaks.)
  let said: (number | "broken")[] = [];
  let broken = false;
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? "");
    const now = broken ? "broken" : (said.shift() ?? 200);
    if (now === "broken") return void req.socket.destroy();
    res.writeHead(now, { "content-type": "text/plain" }).end(now === 200 ? "the file" : "no");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "download-again-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = script.match(/^function Download\(.*?^}$/ms)![0];
  const file = join(dir, "download.ps1");
  writeFileSync(file, "\ufeff" + `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${fn}\nDownload $env:TEST_URL (Join-Path $env:TEST_DIR 'got')\n(Download "$env:TEST_URL.sha256").Content\n`);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases/x.zip`;
  const run = async (answers: (number | "broken")[], always = false) => {
    said = answers;
    broken = always;
    asked.length = 0;
    rmSync(join(dir, "got"), { force: true });
    const { execFile } = await import("node:child_process");
    const done = await new Promise<{ code: number; out: string }>((resolve) =>
      execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
        env: { ...process.env, TEST_URL: url, TEST_DIR: dir, STILLFAIL_DOWNLOAD_PAUSES: "0 0 0" }, timeout: 60_000,
      }, (e, out, err) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: out + err })),
    );
    return { ...done, again: done.out.match(/trying again in 0s/g)?.length ?? 0 };
  };
  const gateways = await run([503, 502]);
  assert.equal(gateways.code, 0, gateways.out);
  assert.deepEqual(asked, ["/releases/x.zip", "/releases/x.zip", "/releases/x.zip", "/releases/x.zip.sha256"]);
  assert.equal(readFileSync(join(dir, "got"), "utf8"), "the file");
  assert.equal(gateways.again, 2, gateways.out);
  assert.match(gateways.out, /the file/, "an answer returned when there is no file");
  const once = await run(["broken"]);
  assert.equal(once.code, 0, once.out);
  assert.equal(readFileSync(join(dir, "got"), "utf8"), "the file");
  const refused = await run([404]);
  assert.notEqual(refused.code, 0, refused.out);
  assert.equal(asked.length, 1);
  assert.equal(refused.again, 0);
  const gone = await run([502, 503, 504, 502]);
  assert.notEqual(gone.code, 0, gone.out);
  assert.equal(asked.length, 4);
  assert.equal(gone.again, 3, gone.out);
  assert.ok(!existsSync(join(dir, "got")), "nothing left of it");
  const cut = await run([], true);
  assert.notEqual(cut.code, 0, cut.out);
  assert.equal(cut.again, 3, cut.out);
  assert.ok(asked.length >= 4, asked.join());
  assert.ok(!existsSync(join(dir, "got")), "nothing left of it");
});

test("Windows Download resumes mid-body 200/206 disconnects in parallel and single-stream modes and never splices without ETag", { skip: !powershell && "no PowerShell" }, async (t) => {
  const { createServer } = await import("node:http");
  const { createHash } = await import("node:crypto");
  const { execFile } = await import("node:child_process");
  const payloadV1 = Buffer.alloc(64 * 1024, 0x41);
  for (let i = 0; i < payloadV1.length; i++) payloadV1[i] = (i * 13 + (i >> 7)) & 255;
  const payloadV2 = Buffer.alloc(64 * 1024, 0x42);
  let active = payloadV1;
  let etag: string | null = '"win-v1"';
  let dropAt = new Set<number>();
  let ignoreRange = false;
  let alwaysDrop200 = false;
  let flipAt = 0;
  let reqs = 0;
  const seenRanges: string[] = [];
  const server = createServer((req, res) => {
    reqs++;
    if (flipAt > 0 && reqs === flipAt) {
      active = payloadV2;
      etag = etag ? '"win-v2"' : null;
    }
    const range = req.headers.range;
    const ifRange = req.headers["if-range"];
    if (range) seenRanges.push(`${range}|${ifRange ?? ""}`);
    const base: Record<string, string> = { "content-type": "application/octet-stream", "accept-ranges": "bytes" };
    if (etag) base.etag = etag;
    if (!ignoreRange && range && (!ifRange || (etag !== null && ifRange === etag))) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (m) {
        const s = Number(m[1]);
        const e = m[2] ? Math.min(Number(m[2]), active.length - 1) : active.length - 1;
        const slice = active.subarray(s, e + 1);
        res.writeHead(206, { ...base, "content-range": `bytes ${s}-${e}/${active.length}`, "content-length": String(slice.length) });
        if (dropAt.has(s) && slice.length > 4096) {
          dropAt.delete(s);
          res.write(slice.subarray(0, 4096), () => res.socket?.destroy());
          return;
        }
        res.end(slice);
        return;
      }
    }
    res.writeHead(200, { ...base, "content-length": String(active.length) });
    if (alwaysDrop200 || dropAt.has(-1)) {
      dropAt.delete(-1);
      res.write(active.subarray(0, 8192), () => res.socket?.destroy());
      return;
    }
    res.end(active);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), "win-dl-range-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = script.match(/^function Download\(.*?^}$/ms)![0];
  const psFile = join(dir, "run.ps1");
  writeFileSync(psFile, "\ufeff" + `$ErrorActionPreference = 'Stop'\n$ProgressPreference = 'SilentlyContinue'\n${fn}\nDownload $env:TEST_URL $env:TEST_OUT\n`);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/releases/x.zip`;
  const runPs = (out: string, env: Record<string, string>) =>
    new Promise<{ code: number; out: string }>((resolve) =>
      execFile(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile], {
        env: { ...process.env, TEST_URL: url, TEST_OUT: out, STILLFAIL_DOWNLOAD_PAUSES: "0 0 0", ...env }, timeout: 60_000,
      }, (e, stdout, stderr) => resolve({ code: e ? ((e as { code?: number }).code ?? 1) : 0, out: stdout + stderr })),
    );
  const sha = (buf: Buffer) => createHash("sha256").update(buf).digest("hex");

  // 1. Parallel 4-chunk with mid-body 206 disconnects at chunk 1 (16384) and chunk 2 (32768).
  active = payloadV1; etag = '"win-v1"'; dropAt = new Set([16384, 32768]); flipAt = 0; reqs = 0; seenRanges.length = 0;
  const out1 = join(dir, "out1.bin");
  const r1 = await runPs(out1, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
  assert.equal(r1.code, 0, r1.out);
  assert.equal(sha(readFileSync(out1)), sha(payloadV1));
  assert.ok(seenRanges.some((x) => x.startsWith('bytes=20480-32767|"win-v1"')), seenRanges.join(", "));

  // 2. Single-stream mid-body 200 disconnect (JOBS=1) resumes from byte 8192 with If-Range.
  active = payloadV1; etag = '"win-v1"'; dropAt = new Set([-1]); flipAt = 0; reqs = 0; seenRanges.length = 0;
  const out2 = join(dir, "out2.bin");
  const r2 = await runPs(out2, { STILLFAIL_DOWNLOAD_JOBS: "1" });
  assert.equal(r2.code, 0, r2.out);
  assert.equal(sha(readFileSync(out2)), sha(payloadV1));
  assert.ok(seenRanges.some((x) => x.startsWith('bytes=8192-|"win-v1"')), `expected JOBS=1 resume at 8192: ${seenRanges.join(", ")}`);

  // 3. No ETag never splices byte 0 of v1 with bytes 1..N of v2.
  active = payloadV1; etag = null; dropAt = new Set(); flipAt = 2; reqs = 0; seenRanges.length = 0;
  const out3 = join(dir, "out3.bin");
  const r3 = await runPs(out3, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "16384" });
  assert.equal(r3.code, 0, r3.out);
  assert.equal(sha(readFileSync(out3)), sha(payloadV2));

  // 4. Version switch from short v1 (8192) to longer v2 (65536) with disconnect at 8192 resumes v2 instead of returning truncated file.
  active = Buffer.alloc(8192, 0x41); etag = '"win-short"'; dropAt = new Set([-1]); ignoreRange = false; alwaysDrop200 = false; flipAt = 2; reqs = 0; seenRanges.length = 0;
  const out4 = join(dir, "out4.bin");
  const r4 = await runPs(out4, { STILLFAIL_DOWNLOAD_JOBS: "4", STILLFAIL_DOWNLOAD_MIN_PARALLEL: "999999" });
  assert.equal(r4.code, 0, r4.out);
  assert.equal(sha(readFileSync(out4)), sha(payloadV2));
  assert.ok(seenRanges.some((x) => x.startsWith('bytes=8192-|"win-v2"')), `expected v2 resume at 8192: ${seenRanges.join(", ")}`);

  // 5. Server ignoring Range and repeating the same 8192-byte 200 prefix exhausts retry budget instead of looping forever.
  active = payloadV1; etag = '"win-v1"'; dropAt = new Set(); ignoreRange = true; alwaysDrop200 = true; flipAt = 0; reqs = 0; seenRanges.length = 0;
  const out5 = join(dir, "out5.bin");
  const r5 = await runPs(out5, { STILLFAIL_DOWNLOAD_JOBS: "1", STILLFAIL_DOWNLOAD_PAUSES: "0 0" });
  assert.notEqual(r5.code, 0, "repeating same prefix must stop");
  assert.ok(reqs <= 6, `expected bounded attempts, got ${reqs}`);
});

test("a Windows release with no NODE_VERSION (the MoonBit station) gets no Node: no download, no node.exe, the old ones' cache taken away", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const from = script.indexOf("$nodeDir = $null\nif (Test-Path -LiteralPath (Join-Path $new 'NODE_VERSION')) {\n");
  assert.ok(from > 0);
  const to = script.indexOf("\n}\n", from);
  const block = script.slice(from, to + 3);
  // Every Node the installer asks for, and every node.exe it puts in the release, only inside that block.
  for (const what of ["releases/node/", "node\\node.exe", "Get-Command node.exe"]) {
    const outside = script.replace(block, "");
    assert.ok(block.includes(what), what);
    assert.ok(!outside.includes(what), `${what} outside the block for a release that names its Node`);
  }
  // Its cache beside the data: the others' where it runs on one, all of it where it runs on none.
  assert.match(script, /if \(\$nodeDir\) \{\n  Get-ChildItem \(Join-Path \$data 'node'\) -Directory[^\n]*\n\} else \{\n  Remove-Item -LiteralPath \(Join-Path \$data 'node'\) -Recurse -Force -ErrorAction SilentlyContinue\n\}/);
  // What runs of a release is ended by its programs' names, the MoonBit station's among them.
  assert.match(script, /\$_\.Name -in 'node\.exe', 'stillfail-station\.exe', 'stillfail-station-w\.exe', 'stillfail-reader\.exe'/);
});

test("the Windows installer's Node step, run on a release with no NODE_VERSION, downloads nothing and puts no Node in it", { skip: !powershell && "no PowerShell" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "install-no-node-"));
  try {
    const script = windowsInstallScript("https://ember.test", "stable", "en");
    const from = script.indexOf("$nodeDir = $null\n");
    const block = script.slice(from, script.indexOf("\n}\n", from) + 3);
    const file = join(dir, "node-step.ps1");
    const asked = join(dir, "asked");
    writeFileSync(file, "﻿" + [
      "$ErrorActionPreference = 'Stop'",
      "function Fail([string]$t) { throw $t }",
      "function Say([string]$t) { }",
      "function Download { Add-Content -LiteralPath $env:TEST_ASKED -Value ($args -join ' ') }",
      "$new = Join-Path $env:TEST_DIR 'new'; $data = Join-Path $env:TEST_DIR 'data'; $tmp = Join-Path $env:TEST_DIR 'tmp'; $origin = 'https://ember.test'",
      "New-Item -ItemType Directory -Force $new, $data, $tmp | Out-Null",
      block,
      "if ($nodeDir) { 'node ' + $nodeDir } else { 'no node' }",
    ].join("\n"));
    const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {
      env: { ...process.env, TEST_DIR: dir, TEST_ASKED: asked },
    });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    assert.equal(ran.stdout.trim(), "no node");
    assert.ok(!existsSync(asked), "nothing downloaded");
    assert.ok(!existsSync(join(dir, "new", "node")), "no node.exe in the release");
    assert.ok(!existsSync(join(dir, "data", "node")), "no Node kept for it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an installed console-subsystem stillfail-rescue (a window at every logon) is replaced once by the release's GUI one", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  assert.match(script, /if \(\$rSrc -and \(RescueTakesOver \$rescueBin \$rSrc \(Join-Path \$rescueDir 'VERSION'\) \$releaseBuild\)\)/);
  assert.match(script, /if \(\(PeSubsystem \$installed\) -eq 3 -and \(PeSubsystem \$src\) -eq 2\) \{ return \$true \}/);
  // Only the processes running that exact file stop, never every stillfail-rescue by its name.
  assert.match(script, /Where-Object \{ \$_\.ExecutablePath -and \[IO\.Path\]::GetFullPath\(\$_\.ExecutablePath\) -eq \[IO\.Path\]::GetFullPath\(\$rescueBin\) \}/);
});

test("PeSubsystem reads a PE file's subsystem, and 0 from what is not one", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = /^function PeSubsystem[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(fn);
  const dir = mkdtempSync(join(tmpdir(), "pe-"));
  try {
    const pe = (subsystem: number) => {
      const b = Buffer.alloc(0x200);
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(subsystem, 0x80 + 92);
      return b;
    };
    writeFileSync(join(dir, "gui.exe"), pe(2));
    writeFileSync(join(dir, "cui.exe"), pe(3));
    writeFileSync(join(dir, "short.exe"), Buffer.from("MZ"));
    const notPe = pe(2);
    notPe.write("XX", 0x80, "latin1");
    writeFileSync(join(dir, "notpe.exe"), notPe);
    const run = await runPs(powershell!, ["-NoProfile", "-Command", `${fn}\n'gui','cui','short','notpe','missing' | ForEach-Object { PeSubsystem (Join-Path '${q(dir)}' "$_.exe") }`]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split(/\r?\n/), ["2", "3", "0", "0", "0"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer takes the machine's own architecture, x64's or ARM64's release and Node, and an update keeps the one installed", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  // The registry's, which x64 emulation on ARM64 does not hide as it does PROCESSOR_ARCHITECTURE
  assert.match(script, /Get-ItemProperty -LiteralPath 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' -Name PROCESSOR_ARCHITECTURE/);
  assert.match(script, /\$platform = if \(\$arch -eq 'ARM64'\) \{ 'win32-arm64' \} else \{ 'win32-x64' \}/);
  assert.match(script, /\$release = "stillfail-station-\$platform\.zip"/);
  assert.match(script, /\$nodeFile = "node-v\$nodeVersion-win-\$nodeArch\.zip"/);
  assert.match(script, /"node\\node-v\$nodeVersion-win-\$nodeArch\\node\.exe"/);
  assert.doesNotMatch(script, /win-x64/);
  // The architecture is known before anything uses it
  assert.ok(script.indexOf("$platform = if") < script.indexOf("$release = "));
});

test("the Windows installer's architecture: the machine's, STILLFAIL_ARCH's, or on an update the installed launcher's", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const from = script.indexOf("$app = Join-Path $data 'app'");
  const to = script.indexOf("\n", script.indexOf("$wantMachine = "));
  assert.ok(from > 0 && to > from);
  const block = script.slice(from, to);
  const dir = mkdtempSync(join(tmpdir(), "arch-"));
  try {
    const launcher = (machine: number) => {
      const b = Buffer.alloc(0x200);
      b.write("MZ", 0, "latin1");
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(machine, 0x84);
      return b;
    };
    const station = (name: string, machine: number | null) => {
      const data = join(dir, name);
      mkdirSync(join(data, "app", "mesh", "target", "release"), { recursive: true });
      if (machine !== null) writeFileSync(join(data, "app", "mesh", "target", "release", "stillfail-station.exe"), launcher(machine));
      return data;
    };
    // Every case in one PowerShell, each in a script block of its own (a PowerShell's start is seconds on some machines)
    type Case = [data: string, env: Record<string, string>, want: string | RegExp];
    const cases: Case[] = [];
    const fresh = station("fresh", null);
    cases.push([fresh, { STILLFAIL_ARCH: "ARM64" }, "win32-arm64 arm64 AA64"]);
    cases.push([fresh, { STILLFAIL_ARCH: "AMD64" }, "win32-x64 x64 8664"]);
    cases.push([fresh, { STILLFAIL_ARCH: "x86" }, /^fail /]);
    // A station's own update keeps what it runs: an x64 one on ARM64 stays x64; ARM64's stays ARM64
    cases.push([station("x64", 0x8664), { STILLFAIL_ARCH: "ARM64", STILLFAIL_RELEASE_SHA256: "0".repeat(64) }, "win32-x64 x64 8664"]);
    cases.push([station("arm64", 0xaa64), { STILLFAIL_ARCH: "AMD64", STILLFAIL_RELEASE_SHA256: "0".repeat(64) }, "win32-arm64 arm64 AA64"]);
    // Run by hand (no signed hash), the machine's own, whatever is installed
    cases.push([station("byhand", 0x8664), { STILLFAIL_ARCH: "ARM64" }, "win32-arm64 arm64 AA64"]);
    const each = cases.map(([data, env]) => {
      const set = ["STILLFAIL_ARCH", "STILLFAIL_RELEASE_SHA256"].map((k) => `$env:${k} = '${env[k] ?? ""}'`).join("\n");
      return `& {\n${set}\n$data = '${q(data)}'\ntry {\n${block}\nWrite-Output "$platform $nodeArch $('{0:X}' -f $wantMachine)"\n} catch { Write-Output "fail $($_.Exception.Message)" }\n}`;
    });
    const done = await runPs(powershell!, ["-NoProfile", "-Command", `function Fail([string]$m) { throw $m }\n${each.join("\n")}`]);
    assert.equal(done.status, 0, done.stderr);
    const lines = done.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, cases.length, done.stdout);
    cases.forEach(([, env, want], i) => {
      if (typeof want === "string") assert.equal(lines[i], want, JSON.stringify(env));
      else assert.match(lines[i]!, want, JSON.stringify(env));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows installer keeps no program of the other machine: Node, the up-to-date check and rescue go by PeMachine", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  assert.match(script, /\$wantMachine = if \(\$arch -eq 'ARM64'\) \{ 0xAA64 \} else \{ 0x8664 \}/);
  // A kept node.exe of the other machine (an x64 station's on ARM64, same version) is fetched again, not copied beside ARM64's mesh.node
  assert.match(script, /if \(-not \(Test-Path \(Join-Path \$nodeDir 'node\.exe'\)\) -or \(PeMachine \(Join-Path \$nodeDir 'node\.exe'\)\) -ne \$wantMachine\) \{/);
  assert.match(script, /if \(Test-Path \$nodeDir\) \{ Remove-Item -Recurse -Force \$nodeDir \}\n\s*Move-Item \$part \$nodeDir/);
  // The machine's own node.exe on PATH only when it is this machine's build
  assert.match(script, /process\.arch === '\$nodeArch'/);
  assert.match(script, /if \(\$ownExe -and \(Test-Path -LiteralPath \$ownExe\) -and \(PeMachine \$ownExe\) -eq \$wantMachine -and/);
  assert.match(script, /if \(\(PeMachine \(Join-Path \$part 'node\.exe'\)\) -ne \$wantMachine -or/);
  // "Up to date" only when the installed launcher is this machine's too
  assert.match(script, /-eq \(Get-Content \(Join-Path \$new 'VERSION'\) -Raw\)\.Trim\(\)\) -and \(PeMachine \(Join-Path \$app 'mesh\\target\\release\\stillfail-station\.exe'\)\) -eq \$wantMachine\) \{/);
  // PeMachine is defined before its first use
  assert.ok(script.indexOf("function PeMachine") < script.indexOf("PeMachine (Join-Path"));
});

test("PeMachine reads a PE file's machine, and 0 from what is not one", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = /^function PeMachine[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(fn);
  const dir = mkdtempSync(join(tmpdir(), "pe-machine-"));
  try {
    const pe = (machine: number) => {
      const b = Buffer.alloc(0x200);
      b.write("MZ", 0, "latin1");
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(machine, 0x84);
      return b;
    };
    writeFileSync(join(dir, "arm64.exe"), pe(0xaa64));
    writeFileSync(join(dir, "x64.exe"), pe(0x8664));
    writeFileSync(join(dir, "short.exe"), Buffer.from("MZ"));
    const run = await runPs(powershell!, ["-NoProfile", "-Command", `${fn}\n'arm64','x64','short','missing' | ForEach-Object { PeMachine (Join-Path '${q(dir)}' "$_.exe") }`]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split(/\r?\n/), [String(0xaa64), String(0x8664), "0", "0"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows on ARM64 installs x64's release where its own is not out on the channel yet, never for a station updating itself", { skip: !powershell && "no PowerShell" }, async () => {
  const { createServer } = await import("node:http");
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const download = /^function Download\(.*?^}$/ms.exec(script)?.[0];
  const from = script.indexOf("$zip = Join-Path $tmp 'stillfail.zip'");
  const to = script.indexOf("# A station updating itself says what the release must hash to");
  assert.ok(download && from > 0 && to > from);
  const block = script.slice(from, to);
  // stable has x64's alone; beta has both
  const served: Record<string, string> = {
    "/releases/stillfail-station-win32-x64.zip": "x64 stable",
    "/releases/beta/stillfail-station-win32-x64.zip": "x64 beta",
    "/releases/beta/stillfail-station-win32-arm64.zip": "arm64 beta",
  };
  const server = createServer((req, res) => {
    const body = served[req.url ?? ""];
    if (body === undefined) return void res.writeHead(404).end();
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const dir = mkdtempSync(join(tmpdir(), "arm64-fallback-"));
  try {
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cases: [channel: string, sha: string, want: string, label: string][] = [
      ["stable", "", "win32-x64 x64 8664 x64 stable", "stable has no ARM64 release yet: x64's"],
      ["beta", "", "win32-arm64 arm64 AA64 arm64 beta", "beta has it: ARM64's"],
      ["stable", "0".repeat(64), "refused win32-arm64", "a station updating itself never takes another build"],
    ];
    // Every case in one PowerShell, each in its own script block and temp directory (a PowerShell start is ~22 s on ARM64).
    const each = cases.map(([channel, sha], i) => {
      const caseDir = join(dir, String(i));
      mkdirSync(caseDir, { recursive: true });
      const release = `${channel === "beta" ? "beta/" : ""}stillfail-station-win32-arm64.zip`;
      return [
        "& {",
        `$env:STILLFAIL_RELEASE_SHA256 = '${sha}'`,
        `$tmp = '${q(caseDir)}'; $platform = 'win32-arm64'; $arch = 'ARM64'; $nodeArch = 'arm64'; $wantMachine = 0xAA64`,
        `$release = '${release}'`,
        "try {",
        block,
        "Write-Output \"$platform $nodeArch $('{0:X}' -f $wantMachine) $((Get-Content -Raw $zip).Trim())\"",
        "} catch { Write-Output \"refused $platform\" }",
        "}",
      ].join("\n");
    });
    const psFile = join(dir, "fallback.ps1");
    writeFileSync(
      psFile,
      "\ufeff" +
        [
          "$ErrorActionPreference = 'Stop'",
          "function Say([string]$m) {}",
          download,
          `$origin = '${origin}'`,
          ...each,
        ].join("\n") +
        "\n",
    );
    const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psFile], {
      env: { ...process.env, STILLFAIL_DOWNLOAD_PAUSES: "", STILLFAIL_RELEASE_SHA256: "", STILLFAIL_ARCHIVE: "" },
      timeout: 120_000,
    });
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    const lines = ran.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, cases.length, ran.stdout);
    cases.forEach(([, , want, label], i) => {
      assert.equal(lines[i], want, label);
    });
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RescueTakesOver: a console rescue or one of the other machine is replaced, but never by an older build", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fns = ["PeMachine", "PeSubsystem", "RescueTakesOver"].map((n) => new RegExp(`^function ${n}[\\s\\S]*?^\\}$`, "m").exec(script)?.[0]);
  assert.ok(fns.every(Boolean));
  const dir = mkdtempSync(join(tmpdir(), "rescue-takes-"));
  try {
    const pe = (machine: number, subsystem: number) => {
      const b = Buffer.alloc(0x200);
      b.write("MZ", 0, "latin1");
      b.writeInt32LE(0x80, 0x3c);
      b.write("PE\0\0", 0x80, "latin1");
      b.writeUInt16LE(machine, 0x84);
      b.writeUInt16LE(subsystem, 0x80 + 92);
      return b;
    };
    writeFileSync(join(dir, "x64-gui.exe"), pe(0x8664, 2));
    writeFileSync(join(dir, "x64-cui.exe"), pe(0x8664, 3));
    writeFileSync(join(dir, "arm64-gui.exe"), pe(0xaa64, 2));
    writeFileSync(join(dir, "build"), "12750\n");
    writeFileSync(join(dir, "newer"), "0.1.99999\n");
    writeFileSync(join(dir, "older"), "0.1.12000\n");
    writeFileSync(join(dir, "same"), "0.1.12750\n");
    const f = (n: string) => join(dir, n);
    const cases: [installed: string, src: string, version: string, want: boolean][] = [
      [f("x64-cui.exe"), f("x64-gui.exe"), f("newer"), true], // a console one goes, whatever its version
      [f("x64-gui.exe"), f("x64-gui.exe"), f("older"), false], // the same machine's: the slow channel's own
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("older"), true], // the other machine's, older: ARM64's takes over
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("same"), true], // as new
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("newer"), false], // newer, from the slow channel: kept
      [f("x64-gui.exe"), f("arm64-gui.exe"), f("missing"), true], // no version known: replaced
    ];
    const lines = cases.map(([i, s2, v]) => `RescueTakesOver '${q(i)}' '${q(s2)}' '${q(v)}' '${q(f("build"))}'`).join("\n");
    const run = await runPs(powershell!, ["-NoProfile", "-Command", `${fns.join("\n")}\n${lines}`]);
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(run.stdout.trim().split(/\r?\n/), cases.map(([, , , w]) => (w ? "True" : "False")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Windows non-handoff restart holds install.lock\\pid, backs up the Scheduled Task before Swap, requires fresh startedAt, and defines RollbackRestart", () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  assert.match(script, /\$lockDir = Join-Path \$run 'install\.lock'/);
  assert.match(script, /\[IO\.File\]::Open\(\$lockPidPath, \[IO\.FileMode\]::OpenOrCreate, \[IO\.FileAccess\]::ReadWrite, \[IO\.FileShare\]::Read\)/);
  assert.match(script, /Remove-Item -LiteralPath \$lockDir -Recurse -Force/);
  assert.match(script, /Export-ScheduledTask -TaskName \$task -ErrorAction Stop/);
  assert.match(script, /^function RollbackRestart\(\[string\]\$why\)/m);
  assert.match(script, /Register-ScheduledTask -TaskName \$task -Xml \$prevTaskXml -Force/);
  assert.match(script, /Unregister-ScheduledTask -TaskName \$task -Confirm:\$false/);
  assert.match(script, /rolled back to the previous version/);
  assert.match(script, /\$null = \$startedProc\.Handle/);
  assert.match(script, /if \(-not \$healthy\) \{\s*RollbackRestart 'station failed to become ready after restart'/);
  // Lock acquisition must happen BEFORE reading station.json / ScheduledTask snapshot!
  const lockIdx = script.indexOf("$lockDir = Join-Path $run 'install.lock'");
  const saidReadIdx = script.indexOf("$said = Get-Content (Join-Path $run 'station.json')");
  assert.ok(lockIdx > 0 && saidReadIdx > lockIdx, "install.lock must be acquired before reading station/task snapshot");
  // Export-ScheduledTask backup must run BEFORE the first Swap (including handoff).
  const exportIdx = script.indexOf("Export-ScheduledTask -TaskName $task");
  const handoffSwapIdx = script.indexOf("Step 'handoff'");
  assert.ok(exportIdx > 0 && handoffSwapIdx > exportIdx, "Scheduled Task XML must be backed up before first Swap");
  // WriteCmd must throw (not call Fail/exit 1) so the enclosing try/catch triggers RollbackRestart on post-swap failure.
  const writeCmdFn = /^function WriteCmd\([\s\S]*?^\}$/m.exec(script)?.[0] ?? "";
  assert.match(writeCmdFn, /throw\s*\(/, "WriteCmd throws on unencodable OEM path so RollbackRestart catches it");
  assert.doesNotMatch(writeCmdFn, /\bFail\b/, "WriteCmd must not bypass catch via Fail/exit 1");
  // Swap failure after stopping the previous station must enter RollbackRestart instead of leaving the station stopped.
  assert.match(script, /try \{ Swap \} catch \{[\s\S]*?RollbackRestart/, "Swap failure after stopping station triggers RollbackRestart");
  // CleanupOld must be called ONLY after the non-handoff start block (never right after Swap!).
  const startIdx = script.indexOf("Register-ScheduledTask -TaskName $task -Action $action");
  const cleanupCallIdx = script.indexOf("\nCleanupOld\n");
  assert.ok(startIdx > 0 && cleanupCallIdx > startIdx, "CleanupOld must run after station startup succeeds");
});

test("Windows RollbackRestart restores the previous app directory, Scheduled Task XML, and falls back or unregisters newly created tasks", { skip: !powershell && "no PowerShell" }, async () => {
  const script = windowsInstallScript("https://ember.test", "stable", "en");
  const fn = /^function RollbackRestart\(\[string\]\$why\)[\s\S]*?^\}$/m.exec(script)?.[0];
  assert.ok(fn);
  const root = mkdtempSync(join(tmpdir(), "win-rollback-"));
  try {
    const modes = ["restore-task", "unregister-new-task-and-fallback", "swap-failed-after-stop"] as const;
    const prepared = modes.map((mode) => {
      const dir = join(root, mode);
      const appDir = join(dir, "app");
      const oldDir = join(dir, "app.old-1");
      mkdirSync(join(appDir, "mesh", "target", "release"), { recursive: true });
      mkdirSync(join(oldDir, "mesh", "target", "release"), { recursive: true });
      writeFileSync(join(appDir, "VERSION"), mode === "swap-failed-after-stop" ? "good-old\n" : "broken-new\n");
      writeFileSync(join(oldDir, "VERSION"), "good-old\n");
      writeFileSync(join(oldDir, "mesh", "target", "release", "stillfail-station-w.exe"), "stub-exe");
      const logFile = join(dir, "ops.log");
      const errFile = join(dir, "err.log");
      const file = join(dir, "rb.ps1");
      writeFileSync(
        file,
        "\ufeff" +
          [
            "$ErrorActionPreference = 'Stop'",
            `$app = '${q(appDir)}'`,
            mode === "swap-failed-after-stop" ? "$swap = @{ aside = $null; done = $false }" : `$swap = @{ aside = '${q(oldDir)}'; done = $true }`,
            "$stoppedPrev = $true",
            mode === "unregister-new-task-and-fallback" ? "$haveTask = $false" : "$haveTask = $true",
            mode === "unregister-new-task-and-fallback" ? "$hadPrevTask = $false" : "$hadPrevTask = $true",
            mode === "swap-failed-after-stop" ? "$registeredNewTask = $false" : "$registeredNewTask = $true",
            "$task = 'still.fail station'",
            mode === "unregister-new-task-and-fallback" ? "$prevTaskXml = $null" : "$prevTaskXml = '<Task>previous-xml</Task>'",
            "$arguments = 'run'",
            "$ours = { @() }",
            `function Stop-ScheduledTask { param($TaskName, $ErrorAction) Add-Content -LiteralPath '${q(logFile)}' -Value ('stop:{0}' -f $TaskName) }`,
            `function Unregister-ScheduledTask { param($TaskName, [switch]$Confirm, $ErrorAction) Add-Content -LiteralPath '${q(logFile)}' -Value ('unregister:{0}' -f $TaskName) }`,
            `function Register-ScheduledTask { param($TaskName, $Xml, [switch]$Force) Add-Content -LiteralPath '${q(logFile)}' -Value ('register:{0}:{1}' -f $TaskName, $Xml) }`,
            `function Start-ScheduledTask { param($TaskName) Add-Content -LiteralPath '${q(logFile)}' -Value ('start:{0}' -f $TaskName) }`,
            `function Start-Process { param($FilePath, $ArgumentList, $WindowStyle, [switch]$PassThru) Add-Content -LiteralPath '${q(logFile)}' -Value ('spawn:{0}' -f $FilePath) }`,
            `function Fail([string]$t) { Set-Content -LiteralPath '${q(errFile)}' -Value $t -Encoding UTF8; throw '__ROLLBACK_FAIL__' }`,
            fn,
            "$__failed = $false",
            "try { RollbackRestart 'task start failed' } catch { if ($_.Exception.Message -eq '__ROLLBACK_FAIL__') { $__failed = $true } else { throw } }",
            `if (-not $__failed) { throw '${mode}: RollbackRestart returned without calling Fail' }`,
          ].join("\n") +
          "\n",
      );
      return { mode, appDir, oldDir, logFile, errFile, file };
    });
    // Run every mode in one PowerShell, each in its own script scope via `& file` (a PowerShell start is ~22 s on ARM64).
    const runner = join(root, "run.ps1");
    writeFileSync(
      runner,
      "\ufeff" + ["$ErrorActionPreference = 'Stop'", ...prepared.map(({ file }) => `& '${q(file)}'`)].join("\n") + "\n",
    );
    const ran = await runPs(powershell!, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runner]);
    assert.equal(ran.status, 0, ran.stdout + ran.stderr);
    for (const { mode, appDir, oldDir, logFile, errFile } of prepared) {
      assert.equal(existsSync(errFile), true, `${mode}: Fail was called`);
      assert.match(readFileSync(errFile, "utf8"), /rolled back to the previous version/, mode);
      assert.equal(readFileSync(join(appDir, "VERSION"), "utf8"), "good-old\n", `${mode}: previous app directory restored`);
      if (mode !== "swap-failed-after-stop") {
        assert.equal(existsSync(oldDir), false, `${mode}: old backup moved back into place`);
      }
      const ops = readFileSync(logFile, "utf8");
      assert.match(ops, /stop:still\.fail station/, mode);
      if (mode === "restore-task" || mode === "swap-failed-after-stop") {
        assert.match(ops, /register:still\.fail station:<Task>previous-xml<\/Task>/);
        assert.match(ops, /start:still\.fail station/);
        assert.doesNotMatch(ops, /unregister:/);
      } else {
        assert.match(ops, /unregister:still\.fail station/);
        assert.match(ops, /spawn:.*stillfail-station-w\.exe/);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
});
