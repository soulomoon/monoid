// The workspace's connect directory between two Pion hosts (host_upkeep connect_directory.pion, host_sessions
// connect_claims.pion; station/src/connects/directory.ts): alpha runs a connect; beta, which runs none, answers its
// overview at once as it starts and has alpha's connect in its `connectDirectory` from alpha itself, by the fence it runs
// off its actor's thread all the same; holder-down takeover/fence-yield, fail-open solo fence, drain, and moving-409
// guards verified live over real loopback iroh. Under scripts/native.ts run (mesh runner), as copies-handoff.test.ts.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setupRetireHarness, skip, given, pair, http, readJson } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a station with no connect of its own serves its overview at once and has the workspace's connects from the others", { skip, timeout: 120_000 }, async () => {
  // (alpha's connect turned off: nothing dials Slack, it is claimed all the same)
  const creds = { botToken: "xoxb-mock", appToken: "xapp-mock" };
  const withConnect = { language: "en", connects: [{ id: "cl", kind: "slack", enabled: false, name: "Mock Bot", slack: creds, bind: { runtime: "claude" } }] };
  const without = { language: "en", connects: [] };
  const { a, b, stations, start } = await pair(["alpha", "beta"], [withConnect, without]);
  const [alpha, beta] = stations;
  let alphaCur = alpha;
  const both = () => `alpha: ${alphaCur.err()}\nbeta: ${beta.err()}`;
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

  // 1) While alpha is up, takeover on beta is refused 409 via live mesh connect.holds probe.
  const whileUp = await http(beta.door, "/admin-api/connects/takeover", {
    body: { id: "cl", origin: a.id, kind: "slack", credentials: creds },
  });
  assert.equal(whileUp.status, 409, whileUp.text);
  assert.match(whileUp.text, /still holds/);

  // 2) Holder down: alpha stops -> wrong credentials without confirmRotate refused 400; matching credentials succeed.
  await alpha.stop();
  const badCreds = await http(beta.door, "/admin-api/connects/takeover", {
    body: { id: "cl", origin: a.id, kind: "slack", credentials: { botToken: "xoxb-other", appToken: "xapp-other" } },
  });
  assert.equal(badCreds.status, 400, badCreds.text);
  assert.match(badCreds.text, /confirmRotate/);

  const taken = await http(beta.door, "/admin-api/connects/takeover", {
    body: { id: "cl", origin: a.id, kind: "slack", credentials: creds },
  });
  assert.equal(taken.status, 200, taken.text);
  assert.deepEqual([taken.json?.id, taken.json?.epoch], [`cl@${a.id}`, 2], taken.text);
  assert.ok((readJson(join(b.data, "config.json"))?.connects ?? []).some((c: any) => c.id === `cl@${a.id}` && c.epoch === 2));

  // 3) Alpha restarts: startup fence exchanges directory with beta and yields cl before connecting.
  alphaCur = await start(0);
  await given("alpha yielded cl on startup fence", () => {
    const cs = readJson(join(a.data, "config.json"))?.connects ?? [];
    return !cs.some((c: any) => c.id === "cl");
  }, both, 30_000);
  const afterFence = await given("alpha directory shows beta as epoch-2 holder", async () => {
    const o = await http(alphaCur.door, "/admin-api/overview");
    const c = (o.json?.connectDirectory ?? []).find((x: any) => x?.id === "cl" && x?.origin === a.id);
    return c?.holder === b.id ? c : null;
  }, both, 20_000);
  assert.equal(afterFence.holder, b.id);

  // 4) POST /admin-api/connects/drain validation & live drain back to alpha.
  assert.equal((await http(beta.door, "/admin-api/connects/drain", { body: { to: b.id } })).status, 400);
  assert.equal((await http(beta.door, "/admin-api/connects/drain", { body: { to: "nobody" } })).status, 400);
  // Wait for beta's outbound iroh transport to re-establish to restarted alpha's new loopback port.
  const drained = await given("beta drained cl back to alpha", async () => {
    const r = await http(beta.door, "/admin-api/connects/drain", { body: { to: a.id } });
    assert.equal(r.status, 200, r.text);
    return (r.json?.moved ?? []).includes(`cl@${a.id}`) ? r : null;
  }, both, 30_000);
  assert.deepEqual(drained.json, { moved: [`cl@${a.id}`], failed: [] }, `${drained.text}\n${both()}`);
  await given("cl returned to alpha config.json", () => {
    const cs = readJson(join(a.data, "config.json"))?.connects ?? [];
    return cs.some((c: any) => c.id === "cl" && c.epoch === 3);
  }, both, 20_000);
  assert.equal((readJson(join(b.data, "config.json"))?.connects ?? []).length, 0);
  // Second drain with nothing left returns empty moved/failed.
  const emptyDrain = await http(beta.door, "/admin-api/connects/drain", { body: { to: a.id } });
  assert.equal(emptyDrain.status, 200, emptyDrain.text);
  assert.deepEqual(emptyDrain.json, { moved: [], failed: [] }, emptyDrain.text);

  // 5) Moving connect cannot be edited or deleted (409 connect_busy guard).
  // Use an off-roster target station ID so turn_loop's 60s settle_all cannot clear m1.json on slow CI.
  const mvDir = join(a.data, "replica", "connects-moving");
  mkdirSync(mvDir, { recursive: true });
  const mvFile = join(mvDir, "m1.json");
  writeFileSync(mvFile, JSON.stringify({ id: "cl", to: "f".repeat(64), ws: "w1", localsTo: a.id, transferId: "t-busy", epoch: 4 }));
  try {
    const putBusy = await http(alphaCur.door, "/admin-api/connects/cl", { method: "PUT", body: { name: "should-fail" } });
    assert.equal(putBusy.status, 409, putBusy.text);
    const delBusy = await http(alphaCur.door, "/admin-api/connects/cl", { method: "DELETE" });
    assert.equal(delBusy.status, 409, delBusy.text);
  } finally {
    rmSync(mvFile, { force: true });
  }

  // 6) Fail-open fence (station/test/connect-directory.test.ts:279): restarting alpha with no peer answering
  // serves overview and keeps cl in config.json without stalling.
  await beta.stop();
  await alphaCur.stop();
  alphaCur = await start(0);
  const soloOv = await http(alphaCur.door, "/admin-api/overview");
  assert.equal(soloOv.status, 200, soloOv.text);
  assert.ok((readJson(join(a.data, "config.json"))?.connects ?? []).some((c: any) => c.id === "cl"), "cl kept fail-open when alone");
});
