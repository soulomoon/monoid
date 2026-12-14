import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BLACKBOX_DEFAULT_WEIGHT_MS,
  BLACKBOX_HEAVY_WEIGHTS_MS,
  buildBlackboxChildEnv,
  casesOf,
  parseArgs,
  selectBlackboxShard,
  verifyBlackboxManifestResults,
} from "./run-node-http-blackbox.mjs";

function withTempManifest(obj, fn) {
  const dir = mkdtempSync(join(tmpdir(), "bb-manifest-test-"));
  const mf = join(dir, "blackbox-suites.json");
  try {
    writeFileSync(mf, typeof obj === "string" ? obj : JSON.stringify(obj), "utf8");
    return fn(mf);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("verifyBlackboxManifestResults rejects cited test_name that never executed even when another test in the same suite passed", () => {
  const suite = "pion/station-host/tests/e2e/blackbox-http-demo.test.ts";
  withTempManifest(
    {
      schema_version: 1,
      suites: [
        {
          ts_file: "station/test/demo.test.ts",
          suite_file: suite,
          test_names: ["bb: never executed branch"],
          status: "ported_new",
        },
      ],
    },
    (manifestPath) => {
      const res = verifyBlackboxManifestResults(
        [
          {
            suite,
            ok: true,
            passed: ["bb: other passing case"],
            failed: [],
            skipped: 0,
          },
        ],
        { manifestPath, checkAll: false },
      );
      assert.equal(res.ok, false);
      assert.equal(res.checkedSuites, 1);
      assert.equal(res.checkedTests, 1);
      assert.ok(
        res.errors.some((e) => e.includes("bb: never executed branch") && e.includes(suite)),
        `expected missing executed test error, got: ${JSON.stringify(res.errors)}`,
      );
    },
  );
});

test("verifyBlackboxManifestResults passes when all cited test_names and suite_name ran and passed", () => {
  const suite = "pion/station-host/tests/e2e/blackbox-http-demo.test.ts";
  withTempManifest(
    {
      schema_version: 1,
      suites: [
        {
          ts_file: "station/test/a.test.ts",
          suite_file: suite,
          test_names: ["bb: case one", "bb: case two"],
          status: "ported_new",
        },
        {
          ts_file: "station/test/b.test.ts",
          suite_file: suite,
          suite_name: "bb: case three",
          status: "partial",
          missing_assertions: ["edge"],
        },
      ],
    },
    (manifestPath) => {
      const res = verifyBlackboxManifestResults(
        [
          {
            suite,
            ok: true,
            passed: ["bb: case one", "bb: case two", "bb: case three"],
            failed: [],
            skipped: 0,
          },
        ],
        { manifestPath, checkAll: true },
      );
      assert.equal(res.ok, true);
      assert.equal(res.checkedSuites, 1);
      assert.equal(res.checkedTests, 3);
      assert.deepEqual(res.errors, []);
    },
  );
});

test("verifyBlackboxManifestResults skips unrun suites on shard/filter runs (checkAll=false) and rejects them on full runs (checkAll=true)", () => {
  const ranSuite = "pion/station-host/tests/e2e/blackbox-http-ran.test.ts";
  const otherSuite = "pion/station-host/tests/e2e/blackbox-http-other.test.ts";
  withTempManifest(
    {
      schema_version: 1,
      suites: [
        { ts_file: "station/test/a.test.ts", suite_file: ranSuite, test_names: ["bb: ran"], status: "ported_new" },
        { ts_file: "station/test/b.test.ts", suite_file: otherSuite, test_names: ["bb: other"], status: "ported_new" },
      ],
    },
    (manifestPath) => {
      const results = [{ suite: ranSuite, ok: true, passed: ["bb: ran"], failed: [], skipped: 0 }];
      const sharded = verifyBlackboxManifestResults(results, { manifestPath, checkAll: false });
      assert.equal(sharded.ok, true);
      assert.equal(sharded.checkedSuites, 1);

      const full = verifyBlackboxManifestResults(results, { manifestPath, checkAll: true });
      assert.equal(full.ok, false);
      assert.ok(full.errors.some((e) => e.includes(otherSuite) && e.includes("not executed in full blackbox run")));
    },
  );
});

test("verifyBlackboxManifestResults checks a Node test file split over several suite files case by case, each in its own suite", () => {
  const first = "pion/station-host/tests/e2e/blackbox-http-split.test.ts";
  const second = "pion/station-host/tests/e2e/blackbox-http-split-back.test.ts";
  withTempManifest(
    {
      schema_version: 1,
      suites: [
        { ts_file: "station/test/split.test.ts", suite_file: first, test_names: ["bb: one", "bb: two"], status: "partial", missing_assertions: ["m"] },
        { ts_file: "station/test/split.test.ts", suite_file: second, test_names: ["bb: back"], status: "partial", missing_assertions: ["m"] },
      ],
    },
    (manifestPath) => {
      const one = { suite: first, ok: true, passed: ["bb: one", "bb: two"], failed: [], skipped: 0 };
      const sharded = verifyBlackboxManifestResults([one], { manifestPath, checkAll: false });
      assert.equal(sharded.ok, true, sharded.errors.join("\n"));
      assert.equal(sharded.checkedTests, 2);
      const cut = { suite: second, ok: false, passed: [], failed: [], skipped: 0, timedOut: true };
      const both = verifyBlackboxManifestResults([one, cut], { manifestPath, checkAll: true });
      assert.equal(both.ok, false);
      assert.deepEqual(both.errors.length, 1);
      assert.ok(both.errors[0].includes('"bb: back"') && both.errors[0].includes(second), both.errors[0]);
      const whole = verifyBlackboxManifestResults([one, { ...cut, ok: true, passed: ["bb: back"], timedOut: false }], { manifestPath, checkAll: true });
      assert.equal(whole.ok, true, whole.errors.join("\n"));
      assert.equal(whole.checkedSuites, 2);
    },
  );
});

test("verifyBlackboxManifestResults handles empty manifest and rejects invalid JSON", () => {
  withTempManifest({ schema_version: 1, suites: [] }, (manifestPath) => {
    const res = verifyBlackboxManifestResults([], { manifestPath, checkAll: true });
    assert.equal(res.ok, true);
    assert.equal(res.checkedSuites, 0);
    assert.equal(res.checkedTests, 0);
  });
  withTempManifest("{not-valid-json", (manifestPath) => {
    const res = verifyBlackboxManifestResults([], { manifestPath, checkAll: true });
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.includes("invalid JSON")));
  });
});

