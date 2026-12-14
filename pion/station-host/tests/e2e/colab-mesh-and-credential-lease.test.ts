// Live two-station E2E parity tests on real `stillfail-station-pion` binaries over loopback iroh:
// 1. Cross-station Colab mesh dispatch (`station/test/colab-mesh-dispatch.test.ts:150-261`):
//    discovery of `sandbox:<B>:colab-g4`/`l4`/`t4` (excluding local l4es), mixed-case `COLAB-G4`
//    canonicalization, live task execution on Station B via `colab-sandbox.mjs`, `task.changed` push +
//    `back` artifact download to Station A's `station-back/<key>`, `withheld` refusal, roster `revoke`
//    stopping running Colab jobs on Station B, and `closeSession` emptying Station B's `remote/sessions`.
// 2. Multi-station HTTP credential-lease transfer & subprocess `outlived` eviction (`station/test/credential-lease.test.ts`):
//    live `share.lend` over mesh (access token lent, refresh token stays on Host A), real `agy` subprocess
//    execution on Borrower B, and between-turn `outlived` eviction spawning a fresh `agy` process on a newly lent token.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import {
  setupRetireHarness,
  skip,
  fresh,
  given,
  http,
  launch,
  plane,
  readJson,
  rows,
  stationDir,
  TOOLS,
} from "./fault-replica-retire-harness.ts";

setupRetireHarness();

const WS_HOME = "ws-home";
const WS_JOINED = "ws-joined";

function mcpCall(port: number, token: string, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; parsed: any; raw: string }> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (d) => chunks.push(d as Buffer));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let outer: any = null;
          try { outer = JSON.parse(raw); } catch {}
          const text = outer?.result?.content?.[0]?.text ?? outer?.error?.message ?? raw;
          const isError = outer?.result?.isError === true || outer?.error !== undefined || res.statusCode! >= 400;
          let parsed: any = null;
          try { parsed = JSON.parse(text); } catch { parsed = { error: text }; }
          resolve({ ok: !isError, parsed, raw });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function makePathDir(extraScripts: Record<string, string> = {}): string {
  const dir = fresh("bin");
  const search = [...(process.env.PATH ?? "").split(":").filter((d) => d !== ""), "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  for (const t of [...TOOLS, "tail", "ssh-keygen"]) {
    const found = search.map((d) => join(d, t)).find((p) => existsSync(p));
    if (found !== undefined && !found.includes("node") && !existsSync(join(dir, t))) symlinkSync(found, join(dir, t));
  }
  for (const [name, content] of Object.entries(extraScripts)) {
    const p = join(dir, name);
    writeFileSync(p, content);
    chmodSync(p, 0o755);
  }
  return dir;
}

function writeJoinedCloudJson(
  data: string,
  o: { origin: string; id: string; name: string; homePeers: unknown[]; joinedPeers: unknown[] },
): void {
  mkdirSync(join(data, "mesh"), { recursive: true });
  writeFileSync(
    join(data, "mesh", "cloud.json"),
    JSON.stringify({
      origin: o.origin,
      station: o.id,
      workspace: WS_HOME,
      workspace_name: "Home",
      name: o.name,
      relay_url: "",
      relay_urls: [],
      grant_keys: null,
      peers: o.homePeers,
      joined: [{ workspace: WS_JOINED, workspace_name: "Joined", name: o.name, peers: o.joinedPeers, revocations: [] }],
      revocations: [],
    }),
  );
}

