import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { type LocalStatus, routeOf, statusServer } from "../src/api/status.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Fibers } from "../src/ops/fibers.ts";
import {
  BOOTSTRAP_BODY_MOST,
  BootstrapError,
  BootstrapManager,
  type BootstrapUpdates,
  bootstrapPath,
  parseBootstrapRequest,
} from "../src/updates/bootstrap.ts";

const dirs: string[] = [];
function tempData(): string {
  const d = mkdtempSync(join(tmpdir(), "stillfail-bootstrap-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type FakeLine = {
  id: string;
  installed: boolean;
  version?: string;
  state: "idle" | "updating" | "failed";
  message?: string;
  checkedAt?: number;
  repairable?: boolean;
  unusable?: boolean;
};

function makeFakeUpdates(initial: FakeLine[], onUpdate?: (id: string) => void | Promise<void>): BootstrapUpdates & { lines: Map<string, FakeLine>; calls: string[] } {
  const lines = new Map(initial.map((l) => [l.id, { checkedAt: 1, ...l }]));
  const calls: string[] = [];
  return {
    lines,
    calls,
    get: () => [...lines.values()],
    bootstrapLines: () => [...lines.values()],
    update: async (id: string) => {
      calls.push(id);
      if (onUpdate) await onUpdate(id);
      const line = lines.get(id);
      if (line) line.state = "updating";
    },
  };
}

function unixReq(socketPath: string, method: string, path: string, body?: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method,
        path,
        headers: body !== undefined ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : undefined,
      },
      (res) => {
        let out = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { out += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("parseBootstrapRequest enforces strict schema, dedupes runtimes, and rejects disallowed runtimes", () => {
  assert.deepEqual(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude", "codex", "claude", "agy"] }), {
    revision: 1,
    accept_auto_chats: true,
    runtimes: ["claude", "codex", "agy"],
  });
  assert.deepEqual(parseBootstrapRequest({ revision: 2 }), {
    revision: 2,
    accept_auto_chats: null,
    runtimes: [],
  });
  assert.deepEqual(parseBootstrapRequest({ revision: 3, accept_auto_chats: null, runtimes: null }), {
    revision: 3,
    accept_auto_chats: null,
    runtimes: [],
  });

  const badCases: unknown[] = [
    null,
    [],
    "str",
    {},
    { revision: 0 },
    { revision: -1 },
    { revision: 1.5 },
    { revision: "1" },
    { revision: 1, extra: true },
    { revision: 1, accept_auto_chats: "yes" },
    { revision: 1, runtimes: "claude" },
    { revision: 1, runtimes: ["station"] },
    { revision: 1, runtimes: ["acp"] },
    { revision: 1, runtimes: ["nonexistent"] },
    { revision: 1, runtimes: [123] },
    { revision: 1, runtimes: Array.from({ length: 17 }, () => "claude") },
  ];
  for (const input of badCases) {
    assert.throws(() => parseBootstrapRequest(input), (err: unknown) => err instanceof BootstrapError && err.status === 400);
  }
});

test("BootstrapManager full lifecycle: idle -> applying -> ready, 0600 file, no-op on completed revision, revision bump", async () => {
  const data = tempData();
  const config = new ConfigFile(data);
  let configEvents = 0;
  config.listen(() => { configEvents++; });

  const updates = makeFakeUpdates([
    { id: "claude", installed: false, state: "idle" },
    { id: "codex", installed: true, version: "0.42.0", state: "idle" },
  ]);
  const mgr = new BootstrapManager({ data, config, updates: () => updates });

  // 1. Initial GET before any PUT -> idle
  const idle = await mgr.get();
  assert.deepEqual(idle, {
    revision: 0,
    completed_revision: 0,
    state: "idle",
    accept_auto_chats: false,
    runtimes: {},
    error: null,
  });

  // 2. First PUT: updates acceptAutoChats, triggers broadcast, persists 0600 bootstrap.json, triggers only uninstalled runtime
  const applying = await mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude", "codex"] }));
  assert.equal(config.raw().acceptAutoChats, true);
  assert.equal(configEvents, 1);
  assert.deepEqual(updates.calls, ["claude"]);
  assert.equal(applying.state, "applying");
  assert.equal(applying.revision, 1);
  assert.equal(applying.completed_revision, 0);
  assert.equal(applying.accept_auto_chats, true);
  assert.deepEqual(applying.runtimes.claude, { state: "installing", version: null, error: null });
  assert.deepEqual(applying.runtimes.codex, { state: "installed", version: "0.42.0", error: null });
  assert.equal(statSync(bootstrapPath(data)).mode & 0o777, 0o600);

  // 3. Claude finishes installing -> GET advances completed_revision to 1 and state to ready
  updates.lines.set("claude", { id: "claude", installed: true, version: "2.1.346", state: "idle", checkedAt: 1 });
  const ready = await mgr.get();
  assert.equal(ready.state, "ready");
  assert.equal(ready.revision, 1);
  assert.equal(ready.completed_revision, 1);
  assert.deepEqual(ready.runtimes.claude, { state: "installed", version: "2.1.346", error: null });
  const persisted = JSON.parse(readFileSync(bootstrapPath(data), "utf8"));
  assert.equal(persisted.completed_revision, 1);

  // 4. Customer manually disables acceptAutoChats and uninstalls claude -> same revision PUT MUST be pure no-op
  await config.updateSoon((raw) => { raw.acceptAutoChats = false; });
  updates.lines.set("claude", { id: "claude", installed: false, state: "idle", checkedAt: 1 });
  const callsBefore = updates.calls.length;
  const eventsBefore = configEvents;

  const noop = await mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude", "codex"] }));
  assert.equal(noop.state, "ready");
  assert.equal(noop.completed_revision, 1);
  assert.equal(noop.accept_auto_chats, false);
  assert.equal(config.raw().acceptAutoChats, false);
  assert.equal(configEvents, eventsBefore);
  assert.equal(updates.calls.length, callsBefore);

  // 5. Revision 2 bumps and re-applies
  const rev2 = await mgr.put(parseBootstrapRequest({ revision: 2, accept_auto_chats: true, runtimes: ["claude"] }));
  assert.equal(rev2.revision, 2);
  assert.equal(rev2.completed_revision, 1);
  assert.equal(rev2.state, "applying");
  assert.equal(config.raw().acceptAutoChats, true);
  assert.deepEqual(updates.calls, ["claude", "claude"]);
});

test("BootstrapManager restart recovery (same revision > completed_revision) never rewrites acceptAutoChats and skips failed runtimes", async () => {
  const data = tempData();
  const config = new ConfigFile(data);
  const updates1 = makeFakeUpdates([
    { id: "claude", installed: false, state: "idle" },
    { id: "codex", installed: false, state: "idle" },
  ]);
  const mgr1 = new BootstrapManager({ data, config, updates: () => updates1 });
  await mgr1.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude", "codex"] }));
  assert.equal(config.raw().acceptAutoChats, true);

  // Customer turns off acceptAutoChats before restart
  await config.updateSoon((raw) => { raw.acceptAutoChats = false; });

  // Simulate station restart with fresh BootstrapManager & Updates:
  // claude is back to idle (interrupted), codex is failed
  const updates2 = makeFakeUpdates([
    { id: "claude", installed: false, state: "idle" },
    { id: "codex", installed: false, state: "failed", message: "network error" },
  ]);
  const mgr2 = new BootstrapManager({ data, config, updates: () => updates2 });
  const retried = await mgr2.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude", "codex"] }));

  assert.equal(config.raw().acceptAutoChats, false, "must not overwrite customer acceptAutoChats on same-revision retry");
  assert.deepEqual(updates2.calls, ["claude"], "must retry idle runtime and skip already-failed runtime");
  assert.equal(retried.state, "failed");
  assert.equal(retried.error, "install_failed");
  assert.deepEqual(retried.runtimes.claude, { state: "installing", version: null, error: null });
  assert.deepEqual(retried.runtimes.codex, { state: "failed", version: null, error: "install_failed" });
});

test("BootstrapManager synchronous update refusal records fixed error code without leaking raw exception", async () => {
  const data = tempData();
  const config = new ConfigFile(data);
  const updates = makeFakeUpdates(
    [{ id: "claude", installed: false, state: "idle" }],
    (id) => { if (id === "claude") throw new Error("npm not found at /secret/path"); },
  );
  const mgr = new BootstrapManager({ data, config, updates: () => updates });

  const snap = await mgr.put(parseBootstrapRequest({ revision: 1, runtimes: ["claude"] }));
  assert.equal(snap.state, "failed");
  assert.equal(snap.error, "install_refused");
  assert.deepEqual(snap.runtimes.claude, { state: "failed", version: null, error: "install_refused" });
});

test("BootstrapManager handles updates unavailable: 503 for non-empty runtimes, ready for accept_auto_chats only", async () => {
  const data = tempData();
  const config = new ConfigFile(data);
  const mgr = new BootstrapManager({ data, config, updates: () => null });

  await assert.rejects(
    () => mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] })),
    (err: unknown) => err instanceof BootstrapError && err.status === 503 && err.message === "updates unavailable",
  );
  // Must not have mutated config.json on 503
  assert.equal(config.raw().acceptAutoChats, undefined);

  const ok = await mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: [] }));
  assert.equal(ok.state, "ready");
  assert.equal(ok.revision, 1);
  assert.equal(ok.completed_revision, 1);
  assert.equal(ok.accept_auto_chats, true);
  assert.deepEqual(ok.runtimes, {});
});

