// P5-3 of the station as the MoonBit program composes it (station/mb src/station_main/live_p5_3*.mbt), held through
// the program itself: `stillfail-reader run` under a launcher of the test's, every program run with a PATH that names
// no directory with a Node in it. Its agents' tools through `/mcp` (job_start, job_list, job_log, job_stop and a web
// service's start, preview and stop leaving no process behind; station_list, search), `stillfail-job notify` on the
// agents' door (`/jobs/notify`), and what the station keeps of them (the store's jobs and notices, its config's
// profiles, the agents' memory kept for its workspaces) read back with the TypeScript's own readers.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { type AddressInfo, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { after, test } from "node:test";
import { childProcesses } from "../../../../station/test/child-processes.ts";
import { mbStationBinary } from "../../../../station/test/mb-harness.ts";
const mbHarnessBinary = (): string | null => null;
import { Store, newMessage } from "../../../../station/src/store/store.ts";

const binary = mbStationBinary();
const skip = binary === null ? "the MoonBit program (stillfail-reader) is not built here" : process.platform === "win32" ? "the launcher's descriptors are Unix's" : false;

const dirs: string[] = [];
const fresh = (what: string) => {
  const dir = mkdtempSync(join(tmpdir(), `sf-${what}-`));
  dirs.push(dir);
  return dir;
};
const children: ChildProcess[] = [];
after(async () => {
  const left = children.filter((c) => c.exitCode === null && c.signalCode === null);
  for (const c of left) c.kill("SIGKILL");
  await Promise.all(left.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise<void>((r) => c.once("exit", () => r())) : undefined)));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/// The commands a job of the test runs (and its wrapper: mv), each linked into a directory of its own: what is on the
/// station's PATH, so no Node is.
const TOOLS = ["sh", "ps", "mv", "cat", "curl", "sleep", "echo", "printf", "env", "python3", "git", "ls", "find", "sort", "rm", "mkdir", "cp", "dirname", "basename", "sed", "tr", "head", "wc", "uname", "ssh"];
/// Where a command is on this machine: the first of the test's own PATH's directories, then the system's, that has it
/// (no `which`, which a system need not have where the test expects it).
function binOf(name: string): string {
  const dirs = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin", "/usr/local/bin", "/opt/homebrew/bin"];
  for (const d of dirs) {
    const at = join(d, name);
    if (existsSync(at)) return at;
  }
  return "";
}
function toolsPath(): string {
  const dir = fresh("path");
  for (const t of TOOLS) {
    const found = binOf(t);
    if (found !== "" && !found.includes("node")) symlinkSync(found, join(dir, t));
  }
  assert.equal(existsSync(join(dir, "node")), false);
  return dir;
}

/// An environment with no Node: a PATH of its own with only TOOLS, HOME and TMPDIR as given.
// (each job's stillfail-job: the station's stillfail-cli, `scripts/native.ts run cli` tells it this process alone)
const noNode = (more: Record<string, string> = {}) => ({
  PATH: toolsPath(),
  HOME: process.env.HOME ?? tmpdir(),
  TMPDIR: tmpdir(),
  ...(process.env.STILLFAIL_CLI ? { STILLFAIL_CLI: process.env.STILLFAIL_CLI } : {}),
  ...more,
});

type Launched = { child: ChildProcess; said: any[]; next: (what: string, ok: (m: any) => boolean) => Promise<any>; tell: (m: unknown) => void; ended: Promise<number | null>; err: () => string; meshPort: () => number | null };

/// The program's `run` with the launcher's descriptors (ops/launcher.ts), its control channel the fourth's pipe.
async function launch(data: string, app: string, env: Record<string, string> = {}): Promise<Launched> {
  const listener = () => new Promise<Server>((resolve) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => resolve(s));
  });
  const [mcp, loop] = [await listener(), await listener()];
  const fd = (s: Server) => (s as any)._handle.fd as number;
  const child = spawn(binary!, ["run", "--app", app, "--data", data, "--launcher-fds", "3,4,5", "--launcher-carries", "--launcher-heartbeat"], {
    stdio: ["ignore", "pipe", "pipe", fd(mcp), fd(loop), "pipe"],
    env: noNode({ STILLFAIL_HELD_EVERY_MS: "300", ...env }),
  });
  children.push(child);
  mcp.close();
  loop.close();
  const said: any[] = [];
  const waiters: (() => void)[] = [];
  createInterface({ input: (child.stdio as readonly unknown[])[5] as import("node:net").Socket }).on("line", (line) => {
    said.push(JSON.parse(line));
    for (const w of waiters.splice(0)) w();
  });
  let err = "";
  child.stderr!.on("data", (d) => (err += d));
  const meshPort = (): number | null => {
    let port: number | null = null;
    for (const m of err.matchAll(/mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/g)) port = Number(m[1]);
    return port;
  };
  const next = (what: string, ok: (m: any) => boolean) =>
    new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`never said: ${what}; said ${JSON.stringify(said)}; stderr ${err}`)), 15_000);
      const look = () => {
        const found = said.find(ok);
        if (found !== undefined) {
          clearTimeout(timer);
          resolve(found);
        } else waiters.push(look);
      };
      look();
    });
  const ended = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  const channel = (child.stdio as readonly unknown[])[5] as import("node:net").Socket;
  return { child, said, next, tell: (m) => channel.write(`${JSON.stringify(m)}\n`), ended, err: () => err, meshPort };
}

function http(port: number, path: string, o: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers: { "content-type": "application/json", ...(o.headers ?? {}) } }, (res) => {
      let text = "";
      res.on("data", (d) => (text += d));
      res.on("end", () => resolve({ status: res.statusCode!, body: text }));
    });
    req.on("error", reject);
    req.end(o.body);
  });
}

/// An MCP call of the agents' door, as session `token`'s agent.
async function mcp(port: number, token: string, method: string, params: unknown = {}): Promise<any> {
  const r = await http(port, "/mcp", { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), headers: { authorization: `Bearer ${token}` } });
  assert.equal(r.status, 200, r.body);
  return JSON.parse(r.body);
}

/// A tool's text, as its agent reads it.
async function tool(port: number, token: string, name: string, args: unknown = {}): Promise<{ text: string; error: boolean }> {
  const said = await mcp(port, token, "tools/call", { name, arguments: args });
  assert.equal(said.error, undefined, JSON.stringify(said));
  return { text: said.result.content[0].text, error: said.result.isError === true };
}

/// `clean` asked again while it answers pending, as an agent is told to: a removal answers `{ mirror, pending: true }`
/// after CLEAN_ANSWER_MS (1 s) while its lane is still busy, and asking again joins the same run
/// (station/test/dirsync-pair.ts `cleaned`).
async function cleanedOn(port: number, station: string, mirror: string): Promise<any> {
  for (;;) {
    const answer = JSON.parse((await tool(port, "t1", "station_task", { station, action: "clean", mirror })).text);
    if (answer?.pending !== true) return answer;
  }
}

/// What comes true within `ms` (a real process's end, which nothing here can be told of).
async function within<T>(what: string, ms: number, look: () => Promise<T | null> | T | null): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const got = await look();
    if (got !== null) return got;
    if (Date.now() > until) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

const alive = (pid: number, group = false) => {
  try {
    process.kill(group ? -pid : pid, 0);
    return true;
  } catch {
    return false;
  }
};

const freePort = () => new Promise<number>((resolve) => {
  const s = createServer();
  s.listen(0, "127.0.0.1", () => {
    const port = (s.address() as AddressInfo).port;
    s.close(() => resolve(port));
  });
});

const python = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find((p) => existsSync(p) && spawnSync(p, ["-c", "import http.server"]).status === 0) ?? null;

test("jobs: job_start, stillfail-job notify, job_list, job_log, job_stop and a web service through the agents' door, under a PATH with no Node", { skip }, async () => {
  const data = fresh("p53");
  const app = fresh("app");
  const work = fresh("work");
  writeFileSync(join(app, "BUILD"), "9500\n");
  // (in a workspace: a station in none refuses what goes out of it, a job's start too)
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "st-here", workspace: "w1", workspace_name: "W", name: "here", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }));
  const a = await launch(data, app);
  await a.next("ready", (m) => m.ready === true);
  const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    store.insertSession({ key: "s2", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t2", createdAt: Date.now(), lastActiveAt: Date.now() });

    const names = (await mcp(door, "t1", "tools/list")).result.tools.map((t: any) => t.name);
    for (const n of ["job_start", "job_list", "job_log", "job_stop"]) assert.ok(names.includes(n), `${n} in ${names}`);
    assert.equal((await tool(door, "t1", "job_list")).text, "No jobs.");

    // A job: its output in its log, a word on the way told through the agents' door, its end taken in.
    const started = await tool(door, "t1", "job_start", {
      name: "greet",
      command: `echo hello; stillfail-job notify half way there; echo "$STILLFAIL_JOB_ID" > id.txt; echo done`,
    });
    assert.equal(started.error, false, started.text);
    const job = JSON.parse(started.text);
    assert.equal(job.session, "s1");
    assert.equal(job.name, "greet");
    assert.equal(job.cwd, work);
    assert.match(job.id, /^job_[0-9a-f]{8}$/);
    const ended = await within("the job ended", 15_000, () => {
      const row = store.getJob(job.id);
      return row !== null && row.state !== "running" ? row : null;
    });
    assert.equal(ended.state, "exited");
    assert.equal(ended.exitCode, 0);
    assert.equal(readFileSync(join(work, "id.txt"), "utf8").trim(), job.id, "its id in its environment, run where its session works");
    assert.deepEqual(store.jobNotices(job.id, 5).map((n) => n.text), ["half way there"], "stillfail-job notify reached /jobs/notify");
    assert.equal((await tool(door, "t1", "job_log", { id: job.id })).text, "hello\ndone");
    assert.equal((await tool(door, "t1", "job_log", { id: job.id, lines: 1 })).text, "done");
    const listed = JSON.parse((await tool(door, "t1", "job_list")).text);
    assert.deepEqual(listed.map((j: any) => [j.id, j.state, j.exitCode]), [[job.id, "exited", 0]]);
    // another session's job is not this one's
    const theirs = await tool(door, "t2", "job_log", { id: job.id });
    assert.equal(theirs.error, true);
    assert.equal(theirs.text, `job ${job.id} is another session's`);
    // /jobs/notify with no job's token is refused
    const refused = await http(door, "/jobs/notify", { body: "words", headers: { authorization: "Bearer nobody", "content-type": "text/plain" } });
    assert.deepEqual([refused.status, JSON.parse(refused.body)], [400, { error: "unknown job token" }]);
    // a start's checks
    assert.equal((await tool(door, "t1", "job_start", { command: "  " })).text, "command is empty");
    assert.equal((await tool(door, "t1", "job_start", { command: "true", cwd: "nowhere" })).text, `no such directory: ${join(work, "nowhere")}`);
    assert.equal((await tool(door, "t1", "job_start", { command: "true", port: 80 })).text, "a service's port is 1024 or above");

    // A job stopped while it runs: its whole group ended.
    const long = JSON.parse((await tool(door, "t1", "job_start", { name: "sleeper", command: "sleep 600 & sleep 600; wait" })).text);
    const pgid = await within("its group recorded", 5_000, () => store.getJob(long.id)?.pgid ?? null);
    assert.ok(alive(pgid, true));
    assert.equal((await tool(door, "t1", "job_stop", { id: long.id })).text, `Job "sleeper" (${long.id}) is stopped.`);
    await within("its group ended", 10_000, () => (alive(pgid, true) ? null : true));
    assert.equal(store.getJob(long.id)!.state, "stopped");

    // A web service: given PORT, ready once its port answers, seen through its preview's path, stopped leaving nothing.
    if (python !== null) {
      const port = await freePort();
      writeFileSync(join(work, "index.html"), "<h1>served here</h1>\n");
      const svc = JSON.parse((await tool(door, "t1", "job_start", { name: "site", command: `exec ${python} -m http.server "$PORT" --bind 127.0.0.1`, port })).text);
      assert.equal(svc.port, port);
      const up = await within("the service answers", 15_000, async () => {
        const v = JSON.parse((await tool(door, "t1", "job_list")).text).find((j: any) => j.id === svc.id);
        return v?.ready === true ? v : null;
      });
      assert.equal(up.state, "running");
      const page = await http(door, `/preview/${port}/index.html`);
      assert.equal(page.status, 200);
      assert.equal(page.body, "<h1>served here</h1>\n");
      const taken = await tool(door, "t1", "job_start", { command: "true", port });
      assert.equal(taken.text, `port ${port} is Service "site" (${svc.id}, port ${port})'s already`);
      const servicePgid = store.getJob(svc.id)!.pgid!;
      assert.equal((await tool(door, "t1", "job_stop", { id: svc.id })).text, `Service "site" (${svc.id}, port ${port}) is stopped.`);
      await within("the service's group ended", 10_000, () => (alive(servicePgid, true) ? null : true));
      assert.equal((await http(door, `/preview/${port}/`)).status >= 500, true, "nothing listens there any more");
    }
  } finally {
    store.close();
  }
  a.tell({ op: "stop" });
  assert.equal(await a.ended, 0);
  assert.equal(alive(a.child.pid!), false);
});

