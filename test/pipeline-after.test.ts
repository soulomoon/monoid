import assert from "node:assert/strict";
import test from "node:test";
import { jobsOf, released } from "../scripts/ci-time.ts";

// pipeline-after.yml's release-prune runs as release-prune did inside the pipeline: once a put or tui-put succeeded.
test("released: a succeeded put, put-* or tui-put, nothing else", () => {
  const job = (name: string, conclusion: string | null) => ({ name, conclusion });
  assert.equal(released([job("put", "success"), job("tui-put", "skipped")]), true);
  assert.equal(released([job("put", "skipped"), job("tui-put", "success")]), true);
  assert.equal(released([job("put", "failure"), job("tui-put", "skipped"), job("static", "success")]), false);
  assert.equal(released([job("put", "cancelled")]), false);
  assert.equal(released([job("output", "success"), job("puts", "success")]), false);
  // each part's own put (pipeline.yml's put-*): one succeeded is a release out, whatever the others did
  assert.equal(released([job("put-station", "failure"), job("put-android", "success"), job("put-mac", "skipped")]), true);
  assert.equal(released([job("put-win", "cancelled"), job("put-win-arm64", "skipped"), job("tui-put", "skipped")]), false);
  assert.equal(released([]), false);
});

test("jobsOf: reads every page of an attempt's jobs, one call per 100", () => {
  const paths: string[] = [];
  const pages = [Array.from({ length: 100 }, (_, i) => ({ name: `j${i}`, conclusion: "success" })), [{ name: "put", conclusion: "success" }]];
  const get = <T,>(path: string) => {
    paths.push(path);
    return { jobs: pages[paths.length - 1] ?? [] } as T;
  };
  const jobs = jobsOf("123", 2, get);
  assert.equal(jobs.length, 101);
  assert.equal(released(jobs), true);
  assert.deepEqual(paths.map((p) => p.replace(/^repos\/[^/]+\/[^/]+\//, "")), [
    "actions/runs/123/attempts/2/jobs?per_page=100&page=1",
    "actions/runs/123/attempts/2/jobs?per_page=100&page=2",
  ]);
});
