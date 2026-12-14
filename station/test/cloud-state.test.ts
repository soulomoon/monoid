// The station's place with still.fail cloud (src/cloud/state.ts) as kept in memory and in <data>/mesh/cloud.json.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cloud, readState, seenDevicesOf, writeState, type CloudState } from "../src/cloud/state.ts";
import { applyState } from "../src/cloud/presence.ts";
import { member } from "../src/mesh/peer.ts";
import { setStationLang } from "../src/ops/i18n.ts";

const enrolled: CloudState = {
  origin: "https://app.still.fail", station: "a".repeat(64), workspace: "w", workspace_name: "Team", name: "s0",
  relay_url: "", relay_urls: [], grant_keys: { keys: [] }, peers: [], revocations: [],
};
const hub = { url: "https://hub.example.com", workspaces: ["w"] };

test("cloud.json round-trips Hub settings and drops invalid Hub settings", (t) => {
  const data = mkdtempSync(join(tmpdir(), "cloud-hub-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const file = join(data, "mesh", "cloud.json");

  writeState(data, { ...enrolled, hub });
  assert.deepEqual(readState(data), { ...enrolled, hub });

  writeState(data, { ...enrolled, hub: { ...hub, workspaces: [] } });
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "hub"), false);

  writeFileSync(file, JSON.stringify({ ...enrolled, hub: { ...hub, workspaces: [" ", null] } }));
  assert.deepEqual(readState(data), enrolled);
});

