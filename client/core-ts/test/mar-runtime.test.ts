import assert from "node:assert/strict";
import test from "node:test";
import { RUNTIMES, runtimeLabel, runtimeShort } from "../src/format.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";
import { holdLanguage } from "../src/i18n.ts";
import { groups, ProfileFlows, stationRuntimes } from "../src/forms.ts";
import { uses, runtimes } from "../src/shapes/providers.ts";
import { runtimes as choices } from "../src/views/models.ts";
import { fallback } from "../src/shapes/reasoning.ts";

test("MAR uses an existing account only where listed and needs a model", () => {
  assert.deepEqual(RUNTIMES.slice(12), ["acp", "mar"]);
  assert.equal(runtimeLabel("mar"), "Monoid Agent Runtime");
  assert.equal(runtimeShort("mar"), "MAR");
  assert.deepEqual(fallback("mar"), []);
  assert.ok(!stationRuntimes({ updates: [] }).includes("mar"));
  const listed = stationRuntimes({ updates: [{ id: "mar", installed: true }] });
  assert.ok(listed.includes("mar"));
  const tiles = groups(["llama-cpp"], listed).flatMap((g) => g.providers);
  assert.ok(!tiles.some((t) => t.runtime === "mar"));
  const local = runtimes(uses({ anthropic: "http://localhost", chat: null, responses: null, decision: null }, "llama-cpp"));
  assert.deepEqual(local, ["claude", "mar"]);
  const profile = { runtimes: local, models: ["named/M"] };
  assert.deepEqual(choices({ profiles: [profile, profile] }), local.map((runtime) => ({ runtime, models: ["named/M"] })));
  assert.deepEqual(choices({ profiles: [{ ...profile, models: [] }, { ...profile, enabled: false }] }), []);
});

test("Kimi Code lists MAR on supporting stations while Claude subscriptions never do", () => {
  holdLanguage();
  for (const provider of ["moonshotai", "anthropic"]) {
    const host = new FakeHost();
    const store = new Store(host, new Runner(host.time.clock));
    store.setSource({ start: () => {}, stop: () => {} });
    const overview = { topic: "overview", station: "ws/st" } as const;
    store.watch(overview, () => {});
    store.watch({ topic: "workspace", workspace: "ws" }, () => {});
    const flow = new ProfileFlows(store);
    const topic = { topic: "profileFlow", station: "ws/st", form: "mar" } as const;
    flow.change(topic, 1, "open", {});
    store.set(overview, { ok: { apiProviders: [{ id: "moonshotai" }, { id: "kimi-code" }], updates: [{ id: "mar" }] } });
    flow.change(topic, 1, "edit", { provider });
    flow.change(topic, 1, "edit", { method: "plan" });
    const uses = flow.value(topic).usesLine;
    assert.match(uses, /Claude Code/);
    assert.equal(uses.includes("Monoid Agent Runtime"), provider === "moonshotai");
  }
});
