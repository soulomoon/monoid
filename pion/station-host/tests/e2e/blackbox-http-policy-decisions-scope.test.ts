// Black-box HTTP member-door parity tests (Batch 9C): archive policy & decisions workspace scope
// (corresponds to station/test/policy-decisions-scope.test.ts: PUT /automatic-decisions/policy
// persists workspace-scoped policy isolated between w1 and w2, rejects invalid policies with 400,
// enforces manager 403 RBAC, and POST /automatic-decisions/refresh & /review obey workspace scope)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /automatic-decisions/policy isolates w1 vs w2 policies, enforces manager RBAC & validates options", { skip, timeout: 60000 }, async () => {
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
    const w1Owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w1Member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "u-m1", email: "m1@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1Owner.helloReply.ok && w1Member.helloReply.ok && w2Owner.helloReply.ok);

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

    const customPolicy = {
      policy: "W1 custom archive rule.",
      options: [
        { id: "done", name: "Done", rubric: "Completed", archive: true },
        { id: "open", name: "Open", rubric: "Still active", archive: false },
      ],
    };

    // 1. Member is refused 403; empty policy/options rejected 400.
    assert.equal((await ask(w1Member, "PUT", "/automatic-decisions/policy", customPolicy)).status, 403);
    assert.equal((await ask(w1Owner, "PUT", "/automatic-decisions/policy", { policy: "", options: [] })).status, 400);

    // 2. W1 owner saves custom policy -> visible in w1 overview, NOT leaked into w2 overview.
    const saved = await ask(w1Owner, "PUT", "/automatic-decisions/policy", customPolicy);
    assert.equal(saved.status, 200, saved.text);

    const ov1 = await ask(w1Owner, "GET", "/overview");
    const ov2 = await ask(w2Owner, "GET", "/overview");
    assert.equal(ov1.status, 200);
    assert.equal(ov2.status, 200);
    assert.equal(ov1.json?.automaticDecisions?.policy?.text, "W1 custom archive rule.");
    assert.notEqual(ov2.json?.automaticDecisions?.policy?.text, "W1 custom archive rule.");

    // 3. POST /automatic-decisions/refresh succeeds 200 for owner and refuses member 403.
    assert.equal((await ask(w1Member, "POST", "/automatic-decisions/refresh", {})).status, 403);
    const ref = await ask(w1Owner, "POST", "/automatic-decisions/refresh", {});
    assert.equal(ref.status, 200, ref.text);

    // 4. A workspace's policy counts only its own sessions' latest decisions of the week (policy-decisions-scope.test.ts):
    //    w2 (joined) its own two sessions' (one archived), each by its latest check; w1 (home) its own, those of no
    //    workspace and those whose session is gone; none of another workspace's 250.
    const w2Options = (ov2.json?.automaticDecisions?.policy?.options ?? []).map((o: any) => o.id as string);
    assert.ok(w2Options.length >= 2, ov2.text);
    const [x, y] = [w2Options[0]!, w2Options[1]!];
    const now = Date.now();
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
    const before = (session: string) => db.prepare("SELECT COUNT(*) AS n FROM decision_checks WHERE session = ?").get(session) as { n: number };
    try {
      const cols = (db.prepare("PRAGMA table_info(sessions)").all() as { name: string; notnull: number; dflt_value: unknown }[]);
      const required = cols.filter((c) => c.notnull && c.dflt_value === null).map((c) => c.name);
      const putSession = (key: string, ws: string | null) => {
        const row: Record<string, unknown> = { key, connect: "ember", runtime: "claude", profile: "cc", workspace: "/work", token: `token-${key}`, created_at: now, last_active_at: now, ws };
        for (const c of required) if (!(c in row)) row[c] = "";
        const names = Object.keys(row);
        db.prepare(`INSERT INTO sessions (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...(names.map((n) => row[n]) as any[]));
      };
      const check = db.prepare("INSERT INTO decision_checks (session, created_at, result) VALUES (?, ?, ?)");
      const of = (selected: string) => JSON.stringify({ result: { selected } });
      db.exec("BEGIN IMMEDIATE");
      putSession("pd-0", "w2");
      putSession("pd-1", "w2");
      putSession("pd-2", null);
      putSession("pd-3", "w1");
      for (let n = 0; n < 250; n++) {
        putSession(`pd-else-${n}`, "w9");
        check.run(`pd-else-${n}`, now - 1000, of(x));
      }
      db.exec("UPDATE sessions SET archived_at = 10 WHERE key = 'pd-1'");
      // pd-0's latest check (its largest id) says y, though an earlier-written one has a later time.
      check.run("pd-0", now - 500, of(x));
      check.run("pd-0", now - 900, of(y));
      check.run("pd-0", now - 8 * 86_400_000, of(x));
      check.run("pd-1", now - 1000, of(x));
      check.run("pd-2", now - 1000, of("done"));
      check.run("pd-3", now - 1000, of("done"));
      check.run("pd-gone", now - 1000, of("done"));
      db.exec("COMMIT");
      assert.equal(before("pd-0").n, 3);
    } finally { db.close(); }
    const policyOf = async (c: typeof w1Owner) => {
      const r = await ask(c, "GET", "/overview");
      assert.equal(r.status, 200, r.text);
      return r.json.automaticDecisions.policy;
    };
    const count = (policy: any, id: string) => policy.options.find((o: any) => o.id === id)?.count ?? 0;
    const p2 = await policyOf(w2Owner);
    assert.equal(p2.checked, 2, JSON.stringify(p2));
    assert.equal(count(p2, x), 1, JSON.stringify(p2));
    assert.equal(count(p2, y), 1, JSON.stringify(p2));
    const p1 = await policyOf(w1Owner);
    assert.equal(p1.checked, 3, JSON.stringify(p1));
    assert.equal(count(p1, "done"), 3, JSON.stringify(p1));
    // Moved to another workspace, a session's decisions leave its old one's policy.
    const mv = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 10000 });
    // (the overview keeps its decisions' view for a minute unless a decision changed, as Node's `decisionsView`: one more
    // check, of another workspace's session, has it read again)
    try {
      mv.prepare("UPDATE sessions SET ws = 'w9' WHERE key = 'pd-0'").run();
      mv.prepare("INSERT INTO decision_checks (session, created_at, result) VALUES ('pd-else-0', ?, ?)").run(Date.now(), JSON.stringify({ result: { selected: x } }));
    } finally { mv.close(); }
    const moved = await policyOf(w2Owner);
    assert.equal(moved.checked, 1, JSON.stringify(moved));
    assert.equal(count(moved, y), 0, JSON.stringify(moved));
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
