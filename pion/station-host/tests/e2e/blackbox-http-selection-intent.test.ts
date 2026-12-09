// Black-box HTTP member-door parity tests: selection-intent inference via keyed chat-completions provider
// (corresponds to station/test/selection-intent.test.ts: POST /threads/:id/selection-intent
// calls a keyed chat-completions provider when no Claude profile is available, parses plain JSON,
// fenced JSON, and plain-text fallback responses, enforces viewer 403 RBAC, 400 validation,
// 404 unknown thread & workspace isolation) against `stillfail-station-pion`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

test("blackbox HTTP: POST /threads/:id/selection-intent parses plain JSON, fenced JSON & plain-text fallback over mock completions", { skip, timeout: 60000 }, async () => {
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
        models: ["fast-small"],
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

    const created = await ask(member, "POST", "/sessions", { runtime: "dsh", profile: "fast-api", model: "fast-small", title: "Intent Chat" });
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
