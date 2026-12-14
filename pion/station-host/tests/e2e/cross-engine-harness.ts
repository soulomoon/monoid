// The harness of cross-engine-handover.test.ts and cross-engine-move.test.ts: stations as the real launcher runs them
// (native/launcher, `stillfail-station run`), each a release laid out as station-bundle.sh lays one, with
// `station/main.js` (Node running src/main.ts) or `station/stillfail-station-pion` (this host, pion/station-host)
// which a station set to `"engine": "pion"` runs where the release has it; a control plane of the test's, a member on
// the mesh, a fake Claude Code. Restored from station/test/mb-cross-engine-handover.test.ts (`git show
// 4d9743bc7^:<path>`), the MoonBit station's side now the Pion host's. Each file is its own process; its cleanup is
// this module's `after`.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { type AddressInfo } from "node:net";
import { createServer as httpServer, request as httpRequest } from "node:http";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after } from "node:test";
import { createRequire } from "node:module";
import type { WebSocket } from "ws";
import { DatabaseSync } from "node:sqlite";
import { pionBinary } from "../../../../station/src/read/mb-reader.ts";
import { mbStationBinary } from "../../../../station/test/mb-harness.ts";
import { loadMesh, type Connection, type Stream as MeshStream } from "../../../../station/src/mesh/native.ts";
import { Reader } from "../../../../station/src/mesh/wire.ts";
import { GrantKey } from "../../../../station/test/fake-control-plane.ts";
import { psField } from "../../../../station/test/child-processes.ts";
const { WebSocketServer } = createRequire(new URL("../../../../station/package.json", import.meta.url))("ws") as typeof import("ws");

// (the reader Node runs, stillfail-pion; the Pion station itself, this host)
export const binary = pionBinary();
export const stationBinary = mbStationBinary();
export const launcher = process.env.STILLFAIL_LAUNCHER ?? "";
export const runner = process.env.STILLFAIL_RUNNER ?? "";
export const meshNative = process.env.STILLFAIL_MESH_NATIVE ?? "";
export const addon = (() => {
  try {
    return loadMesh();
  } catch {
    return null;
  }
})();
export const skip = binary === null ? "the station's reader (stillfail-pion) is not given here (STILLFAIL_PION_READER)"
  : stationBinary === null ? "the Pion station host is not given here (STILLFAIL_MB_STATION_BIN)"
  : process.platform === "win32" ? "the launcher's signals are Unix's"
  : launcher === "" || !existsSync(launcher) ? "no stillfail-station launcher (run under scripts/native.ts run launcher)"
  : runner === "" || !existsSync(runner) ? "no stillfail-runner (run under scripts/native.ts run runner)"
  : addon === null || meshNative === "" ? "the mesh addon is not built here (scripts/native.ts run mesh)"
  : !existsSync("/usr/bin/curl") ? "no /usr/bin/curl for the fake runtime"
  : false;

export const mainTs = fileURLToPath(new URL("../../../../station/src/main.ts", import.meta.url));
let nodeCache: string | undefined;

