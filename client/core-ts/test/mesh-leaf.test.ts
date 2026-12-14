import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect, Fiber, Queue } from "effect";
import { CoreError } from "../src/error.ts";
import { ATTACH_TIMEOUT_MS, FOLLOW_INIT_TIMEOUT_MS, LeafLinks } from "../src/station/mesh-leaf.ts";
import type { IrohEndpoint, IrohLeafAttachment, IrohMeshDescriptor, IrohMeshScope } from "../src/iroh.ts";
import type { Link, Reply } from "../src/mesh.ts";
import { formatPrepareTrace, type PrepareTrace } from "../src/record.ts";
import { Runner } from "../src/runtime.ts";
import { run } from "./run.ts";
import { SimTime } from "./sim-iroh.ts";

const scope="13".repeat(32), ingress="14".repeat(32), target="15".repeat(32);
const bytes=(n:number)=>Array(32).fill(n);
const binding=(n:number,transit:boolean)=>({scope:bytes(19),policy:bytes(0),endpoint:bytes(n),neighbor:bytes(n+1),generation:1,transit,signature:Array(64).fill(0)});
const issuer={binding:binding(20,true),address:{id:ingress,addrs:[]}};
const destination={binding:binding(21,true),address:{id:target,addrs:[]}};
const refusing={binding:binding(25,true),address:{id:"19".repeat(32),addrs:[]}};
const leaf={binding:binding(22,false),address:{id:"16".repeat(32),addrs:[]}} satisfies IrohMeshDescriptor;

async function lifecycle() {
  const events=await run(Queue.unbounded<Uint8Array|null>()),reading=await run(Queue.unbounded<void>());
  const configured:IrohMeshScope[]=[],removed:string[]=[],attached:IrohLeafAttachment[]=[];
  let closed:string|null=null;
  const endpoint={
    meshConfigure:(config:IrohMeshScope)=>Effect.sync(()=>{configured.push(config);return leaf;}),
    meshRemove:(scope:string)=>Effect.sync(()=>{removed.push(scope);}),
    meshUseLeaf:({attachment}:{attachment:IrohLeafAttachment})=>Effect.sync(()=>{attached.push(attachment);}),
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>closed,conn:{remoteId:()=>ingress},request:(head:{method:string})=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(attached.length+1),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  await run(Queue.take(reading));
  return {configured,removed,attached,
    update:async(config:IrohMeshScope)=>{Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));await run(Queue.take(reading));},
    prepare:()=>run(manager.prepare(`workspace/${target}`,endpoint)),
    close:async()=>{closed="closed";Queue.offerUnsafe(events,null);await run(Fiber.await(following));},
    interrupt:()=>run(Fiber.interrupt(following)),
  };
}

test("an unused leaf scope never binds or removes an endpoint, including updates and scope changes",async()=>{
  const f=await lifecycle();
  try {
    await f.update({scope,transit:true,relayUrls:[],peers:[issuer]});
    assert.equal(f.configured.length,0,"one connected station needs no inner endpoint");
    await f.update({scope,transit:true,relayUrls:["https://relay.invalid/"],peers:[issuer]});
    await f.update({scope:"23".repeat(32),transit:true,relayUrls:[],peers:[issuer]});
    await f.close();
    assert.deepEqual(f.configured,[]);
    assert.deepEqual(f.removed,[]);
  } finally {await f.interrupt();}
});

test("the first descriptor peer binds once and attaches; updates, scope changes and close release built scopes",async()=>{
  const f=await lifecycle();
  try {
    const config={scope,transit:true,relayUrls:[],peers:[issuer,destination]};
    await f.update(config);
    assert.equal(f.configured.length,0);
    assert.equal(await f.prepare(),scope);
    assert.equal(await f.prepare(),scope);
    assert.equal(f.configured.length,1);
    assert.equal(f.configured[0].transit,false,"a browser cannot become a transit peer");
    assert.equal(f.attached.length,1);
    await f.update({...config,relayUrls:["https://relay.invalid/"]});
    assert.equal(f.configured.length,2);
    assert.equal(f.attached.length,1,"an address update keeps the attachment");
    assert.deepEqual(f.removed,[]);
    const next="23".repeat(32);
    await f.update({...config,scope:next});
    assert.equal(f.configured.length,3);
    assert.equal(f.attached.length,2);
    assert.deepEqual(f.removed,[scope]);
    await f.close();
    assert.deepEqual(f.removed,[scope,next]);
  } finally {await f.interrupt();}
});

test("unrelated address updates preserve a live attachment; issuer generation change replaces it",async()=>{
  const events=await run(Queue.unbounded<Uint8Array|null>()), reading=await run(Queue.unbounded<void>());
  const legacy="17".repeat(32);
  let current:IrohMeshScope & {stations?:string[]}={scope,transit:false,relayUrls:[],peers:[issuer,destination,refusing],stations:[ingress,target,legacy]};
  let signed=0,detached=0,refused=0;
  const endpoint={
    meshConfigure:(config:IrohMeshScope)=>Effect.sync(()=>{current=config;return leaf;}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.sync(()=>{detached++;}),
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(head:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    if((JSON.parse(new TextDecoder().decode(body)) as {target:string}).target==="19".repeat(32)){
      refused++;const none=yield* Queue.unbounded<Uint8Array|null>();Queue.offerUnsafe(none,null);
      return {status:403,body:{take:Queue.take(none)},cancel:()=>{}} as unknown as Reply;
    }
    signed++;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:current.peers[0].binding,leaf:leaf.binding,target:bytes(21),id:bytes(signed),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  const update=async(config:IrohMeshScope)=>{
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading));
    await run(manager.prepare(`workspace/${target}`,endpoint));
  };
  try {
    await run(Queue.take(reading));
    await update(current);assert.deepEqual([signed,detached],[1,0]);
    assert.equal(await run(manager.prepare(`workspace/${legacy}`,endpoint)),undefined,"admitted old station without descriptor retains legacy dial");
    assert.deepEqual([signed,detached],[1,0],"legacy compatibility asks for no attachment");
    assert.equal(await run(manager.prepare(`workspace/${"18".repeat(32)}`,endpoint)),undefined,"a station without a descriptor here (not yet in the lock, not protected, not yet synced) is dialled as before");
    assert.deepEqual([signed,detached,refused],[1,0,0],"dialling it as before asks this station for no attachment");
    await assert.rejects(run(manager.prepare(`workspace/${"19".repeat(32)}`,endpoint)),/leaf admission refused \(403\)/,"a refused descriptor-bearing peer is never downgraded");
    assert.deepEqual([signed,detached,refused],[1,0,1]);
    await update({...current,peers:[{...issuer,address:{id:ingress,addrs:[{Ip:"127.0.0.1:99"}]}},destination]});
    assert.deepEqual([signed,detached],[1,0],"ordinary address update neither revokes nor asks for a new attachment");
    await update({...current,peers:[{...issuer,binding:{...issuer.binding,generation:2}},destination]});
    assert.deepEqual([signed,detached],[2,1],"issuer generation change withdraws the old attachment");
  }finally{await run(Fiber.interrupt(following));}
});

test("prepare trace records substages, cached hits, and exact stuck stage on lock or hanging POST",async()=>{
  const events=await run(Queue.unbounded<Uint8Array|null>()),reading=await run(Queue.unbounded<void>());
  let now=0;
  let holdPost:Deferred.Deferred<Reply>|null=null;
  let postEntered:Deferred.Deferred<void>|null=null;
  let holdConfigure:Deferred.Deferred<void>|null=null;
  let configureEntered:Deferred.Deferred<void>|null=null;
  const makeTrace=():PrepareTrace=>({now:()=>now,stage:"enter",doneMs:-1});
  const endpoint={
    meshConfigure:()=>Effect.gen(function*(){
      if(holdConfigure){
        if(configureEntered)Deferred.doneUnsafe(configureEntered,Effect.void);
        yield* Deferred.await(holdConfigure);
      }
      now+=15;
      return leaf;
    }),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.sync(()=>{now+=5;}),
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(head:{method:string})=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    if(holdPost){
      if(postEntered)Deferred.doneUnsafe(postEntered,Effect.void);
      return yield* Deferred.await(holdPost);
    }
    now+=40;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(1),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Effect.suspend(()=>{now+=10;return Queue.take(response);})},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await run(Queue.take(reading));
    const tNoCfg=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tNoCfg)),undefined);
    assert.equal(formatPrepareTrace(tNoCfg),`skip:no-config@${ingress.slice(0,8)}`);

    // First attach records configure, post-head, post-body, use, done
    const config={scope,transit:false,relayUrls:[],peers:[issuer,destination,refusing]};
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading));

    const tSelf=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${ingress}`,endpoint,tSelf)),undefined);
    assert.equal(formatPrepareTrace(tSelf),`skip:self@${ingress.slice(0,8)}`);

    const tNoPeer=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${"18".repeat(32)}`,endpoint,tNoPeer)),undefined);
    assert.equal(formatPrepareTrace(tNoPeer),`skip:no-peer@${ingress.slice(0,8)}`);

    now=0;
    const tFirst=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tFirst)),scope);
    assert.equal(tFirst.stage,"done");
    assert.equal(tFirst.configureMs,15);
    assert.equal(tFirst.postHeadMs,40);
    assert.equal(tFirst.useMs,5);
    assert.equal(tFirst.ingress,ingress.slice(0,8));

    // Second attach hits cache
    now=0;
    const tCached=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tCached)),scope);
    assert.equal(tCached.stage,"cached");
    assert.equal(tCached.doneMs,0);

    // Trigger #follow reconfigure with a held meshConfigure so #follow holds slot.lock
    holdConfigure=Deferred.makeUnsafe<void>();
    configureEntered=Deferred.makeUnsafe<void>();
    holdPost=Deferred.makeUnsafe<Reply>();
    postEntered=Deferred.makeUnsafe<void>();
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify({...config,peers:[{...issuer,binding:{...issuer.binding,generation:2}},destination,refusing]})+"\n"));
    await run(Deferred.await(configureEntered));

    // Concurrent prepare interrupted while waiting on slot.lock reports stuck:lock + heldBy
    now=10003;
    const tLock=makeTrace();
    const lockFiber=Effect.runFork(manager.prepare(`workspace/${target}`,endpoint,tLock));
    await new Promise((r)=>setTimeout(r,10));
    await run(Fiber.interrupt(lockFiber));
    assert.equal(tLock.stage,"lock");
    assert.equal(tLock.doneMs,-1);
    assert.equal(tLock.heldBy,"follow:configure");
    assert.equal(formatPrepareTrace(tLock),`stuck:lock(10003ms:held=follow:configure)@${ingress.slice(0,8)}`);

    // Release #follow's meshConfigure so it enters Phase 2 POST outside slot.lock; concurrent prepare on the same target coalesces (reports stuck:post-head, not stuck:lock)
    Deferred.doneUnsafe(holdConfigure,Effect.void);
    holdConfigure=null;
    configureEntered=null;
    await run(Deferred.await(postEntered));
    now=0;
    const tCoalesce=makeTrace();
    const coalesceFiber=Effect.runFork(manager.prepare(`workspace/${target}`,endpoint,tCoalesce));
    await new Promise((r)=>setTimeout(r,10));
    now=10002;
    await run(Fiber.interrupt(coalesceFiber));
    assert.equal(tCoalesce.stage,"post-head");
    assert.equal(tCoalesce.doneMs,-1);
    assert.equal(formatPrepareTrace(tCoalesce),`stuck:post-head(10002ms:lock=0)@${ingress.slice(0,8)}`);

    // Release #follow's POST cleanly with a 200 attachment so #follow finishes
    const okAttachment={scope:bytes(19),policy:bytes(0),issuer:{...issuer.binding,generation:2},leaf:leaf.binding,target:bytes(21),id:bytes(2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const okBody=await run(Queue.unbounded<Uint8Array|null>());
    Queue.offerUnsafe(okBody,new TextEncoder().encode(JSON.stringify({attachment:okAttachment})));
    Queue.offerUnsafe(okBody,null);
    Deferred.doneUnsafe(holdPost,Effect.succeed({status:200,body:{take:Queue.take(okBody)},cancel:()=>{}} as unknown as Reply));
    await run(Queue.take(reading));

    // Now hang prepare's own POST on an uncached peer (`refusing` target id) and interrupt it
    holdPost=Deferred.makeUnsafe<Reply>();
    postEntered=Deferred.makeUnsafe<void>();
    now=0;
    const tPost=makeTrace();
    const postFiber=Effect.runFork(manager.prepare(`workspace/${"19".repeat(32)}`,endpoint,tPost));
    await run(Deferred.await(postEntered));
    now=10004;
    await run(Fiber.interrupt(postFiber));
    assert.equal(tPost.stage,"post-head");
    assert.equal(tPost.doneMs,-1);
    assert.equal(tPost.ingress,ingress.slice(0,8));
    assert.equal(formatPrepareTrace(tPost),`stuck:post-head(10004ms:lock=0)@${ingress.slice(0,8)}`);
  } finally {await run(Fiber.interrupt(following));}
});

