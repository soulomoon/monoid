// still.fail's desktop app's (Electron's) data directory taken whole by the Pion core, macOS alone: a userData made as
// that app and its TypeScript core leave it (`sealed/` with the lock's signing seed and the vault's box key sealed by
// Electron's safeStorage, `core/accounts`, `core/databases/account-<sub>.db` made by `client/core-ts`'s own
// `schema.ts` `migrate` with a draft, a workspace's pref and the account's documents in it), opened by the native
// `core_runtime` (`packages/core_runtime/native/core_runtime_electron_e2e.m`: `core_secure_apple.m` as an app links it,
// the Keychain in memory, the Safe Storage password given) on the real Rust shell:
//   1. `core_secure_apple.m` opens `sealed/lock-signer` (`user: false`) as the core reads this device's keys at start
//      and keeps it in the Keychain again, the same seed; `sealed/vault-box` (`user: true`) opens to the same box key
//      as the person's (`kept_get`, nobody asked) and is kept there too; a key the desktop app never sealed is none;
//   2. the account is the one the file names, signed in; the draft, the pref and the documents the TypeScript core
//      wrote are read back as they were; a draft written by this core is there after it stops, and nothing the
//      TypeScript core wrote is gone or changed (every row of every table but the one written, compared);
//   3. opened a second time (the keys now in the Keychain, the sealed files gone as the desktop app is removed), the
//      same seed is read without them.
// Nothing here switches where an app built in the desktop app's place keeps its data (`stillfail_host_apple.m`):
// this is the evidence that switch waits for.
//
//   PIONC=<pionc> PION_RT_LIB=<libpionrt.a> node --test pion/client-core/test/electron-data-dir.test.mjs

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { migrate } from "../../../client/core-ts/src/db/schema.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pioncBin = process.env.PIONC || path.join(os.homedir(), ".pion/bin/pionc");
const darwin = process.platform === "darwin";

const PASSWORD = "e2e Safe Storage password";
const SUB = "u-electron";
const WS = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const SEED = crypto.createHash("sha256").update("lock-signer seed of the desktop app").digest();
const BOX = crypto.createHash("sha256").update("vault box key of the desktop app").digest();

// Electron's safeStorage on macOS, as electron_sealed.h opens it: "v10", AES-128-CBC under PBKDF2-HMAC-SHA1 of the
// password ("saltysalt", 1003 rounds), an IV of 16 spaces; still.fail's file: "SFS1", the `user` byte, that sealing of
// "<user>:<base64url value>".
function sealed(value, user) {
  const key = crypto.pbkdf2Sync(PASSWORD, "saltysalt", 1003, 16, "sha1");
  const c = crypto.createCipheriv("aes-128-cbc", key, Buffer.alloc(16, " "));
  const plain = `${user ? 1 : 0}:${value.toString("base64url")}`;
  return Buffer.concat([Buffer.from("SFS1"), Buffer.from([user ? 1 : 0]), Buffer.from("v10"), c.update(plain, "utf8"), c.final()]);
}

// `client/core-ts/src/data.ts` `dbName` (that file needs the core's packages): its subject, what a file name cannot hold
// as `_xx`.
function dbName(sub) {
  return `account-${[...new TextEncoder().encode(sub)].map((b) => (/[A-Za-z0-9-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `_${b.toString(16).padStart(2, "0")}`)).join("")}`;
}

function nodeSql(file) {
  const db = new DatabaseSync(file);
  return {
    raw: db,
    exec: (sql) => db.exec(sql),
    run: (sql, params = []) => Number(db.prepare(sql).run(...params).changes ?? 0),
    all: (sql, params = []) => {
      const s = db.prepare(sql);
      s.setReturnArrays(true);
      return s.all(...params);
    },
    close: () => db.close(),
  };
}

