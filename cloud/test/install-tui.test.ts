import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { keyId, TUI_PLATFORMS } from "../../shared/release-signed.ts";
import { releaseType, sharedRelease } from "../src/install.ts";
import { harness } from "./harness.ts";

const own = "https://app.monoid.build";
const guest = "https://app.still.fail";
const guestBeta = "https://app.youdid.wtf";
const beta = "https://app.monoid.zone";
const commit = "1".repeat(40);
const secret = "s".repeat(40);

const releasePair = generateKeyPairSync("ed25519");
const releasePublicB64 = Buffer.from(releasePair.publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");

function fixture(dir: string, build: number, revision: string, pair = releasePair) {
  const version = `0.1.${build}`;
  const tar = join(dir, `archive-${revision}.tgz`);
  writeFileSync(join(dir, "monoid-tui"), `#!/bin/sh\n# ${revision}\n[ "$1" = --version ] && printf 'monoid-tui ${version}\\n'\n`, { mode: 0o755 });
  execFileSync("tar", ["-czf", tar, "-C", dir, "monoid-tui"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const bytes = readFileSync(tar);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const builds = Object.fromEntries(TUI_PLATFORMS.map((p) => [p, { file: `tui/monoid-tui-${version}-${sha256.slice(0, 16)}-${p}.tar.gz`, sha256, size: bytes.length }]));
  const payload = Buffer.from(JSON.stringify({ kind: "monoid-tui-release", version, build, commit, builds }));
  const key = keyId(Buffer.from(pair.publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"));
  const feed = { version, build, commit, release: payload.toString("base64"), signature: sign(null, payload, pair.privateKey).toString("base64"), key };
  return { feed, builds, bytes, platformFile: builds["linux-x64"]!.file, version };
}

test("TUI release routing allows exactly its feeds and content-addressed artifacts", () => {
  for (const file of ["tui/latest.json", "tui/beta/latest.json"]) {
    assert.equal(releaseType(file), "application/json");
    assert.equal(sharedRelease(file), true);
  }
  for (const platform of TUI_PLATFORMS) {
    const file = `tui/monoid-tui-0.1.26-0011223344556677-${platform}.tar.gz`;
    assert.equal(releaseType(file), "application/gzip");
    assert.equal(sharedRelease(file), true);
  }
  for (const file of ["tui/beta/beta/latest.json", "tui/latest.json.old", "tui/monoid-tui-0.1.26-linux-x64.tar.gz", "tui/monoid-tui-0.1.26-0011223344556677-win32-x64.tar.gz", "tui/../station.json"]) {
    assert.equal(releaseType(file), null, file);
    assert.equal(sharedRelease(file), false, file);
  }
});

test("the routed shell installer selects channels, reads signed words, verifies downloads and replaces atomically", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "install-tui-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const installDir = join(dir, "bin with spaces");
  const installed = join(installDir, "monoid-tui");
  const fakeBin = join(dir, "commands");
  mkdirSync(fakeBin);
  // Model platform names without needing three systems to execute the fixture.
  const uname = join(fakeBin, "uname");
  writeFileSync(uname, "#!/bin/sh\ncase \"$1\" in -s) echo Linux;; -m) echo \"${TUI_TEST_ARCH:-x86_64}\";; -sm) echo \"Linux ${TUI_TEST_ARCH:-x86_64}\";; esac\n");
  chmodSync(uname, 0o755);

  const stable = fixture(dir, 70, "one");
  const verifiedBeta = fixture(dir, 71, "beta");
  const upgrade = fixture(dir, 70, "replacement");
  const asked: string[] = [];
  let upstream = new Map<string, { status: number; body: string | Uint8Array<ArrayBuffer>; headers?: Record<string, string> }>();
  const h = await harness({
    origin: own, betaOrigin: beta, guests: [{ origin: guest, beta: guestBeta }], forwardSecret: secret,
    releaseKeys: releasePublicB64,
    upstream: (file) => { asked.push(file); return upstream.get(file) ?? { status: 404 }; },
  });
  t.after(() => h.close());
  const bucket = await h.mf.getR2Bucket("RELEASES", "api") as unknown as {
    put(key: string, value: string | Uint8Array): Promise<unknown>;
    delete(key: string): Promise<void>;
  };

  // The shell's curl reaches the actual Worker through a loopback HTTP server.
  const server = createServer((req, res) => {
    void (async () => {
      const response = await h.fetch(req.url!);
      const body = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(body);
    })().catch((error) => res.destroy(error));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const scripts = async () => {
    const suffix = "/install-tui.sh?lang=en";
    const [stableResponse, betaResponse, betaHostResponse, stableOverrideResponse, guestResponse] = await Promise.all([
      h.fetch(suffix), h.fetch(suffix + "&channel=beta"), h.fetchBeta(suffix), h.fetchBeta(suffix + "&channel=stable"),
      h.fetch(suffix, { headers: { "x-stillfail-forwarded-origin": guestBeta, "x-stillfail-forward-secret": secret } }),
    ]);
    for (const response of [stableResponse, betaResponse, betaHostResponse, stableOverrideResponse, guestResponse]) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/x-shellscript; charset=utf-8");
      assert.equal(response.headers.get("cache-control"), "no-store");
    }
    const [stableScript, betaScript, betaHostScript, stableOverrideScript, guestScript] =
      await Promise.all([stableResponse, betaResponse, betaHostResponse, stableOverrideResponse, guestResponse].map((r) => r.text()));
    assert.match(stableScript!, /default_origin='https:\/\/app\.monoid\.build'/);
    assert.match(guestScript!, /default_origin='https:\/\/app\.still\.fail'/);
    assert.equal(betaHostScript, betaScript);
    assert.equal(stableOverrideScript, stableScript);
    return { stableScript: stableScript!, betaScript: betaScript!, guestScript: guestScript! };
  };
  const { stableScript, betaScript, guestScript } = await scripts();
  const run = (script: string, extra: Partial<NodeJS.ProcessEnv> = {}) => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("sh", [], {
      env: { ...process.env, PATH: fakeBin + ":" + process.env.PATH, MONOID_TUI_ORIGIN: `http://127.0.0.1:${address.port}`,
        MONOID_TUI_CHANNEL: "", MONOID_TUI_INSTALL_DIR: installDir, ...extra },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(script);
  });
  const succeeds = async (script: string, version: string, env?: Partial<NodeJS.ProcessEnv>) => {
    const result = await run(script, env);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.startsWith(`monoid-tui ${version}\n`), result.stdout);
    assert.match(result.stdout, /Add this directory to PATH/);
    assert.equal(statSync(installed).mode & 0o777, 0o755);
  };

  await t.test("shows the beta command for stable 404 and refuses unsupported platforms before a download", async () => {
    const missing = await run(stableScript);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Stable has not been published yet.*install-tui\.sh\?channel=beta/);
    const count = asked.length;
    const unsupported = await run(stableScript, { TUI_TEST_ARCH: "i686" });
    assert.equal(unsupported.code, 1);
    assert.match(unsupported.stderr, /Use Apple Silicon macOS or x64\/arm64 Linux/);
    assert.equal(asked.length, count);
    assert.equal(existsSync(installed), false);
  });

  await t.test("stable feed is mutable, its archive is immutable and outer builds are ignored", async () => {
    const outer = { builds: { "linux-x64": { file: "file-from-unsigned-metadata" }, release: "ignored" }, ...stable.feed };
    await bucket.put("tui/latest.json", JSON.stringify(outer, null, 2));
    await bucket.put(stable.platformFile, stable.bytes);
    const feedResponse = await h.fetch("/releases/tui/latest.json");
    assert.equal(feedResponse.headers.get("cache-control"), "no-store");
    await feedResponse.arrayBuffer();
    const archiveResponse = await h.fetch("/releases/" + stable.platformFile);
    assert.equal(archiveResponse.headers.get("cache-control"), "public, max-age=31536000, immutable");
    assert.equal(archiveResponse.headers.get("content-type"), "application/gzip");
    await archiveResponse.arrayBuffer();
    await succeeds(stableScript, stable.version);
    assert.match(readFileSync(installed, "utf8"), /# one/);
  });

  await t.test("guest beta and explicit beta use Monoid’s 404 upstream fallback for both feed and archive", async () => {
    upstream = new Map([
      ["tui/beta/latest.json", { status: 200, body: JSON.stringify(verifiedBeta.feed), headers: { "content-type": "application/json", "cache-control": "no-store" } }],
      [verifiedBeta.platformFile, { status: 200, body: new Uint8Array(verifiedBeta.bytes), headers: { "content-type": "application/gzip", "cache-control": "public, max-age=31536000, immutable" } }],
    ]);
    const start = asked.length;
    await succeeds(guestScript, verifiedBeta.version);
    await succeeds(betaScript, verifiedBeta.version);
    await succeeds(stableScript, verifiedBeta.version, { MONOID_TUI_CHANNEL: "beta" });
    assert.deepEqual(asked.slice(start), Array.from({ length: 3 }, () => ["tui/beta/latest.json", verifiedBeta.platformFile]).flat());
    await succeeds(betaScript, stable.version, { MONOID_TUI_CHANNEL: "stable" });
  });

  await t.test("a bad checksum preserves the binary and a same-version different SHA replaces it", async () => {
    assert.notEqual(upgrade.platformFile, stable.platformFile);
    const before = readFileSync(installed);
    await bucket.put("tui/latest.json", JSON.stringify(upgrade.feed));
    await bucket.put(upgrade.platformFile, stable.bytes);
    const bad = await run(stableScript);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /SHA-256 mismatch/);
    assert.deepEqual(readFileSync(installed), before);
    await bucket.put(upgrade.platformFile, upgrade.bytes);
    await succeeds(stableScript, upgrade.version);
    assert.match(readFileSync(installed, "utf8"), /# replacement/);
  });

  await t.test("missing, untrusted or invalid signatures are rejected before downloading and preserve the binary", async () => {
    const before = readFileSync(installed);
    const untrusted = fixture(dir, 72, "untrusted", generateKeyPairSync("ed25519"));
    const cases: Array<Record<string, unknown>> = [
      { ...upgrade.feed, signature: undefined },
      { ...upgrade.feed, signature: Buffer.alloc(64, 7).toString("base64") },
      untrusted.feed,
    ];
    for (const badFeed of cases) {
      await bucket.put("tui/latest.json", JSON.stringify(badFeed));
      const res = await h.fetch("/releases/tui/latest.json");
      assert.equal(res.status, 502);
      await res.arrayBuffer();
      const failed = await run(stableScript);
      assert.equal(failed.code, 1);
      assert.match(failed.stderr, /HTTP 502/);
      assert.deepEqual(readFileSync(installed), before);
    }
    // Upstream fallback also rejects tampered/untrusted feeds without ever downloading the archive.
    upstream = new Map([
      ["tui/beta/latest.json", { status: 200, body: JSON.stringify(untrusted.feed), headers: { "content-type": "application/json" } }],
      [untrusted.platformFile, { status: 200, body: new Uint8Array(untrusted.bytes), headers: { "content-type": "application/gzip" } }],
    ]);
    const start = asked.length;
    const failedUpstream = await run(betaScript);
    assert.equal(failedUpstream.code, 1);
    assert.match(failedUpstream.stderr, /HTTP 502/);
    assert.deepEqual(asked.slice(start), ["tui/beta/latest.json"]);
    assert.deepEqual(readFileSync(installed), before);
  });

  await t.test("HEAD on signed TUI feeds verifies signature and returns status/headers with empty body", async () => {
    await bucket.put("tui/latest.json", JSON.stringify(stable.feed));
    const headOk = await h.fetch("/releases/tui/latest.json", { method: "HEAD" });
    assert.equal(headOk.status, 200);
    assert.equal((await headOk.arrayBuffer()).byteLength, 0);
    await bucket.put("tui/latest.json", JSON.stringify({ ...stable.feed, signature: Buffer.alloc(64, 9).toString("base64") }));
    const headBad = await h.fetch("/releases/tui/latest.json", { method: "HEAD" });
    assert.equal(headBad.status, 502);
    assert.equal((await headBad.arrayBuffer()).byteLength, 0);
  });
});

test("an installer request to a moved guest is forwarded with its origin and channel", async (t) => {
  const seen: Array<{ url: string; origin?: string }> = [];
  const h = await harness({ origin: guest, betaOrigin: guestBeta, forwardTo: own, forwardSecret: secret, push: (req) => {
    seen.push({ url: req.url, origin: req.headers["x-stillfail-forwarded-origin"] });
    return { status: 200, body: "forwarded installer" };
  } });
  t.after(() => h.close());
  const got = await h.fetchBeta("/install-tui.sh?channel=stable");
  assert.equal(await got.text(), "forwarded installer");
  assert.deepEqual(seen, [{ url: own + "/install-tui.sh?channel=stable", origin: guestBeta }]);
});

test("TUI feed verifier enforces hybrid Ed25519 + ML-DSA-87 signatures when an ml-dsa-87 key is trusted", async (t) => {
  const { ml_dsa87 } = await import("@noble/post-quantum/ml-dsa.js");
  const dir = mkdtempSync(join(tmpdir(), "install-tui-pq-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const pqPair = ml_dsa87.keygen();
  const pqRawB64 = Buffer.from(pqPair.publicKey).toString("base64");
  const pqEntry = `ml-dsa-87:${pqRawB64}`;
  const pqId = keyId(pqEntry);

  const base = fixture(dir, 80, "pq-hybrid");
  const payload = Buffer.from(base.feed.release, "base64");
  const pqSigB64 = Buffer.from(ml_dsa87.sign(payload, pqPair.secretKey)).toString("base64");
  const dualFeed = {
    ...base.feed,
    signatures: [
      { alg: "ed25519", key: base.feed.key, sig: base.feed.signature },
      { alg: "ml-dsa-87", key: pqId, sig: pqSigB64 },
    ],
  };

  const h = await harness({
    origin: own,
    betaOrigin: beta,
    forwardSecret: secret,
    releaseKeys: `${releasePublicB64},${pqEntry}`,
  });
  t.after(() => h.close());
  const bucket = await h.mf.getR2Bucket("RELEASES", "api") as unknown as {
    put(key: string, value: string | Uint8Array): Promise<unknown>;
  };

  // 1. Dual-signed feed succeeds and preserves `signatures` in canonical response.
  await bucket.put("tui/latest.json", JSON.stringify(dualFeed));
  const okRes = await h.fetch("/releases/tui/latest.json");
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json() as { signatures?: Array<{ alg: string; key: string }> };
  assert.deepEqual(okBody.signatures?.map((s) => s.alg), ["ed25519", "ml-dsa-87"]);

  // 2. Ed25519-only feed (ML-DSA-87 stripped) MUST be rejected with 502.
  await bucket.put("tui/latest.json", JSON.stringify(base.feed));
  const strippedRes = await h.fetch("/releases/tui/latest.json");
  assert.equal(strippedRes.status, 502);
  await strippedRes.arrayBuffer();

  // 3. Tampered ML-DSA-87 signature MUST be rejected with 502 even with valid Ed25519.
  const badSig = Buffer.from(pqSigB64, "base64");
  badSig[0] = (badSig[0]! ^ 0xff) & 0xff;
  await bucket.put("tui/latest.json", JSON.stringify({
    ...dualFeed,
    signatures: [dualFeed.signatures[0], { alg: "ml-dsa-87", key: pqId, sig: badSig.toString("base64") }],
  }));
  const tamperedRes = await h.fetch("/releases/tui/latest.json");
  assert.equal(tamperedRes.status, 502);
  await tamperedRes.arrayBuffer();
});
