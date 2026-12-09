// Whether this device looks stations up in the Mainline DHT (prefs `dht`, prefs.ts `dhtOn`): on unless turned off,
// said on the `prefs` topic as kept, `off` the one value taken.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, call, subscribe, v } from "./helpers.ts";
import { started } from "./station-fixture.ts";

test("the_dht_is_on_until_turned_off_on_this_device_and_off_is_the_one_value_taken", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).dht, undefined, "none kept: on");
  call(core, ui, 2, "prefs.set", { dht: "off" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).dht, "off");
  call(core, ui, 3, "prefs.set", { dht: "on" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).dht, "off", "a value other than off refused, what was kept stays");
  call(core, ui, 4, "prefs.set", { dht: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).dht, undefined, "taken away: on again");
  core.close();
});

test("mesh_dscp_accepts_1_to_63_rejects_invalid_and_clears_with_null", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.equal(v(values, 1).meshDscp, undefined, "none kept: off");
  call(core, ui, 2, "prefs.set", { meshDscp: "43" });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).meshDscp, "43");
  for (const [id, bad] of [[3, "0"], [4, "64"], [5, "01"], [6, "abc"], [7, 43]] as const) {
    call(core, ui, id, "prefs.set", { meshDscp: bad });
    await host.settle();
    apply(host, values);
    assert.equal(v(values, 1).meshDscp, "43", `invalid meshDscp ${String(bad)} refused, kept value stays`);
  }
  call(core, ui, 8, "prefs.set", { meshDscp: null });
  await host.settle();
  apply(host, values);
  assert.equal(v(values, 1).meshDscp, undefined, "cleared: off again");
  core.close();
});