// Every row of every table (sorted), but `skip`'s.
function rowsOf(file, skip = []) {
  const db = new DatabaseSync(file, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const out = {};
  for (const t of tables) {
    if (skip.includes(t)) continue;
    out[t] = db.prepare(`SELECT * FROM "${t}"`).all().map((r) => JSON.stringify(r)).sort();
  }
  db.close();
  return out;
}

function findShellLib() {
  const kind = "shell-apple";
  const target = `darwin-${process.arch === "arm64" ? "arm64" : "x64"}`;
  const dir = execFileSync(process.execPath, ["scripts/native.ts", "path", kind, target], { cwd: repoRoot, encoding: "utf8" }).trim();
  const lib = path.join(dir, "libstillfail_shell.a");
  const libs = path.join(dir, "libstillfail_shell.libs");
  return { lib, extra: fs.existsSync(libs) ? fs.readFileSync(libs, "utf8").trim().split(/\s+/).filter(Boolean) : [] };
}

let buildDir = null;
let driverBin = null;

before(() => {
  if (!darwin) return;
  buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-electron-e2e-"));
  const { lib: shellLib, extra } = findShellLib();
  const staticLib = path.join(buildDir, "libpion_core_runtime.a");
  execFileSync(pioncBin, ["build", "--no-main", "--emit-staticlib", staticLib, "pion/client-core/packages/core_runtime"], { cwd: repoRoot, stdio: "pipe" });
  const inc = [`-I${path.join(repoRoot, "pion/client-core/packages/core_abi/native")}`, `-I${path.join(repoRoot, "pion/app/native")}`];
  const cc = (src, out, flags = []) => execFileSync("cc", ["-O1", "-Wall", "-Wextra", "-Werror", ...flags, ...inc, "-c", path.join(repoRoot, src), "-o", out], { cwd: repoRoot, stdio: "pipe" });
  const objs = [
    ["pion/base/packages/shell/native/shell_pion.c", []],
    ["pion/client-core/packages/core_abi/native/core_pion.c", []],
    ["pion/client-core/packages/core_runtime/native/core_runtime_bridge.c", []],
    ["pion/client-core/packages/core_runtime/native/core_runtime_electron_e2e.m", ["-fobjc-arc"]],
  ].map(([src, flags], i) => {
    const out = path.join(buildDir, `o${i}.o`);
    cc(src, out, flags);
    return out;
  });
  const rt = process.env.PION_RT_LIB ? [process.env.PION_RT_LIB] : [];
  driverBin = path.join(buildDir, "core_runtime_electron_e2e");
  execFileSync(
    "cc",
    [...objs, staticLib, ...rt, shellLib, ...extra, "-framework", "Foundation", "-framework", "Security", "-framework", "LocalAuthentication", "-framework", "CoreFoundation", "-framework", "SystemConfiguration", "-liconv", "-lresolv", "-lpthread", "-lm", "-o", driverBin],
    { cwd: repoRoot, stdio: "pipe" },
  );
});

after(() => {
  if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

class Driver {
  constructor(dataDir, keychainOut, keychainIn = null) {
    this.proc = spawn(driverBin, [dataDir, "http://127.0.0.1:9"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, CORE_E2E_SAFE_STORAGE: PASSWORD, CORE_E2E_APP: "still.fail", CORE_E2E_KEYCHAIN_OUT: keychainOut, CORE_E2E_USER_KEY: "vault-box", ...(keychainIn ? { CORE_E2E_KEYCHAIN_IN: keychainIn } : {}) },
    });
    this.buf = "";
    this.messages = [];
    this.waiters = [];
    this.stderr = "";
    this.proc.stderr.on("data", (d) => (this.stderr += d.toString("utf8")));
    this.proc.stdout.setEncoding("utf8").on("data", (chunk) => {
      this.buf += chunk;
      for (let nl; (nl = this.buf.indexOf("\n")) >= 0; ) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        this.messages.push(msg);
        for (let i = this.waiters.length - 1; i >= 0; i--) {
          if (this.waiters[i].pred(msg)) this.waiters.splice(i, 1)[0].resolve(msg);
        }
      }
    });
  }
  send(o) {
    this.proc.stdin.write(`${JSON.stringify(o)}\n`);
  }
  waitFor(pred, label, ms = 8000) {
    const had = this.messages.find(pred);
    if (had) return Promise.resolve(had);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no ${label}: stderr=${this.stderr.slice(-2000)} msgs=${JSON.stringify(this.messages.slice(-6))}`)), ms);
      this.waiters.push({ pred, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
  async call(id, call, params, label = call) {
    this.send({ id, call, params });
    return this.waitFor((m) => m.id === id && ("ok" in m || "error" in m), label);
  }
  /// Its input ended and its exit waited for, `ms` at most: one that has not exited by then is killed and the wait fails,
  /// so a driver stuck past EOF fails the test rather than holding it short of its `finally`.
  stop(ms = 5000) {
    this.proc.stdin.end();
    return new Promise((resolve, reject) => {
      const finish = (code, signal) => {
        if (code === 0 && signal === null) {
          resolve();
        } else {
          reject(new Error(`driver exited with code=${code} signal=${signal}: stderr=${this.stderr.slice(-2000)}`));
        }
      };
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
        finish(this.proc.exitCode, this.proc.signalCode);
        return;
      }
      const timer = setTimeout(() => {
        this.proc.off("exit", exited);
        this.proc.kill("SIGKILL");
        reject(new Error(`driver did not exit ${ms} ms after its input ended: stderr=${this.stderr.slice(-2000)}`));
      }, ms);
      const exited = (code, signal) => {
        clearTimeout(timer);
        finish(code, signal);
      };
      this.proc.once("exit", exited);
    });
  }
  /// Gone whatever came before (a wait that timed out, a check that failed): its input ended, killed where it has not
  /// exited a few seconds after.
  async close() {
    const gone = () => this.proc.exitCode !== null || this.proc.signalCode !== null;
    if (gone()) return;
    const exited = new Promise((resolve) => this.proc.once("exit", resolve));
    this.proc.stdin.end();
    let timer;
    await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 3000)))]);
    clearTimeout(timer);
    if (!gone()) {
      this.proc.kill("SIGKILL");
      await exited;
    }
  }
}

test("driver stop rejects abnormal exits", async () => {
  for (const beforeStop of [true, false]) {
    for (const outcome of ["code=7", "signal=SIGTERM"]) {
      const driver = Object.create(Driver.prototype);
      const exit = outcome === "code=7" ? "process.exit(7)" : 'process.kill(process.pid, "SIGTERM")';
      const script = beforeStop ? exit : `process.stdin.on("end", () => ${exit}); process.stdin.resume();`;
      driver.proc = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "ignore", "ignore"] });
      driver.stderr = "test driver";
      if (beforeStop) await once(driver.proc, "exit");
      await assert.rejects(driver.stop(), { message: new RegExp(outcome) });
    }
  }
});

test("electron data directory: sealed keys opened and kept, the TypeScript core's database read and written in place", { skip: !darwin && "macOS alone" }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pion-electron-home-"));
  // (every driver and the directory let go of however the test ends)
  const drivers = [];
  const driver = (d) => (drivers.push(d), d);
  try {
    const userData = path.join(home, "still.fail");
    const dataDir = path.join(userData, "core");
    fs.mkdirSync(path.join(userData, "sealed"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "databases"), { recursive: true });
    fs.writeFileSync(path.join(userData, "sealed", "lock-signer"), sealed(SEED, false));
    fs.writeFileSync(path.join(userData, "sealed", "vault-box"), sealed(BOX, true));
    fs.writeFileSync(
      path.join(dataDir, "accounts"),
      JSON.stringify([{ sub: SUB, email: "lin@example.com", name: "Lin", picture: "", access: "tok-e", refresh: "ref-e", access_expires: 1900000000, session: "01ARZ3NDEKTSV4RRFFQ69G5FAW" }]),
    );
    const dbFile = path.join(dataDir, "databases", `${dbName(SUB)}.db`);
    const ts = nodeSql(dbFile);
    migrate(ts);
    ts.run("INSERT INTO draft (station, chat, json) VALUES (?, ?, ?)", [`${WS}/st1`, "s-1", JSON.stringify({ text: "written by the desktop app" })]);
    ts.run("INSERT INTO workspace_pref (workspace, key, json) VALUES (?, ?, ?)", [WS, "place:st1/7", JSON.stringify({ at: 3 })]);
    ts.run("INSERT INTO account_doc (name, json, confirmed) VALUES (?, ?, ?)", ["login_sessions", JSON.stringify({ sessions: [] }), 1]);
    ts.close();
    const before = rowsOf(dbFile);
    const keychain = path.join(home, "keychain.json");

    const core = driver(new Driver(dataDir, keychain));
    core.send({ id: 1, subscribe: { topic: "accounts" } });
    const accounts = await core.waitFor((m) => m.id === 1 && "value" in m, "accounts");
    assert.ok(JSON.stringify(accounts.value).includes("lin@example.com"), `signed in as the file says: ${JSON.stringify(accounts.value)}`);
    const draft = await core.call(2, "draft.get", { key: `${WS}/st1:s-1` });
    assert.equal(draft.ok?.text, "written by the desktop app", `the desktop app's draft read back: ${JSON.stringify(draft)}`);
    const put = await core.call(3, "draft.put", { key: `${WS}/st1:s-2`, value: { text: "written by the Pion core" } });
    assert.ok("ok" in put, `written: ${JSON.stringify(put)}`);
    await core.stop();

    // 1. the sealed keys
    const kept = JSON.parse(fs.readFileSync(keychain, "utf8"));
    const signer = Object.entries(kept).find(([k]) => k.startsWith("fail.still.pion.core.electron-e2e\t") && k.endsWith("\nlock-signer"));
    assert.ok(signer, `lock-signer kept in the Keychain again: ${Object.keys(kept).join(" | ")}`);
    assert.equal(Buffer.from(signer[1], "base64").toString("hex"), SEED.toString("hex"), "the desktop app's seed, unchanged");
    assert.equal(Buffer.from(kept.user, "base64").toString("hex"), BOX.toString("hex"), "the vault's box key opened as the person's");
    assert.ok(Object.keys(kept).some((k) => k.endsWith("\nvault-box\nuser")), "the box key kept as the person's");

    // 2. the database: what the TypeScript core wrote is all there; this core's draft beside it
    const now = rowsOf(dbFile);
    for (const [t, rows] of Object.entries(before)) {
      if (t === "draft") continue;
      for (const r of rows) assert.ok(now[t]?.includes(r), `${t} kept: ${r}`);
    }
    assert.ok(now.draft.includes(JSON.stringify({ station: `${WS}/st1`, chat: "s-1", json: JSON.stringify({ text: "written by the desktop app" }) })), "the desktop app's draft as it was");
    assert.ok(now.draft.some((r) => r.includes("written by the Pion core")), `this core's draft written: ${now.draft.join(" | ")}`);

    // 3. again with the desktop app gone: the keys from the Keychain alone, the same
    fs.rmSync(path.join(userData, "sealed"), { recursive: true, force: true });
    const keychain2 = path.join(home, "keychain2.json");
    const again = driver(new Driver(dataDir, keychain2, keychain));
    const mine = await again.call(4, "draft.get", { key: `${WS}/st1:s-2` });
    assert.equal(mine.ok?.text, "written by the Pion core", `this core's draft read back: ${JSON.stringify(mine)}`);
    await again.stop();
    const second = JSON.parse(fs.readFileSync(keychain2, "utf8"));
    const signer2 = Object.entries(second).find(([k]) => k.endsWith("\nlock-signer"));
    assert.ok(signer2 && Buffer.from(signer2[1], "base64").toString("hex") === SEED.toString("hex"), "the seed from the Keychain, the sealed file gone");
    assert.equal(Buffer.from(second.user, "base64").toString("hex"), BOX.toString("hex"), "the box key from the Keychain");
    // and with neither: none, never another key made in its place by this read
    const empty = path.join(home, "keychain3.json");
    const none = driver(new Driver(dataDir, empty));
    await none.call(5, "draft.get", { key: `${WS}/st1:s-2` });
    await none.stop();
    const third = JSON.parse(fs.readFileSync(empty, "utf8"));
    assert.ok(String(third.user).startsWith("error:none"), `no box key where none is kept: ${third.user}`);
  } finally {
    await Promise.all(drivers.map((d) => d.close()));
    fs.rmSync(home, { recursive: true, force: true });
  }
});
