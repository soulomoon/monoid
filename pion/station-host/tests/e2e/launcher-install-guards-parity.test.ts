// Parity tests for launcher rig selection, CI cache-key & static guards, POSIX bin/stillfail CLI/uninstall,
// C station_uninstall_test.c verification, and Windows handoff installer script extraction.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { windowsInstallScript } from "../../../../cloud/src/install-windows.ts";
import { inputsIn, inputsOf, key, readInputsOffListing, tree } from "../../../../scripts/native.ts";

const execFileAsync = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL("../../../..", import.meta.url)));
const HEX32 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function parseWorkflowPaths(workflowPath: string, event: "push" | "pull_request"): string[] {
  const lines = readFileSync(workflowPath, "utf8").split("\n");
  const out: string[] = [];
  let inOn = false;
  let inEvent = false;
  let inPaths = false;
  for (const line of lines) {
    if (/^on:\s*$/.test(line)) {
      inOn = true;
      continue;
    }
    if (inOn && /^\S/.test(line)) break;
    if (!inOn) continue;
    if (new RegExp(`^  ${event}:\\s*$`).test(line)) {
      inEvent = true;
      continue;
    }
    if (inEvent && /^  \S/.test(line)) {
      inEvent = false;
      inPaths = false;
      continue;
    }
    if (!inEvent) continue;
    if (/^    paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (inPaths && /^    \S/.test(line)) {
      inPaths = false;
      continue;
    }
    if (inPaths) {
      const m = /^      -\s*["']?([^"'\s#]+)["']?/.exec(line);
      if (m) out.push(m[1]!);
    }
  }
  return out;
}

function globMatch(pattern: string, filePath: string): boolean {
  let rx = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        rx += "(?:.*/)?";
        i += 2;
      } else {
        rx += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      rx += "[^/]*";
    } else if (ch === "?") {
      rx += "[^/]";
    } else if ("\\.^$+{}()|[]".includes(ch)) {
      rx += "\\" + ch;
    } else {
      rx += ch;
    }
  }
  rx += "$";
  return new RegExp(rx).test(filePath);
}

function matchesAny(patterns: string[], filePath: string): boolean {
  return patterns.some((p) => globMatch(p, filePath));
}

type NativeTree = ReturnType<typeof tree>;

function treeHasFile(t: NativeTree, file: string): boolean {
  return t.staged.some(([p]) => p === file) || t.dirty.includes(file);
}

function keyWithMutatedTree(
  baseTree: NativeTree,
  part: string,
  target: "linux-x64" | "linux-arm64" | "darwin-arm64" | "win32-x64" | "win32-arm64",
  overrideFile?: [string, string],
): string {
  const staged: [string, string][] = baseTree.staged.map(([p, h]) =>
    overrideFile && p === overrideFile[0] ? [p, overrideFile[1]] : [p, h],
  );
  const hashes = new Map(baseTree.hashes);
  let dirty = [...baseTree.dirty];
  if (overrideFile) {
    const [file, hash] = overrideFile;
    if (!staged.some(([p]) => p === file)) staged.push([file, hash]);
    if (dirty.includes(file)) {
      dirty = dirty.filter((p) => p !== file);
      hashes.delete(file);
    }
  }
  const mutated: NativeTree = { root: baseTree.root, staged, dirty, hashes };
  return key(part, target, (paths) => {
    const got = inputsIn(mutated, paths);
    assert.ok(got, `${part}:${target}: inputsIn failed for ${paths.join(" ")}`);
    return got;
  });
}

function findLauncherBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.STILLFAIL_LAUNCHER) candidates.push(process.env.STILLFAIL_LAUNCHER);
  try {
    const target = `${process.platform}-${process.arch}`;
    const cached = execFileSync(process.execPath, [join(ROOT, "scripts/native.ts"), "file", "launcher", target], {
      cwd: ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (cached) candidates.push(cached);
  } catch {
    // Ignore when native cache is absent; fall back to local Cargo target paths.
  }
  candidates.push(
    join(ROOT, "station/native/launcher/target/debug/stillfail-station"),
    join(ROOT, "station/native/launcher/target/release/stillfail-station"),
  );
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

function pionStationBin(): string {
  let bin = process.env.STILLFAIL_MB_STATION_BIN;
  if (!bin || !existsSync(bin)) {
    try {
      const target = `${process.platform}-${process.arch}`;
      bin = execFileSync(process.execPath, [join(ROOT, "scripts/native.ts"), "file", "station-pion", target], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      bin = "";
    }
  }
  assert.ok(bin && existsSync(bin), "stillfail-station-pion binary must be set via STILLFAIL_MB_STATION_BIN or cached");
  return bin;
}

function concWorktreeRepo(dir: string): { repo: string; gitEnv: NodeJS.ProcessEnv; head: string } {
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "lin@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "lin@example.com",
    GIT_TERMINAL_PROMPT: "0",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repo, env: gitEnv });
  writeFileSync(join(repo, "file.txt"), "hello-conc\n", "utf8");
  // 64 KiB file so btrfs/xfs always allocates an out-of-line extent (never inline) for per-worktree reflink proof.
  writeFileSync(join(repo, "blob.bin"), Buffer.alloc(65536, 0x41));
  execFileSync("git", ["add", "."], { cwd: repo, env: gitEnv });
  execFileSync("git", ["commit", "-m", "c1"], { cwd: repo, env: gitEnv });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, env: gitEnv, encoding: "utf8" }).trim();
  return { repo, gitEnv, head };
}

