import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { contextView, routes } from "../src/api/routes/context.ts";
import type { Request } from "../src/api/request.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Accounts as AccountManager, checkConfig } from "../src/accounts/index.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { contextDefaultOf, contextOfRun } from "../src/sessions/context-cap.ts";
import { AGY_CACHE_MS, agyCacheOver, thresholdFor } from "../../shared/cache-policy.ts";
import { Store } from "../src/store/store.ts";
import { testClock } from "./hub-fakes.ts";

test("the cold-cache threshold is editable by managers, validated, and saved independently of the switch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "context-settings-"));
  const oldConfig = process.env.STILLFAIL_CONFIG;
  process.env.STILLFAIL_CONFIG = join(dir, "config.json");
  try {
    const config = new ConfigFile(dir);
    const route = routes({ config })[0]!;
    const request = (role: string, body: unknown): Request => ({
      method: "PUT", path: "/context/settings", query: [], headers: {}, lang: "zh",
      body: Buffer.from(JSON.stringify(body)),
      viewer: { sub: "a", email: "a@x", name: "A", role, workspace: "w", device: "d" },
    });
    assert.deepEqual(contextView(config.raw()), { afreshWhenCold: false, afreshAbove: 1, agyColdAfterHour: false, resumeAfterCrash: false, afreshAfterCompactions: 0 });
    assert.equal((await route.handle(request("member", { afreshAbove: 2 }), [])).status, 403);
    for (const bad of [-1, "2", null]) assert.equal((await route.handle(request("admin", { afreshAbove: bad }), [])).status, 400);
    assert.equal((await route.handle(request("admin", {}), [])).status, 400);
    assert.equal((await route.handle(request("admin", { afreshWhenCold: true }), [])).status, 200);
    assert.equal((await route.handle(request("admin", { afreshAbove: 2.5 }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: true, afreshAbove: 2.5, agyColdAfterHour: false, resumeAfterCrash: false, afreshAfterCompactions: 0 });
    assert.equal((await route.handle(request("admin", { afreshWhenCold: false }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 2.5, agyColdAfterHour: false, resumeAfterCrash: false, afreshAfterCompactions: 0 });
    assert.equal((await route.handle(request("admin", { afreshAbove: 0 }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 0, agyColdAfterHour: false, resumeAfterCrash: false, afreshAfterCompactions: 0 });
    assert.equal((await route.handle(request("admin", { afreshAbove: 1 }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 1, agyColdAfterHour: false, resumeAfterCrash: false, afreshAfterCompactions: 0 });
    // (an Antigravity CLI chat's hour: off by default, a manager's switch of its own)
    assert.equal((await route.handle(request("member", { agyColdAfterHour: true }), [])).status, 403);
    assert.equal((await route.handle(request("admin", { agyColdAfterHour: "yes" }), [])).status, 400);
    assert.equal((await route.handle(request("admin", { agyColdAfterHour: true }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 1, agyColdAfterHour: true, resumeAfterCrash: false, afreshAfterCompactions: 0 });
    assert.equal((await route.handle(request("admin", { agyColdAfterHour: false }), [])).status, 200);
    assert.equal(new ConfigFile(dir).raw().agyColdAfterHour, undefined, "off is the default: not written");
    // (a turn a crash cut off taken up by itself, once: off by default, a manager's switch of its own)
    assert.equal((await route.handle(request("member", { resumeAfterCrash: true }), [])).status, 403);
    assert.equal((await route.handle(request("admin", { resumeAfterCrash: 1 }), [])).status, 400);
    // Wrong twice: told of the first in host_sessions `context_settings`' order, as the Pion station tells it.
    const twice = await route.handle(request("admin", { resumeAfterCrash: 1, afreshWhenCold: "yes" }), []);
    assert.deepEqual([twice.status, String(twice.body)], [400, JSON.stringify({ error: "afreshWhenCold is true or false" })]);
    assert.equal((await route.handle(request("admin", { resumeAfterCrash: true }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 1, agyColdAfterHour: false, resumeAfterCrash: true, afreshAfterCompactions: 0 });
    assert.equal(hubConfig(new ConfigFile(dir).raw(), dir).resumeAfterCrash, true, "the hub reads it");
    assert.equal((await route.handle(request("admin", { resumeAfterCrash: false }), [])).status, 200);
    assert.equal(new ConfigFile(dir).raw().resumeAfterCrash, undefined, "off is the default: not written");
    // (automatic afresh after repeated compactions: 0 by default, nonnegative int32)
    assert.equal((await route.handle(request("member", { afreshAfterCompactions: 5 }), [])).status, 403);
    for (const bad of [-1, 1.5, "5", null, 2147483648]) {
      const res = await route.handle(request("admin", { afreshAfterCompactions: bad }), []);
      assert.deepEqual([res.status, String(res.body)], [400, JSON.stringify({ error: "afreshAfterCompactions is a nonnegative integer" })]);
    }
    assert.equal((await route.handle(request("admin", { afreshAfterCompactions: 5 }), [])).status, 200);
    assert.deepEqual(contextView(new ConfigFile(dir).raw()), { afreshWhenCold: false, afreshAbove: 1, agyColdAfterHour: false, resumeAfterCrash: false, afreshAfterCompactions: 5 });
    assert.equal(hubConfig(new ConfigFile(dir).raw(), dir).afreshAfterCompactions, 5, "the hub reads afreshAfterCompactions");
    assert.equal((await route.handle(request("admin", { afreshAfterCompactions: 0 }), [])).status, 200);
    assert.equal(new ConfigFile(dir).raw().afreshAfterCompactions, undefined, "0 is the default: not written");
    assert.equal(contextView(new ConfigFile(dir).raw()).afreshAfterCompactions, 0);
  } finally {
    if (oldConfig === undefined) delete process.env.STILLFAIL_CONFIG;
    else process.env.STILLFAIL_CONFIG = oldConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a profile's default most context: set by putProfile, cleared by null, validated, said in its view and read by the config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "context-default-"));
  const time = testClock();
  writeFileSync(join(dir, "config.json"), JSON.stringify({ profiles: [{ id: "gem", name: "Gemini", runtime: "agy", access: { kind: "subscription" }, home: "homes/gem", env: {} }], connects: [] }));
  const store = Store.open(":memory:", null, time.clock);
  const config = new ConfigFile(dir);
  config.check = checkConfig;
  const accounts = new AccountManager({
    data: dir, store, config, clock: time.clock, machine: null, checkOnStart: false, quota: null,
    check: async () => ({ state: "ok", detail: "ok", models: ["gemini-4-neon"], checkedAt: time.clock.currentTimeMillisUnsafe() }),
  });
  const viewer = { id: "u1", email: "owner@example.com", name: "Owner", role: "owner", home: true, workspace: "w1" } as any;
  const raw = () => config.raw().profiles.find((p: any) => p.id === "gem");
  try {
    for (const bad of [99_999, 400_000.5, "400000", -1, 20_000_000]) await assert.rejects(() => accounts.putProfile("gem", { contextDefault: bad }, viewer));
    assert.equal(raw()?.contextDefault, undefined);
    await accounts.putProfile("gem", { contextDefault: 400_000 }, viewer);
    assert.equal(raw()?.contextDefault, 400_000);
    assert.equal((accounts.profilesView(viewer).find((p: any) => p.id === "gem") as any)?.contextDefault, 400_000);
    assert.equal(hubConfig(config.raw(), dir).profiles.find((p) => p.id === "gem")?.contextDefault, 400_000);
    // another field changed keeps it
    await accounts.putProfile("gem", { name: "Gemini 2" }, viewer);
    assert.equal(raw()?.contextDefault, 400_000);
    await accounts.putProfile("gem", { contextDefault: null }, viewer);
    assert.equal(raw()?.contextDefault, undefined);
    // said as 0 (the whole window), so a client knows the station takes it
    assert.equal((accounts.profilesView(viewer).find((p: any) => p.id === "gem") as any)?.contextDefault, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a chat's own most context goes before its profile's default, on the runtimes that take one alone", () => {
  assert.equal(contextOfRun("agy", null, 400_000), 400_000);
  assert.equal(contextOfRun("claude", undefined, 300_000), 300_000);
  assert.equal(contextOfRun("codex", 1_000_000, 300_000), 1_000_000);
  assert.equal(contextOfRun("agy", 200_000, null), 200_000);
  assert.equal(contextOfRun("claude", null, null), undefined);
  assert.equal(contextOfRun("cursor", 200_000, 400_000), undefined);
  assert.equal(contextDefaultOf(50_000), null);
  assert.equal(contextDefaultOf(400_000), 400_000);
  assert.equal(contextDefaultOf(undefined), null);
});

test("an Antigravity CLI context past its hour goes by no reread threshold; another runtime's, or one with a cache of its own, by the station's", () => {
  assert.equal(thresholdFor("agy", AGY_CACHE_MS, 1), 0);
  assert.equal(thresholdFor("agy", 5 * 60_000, 1), 1);
  assert.equal(thresholdFor("claude", AGY_CACHE_MS, 1), 1);
  assert.equal(thresholdFor("agy", AGY_CACHE_MS, undefined), undefined);
});

test("an Antigravity CLI chat's hour counts only where its station is set to; another runtime's, or a cache of its own, always", () => {
  assert.equal(agyCacheOver("agy", AGY_CACHE_MS, false), false);
  assert.equal(agyCacheOver("agy", AGY_CACHE_MS, true), true);
  assert.equal(agyCacheOver("agy", 5 * 60_000, false), true);
  assert.equal(agyCacheOver("claude", AGY_CACHE_MS, false), true);
});