test("BootstrapManager returns 503 during cold-start updates initialization and station self-update without poisoning state", async () => {
  const data = tempData();
  const config = new ConfigFile(data);

  // 1a. Empty lines -> 503 "updates initializing", config.json and bootstrap.json untouched
  const emptyUpdates = makeFakeUpdates([]);
  const mgr = new BootstrapManager({ data, config, updates: () => emptyUpdates });
  await assert.rejects(
    () => mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] })),
    (err: unknown) => err instanceof BootstrapError && err.status === 503 && err.message === "updates initializing",
  );
  assert.equal(config.raw().acceptAutoChats, undefined);
  assert.throws(() => readFileSync(bootstrapPath(data), "utf8"));

  // 1b. Lines present but checkedAt undefined -> 503 "updates initializing"
  emptyUpdates.lines.set("station", { id: "station", installed: true, state: "idle", checkedAt: undefined });
  emptyUpdates.lines.set("claude", { id: "claude", installed: false, state: "idle", checkedAt: undefined });
  await assert.rejects(
    () => mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] })),
    (err: unknown) => err instanceof BootstrapError && err.status === 503 && err.message === "updates initializing",
  );
  assert.equal(config.raw().acceptAutoChats, undefined);
  assert.equal(emptyUpdates.calls.length, 0);

  // 2a. Station self-updating on new revision -> 503 "station update in progress", config/bootstrap untouched
  emptyUpdates.lines.set("station", { id: "station", installed: true, state: "updating", checkedAt: 1 });
  emptyUpdates.lines.set("claude", { id: "claude", installed: false, state: "idle", checkedAt: 1 });
  await assert.rejects(
    () => mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] })),
    (err: unknown) => err instanceof BootstrapError && err.status === 503 && err.message === "station update in progress",
  );
  assert.equal(config.raw().acceptAutoChats, undefined);
  assert.throws(() => readFileSync(bootstrapPath(data), "utf8"));
  assert.equal(emptyUpdates.calls.length, 0);

  // 2b. Once station is idle and checkedAt is ready, PUT rev 1 succeeds
  emptyUpdates.lines.set("station", { id: "station", installed: true, state: "idle", checkedAt: 1 });
  const r1 = await mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] }));
  assert.equal(r1.state, "applying");
  assert.equal(config.raw().acceptAutoChats, true);
  assert.deepEqual(emptyUpdates.calls, ["claude"]);

  // 3. Mid-flight restart while station is self-updating: GET returns 200 snapshot, same-rev PUT returns 503 without poisoning triggerErrors
  const mgr2 = new BootstrapManager({ data, config, updates: () => emptyUpdates });
  emptyUpdates.lines.set("station", { id: "station", installed: true, state: "updating", checkedAt: 1 });
  emptyUpdates.lines.set("claude", { id: "claude", installed: false, state: "idle", checkedAt: 1 });

  const duringSelfUpdate = await mgr2.get();
  assert.equal(duringSelfUpdate.state, "applying");
  assert.deepEqual(duringSelfUpdate.runtimes.claude, { state: "pending", version: null, error: null });

  await assert.rejects(
    () => mgr2.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] })),
    (err: unknown) => err instanceof BootstrapError && err.status === 503 && err.message === "station update in progress",
  );
  assert.equal(emptyUpdates.calls.length, 1);

  // GET when lines are uninitialized on an in-progress revision returns 503 "updates initializing"
  emptyUpdates.lines.clear();
  await assert.rejects(
    () => mgr2.get(),
    (err: unknown) => err instanceof BootstrapError && err.status === 503 && err.message === "updates initializing",
  );

  // Station returns to idle + checkedAt ready -> same-revision retry triggers claude cleanly
  emptyUpdates.lines.set("station", { id: "station", installed: true, state: "idle", checkedAt: 2 });
  emptyUpdates.lines.set("claude", { id: "claude", installed: false, state: "idle", checkedAt: 2 });
  const retried = await mgr2.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] }));
  assert.equal(retried.state, "applying");
  assert.deepEqual(emptyUpdates.calls, ["claude", "claude"]);
  assert.deepEqual(retried.runtimes.claude, { state: "installing", version: null, error: null });
});

