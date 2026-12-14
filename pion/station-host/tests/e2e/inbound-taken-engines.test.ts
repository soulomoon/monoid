// A thread's first station pinned and marked by this host while that station holds its answer, then the station handed
// to Node by the launcher (cross-engine-harness.ts): Node reads the pin alone (`connect_threads`), so the message Feishu
// gives again goes to the same station, which keeps it once by its ts; handed back, this host keeps the mark it left
// (its pin and station unchanged) and lets it go as that station takes the thread's next message
// (connect_route_intents.pion). The other station is one the test plays on loopback iroh, Feishu a stand-in
// (inbound-taken-harness.ts).
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { feishu, of, played } from "./inbound-taken-harness.ts";
import { Twins, alive, closers, readJson, skip, until } from "./cross-engine-harness.ts";

test("a first station marked by this host keeps the thread across Pion → Node → Pion: the message given again goes to it alone, and its next message lets the mark go", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  try {
    const b = await played(closers, "b", 0);
    const fs = await feishu(closers);
    await twins.start([]);
    twins.env = { STILLFAIL_FEISHU_API: fs.origin };
    const s = await twins.station("pion", { later: true });
    const config = JSON.parse(readFileSync(join(s.data, "config.json"), "utf8"));
    config.connects = [{ id: "fei-bot", kind: "feishu", name: "Fei Bot", workspace: "w1", enabled: true, autoStation: true, feishu: { appId: "cli_abc", appSecret: "good" }, bind: { runtime: "claude", profile: "cc" } }];
    writeFileSync(join(s.data, "config.json"), JSON.stringify(config));
    writeFileSync(join(s.data, "feishu-threads.json"), JSON.stringify({ "fei-bot": { chats: { oc_g: "om_root" } } }));
    twins.plane.peers.push({ id: s.id, name: "mac", ips: [] }, { id: b.id, name: "b", ips: [b.addr] });
    b.peers.push({ id: s.id, name: "mac", ips: [] });
    await twins.launch(s);
    // (each process's mesh port told the plane and b: what b and the next process dial)
    const wire = async () => {
      const port = s.meshPorts().at(-1)!;
      for (const p of [...(twins.plane.peers as any[]), ...b.peers]) if (p.id === s.id) p.ips = [`127.0.0.1:${port}`];
      twins.plane.pushPeers();
      await until("the station's peers", () => (readJson(join(s.data, "mesh", "cloud.json"))?.peers ?? []).some((p: any) => p.id === b.id), s.tail, 30_000, s.exited);
    };
    await wire();
    await until("the connect's socket", () => fs.sockets.length >= 1, s.tail, 30_000, s.exited);
    const read = (sql: string) => {
      const db = s.db();
      try { return db.prepare(sql).get() as { station: string } | undefined; } finally { db.close(); }
    };
    const pinned = () => read("SELECT station FROM connect_threads WHERE connect='fei-bot' AND channel='oc_g' AND thread_ts='om_root'")?.station ?? "";
    const marked = () => read("SELECT station FROM connect_route_intents WHERE connect='fei-bot' AND channel='oc_g' AND thread_ts='om_root'")?.station ?? "";
    const hop = async (to: "node" | "pion") => {
      const before = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const sockets = fs.sockets.length;
      Twins.layOut(s.app, to);
      s.child.kill("SIGUSR2");
      await until(`${to}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
      await until(`${to}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
      await until(`${to}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
      await wire();
      await until(`${to}: the connect's socket again`, () => fs.sockets.length > sockets, s.tail, 30_000, s.exited);
    };

    // 1. This host: the first mention pinned and marked as b's, b holding its answer.
    b.hold = true;
    fs.send(1n, "om_x1");
    await until("the first mention handed to b", () => b.gates.length === 1, s.tail, 30_000, s.exited);
    assert.equal(pinned(), b.id);
    assert.equal(marked(), b.id);
    // 2. Handed to Node while b holds it: b's late answer reaches nobody; Feishu gives it again, Node hands it to b by
    // the pin alone and answers once b took it. The mark, Node's to leave, stays.
    await hop("node");
    while (b.gates.length > 0) b.gates.shift()!();
    fs.send(2n, "om_x1");
    await until("given again under Node: handed to b", () => b.gates.length === 1, s.tail, 30_000, s.exited);
    assert.equal(fs.answered.has("2"), false, "answered before b took it");
    b.gates.shift()!();
    await until("given again under Node: answered once b took it", () => fs.answered.has("2"), s.tail, 30_000, s.exited);
    assert.equal(of(b.arrived, "om_x1"), 2, "handed to b by each engine, kept once there by its ts");
    assert.equal(pinned(), b.id);
    assert.equal(marked(), b.id, "Node reads no mark and leaves it");
    // 3. Handed back: the mark kept (its pin and station as they were), and let go as b takes the next message.
    await hop("pion");
    assert.equal(pinned(), b.id);
    assert.equal(marked(), b.id, "kept: neither taken nor refused yet");
    b.hold = false;
    fs.send(3n, "om_x3");
    await until("the next message answered", () => fs.answered.has("3"), s.tail, 30_000, s.exited);
    assert.equal(of(b.handed, "om_x3"), 1);
    await until("taken: the mark let go", () => marked() === "" || null, s.tail, 30_000, s.exited);
    assert.equal(pinned(), b.id);
  } finally {
    await twins.stop();
  }
});
