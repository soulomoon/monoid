// Black-box HTTP member-door parity tests: job log tailing & bounds
// (corresponds to station/test/jobs-logs.test.ts: GET /jobs/:id/log returns the tail of a job's
// log file bounded by `?lines=`, handles missing log files cleanly, allows viewer read access,
// returns 404 for unknown jobs, and enforces cross-workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, openSync, closeSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, http, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /jobs/:id/log tails lines with ?lines= bound, allows viewer & isolates workspaces", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1Member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const w1Viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1Member.helloReply.ok && w1Viewer.helloReply.ok && w2Owner.helloReply.ok);

    const ask = async (c: typeof w1Member, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const created = await ask(w1Member, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Logs Chat" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;

    const logDir = join(a.data, "jobs");
    mkdirSync(logDir, { recursive: true });
    const logPath = join(logDir, "j-log-1.log");
    const lines = Array.from({ length: 20 }, (_, i) => `log-entry-${i + 1}`);
    writeFileSync(logPath, lines.join("\n") + "\n");

    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const now = Date.now();
      db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, port, token, state, pgid, exit_code, started_at, ended_at, restarts, log, watch) VALUES (?, ?, ?, ?, ?, NULL, ?, 'exited', NULL, 0, ?, ?, 0, ?, 0)")
        .run("j-log-1", skey, "tail-test", "echo", a.data, "tok-j-log-1", now - 2000, now - 1000, logPath);
    } finally {
      db.close();
    }

    // 1. Tail last 3 lines -> includes log-entry-18..20, omits log-entry-1.
    const tail3 = await ask(w1Member, "GET", "/jobs/j-log-1/log?lines=3");
    assert.equal(tail3.status, 200, tail3.text);
    const body3 = typeof tail3.json?.log === "string" ? tail3.json.log : tail3.text;
    assert.ok(body3.includes("log-entry-20") && body3.includes("log-entry-18"), body3);
    assert.ok(!body3.includes("log-entry-1\n"), `should only return last 3 lines: ${body3}`);

    // 2. Viewer is allowed to read job logs.
    const tailViewer = await ask(w1Viewer, "GET", "/jobs/j-log-1/log?lines=2");
    assert.equal(tailViewer.status, 200, tailViewer.text);

    // 3. Unknown job and cross-workspace w2 return 404.
    assert.equal((await ask(w1Member, "GET", "/jobs/no-such-job/log")).status, 404);
    assert.equal((await ask(w2Owner, "GET", "/jobs/j-log-1/log")).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

const JOB_LOG_CAP = 64 * 1024 * 1024;
const JOB_LOGS_KEPT_MS = 14 * 24 * 3600_000;
const JOB_FILES_ORPHAN_MS = 3600_000;
const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };

