// Black-box E2E parity suite for the pure-Pion Group iroh `im/2` real-time Worker
// against the real `stillfail-station-host` ELF and real `ImServer` over real iroh `im/2`.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadMesh } from "../../../../station/src/mesh/native.ts";
import { door } from "../../../../station/src/mesh/door.ts";
import { send } from "../../../../station/src/mesh/wire.ts";
import { ImServer } from "../../../../station/test/group-im.ts";

type Json = any;

async function waitFor<T>(label: string, fn: () => T | Promise<T>, timeoutMs = 20_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`timed out waiting for ${label}${lastErr ? `: ${String(lastErr)}` : ""}`);
}

async function startHost(
  bin: string,
  data: string,
  extraEnv: Record<string, string> = {},
): Promise<{ child: ChildProcess; adminPort: number; mcpPort: number; stderr: () => string }> {
  let errBuf = "";
  const child = spawn(bin, ["run", "--data", data], {
    env: { ...process.env, STILLFAIL_NO_BROWSER: "1", STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_RUNNER: "", ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (d) => { errBuf += String(d); });
  const ports = await waitFor("ports.json + mcp.json", () => {
    const p1 = join(data, "run", "ports.json");
    const p2 = join(data, "run", "mcp.json");
    if (!existsSync(p1) || !existsSync(p2)) return null;
    const j1 = JSON.parse(readFileSync(p1, "utf8"));
    const j2 = JSON.parse(readFileSync(p2, "utf8"));
    return j1.admin && j2.port ? { adminPort: j1.admin as number, mcpPort: j2.port as number } : null;
  });
  return { child, ...ports, stderr: () => errBuf };
}

async function stopHost(child: ChildProcess) {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise<void>((r) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} r(); }, 5000);
    child.once("exit", () => { clearTimeout(t); r(); });
  });
}

async function mcpCall(mcpPort: number, token: string, name: string, args: Json): Promise<Json> {
  const res = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  return await res.json();
}

