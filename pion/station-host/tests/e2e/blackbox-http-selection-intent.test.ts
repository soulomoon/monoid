// Black-box HTTP member-door parity tests of Poke (station/test/selection-intent.test.ts, POST
// /threads/:id/selection-intent) against `stillfail-station-pion`: a keyed chat-completions provider's plain, fenced
// and plain-text answers, its small and chosen models, viewer 403, empty 400, cross-workspace 404; Claude helpers failed
// over on rate limits past an unreachable borrowed account; and, over fake Claude Code, Codex and Antigravity CLIs, which
// runtime, account, model, effort and tier each helper is given (Haiku, a chat's own model, luna, hydrogen, a spent or
// scoped allowance, a chosen model tried once apart and its own 15 s, the request's 35 s), models turned off for
// running, pinned and connect chats, and that a helper never touches the chat's own running turn.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { Store } from "../../../../station/src/store/store.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

/// The cases run at once, each its own stations (lanes): a case's test waits for its lane alone, so the suite takes
/// the longest lane's time, not their sum. (Its failure is the case's, said when its test is reached.)
const lane = (f: () => Promise<void>): Promise<void> | null => {
  if (skip) return null;
  const run = f();
  run.catch(() => {});
  return run;
};

const firstCase = lane(async () => {
  let replyContent = '{"intent":"Explain error","reply":"Port 8787 is already in use."}';
  const calls: any[] = [];
  const llmServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body: any = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
      calls.push({ url: req.url, body });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: replyContent } }],
      }));
    });
  });
  await new Promise<void>((r) => llmServer.listen(0, "127.0.0.1", r));
  const llmBase = `http://127.0.0.1:${(llmServer.address() as AddressInfo).port}/v1`;

  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [
      {
        id: "fast-api",
        name: "Fast API",
        runtime: "dsh",
        home: "homes/fast-api",
        access: { kind: "api-provider", provider: "custom", key: "sk-test-intent", endpoint: llmBase, protocol: "chat_completions" },
        models: ["deepseek-v4-flash", "deepseek-v4-pro"],
      },
    ],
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
    const member = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "member", { sub: "u-m", email: "m@example.com" }));
    const viewer = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w1", eps[1]!.id(), "viewer", { sub: "u-v", email: "v@example.com" }));
    const w2Owner = await openAdminConn(eps[2]!, a.id, at, signMemberJwt("w2", eps[2]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(member.helloReply.ok && viewer.helloReply.ok && w2Owner.helloReply.ok);

    const ask = async (c: typeof member, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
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

    const created = await ask(member, "POST", "/sessions", { runtime: "dsh", profile: "fast-api", title: "Intent Chat" });
    if (created.status !== 200) {
      const ovDbg = await ask(member, "GET", "/overview");
      assert.fail(`POST /sessions failed (${created.status}): ${created.text}; profiles=${JSON.stringify(ovDbg.json?.profiles)}`);
    }
    const tid = (created.json.thread?.id ?? created.json.threadId) as number;

    // 1. Plain JSON answer from completions server.
    const rPlain = await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "EADDRINUSE 127.0.0.1:8787" });
    assert.equal(rPlain.status, 200, rPlain.text);
    assert.equal(rPlain.json?.intent, "Explain error");
    assert.equal(rPlain.json?.reply, "Port 8787 is already in use.");
    assert.ok(calls.length >= 1 && calls[0].url === "/v1/chat/completions");
    // The small model of the keyed provider, asked with no tools and no effort.
    assert.deepEqual([rPlain.json?.model, rPlain.json?.effort, rPlain.json?.tier], ["deepseek-v4-flash", "", "small"]);
    assert.equal(calls.at(-1).body?.model, "deepseek-v4-flash");
    assert.equal(calls.at(-1).body?.tools, undefined);
    // A chosen chat-completions model is asked first, as given, with no effort.
    const rChosen = await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "x", runtime: "dsh", model: "deepseek-v4-pro" });
    assert.equal(rChosen.status, 200, rChosen.text);
    assert.equal(calls.at(-1).body?.model, "deepseek-v4-pro");
    assert.deepEqual([rChosen.json?.model, rChosen.json?.effort, rChosen.json?.tier], ["deepseek-v4-pro", "", "chosen"]);

    // 2. Fenced JSON answer.
    replyContent = '```json\n{"intent":"Translate","reply":"Hello world"}\n```';
    const rFenced = await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "你好世界" });
    assert.equal(rFenced.status, 200, rFenced.text);
    assert.equal(rFenced.json?.intent, "Translate");
    assert.equal(rFenced.json?.reply, "Hello world");

    // 3. Plain-text fallback answer.
    replyContent = "Restart the service directly.";
    const rFallback = await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "service stuck" });
    assert.equal(rFallback.status, 200, rFallback.text);
    assert.equal(rFallback.json?.intent, "");
    assert.equal(rFallback.json?.reply, "Restart the service directly.");

    // 4. Viewer 403, empty selection 400, cross-workspace w2 404.
    assert.equal((await ask(viewer, "POST", `/threads/${tid}/selection-intent`, { selection: "x" })).status, 403);
    assert.equal((await ask(member, "POST", `/threads/${tid}/selection-intent`, { selection: "   " })).status, 400);
    assert.equal((await ask(w2Owner, "POST", `/threads/${tid}/selection-intent`, { selection: "x" })).status, 404);
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
    llmServer.closeAllConnections();
    await new Promise<void>((r) => llmServer.close(() => r()));
  }

  // Part 2: Unreachable borrowed profile skip (ShareHandle::is_host_unreachable -> member_infer.pion:247)
  // + live Claude Haiku rate_limit failover (c1 rate_limit -> c2 success).
  const fakeOut = fresh("out");
  const binDir = binOf("intent-base");
  const fakeClaude = `#!/bin/sh
case " $* " in *" --version "*) echo "2.1.0"; exit 0 ;; esac
sid=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
  esac
  shift
done
tag="unknown"
case "$CLAUDE_CONFIG_DIR" in
  *homes/c1*) tag="c1" ;;
  *homes/c2*) tag="c2" ;;
  *homes/cd*) tag="cd" ;;
esac
[ -z "$sid" ] && exit 0
if [ "$tag" = "c1" ]; then
  printf '%s' "$$" > "$FAKE_OUT/last-c1-pid"
elif [ "$tag" = "c2" ] && [ -f "$FAKE_OUT/last-c1-pid" ]; then
  c1_pid=$(/bin/cat "$FAKE_OUT/last-c1-pid")
  if [ -n "$c1_pid" ] && kill -0 "$c1_pid" 2>/dev/null; then
    printf 'c1_still_alive:%s\\n' "$c1_pid" >> "$FAKE_OUT/overlap-error"
    exit 1
  fi
fi
printf '%s\\n' "$tag" >> "$FAKE_OUT/attempts"
printf '%s:%s\\n' "$tag" "$$" >> "$FAKE_OUT/pids"
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"claude-haiku-5-5","tools":[],"mcp_servers":[]}'
  if [ "$tag" = "c1" ]; then
    say '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"429 rate_limit_error: hit limit"}'
  else
    say '{"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'
    say '{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Recovered on c2"}}}'
    say '{"type":"stream_event","event":{"type":"content_block_stop","index":0}}'
    say '{"type":"assistant","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"Recovered on c2"}]},"session_id":"'"$sid"'"}'
    say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"Recovered on c2"}'
  fi
  # Stay alive after emitting result so the test proves the host actively disposes each helper on failover and completion.
  while IFS= read -r _hold; do :; done
  /bin/sleep 30
  exit 0
done
`;
  writeFileSync(join(binDir, "claude"), fakeClaude);
  chmodSync(join(binDir, "claude"), 0o755);

  const { grantKeys: gk2, signMemberJwt: sign2 } = makeGrantKeysAndSigner();
  // Start a real peer station `b2` hosting `remote-p1`, let `a2` complete its initial `share.version`
  // check against `b2` (marking `b2` reachable with zero startup race), then stop `b2` before `r1`
  // so `r1` deterministically attempts `c-borrowed` once, marks `b2` unreachable, and `r2` skips it.
  const b2 = stationDir({
    language: "en",
    profiles: [
      { id: "remote-p1", name: "Hosted Sub", runtime: "claude", home: "homes/rp1", access: { kind: "subscription" }, models: ["claude-haiku-5-5"], share: { id: "remote-p1", allow: "all", workspaces: ["w1"] } },
    ],
  });
  const a2 = stationDir({
    language: "en",
    profiles: [
      { id: "c-disabled", name: "Disabled", runtime: "claude", home: "homes/cd", enabled: false, access: { kind: "anthropic-api", key: "sk-ant-cd" }, models: ["claude-haiku-5-5"] },
      { id: "c-borrowed", name: "Borrowed Down", runtime: "claude", home: "homes/cb", access: { kind: "subscription" }, models: ["claude-haiku-5-5"], share: { borrowed: true, host: b2.id, id: "remote-p1", workspaces: ["w1"] } },
      { id: "c1", name: "Claude 1", runtime: "claude", home: "homes/c1", access: { kind: "anthropic-api", key: "sk-ant-c1" }, models: ["claude-haiku-5-5"] },
      { id: "c2", name: "Claude 2", runtime: "claude", home: "homes/c2", access: { kind: "anthropic-api", key: "sk-ant-c2" }, models: ["claude-haiku-5-5"] },
    ],
  });
  const peers2 = [
    { id: a2.id, name: "a2", ips: [] as string[] },
    { id: b2.id, name: "b2", ips: [] as string[] },
  ];
  const p2 = await plane(() => ({ workspace: "w1", workspace_name: "Home", name: "a2", peers: peers2, grant_keys: gk2, joined: [], workspaces: [] }));
  mkdirSync(join(b2.data, "mesh"), { recursive: true });
  writeFileSync(join(b2.data, "mesh", "cloud.json"), JSON.stringify({ workspace: "w1", workspace_name: "Home", name: "b2", peers: peers2, grant_keys: gk2, joined: [], station: b2.id, origin: p2.origin, revocations: [] }));
  mkdirSync(join(b2.data, "share"), { recursive: true });
  writeFileSync(join(b2.data, "share", "state.json"), JSON.stringify({ hosted: { "remote-p1": { profile: "remote-p1", name: "Hosted Sub", version: 1, told: {} } }, borrowed: {} }));
  // Host `share.status` now aligns with Node `lentHealth` by probing live quota when uncached (rather than
  // returning cached nulls); seed a fresh ok status on b2 (which has no real credentials on disk) so b2
  // reports healthy during startup sync before the test stops b2 to exercise unreachable failover.
  const b2Store = Store.open(join(b2.data, "stillfail.db"), join(b2.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never);
  b2Store.close();
  const b2Db = new DatabaseSync(join(b2.data, "stillfail.db"));
  const nowB2 = Date.now();
  b2Db.prepare("INSERT OR REPLACE INTO profile_status(profile, check_json, quota_json) VALUES(?, ?, ?)").run(
    "remote-p1",
    JSON.stringify({ state: "ok", detail: "", models: ["claude-haiku-5-5"], checkedAt: nowB2 }),
    JSON.stringify({ state: "ok", windows: [], detail: null, checkedAt: nowB2 }),
  );
  b2Db.close();

  const envB2 = { PATH: binDir, FAKE_OUT: fakeOut, FAKE_STATION: "b2", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const hostStation = await launch(b2.data, b2.app, envB2);
  let hostStopped = false;
  const ep2 = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  let station2: Awaited<ReturnType<typeof launch>> | null = null;
  try {
    const b2Port = await given("b2 mesh listening", () => hostStation.meshPort(), hostStation.err);
    await given("b2 online", () => readJson(join(b2.data, "run", "presence.json"))?.online === true, hostStation.err);
    peers2[1]!.ips = [`127.0.0.1:${b2Port}`];

    mkdirSync(join(a2.data, "mesh"), { recursive: true });
    writeFileSync(join(a2.data, "mesh", "cloud.json"), JSON.stringify({ workspace: "w1", workspace_name: "Home", name: "a2", peers: peers2, grant_keys: gk2, joined: [], station: a2.id, origin: p2.origin, revocations: [] }));
    mkdirSync(join(a2.data, "share"), { recursive: true });
    writeFileSync(join(a2.data, "share", "state.json"), JSON.stringify({ hosted: {}, borrowed: { "remote-p1": { host: b2.id, profile: "c-borrowed", version: 1 } } }));

    const env2 = { PATH: binDir, FAKE_OUT: fakeOut, FAKE_STATION: "a2", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
    station2 = await launch(a2.data, a2.app, env2);
    const port2 = await given("mesh listening 2", () => station2!.meshPort(), station2!.err);
    await given("online 2", () => readJson(join(a2.data, "run", "presence.json"))?.online === true, station2!.err);
    // Wait for `a2` to complete its initial share sync (`share.version` + `share.get`) against live `b2`
    // so `b2` is marked reachable with zero outstanding startup RPCs before we stop `b2` for `r1`.
    await given(
      "a2 completed initial share sync against live b2",
      () => {
        const b2Ver = readJson(join(b2.data, "share", "state.json"))?.hosted?.["remote-p1"]?.version;
        const a2Ver = readJson(join(a2.data, "share", "state.json"))?.borrowed?.["remote-p1"]?.version;
        return typeof b2Ver === "number" && b2Ver >= 2 && a2Ver === b2Ver;
      },
      () => `${station2!.err()}\n--- b2 ---\n${hostStation.err()}`,
    );
    // Stop b2 so it becomes unreachable only when `r1` actively tries `c-borrowed`.
    await hostStation.stop();
    hostStopped = true;
    const owner2 = await openAdminConn(ep2, a2.id, `127.0.0.1:${port2}`, sign2("w1", ep2.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner2.helloReply.ok);

    const ask2 = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner2.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const created2 = await ask2("POST", "/sessions", { runtime: "claude", profile: "c1", model: "claude-haiku-5-5", title: "Failover Chat" });
    assert.equal(created2.status, 200, created2.text);
    const tid2 = (created2.json.thread?.id ?? created2.json.threadId) as number;

    const pidDead = (pid: number) => {
      try { process.kill(pid, 0); return false; } catch (e: any) { return e?.code === "ESRCH"; }
    };
    const readPids = () =>
      readFileSync(join(fakeOut, "pids"), "utf8")
        .trim()
        .split("\n")
        .map((line) => {
          const [tag, pidStr] = line.split(":");
          return { tag, pid: Number(pidStr) };
        });

    // 1st call: triggers borrowed host reachability failure (marking offlinePeerId unreachable), then fails over c1 (rate_limit) -> c2 (success).
    const r1 = await ask2("POST", `/threads/${tid2}/selection-intent`, { selection: "rate limit failover 1" });
    assert.equal(r1.status, 200, `${r1.text}\nstation.err:\n${station2.err()}`);
    assert.equal(r1.json?.reply, "Recovered on c2");
    assert.equal(r1.json?.model, "claude-haiku-5-5");

    const pidsAfter1 = readPids();
    assert.equal(pidsAfter1.length, 2, `expected c1 and c2 helper PIDs after 1st call: ${JSON.stringify(pidsAfter1)}`);
    assert.deepEqual(pidsAfter1.map((p) => p.tag), ["c1", "c2"]);
    assert.equal(existsSync(join(fakeOut, "overlap-error")), false, "c1 must be disposed before c2 starts");
    for (const p of pidsAfter1) {
      assert.equal(pidDead(p.pid), true, `helper ${p.tag} (pid ${p.pid}) must already be disposed when HTTP response returns`);
    }

    const borrowedFailsAfter1 = (station2.err().match(/selection intent attempt failed:.*c-borrowed/g) ?? []).length;
    assert.equal(
      borrowedFailsAfter1,
      1,
      `1st call must actually attempt unreachable borrowed profile c-borrowed once before demoting it (got=${borrowedFailsAfter1})\n${station2.err()}`,
    );

    // 2nd call: now that offlinePeerId is marked unreachable in ShareHandle, c-borrowed MUST be demoted behind c1/c2 (zero additional c-borrowed attempts!).
    const r2 = await ask2("POST", `/threads/${tid2}/selection-intent`, { selection: "rate limit failover 2" });
    assert.equal(r2.status, 200, `${r2.text}\nstation.err:\n${station2.err()}`);
    assert.equal(r2.json?.reply, "Recovered on c2");
    const pidsAfter2 = readPids();
    assert.equal(pidsAfter2.length, 4, `expected 4 helper PIDs after 2nd call: ${JSON.stringify(pidsAfter2)}`);
    assert.equal(existsSync(join(fakeOut, "overlap-error")), false, "c1 must be disposed before c2 starts on 2nd call");
    for (const p of pidsAfter2) {
      assert.equal(pidDead(p.pid), true, `helper ${p.tag} (pid ${p.pid}) must already be disposed when 2nd HTTP response returns`);
    }
    const borrowedFailsAfter2 = (station2.err().match(/selection intent attempt failed:.*c-borrowed/g) ?? []).length;
    assert.equal(
      borrowedFailsAfter2,
      borrowedFailsAfter1,
      `unreachable borrowed profile c-borrowed must be skipped on 2nd call (before=${borrowedFailsAfter1}, after=${borrowedFailsAfter2})\n${station2.err()}`,
    );

    const attempts = readFileSync(join(fakeOut, "attempts"), "utf8").trim().split("\n");
    assert.deepEqual(attempts, ["c1", "c2", "c1", "c2"], `expected disabled skipped, c1 rate-limited, c2 succeeded twice; got ${JSON.stringify(attempts)}`);
  } finally {
    await ep2.close();
    if (station2) await station2.stop();
    if (!hostStopped) await hostStation.stop();
  }
});
test("blackbox HTTP: POST /threads/:id/selection-intent parses plain JSON, fenced JSON & plain-text fallback over mock completions", { skip, timeout: 85000 }, async () => { await firstCase; });

/// Fake Claude Code, Codex app-server and Antigravity CLI for Poke's helpers: each helper started is noted in
/// `helpers.jsonl` (its runtime, pid, account by its home, model, effort, whether it is text-only, the tag of the
/// selection it was asked about), and does as `plan.json` says for that tag and model (`say`, `fail` with a result's
/// words, `exit`, `hang`), else answers "A network endpoint.". A chat's own Claude Code (`main-starts.jsonl`) answers as
/// `claude-reply` does, or with `hold-main` there takes its turn and never ends it (`main-in.jsonl`, what it was sent).
const helperCommon = (node: string) => `#!${node}
const fs = require("fs"), path = require("path");
const out = process.env.FAKE_OUT, args = process.argv.slice(2);
const arg = (k) => { const i = args.indexOf(k); return i < 0 ? null : args[i + 1]; };
const plan = () => { try { return JSON.parse(fs.readFileSync(path.join(out, "plan.json"), "utf8")); } catch { return {}; } };
const tagOf = (text) => (text.match(/sel-[A-Za-z0-9-]+/) || [null])[0];
const actOf = (tag, model) => { const p = plan()[tag] ?? {}; return p[model] ?? p["*"] ?? { say: "A network endpoint." }; };
const note = (rec) => fs.appendFileSync(path.join(out, "helpers.jsonl"), JSON.stringify(rec) + "\\n");
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const homeOf = (dir) => ((dir || "").match(/homes\\/([^/]+)/) || [])[1] || null;
`;

const fakeClaudeHelper = (node: string) => `${helperCommon(node)}
if (args.includes("--version")) { console.log("2.1.0"); process.exit(0); }
const profile = homeOf(process.env.CLAUDE_CONFIG_DIR);
const sid = arg("--session-id") || arg("--resume");
const rl = require("readline").createInterface({ input: process.stdin });
if (!args.includes("--no-session-persistence")) {
  fs.appendFileSync(path.join(out, "main-starts.jsonl"), JSON.stringify({ pid: process.pid, profile, model: arg("--model") }) + "\\n");
  if (!fs.existsSync(path.join(out, "hold-main"))) {
    rl.close();
    const r = require("child_process").spawnSync("/bin/sh", [path.join(__dirname, "claude-reply"), ...args], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  }
  rl.on("line", (l) => {
    fs.appendFileSync(path.join(out, "main-in.jsonl"), l + "\\n");
    if (l.includes('"type":"user"')) say({ type: "system", subtype: "init", session_id: sid, model: "default", tools: [], mcp_servers: [] });
  });
} else {
  const rec = { rt: "claude", pid: process.pid, profile, model: arg("--model"), effort: arg("--effort"), textOnly: arg("--tools") === "" && !args.includes("--dangerously-skip-permissions") };
  rl.on("line", (l) => {
    if (!l.includes('"type":"user"')) return;
    rec.tag = tagOf(l);
    note(rec);
    const act = actOf(rec.tag, rec.model);
    say({ type: "system", subtype: "init", session_id: sid, model: rec.model, tools: [], mcp_servers: [] });
    if (act.hang) return;
    if (act.exit) process.exit(1);
    if (act.fail) { say({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 1, num_turns: 1, session_id: sid, result: act.fail }); return; }
    say({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
    say({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: act.say } } });
    say({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
    say({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: act.say }] }, session_id: sid });
    say({ type: "result", subtype: "success", is_error: false, duration_ms: 1, num_turns: 1, session_id: sid, result: act.say });
  });
  rl.on("close", () => process.exit(0));
}
`;

const fakeCodexHelper = (node: string) => `${helperCommon(node)}
if (args[0] === "--version") { console.log("codex-cli 0.200.0"); process.exit(0); }
if (args[0] !== "app-server") process.exit(0);
const rec = { rt: "codex", pid: process.pid, profile: homeOf(process.env.CODEX_HOME) };
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  const id = m.id, p = m.params ?? {};
  if (m.method === "initialize") say({ id, result: { userAgent: "fake-codex/0.200.0" } });
  else if (m.method === "mcpServerStatus/list" || m.method === "model/list") say({ id, result: { data: [], nextCursor: null } });
  else if (m.method === "thread/start") {
    rec.model = "model" in p ? p.model : null; rec.hasModel = "model" in p; rec.effort = p.config?.model_reasoning_effort ?? p.effort ?? null;
    rec.textOnly = p.sandbox === "read-only" && p.ephemeral === true;
    say({ id, result: { thread: { id: "th-" + process.pid } } });
  } else if (m.method === "thread/unsubscribe") say({ id, result: { status: "unsubscribed" } });
  else if (m.method === "turn/start") {
    rec.tag = tagOf(JSON.stringify(p.input ?? ""));
    note(rec);
    const act = actOf(rec.tag, rec.model), threadId = p.threadId;
    say({ id, result: { turn: { id: "tu-1", status: "inProgress", items: [] } } });
    say({ method: "turn/started", params: { threadId, turn: { id: "tu-1", status: "inProgress", items: [] } } });
    if (act.hang) return;
    if (act.fail) { say({ method: "turn/completed", params: { threadId, turn: { id: "tu-1", status: "failed", items: [], error: { message: act.fail } } } }); return; }
    say({ method: "item/started", params: { threadId, turnId: "tu-1", item: { type: "agentMessage", id: "it-1", text: "" } } });
    say({ method: "item/agentMessage/delta", params: { threadId, turnId: "tu-1", itemId: "it-1", delta: act.say } });
    say({ method: "item/completed", params: { threadId, turnId: "tu-1", item: { type: "agentMessage", id: "it-1", text: act.say } } });
    say({ method: "turn/completed", params: { threadId, turn: { id: "tu-1", status: "completed", items: [] } } });
  } else if (id !== undefined && m.method) say({ id, error: { code: -32601, message: "not here" } });
});
`;

const fakeAgyHelper = (node: string) => `${helperCommon(node)}
if (args.includes("--version")) { console.log("0.1.0"); process.exit(0); }
const rec = { rt: "agy", pid: process.pid, profile: Object.values(process.env).map(homeOf).find((h) => h !== null) ?? null };
require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
  let m; try { m = JSON.parse(l); } catch { return; }
  const id = m.id, p = m.params ?? {};
  if (m.method === "initialize") say({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {} } });
  else if (m.method === "session/new") {
    rec.textOnly = Array.isArray(p.mcpServers) && p.mcpServers.length === 0;
    say({ jsonrpc: "2.0", id, result: { sessionId: "agy-helper", models: { currentModelId: "other-default", availableModels: ["other-default", "gemini-4-neon", "gemini-4-hydrogen"].map((modelId) => ({ modelId })) } } });
  } else if (m.method === "session/set_model") { rec.model = p.modelId; say({ jsonrpc: "2.0", id, result: {} }); }
  else if (m.method === "session/set_config_option" || m.method === "session/set_mode") say({ jsonrpc: "2.0", id, result: {} });
  else if (m.method === "session/prompt") {
    rec.tag = tagOf(JSON.stringify(p.prompt ?? ""));
    note(rec);
    const act = actOf(rec.tag, rec.model);
    if (act.hang) return;
    say({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "agy-helper", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: act.say ?? "" } } } });
    say({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  } else if (id !== undefined && m.method) say({ jsonrpc: "2.0", id, error: { code: -32601, message: "not here" } });
});
`;

const claudeOf = (id: string, models: string[], more: object = {}) => ({ id, name: id, runtime: "claude", home: `homes/${id}`, access: { kind: "anthropic-api", key: `sk-ant-${id}` }, models, ...more });
const codexOf = (id: string, models: string[]) => ({ id, name: id, runtime: "codex", home: `homes/${id}`, access: { kind: "openai-api", key: `sk-${id}` }, models });
const agyOf = (id: string, models: string[]) => ({ id, name: id, runtime: "agy", home: `homes/${id}`, access: { kind: "subscription" }, models });

/// The fake runtimes' PATH, made once for every station of the case.
let pokeBin: string | null = null;
const pokeBinOf = () => {
  if (pokeBin !== null) return pokeBin;
  const bin = binOf("poke-reply");
  writeFileSync(join(bin, "claude-reply"), readFileSync(join(bin, "claude")));
  for (const [name, body] of [["claude", fakeClaudeHelper], ["codex", fakeCodexHelper], ["agy", fakeAgyHelper]] as const) {
    writeFileSync(join(bin, name), body(process.execPath));
    chmodSync(join(bin, name), 0o755);
  }
  return (pokeBin = bin);
};

/// A station of the case, its accounts as config.json says them as it starts (and never written by hand after: what
/// changes, changes through its own routes), their health kept beforehand where a step says it, an owner on its member
/// door, the fake runtimes' notes in its own `out`. `anthropic`: Anthropic's API as a stand-in listing these models, for
/// the checks an account's edit asks.
async function pokeStation(profiles: object[], o: { health?: [string, string[], object[]][]; anthropic?: string[] } = {}) {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({ language: "en", profiles });
  const membership = { workspace: "w1", workspace_name: "Home", name: "a", peers: [{ id: a.id, name: "a", ips: [] as string[] }], grant_keys: grantKeys, joined: [] };
  const p = await plane(() => ({ ...membership, workspaces: [] }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));
  if (o.health) {
    Store.open(join(a.data, "stillfail.db"), join(a.data, "archive"), { currentTimeMillisUnsafe: () => Date.now() } as never).close();
    const w = new DatabaseSync(join(a.data, "stillfail.db"));
    try {
      for (const [profile, models, windows] of o.health) {
        w.prepare("INSERT OR REPLACE INTO profile_status(profile, check_json, quota_json) VALUES(?, ?, ?)").run(profile,
          JSON.stringify({ state: "ok", detail: "", models, checkedAt: Date.now() }), JSON.stringify({ state: "ok", windows, detail: null, checkedAt: Date.now() }));
      }
    } finally { w.close(); }
  }
  let api: ReturnType<typeof createServer> | null = null;
  const env: Record<string, string> = {};
  if (o.anthropic) {
    const models = o.anthropic;
    api = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: models.map((id) => ({ type: "model", id, display_name: id })), has_more: false, first_id: models[0] ?? null, last_id: models.at(-1) ?? null }));
    });
    await new Promise<void>((r) => api!.listen(0, "127.0.0.1", r));
    env.STILLFAIL_ANTHROPIC_API = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  }
  const out = fresh("out");
  const station = await launch(a.data, a.app, { PATH: pokeBinOf(), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0", ...env });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const close = async () => {
    await ep.close();
    await station.stop();
    if (api) { api.closeAllConnections(); api.close(); }
  };
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const owner = await openAdminConn(ep, a.id, `127.0.0.1:${port}`, signMemberJwt("w1", ep.id(), "owner", { sub: "u-o", email: "o@example.com" }));
    assert.ok(owner.helloReply.ok);
    const ask = async (method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(owner.conn, method, path, { "content-type": "application/json", "stillfail-lang": "en", ...(bytes ? { "content-length": String(bytes.length) } : {}) }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };
    const plans: Record<string, Record<string, object>> = {};
    const plan = (x: Record<string, Record<string, object>>) => writeFileSync(join(out, "plan.json"), JSON.stringify(Object.assign(plans, x)));
    const helpers = (): any[] => (existsSync(join(out, "helpers.jsonl")) ? readFileSync(join(out, "helpers.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
    const helpersOf = (tag: string) => helpers().filter((h) => h.tag === tag);
    const chat = async (body: object) => {
      const r = await ask("POST", "/sessions", { title: "Poke", ...body });
      assert.equal(r.status, 200, r.text);
      return { key: r.json.key as string, thread: r.json.thread.id as number };
    };
    const poke = (thread: number, tag: string, more: object = {}) => ask("POST", `/threads/${thread}/selection-intent`, { selection: tag, ...more });
    const pokeOk = async (thread: number, tag: string, more: object = {}) => {
      const r = await poke(thread, tag, more);
      assert.equal(r.status, 200, `${tag}: ${r.text}\n${station.err()}`);
      for (const h of helpersOf(tag)) assert.ok(dead(h.pid), `${tag}: helper ${h.pid} ended by the answer`);
      return r.json;
    };
    const one = (tag: string) => { const hs = helpersOf(tag); assert.equal(hs.length, 1, `${tag}: ${JSON.stringify(hs)}`); return hs[0]; };
    return { a, out, station, ask, plan, helpersOf, chat, poke, pokeOk, one, close };
  } catch (e) {
    await close();
    throw e;
  }
}
type PokeStation = Awaited<ReturnType<typeof pokeStation>>;
const dead = (pid: number) => { try { process.kill(pid, 0); return false; } catch (e: any) { return e?.code === "ESRCH"; } };

/// Runs `body` on a station of these accounts, ended after whatever comes of it.
/// Runs `body` on a station of these accounts; the station stopped beside what its lane does next (waited for at the
/// case's end), whatever came of it.
/// At most `STATIONS_AT_ONCE` of the case's stations run at a time (a slot held from its start until it has stopped),
/// so its lanes share the machine with whatever else runs there.
const STATIONS_AT_ONCE = 3;
let slotsFree = STATIONS_AT_ONCE;
const slotWaiters: (() => void)[] = [];
const takeSlot = () => new Promise<void>((resolve) => { if (slotsFree > 0) { slotsFree--; resolve(); } else slotWaiters.push(resolve); });
const giveSlot = () => { const next = slotWaiters.shift(); if (next) next(); else slotsFree++; };
const stopping: Promise<void>[] = [];
async function onStation(profiles: object[], body: (s: PokeStation) => Promise<void>, o: Parameters<typeof pokeStation>[1] = {}) {
  await takeSlot();
  let s: PokeStation;
  try { s = await pokeStation(profiles, o); } catch (e) { giveSlot(); throw e; }
  try { await body(s); } finally { stopping.push(s.close().finally(giveSlot)); }
}

const pokeCase = lane(async () => {
  // (every lane ended, its stations stopped, before the first failure is told)
  const lanes = await Promise.allSettled([
    // 11, 12. A chosen model failing, whatever for, is tried once and leaves the small tier of the chat's own profile; one
    //     that does not answer in its own 15 s leaves the small tier the rest of the request's time; one whose small
    //     tier does not answer either ends with the request's own 35 s deadline (both asked first, at once, looked at
    //     last).
    onStation(["c1", "c2", "c3"].map((id) => claudeOf(id, ["claude-haiku-5-5", "claude-opus-5-5"])), async (s) => {
      const stalled = await s.chat({ runtime: "claude", profile: "c1" });
      s.plan({ "sel-stall-own": { "claude-opus-5-5": { hang: true } }, "sel-stall-all": { "*": { hang: true } } });
      const began = Date.now();
      const stalls = Promise.all([
        s.poke(stalled.thread, "sel-stall-own", { runtime: "claude", model: "claude-opus-5-5" }).then((r) => ({ r, ms: Date.now() - began })),
        s.poke(stalled.thread, "sel-stall-all", { runtime: "claude", model: "claude-opus-5-5" }).then((r) => ({ r, ms: Date.now() - began })),
      ]);
      stalls.catch(() => {});
      await given("both chosen helpers asked", () => (s.helpersOf("sel-stall-own").length === 1 && s.helpersOf("sel-stall-all").length === 1) || null, s.station.err);
      const s12 = await s.chat({ runtime: "claude", profile: "c1" });
      s.plan({ "sel-fail-model": { "claude-opus-5-5": { fail: "model: no such model" } }, "sel-fail-network": { "claude-opus-5-5": { fail: "connection reset" } }, "sel-fail-exited": { "claude-opus-5-5": { exit: true } } });
      for (const tag of ["sel-fail-model", "sel-fail-network", "sel-fail-exited"]) {
        const r = await s.pokeOk(s12.thread, tag, { runtime: "claude", model: "claude-opus-5-5" });
        assert.deepEqual([r.model, r.tier, r.effort], ["claude-haiku-5-5", "small", "low"], tag);
        assert.deepEqual(s.helpersOf(tag).map((h) => [h.profile, h.model]), [["c1", "claude-opus-5-5"], ["c1", "claude-haiku-5-5"]], tag);
      }
      const [own, all] = await stalls;
      assert.equal(own.r.status, 200, own.r.text);
      assert.deepEqual([own.r.json.tier, own.r.json.model], ["small", "claude-haiku-5-5"]);
      assert.ok(own.ms >= 15_000 && own.ms < 35_000, `the chosen one's own time: ${own.ms}`);
      assert.deepEqual(s.helpersOf("sel-stall-own").map((h) => h.model), ["claude-opus-5-5", "claude-haiku-5-5"]);
      assert.equal(all.r.status, 400, all.r.text);
      assert.ok(all.r.text.includes("station.intent.timeout"), all.r.text);
      assert.ok(all.ms >= 35_000, `the request's own deadline: ${all.ms}`);
      for (const h of [...s.helpersOf("sel-stall-own"), ...s.helpersOf("sel-stall-all")]) await given(`helper ${h.pid} ended`, () => dead(h.pid) || null, s.station.err);
    }),

    // 1, 3, 8, 9. Claude's Haiku by its alias beside Codex.
    onStation([claudeOf("cc", []), codexOf("cx", ["gpt-6", "gpt-6-luna"])], async (s) => {
      // 1. A Claude Code helper apart from the chat's own running turn: text-only, Haiku by its alias, low effort, asked
      //    the selection; the chat's process neither steered nor its turn ended.
      const s1 = await s.chat({ runtime: "claude", profile: "cc" });
      writeFileSync(join(s.out, "hold-main"), "");
      assert.ok((await s.ask("POST", `/threads/${s1.thread}/messages`, { text: "构建报错 EADDRINUSE" })).status < 300);
      await given("the chat's turn under way", () => existsSync(join(s.out, "main-in.jsonl")) && readFileSync(join(s.out, "main-in.jsonl"), "utf8").includes('"type":"user"') ? true : null, s.station.err);
      const turnRow = () => {
        const w = new DatabaseSync(join(s.a.data, "stillfail.db"), { timeout: 10000 });
        try { return JSON.stringify(w.prepare("SELECT id, kind, ended_at, outcome FROM turns WHERE session_key = ? ORDER BY started_at DESC LIMIT 1").get(s1.key)); } finally { w.close(); }
      };
      const turnBefore = turnRow();
      assert.match(turnBefore, /"ended_at":null/, "the chat's turn under way");
      const mainPid = JSON.parse(readFileSync(join(s.out, "main-starts.jsonl"), "utf8").trim().split("\n").at(-1)!).pid as number;
      s.plan({ "sel-haiku": { "*": { say: '{"intent":"解释端口占用错误","reply":"本地 8787 端口已有进程监听。"}' } } });
      const r1 = await s.pokeOk(s1.thread, "sel-haiku EADDRINUSE 127.0.0.1:8787");
      assert.deepEqual([r1.intent, r1.reply, r1.model, r1.effort, r1.tier], ["解释端口占用错误", "本地 8787 端口已有进程监听。", "haiku", "low", "small"]);
      const h1 = s.one("sel-haiku");
      assert.deepEqual([h1.rt, h1.profile, h1.model, h1.effort, h1.textOnly], ["claude", "cc", "haiku", "low", true]);
      assert.notEqual(h1.pid, mainPid);
      assert.ok(!dead(mainPid), "the chat's process still runs");
      assert.equal(readFileSync(join(s.out, "main-in.jsonl"), "utf8").split("\n").filter((l) => l.includes('"type":"user"')).length, 1, "the chat's process was sent nothing more");
      assert.equal(turnRow(), turnBefore, "the chat's turn as it was");
      // A whitespace answer is none (parseIntentAnswer "   "), and a failed helper turn (not retried) fails Poke cleanly.
      s.plan({ "sel-blank": { "*": { say: "   " } }, "sel-down": { "*": { fail: "connection reset by peer" } } });
      const rBlank = await s.poke(s1.thread, "sel-blank");
      assert.equal(rBlank.status, 400, rBlank.text);
      assert.ok(rBlank.text.includes("station.intent.failed"), rBlank.text);
      const rDown = await s.poke(s1.thread, "sel-down");
      assert.equal(rDown.status, 400, rDown.text);
      assert.ok(rDown.text.includes("station.intent.failed"), rDown.text);
      assert.equal(s.helpersOf("sel-down").length, 1, "a network failure is not tried again");
      for (const h of s.helpersOf("sel-down")) assert.ok(dead(h.pid));
      rmSync(join(s.out, "hold-main"));

      // 3. A Codex chat still asks the station's Claude Haiku first.
      const s3 = await s.chat({ runtime: "codex", profile: "cx" });
      const r3 = await s.pokeOk(s3.thread, "sel-codex-chat");
      assert.deepEqual([r3.model, s.one("sel-codex-chat").rt, s.one("sel-codex-chat").model, s.one("sel-codex-chat").textOnly], ["haiku", "claude", "haiku", true]);

      // 8. A chosen model is tried first, as chosen, on its own runtime.
      const s8 = await s.chat({ runtime: "claude", profile: "cc" });
      const r8 = await s.pokeOk(s8.thread, "sel-chosen-codex", { runtime: "codex", model: "gpt-6" });
      assert.deepEqual([r8.model, r8.effort, r8.tier], ["gpt-6", "low", "chosen"]);
      assert.deepEqual([s.one("sel-chosen-codex").rt, s.one("sel-chosen-codex").model, s.one("sel-chosen-codex").textOnly], ["codex", "gpt-6", true]);

      // 9. Invalid choices are not chosen: an unknown runtime, a model or runtime alone, ids not ASCII, led by a dash,
      //    with a shell's metacharacter, too long or empty; the automatic Haiku answers each.
      const invalid: object[] = [{ runtime: "devin", model: "gpt-6" }, { model: "gpt-6" }, { runtime: "codex" },
        ...["--foo", "-x", "a b", "模型x", "a　b", "a&b", 'a"b', "a%b", "x".repeat(201), ""].map((model) => ({ runtime: "codex", model }))];
      for (const [i, choice] of invalid.entries()) {
        const r = await s.pokeOk(s8.thread, `sel-invalid-${i}-`, choice);
        assert.deepEqual([r.tier, r.effort, r.model, s.one(`sel-invalid-${i}-`).rt, s.one(`sel-invalid-${i}-`).model], ["small", "low", "haiku", "claude", "haiku"], JSON.stringify(choice));
      }
    }),

    // 13. Models turned off (through PUT /profiles/:id, Anthropic's stand-in answering the checks the edits ask): a
    //     running chat moves to a sibling that still runs its model, and is refused once none does; a pinned chat is
    //     refused for its own; a connect bound to one is refused; Poke with every model off is unsupported.
    onStation([claudeOf("c1", ["claude-opus-5-5", "claude-sonnet-5"]), claudeOf("c2", ["claude-opus-5-5", "claude-sonnet-5"])], async (s) => {
      const modelsOff = async (id: string, models: string[]) => {
        const r = await s.ask("PUT", `/profiles/${id}`, { disabledModels: models });
        assert.equal(r.status, 200, `${id}: ${r.text}`);
      };
      const slack1 = await s.ask("PUT", "/connects/slack-1", { kind: "slack", enabled: true, mode: "single-session", bind: { runtime: "claude", model: "claude-sonnet-5" } });
      assert.equal(slack1.status, 200, slack1.text);
      const s13 = await s.chat({ runtime: "claude", model: "claude-sonnet-5" });
      const said = async (thread: number) => (await s.ask("GET", `/threads/${thread}/entries`)).text;
      assert.ok((await s.ask("POST", `/threads/${s13.thread}/messages`, { text: "first" })).status < 300);
      await given("first answered", async () => ((await said(s13.thread)).includes("poke-reply-1") ? true : null), s.station.err);
      const starts = () => readFileSync(join(s.out, "main-starts.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const first = starts().at(-1)!.profile as string;
      const sibling = first === "c1" ? "c2" : "c1";
      await modelsOff(first, ["claude-sonnet-5"]);
      assert.ok((await s.ask("POST", `/threads/${s13.thread}/messages`, { text: "second" })).status < 300);
      // (a process of the sibling's own answers: its replies counted afresh)
      await given("second answered", async () => ((await said(s13.thread)).split('"authorKind":"agent"').length - 1 >= 2 ? true : null), s.station.err);
      assert.equal(starts().at(-1)!.profile, sibling, "moved to the sibling that still runs its model");
      for (const id of ["c1", "c2"]) await modelsOff(id, ["claude-sonnet-5"]);
      const startsBefore = starts().length;
      const named = async (thread: number, model: string) => (await said(thread)).split(model).length - 1;
      const namedBefore = await named(s13.thread, "claude-sonnet-5");
      assert.ok((await s.ask("POST", `/threads/${s13.thread}/messages`, { text: "third" })).status < 300);
      await given("refused for its model", async () => ((await named(s13.thread, "claude-sonnet-5")) > namedBefore ? true : null), s.station.err);
      assert.equal(starts().length, startsBefore, "no process started for a model every account turned off");
      const bound = await s.ask("POST", "/connects/slack-1/session", {});
      assert.ok(bound.status >= 400 && bound.text.includes("claude-sonnet-5"), `a connect bound to a model turned off: ${bound.status} ${bound.text}`);
      for (const id of ["c1", "c2"]) await modelsOff(id, []);
      const pinned = await s.chat({ runtime: "claude", profile: "c1", model: "claude-opus-5-5" });
      await modelsOff("c1", ["claude-opus-5-5"]);
      const pinnedStarts = starts().length;
      const pinnedBefore = await named(pinned.thread, "claude-opus-5-5");
      assert.ok((await s.ask("POST", `/threads/${pinned.thread}/messages`, { text: "pinned" })).status < 300);
      await given("a pinned chat refused for its own model", async () => ((await named(pinned.thread, "claude-opus-5-5")) > pinnedBefore ? true : null), s.station.err);
      assert.equal(starts().length, pinnedStarts);
      for (const id of ["c1", "c2"]) await modelsOff(id, ["claude-opus-5-5", "claude-sonnet-5"]);
      const off = await s.poke(s13.thread, "sel-all-off");
      assert.equal(off.status, 400, off.text);
      assert.ok(off.text.includes("station.intent.unsupported"), off.text);
      assert.equal(s.helpersOf("sel-all-off").length, 0);
    }, { anthropic: ["claude-opus-5-5", "claude-sonnet-5"] }),

    // The rest, a station each, two lanes one after another.
    (async () => {
      // 2. A Claude profile listing no Haiku: the chat's own model, as the fallback tier.
      await onStation([claudeOf("cc", ["claude-sonnet-5"])], async (s) => {
        const s2 = await s.chat({ runtime: "claude", profile: "cc", model: "claude-sonnet-5" });
        const r2 = await s.pokeOk(s2.thread, "sel-sonnet");
        assert.deepEqual([r2.model, r2.tier, r2.effort, s.one("sel-sonnet").model, s.one("sel-sonnet").effort], ["claude-sonnet-5", "fallback", "low", "claude-sonnet-5", "low"]);
      });
      // 4. No Claude profile: Codex's luna, text-only.
      await onStation([claudeOf("cc", [], { enabled: false }), codexOf("cx", ["gpt-6", "gpt-6-luna"])], async (s) => {
        const s4 = await s.chat({ runtime: "codex", profile: "cx" });
        s.plan({ "sel-luna": { "*": { say: "SQLite 的预写日志模式。" } } });
        const r4 = await s.pokeOk(s4.thread, "sel-luna");
        assert.deepEqual([r4.reply, r4.model, r4.effort], ["SQLite 的预写日志模式。", "gpt-6-luna", "low"]);
        assert.deepEqual([s.one("sel-luna").rt, s.one("sel-luna").profile, s.one("sel-luna").model, s.one("sel-luna").textOnly], ["codex", "cx", "gpt-6-luna", true]);
      });
      // 5. Neither Claude nor Codex: Antigravity's hydrogen.
      await onStation([claudeOf("cc", [], { enabled: false }), agyOf("ag", ["gemini-4-neon", "gemini-4-hydrogen"])], async (s) => {
        const s5 = await s.chat({ runtime: "agy", profile: "ag" });
        s.plan({ "sel-hydrogen": { "*": { say: "事务开始时就获取写锁。" } } });
        const r5 = await s.pokeOk(s5.thread, "sel-hydrogen");
        assert.deepEqual([r5.reply, r5.model], ["事务开始时就获取写锁。", "gemini-4-hydrogen"]);
        assert.deepEqual([s.one("sel-hydrogen").rt, s.one("sel-hydrogen").model, s.one("sel-hydrogen").textOnly], ["agy", "gemini-4-hydrogen", true]);
      });
    })(),
    (async () => {
      // 9. Valid choices are given as they are.
      const valid = ["claude-opus-5-5[1m]", "openai/gpt-6-astra", "gpt-6:latest", "x".repeat(200)];
      await onStation([claudeOf("cc", ["claude-haiku-5-5", ...valid])], async (s) => {
        const s9 = await s.chat({ runtime: "claude", profile: "cc" });
        for (const [i, model] of valid.entries()) {
          const r = await s.pokeOk(s9.thread, `sel-valid-${i}-`, { runtime: "claude", model });
          assert.deepEqual([r.tier, r.model, s.one(`sel-valid-${i}-`).model], ["chosen", model, model], model);
        }
      });
      // 10. No profile runs the choice (no Antigravity; a model turned off): the automatic tiers.
      await onStation([claudeOf("cc", ["claude-haiku-5", "claude-opus-9"], { disabledModels: ["claude-opus-9"] })], async (s) => {
        const s10 = await s.chat({ runtime: "claude", profile: "cc" });
        for (const [i, choice] of [{ runtime: "agy", model: "gemini-4-pro" }, { runtime: "claude", model: "claude-opus-9" }].entries()) {
          const r = await s.pokeOk(s10.thread, `sel-unrun-${i}-`, choice);
          assert.deepEqual([r.model, r.effort, r.tier, s.one(`sel-unrun-${i}-`).model], ["claude-haiku-5", "low", "small", "claude-haiku-5"], JSON.stringify(choice));
        }
      });
      // A model no profile lists gets no chosen attempt at all.
      await onStation([claudeOf("c1", ["claude-haiku-5-5"])], async (s) => {
        const s10 = await s.chat({ runtime: "claude", profile: "c1" });
        const r10 = await s.pokeOk(s10.thread, "sel-unlisted", { runtime: "claude", model: "claude-opus-5-5" });
        assert.equal(r10.tier, "small");
        assert.deepEqual(s.helpersOf("sel-unlisted").map((h) => h.model), ["claude-haiku-5-5"]);
      });
      // The chosen attempt goes to a profile listing the model, not the chat's own that does not.
      await onStation([claudeOf("pa", ["claude-haiku-5-5"]), claudeOf("pb", ["claude-haiku-5-5", "claude-opus-5-5"])], async (s) => {
        const s11 = await s.chat({ runtime: "claude", profile: "pa" });
        const r11 = await s.pokeOk(s11.thread, "sel-lister", { runtime: "claude", model: "claude-opus-5-5" });
        assert.deepEqual([r11.tier, s.one("sel-lister").profile, s.one("sel-lister").model], ["chosen", "pb", "claude-opus-5-5"]);
      });
      // 14. With none turned off and no model a Codex helper is given none (its CLI's own).
      await onStation([codexOf("cx", ["gpt-6-astra"])], async (s) => {
        const s14 = await s.chat({ runtime: "codex", profile: "cx" });
        await s.pokeOk(s14.thread, "sel-cli-default");
        assert.deepEqual([s.one("sel-cli-default").rt, s.one("sel-cli-default").hasModel], ["codex", false]);
      });
    })(),
    (async () => {
      // 6. A member account whose allowance is spent is passed for its healthy sibling.
      await onStation([claudeOf("c1", ["claude-haiku-5-5", "claude-opus-5-5"]), claudeOf("c2", ["claude-haiku-5-5", "claude-opus-5-5"])], async (s) => {
        const s6 = await s.chat({ runtime: "claude", profile: "c1", model: "claude-opus-5-5" });
        const r6 = await s.pokeOk(s6.thread, "sel-spent");
        assert.deepEqual([r6.model, s.one("sel-spent").profile, s.one("sel-spent").model], ["claude-haiku-5-5", "c2", "claude-haiku-5-5"]);
      }, { health: [["c1", ["claude-haiku-5-5", "claude-opus-5-5"], [{ label: "weekly", usedPercent: 100 }]], ["c2", ["claude-haiku-5-5", "claude-opus-5-5"], [{ label: "weekly", usedPercent: 40 }]]] });
      // 7. Antigravity's Gemini allowance is judged by its own window, not its full third-party one.
      await onStation([claudeOf("c1", ["claude-haiku-5-5"]), agyOf("ag1", ["gemini-4-neon", "gemini-4-hydrogen"])], async (s) => {
        const s7 = await s.chat({ runtime: "claude", profile: "c1" });
        const r7 = await s.pokeOk(s7.thread, "sel-scoped");
        assert.deepEqual([r7.model, s.one("sel-scoped").rt, s.one("sel-scoped").profile, s.one("sel-scoped").model], ["gemini-4-hydrogen", "agy", "ag1", "gemini-4-hydrogen"]);
      }, { health: [["c1", ["claude-haiku-5-5"], [{ label: "weekly", usedPercent: 100 }]], ["ag1", ["gemini-4-neon", "gemini-4-hydrogen"], [{ label: "weekly-gemini", scope: "gemini", usedPercent: 5 }, { label: "weekly-3p", scope: "3p", usedPercent: 100 }]]] });
    })(),
  ]);
  await Promise.allSettled(stopping);
  for (const r of lanes) if (r.status === "rejected") throw r.reason;
});

test("blackbox HTTP: Poke picks its helper's runtime, account, model and tier, tries a chosen model once apart and keeps to its deadlines", { skip, timeout: 85000 }, async () => { await pokeCase; });
