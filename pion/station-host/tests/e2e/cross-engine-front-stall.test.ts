// A Pion host whose sessions actor stands still is on the mesh all the same, says where its actor stalled, and once it
// goes on hands back to Node and is gone at once.
// (2026-12-04, a canary: the host's sessions actor stopped a minute after it took over; the shell's answers to the
// plane went through it, so the bind at the launcher's front was never answered and the station was off the mesh,
// silent; the hand-back to Node waited on it 30 s and the launcher killed it.)
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Twins, addon, alive, closers, commandOf, controlPlane, readJson, skip, until } from "./cross-engine-harness.ts";

const frontPid = (data: string) => {
  try {
    return Number(readFileSync(join(data, "run", "front.pid"), "utf8").trim());
  } catch {
    return 0;
  }
};

// How long the Pion host's sessions actor stands still as it takes over: past the watch's 10 s.
const STALL_MS = 14_000;

test("a Pion host's sessions actor that stalls keeps neither the mesh nor the hand-back to Node waiting", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  twins.front = true;
  twins.env = { STILLFAIL_TEST_SESSIONS_STALL_MS: String(STALL_MS) };
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    const s = await twins.station("node", { later: true });
    twins.stations.push(s);
    await twins.launch(s);
    await until("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, s.tail, 30_000);
    const port = s.meshPorts()[0]!;
    const front = frontPid(s.data);
    assert.ok(front > 0 && alive(front), `the launcher runs a front: ${s.tail()}`);

    at = "Node → Pion";
    const node = s.takenOver().at(-1)!;
    const seenMesh = s.meshPorts().length;
    const from = s.said.length;
    Twins.layOut(s.app, "pion");
    s.child.kill("SIGUSR2");
    const pion = await until(`${at}: the Pion host took over`, () => s.takenOver()[1], s.tail, 60_000, s.exited);
    const tookOver = Date.now();
    await until(`${at}: Node gone`, () => !alive(node), s.tail, 30_000, s.exited);
    assert.ok(commandOf(pion).includes("stillfail-station-pion"), `${at}: ${commandOf(pion)}`);
    // on the mesh at the front's endpoint while its sessions actor stands still, and said so before it goes on
    const now = await until(`${at}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
    assert.equal(now, port, `${at}: the front's endpoint taken up as bound: ${s.tail()}`);
    // (its sessions actor stands still STALL_MS from its first round, before it is said to have taken over: listening
    // in half that is listening while the actor stood still, not after)
    const listenedIn = Date.now() - tookOver;
    assert.ok(listenedIn < STALL_MS / 2, `${at}: on the mesh ${listenedIn} ms after it took over, its sessions actor standing still: ${s.tail()}`);
    const went = await until(`${at}: the sessions actor went on`, () => (s.said.slice(from).includes("sessions actor: went on after a stall") ? s.said.slice(from) : ""), s.tail, 60_000, s.exited);
    const listening = went.indexOf("mesh listening");
    const stalled = went.indexOf("sessions actor: no round for");
    const wentOn = went.indexOf("sessions actor: went on after a stall");
    assert.ok(stalled >= 0 && stalled < wentOn, `${at}: the watch said the stall while it lasted: ${s.tail()}`);
    assert.match(went.slice(stalled, went.indexOf("\n", stalled)), /no round for 1\d s, on its round/, `${at}: where it stood still`);
    assert.ok(listening >= 0 && listening < wentOn, `${at}: on the mesh before the sessions actor went on: ${s.tail()}`);
    const off = went.split("\n").filter((l) => /mesh bind failed|front link lost|refused bind/.test(l));
    assert.deepEqual(off, [], `${at}: bound at the front at once`);
    await until(`${at}: member door serving`, () => s.said.slice(from).includes("mesh member door serving"), s.tail, 30_000, s.exited);
    await twins.connect(s);
    const ans = await s.ask("GET", "/sessions");
    assert.equal(ans.status, 200, `${at}: answering: ${ans.text}`);

    at = "Pion → Node";
    const back = s.said.length;
    Twins.layOut(s.app, "node");
    s.child.kill("SIGUSR2");
    const handed = await until(`${at}: handed over`, () => /handing over from Node \d+ to Node \d+/.test(s.said.slice(back)) && Date.now(), s.tail, 60_000, s.exited);
    await until(`${at}: the Pion host gone`, () => !alive(pion), s.tail, 30_000, s.exited);
    const gone = Date.now() - handed;
    await until(`${at}: Node took over`, () => s.takenOver()[2], s.tail, 60_000, s.exited);
    assert.ok(gone < 3_000, `${at}: the Pion host gone ${gone} ms after it handed over: ${s.tail()}`);
    const said = s.said.slice(back);
    assert.match(said, new RegExp(`Node ${pion} handed over and exited with 0`), `${at}: the Pion host exited 0: ${s.tail()}`);
    assert.doesNotMatch(said, /did not exit within/, `${at}: never killed`);
    await until(`${at}: mesh listening`, () => s.meshPorts()[seenMesh + 1], s.tail, 30_000, s.exited);

    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    throw new Error(`[at ${at}] ${(e as Error).message}\n${twins.stations.map((x) => x.said.slice(-4000)).join("\n---\n")}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

// Handed back to Node while its sessions actor still stands still: the host does not wait on it for the launcher's 30 s
// and a SIGKILL, but ends once the actor has not begun stopping in 8 s, and Node takes the station up.
test("a Pion host handed back to Node while its sessions actor stands still is gone within seconds", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  twins.front = true;
  // (longer than the launcher's 30 s for a hand-over: only the host's own watch ends it in time)
  twins.env = { STILLFAIL_TEST_SESSIONS_STALL_MS: "100000" };
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    const s = await twins.station("node", { later: true });
    twins.stations.push(s);
    await twins.launch(s);
    await until("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, s.tail, 30_000);
    const port = s.meshPorts()[0]!;

    at = "Node → Pion";
    const node = s.takenOver().at(-1)!;
    const seenMesh = s.meshPorts().length;
    const from = s.said.length;
    Twins.layOut(s.app, "pion");
    s.child.kill("SIGUSR2");
    const pion = await until(`${at}: the Pion host took over`, () => s.takenOver()[1], s.tail, 60_000, s.exited);
    await until(`${at}: Node gone`, () => !alive(node), s.tail, 30_000, s.exited);
    assert.ok(commandOf(pion).includes("stillfail-station-pion"), `${at}: ${commandOf(pion)}`);
    assert.equal(await until(`${at}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited), port, `${at}: the front's endpoint`);
    await until(`${at}: the stall said`, () => s.said.slice(from).includes("sessions actor: no round for"), s.tail, 30_000, s.exited);

    at = "Pion → Node, stalled";
    const back = s.said.length;
    Twins.layOut(s.app, "node");
    s.child.kill("SIGUSR2");
    const handed = await until(`${at}: handed over`, () => /handing over from Node \d+ to Node \d+/.test(s.said.slice(back)) && Date.now(), s.tail, 60_000, s.exited);
    await until(`${at}: the Pion host gone`, () => !alive(pion), s.tail, 30_000, s.exited);
    const gone = Date.now() - handed;
    await until(`${at}: Node took over`, () => s.takenOver()[2], s.tail, 60_000, s.exited);
    // (8 s for the actor to begin stopping, after the plane's close of 3 s at most)
    assert.ok(gone < 15_000, `${at}: the Pion host gone ${gone} ms after it handed over: ${s.tail()}`);
    const said = s.said.slice(back);
    assert.match(said, /sessions actor: not begun stopping \d+ s after it was told to, on its round[^;]*; the process ends without it/, `${at}: why it ended: ${s.tail()}`);
    assert.doesNotMatch(said, /did not exit within/, `${at}: never killed`);
    await until(`${at}: mesh listening`, () => s.meshPorts()[seenMesh + 1], s.tail, 30_000, s.exited);
    await twins.connect(s);
    const nodeAns = await s.ask("GET", "/sessions");
    assert.equal(nodeAns.status, 200, `${at}: Node answering: ${nodeAns.text}`);

    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    throw new Error(`[at ${at}] ${(e as Error).message}\n${twins.stations.map((x) => x.said.slice(-4000)).join("\n---\n")}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

// Stalled during startup recovery (before `take_up_left`): `run_shell_side` and `ActorWatch` are already running
// before `ready`, so the front bind still finishes in seconds and the watch reports the startup stall.
test("a Pion host that stalls during startup recovery still listens on the mesh at once", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  twins.front = true;
  twins.env = { STILLFAIL_TEST_SESSIONS_STARTUP_STALL_MS: String(STALL_MS) };
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    const s = await twins.station("node", { later: true });
    twins.stations.push(s);
    await twins.launch(s);
    await until("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, s.tail, 30_000);
    const port = s.meshPorts()[0]!;

    at = "Node → Pion (startup stall)";
    const node = s.takenOver().at(-1)!;
    const seenMesh = s.meshPorts().length;
    const from = s.said.length;
    Twins.layOut(s.app, "pion");
    s.child.kill("SIGUSR2");
    const pion = await until(`${at}: the Pion host took over`, () => s.takenOver()[1], s.tail, 60_000, s.exited);
    const tookOver = Date.now();
    await until(`${at}: Node gone`, () => !alive(node), s.tail, 30_000, s.exited);
    assert.ok(commandOf(pion).includes("stillfail-station-pion"), `${at}: ${commandOf(pion)}`);
    const now = await until(`${at}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
    assert.equal(now, port, `${at}: the front's endpoint taken up as bound: ${s.tail()}`);
    const listenedIn = Date.now() - tookOver;
    assert.ok(listenedIn < STALL_MS / 2, `${at}: on the mesh ${listenedIn} ms after it took over, during startup recovery stall: ${s.tail()}`);
    const went = await until(`${at}: the sessions actor went on`, () => (s.said.slice(from).includes("sessions actor: went on after a stall") ? s.said.slice(from) : ""), s.tail, 60_000, s.exited);
    const listening = went.indexOf("mesh listening");
    const stalled = went.indexOf("sessions actor: no round for");
    const wentOn = went.indexOf("sessions actor: went on after a stall");
    assert.ok(stalled >= 0 && stalled < wentOn, `${at}: the watch said the startup stall while it lasted: ${s.tail()}`);
    assert.match(went.slice(stalled, went.indexOf("\n", stalled)), /no round for 1\d s, on starting/, `${at}: reported startup step`);
    assert.ok(listening >= 0 && listening < wentOn, `${at}: on the mesh before startup recovery finished: ${s.tail()}`);
    await until(`${at}: member door serving`, () => s.said.slice(from).includes("mesh member door serving"), s.tail, 30_000, s.exited);
    await twins.connect(s);
    const ans = await s.ask("GET", "/sessions");
    assert.equal(ans.status, 200, `${at}: answering: ${ans.text}`);

    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    throw new Error(`[at ${at}] ${(e as Error).message}\n${twins.stations.map((x) => x.said.slice(-4000)).join("\n---\n")}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

// Shutdown blocked in inner-scope worker join: `ActorWatch` lives in the outer scope and shares one 20 s total
// deadline from `stop`, so the host exits 1 cleanly before the launcher's 30 s SIGKILL and Node takes over.
test("a Pion host whose shutdown worker join hangs still exits before the launcher's 30 s SIGKILL", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  twins.front = true;
  twins.env = { STILLFAIL_TEST_SESSIONS_JOIN_STALL_MS: "100000" };
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    const s = await twins.station("node", { later: true });
    twins.stations.push(s);
    await twins.launch(s);
    await until("online at the plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, s.tail, 30_000);
    const port = s.meshPorts()[0]!;

    at = "Node → Pion";
    const node = s.takenOver().at(-1)!;
    const seenMesh = s.meshPorts().length;
    const from = s.said.length;
    Twins.layOut(s.app, "pion");
    s.child.kill("SIGUSR2");
    const pion = await until(`${at}: the Pion host took over`, () => s.takenOver()[1], s.tail, 60_000, s.exited);
    await until(`${at}: Node gone`, () => !alive(node), s.tail, 30_000, s.exited);
    assert.ok(commandOf(pion).includes("stillfail-station-pion"), `${at}: ${commandOf(pion)}`);
    assert.equal(await until(`${at}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited), port, `${at}: the front's endpoint`);
    await until(`${at}: member door serving`, () => s.said.slice(from).includes("mesh member door serving"), s.tail, 30_000, s.exited);
    await twins.connect(s);
    const pionAns = await s.ask("GET", "/sessions");
    assert.equal(pionAns.status, 200, `${at}: Pion answering: ${pionAns.text}`);

    at = "Pion → Node, join stalled";
    const back = s.said.length;
    Twins.layOut(s.app, "node");
    s.child.kill("SIGUSR2");
    const handed = await until(`${at}: handed over`, () => /handing over from Node \d+ to Node \d+/.test(s.said.slice(back)) && Date.now(), s.tail, 60_000, s.exited);
    await until(`${at}: the Pion host gone`, () => !alive(pion), s.tail, 35_000, s.exited);
    const gone = Date.now() - handed;
    await until(`${at}: Node took over`, () => s.takenOver()[2], s.tail, 60_000, s.exited);
    assert.ok(gone < 26_000, `${at}: the Pion host gone ${gone} ms after handover (must beat launcher 30 s SIGKILL): ${s.tail()}`);
    const said = s.said.slice(back);
    assert.match(said, /sessions actor: still stopping after \d+ s, on stopping[^;]*; the process ends without it/, `${at}: why it ended: ${s.tail()}`);
    assert.doesNotMatch(said, /did not exit within/, `${at}: never SIGKILLed by launcher`);
    await until(`${at}: mesh listening`, () => s.meshPorts()[seenMesh + 1], s.tail, 30_000, s.exited);
    await twins.connect(s);
    const nodeAns = await s.ask("GET", "/sessions");
    assert.equal(nodeAns.status, 200, `${at}: Node answering: ${nodeAns.text}`);

    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    throw new Error(`[at ${at}] ${(e as Error).message}\n${twins.stations.map((x) => x.said.slice(-4000)).join("\n---\n")}`, { cause: e });
  } finally {
    await twins.stop();
  }
});
