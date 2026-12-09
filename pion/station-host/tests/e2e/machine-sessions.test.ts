// The machine's own Claude Code and Codex sessions over the member door (usage.ts GET /machine-sessions, GET
// /machine-sessions/:runtime/:id; hub.ts POST /machine-sessions, lifecycle.ts `continueMachineSession`): listed and
// read from the station's HOME, one gone on with in a chat of its own (its transcript copied where the station's
// runtimes keep theirs, its chat told what it continues) that resumes it there, asked again answered with that chat.
// Under scripts/native.ts run (mesh runner), as drive-members.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("a member lists the machine's own sessions, reads one and goes on with it in a chat", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", maxNudges: 0,
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  // The machine's HOME: a Claude Code session in a folder still there, one whose folder went, a Codex one.
  const home = fresh("home");
  const project = fresh("project");
  const id = "11111111-aaaa-bbbb-cccc-000000000001";
  const goneId = "22222222-aaaa-bbbb-cccc-000000000002";
  const codexId = "0199aaaa-bbbb-cccc-dddd-eeeeffff0000";
  const projects = join(home, ".claude", "projects", "-project");
  mkdirSync(projects, { recursive: true });
  const lines = (records: object[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(join(projects, `${id}.jsonl`), lines([
    { type: "user", cwd: project, timestamp: "2026-12-01T00:00:02.000Z", message: { content: "fix the build" } },
    { type: "assistant", cwd: project, timestamp: "2026-12-01T00:00:06.000Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Fixed." }] } },
  ]));
  writeFileSync(join(projects, `${goneId}.jsonl`), lines([{ type: "user", cwd: join(project, "gone"), timestamp: "2026-12-01T00:00:01.000Z", message: { content: "elsewhere" } }]));
  const rollouts = join(home, ".codex", "sessions", "2026", "12", "01");
  mkdirSync(rollouts, { recursive: true });
  writeFileSync(join(rollouts, `rollout-2026-12-01T00-00-00-${codexId}.jsonl`), lines([
    { type: "session_meta", payload: { id: codexId, cwd: project } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hello codex" }] } },
  ]));

  const out = fresh("out");
  const station = await launch(a.data, a.app, { HOME: home, PATH: binOf("machine"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const member = (await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "member"))).conn;
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(member, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const one = <T>(sql: string, ...args: (string | number)[]): T | undefined => {
      const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      try { return d.prepare(sql).get(...args) as T | undefined; } finally { d.close(); }
    };

    // Listed, none gone on with yet; one read, its latest words as asked.
    const listed = await ask("GET", "/machine-sessions");
    assert.equal(listed.status, 200, listed.text);
    const byId = Object.fromEntries(listed.json.sessions.map((s: any) => [s.id, s]));
    assert.deepEqual(Object.keys(byId).sort(), [codexId, id, goneId].sort());
    assert.equal(byId[id].runtime, "claude");
    assert.equal(byId[id].cwd, project);
    assert.equal(byId[id].session, null);
    assert.equal(byId[codexId].runtime, "codex");
    assert.equal(byId[id].path, undefined, "its path is not said");
    const shown = await ask("GET", `/machine-sessions/claude/${id}?limit=1`);
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.json.session.id, id);
    assert.equal((await ask("GET", "/machine-sessions/claude/nope")).status, 404);

    // Refused as Node refuses: a runtime of none, a session the machine has not, a folder gone, no profile of Codex.
    assert.deepEqual((await ask("POST", "/machine-sessions", { runtime: "x", id })).json, { error: "runtime must be claude, codex or dsh", errorCode: { key: "station.admin.badRuntime" } });
    const missing = await ask("POST", "/machine-sessions", { runtime: "claude", id: "nope" });
    assert.deepEqual([missing.status, missing.json], [404, { error: "No such local session: nope", errorCode: { key: "station.admin.noLocalSession", args: { id: "nope" } } }]);
    const gone = await ask("POST", "/machine-sessions", { runtime: "claude", id: goneId });
    assert.deepEqual([gone.status, gone.json], [400, { error: `Its original directory ${join(project, "gone")} no longer exists`, errorCode: { key: "station.session.cwdGone", args: { cwd: join(project, "gone") } } }]);
    const codex = await ask("POST", "/machine-sessions", { runtime: "codex", id: codexId });
    assert.deepEqual([codex.status, codex.json], [400, { error: "No Profile can run Codex", errorCode: { key: "station.session.noProfile", args: { runtime: "Codex" } } }]);
    assert.equal(one<{ n: number }>("SELECT COUNT(*) AS n FROM sessions")?.n, 0, "nothing made of a refusal");

    // Gone on with: a chat of its own on its folder and its runtime's conversation, named as the machine named it.
    const made = await ask("POST", "/machine-sessions", { runtime: "claude", id });
    assert.equal(made.status, 200, made.text);
    assert.deepEqual(Object.keys(made.json), ["key", "thread"]);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    const row = one<any>("SELECT runtime, profile, profile_pinned, model, cwd, runtime_session_id, title, created_by, ws FROM sessions WHERE key = ?", key);
    assert.deepEqual({ ...row }, { runtime: "claude", profile: "p", profile_pinned: 0, model: "claude-opus-5-5", cwd: project, runtime_session_id: id, title: "fix the build", created_by: "lin@example.com", ws: null });
    assert.equal(one<{ home: string }>("SELECT home FROM threads WHERE id = ?", thread)?.home, key, "its own chat");
    const copy = join(a.data, "transcripts", "claude", "-project", `${id}.jsonl`);
    assert.equal(readFileSync(copy, "utf8"), readFileSync(join(projects, `${id}.jsonl`), "utf8"), "its transcript copied where the station's runtimes keep theirs");
    assert.ok(!existsSync(`${copy}.part`));
    const notice = one<{ n: number; text: string; notice: string }>("SELECT n, text, notice FROM entries WHERE thread = ? AND author_kind = 'station'", thread)!;
    const code = JSON.parse(notice.notice);
    assert.equal(code.key, "station.session.continued");
    const claudeDetail = await ask("GET", `/machine-sessions/claude/${id}`);
    assert.equal(claudeDetail.status, 200, claudeDetail.text);
    const claudeLast = (claudeDetail.json.total ?? claudeDetail.json.entries?.length ?? 0) - 1;
    assert.ok(claudeLast >= 0, `expected non-empty claude timeline, got ${claudeDetail.text}`);
    assert.equal(code.args.link, `?history=${key}&entry=${claudeLast}`);
    assert.deepEqual([code.args.runtime, code.args.cwd], ["Claude Code", project]);
    assert.equal(notice.text, `Continues the local Claude Code session in ${project} · [View earlier conversation](${code.args.link})`);
    assert.equal(one<{ n: number }>("SELECT n FROM reads WHERE viewer = 'lin@example.com' AND thread = ?", thread)?.n, notice.n, "read to there by who made it");

    // Asked again: the chat going on with it; listed with it.
    const again = await ask("POST", "/machine-sessions", { runtime: "claude", id });
    assert.deepEqual([again.status, again.json.key, again.json.thread.id], [200, key, thread]);
    assert.equal((await ask("GET", "/machine-sessions")).json.sessions.find((s: any) => s.id === id)?.session, key);

    // Its first message goes on in the machine's conversation.
    assert.equal((await ask("POST", `/threads/${thread}/messages`, { text: "go on" })).status, 200);
    await given("resumed", () => existsSync(join(out, "started")) && readFileSync(join(out, "started"), "utf8").includes(`a resume ${id}`), station.err);
  } finally {
    ep.close();
  }
});

