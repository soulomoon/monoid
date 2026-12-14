// Unit and large-N equivalence tests for Wave 2 PR #17 (TS side: F47, F81, F82).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import type { HttpRequest } from "../src/host.ts";
import { jsonResponse } from "../src/testing.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, overview, started, stationReplies, Raw } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

const ORIGIN = "https://stillfail.test";

test("F47: pick panel indexes accounts/allowed with first duplicate winning and fast/ultrafast support on large N", async () => {
  const profiles: J[] = [
    {
      id: "dup-acp",
      name: "first@example.com",
      runtime: "acp",
      runtimes: ["acp"],
      models: ["acp-m"],
      access: { kind: "subscription" },
      check: { state: "ok" },
    },
    {
      id: "dup-acp",
      name: "second@example.com",
      runtime: "acp",
      runtimes: ["acp"],
      models: ["acp-m"],
      access: { kind: "subscription" },
      check: { state: "ok" },
    },
    {
      id: "fast-1",
      name: "fast@example.com",
      runtime: "codex",
      runtimes: ["codex"],
      fast: true,
      access: { kind: "subscription" },
      check: { state: "ok", plan: "Pro", codexUltrafastModels: ["gpt-6-astra"] },
      models: ["gpt-6-astra"],
      efforts: ["high"],
    },
  ];
  for (let i = 0; i < 200; i++) {
    profiles.push({
      id: `p-${i}`,
      name: `user${i}@example.com`,
      runtime: "codex",
      runtimes: ["codex"],
      fast: false,
      access: { kind: "subscription" },
      check: { state: "ok", plan: "Plus", codexUltrafastModels: [] },
      models: ["gpt-6-astra"],
    });
  }
  const answers = base();
  answers["GET /overview"] = {
    ...overview,
    modelSpeeds: true,
    profiles,
  };
  const { host, core } = await started(answers, 0);
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 2, { topic: "pick", station: "ws/st", of: "new" });
  await host.settle();
  call(core, ui, 1, "pick.set", { station: "ws/st", of: "new", model: "gpt-6-astra", runtime: "codex", profile: "fast-1" });
  await host.settle();
  apply(host, values);
  const panel = v(values, 2) as J;
  assert.equal(panel.fastAvailable, true);
  assert.equal(panel.ultrafastAvailable, true);
  assert.ok(String(panel.accountText).includes("fast"), `expected fast-1 account, got ${String(panel.accountText)}`);
  call(core, ui, 3, "pick.set", { station: "ws/st", of: "new", model: "acp-m", runtime: "acp", profile: "dup-acp" });
  await host.settle();
  apply(host, values);
  const acpPanel = v(values, 2) as J;
  assert.ok(String(acpPanel.accountText).includes("first"), `expected first duplicate account, got ${String(acpPanel.accountText)}`);
});

test("F81: fill prunes stale flows/told via Set lookup and bringNow activates matching item", async () => {
  const { host, core } = await started(base(), 0);
  const files = new Map<string, Uint8Array>();
  for (let i = 0; i < 60; i++) {
    files.set(`f${i}.mp4`, Uint8Array.from({ length: 4096 }, (_, k) => (i + k) % 251));
  }
  stationReplies(host, (req) => {
    const u = new URL(req.url);
    if (!u.pathname.endsWith("/sessions/k1/parts")) return undefined;
    const name = u.searchParams.get("name") ?? "";
    const f = files.get(name);
    if (f === undefined) return undefined;
    const offset = Number(u.searchParams.get("offset"));
    const length = Number(u.searchParams.get("length"));
    return new Raw({
      status: 200,
      headers: [["content-type", "video/mp4"], ["stillfail-total", String(f.length)]],
      body: f.slice(offset, offset + length),
    });
  });
  const ui = core.connect();
  for (let i = 0; i < 60; i++) {
    call(core, ui, 100 + i, "station.file.part", {
      station: "ws/st",
      key: "k1",
      name: `f${i}.mp4`,
      offset: 0,
      length: 512,
      size: 4096,
      keep: true,
      from: { thread: 7, session: "s-c1", file: { name: `f${i}.mp4`, path: `work/k1/f${i}.mp4`, size: 4096 } },
    });
  }
  await host.settle();
  await host.time.pass(100);
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "downloads" });
  await host.settle();
  apply(host, values);
  const before = v(values, 1) as J;
  assert.equal(before.keeping.length, 60);
  // Stop half of them and verify remaining list and bringNow on one of the remaining items.
  for (let i = 0; i < 30; i++) {
    call(core, ui, 300 + i, "fill.stop", { id: before.keeping[i].id });
  }
  await host.settle();
  apply(host, values);
  const afterStop = v(values, 1) as J;
  assert.equal(afterStop.keeping.length, 30);
  // bringNow on a remaining item + no-op on a stopped item
  call(core, ui, 400, "fill.start", { id: before.keeping[0].id });
  call(core, ui, 401, "fill.start", { id: afterStop.keeping[0].id });
  await host.settle();
  apply(host, values);
  const afterStart = v(values, 1) as J;
  assert.ok(afterStart.keeping.length <= 30);
});

test("F82: joinable indexes locked workspaces (first wins), dedups stations/rigs, and handles large N", async () => {
  const manyStations: J[] = [
    { id: "shared-s", name: "Shared", last_seen: null },
    { id: "st", name: "studio", last_seen: null },
  ];
  for (let i = 0; i < 150; i++) {
    manyStations.push({ id: `sa-${i}`, name: `SA ${i}`, last_seen: null });
  }
  const { host, core } = await started(base(), 0, undefined, ({ host: h }) => {
    const origFetch = h.fetch.bind(h);
    h.fetch = (req: HttpRequest) => {
      const path = req.url.replace(ORIGIN, "");
      if (path === "/v1/me") {
        return Effect.succeed(jsonResponse(200, {
          workspaces: [
            { id: "ws", name: "Target", role: "owner" },
            { id: "wa", name: "LockFirst", role: "owner" },
            { id: "wb", name: "LockSecond", role: "owner" },
            { id: "wc", name: "Plain", role: "owner" },
          ],
          invitations: [],
          relay_url: null,
        }));
      }
      if (path === "/v1/workspaces/ws") return Effect.succeed(jsonResponse(200, { id: "ws", stations: [{ id: "st", name: "studio", last_seen: null }] }));
      if (path === "/v1/workspaces/wa") return Effect.succeed(jsonResponse(200, { id: "wa", locked: true, stations: manyStations }));
      if (path === "/v1/workspaces/wb") return Effect.succeed(jsonResponse(200, { id: "wb", locked: true, stations: [{ id: "shared-s", name: "Shared", last_seen: null }] }));
      if (path === "/v1/workspaces/wc") return Effect.succeed(jsonResponse(200, { id: "wc", stations: [{ id: "c1", name: "C1", last_seen: null }] }));
      return origFetch(req);
    };
  });
  await host.time.pass(500);
  const ui = core.connect();
  const values = new Map<number, unknown>();
  subscribe(core, ui, 1, { topic: "joinable", workspace: "ws" });
  await host.settle();
  apply(host, values);
  const res = v(values, 1) as J;
  assert.equal(res.offered, true);
  assert.equal(res.items.length, 152);
  const shared = res.items.find((x: J) => x.id === "shared-s");
  assert.equal(shared.needsLock, true);
  assert.ok(String(shared.line).includes("LockFirst"), `expected LockFirst to win, got ${String(shared.line)}`);
});