test("reloading a Cloud update keeps the Hub and only tells listeners when the state changes", async () => {
  const data = mkdtempSync(join(tmpdir(), "cloud-hub-reload-"));
  writeState(data, enrolled);
  const cloud = new Cloud(data, false);
  try {
    let told = 0;
    cloud.listen(() => told++);
    cloud.update((state) => {
      state.hub = hub;
      state.workspace_icon = "glyph:rocket";
    });
    assert.equal(told, 1);

    // The writer puts workspace_icon before hub, unlike the update above.
    cloud.reload();
    assert.deepEqual(cloud.state?.hub, hub);
    assert.equal(told, 1);

    writeState(data, { ...enrolled, workspace_icon: "glyph:rocket" });
    cloud.reload();
    assert.equal(cloud.state?.hub, undefined);
    assert.equal(told, 2);
  } finally {
    await cloud.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("an unreadable cloud state names the file and suggests encryption without exposing its contents", () => {
  setStationLang("en");
  const data = mkdtempSync(join(tmpdir(), "cloud-invalid-"));
  mkdirSync(join(data, "mesh"));
  const file = join(data, "mesh", "cloud.json");
  writeFileSync(file, "%TSD-Header-###%secret");
  assert.throws(() => readState(data), (error: Error) =>
    error.message.includes(file) && /encrypt/i.test(error.message) && !error.message.includes("secret"));
});

test("cloud.json's watch failing (macOS turning it down: EMFILE) ends the watch, not the station", () => {
  const data = mkdtempSync(join(tmpdir(), "cloud-state-"));
  writeState(data, {
    origin: "https://app.still.fail", station: "a".repeat(64), workspace: "w", workspace_name: "Team", name: "s0", relay_url: "", relay_urls: [],
    grant_keys: { keys: [] }, peers: [], revocations: [],
  });
  const cloud = new Cloud(data);
  // As Node tells it when FSEventStreamStart fails: an 'error' event on the watcher.
  const watcher = (cloud as any).watcher;
  assert.ok(watcher, "cloud.json is watched");
  assert.doesNotThrow(() => watcher.emit("error", Object.assign(new Error("EMFILE: too many open files, watch"), { code: "EMFILE" })));
  assert.equal(cloud.state?.name, "s0");
  cloud.close();
});

test("a workspace lookup checks only that workspace and has the same members as the full roster", () => {
  const joined = (workspace: string, id: string, locked?: true) => ({ workspace, workspace_name: workspace, name: "here", peers: [{ id }], revocations: [], locked });
  const cloud: any = Object.assign(Object.create(Cloud.prototype), {
    state: { workspace: "home", workspace_name: "Home", name: "here", station: "here", peers: [{ id: "home-peer" }], revocations: [],
      joined: [joined("home", "ignored"), joined("waiting", "waiting-peer", true), joined("chosen", "chosen-peer"), joined("chosen", "other-peer"), joined("other", "other-peer")] },
    lock: null, peersCurrent: true,
  });
  const checked: string[] = [];
  cloud.pendingLock = (ws: string) => { checked.push(ws); return null; };
  const full = cloud.memberships();
  for (const ws of ["home", "waiting", "chosen", "other", "missing"]) {
    assert.deepEqual(cloud.membership(ws), full.find((m: any) => m.workspace === ws) ?? null);
  }

  checked.length = 0;
  assert.equal(member(cloud, "home-peer", "home"), "home");
  assert.deepEqual(checked, [], "a home peer does not inspect joined workspaces");
  assert.equal(member(cloud, "home-peer", null), "home");
  assert.deepEqual(checked, [], "finding a home peer does not inspect joined workspaces");
  assert.equal(member(cloud, "chosen-peer", "chosen"), "chosen");
  assert.deepEqual(checked, ["chosen"], "a joined peer does not inspect other workspaces");
  assert.throws(() => member(cloud, "other-peer", "chosen"), /not another station/);
  assert.throws(() => member(cloud, "waiting-peer", "waiting"), /outside this workspace/);
  cloud.state.removed_at = 1;
  assert.equal(cloud.membership("home"), null);
  assert.equal(cloud.membership("chosen"), null);
  assert.deepEqual(cloud.memberships(), []);
});


test("cloud routing follows the supplied station config without opening another config document", async () => {
  const data = mkdtempSync(join(tmpdir(), "cloud-routing-"));
  writeFileSync(join(data, "config.json"), "not JSON");
  let entry: { origin: string; host: string; port: number } | null = {
    origin: "https://app.still.fail", host: "entry.test", port: 24443,
  };
  const cloud = new Cloud(data, false, undefined, () => entry);
  try {
    assert.equal(cloud.transport.eligible("https://app.still.fail/v1/stations/connect"), true);
    entry = null;
    assert.equal(cloud.transport.eligible("https://app.still.fail/v1/stations/connect"), false);
  } finally {
    await cloud.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("applyState persists workspace_emoji and workspace_icon for home and joined workspaces and clears them when omitted", () => {
  const data = mkdtempSync(join(tmpdir(), "cloud-marks-"));
  const stationId = "a".repeat(64);
  writeState(data, {
    origin: "https://app.still.fail", station: stationId, workspace: "ws_home", workspace_name: "Home", name: "s0",
    relay_url: "https://relay.example", relay_urls: ["https://relay.example"], grant_keys: { keys: [] }, peers: [], revocations: [],
  });
  const cloud = new Cloud(data, false);
  try {
    applyState(cloud, JSON.stringify({
      type: "state",
      origin: "https://app.still.fail",
      workspace: "ws_home",
      workspace_name: "Home",
      workspace_emoji: "🚀",
      workspace_icon: "glyph:rocket",
      name: "s0",
      relay_url: "https://relay.example",
      relay_urls: ["https://relay.example"],
      grant_keys: { keys: [] },
      peers: [{ id: stationId, name: "s0" }],
      revocations: [],
      workspaces: [
        {
          workspace: "ws_joined",
          workspace_name: "Lab",
          workspace_emoji: "🧪",
          workspace_icon: "glyph:beaker",
          name: "s0-lab",
          peers: [{ id: stationId, name: "s0-lab" }],
          revocations: [],
        },
      ],
    }));

    assert.equal(cloud.membership("ws_home")?.workspace_emoji, "🚀");
    assert.equal(cloud.membership("ws_home")?.workspace_icon, "glyph:rocket");
    assert.equal(cloud.membership("ws_joined")?.workspace_emoji, "🧪");
    assert.equal(cloud.membership("ws_joined")?.workspace_icon, "glyph:beaker");

    // Survives restart via cloud.json.
    const reloaded = new Cloud(data, false);
    try {
      assert.equal(reloaded.membership("ws_home")?.workspace_emoji, "🚀");
      assert.equal(reloaded.membership("ws_home")?.workspace_icon, "glyph:rocket");
      assert.equal(reloaded.membership("ws_joined")?.workspace_emoji, "🧪");
      assert.equal(reloaded.membership("ws_joined")?.workspace_icon, "glyph:beaker");
    } finally {
      reloaded.close();
    }

    // Subsequent state frame without emoji/icon clears them.
    applyState(cloud, JSON.stringify({
      type: "state",
      origin: "https://app.still.fail",
      workspace: "ws_home",
      workspace_name: "Home",
      name: "s0",
      relay_url: "https://relay.example",
      relay_urls: ["https://relay.example"],
      grant_keys: { keys: [] },
      peers: [{ id: stationId, name: "s0" }],
      revocations: [],
      workspaces: [
        {
          workspace: "ws_joined",
          workspace_name: "Lab",
          name: "s0-lab",
          peers: [{ id: stationId, name: "s0-lab" }],
          revocations: [],
        },
      ],
    }));

    const homeAfter = cloud.membership("ws_home")!;
    const joinedAfter = cloud.membership("ws_joined")!;
    assert.equal("workspace_emoji" in homeAfter, false);
    assert.equal("workspace_icon" in homeAfter, false);
    assert.equal("workspace_emoji" in joinedAfter, false);
    assert.equal("workspace_icon" in joinedAfter, false);
    const persisted = readState(data)!;
    assert.equal("workspace_emoji" in persisted, false);
    assert.equal("workspace_icon" in persisted, false);
    assert.equal("workspace_emoji" in persisted.joined![0]!, false);
    assert.equal("workspace_icon" in persisted.joined![0]!, false);
  } finally {
    cloud.close();
    rmSync(data, { recursive: true, force: true });
  }
});

test("Cloud.close drains pending async mesh file writes before resolving", async () => {
  const data = mkdtempSync(join(tmpdir(), "cloud-close-drain-"));
  writeState(data, enrolled);
  const cloud = new Cloud(data, false);
  const seen = seenDevicesOf(cloud);
  seen.saw(
    1_700_000_000,
    { workspace: enrolled.workspace, sub: "usr_close", email: "close@example.invalid", role: "owner" },
    "dev_close_1",
    null,
    { kind: "app", label: "CloseTest" },
  );
  await cloud.close();

  const mesh = join(data, "mesh");
  const seenPath = join(mesh, "seen-devices.json");
  assert.equal(existsSync(seenPath), true, "seen-devices.json must be flushed before Cloud.close() resolves");
  const entries = readdirSync(mesh);
  assert.deepEqual(entries.filter((name) => name.includes(".tmp")), [], "no temporary write files may remain after Cloud.close()");
  const persisted = JSON.parse(readFileSync(seenPath, "utf8")) as Array<{ device: string; sub: string }>;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.device, "dev_close_1");
  assert.equal(persisted[0]?.sub, "usr_close");

  await rm(data, { recursive: true, force: true });
  assert.equal(existsSync(data), false);
});
