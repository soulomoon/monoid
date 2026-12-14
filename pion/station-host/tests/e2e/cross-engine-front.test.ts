// A station handed by the real launcher between its two engines and back while the launcher's mesh front
// (`stillfail-pion --builder mesh`, station/native/launcher/src/front.rs) keeps the station's iroh endpoint: Node →
// Pion → Node, each process linked to the front (STILLFAIL_MESH_FRONT, station/src/mesh/front.ts and
// host_mesh/src/front_link.pion). The endpoint is the front's across every hop: each process takes it up as it is
// bound (the same sockets, never bound again), says it is on the mesh, answers a member who reaches it there, and asks
// and answers the workspace's other station over it.
// (2026-12-04, a canary: the Pion host bound with options of its own, the front took them for another endpoint's and
// bound the station anew, every device's connection cut, and the station was off the mesh while the host ran.)
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Twins, addon, alive, closers, commandOf, controlPlane, fresh, mcp, readJson, script, skip, turn, until, type Made, type Station } from "./cross-engine-harness.ts";

const frontPid = (data: string) => {
  try {
    return Number(readFileSync(join(data, "run", "front.pid"), "utf8").trim());
  } catch {
    return 0;
  }
};

function unixFdCount(pid: number): number {
  const unix = new Set(readFileSync("/proc/net/unix", "utf8").trim().split("\n").slice(1)
    .map((line) => line.trim().split(/\s+/)[6]));
  const dir = `/proc/${pid}/fd`;
  let count = 0;
  for (const fd of readdirSync(dir)) {
    try {
      const match = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(dir, fd)));
      if (match && unix.has(match[1])) count++;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return count;
}

/// A chat of `s`'s whose turn lists the other station (`station_list`): a `describe` asked of it over the mesh, which
/// it answers with what it is (`version`, `tasks`, ...): without its answer, `unanswered`.
async function listed(twins: Twins, s: Station, other: Station, name: string): Promise<string> {
  const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
  assert.equal(said.status, 200, said.text);
  const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
  const only = { scripts: twins.scripts, stations: [s] } as unknown as Twins;
  const [answers] = await turn(only, [made], name, [
    ["list", mcp(1, "station_list", { station: other.id })],
    ["post", mcp(2, "chat_post", { to: "$TO", text: name, title: name, kind: "all_done", done: name })],
  ]);
  return JSON.stringify(answers!.list);
}

