// Standalone integration tests for host_upkeep contract binary (kept separate from integration.mjs).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const exec = promisify(execFile);
const binary = resolve(process.argv[2]);

function requireArchiveRs() {
  const given = process.env.ARCHIVE_RS ?? "";
  assert.ok(given !== "" && existsSync(given), `ARCHIVE_RS must point to an existing archive-rs binary (got: ${JSON.stringify(given)})`);
  return given;
}

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), "host-upkeep-extra-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("replica-heap-bounded: 96 MB export -> whole fold -> restore under 24 MiB ceiling", async (t) => {
  const root = await sandbox(t);
  const { stdout } = await exec(binary, ["copies-heap-bounded", root], { env: { ...process.env, TMPDIR: root }, timeout: 90000 });
  const diag = stdout.split(/\r?\n/).find((line) => line.includes("[heap-bounded]"));
  assert.ok(diag && /raw_bytes=96000000 /.test(diag), "expected 96 MB heap-bounded telemetry line");
  t.diagnostic(diag);
});

test("cold-public-roundtrip: public pack_workspace, restore_workspace, empty_workspace fail-closed, and Rust archive-rs interop", async (t) => {
  const root = await sandbox(t);
  const env = { ...process.env, TMPDIR: root };
  await exec(binary, ["cold-public-roundtrip", root], { env, timeout: 60000 });

  const archiveRs = requireArchiveRs();
  const data = join(root, "data");

  // 1) Rust archive-rs pack -> public host_upkeep::restore_workspace (with overlay)
  const rsRoom = join(data, "sessions", "chat", "c-rs2pion");
  const rsWs = join(rsRoom, "workspace");
  await mkdir(join(rsWs, "uploads"), { recursive: true });
  await writeFile(join(rsWs, "from-rust.txt"), "rust-packed-body");
  await writeFile(join(rsWs, "uploads", "u.txt"), "rust-upload");
  await exec(archiveRs, ["pack", rsRoom], { env, timeout: 30000 });
  assert.ok(existsSync(join(rsRoom, "workspace.tar.zst")), "archive-rs created workspace.tar.zst");
  await mkdir(join(rsWs, "uploads"), { recursive: true });
  await writeFile(join(rsWs, "uploads", "new.txt"), "rs-overlay");
  await exec(binary, ["cold-public-restore", data, rsRoom], { env, timeout: 30000 });
  assert.equal(await readFile(join(rsWs, "from-rust.txt"), "utf8"), "rust-packed-body");
  assert.equal(await readFile(join(rsWs, "uploads", "u.txt"), "utf8"), "rust-upload");
  assert.equal(await readFile(join(rsWs, "uploads", "new.txt"), "utf8"), "rs-overlay");
  assert.ok(!existsSync(join(rsRoom, "workspace.tar.zst")), "public restore removed archive");

  // 2) Public host_upkeep::pack_workspace -> Rust archive-rs restore (with overlay)
  const pRoom = join(data, "sessions", "chat", "c-pion2rs");
  const pWs = join(pRoom, "workspace");
  await mkdir(join(pWs, "uploads"), { recursive: true });
  await writeFile(join(pWs, "from-pion.txt"), "pion-packed-body");
  await writeFile(join(pWs, "uploads", "p.txt"), "pion-upload");
  await exec(binary, ["cold-public-pack", data, pWs], { env, timeout: 30000 });
  assert.ok(existsSync(join(pRoom, "workspace.tar.zst")), "public pack created workspace.tar.zst");
  await mkdir(join(pWs, "uploads"), { recursive: true });
  await writeFile(join(pWs, "uploads", "p-new.txt"), "pion-overlay");
  await exec(archiveRs, ["restore", pRoom], { env, timeout: 30000 });
  assert.equal(await readFile(join(pWs, "from-pion.txt"), "utf8"), "pion-packed-body");
  assert.equal(await readFile(join(pWs, "uploads", "p.txt"), "utf8"), "pion-upload");
  assert.equal(await readFile(join(pWs, "uploads", "p-new.txt"), "utf8"), "pion-overlay");
  assert.ok(!existsSync(join(pRoom, "workspace.tar.zst")), "archive-rs restore removed archive");
});
