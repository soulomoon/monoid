// The station's one reader program, `stillfail-pion`: the modes it runs (`READER_MODES`, as its `--version` says
// them), how the station finds it (`pionBinary`: an explicit `STILLFAIL_PION_READER` checked and kept, forgotten when
// it is gone), and what the station's parts do when it cannot be found or started: they fail what was asked, never the
// station (no unhandled rejection), and start it again once it is there.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Effect } from "effect";
import { checkConfig } from "../src/accounts/check.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { platform } from "../src/platform/index.ts";
import { MbProcess, pionBinary, readerBinary, resetReaderSelectionStateForTest } from "../src/read/mb-reader.ts";
import { isReaderMode, READER_MODES, type ReaderMode } from "./reader-modes.ts";
import { RequestedBuilder } from "../src/read/requested-builder.ts";
import { Store } from "../src/store/store.ts";
import { retireAfterPrevious } from "../src/usage/module.ts";
import { UseIndex } from "../src/vault/use-index.ts";
import { pinnedPion } from "./pion-pinned.ts";

const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  resetReaderSelectionStateForTest();
});

function freshDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const skipPosixStubs = platform.os === "windows" ? "POSIX shell stubs are not directly spawnable without shell: true on Windows" : false;

function makeStubBinary(dir: string, name: string, jsBody: string): string {
  const scriptPath = join(dir, `${name}.mjs`);
  writeFileSync(scriptPath, jsBody, "utf8");
  const shPath = join(dir, name);
  writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, "utf8");
  chmodSync(shPath, 0o755);
  return shPath;
}

function withEnvSync<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const pion = pinnedPion();

test("READER_MODES are exactly the modes stillfail-pion --version runs, besides the launcher's forward", { skip: pion === undefined ? "no Pion reader given (native.ts run pion-reader)" : false }, () => {
  const version = execFileSync(pion!, ["--version"], { encoding: "utf8" }).trim();
  const match = / modes:([a-z0-9,-]+)$/.exec(version);
  assert.ok(match, `stillfail-pion --version says its modes: ${JSON.stringify(version)}`);
  const advertised = match[1]!.split(",");
  assert.equal(new Set(advertised).size, advertised.length, "no mode said twice");
  // (`forward` is started by the launcher, never by the station: no reader mode)
  assert.deepEqual([...advertised].sort(), [...Object.keys(READER_MODES), "forward"].sort());
});

test("every reader mode says what it does to the station, and only reader modes are modes", () => {
  const sideEffects = new Set(["read-only", "read-with-side-effects", "write-db", "write-fs", "network"]);
  for (const [mode, meta] of Object.entries(READER_MODES) as [ReaderMode, (typeof READER_MODES)[ReaderMode]][]) {
    assert.equal(isReaderMode(mode), true);
    assert.ok(sideEffects.has(meta.sideEffect), `${mode}: ${meta.sideEffect}`);
  }
  for (const notOne of ["unknown-mode", "toString", "__proto__", "forward", ""]) assert.equal(isReaderMode(notOne), false, notOne);
  // (only the footprint walk is read-only)
  assert.deepEqual(
    (Object.entries(READER_MODES) as [ReaderMode, (typeof READER_MODES)[ReaderMode]][]).filter(([, m]) => m.sideEffect === "read-only").map(([m]) => m),
    ["footprint"],
  );
});