test("a handover by the launcher with its mesh front: Node → Pion → Node, the front's endpoint taken up as it is, the station on the mesh, answering its members and its peer", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  twins.front = true;
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    twins.scripts = fresh("scripts-front");
    writeFileSync(join(twins.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Front chat", kind: "all_done", done: "named the chat" })]]));
    // Each station binds where the system puts it, as a station does (a port of its own each time it binds: one bound
    // again is seen by its sockets), and the plane is told its address once it listens there.
    const s = await twins.station("node", { later: true });
    twins.stations.push(s);
    await twins.launch(s);
    const port = s.meshPorts()[0]!;
    twins.plane.peers.push({ id: s.id, name: "handed", ips: [`127.0.0.1:${port}`] });
    twins.plane.names.set(s.id, "handed");
    const peer = await twins.station("node", { later: true });
    twins.stations.push(peer);
    twins.plane.names.set(peer.id, "peer");
    await twins.launch(peer);
    twins.plane.peers.push({ id: peer.id, name: "peer", ips: [`127.0.0.1:${peer.meshPorts()[0]!}`] });
    for (const x of twins.stations) {
      await until(`${x.id.slice(0, 8)}: online at the plane`, () =>
        readJson(join(x.data, "run", "presence.json"))?.online === true && twins.plane.connected(x.id), x.tail, 30_000, x.exited);
    }
    // The first station can connect before the peer has an address. Save both peers before the first handover.
    twins.plane.pushPeers();
    const hasPeers = (x: Station, ...ids: string[]) => {
      const peers = readJson(join(x.data, "mesh", "cloud.json"))?.peers;
      return Array.isArray(peers) && ids.every((id) => peers.some((p) => p.id === id));
    };
    for (const x of twins.stations) {
      await until(`${x.id.slice(0, 8)}: both peers saved`, () => hasPeers(x, s.id, peer.id), x.tail, 30_000, x.exited);
    }
    const front = frontPid(s.data);
    assert.ok(front > 0 && alive(front), `the launcher runs a front: ${s.tail()}`);
    const first = await s.ask("GET", "/sessions");
    assert.equal(first.status, 200, first.text);

    const hops: { to: "node" | "pion"; name: string }[] = [
      { to: "pion", name: "Node → Pion" },
      { to: "node", name: "Pion → Node" },
    ];
    for (const [i, hop] of hops.entries()) {
      at = hop.name;
      const before = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const saidBefore = s.said.length;
      Twins.layOut(s.app, hop.to);
      s.child.kill("SIGUSR2");
      const next = await until(`${hop.name}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
      await until(`${hop.name}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
      const cmd = commandOf(next);
      assert.ok(hop.to === "node" ? cmd.includes("main.js") : cmd.includes("stillfail-station-pion") && !cmd.includes("main.js"), `${hop.name}: the process serving is the release's: ${cmd}`);
      // on the mesh, on the front's endpoint as it was: its sockets, its process
      const now = await until(`${hop.name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
      assert.equal(now, port, `${hop.name}: the front's endpoint taken up as it was bound, never bound again: ${s.tail()}`);
      assert.equal(frontPid(s.data), front, `${hop.name}: the same front`);
      assert.ok(alive(front), `${hop.name}: the front runs on`);
      const off = s.said.slice(saidBefore).split("\n").filter((l) => /mesh bind failed|front link lost|not listened on|not on the mesh yet|refused bind/.test(l));
      assert.deepEqual(off, [], `${hop.name}: bound at the front at once`);
      if (hop.to === "pion") {
        await until(`${hop.name}: member door serving`, () => s.said.slice(saidBefore).includes("mesh member door serving"), s.tail, 30_000, s.exited);
      }
      // a member reaches it on the mesh and is answered
      await twins.connect(s);
      const sessions = await s.ask("GET", "/sessions");
      assert.equal(sessions.status, 200, `${hop.name}: ${sessions.text}`);
      if (hop.to === "pion" && process.platform === "linux") {
        const before = unixFdCount(next);
        for (let batch = 0; batch < 10; batch++) {
          const responses = await Promise.all(Array.from({ length: 10 }, () => s.ask("GET", "/sessions")));
          for (const response of responses) assert.equal(response.status, 200, response.text);
        }
        await until("100 member streams leave no Unix descriptors behind", () => unixFdCount(next) <= before,
          () => `before: ${before}, after: ${unixFdCount(next)}\n${s.tail()}`, 3000, s.exited);
      }
      await until(`${hop.name}: online at the plane with its peer`, () =>
        twins.plane.connected(s.id) && hasPeers(s, peer.id), s.tail, 30_000, s.exited);
      // its peer asks it over the mesh, and it asks its peer
      at = `${hop.name}: peer`;
      const asked = await listed(twins, peer, s, `asked-${i}`);
      assert.match(asked, /\\"tasks\\":\s*true/, `${hop.name}: the peer's station_list of it, as it described itself: ${asked}`);
      assert.doesNotMatch(asked, /unanswered|not reached|timed out|unavailable|"isError":true/, `${hop.name}: answered over the mesh: ${asked}`);
      const asking = await listed(twins, s, peer, `asking-${i}`);
      assert.match(asking, /\\"tasks\\":\s*true/, `${hop.name}: its station_list of the peer, as it described itself: ${asking}`);
      assert.doesNotMatch(asking, /unanswered|not reached|timed out|unavailable|"isError":true/, `${hop.name}: answered over the mesh: ${asking}`);
      await until(`${hop.name}: health.json of the process serving`, () => readJson(join(s.data, "run", "health.json"))?.pid === next, () => JSON.stringify(readJson(join(s.data, "run", "health.json"))), 30_000);
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.id.slice(0, 8)} ---\n${x.said.slice(-4000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});
