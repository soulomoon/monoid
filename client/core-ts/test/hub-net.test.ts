// The raw Hub link's page (`hubNet`, station/hub-shown.ts) follows the Hub's status: the Hub's figures while it carries
// the workspace, `null` once it does not, for a page open since before and a new one alike (what the Pion core's
// `review_round_six_test.pion` holds it to).
import assert from "node:assert/strict";
import { test } from "node:test";
import { apply, type Op } from "../src/delta.ts";
import { HostWire, type HubStatus } from "../src/station/wire.ts";
import { subscribe } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

test("raw hubNet follows a live Hub through route removal and agrees with a fresh subscription", async () => {
  let status: HubStatus | null = {host: "hub.example", online: true, reconnecting: false, routedStations: 1, routedStationIds:["ws/a"], net:null};
  const { core, host } = await started(base(), 0, h => Object.assign(new HostWire(h), {hubStatus: () => status}));
  const ui = core.connect();
  const views = new Map();
  const read = async () => {
    await host.time.pass(3500,100);
    for (const [,m] of host.takeEmitted()) {
      if ("value" in m) views.set(m.id,m.value);
      else if ("delta" in m) views.set(m.id,apply(views.get(m.id),m.delta as Op[]));
    }
  };
  try {
    subscribe(core,ui,100,{topic:"hubNet",workspace:"ws"});
    await read();
    assert.equal(views.get(100)?.online,true);
    assert.equal(views.get(100)?.routedStations,1);
    status=null;
    await read();
    subscribe(core,ui,101,{topic:"hubNet",workspace:"ws"});
    await read();
    assert.equal(views.get(100),null);
    assert.equal(views.get(101),null);
  } finally {core.close();}
});
