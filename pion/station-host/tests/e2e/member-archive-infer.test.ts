// A member's archive and unarchive and the one-shot model routes over the member door of the host (api/routes/hub.ts
// `POST|DELETE /threads/:id/archive`, `DELETE /sessions/:key/archive`, `POST /threads/:id/regenerate-title`,
// `POST /threads/:id/selection-intent`): a chat archived, its workspace and transcripts packed as the packers pack them
// (a GNU `workspace.tar.zst`, a worktree locked for the room, segmented `.jsonl.zst` transcripts, the `cold` mark, the
// transcript copy), then shown again: every file back where it was, with what was written beside the packed tree since,
// the worktree let go, the stream told; a chat brought back by a message waits for its files before its turn. A title
// and a selection's intent asked of a fake Claude Code run text-only, the title kept. Under scripts/native.ts run (mesh
// runner), as member-reads.test.ts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, rows, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

async function ask(conn: Connection, method: string, path: string, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + path, headers: bytes ? { "content-type": "application/json", "stillfail-lang": "en" } : { "stillfail-lang": "en" } });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return { status: head.status as number, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

/// The member's event stream, what it was told kept as it comes.
async function follow(conn: Connection) {
  const stream = await conn.openBi();
  await writeLine(stream, { method: "GET", path: "/admin/api/events?noping=1", headers: {} });
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  assert.equal(head.status, 200, JSON.stringify(head));
  const told = { text: "" };
  void (async () => {
    for (;;) {
      const chunk = await reader.chunk().catch(() => null);
      if (chunk === null) return;
      told.text += chunk.toString("utf8");
    }
  })();
  return told;
}

const write = (data: string, sql: string, ...params: (string | number | null)[]) => {
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    db.prepare(sql).run(...params);
  } finally {
    db.close();
  }
};

