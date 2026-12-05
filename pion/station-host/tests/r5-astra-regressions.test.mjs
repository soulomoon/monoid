import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const requireFromStation = createRequire(new URL("../../../station/package.json", import.meta.url));
const { WebSocketServer } = requireFromStation("ws");

const binary = process.argv[2] || process.env.STILLFAIL_MB_STATION_BIN;
const skip = !binary ? "pass compiled host binary as argv[2] or STILLFAIL_MB_STATION_BIN" : false;

async function until(fn, ms = 12000) {
  const end = Date.now() + ms;
  let lastErr;
  while (Date.now() < end) {
    try { return await fn(); } catch (e) { lastErr = e; await delay(50); }
  }
  throw lastErr;
}

test("P1-2 & P2-1: --data-dir overrides STILLFAIL_DATA and --json id --data works", { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), "r5-p12-"));
  const dirA = join(root, "a");
  const dirB = join(root, "b");
  const dirC = join(root, "c");
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(dirC, { recursive: true });
  try {
    const out1 = execFileSync(binary, ["id", "--data-dir", dirB], {
      env: { ...process.env, STILLFAIL_DATA: dirA },
      encoding: "utf8",
    }).trim();
    assert.match(out1, /^[0-9a-f]{64}$/, `expected 64-hex station id, got: ${out1}`);
    assert.equal(existsSync(join(dirB, "mesh", "secret.key")), true, "secret.key must be written to dirB");
    assert.equal(existsSync(join(dirA, "mesh", "secret.key")), false, "dirA must NOT be touched");

    const out2 = execFileSync(binary, ["--json", "id", "--data", dirC], {
      env: { ...process.env, STILLFAIL_DATA: dirA },
      encoding: "utf8",
    }).trim();
    assert.match(out2, /^[0-9a-f]{64}$|\{/, `expected valid output for --json id --data, got: ${out2}`);
    assert.equal(existsSync(join(dirC, "mesh", "secret.key")), true, "secret.key must be written to dirC");
    assert.equal(existsSync(join(dirA, "mesh", "secret.key")), false, "dirA still untouched");

    // R7: equals forms `--data-dir=D` and `--data=E` must also override STILLFAIL_DATA.
    const dirD = join(root, "d");
    const dirE = join(root, "e");
    mkdirSync(dirD, { recursive: true });
    mkdirSync(dirE, { recursive: true });
    const out3 = execFileSync(binary, ["id", `--data-dir=${dirD}`], {
      env: { ...process.env, STILLFAIL_DATA: dirA },
      encoding: "utf8",
    }).trim();
    assert.match(out3, /^[0-9a-f]{64}$/, `expected 64-hex id for --data-dir=D, got: ${out3}`);
    assert.equal(existsSync(join(dirD, "mesh", "secret.key")), true, "secret.key must be written to dirD");
    assert.equal(existsSync(join(dirA, "mesh", "secret.key")), false, "dirA untouched by --data-dir=D");

    const out4 = execFileSync(binary, ["id", `--data=${dirE}`], {
      env: { ...process.env, STILLFAIL_DATA: dirA },
      encoding: "utf8",
    }).trim();
    assert.match(out4, /^[0-9a-f]{64}$/, `expected 64-hex id for --data=E, got: ${out4}`);
    assert.equal(existsSync(join(dirE, "mesh", "secret.key")), true, "secret.key must be written to dirE");
    assert.equal(existsSync(join(dirA, "mesh", "secret.key")), false, "dirA untouched by --data=E");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-3: --internal-replica-restore creates stillfail.db with mode 0600 under umask 022", { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), "r5-p13-"));
  const prevUmask = process.umask(0o022);
  try {
    const dataDir = join(root, "data");
    const dbPath = join(dataDir, "stillfail.db");
    const replDir = join(root, "replica");
    mkdirSync(dataDir, { recursive: true, mode: 0o755 });
    chmodSync(dataDir, 0o755);
    mkdirSync(replDir, { recursive: true });
    writeFileSync(join(replDir, "manifest.json"), JSON.stringify({ version: 1, generation: "g1", heads: {} }));
    const res = spawnSync(binary, ["--internal-replica-restore", "--db", dbPath, "--data", dataDir, "--replica", replDir], {
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `restore failed: ${res.stderr}`);
    assert.equal(existsSync(dbPath), true, "stillfail.db must exist");
    const mode = statSync(dbPath).mode & 0o777;
    assert.equal(mode, 0o600, `stillfail.db mode must be 0600, got 0${mode.toString(8)}`);
  } finally {
    process.umask(prevUmask);
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-4: update --replace-prepare preserves 0700 and 0500 subdirectory modes under umask 022", { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), "r5-p14-"));
  const prevUmask = process.umask(0o022);
  try {
    const pkgDir = join(root, "pkg");
    const dstDir = join(root, "dst");
    const dataDir = join(root, "data");
    mkdirSync(join(pkgDir, "station"), { recursive: true });
    mkdirSync(join(pkgDir, "secret-dir"), { recursive: true });
    mkdirSync(join(pkgDir, "ro-dir"), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const appDir = join(root, "app");
    mkdirSync(appDir, { recursive: true });
    mkdirSync(join(pkgDir, "bin"), { recursive: true });
    writeFileSync(join(pkgDir, "bin", "stillfail"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(pkgDir, "bin", "stillfail"), 0o755);
    writeFileSync(join(pkgDir, "station", "package.json"), JSON.stringify({ name: "stillfail-station", version: "0.1.9001" }));
    writeFileSync(join(pkgDir, "station", "index.js"), "console.log('ok');\n");
    writeFileSync(join(pkgDir, "BUILD"), "9001\n");
    writeFileSync(join(pkgDir, "station", "stillfail-station"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(pkgDir, "station", "stillfail-station"), 0o755);
    writeFileSync(join(pkgDir, "station", "stillfail-station-pion"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(pkgDir, "station", "stillfail-station-pion"), 0o755);
    writeFileSync(join(pkgDir, "secret-dir", "key.txt"), "topsecret\n");
    writeFileSync(join(pkgDir, "ro-dir", "readonly.txt"), "frozen\n");
    chmodSync(join(pkgDir, "secret-dir"), 0o700);
    chmodSync(join(pkgDir, "ro-dir"), 0o500);

    const res = spawnSync(binary, ["update", "--replace-prepare", "--app", appDir, "--data", dataDir, "--stage", dstDir, "--source", pkgDir], {
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `replace-prepare failed: ${res.stderr}\n${res.stdout}`);
    const secretMode = statSync(join(dstDir, "secret-dir")).mode & 0o777;
    const roMode = statSync(join(dstDir, "ro-dir")).mode & 0o777;
    assert.equal(secretMode, 0o700, `secret-dir mode must stay 0700, got 0${secretMode.toString(8)}`);
    assert.equal(roMode, 0o500, `ro-dir mode must stay 0500, got 0${roMode.toString(8)}`);
  } finally {
    try { chmodSync(join(root, "pkg", "ro-dir"), 0o700); } catch {}
    try { chmodSync(join(root, "dst", "ro-dir"), 0o700); } catch {}
    process.umask(prevUmask);
    rmSync(root, { recursive: true, force: true });
  }
});

test("P1-5: rig release feed uses provider path (still.fail & Comma) and persists verified latest-release.json", { skip }, async () => {
  const { privateKey } = generateKeyPairSync("ed25519");
  const rawPub = Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x, "base64url").toString("base64");
  const keyId = createHash("sha256").update(Buffer.from(rawPub, "base64")).digest("hex").slice(0, 16);
  const makeFeed = (build) => {
    const words = Buffer.from(JSON.stringify({
      kind: "stillfail-station-release",
      version: `0.1.${build}`,
      build,
      commit: "a".repeat(40),
      node: "24.21.0",
      builds: {
        "linux-x64": { sha256: "b".repeat(64), size: 1000, nodeSha256: "c".repeat(64) },
        "darwin-arm64": { sha256: "b".repeat(64), size: 1000, nodeSha256: "c".repeat(64) },
      },
    }));
    return {
      version: `0.1.${build}`,
      build,
      commit: "a".repeat(40),
      release: words.toString("base64"),
      signature: sign(null, words, privateKey).toString("base64"),
      key: keyId,
    };
  };

  for (const mode of ["stillfail", "comma"]) {
    const root = mkdtempSync(join(tmpdir(), `r5-p15-${mode}-`));
    const expectedPath = mode === "comma" ? "/stations/releases/station.json" : "/releases/station.json";
    const asked = [];
    const srv = createHttpServer((req, res) => {
      asked.push(req.url);
      if (req.url === expectedPath) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(makeFeed(mode === "comma" ? 9802 : 9801)));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const wss = new WebSocketServer({ server: srv });
    const rigId = execFileSync(binary, ["id", "--data", root], { encoding: "utf8" }).trim();
    const rigSelf = { owner: "u1", owner_email: "lin@example.com", owner_name: "Lin", person: "ab".repeat(32) };
    wss.on("connection", (ws) => {
      ws.send(JSON.stringify({
        type: "state",
        workspace: "ws-rel",
        workspace_name: "Rel",
        name: "rig-rel",
        peers: [{ id: rigId, name: "rig-rel", ips: [] }],
        relay_urls: [],
        relay_url: "",
        revocations: [],
        grant_keys: null,
        rig: rigSelf,
        joined: [],
        workspaces: [],
      }));
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${srv.address().port}`;
    mkdirSync(join(root, "mesh"), { recursive: true });
    writeFileSync(join(root, "BUILD"), "99");
    writeFileSync(join(root, "config.json"), JSON.stringify({ updateChannel: "stable" }));
    const cloudDoc = {
      origin,
      station: rigId,
      workspace: "ws-rel",
      workspace_name: "Rel",
      name: "rig-rel",
      peers: [{ id: rigId, name: "rig-rel", ips: [] }],
      relay_urls: [],
      relay_url: "",
      revocations: [],
      grant_keys: null,
      rig: rigSelf,
      joined: [],
      ...(mode === "comma" ? { provider: "comma" } : {}),
    };
    writeFileSync(join(root, "mesh", "cloud.json"), JSON.stringify(cloudDoc));
    const child = spawn(binary, ["run", "--data", root, "--app", root], {
      env: { ...process.env, STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_RELEASE_KEYS: rawPub },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const ended = new Promise((r) => child.once("exit", (c, s) => r([c, s])));
    try {
      await until(() => {
        const raw = readFileSync(join(root, "run", "latest-release.json"), "utf8");
        const doc = JSON.parse(raw);
        assert.equal(doc.channel, "stable");
        assert.equal(doc.build, mode === "comma" ? 9802 : 9801);
        assert.equal(doc.version, mode === "comma" ? "0.1.9802" : "0.1.9801");
      });
      assert.ok(asked.includes(expectedPath), `${mode} must request ${expectedPath}, got: ${JSON.stringify(asked)}`);
    } finally {
      child.kill("SIGTERM");
      await ended;
      for (const c of wss.clients) c.terminate();
      wss.close();
      srv.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("P2-2: lock reset does not create mesh/secret.key when absent", { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), "r5-p22-"));
  try {
    mkdirSync(join(root, "mesh"), { recursive: true });
    writeFileSync(join(root, "mesh", "lock.json"), JSON.stringify({ entries: [] }));
    const res = spawnSync(binary, ["lock", "reset", "--data", root], { encoding: "utf8" });
    assert.equal(res.status, 0, `lock reset failed: ${res.stderr}\n${res.stdout}`);
    assert.equal(existsSync(join(root, "mesh", "secret.key")), false, "lock reset must NOT create secret.key");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("P2-3: is_launcher recognizes executable under path containing spaces and delivers SIGHUP", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "r5-p23-"));
  const installDir = join(root, "My Install");
  const dataDir = join(root, "data");
  mkdirSync(installDir, { recursive: true });
  mkdirSync(join(dataDir, "run"), { recursive: true });
  const fakeLauncher = join(installDir, "stillfail-station");
  copyFileSync(process.execPath, fakeLauncher);
  chmodSync(fakeLauncher, 0o755);
  const hupMarker = join(dataDir, "run", "hup-received");
  const answerPath = join(dataDir, "run", "channel-answer");
  const child = spawn(fakeLauncher, [
    "-e",
    `const fs=require("fs");process.on("SIGHUP",()=>{fs.writeFileSync(${JSON.stringify(hupMarker)},"1");fs.writeFileSync(${JSON.stringify(answerPath)},"ok\\n");});setInterval(()=>{},1000);`,
  ], { stdio: "ignore" });
  try {
    await delay(150);
    writeFileSync(join(dataDir, "run", "station.json"), JSON.stringify({ pid: child.pid, channel: 1 }));
    const res = spawnSync(binary, ["channel", "beta", "--data", dataDir], { encoding: "utf8" });
    assert.equal(res.status, 0, `channel beta failed: ${res.stderr}\n${res.stdout}`);
    assert.equal(existsSync(hupMarker), true, "spaced-path launcher must receive SIGHUP");
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});
