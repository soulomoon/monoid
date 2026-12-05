// A Node station's repository, settings and a chat's job moved to a Pion one (this host) and back over real iroh, both under the real
// launcher (cross-engine-harness.ts; station/test/chat-handover-moves.test.ts "a linked worktree with commits no remote
// has…" and "settings and secrets each moved, then back…"): what the Pion station is asked of them (`move.repo.have`,
// `.make`, `.made`, `.bundle`, `.drop`; `move.setting.values`, `.put`, `.back`; `move.job.start`, `.stop`) answered as Node answers, the clone
// made there with the commits no remote has, the setting there taking only what it lacked, and back as they were.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Station, Twins, addon, closers, commandOf, controlPlane, fresh, mcp, readJson, skip, turn, until } from "./cross-engine-harness.ts";

async function freeUdpPort(): Promise<number> {
  for (let port = 20000 + Math.floor(Math.random() * 10000); ; port = 20000 + ((port - 20000 + 1) % 12000)) {
    const socket = createSocket("udp4");
    const bound = await new Promise<boolean>((r) => {
      socket.once("error", () => r(false));
      socket.bind(port, "127.0.0.1", () => r(true));
    });
    await new Promise<void>((r) => socket.close(() => r()));
    if (bound) return port;
  }
}

const git = (dir: string, ...args: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_TERMINAL_PROMPT: "0" }, stdio: ["ignore", "pipe", "pipe"] }).trim();

const configOf = (s: Station) => JSON.parse(readFileSync(join(s.data, "config.json"), "utf8"));
const setConfig = (s: Station, more: Record<string, unknown>) => writeFileSync(join(s.data, "config.json"), JSON.stringify({ ...configOf(s), ...more }));