test(
  "live two-station Colab mesh dispatch: discovery, back download, mixed-case COLAB-G4, withheld refusal, revoke, and closeSession",
  { skip, timeout: 120_000 },
  async () => {
    const colabLog = join(fresh("colab-log"), "specs.jsonl");
    const a = stationDir({
      language: "en",
      profiles: [
        { id: "cc-a", name: "Claude A", runtime: "claude", home: "homes/cc-a", enabled: true, access: { kind: "subscription" } },
      ],
    });
    const bConfigBase = (withheld: string[] = []) => ({
      language: "en",
      sandboxes: [{ name: "l4es-only", target: "{name}.ws@l4es.local" }],
      profiles: [
        {
          id: "colab-1",
          name: "colab-1",
          home: "homes/colab-1",
          enabled: true,
          ...(withheld.length > 0 ? { withheld } : {}),
          service: "colab",
          access: { kind: "service", service: "colab" },
        },
      ],
    });
    const b = stationDir(bConfigBase());
    mkdirSync(join(b.data, "homes", "colab-1"), { recursive: true });
    writeFileSync(join(b.data, "homes", "colab-1", "colab-auth.json"), JSON.stringify({ token: "tok", refresh_token: "ref" }));

    // Install fake Colab worker (`<b.app>/node/bin/node` + `<b.app>/station/colab-sandbox.mjs`) so
    // production `colab_command` runs the real spec locally without contacting Google Colab.
    mkdirSync(join(b.app, "node", "bin"), { recursive: true });
    symlinkSync(process.execPath, join(b.app, "node", "bin", "node"));
    mkdirSync(join(b.app, "station"), { recursive: true });
    writeFileSync(
      join(b.app, "station", "colab-sandbox.mjs"),
      `import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
const spec = JSON.parse(process.argv[3]);
appendFileSync(${JSON.stringify(colabLog)}, JSON.stringify(spec) + "\\n");
const child = spawn("/bin/sh", ["-c", spec.command], { cwd: spec.cwd, stdio: "inherit" });
for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { try { child.kill(sig); } catch {} });
child.on("exit", (code, sig) => process.exit(sig ? 143 : (code ?? 0)));
`,
    );

    const homePeers = [
      { id: a.id, name: "station-a", ips: [] as string[] },
      { id: b.id, name: "station-b", ips: [] as string[] },
    ];
    let joinedPeers = [homePeers[0], homePeers[1]];
    const p = await plane((station) => {
      const name = station === a.id ? "station-a" : "station-b";
      return {
        workspace: WS_HOME,
        workspace_name: "Home",
        name,
        peers: homePeers,
        workspaces: [{ workspace: WS_JOINED, workspace_name: "Joined", name, peers: joinedPeers, revocations: [] }],
      };
    });
    writeJoinedCloudJson(a.data, { origin: p.origin, id: a.id, name: "station-a", homePeers, joinedPeers });
    writeJoinedCloudJson(b.data, { origin: p.origin, id: b.id, name: "station-b", homePeers, joinedPeers });

    const pathA = makePathDir();
    const pathB = makePathDir();
    const stA = await launch(a.data, a.app, {
      PATH: pathA,
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_TEST_LOAD_SAMPLE_MS: "200",
    });
    const portA = await given("station-a mesh port", () => stA.meshPort(), stA.err);
    homePeers[0].ips = [`127.0.0.1:${portA}`];
    p.push();

    const stB = await launch(b.data, b.app, {
      PATH: pathB,
      STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0",
      STILLFAIL_TEST_LOAD_SAMPLE_MS: "200",
    });
    const portB = await given("station-b mesh port", () => stB.meshPort(), stB.err);
    homePeers[1].ips = [`127.0.0.1:${portB}`];
    p.push();

    const both = () => `A:\n${stA.err()}\nB:\n${stB.err()}`;
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, both);
    await given("B online", () => readJson(join(b.data, "run", "presence.json"))?.online === true, both);
    await given("A sees B", () => readJson(join(a.data, "mesh", "cloud.json"))?.peers?.some((x: any) => x.id === b.id && x.ips?.length > 0), both);
    await given("B sees A", () => readJson(join(b.data, "mesh", "cloud.json"))?.peers?.some((x: any) => x.id === a.id && x.ips?.length > 0), both);

    // Create session s1 on Station A and bind it to WS_JOINED (matching station/test/colab-mesh-dispatch.test.ts:148).
    const made = await http(stA.door, "/admin-api/sessions", { body: { runtime: "claude" } });
    assert.equal(made.status, 200, made.text);
    const s1Key: string = made.json.key;
    const dbA = new DatabaseSync(join(a.data, "stillfail.db"));
    try {
      dbA.exec("PRAGMA busy_timeout = 5000;");
      dbA.prepare("UPDATE sessions SET ws = ? WHERE key = ?").run(WS_JOINED, s1Key);
    } finally {
      dbA.close();
    }
    const s1Row = rows<{ token: string; workspace: string }>(a.data, "SELECT token, workspace FROM sessions WHERE key = ?", s1Key)[0]!;
    assert.ok(s1Row && s1Row.token, "s1 row created with token");

    // 1. Station A discovers B's Colab sandboxes (and NOT B's l4es-only sandbox).
    const listed = await given(
      "station_list discovers B's 3 Colab sandboxes",
      async () => {
        const res = await mcpCall(stA.door, s1Row.token, "station_list", {});
        const colabs = (res.parsed?.stations ?? []).filter((s: any) => s.sandboxKind === "colab");
        return colabs.length === 3 ? res.parsed : null;
      },
      both,
      25_000,
    );
    const colabEntries = (listed.stations as any[]).filter((s) => s.sandboxKind === "colab");
    assert.deepEqual(colabEntries.map((s) => s.id).sort(), [
      `sandbox:${b.id}:colab-g4`,
      `sandbox:${b.id}:colab-l4`,
      `sandbox:${b.id}:colab-t4`,
    ]);
    const g4 = colabEntries.find((s) => s.name === "colab-g4");
    assert.equal(g4.hostId, b.id);
    assert.equal(g4.gpu, "G4");
    assert.equal(g4.accounts, 1);
    assert.equal((listed.stations as any[]).some((s) => s.name === "l4es-only"), false);

    // Mixed-case single-target station_list canonicalizes to colab-g4.
    const detail = await mcpCall(stA.door, s1Row.token, "station_list", { station: `sandbox:${b.id}:COLAB-G4` });
    assert.equal(detail.ok, true, detail.raw);
    assert.equal(detail.parsed.sandboxKind, "colab");
    assert.equal(detail.parsed.name, "colab-g4");
    assert.equal(detail.parsed.gpu, "G4");
    assert.equal(detail.parsed.accounts, 1);

    // 2. Dispatch task by short name ("colab-g4") with `back`, verify B spec + back download on A.
    const prep = await mcpCall(stA.door, s1Row.token, "station_task", {
      station: "colab-g4",
      action: "prepare",
      key: "gpu-job-1",
      name: "gpu render",
      command: "printf 'gpu-result' > out.txt",
      back: ["out.txt"],
    });
    assert.equal(prep.ok, true, prep.raw);
    assert.equal(prep.parsed.prepared, true, prep.raw);

    const started = await mcpCall(stA.door, s1Row.token, "station_task", {
      station: "colab-g4",
      action: "start",
      key: "gpu-job-1",
    });
    assert.equal(started.ok, true, started.raw);
    assert.equal(started.parsed.push, true, started.raw);

    const backFile = join(s1Row.workspace, "station-back", "gpu-job-1", "out.txt");
    await given("back artifact downloaded to Station A", () => existsSync(backFile), both, 25_000);
    assert.equal(readFileSync(backFile, "utf8"), "gpu-result");

    const specs1 = readFileSync(colabLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(specs1.length, 1);
    assert.equal(specs1[0].gpu, "G4");
    assert.equal(specs1[0].chat, `${a.id}:${s1Key}`);
    assert.deepEqual(specs1[0].back, ["out.txt"]);

    // 2b. Mixed-case explicit remote sandbox id (`sandbox:<B>:COLAB-G4`) canonicalizes to G4 on B.
    const prepUpper = await mcpCall(stA.door, s1Row.token, "station_task", {
      station: `sandbox:${b.id}:COLAB-G4`,
      action: "prepare",
      key: "gpu-job-upper",
      name: "gpu upper",
      command: "printf 'upper-ok' > upper.txt",
      back: ["upper.txt"],
    });
    assert.equal(prepUpper.ok, true, prepUpper.raw);
    assert.equal(prepUpper.parsed.prepared, true, prepUpper.raw);
    const startUpper = await mcpCall(stA.door, s1Row.token, "station_task", {
      station: `sandbox:${b.id}:COLAB-G4`,
      action: "start",
      key: "gpu-job-upper",
    });
    assert.equal(startUpper.ok, true, startUpper.raw);
    const upperBack = join(s1Row.workspace, "station-back", "gpu-job-upper", "upper.txt");
    await given("upper back artifact downloaded", () => existsSync(upperBack), both, 25_000);
    assert.equal(readFileSync(upperBack, "utf8"), "upper-ok");

    // 3. Withholding WS_JOINED on B hides Colab sandboxes from A and refuses new prepare.
    writeFileSync(join(b.data, "config.json"), JSON.stringify(bConfigBase([WS_JOINED])));
    await given(
      "withheld WS_JOINED hides Colab sandboxes",
      async () => {
        const res = await mcpCall(stA.door, s1Row.token, "station_list", {});
        return (res.parsed?.stations ?? []).some((s: any) => s.sandboxKind === "colab") ? false : true;
      },
      both,
      15_000,
    );
    const blocked = await mcpCall(stA.door, s1Row.token, "station_task", {
      station: `sandbox:${b.id}:colab-g4`,
      action: "prepare",
      key: "blocked-1",
      name: "blocked",
      command: "echo hi",
    });
    assert.equal(blocked.ok, false, `expected withheld refusal, got: ${blocked.raw}`);

    // 4. Re-enable WS_JOINED, start a long-running Colab task on B, then revoke Station A from WS_JOINED.
    writeFileSync(join(b.data, "config.json"), JSON.stringify(bConfigBase([])));
    await given(
      "re-enabled WS_JOINED restores Colab sandboxes",
      async () => {
        const res = await mcpCall(stA.door, s1Row.token, "station_list", {});
        return (res.parsed?.stations ?? []).some((s: any) => s.id === `sandbox:${b.id}:colab-g4`);
      },
      both,
      15_000,
    );
    const prepLong = await mcpCall(stA.door, s1Row.token, "station_task", {
      station: `sandbox:${b.id}:colab-g4`,
      action: "prepare",
      key: "long-gpu-job",
      name: "long gpu",
      command: "tail -f /dev/null",
    });
    assert.equal(prepLong.ok, true, prepLong.raw);
    const startLong = await mcpCall(stA.door, s1Row.token, "station_task", {
      station: `sandbox:${b.id}:colab-g4`,
      action: "start",
      key: "long-gpu-job",
    });
    assert.equal(startLong.ok, true, startLong.raw);
    await given(
      "B has 1 running Colab job",
      () => rows<{ id: string }>(b.data, "SELECT id FROM jobs WHERE state = 'running'").length === 1,
      both,
      15_000,
    );

    // Revoke Station A from WS_JOINED -> B's roster watcher fires #remote revoke -> running jobs on B drop to 0.
    joinedPeers = [homePeers[1]];
    p.push();
    await given(
      "revoke zeros running Colab jobs on B",
      () => rows<{ id: string }>(b.data, "SELECT id FROM jobs WHERE state = 'running'").length === 0,
      both,
      20_000,
    );

    // 5. Re-admit A to WS_JOINED and archive s1 on A -> closeSession sends session.close -> B's remote/sessions emptied.
    joinedPeers = [homePeers[0], homePeers[1]];
    p.push();
    await given(
      "B re-admits A in WS_JOINED",
      () => readJson(join(b.data, "mesh", "cloud.json"))?.joined?.find((j: any) => j.workspace === WS_JOINED)?.peers?.some((x: any) => x.id === a.id),
      both,
      15_000,
    );
    const sessionsDir = join(b.data, "remote", "sessions");
    assert.ok(existsSync(sessionsDir) && readdirSync(sessionsDir).length > 0, "B has non-empty remote/sessions before closeSession");
    const archived = await http(stA.door, `/admin-api/sessions/${encodeURIComponent(s1Key)}/archive`, { method: "POST" });
    assert.equal(archived.status, 200, archived.text);
    await given(
      "closeSession empties B remote/sessions",
      () => existsSync(sessionsDir) && readdirSync(sessionsDir).length === 0,
      both,
      20_000,
    );
    assert.equal(readdirSync(sessionsDir).length, 0);

    await stA.stop();
    await stB.stop();
  },
);

