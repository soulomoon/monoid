// The Colab sandboxes' pool (assets/agents/colab-sandbox.mjs): PlaintextKeyring sync from native Profiles
// (`homes/<id>/colab-auth.json`), which VM a task gets, which account starts a new one, waiting when none can,
// stopping idle ones, and the one ssh connection a task's ssh share (no `colab ssh --proxy-mode` each, which Colab
// refuses with 429 when asked a few times in seconds). Colab itself is a stand-in here (its CLI's answers: READY, 412 past 3 VMs/GPU, 503 when
// Google has none); the clock is the test's.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
// @ts-expect-error: a plain .mjs of the station's assets
import { CLI, KEEP_WARM_MS, MUX_PERSIST_S, MUX_RETRY_MS, PER_ACCOUNT, PYTHON_CANDIDATES, REFUSED_MS, acquire, cliHomeOf, controlPathOf, ensureCli, ensureControlMaster, markNodeReady, reap, release, sshTo, syncKeyring } from "../assets/agents/colab-sandbox.mjs";

type Account = { id: string; authFile: string };
type Call = { account: string; vm: string | null; args: string[] };
type Run = { cmd: string; args: string[]; opts: { stdio?: unknown } };

/// A stand-in Colab: each account holds VMs up to its limit (`limits`, else PER_ACCOUNT); `unavailable`: Google has
/// none of a GPU free; `masters`: what each start of a master ssh connection gets ("ok", or what ssh's log then says).
/// The clock moves only as the pool sleeps (or the test says).
function fakeColab(o: { limits?: Record<string, number>; unavailable?: string[]; serverEndpoints?: Record<string, string[]>; masters?: string[] } = {}) {
  let clock = 1_000_000;
  const held = new Map<string, { account: string; gpu: string }>();
  const calls: Call[] = [];
  const runs: Run[] = [];
  const sleeps: number[] = [];
  const masters = [...(o.masters ?? [])];
  let masterAlive = false;
  const io = {
    now: () => clock,
    sleep: (ms: number) => { sleeps.push(ms); clock += ms; },
    // ssh: `-O check` / `-O exit` on the master's socket, `-M` starting one.
    run: (cmd: string, args: string[], opts: { stdio?: unknown }) => {
      runs.push({ cmd, args, opts });
      const sock = args[args.indexOf("-S") + 1] ?? "";
      if (args[0] === "-O" && args[1] === "check") return { status: masterAlive ? 0 : 255 };
      if (args[0] === "-O" && args[1] === "exit") { masterAlive = false; return { status: 0 }; }
      if (args[0] === "-M") {
        const outcome = masters.shift() ?? "ok";
        if (outcome === "ok") {
          masterAlive = true;
          writeFileSync(args.find((a) => a.startsWith("ControlPath="))!.slice("ControlPath=".length), "");
          return { status: 0 };
        }
        writeFileSync(args[args.indexOf("-E") + 1]!, outcome);
        return { status: 255 };
      }
      return { status: sock === "" ? 1 : 255 };
    },
    alive: (pid: number) => pid === process.pid,
    colab: (account: Account, vm: string | null, args: string[]) => {
      calls.push({ account: account.id, vm, args });
      if (args[0] === "new") {
        const gpu = args[args.indexOf("--gpu") + 1]!;
        if (o.unavailable?.includes(gpu)) return { code: 1, out: "503 Server Error: Service Unavailable" };
        const mine = [...held.values()].filter((h) => h.account === account.id && h.gpu === gpu).length;
        if (mine >= (o.limits?.[account.id] ?? PER_ACCOUNT)) return { code: 1, out: "[colab] Allocation refused (precondition failed)." };
        held.set(vm!, { account: account.id, gpu });
        return { code: 0, out: `[colab] Creating session '${vm}'...\n[colab] Session READY.\n` };
      }
      if (args[0] === "stop") {
        held.delete(vm!);
        return { code: 0, out: "[colab] Session terminated.\n" };
      }
      if (args[0] === "sessions") {
        const eps = o.serverEndpoints?.[account.id] ?? [];
        if (eps.length === 0) return { code: 0, out: "[colab] No active sessions found on server.\n" };
        return { code: 0, out: eps.map((ep, i) => `[${i}] ${ep} | READY`).join("\n") + "\n" };
      }
      return { code: 1, out: "unknown" };
    },
  };
  return { io, held, calls, runs, sleeps, setMasterAlive: (alive: boolean) => { masterAlive = alive; }, advance: (ms: number) => { clock += ms; } };
}

