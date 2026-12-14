// Black-box parity of station/test/vault-elsewhere.test.ts (vault-elsewhere-stations.ts' cedar and orchard): a timed
// grant on a station not reached says so (never that it needs an update) and runs again once it is back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { given, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
import { stations } from "./vault-elsewhere-stations.ts";

setupRetireHarness();

test("blackbox: a timed grant on a station not reached says so, never that it needs an update, and runs once it is back", { skip, timeout: 120_000 }, async () => {
  const s = await stations();
  try {
    await s.keepToken();
    const id = await s.granted({ command: "true", station: "orchard" }, true);
    const run = () => s.mcp("secret_run", { grant: id, command: "true" });
    assert.match((await run()).text, /^exit code 0/);
    // orchard gone.
    await s.two.stations[1].stop();
    const gone = await run();
    assert.equal(gone.isError, true);
    assert.match(gone.text, /orchard could not be reached/);
    assert.doesNotMatch(gone.text, /update/);
    // orchard back.
    await s.two.start(1);
    const back = await given("orchard reached again", async () => { const r = await run(); return /^exit code 0/.test(r.text) ? r : null; }, s.two.stations[0].err, 60_000);
    assert.match(back.text, /^exit code 0/);
  } finally {
    await s.close();
  }
});