test("BootstrapManager guards bootstrapAutoChatsRevision replay, mid-trigger station self-update race, runtime health ordering, and corrupt bootstrap.json", async () => {
  // 1. Crash after config.json write (before bootstrap.json written) + customer disables acceptAutoChats:
  //    replaying revision 1 must NOT re-enable acceptAutoChats; revision 2 does.
  const data1 = tempData();
  const cfg1 = new ConfigFile(data1);
  await cfg1.updateDurable((raw) => {
    raw.acceptAutoChats = false;
    raw.bootstrapAutoChatsRevision = 1;
  });
  const mgr1 = new BootstrapManager({ data: data1, config: cfg1, updates: () => null });
  const replay1 = await mgr1.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: [] }));
  assert.equal(replay1.state, "ready");
  assert.equal(replay1.accept_auto_chats, false);
  assert.equal(cfg1.raw().acceptAutoChats, false);

  const rev2 = await mgr1.put(parseBootstrapRequest({ revision: 2, accept_auto_chats: true, runtimes: [] }));
  assert.equal(rev2.state, "ready");
  assert.equal(rev2.accept_auto_chats, true);
  assert.equal(cfg1.raw().bootstrapAutoChatsRevision, 2);

  // 2. Mid-trigger race: preflight sees station idle, then update() fails because station flipped to updating -> 503, no trigger_errors poison
  const data2 = tempData();
  const cfg2 = new ConfigFile(data2);
  let flipBusy = true;
  const u2 = makeFakeUpdates(
    [
      { id: "station", installed: true, version: "0.1.1", state: "idle" },
      { id: "claude", installed: false, state: "idle" },
    ],
    () => {
      if (flipBusy) {
        flipBusy = false;
        u2.lines.set("station", { id: "station", installed: true, version: "0.1.1", state: "updating", checkedAt: 1 });
        throw new Error("station busy");
      }
    },
  );
  const mgr2 = new BootstrapManager({ data: data2, config: cfg2, updates: () => u2 });
  await assert.rejects(
    () => mgr2.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] })),
    (err: unknown) => err instanceof BootstrapError && err.status === 503 && err.message === "station update in progress",
  );
  u2.lines.set("station", { id: "station", installed: true, version: "0.1.1", state: "idle", checkedAt: 1 });
  const afterRace = await mgr2.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] }));
  assert.equal(afterRace.state, "applying");
  assert.deepEqual(afterRace.runtimes.claude, { state: "installing", version: null, error: null });
  u2.lines.set("claude", { id: "claude", installed: true, version: "2.1.346", state: "idle", checkedAt: 1 });
  const doneRace = await mgr2.get();
  assert.equal(doneRace.state, "ready");

  // 3. Runtime health ordering: installed=true must NOT override updating, failed, missing version, repairable=true, or unusable=true
  //    AND installed-but-unusable runtimes must NEVER trigger update() across repeated same-revision PUTs.
  const data3 = tempData();
  const cfg3 = new ConfigFile(data3);
  const u3 = makeFakeUpdates([
    { id: "claude", installed: true, version: "2.1.346", state: "updating" },
    { id: "codex", installed: true, version: "0.42.0", state: "idle", repairable: false, unusable: true },
    { id: "agy", installed: true, state: "idle" },
  ]);
  const mgr3 = new BootstrapManager({ data: data3, config: cfg3, updates: () => u3 });
  const snap3 = await mgr3.put(parseBootstrapRequest({ revision: 1, runtimes: ["claude", "codex", "agy"] }));
  assert.equal(snap3.state, "failed");
  assert.equal(snap3.completed_revision, 0);
  assert.equal(u3.calls.length, 0, "installed-but-unusable runtimes must not trigger update()");
  assert.deepEqual(snap3.runtimes.claude, { state: "installing", version: "2.1.346", error: null });
  assert.deepEqual(snap3.runtimes.codex, { state: "failed", version: "0.42.0", error: "runtime_unusable" });
  assert.deepEqual(snap3.runtimes.agy, { state: "failed", version: null, error: "runtime_unusable" });

  // Repeated same-revision PUTs must still trigger 0 update() calls
  const snap3Again = await mgr3.put(parseBootstrapRequest({ revision: 1, runtimes: ["claude", "codex", "agy"] }));
  assert.equal(snap3Again.state, "failed");
  assert.equal(snap3Again.completed_revision, 0);
  assert.equal(u3.calls.length, 0, "repeated same-revision PUT must keep trigger count at 0");

  // installed=true + state=failed -> install_failed
  u3.lines.set("claude", { id: "claude", installed: true, version: "2.1.346", state: "failed", message: "raw stderr", checkedAt: 1 });
  const snap3b = await mgr3.get();
  assert.deepEqual(snap3b.runtimes.claude, { state: "failed", version: "2.1.346", error: "install_failed" });

  // 4. Corrupt / invalid bootstrap.json returns 500 without clobbering the file
  const data4 = tempData();
  const cfg4 = new ConfigFile(data4);
  const mgr4 = new BootstrapManager({ data: data4, config: cfg4, updates: () => null });
  const badJson = "{\"revision\":1,\"completed_revision\":2,\"accept_auto_chats\":null,\"runtimes\":[]}\n";
  const { writeFileSync } = await import("node:fs");
  writeFileSync(bootstrapPath(data4), badJson, { mode: 0o600 });
  await assert.rejects(
    () => mgr4.get(),
    (err: unknown) => err instanceof BootstrapError && err.status === 500 && err.message === "invalid bootstrap state",
  );
  assert.equal(readFileSync(bootstrapPath(data4), "utf8"), badJson, "corrupt bootstrap.json must never be overwritten");
});

