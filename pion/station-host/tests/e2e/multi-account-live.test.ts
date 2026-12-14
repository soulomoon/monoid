// Live multi-account E2E on the Pion station (`stillfail-station-pion` under a launcher, no Node on PATH):
// 1. Pre-turn cross-runtime failover (warm Claude runner disposed before turn, switched to Codex with switch notice),
//    subset-locked non-leakage, and live runner subprocess rate-limit spend -> refill resume E2E.
// 2. Live two-station concurrent borrowed-account failover over real loopback iroh: when host alpha holds the sole
//    concurrency slot of a shared subscription, borrower beta fails over an unpinned chat to its local fallback
//    without stalling, and once alpha's turn completes, beta borrows the login over iroh cleanly.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  cloudJson, fresh, given, launch, plane, readJson, rows, setupRetireHarness, skip, stationDir, TOOLS, type Launched,
} from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Answer = { status: number; text: string; json: any };

function http(port: number, path: string, o: { method?: string; body?: unknown } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (o.body !== undefined) headers["content-type"] = "application/json";
    const req = request({ host: "127.0.0.1", port, path, method: o.method ?? (o.body === undefined ? "GET" : "POST"), headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (d) => chunks.push(d as Buffer));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json: any = null;
        try { json = text === "" ? null : JSON.parse(text); } catch {}
        resolve({ status: res.statusCode!, text, json });
      });
    });
    req.on("error", reject);
    req.end(o.body === undefined ? undefined : JSON.stringify(o.body));
  });
}

function toolsPath(scripts: Record<string, string>): string {
  const dir = fresh("path");
  const search = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  for (const t of TOOLS) {
    const found = search.map((d) => join(d, t)).find((p) => existsSync(p));
    if (found !== undefined && !found.includes("node")) symlinkSync(found, join(dir, t));
  }
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), script);
    chmodSync(join(dir, name), 0o755);
  }
  assert.equal(existsSync(join(dir, "node")), false, "no Node on PATH");
  return dir;
}

const linesOf = (p: string): string[] => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter((l) => l !== "") : []);

function readDb<T>(data: string, f: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return f(db);
  } finally {
    db.close();
  }
}

function seedQuota(data: string, profileId: string, usedPercent: number, resetsAt: number, nowMs: number): void {
  const db = new DatabaseSync(join(data, "stillfail.db"), { timeout: 5000 });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const checkJson = JSON.stringify({ state: "ok", detail: "ok", checkedAt: nowMs });
    const quotaJson = JSON.stringify({
      state: "ok",
      checkedAt: nowMs,
      windows: [{ label: "5 小时", usedPercent, resetsAt, minutes: 300 }],
    });
    db.prepare("INSERT OR REPLACE INTO profile_status(profile, check_json, quota_json, checked_at, quota_at) VALUES(?, ?, ?, ?, ?)")
      .run(profileId, checkJson, quotaJson, nowMs, nowMs);
  } finally {
    db.close();
  }
}

async function saidTexts(port: number, thread: number, all = false): Promise<string[]> {
  const r = await http(port, `/admin-api/threads/${thread}/entries`);
  assert.equal(r.status, 200, r.text);
  return (r.json.entries as any[]).filter((e) => all || e.kind === "message").map((e) => String(e.text ?? ""));
}

const idle = (data: string, key: string, detail: () => string) =>
  given(`${key} turn idle`, () =>
    readDb(data, (db) => (db.prepare("SELECT COUNT(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL").get(key) as { n: number }).n === 0), detail);

const POST_SH = `post() {
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $tok" \\
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","title":"Account chat","text":"'"$1"'","kind":"all_done","done":"replied '"$1"'"}}}' >> "$FAKE_OUT/posts.log"
  printf '\\n' >> "$FAKE_OUT/posts.log"
}
next() { n=$(( $(/bin/cat "$FAKE_OUT/$1" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" > "$FAKE_OUT/$1"; }
`;