test("blackbox HTTP: a running job's log past its cap is cut where it is and read on across the cut; long-over and gone jobs' files collected; an exit code whole or not at all; a job's group ended though it ignores TERM", { skip: skip || process.platform === "win32", timeout: 120000 }, async (t) => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  // The jobs' mv says what it found as it moved the exit code into place.
  const path = binOf("a-reply");
  const seen = join(fresh("mv"), "seen");
  rmSync(join(path, "mv"));
  writeFileSync(join(path, "mv"), `#!/bin/sh\n[ -e "$3" ] && echo "there before" >> '${seen}'\necho "aside: $(/bin/cat "$2")" >> '${seen}'\nexec /bin/mv "$@"\n`);
  chmodSync(join(path, "mv"), 0o755);
  const station = await launch(a.data, a.app, { PATH: path, FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_PARTS_DOOR: "1" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const groups: number[] = [];
  t.after(() => { for (const g of groups) try { process.kill(-g, "SIGKILL"); } catch {} });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner"));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const s = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "jobs" });
    assert.equal(s.status, 200, s.text);
    const row = (sql: string, ...args: any[]) => {
      const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try { return db.prepare(sql).get(...args) as any; } finally { db.close(); }
    };
    const token = row("SELECT token FROM sessions WHERE key = ?", s.json.key).token as string;
    const start = async (name: string, command: string) => {
      const r = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "job_start", arguments: { name, command } } }),
      });
      const j: any = await r.json();
      assert.notEqual(j.result?.isError, true, JSON.stringify(j));
      const id = JSON.parse(j.result.content[0].text).id as string;
      // (one that ends at once may have no group left to say)
      const job = await given(`${name} started`, () => { const x = row("SELECT log, pgid, state FROM jobs WHERE id = ?", id); return x && (x.pgid || x.state !== "running") ? x : null; }, station.err);
      if (job.pgid) groups.push(job.pgid);
      return { id, log: job.log as string, pgid: job.pgid as number };
    };
    const gate = () => { const f = join(fresh("gate"), "fifo"); execFileSync("mkfifo", [f]); return { wait: `read _ < '${f}'`, open: () => closeSync(openSync(f, "w")) }; };
    const upkeep = async (now: number) => {
      const r = await http(station.door, "/parts/ask/upkeep", { body: [now] });
      assert.equal(r.status, 200, r.text);
      return r.json;
    };
    const logTail = async (id: string, lines: number) => (await ask("GET", `/jobs/${id}/log?lines=${lines}`)).json;

    // 1. A running job's log past its cap is cut where it is (the same file its shell holds), and read on across the cut.
    const g1 = gate();
    const hold = gate();
    const long = await start("long", `echo first; ${g1.wait}; echo after; ${hold.wait}`);
    await given("first said", () => readFileSync(long.log, "utf8").includes("first"), station.err);
    appendFileSync(long.log, "pad\n".repeat(JOB_LOG_CAP / 4 + 16));
    const inode = statSync(long.log).ino;
    // (the parts' upkeep asks the jobs' upkeep of the sessions actor too, which cuts and collects off its thread)
    await upkeep(Date.now());
    await given("the log cut", () => statSync(long.log).size === 0 && existsSync(`${long.log}.1`), station.err);
    assert.equal(statSync(long.log).ino, inode, "the same file its shell holds");
    assert.ok(statSync(`${long.log}.1`).size <= JOB_LOG_CAP);
    assert.equal((await logTail(long.id, 2)).text, "pad\npad", "just cut: what came before is read from what it kept");
    g1.open();
    await given("after said", () => readFileSync(long.log, "utf8") === "after\n", station.err);
    assert.equal((await logTail(long.id, 3)).text, "pad\npad\nafter", "its new lines after those it kept");
    assert.equal((await logTail(long.id, 1)).text, "after");

    // 2. The files of a job long over and of one the store no longer has are collected; a gone job's file written just
    //    now and a running job's log stay; the job's record stays, its log reads as empty.
    const done = await start("done", "echo done");
    await given("done ended", () => row("SELECT state FROM jobs WHERE id = ?", done.id)?.state === "exited", station.err);
    const logs = join(a.data, "jobs", "logs");
    const exits = join(a.data, "jobs", "exit");
    const old = (Date.now() - JOB_FILES_ORPHAN_MS - 60_000) / 1000;
    for (const f of [join(logs, "ghost.log"), join(logs, "ghost.log.1"), join(exits, "ghost"), join(exits, "ghost.tmp")]) {
      writeFileSync(f, f.endsWith(".tmp") ? "" : "x");
      utimesSync(f, old, old);
    }
    writeFileSync(join(logs, "fresh.log"), "x");
    // Within its time, an ended job's log stays.
    await upkeep(Date.now());
    await given("the ghost collected", () => !existsSync(join(logs, "ghost.log")), station.err);
    assert.ok(existsSync(done.log), "an ended job's log stays within its time");
    // Its end made older than the jobs' logs are kept (the store's own record of it, as a station of weeks ago left it).
    const w = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
    try { w.prepare("UPDATE jobs SET ended_at = ended_at - ? WHERE id = ?").run(JOB_LOGS_KEPT_MS + 60_000, done.id); } finally { w.close(); }
    await upkeep(Date.now());
    await given("the long-over job's files collected", () => !existsSync(done.log) && !existsSync(join(exits, done.id)), station.err);
    assert.ok(!existsSync(join(logs, "ghost.log.1")) && !existsSync(join(exits, "ghost")) && !existsSync(join(exits, "ghost.tmp")));
    assert.ok(existsSync(join(logs, "fresh.log")), "a gone job's file written just now stays a while");
    assert.ok(existsSync(long.log), "a running job's log stays");
    const doneJob = await ask("GET", `/jobs/${done.id}`);
    assert.equal(doneJob.status, 200, doneJob.text);
    assert.equal(doneJob.json.state ?? doneJob.json.job?.state, "exited");
    assert.equal((await logTail(done.id, 10)).text, "", "its record stays, its log reads as empty");

    // 3. A job's exit code is there whole or not at all: written aside, then moved into place.
    const before = existsSync(seen) ? readFileSync(seen, "utf8") : "";
    const seven = await start("seven", "exit 7");
    await given("seven ended", () => row("SELECT state, exit_code FROM jobs WHERE id = ?", seven.id)?.exit_code === 7, station.err);
    assert.equal(readFileSync(seen, "utf8").slice(before.length), "aside: 7\n", "not there until moved, and whole as it was");

    // 4. What a job left running in its group when its shell ended is made to end, a TERM ignored too.
    const leaves = await start("leaves", `sh -c "trap '' TERM; echo up; while :; do sleep 1; done" & sleep 0.2; echo left`);
    assert.ok(leaves.pgid, "its group is said while it runs");
    await given("leaves' shell ended", () => row("SELECT state FROM jobs WHERE id = ?", leaves.id)?.state === "exited", station.err);
    await given("nothing of its group left", () => !groupAlive(leaves.pgid), station.err, 15_000);

    hold.open();
    assert.equal((await ask("POST", `/jobs/${long.id}/stop`, {})).status, 200);
  } finally {
    await ep.close();
    await station.stop();
  }
});
