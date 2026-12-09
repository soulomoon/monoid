// The Hub row and its raw link take their first figures together once a page is shown (`hub-shown.ts`), what the
// Pion core's `review_round_ten_test.pion` holds it to.
import assert from "node:assert/strict";
import { test } from "node:test";
import { HostWire, type HubStatus } from "../src/station/wire.ts";
import { apply, call, subscribe, v } from "./helpers.ts";
import { base, started } from "./station-fixture.ts";

async function fixture() {
  let reads = 0;
  const { core, host } = await started(base(), 0, h => Object.assign(new HostWire(h), {
    hubStatus: (): HubStatus => {
      reads++;
      return {host:"hub.example",online:true,reconnecting:false,routedStations:0,routedStationIds:[],
        net:{path:"hub",relay:"hub.example",rttMs:12,measured:null,today:null,rxBytes:305,txBytes:123,packets:null}};
    },
  }));
  const ui = core.connect();
  const values = new Map<number, unknown>();
  const sub = (id: number) => subscribe(core,ui,id,{topic:"hubNet",workspace:"ws"});
  return { core, host, ui, values, sub, reads: () => reads };
}

test("the Hub row and the raw link share the first visible reading", async () => {
  const {core,host,ui,values,sub,reads} = await fixture();
  try {
    call(core,ui,1,"client.focus",{visible:false,focused:false});
    await host.time.pass(100,25);
    subscribe(core,ui,99,{topic:"hub",scope:"ws"});
    sub(100);
    await host.time.pass(2100,25);
    apply(host,values);
    assert.equal(reads(),0);
    assert.equal(values.has(99),false);
    assert.equal(values.has(100),false);
    call(core,ui,2,"client.focus",{visible:true,focused:true});
    await host.time.pass(25,1);
    apply(host,values);
    assert.equal(v(values,99).online,true);
    assert.equal(v(values,100).online,true);
    assert.equal(v(values,100).net.samples.length,0);
  } finally {core.close();}
});
