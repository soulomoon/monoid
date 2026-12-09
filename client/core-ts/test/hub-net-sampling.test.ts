// The raw Hub link's figures while its page is open, and no sampling once it closed (what the Pion core's
// `hub_review_round_seven_test.pion` holds it to).
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, type Op } from "../src/delta.ts";
import { HostWire, type HubStatus } from "../src/station/wire.ts";
import { subscribe } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

test("raw Hub byte counters advance while open and sampling stops after the page closes", async () => {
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
    core.receive(ui,{kind:"unsubscribe",id:100,unsubscribe:true});
    await host.time.pass(70_000,1000);
    const atRest = reads;
    await host.time.pass(6000,100);
    assert.equal(reads,atRest);
  } finally {core.close();}
});