// ── what a run leaves: its directories and processes, ended as the file ends ──
export const dirs: string[] = [];
export const fresh = (what: string) => {
  // (short: a runner's and the status's Unix sockets are at most 104 bytes on macOS)
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), `sft-${what}-`));
  dirs.push(dir);
  return dir;
};
export const children: ChildProcess[] = [];
export const closers: (() => void)[] = [];
export const alive = (pid: number) => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
/// Every process a data directory names (the launcher's station, its front, each runner's group, each job's group,
/// which a station's stop leaves for the next to take up): killed by its pid.
export function endAll(data: string) {
  if (existsSync(join(data, "stillfail.db"))) {
    try {
      const db = new DatabaseSync(join(data, "stillfail.db"), { readOnly: true, timeout: 5000 });
      for (const { pgid } of db.prepare("SELECT pgid FROM jobs WHERE pgid IS NOT NULL").all() as { pgid: number }[]) {
        if (!Number.isSafeInteger(pgid) || pgid <= 0) continue;
        try { process.kill(-pgid, "SIGKILL"); } catch {}
      }
      db.close();
    } catch {}
  }
  for (const f of ["run/station.json", "run/front.pid", "run/hub.json"]) {
    try {
      const text = readFileSync(join(data, f), "utf8");
      const pid = Number(f.endsWith(".pid") ? text.trim() : JSON.parse(text).pid);
      if (pid > 0 && pid !== process.pid) process.kill(pid, "SIGKILL");
    } catch {}
  }
  const runners = join(data, "run", "runners");
  if (existsSync(runners)) {
    for (const f of readdirSync(runners).filter((n) => n.endsWith(".json"))) {
      try {
        const info = JSON.parse(readFileSync(join(runners, f), "utf8"));
        if (Number.isSafeInteger(info.pgid) && info.pgid > 0) {
          try { process.kill(-info.pgid, "SIGKILL"); } catch {}
        }
        if (Number.isSafeInteger(info.runner) && info.runner > 0) {
          try { process.kill(info.runner, "SIGKILL"); } catch {}
        }
      } catch {}
    }
  }
}
after(async () => {
  for (const c of closers.splice(0).reverse()) {
    try { c(); } catch {}
  }
  const left = children.filter((c) => c.exitCode === null && c.signalCode === null);
  for (const c of left) c.kill("SIGKILL");
  await Promise.all(left.map((c) => (c.exitCode === null && c.signalCode === null ? new Promise<void>((r) => c.once("exit", () => r())) : undefined)));
  for (const d of dirs) endAll(d);
  if (process.env.STATION_KEEP !== "1") for (const d of dirs) {
    // (a builder the station started may still be leaving its files as its SIGTERM ends it: ENOTEMPTY)
    rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

/// `work`, or failing with `what` once `ms` have passed (a real process's answer that may never come: every wait on one
/// is bounded, so a test fails saying where instead of running into its own timeout).
export async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: no answer in ${ms} ms`)), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/// Looked at until `look` gives something (real processes: every 50 ms), or failing with `what` after `ms`; at once
/// where the launcher gave up or ended (`aborted`). A look that does not come back counts against `ms` too.
export async function until<T>(what: string, look: () => T | null | undefined | false | Promise<T | null | undefined | false>, detail: () => string = () => "", ms = 30_000, aborted?: () => string): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  const never = (why: string) => new Error(`never: ${what}${why}${last ? ` (${(last as Error).message})` : ""}; ${detail()}`);
  for (;;) {
    const gone = aborted?.() ?? "";
    if (gone !== "") throw never(` (${gone})`);
    if (/giving up/.test(detail())) throw never("");
    const left = end - Date.now();
    if (left <= 0) throw never(` in ${ms} ms`);
    try {
      const v = await withTimeout(Promise.resolve().then(look), left, what);
      if (v) {
        return v as T;
      }
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

export const readJson = (p: string) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/// The control plane of the test's, one for both: its HTTP (the model catalog at `/v1/models` under an ETag the test
/// changes, every other request answered `{}`) and its presence socket, which tells each station its state and carries
/// what the test pushes to one station's socket (`push`, by the station's id its upgrade was signed with).
export async function controlPlane() {
  const sockets: WebSocket[] = [];
  const of = new Map<string, WebSocket>();
  const asked: string[] = [];
  const catalog = { etag: '"m-1"', models: { "m-1": { name: "One" } } as Record<string, unknown> };
  const server = httpServer((req, res) => {
    req.resume();
    req.on("end", () => {
      asked.push(req.url ?? "");
      if ((req.url ?? "").startsWith("/v1/models")) {
        return void res.writeHead(200, { "content-type": "application/json", etag: catalog.etag }).end(JSON.stringify({ models: catalog.models }));
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  const peers: unknown[] = [];
  /// What each station is called (by its id; "mac" where not named).
  const names = new Map<string, string>();
  server.on("upgrade", (req, socket, head) => {
    if (!req.url?.startsWith("/v1/stations/connect")) return void socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      of.set(String(req.headers["x-stillfail-station"] ?? ""), ws);
      ws.on("message", (m) => {
        if (String(m) === "ping") ws.send("pong");
      });
      ws.send(JSON.stringify({ type: "state", workspace: "w1", workspace_name: "团队", name: names.get(String(req.headers["x-stillfail-station"] ?? "")) ?? "mac", peers, relay_urls: [] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const s of sockets) s.terminate();
    wss.close();
    server.closeAllConnections();
    server.close();
  };
  closers.push(close);
  const connected = (station: string) => of.get(station)?.readyState === 1;
  const push = (station: string, frame: unknown) => of.get(station)!.send(JSON.stringify(frame));
  const pushPeers = () => {
    for (const [id, ws] of of) {
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "state", workspace: "w1", workspace_name: "团队", name: names.get(id) ?? "mac", peers, relay_urls: [] }));
    }
  };
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, peers, names, close, asked, catalog, connected, push, pushPeers };
}

/// A fake Claude Code (stream-json in and out, /bin/sh and curl alone). Each prompt's text says what it does: a line
/// `do: <name>` runs `$FAKE_SCRIPTS/<name>.sh` with the door's URL, its token, the thread it was asked in and its
/// session's id (the script's calls written to `$FAKE_OUT`), and the turn ends with what it printed last. Each prompt is
/// kept as `$FAKE_OUT/<session>-<k>-prompt.json`, `k` going on from the files a process before (the same `--resume`)
/// left, made only where none is (`set -C`): what one process was given is never written over by the next.
export function fakeClaude(dir: string) {
  const claude = `#!/bin/sh
sid=""; cfg=""
while [ $# -gt 0 ]; do
  case "$1" in
    --session-id|--resume) sid="$2"; shift ;;
    --mcp-config) cfg="$2"; shift ;;
  esac
  shift
done
url=$(printf '%s' "$cfg" | /usr/bin/sed -n 's/.*"stillfail":{[^}]*"url":"\\([^"]*\\)".*/\\1/p')
say() { printf '%s\\n' "$1"; }
n=0; k=0
while IFS= read -r line; do
  case "$line" in *'"type":"user"'*) ;; *) continue ;; esac
  n=$((n+1))
  say '{"type":"system","subtype":"init","session_id":"'"$sid"'","model":"default","tools":[],"mcp_servers":[]}'
  to=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*thread=\\\\"\\([^\\\\]*\\)\\\\".*/\\1/p')
  if [ -n "$to" ]; then printf '%s' "$to" > "$FAKE_OUT/$sid-to"; else to=$(/bin/cat "$FAKE_OUT/$sid-to" 2>/dev/null); fi
  what=$(printf '%s' "$line" | /usr/bin/sed -n 's/.*do: \\([a-z0-9_-]*\\).*/\\1/p')
  [ -n "$what" ] || what=nudge
  k=$((k+1))
  until ( set -C; printf '%s\n' "$line" > "$FAKE_OUT/$sid-$k-prompt.json" ) 2>/dev/null; do k=$((k+1)); done
  project=$(pwd -P | /usr/bin/sed 's/[^A-Za-z0-9]/-/g')
  /bin/mkdir -p "$CLAUDE_CONFIG_DIR/projects/$project"
  printf '{"type":"assistant","timestamp":"%s","isSidechain":false,"sessionId":"%s","message":{"id":"%s-%s-%s","model":"claude-sonnet-4-5","usage":{"input_tokens":100,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":1}}}\n' "$(/bin/date -u +%Y-%m-%dT%H:%M:%S.000Z)" "$sid" "$FAKE_STATION" "$sid" "$n" >> "$CLAUDE_CONFIG_DIR/projects/$project/$sid.jsonl"
  if [ -f "$FAKE_SCRIPTS/$what.sh" ]; then
    URL="$url" TO="$to" SID="$sid" N="$k" /bin/sh "$FAKE_SCRIPTS/$what.sh" > "$FAKE_OUT/$sid-$k-$what.out" 2>&1
    printf '%s\\n' "$what" >> "$FAKE_OUT/$sid-done"
  else
    printf 'none\\n' >> "$FAKE_OUT/$sid-done"
  fi
  say '{"type":"assistant","message":{"id":"m'$n'","role":"assistant","content":[{"type":"text","text":"done"}]},"session_id":"'"$sid"'"}'
  say '{"type":"result","subtype":"success","is_error":false,"duration_ms":1,"num_turns":1,"session_id":"'"$sid"'","result":"done"}'
