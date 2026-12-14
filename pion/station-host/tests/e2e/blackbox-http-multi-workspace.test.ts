// Black-box HTTP member-door parity tests (Batch 9B): multi-workspace isolation & /mode
// (corresponds to station/test/multi-workspace.test.ts: GET /status, GET /overview, GET /sessions
// across home + joined workspaces, per-workspace role enforcement, and POST /mode manager RBAC)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { checks } from "../../../../station/test/fake-control-plane.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: multi-workspace /status, /overview, /sessions & /mode enforce workspace scoping and roles", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "HomeWS",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [
      { workspace: "w2", workspace_name: "JoinedWS-2", name: "a", peers, revocations: [] },
      { workspace: "w3", workspace_name: "JoinedWS-3", name: "a", peers, revocations: [] },
    ],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1Owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-1", email: "u1@example.com" }));
    const w2Owner = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-2", email: "u2@example.com" }));
    const w3Viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w3", eps[2]!.id(), "viewer", { sub: "u-3", email: "u3@example.com" }));
    const w3Owner = await openAdminConn(eps[3]!, a.id, at, signMemberJwt("w3", eps[3]!.id(), "owner", { sub: "u-3o", email: "u3o@example.com" }));
    assert.ok(w1Owner.helloReply.ok && w2Owner.helloReply.ok && w3Viewer.helloReply.ok && w3Owner.helloReply.ok);

    const ask = async (c: typeof w1Owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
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

    // 1. Each workspace gets its own scoped GET /status and GET /overview.
    const st1 = await ask(w1Owner, "GET", "/status");
    const st2 = await ask(w2Owner, "GET", "/status");
    assert.equal(st1.status, 200, st1.text);
    assert.equal(st2.status, 200, st2.text);

    const ov1 = await ask(w1Owner, "GET", "/overview");
    const ov2 = await ask(w2Owner, "GET", "/overview");
    assert.equal(ov1.status, 200, ov1.text);
    assert.equal(ov2.status, 200, ov2.text);

    // 2. Create sessions in w1, w2, and w3; each workspace sees ONLY its own sessions.
    const s1 = await ask(w1Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 Chat" });
    const s2 = await ask(w2Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W2 Chat" });
    const s3 = await ask(w3Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W3 Chat" });
    assert.equal(s1.status, 200, s1.text);
    assert.equal(s2.status, 200, s2.text);
    assert.equal(s3.status, 200, s3.text);

    // Viewer in w3 cannot create sessions (403) but can list w3 sessions only.
    assert.equal((await ask(w3Viewer, "POST", "/sessions", { runtime: "claude", profile: "cc" })).status, 403);
    const list1 = await ask(w1Owner, "GET", "/sessions");
    const list2 = await ask(w2Owner, "GET", "/sessions");
    const list3 = await ask(w3Viewer, "GET", "/sessions");
    assert.equal(list1.status, 200);
    assert.equal(list2.status, 200);
    assert.equal(list3.status, 200);
    assert.ok(list1.text.includes(s1.json.key) && !list1.text.includes(s2.json.key) && !list1.text.includes(s3.json.key));
    assert.ok(list2.text.includes(s2.json.key) && !list2.text.includes(s1.json.key) && !list2.text.includes(s3.json.key));
    assert.ok(list3.text.includes(s3.json.key) && !list3.text.includes(s1.json.key) && !list3.text.includes(s2.json.key));

    // 3. POST /mode validation & RBAC: viewer 403, invalid mode 400.
    assert.equal((await ask(w3Viewer, "POST", "/mode", { mode: "tasks" })).status, 403);
    assert.equal((await ask(w1Owner, "POST", "/mode", { mode: "bogus" })).status, 400);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox HTTP: multi-workspace direct session/thread/job routes deny other workspaces, /workspaces by role, revocations bind their own workspace", { skip, timeout: 90000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const joined: Array<{ workspace: string; workspace_name: string; name: string; peers: typeof peers; revocations: unknown[] }> = [
    { workspace: "w2", workspace_name: "JoinedWS-2", name: "a", peers, revocations: [] },
  ];
  const state = () => ({ workspace: "w1", workspace_name: "HomeWS", name: "a", peers, grant_keys: grantKeys, joined, revocations: [], workspaces: joined });
  const joinAsked: string[] = [];
  const pathsAsked: string[] = [];
  let joins = true;
  const p = await plane(() => state(), (path, body) => {
    pathsAsked.push(path);
    if (path !== "/v1/stations/join") return null;
    joinAsked.push(body);
    // (a plane from before several workspaces has no such route)
    return joins ? [200, { workspace: "w3", workspace_name: "Team w3", name: "a" }] : [404, { error: "not_found" }];
  });
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...state(), station: a.id, origin: p.origin }));

  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const hello = (i: number, ws: string, role: string) => openAdminConn(eps[i]!, a.id, at, signMemberJwt(ws, eps[i]!.id(), role, { sub: `u-${ws}-${role}`, email: `${ws}-${role}@example.com` }));
    const w1Owner = await hello(0, "w1", "owner");
    const w2Owner = await hello(1, "w2", "owner");
    const w1Member = await hello(2, "w1", "member");
    assert.ok(w1Owner.helloReply.ok && w2Owner.helloReply.ok && w1Member.helloReply.ok);
    const ask = async (c: typeof w1Owner, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // w1's chat, its thread and a running job of it.
    const s1 = await ask(w1Owner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "W1 Only" });
    assert.equal(s1.status, 200, s1.text);
    const key = s1.json.key as string;
    const tid = s1.json.thread.id as number;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    let token = "";
    try {
      token = (db.prepare("SELECT token FROM sessions WHERE key = ?").get(key) as { token: string }).token;
    } finally {
      db.close();
    }
    const started = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "job_start", arguments: { name: "w1-job", command: "sleep 60" } } }),
    });
    const startedJson: any = await started.json();
    assert.notEqual(startedJson.result?.isError, true, JSON.stringify(startedJson));
    const jobId = JSON.parse(startedJson.result.content[0].text).id as string;
    assert.ok(jobId, JSON.stringify(startedJson));
    assert.equal((await ask(w1Owner, "GET", `/jobs/${jobId}`)).status, 200);

    // 1. Another workspace's owner reaches none of them, by any route that names them: each is no such thing (404),
    //    read or written, and nothing of w1's changes.
    const matrix: Array<[string, string, unknown?]> = [
      ["GET", `/sessions/${key}`], ["GET", `/sessions/${key}/timeline`], ["GET", `/sessions/${key}/transcript`], ["GET", `/sessions/${key}/files`],
      ["GET", `/sessions/${key}/parts`], ["GET", `/sessions/${key}/skills`], ["GET", `/sessions/${key}/widget-state`],
      ["POST", `/sessions/${key}/title`, { title: "taken" }], ["POST", `/sessions/${key}/stop`, {}], ["POST", `/sessions/${key}/settings`, { model: "claude-opus-5-5" }],
      ["POST", `/sessions/${key}/archive`, {}], ["PUT", `/sessions/${key}/pin`, {}], ["DELETE", `/sessions/${key}/jobs`], ["DELETE", `/sessions/${key}`],
      ["GET", `/threads/${tid}`], ["GET", `/threads/${tid}/entries`], ["POST", `/threads/${tid}/messages`, { text: "from w2" }],
      ["PUT", `/threads/${tid}/title`, { title: "taken" }], ["PUT", `/threads/${tid}/read`, {}], ["PUT", `/threads/${tid}/hidden`, { hidden: true }],
      ["PUT", `/threads/${tid}/muted`, { muted: true }], ["POST", `/threads/${tid}/archive`, {}],
      ["GET", `/jobs/${jobId}`], ["GET", `/jobs/${jobId}/log`], ["POST", `/jobs/${jobId}/stop`, {}],
    ];
    for (const [method, path, body] of matrix) {
      const r = await ask(w2Owner, method, path, body);
      assert.equal(r.status, 404, `${method} ${path} from w2: ${r.status} ${r.text}`);
    }
    // Still w1's, as it was: the job runs, the chat and its title are there, no message of w2's.
    const job = await ask(w1Owner, "GET", `/jobs/${jobId}`);
    assert.equal(job.status, 200, job.text);
    assert.equal(job.json.state ?? job.json.job?.state, "running", job.text);
    const sess = await ask(w1Owner, "GET", `/sessions/${key}`);
    assert.equal(sess.status, 200, sess.text);
    assert.ok(sess.text.includes("W1 Only"), sess.text);
    const entries = await ask(w1Owner, "GET", `/threads/${tid}/entries`);
    assert.equal(entries.status, 200, entries.text);
    assert.ok(!entries.text.includes("from w2"), entries.text);
    // w2's own lists never name it.
    for (const path of ["/sessions", "/jobs"]) {
      const r = await ask(w2Owner, "GET", path);
      assert.equal(r.status, 200, r.text);
      assert.ok(!r.text.includes(key) && !r.text.includes(jobId), `${path}: ${r.text}`);
    }
    assert.equal((await ask(w1Owner, "POST", `/jobs/${jobId}/stop`, {})).status, 200);

    // 2. The workspaces the station is in are the say of the managers of any of them: they see all and may join; a
    //    member sees its own only and may not.
    const listOwner = await ask(w1Owner, "GET", "/workspaces");
    assert.equal(listOwner.status, 200, listOwner.text);
    const both = [
      { workspace: "w1", workspaceName: "HomeWS", name: "a", home: true, mode: "full" },
      { workspace: "w2", workspaceName: "JoinedWS-2", name: "a", home: false, mode: "full" },
    ];
    assert.deepEqual(listOwner.json, { workspaces: both, canJoin: true });
    assert.deepEqual((await ask(w2Owner, "GET", "/workspaces")).json, { workspaces: both, canJoin: true }, "a joined workspace's owner alike");
    assert.deepEqual((await ask(w1Member, "GET", "/workspaces")).json, { workspaces: [both[0]], canJoin: false });
    const join2 = await ask(w1Member, "POST", "/workspaces/join", { token: "join-w3" });
    assert.equal(join2.status, 403, join2.text);
    assert.deepEqual(joinAsked, [], "a member's join never reaches the plane");

    // 3. Each workspace's members are admitted with that workspace's revocations alone (the plane's revoke frames): one
    //    naming w2 refuses w2's credential of that sid and still admits w1's; one naming no workspace is the home one's;
    //    one naming a workspace the station is not in changes nothing.
    const now = Math.floor(Date.now() / 1000);
    const helloSid = async (i: number, ws: string, sid: string) =>
      (await openAdminConn(eps[i]!, a.id, at, signMemberJwt(ws, eps[i]!.id(), "owner", { sub: `u-${ws}`, email: `${ws}@example.com`, sid }))).helloReply;
    const kept = () => {
      const c = readJson(join(a.data, "mesh", "cloud.json"));
      return { home: (c?.revocations ?? []).map((r: any) => r.id), w2: (c?.joined ?? []).find((j: any) => j.workspace === "w2")?.revocations?.map((r: any) => r.id) ?? [] };
    };
    p.send({ type: "revoke", workspace: "w2", kind: "sid", id: "s1", at: now + 5 });
    await given("w2's revocation kept", () => kept().w2.includes("s1"), station.err);
    assert.deepEqual(await helloSid(3, "w2", "s1"), { error: "credential revoked" });
    assert.equal((await helloSid(4, "w1", "s1")).ok, true);
    p.send({ type: "revoke", kind: "sid", id: "s2", at: now + 5 });
    await given("the home workspace's revocation kept", () => kept().home.includes("s2"), station.err);
    assert.deepEqual(await helloSid(4, "w1", "s2"), { error: "credential revoked" });
    assert.equal((await helloSid(3, "w2", "s2")).ok, true);
    p.send({ type: "revoke", workspace: "w9", kind: "sid", id: "s3", at: now + 5 });
    p.send({ type: "revoke", workspace: "w2", kind: "sid", id: "s4", at: now + 5 });
    await given("the frames after w9's taken in", () => kept().w2.includes("s4"), station.err);
    assert.deepEqual(kept(), { home: ["s2"], w2: ["s1", "s4"] }, "a workspace the station is not in revokes nothing here");
    assert.equal((await helloSid(4, "w1", "s3")).ok, true);
    assert.equal((await helloSid(3, "w2", "s3")).ok, true);

    // 4. A manager of any workspace it is in joins it to one more (the plane's join), the home one kept first.
    const joinedNow = await ask(w2Owner, "POST", "/workspaces/join", { token: "join-w3" });
    assert.equal(joinedNow.status, 200, joinedNow.text);
    assert.deepEqual(joinedNow.json.joined, { workspace: "w3", workspaceName: "Team w3", name: "a" }, joinedNow.text);
    // The plane's join is signed by the station's own key over the provider's enroll tag (the fake plane's `verified`).
    assert.equal(joinAsked.length, 1, JSON.stringify(joinAsked));
    const joinBody = JSON.parse(joinAsked[0]!) as { token: string; station: string; signature: string };
    assert.equal(joinBody.token, "join-w3");
    assert.equal(joinBody.station, a.id);
    assert.ok(checks(a.id, `stillfail-station-enroll-v1:${p.origin}:join-w3:${a.id}`, joinBody.signature), joinAsked[0]);
    const after = readJson(join(a.data, "mesh", "cloud.json"));
    assert.equal(after.workspace, "w1");
    assert.deepEqual((after.joined ?? []).map((j: any) => j.workspace), ["w2", "w3"]);
    // Joining it again changes nothing.
    assert.equal((await ask(w1Owner, "POST", "/workspaces/join", { token: "join-w3" })).status, 200);
    assert.deepEqual((readJson(join(a.data, "mesh", "cloud.json")).joined ?? []).map((j: any) => j.workspace), ["w2", "w3"]);

    // 5. Left by the plane (the station removed from w3): gone from the file, the home one and w2 stay.
    joined.push({ workspace: "w3", workspace_name: "Team w3", name: "a", peers, revocations: [] });
    p.push();
    joined.pop();
    p.push();
    await given("w3 left", () => (readJson(join(a.data, "mesh", "cloud.json"))?.joined ?? []).every((j: any) => j.workspace !== "w3"), station.err);
    const left = readJson(join(a.data, "mesh", "cloud.json"));
    assert.equal(left.workspace, "w1");
    assert.deepEqual((left.joined ?? []).map((j: any) => j.workspace), ["w2"]);

    // 6. A plane from before several workspaces is not asked to move the station: refused saying so, nothing changed.
    joins = false;
    pathsAsked.length = 0;
    const before = JSON.stringify(readJson(join(a.data, "mesh", "cloud.json")));
    const old = await ask(w1Owner, "POST", "/workspaces/join", { token: "join-w4" });
    assert.notEqual(old.status, 200, old.text);
    assert.match(old.text, /cannot add a station to more than one workspace yet; nothing changed/);
    assert.equal(JSON.stringify(readJson(join(a.data, "mesh", "cloud.json"))), before);
    assert.ok(pathsAsked.includes("/v1/stations/join"), JSON.stringify(pathsAsked));
    assert.ok(!pathsAsked.some((x) => x.endsWith("/stations/enroll")), `the plane was asked to move the station: ${JSON.stringify(pathsAsked)}`);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