test("buildBlackboxChildEnv defaults STILLFAIL_PION_READER to stationBin unless explicitly set", () => {
  const withoutExplicit = buildBlackboxChildEnv(
    { PATH: "/usr/bin" },
    { stationBin: "/tmp/station", meshNative: "/tmp/mesh.node", runnerBin: "/tmp/runner" },
  );
  assert.equal(withoutExplicit.STILLFAIL_MB_STATION_BIN, "/tmp/station");
  assert.equal(withoutExplicit.STILLFAIL_MESH_NATIVE, "/tmp/mesh.node");
  assert.equal(withoutExplicit.STILLFAIL_RUNNER, "/tmp/runner");
  assert.equal(withoutExplicit.STILLFAIL_PION_READER, "/tmp/station");

  const withBlank = buildBlackboxChildEnv(
    { PATH: "/usr/bin", STILLFAIL_PION_READER: "   " },
    { stationBin: "/tmp/station", meshNative: "/tmp/mesh.node", runnerBin: "/tmp/runner" },
  );
  assert.equal(withBlank.STILLFAIL_PION_READER, "/tmp/station");

  const withExplicit = buildBlackboxChildEnv(
    { PATH: "/usr/bin", STILLFAIL_PION_READER: " /custom/stillfail-pion " },
    { stationBin: "/tmp/station", meshNative: "/tmp/mesh.node", runnerBin: "/tmp/runner" },
  );
  assert.equal(withExplicit.STILLFAIL_PION_READER, "/custom/stillfail-pion");
});

test("selectBlackboxShard partitions suites disjointly with LPT weight balance and descending execution order", () => {
  const suites = [
    "/tmp/blackbox-http-a.test.ts",
    "/tmp/blackbox-http-b.test.ts",
    "/tmp/blackbox-http-c.test.ts",
    "/tmp/blackbox-http-d.test.ts",
    "/tmp/blackbox-http-e.test.ts",
    "/tmp/blackbox-http-f.test.ts",
  ];
  const weights = {
    "blackbox-http-a.test.ts": 30000,
    "blackbox-http-c.test.ts": 20000,
    "blackbox-http-e.test.ts": 15000,
  };

  // Unsharded run schedules heaviest suites first with deterministic basename tie-break.
  assert.deepEqual(
    selectBlackboxShard(suites, null, weights).map((p) => basename(p)),
    [
      "blackbox-http-a.test.ts",
      "blackbox-http-c.test.ts",
      "blackbox-http-e.test.ts",
      "blackbox-http-b.test.ts",
      "blackbox-http-d.test.ts",
      "blackbox-http-f.test.ts",
    ],
  );

  // 2-shard LPT separates heavy suites that previously landed on even indices (a, c, e) into opposite shards.
  const s0 = selectBlackboxShard(suites, { index: 0, total: 2 }, weights);
  const s1 = selectBlackboxShard(suites, { index: 1, total: 2 }, weights);
  assert.deepEqual(
    s0.map((p) => basename(p)),
    ["blackbox-http-a.test.ts", "blackbox-http-b.test.ts", "blackbox-http-d.test.ts"],
  );
  assert.deepEqual(
    s1.map((p) => basename(p)),
    ["blackbox-http-c.test.ts", "blackbox-http-e.test.ts", "blackbox-http-f.test.ts"],
  );

  // 3-shard partition is also complete and disjoint.
  const union3 = [0, 1, 2].flatMap((index) => selectBlackboxShard(suites, { index, total: 3 }, weights));
  assert.equal(union3.length, suites.length);
  assert.deepEqual([...new Set(union3)].sort(), [...suites].sort());

  // Large shard.total > suites.length allocates O(suites.length) bins and preserves empty-shard behavior.
  assert.deepEqual(
    selectBlackboxShard(suites, { index: 0, total: 1_000_000 }, weights).map((p) => basename(p)),
    ["blackbox-http-a.test.ts"],
  );
  assert.deepEqual(selectBlackboxShard(suites, { index: suites.length, total: 1_000_000 }, weights), []);
  assert.deepEqual(selectBlackboxShard(suites, { index: 999_999, total: 1_000_000 }, weights), []);
});