test("a job running through a restart is followed again, its group the same, never started twice; the times kept are the wall's", { skip }, async () => {
  const data = fresh("p53r");
  const app = fresh("app");
  const work = fresh("work");
  writeFileSync(join(app, "BUILD"), "9500\n");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "st-here", workspace: "w1", workspace_name: "W", name: "here", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }));
  const a = await launch(data, app);
  await a.next("ready", (m) => m.ready === true);
  const doorA = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  let pgid = 0;
  let jobId = "";
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    const job = JSON.parse((await tool(doorA, "t1", "job_start", { name: "keeper", command: "sleep 600" })).text);
    jobId = job.id;
    pgid = await within("its group recorded", 5_000, () => store.getJob(job.id)?.pgid ?? null);
    assert.ok(alive(pgid, true));
    a.tell({ op: "stop" });
    assert.equal(await a.ended, 0);
    assert.ok(alive(pgid, true), "a job goes on while the station is away");

    // The next station on the same data: the group is the job's still (its start as the system says it, against the
    // wall's time it was recorded at), so it is followed, not started again beside it.
    const b = await launch(data, app, { STILLFAIL_PARTS_DOOR: "1" });
    await b.next("ready", (m) => m.ready === true);
    const doorB = (await b.next("mcp", (m) => m.serving === "mcp")).port as number;
    await within("the jobs of before taken up", 10_000, () => (b.err().includes("jobs: the jobs of before taken up") ? true : null));
    const listed = await within("the job listed again", 10_000, async () => {
      const v = JSON.parse((await tool(doorB, "t1", "job_list")).text);
      return Array.isArray(v) && v.length > 0 ? v : null;
    });
    assert.deepEqual(listed.map((j: any) => [j.id, j.state]), [[job.id, "running"]]);
    const row = store.getJob(job.id)!;
    assert.deepEqual([row.pgid, row.restarts ?? 0], [pgid, 0], b.err());
    // The times the station keeps and says are the wall's (ms since the epoch), not its host clock's.
    const at = await within("the machine sampled", 15_000, async () => {
      const looked = await parts(doorB, "GET", "/route/resources");
      assert.equal(looked.status, 200);
      return typeof looked.body.at === "number" ? looked.body.at : null;
    });
    assert.ok(at > 1_700_000_000_000 && at < Date.now() + 60_000, `${at}`);
    // Stopped: the group it ran in from the start ended.
    assert.equal((await tool(doorB, "t1", "job_stop", { id: job.id })).text, `Job "keeper" (${job.id}) is stopped.`);
    await within("its group ended", 10_000, () => (alive(pgid, true) ? null : true));
    b.tell({ op: "stop" });
    assert.equal(await b.ended, 0);
  } finally {
    // (what is left of it where this failed: its group, and a copy started beside it)
    const now = jobId === "" ? null : store.getJob(jobId)?.pgid ?? null;
    store.close();
    for (const g of [pgid, now]) if (g !== null && g > 0 && alive(g, true)) process.kill(-g, "SIGKILL");
  }
});