describe("launcher-install-guards-parity", () => {
  test("cache-key isolation and pion-station-main.yml paths dispatch cover exhaustive native inputs", () => {
    // The key a single command reads by git, the default (two git processes a part), before the keys below are read
    // off one listing (some 30 of them, each recipe's shell part by git, took 50-90 s of a 4 vCPU runner).
    const byGit = key("station-pion", "linux-x64");
    readInputsOffListing();
    assert.equal(key("station-pion", "linux-x64"), byGit, "one listing and git read station-pion's inputs alike");
    const pushPaths = parseWorkflowPaths(join(ROOT, ".github/workflows/pion-station-main.yml"), "push");
    const prPaths = parseWorkflowPaths(join(ROOT, ".github/workflows/pion-station-main.yml"), "pull_request");
    assert.ok(pushPaths.length > 0, "pion-station-main.yml must declare on.push.paths");
    assert.deepEqual(prPaths, pushPaths, "pion-station-main.yml on.pull_request.paths must match on.push.paths");

    const baseTree = tree(ROOT);
    const target = "linux-x64" as const;
    const baseReader = keyWithMutatedTree(baseTree, "pion-reader", target);
    const baseStation = keyWithMutatedTree(baseTree, "station-pion", target);
    assert.equal(baseStation, byGit);

    for (const part of ["station-pion", "shell-station"] as const) {
      const entries = inputsIn(baseTree, inputsOf(part));
      assert.ok(entries && entries.length > 0, `expected non-empty inputs for ${part}`);
      for (const [file] of entries) {
        assert.ok(matchesAny(pushPaths, file), `${part} input '${file}' is NOT covered by pion-station-main.yml on.push.paths`);
      }
    }

    for (const file of [
      "client/i18n/catalog/zh/station.json",
      "client/i18n/catalog/zh-TW/station.json",
      "client/i18n/catalog/en/station.json",
      "client/i18n/catalog/ja/station.json",
      "client/i18n/catalog/ko/station.json",
      "client/i18n/brand.ts",
    ]) {
      assert.ok(treeHasFile(baseTree, file), `expected ${file} in checkout`);
      assert.ok(matchesAny(pushPaths, file), `${file} must match pion-station-main.yml paths`);
      assert.equal(keyWithMutatedTree(baseTree, "pion-reader", target, [file, "deadbeef00000000000000000000000000000000"]), baseReader);
      assert.notEqual(keyWithMutatedTree(baseTree, "station-pion", target, [file, "deadbeef00000000000000000000000000000000"]), baseStation);
    }

    for (const file of ["client/shell/src/net.rs", "client/Cargo.lock", "libs/mesh-transport/src/lib.rs"]) {
      assert.ok(matchesAny(pushPaths, file), `${file} must match pion-station-main.yml paths`);
    }

    const mainFile = "pion/station-main/packages/station_cli/src/cli.pion";
    assert.ok(treeHasFile(baseTree, mainFile));
    assert.ok(matchesAny(pushPaths, mainFile));
    assert.equal(keyWithMutatedTree(baseTree, "pion-reader", target, [mainFile, "cafebabe00000000000000000000000000000000"]), baseReader);
    assert.notEqual(keyWithMutatedTree(baseTree, "station-pion", target, [mainFile, "cafebabe00000000000000000000000000000000"]), baseStation);

    const sharedFile = "pion/station/packages/sql_db/src/sql_db.pion";
    assert.ok(treeHasFile(baseTree, sharedFile));
    assert.ok(matchesAny(pushPaths, sharedFile));
    assert.notEqual(keyWithMutatedTree(baseTree, "pion-reader", target, [sharedFile, "feedface00000000000000000000000000000000"]), baseReader);
    assert.notEqual(keyWithMutatedTree(baseTree, "station-pion", target, [sharedFile, "feedface00000000000000000000000000000000"]), baseStation);

    const hostFile = "pion/station-host/host_main/src/main.pion";
    assert.ok(treeHasFile(baseTree, hostFile));
    assert.ok(matchesAny(pushPaths, hostFile));
    for (const t of ["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64", "win32-arm64"] as const) {
      const before = keyWithMutatedTree(baseTree, "station-pion", t);
      const after = keyWithMutatedTree(baseTree, "station-pion", t, [hostFile, "0ddba11000000000000000000000000000000000"]);
      assert.notEqual(after, before, `editing pion/station-host MUST change station-pion:${t}`);
    }
    assert.equal(keyWithMutatedTree(baseTree, "pion-reader", target, [hostFile, "0ddba11000000000000000000000000000000000"]), baseReader);
    const hostTest = "pion/station-host/host_upkeep/tests/integration.mjs";
    assert.ok(treeHasFile(baseTree, hostTest));
    assert.equal(keyWithMutatedTree(baseTree, "station-pion", target, [hostTest, "0ddba11000000000000000000000000000000000"]), baseStation);
  });

  test("Rust launcher data::is_rig and strict corrupt-config CLI agree 1:1 on shared on-disk fixtures", { skip: process.platform === "win32" }, (t) => {
    const launcher = findLauncherBinary();
    assert.ok(launcher, "stillfail-station launcher binary must be present (set STILLFAIL_LAUNCHER or ensure native launcher)");

    const dir = mkdtempSync(join(tmpdir(), "pion-isrig-parity-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const app = join(dir, "app");
    mkdirSync(join(app, "station"), { recursive: true });
    writeFileSync(join(app, "station/main.js"), "");

    const marker = join(dir, "pion-selected");
    const fakePion = join(dir, "fake-station-pion");
    writeFileSync(
      fakePion,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo 'stillfail-station-pion 0.1.0 roles:rig commands:'
  exit 0
fi
printf '%s\\n' "selected" > "${marker}"
kill -TERM "$PPID" 2>/dev/null || true
exit 0
`,
    );
    chmodSync(fakePion, 0o755);

    const fixtures: { name: string; cloudJson: string | null; expectedRig: boolean }[] = [
      { name: "empty data dir", cloudJson: null, expectedRig: false },
      { name: "valid home rig", cloudJson: JSON.stringify({ workspace: "ws-1", rig: { owner: "u1", person: HEX32 } }), expectedRig: true },
      { name: "rig missing person (HEX32)", cloudJson: JSON.stringify({ workspace: "ws-1", rig: { owner: "u1" } }), expectedRig: false },
      { name: "valid home rig + malformed joined [{}]", cloudJson: JSON.stringify({ workspace: "ws-1", rig: { owner: "u1", person: HEX32 }, joined: [{}] }), expectedRig: true },
      { name: "valid home rig + removed_at: null", cloudJson: JSON.stringify({ workspace: "ws-1", rig: { owner: "u1", person: HEX32 }, removed_at: null }), expectedRig: false },
      { name: "valid home rig + mixed full joined workspace", cloudJson: JSON.stringify({ workspace: "ws-1", rig: { owner: "u1", person: HEX32 }, joined: [{ workspace: "ws-2" }] }), expectedRig: false },
    ];

    for (const [idx, fx] of fixtures.entries()) {
      const data = join(dir, `data-${idx}`);
      mkdirSync(join(data, "mesh"), { recursive: true });
      if (fx.cloudJson !== null) writeFileSync(join(data, "mesh/cloud.json"), fx.cloudJson);
      rmSync(marker, { force: true });

      const run: SpawnSyncReturns<string> = spawnSync(launcher, ["run", "--app", app, "--data", data, "--port", "0"], {
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          STILLFAIL_STATION_ENGINE: "pion",
          STILLFAIL_STATION_ENGINE_STRICT: "1",
          STILLFAIL_STATION_PION: fakePion,
        },
      });
      assert.equal(existsSync(marker), fx.expectedRig, `Rust launcher data::is_rig mismatch on '${fx.name}'`);
      if (!fx.expectedRig) {
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /required role 'whole'/);
      }
    }

    const nodeMarker = join(dir, "node-invoked");
    const fakeNode = join(dir, "fake-node");
    writeFileSync(fakeNode, `#!/bin/sh\necho invoked > "${nodeMarker}"\nexit 0\n`);
    chmodSync(fakeNode, 0o755);

    for (const [idx, badCfg] of [
      { label: "corrupt JSON", body: "{corrupt json", secret: null },
      { label: "explicit empty engine", body: JSON.stringify({ engine: "" }), secret: null },
      { label: "explicit whitespace engine", body: JSON.stringify({ engine: "   " }), secret: null },
      { label: "explicit null engine", body: JSON.stringify({ engine: null }), secret: null },
      { label: "non-string engine array (redacted)", body: JSON.stringify({ engine: ["sentinel-engine-secret"] }), secret: "sentinel-engine-secret" },
      { label: "non-object top-level array (redacted)", body: JSON.stringify(["sentinel-root-secret"]), secret: "sentinel-root-secret" },
    ].entries()) {
      const badData = join(dir, `bad-cfg-${idx}`);
      mkdirSync(badData, { recursive: true });
      writeFileSync(join(badData, "config.json"), badCfg.body);
      rmSync(nodeMarker, { force: true });

      const cliRun: SpawnSyncReturns<string> = spawnSync(launcher, ["status", "--app", app, "--data", badData], {
        encoding: "utf8",
        timeout: 10000,
        env: {
          ...process.env,
          STILLFAIL_STATION_ENGINE: "",
          STILLFAIL_STATION_ENGINE_STRICT: "1",
          STILLFAIL_NODE: fakeNode,
        },
      });
      assert.notEqual(cliRun.status, 0, `${badCfg.label} must exit non-zero`);
      assert.match(cliRun.stderr, /could not read engine from config\.json/);
      if (badCfg.secret) {
        assert.equal(cliRun.stderr.includes(badCfg.secret), false);
      }
      assert.equal(existsSync(nodeMarker), false);
    }
  });

  test("scripts/check.sh Pion static guards reject negative mutations and allow comments/prose/triggers", { skip: process.platform === "win32" }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pion-check-guards-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const put = (rel: string, content: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    };
    const copy = (rel: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      copyFileSync(join(ROOT, rel), abs);
    };

    copy("scripts/check.sh");
    copy("scripts/mesh-base.ts");
    copy("scripts/i18n-words.ts");
    put("scripts/pion-station-words.allow", "");
    copy("pion/app/scripts/check-hygiene.sh");
    put("scripts/agents-paths.ts", "process.exit(0);\n");
    put("scripts/features-check.ts", "process.exit(0);\n");
    put("scripts/front-generation.ts", "process.exit(0);\n");
    put("scripts/pion-station-hygiene.mjs", "process.exit(0);\n");
    put("pion/station-main/packages/station_cli/src/cli.pion", "pub fn ok() -> Int { 1 }\n");

    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    git("config", "user.email", "lin@example.com");
    git("config", "user.name", "lin");
    git("config", "commit.gpgsign", "false");
    git("add", "-A");
    git("commit", "-qm", "base");

    const runCheckOn = (code: string) => {
      put("pion/station-main/packages/station_cli/src/cli.pion", code);
      git("add", "pion/station-main/packages/station_cli/src/cli.pion");
      return spawnSync("sh", ["scripts/check.sh", "commit"], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, STILLFAIL_CHECK_PART: "ts" },
      });
    };

    const cleanCode = `
// Mentioning "proc.run", shell_call_wait(), tcp_listen("0.0.0.0:80"), and BEGIN IMMEDIATE in comments is fine.
/* Multi-line block comment with:
   effect::sleep_k(rt, 1000, k)
   "COMMIT"
   cloudflared
*/
pub fn ok() -> Array[String] {
  [
    "could not commit: busy",
    "after ROLLBACK: retry",
    "BEGIN processing the input file",
    "COMMIT failed: disk full",
    "SELECT 'COMMIT' AS label",
    "CREATE TRIGGER tr_a AFTER INSERT ON t BEGIN UPDATE t SET x = 1; END",
  ]
}
pub fn local_only() -> Unit {
  unix_listen("/tmp/station.sock")
  tcp_listen_fd(3)
  tcp_listen("127.0.0.1:4760")
  tcp_listen(
    "127.0.0.1:4760"
  )
  shell_call("tcp.listen", "{ \\"fd\\": 3 }")
  shell_call(
    "tcp.listen",
    "{ \\"fd\\": 3 }"
  )
  shell_call(
    "udp.bind",
    "{ \\"addr\\": \\"127.0.0.1\\" }"
  )
  mux.call_async_raw(tok, "tcp.listen", base_codec::json_stringify(args), None)
}
`;
    const clean = runCheckOn(cleanCode);
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);

    const badTimer = runCheckOn("pub fn poll() -> Unit {\n  effect::sleep_k(rt, 5000, k)\n}\n");
    assert.notEqual(badTimer.status, 0);
    assert.match(badTimer.stdout + badTimer.stderr, /no polling timers without timer:/);

    const goodTimer = runCheckOn("pub fn poll() -> Unit {\n  // timer: heartbeat\n  effect::sleep_k(rt, 5000, k)\n}\n");
    assert.equal(goodTimer.status, 0);

    const badProcRun = runCheckOn('pub fn run_it() -> String { "proc.run" }\n');
    assert.notEqual(badProcRun.status, 0);
    assert.match(badProcRun.stdout + badProcRun.stderr, /no proc\.run on main loop/);

    const badSync = runCheckOn('pub fn blocking() -> Unit { shell_call_wait("fs.meta", "{}") }\n');
    assert.notEqual(badSync.status, 0);
    assert.match(badSync.stdout + badSync.stderr, /no unmarked blocking shell sync calls/);

    const goodSync = runCheckOn('pub fn blocking() -> Unit {\n  // sync: startup\n  shell_call_wait("fs.meta", "{}")\n}\n');
    assert.equal(goodSync.status, 0);

    for (const tx of ['"BEGIN IMMEDIATE"', '"begin immediate"', '"END"', '"END TRANSACTION"', '"SAVEPOINT sp1"']) {
      const badSql = runCheckOn(`pub fn bad_tx() -> String { ${tx} }\n`);
      assert.notEqual(badSql.status, 0);
      assert.match(badSql.stdout + badSql.stderr, /no raw SQLite transaction SQL/);
    }

    for (const badListen of [
      "pub fn serve() -> Unit { tcp_listen(cfg.host, cfg.port, opts.path) }\n",
      'pub fn serve() -> Unit { tcp_listen(host_of("0.0.0.0", "127.0.0.1")) }\n',
      'pub fn serve() -> Unit {\n  shell_call(\n    "tcp.listen",\n    "{ \\"host\\": \\"0.0.0.0\\" }"\n  )\n}\n',
      "pub fn probe() -> Unit {\n  // listen: comments must NOT bypass local-only bind\n  udp_bind(cfg.addr, 0)\n}\n",
    ]) {
      const res = runCheckOn(badListen);
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /listeners on this machine only/);
    }

    const badTunnel = runCheckOn('pub fn tunnel() -> String { "cloudflared" }\n');
    assert.notEqual(badTunnel.status, 0);
    assert.match(badTunnel.stdout + badTunnel.stderr, /no tunnel into a station/);

    put("pion/station-main/packages/station_cli/src/cli.pion", "pub fn ok() -> Int { 1 }\n");
    git("add", "pion/station-main/packages/station_cli/src/cli.pion");
    put("pion/bench/检验.pion", "// " + "__" + "mbt" + "_v_3\n");
    git("add", "pion/bench/检验.pion");
    const badRetired = spawnSync("sh", ["scripts/check.sh", "commit"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, STILLFAIL_CHECK_PART: "ts" },
    });
    assert.notEqual(badRetired.status, 0);
    const retiredRe = new RegExp("no " + "mbt_" + "compat or " + "mbt2" + "pion names anywhere under pion/ \\S* ?FAILED");
    assert.match(badRetired.stdout + badRetired.stderr, retiredRe);
  });

  test("scripts/mesh-base.ts enforces Pion mesh_{wire,door,accept} isolation when present", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "pion-mesh-base-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const copy = (rel: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      copyFileSync(join(ROOT, rel), abs);
    };
    const put = (rel: string, content: string) => {
      const abs = join(dir, rel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    };

    copy("scripts/mesh-base.ts");
    for (const rel of [
      "station/src/mesh/wire.ts",
      "station/src/mesh/door.ts",
      "station/src/mesh/accept.ts",
      "station/src/mesh/reply-watch.ts",
      "station/src/mesh/endpoint.ts",
      "station/src/mesh/compress.ts",
      "station/src/mesh/storms.ts",
      "station/src/mesh/superseded.ts",
      "station/src/mesh/lan.ts",
      "station/src/mesh/settings.ts",
      "station/src/api/event-log.ts",
      "station/src/ops/log.ts",
      "station/src/ops/fibers.ts",
    ]) {
      copy(rel);
    }

    const runMeshBase = () => spawnSync(process.execPath, [join(dir, "scripts/mesh-base.ts")], { cwd: dir, encoding: "utf8" });

    put("pion/station-main/packages/mesh_wire/pion.toml", '[package]\nname = "mesh_wire"\n[dependencies]\nbase_codec = { workspace = true }\n');
    put("pion/station-main/packages/mesh_wire/src/wire.pion", '// comment mentioning still.fail is allowed\nimport "base_codec"\npub fn ok() -> Int { 1 }\n');
    assert.equal(runMeshBase().status, 0);

    put("pion/station-main/packages/mesh_wire/src/wire.pion", 'import "station_cloud"\npub fn bad() -> Int { 1 }\n');
    const badImport = runMeshBase();
    assert.notEqual(badImport.status, 0);
    assert.match(badImport.stdout, /imports station_cloud/);

    put("pion/station-main/packages/mesh_wire/src/wire.pion", 'import "base_codec"\npub fn bad() -> String { "stillfail" }\n');
    const badName = runMeshBase();
    assert.notEqual(badName.status, 0);
    assert.match(badName.stdout, /says still\.fail's name/);
  });

  it("bin/stillfail forwards --json for status, station status, station id, and heap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pion-install-cli-"));
    const fakeBin = join(dir, "fake-station.sh");
    writeFileSync(fakeBin, "#!/bin/sh\nprintf '%s\\n' \"$*\"\n", "utf8");
    chmodSync(fakeBin, 0o755);
    const dataDir = join(dir, "data");
    const env = { ...process.env, STILLFAIL_STATION_BIN: fakeBin, STILLFAIL_DATA: dataDir };
    try {
      for (const [argv, expectedSub] of [
        [["status", "--json"], "status --json --data"],
        [["station", "status", "--json"], "status --json --data"],
        [["station", "id", "--json"], "id --json --data"],
        [["heap", "--json"], "heap --json --data"],
      ] as const) {
        const { stdout } = await execFileAsync("sh", [join(ROOT, "bin/stillfail"), ...argv], { env });
        assert.ok(stdout.includes(expectedSub), `bin/stillfail ${argv.join(" ")} got: ${stdout.trim()}`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bin/stillfail uninstall removes this instance's systemd rescue unit while keeping other instances", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pion-uninst-"));
    const fakeHome = join(dir, "home");
    const fakeBin = join(dir, "fake-bin");
    const xdg = join(fakeHome, ".config");
    const unitDir = join(xdg, "systemd", "user");
    const dataA = join(dir, "data-a");
    const dataB = join(dir, "data-b");
    const sysLog = join(dir, "systemctl.log");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(unitDir, { recursive: true });
    mkdirSync(dataA, { recursive: true });
    mkdirSync(dataB, { recursive: true });
    writeFileSync(join(fakeBin, "systemctl"), `#!/bin/sh\nprintf 'systemctl %s\\n' "$*" >> "${sysLog}"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(fakeBin, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> "${sysLog}"\nexit 0\n`, { mode: 0o755 });
    const stationUnit = join(unitDir, "stillfail-station.service");
    const rescueUnit = join(unitDir, "stillfail-rescue.service");
    const otherRescueUnit = join(unitDir, "monoid-rescue.service");
    writeFileSync(stationUnit, `[Service]\nEnvironment=STILLFAIL_DATA=${dataA}\n`, "utf8");
    writeFileSync(rescueUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${dataA}"\n`, "utf8");
    writeFileSync(otherRescueUnit, `[Service]\nEnvironment="STILLFAIL_DATA=${dataB}"\n`, "utf8");
    try {
      await execFileAsync("sh", [join(ROOT, "bin/stillfail"), "uninstall"], {
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, HOME: fakeHome, XDG_CONFIG_HOME: xdg, STILLFAIL_DATA: dataA },
      });
      assert.equal(existsSync(rescueUnit), false, "this instance's rescue unit must be removed");
      assert.ok(readFileSync(otherRescueUnit, "utf8").includes(dataB), "other instance's rescue unit must be preserved");
      if (process.platform === "linux") {
        const logged = readFileSync(sysLog, "utf8");
        assert.ok(logged.includes("systemctl --user disable --now stillfail-station.service"));
        assert.ok(logged.includes("systemctl --user disable --now stillfail-rescue.service"));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bin/stillfail uninstall removes fake launchd/systemd rescue service without touching host services", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pion-uninst-empty-"));
    const fakeHome = join(dir, "home");
    const fakeBin = join(dir, "fake-bin");
    const xdg = join(fakeHome, ".config");
    const dataDir = join(dir, "data");
    const logFile = join(dir, "calls.log");
    mkdirSync(fakeBin, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(fakeBin, "systemctl"), `#!/bin/sh\nprintf 'systemctl %s\\n' "$*" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(fakeBin, "launchctl"), `#!/bin/sh\nprintf 'launchctl %s\\n' "$*" >> "${logFile}"\nexit 0\n`, { mode: 0o755 });
    writeFileSync(join(dataDir, "stillfail.pid"), "99999999\n", "utf8");
    try {
      const { stdout } = await execFileAsync("sh", [join(ROOT, "bin/stillfail"), "uninstall"], {
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, HOME: fakeHome, XDG_CONFIG_HOME: xdg, STILLFAIL_DATA: dataDir },
      });
      assert.ok(stdout.includes("uninstalled"), `expected uninstall confirmation; got: ${stdout}`);
      assert.equal(readFileSync(join(dataDir, "uninstalled"), "utf8"), "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pion/app/native/station_uninstall_test.c compiles cleanly and verifies bin/stillfail.ps1 Uninstall", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pion-uninst-c-"));
    const outBin = join(dir, "station_uninstall_test");
    try {
      await execFileAsync(
        "cc",
        ["-Wall", "-Wextra", "-Werror", "-I", "native", "native/station_uninstall_test.c", "-o", outBin],
        { cwd: join(ROOT, "pion/app") },
      );
      const { stdout } = await execFileAsync(outBin, [], { cwd: join(ROOT, "pion/app") });
      assert.ok(stdout.includes("station_uninstall: bin/stillfail.ps1's uninstall"), `unexpected output: ${stdout}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("windowsInstallScript HandoffWhy/Fail extraction and Pion updates_station.pion UTF-8 handoff-error contract", () => {
    const script = windowsInstallScript("https://ember.test", "stable", "zh");
    const why = script.match(/^function HandoffWhy \{.*?^\}/ms)?.[0];
    const fail = script.match(/^function Fail\([^\n]+$/m)?.[0];
    assert.ok(why, "windowsInstallScript must define function HandoffWhy");
    assert.ok(fail, "windowsInstallScript must define function Fail");
    assert.ok(why.includes("handoff-error") && why.includes("UTF8"), "HandoffWhy must read handoff-error as UTF-8");
    assert.ok(fail.includes("[Console]::Error.WriteLine") && fail.includes("exit 1"), "Fail must write to stderr and exit 1");

    const pionSrc = readFileSync(join(ROOT, "pion/station-host/host_main/src/updates_station.pion"), "utf8");
    assert.ok(pionSrc.includes("[Console]::OutputEncoding = [Text.Encoding]::UTF8"));
    assert.ok(pionSrc.includes("-RedirectStandardOutput $log -RedirectStandardError $err -NoNewWindow -PassThru"));
    assert.ok(pionSrc.includes("Get-Content -LiteralPath $err -Raw -Encoding UTF8"));
    assert.ok(pionSrc.includes("Set-Content -LiteralPath (Join-Path $run 'update.exit') -Value $code -Encoding ASCII"));
  });

  test("4-way concurrent Pion station worktree creation + promotion leaves zero .tmp-* leftovers", { skip: process.platform === "win32" }, async () => {
    const bin = pionStationBin();
    const dir = mkdtempSync(join(tmpdir(), "pion-wt-conc-"));
    try {
      const { repo, gitEnv, head } = concWorktreeRepo(dir);

      const probeSrc = join(dir, "cow-probe-src");
      const probeDst = join(dir, "cow-probe-dst");
      writeFileSync(probeSrc, "probe", "utf8");
      const cpArgs = process.platform === "darwin" ? ["-c", probeSrc, probeDst] : ["--reflink=always", probeSrc, probeDst];
      const supportsCow = spawnSync("cp", cpArgs, { stdio: "ignore" }).status === 0;

      const results = await Promise.all(
        [0, 1, 2, 3].map((i) =>
          execFileAsync(bin, ["-C", repo, "worktree", "add", "--detach", join(dir, `conc-${i}`), head], {
            env: { ...gitEnv, GIT_TRACE2_EVENT: join(dir, `trace-conc-${i}.jsonl`) },
          }),
        ),
      );
      assert.equal(results.length, 4);
      for (const i of [0, 1, 2, 3]) {
        assert.equal(readFileSync(join(dir, `conc-${i}`, "file.txt"), "utf8"), "hello-conc\n");
      }
      const cowDir = join(repo, ".git", "cow");
      if (supportsCow) {
        // Prove ALL FOUR cold concurrent requests took Pion's CoW path (`git worktree add --no-checkout`)
        // and reject any request that fell back to plain `git worktree add` without `--no-checkout`.
        for (const i of [0, 1, 2, 3]) {
          const target = join(dir, `conc-${i}`);
          const tracePath = join(dir, `trace-conc-${i}.jsonl`);
          assert.equal(existsSync(tracePath), true, `missing Git Trace2 log for conc-${i}`);
          const wtStarts = readFileSync(tracePath, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event?: string; argv?: string[] })
            .filter(
              (ev) =>
                ev.event === "start" &&
                Array.isArray(ev.argv) &&
                ev.argv.includes("worktree") &&
                ev.argv.includes("add") &&
                ev.argv.includes(target),
            )
            .map((ev) => ev.argv!);
          assert.ok(wtStarts.length >= 1, `conc-${i} must record a git worktree add invocation in Trace2`);
          assert.ok(
            wtStarts.every((argv) => argv.includes("--no-checkout")),
            `conc-${i} must use Pion CoW (--no-checkout), not direct plain git worktree add: ${JSON.stringify(wtStarts)}`,
          );
        }
        assert.equal(existsSync(cowDir), true, "CoW-capable volume MUST materialize .git/cow via Pion worktree CoW");
        const entries = execFileSync("ls", ["-A", cowDir], { encoding: "utf8" }).split("\n").filter(Boolean);
        const gens = entries.filter((n) => /^[0-9a-f]{40}-[0-9a-f]{16}$/.test(n));
        assert.ok(gens.length >= 1, `expected promoted CoW generation under .git/cow, got: ${entries.join(",")}`);
        assert.equal(existsSync(join(cowDir, gens[0]!, "meta.json")), true, "promoted CoW generation must have meta.json");
        const leftovers = entries.filter((n) => n.startsWith(".tmp-"));
        assert.deepEqual(leftovers, [], "no leftover .tmp-* directories after 4-way concurrent promotion");

        // Prove concurrent promotion winner + ALL FOUR warm concurrent worktrees individually used CoW (not 1 Pion +
        // 3 git fallback) via kernel FS_IOC_FIEMAP physical extent sharing with `.git/cow/<gen>/tree/blob.bin`.
        const warmResults = await Promise.all(
          [0, 1, 2, 3].map((i) =>
            execFileAsync(bin, ["-C", repo, "worktree", "add", "--detach", join(dir, `warm-${i}`), head], { env: gitEnv }),
          ),
        );
        assert.equal(warmResults.length, 4);
        for (const i of [0, 1, 2, 3]) {
          assert.equal(readFileSync(join(dir, `warm-${i}`, "file.txt"), "utf8"), "hello-conc\n");
        }
        if (process.platform === "linux") {
          const tmplBlob = join(cowDir, gens[0]!, "tree", "blob.bin");
          const concBlobs = [0, 1, 2, 3].map((i) => join(dir, `conc-${i}`, "blob.bin"));
          const warmBlobs = [0, 1, 2, 3].map((i) => join(dir, `warm-${i}`, "blob.bin"));
          const pyFiemap = [
            "import fcntl, json, os, struct, sys",
            "def phys(p):",
            "  buf = bytearray(88)",
            "  struct.pack_into('=QQIIII', buf, 0, 0, (1<<64)-1, 1, 0, 1, 0)",
            "  fd = os.open(p, os.O_RDONLY)",
            "  try: fcntl.ioctl(fd, 0xC020660B, buf, True)",
            "  finally: os.close(fd)",
            "  _, _, _, mapped, _, _ = struct.unpack_from('=QQIIII', buf, 0)",
            "  return struct.unpack_from('=QQQ2QI3I', buf, 32)[1] if mapped >= 1 else 0",
            "print(json.dumps([phys(p) for p in sys.argv[1:]]))",
          ].join("\n");
          const allPhys = JSON.parse(
            execFileSync("python3", ["-c", pyFiemap, tmplBlob, ...concBlobs, ...warmBlobs], { encoding: "utf8" }).trim(),
          ) as number[];
          const tmplPhys = allPhys[0]!;
          const concPhys = allPhys.slice(1, 5);
          const warmPhys = allPhys.slice(5, 9);
          assert.ok(tmplPhys > 0, `expected non-zero physical extent for ${tmplBlob}, got ${tmplPhys}`);
          assert.ok(
            concPhys.some((p) => p === tmplPhys),
            `at least one cold-race winner must share promoted template extent (conc=${concPhys.join(",")}, tmpl=${tmplPhys})`,
          );
          for (const i of [0, 1, 2, 3]) {
            assert.equal(
              warmPhys[i],
              tmplPhys,
              `warm-${i}/blob.bin must share CoW physical extent with .git/cow template (got ${warmPhys[i]} vs ${tmplPhys})`,
            );
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("4-way concurrent Pion station non-CoW passthrough worktree add holds the worktree lock", { skip: process.platform === "win32" }, async () => {
    // STILLFAIL_WORKTREE_COW=0 forces native `git worktree add` on every volume, the path an ext4 /tmp takes on CI
    // runners: without the lock one add reads another's half-written `.git/worktrees/<name>/commondir` and dies.
    const bin = pionStationBin();
    const dir = mkdtempSync(join(tmpdir(), "pion-wt-pass-"));
    try {
      const { repo, gitEnv, head } = concWorktreeRepo(dir);
      const env = { ...gitEnv, STILLFAIL_WORKTREE_COW: "0" };
      const results = await Promise.all(
        [0, 1, 2, 3].map((i) => execFileAsync(bin, ["-C", repo, "worktree", "add", "--detach", join(dir, `pass-${i}`), head], { env })),
      );
      assert.equal(results.length, 4);
      const listed = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repo, env: gitEnv, encoding: "utf8" });
      for (const i of [0, 1, 2, 3]) {
        assert.equal(readFileSync(join(dir, `pass-${i}`, "file.txt"), "utf8"), "hello-conc\n");
        assert.ok(listed.includes(`worktree ${join(dir, `pass-${i}`)}\n`), `git worktree list must show pass-${i}`);
      }
      assert.equal(existsSync(join(repo, ".git", "cow")), false, "STILLFAIL_WORKTREE_COW=0 must not materialize .git/cow");
      assert.equal(existsSync(join(repo, ".git", "stillfail-worktree-add.lock")), true, "passthrough add must take the worktree lock");
      const tmps = execFileSync("ls", ["-A", dir], { encoding: "utf8" }).split("\n").filter((n) => n.startsWith(".tmp-"));
      assert.deepEqual(tmps, [], "no leftover .tmp-* entries after 4-way concurrent passthrough adds");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
