// A station handed over by the real launcher between its two engines and back (native/launcher, `stillfail-station
// run`, SIGUSR2): Node → Pion → Pion → Node, on a release laid out as station-bundle.sh lays one (cross-engine-harness.ts).
// A station handed between them must keep what a person has going: the session answers its next turn under the next
// process, its job stays running in the group it had, the event stream resumes where it was, and a stop ends with
// nothing left. Nothing here compares the two engines' answers; this holds only that a handover between them keeps
// working. The cases of the retired `"engine": "moonbit"` hold what stands of it now.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer as netServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { chromeHandoverBefore, chromeHandoverAfter, closeFixtureChrome } from "../chrome_handover_fixture.mjs";
import { Station, Twins, addon, alive, binary, children, closers, commandOf, controlPlane, events, fakeClaude, fresh, httpGet, line, mcp, meshNative, readJson, script, settled, skip, stationBinary, turn, until, withTimeout, type Made } from "./cross-engine-harness.ts";

test("a mesh bind reported during a failed dial supplies the next dial's port", async () => {
  const s = new Station({ kind: "node", app: "", data: "", out: "", id: "station", bin: "" });
  const bound = (port: number) => `mesh listening sockets=["127.0.0.1:${port}"]\n`;
  let output = bound(42001);
  s.logs = () => output;
  const dialed: string[] = [];
  s.exited = () => dialed.length === 2 ? "both dials recorded" : "";
  const twins = new Twins();
  Object.assign(twins, { client: {
    id: () => "device",
    connect: async (address: { ips: string[] }) => {
      dialed.push(...address.ips);
      output += bound(42002);
      throw new Error("the fixture closed the connection");
    },
  } });
  await assert.rejects(twins.connect(s), /both dials recorded/);
  assert.deepEqual(dialed, ["127.0.0.1:42001", "127.0.0.1:42002"]);
});

