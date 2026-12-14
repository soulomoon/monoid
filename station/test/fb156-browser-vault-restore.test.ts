import assert from "node:assert/strict";
import { createPublicKey, generateKeyPairSync, sign as nodeSign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { TestClock } from "effect/testing";
import { type Clock, Effect, Exit, Scope } from "effect";
import { type Entry, entryHash, genesis, signedBytes as lockBytes } from "../../shared/lock.ts";
import { Browsers } from "../src/browser/browsers.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import type { ChromeHost, Running } from "../src/browser/chrome.ts";
import { PlainStore } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { VaultStore } from "../src/vault/store.ts";
import { type Item, type Sig, type Vault, TAG, encryptWith, itemContext, keyContext, newBoxPair, seal, signedBytes } from "../src/vault/crypto.ts";

const scopes: Scope.Closeable[] = [];
after(async () => {
  for (const s of scopes) await Effect.runPromise(Scope.close(s, Exit.void));
});

async function testClock(startMs = 1_700_000_000_000) {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const c = Effect.runSync(Scope.provide(TestClock.make(), scope));
  await Effect.runPromise(c.setTime(startMs));
  return {
    clock: c as Clock.Clock,
    now: () => Effect.runSync(c.currentTimeMillis),
    adjust: async (ms: number) => {
      await Effect.runPromise(c.adjust(ms));
      for (let i = 0; i < 15; i++) await new Promise((r) => setImmediate(r));
    },
  };
}

class FakeCdp implements Cdp {
  sent: { method: string; params: any; sessionId?: string }[] = [];
  answers: Record<string, (params: any, sessionId?: string) => any> = {};
  #listeners = new Set<(e: CdpEvent) => void>();
  #end!: () => void;
  closed = new Promise<void>((r) => (this.#end = r));
  gone = false;
  async send(method: string, params: object = {}, sessionId?: string) {
    if (this.gone) throw new Error("closed");
    this.sent.push({ method, params, sessionId });
    const fn = this.answers[method];
    return fn ? await fn(params, sessionId) : {};
  }
  on(listener: (e: CdpEvent) => void) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }
  close() {
    this.gone = true;
    this.#end();
  }
}

function fakeChrome(nowSec: () => number, opts?: { dropAllOnSet?: boolean; rejectInvalidBatch?: boolean; failAllSetCookies?: string }) {
  let seq = 0;
  let running: Running | null = null;
  const jars = new Map<string, Map<string, any>>();
  const wire = (cdp: FakeCdp) => {
    let ctxSeq = 0;
    cdp.answers["Target.createBrowserContext"] = () => {
      const browserContextId = `ctx-${++ctxSeq}`;
      jars.set(browserContextId, new Map());
      return { browserContextId };
    };
    cdp.answers["Target.disposeBrowserContext"] = (p) => {
      jars.delete(p.browserContextId);
      return {};
    };
    cdp.answers["Target.getTargets"] = () => ({ targetInfos: [] });
    cdp.answers["Target.setDiscoverTargets"] = () => ({});
    cdp.answers["Storage.getCookies"] = (p) => ({
      cookies: [...(jars.get(p.browserContextId ?? "")?.values() ?? [])],
    });
    cdp.answers["Storage.setCookies"] = (p) => {
      const ctx = p.browserContextId ?? "";
      if (!jars.has(ctx)) jars.set(ctx, new Map());
      const jar = jars.get(ctx)!;
      const list = Array.isArray(p.cookies) ? p.cookies : [];
      if (opts?.failAllSetCookies) {
        throw new Error(opts.failAllSetCookies);
      }
      if (opts?.rejectInvalidBatch) {
        for (const c of list) {
          if (typeof c.name === "string" && c.name.startsWith("__Host-") && typeof c.domain === "string" && c.domain.startsWith(".")) {
            throw new Error('{"code":-32602,"message":"Invalid cookie fields"}');
          }
        }
      }
      if (opts?.dropAllOnSet) return {};
      for (const c of list) {
        const key = `${c.name}\0${c.domain}\0${c.path ?? "/"}`;
        if (typeof c.expires === "number" && c.expires > 0 && c.expires <= nowSec()) {
          jar.delete(key);
        } else {
          jar.set(key, { ...c });
        }
      }
      return {};
    };
  };
  const host: ChromeHost = {
    async find() { return running; },
    async launch() {
      running = { pid: 100 + ++seq, started: 0, port: 9400 + seq, ws: `ws://127.0.0.1:${9400 + seq}/devtools/browser/${seq}`, binary: "chromium", headless: true, userAgent: "UA" };
      return running;
    },
    async connect() {
      const cdp = new FakeCdp();
      wire(cdp);
      return cdp;
    },
    async kill() { running = null; },
  };
  return { host, jars };
}

function ed() {
  const key = generateKeyPairSync("ed25519").privateKey;
  const hex = Buffer.from(createPublicKey(key).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, key).toString("hex") };
}
function signed<T extends Record<string, unknown>>(o: T, tag: string, key: ReturnType<typeof ed>): T & { sig: Sig } {
  return { ...o, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(o, tag)) } };
}

