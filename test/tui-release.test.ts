import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TUI_PLATFORMS, keyId, verifyTuiFeed, type TuiRelease } from "../shared/release-signed.ts";
import { doomedOf } from "../scripts/release-prune.ts";

const commit = "a".repeat(40);
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const raw = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");
const key = keyId(raw);
const trusted = new Map([[key, raw]]);
const env = { ...process.env, CI: "", RELEASE_SIGNING_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString() };

function words(build: number, hex = "a"): TuiRelease {
  const sha256 = hex.repeat(64);
  const version = `0.1.${build}`;
  const builds = Object.fromEntries(TUI_PLATFORMS.map((p) => [p, { file: `tui/monoid-tui-${version}-${sha256.slice(0, 16)}-${p}.tar.gz`, sha256, size: 50 }])) as TuiRelease["builds"];
  return { kind: "monoid-tui-release", build, version, commit, builds };
}

function envelope(release: TuiRelease) {
  const bytes = Buffer.from(JSON.stringify(release));
  return { build: release.build, version: release.version, commit, release: bytes.toString("base64"), signature: sign(null, bytes, privateKey).toString("base64"), key };
}

test("TUI archive metadata and local archives produce the same verified feed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-release-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "monoid-tui");
  const out = join(dir, "out");
  const meta = join(dir, "meta");
  const feed = join(dir, "latest.json");
  const local = join(dir, "local.json");
  writeFileSync(bin, "#!/bin/sh\nprintf 'monoid-tui 0.1.44\\n'\n", { mode: 0o755 });
  for (const platform of TUI_PLATFORMS) {
    execFileSync(process.execPath, ["scripts/tui-release.ts", "archive", "44", commit, platform, bin, out, meta], { env });
  }
  const files = TUI_PLATFORMS.map((platform) => join(meta, `${platform}.json`));
  execFileSync(process.execPath, ["scripts/tui-release.ts", "feed", "44", commit, feed, ...files], { env, stdio: "pipe" });
  const published = JSON.parse(readFileSync(feed, "utf8"));
  assert.deepEqual(Object.keys(published), ["version", "build", "commit", "release", "signature", "key"]);
  const signed = verifyTuiFeed(published, trusted);
  const archives = TUI_PLATFORMS.map((p) => `${p}=${join(out, signed.builds[p].file)}`);
  execFileSync(process.execPath, ["scripts/release-sign.ts", "tui", local, "--build", "44", "--commit", commit, ...archives], { env, stdio: "pipe" });
  assert.deepEqual(verifyTuiFeed(JSON.parse(readFileSync(local, "utf8")), trusted), signed);
  assert.equal(execFileSync("tar", ["-tzf", join(out, signed.builds["linux-x64"].file)], { encoding: "utf8" }), "monoid-tui\n");

  const modified = JSON.parse(readFileSync(files[0]!, "utf8"));
  writeFileSync(files[0]!, JSON.stringify({ ...modified, commit: "b".repeat(40) }));
  const mismatch = spawnSync(process.execPath, ["scripts/tui-release.ts", "feed", "44", commit, feed, ...files], { env, encoding: "utf8" });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stderr, /TUI build or commit does not match/);
  assert.deepEqual(JSON.parse(readFileSync(feed, "utf8")), published);
});

test("TUI signing refuses missing, duplicate, wrong-build and malformed platform metadata", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tui-release-invalid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, "latest.json");
  const metadata = (build: number) => Object.entries(words(build).builds).map(([p, b]) => `${p}=${b.file},${b.sha256},${b.size}`);
  const good = metadata(44);
  for (const given of [good.slice(1), [good[0]!, good[0]!, good[2]!], metadata(43), [...good.slice(0, 2), good[2]!.replace(/,50$/, ",0")]]) {
    const result = spawnSync(process.execPath, ["scripts/release-sign.ts", "tui", archive, "--build", "44", "--commit", commit,
      ...given.flatMap((entry) => ["--meta", entry])], { env });
    assert.ok(result.status === 1 || result.status === 2);
  }
  assert.throws(() => readFileSync(archive), { code: "ENOENT" });
});

test("TUI verifier rejects invalid signatures, metadata and signed platform entries", () => {
  const release = words(44);
  const feed = envelope(release);
  assert.deepEqual(verifyTuiFeed({ ...feed, builds: { fake: true } }, trusted), release);
  assert.throws(() => verifyTuiFeed({ ...feed, release: envelope(words(45)).release }, trusted), /signature/);
  assert.throws(() => verifyTuiFeed(feed, new Map()), /key/);
  assert.throws(() => verifyTuiFeed({ ...feed, build: 45 }, trusted), /metadata/);
  for (const patch of [{ sha256: "a".repeat(63) }, { sha256: "b".repeat(64) }, { size: 0 }, { size: 1.5 }, { file: release.builds["linux-arm64"].file }]) {
    const builds = { ...release.builds, "linux-x64": { ...release.builds["linux-x64"], ...patch } };
    assert.throws(() => verifyTuiFeed(envelope({ ...release, builds }), trusted), /linux-x64 build/);
  }
});

test("TUI pruning retains referenced, in-flight and five distinct versions and fails safe on either bad feed", () => {
  const files = (n: number, hash?: string) => Object.values(words(n, hash).builds).map((p) => p.file);
  const stable = files(7);
  const beta = files(10);
  const old = files(1);
  const obsoleteStable = files(7, "b");
  const inFlightOlderThanBeta = files(8);
  const feeds = {
    "tui/latest.json": JSON.stringify(envelope(words(7))),
    "tui/beta/latest.json": JSON.stringify(envelope(words(10))),
  };
  const keys = [...old, ...stable, ...obsoleteStable, ...inFlightOlderThanBeta, ...beta, ...[11, 12, 13, 14, 15].flatMap((n) => files(n)), ...files(15, "b")];
  // Same-version re-releases stay protected even without putAt timestamps until both channels move past that version.
  assert.deepEqual(doomedOf(keys, feeds, null, 3600), old);
  assert.deepEqual(doomedOf(keys, feeds, null, 3600, new Map([[obsoleteStable[0]!, 3500]])), old);
  const advancedFeeds = {
    "tui/latest.json": JSON.stringify(envelope(words(8))),
    "tui/beta/latest.json": JSON.stringify(envelope(words(10))),
  };
  assert.deepEqual(doomedOf(keys, advancedFeeds, null, 3600, new Map([[obsoleteStable[0]!, 3500]])), [...old, ...stable, ...obsoleteStable.slice(1)]);
  // Five versions include every platform and every same-version archive.
  const recent = [...[1, 2, 3, 4, 5, 6].flatMap((n) => files(n)), ...files(6, "b")];
  assert.deepEqual(doomedOf(recent, feeds, null, 3600), files(1));
  assert.deepEqual(doomedOf(keys, { ...feeds, "tui/latest.json": "broken" }, null, 3600), []);
  assert.deepEqual(doomedOf(keys, { ...feeds, "tui/beta/latest.json": JSON.stringify({ release: Buffer.from("{}").toString("base64") }) }, null, 3600), []);
  assert.deepEqual(doomedOf(keys, { "tui/latest.json": feeds["tui/latest.json"] }, null, 3600), []);
});