/// What the parts said to the station (StationParts, LiveBus), asked through the place a station run alone opens for a
/// program of this machine (`STILLFAIL_PARTS_DOOR`): a route of the admin API, `jobs_ask`, an overview's field, a
/// peer's request as the mesh hands it.
async function parts(door: number, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const r = await http(door, `/parts${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: r.body === "" ? null : JSON.parse(r.body) };
}

test("resources, accounts, search, the memory and the shares: on StationParts and the LiveBus of `stillfail-reader run`, under a PATH with no Node", { skip }, async () => {
  const data = fresh("p53b");
  const app = fresh("app");
  const work = fresh("work");
  writeFileSync(join(app, "BUILD"), "9501\n");
  mkdirSync(join(data, "mesh"), { recursive: true });
  // (the workspace's roster as the control plane gives it: this station among its stations)
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "st-here", workspace: "w1", workspace_name: "W", name: "here", relay_url: "", relay_urls: [], grant_keys: null, peers: [{ id: "st-here", name: "here" }], revocations: [] }));
  const profiles = [
    { id: "sub", name: "Claude", home: "homes/sub", runtime: "claude", access: { kind: "subscription" } },
    { id: "key", name: "Go", home: "homes/key", access: { kind: "opencode-go", key: "sk-own" } },
  ];
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles }));
  mkdirSync(join(data, "agent"), { recursive: true });
  writeFileSync(join(data, "agent", "MEMORY.md"), "- one rule a line\n");
  // (a home of its own: the machine's files a search walks)
  const home = fresh("home");
  mkdirSync(join(home, "notes"), { recursive: true });
  writeFileSync(join(home, "notes", "zqxfilename.txt"), "nothing here\n");
  writeFileSync(join(home, "notes", "plain.md"), "a line with zqxcontent in it\n");
  writeFileSync(join(home, "notes", "big.bin"), "zqxcontent\n");
  // (what the upkeep holds to its bounds: old copies of the config, a half-done download, a reading of a transcript gone)
  for (let i = 0; i < 5; i++) {
    writeFileSync(join(data, `config.json.bak-${i}`), "{}");
    utimesSync(join(data, `config.json.bak-${i}`), new Date(Date.now() - (10 - i) * 60_000), new Date(Date.now() - (10 - i) * 60_000));
  }
  mkdirSync(join(data, "node"), { recursive: true });
  writeFileSync(join(data, "node", ".part-1"), "half");
  utimesSync(join(data, "node", ".part-1"), new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
  mkdirSync(join(data, "transcript-marks"), { recursive: true });
  writeFileSync(join(data, "transcript-marks", "gone.json"), JSON.stringify({ state: { path: join(data, "nowhere.jsonl") } }));
  writeFileSync(join(data, "transcript-marks", "kept.json"), JSON.stringify({ state: { path: join(data, "config.json") } }));
  mkdirSync(join(data, "board-files", "p1", ".gone", "d1"), { recursive: true });
  writeFileSync(join(data, "board-files", "p1", ".gone", "d1", "old"), "x");
  utimesSync(join(data, "board-files", "p1", ".gone", "d1", "old"), new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
  writeFileSync(join(data, "board-files", "p1", ".gone", "d1", "fresh"), "y");
  mkdirSync(join(data, "board-files", "p1", "d2"), { recursive: true });
  writeFileSync(join(data, "board-files", "p1", "d2", "live"), "z");
  // (no allowance read off this machine: a login of the test's is never sent out)
  const a = await launch(data, app, { STILLFAIL_PARTS_DOOR: "1", STILLFAIL_SEARCH_WALK: "1", HOME: home, STILLFAIL_ANTHROPIC_API: "http://127.0.0.1:9" });
  await a.next("ready", (m) => m.ready === true);
  const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "sub", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });

    // ── Accounts: config.json's profiles read, the view of them, its every change checked ──
    const viewed = await within("the accounts made", 15_000, async () => {
      const r = await parts(door, "GET", "/route/profiles");
      return r.status === 200 ? r.body : null;
    });
    const ids = JSON.stringify(viewed);
    for (const id of ["sub", "key"]) assert.ok(ids.includes(`"${id}"`), `${id} in ${ids}`);
    assert.ok(!ids.includes("sk-own"), "a profile's key is never shown");
    const refused = await parts(door, "POST", "/ask/config.put", { profiles, tools: { access: "nope" } });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /tools\.access/);
    assert.deepEqual(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).profiles, profiles, "what the check refused is not written");
    const state = await parts(door, "POST", "/ask/accounts.state");
    assert.equal(state.status, 200);
    assert.equal(typeof state.body, "object");
    // A Claude login asked again with the token its session saw refused: renewed, never given again; refused (it keeps
    // no refresh token) as a renewal refused, by its words (agents.ts's ClaudeDriver; accounts/index.ts machineToken).
    const later = Date.now() + 10 * 86_400_000;
    const login = JSON.stringify({ claudeAiOauth: { accessToken: "tok-old", expiresAt: later } });
    mkdirSync(join(data, "homes", "renew"), { recursive: true });
    writeFileSync(join(data, "homes", "renew", ".credentials.json"), login);
    const renew = { id: "renew", home: "homes/renew" };
    const given = await parts(door, "POST", "/ask/accounts.claudeToken", { profile: renew });
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.equal(given.body.token, "tok-old");
    const refusedAgain = await parts(door, "POST", "/ask/accounts.claudeToken", { profile: renew, rejected: "tok-old" });
    assert.equal(refusedAgain.status, 400, JSON.stringify(refusedAgain.body));
    assert.equal(refusedAgain.body.kind, "RenewRefused", JSON.stringify(refusedAgain.body));
    assert.doesNotMatch(refusedAgain.body.error, /Error: |station\/accounts_oauth/);
    // (a profile's home given whole stays as it is, as paths.ts `joinPath` keeps it: never joined under the data again)
    const renewAbs = { id: "renew", home: join(data, "homes", "renew") };
    const givenAbs = await parts(door, "POST", "/ask/accounts.claudeToken", { profile: renewAbs });
    assert.equal(givenAbs.status, 200, JSON.stringify(givenAbs.body));
    assert.equal(givenAbs.body.token, "tok-old");
    const refusedAbs = await parts(door, "POST", "/ask/accounts.claudeToken", { profile: renewAbs, rejected: "tok-old" });
    assert.equal(refusedAbs.status, 400, JSON.stringify(refusedAbs.body));
    assert.equal(refusedAbs.body.kind, "RenewRefused", JSON.stringify(refusedAbs.body));
    // (the machine's own login, its file in the home: not on macOS, where it is the keychain's item)
    if (process.platform !== "darwin") {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(join(home, ".claude", ".credentials.json"), login);
      try {
        const machine = await parts(door, "POST", "/ask/accounts.machineToken", {});
        assert.equal(machine.status, 200, JSON.stringify(machine.body));
        assert.equal(machine.body.token, "tok-old");
        const machineAgain = await parts(door, "POST", "/ask/accounts.machineToken", { rejected: "tok-old" });
        assert.equal(machineAgain.status, 400, JSON.stringify(machineAgain.body));
        assert.equal(machineAgain.body.kind, "RenewRefused", JSON.stringify(machineAgain.body));
      } finally {
        rmSync(join(home, ".claude"), { recursive: true, force: true });
      }
    }

    // ── A profile's Codex files as the decisions read them (decision.ts `readLately`): kept as last read, not read
    // again at every ask; read again now by a check (`profileFilesRead`, which a discovery does first) ──
    const cxHome = join(data, "homes", "cx");
    mkdirSync(cxHome, { recursive: true });
    const toml = (base: string) => `model_provider = "own"\n[model_providers.own]\nbase_url = "${base}"\nenv_key = "OWN_KEY"\n`;
    const cx = { id: "cx", runtimes: ["codex"], home: cxHome, env: { OWN_KEY: "k-own" } };
    const fp = async () => {
      const r = await parts(door, "POST", "/hub/decision.fingerprint", [cx]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body as string;
    };
    writeFileSync(join(cxHome, "config.toml"), toml("http://127.0.0.1:9/a"));
    const first = await fp();
    writeFileSync(join(cxHome, "config.toml"), toml("http://127.0.0.1:9/b"));
    assert.equal(await fp(), first, "the file as read a moment ago, not read again");
    const discovered = await parts(door, "POST", "/hub/decision.discover", [cx, { state: "failed" }]);
    assert.equal(discovered.status, 200, JSON.stringify(discovered.body));
    assert.notEqual(discovered.body.fingerprint, first, "a check reads the profile's files again");
    assert.equal(await fp(), discovered.body.fingerprint, "and what it read is kept");

    // ── Resources: the machine, and a chat's job's processes put to its chat ──
    const machine = await parts(door, "GET", "/overview/machine");
    assert.equal(machine.status, 200);
    assert.ok(machine.body.cpus > 0 && machine.body.totalmem > 0, JSON.stringify(machine.body));
    assert.equal(machine.body.station.pid, a.child.pid);
    const sleeper = JSON.parse((await tool(door, "t1", "job_start", { name: "uniquesleeper", command: "sleep 30" })).text);
    const looked = await parts(door, "GET", "/route/resources");
    assert.equal(looked.status, 200);
    assert.equal(looked.body.everyMs, 5000);
    if (process.platform === "darwin") {
      assert.equal(looked.body.counted, true, JSON.stringify(looked.body));
      const chat = looked.body.groups.find((g: any) => g.key === "chat:s1");
      assert.ok(chat, JSON.stringify(looked.body.groups.map((g: any) => g.key)));
      assert.ok(chat.processes.some((p: any) => p.name === "sleep" && p.endable === true), JSON.stringify(chat.processes));
      assert.ok(looked.body.groups.some((g: any) => g.key === "station"));
    }

    // ── Search: the jobs table looked through by `--builder search`, through the agents' tool ──
    const found = await tool(door, "t1", "search", { query: "uniquesleeper", kinds: ["job"] });
    assert.equal(found.error, false, found.text);
    assert.match(found.text, /^Search for "uniquesleeper":/);
    assert.ok(found.text.includes(sleeper.id), found.text);
    assert.equal((await tool(door, "t1", "job_stop", { id: sleeper.id })).error, false);
    // the machine's files: walked from the home, by a name or by what a text says (a file not a text's kind not read)
    const files = await tool(door, "t1", "search", { query: "zqxfilename", kinds: ["file"] });
    assert.ok(files.text.includes(join(home, "notes", "zqxfilename.txt")), files.text);
    const said = await tool(door, "t1", "search", { query: "zqxcontent", kinds: ["file"] });
    assert.ok(said.text.includes(join(home, "notes", "plain.md")), said.text);
    assert.equal(said.text.includes("big.bin"), false, said.text);
    // the network's counters each look, and the station's own memory sampled
    assert.equal((await parts(door, "GET", "/route/resources")).body.net, true);
    const mem = await parts(door, "POST", "/ask/memory.sample");
    assert.equal(mem.status, 200, JSON.stringify(mem.body));
    assert.ok(mem.body.wholeRssMb > 0, JSON.stringify(mem.body));
    // the upkeep's round
    const kept = await parts(door, "POST", "/ask/upkeep");
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    assert.deepEqual(readdirSync(data).filter((n) => n.startsWith("config.json.bak-")).sort(), ["config.json.bak-2", "config.json.bak-3", "config.json.bak-4"]);
    assert.equal(existsSync(join(data, "node", ".part-1")), false);
    assert.deepEqual(readdirSync(join(data, "transcript-marks")), ["kept.json"]);
    assert.deepEqual(readdirSync(join(data, "board-files", "p1", ".gone", "d1")), ["fresh"]);
    assert.deepEqual(readdirSync(join(data, "board-files", "p1", "d2")), ["live"]);

    // ── Remote: station_list, this station from its load ──
    const listed = JSON.parse((await tool(door, "t1", "station_list")).text);
    const here = (listed.stations ?? []).find((s: any) => s.here === true);
    assert.ok(here, JSON.stringify(listed));
    assert.equal(here.id, "st-here");
    assert.equal(here.version, "0.1.9501");
    const nokey = await tool(door, "t1", "station_task", { station: "st-other", action: "start" });
    assert.equal(nokey.text, "station and key are required (list, mirrors and clean need only station)");

    // ── Remote: a task asked of a station over the peers' bus (here this one itself, the mesh's transport being
    // P5-1's): prepared, its input uploaded, started through the queue as a job of its own, read back, its output
    // downloaded into the session's workspace ──
    writeFileSync(join(work, "in.txt"), "input here\n");
    const prep = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "k1", action: "prepare", name: "rt", command: "cat in.txt; echo made > out.txt" })).text);
    assert.deepEqual(prep, { key: "k1", prepared: true });
    const up = await tool(door, "t1", "station_file", { station: "self", key: "k1", direction: "upload", path: "in.txt", local: "in.txt" });
    assert.equal(up.error, false, up.text);
    const begun = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "k1", action: "start" })).text);
    assert.equal(begun.key, "k1");
    assert.match(begun.job.id, /^remote_[0-9a-f]+$/);
    assert.equal(begun.push, true);
    const got = await within("the task ended", 15_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "k1", action: "get" })).text);
      return g.job?.state === "exited" ? g : null;
    });
    assert.equal(got.job.exitCode, 0);
    assert.equal(got.log, "input here");
    assert.equal(got.job.session.startsWith("remote:w1:"), true, got.job.session);
    const again = await tool(door, "t1", "station_task", { station: "self", key: "k1", action: "prepare", name: "rt", command: "something else" });
    assert.equal(again.text, "task key already used with different inputs; choose a new key for new work");
    const listedTasks = JSON.parse((await tool(door, "t1", "station_task", { station: "self", action: "list" })).text);
    assert.deepEqual(listedTasks.tasks.map((t: any) => [t.key, t.job.state]), [["k1", "exited"]]);
    const down = await tool(door, "t1", "station_file", { station: "self", key: "k1", direction: "download", path: "out.txt", local: "back/out.txt" });
    assert.equal(down.error, false, down.text);
    assert.equal(readFileSync(join(work, "back", "out.txt"), "utf8"), "made\n");
    // ── Remote: run, the tool's prepare then start under one key (tools/remote.ts `run`): refused without a key or a
    // command, started once, the same inputs again nothing new, other inputs refused ──
    assert.equal((await tool(door, "t1", "station_task", { station: "self", action: "run", command: "true" })).text, "key is required for run");
    assert.equal((await tool(door, "t1", "station_task", { station: "self", key: "r1", action: "run", command: "  " })).text, "command is required for run");
    const ran = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "r1", action: "run", name: "run", command: "echo ran", small: true })).text);
    assert.equal(ran.key, "r1", JSON.stringify(ran));
    assert.match(ran.job.id, /^remote_[0-9a-f]+$/);
    const ranGot = await within("the run task ended", 15_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "r1", action: "get" })).text);
      return g.job?.state === "exited" ? g : null;
    });
    assert.equal(ranGot.job.exitCode, 0);
    assert.equal(ranGot.log, "ran");
    const ranAgain = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "r1", action: "run", name: "run", command: "echo ran", small: true })).text);
    assert.equal(ranAgain.job.id, ran.job.id, JSON.stringify(ranAgain));
    const ranOther = await tool(door, "t1", "station_task", { station: "self", key: "r1", action: "run", name: "run", command: "echo other" });
    assert.equal(ranOther.text, "task key already used with different inputs; choose a new key for new work");

    // ── Remote with a directory: a Git repository with a local submodule synced to a mirror there (the sessions'
    // program's dirsync, its submodules too), the task run in it, the mirrors listed, one cleaned ──
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };
    const repos = fresh("repos");
    const sub = join(repos, "sub");
    const main = join(repos, "main");
    mkdirSync(sub);
    mkdirSync(main);
    git(sub, "init", "-q");
    writeFileSync(join(sub, "s.txt"), "from the submodule\n");
    git(sub, "add", ".");
    git(sub, "commit", "-qm", "sub");
    git(main, "init", "-q");
    writeFileSync(join(main, "m.txt"), "from the repository\n");
    git(main, "add", ".");
    git(main, "commit", "-qm", "main");
    git(main, "submodule", "add", "-q", sub, "sub");
    git(main, "commit", "-qm", "with its submodule");
    writeFileSync(join(main, "untracked.txt"), "added but not committed\n");
    const dprep = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "d1", action: "prepare", name: "in dir", command: "cat m.txt untracked.txt sub/s.txt", dir: main })).text);
    assert.equal(dprep.prepared, true, JSON.stringify(dprep));
    assert.equal(typeof dprep.dir, "string");
    const dstart = await within("the directory synced and the task started", 30_000, async () => {
      const r = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "d1", action: "start" })).text);
      return r.syncing === true ? null : r;
    });
    assert.match(dstart.job?.id ?? "", /^remote_/, JSON.stringify(dstart));
    const dgot = await within("the task in the mirror ended", 30_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { station: "self", key: "d1", action: "get" })).text);
      return g.job?.state === "exited" || g.job?.state === "failed" ? g : null;
    });
    assert.equal(dgot.job.exitCode, 0, dgot.log);
    // (the submodule checked out in the mirror first: dirsync.mbt `with_submodules`, #7015)
    assert.match(dgot.log, /^still\.fail: submodule sub checked out at [0-9a-f]{40}\n/);
    assert.equal(dgot.log.split("\n").slice(1).join("\n"), "from the repository\nadded but not committed\nfrom the submodule");
    // (its results brought back by the station that asked, which follows it: then its mirror is no task's)
    const mirrors = await within("the task's results taken and its mirror let go", 30_000, async () => {
      const m = JSON.parse((await tool(door, "t1", "station_task", { station: "self", action: "mirrors" })).text).mirrors;
      return m.length === 1 && m[0].busy === false ? m : null;
    });
    assert.equal(mirrors.length, 1, JSON.stringify(mirrors));
    assert.equal(existsSync(join(mirrors[0].path, "sub", "s.txt")), true);
    const cleaned = await cleanedOn(door, "self", mirrors[0].name);
    assert.deepEqual(cleaned, { mirror: mirrors[0].name, removed: true });
    assert.equal(existsSync(mirrors[0].path), false);
    assert.deepEqual(JSON.parse((await tool(door, "t1", "station_task", { station: "self", action: "mirrors" })).text).mirrors, []);

    // ── MemorySync: the workspace's memory read and kept (blobs by hash), answered to a peer of the workspace ──
    assert.equal((await parts(door, "POST", "/ask/memory.level")).status, 200);
    const keptMemory = await within("the memory kept", 15_000, async () => {
      const r = await parts(door, "POST", "/ask/memory.kept", { workspace: "w1" });
      return r.status === 200 && r.body !== null && JSON.stringify(r.body).includes("MEMORY.md") ? r.body : null;
    });
    assert.ok(keptMemory.clock >= 1, JSON.stringify(keptMemory));
    const asked = await parts(door, "POST", "/peer/memory.get?from=st-other", { method: "memory.get" });
    assert.equal(asked.status, 200, JSON.stringify(asked.body));
    assert.ok(JSON.stringify(asked.body).includes("MEMORY.md"), JSON.stringify(asked.body));

    // ── Sharing and the chats shared: on the bus, what a peer asks reaching them ──
    const shares = await parts(door, "POST", "/ask/share.state");
    assert.equal(shares.status, 200);
    assert.ok(shares.body.sharing !== null && shares.body.xshare !== null, JSON.stringify(shares.body));
    const lend = await parts(door, "POST", "/peer/share.status?from=st-other", { method: "share.status", id: "nothing-shared" });
    assert.notEqual(lend.body?.error, "unknown peer method: share.status", "share.* reaches the shared profiles");
    assert.equal((await parts(door, "POST", "/ask/xshare.reaches", { target: "st-far", workspace: "w9" })).body, false);
  } finally {
    store.close();
  }
  a.tell({ op: "stop" });
  assert.equal(await a.ended, 0);
});

/// A stand-in `ssh` in `dir` (side/sandbox.test.ts `fakeSsh`, as sh): to the front door (`_…`) it answers as l4es does
/// a `create`, writing the command to `<dir>/made`; to a sandbox it runs the remote command as sshd would, on this
/// machine with a Node of its own (a sandbox's: the station's PATH has none), its runtime directory and its files the
/// destination's own (STILLFAIL_SANDBOX_PREFIX), writing the destination to `<dir>/destinations`.
function fakeSsh(dir: string): void {
  const program = join(dir, "ssh");
  writeFileSync(
    program,
    `#!/bin/sh
dest=""; cmd=""
for a in "$@"; do
  if [ -n "$dest" ]; then cmd="$cmd\${cmd:+ }$a"; continue; fi
  case "$a" in *@*) dest="$a";; esac
done
case "$dest" in _*) echo "$dest $cmd" >> "${dir}/made"; exit 0;; esac
echo "$dest" >> "${dir}/destinations"
own="${dir}/run-$dest"
mkdir -p "$own"
export XDG_RUNTIME_DIR="$own" STILLFAIL_SANDBOX_PREFIX="$own/fs" PATH="${join(process.execPath, "..")}:/usr/bin:/bin"
exec /bin/sh -c "$cmd"
`,
  );
  chmodSync(program, 0o755);
  const keygen = binOf("ssh-keygen");
  if (keygen !== "") symlinkSync(keygen, join(dir, "ssh-keygen"));
}

/// The program's id of a data directory (`stillfail-reader id`): its key made there.
function stationId(data: string): string {
  const r = spawnSync(binary!, ["id", "--data", data], { env: noNode(), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("a task another station refuses: its words told the agent as that station said them, over the mesh", { skip }, async () => {
  const [dataA, dataB] = [fresh("p53ra"), fresh("p53rb")];
  const app = fresh("app");
  const work = fresh("work");
  writeFileSync(join(app, "BUILD"), "9503\n");
  const [idA, idB] = [stationId(dataA), stationId(dataB)];
  const writeCloud = (data: string, id: string, name: string, peers: { id: string; name: string; ips: string[] }[]) => {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: id, workspace: "w1", workspace_name: "W", name, relay_url: "", relay_urls: [], grant_keys: null, peers, revocations: [] }));
  };
  const meshEnv = { STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  // Start beta on an OS-assigned :0 port first so alpha's cloud.json carries beta's real bound port (no UDP TOCTOU).
  writeCloud(dataB, idB, "beta", [{ id: idA, name: "alpha", ips: [] }, { id: idB, name: "beta", ips: [] }]);
  const b = await launch(dataB, app, meshEnv);
  await b.next("ready", (m) => m.ready === true);
  const portB = await within("beta mesh listening", 20_000, () => b.meshPort());
  writeCloud(dataA, idA, "alpha", [{ id: idA, name: "alpha", ips: [] }, { id: idB, name: "beta", ips: [`127.0.0.1:${portB}`] }]);
  const a = await launch(dataA, app, meshEnv);
  await a.next("ready", (m) => m.ready === true);
  const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(dataA, "stillfail.db"), join(dataA, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    const task = { station: idB, key: "k1", action: "prepare", name: "rt" };
    await within("beta prepared the task", 30_000, async () => {
      const r = await tool(door, "t1", "station_task", { ...task, command: "echo one" });
      return r.error ? null : r;
    });
    // The same key for other work: beta refuses it, and says why; the agent is told those words, not the error's name.
    const refused = await tool(door, "t1", "station_task", { ...task, command: "echo two" });
    assert.equal(refused.error, true, refused.text);
    assert.match(refused.text, /task key already used with different inputs; choose a new key for new work/);
    assert.doesNotMatch(refused.text, /PeerRefused|mesh_door/);
  } finally {
    store.close();
  }
  for (const s of [a, b]) s.tell({ op: "stop" });
  assert.equal(await a.ended, 0, a.err());
  assert.equal(await b.ended, 0, b.err());
});

test("multi-station remote task lifecycle over live QUIC mesh: station_list, chunked file upload/download, failed re-prepare fence, git dir sync + dirty-tree resync + back bring-back, mirror release/clean, and task.stop", { skip }, async () => {
  const [dataA, dataB] = [fresh("p53ma"), fresh("p53mb")];
  const app = fresh("app");
  const work = fresh("work");
  writeFileSync(join(app, "BUILD"), "9504\n");
  const [idA, idB] = [stationId(dataA), stationId(dataB)];
  const writeCloud = (data: string, id: string, name: string, peers: { id: string; name: string; ips: string[] }[]) => {
    mkdirSync(join(data, "mesh"), { recursive: true });
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: id, workspace: "w1", workspace_name: "W", name, relay_url: "", relay_urls: [], grant_keys: null, peers, revocations: [] }));
  };
  const meshEnv = { STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  writeCloud(dataB, idB, "beta", [{ id: idA, name: "alpha", ips: [] }, { id: idB, name: "beta", ips: [] }]);
  const b = await launch(dataB, app, meshEnv);
  await b.next("ready", (m) => m.ready === true);
  const portB = await within("beta mesh listening", 20_000, () => b.meshPort());
  writeCloud(dataA, idA, "alpha", [{ id: idA, name: "alpha", ips: [] }, { id: idB, name: "beta", ips: [`127.0.0.1:${portB}`] }]);
  const a = await launch(dataA, app, meshEnv);
  await a.next("ready", (m) => m.ready === true);
  const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(dataA, "stillfail.db"), join(dataA, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });

    // 1. station_list sees both alpha (here) and beta over live QUIC mesh; single-station describe reports tasks & chunk size.
    const listed = await within("station_list reaches beta", 30_000, async () => {
      const r = JSON.parse((await tool(door, "t1", "station_list", {})).text);
      const stB = (r.stations ?? []).find((s: any) => s.id === idB);
      return stB && !stB.offline && !stB.unanswered ? r : null;
    });
    assert.ok(listed.stations.some((s: any) => s.id === idA && s.here === true), JSON.stringify(listed));
    const descB = JSON.parse((await tool(door, "t1", "station_list", { station: "beta" })).text);
    assert.equal(descB.tasks, true, JSON.stringify(descB));
    assert.equal(descB.fileChunkBytes, 256 * 1024);

    // 2. Named station addressing (case-insensitive), multi-chunk (>256 KiB) upload/download, idempotent start, and refusals.
    const bigInput = "abc\n".repeat(100_000);
    writeFileSync(join(work, "big-in.txt"), bigInput);
    const prep = JSON.parse((await tool(door, "t1", "station_task", { station: "BETA", key: "k-chunk", action: "prepare", name: "upper", command: "tr a-z A-Z < in.txt > out.txt; echo ran >> count" })).text);
    assert.deepEqual(prep, { key: "k-chunk", prepared: true });
    const up = JSON.parse((await tool(door, "t1", "station_file", { station: "beta", key: "k-chunk", direction: "upload", path: "in.txt", local: "big-in.txt" })).text);
    assert.deepEqual(up, { uploaded: join(work, "big-in.txt"), bytes: bigInput.length });
    const started = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-chunk", action: "start" })).text);
    assert.match(started.job.id, /^remote_[0-9a-f]+$/);
    const done = await within("chunk task exited on beta", 30_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { station: idB, key: "k-chunk", action: "get" })).text);
      return g.job?.state === "exited" ? g : null;
    });
    assert.equal(done.job.exitCode, 0);
    assert.equal(done.job.session, `remote:w1:${idA}:s1`);
    const startedAgain = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-chunk", action: "start" })).text);
    assert.equal(startedAgain.job.id, started.job.id, "idempotent task.start returns same job");
    const down = JSON.parse((await tool(door, "t1", "station_file", { station: "beta", key: "k-chunk", direction: "download", path: "out.txt", local: "big-out.txt" })).text);
    assert.deepEqual(down, { downloaded: join(work, "big-out.txt"), bytes: bigInput.length });
    assert.equal(readFileSync(join(work, "big-out.txt"), "utf8"), bigInput.toUpperCase());
    const downCount = JSON.parse((await tool(door, "t1", "station_file", { station: "beta", key: "k-chunk", direction: "download", path: "count", local: "count.txt" })).text);
    assert.equal(downCount.bytes, 4);
    assert.equal(readFileSync(join(work, "count.txt"), "utf8"), "ran\n");
    const existsRefused = await tool(door, "t1", "station_file", { station: "beta", key: "k-chunk", direction: "download", path: "out.txt", local: "big-out.txt" });
    assert.equal(existsRefused.error, true);
    assert.match(existsRefused.text, /already exists/);
    const outsideRefused = await tool(door, "t1", "station_file", { station: "beta", key: "k-chunk", direction: "download", path: "out.txt", local: "/elsewhere/out.txt" });
    assert.equal(outsideRefused.error, true);
    assert.match(outsideRefused.text, /inside this session workspace/);
    const unprepUp = await tool(door, "t1", "station_file", { station: "beta", key: "unprepared", direction: "upload", path: "x.txt", local: "big-in.txt" });
    assert.equal(unprepUp.error, true);
    assert.match(unprepUp.text, /prepare/);

    // 3. Failed re-prepare fences start until explicitly re-prepared with original inputs.
    const fenceOrig = { station: "beta", key: "k-fence", action: "prepare", command: "echo original > fence.txt" };
    assert.equal(JSON.parse((await tool(door, "t1", "station_task", fenceOrig)).text).prepared, true);
    const badReprep = await tool(door, "t1", "station_task", { ...fenceOrig, command: "echo replacement > fence.txt" });
    assert.equal(badReprep.error, true);
    assert.match(badReprep.text, /different inputs/);
    const fencedStart = await tool(door, "t1", "station_task", { station: "beta", key: "k-fence", action: "start" });
    assert.equal(fencedStart.error, true);
    assert.match(fencedStart.text, /the last prepare failed or is still in progress; prepare again before starting this key/);
    assert.equal(JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-fence", action: "get" })).text).job, null);
    assert.equal(JSON.parse((await tool(door, "t1", "station_task", fenceOrig)).text).prepared, true);
    const fenceStarted = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-fence", action: "start" })).text);
    const fenceDone = await within("fenced task exited after re-prepare", 30_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-fence", action: "get" })).text);
      return g.job?.state === "exited" ? g : null;
    });
    assert.equal(fenceDone.job.id, fenceStarted.job.id);
    assert.equal(fenceDone.job.exitCode, 0);

    // 4. Git dir sync + back bring-back + dirty-tree resync on same mirror + mirror release & clean over live QUIC mesh.
    const git = (cwd: string, ...args: string[]) => {
      const r = spawnSync("git", ["-c", "user.email=lin@example.com", "-c", "user.name=lin", ...args], { cwd, encoding: "utf8" });
      assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
    };
    const repo = fresh("git-repo");
    git(repo, "init", "-q");
    writeFileSync(join(repo, "tracked.txt"), "v1\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    writeFileSync(join(repo, "extra.txt"), "u1\n");

    assert.equal(JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-git1", action: "prepare", dir: repo, back: ["out1.txt"], command: "cat tracked.txt extra.txt > out1.txt" })).text).prepared, true);
    await within("k-git1 synced and started", 30_000, async () => {
      const r = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-git1", action: "start" })).text);
      return r.syncing === true ? null : r;
    });
    const back1 = join(work, "station-back", "k-git1", "out1.txt");
    await within("k-git1 back brought over QUIC", 30_000, () => (existsSync(back1) ? true : null));
    assert.equal(readFileSync(back1, "utf8"), "v1\nu1\n");
    const mirrors1 = await within("mirror released after k-git1", 30_000, async () => {
      const m = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", action: "mirrors" })).text).mirrors;
      return m.length === 1 && m[0].busy === false ? m : null;
    });
    assert.equal(mirrors1.length, 1);

    // Dirty-tree resync on same mirror + second bring-back + clean.
    writeFileSync(join(repo, "tracked.txt"), "v2-diff\n");
    assert.equal(JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-git2", action: "prepare", dir: repo, back: ["out2.txt"], command: "cat tracked.txt > out2.txt" })).text).prepared, true);
    await within("k-git2 dirty-tree resynced and started", 30_000, async () => {
      const r = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-git2", action: "start" })).text);
      return r.syncing === true ? null : r;
    });
    const back2 = join(work, "station-back", "k-git2", "out2.txt");
    await within("k-git2 back brought over QUIC", 30_000, () => (existsSync(back2) ? true : null));
    assert.equal(readFileSync(back2, "utf8"), "v2-diff\n");
    const mirrors2 = await within("mirror released after k-git2", 30_000, async () => {
      const m = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", action: "mirrors" })).text).mirrors;
      return m.length === 1 && m[0].busy === false ? m : null;
    });
    assert.equal(mirrors2[0].name, mirrors1[0].name, "second sync reuses the existing mirror");
    assert.equal(mirrors2[0].path, mirrors1[0].path);
    const cleaned = await cleanedOn(door, "beta", mirrors2[0].name);
    assert.deepEqual(cleaned, { mirror: mirrors2[0].name, removed: true });
    assert.deepEqual(JSON.parse((await tool(door, "t1", "station_task", { station: "beta", action: "mirrors" })).text).mirrors, []);
    assert.equal(readFileSync(join(repo, "tracked.txt"), "utf8"), "v2-diff\n", "source repo untouched");

    // 5. task.stop stops a running remote task on beta over live QUIC mesh.
    assert.equal(JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-stop", action: "prepare", command: "sleep 60" })).text).prepared, true);
    const running = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-stop", action: "start" })).text);
    assert.equal(running.job.state, "running");
    const stopRes = await tool(door, "t1", "station_task", { station: "beta", key: "k-stop", action: "stop" });
    assert.equal(stopRes.error, false, stopRes.text);
    const stopBody = JSON.parse(stopRes.text);
    assert.equal(stopBody.key, "k-stop", stopRes.text);
    assert.equal(stopBody.job?.id, running.job.id, stopRes.text);
    const stopped = await within("k-stop stopped on beta", 15_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { station: "beta", key: "k-stop", action: "get" })).text);
      return g.job?.state === "stopped" ? g : null;
    });
    assert.equal(stopped.job.state, "stopped");
  } finally {
    store.close();
  }
  for (const s of [a, b]) s.tell({ op: "stop" });
  assert.equal(await a.ended, 0, a.err());
  assert.equal(await b.ended, 0, b.err());
});

test("a sandbox's task through the program's own bridge, skill_read and skill.read, workspace_limit, and jobs_ask as the other slices ask it: under a PATH with no Node", { skip }, async () => {
  const data = fresh("p53c");
  const app = fresh("app");
  const work = fresh("work");
  writeFileSync(join(app, "BUILD"), "9502\n");
  // the bridge where a release puts it (package.json `build`: beside the program in <app>/station/), wherever the
  // program the test runs was built
  mkdirSync(join(app, "station"), { recursive: true });
  copyFileSync(fileURLToPath(new URL("../../../../station/assets/agents/sandbox-bridge.mjs", import.meta.url)), join(app, "station", "sandbox-bridge.mjs"));
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({ origin: "http://127.0.0.1:9", station: "st-here", workspace: "w1", workspace_name: "W", name: "here", relay_url: "", relay_urls: [], grant_keys: null, peers: [], revocations: [] }));
  writeFileSync(join(data, "config.json"), JSON.stringify({ profiles: [], sandboxes: [{ name: "box", target: "{name}.ws@host", size: "large" }] }));
  // (a skill of the workspace's agents, with a file of its own)
  mkdirSync(join(data, "agent", "skills", "demo"), { recursive: true });
  writeFileSync(join(data, "agent", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: a demo skill\n---\nthe demo's words\n");
  writeFileSync(join(data, "agent", "skills", "demo", "more.md"), "more words\n");
  const fake = fresh("ssh");
  fakeSsh(fake);
  const a = await launch(data, app, { STILLFAIL_PARTS_DOOR: "1", STILLFAIL_TEST_LOAD_SAMPLE_MS: "200", PATH: `${fake}:${noNode().PATH}` });
  await a.next("ready", (m) => m.ready === true);
  const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    store.insertSession({ key: "s1", connect: "ember", runtime: "claude", profile: "cc", workspace: work, token: "t1", createdAt: Date.now(), lastActiveAt: Date.now() });
    const names = (await mcp(door, "t1", "tools/list")).result.tools.map((t: any) => t.name);
    for (const n of ["skill_read", "workspace_limit"]) assert.ok(names.includes(n), `${n} in ${names}`);

    // ── skill_read: this station's catalog, a file of the skill, one not there said so ──
    const read = await tool(door, "t1", "skill_read", { name: "demo" });
    assert.equal(read.error, false, read.text);
    assert.match(read.text, /^Skill "demo", file "SKILL.md"\nAvailable files: "SKILL.md", "more.md"\n\n/);
    assert.ok(read.text.includes("the demo's words"), read.text);
    assert.match((await tool(door, "t1", "skill_read", { name: "demo", file: "more.md" })).text, /more words/);
    const none = await tool(door, "t1", "skill_read", { name: "nothing" });
    assert.deepEqual(none, { text: 'No skill "nothing" in this workspace on this station', error: true });
    assert.equal((await tool(door, "t1", "skill_read", { name: "demo", station: "nowhere" })).text, "No such station in this workspace");
    // another station of the workspace reading it here (`skill.read` on the peers' bus)
    const peer = await parts(door, "POST", "/peer/skill.read?from=st-other", { method: "skill.read", name: "demo", file: "more.md" });
    assert.equal(peer.status, 200, JSON.stringify(peer.body));
    assert.match(peer.body.text, /^Skill "demo", file "more.md"/);

    // ── workspace_limit: read, set, refused where the chat has used no remote workspace ──
    assert.deepEqual(JSON.parse((await tool(door, "t1", "workspace_limit", {})).text), { station: "this station", limit_gib: 10 });
    assert.deepEqual(JSON.parse((await tool(door, "t1", "workspace_limit", { limit_gib: 3 })).text), { station: "this station", limit_gib: 3 });
    assert.deepEqual(await tool(door, "t1", "workspace_limit", { station: "st-other" }), { text: "this chat has no remote workspace on that station", error: true });
    assert.equal((await parts(door, "POST", "/ask/workspaceWatch.limit", ["s1", ""])).body, 3 * 1024 ** 3);

    // ── describe: how busy, the CPUs over the last while and the GPUs (as station_list says this one) ──
    const described = await within("the host's first load sample", 10_000, async () => {
      const r = await parts(door, "POST", "/ask/remote.describe", { workspace: "w1" });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.sessions, true);
      return r.body.load?.unavailable === "first sample pending" ? null : r.body;
    });
    assert.ok(described.load && typeof described.load === "object" && "gpus" in described.load, JSON.stringify(described.load));
    const busy = await within("the CPUs' busy share", 10_000, async () => (await parts(door, "POST", "/ask/remote.describe", { workspace: "w1" })).body.load.cpuBusy ?? null);
    assert.ok(busy.share >= 0 && busy.share <= 1, JSON.stringify(busy));

    // ── a sandbox: listed, its task's directory copied there, run there by the far side's own Node, what it brings
    // back here; the station's side of the bridge being this program (`<…>/sandbox-bridge.mjs host '<json>'`) ──
    const listed = JSON.parse((await tool(door, "t1", "station_list")).text);
    const box = listed.stations.find((s: any) => s.id === "sandbox:box" && s.kind === "sandbox");
    assert.ok(box, JSON.stringify(listed));
    // (asked for alone, by its name in any case or its id: the same, with no load)
    for (const station of ["box", "BOX", "sandbox:box"]) {
      const alone = await tool(door, "t1", "station_list", { station });
      assert.equal(alone.error, false, alone.text);
      assert.deepEqual(JSON.parse(alone.text), box);
    }
    assert.equal("load" in box, false);
    assert.equal((await tool(door, "t1", "station_list", { station: "nowhere" })).text, "no station nowhere in this chat's workspace");
    const src = join(work, "src");
    mkdirSync(src);
    writeFileSync(join(src, "a.txt"), "from here\n");
    const task = { station: "box", key: "k1" };
    const prep = await tool(door, "t1", "station_task", { ...task, action: "prepare", command: "cat a.txt > out.txt; echo built", dir: src, back: ["out.txt"] });
    assert.equal(prep.error, false, prep.text);
    await within("the sandbox's task started", 30_000, async () => {
      const r = JSON.parse((await tool(door, "t1", "station_task", { ...task, action: "start" })).text);
      return r.syncing === true ? null : r;
    });
    const got = await within("the sandbox's task ended", 60_000, async () => {
      const g = JSON.parse((await tool(door, "t1", "station_task", { ...task, action: "get" })).text);
      return g.job?.state === "exited" || g.job?.state === "failed" ? g : null;
    });
    assert.equal(got.job.exitCode, 0, JSON.stringify(got));
    assert.match(got.log, /built/);
    const made = readFileSync(join(fake, "made"), "utf8");
    assert.match(made, /^_\.ws@host create \S+ --size large$/m);
    assert.ok(readFileSync(join(fake, "destinations"), "utf8").trim().split("\n").every((d) => d.endsWith(".ws@host") && !d.startsWith("_")));
    const back = join(work, "station-back", "k1", "out.txt");
    await within("its results here", 30_000, () => (existsSync(back) ? true : null)).catch((e) => {
      throw new Error(`${e.message}; the job ${JSON.stringify(got.job)}; its cwd ${existsSync(got.job.cwd) ? readdirSync(got.job.cwd) : "gone"}; its log ${readFileSync(got.job.log, "utf8")}; the work ${readdirSync(work)}`);
    });
    assert.equal(readFileSync(back, "utf8"), "from here\n");

    // ── jobs_ask as the agents' tools and the admin API ask it (their arguments in order) and a rig's main (an object) ──
    const started = await parts(door, "POST", "/ask/jobs.start", ["s1", "named", "sleep 30", work, null, false, false]);
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const listedJobs = await parts(door, "POST", "/ask/jobs.store.listJobs", ["s1"]);
    assert.ok(listedJobs.body.some((j: any) => j.id === started.body.id), JSON.stringify(listedJobs.body));
    assert.equal((await parts(door, "POST", "/ask/jobs/jobs.named", [started.body])).body, `Job "named" (${started.body.id})`);
    assert.equal((await parts(door, "POST", "/ask/jobs.workspace", ["s1"])).body, work);
    assert.deepEqual((await parts(door, "POST", "/ask/searchDeps.workspaceOf", ["s1"])).body, { workspace: "w1", home: true });
    assert.match((await parts(door, "POST", "/ask/searchDeps.readSkill", [null, "demo", "more.md"])).body, /more words/);
    const up = (await parts(door, "POST", "/ask/jobs.upIn", [["s1"]])).body;
    assert.deepEqual(up.map((j: any) => [j.session, j.name]), [["s1", "named"]]);
    const stopped = await parts(door, "POST", "/ask/stopAll", { why: "the rig is in no workspace" });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    assert.ok(stopped.body.includes(started.body.id), JSON.stringify(stopped.body));
    assert.match(readFileSync(started.body.log, "utf8"), /\[still\.fail\] stopped: the rig is in no workspace/);
    assert.equal((await parts(door, "POST", "/ask/setNotifyUrl", { url: "http://127.0.0.1:1/jobs/notify" })).status, 200);
  } finally {
    store.close();
  }
  a.tell({ op: "stop" });
  assert.equal(await a.ended, 0);
});

test("a directory followed as the shared skills' logins are (Watching.dir, fs.watch's): an entry made, changed and removed told by its name, what was there at first not; once let go its fiber ends and nothing more is told; one not there told as failed", { skip: skip || (mbHarnessBinary() === null ? "the tests' MoonBit program (stillfail-reader-harness) is not built here" : false) }, async () => {
  const child = spawn(mbHarnessBinary()!, ["--builder", "harness-station-main", "--shell-dir", fresh("shell")], { stdio: ["pipe", "pipe", "pipe"], env: noNode() });
  children.push(child);
  let seq = 0;
  let stderr = "";
  child.stderr!.on("data", (d) => (stderr += d));
  const waiting = new Map<number, (v: any) => void>();
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const m = JSON.parse(line);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  child.on("exit", (code) => {
    for (const w of waiting.values()) w({ error: `the harness ended (${code}): ${stderr}` });
  });
  const ok = (a: Record<string, unknown>) =>
    new Promise<any>((resolve) => {
      seq += 1;
      waiting.set(seq, resolve);
      child.stdin!.write(`${JSON.stringify({ id: seq, ...a })}\n`);
    }).then((said) => {
      assert.equal(said.error, undefined, `${JSON.stringify(a)}: ${said.error} ${stderr}`);
      return said.ok;
    });
  const dir = fresh("watched");
  writeFileSync(join(dir, "auth.json"), "{}");
  const handle = await ok({ op: "watchDir", dir, every: 20 });
  // (what was there as it began is not a change: the first thing told is the file made after)
  await ok({ op: "watchDirSaid", handle, count: 0 });
  writeFileSync(join(dir, "new.json"), "1");
  assert.deepEqual(await ok({ op: "watchDirSaid", handle, count: 1 }), ["new.json"]);
  writeFileSync(join(dir, "auth.json"), '{"token":"t"}');
  assert.deepEqual(await ok({ op: "watchDirSaid", handle, count: 2 }), ["new.json", "auth.json"]);
  rmSync(join(dir, "new.json"));
  assert.deepEqual(await ok({ op: "watchDirSaid", handle, count: 3 }), ["new.json", "auth.json", "new.json"]);
  // let go: answered once its fiber ended, so nothing can tell what changes after
  assert.deepEqual(await ok({ op: "watchDirClose", handle }), ["new.json", "auth.json", "new.json"]);
  writeFileSync(join(dir, "after.json"), "2");
  assert.deepEqual(await ok({ op: "watchDirSaid", handle, count: 0 }), ["new.json", "auth.json", "new.json"]);
  // a directory not there (a profile's home before it is signed in): told as failed, and its fiber ends by itself
  const missing = await ok({ op: "watchDir", dir: join(dir, "absent"), every: 20 });
  assert.deepEqual(await ok({ op: "watchDirSaid", handle: missing, count: 1 }), ["!failed"]);
  assert.deepEqual(await ok({ op: "watchDirClose", handle: missing }), ["!failed"]);
  child.stdin!.end();
  assert.equal(await new Promise((r) => child.on("exit", r)), 0);
});

test("search: GET /search & search.query keep options/asker isolation, prepare search-scope completes, only_files skips DB, Spotlight and again=1 cache work", { skip }, async () => {
  const data = fresh("p53-search");
  const app = fresh("app");
  const work = fresh("work");
  const home = fresh("home");
  const pinned = join(home, "pinned");
  const secret = join(home, "secret");
  mkdirSync(pinned, { recursive: true });
  mkdirSync(secret, { recursive: true });
  writeFileSync(join(pinned, "roprobe-pinned.txt"), "ok\n");
  writeFileSync(join(secret, "roprobe-secret.txt"), "nope\n");
  writeFileSync(join(app, "BUILD"), "9501\n");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(
    join(data, "mesh", "cloud.json"),
    JSON.stringify({
      origin: "http://127.0.0.1:9",
      station: "st-here",
      workspace: "w1",
      workspace_name: "W",
      name: "here",
      relay_url: "",
      relay_urls: [],
      grant_keys: null,
      peers: [{ id: "st-here", name: "here" }],
      revocations: [],
    }),
  );
  writeFileSync(join(data, "config.json"), JSON.stringify({ drive: { roots: [pinned] } }));

  const a = await launch(data, app, {
    STILLFAIL_PARTS_DOOR: "1",
    STILLFAIL_LOCAL_ADMIN: "1",
    STILLFAIL_SEARCH_WALK: "1",
    HOME: home,
    STILLFAIL_ANTHROPIC_API: "http://127.0.0.1:9",
  });
  await a.next("ready", (m) => m.ready === true);
  const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;
  const store = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  try {
    const now = Date.now();
    const hasSearchBuilder = () => {
      return childProcesses(a.child.pid!).some((row) => row.command.includes("--builder search"));
    };
    // 1. only_files (`kinds: ["file"]`) must NOT spawn `--builder search` before any DB search runs.
    assert.equal(hasSearchBuilder(), false, "no --builder search before any query");
    const onlyFiles = await parts(door, "POST", "/ask/search.query", [
      "roprobe",
      { workspace: "w1", home: true, scopes: ["write"], typist: "dev-cache" },
      { kinds: ["file"], limit: 5 },
    ]);
    assert.equal(onlyFiles.status, 200, JSON.stringify(onlyFiles.body));
    assert.equal(hasSearchBuilder(), false, "kinds=file must not spawn --builder search");

    // 2. again=1 cache hit within ASKED_AGAIN_MS: adding a new matching file must not re-walk when again=true.
    writeFileSync(join(pinned, "roprobe-later.txt"), "added after cache\n");
    const cached = await parts(door, "POST", "/ask/search.query", [
      "roprobe",
      { workspace: "w1", home: true, scopes: ["write"], typist: "dev-cache", again: true },
      { kinds: ["file"], limit: 5 },
    ]);
    assert.equal(cached.status, 200, JSON.stringify(cached.body));
    const cachedPaths = (cached.body.groups?.[0]?.hits ?? []).map((h: any) => h.path);
    assert.ok(cachedPaths.includes(join(pinned, "roprobe-pinned.txt")), JSON.stringify(cachedPaths));
    assert.equal(cachedPaths.includes(join(pinned, "roprobe-later.txt")), false, `again=1 should reuse cached file hits: ${JSON.stringify(cachedPaths)}`);

    // 3. Read-only asker via 3-arg search.query sees ONLY pinned root, never non-pinned home files.
    const roFiles = await parts(door, "POST", "/ask/search.query", [
      "roprobe",
      { workspace: "w1", home: true, scopes: [] },
      { kinds: ["file"], limit: 10 },
    ]);
    assert.equal(roFiles.status, 200, JSON.stringify(roFiles.body));
    const roPaths = (roFiles.body.groups?.[0]?.hits ?? []).map((h: any) => h.path);
    assert.ok(roPaths.includes(join(pinned, "roprobe-pinned.txt")), JSON.stringify(roPaths));
    assert.equal(roPaths.includes(join(secret, "roprobe-secret.txt")), false, `read-only asker leaked non-pinned file: ${JSON.stringify(roPaths)}`);

    // 4. Insert active & archived chats (sessions + threads) in home workspace w1 and another workspace w2.
    const addChat = (key: string, title: string, ws: string | null, at: number, archived = false) => {
      store.insertSession({ key, connect: "ember", runtime: "claude", profile: "sub", workspace: work, ws, token: `t-${key}`, title, createdAt: at, lastActiveAt: at });
      const t = store.openThreadOf("ember", "ember", key, title, "a@x", key);
      store.joinThread(t.id, key, "ember");
      if (archived) store.setArchived(key, true, "a@x");
      return t.id;
    };
    const actThread = addChat("s-act", "mbsearchreg active one", null, now - 4000, false);
    addChat("s-arch1", "mbsearchreg archived one", null, now - 3000, true);
    addChat("s-arch2", "mbsearchreg archived two", null, now - 2000, true);
    addChat("s-w2", "mbsearchreg other ws", "w2", now - 1000, false);
    const db = (store as any).db;
    store.insertMessage(newMessage(actThread, "1", "person", "a@x", "mbsearchreg msg body"));

    // 5. GET /admin-api/search passes kinds, limit, offset, archived=1 through api_routes -> search.query without dropping options.
    const adminRes = await http(door, "/admin-api/search?q=mbsearchreg&kinds=chat&archived=1&limit=1&offset=1");
    assert.equal(adminRes.status, 200, adminRes.body);
    const adminBody = JSON.parse(adminRes.body);
    assert.equal(adminBody.groups.length, 1, JSON.stringify(adminBody));
    assert.equal(adminBody.groups[0].kind, "chat", JSON.stringify(adminBody));
    assert.equal(adminBody.groups[0].hits.length, 1, JSON.stringify(adminBody));
    assert.equal(adminBody.groups[0].hits[0].archived, true, JSON.stringify(adminBody));

    // 6. Cross-workspace isolation via 3-arg search.query: w2 asker must not see w1 chats.
    const w2Res = await parts(door, "POST", "/ask/search.query", [
      "mbsearchreg",
      { workspace: "w2", home: false, scopes: ["write"] },
      { kinds: ["chat"], limit: 10 },
    ]);
    assert.equal(w2Res.status, 200, JSON.stringify(w2Res.body));
    const w2Chats = (w2Res.body.groups?.[0]?.hits ?? []).map((h: any) => h.chat);
    assert.ok(w2Chats.includes("s-w2"), JSON.stringify(w2Chats));
    assert.equal(w2Chats.includes("s-act"), false, `cross-workspace asker leaked w1 chat: ${JSON.stringify(w2Chats)}`);

    // 7. Fallback GET /parts/route/search also honors archived=1, limit, offset, kinds.
    const routeRes = await parts(door, "GET", "/route/search?q=mbsearchreg&kinds=chat&archived=1&limit=1&offset=1");
    assert.equal(routeRes.status, 200, JSON.stringify(routeRes.body));
    assert.equal(routeRes.body.groups.length, 1, JSON.stringify(routeRes.body));
    assert.equal(routeRes.body.groups[0].kind, "chat", JSON.stringify(routeRes.body));
    assert.equal(routeRes.body.groups[0].hits.length, 1, JSON.stringify(routeRes.body));
    assert.equal(routeRes.body.groups[0].hits[0].archived, true, JSON.stringify(routeRes.body));

    // 8. Message search triggers `prepare("search-scope")`, which drives `--builder search-scope` to completion.
    const msgRes = await http(door, "/admin-api/search?q=mbsearchreg&kinds=message&limit=5");
    assert.equal(msgRes.status, 200, msgRes.body);
    await within("search_scope_meta prepared by --builder search-scope", 15_000, () => {
      try {
        const row = db.prepare("SELECT threads_done, members_done FROM search_scope_meta WHERE id = 1").get() as { threads_done: number; members_done: number } | undefined;
        return row && row.threads_done === 1 && row.members_done === 1 ? row : null;
      } catch {
        return null;
      }
    });
  } finally {
    store.close();
  }
  a.tell({ op: "stop" });
  assert.equal(await a.ended, 0);

  // 9. macOS Spotlight (`mdfind`) path: without STILLFAIL_SEARCH_WALK=1 and with an empty HOME,
  // searching for a system app ("Calculator") finds `/System/Applications/Calculator.app` via Spotlight.
  if (process.platform === "darwin") {
    const spotData = fresh("p53-spot");
    const spotHome = fresh("spot-home");
    mkdirSync(join(spotData, "mesh"), { recursive: true });
    writeFileSync(
      join(spotData, "mesh", "cloud.json"),
      JSON.stringify({
        origin: "http://127.0.0.1:9",
        station: "st-spot",
        workspace: "w1",
        workspace_name: "W",
        name: "spot",
        relay_url: "",
        relay_urls: [],
        grant_keys: null,
        peers: [{ id: "st-spot", name: "spot" }],
        revocations: [],
      }),
    );
    const s = await launch(spotData, app, {
      STILLFAIL_PARTS_DOOR: "1",
      HOME: spotHome,
      STILLFAIL_ANTHROPIC_API: "http://127.0.0.1:9",
    });
    await s.next("ready", (m) => m.ready === true);
    const spotDoor = (await s.next("mcp", (m) => m.serving === "mcp")).port as number;
    const spotRes = await parts(spotDoor, "POST", "/ask/search.query", [
      "Calculator",
      { workspace: "w1", home: true, scopes: ["write"] },
      { kinds: ["file"], limit: 10 },
    ]);
    assert.equal(spotRes.status, 200, JSON.stringify(spotRes.body));
    const spotPaths = (spotRes.body.groups?.[0]?.hits ?? []).map((h: any) => h.path);
    assert.ok(
      spotPaths.some((p: string) => p.startsWith("/System/Applications/") && p.endsWith(".app")),
      `macOS Spotlight should find /System/Applications/Calculator.app with empty HOME: ${JSON.stringify(spotPaths)}`,
    );
    s.tell({ op: "stop" });
    assert.equal(await s.ended, 0);
  }
});

test("hub config includes models found by profile checks (kept on start and discovered later without config.json changes)", { skip }, async () => {
  const data = fresh("p53-found-models");
  const app = fresh("app");
  writeFileSync(join(app, "BUILD"), "9501\n");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(
    join(data, "mesh", "cloud.json"),
    JSON.stringify({
      origin: "http://127.0.0.1:9",
      station: "st-here",
      workspace: "w1",
      workspace_name: "W",
      name: "here",
      relay_url: "",
      relay_urls: [],
      grant_keys: null,
      peers: [{ id: "st-here", name: "here" }],
      revocations: [],
    }),
  );
  // Both profiles omit `models` in config.json: their runnable models come solely from profile_status checks.
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      profiles: [
        {
          id: "vertex",
          name: "Google Vertex AI",
          home: "homes/vertex",
          runtime: "agy",
          access: { kind: "api-provider", provider: "google-vertex", key: "{\"type\":\"service_account\",\"project_id\":\"p\",\"private_key\":\"k\",\"client_email\":\"a@b\"}" },
        },
        {
          id: "late",
          name: "Late Anthropic",
          home: "homes/late",
          runtime: "claude",
          access: { kind: "anthropic-api", key: "sk-ant-test" },
        },
      ],
    }),
  );
  // Seed kept check for `vertex` before the station starts; `late` starts with no check at all.
  const seed = Store.open(join(data, "stillfail.db"), join(data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  seed.setProfileCheck("vertex", { state: "ok", models: ["gemini-4-neon"], checkedAt: Date.now() });
  seed.close();

  // Local stand-in for Anthropic `/v1/models` so `late`'s check only succeeds once we enable it.
  let serveLateModels = false;
  const api = createHttpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (serveLateModels && (req.url ?? "").startsWith("/v1/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "claude-opus-4-6" }] }));
      } else {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not ready" }));
      }
    });
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", () => resolve()));
  const apiPort = (api.address() as AddressInfo).port;

  try {
    const a = await launch(data, app, {
      STILLFAIL_PARTS_DOOR: "1",
      STILLFAIL_ANTHROPIC_API: `http://127.0.0.1:${apiPort}`,
    });
    await a.next("ready", (m) => m.ready === true);
    const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;

    // Wait until P5-3 accounts are initialized.
    await within("accounts ready", 15_000, async () => {
      const r = await parts(door, "GET", "/route/profiles");
      return r.status === 200 ? r.body : null;
    });

    // 1. Hand-picked `vertex` with a model from its kept check is accepted.
    const okVertex = await parts(door, "POST", "/hub/newSession", [
      { runtime: "agy", profile: "vertex", model: "gemini-4-neon", createdBy: "u1" },
      "zh",
    ]);
    assert.equal(okVertex.status, 200, `expected vertex + gemini-4-neon to be accepted, got ${JSON.stringify(okVertex)}`);
    assert.ok(Array.isArray(okVertex.body) && typeof okVertex.body[0] === "string", JSON.stringify(okVertex.body));

    // 2. Hand-picked `vertex` with a model NOT in its kept check is still refused with station.profile.modelOff.
    const badVertex = await parts(door, "POST", "/hub/newSession", [
      { runtime: "agy", profile: "vertex", model: "gemini-4-other", createdBy: "u1" },
      "zh",
    ]);
    assert.notEqual(badVertex.status, 200, `expected vertex + gemini-4-other to be refused, got ${JSON.stringify(badVertex)}`);
    assert.match(String(badVertex.body?.error ?? ""), /「Google Vertex AI」无法运行 gemini-4-other/);

    // 3. `late` has no models yet: hand-picked with `claude-opus-4-6` is refused before its check finishes.
    const beforeCheck = await parts(door, "POST", "/hub/newSession", [
      { runtime: "claude", profile: "late", model: "claude-opus-4-6", createdBy: "u1" },
      "zh",
    ]);
    assert.notEqual(beforeCheck.status, 200, `expected late before check to be refused, got ${JSON.stringify(beforeCheck)}`);
    assert.match(String(beforeCheck.body?.error ?? ""), /「Late Anthropic」无法运行 claude-opus-4-6/);

    // 4. Check `late` without changing config.json: once check completes, hand-picked chat is accepted.
    serveLateModels = true;
    const checked = await parts(door, "POST", "/route/profiles/late/check");
    assert.equal(checked.status, 200, JSON.stringify(checked));
    assert.equal(checked.body?.state, "ok", JSON.stringify(checked.body));
    assert.deepEqual(checked.body?.models, ["claude-opus-4-6"]);

    const afterCheck = await parts(door, "POST", "/hub/newSession", [
      { runtime: "claude", profile: "late", model: "claude-opus-4-6", createdBy: "u1" },
      "zh",
    ]);
    assert.equal(afterCheck.status, 200, `expected late + claude-opus-4-6 after check to be accepted, got ${JSON.stringify(afterCheck)}`);
    assert.ok(Array.isArray(afterCheck.body) && typeof afterCheck.body[0] === "string", JSON.stringify(afterCheck.body));

    // 5. `late` with a model not returned by its check is still refused with station.profile.modelOff.
    const badLate = await parts(door, "POST", "/hub/newSession", [
      { runtime: "claude", profile: "late", model: "claude-nonexistent", createdBy: "u1" },
      "zh",
    ]);
    assert.notEqual(badLate.status, 200, `expected late + claude-nonexistent to be refused, got ${JSON.stringify(badLate)}`);
    assert.match(String(badLate.body?.error ?? ""), /「Late Anthropic」无法运行 claude-nonexistent/);

    a.tell({ op: "stop" });
    assert.equal(await a.ended, 0);
  } finally {
    api.close();
  }
});

