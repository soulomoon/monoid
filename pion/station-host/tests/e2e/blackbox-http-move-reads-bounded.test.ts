// Black-box parity of station/test/move-reads-bounded.test.ts against `stillfail-station-pion` over the member door:
// GET /moved pages a workspace's moved chats by key past 500 other workspaces' rows, with `complete` saying whether
// another page follows, the pending one in no workspace's, the one from before workspaces in each; with GET /move,
// POST /move{,/stop,/back} RBAC, validation and workspace isolation. The reads' plans (no scan of a chat table, no page
// longer than asked, sessionsOfWs/liveProfileOf/liveWitnessesOnProfiles seeks) are the process's own statements, held
// by the Pion unit tests the parity table names.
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

test("blackbox HTTP: GET /moved, GET /move & POST /move{,/stop,/back} enforce RBAC, validation & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    // 1. GET /moved returns 200 JSON object for owner, viewer, and joined workspace.
    const m1 = await ask(homeOwner, "GET", "/moved");
    assert.equal(m1.status, 200, m1.text);
    assert.equal(typeof m1.json, "object");
    assert.equal((await ask(homeViewer, "GET", "/moved")).status, 200);
    assert.equal((await ask(joinedOwner, "GET", "/moved")).status, 200);

    // 2. GET /move returns 200 move page view for owner and joined owner.
    const page1 = await ask(homeOwner, "GET", "/move");
    assert.equal(page1.status, 200, page1.text);
    assert.equal(typeof page1.json, "object");
    const page2 = await ask(joinedOwner, "GET", "/move");
    assert.equal(page2.status, 200, page2.text);

    // 3. Read-only viewer is refused 403 on POST /move, /move/stop, /move/back.
    assert.equal((await ask(homeViewer, "POST", "/move", { to: "nope" })).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/move/stop", {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", "/move/back", {})).status, 403);

    // 4. POST /move with invalid JSON or unknown target station -> 400.
    assert.equal((await ask(homeOwner, "POST", "/move", "{bad")).status, 400);
    assert.equal((await ask(homeOwner, "POST", "/move", { to: "unknown-station" })).status, 400);

    // 5. POST /move/stop when idle: no turn to stop, 409 as move/routes.ts says (station.move.notRunning).
    const stopIdle = await ask(homeOwner, "POST", "/move/stop", {});
    assert.equal(stopIdle.status, 409, stopIdle.text);

    // 6. GET /moved pages a workspace's moved chats by the handed_over key, past 500 other workspaces' rows: the home
    //    workspace's first page of 1 is its one handed chat (its thread here and there), `complete: false`; the next
    //    is the chat from before workspaces were written (handed with none), `complete: true`; after it none. One
    //    gone but not yet shown there (pending) is no workspace's. The joined workspace sees its own and the
    //    workspace-less one alone.
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const keys = Array.from({ length: 503 }, (_, i) => `k${String(i).padStart(4, "0")}`);
      const session = db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES (?, 'ember', ?, 'claude', 'cc', ?, ?, 1, 1, ?)");
      const handed = db.prepare("INSERT INTO handed_over (session, station, ws, thread, there, at) VALUES (?, 'peer', ?, ?, ?, 1)");
      db.exec("BEGIN IMMEDIATE");
      for (const [i, key] of keys.entries()) {
        // (as store.ts handOff leaves them: its row's ws handed:<ws>, the home one's for one of none; the pending one
        // gone (goneTo) but still in sight here)
        const ws = i < 500 ? "w2" : i === 502 ? null : "w1";
        session.run(key, key, `/d/${key}`, key, i === 501 ? "w1" : `handed:${ws ?? "w1"}`);
        handed.run(key, ws, i === 500 ? 7 : null, i === 500 ? 42 : null);
      }
      db.exec("COMMIT");
    } finally {
      db.close();
    }
    const moved = async (c: typeof homeOwner, after: string, limit: number) => {
      const r = await ask(c, "GET", `/moved?after=${after}&limit=${limit}`);
      assert.equal(r.status, 200, r.text);
      return r.json as { moved: { session: string; thread: number | null; there: number | null; station: string }[]; complete: boolean };
    };
    const full = await moved(homeOwner, "", 1);
    assert.deepEqual(full.moved.map((r) => [r.session, r.thread, r.there, r.station]), [["k0500", 7, 42, "peer"]]);
    assert.equal(full.complete, false, "a full page reports complete: false so the client reads the next page");
    const tail = await moved(homeOwner, "k0500", 500);
    assert.deepEqual(tail.moved.map((r) => r.session), ["k0502"]);
    assert.equal(tail.complete, true, "a page shorter than limit reports complete: true");
    const empty = await moved(homeOwner, "k0502", 500);
    assert.deepEqual(empty.moved, []);
    assert.equal(empty.complete, true, "an empty page reports complete: true");
    const joinedFirst = await moved(joinedOwner, "", 500);
    assert.equal(joinedFirst.moved.length, 500);
    assert.equal(joinedFirst.complete, false);
    assert.ok(joinedFirst.moved.every((r) => r.session < "k0500"), "never the home workspace's");
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});

// A chat handed before workspaces were written (handed_over.ws NULL) is the home workspace's: GET /moved gives it to
// the home workspace's members alone, never a joined workspace's (as sessions without a workspace are the home's).
test("blackbox HTTP: GET /moved keeps a chat handed before workspaces were written to the home workspace", { skip, timeout: 60000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys, joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }] };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  const station = await launch(a.data, a.app, { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const eps = [
    await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }),
    await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" }),
  ];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const home = await openAdminConn(eps[0]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const joined = await openAdminConn(eps[1]!, a.id, `127.0.0.1:${port}`, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare("INSERT INTO sessions (key, connect, scope, runtime, profile, workspace, token, created_at, last_active_at, ws) VALUES ('k0502', 'ember', 'k0502', 'claude', 'cc', '/d/k0502', 'k0502', 1, 1, 'handed:w1')").run();
      db.prepare("INSERT INTO handed_over (session, station, ws, thread, there, at) VALUES ('k0502', 'peer', NULL, NULL, NULL, 1)").run();
    } finally {
      db.close();
    }
    const moved = async (c: typeof home) => {
      const r = await adminRaw(c.conn, "GET", "/moved?after=&limit=500", { "stillfail-lang": "en" });
      assert.equal(r.status, 200);
      return JSON.parse(r.body.toString("utf8")) as { moved: { session: string }[]; complete: boolean };
    };
    const mine = await moved(home);
    assert.deepEqual(mine.moved.map((m) => m.session), ["k0502"]);
    assert.equal(mine.complete, true);
    const theirs = await moved(joined);
    assert.deepEqual(theirs.moved, [], "never in a joined workspace's pages");
    assert.equal(theirs.complete, true);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
