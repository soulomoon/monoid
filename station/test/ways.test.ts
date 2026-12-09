// A workspace's ways kept by its stations (src/mesh/ways.ts): first as still.fail cloud kept them, then as changed here;
// the newest of two kept; brought level between two stations; read and changed by members' devices (GET/POST /ways);
// added by an agent only once reached as a relay (src/tools/relays.ts).
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyState } from "../src/cloud/presence.ts";
import { Cloud, writeState } from "../src/cloud/state.ts";
import type { Admitted } from "../src/mesh/credential.ts";
import { waysRoute } from "../src/mesh/serve.ts";
import { Ways, WaysRefusal, addRelay, answerWays, followWays, removeRelay, setRelays, setWay, stillFails, tellWays } from "../src/mesh/ways.ts";
import { relayTools } from "../src/tools/relays.ts";

const WS = "01HZZZZZZZZZZZZZZZZZZZZZZZ";
const OURS = ["https://app.still.fail", "https://39.105.157.122"];
const A = "a".repeat(64);
const B = "b".repeat(64);

/// A station `me` of WS (the other its peer), on still.fail's relays; `ways` what the control plane kept.
function station(me: string, ways?: { relays: string[]; off: string[] }) {
  const data = mkdtempSync(join(tmpdir(), "ways-"));
  writeState(data, { origin: "https://app.still.fail", station: me, workspace: WS, workspace_name: "Team", name: "s", relay_url: OURS[0]!, relay_urls: OURS, grant_keys: { keys: [] }, peers: [], revocations: [] });
  const cloud = new Cloud(data, false);
  applyState(cloud, JSON.stringify({ type: "state", workspace: WS, workspace_name: "Team", name: "s", origin: "https://app.still.fail", relay_url: OURS[0], relay_urls: OURS, peers: [{ id: A, name: "a" }, { id: B, name: "b" }], revocations: [], ...(ways ? { ways } : {}) }));
  return { cloud, ways: new Ways(cloud, join(data, "mesh", "ways.json")) };
}

const viewer = (role = "member"): Admitted["viewer"] => ({ sub: "ana", email: "ana@x", name: "Ana", role, workspace: WS, device: "d" });

test("global mesh bootstrap state survives restart and per-node disable survives URL edits", async () => {
  const s = station(A);
  const node = "c".repeat(64);
  const relays = [{ node, name: "mesh", generation: 1, revision: 1, address: { id: node, addrs: [{ Ip: "127.0.0.1:1234" }] } }];
  applyState(s.cloud, JSON.stringify({ type: "state", peers: [], mesh_relays: relays }));
  assert.deepEqual(s.cloud.state?.mesh_relays, relays);
  writeState(s.cloud.data, s.cloud.state!);
  assert.deepEqual(new Cloud(s.cloud.data, false).state?.mesh_relays, relays);
  setWay(s.ways, WS, `mesh:${node}`, false);
  setRelays(s.ways, WS, ["https://own.example"], "test");
  assert.ok(s.ways.view(WS).off.includes(`mesh:${node}`));
  setWay(s.ways, WS, `mesh:${node}`, true);
  assert.ok(!s.ways.view(WS).off.includes(`mesh:${node}`));
  assert.throws(() => setWay(s.ways, WS, `mesh:${"d".repeat(64)}`, false), /no such way/);
  applyState(s.cloud, JSON.stringify({ type: "state", peers: [], mesh_relays: [] }));
  assert.deepEqual(s.cloud.state?.mesh_relays, []);
  await s.ways.written();
});

test("the first ways are still.fail cloud's; a change here is kept, survives a restart, and is told", async () => {
  const s = station(A, { relays: ["https://relay.pvg.test:8445/"], off: ["tailnet"] });
  assert.deepEqual(s.ways.view(WS), { relays: [{ url: "https://relay.pvg.test:8445" }], off: ["tailnet"], at: 0, station: "" });
  assert.deepEqual(s.ways.relays(), ["https://relay.pvg.test:8445"]);
  const told: string[] = [];
  const stop = tellWays(s.ways, (event, data) => told.push(`${event} ${JSON.stringify(data)}`));
  const r = addRelay(s.ways, WS, "https://relay.sz.test", "上海中继 chat");
  assert.deepEqual(r.relays, [{ url: "https://relay.pvg.test:8445" }, { url: "https://relay.sz.test", by: "上海中继 chat" }]);
  assert.deepEqual(r.off, ["tailnet"], "what the cloud kept goes on as it was");
  assert.equal(r.station, A);
  assert.deepEqual(told, [`ways {"workspace":"${WS}"}`]);
  stop();
  await s.ways.written();
  const again = new Ways(s.cloud, join(s.cloud.data, "mesh", "ways.json"));
  assert.deepEqual(again.record(WS), r, "kept after a restart");
});

