// Black-box HTTP member-door parity tests (Batch 3A): cold-routes (archived workspace files,
// attachment restore on message send, >8 MiB streaming, /parts offset/length/traversal, /poster,
// and direct WaitPool serving without any external reader) against `stillfail-station-pion`.
// Full coverage: station/test/cold-routes.test.ts
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { packWorkspace, withLock, workspaceArchive } from "../../../../station/src/sessions/archive.ts";
import { roomOf } from "../../../../station/test/footprint-reference.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function bootStation() {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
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
  const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "user-kai", email: "kai@example.com" }));
  const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "user-ivy", email: "ivy@example.com" }));
  const joined = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "user-bob", email: "bob@example.com" }));
  assert.ok(member.helloReply.ok && viewer.helloReply.ok && joined.helloReply.ok);

  const ask = async (c: typeof member, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}) => {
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
  return { a, member, viewer, joined, ask, close };
}

test("blackbox HTTP: cold-routes archived workspace uploads shown from archive and restored when sent again", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const key = created.json.key as string;
    const encKey = encodeURIComponent(key);
    const id = created.json.thread.id as number;
    const info = await s.ask(s.member, "GET", `/sessions/${encKey}`);
    assert.equal(info.status, 200, info.text);
    const workspace = (info.json.session ?? info.json).workspace as string;
    assert.ok(workspace, info.text);

    mkdirSync(join(workspace, "uploads/sub"), { recursive: true });
    writeFileSync(join(workspace, "uploads/note.txt"), "kept in the archive");
    writeFileSync(join(workspace, "uploads/sub/deeper.txt"), "nested");
    const room = roomOf(s.a.data, workspace)!;
    assert.ok(room, `roomOf(${workspace})`);
    await withLock(room, () => packWorkspace(room));
    assert.ok(existsSync(workspaceArchive(room)) && !existsSync(join(workspace, "uploads/note.txt")));

    const shown = await s.ask(s.member, "GET", `/sessions/${encKey}/files?name=note.txt`);
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.headers["content-type"], "text/plain; charset=utf-8");
    assert.equal(shown.text, "kept in the archive");

    // Viewer can read archived file too; joined workspace cannot (404).
    const viewerShown = await s.ask(s.viewer, "GET", `/sessions/${encKey}/files?name=note.txt&thumb=1`);
    assert.equal(viewerShown.status, 200, viewerShown.text);
    assert.equal(viewerShown.text, "kept in the archive");
    assert.equal((await s.ask(s.joined, "GET", `/sessions/${encKey}/files?name=note.txt`)).status, 404);

    const missing = await s.ask(s.member, "GET", `/sessions/${encKey}/files?name=nothing.txt`);
    assert.equal(missing.status, 404, missing.text);
    assert.deepEqual(missing.json, { error: "station.files.notFound", errorCode: { key: "station.files.notFound" } });

    // Viewer cannot send messages (403).
    assert.equal((await s.ask(s.viewer, "POST", `/threads/${id}/messages`, { text: "nope" })).status, 403);

    // Sending attachments referencing archived uploads restores them out of workspace.tar.zst.
    const sent = await s.ask(s.member, "POST", `/threads/${id}/messages`, {
      text: "again",
      attachments: [{ path: join(workspace, "uploads/note.txt") }, { path: join(workspace, "uploads/sub/deeper.txt") }],
    });
    assert.equal(sent.status, 200, sent.text);
    assert.equal(readFileSync(join(workspace, "uploads/note.txt"), "utf8"), "kept in the archive", "taken back out of the archive");
    assert.equal(readFileSync(join(workspace, "uploads/sub/deeper.txt"), "utf8"), "nested");

    const refused = await s.ask(s.member, "POST", `/threads/${id}/messages`, { attachments: [{ path: join(workspace, "uploads/never.txt") }] });
    assert.equal(refused.status, 400, refused.text);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: cold-routes big >8 MiB file streamed, /parts offset/length/traversal, /poster 404, unknown session 404", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const key = created.json.key as string;
    const encKey = encodeURIComponent(key);
    const info = await s.ask(s.member, "GET", `/sessions/${encKey}`);
    const workspace = (info.json.session ?? info.json).workspace as string;
    mkdirSync(join(workspace, "uploads"), { recursive: true });

    const big = Buffer.alloc(9 * 1024 * 1024 + 5);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    writeFileSync(join(workspace, "uploads/big.bin"), big);
    writeFileSync(join(workspace, "uploads/note.txt"), "here");
    writeFileSync(join(workspace, "uploads/clip.mp4"), "not really a video");

    // Whole file (>8 MiB) streamed intact.
    const shown = await s.ask(s.member, "GET", `/sessions/${encKey}/files?name=big.bin`);
    assert.equal(shown.status, 200);
    assert.equal(shown.raw.length, big.length);
    assert.ok(shown.raw.equals(big));

    // /parts: range read + stillfail-total + EOF clamping + past-EOF empty + >8 MiB cap 400 + traversal 404.
    const part = (offset: number, length: number) =>
      s.ask(s.member, "GET", `/sessions/${encKey}/parts?name=big.bin&offset=${offset}&length=${length}`);
    const first = await part(0, 4);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.headers["stillfail-total"], String(big.length));
    assert.ok(first.raw.equals(big.subarray(0, 4)));

    const tail = await part(big.length - 3, 8);
    assert.equal(tail.status, 200, tail.text);
    assert.ok(tail.raw.equals(big.subarray(big.length - 3)));

    const pastEof = await part(big.length + 10, 8);
    assert.equal(pastEof.status, 200, pastEof.text);
    assert.equal(pastEof.raw.length, 0);

    assert.equal((await part(0, 8 * 1024 * 1024 + 1)).status, 400);
    assert.equal((await s.ask(s.member, "GET", `/sessions/${encKey}/parts?name=..%2Fx`)).status, 404);

    // Direct WaitPool serving (no external reader needed): /files?thumb=1, /parts, missing file 404, unknown session 404.
    const noteThumb = await s.ask(s.member, "GET", `/sessions/${encKey}/files?name=note.txt&thumb=1`);
    assert.equal(noteThumb.status, 200, noteThumb.text);
    assert.equal(noteThumb.text, "here");
    const notePart = await s.ask(s.member, "GET", `/sessions/${encKey}/parts?name=note.txt&offset=1&length=2`);
    assert.equal(notePart.status, 200, notePart.text);
    assert.equal(notePart.text, "er");
    assert.equal((await s.ask(s.member, "GET", `/sessions/${encKey}/files?name=none.txt`)).status, 404);
    assert.equal((await s.ask(s.member, "GET", `/sessions/nobody/files?name=note.txt`)).status, 404);

    // /poster: 404 for non-video and invalid video.
    assert.equal((await s.ask(s.member, "GET", `/sessions/${encKey}/poster?name=big.bin`)).status, 404);
    assert.equal((await s.ask(s.member, "GET", `/sessions/${encKey}/poster?name=clip.mp4`)).status, 404);
  } finally {
    await s.close();
  }
});

