// Black-box HTTP member-door parity tests (Batch 10): process resources watch & end routes
// (corresponds to station/test/resources-watch.test.ts: GET /resources snapshot,
// POST /resources/processes/:pid/end viewer 403 RBAC, invalid/unowned PID rejection & workspace scoping)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /resources & POST /resources/processes/:pid/end enforce RBAC, PID validation & workspace scoping", { skip, timeout: 60000 }, async () => {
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
    const homeOwner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const homeViewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v1", email: "v1@example.com" }));
    const joinedOwner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(homeOwner.helloReply.ok && homeViewer.helloReply.ok && joinedOwner.helloReply.ok);

    const ask = async (c: typeof homeOwner, method: string, path: string, body?: unknown) => {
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

    // 1. GET /resources succeeds for owner, viewer, and joined workspace.
    const r1 = await ask(homeOwner, "GET", "/resources");
    assert.equal(r1.status, 200, r1.text);
    assert.ok(r1.json && typeof r1.json === "object", r1.text);
    assert.equal((await ask(homeViewer, "GET", "/resources")).status, 200);
    assert.equal((await ask(joinedOwner, "GET", "/resources")).status, 200);

    // 2. POST /resources/processes/:pid/end: viewer refused 403; missing session -> 400; non-numeric PID / unowned PID -> 400/403/404.
    assert.equal((await ask(homeViewer, "POST", "/resources/processes/999999/end", {})).status, 403);
    assert.equal((await ask(homeOwner, "POST", "/resources/processes/999999/end", {})).status, 400);
    const badPid = await ask(homeOwner, "POST", "/resources/processes/not-a-pid/end", { session: "chat:no-such" });
    assert.ok(badPid.status >= 400 && badPid.status < 500, badPid.text);
    const pid1 = await ask(homeOwner, "POST", "/resources/processes/1/end", { session: "chat:no-such" });
    assert.ok(pid1.status >= 400 && pid1.status < 500, pid1.text);
    const pidMissing = await ask(joinedOwner, "POST", "/resources/processes/999999/end", { session: "chat:no-such" });
    assert.ok(pidMissing.status >= 400 && pidMissing.status < 500, pidMissing.text);

    // 3. Real chat-attributed child process: GET /resources attributes it, cross-workspace end -> 404, owner end terminates with SIGTERM, and SIGTERM-ignoring process escalates to SIGKILL.
    const created = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Resources Chat" });
    assert.equal(created.status, 200, created.text);
    const skey = created.json.key as string;
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const room = (db.prepare("SELECT workspace FROM sessions WHERE key = ?").get(skey) as { workspace: string }).workspace;
    db.close();

    const children: ChildProcess[] = [];
    try {
      const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", join(room, "marker-term")], { stdio: "ignore" });
      children.push(sleeper);
      const sleeperGone = new Promise<string | null>((r) => sleeper.on("exit", (_c, sig) => r(sig)));

      // Cross-workspace owner refused 404; non-chat pid refused 409.
      assert.equal((await ask(joinedOwner, "POST", `/resources/processes/${sleeper.pid}/end`, { session: skey })).status, 404);
      assert.equal((await ask(homeOwner, "POST", `/resources/processes/${process.pid}/end`, { session: skey })).status, 409);

      // Owner ends chat child -> 200 and SIGTERM.
      const comm = execFileSync("/bin/ps", ["-o", "comm=", "-p", String(sleeper.pid)], { encoding: "utf8" }).trim();
      const ended = await ask(homeOwner, "POST", `/resources/processes/${sleeper.pid}/end`, { session: skey });
      assert.equal(ended.status, 200, ended.text);
      assert.deepEqual(ended.json, { pid: sleeper.pid, name: comm.split("/").pop() });
      assert.equal(await sleeperGone, "SIGTERM");

      // Stubborn process ignoring SIGTERM emits deterministic READY line after installing handler, then escalates to SIGKILL.
      const stubborn = spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => {}); process.stdout.write('READY\\n'); setInterval(() => {}, 1000);", join(room, "marker-kill")],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      children.push(stubborn);
      const stubbornGone = new Promise<string | null>((r) => stubborn.on("exit", (_c, sig) => r(sig)));
      await new Promise<void>((resolve, reject) => {
        let out = "";
        stubborn.stdout!.on("data", (d) => {
          out += d.toString("utf8");
          if (out.includes("READY")) resolve();
        });
        stubborn.on("exit", () => reject(new Error("stubborn exited before READY")));
      });
      const killed = await ask(homeOwner, "POST", `/resources/processes/${stubborn.pid}/end`, { session: skey });
      assert.equal(killed.status, 200, killed.text);
      assert.equal(await stubbornGone, "SIGKILL");
    } finally {
      for (const c of children) { try { c.kill("SIGKILL"); } catch {} }
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