test("Group iroh im/2 Worker full E2E on real Pion ELF (handshake, mention/thread, post/edit/card, files/O_NOFOLLOW, auth refusal+recover, disable/delete, workspace isolation)", { timeout: 90_000 }, async () => {
  const bin = resolve(
    process.env.STILLFAIL_MB_STATION_BIN ||
      process.env.STILLFAIL_HOST_BIN ||
      "/tmp/stillfail-station-host-linux-x64",
  );
  assert.ok(existsSync(bin), `STILLFAIL_MB_STATION_BIN not found at ${bin}`);

  const mesh = loadMesh();
  const server = new ImServer(
    await mesh.bind({
      secretKey: randomBytes(32),
      alpns: [Buffer.from("im/2")],
      relayUrls: [],
      discovery: false,
      bindAddr: "127.0.0.1:0",
    }),
  );
  const serverId = server.endpoint.id();
  const serverIps = server.endpoint.sockets().filter((s) => s.startsWith("127.0.0.1"));
  assert.ok(serverIps.length > 0, "ImServer bound loopback socket");

  const ada = server.member("Ada", true);
  const validCode = server.code();
  const recoverCode = server.code();

  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pion-group-e2e-"));
  const data = join(dir, "data");
  const fakeBin = join(dir, "fakebin");
  const claudeHome = join(dir, "claude-home");
  mkdirSync(join(data, "mesh"), { recursive: true });
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(claudeHome, { recursive: true });

  const fakeClaude = join(fakeBin, "claude");
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
readline.createInterface({ input: process.stdin }).on("line", () => process.stdout.write(JSON.stringify({ type: "system", subtype: "status", status: "requesting" }) + "\\n"));
let cfgPath = "";
for (let i = 0; i < process.argv.length - 1; i++) {
  if (process.argv[i] === "--mcp-config") cfgPath = process.argv[i + 1];
}
async function main() {
  if (cfgPath) {
    const cfg = cfgPath.trim().startsWith("{") ? JSON.parse(cfgPath) : (fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : null);
    const srv = cfg && cfg.mcpServers && cfg.mcpServers.stillfail;
    let authHdr = srv && srv.headers && (srv.headers.Authorization || srv.headers.authorization);
    if (typeof authHdr === "string") authHdr = authHdr.replace(/\\$\\{([^}]+)\\}/g, (_, k) => process.env[k] || "");
    if (srv && srv.url && authHdr) {
      await fetch(srv.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: authHdr },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 99, method: "tools/call",
          params: { name: "chat_state", arguments: { kind: "all_done", done: "ok" } },
        }),
      }).catch(() => {});
    }
  }
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "rs_grp_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok" }) + "\\n");
  process.exit(0);
}
setTimeout(main, 120);
`,
  );
  chmodSync(fakeClaude, 0o755);

  writeFileSync(
    join(data, "mesh", "cloud.json"),
    JSON.stringify({
      workspace: "ws_home",
      workspace_name: "Home WS",
      station: "st_group_1",
      name: "box-grp",
      joined: [{ workspace: "ws_second", workspace_name: "Second WS" }],
      peers: [],
      removed_at: null,
      rig: null,
    }),
  );

  const keyMain = randomBytes(32).toString("hex");
  const keyAuth = randomBytes(32).toString("hex");
  const keySingle = randomBytes(32).toString("hex");
  const keyOtherWs = randomBytes(32).toString("hex");
  const singleCode = server.code();

  writeFileSync(
    join(data, "config.json"),
    JSON.stringify({
      language: "zh",
      profiles: [{ id: "cc", runtime: "claude", home: claudeHome, enabled: true, model: "claude-sonnet-4-6" }],
      connects: [
        {
          id: "grp",
          kind: "group",
          enabled: true,
          workspace: "ws_home",
          bind: { runtime: "claude", profile: "cc" },
          group: {
            server: serverId,
            relays: ["https://relay.example"],
            ips: serverIps,
            key: keyMain,
            code: validCode,
            botName: "Claude",
          },
        },
        {
          id: "grp-auth",
          kind: "group",
          enabled: true,
          workspace: "ws_home",
          bind: { runtime: "claude", profile: "cc" },
          group: {
            server: serverId,
            relays: ["https://relay.example"],
            ips: serverIps,
            key: keyAuth,
            code: "ZZZZ-ZZZZ-ZZZZ-ZZZZ",
            botName: "AuthBot",
          },
        },
        {
          id: "grp-single",
          kind: "group",
          enabled: true,
          mode: "single-session",
          requireMention: false,
          workspace: "ws_home",
          bind: { runtime: "claude", profile: "cc" },
          group: {
            server: serverId,
            relays: ["https://relay.example"],
            ips: serverIps,
            key: keySingle,
            code: singleCode,
            botName: "SingleBot",
          },
        },
        {
          id: "grp-other-ws",
          kind: "group",
          enabled: true,
          workspace: "ws_foreign",
          bind: { runtime: "claude", profile: "cc" },
          group: {
            server: serverId,
            relays: ["https://relay.example"],
            ips: serverIps,
            key: keyOtherWs,
            code: server.code(),
            botName: "ForeignBot",
          },
        },
      ],
    }),
  );

  const host = await startHost(bin, data, {
    PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
    STILLFAIL_GROUP_PING_MS: "1500",
    STILLFAIL_GROUP_STALE_MS: "5000",
  });

  try {
    // 1. Handshake & join: `grp` connects, persists memberId/bound & removes code; `grp-auth` stops on refusal; `grp-other-ws` stays out of scope.
    const botMemberId = await waitFor("grp connected + memberId persisted", async () => {
      const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
      const g = cfg.connects.find((c: Json) => c.id === "grp")?.group;
      if (!g?.memberId || g?.code) return null;
      const ovRes = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await ovRes.json();
      const entry = ov.connects?.find((c: Json) => c.id === "grp");
      return entry?.connection?.state === "connected" ? (g.memberId as string) : null;
    });
    assert.equal(server.members.get(botMemberId)?.name, "Claude");

    // Verify `grp-auth` hit auth_stopped (error) and does NOT spin-loop.
    await waitFor("grp-auth stopped on refusal", async () => {
      const res = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await res.json();
      const entry = ov.connects?.find((c: Json) => c.id === "grp-auth");
      return entry?.connection?.state === "error";
    });
    const refusedHellosBefore = server.hellos.filter((h) => h.credential === "ZZZZ-ZZZZ-ZZZZ-ZZZZ").length;
    assert.equal(refusedHellosBefore, 1, "refused code must not spin-loop");
    await new Promise((r) => setTimeout(r, 350));
    const refusedHellosAfter = server.hellos.filter((h) => h.credential === "ZZZZ-ZZZZ-ZZZZ-ZZZZ").length;
    assert.equal(refusedHellosAfter, 1, "still halted after wait");

    // Verify cross-workspace `grp-other-ws` never dialled the server.
    assert.equal(server.hellos.filter((h) => h.name === "ForeignBot").length, 0, "foreign workspace connect must not dial");

    // Reject external group.key, group.ips, empty relays, and server switch without code (P1-7, P2-2).
    const badKeyPut = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: { key: randomBytes(32).toString("hex") } }),
    });
    assert.equal(badKeyPut.status, 400, "external group.key override must be rejected");
    const badIpsPut = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: { ips: ["127.0.0.1:1"] } }),
    });
    assert.equal(badIpsPut.status, 400, "external group.ips override must be rejected");
    const badRelaysPut = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: { relays: [] } }),
    });
    assert.equal(badRelaysPut.status, 400, "empty relays must be rejected");
    const badSrvPut = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: { server: randomBytes(32).toString("hex") } }),
    });
    assert.equal(badSrvPut.status, 400, "switching server without new code must be rejected");

    // P2-1: re-saving the exact same refused code (even different case/hyphens) must NOT send a second hello!
    const sameRefusedPut = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp-auth`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: { code: "zzzzzzzzzzzzzzzz" } }),
    });
    assert.equal(sameRefusedPut.status, 200);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      server.hellos.filter((h) => h.credential === "ZZZZ-ZZZZ-ZZZZ-ZZZZ").length,
      1,
      "re-saving identical refused code must not restart handshake",
    );

    // Recover `grp-auth` by updating its code via PUT /admin-api/connects/grp-auth.
    // Unchanged `grp` must NOT be reset to `connecting` (P2-1).
    const putAuth = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp-auth`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: { code: recoverCode } }),
    });
    assert.equal(putAuth.status, 200);
    const putAuthBody = await putAuth.json();
    assert.equal(
      putAuthBody.connects?.find((c: Json) => c.id === "grp")?.connection?.state,
      "connected",
      "updating grp-auth must not reset unchanged grp to connecting",
    );
    const authMemberId = await waitFor("grp-auth reconnected + memberId persisted", async () => {
      const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
      const g = cfg.connects.find((c: Json) => c.id === "grp-auth")?.group;
      if (!g?.memberId) return null;
      const res = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await res.json();
      return ov.connects?.find((c: Json) => c.id === "grp-auth")?.connection?.state === "connected"
        ? (g.memberId as string)
        : null;
    });

    // 2. Group space: non-mention ignored; @Claude mention creates session with surface `group:grp` (P1-1);
    // concurrent second active connect `grp-auth` writes cursors without clobbering `grp` (P1-2).
    const spaceId = server.group("Eng", ada, [ada, botMemberId]);
    const spaceAuthId = server.group("Ops", ada, [ada, authMemberId]);
    server.say(spaceId, ada, "just chatting without mention");
    server.say(spaceAuthId, ada, "hello @AuthBot ping");
    await new Promise((r) => setTimeout(r, 250));
    const dbCheck0 = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const preRows = dbCheck0.prepare("SELECT key FROM sessions WHERE connect='grp'").all();
    dbCheck0.close();
    assert.equal(preRows.length, 0, "non-mention before session must not open a session");

    // Upload TWO inbound files both named `brief.txt` with different contents (P1-4 distinct ID-prefixed names).
    const inboundBytes1 = Buffer.from("hello-from-group-file-1", "utf8");
    const inboundBytes2 = Buffer.from("hello-from-group-file-2", "utf8");
    const inboundFile = server.upload(spaceId, ada, "brief.txt", "text/plain", inboundBytes1);
    const inboundFile2 = server.upload(spaceId, ada, "brief.txt", "text/plain", inboundBytes2);
    const mentionStamped = server.say(spaceId, ada, "Hey @Claude please review this", { files: [inboundFile.sha256, inboundFile2.sha256] });

    const sessInfo = await waitFor("grp session created from @Claude mention", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const row = db
        .prepare("SELECT key, token, workspace, ws, scope FROM sessions WHERE connect='grp' AND key=? LIMIT 1")
        .get(`grp:${spaceId}:${spaceId}`) as { key: string; token: string; workspace: string; ws: string; scope: string } | undefined;
      db.close();
      return row ?? null;
    });
    assert.equal(sessInfo.ws, "ws_home");
    assert.equal(sessInfo.scope, "thread", "normal thread session must persist scope='thread' (P2-1)");

    // Verify P1-1 (`surface = 'group:grp'`) and P1-4 (`deferred_files` populated with distinct upload_name).
    const dbCheck1 = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const threadRow = dbCheck1
      .prepare("SELECT id, surface, home, title FROM threads WHERE channel=? AND thread_ts=? LIMIT 1")
      .get(spaceId, spaceId) as { id: number; surface: string; home: string | null; title: string | null } | undefined;
    assert.equal(threadRow?.surface, "group:grp", "thread surface must be group:<connectId>");
    // A group's thread is no session's own chat and has no title (hub.ts `openSlackThread`, store.ts `openThread`).
    assert.equal(threadRow?.home, null, "a group thread has no home");
    assert.equal(threadRow?.title, null, "a group thread has no title");
    const defRows = dbCheck1
      .prepare("SELECT file_id, name, upload_name, resolved_at FROM deferred_files WHERE thread=? ORDER BY ord ASC")
      .all(threadRow!.id) as { file_id: string; name: string; upload_name: string; resolved_at: number | null }[];
    dbCheck1.close();
    assert.equal(defRows.length, 2, "both inbound files recorded in deferred_files");
    assert.notEqual(defRows[0].upload_name, defRows[1].upload_name, "same-name files get distinct upload_name");
    assert.equal(defRows[0].resolved_at, null);

    // Verify P1-2: both `grp` and `grp-auth` cursors coexist in group-threads.json.
    await waitFor("group-threads.json retains both grp and grp-auth cursors", () => {
      if (!existsSync(join(data, "group-threads.json"))) return false;
      const gt = JSON.parse(readFileSync(join(data, "group-threads.json"), "utf8"));
      return (gt.grp?.spaces?.[spaceId]?.aseq ?? 0) > 0 && (gt["grp-auth"]?.spaces?.[spaceAuthId]?.aseq ?? 0) > 0;
    });

    // Verify P1-9: live working/done status posted to real ImServer when turn ran.
    await waitFor("live status posted to ImServer", () => server.lives.length >= 1);

    // Follow-up in same thread without @mention routes to the same session.
    server.say(spaceId, ada, "follow-up detail without mention");
    await waitFor("follow-up message recorded, delivered, and turn settled", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const row = db.prepare("SELECT d.delivered_at FROM entries e JOIN threads t ON t.id=e.thread JOIN deliveries d ON d.thread=e.thread AND d.n=e.n AND d.session=? WHERE t.channel=? AND t.thread_ts=? AND e.text='follow-up detail without mention' LIMIT 1").get(sessInfo.key, spaceId, spaceId) as { delivered_at: number | null } | undefined;
      const open = db.prepare("SELECT COUNT(*) AS c FROM turns WHERE session_key=? AND ended_at IS NULL").get(sessInfo.key) as { c: number };
      db.close();
      return Boolean(row && row.delivered_at !== null && open.c === 0);
    });

    // 3. Outbound chat_post, edit, card (decision.ask + decision.resolve), file upload & O_NOFOLLOW symlink rejection, inbound file fetch.
    const toThread = `${spaceId}/${spaceId}`;
    const postRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_post", {
      to: toThread,
      text: "Initial reply from Pion",
    });
    assert.notEqual(postRes.result?.isError, true, `chat_post failed: ${JSON.stringify(postRes)}`);

    const postedMsg = await waitFor("bot reply on ImServer", () =>
      server.messages(spaceId).find((m) => m.author === botMemberId && m.text === "Initial reply from Pion"),
    );

    // Edit the bot's message via chat_post(edit=ts) and verify append-only kind='edit' row (P1-8).
    const editRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_post", {
      to: toThread,
      edit: String(postedMsg.aseq),
      text: "Edited reply from Pion",
    });
    assert.notEqual(editRes.result?.isError, true, `chat_post edit failed: ${JSON.stringify(editRes)}`);
    await waitFor("edited text on ImServer", () =>
      server.messages(spaceId).find((m) => m.id === postedMsg.id && m.text === "Edited reply from Pion"),
    );
    const dbEdit = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const editRows = dbEdit
      .prepare("SELECT kind, text, target FROM entries WHERE thread=? AND kind='edit'")
      .all(threadRow!.id) as { kind: string; text: string; target: number }[];
    dbEdit.close();
    assert.ok(editRows.some((r) => r.text === "Edited reply from Pion" && r.target > 0), "append-only kind='edit' entry recorded");

    // Post a native options card (decision.ask) and resolve it from Ada.
    const cardRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_post", {
      to: toThread,
      text: "Ship release?",
      card: { type: "options", options: [{ label: "Ship", recommended: true }, { label: "Hold" }] },
    });
    assert.notEqual(cardRes.result?.isError, true, `card post failed: ${JSON.stringify(cardRes)}`);
    const askMsg = await waitFor("decision.ask on ImServer", () =>
      server.messages(spaceId).find((m) => m.kind === "decision.ask" && m.text === "Ship release?"),
    );
    const resolved = server.resolve(spaceId, ada, askMsg.id, "Ship");
    assert.ok(typeof resolved.aseq === "number", "decision.resolve accepted");
    await waitFor("decision choice delivered to session", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const rows = db
        .prepare("SELECT text FROM entries e JOIN threads t ON t.id=e.thread WHERE t.channel=? AND t.thread_ts=?")
        .all(spaceId, spaceId) as { text: string }[];
      db.close();
      return rows.some((r) => r.text === "Ship");
    });

    // Verify P1-2: mode='single-session' + requireMention=false routes non-mention messages from TWO spaces to ONE session via `bindings`.
    const singleMemberId = await waitFor("grp-single connected + memberId persisted", async () => {
      const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
      const mid = cfg.connects.find((c: Json) => c.id === "grp-single")?.group?.memberId;
      if (!mid) return null;
      const res = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await res.json();
      return ov.connects?.find((c: Json) => c.id === "grp-single")?.connection?.state === "connected" ? (mid as string) : null;
    });
    const spSingleA = server.group("SingleA", ada, [ada, singleMemberId]);
    server.say(spSingleA, ada, "first non-mention in SingleA");
    await waitFor("grp-single binds first session on SingleA", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const b = db.prepare("SELECT session_key FROM bindings WHERE connect='grp-single'").get() as { session_key: string } | undefined;
      db.close();
      return Boolean(b?.session_key);
    });
    const spSingleB = server.group("SingleB", ada, [ada, singleMemberId]);
    await new Promise((r) => setTimeout(r, 150));
    server.say(spSingleB, ada, "first non-mention in SingleB");
    await waitFor("grp-single binds one session across both spaces", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const b = db.prepare("SELECT session_key FROM bindings WHERE connect='grp-single'").get() as { session_key: string } | undefined;
      if (!b) { db.close(); return false; }
      const ts = db
        .prepare("SELECT COUNT(DISTINCT m.thread) AS c FROM thread_sessions m WHERE m.session=? AND m.connect='grp-single'")
        .get(b.session_key) as { c: number };
      const sc = db.prepare("SELECT COUNT(*) AS c FROM sessions WHERE connect='grp-single'").get() as { c: number };
      db.close();
      return sc.c === 1 && ts.c === 2;
    });

    // Verify P1-2: manually hidden thread records non-mention history and restores visibility on @mention.
    const dbHide = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
    try {
      dbHide.prepare("UPDATE threads SET hidden_at=1, hidden_by='manual' WHERE id=?").run(threadRow!.id);
    } finally {
      dbHide.close();
    }
    server.say(spaceId, ada, "chatter while hidden");
    await waitFor("hidden thread still records non-mention message", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const r = db.prepare("SELECT text FROM entries WHERE thread=? AND text='chatter while hidden'").get(threadRow!.id);
      const h = db.prepare("SELECT hidden_at FROM threads WHERE id=?").get(threadRow!.id) as { hidden_at: number | null };
      db.close();
      return Boolean(r) && h.hidden_at !== null;
    });
    server.say(spaceId, ada, "Hey @Claude please wake up");
    await waitFor("mention restores manually hidden thread and settles turn", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const h = db.prepare("SELECT hidden_at FROM threads WHERE id=?").get(threadRow!.id) as { hidden_at: number | null };
      const del = db.prepare("SELECT d.delivered_at FROM entries e JOIN deliveries d ON d.thread=e.thread AND d.n=e.n AND d.session=? WHERE e.thread=? AND e.text='Hey @Claude please wake up' LIMIT 1").get(sessInfo.key, threadRow!.id) as { delivered_at: number | null } | undefined;
      const open = db.prepare("SELECT COUNT(*) AS c FROM turns WHERE session_key=? AND ended_at IS NULL").get(sessInfo.key) as { c: number };
      db.close();
      return h.hidden_at === null && Boolean(del && del.delivered_at !== null && open.c === 0);
    });

    // Verify P1-1: 4,000 Chinese chars (12,000 bytes) split cleanly on UTF-8 boundary and pass anchor signature verification.
    const longZh = "汉".repeat(4000);
    const zhPostRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_post", { to: toThread, text: longZh });
    assert.notEqual(zhPostRes.result?.isError, true, `4000-char Chinese chat_post failed: ${JSON.stringify(zhPostRes)}`);
    await waitFor("4000 Chinese chars accepted by ImServer", () => {
      const joined = server
        .messages(spaceId)
        .filter((m) => m.author === botMemberId && m.text.startsWith("汉"))
        .map((m) => m.text)
        .join("");
      return joined === longZh;
    });

    // Outbound file upload + symlink O_NOFOLLOW refusal.
    const outFile = join(sessInfo.workspace, "report.txt");
    writeFileSync(outFile, "group-outbound-payload");
    const uploadRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_post", {
      to: toThread,
      text: "Here is the report",
      files: [outFile],
    });
    assert.notEqual(uploadRes.result?.isError, true, `file upload failed: ${JSON.stringify(uploadRes)}`);
    const withFile = await waitFor("uploaded file message on ImServer", () =>
      server.messages(spaceId).find((m) => m.author === botMemberId && m.text === "Here is the report" && m.files.length === 1),
    );
    const storedFile = server.spaces.get(spaceId)?.files.get(withFile.files[0].sha256);
    assert.equal(storedFile?.bytes.toString("utf8"), "group-outbound-payload");

    const symTarget = join(dir, "outside.secret");
    writeFileSync(symTarget, "TOP_SECRET");
    const symFile = join(sessInfo.workspace, "escape.txt");
    symlinkSync(symTarget, symFile);
    const symRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_post", {
      to: toThread,
      text: "Should be refused",
      files: [symFile],
    });
    assert.equal(symRes.result?.isError, true, "leaf symlink upload must be refused by O_NOFOLLOW");

    // Parent-directory symlink escape must also be refused (P1-3).
    const outsideDir = join(dir, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "secret.txt"), "OUTSIDE_DIR_SECRET");
    const symDir = join(sessInfo.workspace, "symdir");
    symlinkSync(outsideDir, symDir);
    const symDirRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_post", {
      to: toThread,
      text: "Should be refused parent symlink",
      files: [join(symDir, "secret.txt")],
    });
    assert.equal(symDirRes.result?.isError, true, "parent-dir symlink upload must be refused by segment O_NOFOLLOW");

    // Inbound file download via chat_history(fetch=[...]) checks deferred_files ownership and distinct ID-prefixed names (P1-4).
    const unknownFetch = await mcpCall(host.mcpPort, sessInfo.token, "chat_history", {
      to: toThread,
      fetch: ["0000000000000000000000000000000000000000000000000000000000000000"],
    });
    assert.equal(unknownFetch.result?.isError, true, "unknown file_id must be rejected");

    const fetchRes = await mcpCall(host.mcpPort, sessInfo.token, "chat_history", {
      to: toThread,
      fetch: [inboundFile.sha256, inboundFile2.sha256],
    });
    assert.notEqual(fetchRes.result?.isError, true, `chat_history fetch failed: ${JSON.stringify(fetchRes)}`);
    const fetchedPath1 = join(sessInfo.workspace, "uploads", defRows[0].upload_name);
    const fetchedPath2 = join(sessInfo.workspace, "uploads", defRows[1].upload_name);
    assert.ok(existsSync(fetchedPath1) && existsSync(fetchedPath2), "both distinct ID-prefixed files exist in uploads/");
    assert.equal(readFileSync(fetchedPath1, "utf8"), "hello-from-group-file-1");
    assert.equal(readFileSync(fetchedPath2, "utf8"), "hello-from-group-file-2");
    const dbResolved = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const resolvedCount = dbResolved
      .prepare("SELECT COUNT(*) AS c FROM deferred_files WHERE thread=? AND resolved_at IS NOT NULL")
      .get(threadRow!.id) as { c: number };
    const attEditRows = dbResolved
      .prepare("SELECT attachments FROM entries WHERE thread=? AND kind='edit' AND attachments IS NOT NULL ORDER BY n DESC LIMIT 1")
      .get(threadRow!.id) as { attachments: string } | undefined;
    dbResolved.close();
    assert.equal(resolvedCount.c, 2, "deferred_files marked resolved_at");
    assert.ok(attEditRows?.attachments && attEditRows.attachments.includes(defRows[0].upload_name), "entries.attachments populated on resolve");

    // P1-4: second fetch reuses local file without re-GETting from anchor (unlink server copy to prove zero GET).
    server.spaces.get(spaceId)?.files.delete(inboundFile.sha256);
    const fetchAgain = await mcpCall(host.mcpPort, sessInfo.token, "chat_history", {
      to: toThread,
      fetch: [inboundFile.sha256],
    });
    assert.notEqual(fetchAgain.result?.isError, true, `second fetch must reuse local copy: ${JSON.stringify(fetchAgain)}`);

    // P1-3: text-only edit after attachment resolution MUST preserve both resolved attachments in `merged` view.
    server.edit(spaceId, ada, mentionStamped.id, "Hey @Claude edited caption");
    await waitFor("edited caption preserves resolved attachments in merged view", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const row = db
        .prepare("SELECT text, attachments FROM merged WHERE thread=? AND text='Hey @Claude edited caption' LIMIT 1")
        .get(threadRow!.id) as { text: string; attachments: string | null } | undefined;
      db.close();
      return Boolean(
        row?.attachments &&
          row.attachments.includes(defRows[0].upload_name) &&
          row.attachments.includes(defRows[1].upload_name),
      );
    });

    // P1-1: switching `grp-single` (single-session) to another joined workspace creates a new bound session there.
    const moveSingleRes = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp-single`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: "ws_second" }),
    });
    assert.equal(moveSingleRes.status, 200);
    const moveSingleBody = await moveSingleRes.json();
    assert.notEqual(
      moveSingleBody.connects?.find((x: Json) => x.id === "grp-single")?.connection?.state,
      "connected",
      "workspace switch PUT must immediately clear stale connected state",
    );
    await waitFor("grp-single reconnected in ws_second", async () => {
      const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
      const cg = cfg.connects?.find((x: Json) => x.id === "grp-single");
      if (cg?.workspace !== "ws_second") return false;
      const res = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await res.json();
      return ov.connects?.find((x: Json) => x.id === "grp-single")?.connection?.state === "connected";
    });
    const spSingleWs2 = server.group("SingleWs2", ada, [ada, singleMemberId]);
    await waitFor("grp-single recorded SingleWs2 space cursor", () => {
      if (!existsSync(join(data, "group-threads.json"))) return false;
      const gt = JSON.parse(readFileSync(join(data, "group-threads.json"), "utf8"));
      return (gt["grp-single"]?.spaces?.[spSingleWs2]?.aseq ?? 0) > 0;
    });
    server.say(spSingleWs2, ada, "hello after workspace switch");
    await waitFor("grp-single created new bound session in ws_second and recorded message", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const b = db
        .prepare("SELECT b.session_key, s.ws FROM bindings b JOIN sessions s ON s.key=b.session_key WHERE b.connect='grp-single'")
        .get() as { session_key: string; ws: string } | undefined;
      if (!b || b.ws !== "ws_second") { db.close(); return false; }
      const e = db.prepare("SELECT 1 FROM entries WHERE text='hello after workspace switch' LIMIT 1").get();
      db.close();
      return Boolean(e);
    });

    // P1-2: deleting an ONLINE Group connect (`grp-auth`) must NOT block Sessions actor (completes << 5s, concurrent overview unblocked).
    const tDelStart = Date.now();
    const [delAuthRes, concOvRes] = await Promise.all([
      fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp-auth`, { method: "DELETE" }),
      fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`),
    ]);
    const delElapsedMs = Date.now() - tDelStart;
    assert.equal(delAuthRes.status, 200, "online DELETE grp-auth returned 200");
    assert.equal(concOvRes.status, 200, "concurrent GET /overview unblocked");
    assert.ok(delElapsedMs < 1500, `online DELETE must not self-deadlock (took ${delElapsedMs}ms)`);
    const afterAuthDelThreads = JSON.parse(readFileSync(join(data, "group-threads.json"), "utf8"));
    assert.equal("grp-auth" in afterAuthDelThreads, false, "grp-auth cleaned from group-threads.json after worker exit");
    assert.equal("grp" in afterAuthDelThreads, true, "deleting grp-auth preserves grp in group-threads.json");

    // P1-3 (R4): branching a new topic from a parent message with text + 2 files carries parent text & deferred files into child thread.
    const bf1 = server.upload(spaceId, ada, "branch1.txt", "text/plain", Buffer.from("branch-file-one", "utf8"));
    const bf2 = server.upload(spaceId, ada, "branch2.txt", "text/plain", Buffer.from("branch-file-two", "utf8"));
    const parentMsg = server.say(spaceId, ada, "Parent context line 1\nParent line 2", { files: [bf1.sha256, bf2.sha256] });
    const branchTopic = server.topic(spaceId, ada, "Branch review", parentMsg.id);
    server.say(spaceId, ada, "Hey @Claude inspect branch", { topic: branchTopic });
    const branchSess = await waitFor("branched topic session created with parent text & 2 deferred files", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const srow = db
        .prepare("SELECT key, token, workspace FROM sessions WHERE connect='grp' AND key=? LIMIT 1")
        .get(`grp:${spaceId}:${branchTopic}`) as { key: string; token: string; workspace: string } | undefined;
      if (!srow) { db.close(); return null; }
      const trow = db.prepare("SELECT id FROM threads WHERE channel=? AND thread_ts=? LIMIT 1").get(spaceId, branchTopic) as { id: number } | undefined;
      if (!trow) { db.close(); return null; }
      const erow = db.prepare("SELECT text FROM entries WHERE thread=? ORDER BY n ASC LIMIT 1").get(trow.id) as { text: string } | undefined;
      const dcnt = db.prepare("SELECT COUNT(*) AS c FROM deferred_files WHERE thread=?").get(trow.id) as { c: number };
      db.close();
      if (!erow?.text?.includes("> Parent context line 1") || dcnt.c < 2) return null;
      return srow;
    });
    const branchFetch = await mcpCall(host.mcpPort, branchSess.token, "chat_history", {
      to: `${spaceId}/${branchTopic}`,
      fetch: [bf1.sha256, bf2.sha256],
    });
    assert.notEqual(branchFetch.result?.isError, true, `branched topic fetch of parent files failed: ${JSON.stringify(branchFetch)}`);

    // P1-1 (R4): switching normal thread connect `grp` from ws_home -> ws_second creates an isolated session in ws_second on same space.
    const moveGrpRes = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspace: "ws_second" }),
    });
    assert.equal(moveGrpRes.status, 200);
    const moveGrpBody = await moveGrpRes.json();
    assert.notEqual(
      moveGrpBody.connects?.find((x: Json) => x.id === "grp")?.connection?.state,
      "connected",
      "workspace switch PUT for grp must immediately clear stale connected state",
    );
    await waitFor("grp reconnected in ws_second", async () => {
      const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
      if (cfg.connects?.find((x: Json) => x.id === "grp")?.workspace !== "ws_second") return false;
      const res = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await res.json();
      return ov.connects?.find((x: Json) => x.id === "grp")?.connection?.state === "connected";
    });
    server.say(spaceId, ada, "Hey @Claude now in ws_second");
    await waitFor("normal thread connect grp opened new isolated session in ws_second", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const s2 = db
        .prepare("SELECT key, ws FROM sessions WHERE connect='grp' AND ws='ws_second' LIMIT 1")
        .get() as { key: string; ws: string } | undefined;
      const e2 = db.prepare("SELECT 1 FROM entries WHERE text='Hey @Claude now in ws_second' LIMIT 1").get();
      const s1 = db
        .prepare("SELECT key FROM sessions WHERE connect='grp' AND ws='ws_home' AND key=? LIMIT 1")
        .get(`grp:${spaceId}:${spaceId}`);
      db.close();
      return Boolean(s2 && e2 && s1);
    });

    // P1-2 (R4): deleting a connect (`grp-single`) while it is in reconnect backoff returns 200 in < 500ms and clears group-threads.json.
    const badUnreachPut = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp-single`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ group: { server: "1".repeat(64), relays: ["http://127.0.0.1:1"], code: server.code() } }),
    });
    assert.equal(badUnreachPut.status, 200);
    await waitFor("grp-single entered reconnect backoff", async () => {
      const res = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await res.json();
      const conn = ov.connects?.find((x: Json) => x.id === "grp-single")?.connection;
      return Boolean(conn && conn.state !== "connected" && conn.error);
    });
    const tBackoffDel = Date.now();
    const delBackoffRes = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp-single`, { method: "DELETE" });
    const backoffDelMs = Date.now() - tBackoffDel;
    assert.equal(delBackoffRes.status, 200, "DELETE during reconnect backoff must return 200");
    assert.ok(backoffDelMs < 1000, `DELETE during reconnect backoff must wake immediately (took ${backoffDelMs}ms)`);
    const afterBackoffDelThreads = JSON.parse(readFileSync(join(data, "group-threads.json"), "utf8"));
    assert.equal("grp-single" in afterBackoffDelThreads, false, "grp-single cursors cleaned after backoff DELETE");

    // P1-4 (R5): same-topic reply to a pre-session message brings in parent blockquote + deferred attachment.
    const spacePre = server.group("PreSessionRoom", ada, [ada, botMemberId]);
    const agendaBuf = Buffer.from("Q4 roadmap items\nline 2\n");
    const agendaRef = server.upload(spacePre, ada, "agenda.txt", "text/plain", agendaBuf);
    const preMsg = server.say(spacePre, ada, "Initial agenda before bot", { files: [agendaRef.sha256] });
    server.say(spacePre, ada, "@Claude please open this space");
    const preSession = await waitFor("pre-session space opened on mention", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const row = db
        .prepare("SELECT s.key, s.token, s.workspace, t.id AS tid FROM threads t JOIN thread_sessions m ON m.thread=t.id JOIN sessions s ON s.key=m.session WHERE t.channel=? AND t.surface='group:grp' LIMIT 1")
        .get(spacePre) as { key: string; token: string; workspace: string; tid: number } | undefined;
      db.close();
      return row ?? null;
    });
    server.say(spacePre, ada, "Look at this earlier note", { replyTo: preMsg.id });
    const preReplyEntry = await waitFor("same-topic reply includes pre-session parent text & deferred file", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const e = db
        .prepare("SELECT text FROM entries WHERE thread=? AND text LIKE '%Look at this earlier note%' LIMIT 1")
        .get(preSession.tid) as { text: string } | undefined;
      const df = db
        .prepare("SELECT file_id, name, upload_name FROM deferred_files WHERE thread=? AND file_id=? LIMIT 1")
        .get(preSession.tid, agendaRef.sha256) as { file_id: string; name: string; upload_name: string } | undefined;
      db.close();
      return e && df ? { text: e.text, df } : null;
    });
    assert.ok(preReplyEntry.text.includes("> Initial agenda before bot"), `expected parent blockquote, got: ${preReplyEntry.text}`);
    const preFetchRes = await mcpCall(host.mcpPort, preSession.token, "chat_history", {
      to: `${spacePre}/${spacePre}`,
      fetch: [agendaRef.sha256],
    });
    assert.equal(preFetchRes.result?.isError, undefined, `expected agenda.txt fetch ok, got ${JSON.stringify(preFetchRes)}`);
    const fetchedAgendaPath = join(preSession.workspace, "uploads", preReplyEntry.df.upload_name);
    assert.equal(readFileSync(fetchedAgendaPath, "utf8"), agendaBuf.toString("utf8"), "pre-session quoted attachment matches byte-for-byte");
    // P2 (R6): quoting the same pre-session parent a second time must NOT insert a duplicate deferred_files row.
    server.say(spacePre, ada, "Quoting that same note again", { replyTo: preMsg.id });
    await waitFor("second quote landed in entries", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const e2 = db.prepare("SELECT 1 FROM entries WHERE thread=? AND text LIKE '%Quoting that same note again%' LIMIT 1").get(preSession.tid);
      db.close();
      return Boolean(e2);
    });
    const dfCountDb = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const dfCountRow = dfCountDb
      .prepare("SELECT COUNT(*) AS c FROM deferred_files WHERE thread=? AND file_id=?")
      .get(preSession.tid, agendaRef.sha256) as { c: number };
    dfCountDb.close();
    assert.equal(dfCountRow.c, 1, `re-quoting same parent must keep 1 deferred_files row, got ${dfCountRow.c}`);
    // P2 (R7): two separate explicit messages attaching the SAME file both keep deferred_files rows and resolve [1, 1].
    const sharedBuf = Buffer.from("shared-attachment-payload");
    const sharedRef1 = server.upload(spacePre, ada, "shared.txt", "text/plain", sharedBuf);
    server.say(spacePre, ada, "Explicit attach one", { files: [sharedRef1.sha256] });
    const sharedRef = server.upload(spacePre, ada, "shared.txt", "text/plain", sharedBuf);
    server.say(spacePre, ada, "Explicit attach two", { files: [sharedRef.sha256] });
    await waitFor("both explicit messages registered in deferred_files", () => {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      const r = db
        .prepare("SELECT COUNT(*) AS c FROM deferred_files WHERE thread=? AND file_id=?")
        .get(preSession.tid, sharedRef.sha256) as { c: number };
      db.close();
      return r.c === 2;
    });
    const sharedFetchRes = await mcpCall(host.mcpPort, preSession.token, "chat_history", {
      to: `${spacePre}/${spacePre}`,
      fetch: [sharedRef.sha256],
    });
    assert.equal(sharedFetchRes.result?.isError, undefined, `shared file fetch ok: ${JSON.stringify(sharedFetchRes)}`);
    const sharedMergedDb = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    const sharedEditRows = sharedMergedDb
      .prepare("SELECT target, attachments FROM entries WHERE thread=? AND kind='edit' AND attachments LIKE '%shared.txt%'")
      .all(preSession.tid) as Array<{ target: number; attachments: string }>;
    sharedMergedDb.close();
    assert.equal(new Set(sharedEditRows.map((r) => r.target)).size, 2, "both explicit messages resolved shared.txt [1, 1]");

    // 4. Disable via PUT & Delete via DELETE /admin-api/connects/:id.
    const disableRes = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    await waitFor("grp disabled in overview", async () => {
      const res = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/overview`);
      const ov = await res.json();
      return ov.connects?.find((c: Json) => c.id === "grp")?.connection?.state === "disabled";
    });

    const delRes = await fetch(`http://127.0.0.1:${host.mcpPort}/admin-api/connects/grp`, { method: "DELETE" });
    assert.equal(delRes.status, 200);
    const afterDelCfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
    assert.equal(afterDelCfg.connects.some((c: Json) => c.id === "grp"), false, "grp removed from config.json");
    const afterDelThreads = JSON.parse(readFileSync(join(data, "group-threads.json"), "utf8"));
    assert.equal("grp" in afterDelThreads, false, "grp cleaned from group-threads.json");

    // P1-2 + P1-1 (R5): dedicated mock anchor verifying:
    // (a) reconnect first POST /sync returning 503 drains out_ch fast, auto-reconnects to 200, and restores connected state;
    // (b) delayed file upload timing out at STILLFAIL_GROUP_POST_TIMEOUT_MS cancels post so 0 ghost POST /events ever land.
    const r5Dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "pion-group-r5-"));
    const r5Data = join(r5Dir, "data");
    mkdirSync(join(r5Data, "mesh"), { recursive: true });
    const r5Ep = await mesh.bind({
      secretKey: randomBytes(32),
      alpns: [Buffer.from("im/2")],
      relayUrls: [],
      discovery: false,
      bindAddr: "127.0.0.1:0",
    });
    const r5Id = r5Ep.id();
    const r5Ips = r5Ep.sockets().filter((s) => s.startsWith("127.0.0.1"));
    let r5SyncCount = 0;
    let r5ActiveConn: Json = null;
    let r5DelayUploadsMs = 0;
    let r5DelayDecisionRefuseMs = 0;
    let r5DelayEventAcceptMs = 0;
    const r5PostedEvents: string[] = [];
    let r5AcceptOpen = true;
    (async () => {
      while (r5AcceptOpen) {
        let c: Json;
        try {
          c = await r5Ep.accept();
        } catch {
          break;
        }
        r5ActiveConn = c;
        door(c, () => ({
          line: { ok: true, member: "u_r5_bot", name: "Claude", owner: false, joined: true },
          renew: () => ({ ok: true, member: "u_r5_bot" }),
          stream: () => async (asked: Json) => {
            const m = asked.head.method;
            const p = asked.head.path;
            const body = await asked.reader.rest();
            if (m === "GET" && p === "/events") {
              await asked.stream.write(Buffer.from(JSON.stringify({ status: 200, headers: { "content-type": "text/event-stream" } }) + "\n"));
              await new Promise(() => {});
            } else if (m === "GET" && p === "/members") {
              await send(asked.stream, { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ members: [{ id: "u_r5_bot", name: "Claude" }] })) });
              await asked.stream.finish().catch(() => {});
            } else if (m === "POST" && p === "/sync") {
              r5SyncCount++;
              if (r5SyncCount === 2) {
                await send(asked.stream, { status: 503, headers: {}, body: Buffer.from(JSON.stringify({ error: "transient" })) });
              } else {
                await send(asked.stream, { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ spaces: [], events: [], more: false })) });
              }
              await asked.stream.finish().catch(() => {});
            } else if (m === "POST" && p.includes("/files")) {
              if (r5DelayUploadsMs > 0) await new Promise((r) => setTimeout(r, r5DelayUploadsMs));
              const sha = "a".repeat(64);
              await send(asked.stream, {
                status: 200,
                headers: {},
                body: Buffer.from(JSON.stringify({ file: { sha256: sha, name: "slow.txt", mime: "text/plain", size: body.length } })),
              });
              await asked.stream.finish().catch(() => {});
            } else if (m === "POST" && p === "/events") {
              const rawEv = body.toString("utf8");
              if (r5DelayDecisionRefuseMs > 0 && rawEv.includes('"decision.ask"')) {
                await new Promise((r) => setTimeout(r, r5DelayDecisionRefuseMs));
                r5PostedEvents.push(rawEv);
                await send(asked.stream, {
                  status: 200,
                  headers: {},
                  body: Buffer.from(JSON.stringify({ results: [{ why: "unsupported" }] })),
                });
                await asked.stream.finish().catch(() => {});
                return;
              }
              if (r5DelayEventAcceptMs > 0) {
                await new Promise((r) => setTimeout(r, r5DelayEventAcceptMs));
              }
              r5PostedEvents.push(rawEv);
              await send(asked.stream, {
                status: 200,
                headers: {},
                body: Buffer.from(JSON.stringify({ results: [{ id: `ev_${r5PostedEvents.length}`, aseq: r5PostedEvents.length }] })),
              });
              await asked.stream.finish().catch(() => {});
            } else {
              await send(asked.stream, { status: 200, headers: {}, body: Buffer.from("{}") });
              await asked.stream.finish().catch(() => {});
            }
          },
        })).catch(() => {});
      }
    })().catch(() => {});

    writeFileSync(
      join(r5Data, "mesh", "cloud.json"),
      JSON.stringify({
        workspace: "ws_home",
        workspace_name: "Home WS",
        station: "st_r5",
        name: "box-r5",
        joined: [],
        peers: [],
        removed_at: null,
        rig: null,
      }),
    );
    writeFileSync(
      join(r5Data, "config.json"),
      JSON.stringify({
        language: "zh",
        profiles: [{ id: "cc", runtime: "claude", home: claudeHome, enabled: true, model: "claude-sonnet-4-6" }],
        connects: [
          {
            id: "grp-r5",
            kind: "group",
            enabled: true,
            workspace: "ws_home",
            bind: { runtime: "claude", profile: "cc" },
            group: {
              server: r5Id,
              relays: ["https://relay.example"],
              ips: r5Ips,
              key: randomBytes(32).toString("hex"),
              botName: "Claude",
              memberId: "u_r5_bot",
              joined: true,
            },
          },
        ],
      }),
    );
    const r5Host = await startHost(bin, r5Data, {
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      STILLFAIL_GROUP_PING_MS: "2000",
      STILLFAIL_GROUP_STALE_MS: "5000",
      STILLFAIL_GROUP_POST_TIMEOUT_MS: "1200",
    });
    try {
      await waitFor("grp-r5 initial connected", async () => {
        const ov = await (await fetch(`http://127.0.0.1:${r5Host.mcpPort}/admin-api/overview`)).json();
        return ov.connects?.find((c: Json) => c.id === "grp-r5")?.connection?.state === "connected";
      });
      // Seed a session + thread directly in r5Data SQLite so we can invoke MCP chat_post directly against grp-r5.
      const r5Ws = join(r5Data, "sessions", "grp-r5", "s_r5", "workspace");
      mkdirSync(r5Ws, { recursive: true });
      const r5Token = randomBytes(16).toString("hex");
      const r5Db = new DatabaseSync(join(r5Data, "stillfail.db"), { timeout: 5000 });
      let tRow!: { id: number };
      try {
        const nowMs = Date.now();
        r5Db.prepare("INSERT INTO sessions(key,connect,scope,title,created_by,runtime,profile,model,effort,workspace,token,created_at,last_active_at,ws) VALUES('s_r5','grp-r5','thread','sp_r5','ada','claude','cc',NULL,NULL,?,?,?,?,'ws_home')").run(r5Ws, r5Token, nowMs, nowMs);
        tRow = r5Db.prepare("INSERT INTO threads(surface,channel,thread_ts,title,created_by,created_at,home) VALUES('group:grp-r5','sp_r5','sp_r5','sp_r5','ada',?,'s_r5') RETURNING id").get(nowMs) as { id: number };
        r5Db.prepare("INSERT INTO thread_sessions(thread,session,connect,joined_at) VALUES(?,'s_r5','grp-r5',?)").run(tRow.id, nowMs);
      } finally {
        r5Db.close();
      }

      // (a) Cut connection -> reconnect's first POST /sync returns 503 -> worker must NOT hang, must auto-reconnect to sync #3 (200) -> connected!
      r5ActiveConn.close(0, "cut-for-503");
      await waitFor("grp-r5 recovered after 503 sync to syncCount>=3 and connected", async () => {
        if (r5SyncCount < 3) return false;
        const ov = await (await fetch(`http://127.0.0.1:${r5Host.mcpPort}/admin-api/overview`)).json();
        return ov.connects?.find((c: Json) => c.id === "grp-r5")?.connection?.state === "connected";
      }, 10_000);
      const okPost = await mcpCall(r5Host.mcpPort, r5Token, "chat_post", {
        to: "sp_r5/sp_r5",
        text: "after 503 recovery",
      });
      assert.equal(okPost.result?.isError, undefined, `post after 503 recovery must succeed, got ${JSON.stringify(okPost)}`);
      assert.equal(r5PostedEvents.length, 1, "1 event posted after 503 recovery");

      // (b) P1-1: delayed upload exceeds STILLFAIL_GROUP_POST_TIMEOUT_MS (1200ms) -> caller gets timeout error AND 0 ghost POST /events land after upload finishes!
      const slowFile = join(r5Ws, "slow.txt");
      writeFileSync(slowFile, "slow upload payload");
      r5DelayUploadsMs = 2400;
      const tSlow = Date.now();
      const timedOutPost = await mcpCall(r5Host.mcpPort, r5Token, "chat_post", {
        to: "sp_r5/sp_r5",
        text: "ghost message must never land",
        files: [slowFile],
      });
      const slowMs = Date.now() - tSlow;
      assert.equal(timedOutPost.result?.isError, true, `delayed upload must time out, got ${JSON.stringify(timedOutPost)}`);
      assert.ok(slowMs < 2200, `timeout must return near 1200ms deadline, took ${slowMs}ms`);
      // Wait for the delayed POST /files response to return to aux worker; verify NO ghost POST /events is ever sent!
      await new Promise((r) => setTimeout(r, 1800));
      assert.equal(r5PostedEvents.length, 1, `timed-out post must NOT land ghost message (events=${r5PostedEvents.length})`);

      // (c) P1 (R6): delayed decision.ask refusal after caller timeout must NOT send fallback msg.post!
      r5DelayUploadsMs = 0;
      r5DelayDecisionRefuseMs = 1800;
      const cardTimeoutPost = await mcpCall(r5Host.mcpPort, r5Token, "chat_post", {
        to: "sp_r5/sp_r5",
        text: "Proceed with rollout?",
        card: { type: "options", assignee: "ada@example.com", options: [{ label: "Yes" }, { label: "No" }] },
      });
      assert.equal(cardTimeoutPost.result?.isError, true, `delayed decision.ask must time out, got ${JSON.stringify(cardTimeoutPost)}`);
      await new Promise((r) => setTimeout(r, 1200));
      const fallbackPosts = r5PostedEvents.filter((ev) => ev.includes("Proceed with rollout?") && ev.includes('"msg.post"'));
      assert.equal(fallbackPosts.length, 0, `timed-out decision.ask must NOT emit fallback msg.post (got ${fallbackPosts.length})`);

      // (d) P1-1 (R7): multi-part long post where part 0 is accepted late after caller timeout -> part 1 aborts, part 0 persists locally with full author & agent_identity!
      r5DelayDecisionRefuseMs = 0;
      r5DelayEventAcceptMs = 1600;
      const beforeChunkCount = r5PostedEvents.length;
      const longText = "A".repeat(10_500);
      const longTimeoutRes = await mcpCall(r5Host.mcpPort, r5Token, "chat_post", {
        to: "sp_r5/sp_r5",
        text: longText,
      });
      assert.equal(longTimeoutRes.result?.isError, true, "delayed multi-part post must time out for caller");
      await waitFor("late-accepted part 0 persisted in SQLite with author=s_r5", () => {
        const db = new DatabaseSync(join(r5Data, "stillfail.db"), { readOnly: true, timeout: 5000 });
        const row = db
          .prepare("SELECT author, agent_identity, length(text) AS len FROM entries WHERE thread=? AND author='s_r5' AND length(text)=10000 LIMIT 1")
          .get(tRow.id) as { author: string; agent_identity: string | null; len: number } | undefined;
        db.close();
        return row && row.agent_identity ? row : null;
      }, 6000);
      assert.equal(r5PostedEvents.length - beforeChunkCount, 1, "part 1 must NOT be sent after timeout");

      // (e) P1-2 (R7): late-accepted decision.ask preserves author, agent_identity, and card JSON in SQLite!
      const lateCardRes = await mcpCall(r5Host.mcpPort, r5Token, "chat_post", {
        to: "sp_r5/sp_r5",
        text: "Late accepted card?",
        card: { type: "options", assignee: "ada@example.com", options: [{ label: "Ship" }, { label: "Hold" }] },
      });
      assert.equal(lateCardRes.result?.isError, true, "delayed decision.ask accept must time out for caller");
      const lateCardRow = await waitFor("late-accepted decision.ask persisted with card + author + agent_identity", () => {
        const db = new DatabaseSync(join(r5Data, "stillfail.db"), { readOnly: true, timeout: 5000 });
        const row = db
          .prepare("SELECT author, agent_identity, card FROM entries WHERE thread=? AND text='Late accepted card?' LIMIT 1")
          .get(tRow.id) as { author: string; agent_identity: string | null; card: string | null } | undefined;
        db.close();
        return row ?? null;
      }, 6000);
      assert.equal(lateCardRow.author, "s_r5", "late decision.ask preserves session author");
      assert.ok(lateCardRow.agent_identity, "late decision.ask preserves agent_identity");
      assert.ok(lateCardRow.card && lateCardRow.card.includes("Ship"), `late decision.ask preserves card JSON, got ${lateCardRow.card}`);
    } finally {
      r5AcceptOpen = false;
      await stopHost(r5Host.child);
      await r5Ep.close(true);
      rmSync(r5Dir, { recursive: true, force: true });
    }
  } finally {
    await stopHost(host.child);
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