// Fake Claude Code: logs profile home basename (`prof`) + prompt count, supports per-profile `rl-<prof>` rate-limit
// trigger files and `hold-<station>` gate file for concurrency slot testing.
const fakeClaude = `#!/bin/sh
${POST_SH}
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
prof=$(/usr/bin/basename "\${CLAUDE_CONFIG_DIR:-none}")
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
tok="$STILLFAIL_MCP_TOKEN"
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  next "c-$prof"
  printf '%s %s %s %s\\n' "$FAKE_STATION" "$prof" "$sid" "$n" >> "$FAKE_OUT/claude.log"
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$sid"; printf '%s' "$to" > "$FAKE_OUT/to-last"; else to=$(/bin/cat "$FAKE_OUT/to-$sid" 2>/dev/null || /bin/cat "$FAKE_OUT/to-last" 2>/dev/null); fi
  if [ -f "$FAKE_OUT/rl-$prof" ]; then
    /bin/rm -f "$FAKE_OUT/rl-$prof"
    say '{"type":"result","subtype":"error","is_error":true,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"rate_limit_error: 5 hour allowance exhausted"}'
    continue
  fi
  if [ -f "$FAKE_OUT/hold-$FAKE_STATION-$prof" ]; then
    printf '%s\\n' "$sid" > "$FAKE_OUT/holding-$FAKE_STATION-$prof"
    while [ -f "$FAKE_OUT/hold-$FAKE_STATION-$prof" ]; do /bin/sleep 0.05; done
  fi
  post "claude-$FAKE_STATION-$prof-$n"
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"posted"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"posted"}'
done
`;

// Fake Codex app-server: answers turns with `codex-<k>` and logs each turn.
const fakeCodex = `#!/bin/sh
${POST_SH}
case "$1" in
  --version) echo "codex-cli 0.200.0"; exit 0 ;;
  app-server) ;;
  *) exit 0 ;;
esac
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  id=$(printf '%s' "$line" | /usr/bin/sed -n 's/^{"id":\\([^,]*\\),"method".*/\\1/p')
  m=$(printf '%s' "$line" | /usr/bin/sed -n 's/^{\\("id":[^,]*,\\)\\{0,1\\}"method":"\\([^"]*\\)".*/\\2/p')
  tid=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*"threadId":"\\([^"]*\\)".*/\\1/p')
  case "$m" in
    initialize) say '{"id":'"$id"',"result":{"userAgent":"fake-codex/0.200.0 (fake)"}}' ;;
    thread/start|thread/resume)
      if [ "$m" = thread/start ]; then next threads; tid="th-$n"; fi
      printf '%s' "$line" | /usr/bin/sed -n 's/.*"mcp_servers.stillfail.url":"\\([^"]*\\)".*/\\1/p' > "$FAKE_OUT/url-$tid"
      printf '%s' "$line" | /usr/bin/sed -n 's/.*"Authorization":"Bearer \\([^"]*\\)".*/\\1/p' > "$FAKE_OUT/tok-$tid"
      say '{"id":'"$id"',"result":{"thread":{"id":"'"$tid"'"}}}' ;;
    turn/start)
      next codex_turns; k=$n
      printf '%s %s\\n' "$tid" "$k" >> "$FAKE_OUT/codex.log"
      say '{"id":'"$id"',"result":{"turn":{"id":"tu-'"$k"'","status":"inProgress","items":[]}}}'
      say '{"method":"turn/started","params":{"threadId":"'"$tid"'","turn":{"id":"tu-'"$k"'","status":"inProgress","items":[]}}}'
      to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
      if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$tid"; else to=$(/bin/cat "$FAKE_OUT/to-$tid" 2>/dev/null); fi
      url=$(/bin/cat "$FAKE_OUT/url-$tid"); tok=$(/bin/cat "$FAKE_OUT/tok-$tid")
      say '{"method":"item/started","params":{"threadId":"'"$tid"'","turnId":"tu-'"$k"'","item":{"type":"agentMessage","id":"it-'"$k"'","text":""}}}'
      post "codex-reply-$k"
      say '{"method":"item/completed","params":{"threadId":"'"$tid"'","turnId":"tu-'"$k"'","item":{"type":"agentMessage","id":"it-'"$k"'","text":"posted"}}}'
      say '{"method":"turn/completed","params":{"threadId":"'"$tid"'","turn":{"id":"tu-'"$k"'","status":"completed","items":[]}}}' ;;
    thread/unsubscribe) say '{"id":'"$id"',"result":{"status":"unsubscribed"}}' ;;
    mcpServerStatus/list)
      if [ -n "$tid" ]; then say '{"id":'"$id"',"result":{"data":[{"name":"stillfail","runtimeStatus":"connected","tools":{}}],"nextCursor":null}}'
      else say '{"id":'"$id"',"result":{"data":[],"nextCursor":null}}'; fi ;;
    model/list) say '{"id":'"$id"',"result":{"data":[{"id":"gemini-4-argon","supportedReasoningEfforts":[{"reasoningEffort":"medium"}]}],"nextCursor":null}}' ;;
    account/read) say '{"id":'"$id"',"result":{"account":{"type":"chatgpt","email":"lin@example.com","planType":"plus"},"requiresOpenaiAuth":true}}' ;;
    *) if [ -n "$id" ]; then say '{"id":'"$id"',"result":{}}'; fi ;;
  esac
done
`;

