import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brotliDecompressSync } from "node:zlib";

test("the static build packs the web app once and leaves the other sites alone", () => {
  const build = readFileSync(new URL("../build-static.ts", import.meta.url), "utf8");
  assert.deepEqual(build.match(/(?:await )?packWeb\(.*\);/g), ['await packWeb(join(root, "dist", "cloud-web"));']);
});

test("the production packer compresses only the first frame and core files", async (t) => {
  const { packWeb } = await import("../pack-web.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-brotli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const core = ["assets/worker-Dh_7sT-2.js", "assets/sqlite3-DAa12a34.wasm", "assets/stillfail_iroh_wasm_bg-Bj3Ezp_1.wasm"];
  const app = ["mbui/app.js", "mbui/host.js", "mbui/stillfail_web.wasm"];
  const write = (name: string) => writeFileSync(join(dir, name), Buffer.from(name + "\0".repeat(4096)));
  mkdirSync(join(dir, "assets"));
  core.forEach(write);
  write("assets/worker.js");
  write("assets/main-Dh_7sT-2.js");
  await packWeb(dir); // A dry run has no app.
  mkdirSync(join(dir, "mbui"));
  app.forEach(write);
  write("mbui/pdf-worker.wasm");
  await packWeb(dir);
  const files = [...core, ...app];
  const copies = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".br"));
  assert.deepEqual(copies.map((name) => name.replaceAll("\\", "/")).sort(), files.map((file) => file + ".br").sort());
  for (const file of files) {
    const plain = readFileSync(join(dir, file));
    const br = readFileSync(join(dir, file + ".br"));
    assert.ok(br.length < plain.length);
    assert.deepEqual(brotliDecompressSync(br), plain);
  }
});
