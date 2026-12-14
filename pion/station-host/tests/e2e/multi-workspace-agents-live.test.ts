// Live multi-workspace agent routing E2E on two Pion stations (`alpha` in W1+W2, `beta` in W2 only) over real
// loopback iroh:
// 1. Agent session routing & remote tool-call forwarding (`station_list`, `station_task`, `session_send`, `chat_read`,
//    `chat_create`) strictly scoped to each session's workspace, plus cross-station shared-workspace turn execution
//    (alpha W2 session sends letter to beta W2 session -> beta runner subprocess executes turn & replies -> alpha reads).
// 2. Per-workspace memory & skills isolation in real runner subprocesses (`MEMORY.md` and `.claude/skills`), plus
//    `withheld` (`station.profile.notHere`) and borrowed-elsewhere (`station.session.noProfileLent`) refusals on `POST /sessions`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { loadAddon, type Connection } from "../../../../station/src/mesh/endpoint.ts";
import { LineReader, makeGrantKeysAndSigner, openAdminConn, writeLine } from "./member-door.ts";
import {
  fresh, given, launch, plane, readJson, rows, setupRetireHarness, skip, stationDir, TOOLS, type Launched,
} from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Answer = { status: number; text: string; json: any };

function http(port: number, path: string, o: { method?: string; body?: unknown; token?: string } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (o.body !== undefined) headers["content-type"] = "application/json";
    if (o.token !== undefined) headers.authorization = `Bearer ${o.token}`;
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

// (asked in English as a core says its language, `stillfail-lang`; with none, Chinese: Node's langOfCore)
async function askMember(conn: Connection, method: string, path: string, body?: unknown) {
  const stream = await conn.openBi();
  const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
  await writeLine(stream, { method, path: "/admin/api" + path, headers: { "stillfail-lang": "en", ...(bytes ? { "content-type": "application/json" } : {}) } });
  if (bytes) await stream.write(bytes);
  await stream.finish();
  const reader = new LineReader(stream);
  const head = await reader.line();
  const text = (await reader.rest()).toString("utf8");
  return { status: head.status as number, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
}

async function tool(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error: boolean }> {
  const r = await http(port, "/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } } });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.error, undefined, r.text);
  return { text: r.json.result.content.map((c: any) => c.text ?? "").join("\n"), error: r.json.result.isError === true };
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

function readDb<T>(data: string, f: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return f(db);
  } finally {
    db.close();
  }
}

// Fake Claude Code that records its `--append-system-prompt-file` contents, `.claude/skills` entries, and replies via `chat_post`.
const fakeClaude = `#!/bin/sh
sid=""; cfg=""; sysf=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
    --append-system-prompt-file) sysf="$2"; shift ;;
  esac
  shift
done
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
tok="$STILLFAIL_MCP_TOKEN"
say() { printf '%s\\n' "$1"; }
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  n=$(( $(/bin/cat "$FAKE_OUT/n-$sid" 2>/dev/null || echo 0) + 1 )); printf '%s' "$n" > "$FAKE_OUT/n-$sid"
  if [ -n "$sysf" ] && [ -f "$sysf" ]; then /bin/cp "$sysf" "$FAKE_OUT/sys-$FAKE_STATION-$sid-$n.txt"; fi
  if [ -d ".claude/skills" ]; then /bin/ls ".claude/skills" | /usr/bin/sort > "$FAKE_OUT/skills-claude-$FAKE_STATION-$sid-$n.txt"; fi
  if [ -d ".agents/skills" ]; then /bin/ls ".agents/skills" | /usr/bin/sort > "$FAKE_OUT/skills-agents-$FAKE_STATION-$sid-$n.txt"; fi
  printf '%s\\n' "$line" > "$FAKE_OUT/prompt-$FAKE_STATION-$sid-$n.json"
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/to-$sid"; else to=$(/bin/cat "$FAKE_OUT/to-$sid" 2>/dev/null); fi
  /usr/bin/curl -s -X POST "$url" -H 'content-type: application/json' -H "authorization: Bearer $tok" \\
    -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","title":"WS chat","text":"reply-from-'"$FAKE_STATION"'-'"$n"'","kind":"all_done","done":"done '"$n"'"}}}' > "$FAKE_OUT/post-$sid-$n.json"
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"posted"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"posted"}'
done
`;

test("live multi-station agent session routing, remote tool-call forwarding, and cross-station shared-workspace turn E2E", { skip, timeout: 120_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const baseProfiles = [
    { id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-mwa" }, models: ["opus"] },
    { id: "cc-w1", name: "W1-Only", runtime: "claude", home: "homes/cc-w1", access: { kind: "anthropic-api", key: "sk-ant-w1" }, models: ["opus"], withheld: ["w2"] },
  ];
  const a = stationDir({ language: "en", maxNudges: 0, profiles: baseProfiles });
  const b = stationDir({ language: "en", maxNudges: 0, profiles: [baseProfiles[0]] });
  for (const h of ["cc", "cc-w1"]) mkdirSync(join(a.data, "homes", h), { recursive: true });
  mkdirSync(join(b.data, "homes", "cc"), { recursive: true });

  // Seed per-workspace memory & skills on alpha: W1 (home) vs W2 (joined).
  mkdirSync(join(a.data, "agent", "skills", "one-project"), { recursive: true });
  writeFileSync(join(a.data, "agent", "MEMORY.md"), "# one's lessons\n");
  writeFileSync(join(a.data, "agent", "skills", "one-project", "SKILL.md"), "---\nname: one-project\ndescription: 项目记忆：one\n---\n");
  mkdirSync(join(a.data, "agent", "workspaces", "w2", "skills", "two-project"), { recursive: true });
  writeFileSync(join(a.data, "agent", "workspaces", "w2", "MEMORY.md"), "# two's lessons\n");
  writeFileSync(join(a.data, "agent", "workspaces", "w2", "skills", "two-project", "SKILL.md"), "---\nname: two-project\ndescription: 项目记忆：two\n---\n");

  const pa = { id: a.id, name: "alpha", ips: [] as string[] };
  const pb = { id: b.id, name: "beta", ips: [] as string[] };
  // Alpha is in W1 (home, alone) and W2 (joined, with beta). Beta is in W2 (home, with alpha) ONLY.
  const stateOf = (st: string) =>
    st === a.id
      ? { workspace: "w1", workspace_name: "One", name: "alpha", peers: [pa], grant_keys: grantKeys, workspaces: [{ workspace: "w2", workspace_name: "Two", name: "alpha", peers: [pa, pb], revocations: [] }] }
      : { workspace: "w2", workspace_name: "Two", name: "beta", peers: [pa, pb], grant_keys: grantKeys, workspaces: [] };
  const p = await plane(stateOf);
  for (const s of [a, b]) {
    mkdirSync(join(s.data, "mesh"), { recursive: true });
    const { workspaces, ...home } = stateOf(s.id);
    writeFileSync(join(s.data, "mesh", "cloud.json"), JSON.stringify({ origin: p.origin, station: s.id, relay_url: "", relay_urls: [], revocations: [], ...home, joined: workspaces }));
  }

  const out = fresh("out");
  const path = toolsPath({ claude: fakeClaude });
  const alpha: Launched = await launch(a.data, a.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: "alpha", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const beta: Launched = await launch(b.data, b.app, { PATH: path, FAKE_OUT: out, FAKE_STATION: "beta", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bindEp = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  const [epW1, epW2, epBeta] = [await bindEp(), await bindEp(), await bindEp()];
  const detail = () => `alpha=${alpha.err()}\nbeta=${beta.err()}`;

  try {
    const [portA, portB] = [
      await given("alpha mesh listening", () => alpha.meshPort(), detail),
      await given("beta mesh listening", () => beta.meshPort(), detail),
    ];
    pa.ips = [`127.0.0.1:${portA}`];
    pb.ips = [`127.0.0.1:${portB}`];
    for (const s of [a, b]) await given("online at plane", () => readJson(join(s.data, "run", "presence.json"))?.online === true, detail);
    p.push();
    await given("alpha knows beta in W2", () => {
      const joined = readJson(join(a.data, "mesh", "cloud.json"))?.joined ?? [];
      return joined[0]?.peers?.some((x: any) => x.id === b.id && x.ips?.length === 1);
    }, detail);
    await given("beta knows alpha in W2", () => {
      const ps = readJson(join(b.data, "mesh", "cloud.json"))?.peers ?? [];
      return ps.some((x: any) => x.id === a.id && x.ips?.length === 1);
    }, detail);

    const connW1 = (await openAdminConn(epW1, a.id, `127.0.0.1:${portA}`, signMemberJwt("w1", epW1.id(), "member"))).conn;
    const connW2 = (await openAdminConn(epW2, a.id, `127.0.0.1:${portA}`, signMemberJwt("w2", epW2.id(), "member"))).conn;
    const connBeta = (await openAdminConn(epBeta, b.id, `127.0.0.1:${portB}`, signMemberJwt("w2", epBeta.id(), "member"))).conn;

    // Withheld profile refusal on POST /sessions in W2.
    const refusedWithheld = await askMember(connW2, "POST", "/sessions", { runtime: "claude", profile: "cc-w1", title: "blocked" });
    assert.equal(refusedWithheld.status, 400, refusedWithheld.text);
    assert.match(refusedWithheld.text, /isn't available to this workspace/, refusedWithheld.text);
    assert.equal(refusedWithheld.json?.errorCode?.key, "station.profile.notHere", refusedWithheld.text);

    // Create one session in W1 and one in W2 on alpha, and one in W2 on beta.
    const one = await askMember(connW1, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "plan of one" });
    const two = await askMember(connW2, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "plan of two" });
    const onBeta = await askMember(connBeta, "POST", "/sessions", { runtime: "claude", profile: "cc", title: "plan on beta" });
    assert.equal(one.status, 200, one.text);
    assert.equal(two.status, 200, two.text);
    assert.equal(onBeta.status, 200, onBeta.text);
    const oneKey = one.json.key as string;
    const twoKey = two.json.key as string;
    const betaKey = onBeta.json.key as string;
    const tokOne = readDb(a.data, (db) => (db.prepare("SELECT token FROM sessions WHERE key = ?").get(oneKey) as { token: string }).token);
    const tokTwo = readDb(a.data, (db) => (db.prepare("SELECT token FROM sessions WHERE key = ?").get(twoKey) as { token: string }).token);

    // 1. station_list: W1 sees only alpha; W2 sees both alpha and beta.
    const listW1 = await tool(alpha.door, tokOne, "station_list", {});
    assert.equal(listW1.error, false, listW1.text);
    assert.deepEqual(JSON.parse(listW1.text).stations.map((s: any) => s.id), [a.id]);
    const listW2 = await tool(alpha.door, tokTwo, "station_list", {});
    assert.equal(listW2.error, false, listW2.text);
    assert.deepEqual(JSON.parse(listW2.text).stations.map((s: any) => s.id).sort(), [a.id, b.id].sort());

    // 2. station_task: W1 refused reaching beta; W2 succeeds over real iroh.
    const taskRefused = await tool(alpha.door, tokOne, "station_task", { station: b.id, action: "list" });
    assert.equal(taskRefused.error, true, taskRefused.text);
    const taskOk = await tool(alpha.door, tokTwo, "station_task", { station: b.id, action: "list" });
    assert.equal(taskOk.error, false, taskOk.text);
    assert.deepEqual(JSON.parse(taskOk.text).tasks, []);

    // 3. session_send & cross-station shared-workspace turn: W1 refused; W2 sends letter to beta's session,
    //    beta's fake Claude executes a real turn and replies, and W2 reads back beta's reply via chat_read!
    const betaLink = `${p.origin}/o/w2/${b.id}/${encodeURIComponent(betaKey)}`;
    const sendRefused = await tool(alpha.door, tokOne, "session_send", { to: betaLink, text: "from w1" });
    assert.equal(sendRefused.error, true, sendRefused.text);
    const sendOk = await tool(alpha.door, tokTwo, "session_send", { to: betaLink, text: "cross-station hello from w2" });
    assert.equal(sendOk.error, false, sendOk.text);
    assert.match(sendOk.text, /^Sent to/, sendOk.text);

    // Wait for beta's real runner subprocess to process the cross-station letter and post its reply.
    await given("beta answered cross-station letter", async () => {
      const r = await tool(alpha.door, tokTwo, "chat_read", { chat: betaLink });
      return !r.error && r.text.includes("reply-from-beta-1") ? r.text : null;
    }, detail, 25_000);

    // 4. chat_create across stations: W1 refused on beta (including with same key); W2 creates a session in W2 on beta.
    const createOk = await tool(alpha.door, tokTwo, "chat_create", { station: b.id, key: "k-from-alpha", runtime: "claude", title: "opened from alpha", for: "person", text: "hello from alpha" });
    assert.equal(createOk.error, false, createOk.text);
    assert.ok(createOk.text.includes(`/o/w2/${b.id}/`), createOk.text);
    const createRefused = await tool(alpha.door, tokOne, "chat_create", { station: b.id, key: "k-from-alpha", runtime: "claude", title: "nope", for: "person", text: "blocked" });
    assert.equal(createRefused.error, true, createRefused.text);

    // 4b. Shared local chat: session_history on shared chat is refused with "execution history is not shared".
    const sharePut = await askMember(connW2, "PUT", `/sessions/${encodeURIComponent(twoKey)}/xshare`, { to: [{ workspace: "w1", name: "One", stations: [{ id: a.id, name: "alpha" }] }], write: false });
    assert.equal(sharePut.status, 200, sharePut.text);
    const twoLink = `${p.origin}/o/w2/${a.id}/${encodeURIComponent(twoKey)}`;
    const histRefused = await tool(alpha.door, tokOne, "session_history", { chat: twoLink });
    assert.equal(histRefused.error, true, histRefused.text);
    assert.match(histRefused.text, /execution history is not shared/, histRefused.text);

    // 5. Per-workspace memory & skills isolation in real runner subprocesses on alpha.
    assert.equal((await askMember(connW1, "POST", `/threads/${one.json.thread.id}/messages`, { text: "check w1 mem" })).status < 300, true);
    assert.equal((await askMember(connW2, "POST", `/threads/${two.json.thread.id}/messages`, { text: "check w2 mem" })).status < 300, true);
    await given("alpha w1 & w2 runners answered", async () => {
      const e1 = await askMember(connW1, "GET", `/threads/${one.json.thread.id}/entries`);
      const e2 = await askMember(connW2, "GET", `/threads/${two.json.thread.id}/entries`);
      const ok1 = (e1.json?.entries ?? []).some((e: any) => String(e.text ?? "").startsWith("reply-from-alpha-"));
      const ok2 = (e2.json?.entries ?? []).some((e: any) => String(e.text ?? "").startsWith("reply-from-alpha-"));
      return ok1 && ok2;
    }, async () => {
      const e1 = await askMember(connW1, "GET", `/threads/${one.json.thread.id}/entries`).catch((e) => ({ text: String(e) }));
      const e2 = await askMember(connW2, "GET", `/threads/${two.json.thread.id}/entries`).catch((e) => ({ text: String(e) }));
      return `e1=${e1.text} e2=${e2.text} ${detail()}`;
    }, 15_000);

    const sidOne = readDb(a.data, (db) => (db.prepare("SELECT runtime_session_id AS id FROM sessions WHERE key = ?").get(oneKey) as { id: string }).id);
    const sidTwo = readDb(a.data, (db) => (db.prepare("SELECT runtime_session_id AS id FROM sessions WHERE key = ?").get(twoKey) as { id: string }).id);
    const sysOne = readFileSync(join(out, `sys-alpha-${sidOne}-1.txt`), "utf8");
    const sysTwo = readFileSync(join(out, `sys-alpha-${sidTwo}-1.txt`), "utf8");
    assert.ok(sysOne.includes("# one's lessons") && !sysOne.includes("# two's lessons"), `W1 memory isolated: ${sysOne.slice(0, 300)}`);
    assert.ok(sysTwo.includes("# two's lessons") && !sysTwo.includes("# one's lessons"), `W2 memory isolated: ${sysTwo.slice(0, 300)}`);
    // Per-workspace skills linked into both `.claude/skills` and `.agents/skills` in each session workspace.
    for (const kind of ["claude", "agents"]) {
      const skOne = readFileSync(join(out, `skills-${kind}-alpha-${sidOne}-1.txt`), "utf8").split("\n").filter((n) => n && !n.startsWith("stillfail-"));
      const skTwo = readFileSync(join(out, `skills-${kind}-alpha-${sidTwo}-1.txt`), "utf8").split("\n").filter((n) => n && !n.startsWith("stillfail-"));
      assert.deepEqual(skOne, ["one-project"], `W1 .${kind}/skills`);
      assert.deepEqual(skTwo, ["two-project"], `W2 .${kind}/skills`);
    }
    // Per-workspace skills isolation via live MCP `skill_read`: W1 reads one-project only; W2 reads two-project only.
    const skOneOwn = await tool(alpha.door, tokOne, "skill_read", { name: "one-project" });
    const skOneOther = await tool(alpha.door, tokOne, "skill_read", { name: "two-project" });
    const skTwoOwn = await tool(alpha.door, tokTwo, "skill_read", { name: "two-project" });
    const skTwoOther = await tool(alpha.door, tokTwo, "skill_read", { name: "one-project" });
    assert.equal(skOneOwn.error, false, skOneOwn.text);
    assert.ok(skOneOwn.text.includes("项目记忆：one"), skOneOwn.text);
    assert.equal(skOneOther.error, true, skOneOther.text);
    assert.equal(skTwoOwn.error, false, skTwoOwn.text);
    assert.ok(skTwoOwn.text.includes("项目记忆：two"), skTwoOwn.text);
    assert.equal(skTwoOther.error, true, skTwoOther.text);
  } finally {
    await epW1.close();
    await epW2.close();
    await epBeta.close();
    await alpha.stop();
    await beta.stop();
  }
});

test("POST /sessions in a joined workspace with only a lent profile from another workspace returns noProfileLent", { skip, timeout: 60_000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const st = stationDir({
    language: "en",
    maxNudges: 0,
    profiles: [{
      id: "lent-cc", name: "lent@example.com", runtime: "claude", home: "homes/lent-cc",
      access: { kind: "subscription" }, models: ["opus"],
      share: { id: "sh-lent", borrowed: true, host: "0".repeat(64), workspaces: ["w1"] },
    }],
  });
  mkdirSync(join(st.data, "homes", "lent-cc"), { recursive: true });
  const membership = {
    workspace: "w1", workspace_name: "One", name: "st",
    peers: [{ id: st.id, name: "st", ips: [] }], grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Two", name: "st", peers: [{ id: st.id, name: "st", ips: [] }], revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(st.data, "mesh"), { recursive: true });
  writeFileSync(join(st.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: st.id, origin: p.origin, relay_url: "", relay_urls: [], revocations: [] }));

  const host = await launch(st.data, st.app, { PATH: toolsPath({ claude: fakeClaude }), FAKE_OUT: fresh("out"), FAKE_STATION: "st", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const ep = await addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });
  try {
    const port = await given("mesh listening", () => host.meshPort(), host.err);
    await given("online at plane", () => readJson(join(st.data, "run", "presence.json"))?.online === true, host.err);
    const connW2 = (await openAdminConn(ep, st.id, `127.0.0.1:${port}`, signMemberJwt("w2", ep.id(), "member"))).conn;
    const refused = await askMember(connW2, "POST", "/sessions", { runtime: "claude", title: "lent-only" });
    assert.equal(refused.status, 400, refused.text);
    assert.equal(refused.json?.errorCode?.key, "station.session.noProfileLent", refused.text);
    assert.match(refused.text, /lent@example\.com is lent by another station/, refused.text);
  } finally {
    await ep.close();
    await host.stop();
  }
});