test("pionBinary takes an explicit STILLFAIL_PION_READER only when it is an executable file, keeps it, and forgets it once gone", { skip: skipPosixStubs }, async () => {
  const dir = freshDir("pion-exec-check-");
  const nonExec = join(dir, "nonexec-pion");
  writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(nonExec, 0o644);
  const deletable = join(dir, "deletable-pion");
  writeFileSync(deletable, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(deletable, 0o755);

  withEnvSync({ STILLFAIL_PION_READER: dir }, () => {
    resetReaderSelectionStateForTest();
    assert.equal(pionBinary(), null, "a directory is no program");
    assert.throws(() => readerBinary(), /stillfail-pion\) is not built here/);
    assert.throws(() => readerBinary(), /stillfail-pion\) is not built here/);
  });
  withEnvSync({ STILLFAIL_PION_READER: nonExec }, () => {
    resetReaderSelectionStateForTest();
    assert.equal(pionBinary(), null, "a file that is not executable is no program");
  });
  withEnvSync({ STILLFAIL_PION_READER: join(dir, "missing-pion") }, () => {
    resetReaderSelectionStateForTest();
    assert.equal(pionBinary(), null, "a path where nothing is is no program");
  });
  withEnvSync({ STILLFAIL_PION_READER: deletable }, () => {
    resetReaderSelectionStateForTest();
    assert.equal(pionBinary(), deletable);
    assert.equal(readerBinary(), deletable);
    // (an explicit binary given wins over the station's)
    assert.equal(readerBinary(nonExec), nonExec);
    rmSync(deletable);
    // A found one is kept (no disk read on the hot path) until its start fails or it is forgotten.
    assert.equal(pionBinary(), deletable);
    resetReaderSelectionStateForTest();
    assert.equal(pionBinary(), null, "a kept binary gone is no program once forgotten");
    // ...and a missed one is looked for again: one put back at the same path is found at once.
    writeFileSync(deletable, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(deletable, 0o755);
    assert.equal(pionBinary(), deletable);
  });

  // A kept binary gone is forgotten when its start fails (ENOENT) and when the background wrapper started for it
  // ends 127 (nice/ionice/taskpolicy finding nothing to run).
  for (const background of [false, true]) {
    const gone = join(dir, `gone-${background}`);
    writeFileSync(gone, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(gone, 0o755);
    await withEnv({ STILLFAIL_PION_READER: gone }, async () => {
      resetReaderSelectionStateForTest();
      assert.equal(pionBinary(), gone);
      rmSync(gone);
      assert.equal(pionBinary(), gone, "kept until its start fails");
      const proc = new MbProcess(gone, ["--builder", "footprint"], { background, engine: "pion", mode: "footprint" });
      proc.on("error", () => {});
      await new Promise<void>((res) => proc.once("exit", () => res()));
      assert.equal(pionBinary(), null, `a failed ${background ? "wrapped " : ""}start forgets the kept binary`);
    });
  }
});

test("checkConfig takes any old config.json readers value, so a config written by a station that chose its reader still updates", () => {
  for (const readersValue of [
    { footprint: "not-a-valid-engine", "unknown-future-mode": "pion", packed: 123 },
    { "*": "mb" },
    "pion",
    42,
    ["footprint"],
    null,
  ]) {
    const dir = freshDir("config-readers-");
    const cfgPath = join(dir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ language: "zh", readers: readersValue }, null, 2), "utf8");
    withEnvSync({ STILLFAIL_CONFIG: cfgPath }, () => {
      const cfg = new ConfigFile(dir);
      cfg.check = checkConfig;
      const updated = cfg.update((raw) => {
        raw.language = "en";
        raw.channel = "beta";
      });
      assert.equal(updated.language, "en");
      assert.equal(updated.channel, "beta");
      assert.deepEqual(updated.readers, readersValue);
    });
  }
});

