// A Hub row's sampling shared by its pages, and a first one asked while hidden (`hub-shown.ts`), what the Pion
// core's `review_round_nine_test.pion` holds it to.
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

test("a first raw Hub subscription made while hidden waits for the first visible reading",async () => {
  const {core,host,ui,values,sub,reads} = await fixture();
  try {
    call(core,ui,1,"client.focus",{visible:false,focused:false});
    await host.time.pass(100,25);
    sub(100);
    await host.time.pass(2100,25);
    apply(host,values);
    assert.equal(reads(),0);
    assert.equal(values.has(100),false);
    call(core,ui,2,"client.focus",{visible:true,focused:true});
    await host.time.pass(10,1);
    apply(host,values);
    assert.equal(v(values,100).online,true);
  } finally {core.close();}
});

test("additional subscriptions and releases do not add readings to an existing Hub page",async () => {
  const {core,host,ui,values,sub,reads} = await fixture();
  try {
    sub(100);
    await host.time.pass(100,25);
    apply(host,values);
    assert.equal(v(values,100).online,true);
    const before = reads();
    for(let i=0;i<40;i++) {
      await host.time.pass(25,25);
      sub(101);
      core.receive(ui,{kind:"unsubscribe",id:101,unsubscribe:true});
    }
    apply(host,values);
    assert.equal(reads(),before);
    assert.equal(v(values,100).net.samples.length,0);
  } finally {core.close();}
});

test("adding and releasing readers of a paused Hub leaves the hidden interval empty",async () => {
  const {core,host,ui,values,sub,reads} = await fixture();
  try {
    sub(100);
    await host.time.pass(100,25);
    apply(host,values);
    call(core,ui,1,"client.focus",{visible:false,focused:false});
    await host.time.pass(2100,25);
    const start = host.nowMs();
    const before = reads();
    for(let i=0;i<40;i++) {
      await host.time.pass(25,25);
      sub(101);
      core.receive(ui,{kind:"unsubscribe",id:101,unsubscribe:true});
    }
    assert.equal(reads(),before);
    const end = host.nowMs();
    call(core,ui,2,"client.focus",{visible:true,focused:true});
    await host.time.pass(10,1);
    apply(host,values);
    const points = v(values,100).net.samples as {at:number}[];
    assert.deepEqual(points.filter(p => start < p.at && p.at < end),[]);
  } finally {core.close();}
});