test("borrowed google-vertex api-provider profile checks locally, writes vertex-credentials.json, and opens a session without contacting host", { skip }, async () => {
  const data = fresh("p53-borrowed-vertex");
  const app = fresh("app");
  const fakeBin = fresh("fake-agy");
  const logFile = join(data, "fake-agy.log");
  writeFileSync(join(app, "BUILD"), "9501\n");
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(
    join(data, "mesh", "cloud.json"),
    JSON.stringify({
      origin: "http://127.0.0.1:9",
      station: "st-here",
      workspace: "w1",
      workspace_name: "W",
      name: "here",
      relay_url: "",
      relay_urls: [],
      grant_keys: null,
      peers: [{ id: "st-here", name: "here" }],
      revocations: [],
    }),
  );
  const serviceKey = JSON.stringify({
    type: "service_account",
    project_id: "proj-vx",
    private_key: "k",
    client_email: "a@b",
  });
  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      profiles: [
        {
          id: "sh-vx",
          name: "Google Vertex AI",
          home: "homes/sh-vx",
          runtime: "agy",
          access: { kind: "api-provider", provider: "google-vertex", key: serviceKey },
          share: { id: "sh-vx", borrowed: true, host: "st-absent" },
        },
      ],
    }),
  );
  const fakeAgy = join(fakeBin, "agy");
  writeFileSync(
    fakeAgy,
    [
      "#!/bin/sh",
      'printf \'ARGS=%s\\nAGY_ADC_AUTH=%s\\nGOOGLE_CLOUD_PROJECT=%s\\nGOOGLE_APPLICATION_CREDENTIALS=%s\\n\' "$*" "$AGY_ADC_AUTH" "$GOOGLE_CLOUD_PROJECT" "$GOOGLE_APPLICATION_CREDENTIALS" >> "$FAKE_AGY_LOG"',
      "while IFS= read -r line; do",
      '  printf \'REQ=%s\\n\' "$line" >> "$FAKE_AGY_LOG"',
      '  id=$(printf \'%s\' "$line" | sed -E \'s/.*"id":[[:space:]]*("[^"]*"|[0-9]+).*/\\1/\')',
      '  case "$line" in',
      '    *\'"method":"initialize"\'*)',
      '      printf \'{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"authMethods":[{"id":"agent-platform"}]}}\\n\' "$id"',
      "      ;;",
      '    *\'"method":"authenticate"\'*)',
      '      printf \'{"jsonrpc":"2.0","id":%s,"result":{}}\\n\' "$id"',
      "      ;;",
      '    *\'"method":"session/new"\'*)',
      '      printf \'{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"s1","models":{"currentModelId":"gemini-4-neon","availableModels":[{"modelId":"gemini-4-neon"}]}}}\\n\' "$id"',
      "      ;;",
      "  esac",
      "done",
      "",
    ].join("\n"),
  );
  chmodSync(fakeAgy, 0o755);

  const a = await launch(data, app, {
    PATH: `${fakeBin}:${toolsPath()}`,
    FAKE_AGY_LOG: logFile,
    STILLFAIL_PARTS_DOOR: "1",
    // (the runner the native parts built: `scripts/native.ts run` tells it the test's own process alone)
    ...(process.env.STILLFAIL_RUNNER ? { STILLFAIL_RUNNER: process.env.STILLFAIL_RUNNER } : {}),
  });
  await a.next("ready", (m) => m.ready === true);
  const door = (await a.next("mcp", (m) => m.serving === "mcp")).port as number;

  await within("accounts ready", 15_000, async () => {
    const r = await parts(door, "GET", "/route/profiles");
    return r.status === 200 ? r.body : null;
  });

  const checked = await parts(door, "POST", "/route/profiles/sh-vx/check");
  assert.equal(checked.status, 200, JSON.stringify(checked));
  assert.equal(checked.body?.state, "ok", JSON.stringify(checked.body));
  assert.deepEqual(checked.body?.models, ["gemini-4-neon"]);

  const credsPath = join(data, "homes", "sh-vx", "agy", "vertex-credentials.json");
  assert.equal(existsSync(credsPath), true, `expected ${credsPath} to be written`);
  assert.equal(readFileSync(credsPath, "utf8"), serviceKey);

  const log = readFileSync(logFile, "utf8");
  assert.match(log, /AGY_ADC_AUTH=1/);
  assert.match(log, /GOOGLE_CLOUD_PROJECT=proj-vx/);
  assert.ok(log.includes(`GOOGLE_APPLICATION_CREDENTIALS=${credsPath}`), log);
  assert.match(log, /"method":"authenticate".*"methodId":"agent-platform"/);

  const opened = await parts(door, "POST", "/hub/newSession", [
    { runtime: "agy", profile: "sh-vx", model: "gemini-4-neon", createdBy: "u1" },
    "zh",
  ]);
  assert.equal(opened.status, 200, `expected sh-vx + gemini-4-neon to be accepted, got ${JSON.stringify(opened)}`);
  assert.ok(Array.isArray(opened.body) && typeof opened.body[0] === "string", JSON.stringify(opened.body));

  a.tell({ op: "stop" });
  assert.equal(await a.ended, 0);
});