test("what is refused: no relay URL, still.fail's own, a fifth, one not there, the last relay off", () => {
  const s = station(A);
  for (const url of ["ftp://x.test", "not a url", "https://u:p@x.test", "https://x.test/?a=1", "http://x.test"]) assert.throws(() => addRelay(s.ways, WS, url, null), WaysRefusal, url);
  assert.throws(() => addRelay(s.ways, WS, `${OURS[1]}/`, null), /still\.fail's own/);
  for (const n of [1, 2, 3, 4]) addRelay(s.ways, WS, `https://${n}.test`, null);
  addRelay(s.ways, WS, "https://1.test/", null);
  assert.equal(s.ways.view(WS).relays.length, 4, "one already there stays as it is");
  assert.throws(() => addRelay(s.ways, WS, "https://5.test", null), /at most 4/);
  assert.throws(() => removeRelay(s.ways, WS, "https://9.test"), /not one of/);
  // Every relay off but one; the last one stays on.
  for (const u of [...OURS, "https://1.test", "https://2.test", "https://3.test"]) setWay(s.ways, WS, u, false);
  assert.throws(() => setWay(s.ways, WS, "https://4.test", false), /last relay stays on/);
  assert.throws(() => setWay(s.ways, WS, "https://nowhere.test", false), /no such way/);
  setWay(s.ways, WS, "lan", false);
  // A relay taken away goes from those off too.
  removeRelay(s.ways, WS, "https://1.test");
  assert.deepEqual(s.ways.view(WS).off, [...OURS, "https://2.test", "https://3.test", "lan"]);
  // Turning off `ours` turns off all of still.fail's relays at once; taking away the last custom relay turns them back on.
  setWay(s.ways, WS, "ours", false);
  assert.deepEqual(s.ways.view(WS).off, ["https://2.test", "https://3.test", "lan", "ours"]);
  assert.throws(() => setWay(s.ways, WS, "https://4.test", false), /last relay stays on/);
  setRelays(s.ways, WS, [], null);
  assert.deepEqual(s.ways.view(WS).off, ["lan"], "still.fail's relays come back on when the last custom relay is removed");
  assert.throws(() => setWay(s.ways, WS, "ours", false), /last relay stays on/);
});

test("the whole list set from the app: who added those already there is kept", () => {
  const s = station(A);
  addRelay(s.ways, WS, "https://keep.test", "agent chat");
  setWay(s.ways, WS, "https://keep.test", false);
  addRelay(s.ways, WS, "https://drop.test", "agent chat");
  setWay(s.ways, WS, "https://drop.test", false);
  const r = setRelays(s.ways, WS, ["https://keep.test/", "https://new.test", OURS[0]], "Ana");
  assert.deepEqual(r.relays, [{ url: "https://keep.test", by: "agent chat" }, { url: "https://new.test", by: "Ana" }]);
  assert.deepEqual(r.off, ["https://keep.test"]);
  assert.throws(() => setRelays(s.ways, WS, ["https://1.test", "https://2.test", "https://3.test", "https://4.test", "https://5.test"], null), /at most 4/);
});

test("of two records the newer is kept: a later time, then the larger station", () => {
  const s = station(A);
  const r = (at: number, station: string, url: string) => ({ relays: [{ url }], off: [], at, station });
  assert.equal(s.ways.take(WS, r(10, A, "https://one.test")), true);
  assert.equal(s.ways.take(WS, r(9, B, "https://old.test")), false);
  assert.equal(s.ways.take(WS, r(10, B, "https://two.test")), true, "the same time: the larger station's");
  assert.equal(s.ways.take(WS, r(10, A, "https://one.test")), false);
  assert.equal(s.ways.view(WS).relays[0]!.url, "https://two.test");
  // A change made here goes after the newest, whatever this machine's clock says.
  assert.ok(addRelay(s.ways, WS, "https://three.test", null).at > 10);
  assert.throws(() => answerWays(s.ways, { method: "ways.put", record: { relays: "x" } }, WS), /malformed/);
});

test("two stations brought level: a change on one reaches the other; a station from before is let be", async () => {
  const a = station(A);
  const b = station(B);
  const byId = new Map([[A, a], [B, b]]);
  const call = async (peer: string, ws: string | null, request: any) => answerWays(byId.get(peer)!.ways, request, ws ?? WS) as any;
  const later: (() => void)[] = [];
  const after = (_ms: number, f: () => void) => { later.push(f); return () => {}; };
  const stopA = followWays(a.ways, call, after);
  const stopB = followWays(b.ways, call, after);
  addRelay(a.ways, WS, "https://relay.pvg.test:8445", "chat on a");
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(b.ways.record(WS), a.ways.record(WS), "b has a's");
  setWay(b.ways, WS, "direct", false);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.deepEqual(a.ways.view(WS).off, ["direct"], "and a has b's");
  stopA();
  stopB();

  // One that knows no `ways.*`: asked once, not again until this station's ways change.
  const c = station(A);
  let asked = 0;
  const old = async () => { asked += 1; throw new Error("unknown method"); };
  const stop = followWays(c.ways, old, after);
  addRelay(c.ways, WS, "https://x.test", null);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const was = asked;
  c.cloud.lapsed();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(asked, was, "not asked again for nothing");
  assert.equal(later.length, 0, "and nothing waits to try it again");
  stop();
});

test("a member's device reads and changes the ways; a read-only member only reads", () => {
  const s = station(A, { relays: [], off: [] });
  const body = (v: unknown) => Buffer.from(JSON.stringify(v));
  assert.deepEqual(waysRoute(s.cloud, "GET", Buffer.alloc(0), viewer()), [200, { relays: [], off: [], at: 0, station: "" }]);
  const [status, said] = waysRoute(s.cloud, "POST", body({ relays: ["https://relay.pvg.test:8445"] }), viewer()) as [number, any];
  assert.equal(status, 200);
  assert.deepEqual(said.relays, [{ url: "https://relay.pvg.test:8445", by: "Ana" }]);
  assert.equal(waysRoute(s.cloud, "POST", body({ way: "lan", on: false }), viewer())[0], 200);
  assert.deepEqual((waysRoute(s.cloud, "GET", Buffer.alloc(0), viewer())[1] as any).off, ["lan"]);
  const badUrl = waysRoute(s.cloud, "POST", body({ relays: ["ftp://x"] }), viewer());
  assert.equal(badUrl[0], 400);
  assert.deepEqual((badUrl[1] as any).errorCode, { key: "station.refused.relay.badUrl" });
  const unknown = waysRoute(s.cloud, "POST", body({ way: "nope", on: true }), viewer());
  assert.deepEqual([unknown[0], (unknown[1] as any).errorCode], [400, { key: "station.refused.relay.noSuchWay" }]);
  const many = waysRoute(s.cloud, "POST", body({ relays: Array.from({ length: 5 }, (_, i) => `https://r${i}.pvg.test:8445`) }), viewer());
  assert.deepEqual([many[0], (many[1] as any).errorCode], [400, { key: "station.refused.relay.tooMany", args: { limit: 4 } }]);
  assert.equal(waysRoute(s.cloud, "POST", body({ nothing: true }), viewer())[0], 400);
  assert.equal(waysRoute(s.cloud, "POST", body({ way: "lan", on: true }), viewer("viewer"))[0], 403);
  for (const u of [...OURS]) waysRoute(s.cloud, "POST", body({ way: u, on: false }), viewer());
  const last = waysRoute(s.cloud, "POST", body({ way: "https://relay.pvg.test:8445", on: false }), viewer());
  assert.equal(last[0], 409);
  assert.deepEqual((last[1] as any).errorCode, { key: "station.refused.relay.lastOn" });
  // (a refusal this route words itself keeps no code: the key set is the ways' own four)
  assert.equal((waysRoute(s.cloud, "POST", body({ nothing: true }), viewer())[1] as any).errorCode, undefined);
});

test("an agent adds a relay only once this station reached it as one, by its chat's name", async () => {
  const s = station(A);
  const probed: string[] = [];
  const answers: Record<string, { ok: true; ms: number } | { ok: false; why: string }> = {
    "https://relay.pvg.test:8445": { ok: true, ms: 12 },
    "https://example.test": { ok: false, why: "https://example.test/ping answered 404: not a relay" },
  };
  const [tool] = relayTools({ ways: () => s.ways, workspaceOf: () => WS, by: () => "上海中继", probe: async (url) => { probed.push(url); return answers[url]!; } });
  const run = (args: Record<string, unknown>) => tool!.run("session", args) as Promise<string>;
  const added = JSON.parse(await run({ action: "add", url: "https://relay.pvg.test:8445/" }));
  assert.equal(added.added, "https://relay.pvg.test:8445");
  assert.equal(added.round_trip_ms, 12);
  assert.deepEqual(added.own, [{ url: "https://relay.pvg.test:8445", by: "上海中继" }]);
  assert.deepEqual(added.still_fail, OURS);
  await assert.rejects(run({ action: "add", url: "https://example.test" }), /not added: .*404/);
  await assert.rejects(run({ action: "add", url: "ftp://x" }), /url:/);
  assert.deepEqual(probed, ["https://relay.pvg.test:8445", "https://example.test"], "nothing that is no URL is reached");
  assert.equal(JSON.parse(await run({ action: "list" })).own.length, 1);
  assert.deepEqual(JSON.parse(await run({ action: "remove", url: "https://relay.pvg.test:8445" })).own, []);
  await assert.rejects(run({ action: "remove", url: "https://relay.pvg.test:8445" }), /not removed/);
  const none = relayTools({ ways: () => null, workspaceOf: () => null, by: () => "" })[0]!;
  await assert.rejects(none.run("session", { action: "list" }) as Promise<string>, /in no workspace/);
});

test("a relay the cloud kept as the workspace's own is not taken for still.fail's; a change of it there is told", () => {
  // As the control plane tells it: the workspace's own after still.fail's in relay_urls, and in `ways`.
  const data = mkdtempSync(join(tmpdir(), "ways-"));
  writeState(data, { origin: "https://app.still.fail", station: A, workspace: WS, workspace_name: "Team", name: "s", relay_url: OURS[0]!, relay_urls: OURS, grant_keys: { keys: [] }, peers: [], revocations: [] });
  const cloud = new Cloud(data, false);
  const frame = (own: string[]) => JSON.stringify({ type: "state", workspace: WS, workspace_name: "Team", name: "s", origin: "https://app.still.fail", relay_url: OURS[0], relay_urls: [...OURS, ...own], peers: [{ id: A, name: "a" }], revocations: [], ways: { relays: own, off: [] } });
  applyState(cloud, frame(["https://pvg.test:8445"]));
  const ways = new Ways(cloud, join(data, "mesh", "ways.json"));
  const told: string[] = [];
  const stop = tellWays(ways, (_e, data) => told.push(JSON.stringify(data)));
  // Changed on the cloud by an app from before: told, as this station keeps none of its own yet.
  applyState(cloud, frame(["https://pvg.test:8445", "https://sz.test"]));
  assert.deepEqual(told, [`{"workspace":"${WS}"}`]);
  // The app's whole list: the cloud's own relay stays one of the workspace's, not dropped as still.fail's.
  const r = setRelays(ways, WS, ["https://pvg.test:8445", "https://new.test"], "Ana");
  assert.deepEqual(r.relays.map((x) => x.url), ["https://pvg.test:8445", "https://new.test"]);
  assert.deepEqual(addRelay(ways, WS, "https://pvg.test:8445", null).relays.length, 2, "already the workspace's: stays as it is");
  stop();
});

test("one of still.fail's relays another workspace of the station's added as its own stays still.fail's here, turned off and on (2026-11-16, Hypershell's 上海: `no such way`)", async () => {
  const PVG = "https://relay.pvg.test:8445";
  const OTHER = "01HYYYYYYYYYYYYYYYYYYYYYYY";
  const data = mkdtempSync(join(tmpdir(), "ways-"));
  writeState(data, { origin: "https://app.still.fail", station: A, workspace: WS, workspace_name: "Team", name: "s", relay_url: OURS[0]!, relay_urls: OURS, grant_keys: { keys: [] }, peers: [], revocations: [] });
  const cloud = new Cloud(data, false);
  // As the control plane tells it: still.fail's said apart, the other workspace (joined) having added one of them.
  const ours = [...OURS, PVG];
  applyState(cloud, JSON.stringify({
    type: "state", workspace: WS, workspace_name: "Team", name: "s", origin: "https://app.still.fail", relay_url: OURS[0], relay_urls: ours, stillfail_relays: ours,
    peers: [{ id: A, name: "a" }], revocations: [], ways: { relays: [], off: [] },
    workspaces: [{ workspace: OTHER, workspace_name: "Other", name: "s", peers: [{ id: A, name: "a" }], revocations: [], ways: { relays: [PVG], off: [] } }],
  }));
  assert.deepEqual(cloud.memberships().map((m) => m.workspace).sort(), [OTHER, WS].sort(), "the station is in both");
  const ways = new Ways(cloud, join(data, "mesh", "ways.json"));
  assert.deepEqual(stillFails(cloud), ours);
  assert.deepEqual(setWay(ways, WS, PVG, false).off, [PVG]);
  setWay(ways, WS, OURS[1]!, false);
  setWay(ways, WS, "tailnet", false);
  assert.deepEqual(setWay(ways, WS, "ours", true).off, [], "one switch takes every one of them back, and the kinds no switch shows");
  // Kept across a restart of the station.
  await ways.written();
  assert.deepEqual(new Cloud(data, false).state?.stillfail_relays, ours);
});

test("a workspace's rigs are brought level as its stations are: they keep its relays on as a station does", async () => {
  const a = station(A);
  const R = "c".repeat(64);
  const rig = station(R);
  (a.cloud as any).rigs = (ws: string) => (ws === WS ? [{ id: R, name: "rig", owner: "u", owner_email: "u@x", owner_name: "U" }] : []);
  const asked: string[] = [];
  const call = async (peer: string, ws: string | null, request: any) => {
    asked.push(`${peer.slice(0, 1)} ${request.method}`);
    return answerWays(peer === R ? rig.ways : station(peer).ways, request, ws ?? WS) as any;
  };
  const stop = followWays(a.ways, call, () => () => {});
  setWay(a.ways, WS, "ours", true);
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.ok(asked.includes("c ways.put"), `the rig asked: ${asked.join(", ")}`);
  assert.deepEqual(rig.ways.record(WS), a.ways.record(WS), "the rig has the station's");
  stop();
});

test("followWays syncs a local mutation that arrives while an earlier ways.put is in flight", async () => {
  const a = station(A);
  const b = station(B);
  const pending: { method: string; finish: () => void }[] = [];
  const call = (peer: string, ws: string | null, request: any) =>
    new Promise<any>((resolve) => {
      const target = peer === B ? b.ways : a.ways;
      const run = () => resolve(answerWays(target, request, ws ?? WS));
      if (request.method === "ways.put") pending.push({ method: request.method, finish: run });
      else run();
    });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const stop = followWays(a.ways, call, () => () => {});
  await settle();
  // First change: ways.put(r1) starts and pauses in flight.
  const r1 = addRelay(a.ways, WS, "https://own.example", "Ada");
  await settle();
  assert.equal(pending.length, 1, "first ways.put is in flight");
  // Second change arrives on A before the first ways.put response returns.
  const r2 = setWay(a.ways, WS, "ours", false);
  assert.ok(r2.at >= r1.at);
  assert.deepEqual(r2.off, ["ours"]);
  // Finish the first ways.put; followWays must immediately push r2 instead of marking r2 already level.
  pending.shift()!.finish();
  await settle();
  assert.equal(pending.length, 1, "second ways.put must be sent after in-flight mutation");
  pending.shift()!.finish();
  await settle();
  assert.deepEqual(b.ways.record(WS), r2);
  stop();
});


test("relay tool lists mesh identities and scopes revocation to the current workspace", async () => {
  const s = station(A);
  const node = "ab".repeat(32);
  const revoked: string[][] = [];
  const [tool] = relayTools({ ways: () => s.ways, workspaceOf: () => WS, by: () => "test",
    meshList: (workspace) => { assert.equal(workspace, WS); return [{ node, name: "edge" }]; },
    revoke: async (workspace, target) => { revoked.push([workspace,target]); return { node: target, revoked: true }; },
  });
  const listed = JSON.parse(await tool!.run("session", { action: "list" }) as string);
  assert.deepEqual(listed.mesh, [{ node, name: "edge" }]);
  await assert.rejects(tool!.run("session", { action: "revoke", node: "not-a-key" }) as Promise<unknown>, /public key/);
  assert.deepEqual(revoked, []);
  assert.deepEqual(JSON.parse(await tool!.run("session", { action: "revoke", node }) as string), { node, revoked: true });
  assert.deepEqual(revoked, [[WS,node]]);
});