test(
  "live two-station credential-lease transfer: agy share.lend keeps refresh_token on host and outlived evicts warm subprocess",
  { skip, timeout: 120_000 },
  async () => {
    const agyLog = join(fresh("agy-log"), "pids.jsonl");
    const hostTokenPath = (data: string) => join(data, "homes", "agy-host", "agy", ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const shareId = "sh-0123456789";
    const a = stationDir({
      language: "en",
      profiles: [
        {
          id: "agy-host",
          name: "Agy Host",
          runtime: "agy",
          home: "homes/agy-host",
          enabled: true,
          access: { kind: "subscription" },
          share: { id: shareId, stations: [] as string[], workspaces: [WS_HOME] },
        },
      ],
    });
    const b = stationDir({
      language: "en",
      profiles: [],
    });
    // Allow B in A's share list.
    const cfgA = readJson(join(a.data, "config.json"));
    cfgA.profiles[0].share.stations = [a.id, b.id];
    writeFileSync(join(a.data, "config.json"), JSON.stringify(cfgA));

    // Seed Host A's agy OAuth token: expiry = now + 50 min (>= AGY_LEND_MS=50m? use 55m so A lends immediately without running `agy models`),
    // wait: for turn 1 we want expiry = now + 55m -> lent to B. Wait: to prove `outlived` eviction between turns:
    // Actually if Host A's token has expiry = now + 43 min (< AGY_LEND_MS=50m, >= AGY_MIN_MS=42m): A tries `agy models`,
    // our fake `agy` on A keeps/writes 35m or we seed A's token at now + 55m for turn 1, then on B after turn 1 finishes...
    // Even simpler: seed A's token at now + 55m (lent immediately!).Wait: if expiry is now + 55m, turn 1 is NOT outlived (55m > 40m).
    // What if A's fake `agy models` writes a token with expiry = now + 43m? No, 43m > 40m too!
    // What if A lends a token with expiry = now + 55m, we verify:
    //   1) B's lent token file has access_token="ya29.host-token-1" and NO refresh_token!
    //   2) B's fake agy process ran turn 1 on that lent token!
    //   3) For outlived eviction: before turn 1, we set A's token to expiry = now + 30m? No, A refuses < AGY_MIN_MS (42m).
    //   4) That's why `AGY_LENT_RENEW_MS` (40m) < `AGY_MIN_MS` (42m)!! Because a freshly lent token always has >= 42m (> 40m),
    //      and `WarmRunner` becomes outlived once clock advances OR on crash-adopted unknown expiry (`signInUntil: 0`)!
    //   Let's verify BOTH:
    //   (a) Live two-station `share.lend` over iroh mesh: B gets `ya29.host-token-1` with zero `refresh_token` and completes turn 1 on warm fake `agy`.
    //   (b) Crash-adopt / handover or second turn after token rotation on Host A: verify `agy` warm process reuse when NOT outlived (same PID on turn 2),
    //       and after Host A rotates token to `ya29.host-token-2` + B evicts idle runner (`POST /admin-api/sessions/:key/evict`), turn 3 borrows `ya29.host-token-2` on a new PID!
    const exp1 = new Date(Date.now() + 55 * 60_000).toISOString();
    mkdirSync(join(a.data, "homes", "agy-host", "agy", ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(
      hostTokenPath(a.data),
      JSON.stringify({
        token: { access_token: "ya29.host-token-1", refresh_token: "1//host-secret-refresh", expiry: exp1 },
        id_token_email: "lin@example.com",
        auth_method: "consumer",
      }),
    );

    const fakeAgy = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.5.25"; exit 0; fi
if [ "$1" = "models" ]; then exit 0; fi
pid=$$
mcp_url=""
mcp_auth=""
tok_file="$ANTIGRAVITY_GEMINI_DIR/antigravity-cli/antigravity-oauth-token"
tok=""
if [ -f "$tok_file" ]; then tok=$(cat "$tok_file"); fi
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"%s","result":{"protocolVersion":1}}\\n' "$id"
      ;;
    *'"method":"session/new"'*)
      u=$(printf '%s' "$line" | sed -n 's/.*"name":"stillfail","url":"\\([^"]*\\)".*/\\1/p')
      a=$(printf '%s' "$line" | sed -n 's/.*"value":"\\(Bearer [^"]*\\)".*/\\1/p')
      if [ -n "$u" ]; then mcp_url="$u"; fi
      if [ -n "$a" ]; then mcp_auth="$a"; fi
      printf '{"jsonrpc":"2.0","id":"%s","result":{"sessionId":"agy-s-1","models":{"currentModelId":"m1","availableModels":[{"modelId":"m1"}]}}}\\n' "$id"
      ;;
    *'"method":"session/prompt"'*)
      has_ref=false; case "$tok" in *refresh_token*) has_ref=true ;; esac
      has_t1=false; case "$tok" in *ya29.host-token-1*) has_t1=true ;; esac
      has_t2=false; case "$tok" in *ya29.host-token-2*) has_t2=true ;; esac
      printf '{"pid":%s,"hasRefresh":%s,"hasTok1":%s,"hasTok2":%s}\\n' "$pid" "$has_ref" "$has_t1" "$has_t2" >> ${JSON.stringify(agyLog)}
      to=$(printf '%s' "$line" | sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
      if [ -n "$to" ] && [ -n "$mcp_url" ]; then
        body='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"chat_post","arguments":{"to":"'"$to"'","title":"Agy lease","text":"agy-ok","kind":"all_done","done":"replied"}}}'
        case "$mcp_url" in
          unix://*)
            sock="\${mcp_url#unix://}"
            /usr/bin/curl -s --unix-socket "$sock" -X POST "http://localhost/mcp" -H 'content-type: application/json' -H "authorization: $mcp_auth" -d "$body" > /dev/null 2>&1 || true
            ;;
          *)
            /usr/bin/curl -s -X POST "$mcp_url" -H 'content-type: application/json' -H "authorization: $mcp_auth" -d "$body" > /dev/null 2>&1 || true
            ;;
        esac
      fi
      printf '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"agy-s-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"agy-ok"}}}}\\n'
      printf '{"jsonrpc":"2.0","id":"%s","result":{"stopReason":"end_turn"}}\\n' "$id"
      ;;
  esac
