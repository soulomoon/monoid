// Black-box CLI & release-signing parity tests for `station/test/signed.test.ts`
// against the compiled `stillfail-station-pion` binary (`STILLFAIL_MB_STATION_BIN`).
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { storedZip } from "../../../../scripts/delta.ts";
import { keyId, sha256, verifyFeed, verifySigned } from "../../../../shared/release-signed.ts";
import { platform } from "../../../../station/src/updates/versions.ts";
import { KEY, OTHER, SHA_A, SHA_B, feedOf, nextRelease, programBytes, signed, trusted, withDeltas, words } from "../../../../station/test/release-fakes.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const bin = process.env.STILLFAIL_MB_STATION_BIN ?? "";
const skip = bin === "" ? "STILLFAIL_MB_STATION_BIN not set" : false;

function temp(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "stillfail-pion-signed-")));
}

function runStation(args: string[], env: Record<string, string | undefined> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: { PATH: process.env.PATH, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => (stdout += s));
    child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("blackbox CLI: signed release-sign.ts interop, CI unsigned refusal, update retry, delta apply, and bin/stillfail passthrough", { skip, timeout: 60000 }, async (t) => {
  const plat = platform() ?? "linux-x64";

  // 1. scripts/release-sign.ts no-Node release interop -> verified by stillfail-station-pion update (signed.test.ts:77).
  {
    const dir = temp();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "r", "stillfail", "station"), { recursive: true });
    writeFileSync(join(dir, "r", "stillfail", "station", "stillfail-reader"), "the station");
    execFileSync("tar", ["-czf", join(dir, "linux.tar.gz"), "-C", join(dir, "r"), "stillfail"]);
    execFileSync("zip", ["-qr", join(dir, "win.zip"), "stillfail"], { cwd: join(dir, "r") });
    const noNodePlatArgs = [
      `linux-x64=${join(dir, "linux.tar.gz")}`,
      `win32-x64=${join(dir, "win.zip")}`,
      ...(plat !== "linux-x64" && plat !== "win32-x64" ? [`${plat}=${join(dir, "linux.tar.gz")}`] : []),
    ];
    const done = spawnSync(
      process.execPath,
      [
        join(root, "scripts", "release-sign.ts"),
        "station",
        join(dir, "station.json"),
        "--build",
        "1310",
        "--commit",
        "c".repeat(40),
        ...noNodePlatArgs,
      ],
      { env: { PATH: process.env.PATH, RELEASE_SIGNING_KEY: KEY.pem }, encoding: "utf8" },
    );
    assert.equal(done.status, 0, done.stderr);
    const feed = JSON.parse(readFileSync(join(dir, "station.json"), "utf8"));
    const verified = verifyFeed(feed, trusted);
    assert.equal(verified.node, "");
    const archive = readFileSync(join(dir, "linux.tar.gz"));
    const winArchive = readFileSync(join(dir, "win.zip"));
    assert.deepEqual(verified.builds["linux-x64"], {
      sha256: sha256(archive),
      size: archive.length,
      nodeSha256: "0".repeat(64),
      rawSha256: sha256(gunzipSync(archive)),
      rawSize: gunzipSync(archive).length,
    });
    assert.deepEqual(verified.builds["win32-x64"], {
      sha256: sha256(winArchive),
      size: winArchive.length,
      nodeSha256: "0".repeat(64),
      rawSha256: sha256(storedZip(winArchive)),
      rawSize: storedZip(winArchive).length,
    });
    for (const b of Object.values(verified.builds)) {
      assert.match(b.nodeSha256, /^[0-9a-f]{64}$/, "old-station 64-hex nodeSha256");
    }
    const server = createServer((req, res) => {
      if (req.url === "/releases/station.json") return void res.end(JSON.stringify(feed));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const data = join(dir, "data");
    const app = join(dir, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(app, "BUILD"), "1300\n");
    writeFileSync(join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`), "");
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));
    const r = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`STILLFAIL_RELEASE_SHA256=${verified.builds[plat]!.sha256}`));
    assert.match(r.stdout, new RegExp(`STILLFAIL_NODE_SHA256=${"0".repeat(64)}`));
  }

  // 2. scripts/release-sign.ts with Node + CI unsigned refusal + .sig verification (signed.test.ts:118).
  {
    const dir = temp();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const nodeVer = "24.21.0";
    mkdirSync(join(dir, "r", "stillfail"), { recursive: true });
    writeFileSync(join(dir, "r", "stillfail", "VERSION"), "the release ".repeat(100));
    execFileSync("tar", ["-czf", join(dir, "mac.tar.gz"), "-C", join(dir, "r"), "stillfail"]);
    execFileSync("zip", ["-qr", join(dir, "win.zip"), "stillfail"], { cwd: join(dir, "r") });
    mkdirSync(join(dir, "n", "bin"), { recursive: true });
    writeFileSync(join(dir, "n", "bin", "node"), "a node binary");
    execFileSync("tar", ["-czf", join(dir, "node.tar.gz"), "-C", join(dir, "n"), "bin/node"]);
    mkdirSync(join(dir, "w", `node-v${nodeVer}-win-x64`), { recursive: true });
    writeFileSync(join(dir, "w", `node-v${nodeVer}-win-x64`, "node.exe"), "a node.exe");
    execFileSync("zip", ["-qr", join(dir, "node.zip"), `node-v${nodeVer}-win-x64`], { cwd: join(dir, "w") });
    const platArgs = [
      `darwin-arm64=${join(dir, "mac.tar.gz")},${join(dir, "node.tar.gz")}`,
      `win32-x64=${join(dir, "win.zip")},${join(dir, "node.zip")}`,
      ...(plat !== "darwin-arm64" && plat !== "win32-x64" ? [`${plat}=${join(dir, "mac.tar.gz")},${join(dir, "node.tar.gz")}`] : []),
    ];
    const sign = (env: Record<string, string>, ...more: string[]) =>
      spawnSync(
        process.execPath,
        [
          join(root, "scripts", "release-sign.ts"),
          "station",
          join(dir, "station.json"),
          "--build",
          "1310",
          "--commit",
          "c".repeat(40),
          "--node",
          nodeVer,
          ...platArgs,
          ...more,
        ],
        { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" },
      );
    const done = sign({ RELEASE_SIGNING_KEY: KEY.pem });
    assert.equal(done.status, 0, done.stderr);
    const feed = JSON.parse(readFileSync(join(dir, "station.json"), "utf8"));
    assert.deepEqual([feed.version, feed.build, feed.key], ["0.1.1310", 1310, keyId(KEY.raw)]);
    const verified = verifyFeed(feed, trusted);
    const [mac, win] = [readFileSync(join(dir, "mac.tar.gz")), readFileSync(join(dir, "win.zip"))];
    const [macRaw, winRaw] = [gunzipSync(mac), storedZip(win)];
    assert.ok(!winRaw.equals(win));
    assert.equal(verified.node, nodeVer);
    assert.deepEqual(verified.builds["darwin-arm64"], {
      sha256: sha256(mac),
      size: mac.length,
      nodeSha256: sha256(Buffer.from("a node binary")),
      rawSha256: sha256(macRaw),
      rawSize: macRaw.length,
    });
    assert.deepEqual(verified.builds["win32-x64"], {
      sha256: sha256(win),
      size: win.length,
      nodeSha256: sha256(Buffer.from("a node.exe")),
      rawSha256: sha256(winRaw),
      rawSize: winRaw.length,
    });

    // Verify stillfail-station-pion update accepts this with-Node feed and outputs STILLFAIL_NODE_SHA256.
    {
      const server = createServer((req, res) => {
        if (req.url === "/releases/station.json") return void res.end(JSON.stringify(feed));
        res.writeHead(404).end();
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      t.after(() => server.close());
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const data = join(dir, "data-node");
      const app = join(dir, "app-node");
      mkdirSync(join(app, "bin"), { recursive: true });
      mkdirSync(join(data, "mesh"), { recursive: true });
      writeFileSync(join(app, "BUILD"), "1300\n");
      writeFileSync(join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`), "");
      writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));
      const r = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, new RegExp(`STILLFAIL_RELEASE_SHA256=${verified.builds[plat]!.sha256}`));
      assert.match(r.stdout, new RegExp(`STILLFAIL_NODE_SHA256=${verified.builds[plat]!.nodeSha256}`));
    }

    assert.equal(sign({ CI: "true" }, "--unsigned-ok").status, 1);
    assert.equal(sign({}).status, 1);
    const unsigned = sign({}, "--unsigned-ok");
    assert.equal(unsigned.status, 0, unsigned.stderr);
    assert.match(unsigned.stderr, /not signed/);
    assert.equal(JSON.parse(readFileSync(join(dir, "station.json"), "utf8")).release, undefined);
    const otherCi = sign({ CI: "true", RELEASE_SIGNING_KEY: KEY.pem });
    assert.equal(otherCi.status, 1);
    assert.match(otherCi.stderr, /not one of the keys stations take/);

    writeFileSync(join(dir, "x.exe"), "an installer");
    const fileSig = spawnSync(
      process.execPath,
      [join(root, "scripts", "release-sign.ts"), "file", join(dir, "x.exe"), "--kind", "stillfail-desktop-win", "--build", "1310"],
      { env: { PATH: process.env.PATH, RELEASE_SIGNING_KEY: KEY.pem }, encoding: "utf8" },
    );
    assert.equal(fileSig.status, 0, fileSig.stderr);
    const d = verifySigned(JSON.parse(readFileSync(join(dir, "x.exe.sig"), "utf8")), trusted);
    assert.deepEqual(d, { kind: "stillfail-desktop-win", version: "0.1.1310", build: 1310, file: "x.exe", sha256: sha256(readFileSync(join(dir, "x.exe"))), size: 12 });
  }

  // 3. `stillfail-station-pion update` channel switch, Comma path, plan lines, bad sig, downgrade, and arg conflict (signed.test.ts:175).
  {
    const asked: string[] = [];
    let feed: object = feedOf(1310);
    const server = createServer((req, res) => {
      asked.push(req.url ?? "");
      if (req.url === "/stations/releases/station-beta.json") return void res.end(JSON.stringify(feed));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const data = temp();
    t.after(() => rmSync(data, { recursive: true, force: true }));
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(app, "BUILD"), "1300\n");
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin, provider: "comma" }));

    const rNoInst = await runStation(["update", "--beta", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(rNoInst.status, 1, rNoInst.stderr);
    assert.match(rNoInst.stderr, /不含安装脚本/);
    assert.equal(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).updateChannel, "beta");

    const scriptPath = join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`);
    writeFileSync(scriptPath, "");
    const rOk = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(rOk.status, 0, rOk.stderr);
    assert.deepEqual(rOk.stdout.trim().split("\n"), [
      `script=${scriptPath}`,
      `STILLFAIL_ORIGIN=${origin}/stations`,
      "STILLFAIL_CHANNEL=beta",
      `STILLFAIL_RELEASE_SHA256=${SHA_A}`,
      `STILLFAIL_NODE_SHA256=${SHA_B}`,
      "STILLFAIL_INSTALL_LANG=zh",
    ]);

    feed = feedOf(1310, {}, OTHER);
    const rBadSig = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(rBadSig.status, 1);
    assert.match(rBadSig.stderr, /签名校验失败/);

    feed = feedOf(1290);
    const rOld = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(rOld.status, 1);
    assert.match(rOld.stderr, /0\.1\.1290 早于当前的 0\.1\.1300/);

    const rConflict = await runStation(["update", "--app", app, "--beta", "--stable", "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(rConflict.status, 2);
    assert.ok(asked.every((a) => a === "/stations/releases/station-beta.json"), asked.join());
  }

  // 4. Standalone `stillfail-station-pion update` waits out retry pause after broken first connection (signed.test.ts:228).
  {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url ?? "");
      if (asked.length === 1) return void req.socket.destroy();
      if (req.url === "/releases/station.json") return void res.end(JSON.stringify(feedOf(1310)));
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const data = temp();
    t.after(() => rmSync(data, { recursive: true, force: true }));
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(app, "BUILD"), "1300\n");
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));

    const child = spawn(bin, ["update", "--app", app, "--data", data], {
      env: { PATH: process.env.PATH, STILLFAIL_CONFIG: join(data, "config.json") },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.stdout.resume();
    const code = await new Promise<number | null>((r) => child.on("close", r));
    assert.notEqual(code, 13, stderr);
    assert.deepEqual(asked, ["/releases/station.json", "/releases/station.json"], stderr);
    assert.equal(code, 1, stderr);
  }

  // 5. `stillfail-station-pion update` delta download, bad-hash fallback, and `--apply-delta` (signed.test.ts:260).
  if (process.platform !== "win32") {
    const data = temp();
    t.after(() => rmSync(data, { recursive: true, force: true }));
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(app, "station"), { recursive: true });
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(app, "BUILD"), "1300\n");
    writeFileSync(join(app, "bin", "install.zh.sh"), "");
    writeFileSync(join(app, "station", "main.js"), programBytes(200_000));
    const release = nextRelease(join(data, "release"), app);
    let feed: object = withDeltas(feedOf(1310, release.build), [release.entry(1300)]);
    const server = createServer((req, res) => {
      if (req.url === "/releases/station.json") return void res.end(JSON.stringify(feed));
      if (req.url === "/releases/station/next.delta") return void res.end(release.delta);
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));

    const rDelta = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(rDelta.status, 0, rDelta.stderr);
    const told = Object.fromEntries(rDelta.stdout.trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
    assert.equal(told.STILLFAIL_RELEASE_SHA256, release.build.rawSha256);
    assert.match(told.STILLFAIL_ARCHIVE!, /[\\/]stillfail-handed\.[0-9a-f]+[\\/]stillfail\.tar\.gz$/);
    assert.ok(readFileSync(told.STILLFAIL_ARCHIVE!).equals(release.raw), "delta-applied raw archive matches");
    rmSync(dirname(told.STILLFAIL_ARCHIVE!), { recursive: true, force: true });

    feed = withDeltas(feedOf(1310, release.build), [{ ...release.entry(1300), sha256: SHA_A }]);
    const rFallback = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: KEY.raw });
    assert.equal(rFallback.status, 0, rFallback.stderr);
    assert.match(rFallback.stdout, new RegExp(`STILLFAIL_RELEASE_SHA256=${release.build.sha256}`));
    assert.doesNotMatch(rFallback.stdout, /STILLFAIL_ARCHIVE/);

    const out = join(data, "made.tar");
    writeFileSync(join(data, "d"), release.delta);
    const rApply = await runStation(["update", "--apply-delta", "--app", app, "--delta", join(data, "d"), "--out", out]);
    assert.equal(rApply.status, 0, rApply.stderr);
    assert.ok(readFileSync(out).equals(release.raw));

    writeFileSync(join(app, "station", "main.js"), "changed since");
    const rChanged = await runStation(["update", "--apply-delta", "--app", app, "--delta", join(data, "d"), "--out", out]);
    assert.equal(rChanged.status, 1);
    assert.match(rChanged.stderr, /old/i);

    const rMissing = await runStation(["update", "--apply-delta", "--app", app]);
    assert.equal(rMissing.status, 2);
  }

  // 6. `bin/stillfail update --beta` with real STILLFAIL_CLI passes through the 6 env vars (signed.test.ts:314).
  if (process.platform !== "win32") {
    const cli = process.env.STILLFAIL_CLI ?? "";
    assert.ok(cli !== "", "STILLFAIL_CLI must be set in blackbox-e2e");
    const told = ["STILLFAIL_ORIGIN", "STILLFAIL_CHANNEL", "STILLFAIL_RELEASE_SHA256", "STILLFAIL_NODE_SHA256", "STILLFAIL_INSTALL_LANG", "STILLFAIL_ARCHIVE"];
    const dir = temp();
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const app = join(dir, "app");
    const data = join(dir, "data");
    const launcher = join(app, "mesh", "target", "release", "stillfail-station");
    mkdirSync(dirname(launcher), { recursive: true });
    mkdirSync(join(app, "bin"), { recursive: true });
    writeFileSync(join(app, "bin", "stillfail"), readFileSync(join(root, "bin", "stillfail")));
    const plan = [`script=${join(dir, "install.sh")}`, ...told.map((k, i) => `${k}=${k === "STILLFAIL_ARCHIVE" ? join(dir, "made by a delta.tar") : `v${i}=x`}`), "STILLFAIL_OTHER=no", "PATH=/nowhere"];
    writeFileSync(launcher, `#!/bin/sh\necho "$*" > '${join(dir, "asked")}'\ncat <<'PLAN'\n${plan.join("\n")}\nPLAN\n`, { mode: 0o755 });
    writeFileSync(join(dir, "install.sh"), `env > '${join(dir, "env")}'\n`);
    execFileSync("sh", [join(app, "bin", "stillfail"), "update", "--beta"], {
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, STILLFAIL_CLI: cli, STILLFAIL_DATA: data },
    });
    assert.equal(readFileSync(join(dir, "asked"), "utf8"), `update --beta --app ${app} --data ${data}\n`);
    const got = readFileSync(join(dir, "env"), "utf8").split("\n").filter((l) => l.startsWith("STILLFAIL_")).sort();
    assert.deepEqual(got, [
      `STILLFAIL_ARCHIVE=${join(dir, "made by a delta.tar")}`,
      "STILLFAIL_CHANNEL=v1=x",
      `STILLFAIL_CLI=${cli}`,
      `STILLFAIL_DATA=${data}`,
      "STILLFAIL_INSTALL_LANG=v4=x",
      "STILLFAIL_NODE_SHA256=v3=x",
      "STILLFAIL_ORIGIN=v0=x",
      "STILLFAIL_RELEASE_SHA256=v2=x",
    ]);
  }
});