test("machine-sessions enforces read-only and workspace boundaries, copies Codex rollouts, unarchives continued chats and imports agy in-process", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en", maxNudges: 0,
    profiles: [
      { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "cx", name: "cx", runtime: "codex", home: "homes/cx", access: { kind: "openai-api", key: "sk-openai-fixture-key" }, models: ["gpt-6.2-astra"] },
      { id: "ag", name: "ag", runtime: "agy", home: "homes/ag", access: { kind: "subscription" }, models: ["gemini-4-neon"] },
    ],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const home = fresh("home2");
  const project = fresh("project2");
  const claudeId = "33333333-aaaa-bbbb-cccc-000000000003";
  const codexId = "0199bbbb-bbbb-cccc-dddd-eeeeffff0001";
  const otherCodexId = "0199cccc-bbbb-cccc-dddd-eeeeffff0002";
  const agyId = "44444444-5555-6666-7777-888888888888";
  const lines = (records: object[]) => records.map((r) => JSON.stringify(r)).join("\n") + "\n";

  // Claude session
  const projects = join(home, ".claude", "projects", "-project2");
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, `${claudeId}.jsonl`), lines([
    { type: "user", cwd: project, timestamp: "2026-12-01T00:00:02.000Z", message: { content: "joined chat" } },
    { type: "assistant", cwd: project, timestamp: "2026-12-01T00:00:06.000Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] } },
  ]));

  // Codex multi-rollout session + unrelated rollout
  const r1 = join(home, ".codex", "sessions", "2026", "12", "01");
  const r2 = join(home, ".codex", "sessions", "2026", "12", "02");
  mkdirSync(r1, { recursive: true });
  mkdirSync(r2, { recursive: true });
  writeFileSync(join(r1, `rollout-2026-12-01T00-00-00-${codexId}.jsonl`), lines([
    { type: "session_meta", payload: { id: codexId, cwd: project } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "codex primary" }] } },
  ]));
  writeFileSync(join(r2, `rollout-2026-12-02T00-00-00-${codexId}_2.jsonl`), lines([
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "codex sibling" }] } },
  ]));
  writeFileSync(join(r2, `rollout-2026-12-02T01-00-00-${otherCodexId}.jsonl`), lines([
    { type: "session_meta", payload: { id: otherCodexId, cwd: project } },
  ]));

  // Antigravity CLI native SQLite DB + transcript.jsonl
  const agyCli = join(home, ".gemini", "antigravity-cli");
  mkdirSync(join(agyCli, "conversations"), { recursive: true });
  const agyDb = new DatabaseSync(join(agyCli, "conversations", `${agyId}.db`), { timeout: 5000 });
  agyDb.exec(`CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT, title TEXT, created_at TEXT, updated_at TEXT);
    INSERT INTO trajectory_meta VALUES ('${agyId}', '${agyId}', 'agy local chat', '2026-12-05T05:00:00.000Z', '2026-12-05T05:01:00.000Z');`);
  agyDb.close();
  const agyLogDir = join(agyCli, "brain", agyId, ".system_generated", "logs");
  mkdirSync(agyLogDir, { recursive: true });
  writeFileSync(join(agyLogDir, "transcript.jsonl"), lines([
    { type: "USER_INPUT", content: "<USER_REQUEST>import me from agy</USER_REQUEST>", created_at: "2026-12-05T05:00:00.000Z" },
    { type: "PLANNER_RESPONSE", content: "imported ok", created_at: "2026-12-05T05:00:05.000Z" },
  ]));

  const out = fresh("out2");
  const station = await launch(a.data, a.app, { HOME: home, PATH: binOf("machine"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const openAs = async (ep: any, ws: string, role: string, email: string) => {
      const opened = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt(ws, ep.id(), role, { sub: `user-${role}-${ws}`, email }));
      assert.ok(opened.helloReply.ok, JSON.stringify(opened.helloReply));
      const conn = opened.conn;
      return async (method: string, path: string, body?: unknown) => {
        const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
        const r = await adminRaw(conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
        const text = r.body.toString("utf8");
        let json: any = null;
        try { json = JSON.parse(text); } catch {}
        return { status: r.status, text, json };
      };
    };
    const one = <T>(sql: string, ...args: (string | number)[]): T | undefined => {
      const d = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
      try { return d.prepare(sql).get(...args) as T | undefined; } finally { d.close(); }
    };

    const askOwner = await openAs(eps[0]!, "w1", "owner", "owner@example.com");
    const askReadOnly = await openAs(eps[1]!, "w1", "viewer", "ro@example.com");
    const askJoined = await openAs(eps[2]!, "w2", "owner", "joined@example.com");

    // 1. Read-only member can list (200) but cannot continue (403).
    assert.equal((await askReadOnly("GET", "/machine-sessions")).status, 200);
    assert.equal((await askReadOnly("POST", "/machine-sessions", { runtime: "claude", id: claudeId })).status, 403);

    // 2. Joined workspace owner cannot see or import agy, and continuing Claude stores ws = 'w2'.
    const joinedList = await askJoined("GET", "/machine-sessions");
    assert.equal(joinedList.status, 200);
    assert.ok(!joinedList.json.sessions.some((s: any) => s.runtime === "agy"), "agy hidden from non-home owner");
    assert.equal((await askJoined("POST", "/machine-sessions", { runtime: "agy", id: agyId })).status, 404);
    const joinedMade = await askJoined("POST", "/machine-sessions", { runtime: "claude", id: claudeId });
    assert.equal(joinedMade.status, 200, joinedMade.text);
    const joinedKey = joinedMade.json.key as string;
    assert.equal(one<{ ws: string }>("SELECT ws FROM sessions WHERE key = ?", joinedKey)?.ws, "w2");

    // 2b. Cross-workspace GET list and detail must NOT leak another workspace's station session key.
    assert.equal((await askJoined("GET", "/machine-sessions")).json.sessions.find((s: any) => s.id === claudeId)?.session, joinedKey);
    assert.equal((await askJoined("GET", `/machine-sessions/claude/${claudeId}`)).json.session.session, joinedKey);
    assert.equal((await askOwner("GET", "/machine-sessions")).json.sessions.find((s: any) => s.id === claudeId)?.session, null);
    assert.equal((await askOwner("GET", `/machine-sessions/claude/${claudeId}`)).json.session.session, null);

    // 3. Archiving the continued session and calling POST /machine-sessions again unarchives it.
    assert.equal((await askJoined("POST", `/sessions/${encodeURIComponent(joinedKey)}/archive`)).status, 200);
    assert.ok(one<{ archived_at: number | null }>("SELECT archived_at FROM sessions WHERE key = ?", joinedKey)?.archived_at !== null);
    // Home owner must NOT unarchive w2's session.
    const crossRetry = await askOwner("POST", "/machine-sessions", { runtime: "claude", id: claudeId });
    assert.equal(crossRetry.status, 404);
    assert.ok(one<{ archived_at: number | null }>("SELECT archived_at FROM sessions WHERE key = ?", joinedKey)?.archived_at !== null);
    // Joined workspace owner unarchives it on repeat POST.
    const joinedAgain = await askJoined("POST", "/machine-sessions", { runtime: "claude", id: claudeId });
    assert.equal(joinedAgain.status, 200, joinedAgain.text);
    assert.equal(joinedAgain.json.key, joinedKey);
    assert.equal(one<{ archived_at: number | null }>("SELECT archived_at FROM sessions WHERE key = ?", joinedKey)?.archived_at, null);

    // 4. Codex multi-rollout E2E copy + exact last timeline entry link.
    const codexMade = await askOwner("POST", "/machine-sessions", { runtime: "codex", id: codexId });
    assert.equal(codexMade.status, 200, codexMade.text);
    const codexKey = codexMade.json.key as string;
    const codexThread = codexMade.json.thread.id as number;
    const codexNotice = one<{ text: string; notice: string }>("SELECT text, notice FROM entries WHERE thread = ? AND author_kind = 'station'", codexThread)!;
    const codexCode = JSON.parse(codexNotice.notice);
    assert.equal(codexCode.key, "station.session.continued");
    const codexDetail = await askOwner("GET", `/machine-sessions/codex/${codexId}`);
    assert.equal(codexDetail.status, 200, codexDetail.text);
    const codexLast = (codexDetail.json.total ?? codexDetail.json.entries?.length ?? 0) - 1;
    assert.ok(codexLast >= 0, `expected non-empty codex timeline, got ${codexDetail.text}`);
    assert.equal(codexCode.args.link, `?history=${codexKey}&entry=${codexLast}`);
    assert.ok(existsSync(join(a.data, "transcripts", "codex", "2026", "12", "01", `rollout-2026-12-01T00-00-00-${codexId}.jsonl`)));
    assert.ok(existsSync(join(a.data, "transcripts", "codex", "2026", "12", "02", `rollout-2026-12-02T00-00-00-${codexId}_2.jsonl`)));
    assert.ok(!existsSync(join(a.data, "transcripts", "codex", "2026", "12", "02", `rollout-2026-12-02T01-00-00-${otherCodexId}.jsonl`)));

    // 5. Home workspace owner lists, previews and concurrently imports Antigravity CLI conversation in-process (zero 501).
    const ownerList = await askOwner("GET", "/machine-sessions");
    assert.equal(ownerList.status, 200);
    assert.ok(ownerList.json.sessions.some((s: any) => s.runtime === "agy" && s.id === agyId), "home owner sees agy session");
    assert.equal((await askOwner("GET", `/machine-sessions/agy/${agyId}`)).status, 200);
    const [agyMade, agyConcurrent] = await Promise.all([
      askOwner("POST", "/machine-sessions", { runtime: "agy", id: agyId }),
      askOwner("POST", "/machine-sessions", { runtime: "agy", id: agyId }),
    ]);
    assert.equal(agyMade.status, 200, agyMade.text);
    assert.equal(agyConcurrent.status, 200, agyConcurrent.text);
    assert.equal(agyConcurrent.json.key, agyMade.json.key);
    assert.equal(agyConcurrent.json.thread.id, agyMade.json.thread.id);
    const agyKey = agyMade.json.key as string;
    const agyThread = agyMade.json.thread.id as number;
    const agyNotice = one<{ notice: string }>("SELECT notice FROM entries WHERE thread = ? AND author_kind = 'station'", agyThread)!;
    assert.equal(JSON.parse(agyNotice.notice).key, "station.session.imported");
    const pubDb = join(a.data, "homes", "ag", "agy", ".gemini", "antigravity-cli", "conversations", `${agyId}.db`);
    const pubLog = join(a.data, "homes", "ag", "agy", "sessions", `${agyId}.jsonl`);
    assert.ok(existsSync(pubDb), "agy native db published");
    assert.ok(existsSync(pubLog), "agy history jsonl published");
    assert.ok(readFileSync(pubLog, "utf8").includes("import me from agy"));
    const convDir = join(a.data, "homes", "ag", "agy", ".gemini", "antigravity-cli", "conversations");
    const histDir = join(a.data, "homes", "ag", "agy", "sessions");
    const stagePrefix = `.machine-import-${agyId}`;
    await given("agy staging dirs cleaned on worker", () =>
      !readdirSync(convDir).some((n) => n === stagePrefix || n.startsWith(stagePrefix + "-")) &&
      !readdirSync(histDir).some((n) => n === stagePrefix || n.startsWith(stagePrefix + "-")),
      station.err,
    );
    const agyAgain = await askOwner("POST", "/machine-sessions", { runtime: "agy", id: agyId });
    assert.deepEqual([agyAgain.status, agyAgain.json.key, agyAgain.json.thread.id], [200, agyKey, agyThread]);
  } finally {
    for (const e of eps) e.close();
  }
});