test("blackbox CLI: the installers' enroll --stay joins on a station in a workspace, and enrolls one in none or removed from its own", { skip, timeout: 60000 }, async () => {
  const asked: string[] = [];
  const p = await plane(() => ({}), (path) => {
    asked.push(path);
    if (path === "/v1/stations/join") return [200, { workspace: "w5", workspace_name: "Team w5", name: "studio" }];
    return [404, { error: "not_found" }];
  });
  const bin = process.env.STILLFAIL_MB_STATION_BIN!;
  // (run apart, never synchronously: the plane answering it is this process's)
  const enrollStay = (data: string) => new Promise<{ status: number; stdout: string; stderr: string }>((resolve) => {
    execFile(bin, ["enroll", p.origin, "join-w5", "--stay", "--json", "--data", data], { encoding: "utf8", env: { ...process.env, HOME: fresh("home") } }, (err, stdout, stderr) =>
      resolve({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }));
  });
  // In a workspace: joined, the home workspace kept first.
  const inOne = stationDir({ language: "en" });
  mkdirSync(join(inOne.data, "mesh"), { recursive: true });
  writeFileSync(join(inOne.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: inOne.id, workspace: "w1", workspace_name: "Home", name: "studio", relay_url: "", relay_urls: [], peers: [], revocations: [] }));
  const joined = await enrollStay(inOne.data);
  assert.equal(joined.status, 0, joined.stderr + joined.stdout);
  assert.deepEqual(JSON.parse(joined.stdout.trim().split("\n").at(-1)!).joined, true, joined.stdout);
  assert.deepEqual(asked, ["/v1/stations/join"]);
  const kept = JSON.parse(readFileSync(join(inOne.data, "mesh", "cloud.json"), "utf8"));
  assert.equal(kept.workspace, "w1");
  assert.deepEqual((kept.joined ?? []).map((j: any) => j.workspace), ["w5"]);
  // In none, or removed from its own: enrolled (the plane's enroll route asked), never joined.
  for (const removed of [false, true]) {
    asked.length = 0;
    const st = stationDir({ language: "en" });
    if (removed) {
      mkdirSync(join(st.data, "mesh"), { recursive: true });
      writeFileSync(join(st.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: st.id, workspace: "w1", workspace_name: "Home", name: "studio", relay_url: "", relay_urls: [], peers: [], revocations: [], removed_at: 1_790_000_000 }));
    }
    const r = await enrollStay(st.data);
    assert.notEqual(r.status, 0, "the fake plane refuses the enrollment itself");
    assert.ok(asked.length > 0 && asked.every((x) => x.endsWith("/stations/enroll")), `${removed ? "removed" : "none"}: ${JSON.stringify(asked)} ${r.stderr}`);
  }
});
