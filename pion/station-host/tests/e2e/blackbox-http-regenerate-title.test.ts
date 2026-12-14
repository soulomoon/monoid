// Black-box HTTP member-door parity tests (Batch 10): title regeneration & selection intent routes
// (corresponds to station/test/regenerate-title.test.ts: POST /threads/:id/regenerate-title,
// POST /sessions/:key/title, POST /threads/:id/selection-intent, RBAC, 404 & cross-workspace isolation)
// against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, fresh, plane, launch, given, readJson, binOf, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: /threads/:id/{regenerate-title,selection-intent} & /sessions/:key/title enforce RBAC, validation & workspace isolation", { skip, timeout: 180000 }, async () => {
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

    const s = await ask(homeOwner, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Original Title" });
    assert.equal(s.status, 200, s.text);
    const key = s.json.key as string;
    const tid = s.json.thread.id as number;
    const ek = encodeURIComponent(key);

    // 1. Viewer refused 403 on title mutation & regeneration routes.
    assert.equal((await ask(homeViewer, "POST", `/sessions/${ek}/title`, { title: "No" })).status, 403);
    assert.equal((await ask(homeViewer, "POST", `/threads/${tid}/regenerate-title`, {})).status, 403);
    assert.equal((await ask(homeViewer, "POST", `/threads/${tid}/selection-intent`, { text: "hi" })).status, 403);

    // 2. Cross-workspace isolation: w2 owner sees 404 on w1 session/thread.
    assert.equal((await ask(joinedOwner, "POST", `/sessions/${ek}/title`, { title: "No" })).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/threads/${tid}/regenerate-title`, {})).status, 404);
    assert.equal((await ask(joinedOwner, "POST", `/threads/${tid}/selection-intent`, { text: "hi" })).status, 404);

    // 3. POST /sessions/:key/title positive & validation; unknown ids -> 404.
    assert.equal((await ask(homeOwner, "POST", `/sessions/${ek}/title`, "{bad")).status, 400);
    const setT = await ask(homeOwner, "POST", `/sessions/${ek}/title`, { title: "Updated Session Title" });
    assert.equal(setT.status, 200, setT.text);
    const getS = await ask(homeOwner, "GET", `/sessions/${ek}`);
    assert.equal(getS.status, 200, getS.text);
    assert.equal(getS.json?.session?.title, "Updated Session Title");

    assert.equal((await ask(homeOwner, "POST", "/threads/999999/regenerate-title", {})).status, 404);
    assert.equal((await ask(homeOwner, "POST", "/threads/999999/selection-intent", { text: "x" })).status, 404);
    assert.equal((await ask(homeOwner, "POST", `/threads/${tid}/selection-intent`, {})).status, 400);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }

  // Part 2: Live keyed completions, active-turn zero-steer isolation, tool-call abort, and live AGY text-only helper.
  {
    const completionCalls: any[] = [];
  // How the provider answers the next title request: at once, refused (500), or held until the test answers it.
  let llmMode: "answer" | "fail" | "hold" = "answer";
  const held: ((content: string) => void)[] = [];
  const llmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      completionCalls.push({ url: req.url, auth: req.headers.authorization, body });
      const answer = (content: string) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      };
      if (llmMode === "fail") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unavailable" } }));
      } else if (llmMode === "hold") held.push(answer);
      else answer('“Keyed Title Fix”\n');
    });
  });
  await new Promise<void>((r) => llmServer.listen(0, "127.0.0.1", r));
  const llmBase = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}/v1`;

  // 2. Fake claude CLI:
  //    - With --mcp-config (main chat turn): records start, waits for $FAKE_OUT/release, then completes without steer.
  //    - Without --mcp-config (text-only helper): records helper invocation, returns title (or tool_use if $FAKE_OUT/emit-tool exists).
  const fakeOut = fresh("out");
  const binDir = binOf("title-base");
  const fakeClaude = `#!/bin/sh
case " $* " in *" --version "*) echo "2.1.0"; exit 0 ;; esac
has_mcp=0; sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) has_mcp=1; cfg="$2"; shift ;;
  esac
  shift
done
say() { printf '%s\\n' "$1"; }
if [ -z "$sid" ]; then exit 0; fi
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
if [ -z "$url" ]; then
  printf 'helper sid=%s\\n' "$sid" >> "$FAKE_OUT/helper-calls"
  while IFS= read -r line; do
    case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
    say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
    if [ -f "$FAKE_OUT/emit-tool" ]; then
      # A tool started, then nothing more for a minute: only the station's abort ends this helper before then.
      printf '%s' "$$" > "$FAKE_OUT/tool-helper-pid"
      say '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu1","name":"Bash","input":{}}}}'
      exec /bin/sleep 60
    else
      say '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
      say '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Active Turn Title"}}}'
      say '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
      say '{"type":"assistant","message":{"id":"mh1","role":"assistant","content":[{"type":"text","text":"Active Turn Title"}]},"session_id":"'"$sid"'"}'
      say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"Active Turn Title"}'
    fi
    exit 0
  done
  exit 0
fi
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  n=$(( $(/bin/cat "$FAKE_OUT/main-turns" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" > "$FAKE_OUT/main-turns"
  printf '%s\\n' "$line" >> "$FAKE_OUT/main-prompts"
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$sid"; else to=$(/bin/cat "$FAKE_OUT/to-$sid" 2>/dev/null); fi
  : > "$FAKE_OUT/turn-started"
  i=0
  while [ ! -f "$FAKE_OUT/turn-release" ] && [ "$i" -lt 200 ]; do /bin/sleep 0.05; i=$((i+1)); done
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" \\
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","text":"turn done","kind":"all_done","done":"finished"}}}' > "$FAKE_OUT/post-$n.json"
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"posted"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"posted"}'
done
`;
  writeFileSync(join(binDir, "claude"), fakeClaude);
  chmodSync(join(binDir, "claude"), 0o755);

  const fakeAgy = `#!${process.execPath}
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const out = process.env.FAKE_OUT;
if (process.argv.includes("--version")) { process.stdout.write("0.1.0\\n"); process.exit(0); }
const isHelper = !process.argv.includes("--dangerously-skip-permissions");
if (isHelper) fs.writeFileSync(path.join(out, "agy-helper-pid"), String(process.pid));
fs.appendFileSync(path.join(out, "agy-argv"), process.argv.slice(2).join(" ") + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  if (isHelper) fs.appendFileSync(path.join(out, "agy-in"), line + "\\n");
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const id = msg.id;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } }) + "\\n");
  } else if (msg.method === "session/load") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "no such conversation" } }) + "\\n");
  } else if (msg.method === "session/new") {
    if (isHelper) fs.appendFileSync(path.join(out, "agy-new"), line + "\\n");
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id,
      result: {
        sessionId: isHelper ? "agy-helper-sid" : "agy-main-sid",
        models: {
          currentModelId: "other-default",
          availableModels: ["other-default", "gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-hydrogen"].map((modelId) => ({ modelId })),
        },
      },
    }) + "\\n");
  } else if (msg.method === "session/set_model" || msg.method === "session/set_config_option" || msg.method === "session/set_mode") {
    if (isHelper && (msg.method === "session/set_model" || msg.method === "session/set_config_option")) {
      fs.appendFileSync(path.join(out, "agy-model"), line + "\\n");
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    if (isHelper) {
      fs.appendFileSync(path.join(out, "agy-prompt"), line + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-helper-sid", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "AGY Title Fix" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  } else if (id !== undefined && msg.method) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "not here" } }) + "\\n");
  }
});
rl.on("close", () => {
  if (isHelper) fs.writeFileSync(path.join(out, "agy-disposed"), "1");
  process.exit(0);
});
`;
  writeFileSync(join(binDir, "agy"), fakeAgy);
  chmodSync(join(binDir, "agy"), 0o755);

  const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
  const a2 = stationDir({
    language: "en",
    profiles: [
      { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] },
      { id: "ag", name: "AGY", runtime: "agy", home: "homes/ag", access: { kind: "subscription" }, models: ["gemini-4-neon"] },
      { id: "fast-api", name: "Fast API", runtime: "dsh", home: "homes/fast-api", access: { kind: "api-provider", provider: "custom", key: "sk-test-title", endpoint: llmBase, protocol: "chat_completions" }, models: ["sample"] },
      // An account running Grok and Antigravity: a Grok chat's title falls back to its Antigravity CLI.
      { id: "grok-agy", name: "Grok AGY", runtime: "grok", runtimes: ["grok", "agy"], home: "homes/grok-agy", access: { kind: "subscription" }, models: ["gemini-4-neon", "gemini-4-hydrogen"] },
    ],
  });
  const peers2 = [{ id: a2.id, name: "a", ips: [] as string[] }];
  const membership2 = { workspace: "w1", workspace_name: "Home", name: "a", peers: peers2, grant_keys: gk2, joined: [] };
  const p2 = await plane(() => ({ ...membership2, workspaces: [] }));
  mkdirSync(join(a2.data, "mesh"), { recursive: true });
  writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ ...membership2, station: a2.id, origin: p2.origin, revocations: [] }));

  const env2 = { PATH: binDir, FAKE_OUT: fakeOut, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const ep2 = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const station2 = await launch(a2.data, a2.app, env2);
  try {
    const port2 = await given("mesh listening", () => station2.meshPort(), station2.err);
    await given("online", () => readJson(join(a2.data, "run", "presence.json"))?.online === true, station2.err);
    const owner = await openAdminConn(ep2, a2.id, `127.0.0.1:${port2}`, sign2("w1", ep2.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    assert.ok(owner.helloReply.ok);
    const station = station2;

    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    // A. Keyed chat-completions provider receives text-only request (no tools) and cleans quotes/period; the
    //    generated title replaces a manual name (the name gone, the generated one the chat's automatic title).
    const sKeyed = await ask("POST", "/sessions", { runtime: "dsh", profile: "fast-api", model: "sample", title: "" });
    assert.equal(sKeyed.status, 200, sKeyed.text);
    const tidKeyed = sKeyed.json.thread.id as number;
    assert.equal((await ask("POST", `/threads/${tidKeyed}/messages`, { text: "fix login bug" })).status, 200);
    assert.equal((await ask("PUT", `/threads/${tidKeyed}/title`, { title: "Old Manual Name" })).status, 200);
    const regenKeyed = await ask("POST", `/threads/${tidKeyed}/regenerate-title`, {});
    assert.equal(regenKeyed.status, 200, regenKeyed.text);
    assert.equal(regenKeyed.json?.autoTitle, "Keyed Title Fix", regenKeyed.text);
    assert.equal(completionCalls.length, 1);
    assert.equal(completionCalls[0].url, "/v1/chat/completions");
    assert.equal(completionCalls[0].auth, "Bearer sk-test-title", "the account's own key");
    assert.equal(completionCalls[0].body.model, "sample");
    assert.equal(completionCalls[0].body.tools, undefined, "title request must be text-only with no tools");
    assert.deepEqual(completionCalls[0].body.messages.map((m: any) => m.role), ["system", "user"], JSON.stringify(completionCalls[0].body));
    assert.match(completionCalls[0].body.messages[0].content, /title/i);
    assert.ok(completionCalls[0].body.messages[1].content.includes("fix login bug"), JSON.stringify(completionCalls[0].body));
    const keyedThread = await ask("GET", `/threads/${tidKeyed}`);
    assert.equal(keyedThread.status, 200, keyedThread.text);
    assert.equal(keyedThread.json?.title ?? null, null, `the manual name gives way: ${keyedThread.text}`);
    assert.equal(keyedThread.json?.autoTitle, "Keyed Title Fix", keyedThread.text);

    // A2. A failed generation leaves the old title alone.
    assert.equal((await ask("PUT", `/threads/${tidKeyed}/title`, { title: "Manual" })).status, 200);
    llmMode = "fail";
    const regenFailed = await ask("POST", `/threads/${tidKeyed}/regenerate-title`, {});
    assert.notEqual(regenFailed.status, 200, regenFailed.text);
    const afterFailed = (await ask("GET", `/threads/${tidKeyed}`)).json;
    assert.equal(afterFailed?.title, "Manual", JSON.stringify(afterFailed));
    assert.equal(afterFailed?.autoTitle, "Keyed Title Fix", JSON.stringify(afterFailed));

    // A3. A later rename (the same name written again) wins over an earlier pending result.
    llmMode = "hold";
    const stale = ask("POST", `/threads/${tidKeyed}/regenerate-title`, {});
    await given("the first generation asked", () => held.length === 1, station2.err);
    assert.equal((await ask("PUT", `/threads/${tidKeyed}/title`, { title: "Manual" })).status, 200);
    held.shift()!("Stale");
    const staleAnswer = await stale;
    assert.equal(staleAnswer.status, 409, staleAnswer.text);
    const afterStale = (await ask("GET", `/threads/${tidKeyed}`)).json;
    assert.equal(afterStale?.title, "Manual", JSON.stringify(afterStale));
    assert.notEqual(afterStale?.autoTitle, "Stale", JSON.stringify(afterStale));

    // A4. A later generation wins over an earlier one still pending, whichever answers first.
    const older = ask("POST", `/threads/${tidKeyed}/regenerate-title`, {});
    await given("the older generation asked", () => held.length === 1, station2.err);
    const newer = ask("POST", `/threads/${tidKeyed}/regenerate-title`, {});
    await given("the newer generation asked", () => held.length === 2, station2.err);
    const [answerOlder, answerNewer] = held.splice(0, 2);
    answerNewer!("New Title");
    const newerAnswer = await newer;
    assert.equal(newerAnswer.status, 200, newerAnswer.text);
    assert.equal(newerAnswer.json?.autoTitle, "New Title", newerAnswer.text);
    answerOlder!("Old Title");
    const olderAnswer = await older;
    assert.equal(olderAnswer.status, 409, olderAnswer.text);
    assert.equal((await ask("GET", `/threads/${tidKeyed}`)).json?.autoTitle, "New Title");
    llmMode = "answer";

    // B. Active-turn zero-steer isolation: start a Claude turn, wait until active, regenerate title concurrently.
    const sClaude = await ask("POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title: "Initial" });
    assert.equal(sClaude.status, 200, sClaude.text);
    const tidClaude = sClaude.json.thread.id as number;
    assert.equal((await ask("POST", `/threads/${tidClaude}/messages`, { text: "investigate active turn" })).status, 200);
    await given("main turn started", () => existsSync(join(fakeOut, "turn-started")), station.err);

    const turnsOf = () => {
      const d = new DatabaseSync(join(a2.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      try {
        return d.prepare("SELECT * FROM turns WHERE session_key = ? ORDER BY rowid").all(sClaude.json.key).map((r) => ({ ...(r as object) }));
      } finally {
        d.close();
      }
    };
    const turnsBefore = turnsOf();
    assert.equal(turnsBefore.length, 1, JSON.stringify(turnsBefore));
    const regenActive = await ask("POST", `/threads/${tidClaude}/regenerate-title`, {});
    assert.equal(regenActive.status, 200, regenActive.text);
    assert.equal(regenActive.json?.autoTitle, "Active Turn Title", regenActive.text);
    assert.equal(readFileSync(join(fakeOut, "main-turns"), "utf8").trim(), "1", "regenerate-title must not steer or send a second prompt to the active turn");
    assert.ok(existsSync(join(fakeOut, "helper-calls")), "regenerate-title must launch a separate text-only helper process");
    assert.deepEqual(turnsOf(), turnsBefore, "the chat's turn is left as it was: still under way, unchanged");

    // Release active turn and confirm it completes cleanly.
    writeFileSync(join(fakeOut, "turn-release"), "go");
    await given("main turn posted reply", () => existsSync(join(fakeOut, "post-1.json")), station.err);

    // C. Tool-call immediate abort preserves existing manual title.
    assert.equal((await ask("PUT", `/threads/${tidClaude}/title`, { title: "Keep Manual" })).status, 200);
    writeFileSync(join(fakeOut, "emit-tool"), "1");
    const abortAsked = Date.now();
    const regenAbort = await ask("POST", `/threads/${tidClaude}/regenerate-title`, {});
    assert.notEqual(regenAbort.status, 200, `tool-calling helper must abort: ${regenAbort.text}`);
    assert.ok(Date.now() - abortAsked < 30_000, `refused at once, not when the helper ends by itself: ${Date.now() - abortAsked} ms`);
    const toolPid = Number(readFileSync(join(fakeOut, "tool-helper-pid"), "utf8").trim());
    await given("the tool-starting helper ended", () => {
      try { process.kill(toolPid, 0); return false; } catch (e: any) { return e?.code === "ESRCH"; }
    }, station.err);
    const thAfter = await ask("GET", `/threads/${tidClaude}`);
    assert.equal(thAfter.status, 200, thAfter.text);
    assert.equal(thAfter.json?.title, "Keep Manual", `manual title must be preserved on helper abort: ${thAfter.text}`);

    // D. AGY text-only helper runs with the chat's model (`gemini-4-neon`), updates autoTitle, and disposes cleanly.
    const sAgy = await ask("POST", "/sessions", { runtime: "agy", profile: "ag", model: "gemini-4-neon", title: "" });
    assert.equal(sAgy.status, 200, sAgy.text);
    const tidAgy = sAgy.json.thread.id as number;
    assert.equal((await ask("POST", `/threads/${tidAgy}/messages`, { text: "diagnose agy title" })).status, 200);
    const regenAgy = await ask("POST", `/threads/${tidAgy}/regenerate-title`, {});
    assert.equal(regenAgy.status, 200, regenAgy.text);
    assert.equal(regenAgy.json?.autoTitle, "AGY Title Fix", regenAgy.text);
    assert.ok(existsSync(join(fakeOut, "agy-new")), "AGY helper must open ACP session/new");
    const agyNew = readFileSync(join(fakeOut, "agy-new"), "utf8");
    assert.ok(agyNew.includes('"mcpServers":[]'), `AGY helper must be text-only with empty mcpServers: ${agyNew}`);
    assert.ok(existsSync(join(fakeOut, "agy-model")), "AGY helper must select chat model via session/set_model");
    const agyModel = readFileSync(join(fakeOut, "agy-model"), "utf8");
    assert.ok(agyModel.includes("gemini-4-neon"), `AGY helper must use gemini-4-neon: ${agyModel}`);
    assert.ok(existsSync(join(fakeOut, "agy-prompt")), "AGY helper must receive ACP session/prompt");
    const agyPromptFrames = readFileSync(join(fakeOut, "agy-prompt"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const agyPromptText = agyPromptFrames
      .flatMap((frame: any) => (frame?.params?.prompt ?? []).map((b: any) => String(b?.text ?? "")))
      .join("\n");
    assert.ok(
      agyPromptText.includes("diagnose agy title"),
      `AGY session/prompt must include source conversation message: ${agyPromptText}`,
    );
    const helperPid = Number(readFileSync(join(fakeOut, "agy-helper-pid"), "utf8").trim());
    assert.ok(Number.isInteger(helperPid) && helperPid > 0, `invalid AGY helper pid: ${helperPid}`);
    await given("AGY helper process disposed", () => {
      try { process.kill(helperPid, 0); return false; } catch (e: any) { return e?.code === "ESRCH"; }
    }, station.err);

    // E. A chat of another runtime (Grok) whose account also runs Antigravity: its title is made by a text-only
    //    Antigravity helper on that account's own small model, with no effort of the chat's.
    const sPi = await ask("POST", "/sessions", { runtime: "grok", profile: "grok-agy", model: "gemini-4-neon", effort: "high", title: "" });
    assert.equal(sPi.status, 200, sPi.text);
    const tidPi = sPi.json.thread.id as number;
    assert.equal((await ask("POST", `/threads/${tidPi}/messages`, { text: "summarize this chat" })).status, 200);
    const modelLinesBefore = readFileSync(join(fakeOut, "agy-model"), "utf8").trim().split("\n").length;
    const newBefore = readFileSync(join(fakeOut, "agy-new"), "utf8").trim().split("\n").length;
    const regenPi = await ask("POST", `/threads/${tidPi}/regenerate-title`, {});
    assert.equal(regenPi.status, 200, regenPi.text);
    assert.equal(regenPi.json?.autoTitle, "AGY Title Fix", regenPi.text);
    const piNew = readFileSync(join(fakeOut, "agy-new"), "utf8").trim().split("\n").slice(newBefore);
    assert.equal(piNew.length, 1, piNew.join("\n"));
    assert.ok(piNew[0]!.includes('"mcpServers":[]'), `text-only: ${piNew[0]}`);
    const piModel = readFileSync(join(fakeOut, "agy-model"), "utf8").trim().split("\n").slice(modelLinesBefore);
    assert.ok(piModel.some((l) => l.includes('"gemini-4-hydrogen"')), `the account's own small Antigravity model: ${piModel.join("\n")}`);
    assert.ok(!piModel.some((l) => /"high"/.test(l)), `no effort of the Grok chat's: ${piModel.join("\n")}`);
  } finally {
    await ep2.close();
    await station2.stop();
    llmServer.closeAllConnections();
    await new Promise<void>((r) => llmServer.close(() => r()));
  }
  }
});
