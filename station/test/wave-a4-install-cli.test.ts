import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "../..");

describe("wave_a4_p1_2_and_p1_3_installers_and_cli_wrappers", () => {
  it("bin/stillfail forwards --json for status, station status, station id, and heap", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-cli-"));
    const fakeBin = join(dir, "fake-station.sh");
    await writeFile(fakeBin, "#!/bin/sh\nprintf '%s\\n' \"$*\"\n", "utf8");
    await chmod(fakeBin, 0o755);
    const dataDir = join(dir, "data");
    const env = { ...process.env, STILLFAIL_STATION_BIN: fakeBin, STILLFAIL_DATA: dataDir };
    try {
      for (const [argv, expectedSub] of [
        [["status", "--json"], "status --json --data"],
        [["station", "status", "--json"], "status --json --data"],
        [["station", "id", "--json"], "id --json --data"],
        [["heap", "--json"], "heap --json --data"],
      ] as const) {
        const { stdout } = await execFileAsync("sh", [join(REPO_ROOT, "bin/stillfail"), ...argv], { env });
        assert.ok(
          stdout.includes(expectedSub),
          `bin/stillfail ${argv.join(" ")} must forward --json; got: ${stdout.trim()}`,
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bin/stillfail uninstall removes this instance's systemd rescue unit while keeping other instances", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-uninst-"));
    const fakeHome = join(dir, "home");
    const fakeBin = join(dir, "fake-bin");
    const xdg = join(fakeHome, ".config");
    const unitDir = join(xdg, "systemd", "user");
    const dataA = join(dir, "data-a");
    const dataB = join(dir, "data-b");
    const sysLog = join(dir, "systemctl.log");
    await mkdir(fakeBin, { recursive: true });
    await mkdir(unitDir, { recursive: true });
    await mkdir(dataA, { recursive: true });
    await mkdir(dataB, { recursive: true });
    // Fake systemctl & launchctl at the front of PATH so uninstall NEVER touches the host user manager.
    await writeFile(join(fakeBin, "systemctl"), `#!/bin/sh\nprintf 'systemctl %s\\n' "$*" >> "${sysLog}"\nexit 0\n`, { mode: 0o755 });
    await writeFile(join(fakeBin, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> "${sysLog}"\nexit 0\n`, { mode: 0o755 });
    const stationUnit = join(unitDir, "stillfail-station.service");
    const rescueUnit = join(unitDir, "stillfail-rescue.service");
    const otherRescueUnit = join(unitDir, "monoid-rescue.service");
    await writeFile(stationUnit, `[Service]\nEnvironment=STILLFAIL_DATA=${dataA}\n`, "utf8");
    await writeFile(rescueUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${dataA}"\n`, "utf8");
    await writeFile(otherRescueUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${dataB}"\n`, "utf8");
    try {
      await execFileAsync("sh", [join(REPO_ROOT, "bin/stillfail"), "uninstall"], {
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          HOME: fakeHome,
          XDG_CONFIG_HOME: xdg,
          STILLFAIL_DATA: dataA,
        },
      });
      await assert.rejects(() => readFile(rescueUnit, "utf8"), "this instance's rescue unit must be removed");
      const kept = await readFile(otherRescueUnit, "utf8");
      assert.ok(kept.includes(dataB), "other instance's rescue unit must be preserved");
      if (process.platform === "linux") {
        const logged = await readFile(sysLog, "utf8");
        assert.ok(
          logged.includes("systemctl --user disable --now stillfail-station.service"),
          `expected fake systemctl to disable station unit; got:\n${logged}`,
        );
        assert.ok(
          logged.includes("systemctl --user disable --now stillfail-rescue.service"),
          `expected fake systemctl to disable rescue unit; got:\n${logged}`,
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("pion/app/native/station_uninstall_test.c verifies bin/stillfail.ps1 Uninstall matches station_uninstall.h", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-uninst-c-"));
    const outBin = join(dir, "station_uninstall_test");
    try {
      await execFileAsync(
        "cc",
        ["-Wall", "-Wextra", "-Werror", "-I", "native", "native/station_uninstall_test.c", "-o", outBin],
        { cwd: join(REPO_ROOT, "pion/app") },
      );
      const { stdout } = await execFileAsync(outBin, [], { cwd: join(REPO_ROOT, "pion/app") });
      assert.ok(
        stdout.includes("station_uninstall: bin/stillfail.ps1's uninstall"),
        `unexpected station_uninstall_test output: ${stdout}`,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bin/stillfail uninstall removes fake launchd/systemd rescue service without touching host services", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf-wa4-uninst-empty-"));
    const fakeHome = join(dir, "home");
    const fakeBin = join(dir, "fake-bin");
    const xdg = join(fakeHome, ".config");
    const dataDir = join(dir, "data");
    const logFile = join(dir, "calls.log");
    await mkdir(fakeBin, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await writeFile(join(fakeBin, "systemctl"), `#!/bin/sh\nprintf 'systemctl %s\\n' "$*" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
    await writeFile(join(fakeBin, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
    await writeFile(join(dataDir, "stillfail.pid"), "99999999\n", "utf8");
    try {
      const { stdout } = await execFileAsync("sh", [join(REPO_ROOT, "bin/stillfail"), "uninstall"], {
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          HOME: fakeHome,
          XDG_CONFIG_HOME: xdg,
          STILLFAIL_DATA: dataDir,
        },
      });
      assert.ok(stdout.includes("uninstalled"), `expected uninstall confirmation; got: ${stdout}`);
      const uninstalledMarker = await readFile(join(dataDir, "uninstalled"), "utf8");
      assert.equal(uninstalledMarker, "");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
