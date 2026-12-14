import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("the app version covers each file name and body, independent of directory order and Brotli copies", async (t) => {
  const { appPackage } = await import("../web/build-assets.ts");
  const root = mkdtempSync(join(tmpdir(), "web-version-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = ["app.js", "host.js", "stillfail_web.wasm", "stillfail_web.mjs", "pion_host_bridge.mjs", "assets/math.gz"];
  const dir = join(root, "mbui");
  assert.equal(appPackage(dir)?.version, undefined);
  mkdirSync(join(dir, "assets"), { recursive: true });
  assert.equal(appPackage(dir)?.version, undefined);
  for (const file of files) writeFileSync(join(dir, file), file);
  const version = appPackage(dir)?.version;
  assert.ok(version);
  for (const file of files) {
    writeFileSync(join(dir, file), file + "!");
    assert.notEqual(appPackage(dir)?.version, version, file);
    writeFileSync(join(dir, file), file);
  }
  renameSync(join(dir, "assets/math.gz"), join(dir, "assets/other.gz"));
  assert.notEqual(appPackage(dir)?.version, version);
  rmSync(dir, { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  for (const file of files.reverse()) writeFileSync(join(dir, file), file);
  writeFileSync(join(dir, "app.js.br"), "compressed");
  assert.equal(appPackage(dir)?.version, version);
});

test("the import map gives each app module the package version and escapes its path", async (t) => {
  const { appPackage } = await import("../web/build-assets.ts");
  const dir = mkdtempSync(join(tmpdir(), "web-imports-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "app.js"), "script");
  assert.deepEqual(appPackage(dir)?.imports, {});
  for (const file of ["entry.mjs", "assets/a b.mjs", "assets/x#1.mjs", "entry.mjs.br", "app.wasm"]) writeFileSync(join(dir, file), file);
  const app = appPackage(dir)!;
  assert.deepEqual(app.imports, {
    "/mbui/assets/a%20b.mjs": "/mbui/assets/a%20b.mjs?b=" + app.version,
    "/mbui/assets/x%231.mjs": "/mbui/assets/x%231.mjs?b=" + app.version,
    "/mbui/entry.mjs": "/mbui/entry.mjs?b=" + app.version,
  });
  writeFileSync(join(dir, "app.wasm"), "new");
  const next = appPackage(dir)!;
  assert.notEqual(next.version, app.version);
  assert.equal(next.imports["/mbui/entry.mjs"], "/mbui/entry.mjs?b=" + next.version);
});

test("the cloud build runs the static packer after Vite writes the web app", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(pkg.scripts["build:cloud"], /--mode cloud\b.*&& node cloud\/build-static\.ts$/);
});