test("a Node station's repository, setting and a chat's job moved to a Pion one and back: the clone made there with what no remote has, the setting there taking only what it lacked, the job started in its chat's directory there and stopped by name, both as they were after", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    twins.scripts = fresh("scripts-items");
    const [nodePort, pionPort] = [await freeUdpPort(), await freeUdpPort()];
    twins.stations = [await twins.station("node", { port: nodePort, later: true }), await twins.station("pion", { port: pionPort, later: true })];
    const [node, pion] = twins.stations as [Station, Station];
    setConfig(node, { agentEnv: { FOO: "from node", BAR: "only node has it" } });
    setConfig(pion, { agentEnv: { FOO: "pion's" } });
    // (each station's git, as a station's machine has it: its stations run on the fake's bin alone)
    const gitAt = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"].find((g) => existsSync(g))!;
    for (const s of twins.stations) if (!existsSync(join(s.bin, "git"))) symlinkSync(gitAt, join(s.bin, "git"));
    for (const s of twins.stations) await twins.launch(s);
    for (const s of twins.stations) await until(`${s.kind}: online at the plane`, () => readJson(join(s.data, "run", "presence.json"))?.online === true, s.tail, 30_000);
    assert.ok(commandOf(pion.takenOver().at(-1)!).includes("stillfail-station-pion"), `pion: ${commandOf(pion.takenOver().at(-1)!)}`);
    const both = () => `${node.tail()}\n--- pion ---\n${pion.tail()}`;
    const page = async () => (await node.ask("GET", `/move?to=${pion.id}`)).json;
    const itemOf = (p: any, module: string, id: string) => p?.modules?.find((m: any) => m.id === module)?.items?.find((x: any) => x.id === id);
    let last: any = null;
    const settled = (module: string, id: string, state: string) => until(`${module} ${id} ${state}`, async () => {
      const p = (last = await page());
      return p?.moving === null && itemOf(p, module, id)?.state === state ? p : null;
    }, () => `${JSON.stringify({ moving: last?.moving, last: last?.last, item: itemOf(last, module, id) })}\n${(node.said + "\n--- pion ---\n" + pion.said).split("\n").filter((l) => !l.includes("chats are live") && /move|repo|clone|git/i.test(l)).slice(-40).join("\n")}`, 60_000);

    // ── a setting: what Pion lacked of it taken, its own kept; back, Pion as it was ──
    await settled("settings", "setting:agentEnv", "here");
    const put = await node.ask("POST", "/move", { to: pion.id, module: "settings", item: "setting:agentEnv" });
    assert.equal(put.status, 202, put.text);
    await settled("settings", "setting:agentEnv", "there");
    assert.deepEqual(configOf(pion).agentEnv, { FOO: "pion's", BAR: "only node has it" }, "what Pion lacked taken, its own kept");
    const putBack = await node.ask("POST", "/move/back", { from: pion.id, module: "settings", item: "setting:agentEnv" });
    assert.equal(putBack.status, 202, putBack.text);
    await settled("settings", "setting:agentEnv", "here");
    assert.deepEqual(configOf(pion).agentEnv, { FOO: "pion's" }, "back: Pion as it was");

    // ── a repository a chat's worktree hangs on, with commits no remote has ──
    const said = await node.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(said.status, 200, said.text);
    const db = node.db();
    const ws = (db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(said.json.key) as { workspace: string }).workspace;
    db.close();
    const bare = join(fresh("remote"), "remote.git");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
    mkdirSync(join(node.data, "repos"), { recursive: true });
    const clone = join(node.data, "repos", "proj");
    execFileSync("git", ["clone", "-q", bare, clone], { stdio: "ignore" });
    writeFileSync(join(clone, "a.txt"), "pushed\n");
    git(clone, "add", "-A");
    git(clone, "commit", "-q", "-m", "pushed");
    git(clone, "push", "-q", "origin", "HEAD:main");
    mkdirSync(ws, { recursive: true });
    git(clone, "worktree", "add", "-q", "-b", "feature", join(ws, "proj"));
    writeFileSync(join(ws, "proj", "a.txt"), "pushed\nnot pushed\n");
    git(join(ws, "proj"), "commit", "-q", "-am", "not pushed anywhere");
    const head = git(join(ws, "proj"), "rev-parse", "HEAD");
    const repo = `repo:${bare}`;
    await settled("repos", repo, "here");
    const moved = await node.ask("POST", "/move", { to: pion.id, module: "repos", item: repo });
    assert.equal(moved.status, 202, moved.text);
    await settled("repos", repo, "there");
    const made = readdirSync(join(pion.data, "repos")).filter((n) => !n.startsWith("."));
    assert.equal(made.length, 1, made.join(", "));
    const there = join(pion.data, "repos", made[0]!);
    assert.equal(git(there, "rev-parse", "refs/heads/feature"), head, "the commit no remote had is there");
    for (const [k, v] of [["gc.auto", "0"], ["gc.autodetach", "false"], ["maintenance.auto", "false"], ["repack.writebitmaps", "false"]]) assert.equal(git(there, "config", "--local", "--get", k!), v);
    const back = await node.ask("POST", "/move/back", { from: pion.id, module: "repos", item: repo });
    assert.equal(back.status, 202, back.text);
    await settled("repos", repo, "here");
    assert.deepEqual(readdirSync(join(pion.data, "repos")).filter((n) => !n.startsWith(".")), [], "the clone made by the move removed");
    assert.ok(existsSync(join(ws, "proj", ".git")), "the worktree here as it was");

    // ── station_retire on Node asking of the Pion station (retire.ask, retire.room back): what it would move, where it
    // stands, retiring switched off ──
    const chat = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
    const only = { scripts: twins.scripts, stations: [node] } as unknown as Twins;
    const [asked] = await turn(only, [chat], "retire-ask", [
      ["preview", mcp(1, "station_retire", { action: "preview", station: "pion", to: "node" })],
      ["status", mcp(2, "station_retire", { action: "status", station: "pion" })],
      ["start", mcp(3, "station_retire", { action: "start", station: "pion", to: "node" })],
      ["post", mcp(4, "chat_post", { to: "$TO", text: "asked of its retirement", kind: "all_done", done: "asked station_retire for the pion station's preview, status and start; the test reads each answer" })],
    ]);
    const textOf = (a: any) => JSON.stringify(a);
    assert.match(textOf(asked!.preview), /would move 0 chats/, textOf(asked!.preview));
    assert.doesNotMatch(textOf(asked!.preview), /isError\":true|no such retire request/, textOf(asked!.preview));
    assert.doesNotMatch(textOf(asked!.status), /isError\":true/, textOf(asked!.status));
    assert.match(textOf(asked!.start), /retiring a station is switched off for now/, textOf(asked!.start));

    // ── a job a chat had running (move/jobs.ts; station.ts `move.job.start`, `.stop`): moved after its chat, started
    // there in its chat's directory as it is there; back, stopped there by its name alone; one of that name and command
    // up there already left as it is ──
    const jc = await node.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(jc.status, 200, jc.text);
    const jm = { key: jc.json.key, thread: jc.json.thread?.id ?? jc.json.thread?.thread?.id };
    const roomOf = (s: Station) => {
      const d = s.db();
      try {
        return (d.prepare("SELECT workspace FROM sessions WHERE key = ?").get(jm.key) as { workspace: string } | undefined)?.workspace;
      } finally {
        d.close();
      }
    };
    const jobsOf = (s: Station, name?: string) => {
      const d = s.db();
      try {
        return d.prepare("SELECT id, name, command, cwd, state FROM jobs WHERE session_key = ? AND state = 'running' ORDER BY started_at").all(jm.key).filter((j: any) => name === undefined || j.name === name) as { id: string; name: string; command: string; cwd: string }[];
      } finally {
        d.close();
      }
    };
    // (a folder of its room with a file in it: a hand-over carries files, an empty folder none)
    mkdirSync(join(roomOf(node)!, "sub"), { recursive: true });
    writeFileSync(join(roomOf(node)!, "sub", "serve.txt"), "served\n");
    const svc = "sleep 117";
    await turn({ scripts: twins.scripts, stations: [node] } as unknown as Twins, [jm], "job-node", [["start", mcp(1, "job_start", { name: "svc", command: svc, cwd: "sub" })], ["post", mcp(2, "chat_post", { to: "$TO", text: "started", kind: "all_done", done: "started the svc job in sub; the test moves it" })]]);
    await until("node: the job up", () => jobsOf(node, "svc").length === 1, node.tail);
    await settled("chats", jm.key, "here");
    assert.equal((await node.ask("POST", "/move", { to: pion.id, module: "chats", item: jm.key, withNeeds: true })).status, 202);
    await settled("chats", jm.key, "there");
    // (its jobs right after it: stopped here, started there)
    const job = `${jm.key}#svc`;
    await settled("jobs", job, "there");
    assert.equal(jobsOf(node, "svc").length, 0, "stopped here as its chat went");
    const roomThere = roomOf(pion)!;
    assert.ok(roomThere.startsWith(pion.data), roomThere);
    const up = await until("pion: the job up there", () => (jobsOf(pion, "svc").length === 1 ? jobsOf(pion, "svc") : null), pion.tail);
    assert.equal(up[0]!.command, svc);
    assert.equal(up[0]!.cwd, join(roomThere, "sub"), "in its chat's directory as it is there");
    // (back: every job of that name stopped there, another of the chat's left running)
    const onPion = { scripts: twins.scripts, stations: [pion] } as unknown as Twins;
    const threadThere = (() => {
      const d = pion.db();
      try {
        return (d.prepare("SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1").get(jm.key) as { thread: number }).thread;
      } finally {
        d.close();
      }
    })();
    await turn(onPion, [{ key: jm.key, thread: threadThere }], "job-pion-other", [["start", mcp(1, "job_start", { name: "other", command: "sleep 118" })], ["post", mcp(2, "chat_post", { to: "$TO", text: "another", kind: "all_done", done: "started another job beside svc; the test checks it stays" })]]);
    await until("pion: the other job up", () => jobsOf(pion, "other").length === 1, pion.tail);
    assert.equal((await node.ask("POST", "/move/back", { from: pion.id, module: "jobs", item: job })).status, 202);
    // (kept here stopped: its chat is still there, and a job never runs here before its chat's room is here)
    await settled("jobs", job, "stopped");
    assert.equal(jobsOf(pion, "svc").length, 0, "stopped there by its name");
    assert.equal(jobsOf(pion, "other").length, 1, "another of its chat's jobs left running");
    assert.equal(jobsOf(node, "svc").length, 0, "not run here before its chat");
    // (one of that name and command up there already: moved again, it is left as it is, not started twice)
    await turn(onPion, [{ key: jm.key, thread: threadThere }], "job-pion-same", [["start", mcp(1, "job_start", { name: "svc", command: svc })], ["post", mcp(2, "chat_post", { to: "$TO", text: "same", kind: "all_done", done: "started svc there by hand; the test moves the same job onto it" })]]);
    const mine = await until("pion: svc up by hand", () => (jobsOf(pion, "svc").length === 1 ? jobsOf(pion, "svc")[0] : null), pion.tail);
    assert.equal((await node.ask("POST", "/move", { to: pion.id, module: "jobs", item: job })).status, 202);
    await settled("jobs", job, "there");
    assert.deepEqual(jobsOf(pion, "svc").map((j) => j.id), [mine.id], "the one up there left as it is, none started beside it");
    assert.equal(jobsOf(node, "svc").length, 0, "a job runs on one station at a time");
  } finally {
    await twins.stop();
  }
});
