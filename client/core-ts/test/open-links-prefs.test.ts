// Retired device preference `openLinks` is rejected on `prefs.set` and dropped when still present in stored prefs.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Core } from "../src/core.ts";
import type { Data } from "../src/data.ts";
import * as prefs from "../src/prefs.ts";
import type { FakeHost } from "../src/testing.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { started } from "./station-fixture.ts";

// deno-lint-ignore no-explicit-any
type J = any;

async function ask(host: FakeHost, core: Core, ui: number, id: number, name: string, params: unknown): Promise<J> {
  call(core, ui, id, name, params);
  await host.settle();
  const i = host.emitted.findIndex(([, m]) => (m as J).id === id && ("ok" in (m as J) || "error" in (m as J)));
  if (i < 0) throw new Error(`${name} not answered`);
  const [[, m]] = host.emitted.splice(i, 1);
  return m as J;
}

test("retired_openLinks_pref_is_rejected_on_set", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).openLinks, undefined);
  for (const [id, bad] of [[2, { openLinks: "system" }], [3, { openLinks: "app" }], [4, { openLinks: null }]] as [number, J][]) {
    assert.equal((await ask(host, core, ui, id, "prefs.set", bad)).error.code, "invalid_params");
  }
  apply(host, values);
  assert.equal(v(values, 1).openLinks, undefined);
});

test("retired_openLinks_is_dropped_on_next_prefs_write", () => {
  let kept: J = { openLinks: "system" };
  const data = { get: () => kept, set: (_: unknown, val: unknown) => (kept = val) } as unknown as Data;
  prefs.set(data, { motion: "reduce" }, false, 0);
  assert.equal("openLinks" in kept, false);
  assert.equal(kept.motion, "reduce");
});
