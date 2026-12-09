// Saving a controller choice must survive restart, reject invalid values and remain manager-only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Cloud } from "../src/cloud/state.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { BACKUP_IDLE_MS, BACKUP_KEEP_ALIVE_MS, backupSlowTimingOf, backupTimingOf, checkNetwork, congestionOf } from "../src/mesh/settings.ts";
import { MONOID_ORIGIN, routes } from "../src/api/routes/network.ts";
import type { Request } from "../src/api/request.ts";

test("network choices persist, validate and belong to station managers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "network-settings-"));
  try {
    const config = new ConfigFile(dir);
    config.check = (raw) => checkNetwork(raw.network);
    config.update((raw) => { raw.unrelated = true; });
    assert.equal(congestionOf(config.raw()), "bbr");
    let changed = 0;
    const route = routes({ config, changed: () => changed++ })[0]!;
    const request = (role: string, congestion: unknown): Request => ({
      method: "PUT", path: "/network/settings", query: [], headers: {}, lang: "zh",
      body: Buffer.from(JSON.stringify({ congestion })),
      viewer: { sub: "a", email: "a@x", name: "A", role, workspace: "w", device: "d" },
    });
    assert.equal((await route.handle(request("member", "cubic"), [])).status, 403);
    assert.equal(congestionOf(config.raw()), "bbr");
    for (const bad of ["reno", null, 3]) assert.equal((await route.handle(request("owner", bad), [])).status, 400);
    assert.equal(changed, 0);
    for (const choice of ["cubic", "bbr"]) {
      assert.equal((await route.handle(request("admin", choice), [])).status, 200);
      const restarted = new ConfigFile(dir);
      assert.equal(congestionOf(restarted.raw()), choice);
      assert.equal(restarted.raw().unrelated, true);
    }
    assert.equal(changed, 2);
    assert.throws(() => config.update((raw) => { raw.network.congestion = "bad"; }), /cubic or bbr/);
    assert.equal(congestionOf(new ConfigFile(dir).raw()), "bbr");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a config.json from when the relays' UDP way was a choice still opens, and a body with only it is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "network-settings-"));
  try {
    const config = new ConfigFile(dir);
    config.check = (raw) => checkNetwork(raw.network);
    config.update((raw) => { raw.network = { congestion: "bbr", relayUdp: true }; });
    assert.equal(congestionOf(config.raw()), "bbr");
    const route = routes({ config })[0]!;
    const request = (role: string, body: unknown): Request => ({
      method: "PUT", path: "/network/settings", query: [], headers: {}, lang: "zh",
      body: Buffer.from(JSON.stringify(body)),
      viewer: { sub: "a", email: "a@x", name: "A", role, workspace: "w", device: "d" },
    });
    for (const bad of [{ relayUdp: true }, {}]) assert.equal((await route.handle(request("owner", bad), [])).status, 400);
    assert.equal(congestionOf(config.raw()), "bbr");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a manager restarts the station through its launcher, which a station without one cannot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "network-settings-"));
  try {
    const config = new ConfigFile(dir);
    let asked = 0;
    let launcher = false;
    const route = routes({ config, restart: () => (launcher ? async () => { asked++; } : null) }).find((r) => String(r.pattern).includes("restart"))!;
    const request = (role: string): Request => ({
      method: "POST", path: "/station/restart", query: [], headers: {}, lang: "zh", body: Buffer.alloc(0),
      viewer: { sub: "a", email: "a@x", name: "A", role, workspace: "w", device: "d" },
    });
    assert.equal((await route.handle(request("member"), [])).status, 403);
    assert.equal((await route.handle(request("owner"), [])).status, 409);
    launcher = true;
    assert.equal((await route.handle(request("member"), [])).status, 403);
    assert.equal(asked, 0);
    assert.equal((await route.handle(request("admin"), [])).status, 202);
    assert.equal(asked, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the page's restart starts the launcher's front anew with the handover where it can, once the answer has left", async () => {
  const { pageRestart, FRONT_AFTER_MS } = await import("../src/ops/restart.ts");
  const dir = mkdtempSync(join(tmpdir(), "network-settings-"));
  try {
    const config = new ConfigFile(dir);
    let handovers = 0;
    let fronts = 0;
    let launcher = true;
    const later: [number, () => void][] = [];
    const find = async () => (launcher ? async () => { handovers++; } : null);
    const request: Request = {
      method: "POST", path: "/station/restart", query: [], headers: {}, lang: "zh", body: Buffer.alloc(0),
      viewer: { sub: "a", email: "a@x", name: "A", role: "owner", workspace: "w", device: "d" },
    };
    const handle = (restartFront?: () => void) =>
      routes({ config, restart: pageRestart(dir, restartFront, { find, later: (ms, f) => void later.push([ms, f]) }) })
        .find((r) => String(r.pattern).includes("restart"))!.handle(request, []);
    // a launcher that keeps a front: answered first, the front started anew (and the Node handed over) after
    assert.equal((await handle(() => void fronts++)).status, 202);
    assert.deepEqual([handovers, fronts], [0, 0]);
    assert.deepEqual(later.map(([ms]) => ms), [FRONT_AFTER_MS]);
    later.splice(0)[0]![1]();
    assert.deepEqual([handovers, fronts], [0, 1], "the launcher's restart of the front is the handover");
    // one that cannot (Windows, a launcher from before): the handover alone, as before
    assert.equal((await handle()).status, 202);
    assert.deepEqual([handovers, fronts, later.length], [1, 1, 0]);
    // none: refused, nothing asked
    launcher = false;
    assert.equal((await handle(() => void fronts++)).status, 409);
    assert.deepEqual([handovers, fronts, later.length], [1, 1, 0]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the running mesh takes the network settings as they are saved, each once it changes", async () => {
  const { applyNetwork } = await import("../src/mesh/mesh.ts");
  const dir = mkdtempSync(join(tmpdir(), "network-settings-"));
  try {
    const config = new ConfigFile(dir);
    const said: string[] = [];
    const off = applyNetwork({ setCongestion: (c) => void said.push(`congestion ${c}`) }, config);
    config.update((raw) => { raw.unrelated = 1; });
    assert.deepEqual(said, []);
    config.update((raw) => { raw.network = { congestion: "cubic" }; });
    config.update((raw) => { raw.network = { congestion: "cubic", other: true }; });
    config.update((raw) => { raw.network = { congestion: "bbr" }; });
    assert.deepEqual(said, ["congestion cubic", "congestion bbr"]);
    off();
    config.update((raw) => { raw.network = { congestion: "cubic" }; });
    assert.equal(said.length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("POST /station/cloud-origin switches legacy still.fail origins to monoid, enforces manager/provider/origin checks, and is idempotent", async () => {
  const mkCloud = (dir: string, state: Record<string, unknown>) => {
    mkdirSync(join(dir, "mesh"), { recursive: true });
    writeFileSync(join(dir, "mesh", "cloud.json"), JSON.stringify({
      origin: "https://app.still.fail",
      station: "st1",
      workspace: "ws1",
      workspace_name: "Demo",
      name: "box",
      relay_url: "https://relay.monoid.build",
      relay_urls: ["https://relay.monoid.build"],
      grant_keys: { keys: [] },
      peers: [],
      revocations: [],
      ...state,
    }));
    return new Cloud(dir);
  };
  const req = (role: string, body: unknown, home?: boolean): Request => ({
    method: "POST", path: "/station/cloud-origin", query: [], headers: {}, lang: "zh",
    body: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
    viewer: { sub: "a", email: "lin@example.com", name: "Lin", role, workspace: "ws1", device: "d", ...(home === undefined ? {} : { home }) },
  });

  // 1. Legacy origins switch cleanly, persist to disk, and are idempotent on repeat.
  for (const legacy of ["https://app.still.fail", "https://app.still.fail/", "https://app.youdid.wtf", "https://ember.3720.org"]) {
    const dir = mkdtempSync(join(tmpdir(), "cloud-origin-"));
    const cloud = mkCloud(dir, { origin: legacy });
    try {
      let changed = 0;
      const route = routes({ config: new ConfigFile(dir), cloud, changed: () => changed++ }).find((r) => String(r.pattern).includes("cloud-origin"))!;
      assert.equal((await route.handle(req("member", { origin: MONOID_ORIGIN }), [])).status, 403);
      assert.equal((await route.handle(req("admin", { origin: MONOID_ORIGIN }, false), [])).status, 403);
      assert.equal((await route.handle(req("owner", { origin: MONOID_ORIGIN }, false), [])).status, 403);
      for (const bad of ["{not-json", {}, { origin: "https://evil.example" }, { origin: "https://app.still.fail" }]) {
        assert.equal((await route.handle(req("owner", bad), [])).status, 400);
      }
      assert.equal(changed, 0);
      const ok = await route.handle(req("admin", { origin: MONOID_ORIGIN }), []);
      assert.equal(ok.status, 200);
      assert.deepEqual(JSON.parse(ok.body.toString()), { origin: MONOID_ORIGIN });
      assert.equal(changed, 1);
      assert.equal(cloud.state?.origin, MONOID_ORIGIN);
      const reloaded = new Cloud(dir);
      try { assert.equal(reloaded.state?.origin, MONOID_ORIGIN); } finally { reloaded.close(); }
      // Idempotent second call does not trigger changed() again.
      const again = await route.handle(req("owner", { origin: MONOID_ORIGIN }), []);
      assert.equal(again.status, 200);
      assert.equal(changed, 1);
    } finally {
      cloud.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 2. Non-stillfail provider, custom origin, or removed station are refused with 409.
  for (const badState of [
    { provider: "comma", origin: "https://app.still.fail" },
    { origin: "https://custom.example.com" },
    { origin: "https://app.still.fail", removed_at: 1700000000 },
  ]) {
    const dir = mkdtempSync(join(tmpdir(), "cloud-origin-refuse-"));
    const cloud = mkCloud(dir, badState);
    try {
      const route = routes({ config: new ConfigFile(dir), cloud }).find((r) => String(r.pattern).includes("cloud-origin"))!;
      assert.equal((await route.handle(req("owner", { origin: MONOID_ORIGIN }), [])).status, 409);
    } finally {
      cloud.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 3. Disk write failure rolls back in-memory cloud.state.origin and notifies no listeners.
  {
    const dir = mkdtempSync(join(tmpdir(), "cloud-origin-rollback-"));
    const cloud = mkCloud(dir, { origin: "https://app.still.fail" });
    let heard = 0;
    const unlisten = cloud.listen(() => { heard++; });
    try {
      // Remove the mesh directory and place a regular file at `<dir>/mesh` so writePrivate fails deterministically even as root.
      rmSync(join(dir, "mesh"), { recursive: true, force: true });
      writeFileSync(join(dir, "mesh"), "blocker");
      assert.throws(() => cloud.update((s) => { s.origin = MONOID_ORIGIN; }));
      assert.equal(cloud.state?.origin, "https://app.still.fail");
      assert.equal(heard, 0);
    } finally {
      unlisten();
      cloud.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("backupSlowTiming defaults to 5000/15000, validates config.json, and obeys config + rollback flag", () => {
  assert.equal(backupSlowTimingOf(undefined), true);
  assert.deepEqual(backupTimingOf(undefined), { backupKeepAliveMs: BACKUP_KEEP_ALIVE_MS, backupIdleMs: BACKUP_IDLE_MS });
  assert.deepEqual(backupTimingOf({ network: { backupSlowTiming: true } }, true), { backupKeepAliveMs: 5000, backupIdleMs: 15000 });
  assert.equal(backupSlowTimingOf({ network: { backupSlowTiming: false } }, true), false);
  assert.deepEqual(backupTimingOf({ network: { backupSlowTiming: false } }, true), {});
  assert.equal(backupSlowTimingOf(undefined, false), false);
  assert.deepEqual(backupTimingOf(undefined, false), {});
  assert.deepEqual(backupTimingOf(undefined, true), { backupKeepAliveMs: 5000, backupIdleMs: 15000 });
  assert.doesNotThrow(() => checkNetwork({ congestion: "bbr", backupSlowTiming: false }));
  assert.throws(() => checkNetwork({ backupSlowTiming: "no" }), /expected a boolean/);
});
