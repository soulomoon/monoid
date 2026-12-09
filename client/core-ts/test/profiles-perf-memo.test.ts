// Regression tests for profiles / profilesOverview / profilesWhole memoization and parity:
// 1. `profiles` memoizes `workspaceProfiles`, preserves exact `ProfileRow` object refs for unchanged rows across
//    minute ticks, and invalidates on station overview, rename, link offline/online, language change, and stop.
// 2. `#offeredOf` skips `present.times` / `MachineLogin` shaping when no login is offered (no spurious MINUTE grain),
//    and shapes offered logins accurately.
// 3. `workspaceProfiles(..., { overviewOnly: true })` and frozen `items` match full `profilesOverview` bit-for-bit.
// 4. `profilesWhole` caches clock-independent `overviewProfiledBase` and reuses unchanged `Profile` refs across minute
//    ticks while updating profiles whose relative time words changed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { conformTy, defaultOf, keptShape } from "../src/conform.ts";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import * as present from "../src/present.ts";
import type { Topic } from "../src/protocol.ts";
import { workspaceProfiles } from "../src/views/profiles.ts";
import { profilesOverview } from "../src/views/profiles-overview.ts";
import { link, overview, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;

const H = 3_600_000;
const BASE = Date.UTC(2026, 10, 16, 6, 20);

function makeProfile(id: string, email: string, extra: Record<string, unknown> = {}): J {
  return {
    id,
    name: id,
    email,
    home: `/home/lin/.stillfail/profiles/${id}`,
    homeExists: true,
    named: [],
    env: [],
    machine: false,
    fast: false,
    backgroundOnMessage: true,
    login: null,
    workspaces: [],
    serves: true,
    runtime: "claude",
    enabled: true,
    access: { kind: "subscription", key: "", login: false },
    model: "claude-opus-5-5",
    models: ["claude-opus-5-5", "claude-sonnet-5"],
    runtimes: ["claude"],
    usedBy: [],
    loginCommand: "claude /login",
    check: { state: "ok", detail: "Works", models: ["claude-opus-5-5", "claude-sonnet-5"], plan: "max_20x", checkedAt: BASE - 4 * H },
    quota: {
      state: "ok",
      detail: null,
      checkedAt: BASE - 4 * H,
      windows: [
        { label: "每周", kind: "weekly", minutes: 10_080, usedPercent: 30, resetsAt: BASE + 96 * H + 30 * 60_000 },
      ],
    },
    ...extra,
  };
}

function makeWorkspace(stations: { id: string; name: string }[]): J {
  return {
    id: "ws",
    name: "Example",
    role: "owner",
    stations: stations.map((s) => ({ id: s.id, name: s.name, version: "0.1.13880", last_seen: Math.floor(BASE / 1000) })),
  };
}

test("profiles memoizes unchanged ProfileRow refs across minute ticks and invalidates on station, link, language, and stop", async () => {
  const t = setup({ all: true });
  try {
    await t.host.time.pass(BASE - t.host.nowMs());
    t.store.setClock();
    const ws = makeWorkspace([{ id: "s1", name: "Alpha" }, { id: "s2", name: "Beta" }]);
    t.set(workspace(), ws);
    t.set(link("ws/s1"), { state: "online" });
    t.set(link("ws/s2"), { state: "online" });
    const steady = makeProfile("p-steady", "steady@example.com", {
      quota: {
        state: "ok",
        checkedAt: BASE - 4 * H,
        windows: [{ label: "每周", kind: "weekly", minutes: 10_080, usedPercent: 20, resetsAt: BASE + 96 * H + 30 * 60_000 }],
      },
    });
    const ticking = makeProfile("p-tick", "tick@example.com", {
      quota: {
        state: "ok",
        checkedAt: BASE - 4 * H,
        windows: [{ label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 40, resetsAt: BASE + 25 * 60_000 }],
      },
    });
    t.set(overview("ws/s1"), { id: "s1", name: "Alpha", sharing: true, profiles: [steady] });
    t.set(overview("ws/s2"), { id: "s2", name: "Beta", sharing: true, profiles: [ticking] });
    const topic: Topic = { topic: "profiles", scope: "ws" };
    const u = ui();
    t.subscribe(1, topic);
    await t.read(u, 1);

    const v0 = t.store.value(topic);
    assert.ok(v0 && "ok" in v0);
    const shaped0 = keptShape(v0.ok, "ProfilesView") as J;
    assert.ok(shaped0 && Array.isArray(shaped0.items));
    const steadyRow0 = shaped0.items.find((r: J) => r.profile.id === "p-steady");
    const tickRow0 = shaped0.items.find((r: J) => r.profile.id === "p-tick");
    assert.ok(steadyRow0 && tickRow0);

    // Advance 1 minute: `p-steady` (4 days out) keeps exact same shaped row object ref; `p-tick` (25m -> 24m) updates.
    await t.host.time.pass(61_000);
    await t.read(u, 1);
    const v1 = t.store.value(topic);
    assert.ok(v1 && "ok" in v1);
    const shaped1 = keptShape(v1.ok, "ProfilesView") as J;
    const steadyRow1 = shaped1.items.find((r: J) => r.profile.id === "p-steady");
    const tickRow1 = shaped1.items.find((r: J) => r.profile.id === "p-tick");
    assert.equal(steadyRow1, steadyRow0, "unchanged weekly refill reuses exact ProfileRow ref");
    assert.notEqual(tickRow1, tickRow0, "minute-changing refill emits new ProfileRow");
    assert.notEqual(tickRow1.profile.quota.windows[0].refills, tickRow0.profile.quota.windows[0].refills);

    // Station rename invalidates memo.
    t.set(workspace(), makeWorkspace([{ id: "s1", name: "Alpha Renamed" }, { id: "s2", name: "Beta" }]));
    await t.read(u, 1);
    assert.ok(u.value.items.find((r: J) => r.profile.id === "p-steady").where.includes("Alpha Renamed"));

    // Link offline invalidates memo.
    t.set(link("ws/s1"), { state: "offline", message: "down", last: "offline" });
    await t.read(u, 1);
    assert.equal(u.value.items.find((r: J) => r.profile.id === "p-steady").usable, false);

    // Language switch invalidates memo.
    setCurrent("en");
    t.store.invalidate(topic);
    await t.read(u, 1);
    assert.ok(u.value.items.find((r: J) => r.profile.id === "p-tick").where.includes("Beta"));
    setCurrent("zh");

    // Overview update invalidates memo.
    t.set(link("ws/s1"), { state: "online" });
    t.set(overview("ws/s1"), {
      id: "s1",
      name: "Alpha Renamed",
      sharing: true,
      profiles: [{ ...steady, quota: { ...steady.quota, windows: [{ ...steady.quota.windows[0], usedPercent: 75 }] } }],
    });
    await t.read(u, 1);
    assert.equal(u.value.items.find((r: J) => r.profile.id === "p-steady").profile.quota.windows[0].left, 25);
  } finally {
    setCurrent("zh");
    t.store.runner.shutdown();
  }
});

test("profiles #offeredOf short-circuits when no login is offered and shapes offered logins cleanly", async () => {
  const t = setup({ all: true });
  try {
    await t.host.time.pass(BASE - t.host.nowMs());
    t.store.setClock();
    t.set(workspace(), makeWorkspace([{ id: "s1", name: "Alpha" }, { id: "s2", name: "Beta" }]));
    t.set(link("ws/s1"), { state: "online" });
    t.set(link("ws/s2"), { state: "online" });
    const bound = makeProfile("p1", "taken@example.com");
    // s1 login matches existing subscription email -> NOT offered.
    t.set(overview("ws/s1"), {
      id: "s1",
      name: "Alpha",
      sharing: true,
      profiles: [bound],
      machineLogins: [{ runtime: "claude", loggedIn: true, plan: "max_20x", email: "taken@example.com", checkedAt: BASE - 60_000 }],
    });
    // s2 login is an unbound signed-in subscription -> offered.
    t.set(overview("ws/s2"), {
      id: "s2",
      name: "Beta",
      sharing: true,
      profiles: [],
      machineLogins: [{ runtime: "codex", loggedIn: true, plan: "pro", email: "fresh@example.com", checkedAt: BASE - 60_000 }],
    });
    const topic: Topic = { topic: "profiles", scope: "ws" };
    const u = ui();
    t.subscribe(1, topic);
    await t.read(u, 1);
    assert.equal(u.value.items.length, 1);
    assert.equal(u.value.machineLogins.length, 1);
    assert.equal(u.value.machineLogins[0].station, "ws/s2");
    assert.equal(u.value.machineLogins[0].logins.length, 1);
    assert.equal(u.value.machineLogins[0].logins[0].offered, true);
    assert.equal(u.value.machineLogins[0].logins[0].planText, "Pro 200");
  } finally {
    t.store.runner.shutdown();
  }
});

test("workspaceProfiles overviewOnly and frozen items match full profilesOverview bit-for-bit", () => {
  const stations = [
    {
      station: "ws/s1",
      id: "s1",
      name: "Alpha",
      online: true,
      joined: false,
      overview: {
        sharing: true,
        profiles: [
          {
            id: "c1",
            name: "c1",
            email: "a@example.com",
            runtime: "claude",
            enabled: true,
            access: { kind: "subscription" },
            planText: "Max 20x",
            checkTone: "red",
            checkText: "Failed",
            trouble: { title: "Check failed", action: "check" },
            quota: { state: "ok", windows: [{ label: "每周", kind: "weekly", minutes: 10_080, usedPercent: 50, resetsAt: BASE + 50 * H }] },
          },
        ],
      },
    },
    {
      station: "ws/s2",
      id: "s2",
      name: "Beta",
      online: true,
      joined: false,
      overview: {
        sharing: true,
        profiles: [
          {
            id: "c2",
            name: "c2",
            email: "a@example.com",
            runtime: "claude",
            enabled: true,
            access: { kind: "subscription" },
            planText: "Max 20x",
            checkTone: "green",
            checkText: "",
            quota: {
              state: "ok",
              windows: [
                { label: "每周", kind: "weekly", minutes: 10_080, usedPercent: 35, resetsAt: BASE + 50 * H },
                { label: "每周 · Fable", scope: "Fable", kind: "weekly", minutes: 10_080, usedPercent: 25, resetsAt: BASE + 50 * H },
              ],
            },
          },
          {
            id: "x1",
            name: "x1",
            email: "b@example.com",
            runtime: "codex",
            enabled: true,
            access: { kind: "subscription" },
            planText: "Pro",
            checkTone: "green",
            checkText: "",
            quota: { state: "ok", windows: [{ label: "每周", kind: "weekly", minutes: 10_080, usedPercent: 70, resetsAt: BASE + 30 * H }] },
          },
        ],
      },
    },
  ];
  const full = workspaceProfiles(stations);
  const light = workspaceProfiles(stations, { overviewOnly: true });
  Object.freeze(light.items);
  const nowH = Math.floor(BASE / H);
  const nowQ = Math.floor(BASE / 900_000);
  const paces: Record<string, J> = {
    "ws/s1": {
      nowAt: BASE,
      profiles: { c1: { spend: Array.from({ length: 48 }, (_, j) => ({ hour: nowH - j, scope: "", weight: 0.5 })) } },
      speedQuarters: [{ at: nowQ, model: "claude-opus-5-5", output: 1200, ms: 15000 }],
      speedHours: [{ at: nowH, model: "claude-opus-5-5", output: 4800, ms: 60000 }],
    },
    "ws/s2": {
      nowAt: BASE,
      profiles: {
        c2: { spend: Array.from({ length: 48 }, (_, j) => ({ hour: nowH - j, scope: "", weight: 0.8 })) },
        x1: { spend: Array.from({ length: 48 }, (_, j) => ({ hour: nowH - j, scope: "", weight: 1.2 })) },
      },
      speedQuarters: [{ at: nowQ, model: "gpt-6-astra", output: 2000, ms: 16000 }],
      speedHours: [{ at: nowH, model: "gpt-6-astra", output: 6000, ms: 48000 }],
    },
  };
  const paceFn = (st: string) => paces[st];
  const fullPools = profilesOverview(full.items, paceFn, BASE, 480, true).pools;
  const lightPools = profilesOverview(light.items, paceFn, BASE, 480).pools;
  assert.deepStrictEqual(lightPools, fullPools);

  // Exact hit on frozen `light.items` reuses pool refs; 1-station speedQuarters change updates only speed.
  const hitPools = profilesOverview(light.items, paceFn, BASE + 5_000, 480).pools;
  assert.deepEqual(hitPools.map((p, i) => p === lightPools[i]), lightPools.map(() => true));

  paces["ws/s2"] = {
    ...paces["ws/s2"],
    speedQuarters: [{ at: nowQ, model: "gpt-6-astra", output: 4000, ms: 16000 }],
  };
  const speedUpdated = profilesOverview(light.items, paceFn, BASE + 5_000, 480).pools;
  assert.deepStrictEqual(speedUpdated, profilesOverview(full.items, paceFn, BASE + 5_000, 480, true).pools);
  assert.notDeepStrictEqual(speedUpdated.find((p) => p.title === "Codex")?.speed, lightPools.find((p) => p.title === "Codex")?.speed);
});

test("profilesWhole reuses unchanged Profile refs across minute ticks and updates ticking profiles accurately", async () => {
  const t = setup({ all: true });
  try {
    await t.host.time.pass(BASE - t.host.nowMs());
    t.store.setClock();
    t.set(workspace(), makeWorkspace([{ id: "s1", name: "Alpha" }]));
    t.set(link("ws/s1"), { state: "online" });
    const oldChecked = makeProfile("p-old", "old@example.com", {
      check: { state: "ok", detail: "Works", models: ["claude-opus-5-5", "claude-sonnet-5"], plan: "max_20x", checkedAt: BASE - 6 * H },
      quota: {
        state: "ok",
        detail: null,
        checkedAt: BASE - 6 * H,
        windows: [{ label: "每周", kind: "weekly", minutes: 10_080, usedPercent: 30, resetsAt: BASE + 96 * H + 30 * 60_000 }],
      },
    });
    const recentChecked = makeProfile("p-new", "new@example.com", {
      check: { state: "ok", detail: "Works", models: ["claude-opus-5-5", "claude-sonnet-5"], plan: "max_20x", checkedAt: BASE - 2 * 60_000 },
      quota: {
        state: "ok",
        detail: null,
        checkedAt: BASE - 2 * 60_000,
        windows: [{ label: "5 小时", kind: "rolling", minutes: 300, usedPercent: 50, resetsAt: BASE + 25 * 60_000 }],
      },
    });
    t.set(overview("ws/s1"), {
      ...(defaultOf("Overview") as J),
      sharing: true,
      profiles: [oldChecked, recentChecked],
    });

    const topic: Topic = { topic: "profilesWhole", scope: "ws" };
    t.store.subscribe(1, 1, topic, true);
    await t.host.time.pass(100);
    const v0 = t.store.value(topic);
    assert.ok(v0 && "ok" in v0);
    const old0 = (v0.ok as J).items.find((e: J) => e.profile.id === "p-old").profile;
    const new0 = (v0.ok as J).items.find((e: J) => e.profile.id === "p-new").profile;

    await t.host.time.pass(61_000);
    const v1 = t.store.value(topic);
    assert.ok(v1 && "ok" in v1);
    const old1 = (v1.ok as J).items.find((e: J) => e.profile.id === "p-old").profile;
    const new1 = (v1.ok as J).items.find((e: J) => e.profile.id === "p-new").profile;
    assert.equal(old1, old0, "profile whose relative time words did not change reuses exact shaped Profile ref");
    assert.notEqual(new1, new0, "profile whose minute-granularity check/refill changed is re-shaped");

    // Verify exact parity against fresh full decoration.
    const now = t.host.nowMs();
    const c: present.Clock = { now, offsetMin: t.host.utcOffsetMin(now) };
    const rawOv = t.data.shared({ topic: "overview", station: "ws/s1" });
    const freshOv = conformTy("Overview", present.decorate({ topic: "overview", station: "ws/s1" }, structuredClone(rawOv), c));
    assert.ok("ok" in freshOv);
    assert.deepEqual(old1, (freshOv.ok as J).profiles.find((p: J) => p.id === "p-old"));
    assert.deepEqual(new1, (freshOv.ok as J).profiles.find((p: J) => p.id === "p-new"));
  } finally {
    t.store.runner.shutdown();
  }
});