test("coexisting old-lane peers skip inner attachment without blocking active-lane targets or policy rollouts",async()=>{
  const events=await run(Queue.unbounded<Uint8Array|null>()),reading=await run(Queue.unbounded<void>());
  const staleTarget="1a".repeat(32);
  const oldPolicy=bytes(1),newPolicy=bytes(2);
  const withPolicy=(d:IrohMeshDescriptor,policy:number[]):IrohMeshDescriptor=>({...d,binding:{...d.binding,policy}});
  const stalePeer={binding:{...binding(26,true),policy:oldPolicy},address:{id:staleTarget,addrs:[]}};
  let activePolicy=newPolicy;
  let configured=0,signed=0,detached=0;
  const makeTrace=():PrepareTrace=>({now:()=>0,stage:"enter",doneMs:-1});
  const endpoint={
    meshConfigure:()=>Effect.sync(()=>{configured++;return withPolicy(leaf,activePolicy);}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.sync(()=>{detached++;}),
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(head:{method:string})=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    signed++;
    const attachment={scope:bytes(19),policy:activePolicy,issuer:{...issuer.binding,policy:activePolicy},leaf:{...leaf.binding,policy:activePolicy},target:bytes(21),id:bytes(signed),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  const push=async(config:IrohMeshScope)=>{
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading));
  };
  try {
    await run(Queue.take(reading));
    await push({scope,transit:false,relayUrls:["https://new.invalid/"],peers:[withPolicy(issuer,newPolicy),withPolicy(destination,newPolicy),stalePeer]});

    // Stale-lane peer skips before configuring an inner endpoint or asking ingress for an attachment
    const tStale=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${staleTarget}`,endpoint,tStale)),undefined);
    assert.equal(formatPrepareTrace(tStale),`skip:policy-lane@${ingress.slice(0,8)}`);
    assert.deepEqual([configured,signed,detached],[0,0,0]);

    // Active-lane target configures once and attaches despite stalePeer in config.peers
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.deepEqual([configured,signed,detached],[1,1,0]);

    // Policy rolls to lane 3 before issuer and destination publish lane-3 bindings:
    // detach the lane-2 attachment without posting a doomed lane-3 attach to a lane-2 issuer
    const nextPolicy=bytes(3);
    activePolicy=nextPolicy;
    await push({scope,transit:false,relayUrls:["https://next.invalid/"],peers:[withPolicy(issuer,newPolicy),withPolicy(destination,newPolicy),stalePeer]});
    assert.deepEqual([configured,signed,detached],[2,1,1]);

    const tMidRollout=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tMidRollout)),undefined);
    assert.equal(formatPrepareTrace(tMidRollout),`skip:policy-lane@${ingress.slice(0,8)}`);
    assert.deepEqual([configured,signed,detached],[2,1,1]);

    // Once issuer and destination publish lane-3 bindings, prepare attaches cleanly on lane 3
    await push({scope,transit:false,relayUrls:["https://next.invalid/"],peers:[withPolicy(issuer,nextPolicy),withPolicy(destination,nextPolicy),stalePeer]});
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.deepEqual([configured,signed,detached],[3,2,1]);
  } finally {await run(Fiber.interrupt(following));}
});

test("stalled POST times out retryably without downgrading, yields ownership, and lets queued peers attach on replacement link",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const started=time.now();
  const peer2="1b".repeat(32), peer3="1c".repeat(32);
  const p2={binding:binding(27,true),address:{id:peer2,addrs:[]}};
  const p3={binding:binding(28,true),address:{id:peer3,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2,p3]};
  const events1=await runner.run(Queue.unbounded<Uint8Array|null>()), reading1=await runner.run(Queue.unbounded<void>());
  const events2=await runner.run(Queue.unbounded<Uint8Array|null>()), reading2=await runner.run(Queue.unbounded<void>());
  const postEntered=Deferred.makeUnsafe<void>();
  const holdPost=Deferred.makeUnsafe<Reply>();
  let removed=0, signedOn2=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    Deferred.doneUnsafe(postEntered,Effect.void);
    return yield* Deferred.await(holdPost);
  })} as unknown as Link;
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading2,undefined);return Queue.take(events2);})},cancel:()=>{}} as unknown as Reply;
    signedOn2++;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(signedOn2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=runner.fork(manager.linked(`workspace/${ingress}`,link2,endpoint));
  try {
    await runner.run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading1));

    const t1:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
    const t2:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
    const t3:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
    const p1Fiber=runner.fork(manager.prepare(`workspace/${target}`,endpoint,t1));
    await runner.run(Deferred.await(postEntered));
    // Queued peers arrive 1s later so they still have budget left to attach via link2 after link1 times out.
    await time.pass(1_000);
    const p2Fiber=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint,t2));
    const p3Fiber=runner.fork(manager.prepare(`workspace/${peer3}`,endpoint,t3));
    await time.pass(10);

    // Advance TestClock across p1's ATTACH_TIMEOUT_MS: p1 fails retryably (never downgrades to undefined),
    // link1 yields to waiting link2 without tearing down the shared scope runtime.
    await time.pass(ATTACH_TIMEOUT_MS - 1_000);
    await assert.rejects(()=>runner.run(Fiber.join(p1Fiber)),/leaf attach timed out/);
    assert.equal(removed,0,"handover to waiting replacement link must preserve the live scope runtime");

    // link2 takes over immediately and serves both queued prepares + retried target on the active policy lane.
    await runner.run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading2));
    assert.equal(await runner.run(Fiber.join(p2Fiber)),scope);
    assert.equal(await runner.run(Fiber.join(p3Fiber)),scope);
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn2,3);
  } finally {
    await runner.run(Fiber.interrupt(f1));
    await runner.run(Fiber.interrupt(f2));
  }
});

test("retiring ingress preserves scope runtime across handover; mid-POST disconnect without replacement fails retryably instead of downgrading",async()=>{
  const peer2="1d".repeat(32);
  const p2={binding:binding(29,true),address:{id:peer2,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const events1=await run(Queue.unbounded<Uint8Array|null>()), reading1=await run(Queue.unbounded<void>());
  const events2=await run(Queue.unbounded<Uint8Array|null>()), reading2=await run(Queue.unbounded<void>());
  const postEntered=Deferred.makeUnsafe<void>();
  const holdPost=Deferred.makeUnsafe<Reply>();
  let removed=0, signedOn1=0, signedOn2=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  // link1 stays open (closed() === null) as during Mesh.#retire's 10s RETIRE_MS window.
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===target){
      signedOn1++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(10),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    }
    Deferred.doneUnsafe(postEntered,Effect.void);
    return yield* Deferred.await(holdPost);
  })} as unknown as Link;
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading2,undefined);return Queue.take(events2);})},cancel:()=>{}} as unknown as Reply;
    signedOn2++;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(20+signedOn2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=Effect.runFork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=Effect.runFork(manager.linked(`workspace/${ingress}`,link2,endpoint));
  try {
    await run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading1));

    // Attach target on link1 first, then hang peer2 mid-POST.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn1,1);
    const t2:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    const p2f=Effect.runFork(manager.prepare(`workspace/${peer2}`,endpoint,t2));
    await run(Deferred.await(postEntered));

    // Interrupting f1 (as Mesh.#retire does before RETIRE_MS) aborts peer2's hanging POST, preserves the live scope,
    // hands over to link2 immediately, and retries peer2 on link2 without ever downgrading to undefined.
    await run(Fiber.interrupt(f1));
    assert.equal(removed,0,"same-scope handover must not call meshRemove");

    await run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading2));
    assert.equal(await run(Fiber.join(p2f)),scope);
    // target stayed attached across same-issuer handover; only peer2 needed signing on link2.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn2,1);
  } finally {
    await run(Fiber.interrupt(f1));
    await run(Fiber.interrupt(f2));
  }
  assert.equal(removed,1,"final ingress leaving must call meshRemove");

  // Mid-POST connection drop with no replacement fails retryably instead of downgrading an active-lane peer to unscoped dial.
  const events3=await run(Queue.unbounded<Uint8Array|null>()), reading3=await run(Queue.unbounded<void>());
  let closed3:string|null=null;
  const link3={answer:{meshLeaf:true},closed:()=>closed3,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading3,undefined);return Queue.take(events3);})},cancel:()=>{}} as unknown as Reply;
    closed3="Lost connection to this station";
    return yield* Effect.fail(new CoreError("mesh",closed3));
  })} as unknown as Link;
  const f3=Effect.runFork(manager.linked(`workspace/${ingress}`,link3,endpoint));
  try {
    await run(Queue.take(reading3));
    Queue.offerUnsafe(events3,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading3));
    const tDrop:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    await assert.rejects(()=>run(manager.prepare(`workspace/${target}`,endpoint,tDrop)),/leaf ingress unavailable/);
    assert.equal(tDrop.stage,"no-ingress");
  } finally {await run(Fiber.interrupt(f3));}
});

test("three-link handover serializes behind cleanup barrier, reconciles issuer/scope changes, and blocks late link during async meshRemove",async()=>{
  const ingress2="1e".repeat(32);
  const peer2="1f".repeat(32);
  const issuer2={binding:binding(30,true),address:{id:ingress2,addrs:[]}};
  const p2={binding:binding(31,true),address:{id:peer2,addrs:[]}};
  const scope2="33".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination,p2]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuer,issuer2,destination,p2]};
  const detachedIds:number[]=[];
  const ops:string[]=[];
  let holdRemove:Deferred.Deferred<void>|null=null;
  const removeEntered=Deferred.makeUnsafe<void>();

  const endpoint={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{ops.push(`configure:${c.scope.slice(0,4)}`);return {...leaf,binding:{...leaf.binding}}; }),
    meshRemove:(s:string)=>Effect.gen(function*(){
      ops.push(`remove:start:${s.slice(0,4)}`);
      if(holdRemove){Deferred.doneUnsafe(removeEntered,Effect.void);yield* Deferred.await(holdRemove);}
      ops.push(`remove:end:${s.slice(0,4)}`);
    }),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.sync(()=>{detachedIds.push(req.attachmentId[0]!);ops.push(`detach:${req.attachmentId[0]}`);}),
  } as unknown as IrohEndpoint;

  let nextId=1;
  const makeLink=(name:string,stationId:string)=>{
    const events=Queue.unbounded<Uint8Array|null>();
    const reading=Queue.unbounded<void>();
    const signed:string[]=[];
    let openedEvents=0;
    const eq=Effect.runSync(events), rq=Effect.runSync(reading);
    const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>stationId},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
      if(h.method==="GET"){
        openedEvents++;
        ops.push(`events:${name}`);
        return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(rq,undefined);return Queue.take(eq);})},cancel:()=>{}} as unknown as Reply;
      }
      const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
      signed.push(reqTarget);
      const tByte=parseInt(reqTarget.slice(0,2),16);
      const iss=stationId===ingress?issuer.binding:issuer2.binding;
      const idByte=nextId++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    })} as unknown as Link;
    return {link,events:eq,reading:rq,signed,opened:()=>openedEvents};
  };

  const l1=makeLink("l1",ingress);
  const l2=makeLink("l2",ingress2);
  const l3=makeLink("l3",ingress2);
  const manager=new LeafLinks();
  const f1=Effect.runFork(manager.linked(`workspace/${ingress}`,l1.link,endpoint));
  const f2=Effect.runFork(manager.linked(`workspace/${ingress2}`,l2.link,endpoint));
  const f3=Effect.runFork(manager.linked(`workspace/${ingress2}`,l3.link,endpoint));
  try {
    await run(Queue.take(l1.reading));
    Queue.offerUnsafe(l1.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await run(Queue.take(l1.reading));
    // Attach both target and ingress2 via l1.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await run(manager.prepare(`workspace/${ingress2}`,endpoint)),scope);
    assert.deepEqual(l1.signed,[target,ingress2]);

    // Retire l1 while l2 and l3 are both waiting: only ONE replacement takes over, no meshRemove is called.
    await run(Fiber.interrupt(f1));
    await run(Queue.take(l2.reading));
    assert.equal(l2.opened(),1);
    assert.equal(l3.opened(),0,"3rd link must remain blocked behind 2nd link");
    assert.ok(!ops.some((o)=>o.startsWith("remove:")),`handover must not call meshRemove: ${ops.join(",")}`);

    // l2 (on station ingress2) pushes same-scope config: detaches old issuer's attachments by exact id,
    // re-attaches target via ingress2, and skips re-attaching ingress2 to itself.
    Queue.offerUnsafe(l2.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await run(Queue.take(l2.reading));
    assert.deepEqual(detachedIds,[1,2]);
    assert.deepEqual(l2.signed,[target],"must re-attach target on new issuer and never self-attach ingress2");
    assert.ok(!ops.some((o)=>o.startsWith("remove:")),`same-scope issuer switch must not call meshRemove: ${ops.join(",")}`);

    // Scope change triggers meshRemove(oldScope) then meshConfigure(newScope).
    Queue.offerUnsafe(l2.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l2.reading));
    assert.ok(ops.includes(`remove:end:${scope.slice(0,4)}`),ops.join(","));
    assert.ok(ops.includes(`configure:${scope2.slice(0,4)}`),ops.join(","));

    // Retire l2 -> l3 takes over without meshRemove.
    await run(Fiber.interrupt(f2));
    await run(Queue.take(l3.reading));
    Queue.offerUnsafe(l3.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l3.reading));
    assert.equal(await run(manager.prepare(`workspace/${peer2}`,endpoint)),scope2);
  } finally {
    await run(Fiber.interrupt(f1));
    await run(Fiber.interrupt(f2));
  }

  // Final link (f3) leaves while its async meshRemove is suspended; a late 4th link (l4) arrives mid-remove
  // and MUST wait for remove:end before opening /events or configuring. Meanwhile, a prepare() for a known
  // active-lane target arriving during async meshRemove MUST NOT downgrade to undefined — it waits for l4 and attaches!
  holdRemove=Deferred.makeUnsafe<void>();
  const f3Stop=Effect.runFork(Fiber.interrupt(f3));
  await run(Deferred.await(removeEntered));
  const l4=makeLink("l4",ingress);
  const f4=Effect.runFork(manager.linked(`workspace/${ingress}`,l4.link,endpoint));
  const pDuringRemove=Effect.runFork(manager.prepare(`workspace/${target}`,endpoint));
  try {
    await run(Effect.yieldNow);
    await run(Effect.yieldNow);
    assert.equal(l4.opened(),0,"late link must wait behind in-flight meshRemove barrier");
    Deferred.doneUnsafe(holdRemove,Effect.void);
    await run(Fiber.join(f3Stop));
    await run(Queue.take(l4.reading));
    Queue.offerUnsafe(l4.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l4.reading));
    assert.equal(await run(Fiber.join(pDuringRemove)),scope2,"prepare during async meshRemove with waiting link must attach on replacement, never downgrade");
    const removeEndIdx=ops.lastIndexOf(`remove:end:${scope2.slice(0,4)}`);
    const l4EventsIdx=ops.indexOf("events:l4");
    assert.ok(removeEndIdx>=0 && l4EventsIdx>removeEndIdx,`expected l4 events after remove:end, saw ${ops.join(",")}`);
  } finally {
    Deferred.doneUnsafe(holdRemove,Effect.void);
    await run(Fiber.interrupt(pDuringRemove));
    await run(Fiber.interrupt(f4));
  }
});

test("single-ingress POST timeout keeps live scope for other targets, never downgrades retry, and hands over when replacement arrives",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="2a".repeat(32);
  const p2={binding:binding(42,true),address:{id:peer2,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const events1=await runner.run(Queue.unbounded<Uint8Array|null>()), reading1=await runner.run(Queue.unbounded<void>());
  const events2=await runner.run(Queue.unbounded<Uint8Array|null>()), reading2=await runner.run(Queue.unbounded<void>());
  const post2Entered=Deferred.makeUnsafe<void>();
  const holdPost2=Deferred.makeUnsafe<Reply>();
  let removed=0, signedOn1=0, signedOn2=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===target){
      signedOn1++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(1),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    }
    Deferred.doneUnsafe(post2Entered,Effect.void);
    return yield* Deferred.await(holdPost2);
  })} as unknown as Link;
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading2,undefined);return Queue.take(events2);})},cancel:()=>{}} as unknown as Reply;
    signedOn2++;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(10+signedOn2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  let f2:Fiber.Fiber<void,CoreError>|null=null;
  try {
    await runner.run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading1));
    // target is live and cached on scope.
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn1,1);

    // peer2 POST stalls on the only ingress link (waiters === 0) and times out after ATTACH_TIMEOUT_MS.
    const p2f=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await runner.run(Deferred.await(post2Entered));
    await time.pass(ATTACH_TIMEOUT_MS);
    await assert.rejects(()=>runner.run(Fiber.join(p2f)),/leaf attach timed out/);

    // Must NOT tear down the live scope runtime used by target, and target remains cached!
    assert.equal(removed,0,"POST timeout with no replacement must not call meshRemove while live targets use the scope");
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);

    // A retry of peer2 on the same endpoint must NOT downgrade to undefined; when link2 arrives later,
    // link2 immediately aborts stalled link1 and serves peer2 without calling meshRemove.
    const p2Retry=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await time.pass(100);
    f2=runner.fork(manager.linked(`workspace/${ingress}`,link2,endpoint));
    await runner.run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading2));
    assert.equal(await runner.run(Fiber.join(p2Retry)),scope);
    assert.equal(removed,0);
    assert.equal(signedOn2,1);

    // Retire f1 so link2 is the sole ingress, then verify stream retry gap (link2 /events ends while link2.closed() === null):
    // prepare for peer2 during the 2s retry sleep must wait/retry and never downgrade to undefined.
    await runner.run(Fiber.interrupt(f1));
    Queue.offerUnsafe(events2,null);
    await time.pass(50);
    assert.equal(removed,0,"transient stream retry while link is open must preserve scope runtime");
    const pRetryGap=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await time.pass(2_000);
    await runner.run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading2));
    assert.equal(await runner.run(Fiber.join(pRetryGap)),scope);
  } finally {
    await runner.run(Fiber.interrupt(f1));
    if(f2)await runner.run(Fiber.interrupt(f2));
  }
  assert.equal(removed,1,"final close removes scope once");
});

test("queue wait exhausting a prepare budget fails only that request without aborting a healthy ingress owner",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="2b".repeat(32), peer3="2c".repeat(32);
  const p2={binding:binding(43,true),address:{id:peer2,addrs:[]}};
  const p3={binding:binding(44,true),address:{id:peer3,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2,p3]};
  const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
  const events2=await runner.run(Queue.unbounded<Uint8Array|null>()), reading2=await runner.run(Queue.unbounded<void>());
  const cfgStarted=Deferred.makeUnsafe<void>();
  const cfgRelease=Deferred.makeUnsafe<void>();
  const p2Started=Deferred.makeUnsafe<void>();
  const p2Release=Deferred.makeUnsafe<void>();
  let removed=0, signed=0, link2Opened=0;
  const endpoint={
    meshConfigure:()=>Effect.gen(function*(){
      Deferred.doneUnsafe(cfgStarted,Effect.void);
      yield* Deferred.await(cfgRelease);
      return leaf;
    }),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===peer2){Deferred.doneUnsafe(p2Started,Effect.void);yield* Deferred.await(p2Release);}
    signed++;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(signed),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const standbyLink={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:()=>Effect.gen(function*(){
    link2Opened++;
    return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading2,undefined);return Queue.take(events2);})},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
  const f2=runner.fork(manager.linked(`workspace/${ingress}`,standbyLink,endpoint));
  try {
    await runner.run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading));

    // p1 holds slot.lock during slow meshConfigure for ATTACH_TIMEOUT_MS - 100ms then succeeds; p2 queued at t=0 only has 100ms left.
    const p1f=runner.fork(manager.prepare(`workspace/${target}`,endpoint));
    await runner.run(Deferred.await(cfgStarted));
    const p2f=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await time.pass(ATTACH_TIMEOUT_MS - 100);
    Deferred.doneUnsafe(cfgRelease,Effect.void);
    assert.equal(await runner.run(Fiber.join(p1f)),scope);

    // p2 enters POST with 100ms remaining and times out on its own queue budget (postElapsed = 100 < ATTACH_TIMEOUT_MS).
    await runner.run(Deferred.await(p2Started));
    await time.pass(100);
    await assert.rejects(()=>runner.run(Fiber.join(p2f)),/leaf attach timed out/);

    // Healthy ingress owner must NOT have been aborted even with a standby link waiting; p3 succeeds immediately on it.
    assert.equal(removed,0);
    assert.equal(link2Opened,0,"healthy owner must not be aborted when a queued prepare exhausts its remaining budget");
    assert.equal(await runner.run(manager.prepare(`workspace/${peer3}`,endpoint)),scope);
    assert.equal(signed,2);
  } finally {
    Deferred.doneUnsafe(cfgRelease,Effect.void);
    Deferred.doneUnsafe(p2Release,Effect.void);
    await runner.run(Fiber.interrupt(f1));
    await runner.run(Fiber.interrupt(f2));
  }
});

test("scope rotation and generation rotation invalidate all stale cached targets before any re-attach POST",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="2d".repeat(32);
  const p2={binding:binding(45,true),address:{id:peer2,addrs:[]}};
  const scope2="44".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const issuerGen2={...issuer,binding:{...issuer.binding,generation:2}};
  const config2Gen2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuerGen2,destination,p2]};
  const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
  const used:{scope:string;target:string}[]=[];
  const detachedIds:number[]=[];
  let hangWhich:string|null=null;
  let targetHung=Deferred.makeUnsafe<void>();
  let nextId=1;
  let currentIssuer=issuer.binding;
  const endpoint={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{currentIssuer=c.peers[0]!.binding;return leaf;}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:(req:{scope:string;attachment:IrohLeafAttachment})=>Effect.sync(()=>{
      used.push({scope:req.scope,target:Array.from(req.attachment.target,(b)=>b.toString(16).padStart(2,"0")).join("")});
    }),
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.sync(()=>{detachedIds.push(req.attachmentId[0]!);}),
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(hangWhich===reqTarget){
      Deferred.doneUnsafe(targetHung,Effect.void);
      return yield* Effect.never;
    }
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const idByte=nextId++;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:currentIssuer,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await runner.run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await runner.run(Queue.take(reading));

    // Cache two targets on scope1 (insertion order: target, peer2).
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await runner.run(manager.prepare(`workspace/${peer2}`,endpoint)),scope);
    assert.deepEqual(used,[{scope,target},{scope,target:peer2}]);

    // Rotate to scope2 while target's re-attach POST hangs and times out: peer2 concurrently re-attaches on scope2
    // without blocking behind target, and target's timed-out re-attach leaves no stale scope1 cache entry behind.
    hangWhich=target;
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await runner.run(Deferred.await(targetHung));
    await time.pass(ATTACH_TIMEOUT_MS);
    await runner.run(Queue.take(reading));

    assert.ok(used.some((u)=>u.scope===scope2 && u.target===peer2),JSON.stringify(used));
    const t2:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${peer2}`,endpoint,t2)),scope2);
    assert.equal(t2.stage,"cached","peer2 already freshly attached on scope2 in parallel");

    hangWhich=null;
    const tTargetScope:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint,tTargetScope)),scope2);
    assert.equal(tTargetScope.stage,"done","timed-out target after scope rotation must perform a fresh POST, never hit stale cache");
    assert.ok(used.some((u)=>u.scope===scope2 && u.target===target),JSON.stringify(used));

    // Rotate issuer generation on the SAME scope while peer2's re-attach hangs: BOTH old ids [3,4] must be detached
    // before any re-attach POST, target freshly re-attaches in parallel, and retrying peer2 performs a fresh POST.
    const usedBeforeGen=used.length;
    targetHung=Deferred.makeUnsafe<void>();
    hangWhich=peer2;
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config2Gen2)+"\n"));
    await runner.run(Deferred.await(targetHung));
    await time.pass(ATTACH_TIMEOUT_MS);
    await runner.run(Queue.take(reading));
    assert.deepEqual(detachedIds,[3,4],"both stale same-scope attachments must be detached before any re-attach POST");
    assert.equal(used.length,usedBeforeGen+1,"target must freshly re-attach on generation 2 in parallel while peer2 hangs");
    hangWhich=null;
    const tPeer2Gen:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${peer2}`,endpoint,tPeer2Gen)),scope2);
    assert.equal(tPeer2Gen.stage,"done","timed-out peer2 after generation rotation must perform a fresh POST, never hit stale cache");
    assert.equal(used.length,usedBeforeGen+2);
  } finally {
    await runner.run(Fiber.interrupt(f));
  }
});

test("handover interrupting mid-batch detach preserves pending detaches on slot so next owner completes all detaches before POST",async()=>{
  const ingress2="2e".repeat(32);
  const peer2="2f".repeat(32);
  const issuer2={binding:binding(46,true),address:{id:ingress2,addrs:[]}};
  const p2={binding:binding(47,true),address:{id:peer2,addrs:[]}};
  const configGen1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination,p2]};
  const issuerGen2={...issuer,binding:{...issuer.binding,generation:2}};
  const configGen2:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuerGen2,issuer2,destination,p2]};

  const events1=await run(Queue.unbounded<Uint8Array|null>()), reading1=await run(Queue.unbounded<void>());
  const events2=await run(Queue.unbounded<Uint8Array|null>()), reading2=await run(Queue.unbounded<void>());
  const firstDetachEntered=Deferred.makeUnsafe<void>();
  const releaseFirstDetach=Deferred.makeUnsafe<void>();
  let holdFirstDetach=true;
  const ops:string[]=[];
  const completedDetaches:number[]=[];
  let nextId=1;

  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{ops.push("remove");}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.gen(function*(){
      const id=req.attachmentId[0]!;
      ops.push(`detach:start:${id}`);
      if(holdFirstDetach){
        holdFirstDetach=false;
        Deferred.doneUnsafe(firstDetachEntered,Effect.void);
        yield* Deferred.await(releaseFirstDetach);
      }
      completedDetaches.push(id);
      ops.push(`detach:done:${id}`);
    }),
  } as unknown as IrohEndpoint;

  const makeLink=(name:string,stationId:string,events:Queue.Queue<Uint8Array|null>,reading:Queue.Queue<void>)=>{
    const iss=stationId===ingress?issuer.binding:issuer2.binding;
    return {answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>stationId},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
      if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
      const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
      ops.push(`post:${name}:${reqTarget.slice(0,2)}`);
      const tByte=parseInt(reqTarget.slice(0,2),16);
      const idByte=nextId++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    })} as unknown as Link;
  };

  const link1=makeLink("l1",ingress,events1,reading1);
  const link2=makeLink("l2",ingress2,events2,reading2);
  const manager=new LeafLinks();
  const f1=Effect.runFork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=Effect.runFork(manager.linked(`workspace/${ingress2}`,link2,endpoint));
  try {
    await run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(configGen1)+"\n"));
    await run(Queue.take(reading1));

    // Attach two targets (id=1 for target, id=2 for peer2) on link1.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await run(manager.prepare(`workspace/${peer2}`,endpoint)),scope);

    // Push a generation change on link1 so both id=1 and id=2 need detach; suspend inside id=1's detach.
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(configGen2)+"\n"));
    await run(Deferred.await(firstDetachEntered));

    // Retire link1 mid-detach before id=2's detach or any re-attach POST runs, handing over to link2.
    await run(Fiber.interrupt(f1));
    assert.ok(!ops.includes("remove"),`same-scope handover must preserve runtime: ${ops.join(",")}`);
    assert.deepEqual(completedDetaches,[],"neither detach finished before f1 was retired");

    // link2 takes over on the same scope: its first /events frame MUST drain BOTH pending detaches (1 and 2)
    // before any new POST on link2 is sent.
    await run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(configGen2)+"\n"));
    await run(Queue.take(reading2));
    assert.deepEqual(completedDetaches,[1,2],"replacement owner must complete both interrupted pending detaches");

    // Now prepare target and peer2 on link2: both attach cleanly after detaches completed.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await run(manager.prepare(`workspace/${peer2}`,endpoint)),scope);
    const detach2Done=ops.indexOf("detach:done:2");
    const firstL2Post=ops.findIndex((o)=>o.startsWith("post:l2:"));
    assert.ok(detach2Done>=0 && firstL2Post>detach2Done,`expected all detaches before l2 POSTs, saw ${ops.join(",")}`);
  } finally {
    Deferred.doneUnsafe(releaseFirstDetach,Effect.void);
    await run(Fiber.interrupt(f1));
    await run(Fiber.interrupt(f2));
  }
});

test("failed async meshRemove preserves cleanup ledger so successor completes detach/removal before any POST",async()=>{
  const ingress2="3a".repeat(32);
  const issuer2={binding:binding(58,true),address:{id:ingress2,addrs:[]}};
  const scope2="55".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuer,issuer2,destination]};

  // Case 1: same-scope successor arrives during suspended meshRemove -> remove fails -> successor inherits
  // un-removed scope/attachment and detaches old issuer's attachment before sending any POST.
  const removeEntered1=Deferred.makeUnsafe<void>();
  const failRemove1=Deferred.makeUnsafe<void>();
  const ops1:string[]=[];
  let removeCalls1=0, nextId1=1;
  const endpoint1={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{ops1.push(`configure:${c.scope.slice(0,4)}`);return leaf;}),
    meshRemove:(s:string)=>Effect.gen(function*(){
      removeCalls1++;
      ops1.push(`remove:start:${removeCalls1}:${s.slice(0,4)}`);
      if(removeCalls1===1){
        Deferred.doneUnsafe(removeEntered1,Effect.void);
        yield* Deferred.await(failRemove1);
        ops1.push("remove:fail:1");
        return yield* Effect.fail(new CoreError("mesh","transient remove error"));
      }
      ops1.push(`remove:ok:${removeCalls1}:${s.slice(0,4)}`);
    }),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.sync(()=>{ops1.push(`detach:${req.attachmentId[0]}`);}),
  } as unknown as IrohEndpoint;

  const makeLink=(name:string,stationId:string,ops:string[],nextId:()=>number)=>{
    const events=Effect.runSync(Queue.unbounded<Uint8Array|null>());
    const reading=Effect.runSync(Queue.unbounded<void>());
    const iss=stationId===ingress?issuer.binding:issuer2.binding;
    const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>stationId},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
      if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
      const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
      ops.push(`post:${name}:${reqTarget.slice(0,2)}`);
      const tByte=parseInt(reqTarget.slice(0,2),16);
      const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(tByte),id:bytes(nextId()),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    })} as unknown as Link;
    return {link,events,reading};
  };

  const m1=new LeafLinks();
  const l1=makeLink("l1",ingress,ops1,()=>nextId1++);
  const f1=Effect.runFork(m1.linked(`workspace/${ingress}`,l1.link,endpoint1));
  await run(Queue.take(l1.reading));
  Queue.offerUnsafe(l1.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
  await run(Queue.take(l1.reading));
  assert.equal(await run(m1.prepare(`workspace/${target}`,endpoint1)),scope);

  // Stop sole link -> enters async meshRemove; l2 (different issuer, same scope) arrives mid-remove; remove fails.
  const f1Stop=Effect.runFork(Fiber.interrupt(f1));
  await run(Deferred.await(removeEntered1));
  const l2=makeLink("l2",ingress2,ops1,()=>nextId1++);
  const f2=Effect.runFork(m1.linked(`workspace/${ingress2}`,l2.link,endpoint1));
  try {
    Deferred.doneUnsafe(failRemove1,Effect.void);
    await run(Fiber.join(f1Stop));
    await run(Queue.take(l2.reading));
    Queue.offerUnsafe(l2.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await run(Queue.take(l2.reading));
    const detachIdx=ops1.indexOf("detach:1");
    const l2PostIdx=ops1.findIndex((o)=>o.startsWith("post:l2:"));
    assert.ok(detachIdx>=0 && l2PostIdx>detachIdx,`expected old attachment detach before l2 POST after failed remove, saw ${ops1.join(",")}`);
  } finally {
    Deferred.doneUnsafe(failRemove1,Effect.void);
    await run(Fiber.interrupt(f2));
  }

  // Case 2: new-scope successor arrives during suspended meshRemove -> remove fails -> successor MUST retry
  // meshRemove(oldScope) and succeed before configuring scope2 or sending any POST.
  const removeEntered2=Deferred.makeUnsafe<void>();
  const failRemove2=Deferred.makeUnsafe<void>();
  const ops2:string[]=[];
  let removeCalls2=0, nextId2=1;
  const endpoint2={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{ops2.push(`configure:${c.scope.slice(0,4)}`);return leaf;}),
    meshRemove:(s:string)=>Effect.gen(function*(){
      removeCalls2++;
      ops2.push(`remove:start:${removeCalls2}:${s.slice(0,4)}`);
      if(removeCalls2===1){
        Deferred.doneUnsafe(removeEntered2,Effect.void);
        yield* Deferred.await(failRemove2);
        ops2.push("remove:fail:1");
        return yield* Effect.fail(new CoreError("mesh","transient remove error"));
      }
      ops2.push(`remove:ok:${removeCalls2}:${s.slice(0,4)}`);
    }),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;

  const m2=new LeafLinks();
  const l3=makeLink("l3",ingress,ops2,()=>nextId2++);
  const f3=Effect.runFork(m2.linked(`workspace/${ingress}`,l3.link,endpoint2));
  await run(Queue.take(l3.reading));
  Queue.offerUnsafe(l3.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
  await run(Queue.take(l3.reading));
  assert.equal(await run(m2.prepare(`workspace/${target}`,endpoint2)),scope);

  const f3Stop=Effect.runFork(Fiber.interrupt(f3));
  await run(Deferred.await(removeEntered2));
  const l4=makeLink("l4",ingress2,ops2,()=>nextId2++);
  const f4=Effect.runFork(m2.linked(`workspace/${ingress2}`,l4.link,endpoint2));
  try {
    Deferred.doneUnsafe(failRemove2,Effect.void);
    await run(Fiber.join(f3Stop));
    await run(Queue.take(l4.reading));
    Queue.offerUnsafe(l4.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l4.reading));
    const removeOkIdx=ops2.indexOf(`remove:ok:2:${scope.slice(0,4)}`);
    const cfg2Idx=ops2.indexOf(`configure:${scope2.slice(0,4)}`);
    const l4PostIdx=ops2.findIndex((o)=>o.startsWith("post:l4:"));
    assert.ok(removeOkIdx>=0 && cfg2Idx>removeOkIdx && l4PostIdx>cfg2Idx,`expected retried meshRemove before configure(scope2) and l4 POST, saw ${ops2.join(",")}`);
  } finally {
    Deferred.doneUnsafe(failRemove2,Effect.void);
    await run(Fiber.interrupt(f4));
  }
});

test("concurrent prepares for distinct targets run in parallel (1 * RTT instead of N * RTT) and avoid high-RTT lock-timeout",async()=>{
  const runCase=async(rttMs:number)=>{
    const time=new SimTime();
    const runner=new Runner(time.clock);
    const peerIds=[21,27,28,29].map((n)=>n.toString(16).padStart(2,"0").repeat(32));
    const peerDescs=[21,27,28,29].map((n,i)=>({binding:binding(n,true),address:{id:peerIds[i]!,addrs:[]}}));
    const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,...peerDescs]};
    const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
    let nextId=1, inFlight=0, maxConcurrent=0;
    const endpoint={
      meshConfigure:()=>Effect.succeed(leaf),
      meshRemove:()=>Effect.void,
      meshUseLeaf:()=>Effect.void,
      meshDetachLeaf:()=>Effect.void,
    } as unknown as IrohEndpoint;
    const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
      if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
      inFlight++;
      if(inFlight>maxConcurrent)maxConcurrent=inFlight;
      const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
      yield* Effect.sleep(rttMs);
      inFlight--;
      const tByte=parseInt(reqTarget.slice(0,2),16);
      const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(nextId++),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    })} as unknown as Link;
    const manager=new LeafLinks();
    const f=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
    try {
      await runner.run(Queue.take(reading));
      Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
      await runner.run(Queue.take(reading));
      const start=time.now();
      const doneAt:number[]=peerIds.map(()=>-1);
      const fibers=peerIds.map((id,i)=>runner.fork(
        manager.prepare(`workspace/${id}`,endpoint).pipe(
          Effect.tap(()=>Effect.sync(()=>{doneAt[i]=time.now()-start;})),
        ),
      ));
      await time.pass(rttMs+50);
      const results=await Promise.all(fibers.map((fib)=>runner.run(Fiber.join(fib))));
      return {results,doneAt,maxConcurrent};
    } finally {
      await runner.run(Fiber.interrupt(f));
    }
  };

  // 4 peers at 200ms RTT complete in 200ms (1 * RTT), not 800ms (4 * RTT).
  const c200=await runCase(200);
  assert.deepEqual(c200.results,[scope,scope,scope,scope]);
  assert.deepEqual(c200.doneAt,[200,200,200,200]);
  assert.equal(c200.maxConcurrent,4);

  // 4 peers at 700ms RTT all succeed in 700ms instead of serializing past ATTACH_TIMEOUT_MS (2500ms).
  const c700=await runCase(700);
  assert.deepEqual(c700.results,[scope,scope,scope,scope]);
  assert.deepEqual(c700.doneAt,[700,700,700,700]);
  assert.equal(c700.maxConcurrent,4);
});

test("cached target and #follow config updates never block behind a stalled POST; epoch advance aborts stale POSTs without stale meshUseLeaf",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="3b".repeat(32);
  const p2={binding:binding(59,true),address:{id:peer2,addrs:[]}};
  const scope2="66".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:["https://relay2.invalid/"],peers:[issuer,destination,p2]};
  const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
  const stallEntered=Deferred.makeUnsafe<void>();
  let holdPeer2Once=true;
  let configCount=0, config2At=-1, config2Start=0;
  const usedScopes:{scope:string;target:string;id:number}[]=[];
  let nextId=1;
  const endpoint={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{
      configCount++;
      if(c.scope===scope2)config2At=time.now()-config2Start;
      return leaf;
    }),
    meshRemove:()=>Effect.void,
    meshUseLeaf:(req:{scope:string;attachment:IrohLeafAttachment})=>Effect.sync(()=>{
      usedScopes.push({
        scope:req.scope,
        target:Array.from(req.attachment.target,(b)=>b.toString(16).padStart(2,"0")).join(""),
        id:req.attachment.id[0]!,
      });
    }),
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===peer2 && holdPeer2Once){
      holdPeer2Once=false;
      Deferred.doneUnsafe(stallEntered,Effect.void);
      return yield* Effect.never;
    }
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const idByte=nextId++;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const f=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await runner.run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await runner.run(Queue.take(reading));

    // Pre-cache target on scope1.
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);

    // Start a stalled POST for peer2 on scope1.
    const p2Fiber=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await runner.run(Deferred.await(stallEntered));
    await time.pass(10);

    // Cached target completes in 0ms without waiting for peer2's stalled POST.
    const cacheStart=time.now();
    const tCached:PrepareTrace={now:()=>time.now()-cacheStart,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint,tCached)),scope);
    assert.equal(tCached.stage,"cached");
    assert.equal(time.now()-cacheStart,0,"cached target must not block behind stalled POST");

    // #follow receives scope2 rotation while peer2's scope1 POST is stalled:
    // #follow runs meshConfigure immediately (0ms), advances configEpoch to abort peer2's stalled scope1 POST,
    // and peer2 retries cleanly onto scope2 with zero stale scope1 meshUseLeaf call.
    config2Start=time.now();
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await runner.run(Queue.take(reading));
    assert.equal(config2At,0,"#follow config update must not wait behind a stalled prepare POST");
    assert.equal(configCount,2);
    assert.equal(await runner.run(Fiber.join(p2Fiber)),scope2);
    assert.ok(!usedScopes.some((u)=>u.scope===scope && u.target===peer2),`stale scope1 attachment must never reach meshUseLeaf: ${JSON.stringify(usedScopes)}`);
    assert.ok(usedScopes.some((u)=>u.scope===scope2 && u.target===peer2),JSON.stringify(usedScopes));
  } finally {
    await runner.run(Fiber.interrupt(f));
  }
});

test("concurrent prepares for the same target coalesce onto one POST and wake cleanly if the POST owner is interrupted",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="3c".repeat(32);
  const p2={binding:binding(60,true),address:{id:peer2,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
  let postCount=0, useCount=0;
  let holdFirstPeer2=true;
  const peer2FirstEntered=Deferred.makeUnsafe<void>();
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.sync(()=>{useCount++;}),
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    postCount++;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===peer2 && holdFirstPeer2){
      holdFirstPeer2=false;
      Deferred.doneUnsafe(peer2FirstEntered,Effect.void);
      return yield* Effect.never;
    }
    yield* Effect.sleep(200);
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(postCount),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const f=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await runner.run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading));

    // Three concurrent prepares for the same target send only 1 POST and call meshUseLeaf once.
    const start=time.now();
    const doneAt:number[]=[-1,-1,-1];
    const fibers=[0,1,2].map((i)=>runner.fork(
      manager.prepare(`workspace/${target}`,endpoint).pipe(
        Effect.tap(()=>Effect.sync(()=>{doneAt[i]=time.now()-start;})),
      ),
    ));
    await time.pass(250);
    const results=await Promise.all(fibers.map((fib)=>runner.run(Fiber.join(fib))));
    assert.deepEqual(results,[scope,scope,scope]);
    assert.deepEqual(doneAt,[200,200,200]);
    assert.equal(postCount,1,"same-target concurrent prepares must coalesce onto 1 POST");
    assert.equal(useCount,1,"same-target concurrent prepares must install attachment once");

    // If the owner of a coalesced POST is interrupted, the waiting peer wakes immediately, takes over, and succeeds.
    const ownerFiber=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await runner.run(Deferred.await(peer2FirstEntered));
    const waiterFiber=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await time.pass(10);
    await runner.run(Fiber.interrupt(ownerFiber));
    await time.pass(250);
    assert.equal(await runner.run(Fiber.join(waiterFiber)),scope);
    assert.equal(postCount,3,"waiter takes over with a single replacement POST after owner interruption");
    assert.equal(useCount,2);
  } finally {
    await runner.run(Fiber.interrupt(f));
  }
});

test("#follow re-attaches multiple invalidated targets in parallel without blocking independent prepares",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peerIds=[21,27,28,29,30].map((n)=>n.toString(16).padStart(2,"0").repeat(32));
  const peerDescs=[21,27,28,29,30].map((n,i)=>({binding:binding(n,true),address:{id:peerIds[i]!,addrs:[]}}));
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,...peerDescs]};
  const config2:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[{...issuer,binding:{...issuer.binding,generation:2}},...peerDescs]};
  const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
  let currentIssuer=issuer.binding, postDelay=0, nextId=1;
  const endpoint={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{currentIssuer=c.peers[0]!.binding;return leaf;}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(postDelay>0)yield* Effect.sleep(postDelay);
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:currentIssuer,leaf:leaf.binding,target:bytes(tByte),id:bytes(nextId++),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const f=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await runner.run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await runner.run(Queue.take(reading));
    for(let i=0;i<4;i++)assert.equal(await runner.run(manager.prepare(`workspace/${peerIds[i]!}`,endpoint)),scope);

    // Generation bump triggers #follow re-attach of 4 targets at 200ms RTT; peer 5 arrives 10ms later.
    postDelay=200;
    const start=time.now();
    let followDoneMs=-1;
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    const followWait=runner.fork(Queue.take(reading).pipe(Effect.tap(()=>Effect.sync(()=>{followDoneMs=time.now()-start;}))));
    await time.pass(10);
    const p5Start=time.now();
    let p5Ms=-1;
    const p5Fiber=runner.fork(manager.prepare(`workspace/${peerIds[4]!}`,endpoint).pipe(Effect.tap(()=>Effect.sync(()=>{p5Ms=time.now()-p5Start;}))));
    await time.pass(300);
    await runner.run(Fiber.join(followWait));
    assert.equal(await runner.run(Fiber.join(p5Fiber)),scope);
    assert.equal(followDoneMs,200,"4 invalidated targets must re-attach concurrently in 1 * RTT (200ms), not 800ms");
    assert.equal(p5Ms,200,"independent 5th peer must not wait behind #follow re-attach");
  } finally {
    await runner.run(Fiber.interrupt(f));
  }
});

test("late POST reply from a superseded configEpoch is discarded in Phase B before meshUseLeaf and retries on the new epoch",async()=>{
  const peer2="3d".repeat(32);
  const p2={binding:binding(61,true),address:{id:peer2,addrs:[]}};
  const scope2="77".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const events=await run(Queue.unbounded<Uint8Array|null>()), reading=await run(Queue.unbounded<void>());
  const targetUseEntered=Deferred.makeUnsafe<void>();
  const releaseTargetUse=Deferred.makeUnsafe<void>();
  const peer2PostEntered=Deferred.makeUnsafe<void>();
  const releasePeer2Post=Deferred.makeUnsafe<void>();
  let holdTargetUseOnce=true, holdPeer2PostOnce=true, nextId=1;
  const used:{scope:string;target:string;id:number}[]=[];
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.void,
    meshUseLeaf:(req:{scope:string;attachment:IrohLeafAttachment})=>Effect.gen(function*(){
      const tHex=Array.from(req.attachment.target,(b)=>b.toString(16).padStart(2,"0")).join("");
      if(tHex===target && holdTargetUseOnce){
        holdTargetUseOnce=false;
        Deferred.doneUnsafe(targetUseEntered,Effect.void);
        yield* Deferred.await(releaseTargetUse);
      }
      used.push({scope:req.scope,target:tHex,id:req.attachment.id[0]!});
    }),
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const idByte=nextId++;
    if(reqTarget===peer2 && holdPeer2PostOnce){
      holdPeer2PostOnce=false;
      Deferred.doneUnsafe(peer2PostEntered,Effect.void);
      yield* Deferred.await(releasePeer2Post);
    }
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const f=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await run(Queue.take(reading));

    // First start peer2's epoch-1 POST (completes Phase A and releases slot.lock), then hold target inside Phase B meshUseLeaf.
    const p2Fiber=Effect.runFork(manager.prepare(`workspace/${peer2}`,endpoint));
    await run(Deferred.await(peer2PostEntered));
    const tFiber=Effect.runFork(manager.prepare(`workspace/${target}`,endpoint));
    await run(Deferred.await(targetUseEntered));

    // Queue config2 (#follow waits on slot.lock first), THEN complete peer2's epoch-1 POST so peer2 enters
    // Phase B and queues on slot.lock behind #follow with an already-received epoch-1 attachment (id=2).
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Effect.yieldNow);
    await run(Effect.yieldNow);
    Deferred.doneUnsafe(releasePeer2Post,Effect.void);
    await run(Effect.yieldNow);
    await run(Effect.yieldNow);

    // Release target's meshUseLeaf: #follow runs first (rotates to scope2 + advances configEpoch), then peer2 enters
    // Phase B, sees epoch mismatch, discards id=2 without calling meshUseLeaf, and retries cleanly on scope2!
    Deferred.doneUnsafe(releaseTargetUse,Effect.void);
    assert.equal(await run(Fiber.join(tFiber)),scope);
    await run(Queue.take(reading));
    assert.equal(await run(Fiber.join(p2Fiber)),scope2);
    assert.ok(!used.some((u)=>u.scope===scope && u.target===peer2),`epoch-1 reply must be discarded before meshUseLeaf: ${JSON.stringify(used)}`);
    assert.ok(used.some((u)=>u.scope===scope2 && u.target===peer2),JSON.stringify(used));
  } finally {
    Deferred.doneUnsafe(releaseTargetUse,Effect.void);
    Deferred.doneUnsafe(releasePeer2Post,Effect.void);
    await run(Fiber.interrupt(f));
  }
});

test("hung initial /events config yields ownership to waiting replacement link instead of wedging prepare in leaf ingress timed out",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const started=time.now();
  const ingress2="21".repeat(32), ingress3="22".repeat(32);
  const issuer2={binding:binding(33,true),address:{id:ingress2,addrs:[]}};
  const issuer3={binding:binding(34,true),address:{id:ingress3,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,issuer3,destination]};
  const events1=await runner.run(Queue.unbounded<Uint8Array|null>()), reading1=await runner.run(Queue.unbounded<void>());
  const events3=await runner.run(Queue.unbounded<Uint8Array|null>()), reading3=await runner.run(Queue.unbounded<void>());
  const events2Entered=Deferred.makeUnsafe<void>();
  const holdEvents2=Deferred.makeUnsafe<Reply>();
  let removed=0, signedOn3=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const signReply=(iss:typeof issuer.binding,idByte:number)=>Effect.gen(function*(){
    const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(21),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  });
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    return yield* signReply(issuer.binding,1);
  })} as unknown as Link;
  // link2 stays open (closed() === null) but its GET /events hangs forever before delivering an initial config.
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress2},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET"){Deferred.doneUnsafe(events2Entered,Effect.void);return yield* Deferred.await(holdEvents2);}
    return yield* Effect.fail(new CoreError("mesh","unexpected POST on hung link2"));
  })} as unknown as Link;
  const link3={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress3},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading3,undefined);return Queue.take(events3);})},cancel:()=>{}} as unknown as Reply;
    signedOn3++;
    return yield* signReply(issuer3.binding,10+signedOn3);
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=runner.fork(manager.linked(`workspace/${ingress2}`,link2,endpoint));
  const f3=runner.fork(manager.linked(`workspace/${ingress3}`,link3,endpoint));
  try {
    await runner.run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading1));
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);

    // Retire link1: link2 takes over as owner and hangs in GET /events; link3 is waiting in slot.waiters.
    await runner.run(Fiber.interrupt(f1));
    await runner.run(Deferred.await(events2Entered));

    // A prepare arriving 500ms later waits in wait-handover while link2 is hung; once link2's initial config times out
    // at FOLLOW_INIT_TIMEOUT_MS, link2 must yield ownership to link3 without calling meshRemove or wedging the workspace.
    await time.pass(500);
    const t1:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
    const p1=runner.fork(manager.prepare(`workspace/${target}`,endpoint,t1));
    await time.pass(FOLLOW_INIT_TIMEOUT_MS - 500);

    // Where link2 never yields, reading3 stays empty and p1 times out within its budget with "leaf ingress timed out".
    if(await runner.run(Queue.size(reading3))===0){
      await time.pass(ATTACH_TIMEOUT_MS);
      await runner.run(Fiber.join(p1));
    }
    await runner.run(Queue.take(reading3));
    Queue.offerUnsafe(events3,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading3));
    assert.equal(await runner.run(Fiber.join(p1)),scope,"waiting prepare must attach on healthy replacement link3, never wedge in leaf ingress timed out");
    assert.equal(removed,0,"handover from hung initial /events to waiting replacement must preserve live scope runtime");
    assert.ok(signedOn3>=1);
  } finally {
    await runner.run(Fiber.interrupt(f1));
    await runner.run(Fiber.interrupt(f2));
    await runner.run(Fiber.interrupt(f3));
  }

  // Also verify prepare() wait-handover timeout does NOT falsely abort a freshly promoted healthy owner
  // that has only had a fraction of FOLLOW_INIT_TIMEOUT_MS (analogous to #postAndCommit's postElapsed guard).
  const events4=await runner.run(Queue.unbounded<Uint8Array|null>()), reading4=await runner.run(Queue.unbounded<void>());
  const events5=await runner.run(Queue.unbounded<Uint8Array|null>()), reading5=await runner.run(Queue.unbounded<void>());
  const events6=await runner.run(Queue.unbounded<Uint8Array|null>()), reading6=await runner.run(Queue.unbounded<void>());
  const post4Entered=Deferred.makeUnsafe<void>(), holdPost4=Deferred.makeUnsafe<Reply>();
  let signedOn5=0, signedOn6=0;
  const link4={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading4,undefined);return Queue.take(events4);})},cancel:()=>{}} as unknown as Reply;
    Deferred.doneUnsafe(post4Entered,Effect.void);
    return yield* Deferred.await(holdPost4);
  })} as unknown as Link;
  const link5={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress2},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading5,undefined);return Queue.take(events5);})},cancel:()=>{}} as unknown as Reply;
    signedOn5++;
    return yield* signReply(issuer2.binding,20+signedOn5);
  })} as unknown as Link;
  const link6={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress3},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading6,undefined);return Queue.take(events6);})},cancel:()=>{}} as unknown as Reply;
    signedOn6++;
    return yield* signReply(issuer3.binding,30+signedOn6);
  })} as unknown as Link;
  const f4=runner.fork(manager.linked(`workspace/${ingress}`,link4,endpoint));
  const f5=runner.fork(manager.linked(`workspace/${ingress2}`,link5,endpoint));
  const f6=runner.fork(manager.linked(`workspace/${ingress3}`,link6,endpoint));
  try {
    await runner.run(Queue.take(reading4));
    Queue.offerUnsafe(events4,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading4));
    const pEarly=runner.fork(manager.prepare(`workspace/${target}`,endpoint));
    await runner.run(Deferred.await(post4Entered));
    // Spend 2400ms on link4's stalled POST, then retire link4 so link5 takes over with link6 waiting.
    await time.pass(ATTACH_TIMEOUT_MS - 100);
    await runner.run(Fiber.interrupt(f4));
    await runner.run(Queue.take(reading5));
    // 100ms later pEarly hits its 2500ms deadline, but link5 has only been starting for 100ms (< FOLLOW_INIT_TIMEOUT_MS),
    // so pEarly must NOT prematurely abort healthy link5.
    await time.pass(100);
    await assert.rejects(()=>runner.run(Fiber.join(pEarly)),/leaf ingress timed out/);
    assert.equal(await runner.run(Queue.size(reading6)),0,"prepare timeout after 100ms on fresh owner must not abort healthy link5");
    Queue.offerUnsafe(events5,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading5));
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn5,1);
    assert.equal(signedOn6,0);
  } finally {
    await runner.run(Fiber.interrupt(f4));
    await runner.run(Fiber.interrupt(f5));
    await runner.run(Fiber.interrupt(f6));
  }
});

test("sole remaining link persistently failing initial /events exits retry loop and tears down dead slot instead of deadlocking prepare in leaf ingress timed out",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const ingress2="23".repeat(32);
  const issuer2={binding:binding(35,true),address:{id:ingress2,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination]};
  const events1=await runner.run(Queue.unbounded<Uint8Array|null>()), reading1=await runner.run(Queue.unbounded<void>());
  let removed=0, events2Attempts=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(1),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  // link2 stays open (closed() === null) but every GET /events fails immediately with 500.
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress2},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET"){
      events2Attempts++;
      return {status:500,body:{take:Effect.succeed(null)},cancel:()=>{}} as unknown as Reply;
    }
    return yield* Effect.fail(new CoreError("mesh","unexpected POST on broken link2"));
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=runner.fork(manager.linked(`workspace/${ingress2}`,link2,endpoint));
  try {
    await runner.run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading1));
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);

    // Retire link1: link2 is now the sole open link, immediately fails attempt 1, and sleeps 2s before retry.
    await runner.run(Fiber.interrupt(f1));
    await time.pass(100);
    assert.equal(events2Attempts,1);
    assert.equal(removed,0,"first transient /events failure must not tear down scope yet");

    // A prepare arriving during the retry gap does not downgrade mid-dial; once link2 fails its 2nd consecutive
    // initial-config attempt at t=2s, link2 exits linked(), tears down the dead slot, and unblocks future dials.
    // Advancing the full ATTACH_TIMEOUT_MS ensures unmodified code fails cleanly with "leaf ingress timed out" instead of hanging.
    const tGap:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    const pGap=runner.fork(manager.prepare(`workspace/${target}`,endpoint,tGap));
    await time.pass(ATTACH_TIMEOUT_MS);
    await assert.rejects(()=>runner.run(Fiber.join(pGap)),/leaf ingress unavailable/);
    assert.equal(tGap.stage,"no-ingress");
    assert.equal(removed,1,"exhausted sole broken ingress must tear down dead scope and clear stale handoverPolicy");

    // Subsequent dial to target is no longer permanently wedged in leaf ingress timed out: returns undefined so target
    // can be dialled directly (authenticated via TLS endpoint key + cloud credential) and become the new healthy ingress.
    const tNext:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint,tNext)),undefined);
    assert.equal(tNext.stage,"skip:no-state");

    // Broken link2 must stop retrying rather than spinning every 2s forever.
    await time.pass(10_000);
    assert.equal(events2Attempts,2);
  } finally {
    await runner.run(Fiber.interrupt(f1));
    await runner.run(Fiber.interrupt(f2));
  }
});

test("initial /events body timeout cancels reply stream and subsequent config pushes preserve POST-stalled flag",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const ingress2="24".repeat(32);
  const issuer2={binding:binding(36,true),address:{id:ingress2,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination]};
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;

  // Part 1: GET /events returns 200 OK but hangs before sending the first config line; waitInit timeout must cancel reply.
  let cancelledHungBody=0;
  const bodyReadEntered=Deferred.makeUnsafe<void>();
  const holdBody=Deferred.makeUnsafe<Uint8Array|null>();
  const eventsOk=await runner.run(Queue.unbounded<Uint8Array|null>()), readingOk=await runner.run(Queue.unbounded<void>());
  const linkHungBody={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Deferred.doneUnsafe(bodyReadEntered,Effect.void);return Deferred.await(holdBody);})},cancel:()=>{cancelledHungBody++;}} as unknown as Reply;
    return yield* Effect.fail(new CoreError("mesh","unexpected POST"));
  })} as unknown as Link;
  const linkHealthy={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress2},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(readingOk,undefined);return Queue.take(eventsOk);})},cancel:()=>{}} as unknown as Reply;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer2.binding,leaf:leaf.binding,target:bytes(21),id:bytes(42),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const m1=new LeafLinks();
  const fHung=runner.fork(m1.linked(`workspace/${ingress}`,linkHungBody,endpoint));
  const fOk=runner.fork(m1.linked(`workspace/${ingress2}`,linkHealthy,endpoint));
  try {
    await runner.run(Deferred.await(bodyReadEntered));
    await time.pass(ATTACH_TIMEOUT_MS);
    await runner.run(Queue.take(readingOk));
    assert.equal(cancelledHungBody,1,"timed-out initial /events 200 reply must be cancelled to avoid leaking server streams");
  } finally {
    await runner.run(Fiber.interrupt(fHung));
    await runner.run(Fiber.interrupt(fOk));
  }

  // Part 2: Once #postAndCommit marks an owner stalled, a later SSE policy push must NOT clear state.stalled.
  const eventsStalled=await runner.run(Queue.unbounded<Uint8Array|null>()), readingStalled=await runner.run(Queue.unbounded<void>());
  const eventsRepl=await runner.run(Queue.unbounded<Uint8Array|null>()), readingRepl=await runner.run(Queue.unbounded<void>());
  const postEntered=Deferred.makeUnsafe<void>(), holdPost=Deferred.makeUnsafe<Reply>();
  let signedOnRepl=0;
  const linkPostStalled={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(readingStalled,undefined);return Queue.take(eventsStalled);})},cancel:()=>{}} as unknown as Reply;
    Deferred.doneUnsafe(postEntered,Effect.void);
    return yield* Deferred.await(holdPost);
  })} as unknown as Link;
  const linkRepl={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress2},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(readingRepl,undefined);return Queue.take(eventsRepl);})},cancel:()=>{}} as unknown as Reply;
    signedOnRepl++;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer2.binding,leaf:leaf.binding,target:bytes(21),id:bytes(43),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const m2=new LeafLinks();
  const fStalled=runner.fork(m2.linked(`workspace/${ingress}`,linkPostStalled,endpoint));
  let fRepl:Fiber.Fiber<void,CoreError>|null=null;
  try {
    await runner.run(Queue.take(readingStalled));
    Queue.offerUnsafe(eventsStalled,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(readingStalled));
    // Trigger a POST timeout so state.stalled becomes true while waiters === 0.
    const pTimedOut=runner.fork(m2.prepare(`workspace/${target}`,endpoint));
    await runner.run(Deferred.await(postEntered));
    await time.pass(ATTACH_TIMEOUT_MS);
    await assert.rejects(()=>runner.run(Fiber.join(pTimedOut)),/leaf attach timed out/);
    // Push another SSE config on the POST-stalled owner; this must NOT wipe state.stalled.
    Queue.offerUnsafe(eventsStalled,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(readingStalled));
    // A replacement link arriving now must still see state.stalled === true and take over immediately.
    fRepl=runner.fork(m2.linked(`workspace/${ingress2}`,linkRepl,endpoint));
    await runner.run(Queue.take(readingRepl));
    Queue.offerUnsafe(eventsRepl,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(readingRepl));
    assert.equal(await runner.run(m2.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOnRepl,1);
  } finally {
    await runner.run(Fiber.interrupt(fStalled));
    if(fRepl)await runner.run(Fiber.interrupt(fRepl));
  }
});

test("a dial at the very moment the ingress retires crosses one or two stalled successors and attaches on the healthy one within one attach budget",async()=>{
  // Each stalled successor holds the slot for FOLLOW_INIT_TIMEOUT_MS before yielding; that bound must leave a dial
  // started as the old ingress goes (t=0) enough of ATTACH_TIMEOUT_MS for the healthy standby's first config and POST.
  for(const stalledCount of [1,2]){
    const time=new SimTime();
    const runner=new Runner(time.clock);
    const healthyId="26".repeat(32);
    const stalledIds=["24".repeat(32),"25".repeat(32)].slice(0,stalledCount);
    const healthyIssuer={binding:binding(0x26,true),address:{id:healthyId,addrs:[]}};
    const stalledIssuers=stalledIds.map((id,i)=>({binding:binding(0x24+i,true),address:{id,addrs:[]}}));
    const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,...stalledIssuers,healthyIssuer,destination]};
    const events1=await runner.run(Queue.unbounded<Uint8Array|null>()), reading1=await runner.run(Queue.unbounded<void>());
    const eventsH=await runner.run(Queue.unbounded<Uint8Array|null>()), readingH=await runner.run(Queue.unbounded<void>());
    let removed=0, signedOnHealthy=0, stalledOpens=0;
    const endpoint={
      meshConfigure:()=>Effect.succeed(leaf),
      meshRemove:()=>Effect.sync(()=>{removed++;}),
      meshUseLeaf:()=>Effect.void,
      meshDetachLeaf:()=>Effect.void,
    } as unknown as IrohEndpoint;
    const signReply=(iss:typeof issuer.binding,idByte:number)=>Effect.gen(function*(){
      const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(21),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    });
    const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
      if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
      return yield* signReply(issuer.binding,1);
    })} as unknown as Link;
    // Endpoint bytes match each id (0x24 -> "24"). Stalled successors stay open but their initial GET /events never answers (a station itself stopping).
    const stalledLinks=stalledIds.map((id)=>({answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>id},request:(h:{method:string})=>Effect.gen(function*(){
      if(h.method==="GET"){stalledOpens++;return yield* Effect.never;}
      return yield* Effect.fail(new CoreError("mesh","unexpected POST on stalled successor"));
    })}) as unknown as Link);
    const healthy={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>healthyId},request:(h:{method:string})=>Effect.gen(function*(){
      if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(readingH,undefined);return Queue.take(eventsH);})},cancel:()=>{}} as unknown as Reply;
      signedOnHealthy++;
      return yield* signReply(healthyIssuer.binding,40+signedOnHealthy);
    })} as unknown as Link;

    const manager=new LeafLinks();
    const f1=runner.fork(manager.linked(`workspace/${ingress}`,link1,endpoint));
    const fs=stalledLinks.map((l,i)=>runner.fork(manager.linked(`workspace/${stalledIds[i]}`,l,endpoint)));
    const fh=runner.fork(manager.linked(`workspace/${healthyId}`,healthy,endpoint));
    try {
      await runner.run(Queue.take(reading1));
      Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
      await runner.run(Queue.take(reading1));
      assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);

      // t=0: the ingress retires and a dial in its lane starts at once, while the first successor takes the slot and stalls.
      await runner.run(Fiber.interrupt(f1));
      const started=time.now();
      const trace:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
      const p=runner.fork(manager.prepare(`workspace/${target}`,endpoint,trace));
      await time.pass(0);
      assert.equal(stalledOpens,1,"the first stalled successor took the slot");

      // Each stalled successor yields after FOLLOW_INIT_TIMEOUT_MS; then the healthy standby opens its stream.
      await time.pass(stalledCount*FOLLOW_INIT_TIMEOUT_MS);
      if(await runner.run(Queue.size(readingH))>0){
        await runner.run(Queue.take(readingH));
        await time.pass(100);
        Queue.offerUnsafe(eventsH,new TextEncoder().encode(JSON.stringify(config)+"\n"));
        await runner.run(Queue.take(readingH));
      }
      assert.equal(await runner.run(Fiber.join(p)),scope,`a t=0 dial behind ${stalledCount} stalled successor(s) attaches on the healthy standby (stage ${trace.stage})`);
      assert.ok(time.now()-started<ATTACH_TIMEOUT_MS,`attached within one attach budget (${time.now()-started}ms)`);
      assert.equal(stalledOpens,stalledCount,"every stalled successor had its turn and yielded");
      assert.equal(signedOnHealthy,1,"the attachment was signed by the healthy standby");
      assert.equal(removed,0,"handover across stalled successors keeps the live scope runtime");
    } finally {
      await runner.run(Fiber.interrupt(f1));
      for(const f of fs)await runner.run(Fiber.interrupt(f));
      await runner.run(Fiber.interrupt(fh));
    }
  }
});

// After a wake that takes the network for changed, the links from before it may be half-open: they answer nothing and
// close only as QUIC gives up on them. A link of the ingress is told by its id; its policy stream says `config` or
// never answers, its POSTs are answered after `postMs` or never (null).
type WakeLink={id:string;link:Link;opens:number;posts:number;postMs:number|null;events:Queue.Queue<Uint8Array|null>;reading:Queue.Queue<void>};
const wakeTarget2="18".repeat(32);
const wakeConfig=(ids:string[]):IrohMeshScope=>({scope,transit:false,relayUrls:[],peers:[
  issuer,...ids.map(id=>({binding:binding(parseInt(id.slice(0,2),16),true),address:{id,addrs:[]}})),
  destination,{binding:binding(0x18,true),address:{id:wakeTarget2,addrs:[]}},
]});
async function wakeLink(runner:Runner,id:string,answersEvents:boolean,postMs:number|null):Promise<WakeLink>{
  const w:WakeLink={id,link:null as unknown as Link,opens:0,posts:0,postMs,events:await runner.run(Queue.unbounded<Uint8Array|null>()),reading:await runner.run(Queue.unbounded<void>())};
  w.link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>id},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET"){
      w.opens++;
      if(!answersEvents)return yield* Effect.never;
      return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(w.reading,undefined);return Queue.take(w.events);})},cancel:()=>{}} as unknown as Reply;
    }
    w.posts++;
    if(w.postMs===null)return yield* Effect.never;
    yield* Effect.sleep(w.postMs);
    const asked=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const iss=binding(parseInt(id.slice(0,2),16),true);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(parseInt(asked.slice(0,2),16)),id:bytes(w.posts),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  return w;
}
async function wakeSay(runner:Runner,w:WakeLink,config:IrohMeshScope){
  await runner.run(Queue.take(w.reading));
  Queue.offerUnsafe(w.events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
  await runner.run(Queue.take(w.reading));
}
function wakeEndpoint(count:{removed:number}){
  return {
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{count.removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
}
function timedPrepare(runner:Runner,time:SimTime,manager:LeafLinks,endpoint:IrohEndpoint,t:string,doneAt:number[]){
  return runner.fork(Effect.tap(manager.prepare(`workspace/${t}`,endpoint),()=>Effect.sync(()=>{doneAt.push(time.now());})));
}

test("a wake's false alarm: an owner from before it that answers a POST is taken for alive, its later slow POSTs given the whole attach budget",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const count={removed:0};
  const endpoint=wakeEndpoint(count);
  const a=await wakeLink(runner,ingress,true,50);
  const manager=new LeafLinks();
  const fa=runner.fork(manager.linked(`workspace/${ingress}`,a.link,endpoint));
  try {
    await wakeSay(runner,a,wakeConfig([]));
    manager.noteNetworkChange();
    const doneAt:number[]=[];
    const t0=time.now();
    const p1=timedPrepare(runner,time,manager,endpoint,target,doneAt);
    await time.pass(100);
    assert.equal(await runner.run(Fiber.join(p1)),scope,"the owner from before the wake answers its POST at once");
    assert.equal(doneAt[0]-t0,50);
    // Alive since the wake: a 1200ms POST (past FOLLOW_INIT_TIMEOUT_MS) is waited for, as any healthy owner's.
    a.postMs=1200;
    const t1=time.now();
    const p2=timedPrepare(runner,time,manager,endpoint,wakeTarget2,doneAt);
    await time.pass(1300);
    assert.equal(await runner.run(Fiber.join(p2)),scope,"a slow POST of an owner alive since the wake is not cut at FOLLOW_INIT_TIMEOUT_MS");
    assert.equal(doneAt[1]-t1,1200);
    assert.equal(a.posts,2);
    assert.equal(a.opens,1,"the owner kept its stream");
    assert.equal(count.removed,0);
  } finally {await runner.run(Fiber.interrupt(fa));}
});

test("after a wake a link come since takes over at once from a dead owner and passes the dead links waiting, within one attach budget",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const count={removed:0};
  const endpoint=wakeEndpoint(count);
  const deadIds=["24".repeat(32),"25".repeat(32),"26".repeat(32)],freshId="27".repeat(32);
  const config=wakeConfig([...deadIds,freshId]);
  const a=await wakeLink(runner,ingress,true,null);
  const dead=await Promise.all(deadIds.map(id=>wakeLink(runner,id,false,null)));
  const manager=new LeafLinks();
  const fa=runner.fork(manager.linked(`workspace/${ingress}`,a.link,endpoint));
  const fd=dead.map(w=>runner.fork(manager.linked(`workspace/${w.id}`,w.link,endpoint)));
  let fn:Fiber.Fiber<void,CoreError>|null=null;
  try {
    await wakeSay(runner,a,config);
    await time.pass(0);
    // The network changes: the owner's POSTs and the waiting links' streams answer nothing from now on.
    manager.noteNetworkChange();
    const doneAt:number[]=[];
    const t0=time.now();
    const p1=timedPrepare(runner,time,manager,endpoint,target,doneAt);
    const p2=timedPrepare(runner,time,manager,endpoint,wakeTarget2,doneAt);
    await time.pass(300);
    const fresh=await wakeLink(runner,freshId,true,50);
    fn=runner.fork(manager.linked(`workspace/${freshId}`,fresh.link,endpoint));
    await time.pass(0);
    if(await runner.run(Queue.size(fresh.reading))>0)await wakeSay(runner,fresh,config);
    await time.pass(ATTACH_TIMEOUT_MS);
    assert.equal(await runner.run(Fiber.join(p1)),scope,"the dial started at the wake attaches through the link come since");
    assert.equal(await runner.run(Fiber.join(p2)),scope,"so does the one beside it");
    assert.ok(Math.max(...doneAt)-t0<ATTACH_TIMEOUT_MS,`both within one attach budget (${doneAt.map(t=>t-t0).join(", ")}ms)`);
    assert.equal(fresh.posts,2,"both asked of the link come since");
    assert.deepEqual(dead.map(w=>w.opens),[0,0,0],"no dead link waiting ever took the ingress");
    assert.equal(count.removed,0,"the scope is kept across the handover");
  } finally {
    await runner.run(Fiber.interrupt(fa));
    for(const f of fd)await runner.run(Fiber.interrupt(f));
    if(fn)await runner.run(Fiber.interrupt(fn));
  }
});

test("after a wake with only dead links, the slot is let go within 1000ms, no dead link tried again, and the next link serves at once",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const count={removed:0};
  const endpoint=wakeEndpoint(count);
  const deadIds=["24".repeat(32),"25".repeat(32)],freshId="27".repeat(32);
  const config=wakeConfig([...deadIds,freshId]);
  const a=await wakeLink(runner,ingress,true,null);
  const dead=await Promise.all(deadIds.map(id=>wakeLink(runner,id,false,null)));
  const manager=new LeafLinks();
  const fa=runner.fork(manager.linked(`workspace/${ingress}`,a.link,endpoint));
  const fd=dead.map(w=>runner.fork(manager.linked(`workspace/${w.id}`,w.link,endpoint)));
  let fn:Fiber.Fiber<void,CoreError>|null=null;
  try {
    await wakeSay(runner,a,config);
    await time.pass(0);
    manager.noteNetworkChange();
    const p=runner.fork(manager.prepare(`workspace/${target}`,endpoint));
    await time.pass(1000);
    assert.equal(count.removed,1,"the dead slot is let go within 1000ms of the dial");
    assert.ok(fa.pollUnsafe()!==undefined && fd.every(f=>f.pollUnsafe()!==undefined),"every link from before the wake left");
    assert.deepEqual(dead.map(w=>w.opens),[0,0],"no dead link waiting took the ingress");
    await assert.rejects(()=>runner.run(Fiber.join(p)),/leaf ingress unavailable/,"the dial fails to be retried, never downgraded");
    const trace:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint,trace)),undefined);
    assert.equal(trace.stage,"skip:no-state","the next dial goes as before at once");
    await time.pass(5_000);
    assert.equal(a.opens,1,"the dead owner is not tried again after LEAF_RETRY_MS");
    const fresh=await wakeLink(runner,freshId,true,50);
    fn=runner.fork(manager.linked(`workspace/${freshId}`,fresh.link,endpoint));
    await wakeSay(runner,fresh,config);
    const pNext=runner.fork(manager.prepare(`workspace/${target}`,endpoint));
    await time.pass(100);
    assert.equal(await runner.run(Fiber.join(pNext)),scope,"a link come since serves the next dial at once");
  } finally {
    await runner.run(Fiber.interrupt(fa));
    for(const f of fd)await runner.run(Fiber.interrupt(f));
    if(fn)await runner.run(Fiber.interrupt(fn));
  }
});

test("after a wake's false alarm, an owner from before it that ends as stations do hands over to a standby of its generation, never taken for dead",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const count={removed:0};
  const endpoint=wakeEndpoint(count);
  const standbyId="24".repeat(32);
  const config=wakeConfig([standbyId]);
  const a=await wakeLink(runner,ingress,true,50);
  const standby=await wakeLink(runner,standbyId,true,50);
  const manager=new LeafLinks();
  const fa=runner.fork(manager.linked(`workspace/${ingress}`,a.link,endpoint));
  const fs=runner.fork(manager.linked(`workspace/${standbyId}`,standby.link,endpoint));
  try {
    await wakeSay(runner,a,config);
    await time.pass(0);
    manager.noteNetworkChange();
    // Nothing is asked of the owner after the wake; long after, its station restarts and its stream ends.
    await time.pass(60_000);
    Queue.offerUnsafe(a.events,null);
    await time.pass(0);
    if(await runner.run(Queue.size(standby.reading))>0)await wakeSay(runner,standby,config);
    const p=runner.fork(manager.prepare(`workspace/${target}`,endpoint));
    await time.pass(100);
    assert.equal(await runner.run(Fiber.join(p)),scope,"the standby from before the wake serves the next dial");
    assert.equal(standby.posts,1,"asked of the standby");
    assert.equal(fs.pollUnsafe(),undefined,"the standby keeps following");
    assert.equal(count.removed,0,"the scope is kept across the handover");
  } finally {
    await runner.run(Fiber.interrupt(fa));
    await runner.run(Fiber.interrupt(fs));
  }
});