test("blackbox CLI: `update` takes only a feed signed by a key it takes, for the version it says, its builds well formed; an older one only back to the stable channel; hybrid Ed25519 + ML-DSA-87 keys", { skip, timeout: 60000 }, async (t) => {
  const plat = platform() ?? "linux-x64";
  // One feed server; each `update` below reads what `feed` is then, from the channel's own path.
  let feed: object = feedOf(1310);
  const asked: string[] = [];
  const server = createServer((req, res) => {
    asked.push(req.url ?? "");
    if (req.url === "/releases/station.json" || req.url === "/releases/station-beta.json") return void res.end(JSON.stringify(feed));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = temp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "data");
  const app = join(dir, "app");
  mkdirSync(join(app, "bin"), { recursive: true });
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(app, "BUILD"), "1300\n");
  writeFileSync(join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`), "");
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));
  const update = (served: object, keys: string = KEY.raw, ...more: string[]) => {
    feed = served;
    return runStation(["update", ...more, "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: keys });
  };
  const refused = async (served: object, why: RegExp, keys?: string) => {
    const r = await update(served, keys);
    assert.equal(r.status, 1, `${JSON.stringify(served).slice(0, 200)}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /此版本签名校验失败，不予更新/, r.stderr);
    assert.match(r.stderr, why, r.stderr);
    assert.equal(r.stdout, "", "nothing to run");
  };
  const plan = (stdout: string) => Object.fromEntries(stdout.trim().split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
  const taken = async (served: object, keys?: string, ...more: string[]) => {
    const r = await update(served, keys, ...more);
    assert.equal(r.status, 0, r.stderr);
    return plan(r.stdout);
  };

  // 1. A feed verifies only as signed, by a key the station takes, for the version it says (signed.test.ts:24).
  assert.equal((await taken(feedOf(1310))).STILLFAIL_RELEASE_SHA256, SHA_A);
  await refused({ version: "0.1.1310", build: 1310 }, /not signed/);
  await refused(feedOf(1310, {}, OTHER), /does not take/);
  await refused({ ...feedOf(1310, {}, OTHER), key: keyId(KEY.raw) }, /does not verify/);
  {
    const f = feedOf(1310);
    const w = JSON.parse(Buffer.from(f.release, "base64").toString("utf8"));
    w.build = 1311;
    w.version = "0.1.1311";
    await refused({ ...f, version: "0.1.1311", release: Buffer.from(JSON.stringify(w)).toString("base64") }, /does not verify/);
  }
  await refused({ ...feedOf(1310), version: "0.1.1320" }, /not the signed one/);
  await refused({ version: "0.1.1310", ...signed({ ...words(1310), version: "0.1.1" }) }, /not the signed one/);
  // 0.<m>.<n>: any m, n its build.
  assert.equal((await taken({ version: "0.34.1310", ...signed({ ...words(1310), version: "0.34.1310" }) })).STILLFAIL_RELEASE_SHA256, SHA_A);
  await refused({ version: "0.34.1311", ...signed({ ...words(1310), version: "0.34.1311" }) }, /not the signed one/);
  await refused({ version: "1.34.1310", ...signed({ ...words(1310), version: "1.34.1310" }) }, /not the signed one/);
  await refused({ version: "0.1.1310", ...signed({ kind: "stillfail-desktop-win", version: "0.1.1310", build: 1310 }) }, /not a station release/);
  await refused(feedOf(1310, { sha256: "nope" }), /not well formed/);
  {
    // No build for this machine.
    const r = await update({ version: "0.1.1310", ...signed({ ...words(1310), builds: { "plan9-mips": words(1310).builds[plat] } }) });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /0\.1\.1310 没有适用于本机的版本/, r.stderr);
  }

  // 2. A build may say its raw archive, both its words well formed or neither; the feed's deltas are not the signed
  //    words (signed.test.ts:50).
  const raw = { rawSha256: "c".repeat(64), rawSize: 4096 };
  assert.equal((await taken(feedOf(1310, raw))).STILLFAIL_RELEASE_SHA256, SHA_A);
  for (const bad of [{ rawSha256: "nope", rawSize: 1 }, { rawSha256: "c".repeat(64) }, { rawSize: 1 }, { rawSha256: "c".repeat(64), rawSize: -1 }, { rawSha256: "c".repeat(64), rawSize: "1" }, { rawSha256: "C".repeat(64), rawSize: 1 }]) {
    await refused(feedOf(1310, bad as object), /not well formed/);
  }
  {
    const p = await taken({ ...feedOf(1310, raw), deltas: { [plat]: [{ from: 1300, file: "x", sha256: "nope", size: -1 }] } });
    assert.equal(p.STILLFAIL_RELEASE_SHA256, SHA_A, "verified as it is, the release downloaded whole");
    assert.equal(p.STILLFAIL_ARCHIVE, undefined);
  }

  // 3. A build with no Node says 64 zeros; one saying none is taken as none; a malformed one is refused
  //    (signed.test.ts:62).
  assert.equal((await taken(feedOf(1310, { nodeSha256: "0".repeat(64) }))).STILLFAIL_NODE_SHA256, "0".repeat(64));
  assert.equal((await taken(feedOf(1310, { nodeSha256: "" }))).STILLFAIL_NODE_SHA256, "");
  {
    const { nodeSha256: _, ...none } = words(1310).builds[plat]!;
    assert.equal((await taken({ version: "0.1.1310", ...signed({ ...words(1310), builds: { [plat]: none } }) })).STILLFAIL_NODE_SHA256, "");
  }
  for (const bad of ["nope", "0".repeat(63), "A".repeat(64), 1]) await refused(feedOf(1310, { nodeSha256: bad as string }), /not well formed/);

  // 4. Only the release keys and those the environment adds (spaces and an empty entry ignored); with none added the
  //    tests' key is not taken (signed.test.ts:99).
  assert.equal((await taken(feedOf(1310), ` ${KEY.raw} , `)).STILLFAIL_RELEASE_SHA256, SHA_A);
  {
    feed = feedOf(1310);
    const r = await runStation(["update", "--app", app, "--data", data], { STILLFAIL_RELEASE_KEYS: "" });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /does not take/, r.stderr);
  }

  // 5. An older release only back from the beta to the stable channel (signed.test.ts:107): the installed release's
  //    channel is its CHANNEL file's, the channel asked config.json's.
  const setUp = (build: number | null, installed: "beta" | "stable", channel: "beta" | "stable") => {
    if (build === null) rmSync(join(app, "BUILD"), { force: true });
    else writeFileSync(join(app, "BUILD"), `${build}\n`);
    writeFileSync(join(app, "CHANNEL"), `${installed}\n`);
    writeFileSync(join(data, "config.json"), JSON.stringify({ updateChannel: channel }));
  };
  const older = async () => {
    const r = await update(feedOf(1300));
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /0\.1\.1300 早于当前的 0\.1\.1310，不予更新/, r.stderr);
  };
  setUp(1290, "beta", "beta");
  assert.equal((await taken(feedOf(1300))).STILLFAIL_CHANNEL, "beta");
  setUp(1300, "stable", "stable");
  assert.equal((await taken(feedOf(1300))).STILLFAIL_CHANNEL, "stable", "the same one again");
  setUp(1310, "stable", "stable");
  await older();
  setUp(1310, "beta", "beta");
  await older();
  setUp(1310, "stable", "beta");
  await older();
  setUp(1310, "beta", "stable");
  assert.equal((await taken(feedOf(1300))).STILLFAIL_CHANNEL, "stable", "back from the beta to the stable one");
  setUp(null, "stable", "stable");
  assert.equal((await taken(feedOf(1300))).STILLFAIL_RELEASE_SHA256, SHA_A, "a release that says no build");
  setUp(1300, "stable", "stable");
  rmSync(join(app, "CHANNEL"));
  rmSync(join(data, "config.json"));

  // 6. Hybrid Ed25519 + ML-DSA-87 signing by scripts/release-sign.ts, as the station takes it (signed.test.ts:344).
  const pqKeyFile = join(dir, "pq.pem");
  const gen = spawnSync(process.execPath, [join(root, "scripts", "release-sign.ts"), "keygen-pq", pqKeyFile], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(gen.status, 0, gen.stderr);
  const pqEntry = gen.stdout.trim().split(/\s+/)[0]!;
  assert.ok(pqEntry.startsWith("ml-dsa-87:"), pqEntry);
  const pqPem = readFileSync(pqKeyFile, "utf8");
  mkdirSync(join(dir, "r", "stillfail", "station"), { recursive: true });
  writeFileSync(join(dir, "r", "stillfail", "station", "stillfail-reader"), "pq-release");
  execFileSync("tar", ["-czf", join(dir, "rel.tar.gz"), "-C", join(dir, "r"), "stillfail"]);
  const archive = readFileSync(join(dir, "rel.tar.gz"));
  const signFeed = (out: string, build: number, env: Record<string, string>) => {
    const r = spawnSync(process.execPath, [join(root, "scripts", "release-sign.ts"), "station", join(dir, out), "--build", String(build), "--commit", "d".repeat(40), `${plat}=${join(dir, "rel.tar.gz")}`], { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(readFileSync(join(dir, out), "utf8"));
  };
  const dualFeed = signFeed("dual.json", 1400, { RELEASE_SIGNING_KEY: KEY.pem, RELEASE_SIGNING_KEY_PQ: pqPem });
  assert.deepEqual(dualFeed.signatures.map((s: { alg: string }) => s.alg), ["ed25519", "ml-dsa-87"]);
  const hybrid = `${KEY.raw}, ${pqEntry}`;
  // Taken under a hybrid trust set and under an Ed25519-only one.
  assert.equal((await taken(dualFeed, hybrid)).STILLFAIL_RELEASE_SHA256, sha256(archive));
  assert.equal((await taken(dualFeed, KEY.raw)).STILLFAIL_RELEASE_SHA256, sha256(archive));
  // Its ML-DSA-87 signature stripped: refused where that key is taken.
  const { signatures: _stripped, ...edOnly } = dualFeed;
  await refused(edOnly, /missing a required ML-DSA-87 signature/, hybrid);
  // Its ML-DSA-87 signature tampered with, the Ed25519 one still good: refused.
  const tampered = Buffer.from(dualFeed.signatures[1].sig, "base64");
  tampered[0] = (tampered[0]! ^ 0xff) & 0xff;
  await refused({ ...dualFeed, signatures: [dualFeed.signatures[0], { ...dualFeed.signatures[1], sig: tampered.toString("base64") }] }, /does not verify/, hybrid);
  // ML-DSA-87 alone: a station always takes its Ed25519 release keys besides what its environment adds, so it requires
  // an Ed25519 signature too, the environment adding the ML-DSA-87 key alone or with the tests' Ed25519 one.
  const pqOnly = signFeed("pq.json", 1401, { RELEASE_SIGNING_KEY_PQ: pqPem });
  assert.equal(pqOnly.signature, undefined);
  await refused(pqOnly, /missing a required Ed25519 signature/, pqEntry);
  await refused(pqOnly, /missing a required Ed25519 signature/, hybrid);
  assert.ok(asked.length > 0 && asked.every((a) => a === "/releases/station.json" || a === "/releases/station-beta.json"), asked.join());
});
