// Real-process E2E for Track Parity-6B Slice 2:
// - 10 remaining /profiles/* member routes (CRUD, priorities, machine, pace, fusion, login GET/DELETE, move)
// - 6 residual local-admin -> member door routes (GET /host, POST /jobs/:p/stop, GET /search, POST /station/restart, POST /station/cloud-origin, GET /skills)
// - Strict read-only (403), non-manager (403), and cross-workspace isolation
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { adminCall, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { binOf, fresh, given, launch, plane, readJson, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const json = (o: unknown) => Buffer.from(JSON.stringify(o));
const baseProfile = { id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] };
const subProfile = { id: "subp", name: "Sub", runtime: "claude", home: "homes/subp", access: { kind: "subscription" }, models: ["claude-opus-5-5"] };
const w1OnlyProfile = { id: "w1only", name: "W1Only", runtime: "claude", home: "homes/w1only", withheld: ["w2"], access: { kind: "anthropic-api", key: "sk-ant-w1-secret-never-leak" }, models: ["claude-opus-5-5"] };

test("Slice 2 parity: 11 /profiles/* member routes and 6 residual member routes with strict permissions", { skip, timeout: 120_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [baseProfile, subProfile, w1OnlyProfile], connects: [] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const joined = [{ workspace: "w2", workspace_name: "Other", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], revocations: [] }];
  const p = await plane(() => ({ workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys, joined, workspaces: joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(
    join(a.data, "mesh", "cloud.json"),
    JSON.stringify({ origin: p.origin, station: a.id, relay_url: "", relay_urls: [], revocations: [], workspace: "w1", workspace_name: "Team", name: "a", peers, grant_keys: grantKeys, joined }),
  );
  const sa = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out-s2"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bind = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [epOwner, epMember, epViewer, epW2] = [await bind(), await bind(), await bind(), await bind()];
  const detail = () => sa.err();
  try {
    const pa = await given("A's mesh", () => sa.meshPort(), detail);
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, detail);

    const owner = (await openAdminConn(epOwner, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epOwner.id(), "owner", { sub: "u_alice", email: "alice@example.com" }))).conn;
    const member = (await openAdminConn(epMember, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epMember.id(), "member", { sub: "u_bob", email: "bob@example.com" }))).conn;
    const viewer = (await openAdminConn(epViewer, a.id, `127.0.0.1:${pa}`, signMemberJwt("w1", epViewer.id(), "viewer", { sub: "u_view", email: "view@example.com" }))).conn;
    const w2Owner = (await openAdminConn(epW2, a.id, `127.0.0.1:${pa}`, signMemberJwt("w2", epW2.id(), "owner", { sub: "u_carol", email: "carol@example.com" }))).conn;

    const call = async (conn: Connection, method: string, path: string, body?: unknown) => {
      const r = await adminCall(conn, method, path, body === undefined ? {} : { "content-type": "application/json" }, body === undefined ? undefined : json(body));
      return { status: r.status, body: r.body, json: (() => { try { return JSON.parse(r.body); } catch { return null; } })() };
    };

    // 1. Remaining /profiles/* member routes (P1-1..P1-5, P2-2, P2-3)
    assert.equal((await call(viewer, "POST", "/profiles", { runtime: "claude", name: "x", access: { kind: "env" } })).status, 403);
    // P1-4 R3: non-manager cannot set enabled/withheld/workspaces on POST /profiles (403).
    assert.equal((await call(member, "POST", "/profiles", { runtime: "claude", name: "No", withheld: ["w2"], access: { kind: "env" } })).status, 403, "non-manager POST /profiles with withheld 403");
    assert.equal((await call(member, "POST", "/profiles", { runtime: "claude", name: "No", enabled: false, access: { kind: "env" } })).status, 403, "non-manager POST /profiles with enabled 403");
    // P1-1 & P1-3: missing key for anthropic-api rejected 400; valid env profile created 200 with {id, overview} (P2-2).
    assert.equal((await call(owner, "POST", "/profiles", { access: { kind: "anthropic-api" } })).status, 400);
    const created = await call(owner, "POST", "/profiles", { runtime: "claude", name: "Keyed Team", access: { kind: "env" } });
    assert.equal(created.status, 200, created.body);
    const pid = created.json.id as string;
    assert.ok(pid && created.json.overview && Array.isArray(created.json.overview.profiles), `expected {id, overview}: ${created.body}`);
    // P0 R4: POST /profiles overview MUST be workspace-filtered and MUST NEVER leak raw access.key secrets!
    assert.ok(!created.body.includes("sk-ant-fixture-key"), `P0 leak: baseProfile key leaked in POST /profiles response: ${created.body}`);
    assert.ok(!created.body.includes("sk-ant-w1-secret-never-leak"), `P0 leak: w1OnlyProfile key leaked in POST /profiles response: ${created.body}`);
    const w2Created = await call(w2Owner, "POST", "/profiles", { runtime: "claude", name: "W2 Team", access: { kind: "env" } });
    assert.equal(w2Created.status, 200, w2Created.body);
    assert.ok(!w2Created.body.includes("sk-ant-fixture-key") && !w2Created.body.includes("sk-ant-w1-secret-never-leak"), `P0 leak in w2 POST /profiles: ${w2Created.body}`);
    const w1onlyInW2 = w2Created.json.overview.profiles.find((x: { id?: string }) => x.id === "w1only");
    assert.ok(!w1onlyInW2 || (w1onlyInW2.serves === false && !String(w1onlyInW2.access?.key ?? "").includes("never-leak")), `P0 leak: w1only in w2 overview must not serve w2 or leak key: ${w2Created.body}`);
    assert.equal((await call(owner, "DELETE", `/profiles/${w2Created.json.id}`)).status, 200);

    // P1-1: regular writable member cannot toggle enabled/workspaces/withheld (403); both workspaces+withheld rejected 400.
    assert.equal((await call(viewer, "PUT", `/profiles/${pid}`, { name: "No" })).status, 403);
    assert.equal((await call(member, "PUT", `/profiles/${pid}`, { enabled: false })).status, 403, "non-manager enabled 403");
    assert.equal((await call(member, "PUT", `/profiles/${pid}`, { withheld: ["w2"] })).status, 403, "non-manager withheld 403");
    assert.equal((await call(owner, "PUT", `/profiles/${pid}`, { workspaces: ["w1"], withheld: ["w2"] })).status, 400, "both workspaces and withheld 400");
    const edited = await call(owner, "PUT", `/profiles/${pid}`, { name: "Keyed Updated", priority: 5 });
    assert.equal(edited.status, 200, edited.body);
    // (accounts/index.ts `putProfile`: an id config.json lacks, given no runtime or access, is no profile to make)
    assert.equal((await call(owner, "PUT", "/profiles/no-such", { name: "X" })).status, 400);
    // Per-profile disabledModels toggle does not affect sibling profiles (`accounts-routes.test.ts:2850`).
    const dm1 = await call(owner, "PUT", `/profiles/${pid}`, { disabledModels: ["claude-opus-5-5"] });
    assert.equal(dm1.status, 200, dm1.body);
    const cfgAfterDm = readJson(join(a.data, "config.json"));
    const pEdited = (cfgAfterDm?.profiles ?? []).find((x: any) => x.id === pid);
    const pSibling = (cfgAfterDm?.profiles ?? []).find((x: any) => x.id === "p");
    assert.deepEqual(pEdited?.disabledModels, ["claude-opus-5-5"], `disabledModels persisted: ${JSON.stringify(pEdited)}`);
    assert.equal(pSibling?.disabledModels, undefined, "sibling profile disabledModels untouched");
    const dmClear = await call(owner, "PUT", `/profiles/${pid}`, { disabledModels: [] });
    assert.equal(dmClear.status, 200, dmClear.body);

    // P2-2: priorities support null to clear, reject negative and fractional numbers.
    assert.equal((await call(viewer, "PUT", "/profiles/priorities", { priorities: { [pid]: 1 } })).status, 403);
    assert.equal((await call(owner, "PUT", "/profiles/priorities", { priorities: { [pid]: -1 } })).status, 400, "negative priority 400");
    assert.equal((await call(owner, "PUT", "/profiles/priorities", { priorities: { [pid]: 1.5 } })).status, 400, "fractional priority 400");
    assert.equal((await call(owner, "PUT", "/profiles/priorities", { priorities: { [pid]: 2 } })).status, 200);
    assert.equal((await call(owner, "PUT", "/profiles/priorities", { priorities: { [pid]: null } })).status, 200, "null clears priority");

    // P1-4 & P2 R5: POST /profiles/machine verifies real machine login and rejects `enabled` just like PUT.
    assert.equal((await call(viewer, "POST", "/profiles/machine", { runtime: "claude" })).status, 403);
    assert.equal((await call(owner, "POST", "/profiles/machine", { runtime: "claude", enabled: false })).status, 400, "machine profile cannot be created paused");
    assert.equal((await call(owner, "POST", "/profiles/machine", { runtime: "bogus" })).status, 400);
    const mach = await call(owner, "POST", "/profiles/machine", { runtime: "claude" });
    assert.ok(mach.status === 400 || mach.status === 200, `expected verified 400 or 200 from machine login probe, got ${mach.status}: ${mach.body}`);

    // P1-5: GET /profiles/pace v1 + v2 + sinceRev unchanged.
    const pace = await call(owner, "GET", "/profiles/pace");
    assert.equal(pace.status, 200, pace.body);
    assert.ok(pace.json.profiles && Array.isArray(pace.json.speedHours) && Array.isArray(pace.json.speedQuarters), pace.body);
    const paceV2 = await call(owner, "GET", "/profiles/pace?v=2");
    assert.equal(paceV2.status, 200, paceV2.body);
    assert.match(paceV2.json.rev, /^[0-9a-f]{16}\.[0-9a-f]{80}\.(?:[0-9a-f]{16})*$/, paceV2.body);
    const paceUnchanged = await call(owner, "GET", `/profiles/pace?v=2&sinceRev=${paceV2.json.rev}`);
    assert.equal(paceUnchanged.status, 200, paceUnchanged.body);
    assert.equal(paceUnchanged.json.unchanged, true, paceUnchanged.body);

    const fusion = await call(owner, "GET", `/profiles/${pid}/fusion`);
    assert.equal(fusion.status, 200, fusion.body);
    assert.equal(fusion.json.fusion, null);
    assert.equal((await call(owner, "GET", "/profiles/no-such/fusion")).status, 404);

    // P1-2 & P1-3 R3: Active subscription profile login lifecycle + full read-only/cross-workspace isolation!
    const loginStart = await call(owner, "POST", "/profiles/subp/login");
    assert.equal(loginStart.status, 200, loginStart.body);
    assert.ok(loginStart.json.job && loginStart.json.job.runtime === "claude", loginStart.body);
    const loginGetActive = await call(owner, "GET", "/profiles/subp/login");
    assert.equal(loginGetActive.status, 200, loginGetActive.body);
    assert.ok(loginGetActive.json.job && loginGetActive.json.job.runtime === "claude", `expected active login job: ${loginGetActive.body}`);
    // Read-only viewer and cross-workspace w2Owner must NOT see or mutate the active login job!
    assert.equal((await call(viewer, "GET", "/profiles/subp/login")).json.job, null, "read-only viewer must not see active login");
    assert.equal((await call(w2Owner, "GET", "/profiles/subp/login")).json.job, null, "cross-workspace viewer must not see w1 login");
    assert.equal((await call(w2Owner, "POST", "/profiles/subp/login")).status, 403, "cross-workspace POST login must 403");
    assert.equal((await call(w2Owner, "POST", "/profiles/subp/login-code", { code: "1234" })).status, 403, "cross-workspace POST login-code must 403");
    assert.equal((await call(w2Owner, "DELETE", "/profiles/subp/login")).status, 403, "cross-workspace DELETE login must 403");
    assert.equal((await call(viewer, "DELETE", "/profiles/subp/login")).status, 403);
    assert.equal((await call(owner, "DELETE", "/profiles/subp/login")).status, 200);
    const loginAfterDel = await call(owner, "GET", "/profiles/subp/login");
    assert.equal(loginAfterDel.status, 200, loginAfterDel.body);
    assert.equal(loginAfterDel.json.job, null, `expected cancelled login job to be null: ${loginAfterDel.body}`);

    assert.equal((await call(member, "POST", `/profiles/${pid}/move`, { station: a.id })).status, 403, "non-manager move 403");
    assert.equal((await call(owner, "POST", `/profiles/${pid}/move`, { station: "not-hex" })).status, 400);
    assert.equal((await call(owner, "POST", "/profiles/no-such/move", { station: a.id })).status, 404);

    assert.equal((await call(viewer, "DELETE", `/profiles/${pid}`)).status, 403);
    assert.equal((await call(owner, "DELETE", `/profiles/${pid}`)).status, 200);
    // (gone: Node's deleteProfile refuses it 400 through accounts/index.ts `save`)
    assert.equal((await call(owner, "DELETE", `/profiles/${pid}`)).status, 400);

    // 2. Residual local-admin -> member door routes + permission & workspace isolation
    // P2-1: GET /host returns real non-zero memTotalBytes via native sampler off actor.
    const host = await call(owner, "GET", "/host");
    assert.equal(host.status, 200, host.body);
    assert.ok(typeof host.json.hostname === "string" && host.json.cpus >= 1 && host.json.memTotalBytes > 0, host.body);

    const skills = await call(owner, "GET", "/skills");
    assert.equal(skills.status, 200, skills.body);

    // Create a w1 session and seed a job on it to verify /search and /jobs/:p/stop workspace isolation.
    const made = await call(owner, "POST", "/sessions", { runtime: "claude", profile: "p", title: "UniqueSearchToken99" });
    assert.equal(made.status, 200, made.body);
    const key = made.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    db.prepare("INSERT INTO jobs (id, session_key, name, command, cwd, token, state, started_at, log) VALUES (?, ?, 'bg', 'sleep 60', '/tmp', 'jtok-s2', 'running', ?, '/tmp/none.log')").run("job_w1_s2", key, Date.now());
    db.close();

    // P1-8: GET /search restricts member kinds to chat/message/job/file; disallowed kinds return empty groups.
    const searchW1 = await call(owner, "GET", "/search?q=UniqueSearchToken99");
    assert.equal(searchW1.status, 200, searchW1.body);
    assert.ok(searchW1.body.includes("UniqueSearchToken99"), searchW1.body);
    const searchDisallowed = await call(owner, "GET", "/search?q=UniqueSearchToken99&kinds=history,skill,memory,profile");
    assert.equal(searchDisallowed.status, 200, searchDisallowed.body);
    assert.deepEqual(searchDisallowed.json.groups, [], `disallowed kinds must return empty groups: ${searchDisallowed.body}`);
    const searchW2 = await call(w2Owner, "GET", "/search?q=UniqueSearchToken99");
    assert.equal(searchW2.status, 200, searchW2.body);
    assert.ok(!searchW2.body.includes("UniqueSearchToken99"), `w2 must not see w1 chat in /search: ${searchW2.body}`);

    assert.equal((await call(viewer, "POST", "/jobs/job_w1_s2/stop")).status, 403, "viewer stop job 403");
    assert.equal((await call(w2Owner, "POST", "/jobs/job_w1_s2/stop")).status, 404, "w2 cannot stop w1 job");
    assert.equal((await call(owner, "POST", "/jobs/no-such-job/stop")).status, 404);

    assert.equal((await call(viewer, "POST", "/station/restart")).status, 403, "viewer restart 403");
    assert.equal((await call(member, "POST", "/station/restart")).status, 403, "member restart 403");
    assert.equal((await call(w2Owner, "POST", "/station/restart")).status, 403, "joined ws owner restart 403");
    assert.equal((await call(owner, "POST", "/station/restart")).status, 202, "home owner restart via production launcher control_fd returns 202");

    assert.equal((await call(viewer, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 403);
    assert.equal((await call(w2Owner, "POST", "/station/cloud-origin", { origin: "https://app.monoid.build" })).status, 403);
    assert.equal((await call(owner, "POST", "/station/cloud-origin", { origin: "https://evil.example" })).status, 400);
  } finally {
    await epOwner.close().catch(() => {});
    await epMember.close().catch(() => {});
    await epViewer.close().catch(() => {});
    await epW2.close().catch(() => {});
    await sa.stop().catch(() => {});
  }
});
