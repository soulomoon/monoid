// The raw Hub link's sampling waits while every window is hidden and goes on as one is shown (`hub-shown.ts`
// `untilShown`), on the page open since before (what the Pion core's `review_round_eight_test.pion` holds it to).
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, type Op } from "../src/delta.ts";
import { HostWire, type HubStatus } from "../src/station/wire.ts";
import { call, subscribe } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

test("raw Hub sampling pauses while all windows are hidden and resumes on the original subscription", async () => {
  let rxBytes = 305;
  let reads = 0;
  const { core, host } = await started(base(), 0, h => Object.assign(new HostWire(h), {
    hubStatus: (): HubStatus => {
      reads++;
      return { host: "hub.example", online: true, reconnecting: false, routedStations: 0, routedStationIds: [],
        net: { path: "hub", relay: "hub.example", rttMs: 12, measured: null, today: null, rxBytes, txBytes: 123, packets: null } };
    },
  }));
  const ui = core.connect();
  let value: unknown;
  async function collect() {
    await host.time.pass(4000,100);
    for (const [,m] of host.takeEmitted()) {
      if (!("id" in m) || m.id !== 100) continue;
      if ("value" in m) value = m.value;
      else if ("delta" in m) value = apply(value,m.delta as Op[]);
    }
    const frame = value as { net?: { rxBytes?: number } } | null;
    return frame?.net?.rxBytes;
  }
  try {
    subscribe(core,ui,100,{topic:"hubNet",workspace:"ws"});
    assert.equal(await collect(),305);
    rxBytes = 4440;
    assert.equal(await collect(),4440);
    call(core,ui,101,"client.focus",{visible:false,focused:false});
    await host.time.pass(2000,100);
    const hiddenReads = reads;
    const hidden = host.nowMs();
    await host.time.pass(10000,100);
    const shown = host.nowMs();
    assert.equal(reads,hiddenReads);
    rxBytes += 100;
    call(core,ui,102,"client.focus",{visible:true,focused:true});
    assert.equal(await collect(),4540);
    const samples = (value as { net: {samples: {at: number}[]} }).net.samples;
    assert.ok(samples.some(s => s.at > shown));
    assert.deepEqual(samples.filter(s => s.at > hidden && s.at < shown),[]);
  } finally {core.close();}
});
