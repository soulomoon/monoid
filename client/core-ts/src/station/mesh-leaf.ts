// A leaf scope is learned from a station that admitted this device. Its stream
// pushes policy changes; only targets actually dialled get an attachment.
import { Clock, Deferred, Effect, Schedule, Semaphore } from "effect";
import { CoreError } from "../error.ts";
import type { IrohEndpoint, IrohLeafAttachment, IrohMeshDescriptor, IrohMeshScope } from "../iroh.ts";
import type { Link, MeshEnv, Reply } from "../mesh.ts";
import type { PrepareTrace } from "../record.ts";
import { fromUtf8, hex, utf8 } from "../util.ts";
import { BUILD_HEADER, ownBuild } from "./oldest.ts";

const LIMIT=1024*1024;
export const ATTACH_TIMEOUT_MS=2_500;
// The first GET /events runs on an already open, authenticated link and is answered from memory, so it is bounded well
// below ATTACH_TIMEOUT_MS: a dial can wait out one or two stalled successors and still get the next one's config and POST.
export const FOLLOW_INIT_TIMEOUT_MS=800;
export const MAX_FOLLOW_INIT_FAILURES=2;
type LeafConfig=IrohMeshScope & { credentialExpiresUnixMs?:number;stations?:string[] };
const sameBytes=(a:readonly number[],b:readonly number[])=>a.length===b.length && a.every((v,i)=>v===b[i]);
const error=(e:unknown)=>new CoreError("mesh",e instanceof Error?e.message:String(e));
const native=<A>(e:Effect.Effect<A,unknown>)=>Effect.mapError(e,error);
const head=(method:string,path:string)=>({method,path:`/admin/api/mesh/leaf${path}`,headers:[[BUILD_HEADER,ownBuild()||"0.1.0"]] as [string,string][]});
function json(reply:Reply):Effect.Effect<unknown,CoreError> {
  return Effect.gen(function*(){
    const chunks:Uint8Array[]=[];let length=0;
    for (;;) {const part=yield* native(reply.body.take);if(part===null)break;length+=part.length;if(length>LIMIT)return yield* Effect.fail(error("leaf response exceeds bound"));chunks.push(part);}
    if(reply.status!==200)return yield* Effect.fail(error(`leaf admission refused (${reply.status})`));
    const bytes=new Uint8Array(length);let at=0;for(const part of chunks){bytes.set(part,at);at+=part.length;}
    return yield* Effect.try({try:()=>JSON.parse(fromUtf8(bytes)) as unknown,catch:error});
  }).pipe(Effect.ensuring(Effect.sync(()=>reply.cancel())));
}
// netGen: the network generation (LeafLinks.noteNetworkChange) this owner is known alive in: its link's when it took
// over, the current one once it answers a config or a POST after a wake. An owner behind it is suspected dead.
type State={link:Link;endpoint:IrohEndpoint;config:LeafConfig|null;done:Deferred.Deferred<void>;abort:Deferred.Deferred<void>;aborted:boolean;stalled:boolean;startedAt:number;gen:number;netGen:number};
type HandoverPolicy={scope:string;policy:readonly number[];targets:Set<string>};
type PendingDetach={scope:string;target:string;attachmentId:number[]};
type InFlightPost={epoch:number;done:Deferred.Deferred<string|"retry",CoreError>};
type PostJob={entry:InFlightPost;epoch:number;epochAbort:Deferred.Deferred<void>;scope:string;descriptor:IrohMeshDescriptor};
type WorkspaceSlot={
  endpoint:IrohEndpoint;
  workspace:string;
  lock:ReturnType<typeof Semaphore.makeUnsafe>;
  lockHolder:string|null;
  owner:State|null;
  ownerGen:number;
  configEpoch:number;
  epochAbort:Deferred.Deferred<void>;
  inFlight:Map<string,InFlightPost>;
  waiters:number;
  activeLinks:number;
  removing:Deferred.Deferred<void>|null;
  ownerChanged:Deferred.Deferred<void>;
  scope:string|null;
  descriptor:IrohMeshDescriptor|null;
  attachments:Map<string,IrohLeafAttachment>;
  pendingDetach:Map<string,PendingDetach>;
  handoverPolicy:HandoverPolicy|null;
  // Links of a network generation below this are proven dead after a wake (an owner of theirs failed since): they leave.
  deadGen:number;
  // Each waiting turn's link generation, by the turn.
  waiterGens:Map<number,number>;
};
const detachKey=(scope:string,id:readonly number[])=>`${scope}:${hex(new Uint8Array(id))}`;
const abortState=(state:State)=>{if(state.aborted)return;state.aborted=true;Deferred.doneUnsafe(state.abort,Effect.void);};
const hasNewerWaiter=(slot:WorkspaceSlot,gen:number)=>{for(const g of slot.waiterGens.values())if(g>gen)return true;return false;};
const notifySlot=(slot:WorkspaceSlot)=>{const prev=slot.ownerChanged;slot.ownerChanged=Deferred.makeUnsafe();Deferred.doneUnsafe(prev,Effect.void);};
const advanceEpoch=(slot:WorkspaceSlot)=>{
  slot.configEpoch++;
  const prev=slot.epochAbort;
  slot.epochAbort=Deferred.makeUnsafe();
  Deferred.doneUnsafe(prev,Effect.void);
  for(const entry of slot.inFlight.values())Deferred.doneUnsafe(entry.done,Effect.succeed("retry"));
  slot.inFlight.clear();
};
function activePolicyTargets(config:LeafConfig,ingress:string,descriptor:IrohMeshDescriptor|null):HandoverPolicy|null{
  const issuer=config.peers.find(p=>hex(new Uint8Array(p.binding.endpoint))===ingress);
  if(!issuer?.binding.transit)return null;
  const policy=descriptor?.binding.policy ?? issuer.binding.policy;
  if(!sameBytes(issuer.binding.policy,policy))return null;
  const targets=new Set<string>();
  for(const p of config.peers){
    if(sameBytes(p.binding.policy,policy))targets.add(hex(new Uint8Array(p.binding.endpoint)));
  }
  return {scope:config.scope,policy,targets};
}
export class LeafLinks {
  readonly #slots=new WeakMap<IrohEndpoint,Map<string,WorkspaceSlot>>();
  // The network generation: moved on by a wake that takes the connections for gone (another network, a retry, a long
  // sleep). Links from before it may be half-open and silent, so they are suspected until they answer.
  #netGen=0;
  #turns=0;
  /// A wake that reconnects every relay (`MeshEnv.onNetworkWake`): links from before it are suspected dead.
  noteNetworkChange():void{this.#netGen++;}
  #slot(endpoint:IrohEndpoint,workspace:string,create:boolean):WorkspaceSlot|undefined{
    let byWs=this.#slots.get(endpoint);
    if(!byWs){if(!create)return undefined;byWs=new Map();this.#slots.set(endpoint,byWs);}
    let slot=byWs.get(workspace);
    if(!slot && create){
      slot={endpoint,workspace,lock:Semaphore.makeUnsafe(1),lockHolder:null,owner:null,ownerGen:0,configEpoch:0,epochAbort:Deferred.makeUnsafe(),inFlight:new Map(),waiters:0,activeLinks:0,removing:null,ownerChanged:Deferred.makeUnsafe(),scope:null,descriptor:null,attachments:new Map(),pendingDetach:new Map(),handoverPolicy:null,deadGen:0,waiterGens:new Map()};
      byWs.set(workspace,slot);
    }
    return slot;
  }
  readonly prepare:NonNullable<MeshEnv["prepare"]>=(address,endpoint,trace)=>Effect.gen({self:this},function*(){
    const at=address.indexOf("/");
    if(at<1){if(trace)trace.stage="skip:addr";return undefined;}
    const workspace=address.slice(0,at);
    const target=address.slice(at+1);
    const slot=this.#slot(endpoint,workspace,false);
    if(!slot){if(trace)trace.stage="skip:no-state";return undefined;}
    const deadline=(yield* Clock.currentTimeMillis)+ATTACH_TIMEOUT_MS;
    let knownActiveLane=false;
    for(;;){
      const state=slot.owner;
      const inHandoverLane=slot.handoverPolicy!==null && slot.handoverPolicy.targets.has(target);
      if(inHandoverLane)knownActiveLane=true;
      if(!state || state.aborted || state.link.closed()!==null || !state.config){
        if(state && trace)trace.ingress=state.link.conn.remoteId().slice(0,8);
        const alive=slot.owner!==null || slot.activeLinks>0 || slot.removing!==null;
        const shouldWait=knownActiveLane || (inHandoverLane && alive);
        if(!shouldWait){
          if(trace)trace.stage=state && !state.config ? "skip:no-config" : state ? "skip:closed" : "skip:no-state";
          return undefined;
        }
        // Keep the active-lane requirement intact across handover and retries; wait for ingress or fail retryably.
        if(!alive){
          if(trace)trace.stage="no-ingress";
          return yield* Effect.fail(error("leaf ingress unavailable"));
        }
        const markUnresponsiveOwner=(now:number)=>{
          const cur=slot.owner;
          if(cur && !cur.aborted && !cur.config && now-cur.startedAt>=FOLLOW_INIT_TIMEOUT_MS){
            cur.stalled=true;
            if(slot.waiters>0)abortState(cur);
          }
        };
        const now=yield* Clock.currentTimeMillis;
        const remaining=deadline-now;
        if(remaining<=0){markUnresponsiveOwner(now);if(trace)trace.stage="handover-timeout";return yield* Effect.fail(error("leaf ingress timed out"));}
        if(trace)trace.stage="wait-handover";
        const changed=slot.ownerChanged;
        const waited=yield* Effect.raceFirst(
          Effect.as(Deferred.await(changed),"changed" as const),
          Effect.as(Effect.sleep(remaining),"timeout" as const), // timer: bound waiting for replacement leaf ingress handover
        );
        if(waited==="timeout"){markUnresponsiveOwner(yield* Clock.currentTimeMillis);if(trace)trace.stage="handover-timeout";return yield* Effect.fail(error("leaf ingress timed out"));}
        continue;
      }
      const ingress=state.link.conn.remoteId();
      if(trace)trace.ingress=ingress.slice(0,8);
      if(target===ingress){if(trace)trace.stage="skip:self";return undefined;}
      // A target without a descriptor here is dialled as before, not through this
      // station: an older station, one enrolled but not yet in the lock, one not
      // protected, or one this station has not yet heard of from the cloud. This
      // station grants no access and may not refuse a device's dial to another
      // (the lock guards against stations): the TLS endpoint key and the core's
      // own lock rules authenticate the target. A descriptor-bearing peer in the
      // active policy lane always attaches, and a signing, policy, or ingress
      // failure there is never downgraded to an unscoped dial.
      const peer=state.config.peers.find(p=>hex(new Uint8Array(p.binding.endpoint))===target);
      if(!peer){if(trace)trace.stage="skip:no-peer";return undefined;}
      const issuer=state.config.peers.find(p=>hex(new Uint8Array(p.binding.endpoint))===ingress);
      if(!issuer?.binding.transit || !sameBytes(peer.binding.policy,issuer.binding.policy)
        || (slot.descriptor!==null && !sameBytes(peer.binding.policy,slot.descriptor.binding.policy))){
        if(trace)trace.stage="skip:policy-lane";
        return undefined;
      }
      knownActiveLane=true;
      let ownedJob:PostJob|null=null;
      const stepOutcome=yield* Effect.gen({self:this},function*(){
        const lockAt=trace?.now();
        if(trace){trace.stage="lock";if(slot.lockHolder)trace.heldBy=slot.lockHolder;}
        type Step=
          | {retry:true}
          | {done:string|undefined}
          | {join:{entry:InFlightPost;epochAbort:Deferred.Deferred<void>}}
          | {post:PostJob};
        const step:Step=yield* slot.lock.withPermits(1)(Effect.gen({self:this},function*(){
          if(trace&&lockAt!==undefined)trace.lockMs=(trace.lockMs??0)+Math.max(0,trace.now()-lockAt);
          slot.lockHolder=`prepare:${target.slice(0,8)}`;
          if(slot.owner!==state || state.aborted || !state.config || state.link.closed()!==null){
            return {retry:true as const};
          }
          // Binding opens relay sockets. Keep an unused workspace's policy alone
          // until a descriptor-bearing peer needs its authenticated inner route.
          if(!slot.descriptor || slot.scope!==state.config.scope){
            advanceEpoch(slot);
            if(slot.scope && slot.scope!==state.config.scope && slot.descriptor){
              yield* native(slot.endpoint.meshRemove!(slot.scope));
              slot.descriptor=null;
              slot.scope=null;
              slot.attachments.clear();
              slot.pendingDetach.clear();
            }
            const cfgAt=trace?.now();
            if(trace)trace.stage="configure";
            slot.descriptor=yield* native(slot.endpoint.meshConfigure!({...state.config,transit:false}));
            slot.scope=state.config.scope;
            if(trace&&cfgAt!==undefined)trace.configureMs=Math.max(0,trace.now()-cfgAt);
          }
          yield* this.#drainDetaches(slot);
          if(slot.owner!==state || state.aborted || !state.config || !slot.descriptor || state.link.closed()!==null){
            return {retry:true as const};
          }
          const latestPeer=state.config.peers.find(p=>hex(new Uint8Array(p.binding.endpoint))===target);
          if(!latestPeer){if(trace)trace.stage="skip:no-peer";return {done:undefined as string|undefined};}
          const latestIssuer=state.config.peers.find(p=>hex(new Uint8Array(p.binding.endpoint))===ingress);
          if(!latestIssuer?.binding.transit
            || !sameBytes(latestIssuer.binding.policy,slot.descriptor.binding.policy)
            || !sameBytes(latestPeer.binding.policy,slot.descriptor.binding.policy)){
            if(trace)trace.stage="skip:policy-lane";
            return {done:undefined as string|undefined};
          }
          if(slot.attachments.has(target)){
            if(trace){trace.stage="cached";trace.doneMs=trace.now();}
            return {done:state.config.scope};
          }
          const existing=slot.inFlight.get(target);
          if(existing && existing.epoch===slot.configEpoch){
            return {join:{entry:existing,epochAbort:slot.epochAbort}};
          }
          const remaining=deadline-(yield* Clock.currentTimeMillis);
          // Budget exhausted while queued on slot.lock before sending a POST: fail this dial only without aborting a healthy owner.
          if(remaining<=0){if(trace)trace.stage="lock-timeout";return yield* Effect.fail(error("leaf attach timed out"));}
          const entry:InFlightPost={epoch:slot.configEpoch,done:Deferred.makeUnsafe()};
          const job:PostJob={entry,epoch:slot.configEpoch,epochAbort:slot.epochAbort,scope:state.config.scope,descriptor:slot.descriptor};
          slot.inFlight.set(target,entry);
          ownedJob=job;
          return {post:job};
        }).pipe(Effect.ensuring(Effect.sync(()=>{slot.lockHolder=null;}))));
        if("done" in step)return {done:step.done};
        if("join" in step){
          const joined=yield* this.#awaitInFlight(state,step.join.entry,step.join.epochAbort,deadline,trace);
          if(joined!=="retry")return {done:joined};
        } else if("post" in step){
          const attached=yield* this.#postAndCommit(slot,state,target,step.post,deadline,trace);
          if(attached!=="retry")return {done:attached};
        }
        return {retry:true as const};
      }).pipe(Effect.ensuring(Effect.sync(()=>{
        if(!ownedJob)return;
        if(slot.inFlight.get(target)===ownedJob.entry)slot.inFlight.delete(target);
        Deferred.doneUnsafe(ownedJob.entry.done,Effect.succeed("retry"));
        ownedJob=null;
      })));
      if("done" in stepOutcome)return stepOutcome.done;
      // Current ingress retired/stalled/disconnected or config epoch advanced: retry on replacement/new epoch, else fail retryably.
      if(slot.owner===null && slot.activeLinks===0 && slot.removing===null){
        if(trace)trace.stage="no-ingress";
        return yield* Effect.fail(error("leaf ingress unavailable"));
      }
      const remaining=deadline-(yield* Clock.currentTimeMillis);
      if(remaining<=0)return yield* Effect.fail(error("leaf attach timed out"));
    }
  });
  #drainDetaches(slot:WorkspaceSlot):Effect.Effect<void,CoreError>{
    return Effect.gen(function*(){
      for(const [k,item] of [...slot.pendingDetach]){
        if(slot.scope!==item.scope){slot.pendingDetach.delete(k);continue;}
        slot.lockHolder=`detach:${item.target.slice(0,8)}`;
        yield* native(slot.endpoint.meshDetachLeaf!({scope:item.scope,attachmentId:item.attachmentId}));
        slot.pendingDetach.delete(k);
      }
    });
  }
  #awaitInFlight(
    state:State,
    entry:InFlightPost,
    epochAbort:Deferred.Deferred<void>,
    deadline:number,
    trace?:PrepareTrace,
  ):Effect.Effect<string|"retry",CoreError>{
    return Effect.gen(function*(){
      const remaining=deadline-(yield* Clock.currentTimeMillis);
      if(remaining<=0){if(trace)trace.stage="lock-timeout";return yield* Effect.fail(error("leaf attach timed out"));}
      const waitAt=trace?.now();
      if(trace)trace.stage="post-head";
      const settled=yield* Effect.raceFirst(
        Effect.map(Effect.result(Deferred.await(entry.done)),(r)=>({done:r}) as const),
        Effect.raceFirst(
          Effect.as(Deferred.await(state.abort),"aborted" as const),
          Effect.raceFirst(
            Effect.as(Deferred.await(epochAbort),"aborted" as const),
            Effect.as(Effect.sleep(remaining),"timeout" as const), // timer: bound waiting on a coalesced in-flight leaf attach POST
          ),
        ),
      );
      if(settled==="aborted")return "retry";
      if(settled==="timeout"){
        if(trace)trace.stage="post-timeout";
        return "retry";
      }
      if(settled.done._tag==="Failure")return yield* Effect.fail(settled.done.failure);
      if(settled.done.success==="retry")return "retry";
      if(trace){
        if(waitAt!==undefined)trace.postHeadMs=Math.max(0,trace.now()-waitAt);
        trace.stage="done";
        trace.doneMs=trace.now();
      }
      return settled.done.success;
    });
  }
  #postAndCommit(
    slot:WorkspaceSlot,
    state:State,
    target:string,
    job:PostJob,
    deadline:number,
    trace?:PrepareTrace,
  ):Effect.Effect<string|"retry",CoreError>{
    const finish=(exit:Effect.Effect<string|"retry",CoreError>)=>{
      if(slot.inFlight.get(target)===job.entry)slot.inFlight.delete(target);
      Deferred.doneUnsafe(job.entry.done,exit);
    };
    return Effect.gen({self:this},function*(){
      if(slot.owner!==state || state.aborted || slot.configEpoch!==job.epoch || state.link.closed()!==null){
        finish(Effect.succeed("retry"));
        return "retry" as const;
      }
      const remaining=deadline-(yield* Clock.currentTimeMillis);
      if(remaining<=0){
        if(trace)trace.stage="lock-timeout";
        finish(Effect.succeed("retry"));
        return yield* Effect.fail(error("leaf attach timed out"));
      }
      const postStarted=yield* Clock.currentTimeMillis;
      // An owner from before a wake has FOLLOW_INIT_TIMEOUT_MS to answer, as a first config: a half-open link would
      // otherwise hold every dial of the workspace for the whole attach budget.
      const suspect=state.netGen<this.#netGen;
      const bound=suspect?Math.min(remaining,FOLLOW_INIT_TIMEOUT_MS):remaining;
      const post=Effect.gen(function*(){
        const headAt=trace?.now();
        if(trace)trace.stage="post-head";
        const reply=yield* state.link.request(head("POST",""),utf8(JSON.stringify({target,descriptor:job.descriptor})));
        if(trace&&headAt!==undefined)trace.postHeadMs=Math.max(0,trace.now()-headAt);
        const bodyAt=trace?.now();
        if(trace)trace.stage="post-body";
        const value=yield* json(reply) as Effect.Effect<{attachment:IrohLeafAttachment},CoreError>;
        if(trace&&bodyAt!==undefined)trace.postBodyMs=Math.max(0,trace.now()-bodyAt);
        return value;
      });
      const settled=yield* Effect.raceFirst(
        Effect.map(Effect.result(post),(r)=>({done:r}) as const),
        Effect.raceFirst(
          Effect.as(Deferred.await(state.abort),"aborted" as const),
          Effect.raceFirst(
            Effect.as(Deferred.await(job.epochAbort),"aborted" as const),
            Effect.as(Effect.sleep(bound),"timeout" as const), // timer: bound a stalled ingress POST so it yields ownership instead of blocking all workspace dials
          ),
        ),
      );
      if(settled==="aborted"){
        finish(Effect.succeed("retry"));
        return "retry" as const;
      }
      if(settled==="timeout"){
        const postElapsed=(yield* Clock.currentTimeMillis)-postStarted;
        if(state.netGen<this.#netGen && postElapsed>=FOLLOW_INIT_TIMEOUT_MS){
          // Silent since the wake: dead, and every link of its generation with it. It goes at once, a successor or not.
          state.stalled=true;
          slot.deadGen=Math.max(slot.deadGen,this.#netGen);
          abortState(state);
          notifySlot(slot);
        } else if(postElapsed>=ATTACH_TIMEOUT_MS){
          state.stalled=true;
          // Abort immediately only if a replacement link is already waiting; otherwise keep the live scope runtime intact until a replacement arrives or the link closes.
          if(slot.waiters>0)abortState(state);
        }
        if(trace)trace.stage="post-timeout";
        finish(Effect.succeed("retry"));
        return "retry" as const;
      }
      if(settled.done._tag==="Failure"){
        if(state.aborted || state.link.closed()!==null){
          abortState(state);
          finish(Effect.succeed("retry"));
          return "retry" as const;
        }
        finish(Effect.fail(settled.done.failure));
        return yield* Effect.fail(settled.done.failure);
      }
      state.stalled=false;
      state.netGen=this.#netGen;
      const value=settled.done.success;
      if(!value?.attachment || hex(new Uint8Array(value.attachment.target))!==target){
        const err=error("leaf attachment has another target");
        finish(Effect.fail(err));
        return yield* Effect.fail(err);
      }
      const commitLockAt=trace?.now();
      const committed=yield* slot.lock.withPermits(1)(Effect.gen(function*(){
        if(trace&&commitLockAt!==undefined)trace.lockMs=(trace.lockMs??0)+Math.max(0,trace.now()-commitLockAt);
        slot.lockHolder=`use:${target.slice(0,8)}`;
        if(slot.owner!==state || state.aborted || !state.config || slot.configEpoch!==job.epoch || slot.scope!==job.scope || state.link.closed()!==null){
          return "retry" as const;
        }
        if(slot.attachments.has(target)){
          if(trace){trace.stage="cached";trace.doneMs=trace.now();}
          return job.scope;
        }
        const useAt=trace?.now();
        if(trace)trace.stage="use";
        yield* native(slot.endpoint.meshUseLeaf!({scope:job.scope,attachment:value.attachment}));
        if(trace&&useAt!==undefined)trace.useMs=Math.max(0,trace.now()-useAt);
        slot.attachments.set(target,value.attachment);
        if(trace){trace.stage="done";trace.doneMs=trace.now();}
        return job.scope;
      }).pipe(Effect.ensuring(Effect.sync(()=>{slot.lockHolder=null;}))));
      finish(Effect.succeed(committed));
      return committed;
    }).pipe(Effect.ensuring(Effect.sync(()=>{
      if(slot.inFlight.get(target)===job.entry)slot.inFlight.delete(target);
      Deferred.doneUnsafe(job.entry.done,Effect.succeed("retry"));
    })));
  }
  readonly linked:NonNullable<MeshEnv["linked"]>= (address,link,endpoint,hold)=>Effect.gen({self:this},function*(){
    if(!endpoint.meshConfigure || !endpoint.meshRemove || !endpoint.meshUseLeaf || !endpoint.meshDetachLeaf || !(link.answer as {meshLeaf?:boolean}|null)?.meshLeaf)return;
    const at=address.indexOf("/");if(at<1)return;
    const workspace=address.slice(0,at);
    const slot=this.#slot(endpoint,workspace,true)!;
    slot.activeLinks++;
    let consecutiveInitFailures=0;
    // The network generation this link is known alive in (`State.netGen`): the current one as it came, moved on as an
    // owner of it answers after a wake.
    let linkGen=this.#netGen;
    const attempt=Effect.gen({self:this},function*(){
      slot.waiters++;
      const turn=++this.#turns;
      slot.waiterGens.set(turn,linkGen);
      let waiting=true;
      const releaseWaiter=()=>{if(waiting){waiting=false;slot.waiters=Math.max(0,slot.waiters-1);slot.waiterGens.delete(turn);}};
      let state:State|null=null;
      let hadConfig=false;
      yield* Effect.gen({self:this},function*(){
        for(;;){
          const removing=slot.removing;
          if(removing){yield* Deferred.await(removing);continue;}
          // A link of a generation proven dead since a wake leaves rather than take its turn and hold every dial.
          if(linkGen<slot.deadGen)return yield* Effect.fail(error("stale leaf link after network change"));
          const current=slot.owner;
          if(!current){
            // A link from before a wake gives way to one come since, never taking the ingress ahead of it.
            if(linkGen<this.#netGen && hasNewerWaiter(slot,linkGen))return yield* Effect.fail(error("stale leaf link after network change"));
            break;
          }
          // If the current owner already stalled on a POST or initial /events config, abort it immediately so this waiting link takes over;
          // a link come since a wake takes over at once from an owner from before it.
          if(current.stalled)abortState(current);
          else if(current.netGen<linkGen){current.stalled=true;abortState(current);}
          yield* Deferred.await(current.done);
        }
        // Re-attach slot to map if a prior owner removed it right before we woke.
        let byWs=this.#slots.get(endpoint);
        if(!byWs){byWs=new Map();this.#slots.set(endpoint,byWs);}
        if(byWs.get(workspace)!==slot)byWs.set(workspace,slot);
        releaseWaiter();
        const gen=++slot.ownerGen;
        const startedAt=yield* Clock.currentTimeMillis;
        state={link,endpoint,config:null,done:Deferred.makeUnsafe(),abort:Deferred.makeUnsafe(),aborted:false,stalled:false,startedAt,gen,netGen:linkGen};
        slot.owner=state;
        advanceEpoch(slot);
        notifySlot(slot);
        const stop=Effect.andThen(Deferred.await(state.abort),()=>Effect.fail(error("leaf ingress aborted")));
        yield* Effect.raceFirst(Effect.scoped(Effect.andThen(hold ?? Effect.void, this.#follow(slot,state,()=>{hadConfig=true;consecutiveInitFailures=0;}))),stop);
      }).pipe(Effect.ensuring(Effect.gen({self:this},function*(){
        releaseWaiter();
        const owned=state;
        if(!owned){
          notifySlot(slot);
          return;
        }
        if(hadConfig)consecutiveInitFailures=0;
        else consecutiveInitFailures++;
        // An owner from before a wake that failed since without answering (its first config missed, a POST or a
        // successor stalling it) is dead, and its generation with it; one that ends as stations do proves nothing.
        if(owned.netGen<this.#netGen && (!hadConfig || owned.stalled))slot.deadGen=Math.max(slot.deadGen,this.#netGen);
        linkGen=Math.max(linkGen,owned.netGen);
        // Abort in-flight POST on this owner immediately before acquiring slot.lock so cleanup never blocks behind a dead POST.
        abortState(owned);
        yield* slot.lock.withPermits(1)(Effect.gen(function*(){
          slot.lockHolder="close:handover";
          if(slot.owner===owned){
            if(owned.config){
              const hp=activePolicyTargets(owned.config,owned.link.conn.remoteId(),slot.descriptor);
              if(hp)slot.handoverPolicy=hp;
            }
            slot.owner=null;
            advanceEpoch(slot);
          }
          owned.config=null;
        }).pipe(Effect.ensuring(Effect.sync(()=>{slot.lockHolder=null;}))));
        notifySlot(slot);
        Deferred.doneUnsafe(owned.done,Effect.void);
      })));
      // A failed stream releases ingress ownership so an authenticated alternate can take over.
      // Tradeoff: once a link fails MAX_FOLLOW_INIT_FAILURES consecutive initial-config attempts, it leaves ingress
      // rotation for the rest of this connection's lifetime (even if the peer recovers later) until it reconnects.
      // A link from before a wake is not tried again: it goes, rather than hold the slot another LEAF_RETRY_MS.
    }).pipe(Effect.retry({ schedule:Schedule.spaced("2 seconds"), while:()=>link.closed()===null && consecutiveInitFailures<MAX_FOLLOW_INIT_FAILURES && linkGen>=this.#netGen })); // timer: retry the failed stream while its connection remains open and not persistently failing initial config.
    yield* attempt.pipe(Effect.ensuring(Effect.gen({self:this},function*(){
      slot.activeLinks=Math.max(0,slot.activeLinks-1);
      if(slot.activeLinks>0){
        notifySlot(slot);
        return;
      }
      // Last ingress fiber leaving this endpoint/workspace: tear down the scope runtime under slot.lock,
      // holding a removing barrier so any late link waits for remove completion before opening /events.
      yield* slot.lock.withPermits(1)(Effect.gen({self:this},function*(){
        slot.lockHolder="close:remove";
        if(slot.owner===null && slot.activeLinks===0){
          const done=Deferred.makeUnsafe<void>();
          slot.removing=done;
          yield* Effect.gen({self:this},function*(){
            let removed=true;
            if(slot.scope && slot.descriptor){
              const res=yield* Effect.result(endpoint.meshRemove!(slot.scope));
              removed=res._tag==="Success";
            }
            // Only clear scope/attachments/pendingDetach once native removal succeeded; if remove fails,
            // retain the cleanup ledger on this WeakMap-scoped slot so a successor reconciles/retries before reusing.
            if(removed){
              slot.scope=null;slot.descriptor=null;slot.attachments.clear();slot.pendingDetach.clear();
              advanceEpoch(slot);
              // If a replacement link arrived while async meshRemove was running, preserve slot and handoverPolicy for it.
              if(slot.activeLinks===0){
                slot.handoverPolicy=null;
                if(this.#slots.get(endpoint)?.get(workspace)===slot)this.#slots.get(endpoint)!.delete(workspace);
              }
            }
          }).pipe(Effect.ensuring(Effect.sync(()=>{
            if(slot.removing===done)slot.removing=null;
            Deferred.doneUnsafe(done,Effect.void);
          })));
        }
      }).pipe(Effect.ensuring(Effect.sync(()=>{slot.lockHolder=null;}))));
      notifySlot(slot);
    })));
  });
  #follow(slot:WorkspaceSlot,state:State,onConfig:()=>void):Effect.Effect<void,CoreError>{
    return Effect.gen({self:this},function*(){
      const initDeadline=(yield* Clock.currentTimeMillis)+FOLLOW_INIT_TIMEOUT_MS;
      const waitInit=<A>(eff:Effect.Effect<A,CoreError>)=>Effect.gen(function*(){
        const remaining=initDeadline-(yield* Clock.currentTimeMillis);
        if(remaining<=0){
          state.stalled=true;
          return yield* Effect.fail(error("leaf policy stream timed out"));
        }
        const res=yield* Effect.raceFirst(
          Effect.map(Effect.result(eff),(r)=>({done:r}) as const),
          Effect.as(Effect.sleep(remaining),"timeout" as const), // timer: bound waiting for initial leaf policy config so a stalled ingress yields ownership
        );
        if(res==="timeout"){
          state.stalled=true;
          return yield* Effect.fail(error("leaf policy stream timed out"));
        }
        if(res.done._tag==="Failure")return yield* Effect.fail(res.done.failure);
        return res.done.success;
      });
      let reply:Reply|null=null;
      yield* Effect.gen({self:this},function*(){
        const acquired=yield* waitInit(Effect.tap(state.link.request(head("GET","/events"),new Uint8Array()),(r)=>Effect.sync(()=>{reply=r;})));
        reply=acquired;
        if(acquired.status!==200)return yield* Effect.fail(error("leaf policy stream refused"));
        let carry=new Uint8Array();
        for(;;){
          const chunk=state.config===null ? yield* waitInit(native(acquired.body.take)) : yield* native(acquired.body.take);
          if(chunk===null)return yield* Effect.fail(error("leaf policy stream ended"));
          if(carry.length+chunk.length>LIMIT)return yield* Effect.fail(error("leaf policy exceeds bound"));
          const joined=new Uint8Array(carry.length+chunk.length);joined.set(carry);joined.set(chunk,carry.length);carry=joined;
          for(;;){const end=carry.indexOf(10);if(end<0)break;const bytes=carry.slice(0,end);carry=carry.slice(end+1);
            const config=yield* Effect.try({try:()=>JSON.parse(fromUtf8(bytes)) as LeafConfig,catch:error});
            // Inspect peer keys before prepare reads them. The native binding
            // still verifies signatures and policy before creating a route.
            if(!config || typeof config.scope!=="string" || !/^[0-9a-f]{64}$/i.test(config.scope)
              || !Array.isArray(config.peers) || config.peers.length>=256
              || config.peers.some(p=>!Array.isArray(p?.binding?.endpoint) || p.binding.endpoint.length!==32
                || p.binding.endpoint.some(b=>!Number.isInteger(b) || b<0 || b>255)
                || !Array.isArray(p?.binding?.policy) || p.binding.policy.length!==32
                || p.binding.policy.some(b=>!Number.isInteger(b) || b<0 || b>255))
              || !Array.isArray(config.relayUrls) || config.relayUrls.length>32 || config.relayUrls.some(url=>typeof url!=="string"))return yield* Effect.fail(error("invalid leaf config"));
            if(config.stations!==undefined && (!Array.isArray(config.stations) || config.stations.length>256 || config.stations.some(n=>typeof n!=="string" || !/^[0-9a-f]{64}$/.test(n))))return yield* Effect.fail(error("invalid leaf station roster"));
            let ownedPlan:{target:string;job:PostJob}[]|null=null;
            yield* Effect.gen({self:this},function*(){
              const reattachPlan=yield* slot.lock.withPermits(1)(Effect.gen({self:this},function*(){
                if(slot.owner!==state || state.aborted)return null;
                slot.lockHolder="follow:configure";
                advanceEpoch(slot);
                const previousScope=slot.scope;
                const configured=slot.descriptor!==null;
                const prior=[...slot.attachments];
                if(previousScope && previousScope!==config.scope && configured){
                  yield* native(slot.endpoint.meshRemove!(previousScope));
                  slot.descriptor=null;
                  slot.scope=null;
                  slot.attachments.clear();
                  slot.pendingDetach.clear();
                }
                const descriptor=configured?yield* native(slot.endpoint.meshConfigure!({...config,transit:false})):null;
                const isInitial=state.config===null;
                state.config=config;
                state.netGen=this.#netGen;
                if(isInitial)state.stalled=false;
                onConfig();
                if(descriptor){slot.descriptor=descriptor;slot.scope=config.scope;}
                slot.handoverPolicy=activePolicyTargets(config,state.link.conn.remoteId(),slot.descriptor);
                notifySlot(slot);
                if(!descriptor)return null;
                const ownerIngress=state.link.conn.remoteId();
                const reattach:string[]=[];
                // Phase 1a: invalidate every stale cache entry and record pending same-scope detaches on the slot before any async detach or POST.
                for(const [target,attachment] of prior){
                  const issuer=config.peers.find(p=>sameBytes(p.binding.endpoint,attachment.issuer.endpoint))?.binding;
                  const ownerIssuer=config.peers.find(p=>hex(new Uint8Array(p.binding.endpoint))===ownerIngress)?.binding;
                  const targetPeer=config.peers.find(p=>hex(new Uint8Array(p.binding.endpoint))===target)?.binding;
                  const sameOwner=hex(new Uint8Array(attachment.issuer.endpoint))===ownerIngress;
                  const inLane=!!ownerIssuer?.transit && !!targetPeer
                    && sameBytes(ownerIssuer.policy,descriptor.binding.policy)
                    && sameBytes(targetPeer.policy,descriptor.binding.policy);
                  const valid=previousScope===config.scope && sameOwner && sameBytes(attachment.policy,descriptor.binding.policy)
                    && !!issuer?.transit && inLane
                    && issuer.generation===attachment.issuer.generation && sameBytes(issuer.neighbor,attachment.issuer.neighbor)
                    && (config.credentialExpiresUnixMs===undefined || config.credentialExpiresUnixMs===attachment.expires_unix_ms);
                  if(valid)continue;
                  slot.attachments.delete(target);
                  if(previousScope && previousScope===config.scope){
                    slot.pendingDetach.set(detachKey(previousScope,attachment.id),{scope:previousScope,target,attachmentId:attachment.id});
                  }
                  if(inLane && target!==ownerIngress)reattach.push(target);
                }
                // Phase 1b: drain all pending same-scope detaches (including any carried over from an interrupted handover) before any re-attach POST.
                yield* this.#drainDetaches(slot);
                if(reattach.length===0 || slot.owner!==state || state.aborted || !slot.descriptor)return null;
                const plan=reattach.map(target=>{
                  const entry:InFlightPost={epoch:slot.configEpoch,done:Deferred.makeUnsafe()};
                  slot.inFlight.set(target,entry);
                  return {target,job:{entry,epoch:slot.configEpoch,epochAbort:slot.epochAbort,scope:config.scope,descriptor:slot.descriptor!} satisfies PostJob};
                });
                ownedPlan=plan;
                return plan;
              }).pipe(Effect.ensuring(Effect.sync(()=>{slot.lockHolder=null;}))));
              // Phase 2: proactively re-attach invalidated in-lane targets concurrently outside slot.lock so cached and independent prepares are never blocked.
              if(reattachPlan){
                const deadline=(yield* Clock.currentTimeMillis)+ATTACH_TIMEOUT_MS;
                yield* Effect.all(
                  reattachPlan.map(({target,job})=>this.#postAndCommit(slot,state,target,job,deadline)),
                  {concurrency:"unbounded"},
                );
              }
            }).pipe(Effect.ensuring(Effect.sync(()=>{
              if(!ownedPlan)return;
              for(const {target,job} of ownedPlan){
                if(slot.inFlight.get(target)===job.entry)slot.inFlight.delete(target);
                Deferred.doneUnsafe(job.entry.done,Effect.succeed("retry"));
              }
              ownedPlan=null;
            })));
          }
        }
      }).pipe(Effect.ensuring(Effect.sync(()=>{reply?.cancel();})));
    });
  }
}
