// The workspace's connect directory between two Pion hosts (host_upkeep connect_directory.pion, host_sessions
// connect_claims.pion; station/src/connects/directory.ts): alpha runs a connect; beta, which runs none, answers its
// overview at once as it starts and has alpha's connect in its `connectDirectory` from alpha itself, by the fence it runs
// off its actor's thread all the same. Under scripts/native.ts run (mesh runner), as copies-handoff.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setupRetireHarness, skip, given, pair, http } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a station with no connect of its own serves its overview at once and has the workspace's connects from the others", { skip, timeout: 120_000 }, async () => {
  // (alpha's connect turned off: nothing dials Slack, it is claimed all the same)
  const withConnect = { language: "en", connects: [{ id: "cl", kind: "slack", enabled: false, name: "Mock Bot", slack: { botToken: "xoxb-mock", appToken: "xapp-mock" }, bind: { runtime: "claude" } }] };
  const without = { language: "en", connects: [] };
  const { a, stations } = await pair(["alpha", "beta"], [withConnect, without]);
  const [alpha, beta] = stations;
  const both = () => `alpha: ${alpha.err()}\nbeta: ${beta.err()}`;
  // (beta's overview answered at once, never "the station is starting" while it fences)
  const first = await http(beta.door, "/admin-api/overview");
  assert.equal(first.status, 200, first.text);
  const shown = await given("alpha's connect in beta's directory", async () => {
    const o = await http(beta.door, "/admin-api/overview");
    const c = (o.json?.connectDirectory ?? []).find((x: any) => x?.id === "cl" && x?.origin === a.id);
    return c === undefined ? null : c;
  }, both, 60_000);
  assert.deepEqual([shown.holder, shown.local, shown.kind, shown.name], [a.id, `cl@${a.id}`, "slack", "Mock Bot"]);
  assert.ok(!JSON.stringify(shown).includes("xoxb-mock") && !JSON.stringify(shown).includes("xapp-mock"), "no secret in it");
});
