import assert from "node:assert/strict";
import { join } from "node:path";
import { Store } from "../../../../station/src/store/store.ts";
import { binOf, cloudJson, fresh, given, launch, plane, readJson, stationDir } from "../e2e/fault-replica-retire-harness.ts";
import { makeGrantKeysAndSigner } from "../e2e/member-door.ts";

// Alpha drives requests over QUIC. Only beta (the target) is measured.
export async function pair(target: object, source: object = {}) {
  const a = stationDir({ language: "en", ...source });
  const b = stationDir({ language: "en", ...target });
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const peers = [a, b].map((s, i) => ({ id: s.id, name: i ? "beta" : "alpha", ips: [] as string[] }));
  const p = await plane(id => ({ workspace: "w1", workspace_name: "Team", name: id === a.id ? "alpha" : "beta", peers, grant_keys: grantKeys }));
  for (const s of [a, b]) cloudJson(s.data, { origin: p.origin, id: s.id, name: s === a ? "alpha" : "beta", peers, grantKeys });
  const start = async () => {
    const env = (name: string) => ({ PATH: binOf(name), FAKE_OUT: fresh("out"), FAKE_STATION: name, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const sa = await launch(a.data, a.app, env("alpha"));
    const sb = await launch(b.data, b.app, env("beta"));
    const detail = () => sa.err() + sb.err();
    for (const [i, host] of [sa, sb].entries()) peers[i]!.ips = ["127.0.0.1:" + await given("mesh", host.meshPort, detail)];
    p.push();
    for (const s of [a, b]) {
      await given("peer addresses", () => {
        const roster = readJson(join(s.data, "mesh", "cloud.json"))?.peers;
        return roster?.length === 2 && roster.every((x: { ips: string[] }) => x.ips.length === 1);
      }, detail);
    }
    const store = Store.open(join(a.data, "stillfail.db"), join(a.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
    try {
      store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: fresh("work"), token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    } finally { store.close(); }
    let id = 0;
    const rpc = async (method: string, params: object) => {
      const r = await fetch("http://127.0.0.1:" + sa.door + "/mcp", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer t1" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(15000),
      });
      const out = await r.json() as any;
      assert.ok(out.result && !out.result.isError, JSON.stringify(out).slice(0, 500));
      return out.result;
    };
    const call = async (name: string, args: object) => (await rpc("tools/call", { name, arguments: args })).content[0].text as string;
    await given("reachable beta", async () => JSON.parse(await call("station_list", {})).stations.find(
      (s: { id: string; unanswered?: boolean; offline?: boolean }) => s.id === b.id && !s.unanswered && !s.offline), detail);
    return { host: sb, sourceDoor: sa.door, call, list: async () => (await rpc("tools/list", {})).tools as { name: string }[],
      stop: () => Promise.all([sa.stop(), sb.stop()]) };
  };
  return { source: a, target: b, signMemberJwt, start };
}
