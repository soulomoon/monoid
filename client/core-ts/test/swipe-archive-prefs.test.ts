// Whether a chat's row swiped left with a finger archives it on this device (prefs `swipeArchive`): on unless turned
// off, said on the `prefs` topic as kept, `off` the one value taken.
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

test("swipe_archive_is_on_until_turned_off_on_this_device_and_off_is_the_one_value_taken", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).swipeArchive, undefined, "none kept: on");
  await ask(host, core, ui, 2, "prefs.set", { swipeArchive: "off" });
  apply(host, values);
  assert.equal(v(values, 1).swipeArchive, "off");
  for (const [id, bad] of [[3, "on"], [4, ""], [5, true]] as [number, J][]) {
    assert.equal((await ask(host, core, ui, id, "prefs.set", { swipeArchive: bad })).error.code, "invalid_params", JSON.stringify(bad));
  }
  apply(host, values);
  assert.equal(v(values, 1).swipeArchive, "off", "what was kept stays");
  await ask(host, core, ui, 6, "prefs.set", { swipeArchive: null });
  apply(host, values);
  assert.equal(v(values, 1).swipeArchive, undefined, "taken away: on again");
  core.close();
});
