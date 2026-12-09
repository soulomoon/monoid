// Black-box HTTP member-door parity tests (Batch 10): conversation & session archive/unarchive/delete routes
// (corresponds to station/test/conversation-archive.test.ts: POST/DELETE /threads/:id/archive,
// POST/DELETE /sessions/:key/archive, DELETE /sessions/:key, viewer 403 RBAC & cross-workspace 404 isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /threads/:id/archive, /sessions/:key/archive & DELETE /sessions/:key enforce lifecycle, RBAC & workspace isolation", { skip, timeout: 60000 }, async () => {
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

    const s1 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Archive Me" });
    assert.equal(s1.status, 200, s1.text);
    const key = s1.json.key as string;
    const tid = s1.json.thread.id as number;
    const ek = encodeURIComponent(key);

    // 1. Viewer refused 403 on all archive/unarchive/delete routes.
    assert.equal((await ask(homeViewer, "POST", `/threads/${tid}/archive`, {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", `/threads/${tid}/archive`)).status, 403);
    assert.equal((await ask(homeViewer, "POST", `/sessions/${ek}/archive`, {})).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", `/sessions/${ek}/archive`)).status, 403);
    assert.equal((await ask(homeViewer, "DELETE", `/sessions/${ek}`)).status, 403);

    // 2. Cross-workspace isolation: w2 owner sees 404 on all archive/delete routes for w1 session/thread.
    assert.equal((await ask(joinedOwner, "POST", `/threads/${tid}/archive`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/threads/${tid}/archive`)).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/archive`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/sessions/${ek}/archive`)).status, 404);
    assert.equal((await ask(joinedOwner, "DELETE", `/sessions/${ek}`)).status, 404);

    // Unknown thread/session -> 404.
    assert.equal((await ask(homeOwner, "POST", "/threads/999999/archive", {})).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", "/sessions/chat%3Ano-such")).status, 404);

    // 3. Archive & unarchive thread, then archive & unarchive session, verifying archivedAt transitions.
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/archive`, {})).status, 200);
    assert.equal((await ask(homeOwner, "DELETE", `/threads/${tid}/archive`)).status, 200);
    const archivedS1 = await ask(homeOwner, "POST", `/sessions/${ek}/archive`, {});
    assert.equal(archivedS1.status, 200, archivedS1.text);
    assert.equal(typeof archivedS1.json?.archivedAt, "number");
    const unarchivedS1 = await ask(homeOwner, "DELETE", `/sessions/${ek}/archive`);
    assert.equal(unarchivedS1.status, 200, unarchivedS1.text);
    assert.equal(unarchivedS1.json?.archivedAt, null);

    // 4. Delete an active (unarchived) session immediately after unarchive succeeds 200 (no spurious 409 from warm restore),
    // and subsequent GET/DELETE return 404.
    const delActive = await ask(homeOwner, "DELETE", `/sessions/${ek}`);
    assert.equal(delActive.status, 200, delActive.text);
    assert.deepEqual(delActive.json, { ok: true });
    assert.equal((await ask(homeOwner, "GET", `/sessions/${ek}`)).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", `/sessions/${ek}`)).status, 404);

    // 5. Archive a second session while listening on GET /events SSE -> verify chat-changed broadcast, then delete the archived session; subsequent GET/DELETE return 404.
    const sseStream = await homeOwner.conn.openBi();
    await writeLine(sseStream, { method: "GET", path: "/admin/api/events", headers: { "stillfail-lang": "en" } });
    await sseStream.finish();
    const sseReader = new LineReader(sseStream);
    const sseHead = await sseReader.line();
    assert.equal(sseHead.status, 200);
    let sseBuf = "";
    const sseEvents: Array<{ event?: string; data?: string }> = [];
    const ssePump = (async () => {
      try {
        for (;;) {
          const ch = await sseReader.chunk();
          if (ch === null) break;
          sseBuf += ch.toString("utf8");
          for (;;) {
            const idx = sseBuf.indexOf("\n\n");
            if (idx < 0) break;
            const blk = sseBuf.slice(0, idx);
            sseBuf = sseBuf.slice(idx + 2);
            const ev: { event?: string; data?: string } = {};
            for (const l of blk.split("\n")) {
              const s = l.replace(/\r$/, "");
              if (s.startsWith("event:")) ev.event = s.slice(6).trim();
              else if (s.startsWith("data:")) ev.data = ev.data ? `${ev.data}\n${s.slice(5).trim()}` : s.slice(5).trim();
            }
            if (ev.event || ev.data) sseEvents.push(ev);
          }
        }
      } catch {}
    })();

    const s2 = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Archive Then Delete" });
    assert.equal(s2.status, 200, s2.text);
    const ek2 = encodeURIComponent(s2.json.key as string);
    const tid2 = s2.json.thread.id as number;
    const archivedS2 = await ask(homeOwner, "POST", `/sessions/${ek2}/archive`, {});
    assert.equal(archivedS2.status, 200, archivedS2.text);
    assert.equal(typeof archivedS2.json?.archivedAt, "number");
    await given("SSE notifies archive of tid2", () => sseEvents.some((e) => (e.event === "chat-changed" || e.event === "session") && e.data?.includes(String(tid2))), station.err);

    // Unarchive then re-archive via thread endpoint verifies full round-trip persistence in GET /sessions/:key.
    const unarch2 = await ask(homeOwner, "DELETE", `/threads/${tid2}/archive`);
    assert.equal(unarch2.status, 200, unarch2.text);
    const getUnarch2 = await ask(homeOwner, "GET", `/sessions/${ek2}`);
    assert.equal(getUnarch2.status, 200, getUnarch2.text);
    assert.equal(getUnarch2.json?.session?.archivedAt ?? null, null, getUnarch2.text);
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid2}/archive`, {})).status, 200);

    const delArchived = await ask(homeOwner, "DELETE", `/sessions/${ek2}`);
    assert.equal(delArchived.status, 200, delArchived.text);
    assert.deepEqual(delArchived.json, { ok: true });
    assert.equal((await ask(homeOwner, "GET", `/sessions/${ek2}`)).status, 404);
    assert.equal((await ask(homeOwner, "DELETE", `/sessions/${ek2}`)).status, 404);
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    await ssePump.catch(() => {});
    return;
  } finally {
    await Promise.all(eps.map((e) => e.close())).catch(() => {});
    await station.stop().catch(() => {});
  }
});