test("selectBlackboxShard covers every blackbox-http-*.test.ts suite on disk once across 0/2 and 1/2", () => {
  const e2eDir = join(dirname(fileURLToPath(import.meta.url)), "e2e");
  const allSuites = readdirSync(e2eDir)
    .filter((f) => f.startsWith("blackbox-http-") && f.endsWith(".test.ts"))
    .sort()
    .map((f) => join(e2eDir, f));

  const s0 = selectBlackboxShard(allSuites, { index: 0, total: 2 });
  const s1 = selectBlackboxShard(allSuites, { index: 1, total: 2 });
  assert.equal(s0.length + s1.length, allSuites.length);
  assert.deepEqual([...new Set([...s0, ...s1])].sort(), allSuites);

  const loadOf = (list) =>
    list.reduce((sum, p) => sum + (BLACKBOX_HEAVY_WEIGHTS_MS[basename(p)] ?? BLACKBOX_DEFAULT_WEIGHT_MS), 0);
  const diff = Math.abs(loadOf(s0) - loadOf(s1));
  assert.ok(diff <= BLACKBOX_DEFAULT_WEIGHT_MS * 2, `expected balanced 2-shard loads, got diff=${diff}ms`);
});

test("selectBlackboxShard covers every blackbox-http-*.test.ts suite on disk once across 0/3, 1/3 and 2/3", () => {
  const e2eDir = join(dirname(fileURLToPath(import.meta.url)), "e2e");
  const allSuites = readdirSync(e2eDir)
    .filter((f) => f.startsWith("blackbox-http-") && f.endsWith(".test.ts"))
    .sort()
    .map((f) => join(e2eDir, f));

  const shards = [0, 1, 2].map((index) => selectBlackboxShard(allSuites, { index, total: 3 }));
  assert.equal(shards.reduce((n, s) => n + s.length, 0), allSuites.length);
  assert.deepEqual([...new Set(shards.flat())].sort(), allSuites);

  const loads = shards.map((list) =>
    list.reduce((sum, p) => sum + (BLACKBOX_HEAVY_WEIGHTS_MS[basename(p)] ?? BLACKBOX_DEFAULT_WEIGHT_MS), 0));
  const diff = Math.max(...loads) - Math.min(...loads);
  assert.ok(diff <= BLACKBOX_DEFAULT_WEIGHT_MS * 2, `expected balanced 3-shard loads, got ${loads.join("/")}ms`);
});

test("casesOf maps each passed case to the Node test files (and cases) the manifest says it stands for, none else", () => {
  const suite = "pion/station-host/tests/e2e/blackbox-http-x.test.ts";
  const entries = [
    { ts_file: "station/test/a.test.ts", suite_file: suite, status: "ported_new", test_names: ["bb: one"], node_cases: { "bb: one": ["n1", "n2"] } },
    { ts_file: "station/test/b.test.ts", suite_file: suite, status: "partial", test_names: ["bb: one", "bb: two"], missing_assertions: ["x"] },
    { ts_file: "station/test/c.test.ts", suite_file: "pion/station-host/tests/e2e/blackbox-http-y.test.ts", status: "ported_new", test_names: ["bb: one"] },
  ];
  const got = casesOf({ suite, passed: ["bb: one", "bb: two", "bb: three"] }, entries);
  assert.deepEqual(got, [
    { test: "bb: one", node_tests: [
      { ts_file: "station/test/a.test.ts", status: "ported_new", node_cases: ["n1", "n2"] },
      { ts_file: "station/test/b.test.ts", status: "partial", node_cases: [] },
    ] },
    { test: "bb: two", node_tests: [{ ts_file: "station/test/b.test.ts", status: "partial", node_cases: [] }] },
    { test: "bb: three", node_tests: [] },
  ]);
});

test("--json alone prints the run on stdout; --json <path> writes it there and keeps the summary", () => {
  assert.deepEqual([parseArgs(["--json"]).jsonOut, parseArgs(["--json"]).jsonPath], [true, ""]);
  const p = parseArgs(["--json", "/tmp/r.json", "--shard", "1/2"]);
  assert.deepEqual([p.jsonOut, p.jsonPath, p.shard], [false, "/tmp/r.json", { index: 1, total: 2 }]);
  assert.equal(parseArgs(["--json=/tmp/x.json"]).jsonPath, "/tmp/x.json");
  const q = parseArgs(["--json", "--shard", "0/2"]);
  assert.deepEqual([q.jsonOut, q.jsonPath], [true, ""]);
});