test("live runner pre-turn cross-runtime failover (with switch notice) and subset rate-limit refill resume E2E", { skip, timeout: 120_000 }, async () => {
  const st = stationDir({
    language: "en",
    maxNudges: 0,
    profiles: [
      { id: "cc", name: "first", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-1" }, models: ["gemini-4-argon", "opus"] },
      { id: "cc2", name: "second", runtime: "claude", home: "homes/cc2", access: { kind: "anthropic-api", key: "sk-ant-2" }, models: ["gemini-4-argon", "opus"] },
      { id: "cc3", name: "third", runtime: "claude", home: "homes/cc3", access: { kind: "anthropic-api", key: "sk-ant-3" }, models: ["gemini-4-argon", "opus"] },
      { id: "cx", name: "codex-acct", runtime: "codex", home: "homes/cx", access: { kind: "env" }, models: ["gemini-4-argon", "gpt-6.2-sol"] },
    ],
  });
  for (const h of ["cc", "cc2", "cc3", "cx"]) mkdirSync(join(st.data, "homes", h), { recursive: true });
  cloudJson(st.data, { origin: "http://127.0.0.1:9", id: st.id, name: "here", peers: [] });
  const out = fresh("out");
  const s = await launch(st.data, st.app, {
    PATH: toolsPath({ claude: fakeClaude, codex: fakeCodex }),
    FAKE_OUT: out,
    FAKE_STATION: "here",
  });
  const detail = () => `claude=${JSON.stringify(linesOf(join(out, "claude.log")))}; codex=${JSON.stringify(linesOf(join(out, "codex.log")))}; ${s.err()}`;

  try {
    // ── Part A: Pre-turn cross-runtime failover on warm AND cold Claude sessions + exact +1/+2 switch notices ──
    const warm = await http(s.door, "/admin-api/sessions", { body: { runtime: "claude", model: "gemini-4-argon", title: "cross-rt-warm" } });
    const cold = await http(s.door, "/admin-api/sessions", { body: { runtime: "claude", model: "gemini-4-argon", title: "cross-rt-cold" } });
    assert.equal(warm.status, 200, warm.text);
    assert.equal(cold.status, 200, cold.text);
    const warmKey = warm.json.key as string;
    const warmThread = warm.json.thread.id as number;
    const coldKey = cold.json.key as string;
    const coldThread = cold.json.thread.id as number;
    // Warm session completes a turn on Claude (keeping its runner warm); cold session has never opened a Claude runner.
    assert.equal((await http(s.door, `/admin-api/threads/${warmThread}/messages`, { body: { text: "first turn" } })).status < 300, true);
    await given("warm claude answered", async () => (await saidTexts(s.door, warmThread)).some((t) => t.startsWith("claude-here-")), detail);
    await idle(st.data, warmKey, detail);
    const claudeCallsBefore = linesOf(join(out, "claude.log")).length;
    const switchNotices = () =>
      rows<{ text: string; change: string | null }>(st.data, "SELECT text, change FROM entries WHERE author_kind = 'station' AND (text LIKE 'Switched:%' OR text LIKE '已切换：%')");
    const movesBefore = switchNotices().length;

    // Exhaust all Claude accounts' 5-hour windows while Codex cx stays healthy.
    const now = Date.now();
    const hour = 60 * 60_000;
    seedQuota(st.data, "cc", 100, now + hour, now);
    seedQuota(st.data, "cc2", 100, now + hour, now);
    seedQuota(st.data, "cc3", 100, now + hour, now);
    seedQuota(st.data, "cx", 10, now + hour / 2, now);

    // 1) Warm session fails over BEFORE starting a turn on Claude -> Codex answers, moves() == +1 with change JSON.
    assert.equal((await http(s.door, `/admin-api/threads/${warmThread}/messages`, { body: { text: "second turn" } })).status < 300, true);
    await given("codex answered warm pre-turn failover", async () => (await saidTexts(s.door, warmThread)).includes("codex-reply-1"), detail);
    await idle(st.data, warmKey, detail);
    assert.equal(linesOf(join(out, "claude.log")).length, claudeCallsBefore, `no turn started on exhausted Claude for warm: ${detail()}`);
    assert.equal(switchNotices().length, movesBefore + 1, `warm failover posts exactly +1 switch notice`);
    const warmAfter = rows<{ runtime: string; profile: string; model: string }>(st.data, "SELECT runtime, profile, model FROM sessions WHERE key = ?", warmKey)[0]!;
    assert.deepEqual([warmAfter.runtime, warmAfter.profile, warmAfter.model], ["codex", "cx", "gemini-4-argon"]);
    const warmChange = JSON.parse(switchNotices()[movesBefore]!.change ?? "{}");
    assert.deepEqual([warmChange.was?.runtime, warmChange.now?.runtime], ["claude", "codex"]);

    // 2) Cold session opens directly on Codex with zero Claude turns -> moves() == +2.
    assert.equal((await http(s.door, `/admin-api/threads/${coldThread}/messages`, { body: { text: "cold turn" } })).status < 300, true);
    await given("codex answered cold pre-turn failover", async () => (await saidTexts(s.door, coldThread)).includes("codex-reply-2"), detail);
    await idle(st.data, coldKey, detail);
    assert.equal(linesOf(join(out, "claude.log")).length, claudeCallsBefore, `no Claude process opened for cold session: ${detail()}`);
    assert.equal(switchNotices().length, movesBefore + 2, `cold failover posts +2 switch notices total`);
    const coldAfter = rows<{ runtime: string; profile: string; model: string }>(st.data, "SELECT runtime, profile, model FROM sessions WHERE key = ?", coldKey)[0]!;
    assert.deepEqual([coldAfter.runtime, coldAfter.profile, coldAfter.model], ["codex", "cx", "gemini-4-argon"]);

    // ── Part B: Live runner subprocess rate-limit normalization & subset non-leakage (60s backoff verified in unit test) ──
    const t2 = Date.now();
    seedQuota(st.data, "cc", 10, t2 + hour, t2);
    seedQuota(st.data, "cc2", 10, t2 + hour, t2);
    seedQuota(st.data, "cc3", 5, t2 + hour, t2);

    const sub = await http(s.door, "/admin-api/sessions", { body: { runtime: "claude", model: "opus", profiles: ["cc", "cc2"], title: "subset-refill" } });
    assert.equal(sub.status, 200, sub.text);
    const subKey = sub.json.key as string;
    const subThread = sub.json.thread.id as number;
    const subRow0 = rows<{ profile: string; profile_pinned: number; profiles: string }>(st.data, "SELECT profile, profile_pinned, profiles FROM sessions WHERE key = ?", subKey)[0]!;
    assert.equal(subRow0.profile_pinned, 0);
    assert.deepEqual(JSON.parse(subRow0.profiles), ["cc", "cc2"]);
    const firstProf = subRow0.profile;
    const otherProf = firstProf === "cc" ? "cc2" : "cc";

    // firstProf returns rate_limit_error (resetting in 1h); otherProf is at 100% (resetting in 30m); cc3 stays healthy (5%).
    writeFileSync(join(out, `rl-${firstProf}`), "");
    const tRl = Date.now();
    seedQuota(st.data, firstProf, 100, tRl + hour, tRl);
    seedQuota(st.data, otherProf, 100, tRl + hour / 2, tRl);

    assert.equal((await http(s.door, `/admin-api/threads/${subThread}/messages`, { body: { text: "hit limit in subset" } })).status < 300, true);
    const failedTurn = await given("rate_limit turn persisted with normalized prefix", () => {
      const ts = rows<{ outcome: string; detail: string }>(st.data, "SELECT outcome, detail FROM turns WHERE session_key = ? AND ended_at IS NOT NULL ORDER BY rowid DESC LIMIT 1", subKey);
      return ts[0]?.outcome === "failed" && String(ts[0]?.detail ?? "").startsWith("rate_limit:") ? ts[0] : null;
    }, detail, 20_000);
    assert.match(failedTurn.detail, /^rate_limit: /, failedTurn.detail);
    const claudeCalls = linesOf(join(out, "claude.log"));
    assert.ok(!claudeCalls.some((l) => l.includes(" cc3 ")), `must never leak to cc3: ${detail()}`);
    const subRowFinal = rows<{ runtime: string; profile: string; profiles: string }>(st.data, "SELECT runtime, profile, profiles FROM sessions WHERE key = ?", subKey)[0]!;
    assert.equal(subRowFinal.runtime, "claude");
    assert.ok(["cc", "cc2"].includes(subRowFinal.profile), `stayed in subset: ${subRowFinal.profile}`);
    assert.deepEqual(JSON.parse(subRowFinal.profiles), ["cc", "cc2"]);
  } finally {
    await s.stop();
  }
});

test("live multi-station concurrent borrowed-account failover over real loopback iroh", { skip, timeout: 120_000 }, async () => {
  const claudeCreds = JSON.stringify({
    claudeAiOauth: { accessToken: "at-alpha-shared", refreshToken: "rt-alpha-shared", expiresAt: Date.now() + 3_600_000, scopes: ["user:inference"], subscriptionType: "max" },
  });
  const a = stationDir({ language: "en", maxNudges: 0, profiles: [] });
  const b = stationDir({ language: "en", maxNudges: 0, profiles: [] });
  // Configure alpha hosting shared subscription `max` (cap=1) and beta borrowing `max` + holding local fallback `local-b`.
  writeFileSync(join(a.data, "config.json"), JSON.stringify({
    language: "en",
    maxNudges: 0,
    profiles: [{
      id: "max", name: "Shared Max", runtime: "claude", home: "homes/max",
      access: { kind: "subscription" }, models: ["opus"], maxConcurrentSessions: 1,
      share: { id: "sh-max000000001", host: a.id, workspaces: ["w1"] },
    }],
  }));
  writeFileSync(join(b.data, "config.json"), JSON.stringify({
    language: "en",
    maxNudges: 0,
    profiles: [
      {
        id: "max", name: "Shared Max", runtime: "claude", home: "homes/max",
        access: { kind: "subscription" }, models: ["opus"], maxConcurrentSessions: 1,
        share: { id: "sh-max000000001", borrowed: true, host: a.id, workspaces: ["w1"] },
      },
      {
        id: "local-b", name: "Local B", runtime: "claude", home: "homes/local-b",
        access: { kind: "subscription" }, models: ["opus"],
      },
    ],
  }));
  mkdirSync(join(a.data, "homes", "max"), { recursive: true });
  writeFileSync(join(a.data, "homes", "max", ".credentials.json"), claudeCreds);
  mkdirSync(join(b.data, "homes", "max"), { recursive: true });
  mkdirSync(join(b.data, "homes", "local-b"), { recursive: true });
  writeFileSync(join(b.data, "homes", "local-b", ".credentials.json"), claudeCreds);

  let peers: { id: string; name: string; ips: string[] }[] = [];
  const p = await plane((station) => ({ workspace: "w1", workspace_name: "Team", name: station === a.id ? "alpha" : "beta", peers }));
  cloudJson(a.data, { origin: p.origin, id: a.id, name: "alpha", peers });
  cloudJson(b.data, { origin: p.origin, id: b.id, name: "beta", peers });

  const out = fresh("out");
  const path = toolsPath({ claude: fakeClaude });
  const alpha: Launched = await launch(a.data, a.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const beta: Launched = await launch(b.data, b.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: "beta", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const both = () => `claude=${JSON.stringify(linesOf(join(out, "claude.log")))}\nalpha=${alpha.err()}\nbeta=${beta.err()}`;

  try {
    const [portA, portB] = [
      await given("alpha mesh listening", () => alpha.meshPort(), both),
      await given("beta mesh listening", () => beta.meshPort(), both),
    ];
    peers = [
      { id: a.id, name: "alpha", ips: [`127.0.0.1:${portA}`] },
      { id: b.id, name: "beta", ips: [`127.0.0.1:${portB}`] },
    ];
    for (const st of [a, b]) await given("online at plane", () => readJson(join(st.data, "run", "presence.json"))?.online === true, both);
    p.push();
    for (const d of [a.data, b.data]) {
      await given("peers synced", () => {
        const ps = readJson(join(d, "mesh", "cloud.json"))?.peers;
        return Array.isArray(ps) && ps.length === 2 && ps.every((x: any) => Array.isArray(x.ips) && x.ips.length === 1);
      }, both);
    }

    // 1. Seed `local-b` temporarily spent so unpinned `bChat` (subset ["max", "local-b"]) deterministically lands on
    //    borrowed `max`, assert `profile === "max"` & `profile_pinned === 0`, then restore `local-b` healthy (10%).
    const tSeed = Date.now();
    seedQuota(b.data, "max", 10, tSeed + 3_600_000, tSeed);
    seedQuota(b.data, "local-b", 100, tSeed + 3_600_000, tSeed);
    const bChat = await http(beta.door, "/admin-api/sessions", { body: { runtime: "claude", model: "opus", profiles: ["max", "local-b"], title: "beta-failover" } });
    assert.equal(bChat.status, 200, bChat.text);
    const bKey = bChat.json.key as string;
    const bThread = bChat.json.thread.id as number;
    const bRowBefore = rows<{ profile: string; profile_pinned: number }>(b.data, "SELECT profile, profile_pinned FROM sessions WHERE key = ?", bKey)[0]!;
    assert.deepEqual([bRowBefore.profile, bRowBefore.profile_pinned], ["max", 0], "beta chat must initially land on borrowed max");
    seedQuota(b.data, "local-b", 10, tSeed + 3_600_000, tSeed + 1);

    // 2. Now occupy `max`'s single concurrency slot on alpha with an active turn held by `hold-alpha-max`.
    writeFileSync(join(out, "hold-alpha-max"), "");
    const aChat = await http(alpha.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "max", model: "opus", title: "alpha-holder" } });
    assert.equal(aChat.status, 200, aChat.text);
    assert.equal((await http(alpha.door, `/admin-api/threads/${aChat.json.thread.id}/messages`, { body: { text: "hold slot" } })).status < 300, true);
    await given("alpha holding max slot", () => existsSync(join(out, "holding-alpha-max")), both);

    // 3. Send message to `bChat` (currently on borrowed `max`) while alpha holds max (1/1):
    //    Beta's cross-station slot claim / cap failover must switch `bChat` from `max` -> `local-b` and answer immediately!
    assert.equal((await http(beta.door, `/admin-api/threads/${bThread}/messages`, { body: { text: "run while max busy" } })).status < 300, true);
    await given("beta failed over from max to local-b while alpha holds max", async () => (await saidTexts(beta.door, bThread)).some((t) => t.startsWith("claude-beta-local-b-")), both, 25_000);
    await idle(b.data, bKey, both);
    const bRowAfter = rows<{ profile: string }>(b.data, "SELECT profile FROM sessions WHERE key = ?", bKey)[0]!;
    assert.equal(bRowAfter.profile, "local-b", "SQLite profile switched from borrowed max to local-b");
    assert.equal(existsSync(join(out, "hold-alpha-max")), true, "alpha still held max throughout beta's failover turn");

    // 3. Release alpha's turn; once max slot is free, a pinned chat on beta using borrowed `max` borrows the login over iroh and completes!
    rmSync(join(out, "hold-alpha-max"), { force: true });
    await given("alpha turn completed", async () => (await saidTexts(alpha.door, aChat.json.thread.id)).some((t) => t.startsWith("claude-alpha-max-")), both);
    await idle(a.data, aChat.json.key, both);

    let lastOpen = "";
    const bothOpen = () => `lastOpen=${lastOpen}\n${both()}`;
    const bPinned = await given("beta opens pinned chat on max after slot release propagates", async () => {
      const r = await http(beta.door, "/admin-api/sessions", { body: { runtime: "claude", profile: "max", model: "opus", title: "beta-borrowed" } });
      lastOpen = `${r.status} ${r.text}`;
      return r.status === 200 ? r : null;
    }, bothOpen, 15_000);
    assert.equal((await http(beta.door, `/admin-api/threads/${bPinned.json.thread.id}/messages`, { body: { text: "borrow max now" } })).status < 300, true);
    await given("beta borrowed max over iroh after slot freed", async () => (await saidTexts(beta.door, bPinned.json.thread.id)).some((t) => t.startsWith("claude-beta-max-")), both, 25_000);
    await idle(b.data, bPinned.json.key, both);
  } finally {
    rmSync(join(out, "hold-alpha-max"), { force: true });
    await alpha.stop();
    await beta.stop();
  }
});
