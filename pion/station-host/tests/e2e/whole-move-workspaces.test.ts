// A whole station moved from the second workspace two Pion station hosts are both in, asked by a member over the
// admin door: the logins it moves are kept and found by that workspace, so a connect of it is bound to the login
// moved there. Under scripts/native.ts run (mesh runner archive-rs reader launcher), as whole-move.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";
type Launched=Awaited<ReturnType<typeof launch>>;
setupRetireHarness();
async function pairInBoth(grantKeys: object, names: [string, string], configs: [object, object], env: [Record<string, string>, Record<string, string>] = [{}, {}]) {
  const [a, b] = [stationDir(configs[0]), stationDir(configs[1])];
  const peers: [{ id: string; name: string; ips: string[] }, { id: string; name: string; ips: string[] }] = [
    { id: a.id, name: names[0], ips: [] },
    { id: b.id, name: names[1], ips: [] },
  ];
  const membership = (id: string) => ({
    workspace: "w1", workspace_name:"Home", name:id===a.id?names[0]:names[1], peers, grant_keys:grantKeys,
    joined:[{workspace:"w2",workspace_name:"Joined",name:id===a.id?names[0]:names[1],peers,revocations:[]}],
  });
  const p = await plane((id) => ({...membership(id), workspaces:membership(id).joined}));
  for(const st of [a,b]) {
    mkdirSync(join(st.data,"mesh"),{recursive:true});
    writeFileSync(join(st.data,"mesh","cloud.json"),JSON.stringify({
      ...membership(st.id), station:st.id, origin:p.origin,relay_url:"",relay_urls:[],revocations:[],
    }));
  }
  const out = fresh("out");
  const bins = [binOf(`${names[0]}-reply`), binOf(`${names[1]}-reply`)];
  const datas = [a.data, b.data] as const;
  const live: [Launched | null, Launched | null] = [null, null];
  const hasPeerIp = (data: string, peerId: string, ip: string) => {
    const saved = readJson(join(data, "mesh", "cloud.json"));
    const entry = Array.isArray(saved?.peers) ? saved.peers.find((x: any) => x?.id === peerId) : null;
    return Array.isArray(entry?.ips) && entry.ips.includes(ip);
  };
  const start = async (i: 0 | 1) => {
    // Bind UDP port 0 directly so the kernel assigns a free port atomically (no pre-probe TOCTOU against other test workers).
    const launched = await launch(i === 0 ? a.data : b.data, i === 0 ? a.app : b.app, {
      PATH: bins[i]!,
      FAKE_OUT: out,
      FAKE_STATION: names[i]!,
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      ...env[i],
    });
    live[i] = launched;
    const got = await given(
      `${names[i]} mesh listening`,
      () => {
        const port = launched.meshPort();
        if (port !== null) return { port };
        if (!launched.alive()) return { dead: true as const };
        return null;
      },
      launched.err,
    );
    if ("dead" in got) throw new Error(`${names[i]} exited before mesh listening:\n${launched.err()}`);
    const ip = `127.0.0.1:${got.port}`;
    peers[i].ips = [ip];
    p.push();
    const other = (1 - i) as 0 | 1;
    const otherIp = peers[other].ips[0];
    if (otherIp !== undefined) {
      await given(
        `${names[i]} sees ${names[other]} at ${otherIp}`,
        () => !launched.alive() || hasPeerIp(datas[i], peers[other].id, otherIp),
        launched.err,
      );
      if (!launched.alive()) throw new Error(`${names[i]} exited before seeing ${names[other]} at ${otherIp}:\n${launched.err()}`);
    }
    const peerLive = live[other];
    if (peerLive !== null && peerLive.alive()) {
      await given(
        `${names[other]} sees ${names[i]} at ${ip}`,
        () => !peerLive.alive() || hasPeerIp(datas[other], peers[i].id, ip),
        () => `${launched.err()}\n${peerLive.err()}`,
      );
      if (!peerLive.alive()) throw new Error(`${names[other]} exited before seeing ${names[i]} at ${ip}:\n${peerLive.err()}`);
    }
    return launched;
  };
  const first = await start(0);
  const second = await start(1);
  for (const d of [a.data, b.data]) await given("online at the plane", () => readJson(join(d, "run", "presence.json"))?.online === true, () => `${first.err()}\n${second.err()}`);
  return { a,b,first,second };
}
test("a whole move of the second workspace two stations are in binds its connect to the login moved there", {skip,timeout:45000}, async()=>{
  const {grantKeys,signMemberJwt}=makeGrantKeysAndSigner();
  const login=(name:string)=>({id:"p",name,runtime:"claude",home:"homes/p",access:{kind:"anthropic-api",key:name+"-fixture"},models:["claude-opus-5-5"]});
  const f={id:"f1",workspace:"w2",kind:"feishu",enabled:false,bind:{runtime:"claude",profile:"p"},feishu:{appId:"cli_fixture",appSecret:"fixture"}};
  const {a,b,first,second}=await pairInBoth(grantKeys,["a","b"],[{language:"en",profiles:[login("source")],connects:[f]},{language:"en",profiles:[login("target")]}]);
  const addon=loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep=await addon.bind({secretKey:randomBytes(32),relayUrls:[],alpns:[],discovery:false,dht:false,bindAddr:"127.0.0.1:0"});
  try {
    const {conn,helloReply}=await openAdminConn(ep,a.id,"127.0.0.1:"+first.meshPort(),signMemberJwt("w2",ep.id()));
    assert.ok(helloReply.ok,JSON.stringify(helloReply));
    const move=async (previous?:number) => {
    const post=await adminCall(conn,"POST","/move",{"content-type":"application/json"},Buffer.from(JSON.stringify({to:b.id,all:true})));
    assert.equal(post.status,202,post.body);
    return given("joined workspace whole move completed",async()=>{
      const res=await adminCall(conn,"GET","/move?to="+b.id);
      const doc=JSON.parse(res.body);
      return doc?.moving===null && doc?.last?.station===b.id && doc.last.at!==previous && doc.last;
    },first.err);
    };
    const firstTurn=await move();
    const last=firstTurn.failed ? await move(firstTurn.at) : firstTurn;
    const target=readJson(join(b.data,"config.json"));
    assert.equal(last.failed,null);
    assert.equal(target.connects[0].bind.profile,"p-2");
  }finally{await ep.close();await Promise.all([first.stop(),second.stop()]);}
});