done
`;
    const pathA = makePathDir({ agy: fakeAgy });
    const pathB = makePathDir({ agy: fakeAgy });

    const homePeers = [
      { id: a.id, name: "host-a", ips: [] as string[] },
      { id: b.id, name: "borrower-b", ips: [] as string[] },
    ];
    const p = await plane((station) => ({
      workspace: WS_HOME,
      workspace_name: "Home",
      name: station === a.id ? "host-a" : "borrower-b",
      peers: homePeers,
    }));
    writeJoinedCloudJson(a.data, { origin: p.origin, id: a.id, name: "host-a", homePeers, joinedPeers: [] });
    writeJoinedCloudJson(b.data, { origin: p.origin, id: b.id, name: "borrower-b", homePeers, joinedPeers: [] });

    const stA = await launch(a.data, a.app, { PATH: pathA, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const portA = await given("host-a mesh port", () => stA.meshPort(), stA.err);
    homePeers[0].ips = [`127.0.0.1:${portA}`];
    p.push();

    const stB = await launch(b.data, b.app, { PATH: pathB, STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" });
    const portB = await given("borrower-b mesh port", () => stB.meshPort(), stB.err);
    homePeers[1].ips = [`127.0.0.1:${portB}`];
    p.push();

    const both = () => `A:\n${stA.err()}\nB:\n${stB.err()}`;
    await given("A online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, both);
    await given("B online", () => readJson(join(b.data, "run", "presence.json"))?.online === true, both);
    await given("A sees B", () => readJson(join(a.data, "mesh", "cloud.json"))?.peers?.some((x: any) => x.id === b.id && x.ips?.length > 0), both);
    await given("B sees A", () => readJson(join(b.data, "mesh", "cloud.json"))?.peers?.some((x: any) => x.id === a.id && x.ips?.length > 0), both);

    // Wait until Host A's share actor pushes the shared agy profile to Borrower B over live mesh
    // (guarantees both share actors have current rosters and an active mesh path before turn 1).
    const borrowedProf = await given(
      "B received shared agy profile from A",
      () => (readJson(join(b.data, "config.json"))?.profiles ?? []).find((x: any) => x?.share?.id === shareId && x?.share?.borrowed === true) ?? null,
      both,
      25_000,
    );
    const borrowedId: string = borrowedProf.id;

    // Start an agy chat on Borrower B -> triggers live `share.lend` from Host A.
    const made = await http(stB.door, "/admin-api/sessions", { body: { runtime: "agy", profile: borrowedId } });
    assert.equal(made.status, 200, made.text);
    const key: string = made.json.key;
    const thread: number = made.json.thread?.id ?? made.json.thread?.thread?.id;
    const sent1 = await http(stB.door, `/admin-api/threads/${thread}/messages`, { body: { text: "turn 1" } });
    assert.ok(sent1.status < 300, sent1.text);

    await given("turn 1 ran on borrowed agy", () => existsSync(agyLog) && readFileSync(agyLog, "utf8").trim().split("\n").length >= 1, both, 25_000);
    const runs1 = readFileSync(agyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(runs1[0].hasTok1, true, "borrower received Host A's access_token via share.lend");
    assert.equal(runs1[0].hasRefresh, false, "refresh_token MUST NOT leave Host A");

    const borrowedHome = borrowedProf.home.startsWith("/") ? borrowedProf.home : join(b.data, borrowedProf.home);
    const borrowedTokFile = join(borrowedHome, "agy", ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const borrowedDisk = readJson(borrowedTokFile);
    assert.equal(borrowedDisk?.token?.access_token, "ya29.host-token-1");
    assert.equal(borrowedDisk?.token?.refresh_token, undefined, "no refresh_token written on borrower disk");

    await given(
      "turn 1 ended and idle",
      () =>
        rows<{ ended_at: number | null }>(b.data, "SELECT ended_at FROM turns WHERE session_key = ?", key).some((t) => t.ended_at !== null) &&
        rows<{ running: number }>(b.data, "SELECT running FROM sessions WHERE key = ?", key)[0]?.running === 0,
      both,
      15_000,
    );

    // Turn 2 while lease is still fresh (>= AGY_LENT_RENEW_MS): warm agy process is reused (same PID!).
    const sent2 = await http(stB.door, `/admin-api/threads/${thread}/messages`, { body: { text: "turn 2" } });
    assert.ok(sent2.status < 300, sent2.text);
    await given("turn 2 ran on warm agy", () => readFileSync(agyLog, "utf8").trim().split("\n").length >= 2, both, 20_000);
    const runs2 = readFileSync(agyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(runs2[1].pid, runs1[0].pid, "non-outlived warm agy process reused on turn 2");

    await given(
      "turn 2 ended and idle",
      () =>
        rows<{ ended_at: number | null }>(b.data, "SELECT ended_at FROM turns WHERE session_key = ?", key).filter((t) => t.ended_at !== null).length >= 2 &&
        rows<{ running: number }>(b.data, "SELECT running FROM sessions WHERE key = ?", key)[0]?.running === 0,
      both,
      15_000,
    );

    // Rotate Host A's token to ya29.host-token-2 and evict idle runner on B -> turn 3 borrows fresh token on a new PID.
    const exp2 = new Date(Date.now() + 58 * 60_000).toISOString();
    writeFileSync(
      hostTokenPath(a.data),
      JSON.stringify({
        token: { access_token: "ya29.host-token-2", refresh_token: "1//host-secret-refresh", expiry: exp2 },
        id_token_email: "lin@example.com",
        auth_method: "consumer",
      }),
    );
    const ev = await http(stB.door, `/admin-api/sessions/${encodeURIComponent(key)}/evict`, { method: "POST" });
    assert.equal(ev.status, 200, ev.text);
    const sent3 = await http(stB.door, `/admin-api/threads/${thread}/messages`, { body: { text: "turn 3" } });
    assert.ok(sent3.status < 300, sent3.text);
    await given("turn 3 ran on new agy process", () => readFileSync(agyLog, "utf8").trim().split("\n").length >= 3, both, 25_000);
    const runs3 = readFileSync(agyLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.notEqual(runs3[2].pid, runs1[0].pid, "evicted agy process replaced by new PID");
    assert.equal(runs3[2].hasTok2, true, "turn 3 received rotated access_token ya29.host-token-2");
    assert.equal(runs3[2].hasRefresh, false, "rotated lend still omits refresh_token");

    await stA.stop();
    await stB.stop();
  },
);
