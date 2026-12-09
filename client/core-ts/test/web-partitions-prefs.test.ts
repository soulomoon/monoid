// The built-in browser's store each account keeps its sign-ins in on this device (the prefs' `webPartitions`): a
// random name of it by account, kept, made anew, and let go with null. Never an address.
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

test("the_built_in_browsers_store_of_each_account_is_kept_by_its_name_alone_on_this_device", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 1).webPartitions ?? {}, {});
  assert.ok("ok" in (await ask(host, core, ui, 2, "prefs.set", { webPartitions: { "acct-a": "0f1e2d3c4b5a69788796a5b4c3d2e1f0" } })));
  assert.ok("ok" in (await ask(host, core, ui, 3, "prefs.set", { webPartitions: { "acct-b": "00112233445566778899aabbccddeeff" } })));
  apply(host, values);
  assert.deepEqual(v(values, 1).webPartitions, { "acct-a": "0f1e2d3c4b5a69788796a5b4c3d2e1f0", "acct-b": "00112233445566778899aabbccddeeff" });
  await ask(host, core, ui, 4, "prefs.set", { webPartitions: { "acct-a": null } });
  apply(host, values);
  assert.deepEqual(v(values, 1).webPartitions, { "acct-b": "00112233445566778899aabbccddeeff" });
});
