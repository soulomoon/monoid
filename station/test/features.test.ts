// The station's `beta` features (src/features.ts): on as the station is updated on the test channel (config.json's
// `updateChannel`, else the CHANNEL its installer wrote), off on stable, nothing said over it; the overview's `features`
// says those on.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { FeatureSpec } from "../../client/core-ts/src/features.ts";
import { GRADUATED_SAID, stationFeature, stationFeatures } from "../src/features.ts";

const REGISTRY: Record<string, FeatureSpec> = {
  board: { stage: "experimental" },
  selectionIntent: { stage: "experimental" },
  sampleBeta: { stage: "beta", station: true },
};

/// An app directory whose installer wrote `channel` (none: an install from before channels).
function app(channel: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), "features-"));
  if (channel !== null) writeFileSync(join(dir, "CHANNEL"), channel);
  return dir;
}

test("a_beta_feature_follows_the_station_s_channel", () => {
  const beta = app("beta");
  const stable = app("stable");
  const before = app(null);
  assert.equal(stationFeature("sampleBeta" as never, {}, beta, REGISTRY), true);
  assert.equal(stationFeature("sampleBeta" as never, {}, stable, REGISTRY), false);
  // an install from before channels is stable
  assert.equal(stationFeature("sampleBeta" as never, {}, before, REGISTRY), false);
  // config.json's updateChannel said over what the installer wrote
  assert.equal(stationFeature("sampleBeta" as never, { updateChannel: "beta" }, stable, REGISTRY), true);
  assert.equal(stationFeature("sampleBeta" as never, { updateChannel: "stable" }, beta, REGISTRY), false);
  // what is no station's beta feature is never one here
  assert.equal(stationFeature("board", {}, beta, REGISTRY), false);
  assert.equal(stationFeature("selectionIntent", { updateChannel: "beta" }, beta, REGISTRY), false);
});

test("the_overview_says_what_is_on_and_graduated_features_on_every_channel", () => {
  const beta = app("beta");
  const stable = app("stable");
  const before = app(null);
  assert.deepEqual(GRADUATED_SAID, ["terminal", "projects", "stationMove"]);
  assert.deepEqual(stationFeatures({}, beta), ["stationBackupSlowTiming", "terminal", "projects", "stationMove"]);
  assert.deepEqual(stationFeatures({}, stable), ["terminal", "projects", "stationMove"]);
  assert.deepEqual(stationFeatures({}, before), ["terminal", "projects", "stationMove"]);
  assert.deepEqual(stationFeatures({ updateChannel: "beta" }, stable), ["stationBackupSlowTiming", "terminal", "projects", "stationMove"]);
  assert.deepEqual(stationFeatures({}, beta, REGISTRY), ["sampleBeta", "terminal", "projects", "stationMove"]);
  assert.deepEqual(stationFeatures({}, stable, REGISTRY), ["terminal", "projects", "stationMove"]);
});
