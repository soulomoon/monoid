import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRepo, checkStationHostVerifyCalls, extractReleaseKeys } from "../scripts/pq-release-guard.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("pq-release-guard", () => {
  test("passes cleanly on the current repository", () => {
    const res = checkRepo(root);
    assert.deepEqual(res.violations, []);
    assert.ok(res.checked >= 5);
  });

  test("extracts RELEASE_KEYS across TypeScript, Pion, and Rust syntax while ignoring comments", () => {
    const ts = `export const RELEASE_KEYS: readonly string[] = [\n  // "ignored"\n  "abc",\n  "ml-dsa-87:def",\n];`;
    assert.deepEqual(extractReleaseKeys(ts)?.keys, ["abc", "ml-dsa-87:def"]);
    const rs = `pub const RELEASE_KEYS: &[&str] = &[\n  // "ignored"\n  "abc",\n];`;
    assert.deepEqual(extractReleaseKeys(rs)?.keys, ["abc"]);
    const pion = `pub let RELEASE_KEYS : Array[String] = ["abc", "def"]`;
    assert.deepEqual(extractReleaseKeys(pion)?.keys, ["abc", "def"]);
  });

  test("catches unwired station_cli::verify_feed / verify_rescue_feed / earlier_in calls", () => {
    const bad = [
      `fn f() {`,
      `  let a = station_cli::verify_feed(feed, trusted)`,
      `  let b = station_cli::verify_rescue_feed(`,
      `    manifest,`,
      `    trusted,`,
      `  )`,
      `  let c = station_cli::earlier_in(feed, trusted)`,
      `}`,
    ].join("\n");
    const v = checkStationHostVerifyCalls("pion/station-host/fake.pion", bad);
    assert.equal(v.length, 3);
    assert.deepEqual(v.map((x) => x.line), [2, 3, 7]);
  });

  test("allows calls that wire verify_fn= and ignores comments", () => {
    const ok = [
      `// station_cli::verify_feed(feed, trusted)`,
      `let a = station_cli::verify_feed(feed, trusted, verify_fn=Some(host_mesh::verify_release_signature))`,
      `let b = station_cli::verify_rescue_feed(manifest, trusted, verify_fn=Some(host_mesh::verify_release_signature))`,
      `let c = station_cli::earlier_in(feed, trusted, verify_fn=Some(host_mesh::verify_release_signature))`,
    ].join("\n");
    assert.deepEqual(checkStationHostVerifyCalls("pion/station-host/ok.pion", ok), []);
  });
});