test("blackbox HTTP: cold-routes async archive restore never blocks sessions actor while archive.lock is held, and never overwrites symlinks", { skip, timeout: 60000 }, async () => {
  const s = await bootStation();
  try {
    const created = await s.ask(s.member, "POST", "/sessions", { runtime: "claude", profile: "cc" });
    assert.equal(created.status, 200, created.text);
    const key = created.json.key as string;
    const encKey = encodeURIComponent(key);
    const id = created.json.thread.id as number;
    const info = await s.ask(s.member, "GET", `/sessions/${encKey}`);
    const workspace = (info.json.session ?? info.json).workspace as string;

    mkdirSync(join(workspace, "uploads"), { recursive: true });
    writeFileSync(join(workspace, "uploads/held.txt"), "restored after unlock");
    writeFileSync(join(workspace, "uploads/sym.txt"), "from archive");
    const room = roomOf(s.a.data, workspace)!;
    assert.ok(room);
    await withLock(room, () => packWorkspace(room));
    assert.ok(existsSync(workspaceArchive(room)) && !existsSync(join(workspace, "uploads/held.txt")));

    // Plant a dangling symlink at uploads/sym.txt: restore must NOT overwrite it and message send must refuse 400.
    mkdirSync(join(workspace, "uploads"), { recursive: true });
    symlinkSync("/nonexistent-target-for-cold-test", join(workspace, "uploads/sym.txt"));
    const symRes = await s.ask(s.member, "POST", `/threads/${id}/messages`, {
      text: "sym",
      attachments: [{ path: join(workspace, "uploads/sym.txt") }],
    });
    assert.equal(symRes.status, 400, symRes.text);
    assert.equal(lstatSync(join(workspace, "uploads/sym.txt")).isSymbolicLink(), true, "symlink must not be overwritten");

    // Hold exclusive archive.lock via cross-platform withLock so async restore parks on tar_lock_waiters.
    // Proves sessions actor stays responsive by ordering (GET /host and GET /status return 200 BEFORE
    // pendingSend can complete), with zero sleeps, zero wall-clock thresholds, and zero python3 dependency.
    let sendDone = false;
    let pendingSend!: ReturnType<typeof s.ask>;
    await withLock(room, async () => {
      pendingSend = s.ask(s.member, "POST", `/threads/${id}/messages`, {
        text: "after lock",
        attachments: [{ path: join(workspace, "uploads/held.txt") }],
      }).then((r) => {
        sendDone = true;
        return r;
      });
      const [hostRes, statusRes] = await Promise.all([
        s.ask(s.member, "GET", "/host"),
        s.ask(s.member, "GET", "/status"),
      ]);
      assert.equal(hostRes.status, 200, hostRes.text);
      assert.equal(statusRes.status, 200, statusRes.text);
      assert.equal(sendDone, false, "GET /host and GET /status completed while POST /messages stayed parked on archive.lock");
    });

    // Once withLock released archive.lock, the parked POST /threads/:id/messages completes 200,
    // restores the archived file, AND wakes the agent (deliver_pending starts a turn).
    const sent = await pendingSend;
    assert.equal(sent.status, 200, sent.text);
    assert.equal(readFileSync(join(workspace, "uploads/held.txt"), "utf8"), "restored after unlock");
    await given("archived-attachment message wakes agent and starts a turn", () => {
      const db = new DatabaseSync(join(s.a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        const row = db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ?").get(key) as any;
        return (row?.n ?? 0) > 0;
      } finally {
        db.close();
      }
    });
  } finally {
    await s.close();
  }
});
