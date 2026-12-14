import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const helper = "scripts/share-stripped-tests.mjs";
test("a change to the test preload alone runs both suites", () => {
  const plan = execFileSync("bash", ["scripts/plan.sh"], { input: helper + "\n", encoding: "utf8" });
  assert.match(plan, /^core_tests=true$/m);
  assert.match(plan, /^station_tests=true$/m);
});

// Observe the result of the preload through the next hook in the chain.
const observe = `
  import { registerHooks } from "node:module";
  import assert from "node:assert/strict";
  const formats = new Map();
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    formats.set(url, loaded.format);
    return loaded;
  } });
  async function check(name, value, format) {
    const url = new URL("../src/" + name + ".ts", import.meta.url).href;
    const mod = await import(url);
    assert.equal(mod.value, value);
    assert.equal(formats.get(url), format);
    if (format === "module") assert.ok(mod.stack.includes(url + ":2:"), mod.stack);
  }
`;

const skip = process.platform !== "linux" || !process.versions.node.startsWith("24.");
for (const core of [true, false]) {
  const suite = core ? "client/core-ts" : "station";
  test(suite + " shares only matching text and keeps Node errors in the original file", { skip }, t => {
    const root = mkdtempSync(join(tmpdir(), "strip-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, suite);
    for (const dir of ["scripts", "shared", "client/i18n", suite + "/src", suite + "/test", "tmp"]) {
      mkdirSync(join(root, dir), { recursive: true });
    }
    copyFileSync(helper, join(root, helper));
    for (const f of ["run-files.mjs", "setup-env.mjs", ...(core ? [] : ["left-running.ts", "pion-pinned.ts"])]) {
      copyFileSync(join(suite, "test", f), join(cwd, "test", f));
    }
    const write = (file: string, text: string) => writeFileSync(join(cwd, file), text);
    write("package.json", '{"type":"module"}');
    for (const name of ["same", "twin", "changed", "damaged"]) {
      write("src/" + name + ".ts", "export const value: number = 1;\nexport const stack = new Error().stack;");
    }
    const native = observe + 'await check("same", 1, "module-typescript");';
    write("test/grandchild.mjs", native);
    const shared = observe + `
      import { test } from "node:test";
      test("independent process", async () => {
        await check("same", 1, "module");
        await check("twin", 1, "module");
        console.log("child pid", process.pid);
      });
    `;
    write("test/first.test.ts", shared);
    write("test/second.test.ts", shared + `
      import { execFileSync } from "node:child_process";
      import { chmodSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      test("changes, damage and misses use Node", async () => {
        writeFileSync("src/changed.ts", "export const value: number = 2;");
        await check("changed", 2, "module-typescript");
        writeFileSync("src/late.ts", "export const value: number = 3;");
        await check("late", 3, "module-typescript");
        const dir = new URL(process.execArgv.find(a => a.includes("share-stripped-tests.mjs?"))).searchParams.get("dir");
        const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
        const file = join(dir, index[new URL("../src/damaged.ts", import.meta.url).href][1]);
        chmodSync(file, 0o600);
        writeFileSync(file, "export const value = 99;");
        await check("damaged", 1, "module-typescript");
        execFileSync(process.execPath, [...process.execArgv, "test/grandchild.mjs"]);
      });
    `);
    const run = (files: string[], actions = "true", slice = core ? "2/3" : "7/8") => {
      const result = spawnSync(process.execPath, ["./test/run-files.mjs", ...files], {
        cwd, encoding: "utf8",
        env: {
          PATH: process.env.PATH, TMPDIR: join(root, "tmp"), GITHUB_ACTIONS: actions,
          ...(core ? { STILLFAIL_CHECK_PART: "core-tests", STILLFAIL_CORE_SHARD: slice, CORE_SLICE: slice }
            : { STILLFAIL_CHECK_PART: "station-tests", STILLFAIL_STATION_SHARD: slice, STATION_SLICE: slice }),
        },
      });
      assert.ifError(result.error);
      assert.deepEqual(readdirSync(join(root, "tmp")), []);
      assert.doesNotMatch(result.stdout, /^\[timing\] strip /m);
      const reports = result.stderr.split("\n").filter(line => line.startsWith("[timing] strip "));
      return { status: result.status, log: result.stdout + result.stderr, reports };
    };
    const ok = run(["test/first.test.ts", "test/second.test.ts"], "true", "9/10");
    assert.equal(ok.status, 0, ok.log);
    assert.match(ok.reports.join("\n"), /^\[timing\] strip modules=[1-9]\d* prepare_ms=\d+\.\d$/);
    assert.equal(new Set(ok.log.match(/child pid \d+/g)).size, 2, ok.log);
    write("test/native.test.ts", native);
    write("test/another.test.ts", native);
    const invalid = run(["test/native.test.ts", "test/another.test.ts"], "true", "4/4");
    assert.equal(invalid.status, 0, invalid.log);
    assert.deepEqual(invalid.reports, ["[timing] strip native fallback"]);
    write("src/broken.ts", "const n: number = 1;\nconst bad: number = ;");
    write("src/throws.ts", 'import assert from "node:assert/strict";\nconst n: number = 1;\nassert.equal(n, 2);');
    write("test/syntax.test.ts", 'import "../src/broken.ts";');
    write("test/fail.test.ts", observe + `
      await check("same", 1, process.env.GITHUB_ACTIONS === "true" ? "module" : "module-typescript");
      await import("../src/throws.ts");
    `);
    for (const actions of ["false", "true"]) {
      const bad = run(["test/syntax.test.ts", "test/fail.test.ts"], actions);
      assert.equal(bad.status, 1, bad.log);
      if (actions === "false") assert.deepEqual(bad.reports, []);
      assert.match(bad.log, /broken\.ts:2\b/);
      assert.match(bad.log, /ERR_INVALID_TYPESCRIPT_SYNTAX/);
      assert.match(bad.log, /throws\.ts:3\b/);
      assert.match(bad.log, /ERR_ASSERTION/);
    }
  });
}
