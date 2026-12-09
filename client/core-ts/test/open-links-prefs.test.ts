// Where external http(s) links open on this device (the prefs' `openLinks`): `system`, `app`, or none for the built-in browser; refused where wrong.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Core } from "../src/core.ts";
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

test("openLinks_is_kept_system_or_app_on_this_device_and_none_goes_back_to_default", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).openLinks, undefined);
  await ask(host, core, ui, 2, "prefs.set", { openLinks: "system" });
  apply(host, values);
  assert.equal(v(values, 1).openLinks, "system");
  await ask(host, core, ui, 3, "prefs.set", { openLinks: "app" });
  apply(host, values);
  assert.equal(v(values, 1).openLinks, "app");
  for (const [id, bad] of [[4, { openLinks: "browser" }], [5, { openLinks: true }], [6, { openLinks: "" }]] as [number, J][]) {
    assert.equal((await ask(host, core, ui, id, "prefs.set", bad)).error.code, "invalid_params");
  }
  apply(host, values);
  assert.equal(v(values, 1).openLinks, "app");
  await ask(host, core, ui, 7, "prefs.set", { openLinks: null });
  apply(host, values);
  assert.equal(v(values, 1).openLinks, undefined);
});