done
`;
  writeFileSync(join(dir, "claude"), claude);
  chmodSync(join(dir, "claude"), 0o755);
  // (the shell's tools a script, a job's wrapper and stillfail-job use, linked: a copy of a system binary is killed as
  // it starts outside its directory on macOS)
  for (const tool of ["sh", "cat", "echo", "env", "sed", "printf", "mv", "rm", "mkdir", "date", "tr", "head", "grep", "sleep", "curl", "pwd", "sync"]) {
    const found = ["/bin", "/usr/bin"].map((d) => join(d, tool)).find((p) => existsSync(p));
    if (found !== undefined && !existsSync(join(dir, tool))) symlinkSync(found, join(dir, tool));
  }
}

/// A script the fake runs for a prompt that names it: one MCP call a line (`call <id> <json body>`), each answer kept
/// in `$FAKE_OUT/$SID-$N-<id>.json`.
export const script = (calls: [string, string][]) =>
  `JOB=$(/usr/bin/grep -h -o 'job_[0-9a-f]\\{8\\}' "$FAKE_OUT"/*.json 2>/dev/null | /usr/bin/head -1)\n` +
  `last() { /usr/bin/grep -o 'job_[0-9a-f]\\{8\\}' "$FAKE_OUT/$SID-$N-start.json" 2>/dev/null | /usr/bin/head -1; }\n` +
  `call() { /usr/bin/curl -s --max-time 20 -X POST "$URL" -H 'content-type: application/json' -H "authorization: Bearer $STILLFAIL_MCP_TOKEN" -d "$2" > "$FAKE_OUT/$SID-$N-$1.json"; }\n` +
  calls.map(([id, body]) => `call ${id} '${body.replaceAll("'", "'\\''").replaceAll("$TO", `'"$TO"'`).replaceAll("$JOB", `'"$JOB"'`).replaceAll("$LAST", `'"$(last)"'`)}'`).join("\n") + "\n";

export const line = (stream: MeshStream, value: unknown) => stream.write(Buffer.from(JSON.stringify(value) + "\n"));

export type Answer = { status: number; json: any; text: string };

/// One station, as the launcher runs it.
export class Station {
  child!: ChildProcess;
  conn!: Connection;
  said = "";
  ended!: Promise<number | null>;
  readonly kind: "node" | "pion";
  readonly app: string;
  readonly data: string;
  readonly out: string;
  readonly id: string;
  readonly bin: string;
  /// Where its mesh binds ("127.0.0.1:0": where the system puts it).
  bind = "127.0.0.1:0";
  constructor(o: { kind: "node" | "pion"; app: string; data: string; out: string; id: string; bin: string }) {
    this.kind = o.kind;
    this.app = o.app;
    this.data = o.data;
    this.out = o.out;
    this.id = o.id;
    this.bin = o.bin;
  }

  logs = () => this.said;
  tail = () => this.logs().slice(-6000);
  takenOver = () => [...this.logs().matchAll(/(?:Node|station) (\d+) has taken over/g)].map((m) => Number(m[1]));
  /// A process can bind again after startup fails. Its latest port is last.
  meshPorts = () => [...this.logs().matchAll(/mesh listening[^\n]*?sockets=[^\n]*?127\.0\.0\.1:(\d+)/g)].map((m) => Number(m[1]));
  /// How many Pion host instances installed `host_sessions`'s member queue on `host_mesh` (`Plane::install_members`).
  memberDoorServing = () => [...this.logs().matchAll(/mesh member door serving/g)].length;
  /// Why the launcher is no more, once it is not.
  exited = () => (this.child && (this.child.exitCode !== null || this.child.signalCode !== null) ? `launcher exited (code=${this.child.exitCode}, signal=${this.child.signalCode})` : "");

  /// A member's request on the mesh: a body given as JSON, or bytes as they are.
  async ask(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
    try {
      return await this.asked(method, path, body, headers);
    } catch (e) {
      // (a stream the station reset or never answered is an answer too: compared as one)
      return { status: 0, json: null, text: `the stream failed: ${(e as Error).message}` };
    }
  }

  private asked(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Answer> {
    return withTimeout(this.asking(method, path, body, headers), 30_000, `${this.kind}: ${method} ${path}`);
  }

  private async asking(method: string, path: string, body: unknown, headers: Record<string, string>): Promise<Answer> {
    const stream = await this.conn.openBi();
    const bytes = Buffer.isBuffer(body);
    await line(stream, { method, path: `/admin/api${path}`, headers: { "content-type": bytes ? "application/octet-stream" : "application/json", ...headers } });
    if (body !== undefined) await stream.write(bytes ? body : Buffer.from(JSON.stringify(body)));
    await stream.finish();
    const reader = new Reader(stream);
    const head = await reader.line();
    const text = (await reader.rest()).toString();
    let json: any = null;
    try { json = JSON.parse(text || "null"); } catch {}
    return { status: head.status, json, text };
  }

  db(readOnly = true) {
    return new DatabaseSync(join(this.data, "stillfail.db"), { readOnly, timeout: 5000 });
  }
}

/// The stations of a test, each a release with Node or without it, on a data directory seeded as a station's.
export class Twins {
  readonly grant = new GrantKey();
  stations: Station[] = [];
  plane!: Awaited<ReturnType<typeof controlPlane>>;
  client!: Awaited<ReturnType<NonNullable<typeof addon>["bind"]>>;
  scripts!: string;
  /// Whether the launcher runs the release's mesh front (`stillfail-pion --builder mesh`, front.rs), each process it
  /// starts linked to it (STILLFAIL_MESH_FRONT) and holding no endpoint of its own; else none, each binding its own.
  front = false;
  /// What more each launcher of these stations runs with (handed on to every process it starts).
  env: Record<string, string> = {};

  async start(kinds: ("node" | "pion")[] = ["node", "pion"]) {
    this.plane = await controlPlane();
    this.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void this.client.close().catch(() => undefined));
    this.scripts = fresh("scripts");
    // (what the fake does with a prompt that names no script: the station's own asks, a title's or a state's)
    writeFileSync(join(this.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Twin chat", kind: "all_done", done: "named the chat" })]]));
    // (a key each: the member's endpoint reaches a station by its key, and two of one key would be one to it)
    this.stations = await Promise.all(kinds.map((kind) => this.station(kind)));
  }

  /// Every station of the pair stopped as its launcher is (SIGTERM), what is left of each ended, the member's endpoint
  /// and the control plane closed: the next test has the machine to itself.
  /// (each wait bounded: a stop that hangs would hide the error that brought the test here)
  async stop() {
    const running = () => this.stations.filter((s) => s.child && s.child.exitCode === null && s.child.signalCode === null);
    for (const s of running()) s.child.kill("SIGTERM");
    const ended = (ms: number) => withTimeout(Promise.all(this.stations.map((s) => s.ended)), ms, "the launchers' stop").catch(() => undefined);
    await ended(35_000);
    if (running().length > 0) {
      for (const s of running()) s.child.kill("SIGKILL");
      await ended(2_000);
    }
    for (const s of this.stations) endAll(s.data);
    if (this.client) await withTimeout(this.client.close(), 5_000, "the member's endpoint closed").catch(() => undefined);
    this.plane?.close();
  }

  /// A release laid out as station-bundle.sh lays one: the runner and, for Node, main.js (src/main.ts); for the Pion
  /// station ("pion"), `stillfail-station-pion` (this host), which a station set to `"engine": "pion"` runs where it is.
  static layOut(app: string, kind: "node" | "pion") {
    mkdirSync(join(app, "station"), { recursive: true });
    if (kind === "pion") {
      // (put in place as an update puts a program, renamed over the one running: written into, it is busy)
      copyFileSync(stationBinary!, join(app, "station", "stillfail-station-pion.next"));
      chmodSync(join(app, "station", "stillfail-station-pion.next"), 0o755);
      renameSync(join(app, "station", "stillfail-station-pion.next"), join(app, "station", "stillfail-station-pion"));
    } else rmSync(join(app, "station", "stillfail-station-pion"), { force: true });
    if (!existsSync(join(app, "station", "stillfail-runner"))) {
      copyFileSync(runner, join(app, "station", "stillfail-runner"));
      chmodSync(join(app, "station", "stillfail-runner"), 0o755);
    }
    writeFileSync(join(app, "BUILD"), "9700\n");
    // (Node's reader given to Node alone, as main.js runs: the launcher takes STILLFAIL_PION_READER for a mesh front's
    // program, and these stations bind their mesh each of their own)
    if (kind === "node") {
      // Each launch starts a fresh Node process. Only the compile cache is shared within this test file.
      nodeCache ??= fresh("node-cache");
      writeFileSync(join(app, "station", "main.js"), `import { enableCompileCache } from "node:module";
process.env.STILLFAIL_PION_READER = ${JSON.stringify(binary)};
enableCompileCache(${JSON.stringify(nodeCache)});
await import(${JSON.stringify(pathToFileURL(mainTs).href)});
`);
    } else rmSync(join(app, "station", "main.js"), { force: true });
  }

  /// `o.peer`: a peer of the others' (a move's), its mesh bound on `127.0.0.1:0` and announced via `wirePeers()`, and
  /// its login an environment all have (known by one key on every station, move/station.ts `accountOf`);
  /// `o.later`: laid out, not launched yet.
  async station(kind: "node" | "pion", o: { peer?: boolean; later?: boolean } = {}): Promise<Station> {
    const app = fresh(`app-${kind}`);
    Twins.layOut(app, kind);
    const bin = fresh(`bin-${kind}`);
    fakeClaude(bin);
    const out = fresh(`out-${kind}`);
    const data = fresh(`data-${kind}`);
    const made = spawnSync(stationBinary!, ["id", "--data", data], { env: { PATH: "/usr/bin:/bin", HOME: data }, encoding: "utf8" });
    const id = made.stdout.trim();
    assert.match(id, /^[0-9a-f]{64}$/, made.stderr);
    writeFileSync(join(data, "mesh", "cloud.json"), JSON.stringify({
      origin: this.plane.origin, station: id, workspace: "w1", workspace_name: "团队", name: "mac", relay_url: "", relay_urls: [], grant_keys: { keys: [this.grant.jwk] }, peers: [], revocations: [],
    }));
    mkdirSync(join(data, "homes", "cc"), { recursive: true });
    writeFileSync(join(data, "homes", "cc", ".credentials.json"), "{}");
    const isPeer = o.peer === true;
    writeFileSync(join(data, "config.json"), JSON.stringify({
      engine: "pion",
      language: "en",
      profiles: [{ id: "cc", runtime: "claude", home: "homes/cc", ...(isPeer ? { env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: "sk-ant-cross-engine" } } : {}) }],
      maxNudges: 1,
    }));
    const s = new Station({ kind, app, data, out, id, bin });
    if (isPeer) {
      this.plane.names.set(id, kind);
    }
    if (o.later !== true) await this.launch(s);
    return s;
  }

  /// Wait for every peer station to come online at the plane, publish their OS-assigned `:0` mesh ports to `plane.peers`,
  /// push the updated state to every station, and wait until each station's `cloud.json` reflects all exact peer addresses.
  async wirePeers(stations: Station[]) {
    for (const s of stations) {
      await until(`${s.kind}: online at the plane`, () => readJson(join(s.data, "run", "presence.json"))?.online === true && this.plane.connected(s.id), s.tail, 30_000, s.exited);
    }
    const expectedIps = new Map<string, string>();
    const entries = stations.map((s) => {
      const port = s.meshPorts().at(-1);
      assert.ok(port !== undefined, `${s.kind}: no mesh listening port found\n${s.tail()}`);
      const addr = `127.0.0.1:${port}`;
      expectedIps.set(s.id, addr);
      return { id: s.id, name: s.kind, ips: [addr] };
    });
    this.plane.peers.splice(0, this.plane.peers.length, ...entries);
    this.plane.pushPeers();
    for (const s of stations) {
      await until(`${s.kind}: peers updated`, () => {
        const ps = readJson(join(s.data, "mesh", "cloud.json"))?.peers;
        return Array.isArray(ps) && ps.length === stations.length && ps.every((p: any) => Array.isArray(p.ips) && p.ips.length === 1 && p.ips[0] === expectedIps.get(p.id));
      }, s.tail, 30_000, s.exited);
    }
  }

  /// The launcher started on a station's release and data, and a member let in to it on the mesh.
  async launch(s: Station) {
    const env: Record<string, string> = {
      PATH: s.bin, HOME: s.data, TMPDIR: tmpdir(), FAKE_OUT: s.out, FAKE_SCRIPTS: this.scripts,
      STILLFAIL_NO_DISCOVERY: "1", STILLFAIL_MESH_BIND_ADDR: s.bind, FAKE_STATION: s.kind,
      STILLFAIL_AGENT_NICE: "0", STILLFAIL_HELD_EVERY_MS: "300",
      // (Node's, for main.js: its addon, the program and the runner as the release would have them beside it)
      STILLFAIL_NODE: process.execPath, STILLFAIL_MESH_NATIVE: meshNative,
      STILLFAIL_MB_READER: binary!, STILLFAIL_RUNNER: join(s.app, "station", "stillfail-runner"),
      STILLFAIL_PION_READER: this.front ? binary! : "",
      // (each job's stillfail-job, pion/cli, as the release has it beside the station)
      ...(process.env.STILLFAIL_CLI ? { STILLFAIL_CLI: process.env.STILLFAIL_CLI } : {}),
      ...this.env,
    };
    s.said = "";
    s.child = spawn(launcher, ["run", "--app", s.app, "--data", s.data], { stdio: ["ignore", "pipe", "pipe"], env });
    children.push(s.child);
    s.child.stdout!.on("data", (d) => (s.said += d));
    s.child.stderr!.on("data", (d) => (s.said += d));
    s.ended = new Promise((resolve) => s.child.on("exit", (code) => resolve(code)));
    await until(`${s.kind}: taken over`, () => s.takenOver()[0], s.tail, 60_000, s.exited);
    // (its mesh bound where the system put it: dialled only once it listens there)
    await until(`${s.kind}: mesh listening`, () => s.meshPorts()[0], s.tail, 30_000, s.exited);
    if (s.kind === "pion") await until(`${s.kind}: member door serving`, () => s.memberDoorServing() > 0, s.tail, 30_000, s.exited);
    await this.connect(s);
  }

  /// A member let in on the mesh, each try's handshake given up after 5 s (iroh's own wait is its idle timeout's).
  async connect(s: Station) {
    const now = Math.floor(Date.now() / 1000);
    const credential = this.grant.credential({ typ: "stillfail-member+jwt" }, { iss: "stillfail-cloud", sub: "u1", email: "ada@x.com", name: "Ada", ws: "w1", role: "owner", device: this.client.id(), sid: "s1", iat: now, exp: now + 3600 });
    const old = s.conn as Connection | undefined;
    if (old) {
      try { old.close?.(0, "reconnecting"); } catch {}
    }
    s.conn = await until(`${s.kind}: connected on the mesh`, async () => {
      const port = s.meshPorts().at(-1);
      if (port === undefined) return null;
      let giveUp!: () => void;
      const givenUp = new Promise<void>((r) => (giveUp = r));
      const timer = setTimeout(() => giveUp(), 5_000);
      timer.unref?.();
      let conn: Connection | undefined;
      try {
        conn = await withTimeout(this.client.connect({ id: s.id, ips: [`127.0.0.1:${port}`] }, Buffer.from("stillfail/admin/1"), undefined, givenUp), 5_000, `${s.kind}: connect`);
        const first = await withTimeout(conn.openBi(), 5_000, `${s.kind}: the hello's stream`);
        await withTimeout(line(first, { credential, protocol: 2 }), 5_000, `${s.kind}: the hello sent`);
        const hello = await withTimeout(new Reader(first).line(), 5_000, `${s.kind}: the hello's answer`);
        if (hello?.ok === true) return conn;
        try { conn.close?.(0, "refused"); } catch {}
        return null;
      } catch (e) {
        try { conn?.close?.(0, "failed"); } catch {}
        throw e;
      } finally {
        clearTimeout(timer);
        giveUp();
      }
    }, s.tail, 30_000, s.exited);
  }

}


/// A session made through the admin API, its key and thread.
export type Made = { key: string; thread: number };

/// A message to the session: its agent's turn runs `do` (a script of the fake's), and the answers of its
/// MCP calls are read back once that turn has ended.
export async function turn(twins: Twins, made: Made[], name: string, calls: [string, string][], ended: (s: Station, m: Made) => boolean | Promise<boolean> = () => true,
  send?: string | ((s: Station, thread: number) => Promise<Answer>)) {
  writeFileSync(join(twins.scripts, `${name}.sh`), script(calls));
  const answers: Record<string, any>[] = [];
  for (const [i, s] of twins.stations.entries()) {
    const m = made[i]!;
    // (what every session of the station's ran, as it may hold more than one)
    const done = () => {
      try {
        return readdirSync(s.out).filter((n) => n.endsWith("-done")).sort().flatMap((f) => readFileSync(join(s.out, f), "utf8").split("\n").filter((x) => x !== ""));
      } catch {
        return [];
      }
    };
    const times = () => done().filter((x) => x === name).length;
    const before = times();
    const sent = typeof send === "function" ? await send(s, m.thread)
      : await s.ask("POST", `/threads/${m.thread}/messages`, { text: `do: ${name}` }, send ? { "idempotency-key": send } : {});
    assert.ok(sent.status >= 200 && sent.status < 300, `${s.kind}: ${sent.text}; ${s.tail()}`);
    await until(`${s.kind}: the turn of ${name} ran its script`, () => times() > before, s.tail);
    await until(`${s.kind}: the turn of ${name} ended with a state`, () => settled(s, m.key) && ended(s, m), s.tail);
    const ran = readdirSync(s.out).find((f) => f.endsWith(`-${name}.out`));
    assert.ok(ran !== undefined, `${s.kind}: ${name} ran`);
    const at = ran!.slice(0, -`-${name}.out`.length);
    const out: Record<string, any> = {};
    for (const [id] of calls) out[id] = readJson(join(s.out, `${at}-${id}.json`));
    answers.push(out);
  }
  return answers;
}

/// Whether a session's turns are all over, the last with a state said (a nudge for one with none, or for a title,
/// is a turn of its own that has to end too).
/// How many turns a session has had.

export function settled(s: Station, key: string): boolean {
  const db = s.db();
  try {
    const last = db.prepare("SELECT ended_at, declared FROM turns WHERE session_key = ? ORDER BY started_at DESC, rowid DESC LIMIT 1").get(key) as { ended_at: number | null; declared: string | null } | undefined;
    const running = (db.prepare("SELECT count(*) AS n FROM turns WHERE session_key = ? AND ended_at IS NULL").get(key) as { n: number }).n;
    return last !== undefined && last.ended_at !== null && last.declared !== null && running === 0;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

/// An MCP call's body, for the fake's script.
export const mcp = (id: number, name: string, args: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });

/// An event stream of a member's on the mesh (GET /events): what it said so far, as it comes.
export async function events(s: Station, since?: string) {
  const { stream, reader, head } = await withTimeout((async () => {
    const stream = await s.conn.openBi();
    await line(stream, { method: "GET", path: `/admin/api/events${since === undefined ? "" : `?since=${encodeURIComponent(since)}`}`, headers: {} });
    await stream.finish();
    const reader = new Reader(stream);
    const head = await reader.line();
    return { stream, reader, head };
  })(), 15_000, `${s.kind}: the event stream's head`);
  const heard: string[] = [reader.carry.toString()];
  let open = true;
  void (async () => {
    try {
      for (let more = await stream.read(); more; more = await stream.read()) heard.push(Buffer.from(more).toString());
    } catch {}
    open = false;
  })();
  const text = () => heard.join("");
  return {
    head,
    text,
    open: () => open,
    /// The ids it was told, in order (`<run>.<n>`).
    ids: () => [...text().matchAll(/^id: (\S+)$/gm)].map((m) => m[1]!),
    names: () => [...text().matchAll(/^event: (\S+)$/gm)].map((m) => m[1]!),
  };
}

/// The process serving a station now, as `ps` names its command.
export const commandOf = (pid: number) => psField(pid, "command");

/// Simple HTTP GET helper for verifying admin/MCP loopback ports bound on inherited launcher fds 3 & 4.
export function httpGet(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

