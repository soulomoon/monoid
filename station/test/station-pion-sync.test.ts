import assert from "node:assert/strict";
import { test } from "node:test";
import { judge, requiresPionSync } from "../../scripts/station-pion-sync.ts";

test("station-pion-sync: control-plane host modules remain strictly enforced", () => {
  const mustSync = [
    "station/src/main.ts",
    "station/src/mesh/front.ts",
    "station/src/mesh/peer.ts",
    "station/src/cloud/state.ts",
    "station/src/api/routes.ts",
    "station/src/vault/secrets.ts",
    "station/src/accounts/module.ts",
    "station/src/ops/config.ts",
    "station/src/ops/health.ts",
    "station/src/devices/connect.ts",
    "station/src/screens/hub.ts",
    "station/src/browser/chrome.ts",
    "station/src/jobs/preview.ts",
    "station/src/jobs/load.ts",
    "station/src/projects/store.ts",
    "station/src/share/memory.ts",
    "station/src/replica/backup.ts",
    "station/src/rescue/wire.ts",
    // Thin 11-runtime wire drivers stay enforced.
    "station/src/agents/claude.ts",
    "station/src/agents/codex.ts",
    "station/src/agents/cursor.ts",
    "station/src/agents/copilot.ts",
    "station/src/agents/runner.ts",
    // Host-side session & jobs/remote control plane stays strictly enforced.
    "station/src/sessions/actor.ts",
    "station/src/sessions/hub.ts",
    "station/src/sessions/chat.ts",
    "station/src/sessions/archive.ts",
    "station/src/sessions/mb-actor.ts",
    "station/src/sessions/live.ts",
    "station/src/jobs/jobs.ts",
    "station/src/jobs/remote.ts",
    "station/src/jobs/dirsync.ts",
    "station/src/agents/mb-program.ts",
    "station/src/agents/mb-agents.ts",
    "station/src/agents/own-process.ts",
  ];
  for (const p of mustSync) {
    assert.equal(requiresPionSync(p), true, `expected ${p} to require pion/station-main sync`);
  }
  const fail = judge(["station/src/mesh/front.ts"], ["feat(station): tweak front"]);
  assert.equal(fail.ok, false);
  assert.deepEqual(fail.requiring, ["station/src/mesh/front.ts"]);

  const okWithPion = judge(
    ["station/src/mesh/front.ts", "pion/station-main/packages/station_mesh/src/serve.pion"],
    ["feat(station): tweak front"],
  );
  assert.equal(okWithPion.ok, true);
});

test("station-pion-sync: pure --builder / worker wrapper modules are precisely exempted", () => {
  const offloaded = [
    "station/src/sessions/live-locator.ts",
    "station/src/sessions/live-location-protocol.ts",
    "station/src/sessions/packed-mb.ts",
    "station/src/sessions/footprint.ts",
    "station/src/sessions/conversation-backfill.ts",
    "station/src/jobs/admit.ts",
    "station/src/jobs/process-jobs-builder.ts",
    "station/src/read/pool.ts",
    "station/src/ops/heap.ts",
    "station/src/ops/cpu-profile.ts",
    "station/src/mesh/front.test.ts",
  ];
  for (const p of offloaded) {
    assert.equal(requiresPionSync(p), false, `expected offloaded worker module ${p} to be exempt`);
  }
  const okExempt = judge(["station/src/jobs/admit.ts", "station/src/sessions/packed-mb.ts"], ["refactor(station): clean worker glue"]);
  assert.equal(okExempt.ok, true);
  assert.deepEqual(okExempt.requiring, []);
});
