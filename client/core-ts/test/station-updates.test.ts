// The workspace's stations whose newer release waits for a person (views/station-updates.ts): read of what is kept beside
// each overview (db/schema.ts overviewSoftwareOf), an owner's or admin's, of those that do not update themselves.
import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage } from "../src/i18n.ts";
import { STALE_BUILD_MS } from "../src/station/oldest.ts";
import { link, overview, prefs, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const ws = (role: string): J => ({
  id: "ws",
  role,
  stations: [
    { id: "a", name: "alpha", last_seen: null, version: null },
    { id: "b", name: "beta", last_seen: null, version: null },
  ],
});
const own = (patch: J = {}): J => ({
  id: "station", name: "still.fail", installed: true, version: "0.1.100", latest: "0.1.120", newer: true, channel: "stable", auto: false,
  updatable: true, state: "idle", ...patch,
});
const overviewWith = (station: J | null): J => ({
  viewer: { via: "local" }, connects: [], profiles: [], processes: [], counts: { sessions: 0, running: 0, warm: 0 }, mesh: null, slackUsers: [], slackTeams: [],
  slackApps: [], disk: null, logins: [],
  updates: [{ id: "claude", name: "Claude Code", installed: true, version: "1", latest: "2", newer: true, updatable: true, state: "idle" }, ...(station === null ? [] : [station])],
});
const asked = { topic: "stationUpdates", scope: "ws" } as const;

async function rig(role = "owner") {
  const t = setup({ all: true });
  const u = ui();
  t.set(workspace(), ws(role));
  t.set(link("ws/a"), { state: "online" });
  t.set(link("ws/b"), { state: "online" });
  t.set(overview("ws/a"), overviewWith(own()));
  t.set(overview("ws/b"), overviewWith(own({ auto: true })));
  t.set(prefs(), {});
  t.subscribe(1, asked);
  await t.read(u, 1);
  assert.equal(u.error, undefined, JSON.stringify(u.error));
  return { t, u };
}

test("an owner is offered a station's newer release where it does not update itself, the one that does not", async () => {
  const { u } = await rig();
  assert.deepEqual(u.value.items.map((i: J) => [i.station, i.name, i.state, i.versionText, i.canUpdate]), [["ws/a", "alpha", "offered", "0.1.100 → 0.1.120", true]]);
  assert.equal(u.value.offered, 1);
  assert.equal(u.value.labelText, "1 台 station 有新版本");
});

test("an admin is offered it too; a member nothing, nobody else can update it", async () => {
  assert.equal((await rig("admin")).u.value.items.length, 1);
  assert.deepEqual((await rig("member")).u.value.items, []);
  assert.equal((await rig("member")).u.value.labelText, "");
});

test("one under way is shown how far, one that failed what it said; one updated is gone", async () => {
  const { t, u } = await rig();
  t.set(overview("ws/a"), overviewWith(own({ state: "updating", percent: 42.4, progress: "正在下载" })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items.map((i: J) => [i.state, i.percent, i.detail, i.canUpdate]), [["updating", 42, "正在下载", false]]);
  assert.equal(u.value.offered, 0);
  assert.equal(u.value.labelText, "1 台 station 正在更新");
  // (away as its update hands over: still shown)
  t.set(link("ws/a"), { state: "offline", cause: "updating" });
  await t.read(u, 1);
  assert.equal(u.value.items.length, 1);
  t.set(link("ws/a"), { state: "online" });
  t.set(overview("ws/a"), overviewWith(own({ state: "failed", message: "下载失败" })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items.map((i: J) => [i.state, i.detail, i.canUpdate]), [["failed", "下载失败", true]]);
  t.set(overview("ws/a"), overviewWith(own({ version: "0.1.120", newer: false })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
});

test("one away is not offered till it is back; one turned to update itself, or unable to be updated here, is none", async () => {
  const { t, u } = await rig();
  t.set(link("ws/a"), { state: "offline" });
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
  t.set(link("ws/a"), { state: "online" });
  await t.read(u, 1);
  assert.equal(u.value.items.length, 1);
  t.set(overview("ws/a"), overviewWith(own({ auto: true })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
  t.set(overview("ws/a"), overviewWith(own({ updatable: false })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
  // (a station from before 自动更新 says no `auto`: offered)
  const { auto: _auto, ...older } = own();
  t.set(overview("ws/a"), overviewWith(older));
  await t.read(u, 1);
  assert.equal(u.value.items.length, 1);
  t.set(overview("ws/a"), overviewWith(null));
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
});

test("a version let be on a chat's notice is not offered; the next one is", async () => {
  const { t, u } = await rig();
  t.set(prefs(), { stationUpdatesDismissed: { "ws/a": "stable:0.1.120" } });
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
  t.set(overview("ws/a"), overviewWith(own({ latest: "0.1.130" })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items.map((i: J) => i.versionText), ["0.1.100 → 0.1.130"]);
});

test("a station older than 7 days surfaces even when auto-update is on, newer is false, or dismissed; flips reactively on TestClock", async () => {
  const { t, u } = await rig();
  const now = t.host.nowMs();
  // Station b has auto: true and newer: false, but its builtAt is 8 days ago -> surfaced as stale
  t.set(overview("ws/a"), overviewWith(own({ newer: false })));
  t.set(overview("ws/b"), { ...overviewWith(own({ auto: true, newer: false })), builtAt: now - STALE_BUILD_MS - 1000 });
  await t.read(u, 1);
  assert.deepEqual(
    u.value.items.map((i: J) => [i.station, i.state, i.stale, i.detail, i.canUpdate, i.canAuto]),
    [["ws/b", "offered", true, "版本已超过 7 天，请尽快升级", true, false]],
  );
  assert.equal(u.value.labelText, "1 台 station 需要更新");

  // Dismissed version does NOT suppress a stale (>7d) station
  t.set(prefs(), { stationUpdatesDismissed: { "ws/b": "stable:0.1.120" } });
  await t.read(u, 1);
  assert.equal(u.value.items.length, 1);
  assert.equal(u.value.items[0].stale, true);

  // Fresh build (built 6 days ago, 1 day left) with auto: true is NOT shown yet; advancing TestClock past 7 days flips it reactively
  const freshBuiltAt = t.host.nowMs() - STALE_BUILD_MS + 60_000;
  t.set(overview("ws/b"), { ...overviewWith(own({ auto: true, newer: false })), builtAt: freshBuiltAt });
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);

  await t.host.time.pass(60_000);
  await t.read(u, 1);
  assert.equal(u.value.items.length, 1);
  assert.equal(u.value.items[0].station, "ws/b");
  assert.equal(u.value.items[0].stale, true);

  // Dev / unknown build (builtAt absent or 0) never flags stale
  t.set(overview("ws/b"), { ...overviewWith(own({ auto: true, newer: false })), builtAt: 0 });
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
});

test("auto-update can be turned on from the dialog only where the station is up, says it is off and is not overridden", async () => {
  const { t, u } = await rig();
  const canAuto = () => u.value.items.map((i: J) => [i.station, i.canAuto]);
  // (`auto: false`: it can)
  assert.deepEqual(canAuto(), [["ws/a", true]]);
  // An older station may still say that a release is available during a local replacement.
  t.set(overview("ws/a"), overviewWith(own({ overridden: true })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
  assert.equal(u.value.labelText, "");
  // (a station from before 自动更新 says no `auto`: listed, but nothing to turn on)
  const { auto: _auto, ...older } = own();
  t.set(overview("ws/a"), overviewWith(older));
  await t.read(u, 1);
  assert.deepEqual(canAuto(), [["ws/a", false]]);
  // (under way and away as it hands over: listed, not offered)
  t.set(overview("ws/a"), overviewWith(own({ state: "updating", percent: 10 })));
  t.set(link("ws/a"), { state: "offline", cause: "updating" });
  await t.read(u, 1);
  assert.deepEqual(canAuto(), [["ws/a", false]]);
  // (up again under way: offered, as it says it is off)
  t.set(link("ws/a"), { state: "online" });
  await t.read(u, 1);
  assert.deepEqual(canAuto(), [["ws/a", true]]);
  // (stale with it on already: listed for its age, nothing to turn on)
  t.set(overview("ws/a"), { ...overviewWith(own({ auto: true, newer: false })), builtAt: t.host.nowMs() - STALE_BUILD_MS - 1000 });
  await t.read(u, 1);
  assert.deepEqual(canAuto(), [["ws/a", false]]);
});

test("a local replacement never ages into an offer and its restore has no shortcuts", async () => {
  const { t, u } = await rig();
  const builtAt = t.host.nowMs() - STALE_BUILD_MS - 1000;
  const set = async (patch: J) => {
    t.set(overview("ws/a"), { ...overviewWith(own({ overridden: true, newer: false, ...patch })), builtAt });
    await t.read(u, 1);
  };
  await set({});
  assert.deepEqual(u.value.items, []);
  assert.equal(u.value.labelText, "");
  for (const auto of [false, true]) {
    await set({ state: "updating", auto, newer: true, progress: "50%" });
    assert.deepEqual(u.value.items.map((i: J) => [i.state, i.detail, i.canUpdate, i.canAuto, i.stale]),
      [["updating", "50%", false, false, undefined]]);
    assert.equal(u.value.offered, 0);
    assert.ok(u.value.labelText);
    await set({ state: "failed", auto, newer: true, message: "disk full" });
    assert.deepEqual(u.value.items, []);
    assert.equal(u.value.labelText, "");
    assert.equal(u.value.offered, 0);
  }
  t.set(overview("ws/a"), overviewWith(own()));
  await t.read(u, 1);
  assert.equal(u.value.offered, 1);
});

test("one waiting on conditions of its own before it updates itself is not offered, nor its auto-update, but for its age", async () => {
  const { t, u } = await rig();
  const items = () => u.value.items.map((i: J) => [i.station, i.state, i.canAuto, i.stale]);
  // (`software.update` with `wait`: `auto` off till its conditions hold, then put back by the station itself)
  t.set(overview("ws/a"), overviewWith(own({ autoWhen: ["until 2026-12-14T08:20:00Z"] })));
  await t.read(u, 1);
  assert.deepEqual(u.value.items, []);
  assert.equal(u.value.offered, 0);
  assert.equal(u.value.labelText, "");
  // (none it waits on: off as any other, offered and its auto-update with it)
  t.set(overview("ws/a"), overviewWith(own({ autoWhen: [] })));
  await t.read(u, 1);
  assert.deepEqual(items(), [["ws/a", "offered", true, undefined]]);
  // (stale while it waits: listed for its age, nothing turned on that would drop what it waits on)
  t.set(overview("ws/a"), { ...overviewWith(own({ autoWhen: ["until 2026-12-14T08:20:00Z"] })), builtAt: t.host.nowMs() - STALE_BUILD_MS - 1000 });
  await t.read(u, 1);
  assert.deepEqual(items(), [["ws/a", "offered", false, true]]);
  assert.equal(u.value.offered, 1);
});