test("FB-156 invariant 1 (Node): same-name local plain & encrypted secrets refuse on use/describe/delete and disambiguate by id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fb156-inv1-"));
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sessions(key TEXT PRIMARY KEY, ws TEXT, token TEXT, created_by TEXT, archived_at INTEGER);
    CREATE TABLE threads(id INTEGER PRIMARY KEY, surface TEXT);
    CREATE TABLE thread_sessions(thread INTEGER, session TEXT);
    CREATE TABLE entries(thread INTEGER, n INTEGER, kind TEXT, author_kind TEXT, author TEXT, text TEXT, card TEXT, at INTEGER);
  `);
  const ws = "ws_fb156";
  db.prepare("INSERT INTO sessions(key,ws,token,created_by,archived_at) VALUES('s1',?,?,?,NULL)").run(ws, "tok1", "lin@example.com");
  const plain = new PlainStore(db);
  const vaults = new VaultStore(db);
  const notified: [string, string][] = [];
  let waitNotice: ((t: string) => void) | null = null;
  const nextNotice = () => new Promise<string>((r) => { waitNotice = r; });
  const hub = {
    store: {
      getSession: (k: string) => (k === "s1" ? { key: "s1", workspace: ws, ws, archivedAt: null, createdBy: "lin@example.com" } : null),
      starter: () => "lin@example.com",
      people: () => ["lin@example.com"],
      latestThread: () => null,
      openCard: () => null,
      markCard: () => {},
      sessionWs: () => ws,
      subscribe: () => () => {},
      withdrawCard: () => {},
      restateCard: () => {},
      sessionHomeThread: () => null,
      recentSessionThreads: () => ({ threads: [] }),
    },
    chat: () => ({ post: async () => "1" }),
    notify: (k: string, t: string) => {
      notified.push([k, t]);
      const fn = waitNotice;
      waitNotice = null;
      fn?.(t);
    },
    postCard: async () => ({ thread: 1, ts: "1" }),
    latestThread: () => ({ id: 1, channel: "c1", surface: "chat" }),
    shared: () => {},
  };

  plain.put({
    ws, id: "i_lin_1", owner: "lin@example.com", version: 0, kind: "browser", name: "Linear", notes: "",
    fields: { cookies: "[]" },
    listing: { name: "Linear", kind: "browser", modes: ["browser"], hosts: ["linear.app"] },
    at: 1000,
  });
  plain.put({
    ws, id: "i_lin_2", owner: "lin@example.com", version: 0, kind: "browser", name: "Linear", notes: "",
    fields: { cookies: "[]" },
    listing: { name: "Linear", kind: "browser", modes: ["browser"], hosts: ["app.linear.app"] },
    at: 1001,
  });

  const secrets = new Secrets({
    db, vaults, plain, home: () => ws, hub: hub as never, data: dir, lock: () => null, now: () => 1_700_000_000_000,
    browsers: { cookies: async () => "[]", signIn: async () => {} },
  });

  // 1. Plain same-name rejected for ask (secret_use), describe (secret_describe), remove (secret_delete)
  for (const op of [
    () => secrets.ask("s1", { item: "Linear", reason: "check issues" }),
    () => secrets.describe("s1", { item: "Linear", about: "updated", reason: "clarify account" }),
    () => secrets.remove("s1", { item: "Linear", reason: "cleanup" }),
  ]) {
    await assert.rejects(op, (err: any) => {
      assert.match(err.message, /Multiple secrets named "Linear"/);
      assert.match(err.message, /i_lin_1/);
      assert.match(err.message, /i_lin_2/);
      assert.match(err.message, /linear\.app/);
      assert.match(err.message, /app\.linear\.app/);
      return true;
    });
  }

  // Exact item id disambiguates cleanly
  const okAsk = await secrets.ask("s1", { item: "I_LIN_2", reason: "check issues" });
  assert.match(okAsk, /Asked/);

  // 2. Encrypted vaults same-name rejected across two vaults
  const alice = { sub: "alice", signer: ed(), base: ed() };
  const gBody = {
    owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: [{ sub: "alice", email: "lin@example.com", role: "owner" as const }],
    devices: [{ id: alice.base.hex, sub: "alice", kind: "app" as const, label: "a", sign_key: alice.signer.id }],
    passkeys: [], stations: [], gateways: [],
  };
  const gEntry = { v: 1 as const, ws, seq: 0, prev: null, at: 1000, kind: "genesis" as const, body: gBody };
  const lockState = genesis({ ...gEntry, sig: { key: alice.signer.id, alg: "Ed25519" as const, sig: alice.signer.sign(lockBytes(entryHash(gEntry as Entry))) } });
  const cert = signed({ v: 1 as const, ws, device: alice.base.hex, box: newBoxPair().pub, at: 1000 }, TAG.box, alice.signer);
  const key1 = new Uint8Array(32).fill(1);
  const key2 = new Uint8Array(32).fill(2);
  const v1: Vault = signed({ v: 1 as const, ws, id: "v_personal", seq: 0, owner: "alice", name: "Personal", members: ["alice"], epoch: 0, keys: [{ cert, wrapped: seal(cert.box, key1, keyContext(ws, "v_personal", 0)) }], at: 1000 }, TAG.vault, alice.signer);
  const v2: Vault = signed({ v: 1 as const, ws, id: "v_team", seq: 0, owner: "alice", name: "Team", members: ["alice"], epoch: 0, keys: [{ cert, wrapped: seal(cert.box, key2, keyContext(ws, "v_team", 0)) }], at: 1000 }, TAG.vault, alice.signer);
  vaults.putVault(v1);
  vaults.putVault(v2);
  const i1: Item = signed({ v: 1 as const, ws, vault: "v_personal", id: "i_enc_1", version: 0, epoch: 0, listing: { name: "Linear", kind: "browser", modes: ["browser"], hosts: ["linear.app"] }, ct: encryptWith(key1, Buffer.from('{"cookies":"[]"}'), itemContext(ws, "v_personal", "i_enc_1", 0, 0), new Uint8Array(12).fill(7)), at: 1000 }, TAG.item, alice.signer);
  const i2: Item = signed({ v: 1 as const, ws, vault: "v_team", id: "i_enc_2", version: 0, epoch: 0, listing: { name: "Linear", kind: "browser", modes: ["browser"], hosts: ["linear.app"] }, ct: encryptWith(key2, Buffer.from('{"cookies":"[]"}'), itemContext(ws, "v_team", "i_enc_2", 0, 0), new Uint8Array(12).fill(8)), at: 1000 }, TAG.item, alice.signer);
  vaults.putItem(i1);
  vaults.putItem(i2);

  const encSecrets = new Secrets({
    db, vaults, plain, home: () => ws, hub: hub as never, data: dir, lock: () => lockState, now: () => 1_700_000_000_000,
    browsers: { cookies: async () => "[]", signIn: async () => {} },
  });
  await assert.rejects(() => encSecrets.ask("s1", { item: "Linear", reason: "check issues" }), (err: any) => {
    assert.match(err.message, /Multiple secrets named "Linear"/);
    assert.match(err.message, /i_enc_1/);
    assert.match(err.message, /i_enc_2/);
    assert.match(err.message, /Personal/);
    assert.match(err.message, /Team/);
    return true;
  });
  const okEnc = await encSecrets.ask("s1", { item: "i_enc_2", reason: "check issues" });
  assert.match(okEnc, /Asked/);

  rmSync(dir, { recursive: true, force: true });
});

test("FB-156 invariant 2 (Node): liveness filter on capture & install, batch fallback, post-install read-back check, and honest agent notice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fb156-inv2-"));
  const tc = await testClock(1_700_000_000_000);
  const nowSec = () => Math.floor(tc.now() / 1000);
  const chrome = fakeChrome(nowSec, { rejectInvalidBatch: true });
  const b = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock: tc.clock });

  try {
    // 1. All-expired cookies rejected cleanly without registering grant
    const expiredOnly = JSON.stringify([
      { name: "sid", value: "dead", domain: "linear.app", path: "/", secure: true, expires: nowSec() - 3600 },
    ]);
    await assert.rejects(
      () => b.signIn("chat-1", { request: "r_exp", sites: ["linear.app"], cookies: expiredOnly, until: nowSec() + 600 }),
      /expired/i,
    );
    if (existsSync(join(dir, "contexts.json"))) {
      const ledgerAfterExp = JSON.parse(readFileSync(join(dir, "contexts.json"), "utf8"));
      assert.equal((ledgerAfterExp.signedIn?.["chat-1"] ?? []).length, 0, "all-expired grant must not remain in contexts.json");
    }

    // 2. Partial expired + live cookies: skips expired, installs live, and batch-rejection falls back per-cookie
    const mixed = JSON.stringify([
      { name: "old_sid", value: "dead", domain: "linear.app", path: "/", secure: true, expires: nowSec() - 60 },
      { name: "live_sid", value: "alive", domain: "linear.app", path: "/", secure: true, expires: nowSec() + 3600 },
      { name: "__Host-bad", value: "bad", domain: ".linear.app", path: "/", secure: true, expires: nowSec() + 3600 },
    ]);
    const report = await b.signIn("chat-1", { request: "r_mix", sites: ["linear.app"], cookies: mixed, until: nowSec() + 600 });
    assert.equal(report.installedCookies, 1, "live cookie installed despite bad cookie in batch");
    assert.equal(report.skippedExpired, 1, "expired cookie counted as skipped");
    const ctx = await b.context("chat-1");
    assert.deepEqual([...chrome.jars.get(ctx)!.values()].map((c) => c.name), ["live_sid"]);

    // 3. Capture filters out expired cookies
    chrome.jars.get(ctx)!.set("dead_cap\0linear.app\0/", { name: "dead_cap", value: "x", domain: "linear.app", path: "/", expires: nowSec() - 10 });
    const captured = JSON.parse(await b.cookies("chat-1", ["linear.app"], false));
    assert.deepEqual(captured.map((c: any) => c.name), ["live_sid"], "capture must exclude expired cookies");

    // 4. Post-install read-back verification: Chrome returns Ok({}) but silently drops all cookies -> must fail!
    const dirDrop = mkdtempSync(join(tmpdir(), "fb156-inv2-drop-"));
    const chromeDrop = fakeChrome(nowSec, { dropAllOnSet: true });
    const bDrop = new Browsers({ later: () => () => {}, dir: dirDrop, chrome: chromeDrop.host, clock: tc.clock });
    try {
      const liveOnly = JSON.stringify([
        { name: "sid", value: "v", domain: "linear.app", path: "/", secure: true, expires: nowSec() + 3600 },
      ]);
      await assert.rejects(
        () => bDrop.signIn("chat-drop", { request: "r_drop", sites: ["linear.app"], cookies: liveOnly, until: nowSec() + 600 }),
        /0 live cookies landed|rejected or dropped/i,
      );
    } finally {
      await bDrop.close();
      rmSync(dirDrop, { recursive: true, force: true });
    }

    // 5. #putChromeCookies: when every cookie fails (e.g. Chrome disconnected), must throw last error (not silently succeed)
    const dirFail = mkdtempSync(join(tmpdir(), "fb156-inv2-failall-"));
    const chromeFail = fakeChrome(nowSec, { failAllSetCookies: "CDP disconnected" });
    const bFail = new Browsers({ later: () => () => {}, dir: dirFail, chrome: chromeFail.host, clock: tc.clock });
    try {
      const liveOnly = JSON.stringify([
        { name: "sid", value: "v", domain: "linear.app", path: "/", secure: true, expires: nowSec() + 3600 },
      ]);
      await assert.rejects(
        () => bFail.signIn("chat-fail", { request: "r_failall", sites: ["linear.app"], cookies: liveOnly, until: nowSec() + 600 }),
        /CDP disconnected/,
      );
    } finally {
      await bFail.close();
      rmSync(dirFail, { recursive: true, force: true });
    }
  } finally {
    await b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FB-156 invariant 3 (Node): same-site second grant clears old unique cookies, old expiry never clobbers new grant, restart restores only latest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fb156-inv3-"));
  const tc = await testClock(1_700_000_000_000);
  const nowSec = () => Math.floor(tc.now() / 1000);
  const chrome = fakeChrome(nowSec);
  const b = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock: tc.clock });

  try {
    // Grant 1 installs old_only + shared on linear.app until +100s
    await b.signIn("chat-1", {
      request: "r_old",
      sites: ["linear.app"],
      cookies: JSON.stringify([
        { name: "old_only", value: "stale", domain: "linear.app", path: "/", secure: true, expires: nowSec() + 3600 },
        { name: "sid", value: "v1", domain: "linear.app", path: "/", secure: true, expires: nowSec() + 3600 },
      ]),
      until: nowSec() + 100,
    });
    const ctx = await b.context("chat-1");
    assert.deepEqual([...chrome.jars.get(ctx)!.values()].map((c) => c.name).sort(), ["old_only", "sid"]);

    // Grant 2 installs only new_sid on linear.app until +600s -> must clear old_only & old sid first!
    const rep2 = await b.signIn("chat-1", {
      request: "r_new",
      sites: ["linear.app"],
      cookies: JSON.stringify([
        { name: "new_sid", value: "v2", domain: "linear.app", path: "/", secure: true, expires: nowSec() + 3600 },
      ]),
      until: nowSec() + 600,
    });
    assert.deepEqual(rep2.replacedRequests, ["r_old"], "must report superseded grant id");
    assert.deepEqual([...chrome.jars.get(ctx)!.values()].map((c) => c.name), ["new_sid"], "old unique cookie must be cleared before new grant");

    // Advance past r_old's original expiry (+120s) and also call revokeSignIn for r_old -> r_new MUST stay intact!
    await tc.adjust(120_000);
    await b.revokeSignIn("chat-1", "r_old");
    assert.deepEqual([...chrome.jars.get(ctx)!.values()].map((c) => c.name), ["new_sid"], "old grant expiry/revoke must not clobber new grant");

    // Persisted contexts.json only keeps r_new for linear.app
    const ledger = JSON.parse(readFileSync(join(dir, "contexts.json"), "utf8"));
    assert.deepEqual((ledger.signedIn["chat-1"] ?? []).map((x: any) => x.request), ["r_new"]);
  } finally {
    await b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FB-156 invariant 2 (Node Secrets): honest agent notice on browser install failure vs partial expiry/replace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fb156-notice-"));
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE sessions(key TEXT PRIMARY KEY, ws TEXT, token TEXT, created_by TEXT, archived_at INTEGER);
    CREATE TABLE threads(id INTEGER PRIMARY KEY, surface TEXT);
    CREATE TABLE thread_sessions(thread INTEGER, session TEXT);
    CREATE TABLE entries(thread INTEGER, n INTEGER, kind TEXT, author_kind TEXT, author TEXT, text TEXT, card TEXT, at INTEGER);
  `);
  const ws = "ws_notice";
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);
  db.prepare("INSERT INTO sessions(key,ws,token,created_by,archived_at) VALUES('s1',?,?,?,NULL)").run(ws, "tok1", "lin@example.com");
  const plain = new PlainStore(db);
  const vaults = new VaultStore(db);
  const notified: [string, string][] = [];
  let waitNotice: ((t: string) => void) | null = null;
  const nextNotice = () => new Promise<string>((r) => { waitNotice = r; });
  const hub = {
    store: {
      getSession: (k: string) => (k === "s1" ? { key: "s1", workspace: ws, ws, archivedAt: null, createdBy: "lin@example.com" } : null),
      starter: () => "lin@example.com",
      people: () => ["lin@example.com"],
      latestThread: () => null,
      openCard: () => null,
      markCard: () => {},
      sessionWs: () => ws,
      subscribe: () => () => {},
      withdrawCard: () => {},
      restateCard: () => {},
      sessionHomeThread: () => null,
      recentSessionThreads: () => ({ threads: [] }),
    },
    chat: () => ({ post: async () => "1" }),
    notify: (k: string, t: string) => {
      notified.push([k, t]);
      const fn = waitNotice;
      waitNotice = null;
      fn?.(t);
    },
    postCard: async () => ({ thread: 1, ts: "1" }),
    latestThread: () => null,
    shared: () => {},
  };

  plain.put({
    ws, id: "i_dead", owner: "lin@example.com", version: 0, kind: "browser", name: "DeadLinear", notes: "",
    fields: { cookies: JSON.stringify([{ name: "sid", value: "old", domain: "linear.app", path: "/", expires: nowSec - 600 }]) },
    listing: { name: "DeadLinear", kind: "browser", modes: ["browser"], hosts: ["linear.app"] },
    at: nowSec - 1000,
  });
  plain.put({
    ws, id: "i_mix", owner: "lin@example.com", version: 0, kind: "browser", name: "MixLinear", notes: "",
    fields: {
      cookies: JSON.stringify([
        { name: "old", value: "dead", domain: "linear.app", path: "/", expires: nowSec - 600 },
        { name: "live", value: "ok", domain: "linear.app", path: "/", expires: nowSec + 3600 },
      ]),
    },
    listing: { name: "MixLinear", kind: "browser", modes: ["browser"], hosts: ["linear.app"] },
    at: nowSec - 1000,
  });

  const tc = await testClock(nowMs);
  const chrome = fakeChrome(() => Math.floor(tc.now() / 1000));
  const browsers = new Browsers({ later: () => () => {}, dir: join(dir, "browser"), chrome: chrome.host, clock: tc.clock });
  const secrets = new Secrets({
    db, vaults, plain, home: () => ws, hub: hub as never, data: dir, lock: () => null, now: () => tc.now(), browsers,
  });

  try {
    // 1. All-expired item: approval must NOT tell agent "Granted"; must report expired reason!
    await secrets.ask("s1", { item: "i_dead", reason: "test dead" });
    const reqDead = secrets.pending(ws, null, { sub: "u1", email: "lin@example.com" })[0]!;
    const p1 = nextNotice();
    assert.equal(secrets.grantPlain(ws, null, "lin@example.com", { request: reqDead.id, scope: "chat", timeout: { kind: "idle", seconds: 3600 } }), null);
    const msg1 = await p1;
    assert.equal(notified.length, 1);
    assert.match(msg1, /could not be installed/i);
    assert.match(msg1, /expired/i);
    assert.doesNotMatch(msg1, /^Granted/i);

    // 2. Mixed item: approval tells agent Granted AND notes skipped expired cookie
    await secrets.ask("s1", { item: "i_mix", reason: "test mix" });
    const reqMix = secrets.pending(ws, null, { sub: "u1", email: "lin@example.com" })[0]!;
    const p2 = nextNotice();
    assert.equal(secrets.grantPlain(ws, null, "lin@example.com", { request: reqMix.id, scope: "chat", timeout: { kind: "idle", seconds: 3600 } }), null);
    const msg2 = await p2;
    assert.equal(notified.length, 2);
    assert.match(msg2, /skipped 1 expired cookie/i);

    // 3. secret_save (mode: "browser", save: true) approved must immediately notify "Saved" (never swallowed by deferBrowserUseNotice even if signIn fails)!
    const saveBrowsers = {
      cookies: async () => JSON.stringify([{ name: "sid", value: "ok", domain: "linear.app", path: "/", expires: nowSec + 3600 }]),
      signIn: async () => { throw new Error("browser temporarily unavailable"); },
    };
    const saveSecrets = new Secrets({
      db, vaults, plain, home: () => ws, hub: hub as never, data: dir, lock: () => null, now: () => tc.now(), browsers: saveBrowsers,
    });
    await saveSecrets.save("s1", { kind: "browser", name: "SavedLinear", hosts: ["linear.app"], reason: "save login", cwd: dir });
    const reqSave = saveSecrets.pending(ws, null, { sub: "u1", email: "lin@example.com" }).find((r) => r.save)!;
    const beforeLen = notified.length;
    const saved = saveSecrets.savedPlain(ws, null, "lin@example.com", { request: reqSave.id });
    assert.equal(typeof saved, "object", `expected PlainItem, got ${String(saved)}`);
    assert.equal(notified.length, beforeLen + 1, "secret_save approval must synchronously emit Saved notice");
    assert.match(notified.at(-1)![1], /Saved/i);
  } finally {
    await browsers.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
