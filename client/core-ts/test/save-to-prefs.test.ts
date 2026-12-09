// Where a secret an agent asks to keep was last chosen to go on this device (the prefs' `saveTo`), by workspace:
// kept, changed, and let go with null.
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

test("where_a_secret_to_keep_goes_is_kept_by_workspace_on_this_device", async () => {
  const { host, core } = await started();
  const ui = core.connect();
  subscribe(core, ui, 1, { topic: "prefs" });
  await host.settle();
  const values = new Map();
  apply(host, values);
  assert.deepEqual(v(values, 1).saveTo ?? {}, {});
  assert.ok("ok" in (await ask(host, core, ui, 2, "prefs.set", { saveTo: { ws1: "bitwarden:" } })));
  assert.ok("ok" in (await ask(host, core, ui, 3, "prefs.set", { saveTo: { ws2: "v-ws" } })));
  apply(host, values);
  assert.deepEqual(v(values, 1).saveTo, { ws1: "bitwarden:", ws2: "v-ws" });
  await ask(host, core, ui, 4, "prefs.set", { saveTo: { ws1: null } });
  apply(host, values);
  assert.deepEqual(v(values, 1).saveTo, { ws2: "v-ws" });
});
