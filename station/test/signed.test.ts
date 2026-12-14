// Signed releases (scripts/release-sign.ts): what verifies and what does not, the release signed by
// scripts/release-sign.ts as CI signs it, and `stillfail-station update` saying what to run.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { RELEASE_KEYS, Unverified, allowed, expected, keyId, sha256, trustedKeys, verifyFeed, verifySigned } from "../../shared/release-signed.ts";
import { gunzipSync } from "node:zlib";
import { storedZip } from "../../scripts/delta.ts";
import { updateCommand } from "../src/updates/command.ts";
import { platform } from "../src/updates/versions.ts";
import { KEY, OTHER, SHA_A, SHA_B, feedOf, nextRelease, programBytes, signed, trusted, withDeltas, words } from "./release-fakes.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "stillfail-signed-")));
const unverified = (f: () => unknown, why: RegExp) => assert.throws(f, (e: Error) => e instanceof Unverified && why.test(e.message));

describe("signed releases", () => {
  test("a feed verifies only as signed, by a key the station takes, for the version it says", () => {
    const r = verifyFeed(feedOf(1310), trusted);
    assert.equal(r.version, "0.1.1310");
    assert.deepEqual(expected(r, platform()), { sha256: SHA_A, size: 1, nodeSha256: SHA_B });
    unverified(() => verifyFeed({ version: "0.1.1310", build: 1310 }, trusted), /not signed/);
    unverified(() => verifyFeed(feedOf(1310, {}, OTHER), trusted), /does not take/);
    // The other key's signature under the tests' key's name.
    unverified(() => verifyFeed({ ...feedOf(1310, {}, OTHER), key: keyId(KEY.raw) }, trusted), /does not verify/);
    // A word changed after signing.
    const f = feedOf(1310);
    const w = JSON.parse(Buffer.from(f.release, "base64").toString("utf8"));
    w.build = 1311;
    w.version = "0.1.1311";
    unverified(() => verifyFeed({ ...f, version: "0.1.1311", release: Buffer.from(JSON.stringify(w)).toString("base64") }, trusted), /does not verify/);
    // Signed words of another release, or none, under the feed's version.
    unverified(() => verifyFeed({ ...feedOf(1310), version: "0.1.1320" }, trusted), /not the signed one/);
    unverified(() => verifyFeed({ version: "0.1.1310", ...signed({ ...words(1310), version: "0.1.1" }) }, trusted), /not the signed one/);
    // 0.<m>.<n>: any m (the stable releases before it, only said), n its build.
    assert.equal(verifyFeed({ version: "0.34.1310", ...signed({ ...words(1310), version: "0.34.1310" }) }, trusted).build, 1310);
    unverified(() => verifyFeed({ version: "0.34.1311", ...signed({ ...words(1310), version: "0.34.1311" }) }, trusted), /not the signed one/);
    unverified(() => verifyFeed({ version: "1.34.1310", ...signed({ ...words(1310), version: "1.34.1310" }) }, trusted), /not the signed one/);
    unverified(() => verifyFeed({ version: "0.1.1310", ...signed({ kind: "stillfail-desktop-win", version: "0.1.1310", build: 1310 }) }, trusted), /not a station release/);
    unverified(() => verifyFeed(feedOf(1310, { sha256: "nope" }), trusted), /not well formed/);
    unverified(() => expected(r, "plan9-mips"), /no build for plan9-mips/);
  });

  test("a build may say its raw archive (what a delta makes), both its words well formed or neither", () => {
    const raw = { rawSha256: "c".repeat(64), rawSize: 4096 };
    assert.deepEqual(expected(verifyFeed(feedOf(1310, raw), trusted), platform()), { sha256: SHA_A, size: 1, nodeSha256: SHA_B, ...raw });
    // From before (none said): as it was.
    assert.equal(expected(verifyFeed(feedOf(1310), trusted), platform()).rawSha256, undefined);
    for (const bad of [{ rawSha256: "nope", rawSize: 1 }, { rawSha256: "c".repeat(64) }, { rawSize: 1 }, { rawSha256: "c".repeat(64), rawSize: -1 }, { rawSha256: "c".repeat(64), rawSize: "1" }, { rawSha256: "C".repeat(64), rawSize: 1 }]) {
      unverified(() => verifyFeed(feedOf(1310, bad as object), trusted), /not well formed/);
    }
    // The feed's deltas are not the signed words': whatever they say, the release verifies as it is.
    assert.equal(verifyFeed({ ...feedOf(1310, raw), deltas: { [platform() ?? "darwin-arm64"]: [{ from: 1300, file: "x", sha256: "nope", size: -1 }] } }, trusted).build, 1310);
  });

  test("a build with no Node says 64 zeros, which this station and those from before take; one saying none is taken as none", () => {
    // What a station from before asked of each build (signed.ts before the MoonBit station): its Node's hash too.
    const SHA = /^[0-9a-f]{64}$/;
    const fromBefore = (r: { builds: Record<string, { sha256?: string; nodeSha256?: string; size?: number }> }) =>
      Object.values(r.builds).every((b) => SHA.test(b.sha256 ?? "") && SHA.test(b.nodeSha256 ?? "") && Number.isSafeInteger(b.size));
    const zeros = { nodeSha256: "0".repeat(64) };
    assert.equal(expected(verifyFeed(feedOf(1310, zeros), trusted), platform()).nodeSha256, "0".repeat(64));
    assert.ok(fromBefore(words(1310, zeros)));
    // Said empty or not at all: no Node signed (no station from before is given such a release: release-sign.ts says zeros).
    assert.equal(expected(verifyFeed(feedOf(1310, { nodeSha256: "" }), trusted), platform()).nodeSha256, "");
    const { nodeSha256: _, ...none } = words(1310).builds[platform() ?? "darwin-arm64"]!;
    assert.equal(expected(verifyFeed({ version: "0.1.1310", ...signed({ ...words(1310), builds: { [platform() ?? "darwin-arm64"]: none } }) }, trusted), platform()).nodeSha256, "");
    for (const bad of ["nope", "0".repeat(63), "A".repeat(64), 1]) unverified(() => verifyFeed(feedOf(1310, { nodeSha256: bad as string }), trusted), /not well formed/);
  });

  test("scripts/release-sign.ts signs a release with no Node (the MoonBit station's) as every station, of before too, takes it", () => {
    const dir = temp();
    mkdirSync(join(dir, "r", "stillfail", "station"), { recursive: true });
    writeFileSync(join(dir, "r", "stillfail", "station", "stillfail-reader"), "the station");
    execFileSync("tar", ["-czf", join(dir, "mac.tar.gz"), "-C", join(dir, "r"), "stillfail"]);
    execFileSync("zip", ["-qr", join(dir, "win.zip"), "stillfail"], { cwd: join(dir, "r") });
    const done = spawnSync(process.execPath, [join(root, "scripts", "release-sign.ts"), "station", join(dir, "station.json"), "--build", "1310", "--commit", "c".repeat(40),
      `darwin-arm64=${join(dir, "mac.tar.gz")}`, `win32-x64=${join(dir, "win.zip")}`], {
      env: { PATH: process.env.PATH, RELEASE_SIGNING_KEY: KEY.pem }, encoding: "utf8",
    });
    assert.equal(done.status, 0, done.stderr);
    const feed = JSON.parse(readFileSync(join(dir, "station.json"), "utf8"));
    const r = verifyFeed(feed, trusted);
    assert.equal(r.node, "");
    const [mac, win] = [readFileSync(join(dir, "mac.tar.gz")), readFileSync(join(dir, "win.zip"))];
    assert.deepEqual(r.builds["darwin-arm64"], { sha256: sha256(mac), size: mac.length, nodeSha256: "0".repeat(64), rawSha256: sha256(gunzipSync(mac)), rawSize: gunzipSync(mac).length });
    assert.equal(r.builds["win32-x64"]!.nodeSha256, "0".repeat(64));
    // As a station from before reads the signed words: every build's hashes 64 hex digits, its Node's too.
    const said = JSON.parse(Buffer.from(feed.release, "base64").toString("utf8"));
    for (const b of Object.values<any>(said.builds)) assert.match(b.nodeSha256, /^[0-9a-f]{64}$/);
  });

  test("the station takes only the release keys and those its environment adds; placeholders none", () => {
    assert.deepEqual([...trustedKeys({}).values()], RELEASE_KEYS.filter((k) => !k.startsWith("__")));
    const added = trustedKeys({ STILLFAIL_RELEASE_KEYS: ` ${KEY.raw} , ` });
    assert.equal(added.get(keyId(KEY.raw)), KEY.raw);
    // Every key in the station is a real Ed25519 key (32 bytes), or a placeholder not taken.
    for (const k of RELEASE_KEYS) assert.ok(k.startsWith("__") || Buffer.from(k, "base64").length === 32, k);
  });

  test("an older release only back from the beta to the stable channel", () => {
    const r = verifyFeed(feedOf(1300), trusted);
    assert.ok(allowed(r, 1290, "beta", "beta"));
    assert.ok(allowed(r, 1300, "stable", "stable"), "the same one again");
    assert.ok(!allowed(r, 1310, "stable", "stable"));
    assert.ok(!allowed(r, 1310, "beta", "beta"));
    assert.ok(!allowed(r, 1310, "beta", "stable"));
    assert.ok(allowed(r, 1310, "stable", "beta"));
    assert.ok(allowed(r, null, "stable", "stable"), "a release that says no build");
  });

  test("scripts/release-sign.ts signs a station release as stations verify it, and refuses to sign none in CI", () => {
    const dir = temp();
    // Two platforms' archives, and their Nodes as node-dist.sh keeps them: bin/node in a tarball, node.exe in
    // nodejs.org's zip.
    const node = "24.21.0";
    // The archives as scripts/release.sh packs them: a .tar.gz, and Windows' zip (deflated).
    mkdirSync(join(dir, "r", "stillfail"), { recursive: true });
    writeFileSync(join(dir, "r", "stillfail", "VERSION"), "the release ".repeat(100));
    execFileSync("tar", ["-czf", join(dir, "mac.tar.gz"), "-C", join(dir, "r"), "stillfail"]);
    execFileSync("zip", ["-qr", join(dir, "win.zip"), "stillfail"], { cwd: join(dir, "r") });
    mkdirSync(join(dir, "n", "bin"), { recursive: true });
    writeFileSync(join(dir, "n", "bin", "node"), "a node binary");
    execFileSync("tar", ["-czf", join(dir, "node.tar.gz"), "-C", join(dir, "n"), "bin/node"]);
    mkdirSync(join(dir, "w", `node-v${node}-win-x64`), { recursive: true });
    writeFileSync(join(dir, "w", `node-v${node}-win-x64`, "node.exe"), "a node.exe");
    execFileSync("zip", ["-qr", join(dir, "node.zip"), `node-v${node}-win-x64`], { cwd: join(dir, "w") });
    const sign = (env: Record<string, string>, ...more: string[]) =>
      spawnSync(process.execPath, [join(root, "scripts", "release-sign.ts"), "station", join(dir, "station.json"), "--build", "1310", "--commit", "c".repeat(40), "--node", node,
        `darwin-arm64=${join(dir, "mac.tar.gz")},${join(dir, "node.tar.gz")}`, `win32-x64=${join(dir, "win.zip")},${join(dir, "node.zip")}`, ...more], {
        env: { PATH: process.env.PATH, ...env }, encoding: "utf8",
      });
    const done = sign({ RELEASE_SIGNING_KEY: KEY.pem });
    assert.equal(done.status, 0, done.stderr);
    const feed = JSON.parse(readFileSync(join(dir, "station.json"), "utf8"));
    assert.deepEqual([feed.version, feed.build, feed.key], ["0.1.1310", 1310, keyId(KEY.raw)]);
    const r = verifyFeed(feed, trusted);
    const hex = (s: string) => sha256(Buffer.from(s));
    const [mac, win] = [readFileSync(join(dir, "mac.tar.gz")), readFileSync(join(dir, "win.zip"))];
    // Their raw forms: the tar inside, the zip stored (scripts/delta.ts rawOf).
    const [macRaw, winRaw] = [gunzipSync(mac), storedZip(win)];
    assert.ok(!winRaw.equals(win), "the zip's entries were deflated");
    assert.deepEqual(r.builds, {
      "darwin-arm64": { sha256: sha256(mac), size: mac.length, nodeSha256: hex("a node binary"), rawSha256: sha256(macRaw), rawSize: macRaw.length },
      "win32-x64": { sha256: sha256(win), size: win.length, nodeSha256: hex("a node.exe"), rawSha256: sha256(winRaw), rawSize: winRaw.length },
    });
    assert.equal(r.node, node);
    // Without a key: refused in CI, and outside it unless an unsigned release is asked for (a dev cloud's).
    assert.equal(sign({ CI: "true" }, "--unsigned-ok").status, 1);
    assert.equal(sign({}).status, 1);
    const unsigned = sign({}, "--unsigned-ok");
    assert.equal(unsigned.status, 0, unsigned.stderr);
    assert.match(unsigned.stderr, /not signed/);
    assert.equal(JSON.parse(readFileSync(join(dir, "station.json"), "utf8")).release, undefined);
    // In CI, a key no station takes is refused too.
    const other = sign({ CI: "true", RELEASE_SIGNING_KEY: KEY.pem });
    assert.equal(other.status, 1);
    assert.match(other.stderr, /not one of the keys stations take/);
    // The Windows installer's .sig.
    writeFileSync(join(dir, "x.exe"), "an installer");
    const file = spawnSync(process.execPath, [join(root, "scripts", "release-sign.ts"), "file", join(dir, "x.exe"), "--kind", "stillfail-desktop-win", "--build", "1310"], {
      env: { PATH: process.env.PATH, RELEASE_SIGNING_KEY: KEY.pem }, encoding: "utf8",
    });
    assert.equal(file.status, 0, file.stderr);
    const d = verifySigned(JSON.parse(readFileSync(join(dir, "x.exe.sig"), "utf8")), trusted);
    assert.deepEqual(d, { kind: "stillfail-desktop-win", version: "0.1.1310", build: 1310, file: "x.exe", sha256: sha256(readFileSync(join(dir, "x.exe"))), size: 12 });
  });

  test("`stillfail-station update` sets the channel asked, verifies the latest, and says what to run", async (t) => {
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
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(data, "mesh"));
    writeFileSync(join(app, "BUILD"), "1300\n");
    // In Comma: its releases under /stations.
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin, provider: "comma" }));
    const said: string[] = [];
    const log = console.log;
    const error = console.error;
    console.log = (s: string) => said.push(s);
    console.error = (s: string) => said.push(`! ${s}`);
    try {
      // No installer in the release (one from before they were bundled): refused.
      assert.equal(await updateCommand(["update", "--beta", "--app", app, "--data", data], data, trusted), 1);
      assert.match(said.pop()!, /不含安装脚本/);
      assert.equal(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).updateChannel, "beta");
      writeFileSync(join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`), "");
      assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 0);
      assert.deepEqual(said.pop()!.split("\n"), [
        `script=${join(app, "bin", `install.zh.${process.platform === "win32" ? "ps1" : "sh"}`)}`,
        `STILLFAIL_ORIGIN=${origin}/stations`,
        "STILLFAIL_CHANNEL=beta",
        `STILLFAIL_RELEASE_SHA256=${SHA_A}`,
        `STILLFAIL_NODE_SHA256=${SHA_B}`,
        "STILLFAIL_INSTALL_LANG=zh",
      ]);
      // Not signed by a key it takes: refused, nothing to run.
      feed = feedOf(1310, {}, OTHER);
      assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 1);
      assert.match(said.pop()!, /签名校验失败/);
      feed = feedOf(1290);
      assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 1);
      assert.match(said.pop()!, /0\.1\.1290 早于当前的 0\.1\.1300/);
      assert.equal(await updateCommand(["update", "--app", app, "--beta", "--stable", "--data", data], data, trusted), 2);
    } finally {
      console.log = log;
      console.error = error;
    }
    assert.ok(asked.every((a) => a === "/stations/releases/station-beta.json"), asked.join());
  });

  test("`stillfail-station update` in its own process waits out a retry's pause instead of ending with exit code 13", async (t) => {
    // The command runs under main.ts' top-level await with no server holding the loop: a feed read broken once used to
    // leave only wall.sleep's unref'd timer, and Node ended the process with 13 before the read was tried again.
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
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(data, "mesh"));
    writeFileSync(join(app, "BUILD"), "1300\n");
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin }));
    const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
    const child = spawn(process.execPath, [main, "update", "--app", app, "--data", data], { env: { ...process.env, STILLFAIL_CONFIG: join(data, "config.json") } });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    child.stdout.resume();
    const code = await new Promise<number | null>((r) => child.on("close", r));
    assert.notEqual(code, 13, stderr);
    assert.doesNotMatch(stderr, /unsettled top-level await/);
    // Read again after the pause, and refused there: the tests' key is not a release key.
    assert.deepEqual(asked, ["/releases/station.json", "/releases/station.json"], stderr);
    assert.equal(code, 1, stderr);
  });

  test("`stillfail-station update` takes a delta from the build it runs, and says what it made for the installer", { skip: process.platform === "win32" && "a .tar.gz release" }, async (t) => {
    const data = temp();
    const app = join(data, "app");
    mkdirSync(join(app, "bin"), { recursive: true });
    mkdirSync(join(app, "station"));
    mkdirSync(join(data, "mesh"));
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
    const said: string[] = [];
    const log = console.log;
    console.log = (s: string) => said.push(s);
    t.after(() => (console.log = log));
    assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 0);
    const told = Object.fromEntries(said.pop()!.split("\n").map((l) => l.split(/=(.*)/s).slice(0, 2) as [string, string]));
    assert.equal(told.STILLFAIL_RELEASE_SHA256, release.build.rawSha256);
    assert.match(told.STILLFAIL_ARCHIVE!, /[\\/]stillfail-handed\.[0-9a-f]+[\\/]stillfail\.tar\.gz$/);
    assert.ok(readFileSync(told.STILLFAIL_ARCHIVE!).equals(release.raw), "the release's raw archive");
    rmSync(dirname(told.STILLFAIL_ARCHIVE!), { recursive: true, force: true });
    // One whose hash is not the feed's: the installer downloads the release, checked by its own hash.
    feed = withDeltas(feedOf(1310, release.build), [{ ...release.entry(1300), sha256: SHA_A }]);
    assert.equal(await updateCommand(["update", "--app", app, "--data", data], data, trusted), 0);
    const plain = said.pop()!;
    assert.match(plain, new RegExp(`STILLFAIL_RELEASE_SHA256=${release.build.sha256}`));
    assert.doesNotMatch(plain, /STILLFAIL_ARCHIVE/);
    // The applier the running station starts apart from itself: what it makes, or why not (exit 1).
    const out = join(data, "made.tar");
    writeFileSync(join(data, "d"), release.delta);
    assert.equal(await updateCommand(["update", "--apply-delta", "--app", app, "--delta", join(data, "d"), "--out", out], data), 0);
    assert.ok(readFileSync(out).equals(release.raw));
    const errors: string[] = [];
    const error = console.error;
    console.error = (s: string) => errors.push(s);
    try {
      writeFileSync(join(app, "station", "main.js"), "changed since");
      assert.equal(await updateCommand(["update", "--apply-delta", "--app", app, "--delta", join(data, "d"), "--out", out], data), 1);
      assert.match(errors.pop()!, /old/);
      assert.equal(await updateCommand(["update", "--apply-delta", "--app", app], data), 2);
    } finally {
      console.error = error;
    }
  });

  test("`stillfail update` hands the installer the archive a delta made", { skip: process.platform === "win32" ? "bin/stillfail is the Unix command (stillfail-cli.exe runs it alike: pion/cli)" : false }, () => {
    // What `stillfail-station update` says is given to the installer only as stillfail-cli (pion/cli, one for every
    // platform: install.pion) lets it through: these six, and the data.
    const told = ["STILLFAIL_ORIGIN", "STILLFAIL_CHANNEL", "STILLFAIL_RELEASE_SHA256", "STILLFAIL_NODE_SHA256", "STILLFAIL_INSTALL_LANG", "STILLFAIL_ARCHIVE"];
    const source = readFileSync(join(root, "pion", "cli", "packages", "main_cli", "src", "install.pion"), "utf8");
    for (const key of told) assert.ok(source.includes(`"${key}"`), `pion/cli passes ${key} on`);
    const cli = process.env.STILLFAIL_CLI ?? "";
    assert.ok(cli !== "", "STILLFAIL_CLI names the station's stillfail-cli (node scripts/native.ts run cli -- …)");
    // As a release runs it: the launcher's plan, the installer it names run by sh with what the plan let through.
    const dir = temp();
    try {
      const app = join(dir, "app");
      const data = join(dir, "data");
      const launcher = join(app, "mesh", "target", "release", "stillfail-station");
      mkdirSync(dirname(launcher), { recursive: true });
      mkdirSync(join(app, "bin"), { recursive: true });
      writeFileSync(join(app, "bin", "stillfail"), readFileSync(join(root, "bin", "stillfail")));
      const plan = [`script=${join(dir, "install.sh")}`, ...told.map((k, i) => `${k}=${k === "STILLFAIL_ARCHIVE" ? join(dir, "made by a delta.tar") : `v${i}=x`}`), "STILLFAIL_OTHER=no", "PATH=/nowhere"];
      writeFileSync(launcher, `#!/bin/sh\necho "$*" > '${join(dir, "asked")}'\ncat <<'PLAN'\n${plan.join("\n")}\nPLAN\n`, { mode: 0o755 });
      writeFileSync(join(dir, "install.sh"), `env > '${join(dir, "env")}'\n`);
      const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, STILLFAIL_CLI: cli, STILLFAIL_DATA: data };
      execFileSync("sh", [join(app, "bin", "stillfail"), "update", "--beta"], { env });
      assert.equal(readFileSync(join(dir, "asked"), "utf8"), `update --beta --app ${app} --data ${data}\n`);
      const got = readFileSync(join(dir, "env"), "utf8").split("\n").filter((l) => l.startsWith("STILLFAIL_")).sort();
      assert.deepEqual(got, [`STILLFAIL_ARCHIVE=${join(dir, "made by a delta.tar")}`, "STILLFAIL_CHANNEL=v1=x", "STILLFAIL_CLI=" + cli, `STILLFAIL_DATA=${data}`, "STILLFAIL_INSTALL_LANG=v4=x", "STILLFAIL_NODE_SHA256=v3=x", "STILLFAIL_ORIGIN=v0=x", "STILLFAIL_RELEASE_SHA256=v2=x"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hybrid Ed25519 + ML-DSA-87 dual-signing via release-sign.ts verifies and blocks signature stripping", () => {
    const dir = temp();
    try {
      const pqKeyFile = join(dir, "pq.pem");
      const gen = spawnSync(process.execPath, [join(root, "scripts", "release-sign.ts"), "keygen-pq", pqKeyFile], {
        env: { PATH: process.env.PATH }, encoding: "utf8",
      });
      assert.equal(gen.status, 0, gen.stderr);
      const pqEntry = gen.stdout.trim().split(/\s+/)[0]!;
      assert.ok(pqEntry.startsWith("ml-dsa-87:"), pqEntry);
      const pqPem = readFileSync(pqKeyFile, "utf8");

      mkdirSync(join(dir, "r", "stillfail", "station"), { recursive: true });
      writeFileSync(join(dir, "r", "stillfail", "station", "stillfail-reader"), "pq-release");
      execFileSync("tar", ["-czf", join(dir, "mac.tar.gz"), "-C", join(dir, "r"), "stillfail"]);

      const signedOut = spawnSync(process.execPath, [
        join(root, "scripts", "release-sign.ts"), "station", join(dir, "station.json"),
        "--build", "1400", "--commit", "d".repeat(40),
        `darwin-arm64=${join(dir, "mac.tar.gz")}`,
      ], {
        env: { PATH: process.env.PATH, RELEASE_SIGNING_KEY: KEY.pem, RELEASE_SIGNING_KEY_PQ: pqPem },
        encoding: "utf8",
      });
      assert.equal(signedOut.status, 0, signedOut.stderr);
      const dualFeed = JSON.parse(readFileSync(join(dir, "station.json"), "utf8"));
      assert.equal(dualFeed.key, keyId(KEY.raw));
      assert.equal(Array.isArray(dualFeed.signatures), true);
      assert.deepEqual(dualFeed.signatures.map((s: { alg: string }) => s.alg), ["ed25519", "ml-dsa-87"]);

      const hybridTrusted = new Map<string, string>([
        [keyId(KEY.raw), KEY.raw],
        [keyId(pqEntry), pqEntry],
      ]);
      // 1. Dual-signed feed verifies under hybrid trust set AND legacy Ed25519-only trust set.
      assert.equal(verifyFeed(dualFeed, hybridTrusted).build, 1400);
      assert.equal(verifyFeed(dualFeed, trusted).build, 1400);

      // 2. Stripping `signatures` (Ed25519-only downgrade) MUST fail when an ML-DSA-87 key is trusted.
      const { signatures: _stripped, ...edOnlyFeed } = dualFeed;
      unverified(() => verifyFeed(edOnlyFeed, hybridTrusted), /missing a required ML-DSA-87 signature/);

      // 3. Tampering with the ML-DSA-87 signature MUST fail even while Ed25519 remains valid.
      const tamperedSig = Buffer.from(dualFeed.signatures[1].sig, "base64");
      tamperedSig[0] = (tamperedSig[0]! ^ 0xff) & 0xff;
      const badPqFeed = {
        ...dualFeed,
        signatures: [dualFeed.signatures[0], { ...dualFeed.signatures[1], sig: tamperedSig.toString("base64") }],
      };
      unverified(() => verifyFeed(badPqFeed, hybridTrusted), /does not verify/);

      // 4. Pure ML-DSA-87 signing & verification works when trust set has only ML-DSA-87 keys.
      const pqOnlyOut = spawnSync(process.execPath, [
        join(root, "scripts", "release-sign.ts"), "station", join(dir, "station-pq.json"),
        "--build", "1401", "--commit", "e".repeat(40),
        `darwin-arm64=${join(dir, "mac.tar.gz")}`,
      ], {
        env: { PATH: process.env.PATH, RELEASE_SIGNING_KEY_PQ: pqPem },
        encoding: "utf8",
      });
      assert.equal(pqOnlyOut.status, 0, pqOnlyOut.stderr);
      const pqOnlyFeed = JSON.parse(readFileSync(join(dir, "station-pq.json"), "utf8"));
      assert.equal(pqOnlyFeed.signature, undefined);
      const pqOnlyTrusted = new Map<string, string>([[keyId(pqEntry), pqEntry]]);
      assert.equal(verifyFeed(pqOnlyFeed, pqOnlyTrusted).build, 1401);
      // And pure ML-DSA-87 feed is rejected by hybrid trust set requiring Ed25519 too.
      unverified(() => verifyFeed(pqOnlyFeed, hybridTrusted), /missing a required Ed25519 signature/);

      // 5. STILLFAIL_RELEASE_KEYS env parses ml-dsa-87: keys cleanly.
      const envTrusted = trustedKeys({ STILLFAIL_RELEASE_KEYS: `${KEY.raw}, ${pqEntry}` });
      assert.equal(envTrusted.get(keyId(pqEntry)), pqEntry);
      assert.equal(verifyFeed(dualFeed, envTrusted).build, 1400);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