const run = (cmd: string, args: string[], cwd?: string) => {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } });
  assert.equal(r.status, 0, `${cmd} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};

const claudeProject = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/// A room packed as the packers leave it (archive.ts `packWorkspaceIf`, `packFile`; cold.ts `pack`): its worktrees
/// locked for it, the workspace in a GNU tar compressed by zstd, the tree emptied, the transcripts compressed beside
/// where they were, the room marked cold, the transcript copy kept.
function pack(data: string, key: string, workspace: string, transcripts: string[]) {
  const room = join(workspace, "..");
  const marker = `still.fail archived workspace: ${room}\n`;
  const locks: string[] = [];
  for (const wt of readdirSync(join(data, "repos", "r", ".git", "worktrees"))) {
    const locked = join(data, "repos", "r", ".git", "worktrees", wt, "locked");
    writeFileSync(locked, marker);
    locks.push(locked);
  }
  writeFileSync(join(room, "workspace-locks.json"), JSON.stringify(locks));
  run("tar", ["--zstd", "--format=gnu", "--one-file-system", "-C", workspace, "-cf", join(room, "workspace.tar.zst"), "."]);
  run("chmod", ["-R", "u+w", workspace]);
  rmSync(workspace, { recursive: true, force: true });
  mkdirSync(workspace);
  for (const t of transcripts) run("zstd", ["-q", "--rm", "-f", "--", t]);
  writeFileSync(join(room, "cold"), "workspace and history may be compressed\n");
  mkdirSync(join(data, "archive", "transcripts"), { recursive: true });
  writeFileSync(join(data, "archive", "transcripts", `${key}.jsonl.zst`), "copy");
}

function station(fakeClaude?: string) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles: [{ id: "p", name: "p", runtime: "claude", home: "homes/p", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }] });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] }], grant_keys: grantKeys, joined: [] };
  return { a, membership, signMemberJwt, fakeClaude };
}

async function start(s: ReturnType<typeof station>) {
  const p = await plane(() => ({ ...s.membership, workspaces: [] }));
  mkdirSync(join(s.a.data, "mesh"), { recursive: true });
  writeFileSync(join(s.a.data, "mesh", "cloud.json"), JSON.stringify({ ...s.membership, station: s.a.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));
  const path = binOf("r-reply");
  // (what the station takes an archive apart with, as on any machine it runs on)
  for (const tool of ["tar", "zstd"]) {
    const found = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"].map((d) => join(d, tool)).find((p) => existsSync(p));
    assert.ok(found !== undefined, `no ${tool} here`);
    symlinkSync(found, join(path, tool));
  }
  if (s.fakeClaude !== undefined) {
    writeFileSync(join(path, "claude"), s.fakeClaude);
    chmodSync(join(path, "claude"), 0o755);
  }
  const out = fresh("out");
  const host = await launch(s.a.data, s.a.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", STILLFAIL_SLACK_API: "http://127.0.0.1:9" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const port = await given("mesh listening", () => host.meshPort(), host.err);
  await given("online at the plane", () => readJson(join(s.a.data, "run", "presence.json"))?.online === true, host.err);
  const conn = (await openAdminConn(ep, s.a.id, `127.0.0.1:${port}`, s.signMemberJwt("w1", ep.id()))).conn;
  return { host, ep, conn, out };
}

test("a chat archived and packed comes back whole as a member shows it again: its tree, what was written beside it, its worktree and transcripts", { skip, timeout: 90000 }, async () => {
  const s = station();
  const { host, ep, conn, out } = await start(s);
  const data = s.a.data;
  try {
    const told = await follow(conn);
    const made = await ask(conn, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Packed chat" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const thread = made.json.thread.id as number;
    const workspace = realpathSync(rows<{ workspace: string }>(data, "SELECT workspace FROM sessions WHERE key = ?", key)[0]!.workspace);
    const room = join(workspace, "..");
    // Its tree: files, a directory, a link, a read-only directory, a worktree of a clone of the station's.
    mkdirSync(join(workspace, "sub", "deep"), { recursive: true });
    writeFileSync(join(workspace, "a.txt"), "alpha\n");
    writeFileSync(join(workspace, "sub", "deep", "b.txt"), "beta\n");
    symlinkSync("a.txt", join(workspace, "link"));
    mkdirSync(join(workspace, "ro"));
    writeFileSync(join(workspace, "ro", "kept.txt"), "read only\n");
    chmodSync(join(workspace, "ro"), 0o555);
    mkdirSync(join(data, "repos", "r"), { recursive: true });
    run("git", ["init", "-q", "-b", "main"], join(data, "repos", "r"));
    writeFileSync(join(data, "repos", "r", "README"), "r\n");
    run("git", ["add", "README"], join(data, "repos", "r"));
    run("git", ["commit", "-q", "-m", "first"], join(data, "repos", "r"));
    run("git", ["worktree", "add", "-q", "-b", "work", join(workspace, "wt")], join(data, "repos", "r"));
    // Its runtime session's transcript where the locator finds it, a subagent's beside it.
    const sid = randomUUID();
    write(data, "UPDATE sessions SET runtime_session_id = ? WHERE key = ?", sid, key);
    const proj = join(data, "transcripts", "claude", claudeProject(workspace));
    mkdirSync(join(proj, sid, "subagents"), { recursive: true });
    const transcript = join(proj, `${sid}.jsonl`);
    const sub = join(proj, sid, "subagents", "agent-1.jsonl");
    writeFileSync(transcript, '{"type":"user","sessionId":"' + sid + '"}\n');
    writeFileSync(sub, '{"type":"assistant"}\n');

    // Archived on the pages: its chat goes with it.
    const archived = await ask(conn, "POST", `/threads/${thread}/archive`);
    assert.equal(archived.status, 200, archived.text);
    assert.equal(archived.json.id, thread, archived.text);
    assert.ok(rows<{ a: number | null }>(data, "SELECT archived_at AS a FROM sessions WHERE key = ?", key)[0]!.a !== null, "archived");
    pack(data, key, workspace, [transcript, sub]);
    assert.deepEqual(readdirSync(workspace), [], "the tree is in its archive alone");
    assert.ok(existsSync(transcript + ".zst") && !existsSync(transcript));
    // Written beside the packed tree since (an interrupted packing's tree, the live one): laid over the restored tree.
    mkdirSync(join(room, "workspace.retiring"));
    writeFileSync(join(room, "workspace.retiring", "retired.txt"), "from the retiring tree\n");
    writeFileSync(join(workspace, "new.txt"), "written after packing\n");

    // Shown again: answered with its summary at once, its files brought back on a thread of the station's.
    const shown = await ask(conn, "DELETE", `/sessions/${encodeURIComponent(key)}/archive`);
    assert.equal(shown.status, 200, shown.text);
    assert.equal(shown.json.key, key, shown.text);
    const back = rows<{ archived_at: number | null; shown_at: number | null }>(data, "SELECT archived_at, shown_at FROM sessions WHERE key = ?", key)[0]!;
    assert.equal(back.archived_at, null);
    assert.ok(back.shown_at !== null, "shown by hand: shown_at set");
    assert.equal(rows<{ h: number | null }>(data, "SELECT hidden_at AS h FROM threads WHERE id = ?", thread)[0]!.h, null, "its chat shown");
    await given(
      "the room restored",
      () =>
        !existsSync(join(room, "workspace.tar.zst")) &&
        !existsSync(join(room, "cold")) &&
        existsSync(transcript) &&
        !existsSync(join(data, "archive", "transcripts", `${key}.jsonl.zst`)),
      host.err,
      30000,
    );
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "alpha\n");
    assert.equal(readFileSync(join(workspace, "sub", "deep", "b.txt"), "utf8"), "beta\n");
    assert.equal(readFileSync(join(workspace, "link"), "utf8"), "alpha\n", "the link a link again");
    assert.equal(readFileSync(join(workspace, "ro", "kept.txt"), "utf8"), "read only\n");
    assert.equal(readFileSync(join(workspace, "new.txt"), "utf8"), "written after packing\n");
    assert.equal(readFileSync(join(workspace, "retired.txt"), "utf8"), "from the retiring tree\n");
    assert.ok(existsSync(join(workspace, "wt", ".git")) && existsSync(join(workspace, "wt", "README")), "the worktree back");
    for (const left of ["workspace.retiring", "workspace.restored-old", "workspace.restoring", "workspace-locks.json"]) assert.ok(!existsSync(join(room, left)), left);
    for (const wt of readdirSync(join(data, "repos", "r", ".git", "worktrees"))) assert.ok(!existsSync(join(data, "repos", "r", ".git", "worktrees", wt, "locked")), "worktree unlocked");
    assert.equal(readFileSync(transcript, "utf8"), '{"type":"user","sessionId":"' + sid + '"}\n');
    assert.equal(readFileSync(sub, "utf8"), '{"type":"assistant"}\n');
    assert.ok(!existsSync(transcript + ".zst") && !existsSync(sub + ".zst"), "the packed copies let go");
    assert.ok(!existsSync(join(data, "archive", "transcripts", `${key}.jsonl.zst`)), "the transcript copy let go");
    await given("the stream told the chat changed", () => told.text.includes("event: chat-changed") && told.text.includes(`"thread":${thread}`), () => told.text.slice(-500));

    // Archived and shown again by its chat: answered with the chat.
    const rearchived = await ask(conn, "POST", `/threads/${thread}/archive`);
    assert.equal(rearchived.status, 200, rearchived.text);
    const again = await ask(conn, "DELETE", `/threads/${thread}/archive`);
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.id, thread, again.text);
    assert.equal(rows<{ a: number | null }>(data, "SELECT archived_at AS a FROM sessions WHERE key = ?", key)[0]!.a, null);
    const missing = await ask(conn, "DELETE", `/threads/999999/archive`);
    assert.equal(missing.status, 404, `a chat not here: ${missing.text}`);

    // Archived by the station and packed: a message brings it back, and its turn waits for its files (hub.ts
    // `restoreArchive`): the agent starts in its whole tree.
    write(data, "UPDATE sessions SET archived_at = ?, archived_by = 'auto' WHERE key = ?", Date.now(), key);
    write(data, "UPDATE threads SET hidden_at = ?, hidden_by = 'auto' WHERE id = ?", Date.now(), thread);
    pack(data, key, workspace, [transcript]);
    const endedBefore = rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL", key)[0]!.n;
    const sent = await ask(conn, "POST", `/threads/${thread}/messages`, { text: "back again" });
    assert.equal(sent.status, 200, sent.text);
    await given("its agent ran in the restored room", () => existsSync(join(out, "started")) && readFileSync(join(out, "started"), "utf8").includes(sid), host.err, 30000);
    await given(
      "the restored turn ended before re-archiving",
      () =>
        rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL", key)[0]!.n > endedBefore &&
        rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL", key)[0]!.n === 0,
      host.err,
      30000,
    );
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "alpha\n");
    assert.ok(!existsSync(join(room, "cold")) && !existsSync(join(room, "workspace.tar.zst")));
    assert.equal(rows<{ a: number | null }>(data, "SELECT archived_at AS a FROM sessions WHERE key = ?", key)[0]!.a, null, "brought back by the message");

    // A restore that fails (its archive broken): the turn that waited for it fails once with why, and is not tried
    // again until new input comes, which tries again.
    write(data, "UPDATE sessions SET archived_at = ?, archived_by = 'auto' WHERE key = ?", Date.now(), key);
    write(data, "UPDATE threads SET hidden_at = ?, hidden_by = 'auto' WHERE id = ?", Date.now(), thread);
    pack(data, key, workspace, []);
    writeFileSync(join(room, "workspace.tar.zst"), "not an archive");
    const failures = () => rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND outcome = 'failed' AND detail LIKE 'other: restoring the archived workspace:%'", key)[0]!.n;
    const tried = () => (host.err().match(/an archived session's files not restored/g) ?? []).length;
    assert.equal((await ask(conn, "POST", `/threads/${thread}/messages`, { text: "broken archive" })).status, 200);
    await given("the turn failed with why", () => failures() === 1, host.err, 30000);
    // (the station hands input on again meanwhile: another chat's message, its turn run to its end)
    const other = await ask(conn, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Another chat" });
    assert.equal(other.status, 200, other.text);
    assert.equal((await ask(conn, "POST", `/threads/${other.json.thread.id}/messages`, { text: "elsewhere" })).status, 200);
    await given("the other chat's turn ended", () => rows<{ n: number }>(data, "SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NOT NULL", other.json.key)[0]!.n >= 1, host.err, 30000);
    assert.equal(tried(), 1, "one restore for that input, not one after another: " + host.err());
    assert.equal(failures(), 1);
    assert.equal((await ask(conn, "POST", `/threads/${thread}/messages`, { text: "again" })).status, 200);
    await given("new input tries again", () => failures() === 2 && tried() === 2, host.err, 30000);
    rmSync(join(room, "workspace.tar.zst"));
    rmSync(join(room, "cold"));
    run("chmod", ["-R", "u+w", workspace]);
  } finally {
    await ep.close();
    await host.stop();
  }
});

// A Claude Code that answers a text-only helper's one prompt by its instructions: a title, or a selection's intent as
// JSON; each of its runs' arguments kept.
const HELPER = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_OUT/helper-args"
inst=""; sid=""
while [ $# -gt 0 ]; do
  case "$1" in
    --append-system-prompt-file) inst="$2"; shift ;;
    --session-id|--resume) sid="$2"; shift ;;
  esac
  shift
done
# (told to, a title waits until the test says go: what a person does meanwhile is done first)
case "$(/bin/cat "$inst" 2>/dev/null)" in *title*) while [ -e "$FAKE_OUT/hold" ] && [ ! -e "$FAKE_OUT/go" ]; do /bin/sleep 0.05; done ;; esac
case "$(/bin/cat "$inst" 2>/dev/null)" in
  *Poke*) said='{\\"intent\\":\\"explain\\",\\"reply\\":\\"It is a cat.\\"}' ;;
  *title*) said='\\"Cats and dogs.\\"' ;;
  *) said='posted' ;;
esac
while IFS= read -r line; do
  printf '%s\\n' '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"message_start","message":{"id":"m1"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"'"$said"'"}}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
  printf '%s\\n' '{"type":"stream_event","event":{"type":"message_stop"}}'
  printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`;

test("a chat's title and a selection's intent asked of a model run text-only for the member, the title kept", { skip, timeout: 60000 }, async () => {
  const s = station(HELPER);
  const { host, ep, conn, out } = await start(s);
  const data = s.a.data;
  try {
    const made = await ask(conn, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Untitled" });
    assert.equal(made.status, 200, made.text);
    const thread = made.json.thread.id as number;
    // (what was said, written as the store keeps it: no turn started by it)
    for (const [n, kind, text] of [[1, "person", "Do cats like dogs?"], [2, "agent", "Some do, some do not."]] as const) {
      write(data, "INSERT INTO entries (thread, n, kind, author_kind, author, text, at, ts) VALUES (?, ?, 'message', ?, ?, ?, ?, ?)", thread, n, kind, kind === "person" ? "lin@example.com" : made.json.key, text, Date.now(), `${n}.0`);
    }
    const titled = await ask(conn, "POST", `/threads/${thread}/regenerate-title`);
    assert.equal(titled.status, 200, titled.text);
    assert.equal(titled.json.id, thread, titled.text);
    const kept = rows<{ title: string | null; auto_title: string | null }>(data, "SELECT title, auto_title FROM threads WHERE id = ?", thread)[0]!;
    assert.deepEqual([kept.title, kept.auto_title], [null, "Cats and dogs"], "the title kept, its quotes and full stop gone");
    const args = readFileSync(join(out, "helper-args"), "utf8");
    assert.match(args, /--no-session-persistence/, args);
    assert.match(args, /--strict-mcp-config/, args);
    assert.doesNotMatch(args, /--dangerously-skip-permissions/, "never given the station's permissions");

    const intent = await ask(conn, "POST", `/threads/${thread}/selection-intent`, { selection: "cats", messageTs: "1.0", author: "lin@example.com" });
    assert.equal(intent.status, 200, intent.text);
    assert.equal(intent.json.intent, "explain", intent.text);
    assert.equal(intent.json.reply, "It is a cat.", intent.text);
    assert.equal(typeof intent.json.model, "string", intent.text);
    const empty = await ask(conn, "POST", `/threads/${thread}/selection-intent`, { selection: "  " });
    assert.equal(empty.status, 400, empty.text);
    assert.equal(empty.json.error, "Select some text first", empty.text);
    assert.equal((await ask(conn, "POST", `/threads/999999/regenerate-title`)).status, 404, "a chat not here");
    // (two runs of the helper, one for each ask: no chat's turn ran)
    // A person naming the chat over the door while a title is made: their name stays, the title asked is refused.
    writeFileSync(join(out, "hold"), "");
    const asked = ask(conn, "POST", `/threads/${thread}/regenerate-title`);
    await given("the helper started", () => readFileSync(join(out, "helper-args"), "utf8").split("\n").filter((l) => l.startsWith("-p ")).length === 3, host.err);
    const named = await ask(conn, "PUT", `/threads/${thread}/title`, { title: "Named by hand" });
    assert.equal(named.status, 200, named.text);
    writeFileSync(join(out, "go"), "");
    const late = await asked;
    assert.equal(late.status, 409, late.text);
    assert.equal(late.json.error, "The title changed while it was being generated; try again", late.text);
    assert.equal(rows<{ title: string | null }>(data, "SELECT title FROM threads WHERE id = ?", thread)[0]!.title, "Named by hand");

    // (a run of the helper for each ask, its instructions file let go after: no chat's turn ran; the station's own
    // `claude auth status` check aside)
    const runs = readFileSync(join(out, "helper-args"), "utf8").trim().split("\n").filter((l) => l.startsWith("-p "));
    assert.equal(runs.length, 3, runs.join("\n"));
    for (const r of runs) assert.ok(!existsSync(/--append-system-prompt-file (\S+)/.exec(r)![1]!), "instructions let go");
  } finally {
    await ep.close();
    await host.stop();
  }
});

test("member GET /events?live=<key> streams initial history, SessionUsage contract, incremental transcript appends, and transcript_lengths", { skip, timeout: 60000 }, async () => {
  const s = station();
  const { host, ep, conn } = await start(s);
  const data = s.a.data;
  try {
    const made = await ask(conn, "POST", "/sessions", { runtime: "claude", profile: "p", title: "Live SSE chat" });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const workspace = realpathSync(rows<{ workspace: string }>(data, "SELECT workspace FROM sessions WHERE key = ?", key)[0]!.workspace);
    const sid = randomUUID();
    write(data, "UPDATE sessions SET runtime_session_id = ? WHERE key = ?", sid, key);
    write(
      data,
      "INSERT INTO usage_totals(session,runtime,model,fast,calls,input,cache_read,cache_write,cache_write_long,output) VALUES(?, 'claude', 'claude-opus-5-5', 0, 2, 120, 30, 15, 0, 45)",
      key,
    );
    const proj = join(data, "transcripts", "claude", claudeProject(workspace));
    mkdirSync(proj, { recursive: true });
    const transcript = join(proj, `${sid}.jsonl`);
    const line1 = JSON.stringify({ type: "user", timestamp: "2026-12-08T10:00:00.000Z", message: { role: "user", content: "initial live prompt" } }) + "\n";
    const line2 = JSON.stringify({ type: "assistant", timestamp: "2026-12-08T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "initial live history" }] } }) + "\n";
    writeFileSync(transcript, line1 + line2);

    const stream = await conn.openBi();
    await writeLine(stream, { method: "GET", path: `/admin/api/events?noping=1&live=${encodeURIComponent(key)}&from=0&last=10`, headers: {} });
    await stream.finish();
    const reader = new LineReader(stream);
    const head = await reader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    const events: Array<{ event: string; data: any }> = [];
    let buf = "";
    const parseBuf = () => {
      for (;;) {
        const idx = buf.indexOf("\n\n");
        if (idx < 0) return;
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = "";
        let dataLine = "";
        for (const l of block.split("\n")) {
          if (l.startsWith("event: ")) ev = l.slice(7).trim();
          else if (l.startsWith("data: ")) dataLine += l.slice(6);
        }
        if (ev && dataLine) {
          try { events.push({ event: ev, data: JSON.parse(dataLine) }); } catch {}
        }
      }
    };
    void (async () => {
      for (;;) {
        const chunk = await reader.chunk().catch(() => null);
        if (chunk === null) return;
        buf += chunk.toString("utf8");
        parseBuf();
      }
    })();

    await given(
      "initial live history delivered over SSE",
      () => events.some((e) => e.event === "live" && e.data?.key === key && JSON.stringify(e.data).includes("initial live history")),
      host.err,
      15000,
    );
    await given(
      "SessionUsage delivered with modelCalls/inputTokens/cachedTokens/outputTokens",
      () => events.some((e) => {
        if (e.event !== "live" || e.data?.key !== key) return false;
        const u = e.data?.usage ?? (e.data?.type === "usage" ? e.data.usage : null);
        return u && u.modelCalls === 2 && u.inputTokens === 165 && u.cachedTokens === 30 && u.outputTokens === 45;
      }),
      host.err,
      10000,
    );
    await given(
      "on_length persisted transcript_lengths row",
      () => rows<{ n: number }>(data, "SELECT n FROM transcript_lengths WHERE session = ?", key).some((r) => r.n >= 2),
      host.err,
      10000,
    );

    const line3 = JSON.stringify({ type: "assistant", timestamp: "2026-12-08T10:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "appended live delta" }] } }) + "\n";
    appendFileSync(transcript, line3);
    await given(
      "incremental live delta delivered over SSE after transcript append",
      () => events.some((e) => e.event === "live" && e.data?.key === key && JSON.stringify(e.data).includes("appended live delta")),
      () => `events=${JSON.stringify(events)}\n${host.err()}`,
      15000,
    );
  } finally {
    await ep.close();
    await host.stop();
  }
});

test("member GET /events pairs per-key from/last, honors last=0, ignores spare open for idle replay, and pushes 0->1 SessionUsage updates", { skip, timeout: 60000 }, async () => {
  const s = station();
  const { host, ep, conn } = await start(s);
  const data = s.a.data;
  const openSse = async (path: string) => {
    const stream = await conn.openBi();
    await writeLine(stream, { method: "GET", path: "/admin/api" + path, headers: {} });
    await stream.finish();
    const reader = new LineReader(stream);
    const head = await reader.line();
    assert.equal(head.status, 200, JSON.stringify(head));
    const events: Array<{ event: string; data: any }> = [];
    let buf = "";
    const parseBuf = () => {
      for (;;) {
        const idx = buf.indexOf("\n\n");
        if (idx < 0) return;
        const block = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        let ev = "";
        let dataLine = "";
        for (const l of block.split("\n")) {
          if (l.startsWith("event: ")) ev = l.slice(7).trim();
          else if (l.startsWith("data: ")) dataLine += l.slice(6);
        }
        if (ev && dataLine) {
          try { events.push({ event: ev, data: JSON.parse(dataLine) }); } catch {}
        }
      }
    };
    void (async () => {
      for (;;) {
        const chunk = await reader.chunk().catch(() => null);
        if (chunk === null) return;
        buf += chunk.toString("utf8");
        parseBuf();
      }
    })();
    return { stream, events };
  };
  const makeSessionWithTranscript = async (title: string, lines: string[]) => {
    const made = await ask(conn, "POST", "/sessions", { runtime: "claude", profile: "p", title });
    assert.equal(made.status, 200, made.text);
    const key = made.json.key as string;
    const workspace = realpathSync(rows<{ workspace: string }>(data, "SELECT workspace FROM sessions WHERE key = ?", key)[0]!.workspace);
    const sid = randomUUID();
    write(data, "UPDATE sessions SET runtime_session_id = ? WHERE key = ?", sid, key);
    const proj = join(data, "transcripts", "claude", claudeProject(workspace));
    mkdirSync(proj, { recursive: true });
    const transcript = join(proj, `${sid}.jsonl`);
    writeFileSync(transcript, lines.join(""));
    return { key, sid, transcript };
  };
  try {
    const aLines = [
      JSON.stringify({ type: "user", timestamp: "2026-12-08T10:00:00.000Z", message: { role: "user", content: "A-zero" } }) + "\n",
      JSON.stringify({ type: "assistant", timestamp: "2026-12-08T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "A-one" }] } }) + "\n",
    ];
    const bLines = [
      JSON.stringify({ type: "user", timestamp: "2026-12-08T10:00:00.000Z", message: { role: "user", content: "B-zero" } }) + "\n",
      JSON.stringify({ type: "assistant", timestamp: "2026-12-08T10:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "B-one" }] } }) + "\n",
    ];
    const sessA = await makeSessionWithTranscript("Paired A", aLines);
    const sessB = await makeSessionWithTranscript("Paired B", bLines);

    // (a) Multi-key paired cursors: A(from=0,last=10) + B(from=1,last=1)
    const multi = await openSse(
      `/events?noping=1&live=${encodeURIComponent(sessA.key)}&from=0&last=10&live=${encodeURIComponent(sessB.key)}&from=1&last=1`,
    );
    await given(
      "paired A and B timelines delivered",
      () =>
        multi.events.some((e) => e.event === "live" && e.data?.key === sessA.key && e.data?.type === "timeline") &&
        multi.events.some((e) => e.event === "live" && e.data?.key === sessB.key && e.data?.type === "timeline"),
      () => `multi=${JSON.stringify(multi.events)}\n${host.err()}`,
      15000,
    );
    const aTl = multi.events.find((e) => e.event === "live" && e.data?.key === sessA.key && e.data?.type === "timeline")!.data;
    const bTl = multi.events.find((e) => e.event === "live" && e.data?.key === sessB.key && e.data?.type === "timeline")!.data;
    assert.equal(aTl.start, 0, JSON.stringify(aTl));
    assert.equal(aTl.entries.length, 2, JSON.stringify(aTl));
    assert.equal(bTl.start, 1, JSON.stringify(bTl));
    assert.equal(bTl.entries.length, 1, JSON.stringify(bTl));
    assert.ok(JSON.stringify(bTl.entries[0]).includes("B-one") && !JSON.stringify(bTl).includes("B-zero"), JSON.stringify(bTl));

    // (b) last=0 means unbounded (returns all 2 entries from start=0)
    const unbounded = await openSse(`/events?noping=1&live=${encodeURIComponent(sessB.key)}&from=0&last=0`);
    await given(
      "last=0 timeline delivered with all entries",
      () => unbounded.events.some((e) => e.event === "live" && e.data?.key === sessB.key && e.data?.type === "timeline"),
      () => `unbounded=${JSON.stringify(unbounded.events)}\n${host.err()}`,
      15000,
    );
    const uTl = unbounded.events.find((e) => e.event === "live" && e.data?.key === sessB.key && e.data?.type === "timeline")!.data;
    assert.equal(uTl.start, 0, JSON.stringify(uTl));
    assert.equal(uTl.entries.length, 2, JSON.stringify(uTl));

    // (c) running=1&spare=1&open=<idle> must NOT replay idle session timeline
    const spare = await openSse(`/events?noping=1&running=1&spare=1&open=${encodeURIComponent(sessA.key)}`);
    await given("spare stream opened", () => spare.events.some((e) => e.event === "made"), host.err, 10000);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(
      spare.events.some((e) => e.event === "live" && e.data?.key === sessA.key && e.data?.type === "timeline"),
      false,
      `idle session in spare open must not replay timeline: ${JSON.stringify(spare.events)}`,
    );

    // (d) Empty session (0 calls): initial frame carries zero-value SessionUsage (non-null), then appending
    //     a real Claude assistant record with input=7/output=9 pushes modelCalls=1 on the SAME open connection.
    const sessU = await makeSessionWithTranscript("Zero to One Usage", [
      JSON.stringify({ type: "user", timestamp: "2026-12-08T10:00:00.000Z", message: { role: "user", content: "count me" } }) + "\n",
    ]);
    const liveU = await openSse(`/events?noping=1&live=${encodeURIComponent(sessU.key)}&from=0&last=10`);
    await given(
      "initial frame carries zero-value SessionUsage",
      () => liveU.events.some((e) => e.event === "live" && e.data?.key === sessU.key && e.data?.type === "timeline" && e.data?.usage?.modelCalls === 0 && e.data?.usage?.inputTokens === 0 && e.data?.usage?.outputTokens === 0),
      () => `liveU=${JSON.stringify(liveU.events)}\n${host.err()}`,
      15000,
    );
    const countedLine = JSON.stringify({
      type: "assistant",
      timestamp: new Date().toISOString(),
      message: {
        id: "msg_r5_usage_1",
        role: "assistant",
        model: "claude-opus-5-5",
        usage: { input_tokens: 7, output_tokens: 9 },
        content: [{ type: "text", text: "counted reply" }],
      },
    }) + "\n";
    appendFileSync(sessU.transcript, countedLine);
    await given(
      "same open SSE connection receives modelCalls=1 SessionUsage update after counter saves",
      () => liveU.events.some((e) => e.event === "live" && e.data?.key === sessU.key && e.data?.usage?.modelCalls === 1 && e.data?.usage?.inputTokens === 7 && e.data?.usage?.outputTokens === 9),
      () => `totals=${JSON.stringify(rows(data, "SELECT * FROM usage_totals WHERE session = ?", sessU.key))} files=${JSON.stringify(rows(data, "SELECT * FROM usage_files WHERE session = ?", sessU.key))} liveU=${JSON.stringify(liveU.events)}\n${host.err()}`,
      8000,
    );
  } finally {
    await ep.close();
    await host.stop();
  }
});
