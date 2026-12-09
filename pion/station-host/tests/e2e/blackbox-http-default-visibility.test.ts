// Black-box HTTP member-door parity tests (Batch 4A): default-visibility.test.ts (`#10448`:
// PUT /connects/:id defaultVisibility validation & persistence, GET /overview projection,
// threads.default_hidden + viewer-scoped shown_chats / hidden_chats via PUT /threads/:id/hidden,
// and default_hidden_asked surfacing) against `stillfail-station-pion`.
// Combined with host_sessions/src/default_hidden_test.pion for station/test/default-visibility.test.ts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation(extraConfig: Record<string, unknown> = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
    ],
    connects: [
      { id: "cl", kind: "slack", enabled: false, appToken: "xapp-fixture-1", botToken: "xoxb-fixture-1", bind: { runtime: "claude", model: "claude-opus-5-5", profiles: ["cc"] } },
    ],
    ...extraConfig,
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const station = await launch(a.data, a.app, {
    PATH: binOf("a-reply"),
    FAKE_OUT: fresh("out"),
    FAKE_STATION: "a",
    STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
  });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const eps = [await bound(), await bound(), await bound()];
  const port = await given("mesh listening", () => station.meshPort(), station.err);
  await given("online at the plane", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
  const at = `127.0.0.1:${port}`;
  const owner = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "user-lin", email: "lin@example.com" }));
  const memberA = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const memberB = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "member", { sub: "user-ivy", email: "ivy@example.com" }));
  assert.ok(owner.helloReply.ok && memberA.helloReply.ok && memberB.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown) => {
    const bytes = body === undefined ? undefined : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, text, json };
  };
  const config = () => JSON.parse(readFileSync(join(a.data, "config.json"), "utf8"));
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, owner, memberA, memberB, ask, config, close };
}

test("blackbox HTTP: PUT /connects/:id defaultVisibility validation, config persistence, and GET /overview projection", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const savedConnect = () => s.config().connects.find((c: any) => c.id === "cl");
    const ovConnect = async () => {
      const ov = await s.ask(s.owner, "GET", "/overview");
      assert.equal(ov.status, 200, ov.text);
      return ov.json.connects.find((c: any) => c.id === "cl");
    };

    // Default when omitted is "show" in overview.
    assert.equal((await ovConnect())?.defaultVisibility, "show");

    // Invalid value rejected with 400.
    const badVal = await s.ask(s.owner, "PUT", "/connects/cl", { defaultVisibility: "sometimes" });
    assert.equal(badVal.status, 400, badVal.text);

    // "auto" without any verified decision model rejected with 400.
    const noAuto = await s.ask(s.owner, "PUT", "/connects/cl", { defaultVisibility: "auto" });
    assert.equal(noAuto.status, 400, noAuto.text);
    assert.match(noAuto.text.toLowerCase(), /decision|model/);
    assert.equal(savedConnect().defaultVisibility, undefined);

    // "hide" accepted, persisted in config.json, and returned in overview.
    const hideRes = await s.ask(s.owner, "PUT", "/connects/cl", { defaultVisibility: "hide" });
    assert.equal(hideRes.status, 200, hideRes.text);
    assert.equal(savedConnect().defaultVisibility, "hide");
    assert.equal(hideRes.json.connects.find((c: any) => c.id === "cl")?.defaultVisibility, "hide");
    assert.equal((await ovConnect())?.defaultVisibility, "hide");

    // Unrelated edit preserves defaultVisibility.
    const keepRes = await s.ask(s.owner, "PUT", "/connects/cl", { enabled: false });
    assert.equal(keepRes.status, 200, keepRes.text);
    assert.equal(savedConnect().defaultVisibility, "hide");

    // "show" removes defaultVisibility from config.json (backward compatibility) and overview shows "show".
    const showRes = await s.ask(s.owner, "PUT", "/connects/cl", { defaultVisibility: "show" });
    assert.equal(showRes.status, 200, showRes.text);
    assert.equal("defaultVisibility" in savedConnect(), false, "show is omitted from config.json");
    assert.equal(showRes.json.connects.find((c: any) => c.id === "cl")?.defaultVisibility, "show");

    // null also clears to "show".
    assert.equal((await s.ask(s.owner, "PUT", "/connects/cl", { defaultVisibility: "hide" })).status, 200);
    const nullRes = await s.ask(s.owner, "PUT", "/connects/cl", { defaultVisibility: null });
    assert.equal(nullRes.status, 200, nullRes.text);
    assert.equal("defaultVisibility" in savedConnect(), false);
    assert.equal(nullRes.json.connects.find((c: any) => c.id === "cl")?.defaultVisibility, "show");
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: threads.default_hidden and per-viewer shown_chats / hidden_chats via PUT /threads/:id/hidden", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.memberA, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const threadId = created.json.thread.id as number;
    const key = created.json.key as string;

    const isHidden = async (who: typeof s.memberA) => {
      const r = await s.ask(who, "GET", "/chats");
      assert.equal(r.status, 200, r.text);
      const chats = r.json.chats ?? r.json;
      const row = (Array.isArray(chats) ? chats : []).find((c: any) => c.id === key || c.id === threadId || c.thread === threadId || c.session === key);
      assert.ok(row, `chat row for ${key} must be present in GET /chats (got ${JSON.stringify(chats)})`);
      return Boolean(row.hidden);
    };

    // Initially visible to both memberA and memberB.
    assert.equal(await isHidden(s.memberA), false);
    assert.equal(await isHidden(s.memberB), false);

    // Mark thread as default_hidden = 1 (as a hide connect does).
    const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
    try {
      db.prepare("UPDATE threads SET default_hidden = 1 WHERE id = ?").run(threadId);
    } finally {
      db.close();
    }

    // Hidden from both memberA and memberB in GET /chats.
    assert.equal(await isHidden(s.memberA), true, "expected hidden for memberA");
    assert.equal(await isHidden(s.memberB), true, "expected hidden for memberB");

    // memberA explicitly unhides -> shown for memberA alone (recorded in shown_chats), still hidden for memberB.
    const unhideA = await s.ask(s.memberA, "PUT", `/threads/${threadId}/hidden`, { hidden: false });
    assert.equal(unhideA.status, 200, unhideA.text);
    assert.equal(await isHidden(s.memberA), false, "expected shown for memberA");
    assert.equal(await isHidden(s.memberB), true, "expected still hidden for memberB");

    // memberA hides by hand -> hidden again and shown_chats cleared.
    const hideA = await s.ask(s.memberA, "PUT", `/threads/${threadId}/hidden`, { hidden: true });
    assert.equal(hideA.status, 200, hideA.text);
    assert.equal(await isHidden(s.memberA), true, "expected re-hidden for memberA");

    // When default_hidden is cleared (e.g. surfaced), memberB sees it, while memberA (who hid by hand) keeps it hidden.
    const db2 = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 5000 });
    try {
      const shownCount = (db2.prepare("SELECT COUNT(*) AS n FROM shown_chats WHERE thread = ?").get(threadId) as any).n;
      assert.equal(shownCount, 0, "hiding by hand drops shown_chats row");
      db2.prepare("UPDATE threads SET default_hidden = 0 WHERE id = ?").run(threadId);
    } finally {
      db2.close();
    }
    assert.equal(await isHidden(s.memberA), true, "explicitly hidden stays hidden for memberA");
    assert.equal(await isHidden(s.memberB), false, "surfaced chat visible for memberB");
  } finally {
    await s.close();
  }
});