test("BootstrapManager concurrent manual updateDurable(acceptAutoChats=false) wins over in-flight bootstrap write", async () => {
  const data = tempData();
  const config = new ConfigFile(data);
  const seen: boolean[] = [];
  config.listen((raw) => { seen.push(raw?.acceptAutoChats === true); });

  let enterBarrier!: () => void;
  const entered = new Promise<void>((r) => { enterBarrier = r; });

  const origDurable = config.updateDurable.bind(config);
  let signaled = false;
  config.updateDurable = (edit) => {
    const p = origDurable(edit);
    if (!signaled) {
      signaled = true;
      enterBarrier();
    }
    return p;
  };

  const mgr = new BootstrapManager({ data, config, updates: () => null });
  const pBoot = mgr.put(parseBootstrapRequest({ revision: 1, accept_auto_chats: true, runtimes: [] }));
  await entered;
  // Bootstrap's updateDurable is now in-flight writing to disk; manual disable arrives concurrently.
  const pManual = origDurable((raw) => { raw.acceptAutoChats = false; });
  await Promise.all([pBoot, pManual]);

  const disk = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
  assert.equal(disk.acceptAutoChats, false, "manual disable must win on disk");
  assert.equal(config.raw().acceptAutoChats, false, "manual disable must win in memory");
  assert.equal(seen.at(-1), false, "final listener event must report false");
});