let pool = "";
let homesDir = "";

function makeAccounts(...ids: string[]): Account[] {
  return ids.map((id) => {
    const dir = join(homesDir, id);
    mkdirSync(dir, { recursive: true });
    const authFile = join(dir, "colab-auth.json");
    writeFileSync(authFile, JSON.stringify({ token: `tok-${id}`, refresh_token: `ref-${id}` }));
    return { id, authFile };
  });
}

const state = () => JSON.parse(readFileSync(join(pool, "state.json"), "utf8"));

describe("Colab sandboxes' pool", () => {
  beforeEach(() => {
    pool = mkdtempSync(join(tmpdir(), "colab-pool-"));
    homesDir = mkdtempSync(join(tmpdir(), "colab-homes-"));
  });
  afterEach(() => {
    // Master sockets live outside the pool (controlPathOf): those the tests made.
    let vms: string[] = [];
    try { vms = Object.keys(state().vms); } catch {}
    for (const vm of [...vms, "g4-11111111"]) rmSync(controlPathOf(pool, vm), { force: true });
    rmSync(pool, { recursive: true, force: true });
    rmSync(homesDir, { recursive: true, force: true });
  });

  test("syncKeyring seeds PlaintextKeyring from homes/<id>/colab-auth.json, skips when unchanged, and re-syncs on mtime or size change", () => {
    const [acct] = makeAccounts("p1");
    const runs: { cmd: string; args: string[]; home: string; backend: string }[] = [];
    const fakeRun = (cmd: string, args: string[], opts: { env: Record<string, string> }) => {
      runs.push({ cmd, args, home: opts.env.HOME ?? "", backend: opts.env.PYTHON_KEYRING_BACKEND ?? "" });
      return { status: 0, stdout: "", stderr: "" };
    };
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), true);
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.cmd, "/fake/python");
    assert.equal(runs[0]!.args[2], acct.authFile);
    assert.equal(runs[0]!.home, cliHomeOf(pool, "p1"));
    assert.equal(runs[0]!.backend, "keyrings.alt.file.PlaintextKeyring");

    // Unchanged mtimeMs and size: no re-seed.
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), false);
    assert.equal(runs.length, 1);

    // Size changes: re-seeds.
    writeFileSync(acct.authFile, JSON.stringify({ token: "tok-p1-longer", refresh_token: "ref-p1" }));
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), true);
    assert.equal(runs.length, 2);

    // Same size, mtime changes: re-seeds.
    const future = new Date(Date.now() + 60_000);
    utimesSync(acct.authFile, future, future);
    assert.equal(syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }), true);
    assert.equal(runs.length, 3);
  });

  test("syncKeyring reports spawn error when the venv interpreter cannot be launched (such as a dangling symlink)", () => {
    const [acct] = makeAccounts("p1");
    const enoent = Object.assign(new Error("spawnSync /fake/python ENOENT"), { code: "ENOENT" });
    const fakeRun = () => ({ status: null, stdout: null, stderr: null, error: enoent });
    assert.throws(
      () => syncKeyring(pool, acct, { python: "/fake/python", run: fakeRun }),
      /failed to sync Colab keyring for p1: spawnSync \/fake\/python ENOENT/,
    );
  });

  test("ensureCli pins google-colab-cli 0.8.1, probes python3.14, skips healthy venvs, and rebuilds dangling or outdated venvs", () => {
    assert.equal(CLI, "google-colab-cli==0.8.1");
    assert.equal(PYTHON_CANDIDATES[0], "python3.14");

    const { io } = fakeColab();
    const binDir = join(pool, "venv", "bin");
    const calls: { cmd: string; args: string[] }[] = [];
    let checkStatus = 0;

    const fakeRun = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      if (cmd === join(binDir, "python") && args[0] === "-c") return { status: checkStatus };
      if (cmd === "python3.14" && args[0] === "-c") return { status: 0 };
      if (cmd === "python3.14" && args[0] === "-m" && args[1] === "venv") {
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, "python"), "");
        return { status: 0 };
      }
      if (cmd === join(binDir, "pip") && args[0] === "install") {
        writeFileSync(join(binDir, "colab"), "");
        return { status: 0 };
      }
      return { status: 1 };
    };

    // Fresh pool: installs with python3.14 and CLI + keyrings.alt.
    assert.equal(ensureCli(pool, { io, run: fakeRun }), true);
    assert.ok(calls.some((c) => c.cmd === "python3.14" && c.args[1] === "venv"));
    assert.ok(calls.some((c) => c.cmd === join(binDir, "pip") && c.args.includes(CLI) && c.args.includes("keyrings.alt")));
    assert.equal(existsSync(join(pool, "venv.lock")), false);

    // Healthy venv on matching version: no rebuild.
    calls.length = 0;
    assert.equal(ensureCli(pool, { io, run: fakeRun }), false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.cmd, join(binDir, "python"));

    // Outdated CLI version (e.g. 0.8.0): rebuilds to 0.8.1.
    calls.length = 0;
    checkStatus = 1;
    assert.equal(ensureCli(pool, { io, run: fakeRun }), true);
    assert.ok(calls.some((c) => c.cmd === join(binDir, "pip") && c.args.includes(CLI)));

    // Dangling python symlink while colab script still exists (after Homebrew prunes Python): rebuilds.
    calls.length = 0;
    checkStatus = 0;
    rmSync(join(binDir, "python"), { force: true });
    symlinkSync(join(pool, "missing-python"), join(binDir, "python"));
    assert.equal(ensureCli(pool, { io, run: fakeRun }), true);
    assert.ok(calls.some((c) => c.cmd === "python3.14" && c.args[1] === "venv"));
    assert.equal(existsSync(join(pool, "venv.lock")), false);

    // Missing Python >= 3.10 fails cleanly and releases lock.
    calls.length = 0;
    checkStatus = 1;
    assert.throws(
      () => ensureCli(pool, { io, pythons: ["python3.14"], run: () => ({ status: 1 }) }),
      /Python 3\.10 or newer/,
    );
    assert.equal(existsSync(join(pool, "venv.lock")), false);
  });

  test("no account available: the task fails telling the user to add one in Settings → Profiles → Google Colab", () => {
    const { io } = fakeColab();
    assert.throws(() => acquire(pool, "G4", "s1", [], io), /Settings → Profiles.*Google Colab/);
  });

  test("a chat's next task gets the VM its last one left; another chat's task gets a VM of its own while that one is held", () => {
    const accts = makeAccounts("a");
    const { io, calls } = fakeColab();
    const first = acquire(pool, "G4", "s1", accts, io);
    assert.equal(first.account, "a");
    release(pool, first.vm, io);
    const again = acquire(pool, "G4", "s1", accts, io);
    assert.equal(again.vm, first.vm);
    const other = acquire(pool, "G4", "s2", accts, io);
    assert.notEqual(other.vm, first.vm);
    assert.equal(calls.filter((c) => c.args[0] === "new").length, 2);
  });

  test("the chat's workspace is written with it each time a task takes a VM, new or warm (none: \"\")", () => {
    const accts = makeAccounts("a");
    const { io } = fakeColab();
    const first = acquire(pool, "G4", "s1", accts, io, undefined, "ws-a");
    assert.equal(state().vms[first.vm].ws, "ws-a");
    release(pool, first.vm, io);
    const other = acquire(pool, "G4", "st:s2", accts, io, undefined, "ws-b");
    assert.equal(other.vm, first.vm);
    assert.equal(state().vms[first.vm].chat, "st:s2");
    assert.equal(state().vms[first.vm].ws, "ws-b");
    release(pool, other.vm, io);
    acquire(pool, "G4", "s3", accts, io);
    assert.equal(state().vms[first.vm].ws, "");
  });

  test("a new VM goes to the account holding fewest; one at its limit (412) is passed over for REFUSED_MS", () => {
    const accts = makeAccounts("b", "a"); // unsorted input is sorted by id
    const { io, held } = fakeColab({ limits: { a: 1 } });
    const vms = [
      acquire(pool, "G4", "s1", accts, io),
      acquire(pool, "G4", "s2", accts, io),
      acquire(pool, "G4", "s3", accts, io),
    ];
    // a, b, then a again (fewest held): refused there (412), so b.
    assert.deepEqual(vms.map((v) => v.account), ["a", "b", "b"]);
    assert.deepEqual([...held.values()].map((h) => h.account).sort(), ["a", "b", "b"]);
    assert.ok(state().refused["a:G4"] > 0);
  });

  test("per-account 3 VM/GPU cap: 4th concurrent task waits and fails after waitMs, releasing its queue slot", () => {
    const accts = makeAccounts("a");
    const { io } = fakeColab();
    for (let i = 0; i < PER_ACCOUNT; i++) acquire(pool, "G4", `s${i}`, accts, io);
    assert.throws(() => acquire(pool, "G4", "s-wait", accts, io, 10 * 60_000), /no G4 VM came free in 10 minutes/);
    assert.deepEqual(state().queue, []);
  });

  test("Google has none of a GPU (503): the account is tried again after REFUSED_MS, not at once", () => {
    const accts = makeAccounts("a");
    const { io, calls } = fakeColab({ unavailable: ["H100"] });
    assert.throws(() => acquire(pool, "H100", "s1", accts, io, REFUSED_MS * 3), /no H100 VM came free/);
    const tries = calls.filter((c) => c.args[0] === "new").length;
    assert.ok(tries >= 3 && tries <= 4, `tried ${tries} times`);
  });

  test("a VM no task holds is stopped KEEP_WARM_MS after its last task; one held is not; gone VMs are forgotten", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const held = acquire(pool, "G4", "s1", accts, fake.io);
    const free = acquire(pool, "G4", "s2", accts, fake.io);
    release(pool, free.vm, fake.io);
    // Write a vm record for another idle VM whose endpoint is gone from Colab server.
    const gone = acquire(pool, "L4", "s3", accts, fake.io);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(join(pool, "vms", `${gone.vm}.json`), JSON.stringify({ [gone.vm]: { endpoint: "m-gone" } }));
    release(pool, gone.vm, fake.io);

    fake.advance(KEEP_WARM_MS - 1);
    assert.deepEqual(reap(pool, accts, fake.io), []);
    // `gone` was not idle past KEEP_WARM_MS yet, but server `sessions` didn't list `m-gone`, so it was forgotten.
    assert.equal(state().vms[gone.vm], undefined);

    fake.advance(2);
    assert.deepEqual(reap(pool, accts, fake.io), [free.vm]);
    assert.deepEqual([...fake.held.keys()].sort(), [gone.vm, held.vm].sort());
    assert.deepEqual(Object.keys(state().vms), [held.vm]);
  });

  test("reap retains expired local VM state and file when credentials are temporarily missing, then stops and cleans up once credentials return", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const vm = acquire(pool, "G4", "s-missing-cred", accts, fake.io);
    const vmPath = join(pool, "vms", `${vm.vm}.json`);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(vmPath, JSON.stringify({ [vm.vm]: { endpoint: "m-1" } }));
    release(pool, vm.vm, fake.io);
    fake.advance(KEEP_WARM_MS + 10);

    // Round 1: credentials temporarily absent -> 0 stop calls, 0 false stopped, local VM file & state preserved.
    assert.deepEqual(reap(pool, [], fake.io), []);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop").length, 0);
    assert.equal(existsSync(vmPath), true, "VM record file must be preserved while credentials are missing");
    assert.equal(state().vms[vm.vm]?.state, "ready", "VM state must remain ready for next round retry");

    // Round 2: credentials restored -> real stop invoked and local VM file/state cleaned up.
    assert.deepEqual(reap(pool, accts, fake.io), [vm.vm]);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop" && c.args[2] === vm.vm).length, 1);
    assert.equal(existsSync(vmPath), false, "VM record file removed after confirmed stop");
    assert.equal(state().vms[vm.vm], undefined, "VM removed from state after confirmed stop");
  });

  test("reap restores retryable state when stop throws ENOENT or returns non-zero, then stops on the next round", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: ["m-retry"] } });
    const vm = acquire(pool, "G4", "s-stop-fail", accts, fake.io);
    const vmPath = join(pool, "vms", `${vm.vm}.json`);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(vmPath, JSON.stringify({ [vm.vm]: { endpoint: "m-retry" } }));
    release(pool, vm.vm, fake.io);
    fake.advance(KEEP_WARM_MS + 10);

    // Round 1a: stop throws ENOENT (credentials disappeared after enumeration) -> state restored to ready, VM retained.
    const origColab = fake.io.colab;
    let mode: "throw" | "fail" | "ok" = "throw";
    fake.io.colab = (account: Account, name: string | null, args: string[]) => {
      if (args[0] === "stop" && mode === "throw") {
        const err = Object.assign(new Error("ENOENT: colab-auth.json"), { code: "ENOENT" });
        throw err;
      }
      if (args[0] === "stop" && mode === "fail") {
        fake.calls.push({ account: account.id, vm: name, args });
        return { code: 1, out: "DNS lookup failed: host not found" };
      }
      return origColab(account, name, args);
    };
    assert.deepEqual(reap(pool, accts, fake.io), []);
    assert.equal(existsSync(vmPath), true, "VM record file preserved after ENOENT throw");
    assert.equal(state().vms[vm.vm]?.state, "ready", "VM state restored to ready after ENOENT throw");

    // Round 1b: stop returns non-zero transient error -> state restored to ready, VM retained.
    mode = "fail";
    assert.deepEqual(reap(pool, accts, fake.io), []);
    assert.equal(existsSync(vmPath), true, "VM record file preserved after non-zero stop");
    assert.equal(state().vms[vm.vm]?.state, "ready", "VM state restored to ready after non-zero stop");

    // Round 2: stop succeeds -> VM stopped and local state/file cleaned up.
    mode = "ok";
    assert.deepEqual(reap(pool, accts, fake.io), [vm.vm]);
    assert.equal(existsSync(vmPath), false, "VM record file removed after confirmed stop");
    assert.equal(state().vms[vm.vm], undefined, "VM removed from state after confirmed stop");
  });

  test("reap retains dead-starting VM with vm file when account credentials are missing, then stops once credentials return", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const vm = "g4-deadcred";
    const vmPath = join(pool, "vms", `${vm}.json`);
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(vmPath, JSON.stringify({ [vm]: { endpoint: "m-dead" } }));
    writeFileSync(join(pool, "state.json"), JSON.stringify({
      vms: { [vm]: { account: "a", gpu: "G4", state: "starting", holder: 99999999, chat: "s-dead", used: 0 } },
      queue: [],
      refused: {},
    }));

    // Round 1: credentials missing -> dead-starting VM with vmFile is NOT stopped or deleted.
    assert.deepEqual(reap(pool, [], fake.io), []);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop").length, 0);
    assert.equal(existsSync(vmPath), true, "dead-starting VM file preserved while credentials are missing");
    assert.equal(state().vms[vm]?.state, "starting", "dead-starting VM state preserved for retry");

    // Round 2: credentials return -> dead-starting VM is stopped and cleaned up.
    assert.deepEqual(reap(pool, accts, fake.io), [vm]);
    assert.equal(fake.calls.filter((c) => c.args[0] === "stop" && c.args[2] === vm).length, 1);
    assert.equal(existsSync(vmPath), false, "dead-starting VM file removed after confirmed stop");
    assert.equal(state().vms[vm], undefined, "dead-starting VM removed from state after confirmed stop");
  });
  test("a master connection's socket path stays short however long the pool's path, and differs by pool", () => {
    const longPool = join(pool, "x".repeat(160));
    const sock = controlPathOf(longPool, "a100-12345678");
    assert.ok(Buffer.byteLength(sock) < 90, `${sock}: ${Buffer.byteLength(sock)} bytes`);
    assert.ok(sock.endsWith("-a100-12345678.sock"));
    assert.notEqual(controlPathOf(join(pool, "other"), "a100-12345678"), sock);
    assert.equal(dirname(controlPathOf(join(pool, "other"), "a100-12345678")), dirname(sock));
  });

  test("ssh goes through the master connection when there is one, else on its own through `colab ssh --proxy-mode`", () => {
    const sock = controlPathOf(pool, "g4-11111111");
    const shared = sshTo(pool, "g4-11111111", "a", sock);
    assert.ok(shared.includes("ControlMaster=no"));
    assert.ok(shared.includes(`ControlPath=${sock}`));
    // Should the master be gone, ssh connects by itself: the proxy stays.
    assert.ok(shared.some((a: string) => a.startsWith("ProxyCommand=") && a.includes("'--proxy-mode'")));
    const alone = sshTo(pool, "g4-11111111", "a");
    assert.ok(!alone.some((a: string) => a.startsWith("Control")));
    assert.ok(alone.some((a: string) => a.startsWith("ProxyCommand=")));
    assert.equal(alone.at(-1), "root@colab-runtime");

    // Windows: no master (its OpenSSH has none), nothing run.
    const fake = fakeColab();
    assert.equal(ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "win32" }), null);
    assert.deepEqual(fake.runs, []);
  });

  test("a task's master connection is started once with none of the job's pipes, and reused while alive", () => {
    const fake = fakeColab();
    const sock = ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "linux" });
    assert.equal(sock, controlPathOf(pool, "g4-11111111"));
    const starts = fake.runs.filter((r) => r.args[0] === "-M");
    assert.equal(starts.length, 1);
    const start = starts[0]!;
    // stdout and stderr here are the job's pipes: a master outliving the task must not hold them.
    assert.deepEqual(start.opts.stdio, ["ignore", "ignore", "ignore"]);
    const errFile = start.args[start.args.indexOf("-E") + 1]!;
    for (const o of ["ControlMaster=yes", `ControlPath=${sock}`, `ControlPersist=${MUX_PERSIST_S}`]) assert.ok(start.args.includes(o), o);
    assert.ok(start.args.includes("-N") && start.args.includes("-f"));
    // The proxy's own errors (Colab's 429) go to the same file, not to the job.
    const proxy = start.args.find((a) => a.startsWith("ProxyCommand="))!;
    assert.ok(proxy.endsWith(` 2>>'${errFile}'`), proxy);
    assert.ok(fake.runs.every((r) => JSON.stringify(r.opts.stdio) === JSON.stringify(["ignore", "ignore", "ignore"])));
    assert.equal(existsSync(errFile), false);

    // Alive: the next ssh (the results brought back, the chat's next task) start no other.
    fake.runs.length = 0;
    assert.equal(ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "linux" }), sock);
    assert.deepEqual(fake.runs.map((r) => r.args.slice(0, 2)), [["-O", "check"]]);

    // Gone (ControlPersist past, the VM's connection broken): started again, its stale socket removed first.
    fake.setMasterAlive(false);
    fake.runs.length = 0;
    assert.equal(ensureControlMaster(pool, "g4-11111111", "a", fake.io, { platform: "linux" }), sock);
    assert.equal(fake.runs.filter((r) => r.args[0] === "-M").length, 1);
  });

  test("Colab refusing the connection (429) is waited out MUX_RETRY_MS, then the task fails saying so; other errors fail at once", () => {
    const vm = "g4-11111111";
    const fine = fakeColab({ masters: ["[colab] 429 Too Many Requests", "kex_exchange_identification: Connection closed by remote host", "ok"] });
    assert.equal(ensureControlMaster(pool, vm, "a", fine.io, { platform: "linux" }), controlPathOf(pool, vm));
    assert.deepEqual(fine.sleeps, MUX_RETRY_MS);
    assert.equal(fine.runs.filter((r) => r.args[0] === "-M").length, 3);
    rmSync(controlPathOf(pool, vm), { force: true });

    const limited = fakeColab({ masters: ["429 Too Many Requests", "429 Too Many Requests", "429 Too Many Requests", "ok"] });
    assert.throws(() => ensureControlMaster(pool, vm, "a", limited.io, { platform: "linux" }), /Colab VM g4-11111111 \(tried 3 times\): 429 Too Many Requests; start the task again/);
    assert.deepEqual(limited.sleeps, MUX_RETRY_MS);
    assert.equal(existsSync(`${controlPathOf(pool, vm)}.err`), false);

    const tlsEof = fakeColab({
      masters: [
        "[colab] WebSocket connection failed: [SSL: UNEXPECTED_EOF_WHILE_READING] EOF occurred in violation of protocol",
        "ok",
      ],
    });
    assert.equal(ensureControlMaster(pool, vm, "a", tlsEof.io, { platform: "linux" }), controlPathOf(pool, vm));
    assert.deepEqual(tlsEof.sleeps, [MUX_RETRY_MS[0]]);
    rmSync(controlPathOf(pool, vm), { force: true });

    const denied = fakeColab({ masters: ["root@colab-runtime: Permission denied (publickey)."] });
    assert.throws(() => ensureControlMaster(pool, vm, "a", denied.io, { platform: "linux" }), /tried 1 times\): root@colab-runtime: Permission denied/);
    assert.deepEqual(denied.sleeps, []);

    const forbidden = fakeColab({ masters: ["[colab] WebSocket connection failed: server rejected WebSocket connection: HTTP 403"] });
    assert.throws(() => ensureControlMaster(pool, vm, "a", forbidden.io, { platform: "linux" }), /tried 1 times\): .*HTTP 403/);
    assert.deepEqual(forbidden.sleeps, []);
  });

  test("a VM whose task died while starting it is stopped when Colab made it, forgotten when not", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const dead = 2 ** 30;
    mkdirSync(pool, { recursive: true });
    const starting = { account: "a", gpu: "G4", state: "starting", holder: dead, chat: "s1", used: 1, started: 1 };
    writeFileSync(join(pool, "state.json"), JSON.stringify({ vms: { "g4-dead0001": starting, "g4-dead0002": starting }, queue: [], refused: {} }));
    mkdirSync(join(pool, "vms"), { recursive: true });
    writeFileSync(join(pool, "vms", "g4-dead0001.json"), JSON.stringify({ "g4-dead0001": { endpoint: "m-1" } }));

    assert.deepEqual(reap(pool, accts, fake.io), ["g4-dead0001"]);
    assert.deepEqual(fake.calls.filter((c) => c.args[0] === "stop"), [{ account: "a", vm: "g4-dead0001", args: ["stop", "-s", "g4-dead0001"] }]);
    assert.equal(existsSync(join(pool, "vms", "g4-dead0001.json")), false);
    assert.deepEqual(state().vms, {});
  });

  test("stopping an idle VM closes its master connection", () => {
    const accts = makeAccounts("a");
    const fake = fakeColab({ serverEndpoints: { a: [] } });
    const { vm } = acquire(pool, "G4", "s1", accts, fake.io);
    const sock = ensureControlMaster(pool, vm, "a", fake.io, { platform: "linux" });
    assert.ok(existsSync(sock));
    release(pool, vm, fake.io);
    fake.advance(KEEP_WARM_MS + 1);
    fake.runs.length = 0;
    assert.deepEqual(reap(pool, accts, fake.io), [vm]);
    assert.deepEqual(fake.runs.map((r) => r.args.slice(0, 3)), [["-O", "exit", "-S"]]);
    assert.equal(fake.runs[0]!.args[3], sock);
    assert.equal(existsSync(sock), false);
  });

  test("a warm VM that has Node is not asked again", () => {
    const accts = makeAccounts("a");
    const { io } = fakeColab();
    const first = acquire(pool, "G4", "s1", accts, io);
    assert.equal(first.nodeReady, undefined);
    markNodeReady(pool, first.vm, io);
    release(pool, first.vm, io);
    const again = acquire(pool, "G4", "s1", accts, io);
    assert.equal(again.vm, first.vm);
    assert.equal(again.nodeReady, true);
  });
});