test("a handover by the launcher: Node → Pion → Pion → Node, the session answers, its job runs on in its group, the event stream resumes", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["node"]);
    const s = twins.stations[0]!;
    const made: Made = await (async () => {
      const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(said.status, 200, said.text);
      return { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    })();
    // a turn that names the chat and starts a job that lasts past every hop
    await turn(twins, [made], "chain-start", [
      ["start", mcp(1, "job_start", { name: "lasting", command: "echo started; exec sleep 600" })],
      ["post", mcp(2, "chat_post", { to: "$TO", text: "started", title: "Chain", kind: "all_done", done: "started the lasting job" })],
    ], undefined, "node-home-send");
    const jobRow = () => {
      const db = s.db();
      try { return db.prepare("SELECT id, state, pgid FROM jobs").get() as { id: string; state: string; pgid: number | null }; } finally { db.close(); }
    };
    const job = await until("the job running with its group", () => {
      const j = jobRow();
      return j?.state === "running" && j.pgid !== null ? j : null;
    }, s.tail);
    let stream = await events(s);
    await until("the event stream's first id", () => stream.ids().length > 0, () => stream.text().slice(0, 400));

    const hops: { to: "node" | "pion"; name: string }[] = [
      { to: "pion", name: "Node → Pion" },
      { to: "pion", name: "Pion → Pion" },
      { to: "node", name: "Pion → Node" },
    ];
    for (const [i, hop] of hops.entries()) {
      const before = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const seenServing = s.memberDoorServing();
      const lastId = stream.ids().at(-1)!;
      Twins.layOut(s.app, hop.to);
      s.child.kill("SIGUSR2");
      at = `${hop.name}: handover`;
      const next = await until(`${hop.name}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
      await until(`${hop.name}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
      // (no front here: each process binds a mesh of its own, on a port of the system's)
      await until(`${hop.name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
      if (hop.to === "pion") await until(`${hop.name}: member door serving`, () => s.memberDoorServing() > seenServing, s.tail, 30_000, s.exited);
      const failed = s.said.split("\n").filter((l) => /memory is not carried over|carried over is not taken up/.test(l));
      assert.deepEqual(failed, [], `${hop.name}: every part's memory carried over and taken up: ${failed.join("\n")}`);
      const cmd = commandOf(next);
      assert.ok(hop.to === "node" ? cmd.includes("main.js") : cmd.includes("stillfail-station-pion") && !cmd.includes("main.js"), `${hop.name}: the process serving is the release's: ${cmd}`);
      await twins.connect(s);
      if (i === 0 || i === 2) {
        at = hop.name + " keyed message replay";
        const text = i === 0 ? "do: chain-start" : "do: chain-1";
        const key = i === 0 ? "node-home-send" : "pion-home-send";
        const replay = await s.ask("POST", `/threads/${made.thread}/messages`, { text }, { "idempotency-key": key });
        assert.equal(replay.status, 200, replay.text);
        using db = s.db();
        assert.equal(db.prepare("SELECT count(*) AS n FROM entries WHERE thread=? AND text=?").get(made.thread, text)?.n, 1, at);
      }
      // the event stream taken up where it was: what came after the last id it heard, no `missed`
      at = `${hop.name}: events`;
      stream = await events(s, lastId);
      await until(`${hop.name}: the stream's first id`, () => stream.ids().length > 0, () => stream.text().slice(0, 400), 10_000);
      assert.ok(!stream.names().includes("missed"), `${hop.name}: nothing missed: ${stream.text().slice(0, 600)}`);
      // the session's next turn, under the next process
      at = `${hop.name}: turn`;
      const [said] = await turn(twins, [made], `chain-${i}`, [
        ["list", mcp(1, "job_list", {})],
        ["post", mcp(2, "chat_post", { to: "$TO", text: `hop ${i}`, kind: "all_done", done: `hop ${i} answered` })],
      ], undefined, i === 1 ? "pion-home-send" : undefined);
      assert.match(JSON.stringify(said!.post), /all_done/, `${hop.name}: the session's next turn posted`);
      assert.match(JSON.stringify(said!.list), new RegExp(job.id), `${hop.name}: the job listed`);
      // the job still running, in the group it had, that group alive
      const j = jobRow();
      assert.equal(j.state, "running", `${hop.name}: ${JSON.stringify(j)}`);
      assert.equal(j.pgid, job.pgid, `${hop.name}: the job's group`);
      assert.ok(alive(job.pgid!), `${hop.name}: the job's group ${job.pgid} alive`);
      // (written each HELD_EVERY_MS from the serving process's loop: the one before's until the next one's first)
      await until(`${hop.name}: health.json of the process serving`, () => readJson(join(s.data, "run", "health.json"))?.pid === next, () => JSON.stringify(readJson(join(s.data, "run", "health.json"))), 30_000);
    }
    // every turn of the session kept, each ended with its state
    const db = s.db();
    try {
      const t = db.prepare("SELECT declared FROM turns WHERE session_key = ? AND ended_at IS NOT NULL ORDER BY started_at").all(made.key) as { declared: string | null }[];
      assert.ok(t.filter((x) => x.declared === "all_done").length >= 1 + hops.length, JSON.stringify(t));
    } finally {
      db.close();
    }
    // a stop: the launcher, its station and the job's runner end with it
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-1500)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

const chromeHandoverBinary = process.env.STILLFAIL_TEST_CHROME_HANDOVER;
test("a live Chrome keeps its process, tab and scoped cookie from Pion to Node and back", {
  skip: skip || (!chromeHandoverBinary && "no Chrome given in STILLFAIL_TEST_CHROME_HANDOVER"),
  timeout: 180_000,
}, async () => {
  const twins = new Twins();
  let before: Awaited<ReturnType<typeof chromeHandoverBefore>> | undefined;
  try {
    await twins.start([]);
    const station = await twins.station("pion", { later: true });
    twins.stations.push(station);
    const configPath = join(station.data, "config.json");
    const config = readJson(configPath);
    writeFileSync(configPath, JSON.stringify({ ...config, browser: { binary: chromeHandoverBinary } }));
    twins.env = { PATH: station.bin + ":" + (process.env.PATH ?? ""), STILLFAIL_LOCAL_ADMIN: "1" };
    await twins.launch(station);
    const origin = async (pid: number) => {
      // The harness interleaves the launcher's stdout and stderr. A timestamp
      // can begin immediately after the port if its newline is in a later chunk.
      const serving = new RegExp("Node " + pid + " serves mcp on port (\\d{1,5})(?=\\r?\\n|\\d{4}-\\d{2}-\\d{2}T)");
      const port = await until("the current agents door", () => station.logs().match(serving)?.[1], station.tail);
      return "http://127.0.0.1:" + port;
    };
    before = await chromeHandoverBefore(await origin(station.takenOver()[0]!), station.data, "cc");
    for (const kind of ["node", "pion"] as const) {
      const seen = station.takenOver().length;
      const previous = station.takenOver().at(-1)!;
      Twins.layOut(station.app, kind);
      station.child.kill("SIGUSR2");
      const pid = await until(kind + " takes over", () => station.takenOver()[seen], station.tail, 60_000, station.exited);
      await until("old engine has left", () => !alive(previous), station.tail, 30_000, station.exited);
      assert.match(commandOf(pid), kind === "node" ? /main\.js/ : /stillfail-station-pion/);
      await chromeHandoverAfter(await origin(pid), station.data, before);
    }
  } finally {
    try { await closeFixtureChrome(before); }
    finally { await twins.stop(); }
  }
});

test("a turn under way handed over by the launcher to the same engine, the other and back, each process taking it up on its runner, ended once, its message given once", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["node"]);
    const s = twins.stations[0]!;
    const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(said.status, 200, said.text);
    const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    // (named first, so no title's nudge follows the turns below)
    await turn(twins, [made], "named", [["post", mcp(1, "chat_post", { to: "$TO", text: "named", title: "Held turn", kind: "all_done", done: "named" })]]);
    // (Node → Node first: what the others are held to)
    const hops: { to: "node" | "pion"; name: string }[] = [
      { to: "node", name: "Node → Node" },
      { to: "pion", name: "Node → Pion" },
      { to: "pion", name: "Pion → Pion" },
      { to: "node", name: "Pion → Node" },
    ];
    for (const [i, hop] of hops.entries()) {
      // A turn whose agent holds until told to go on: the station is handed over while it runs.
      const name = `held-${i}`;
      const release = join(s.out, `release-${name}`);
      writeFileSync(join(twins.scripts, `${name}.sh`), `/bin/echo started > "$FAKE_OUT/started-${name}"\nwhile [ ! -f "${release}" ]; do /bin/sleep 0.1; done\n` + script([["post", mcp(1, "chat_post", { to: "$TO", text: `held ${i}`, kind: "all_done", done: `held ${i} done` })]]));
      at = `${hop.name}: the turn under way`;
      const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
      assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
      await until(`${hop.name}: the agent holding its turn`, () => existsSync(join(s.out, `started-${name}`)), s.tail);
      const open = s.db();
      const held = (() => {
        try { return open.prepare("SELECT id FROM turns WHERE session_key = ? AND ended_at IS NULL").all(made.key) as { id: string }[]; } finally { open.close(); }
      })();
      assert.equal(held.length, 1, `${hop.name}: one turn under way: ${JSON.stringify(held)}`);
      const before = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const seenServing = s.memberDoorServing();
      Twins.layOut(s.app, hop.to);
      s.child.kill("SIGUSR2");
      at = `${hop.name}: handover`;
      await until(`${hop.name}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
      await until(`${hop.name}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
      await until(`${hop.name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
      if (hop.to === "pion") await until(`${hop.name}: member door serving`, () => s.memberDoorServing() > seenServing, s.tail, 30_000, s.exited);
      await twins.connect(s);
      const mid = s.db();
      try {
        const row = mid.prepare("SELECT ended_at FROM turns WHERE id = ?").get(held[0]!.id) as { ended_at: number | null };
        assert.equal(row.ended_at, null, `${hop.name}: the turn still under way under the next process`);
      } finally {
        mid.close();
      }
      // the agent goes on: its turn ends under the next process, with its state
      at = `${hop.name}: the turn's end`;
      writeFileSync(release, "");
      await until(`${hop.name}: the turn ended with its state`, () => settled(s, made.key), s.tail, 60_000, s.exited);
      const db = s.db();
      try {
        const t = db.prepare("SELECT outcome, declared, ended_at FROM turns WHERE id = ?").get(held[0]!.id) as { outcome: string | null; declared: string | null; ended_at: number | null };
        assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, `${hop.name}: ${JSON.stringify(t)}`);
        const after = db.prepare("SELECT id, kind FROM turns WHERE session_key = ? AND started_at > (SELECT started_at FROM turns WHERE id = ?)").all(made.key, held[0]!.id);
        assert.deepEqual(after, [], `${hop.name}: no turn after it (no message given again, no nudge)`);
      } finally {
        db.close();
      }
      // its message given to the agent once, whichever process followed it
      const prompts = readdirSync(s.out).filter((f) => f.endsWith("-prompt.json") && readFileSync(join(s.out, f), "utf8").includes(`do: ${name}`));
      assert.equal(prompts.length, 1, `${hop.name}: the message given once: ${prompts.join(", ")}`);
      const ran = readdirSync(s.out).filter((f) => f.endsWith("-done")).flatMap((f) => readFileSync(join(s.out, f), "utf8").split("\n")).filter((x) => x === name);
      assert.equal(ran.length, 1, `${hop.name}: the agent ran it once`);
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a wait handed over by the launcher from this host to Node: Node asks the agent again when the wait is over, once", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["node"]);
    const s = twins.stations[0]!;
    const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(said.status, 200, said.text);
    const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    await turn(twins, [made], "named", [["post", mcp(1, "chat_post", { to: "$TO", text: "named", title: "Waiting chat", kind: "all_done", done: "named" })]]);
    const hop = async (to: "node" | "pion", name: string) => {
      const before = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const seenServing = s.memberDoorServing();
      Twins.layOut(s.app, to);
      s.child.kill("SIGUSR2");
      at = `${name}: handover`;
      await until(`${name}: the next process took over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
      await until(`${name}: the process before gone`, () => !alive(before), s.tail, 30_000, s.exited);
      await until(`${name}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
      if (to === "pion") await until(`${name}: member door serving`, () => s.memberDoorServing() > seenServing, s.tail, 30_000, s.exited);
      await twins.connect(s);
    };
    await hop("pion", "Node → Pion");
    // under this host, a turn that ends waiting 8 s; the station handed to Node within them
    at = "the waiting turn";
    await turn(twins, [made], "wait", [["post", mcp(1, "chat_post", { to: "$TO", text: "waiting", kind: "waiting", for: "the build", seconds: 8 })]]);
    const count = () => {
      const db = s.db();
      try { return (db.prepare("SELECT count(*) AS n FROM turns WHERE session_key = ?").get(made.key) as { n: number }).n; } finally { db.close(); }
    };
    const turns = count();
    await hop("node", "Pion → Node");
    at = "the wait over";
    await until("Node asks the agent again once the wait is over", () => count() > turns, s.tail, 30_000, s.exited);
    await until("that turn ended with its state", () => settled(s, made.key), s.tail, 30_000, s.exited);
    const db = s.db();
    try {
      const after = db.prepare("SELECT kind FROM turns WHERE session_key = ? ORDER BY started_at").all(made.key).slice(turns) as { kind: string }[];
      assert.equal(after.length, 1, `asked again once: ${JSON.stringify(after)}`);
    } finally {
      db.close();
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

test("a turn under way when Node crashed, no handover left: this host takes it up on its runner, and ends the turn nothing runs", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["node"]);
    const s = twins.stations[0]!;
    const open = async () => {
      const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(said.status, 200, said.text);
      return { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id } as Made;
    };
    const made = await open();
    const other = await open();
    await turn(twins, [made], "named", [["post", mcp(1, "chat_post", { to: "$TO", text: "named", title: "Crashed turn", kind: "all_done", done: "named" })]]);
    const release = join(s.out, "release-crash");
    writeFileSync(join(twins.scripts, "crash.sh"), `/bin/echo started > "$FAKE_OUT/started-crash"\nwhile [ ! -f "${release}" ]; do /bin/sleep 0.1; done\n` + script([["post", mcp(1, "chat_post", { to: "$TO", text: "after the crash", kind: "all_done", done: "went on" })]]));
    at = "the turn under way";
    const sent = await s.ask("POST", `/threads/${made.thread}/messages`, { text: "do: crash" });
    assert.ok(sent.status >= 200 && sent.status < 300, sent.text);
    await until("the agent holding its turn", () => existsSync(join(s.out, "started-crash")), s.tail);
    const db0 = s.db();
    const held = (() => {
      try { return (db0.prepare("SELECT id FROM turns WHERE session_key = ? AND ended_at IS NULL").get(made.key) as { id: string }).id; } finally { db0.close(); }
    })();
    // (another session's turn the store says is under way, whose process nothing takes up: as a DeepSeek Harness turn
    // whose runner a Pion station cannot follow)
    const w = s.db(false);
    try {
      w.prepare("INSERT INTO turns (id, session_key, kind, started_at, thread) VALUES ('t-orphan', ?, 'message', ?, ?)").run(other.key, Date.now(), other.thread);
      w.prepare("UPDATE sessions SET running = 1 WHERE key = ?").run(other.key);
    } finally {
      w.close();
    }
    const before = s.takenOver().at(-1)!;
    assert.ok(Number.isSafeInteger(before) && before > 0, `expected positive pid, got ${String(before)}`);
    assert.ok(commandOf(before).includes("main.js"), commandOf(before));
    const seenMesh = s.meshPorts().length;
    Twins.layOut(s.app, "pion");
    at = "the crash";
    process.kill(before, "SIGKILL");
    assert.ok(!existsSync(join(s.data, "run", "handover.json")), "no handover left");
    await until("the next process serving", () => { const h = readJson(join(s.data, "run", "health.json")); return h && h.pid !== before && commandOf(h.pid).includes("stillfail-station-pion") ? h.pid : null; }, s.tail, 60_000, s.exited);
    await until("mesh listening", () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
    await until("the turn nothing runs ended", () => {
      const db = s.db();
      try {
        const t = db.prepare("SELECT ended_at, outcome FROM turns WHERE id = 't-orphan'").get() as { ended_at: number | null; outcome: string | null };
        const r = db.prepare("SELECT running FROM sessions WHERE key = ?").get(other.key) as { running: number };
        return t.ended_at !== null && t.outcome === "aborted" && r.running === 0;
      } finally {
        db.close();
      }
    }, s.tail, 30_000, s.exited);
    at = "the turn taken up";
    writeFileSync(release, "");
    await until("the crashed turn ended with its state under this host", () => settled(s, made.key), s.tail, 60_000, s.exited);
    const db = s.db();
    try {
      const t = db.prepare("SELECT outcome, declared FROM turns WHERE id = ?").get(held) as { outcome: string | null; declared: string | null };
      assert.deepEqual({ outcome: t.outcome, declared: t.declared }, { outcome: "completed", declared: "all_done" }, JSON.stringify(t));
    } finally {
      db.close();
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

// A keyed message's answer this host keeps in the store with it (host_mesh member_once_store.pion): this host killed
// with nothing handed over, no kept-sends.json, Node taking over answers its retry from the store; handed back to this
// host by the launcher (Node's kept-sends.json) and on to Node again, each answers it as it was, the message once.
test("a keyed message when this host crashed, no handover left: Node answers its retry from the store, and on through the launcher's handovers both ways, written once", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    await twins.start(["pion"]);
    const s = twins.stations[0]!;
    const said = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(said.status, 200, said.text);
    const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    at = "the keyed message (unread by client before crash)";
    const scriptName = "kept-crash";
    writeFileSync(join(twins.scripts, `${scriptName}.sh`), script([["post", mcp(1, "chat_post", { to: "$TO", text: "kept", title: "Kept chat", kind: "all_done", done: "kept" })]]));
    const doneCount = () => {
      try {
        return readdirSync(s.out).filter((n) => n.endsWith("-done")).sort().flatMap((f) => readFileSync(join(s.out, f), "utf8").split("\n").filter((x) => x === scriptName)).length;
      } catch {
        return 0;
      }
    };
    // Write the keyed request on a raw bi-stream and finish the send side, keeping the stream open without ever reading
    // the reply so the crash happens before the client has received any answer.
    const unreadStream = await s.conn.openBi();
    await line(unreadStream, {
      method: "POST",
      path: `/admin/api/threads/${made.thread}/messages`,
      headers: { "content-type": "application/json", "idempotency-key": "pion-crash-send" },
    });
    await unreadStream.write(Buffer.from(JSON.stringify({ text: `do: ${scriptName}` })));
    await unreadStream.finish();
    const committed = await until("entry and kept_sends committed before crash", () => {
      const db = s.db();
      try {
        const entry = db.prepare("SELECT n FROM entries WHERE thread = ? AND text = ?").get(made.thread, `do: ${scriptName}`) as { n: number } | undefined;
        const kept = db.prepare("SELECT body FROM kept_sends WHERE key = 'pion-crash-send'").get() as { body: string } | undefined;
        return entry && kept ? { n: entry.n, body: kept.body } : null;
      } finally {
        db.close();
      }
    }, s.tail, 30_000, s.exited);
    assert.equal((JSON.parse(committed.body) as { n?: number }).n, committed.n, "kept_sends body matches committed entry n");
    await until("turn script ran and settled", () => doneCount() > 0 && settled(s, made.key), s.tail, 30_000, s.exited);
    const expectedBody = committed.body;
    const once = (what: string) => {
      const db = s.db();
      try {
        assert.equal((db.prepare("SELECT count(*) AS n FROM entries WHERE thread = ? AND text = ?").get(made.thread, `do: ${scriptName}`) as { n: number }).n, 1, `${what}: written once`);
      } finally {
        db.close();
      }
    };
    once("this host");
    assert.ok(!existsSync(join(s.data, "run", "kept-sends.json")), "no legacy receipt file before the crash");
    const before = readJson(join(s.data, "run", "health.json"))?.pid as number;
    assert.ok(Number.isSafeInteger(before) && before > 0, `expected positive pid, got ${String(before)}`);
    assert.ok(commandOf(before).includes("stillfail-station-pion"), commandOf(before));
    const seenMesh = s.meshPorts().length;
    const seenTaken = s.takenOver().length;
    Twins.layOut(s.app, "node");
    at = "the crash";
    process.kill(before, "SIGKILL");
    // (the launcher says the Node it started again has taken over too: counted before the hops below count theirs, or
    // a late line of it would be read as the first hop's)
    const recovered = await until("Node took over after the crash", () => { const pid = s.takenOver()[seenTaken]; return pid && pid !== before ? pid : null; }, s.tail, 60_000, s.exited);
    assert.ok(commandOf(recovered).includes("main.js"), commandOf(recovered));
    await until("Node serving", () => readJson(join(s.data, "run", "health.json"))?.pid === recovered, () => JSON.stringify(readJson(join(s.data, "run", "health.json"))), 60_000, s.exited);
    assert.ok(!existsSync(join(s.data, "run", "handover.json")) && !existsSync(join(s.data, "run", "kept-sends.json")), "nothing handed over");
    await until("Node's mesh listening", () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
    await twins.connect(s);
    at = "Node's retry";
    const again = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${scriptName}` }, { "idempotency-key": "pion-crash-send" });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.text, expectedBody, "Node: the first answer, from the store");
    once("Node");
    const hops: { to: "node" | "pion"; name: string }[] = [{ to: "pion", name: "Node → Pion" }, { to: "node", name: "Pion → Node" }];
    let prev = recovered;
    for (const hop of hops) {
      const seen = s.takenOver().length;
      const mesh = s.meshPorts().length;
      const serving = s.memberDoorServing();
      Twins.layOut(s.app, hop.to);
      s.child.kill("SIGUSR2");
      at = `${hop.name}: handover`;
      const next = await until(`${hop.name}: the next process took over`, () => { const pid = s.takenOver()[seen]; return pid && pid !== prev ? pid : null; }, s.tail, 60_000, s.exited);
      await until(`${hop.name}: the process before gone`, () => !alive(prev), s.tail, 30_000, s.exited);
      assert.ok(hop.to === "node" ? commandOf(next).includes("main.js") : commandOf(next).includes("stillfail-station-pion"), `${hop.name}: ${commandOf(next)}`);
      prev = next;
      await until(`${hop.name}: mesh listening`, () => s.meshPorts()[mesh], s.tail, 30_000, s.exited);
      if (hop.to === "pion") await until(`${hop.name}: member door serving`, () => s.memberDoorServing() > serving, s.tail, 30_000, s.exited);
      await twins.connect(s);
      at = `${hop.name}: retry`;
      const r = await s.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${scriptName}` }, { "idempotency-key": "pion-crash-send" });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.text, expectedBody, `${hop.name}: the first answer`);
      once(hop.name);
    }
    at = "stop";
    s.child.kill("SIGTERM");
    assert.equal(await s.ended, 0, s.tail());
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

// (once the retired MoonBit station's: an old launcher ran the release's `stillfail-reader`, which took Node's place in its
// process. Nothing takes another's place now: the release's Pion station run so serves as itself, its process the one the
// launcher started, and hands over to the next as the launcher's protocol has it)
test("simulated un-renewed old launcher hot-upgrade: config.json engine=pion + the release's stillfail-station-pion run directly keeping its PID, fds 3/4/5, events, job PGID, and clean stop/SIGTERM", { skip, timeout: 180_000 }, async () => {
  const twins = new Twins();
  let at = "setup";
  let oldChild: ChildProcess | null = null;
  let newChild: ChildProcess | null = null;
  const openServers: Server[] = [];
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    twins.scripts = fresh("scripts-shim");
    writeFileSync(join(twins.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Shim chat", kind: "all_done", done: "named the chat" })]]));

    // Release layout with `station/stillfail-station-pion` + `station/main.js` + `station/stillfail-runner`
    const app = fresh("app-shim");
    Twins.layOut(app, "node");
    Twins.layOut(app, "pion");
    const bin = fresh("bin-shim");
    fakeClaude(bin);
    const out = fresh("out-shim");
    const data = fresh("data-shim");
    const madeId = spawnSync(stationBinary!, ["id", "--data", data], { env: { PATH: "/usr/bin:/bin", HOME: data }, encoding: "utf8" });
    const id = madeId.stdout.trim();
    assert.match(id, /^[0-9a-f]{64}$/, madeId.stderr);
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
      origin: twins.plane.origin, station: id, workspace: "w1", workspace_name: "团队", name: "mac", relay_url: "", relay_urls: [], grant_keys: { keys: [twins.grant.jwk] }, peers: [], revocations: [],
    }));
    mkdirSync(join(data, "homes", "cc"), { recursive: true });
    writeFileSync(join(data, "homes", "cc", ".credentials.json"), "{}");
    // Online station whose config.json sets `"engine": "pion"`
    writeFileSync(join(data, "config.json"), JSON.stringify({
      engine: "pion",
      language: "en",
      profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }],
      maxNudges: 1,
    }));

    const bindLoopback = () => new Promise<Server>((resolve) => {
      const srv = netServer();
      srv.listen(0, "127.0.0.1", () => {
        openServers.push(srv);
        resolve(srv);
      });
    });
    const fdOf = (srv: Server) => (srv as any)._handle.fd as number;

    const env: Record<string, string> = {
      PATH: bin, HOME: data, TMPDIR: tmpdir(), FAKE_OUT: out, FAKE_SCRIPTS: twins.scripts,
      STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_AGENT_NICE: "0", STILLFAIL_HELD_EVERY_MS: "300",
      STILLFAIL_NODE: process.execPath, STILLFAIL_MESH_NATIVE: meshNative,
      STILLFAIL_MB_READER: binary!,
      STILLFAIL_RUNNER: join(app, "station", "stillfail-runner"),
    };

    const spawnOldLauncherStyle = async () => {
      const [mcpSrv, adminSrv] = [await bindLoopback(), await bindLoopback()];
      const mcpPort = (mcpSrv.address() as AddressInfo).port;
      const adminPort = (adminSrv.address() as AddressInfo).port;
      const child = spawn(
        join(app, "station", "stillfail-station-pion"),
        ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"],
        { stdio: ["ignore", "pipe", "pipe", fdOf(mcpSrv), fdOf(adminSrv), "pipe"], env },
      );
      // Close the parent's handles immediately once inherited by the child so parent libuv never steals accept().
      mcpSrv.close();
      adminSrv.close();
      children.push(child);
      const said: any[] = [];
      let logs = "";
      child.stdout!.on("data", (d) => (logs += d));
      child.stderr!.on("data", (d) => (logs += d));
      const ctrl = (child.stdio as readonly unknown[])[5] as import("node:net").Socket;
      createInterface({ input: ctrl }).on("line", (l) => {
        try { said.push(JSON.parse(l)); } catch {}
      });
      const ended = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
      return {
        child,
        mcpPort,
        adminPort,
        said,
        logs: () => logs,
        tell: (m: unknown) => ctrl.write(`${JSON.stringify(m)}\n`),
        ended,
      };
    };

    at = "first execv start";
    const first = await spawnOldLauncherStyle();
    oldChild = first.child;
    const firstPid = first.child.pid!;

    // Verify fd 5 control handshake (`ready`, `serving: admin`, `serving: mcp`, `heartbeat`)
    await until("first ready over fd 5", () => first.said.find((m) => m.ready === true), first.logs, 30_000);
    await until("first admin serving over fd 4", () => first.said.find((m) => m.serving === "admin"), first.logs, 30_000);
    await until("first mcp serving over fd 3", () => first.said.find((m) => m.serving === "mcp"), first.logs, 30_000);
    await until("first heartbeat over fd 5", () => first.said.find((m) => m.heartbeat === true), first.logs, 15_000);

    // Verify the process serving is the one started: same PID, command line the release's Pion station
    const firstCmd = commandOf(firstPid);
    assert.ok(firstCmd.includes("stillfail-station-pion") && !firstCmd.includes("main.js"), `expected the Pion station serving: ${firstCmd}`);
    assert.equal(readJson(join(data, "run", "hub.json"))?.pid, firstPid, "hub.json records the exact same PID");
    await until("health.json records same PID", () => readJson(join(data, "run", "health.json"))?.pid === firstPid, first.logs, 15_000);

    // Verify HTTP on inherited fd 4 (admin) & fd 3 (mcp)
    assert.equal((await httpGet(first.adminPort, "/healthz")).status, 200);
    assert.equal((await httpGet(first.mcpPort, "/health")).status, 200);

    // Connect on mesh, start a session + lasting job + event stream
    at = "session and job";
    const s = new Station({ kind: "pion", app, data, out, id, bin });
    s.child = first.child;
    s.ended = first.ended;
    s.logs = first.logs;
    twins.stations = [s];
    await until("first mesh listening", () => s.meshPorts()[0], s.tail, 30_000, s.exited);
    await until("first member door serving", () => s.memberDoorServing() > 0, s.tail, 30_000, s.exited);
    await twins.connect(s);

    const created = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const made: Made = { key: created.json.key, thread: created.json.thread?.id ?? created.json.thread?.thread?.id };
    await turn(twins, [made], "shim-start", [
      ["start", mcp(1, "job_start", { name: "shim-lasting", command: "echo started; exec sleep 600" })],
      ["post", mcp(2, "chat_post", { to: "$TO", text: "started via shim", title: "Shim", kind: "all_done", done: "started lasting job" })],
    ]);
    const jobRow = () => {
      const db = s.db();
      try { return db.prepare("SELECT id, state, pgid FROM jobs").get() as { id: string; state: string; pgid: number | null }; } finally { db.close(); }
    };
    const job = await until("job running with pgid", () => {
      const j = jobRow();
      return j?.state === "running" && j.pgid !== null ? j : null;
    }, first.logs);
    const streamBefore = await events(s);
    await until("event stream first id", () => streamBefore.ids().length > 0, () => streamBefore.text().slice(0, 400));
    const lastId = streamBefore.ids().at(-1)!;

    // Simulate handover to a second process also started by the old launcher, the release's `stillfail-station-pion`
    at = "handover";
    const second = await spawnOldLauncherStyle();
    newChild = second.child;
    const secondPid = second.child.pid!;
    assert.notEqual(secondPid, firstPid);
    await until("second ready", () => second.said.find((m) => m.ready === true), second.logs, 30_000);
    first.tell({ op: "handover" });
    const carry = await until("first carry", () => first.said.find((m) => m.carry !== undefined), first.logs, 30_000);
    assert.equal(await first.ended, 0, first.logs());
    second.tell({ op: "carried", carried: carry.carry });
    await until("second mcp serving", () => second.said.find((m) => m.serving === "mcp"), second.logs, 30_000);

    const secondCmd = commandOf(secondPid);
    assert.ok(secondCmd.includes("stillfail-station-pion") && !secondCmd.includes("main.js"), `second process the Pion station: ${secondCmd}`);
    assert.equal(readJson(join(data, "run", "hub.json"))?.pid, secondPid);

    // Reconnect on mesh to second process, verify event stream resumes without `missed` and job PGID survives
    s.child = second.child;
    s.ended = second.ended;
    s.logs = second.logs;
    await until("second mesh listening", () => s.meshPorts()[0], s.tail, 30_000, s.exited);
    await until("second member door serving", () => s.memberDoorServing() > 0, s.tail, 30_000, s.exited);
    await twins.connect(s);
    const streamAfter = await events(s, lastId);
    await until("resumed event stream first id", () => streamAfter.ids().length > 0, () => streamAfter.text().slice(0, 400), 10_000);
    assert.ok(!streamAfter.names().includes("missed"), `event stream missed events: ${streamAfter.text().slice(0, 600)}`);
    const jAfter = jobRow();
    assert.equal(jAfter.state, "running");
    assert.equal(jAfter.pgid, job.pgid);
    assert.ok(alive(job.pgid!), `job pgid ${job.pgid} survived handover`);

    // Managed stop via fd 5 control channel (as launcher forwards SIGTERM) exits cleanly with code 0
    at = "stop";
    second.tell({ op: "stop" });
    assert.equal(await withTimeout(second.ended, 30_000, "second stop exit"), 0, second.logs());

    // Standalone `stillfail-station-pion run` (no --launcher-fds) serves and exits 0 on SIGTERM
    at = "standalone SIGTERM";
    const ownData = fresh("data-shim-own");
    const own = spawn(join(app, "station", "stillfail-station-pion"), ["run", "--app", app, "--data", ownData], {
      stdio: ["ignore", "ignore", "pipe"],
      env,
    });
    children.push(own);
    let ownErr = "";
    own.stderr!.on("data", (d) => (ownErr += d));
    const ownEnded = new Promise<number | null>((resolve) => own.on("exit", (code) => resolve(code)));
    await until("standalone mcp.json ready", () => existsSync(join(ownData, "run", "mcp.json")), () => ownErr, 30_000);
    assert.ok(commandOf(own.pid!).includes("stillfail-station-pion"), `standalone the Pion station: ${commandOf(own.pid!)}`);
    own.kill("SIGTERM");
    assert.equal(await withTimeout(ownEnded, 30_000, "standalone SIGTERM exit"), 0, ownErr);
  } catch (e) {
    throw new Error(`[at ${at}] ${(e as Error).message}`, { cause: e });
  } finally {
    for (const c of [oldChild, newChild]) {
      if (c && c.exitCode === null && c.signalCode === null) c.kill("SIGKILL");
    }
    for (const srv of openServers) {
      try { srv.close(); } catch {}
    }
    await twins.stop();
  }
});

test("real new launcher with config.json engine=moonbit and full release layout selects Node directly, logs retirement, and survives two SIGUSR2 handovers on the same ports", { skip, timeout: 180_000 }, async () => {
  const twins = new Twins();
  let at = "setup";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    twins.scripts = fresh("scripts-new-launcher");
    writeFileSync(join(twins.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "NewLauncher", kind: "all_done", done: "named the chat" })]]));

    // Full release layout: slimmed stillfail-reader + station/main.js + stillfail-runner
    const app = fresh("app-new-launcher");
    Twins.layOut(app, "node");
    const bin = fresh("bin-new-launcher");
    fakeClaude(bin);
    const out = fresh("out-new-launcher");
    const data = fresh("data-new-launcher");
    const madeId = spawnSync(stationBinary!, ["id", "--data", data], { env: { PATH: "/usr/bin:/bin", HOME: data }, encoding: "utf8" });
    const id = madeId.stdout.trim();
    assert.match(id, /^[0-9a-f]{64}$/, madeId.stderr);
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
      origin: twins.plane.origin, station: id, workspace: "w1", workspace_name: "团队", name: "mac", relay_url: "", relay_urls: [], grant_keys: { keys: [twins.grant.jwk] }, peers: [], revocations: [],
    }));
    mkdirSync(join(data, "homes", "cc"), { recursive: true });
    writeFileSync(join(data, "homes", "cc", ".credentials.json"), "{}");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      engine: "moonbit",
      language: "en",
      profiles: [{ id: "cc", runtime: "claude", home: "homes/cc" }],
      maxNudges: 1,
    }));

    at = "launch";
    const s = new Station({ kind: "node", app, data, out, id, bin });
    twins.stations = [s];
    await twins.launch(s);

    // Verify the new launcher logged retirement and launched Node main.js directly
    assert.match(s.said, /the station engine "moonbit" is retired; starting Node instead/);
    const firstPid = s.takenOver()[0]!;
    assert.ok(commandOf(firstPid).includes("main.js"), `new launcher should start Node directly: ${commandOf(firstPid)}`);
    const ports0 = readJson(join(data, "run", "ports.json")) as { admin: number };
    const mcp0 = readJson(join(data, "run", "mcp.json")) as { port: number };
    assert.ok(ports0?.admin > 0 && mcp0?.port > 0);
    assert.equal((await httpGet(ports0.admin, "/healthz")).status, 200);
    assert.equal((await httpGet(mcp0.port, "/health")).status, 200);

    // Start a session + lasting job + event stream
    at = "session";
    const created = await s.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const made: Made = { key: created.json.key, thread: created.json.thread?.id ?? created.json.thread?.thread?.id };
    await turn(twins, [made], "nl-start", [
      ["start", mcp(1, "job_start", { name: "nl-lasting", command: "echo started; exec sleep 600" })],
      ["post", mcp(2, "chat_post", { to: "$TO", text: "started", title: "NL", kind: "all_done", done: "started lasting job" })],
    ]);
    const jobRow = () => {
      const db = s.db();
      try { return db.prepare("SELECT id, state, pgid FROM jobs").get() as { id: string; state: string; pgid: number | null }; } finally { db.close(); }
    };
    const job = await until("job running with pgid", () => {
      const j = jobRow();
      return j?.state === "running" && j.pgid !== null ? j : null;
    }, s.tail);
    let stream = await events(s);
    await until("event stream first id", () => stream.ids().length > 0, () => stream.text().slice(0, 400));

    // Perform two consecutive SIGUSR2 handovers on the same launcher-owned listening ports
    for (let hop = 1; hop <= 2; hop++) {
      at = `SIGUSR2 handover #${hop}`;
      const beforePid = s.takenOver().at(-1)!;
      const seen = s.takenOver().length;
      const seenMesh = s.meshPorts().length;
      const lastId = stream.ids().at(-1)!;
      s.child.kill("SIGUSR2");
      const nextPid = await until(`hop #${hop}: taken over`, () => s.takenOver()[seen], s.tail, 60_000, s.exited);
      assert.notEqual(nextPid, beforePid);
      await until(`hop #${hop}: previous gone`, () => !alive(beforePid), s.tail, 30_000, s.exited);
      assert.ok(commandOf(nextPid).includes("main.js"), `hop #${hop}: must stay on Node: ${commandOf(nextPid)}`);
      // Same launcher-held listening ports throughout
      assert.deepEqual(readJson(join(data, "run", "ports.json")), ports0);
      assert.deepEqual(readJson(join(data, "run", "mcp.json")), mcp0);
      assert.equal((await httpGet(ports0.admin, "/healthz")).status, 200);
      assert.equal((await httpGet(mcp0.port, "/health")).status, 200);

      await until(`hop #${hop}: mesh listening`, () => s.meshPorts()[seenMesh], s.tail, 30_000, s.exited);
      await twins.connect(s);
      stream = await events(s, lastId);
      await until(`hop #${hop}: resumed stream id`, () => stream.ids().length > 0, () => stream.text().slice(0, 400), 10_000);
      assert.ok(!stream.names().includes("missed"), `hop #${hop}: missed events: ${stream.text().slice(0, 600)}`);
      const j = jobRow();
      assert.equal(j.state, "running");
      assert.equal(j.pgid, job.pgid);
      assert.ok(alive(job.pgid!), `hop #${hop}: job pgid ${job.pgid} alive`);
    }

    at = "SIGTERM stop";
    s.child.kill("SIGTERM");
    assert.equal(await withTimeout(s.ended, 30_000, "launcher SIGTERM exit"), 0, s.tail());
  } catch (e) {
    throw new Error(`[at ${at}] ${(e as Error).message}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