test("Unix status.sock blackbox HTTP serves GET/PUT /v1/bootstrap with 400, 413, 503, and 404", async () => {
  assert.equal(routeOf("GET", "/v1/bootstrap"), "bootstrapGet");
  assert.equal(routeOf("PUT", "/v1/bootstrap"), "bootstrapPut");
  assert.equal(routeOf("POST", "/v1/bootstrap"), null);

  const data = tempData();
  const sockPath = join(data, "status.sock");
  const config = new ConfigFile(data);
  let updatesRef: BootstrapUpdates | null = makeFakeUpdates([{ id: "claude", installed: true, version: "2.1.346", state: "idle" }]);
  const mgr = new BootstrapManager({ data, config, updates: () => updatesRef });
  const fibers = new Fibers("bootstrap-test");
  const dummyStatus = (): LocalStatus => ({
    version: "0.1.0",
    enrolled: false,
    origin: null,
    workspace: null,
    workspaceName: null,
    station: null,
    reached: false,
    agents: { busy: 0, warm: 0, total: 0 },
    waiting: 0,
    tasks: [],
  });
  let sideRef: BootstrapManager | null = mgr;
  const srv = statusServer(dummyStatus, () => () => {}, fibers, () => null, () => sideRef);
  await new Promise<void>((resolve) => srv.server.listen(sockPath, resolve));
  try {
    // 503 takes precedence over 413/400 when side is unavailable (starting/handover)
    sideRef = null;
    const rStart503 = await unixReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, pad: "x".repeat(BOOTSTRAP_BODY_MOST + 100) }));
    assert.equal(rStart503.status, 503);
    sideRef = mgr;

    // GET idle
    const r0 = await unixReq(sockPath, "GET", "/v1/bootstrap");
    assert.equal(r0.status, 200);
    assert.equal(JSON.parse(r0.body).state, "idle");

    // 400 unknown field
    const r400 = await unixReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, bogus: 1 }));
    assert.equal(r400.status, 400);

    // 413 > 16 KiB
    const huge = JSON.stringify({ revision: 1, pad: "x".repeat(BOOTSTRAP_BODY_MOST + 100) });
    const r413 = await unixReq(sockPath, "PUT", "/v1/bootstrap", huge);
    assert.equal(r413.status, 413);

    // 404 POST
    const r404 = await unixReq(sockPath, "POST", "/v1/bootstrap", "{}");
    assert.equal(r404.status, 404);

    // 200 PUT -> ready immediately since claude is already installed
    const r200 = await unixReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 1, accept_auto_chats: true, runtimes: ["claude"] }));
    assert.equal(r200.status, 200);
    const snap = JSON.parse(r200.body);
    assert.equal(snap.state, "ready");
    assert.equal(snap.revision, 1);
    assert.equal(snap.completed_revision, 1);
    assert.equal(snap.accept_auto_chats, true);
    assert.deepEqual(snap.runtimes.claude, { state: "installed", version: "2.1.346", error: null });

    // 503 when updates unavailable on new revision with runtimes
    updatesRef = null;
    const r503 = await unixReq(sockPath, "PUT", "/v1/bootstrap", JSON.stringify({ revision: 2, runtimes: ["codex"] }));
    assert.equal(r503.status, 503);
  } finally {
    srv.close();
    await fibers.close();
  }
});