test("RequestedBuilder whose binary() throws rejects what was asked, without an unhandled rejection, and starts on the next ask", { skip: skipPosixStubs }, async () => {
  const dir = freshDir("builder-throw-");
  const stub = makeStubBinary(dir, "stub-pion", `
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line) return;
  process.stdout.write(JSON.stringify({ done: true }) + "\\n");
});
`);
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    let shouldThrow = true;
    let resolved = 0;
    const flaky = new RequestedBuilder<string>(
      {},
      {
        binary: () => {
          resolved++;
          if (shouldThrow) throw new Error("boom: reader binary unavailable");
          return stub;
        },
        args: ["--builder", "archive-marks", "--db", join(dir, "fake.db")],
      },
      "scope",
      "test throw recovery",
    );
    try {
      await assert.rejects(flaky.ready(["first"]), /boom: reader binary unavailable/);
      shouldThrow = false;
      await flaky.ready(["second"]);
      assert.equal(resolved, 2, "the binary is looked for again on the next ask");
    } finally {
      await flaky.close();
    }
    assert.deepEqual(unhandled, [], "a throwing binary() never makes an unhandled rejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("retireAfterPrevious with no reader program here resolves false instead of dying", async () => {
  const dir = freshDir("usage-retire-");
  const store = Store.open(join(dir, "station.db"), join(dir, "archive"));
  try {
    const ok = await withEnv({ STILLFAIL_PION_READER: join(dir, "no-such-pion") }, async () => {
      resetReaderSelectionStateForTest();
      return await Effect.runPromise(retireAfterPrevious(store, Promise.resolve()));
    });
    assert.equal(ok, false);
  } finally {
    resetReaderSelectionStateForTest();
    store.close();
  }
});

test("file-backed UseIndex keeps what it knows (uses, rebox settled) across its program's idle release and a new binary", { skip: skipPosixStubs }, async () => {
  resetReaderSelectionStateForTest();
  const dir = freshDir("use-index-idle-known-");
  const opsLogA = join(dir, "ops-a.log");
  const opsLogB = join(dir, "ops-b.log");
  const makeVaultRecorderStub = (name: string, tag: string, logPath: string) =>
    makeStubBinary(
      dir,
      name,
      `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line) return;
  const ask = JSON.parse(line);
  appendFileSync(${JSON.stringify(logPath)}, ask.op + "\\n");
  if (ask.op === "ready" && ask.q) {
    process.stdout.write(JSON.stringify({ answered: { id: ask.q.id, bodies: [${JSON.stringify(tag)}] } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ done: true }) + "\\n");
  }
});
`,
    );

  const stubA = makeVaultRecorderStub("vault-a", "from-a", opsLogA);
  const stubB = makeVaultRecorderStub("vault-b", "from-b", opsLogB);
  const dbPath = join(dir, "vault-idle.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE vault_requests (ws TEXT NOT NULL, id TEXT NOT NULL, status TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (ws, id));
    CREATE TABLE vault_devices (ws TEXT NOT NULL, device TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (ws, device));
  `);

  let fireIdle: (() => void) | null = null;
  let idleArmed = Promise.withResolvers<void>();
  const afterFn = (_ms: number, f: () => void) => {
    fireIdle = f;
    idleArmed.resolve();
    return () => { fireIdle = null; };
  };

  await withEnv({ STILLFAIL_PION_READER: stubA }, async () => {
    const uses = new UseIndex(db, { after: afterFn });
    try {
      // Round 1: stub A answers the read and completes uses + rebox in the background, then arms the idle timer.
      assert.deepEqual(await uses.read("ws1", "v1", null, 10), ["from-a"]);
      await idleArmed.promise;
      assert.equal(uses.running, true);
      // The idle release keeps #known = { uses: true, rebox: true } and lets stub A go.
      fireIdle!();
      assert.equal(uses.running, false);

      const opsA = readFileSync(opsLogA, "utf8").trim().split("\n").filter(Boolean);
      assert.ok(opsA.includes("uses") && opsA.includes("rebox"), `stub A must run initial uses+rebox, got ${JSON.stringify(opsA)}`);

      // Round 2: the station's binary is now stub B; it must NOT run uses or rebox again.
      process.env.STILLFAIL_PION_READER = stubB;
      idleArmed = Promise.withResolvers<void>();
      assert.deepEqual(await uses.read("ws1", "v1", null, 10), ["from-b"]);
      await idleArmed.promise;
      const opsB = readFileSync(opsLogB, "utf8").trim().split("\n").filter(Boolean);
      assert.deepEqual(opsB, ["ready"], `stub B must skip already-settled uses/rebox and only run ready, got ${JSON.stringify(opsB)}`);
    } finally {
      await uses.close();
      db.close();
    }
  });
});
