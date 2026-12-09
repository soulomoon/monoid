// Black-box HTTP member-door parity tests (Batch 2B): presets, presets-carried (presets/kept & stars),
// and clones (POST /presets/clone, DELETE /presets/clones/:id, credential redaction, dedup, RBAC)
// against the compiled `stillfail-station-pion` binary.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation(extraPath?: string) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1", workspace_name: "Home", name: "a", peers, grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const basePath = binOf("a-reply");
  const station = await launch(a.data, a.app, {
    PATH: extraPath ? `${extraPath}:${basePath}` : basePath,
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
  const member = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const viewer = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w1", eps[2]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com" }));
  assert.ok(owner.helloReply.ok && member.helloReply.ok && viewer.helloReply.ok);

  const ask = async (c: typeof owner, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
    const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === "string" ? body : JSON.stringify(body));
    const r = await adminRaw(
      c.conn,
      method,
      path,
      { "content-type": "application/json", "stillfail-lang": "en", ...extraHeaders, ...(bytes ? { "content-length": String(bytes.length) } : {}) },
      bytes,
    );
    const text = r.body.toString("utf8");
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, headers: r.headers, raw: r.body, text, json };
  };
  const close = async () => {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  };
  return { a, owner, member, viewer, ask, close };
}

test("blackbox HTTP: presets (GET/POST/PUT/DELETE /presets, validation, RBAC, session open with preset)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const dir = fresh("preset-work");
    const list0 = await s.ask(s.owner, "GET", "/presets");
    assert.equal(list0.status, 200, list0.text);
    assert.ok(Array.isArray(list0.json.presets));

    // Read-only viewer cannot create a preset.
    assert.equal((await s.ask(s.viewer, "POST", "/presets", { name: "No", dirs: [] })).status, 403);
    // Blank name rejected 400.
    assert.equal((await s.ask(s.owner, "POST", "/presets", { name: "   ", dirs: [] })).status, 400);

    const created = await s.ask(s.owner, "POST", "/presets", {
      name: "Work",
      instructions: "Be concise.",
      dirs: [{ path: dir, repo: null }],
    });
    assert.equal(created.status, 200, created.text);
    const id = (created.json.preset?.id ?? created.json.id) as string;
    assert.ok(id && id.length > 0, created.text);

    // Update preset.
    const updated = await s.ask(s.owner, "PUT", `/presets/${encodeURIComponent(id)}`, {
      name: "Work v2",
      instructions: "Be very concise.",
      dirs: [{ path: dir, repo: null }],
    });
    assert.equal(updated.status, 200, updated.text);
    const list1 = await s.ask(s.owner, "GET", "/presets");
    assert.ok(list1.text.includes("Work v2"), list1.text);

    // Open a session using the preset.
    const sess = await s.ask(s.owner, "POST", "/sessions", { runtime: "claude", profile: "p", preset: id, title: "Preset chat" });
    assert.equal(sess.status, 200, sess.text);
    assert.ok(typeof sess.json.key === "string" && sess.json.key.length > 0, sess.text);

    // Delete preset; second delete returns 404.
    assert.equal((await s.ask(s.owner, "DELETE", `/presets/${encodeURIComponent(id)}`)).status, 200);
    assert.equal((await s.ask(s.owner, "DELETE", `/presets/${encodeURIComponent(id)}`)).status, 404);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: presets-carried (GET/PUT /presets/kept rev & gone conflict, GET/PUT /stars per-model merge & isolation)", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    // 1. /presets/kept rev conflict and gone tombstone.
    const made = await s.ask(s.owner, "POST", "/presets", { name: "Carried", dirs: [], instructions: "v1" });
    assert.equal(made.status, 200, made.text);
    const kept0 = await s.ask(s.owner, "GET", "/presets/kept");
    assert.equal(kept0.status, 200, kept0.text);
    const rec = (kept0.json.records as any[]).find((r) => r.name === "Carried");
    assert.ok(rec, kept0.text);
    // Higher rev wins; older rev is ignored; gone at same rev wins.
    const higher = { ...rec, name: "Carried r3", rev: rec.rev + 2, updatedAt: rec.updatedAt + 10 };
    const put1 = await s.ask(s.owner, "PUT", "/presets/kept", { records: [higher] });
    assert.equal(put1.status, 200, put1.text);
    assert.equal((put1.json.records as any[]).find((r) => r.id === rec.id)?.name, "Carried r3");
    // Older rev does not revert.
    const older = { ...rec, name: "Old r2", rev: rec.rev + 1, updatedAt: rec.updatedAt + 9999 };
    const put2 = await s.ask(s.owner, "PUT", "/presets/kept", { records: [older] });
    assert.equal(put2.status, 200, put2.text);
    assert.equal((put2.json.records as any[]).find((r) => r.id === rec.id)?.name, "Carried r3");
    // Gone tombstone at same rev wins over live record.
    const gone = { id: rec.id, owner: rec.owner, rev: higher.rev, gone: true, updatedAt: 1 };
    const put3 = await s.ask(s.owner, "PUT", "/presets/kept", { records: [gone] });
    assert.equal(put3.status, 200, put3.text);
    assert.equal((put3.json.records as any[]).find((r) => r.id === rec.id)?.gone, true);

    // 2. /stars per-model rev & unstar tie-break + viewer isolation.
    const st1 = await s.ask(s.owner, "PUT", "/stars", {
      stars: {
        "claude:opus": { on: true, rev: 1, at: 10 },
        "claude:sonnet": { on: true, rev: 3, at: 20 },
      },
    });
    assert.equal(st1.status, 200, st1.text);
    const st2 = await s.ask(s.owner, "PUT", "/stars", {
      stars: {
        "claude:opus": { on: false, rev: 2, at: 5 },
        "claude:sonnet": { on: false, rev: 1, at: 99 },
        "codex:gpt": { on: true, rev: 1, at: 7 },
      },
    });
    assert.equal(st2.status, 200, st2.text);
    assert.deepEqual(st2.json.stars, {
      "claude:opus": { on: false, rev: 2, at: 5 },
      "claude:sonnet": { on: true, rev: 3, at: 20 },
      "codex:gpt": { on: true, rev: 1, at: 7 },
    });
    // Same rev: unstar (on: false) wins over on: true.
    const st3 = await s.ask(s.owner, "PUT", "/stars", {
      stars: { "codex:gpt": { on: false, rev: 1, at: 1 } },
    });
    assert.equal(st3.status, 200, st3.text);
    assert.deepEqual(st3.json.stars["codex:gpt"], { on: false, rev: 1, at: 1 });
    // Other member sees empty stars.
    assert.deepEqual((await s.ask(s.member, "GET", "/stars")).json.stars, {});
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: clones (POST /presets/clone URL validation en/zh, RBAC, credential redaction, dedup, DELETE)", { skip, timeout: 60000 }, async () => {
  // Fake git that fails and echoes the URL (including credential) on stderr for lib.git,
  // or sleeps briefly for slow.git so we can test dedup + cancel.
  const fakeBin = fresh("fake-git-bin");
  writeFileSync(
    join(fakeBin, "git"),
    `#!/bin/sh
case "$*" in
  *lib.git*)
    echo "remote: Repository not found." >&2
    echo "fatal: repository 'https://bob:s3cret@git.example.com/team/lib.git/' not found" >&2
    exit 1
    ;;
  *slow.git*)
    sleep 30
    exit 1
    ;;
esac
exit 1
`,
  );
  chmodSync(join(fakeBin, "git"), 0o755);

  const s = await bootStation(fakeBin);
  try {
    // Non-git URLs rejected in zh and en.
    const badZh = await s.ask(s.member, "POST", "/presets/clone", { url: "file:///etc" }, { "stillfail-lang": "zh" });
    assert.equal(badZh.status, 400, badZh.text);
    assert.equal(badZh.json.error, "不是能克隆的 Git 地址");
    const badEn = await s.ask(s.member, "POST", "/presets/clone", { url: "-x" }, { "stillfail-lang": "en" });
    assert.equal(badEn.status, 400, badEn.text);
    assert.equal(badEn.json.error, "Not a Git address that can be cloned");
    // Read-only viewer refused 403.
    assert.equal((await s.ask(s.viewer, "POST", "/presets/clone", { url: "acme/app" })).status, 403);

    // Credentialed URL failure redacts password in both start response and failed GET /presets listing.
    const cred = await s.ask(s.member, "POST", "/presets/clone", { url: "https://bob:s3cret@git.example.com/team/lib.git" });
    assert.equal(cred.status, 200, cred.text);
    assert.equal(cred.json.url, "https://git.example.com/team/lib.git");
    assert.ok(!cred.text.includes("s3cret"), cred.text);
    await given("failed clone recorded", async () => {
      const l = await s.ask(s.member, "GET", "/presets");
      const item = (l.json.clones as any[])?.find((c) => c.id === cred.json.id);
      return item?.state === "failed";
    }, () => "");
    const listedFail = await s.ask(s.member, "GET", "/presets");
    assert.ok(!listedFail.text.includes("s3cret"), "credential redacted from failed clone error");
    const delFail = await s.ask(s.member, "DELETE", `/presets/clones/${encodeURIComponent(cred.json.id)}`);
    assert.equal(delFail.status, 200, delFail.text);
    assert.equal((await s.ask(s.member, "DELETE", `/presets/clones/${encodeURIComponent(cred.json.id)}`)).status, 404);

    // Duplicate repo dedup returns same id; DELETE stops and removes it.
    const c1 = await s.ask(s.member, "POST", "/presets/clone", { url: "https://git.example.com/team/slow.git" });
    assert.equal(c1.status, 200, c1.text);
    const c2 = await s.ask(s.owner, "POST", "/presets/clone", { url: "https://git.example.com/team/slow" });
    assert.equal(c2.status, 200, c2.text);
    assert.equal(c2.json.id, c1.json.id, "duplicate clone deduped");
    const delSlow = await s.ask(s.member, "DELETE", `/presets/clones/${encodeURIComponent(c1.json.id)}`);
    assert.equal(delSlow.status, 200, delSlow.text);
  } finally {
    await s.close();
  }
});
