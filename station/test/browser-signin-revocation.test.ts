// Active browser sign-in real-time revocation state machine tests:
// - Proactive Keeper/Secrets recheck on lock/device/member/vault/item/plain revocation (Chrome & Farview)
// - Crash-restart reconciliation (Keeper vs contexts.json) & pre-publication cleanup on resume()/#find()/#start()
// - Running Chrome context & Farview host fail-closed isolation (WebSocket close / host kill / open() refusal)
//   and bounded backoff retry on transient cleanup errors + disposeBrowserContext fallback on persistent Chrome failure
// - Concurrent signIn vs revokeSignIn race + engine-switch & Chrome-restart preservation of Farview entries.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { type Clock, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";
import WebSocket, { WebSocketServer } from "ws";
import { canonical, type LockState } from "../../shared/lock.ts";
import { Browsers } from "../src/browser/browsers.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";
import type { ChromeHost, Running } from "../src/browser/chrome.ts";
import { FarviewTabs, chatDir, farviewConfig } from "../src/browser/farview.ts";
import { browserDoor, sessionPath } from "../src/browser/proxy.ts";
import { keptOf } from "../src/browser/signins.ts";
import { groupAlive } from "../src/ops/group.ts";
import type { ScreenSource, Screens } from "../src/screens/source.ts";
import { makeScreens } from "../src/screens/source.ts";
import { openAgentsDoor } from "../src/tools/http.ts";
import { McpEndpoint } from "../src/tools/mcp.ts";
import { TAG, grantContext, seal, signedBytes, type Grant, type Item, type Request, type Vault } from "../src/vault/crypto.ts";
import { PLAIN, plainStore, type PlainItem } from "../src/vault/plain.ts";
import { Secrets } from "../src/vault/secrets.ts";
import { vaultStore } from "../src/vault/store.ts";

const tempDirs: string[] = [];
const scopes: Scope.Closeable[] = [];
after(async () => {
  for (const s of scopes) await Effect.runPromise(Scope.close(s, Exit.void));
  for (const d of tempDirs) await rm(d, { recursive: true, force: true });
});

async function scratch(prefix = "bsr-"): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

function testClock() {
  const scope = Effect.runSync(Scope.make());
  scopes.push(scope);
  const c = Effect.runSync(Scope.provide(TestClock.make(), scope));
  return {
    clock: c as Clock.Clock,
    adjust: async (ms: number) => {
      await Effect.runPromise(c.adjust(ms));
      await settle();
    },
  };
}

const settle = async (n = 15) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

function makeEd25519() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const rawPub = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const key = `ed25519:${rawPub.toString("hex")}`;
  const signObj = <T extends Record<string, unknown>>(obj: T, tag: string): T & { sig: { key: string; alg: "Ed25519"; sig: string } } => {
    const bytes = signedBytes(obj, tag);
    return { ...obj, sig: { key, alg: "Ed25519", sig: sign(null, bytes, privateKey).toString("hex") } };
  };
  return { key, signObj };
}

function makeLock(ws: string, sub: string, email: string, device: string, signKey: string): LockState {
  const members = new Map<string, { sub: string; email: string; role: "owner"; since: number }>([[sub, { sub, email, role: "owner", since: 1 }]]);
  const devices = new Map([[device, { id: device, sub, base: signKey, label: "dev", kind: "app" as const, own: true, added: 1, sign_key: signKey }]]);
  return {
    ws, genesis: "g".repeat(64), head: "h".repeat(64), seq: 1,
    origins: [], rp_id: "still.fail", cloud_keys: [],
    members, devices, signKeys: new Map([[device, [signKey]]]),
    passkeys: new Map(), signed: new Set([sub]), stations: new Map(), gateways: new Set(), persons: new Map(), disabled: false,
  };
}

function makeHub(ws: string, session: string) {
  const subs = new Set<(c: any) => void>();
  let ended = false;
  return {
    end() {
      ended = true;
      for (const f of subs) f({ type: "sessionRemoved", key: session, ws });
    },
    hub: {
      store: {
        subscribe: (f: (c: any) => void) => { subs.add(f); return () => subs.delete(f); },
        getSession: (k: string) => (k === session && !ended ? { key: session, workspace: ws, ws, archivedAt: null } : null),
        sessionWs: (k: string) => (k === session ? ws : null),
        sessionHomeThread: () => null,
        recentSessionThreads: () => ({ threads: [] }),
      },
      notify: () => {},
      postCard: async () => ({ thread: 1, ts: "1" }),
      latestThread: () => null,
    } as any,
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
  emit(method: string, params: any, sessionId?: string) {
    for (const l of [...this.#listeners]) l({ method, params, sessionId });
  }
  close() {
    this.gone = true;
    this.#end();
  }
}

function fakeChrome() {
  let seq = 0;
  let running: Running | null = null;
  const made: FakeCdp[] = [];
  const jars = new Map<string, Map<string, any>>();
  const passkeys = new Map<string, Map<string, any>>();
  const targets = new Map<string, { targetId: string; type: string; url: string; title: string; browserContextId?: string }>();
  const hooks: {
    beforeSetCookies?: (p: any) => Promise<void> | void;
    beforeGetCookies?: (p: any) => Promise<void> | void;
    beforeRemoveCredential?: (p: any) => Promise<void> | void;
    beforeDispose?: (p: any) => Promise<void> | void;
    onMethod?: (method: string, params: any) => void;
  } = {};
  let disposedContexts: string[] = [];

  const wire = (cdp: FakeCdp) => {
    let ctxSeq = 0;
    let authSeq = 0;
    const sessionCtx = new Map<string, string>();
    const authById = new Map<string, string>();
    cdp.answers["Target.createBrowserContext"] = () => {
      const browserContextId = `ctx-${++ctxSeq}`;
      jars.set(browserContextId, new Map());
      passkeys.set(browserContextId, new Map());
      return { browserContextId };
    };
    cdp.answers["Target.disposeBrowserContext"] = async (p) => {
      hooks.onMethod?.("Target.disposeBrowserContext", p);
      await hooks.beforeDispose?.(p);
      disposedContexts.push(p.browserContextId);
      jars.delete(p.browserContextId);
      passkeys.delete(p.browserContextId);
      for (const [tid, t] of [...targets]) if (t.browserContextId === p.browserContextId) targets.delete(tid);
      return {};
    };
    cdp.answers["Target.getTargets"] = () => ({ targetInfos: [...targets.values()] });
    cdp.answers["Target.setDiscoverTargets"] = (p) => {
      if (p?.discover) for (const info of targets.values()) cdp.emit("Target.targetCreated", { targetInfo: info });
      return {};
    };
    cdp.answers["Target.attachToTarget"] = (p) => {
      const sid = `sid-${++authSeq}`;
      const t = targets.get(p.targetId);
      if (t?.browserContextId) sessionCtx.set(sid, t.browserContextId);
      return { sessionId: sid };
    };
    cdp.answers["Page.enable"] = () => ({});
    cdp.answers["WebAuthn.enable"] = () => ({});
    cdp.answers["WebAuthn.addVirtualAuthenticator"] = (_p, sid) => {
      const id = `auth-${++authSeq}`;
      const ctx = sid ? sessionCtx.get(sid) : undefined;
      if (ctx) authById.set(id, ctx);
      return { authenticatorId: id };
    };
    cdp.answers["WebAuthn.addCredential"] = (p) => {
      const ctx = authById.get(p.authenticatorId);
      if (ctx) {
        const m = passkeys.get(ctx) ?? new Map();
        passkeys.set(ctx, m);
        m.set(p.credential.credentialId, { ...p.credential });
      }
      return {};
    };
    cdp.answers["WebAuthn.getCredentials"] = (p) => {
      const ctx = authById.get(p.authenticatorId);
      return { credentials: [...(passkeys.get(ctx ?? "")?.values() ?? [])] };
    };
    cdp.answers["WebAuthn.removeCredential"] = async (p) => {
      hooks.onMethod?.("WebAuthn.removeCredential", p);
      await hooks.beforeRemoveCredential?.(p);
      const ctx = authById.get(p.authenticatorId);
      passkeys.get(ctx ?? "")?.delete(p.credentialId);
      return {};
    };
    cdp.answers["Storage.getCookies"] = async (p) => {
      hooks.onMethod?.("Storage.getCookies", p);
      await hooks.beforeGetCookies?.(p);
      return { cookies: [...(jars.get(p.browserContextId ?? "")?.values() ?? [])] };
    };
    cdp.answers["Storage.setCookies"] = async (p) => {
      hooks.onMethod?.("Storage.setCookies", p);
      await hooks.beforeSetCookies?.(p);
      const jar = jars.get(p.browserContextId ?? "") ?? new Map();
      jars.set(p.browserContextId ?? "", jar);
      for (const c of p.cookies ?? []) {
        const key = `${c.domain}\0${c.path ?? "/"}\0${c.name}`;
        if (c.expires !== undefined && c.expires <= 1) jar.delete(key);
        else jar.set(key, c);
      }
      return {};
    };
    return cdp;
  };

  const host: ChromeHost = {
    async find() { return running; },
    async launch() {
      running = { pid: 100 + ++seq, started: 0, port: 9300 + seq, ws: `ws://127.0.0.1:${9300 + seq}/devtools/browser/b${seq}`, binary: "chrome", headless: true, userAgent: "UA" };
      return running;
    },
    async connect() {
      const cdp = wire(new FakeCdp());
      made.push(cdp);
      return cdp;
    },
    async kill() { running = null; },
  };
  return {
    host,
    made,
    jars,
    passkeys,
    targets,
    hooks,
    disposedContexts,
    leave: (r: Running | null) => { running = r; },
    addTab: (targetId: string, browserContextId: string, url = "https://github.com/") => {
      const info = { targetId, type: "page", url, title: "GitHub", browserContextId };
      targets.set(targetId, info);
      made.at(-1)?.emit("Target.targetCreated", { targetInfo: info });
    },
  };
}

/// Profile-backed fake Farview host: persists cookies & passkeys in FV_PROFILE_DIR (`cookies.json`, `passkeys.json`)
/// across restarts/new hosts, and supports fault injection via `FV_PROFILE_DIR/fail-clear.flag`.
const PROFILE_FAKE_FARVIEW = `#!/usr/bin/env node
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FV_STATE_DIR;
const profile = process.env.FV_PROFILE_DIR;
const url = process.argv[process.argv.length - 1];
fs.mkdirSync(profile, { recursive: true });
fs.writeFileSync(path.join(dir, "url"), url);
const cookiesFile = path.join(profile, "cookies.json");
const passkeysFile = path.join(profile, "passkeys.json");
const logFile = path.join(profile, "ops.log");
const launchLogFile = path.join(profile, "launches.log");
const failClearFile = path.join(profile, "fail-clear.flag");
const failPasskeysSetFile = path.join(profile, "fail-passkeys-set.flag");
const indeterminateEvalFile = path.join(profile, "indeterminate-eval.flag");
const readArr = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return []; } };
const writeArr = (f, a) => fs.writeFileSync(f, JSON.stringify(a));
fs.appendFileSync(launchLogFile, JSON.stringify({ url, cookiesAtStart: readArr(cookiesFile).length }) + "\\n");
const ofHost = (h, d) => {
  const a = String(h || "").toLowerCase().replace(/^\\./, "");
  const b = String(d || "").toLowerCase().replace(/^\\./, "");
  return b === "" || a === b || a.endsWith("." + b);
};
const listen = (on) => new Promise((r) => { const s = net.createServer(on); s.listen(0, "127.0.0.1", () => r(s.address().port)); });
(async () => {
  const port = await listen(() => {});
  const agent = await listen((s) => {
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    s.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32BE(0)) {
        const body = buf.subarray(4, 4 + buf.readUInt32BE(0));
        buf = buf.subarray(4 + body.length);
        let i = 0;
        const int = () => { let shift = 0, u = 0; for (;;) { const c = body[i++]; u |= (c & 0x7f) << shift; shift += 7; if (c < 0x80) break; } u >>>= 0; return (u >>> 1) ^ -(u & 1); };
        const str = () => { const k = int(); const v = body.subarray(i, i + k).toString("utf8"); i += k; return v; };
        const kind = int();
        const value = (v) => { const b = Buffer.from(v, "utf8"); const out = [66]; let n = b.length * 2; while (n >= 0x80) { out.push((n & 0x7f) | 0x80); n >>>= 7; } out.push(n); const msg = Buffer.concat([Buffer.from(out), b]); const head = Buffer.alloc(4); head.writeUInt32BE(msg.length); s.write(Buffer.concat([head, msg])); };
        if (kind === 32) { str(); value(fs.existsSync(indeterminateEvalFile) ? "maybe" : "true"); continue; }
        const verb = str(), arg = str();
        fs.appendFileSync(logFile, (kind === 42 ? "passkeys " : "cookies ") + verb + " " + arg + "\\n");
        if (verb === "clear" && fs.existsSync(failClearFile)) {
          value("error: injected transient clear failure");
          continue;
        }
        if (kind === 42 && verb === "set" && fs.existsSync(failPasskeysSetFile)) {
          value("error: injected passkeys set failure");
          continue;
        }
        if (kind === 35) {
          const all = readArr(cookiesFile);
          if (verb === "get") value(JSON.stringify(all));
          else if (verb === "set") {
            for (const c of JSON.parse(arg)) {
              const idx = all.findIndex((q) => q.domain === c.domain && q.path === c.path && q.name === c.name);
              if (idx >= 0) all[idx] = c; else all.push(c);
            }
            writeArr(cookiesFile, all);
            value("ok");
          } else {
            writeArr(cookiesFile, all.filter((c) => !ofHost(c.domain, arg)));
            value("ok");
          }
        } else if (kind === 42) {
          const all = readArr(passkeysFile);
          if (verb === "get") value(JSON.stringify(all.filter((p) => ofHost(p.rpId, arg))));
          else if (verb === "set") {
            for (const p of JSON.parse(arg)) {
              const idx = all.findIndex((q) => q.credentialId === p.credentialId);
              if (idx >= 0) all[idx] = p; else all.push(p);
            }
            writeArr(passkeysFile, all);
            value("ok");
          } else {
            writeArr(passkeysFile, all.filter((p) => !ofHost(p.rpId, arg)));
            value("ok");
          }
        }
      }
    });
  });
  const frame = await listen((s) => { s.on("error", () => {}); });
  fs.writeFileSync(path.join(dir, "host.json"), JSON.stringify({ pid: process.pid, port, agent, frame }));
})();
process.on("SIGTERM", () => process.exit(0));
`;

async function makeFakeFarviewEnv(root: string, sessions: string[]) {
  await mkdir(join(root, "release", "bin"), { recursive: true });
  await writeFile(join(root, "release", "bin", "host.exe"), PROFILE_FAKE_FARVIEW);
  await chmod(join(root, "release", "bin", "host.exe"), 0o755);
  let raw: any = { browser: { farview: join(root, "release"), sessions } };
  const events: string[] = [];
  const shown: ScreenSource[] = [];
  const screens = {
    add: (s: ScreenSource) => {
      events.push(`publish:${s.id}`);
      shown.push(s);
      return () => {
        const idx = shown.indexOf(s);
        if (idx >= 0) shown.splice(idx, 1);
      };
    },
  } as unknown as Screens;
  const makeTabs = () => new FarviewTabs({ dir: join(root, "fv-data"), config: () => farviewConfig(raw), screens });
  return { root, events, shown, makeTabs, setConfig: (r: any) => (raw = r) };
}

test("proactive revocation: device removal, vault membership removal, item deletion, and plain item deletion immediately strip active Chrome sign-ins without renewal writeback", async () => {
  const dir = await scratch("bsr-proactive-");
  const chrome = fakeChrome();
  const { clock } = testClock();
  const browsers = new Browsers({ later: () => () => {}, dir: join(dir, "browser"), chrome: chrome.host, clock });
  const returned: string[] = [];
  browsers.onTakenOut((_s, req) => returned.push(req));

  const db = new DatabaseSync(":memory:");
  const vaults = vaultStore(db);
  const plain = plainStore(db);
  const ws = "ws_1";
  const session = "chat:c-1";
  const dev = makeEd25519();
  let currentLock: LockState | null = makeLock(ws, "alice", "alice@example.test", "dev_1", dev.key);
  let nowMs = 1_700_000_000_000;
  const { hub } = makeHub(ws, session);

  const secrets = new Secrets({
    db,
    vaults,
    plain,
    hub,
    data: dir,
    home: () => ws,
    lock: () => currentLock,
    now: () => nowMs,
    browsers: {
      cookies: (s, sites, st) => browsers.cookies(s, sites, st),
      signIn: (s, d) => browsers.signIn(s, d),
      extendSignIn: (s, r, u) => browsers.extendSignIn(s, r, u),
      passkeysIn: (s, d) => browsers.passkeysIn(s, d),
      revokeSignIn: (s, r) => browsers.revokeSignIn(s, r),
      reconcileSignIns: (fn) => browsers.reconcileSignIns(fn),
    },
  });

  const makeEncVaultAndGrant = async (vaultId: string, itemId: string, reqId: string, site: string) => {
    const v: Vault = {
      v: 1, ws, id: vaultId, seq: 0, epoch: 0, name: "mine", owner: "alice", members: ["alice"], lasts: "chat", keys: [], at: 1,
      sig: { key: dev.key, alg: "Ed25519", sig: "00".repeat(64) },
    };
    vaults.putVault(v);
    const it: Item = {
      v: 1, ws, vault: vaultId, id: itemId, version: 0, epoch: 0, ct: "e", at: 1,
      listing: { name: `${site} login`, kind: "browser", modes: ["browser"], hosts: [site] },
      sig: { key: dev.key, alg: "Ed25519", sig: "00".repeat(64) },
    };
    vaults.putItem(it);
    const pub = secrets.keeper.open(reqId);
    const req: Request = {
      id: reqId, ws, vault: vaultId, item: itemId, session, chat: "CHAT/1", mode: "browser", reason: "test",
      box: pub, at: Math.floor(nowMs / 1000), status: "pending",
    };
    const cookiesJson = keptOf({
      cookies: [{ name: "sid", value: `tok-${reqId}`, domain: site, path: "/" }],
      passkeys: [{ credentialId: `pk-${reqId}`, rpId: site, privateKey: "cGs=", signCount: 1 }],
    });
    const secretPayload = Buffer.from(JSON.stringify({ kind: "browser", name: `${site} login`, fields: { cookies: cookiesJson } }), "utf8");
    const sealed = seal(pub, secretPayload, grantContext(ws, reqId));
    const grantUnsigned = {
      v: 1 as const, ws, request: reqId, vault: vaultId, item: itemId, mode: "browser" as const, hosts: [site],
      scope: "chat" as const, exp: Math.floor(nowMs / 1000) + 86400, secret: sealed, at: Math.floor(nowMs / 1000),
    };
    const grant = dev.signObj(grantUnsigned, TAG.grant) as unknown as Grant;
    assert.equal(secrets.keeper.accept(currentLock!, v, it, req, grant, "alice"), null);
    await browsers.signIn(session, { request: reqId, workspace: ws, sites: [site], cookies: cookiesJson, until: grant.exp });
    return { v, it };
  };

  try {
    const ctx = await browsers.context(session);
    chrome.addTab("t1", ctx);
    await settle();

    // 1. Item deletion automatically triggers VaultStore.onChange -> secrets.recheck -> Chrome cookie & passkey removal
    const g1 = await makeEncVaultAndGrant("v_01AAAAAAAAAAAAAAAAAAAAAAAA", "i_01AAAAAAAAAAAAAAAAAAAAAAAA", "r_itemdel", "github.com");
    assert.equal(chrome.jars.get(ctx)!.size, 1);
    assert.equal(chrome.passkeys.get(ctx)!.size, 1);
    vaults.putItem({ ...g1.it, version: 1, deleted: true, listing: undefined });
    await settle();
    await browsers.whenIdle(session);
    assert.equal(chrome.jars.get(ctx)!.size, 0, "deleted item immediately evicted Chrome cookies");
    assert.equal(chrome.passkeys.get(ctx)!.size, 0, "deleted item immediately evicted Chrome passkeys");
    assert.equal(secrets.keeper.active(session, "r_itemdel"), false);

    // 2. Vault member removal automatically triggers VaultStore.onChange -> eviction
    const g2 = await makeEncVaultAndGrant("v_01BBBBBBBBBBBBBBBBBBBBBBBB", "i_01BBBBBBBBBBBBBBBBBBBBBBBB", "r_memrem", "gitlab.com");
    assert.equal(chrome.jars.get(ctx)!.size, 1);
    vaults.putVault({ ...g2.v, seq: 1, members: ["bob"] });
    await settle();
    await browsers.whenIdle(session);
    assert.equal(chrome.jars.get(ctx)!.size, 0, "removed vault member immediately evicted Chrome cookies");
    assert.equal(secrets.keeper.active(session, "r_memrem"), false);

    // 3. Device removal from lock + secrets.recheck() immediately evicts
    await makeEncVaultAndGrant("v_01CCCCCCCCCCCCCCCCCCCCCCCC", "i_01CCCCCCCCCCCCCCCCCCCCCCCC", "r_devrem", "linear.app");
    assert.equal(chrome.jars.get(ctx)!.size, 1);
    currentLock = { ...currentLock!, devices: new Map() };
    secrets.recheck(ws);
    await settle();
    await browsers.whenIdle(session);
    assert.equal(chrome.jars.get(ctx)!.size, 0, "removed device immediately evicted Chrome cookies");
    assert.equal(chrome.passkeys.get(ctx)!.size, 0, "removed device immediately evicted Chrome passkeys");
    assert.equal(secrets.keeper.active(session, "r_devrem"), false);

    // 4. Plain library item deletion immediately evicts & deletes stale vault_grants row
    currentLock = null; // no security mode -> plain library active
    const plainItem: PlainItem = {
      ws, id: "i_01DDDDDDDDDDDDDDDDDDDDDDDD", owner: "alice@example.test", version: 0, kind: "browser", name: "plain site",
      fields: { cookies: JSON.stringify([{ name: "ps", value: "v1", domain: "example.org", path: "/" }]) }, notes: "",
      listing: { name: "plain site", kind: "browser", modes: ["browser"], hosts: ["example.org"] }, at: Math.floor(nowMs / 1000),
    };
    plain.put(plainItem);
    const plainReq: Request = {
      id: "r_plain", ws, vault: PLAIN, item: plainItem.id, session, chat: "CHAT/1", mode: "browser", reason: "test",
      box: "", at: Math.floor(nowMs / 1000), status: "pending", owner: "alice@example.test",
    };
    assert.equal(
      secrets.keeper.hold(plainReq, { scope: "chat", hosts: ["example.org"], listing: plainItem.listing!, lasts: "chat" }, { kind: "browser", name: "plain site", fields: plainItem.fields }),
      null,
    );
    await browsers.signIn(session, { request: "r_plain", workspace: ws, sites: ["example.org"], cookies: plainItem.fields.cookies!, until: Math.floor(nowMs / 1000) + 86400 });
    assert.equal(chrome.jars.get(ctx)!.size, 1);
    plain.put({ ...plainItem, version: 1, deleted: true, listing: undefined, fields: {} });
    await settle();
    await browsers.whenIdle(session);
    assert.equal(chrome.jars.get(ctx)!.size, 0, "deleted plain item immediately evicted Chrome cookies");
    assert.equal(secrets.keeper.active(session, "r_plain"), false);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM vault_grants WHERE id = ?").get("r_plain")?.n, 0, "stale plain vault_grants row removed");

    // Crucial security invariant: NONE of the revoked sign-ins triggered renewal writeback!
    assert.deepEqual(returned, [], "revoked sign-ins must never trigger onTakenOut renewal writeback");
  } finally {
    await secrets.close();
    await browsers.close();
    db.close();
  }
});

test("crash-restart reconciliation (Chrome): awaits reconcile before publishing tabs, strips lost encrypted grants before screens.add, keeps valid once/plain grants", async () => {
  const dir = await scratch("bsr-chrome-crash-");
  const chrome = fakeChrome();
  const { clock } = testClock();
  const session = "chat:c-crash";

  // Station 1 injects an encrypted sign-in (r_enc) and a valid plain one-use sign-in (r_plain) into Chrome.
  const first = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock });
  const ctx = await first.context(session);
  chrome.addTab("tab-1", ctx);
  await settle();
  await first.signIn(session, {
    request: "r_enc", workspace: "ws1", sites: ["github.com"],
    cookies: keptOf({
      cookies: [{ name: "gh", value: "secret", domain: "github.com", path: "/" }],
      passkeys: [{ credentialId: "pk-gh", rpId: "github.com", privateKey: "cGs=", signCount: 0 }],
    }),
    until: 999999,
  });
  await first.signIn(session, {
    request: "r_plain", workspace: "ws1", sites: ["docs.example.com"],
    cookies: JSON.stringify([{ name: "doc", value: "ok", domain: "docs.example.com", path: "/" }]),
    until: 999999,
  });
  const status = first.station.status();
  await first.close();

  // Simulate crash-restart: Chrome stays running with the same ws and live cookies.
  chrome.leave({ pid: 99, started: 0, port: 9301, ws: status.ws!, binary: "chrome", headless: true, userAgent: "UA" });
  const order: string[] = [];
  chrome.hooks.onMethod = (m) => { if (m === "Storage.setCookies") order.push("strip-cookies"); };
  const baseScreens = makeScreens();
  const screens: Screens = {
    ...baseScreens,
    add: (s) => {
      order.push(`publish:${s.id}`);
      return baseScreens.add(s);
    },
  };

  const next = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock, screens, awaitReconcile: true });
  const returned: string[] = [];
  next.onTakenOut((_s, req) => returned.push(req));
  try {
    const resuming = next.resume();
    await settle();
    // While reconciliation hasn't run, NO tabs may be published yet!
    assert.deepEqual(order.filter((x) => x.startsWith("publish:")), [], "tabs must not publish before Keeper reconciliation");

    // Reconcile: encrypted grant r_enc was lost on crash; r_plain survived.
    await next.reconcileSignIns((s, r) => s === session && r === "r_plain");
    await resuming;
    await settle();

    // Stripping github.com cookies MUST precede publishing tab-1 to screens!
    const stripIdx = order.indexOf("strip-cookies");
    const pubIdx = order.indexOf("publish:browser:tab-1");
    assert.ok(stripIdx >= 0 && pubIdx > stripIdx, `expected strip before publish, got: ${JSON.stringify(order)}`);
    assert.deepEqual([...chrome.jars.get(ctx)!.values()].map((c) => c.domain), ["docs.example.com"], "revoked github.com stripped, active docs.example.com kept");
    assert.deepEqual(returned, [], "crash-lost sign-in must not emit renewal");
  } finally {
    await next.close();
  }
});

test("Chrome transient cleanup error isolates active DevTools WebSocket, blocks open()/endpoint(), retains contexts.json, and recovers on backoff retry; persistent failure disposes context", async () => {
  const dir = await scratch("bsr-chrome-iso-");
  const chrome = fakeChrome();
  const { clock, adjust } = testClock();
  const session = "chat:c-iso";

  // Spin up a real local WebSocket upstream + browserDoor to verify live agent WebSocket severance on isolate!
  const upstreamWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((res, rej) => { upstreamWss.once("listening", () => res()); upstreamWss.once("error", rej); });
  const upPort = (upstreamWss.address() as { port: number }).port;
  const origLaunch = chrome.host.launch.bind(chrome.host);
  chrome.host.launch = async () => {
    const r = await origLaunch();
    return { ...r, ws: `ws://127.0.0.1:${upPort}` };
  };

  const browsers = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock });
  const route = browserDoor(browsers);
  let door: Awaited<ReturnType<typeof openAgentsDoor>> | null = null;
  try {
    door = await openAgentsDoor({ port: 0 }, new McpEndpoint(() => undefined, []), () => ({ status: 404, body: {} }), () => null, () => [route]);
    const ctx = await browsers.context(session);
    chrome.addTab("t-iso", ctx);
    await browsers.signIn(session, {
      request: "r_iso", workspace: "ws1", sites: ["github.com"],
      cookies: keptOf({
        cookies: [{ name: "sid", value: "v1", domain: "github.com", path: "/" }],
        passkeys: [{ credentialId: "pk-iso", rpId: "github.com", privateKey: "cGs=", signCount: 1 }],
      }),
      until: 999999,
    });
    await settle();

    // Open an active agent WebSocket through browserDoor.
    const wsUrl = `ws://127.0.0.1:${door.port}${sessionPath(session)}`;
    const agentWs = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => { agentWs.once("open", () => res()); agentWs.once("error", rej); });
    const agentClosed = new Promise<void>((res) => agentWs.once("close", () => res()));

    // Inject 1 transient error on Storage.setCookies.
    let failCount = 1;
    chrome.hooks.beforeSetCookies = () => {
      if (failCount-- > 0) throw new Error("transient CDP timeout");
    };
    await assert.rejects(browsers.revokeSignIn(session, "r_iso"), /transient CDP timeout/);

    // 1. Active agent WebSocket MUST be severed immediately!
    await agentClosed;
    assert.equal(agentWs.readyState, WebSocket.CLOSED);

    // 2. contexts.json MUST retain r_iso marked revoked: true.
    await settle();
    const kept = JSON.parse(await readFile(join(dir, "contexts.json"), "utf8"));
    assert.equal(kept.signedIn[session]?.[0]?.revoked, true, "dirty revoked sign-in persisted in contexts.json");

    // 3. While transient error persists, open() and endpoint() MUST fail closed!
    failCount = 1;
    await assert.rejects(browsers.open(session), /transient CDP timeout/);
    failCount = 1;
    await assert.rejects(browsers.endpoint(session), /transient CDP timeout/);

    // 4. Clear error and advance clock 250ms -> backoff retry cleans up automatically!
    failCount = 0;
    await adjust(250);
    await settle();
    assert.equal(chrome.jars.get(ctx)!.size, 0, "backoff retry cleared cookies");
    assert.equal(chrome.passkeys.get(ctx)!.size, 0, "backoff retry cleared passkeys");
    assert.ok((await browsers.open(session)).gate.context === ctx, "open() succeeds once clean");

    // 5. Persistent cleanup error (3 failures) escalates to Target.disposeBrowserContext!
    await browsers.signIn(session, {
      request: "r_persist", workspace: "ws1", sites: ["github.com"],
      cookies: JSON.stringify([{ name: "sid", value: "v2", domain: "github.com", path: "/" }]),
      until: 999999,
    });
    chrome.hooks.beforeSetCookies = () => { throw new Error("persistent CDP error"); };
    await assert.rejects(browsers.revokeSignIn(session, "r_persist"), /persistent CDP error/);
    await adjust(250); // attempt 2 fails
    await settle();
    assert.equal(chrome.disposedContexts.length, 0);
    await adjust(500); // attempt 3 -> escalates to disposeBrowserContext!
    await settle();
    assert.deepEqual(chrome.disposedContexts, [ctx], "persistent cleanup failure disposed Chrome context fail-closed");
    assert.equal(chrome.jars.has(ctx), false, "disposed context jar gone");
  } finally {
    await door?.close();
    upstreamWss.close();
    await browsers.close();
  }
});

test("Farview crash-restart pre-publication cleanup, engine-switch preservation, and transient failure host isolation + retry", { skip: process.platform === "win32" && "fake host uses #! script" }, async () => {
  const root = await scratch("bsr-fv-");
  const session = "chat:fv-1";
  const fv = await makeFakeFarviewEnv(root, [session]);
  const chrome = fakeChrome();
  const { clock } = testClock();

  // 1. Station 1 signs into github.com on Farview, leaving host.exe alive across crash-restart.
  const b1 = new Browsers({ later: () => () => {}, dir: join(root, "browser"), chrome: chrome.host, clock });
  const tabs1 = fv.makeTabs();
  b1.useFarview(tabs1);
  try {
    await b1.signIn(session, {
      request: "r_fv_crash", workspace: "ws1", sites: ["github.com"],
      cookies: keptOf({
        cookies: [{ name: "gh_fv", value: "tok1", domain: "github.com", path: "/" }],
        passkeys: [{ credentialId: "pk-fv", rpId: "github.com", privateKey: "cGs=", signCount: 1 }],
      }),
      until: 999999,
    });
    assert.equal((await tabs1.cookies(session)).length, 1);
    assert.equal((await tabs1.passkeys(session)).length, 1);
    tabs1.close(); // host.exe stays alive
    await b1.close();

    // 2. Station 2 crash-restarts with awaitReconcile: true -> resume() must NOT publish until reconciled & cleaned!
    const b2 = new Browsers({ later: () => () => {}, dir: join(root, "browser"), chrome: chrome.host, clock, awaitReconcile: true });
    const tabs2 = fv.makeTabs();
    b2.useFarview(tabs2);
    const returned: string[] = [];
    b2.onTakenOut((_s, req) => returned.push(req));
    try {
      const resuming = tabs2.resume();
      await settle();
      assert.equal(fv.shown.length, 0, "Farview tab must not publish before Keeper reconciliation");

      await b2.reconcileSignIns(() => false);
      await resuming;
      await settle();

      const profile = join(root, "fv-data", chatDir(session), "profile");
      assert.deepEqual(JSON.parse(await readFile(join(profile, "cookies.json"), "utf8")), [], "Farview cookies stripped before publish");
      assert.deepEqual(JSON.parse(await readFile(join(profile, "passkeys.json"), "utf8")), [], "Farview passkeys stripped before publish");
      assert.equal(fv.shown.length, 1, "clean Farview tab published after pre-publication cleanup");
      assert.deepEqual(returned, [], "crash-lost Farview sign-in must not emit renewal");

      // 3. Inject transient failure on Farview clear -> running host.exe MUST be isolated (killed) immediately!
      await b2.signIn(session, {
        request: "r_fv_iso", workspace: "ws1", sites: ["github.com"],
        cookies: JSON.stringify([{ name: "gh_fv", value: "tok2", domain: "github.com", path: "/" }]),
        until: 999999,
      });
      const tab0File = JSON.parse(await readFile(join(root, "fv-data", chatDir(session), "tabs", "0", "host.json"), "utf8"));
      assert.equal(groupAlive(tab0File.pid), true);

      const failFlag = join(profile, "fail-clear.flag");
      await writeFile(failFlag, "1");
      await assert.rejects(b2.revokeSignIn(session, "r_fv_iso"), /injected transient clear failure/);
      assert.equal(groupAlive(tab0File.pid), false, "running Farview host killed fail-closed on transient clear failure");
      assert.equal(fv.shown.length, 0, "Farview screen detached fail-closed");

      // While fail flag persists, starting Farview again MUST fail closed (never publish dirty host)!
      await assert.rejects(tabs2.endpoint(session), /injected transient clear failure/);
      assert.equal(fv.shown.length, 0, "dirty Farview host never published while cleanup fails");

      // Remove fail flag -> next endpoint() cleans pre-publication and publishes clean tab!
      await rm(failFlag);
      await tabs2.endpoint(session);
      assert.deepEqual(JSON.parse(await readFile(join(profile, "cookies.json"), "utf8")), [], "pre-publication cleanup stripped cookies on restart");
      assert.equal(fv.shown.length, 1, "clean tab published after recovery");

      // 4. Engine-switch preservation: Farview sign-in survives Chrome restart & is scrubbed even after switching to Chrome!
      await b2.signIn(session, {
        request: "r_fv_switch", workspace: "ws1", sites: ["github.com"],
        cookies: JSON.stringify([{ name: "gh_fv", value: "tok3", domain: "github.com", path: "/" }]),
        until: 999999,
      });
      await tabs2.choose(session, "chrome"); // stops Farview host, leaves profile on disk
      assert.equal(b2.isFarview(session), false);
      // Launch a new Chrome (ws changes): must NOT wipe Farview signedIn tracking!
      await b2.context(session);
      await b2.revokeSignIn(session, "r_fv_switch"); // spawns private ephemeral host to scrub profile on disk!
      assert.deepEqual(JSON.parse(await readFile(join(profile, "cookies.json"), "utf8")), [], "Farview profile scrubbed even after chat switched to Chrome");
    } finally {
      await tabs2.closeOf(session).catch(() => {});
      await b2.close();
    }
  } finally {
    await tabs1.closeOf(session).catch(() => {});
  }
});

test("concurrent signIn vs revokeSignIn race leaves zero cookies/passkeys behind", async () => {
  const dir = await scratch("bsr-race-");
  const chrome = fakeChrome();
  const { clock } = testClock();
  const browsers = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock });
  const session = "chat:race";
  try {
    const ctx = await browsers.context(session);
    chrome.addTab("t-race", ctx);
    let releaseSet!: () => void;
    let enteredSet!: () => void;
    const setEntered = new Promise<void>((r) => (enteredSet = r));
    let firstSet = true;
    chrome.hooks.beforeSetCookies = async () => {
      if (!firstSet) return;
      firstSet = false;
      enteredSet();
      await new Promise<void>((r) => (releaseSet = r));
    };
    const pSign = browsers.signIn(session, {
      request: "r_race", workspace: "ws1", sites: ["github.com"],
      cookies: keptOf({
        cookies: [{ name: "sid", value: "race", domain: "github.com", path: "/" }],
        passkeys: [{ credentialId: "pk-race", rpId: "github.com", privateKey: "cGs=", signCount: 0 }],
      }),
      until: 999999,
    });
    await setEntered;
    const pRevoke = browsers.revokeSignIn(session, "r_race");
    releaseSet();
    await Promise.all([pSign, pRevoke]);
    assert.equal(chrome.jars.get(ctx)!.size, 0, "zero cookies left after concurrent signIn + revokeSignIn");
    assert.equal(chrome.passkeys.get(ctx)!.size, 0, "zero passkeys left after concurrent signIn + revokeSignIn");
  } finally {
    await browsers.close();
  }
});

test("durable contexts.json write failure refuses signIn before injecting; partial injection failure rolls back", async () => {
  const dir = await scratch("bsr-durable-");
  const chrome = fakeChrome();
  const { clock } = testClock();
  const session = "chat:durable";
  const browsers = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock });
  try {
    const ctx = await browsers.context(session);
    chrome.addTab("t-dur", ctx);
    // Drain context()'s fire-and-forget contexts.json write via a durable signIn on a separate session
    // so replacing contexts.json with a directory cannot race with the initial rename (EEXIST).
    await browsers.signIn("chat:durable-seed", {
      request: "r_seed", workspace: "ws1", sites: ["seed.example"],
      cookies: JSON.stringify([{ name: "seed", value: "1", domain: "seed.example", path: "/" }]),
      until: 999999,
    });
    // Replace contexts.json with a non-empty directory after startup so rename fails with EISDIR/ENOTEMPTY.
    await rm(join(dir, "contexts.json"), { recursive: true, force: true });
    await mkdir(join(dir, "contexts.json"), { recursive: true });
    await writeFile(join(dir, "contexts.json", "keep"), "1");
    await assert.rejects(
      browsers.signIn(session, {
        request: "r_dur", workspace: "ws1", sites: ["github.com"],
        cookies: JSON.stringify([{ name: "sid", value: "v1", domain: "github.com", path: "/" }]),
        until: 999999,
      }),
    );
    assert.equal(chrome.jars.get(ctx)!.size, 0, "no cookies injected when contexts.json write fails");

    // Remove the blocking directory so writes succeed; now inject a passkeys.put failure after cookies succeeded.
    await rm(join(dir, "contexts.json"), { recursive: true, force: true });
    const keys = await browsers.station.passkeys();
    const origPut = keys.put.bind(keys);
    keys.put = async () => { throw new Error("injected passkeys.put failure"); };
    await assert.rejects(
      browsers.signIn(session, {
        request: "r_partial", workspace: "ws1", sites: ["github.com"],
        cookies: keptOf({
          cookies: [{ name: "sid", value: "partial", domain: "github.com", path: "/" }],
          passkeys: [{ credentialId: "pk-p", rpId: "github.com", privateKey: "cGs=", signCount: 0 }],
        }),
        until: 999999,
      }),
      /injected passkeys.put failure/,
    );
    assert.equal(chrome.jars.get(ctx)!.size, 0, "partial signIn failure rolled back already-injected cookies");
    keys.put = origPut;
  } finally {
    await browsers.close();
  }
});

test("engine switch Farview -> Chrome keeps both (request, engine) entries and revokes both; legacy engine-undefined survives Chrome restart", { skip: process.platform === "win32" && "fake host uses #! script" }, async () => {
  const root = await scratch("bsr-dual-eng-");
  const session = "chat:dual";
  const fv = await makeFakeFarviewEnv(root, [session]);
  const chrome = fakeChrome();
  const { clock } = testClock();

  const b = new Browsers({ later: () => () => {}, dir: join(root, "browser"), chrome: chrome.host, clock });
  const tabs = fv.makeTabs();
  b.useFarview(tabs);
  try {
    // Sign in with request r_same on Farview.
    await b.signIn(session, {
      request: "r_same", workspace: "ws1", sites: ["github.com"],
      cookies: JSON.stringify([{ name: "gh", value: "fv-tok", domain: "github.com", path: "/" }]),
      until: 999999,
    });
    const profile = join(root, "fv-data", chatDir(session), "profile");
    assert.equal(JSON.parse(await readFile(join(profile, "cookies.json"), "utf8")).length, 1);

    // Switch chat to Chrome and sign in the SAME request r_same into Chrome (as onFresh -> signInAgain does).
    await tabs.choose(session, "chrome");
    const ctx = await b.context(session);
    await b.signIn(session, {
      request: "r_same", workspace: "ws1", sites: ["github.com"],
      cookies: JSON.stringify([{ name: "gh", value: "ch-tok", domain: "github.com", path: "/" }]),
      until: 999999,
    });
    assert.equal(chrome.jars.get(ctx)!.size, 1);

    // Revoking r_same MUST scrub BOTH Chrome AND the offline Farview profile!
    await b.revokeSignIn(session, "r_same");
    assert.equal(chrome.jars.get(ctx)!.size, 0, "Chrome cookies cleared on revoke");
    assert.deepEqual(JSON.parse(await readFile(join(profile, "cookies.json"), "utf8")), [], "Farview profile cookies ALSO cleared on revoke");
  } finally {
    await tabs.closeOf(session).catch(() => {});
    await b.close();
  }

  // Legacy contexts.json entry (without `engine` field) MUST survive Chrome restart even BEFORE useFarview() is attached!
  const root2 = await scratch("bsr-legacy-");
  const fv2 = await makeFakeFarviewEnv(root2, [session]);
  const profile2 = join(root2, "fv-data", chatDir(session), "profile");
  await mkdir(profile2, { recursive: true });
  await writeFile(join(profile2, "cookies.json"), JSON.stringify([{ name: "leg", value: "1", domain: "github.com", path: "/" }]));
  await mkdir(join(root2, "browser"), { recursive: true });
  await writeFile(join(root2, "browser", "contexts.json"), JSON.stringify({
    ws: "ws://127.0.0.1:9999/old-chrome",
    contexts: { [session]: "old-ctx" },
    signedIn: { [session]: [{ request: "r_legacy", workspace: "ws1", sites: ["github.com"], until: 999999 }] },
  }));
  const chrome2 = fakeChrome();
  const b2 = new Browsers({ later: () => () => {}, dir: join(root2, "browser"), chrome: chrome2.host, clock, awaitReconcile: true });
  const tabs2 = fv2.makeTabs();
  try {
    // Production order: Chrome starts & reconciles BEFORE BrowserLive calls useFarview(tabs2)!
    await b2.context("chat:other");
    await b2.reconcileSignIns(() => false);
    b2.useFarview(tabs2);
    await settle();
    await b2.whenIdle(session);
    assert.deepEqual(JSON.parse(await readFile(join(profile2, "cookies.json"), "utf8")), [], "legacy engine-undefined entry survived Chrome restart before useFarview and scrubbed Farview once attached");
  } finally {
    await tabs2.closeOf(session).catch(() => {});
    await b2.close();
  }
});

test("Chrome isolation severs in-flight WebSocket handshake and detaches published tab screens until clean", async () => {
  const dir = await scratch("bsr-chrome-screen-iso-");
  const chrome = fakeChrome();
  const { clock, adjust } = testClock();
  const session = "chat:scr-iso";
  const shown: ScreenSource[] = [];
  const screens: Screens = {
    ...makeScreens(),
    add: (s) => {
      shown.push(s);
      return () => {
        const idx = shown.indexOf(s);
        if (idx >= 0) shown.splice(idx, 1);
      };
    },
  };

  // Hold upstream WS upgrade until we trigger isolation mid-handshake.
  const upstreamWss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await new Promise<void>((res, rej) => { upstreamWss.once("listening", () => res()); upstreamWss.once("error", rej); });
  const upPort = (upstreamWss.address() as { port: number }).port;
  const origLaunch = chrome.host.launch.bind(chrome.host);
  chrome.host.launch = async () => {
    const r = await origLaunch();
    return { ...r, ws: `ws://127.0.0.1:${upPort}` };
  };

  const browsers = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock, screens });
  let releaseOpen!: () => void;
  let openEntered!: () => void;
  const enteredOpen = new Promise<void>((r) => (openEntered = r));
  const origOpen = browsers.open.bind(browsers);
  let holdNextOpen = false;
  browsers.open = async (s: string) => {
    if (holdNextOpen) {
      holdNextOpen = false;
      const res = await origOpen(s);
      openEntered();
      await new Promise<void>((r) => (releaseOpen = r));
      return res;
    }
    return origOpen(s);
  };

  const route = browserDoor(browsers);
  let door: Awaited<ReturnType<typeof openAgentsDoor>> | null = null;
  try {
    door = await openAgentsDoor({ port: 0 }, new McpEndpoint(() => undefined, []), () => ({ status: 404, body: {} }), () => null, () => [route]);
    const ctx = await browsers.context(session);
    chrome.addTab("t-scr", ctx);
    await settle();
    assert.equal(shown.length, 1, "tab screen initially published");

    await browsers.signIn(session, {
      request: "r_scr", workspace: "ws1", sites: ["github.com"],
      cookies: JSON.stringify([{ name: "sid", value: "1", domain: "github.com", path: "/" }]),
      until: 999999,
    });

    // Start an agent WebSocket upgrade and pause mid-open() handshake.
    holdNextOpen = true;
    const agentWs = new WebSocket(`ws://127.0.0.1:${door.port}${sessionPath(session)}`);
    const wsError = new Promise<Error>((res) => agentWs.once("error", (e) => res(e as Error)));
    await enteredOpen;

    // Trigger a transient cleanup error -> isolation fires WHILE WebSocket is still in open()!
    let fail = true;
    chrome.hooks.beforeSetCookies = () => { if (fail) throw new Error("transient tab iso"); };
    await assert.rejects(browsers.revokeSignIn(session, "r_scr"), /transient tab iso/);

    // 1. Published tab screen MUST be detached immediately!
    assert.equal(shown.length, 0, "published Chrome tab screen detached while isolated");
    // 2. Release paused open() -> in-flight WebSocket handshake MUST fail closed (503)!
    releaseOpen();
    const err = await wsError;
    assert.match(err.message, /503/);

    // 3. Once transient error clears and retry succeeds, tab screen is restored!
    fail = false;
    await adjust(250);
    await settle();
    await browsers.whenIdle(session);
    assert.equal(chrome.jars.get(ctx)!.size, 0);
    assert.equal(shown.length, 1, "Chrome tab screen restored once clean");
  } finally {
    await door?.close();
    upstreamWss.close();
    await browsers.close();
  }
});

test("Farview pre-start cleans on about:blank before non-blank URL, reaps orphan .clean-* on resume, fails closed on indeterminate probe, and retries missing binary", { skip: process.platform === "win32" && "fake host uses #! script" }, async () => {
  const root = await scratch("bsr-fv-hard-");
  const session = "chat:fv-hard";
  const fv = await makeFakeFarviewEnv(root, [session]);
  const chrome = fakeChrome();
  const { clock, adjust } = testClock();

  // Seed dirty Farview sign-in + offline profile + saved non-blank URL + orphan .clean-99 dir.
  const chatPath = join(root, "fv-data", chatDir(session));
  const profile = join(chatPath, "profile");
  await mkdir(profile, { recursive: true });
  await mkdir(join(chatPath, "tabs", "0"), { recursive: true });
  await mkdir(join(chatPath, "tabs", ".clean-999-1"), { recursive: true });
  await writeFile(join(chatPath, "session"), session);
  await writeFile(join(chatPath, "tabs", "0", "url"), "https://secret.example.test/dashboard");
  await writeFile(join(profile, "cookies.json"), JSON.stringify([{ name: "sec", value: "1", domain: "secret.example.test", path: "/" }]));
  await mkdir(join(root, "browser"), { recursive: true });
  await writeFile(join(root, "browser", "contexts.json"), JSON.stringify({
    ws: "",
    contexts: {},
    signedIn: { [session]: [{ request: "r_prestart", workspace: "ws1", sites: ["secret.example.test"], until: 999999, engine: "farview", revoked: true }] },
  }));

  const b = new Browsers({ later: () => () => {}, dir: join(root, "browser"), chrome: chrome.host, clock });
  const tabs = fv.makeTabs();
  b.useFarview(tabs);
  try {
    // 1. resume() reaps orphan .clean-* directory itself.
    await tabs.resume();
    await assert.rejects(stat(join(chatPath, "tabs", ".clean-999-1")));

    // 2. Starting tab 0 with saved URL https://secret.example.test/dashboard MUST first scrub cookies on about:blank!
    await tabs.endpoint(session);
    const launches = (await readFile(join(profile, "launches.log"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(launches.length >= 2, `expected ephemeral about:blank then target launch, got ${JSON.stringify(launches)}`);
    assert.equal(launches[0].url, "about:blank");
    const targetLaunch = launches.find((l) => l.url === "https://secret.example.test/dashboard");
    assert.ok(targetLaunch, "target URL host eventually launched");
    assert.equal(targetLaunch.cookiesAtStart, 0, "revoked cookies were already scrubbed before non-blank URL launched");

    // 3. Indeterminate authenticator probe MUST fail closed (never silently drop passkey revocation).
    await b.signIn(session, {
      request: "r_probe", workspace: "ws1", sites: ["github.com"],
      cookies: keptOf({
        cookies: [{ name: "gh", value: "1", domain: "github.com", path: "/" }],
        passkeys: [{ credentialId: "pk-1", rpId: "github.com", privateKey: "cGs=", signCount: 0 }],
      }),
      until: 999999,
    });
    // Restart host so cached `host.authenticator` is cleared, then enable indeterminate probe flag.
    await tabs.stop(session);
    const indetFlag = join(profile, "indeterminate-eval.flag");
    await writeFile(indetFlag, "1");
    await assert.rejects(b.revokeSignIn(session, "r_probe"), /indeterminate authenticator probe/);
    assert.equal(JSON.parse(await readFile(join(profile, "passkeys.json"), "utf8")).length, 1, "passkey not forgotten on indeterminate probe");
    await rm(indetFlag);
    await settle();
    await adjust(250);
    await settle();
    await b.whenIdle(session);
    assert.deepEqual(
      JSON.parse(await readFile(join(profile, "passkeys.json"), "utf8")),
      [],
      `backoff retry cleared passkeys once probe recovered (ops=${await readFile(join(profile, "ops.log"), "utf8").catch(() => "")})`,
    );

    // 4. Missing Farview host binary schedules backoff retry instead of silently giving up!
    await b.signIn(session, {
      request: "r_nobin", workspace: "ws1", sites: ["github.com"],
      cookies: JSON.stringify([{ name: "gh", value: "2", domain: "github.com", path: "/" }]),
      until: 999999,
    });
    await tabs.stop(session);
    fv.setConfig({ browser: { farview: join(root, "missing-release"), sessions: [session] } });
    await assert.rejects(b.revokeSignIn(session, "r_nobin"), /host binary is unavailable/);
    // Restore binary config and advance backoff timer -> retry scrubs profile automatically!
    fv.setConfig({ browser: { farview: join(root, "release"), sessions: [session] } });
    await adjust(250);
    await settle();
    await b.whenIdle(session);
    assert.deepEqual(JSON.parse(await readFile(join(profile, "cookies.json"), "utf8")), [], "missing-binary retry scrubbed Farview profile once binary returned");
  } finally {
    await tabs.closeOf(session).catch(() => {});
    await b.close();
  }
});

test("reconcileSignIns throwing isActive never hangs #reconciled; rolled-back SQLite tx does not emit spurious onChange", async () => {
  const dir = await scratch("bsr-reconcile-err-");
  const chrome = fakeChrome();
  const { clock } = testClock();
  const session = "chat:rec-err";

  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "contexts.json"), JSON.stringify({
    ws: "ws://127.0.0.1:9301/devtools/browser/b1",
    contexts: { [session]: "ctx-1" },
    signedIn: { [session]: [{ request: "r_boom", workspace: "ws1", sites: ["github.com"], until: 999999, engine: "chrome" }] },
  }));
  const browsers = new Browsers({ later: () => () => {}, dir, chrome: chrome.host, clock, awaitReconcile: true });
  try {
    // Even if isActive throws, reconcileSignIns treats the entry as revoked (fail-closed) and ALWAYS resolves #reconciled.
    await browsers.reconcileSignIns(() => { throw new Error("keeper lookup failed"); });
    // open() MUST not hang waiting on #reconciled!
    const opened = await browsers.open(session);
    assert.ok(opened.gate.context);
  } finally {
    await browsers.close();
  }

  // Verify deferred onChange fires only after commit and SQLite rollback preserves prior state without false revocation.
  const db = new DatabaseSync(":memory:");
  const vaults = vaultStore(db);
  const events: string[] = [];
  vaults.onChange((ws) => events.push(ws));
  const dev = makeEd25519();
  const v: Vault = {
    v: 1, ws: "ws_tx", id: "v_01AAAAAAAAAAAAAAAAAAAAAAAA", seq: 0, epoch: 0, name: "tx", owner: "alice", members: ["alice"], lasts: "chat", keys: [], at: 1,
    sig: { key: dev.key, alg: "Ed25519", sig: "00".repeat(64) },
  };
  db.exec("BEGIN");
  vaults.putVault(v);
  assert.deepEqual(events, [], "onChange must not fire synchronously mid-transaction");
  db.exec("ROLLBACK");
  await settle(2);
  assert.equal(vaults.vault("ws_tx", v.id), null, "rolled-back vault write is not persisted");

  events.length = 0;
  db.exec("BEGIN");
  vaults.putVault(v);
  assert.deepEqual(events, [], "onChange must not fire synchronously mid-transaction");
  db.exec("COMMIT");
  await settle(2);
  assert.deepEqual(events, ["ws_tx"], "onChange fires once after commit");
  db.close();
});

test("R3 hardening: non-browser env revocation intact, browser lasts tightening revokes live, unreadable contexts.json fails closed & recovers, dual-engine expiry renews active engine only, once passkeys restore on handover", { skip: process.platform === "win32" && "fake host uses #! script" }, async () => {
  // 1. Non-browser (env) encrypted grant revocation + browser lasts tightening + once passkeysAgain on handover
  const dir = await scratch("bsr-r3-");
  const chrome = fakeChrome();
  const { clock, adjust } = testClock();
  const browsers = new Browsers({ later: () => () => {}, dir: join(dir, "browser"), chrome: chrome.host, clock });
  const db = new DatabaseSync(":memory:");
  const vaults = vaultStore(db);
  const plain = plainStore(db);
  const ws = "ws_r3";
  const session = "chat:r3";
  const dev = makeEd25519();
  const currentLock: LockState = makeLock(ws, "alice", "alice@example.test", "dev_1", dev.key);
  const nowMs = 1_700_000_000_000;
  const { hub } = makeHub(ws, session);
  const secrets = new Secrets({
    db, vaults, plain, hub, data: dir, home: () => ws, lock: () => currentLock, now: () => nowMs,
    browsers: {
      cookies: (s, sites, st) => browsers.cookies(s, sites, st),
      signIn: (s, d) => browsers.signIn(s, d),
      extendSignIn: (s, r, u) => browsers.extendSignIn(s, r, u),
      passkeysIn: (s, d) => browsers.passkeysIn(s, d),
      revokeSignIn: (s, r) => browsers.revokeSignIn(s, r),
      reconcileSignIns: (fn) => browsers.reconcileSignIns(fn),
    },
  });
  try {
    const ctx = await browsers.context(session);
    chrome.addTab("t-r3", ctx);
    await settle();

    // 1a. Non-browser (env) encrypted grant MUST still revoke when vault member is removed!
    const vEnv: Vault = {
      v: 1, ws, id: "v_01EEEEEEEEEEEEEEEEEEEEEEEE", seq: 0, epoch: 0, name: "env-vault", owner: "alice", members: ["alice"], lasts: "chat", keys: [], at: 1,
      sig: { key: dev.key, alg: "Ed25519", sig: "00".repeat(64) },
    };
    vaults.putVault(vEnv);
    const itEnv: Item = {
      v: 1, ws, vault: vEnv.id, id: "i_01EEEEEEEEEEEEEEEEEEEEEEEE", version: 0, epoch: 0, ct: "e", at: 1,
      listing: { name: "API key", kind: "token", modes: ["env"], hosts: [], env: "API_KEY" },
      sig: { key: dev.key, alg: "Ed25519", sig: "00".repeat(64) },
    };
    vaults.putItem(itEnv);
    const pubEnv = secrets.keeper.open("r_env");
    const reqEnv: Request = { id: "r_env", ws, vault: vEnv.id, item: itEnv.id, session, chat: "CHAT/1", mode: "env", reason: "t", box: pubEnv, at: Math.floor(nowMs / 1000), status: "pending" };
    const grantEnv = dev.signObj({
      v: 1 as const, ws, request: "r_env", vault: vEnv.id, item: itEnv.id, mode: "env" as const, hosts: [], scope: "chat" as const,
      exp: Math.floor(nowMs / 1000) + 86400, secret: seal(pubEnv, Buffer.from(JSON.stringify({ kind: "token", name: "API key", fields: { value: "tok" } })), grantContext(ws, "r_env")),
      at: Math.floor(nowMs / 1000),
    }, TAG.grant) as unknown as Grant;
    assert.equal(secrets.keeper.accept(currentLock, vEnv, itEnv, reqEnv, grantEnv, "alice"), null);
    assert.equal(typeof secrets.keeper.usable(session, "r_env"), "object");
    vaults.putVault({ ...vEnv, seq: 1, members: ["bob"] });
    await settle();
    assert.equal(typeof secrets.keeper.usable(session, "r_env"), "string", "non-browser env grant must revoke when approver removed from vault");

    // 1b. Browser lasts tightening on encrypted vault immediately revokes active browser sign-in!
    const vBr: Vault = {
      v: 1, ws, id: "v_01FFFFFFFFFFFFFFFFFFFFFFFF", seq: 0, epoch: 0, name: "br-vault", owner: "alice", members: ["alice"], lasts: "chat", keys: [], at: 1,
      sig: { key: dev.key, alg: "Ed25519", sig: "00".repeat(64) },
    };
    vaults.putVault(vBr);
    const itBr: Item = {
      v: 1, ws, vault: vBr.id, id: "i_01FFFFFFFFFFFFFFFFFFFFFFFF", version: 0, epoch: 0, ct: "e", at: 1,
      listing: { name: "gh", kind: "browser", modes: ["browser"], hosts: ["github.com"] },
      sig: { key: dev.key, alg: "Ed25519", sig: "00".repeat(64) },
    };
    vaults.putItem(itBr);
    const pubBr = secrets.keeper.open("r_br_lasts");
    const reqBr: Request = { id: "r_br_lasts", ws, vault: vBr.id, item: itBr.id, session, chat: "CHAT/1", mode: "browser", reason: "t", box: pubBr, at: Math.floor(nowMs / 1000), status: "pending" };
    const cookiesBr = keptOf({ cookies: [{ name: "s", value: "1", domain: "github.com", path: "/" }], passkeys: [] });
    const grantBr = dev.signObj({
      v: 1 as const, ws, request: "r_br_lasts", vault: vBr.id, item: itBr.id, mode: "browser" as const, hosts: ["github.com"], scope: "chat" as const,
      exp: Math.floor(nowMs / 1000) + 86400, secret: seal(pubBr, Buffer.from(JSON.stringify({ kind: "browser", name: "gh", fields: { cookies: cookiesBr } })), grantContext(ws, "r_br_lasts")),
      at: Math.floor(nowMs / 1000),
    }, TAG.grant) as unknown as Grant;
    assert.equal(secrets.keeper.accept(currentLock, vBr, itBr, reqBr, grantBr, "alice"), null);
    await browsers.signIn(session, { request: "r_br_lasts", workspace: ws, sites: ["github.com"], cookies: cookiesBr, until: grantBr.exp });
    assert.equal(chrome.jars.get(ctx)!.size, 1);
    vaults.putVault({ ...vBr, seq: 1, lasts: "hour" });
    await settle();
    await browsers.whenIdle(session);
    assert.equal(chrome.jars.get(ctx)!.size, 0, "tightening vault lasts from chat->hour immediately evicted active browser sign-in");

    // 1c. Spent `once` browser grant restores Chrome passkeys via passkeysAgain ONLY when tracked in Browsers,
    // without changing uses; untracked spent grants (e.g. failed persist/inject) must NOT install orphan passkeys!
    const pubOnce = secrets.keeper.open("r_once_pk");
    const reqOnce: Request = { id: "r_once_pk", ws, vault: vBr.id, item: itBr.id, session, chat: "CHAT/1", mode: "browser", reason: "t", box: pubOnce, at: Math.floor(nowMs / 1000), status: "pending" };
    const cookiesOnce = keptOf({
      cookies: [{ name: "s", value: "once", domain: "github.com", path: "/" }],
      passkeys: [{ credentialId: "pk-once", rpId: "github.com", privateKey: "cGs=", signCount: 0 }],
    });
    const grantOnce = dev.signObj({
      v: 1 as const, ws, request: "r_once_pk", vault: vBr.id, item: itBr.id, mode: "browser" as const, hosts: ["github.com"], scope: "once" as const,
      exp: Math.floor(nowMs / 1000) + 600, secret: seal(pubOnce, Buffer.from(JSON.stringify({ kind: "browser", name: "gh", fields: { cookies: cookiesOnce } })), grantContext(ws, "r_once_pk")),
      at: Math.floor(nowMs / 1000),
    }, TAG.grant) as unknown as Grant;
    assert.equal(secrets.keeper.accept(currentLock, vBr, itBr, reqOnce, grantOnce, "alice"), null);
    assert.equal(secrets.keeper.spend("r_once_pk"), true); // spent once (uses=1)
    await browsers.signIn(session, { request: "r_once_pk", workspace: ws, sites: ["github.com"], cookies: cookiesOnce, until: grantOnce.exp });
    // Simulate handover dropping virtual authenticator passkeys while Chrome context & cookies stay.
    chrome.passkeys.get(ctx)!.clear();
    // Also accept & spend an untracked `once` grant that was NEVER registered in Browsers.signIn.
    const pubUntracked = secrets.keeper.open("r_once_untracked");
    const reqUntracked: Request = { id: "r_once_untracked", ws, vault: vBr.id, item: itBr.id, session, chat: "CHAT/1", mode: "browser", reason: "t", box: pubUntracked, at: Math.floor(nowMs / 1000), status: "pending" };
    const cookiesUntracked = keptOf({
      cookies: [{ name: "s", value: "untracked", domain: "github.com", path: "/" }],
      passkeys: [{ credentialId: "pk-untracked", rpId: "github.com", privateKey: "cGs=", signCount: 0 }],
    });
    const grantUntracked = dev.signObj({
      v: 1 as const, ws, request: "r_once_untracked", vault: vBr.id, item: itBr.id, mode: "browser" as const, hosts: ["github.com"], scope: "once" as const,
      exp: Math.floor(nowMs / 1000) + 600, secret: seal(pubUntracked, Buffer.from(JSON.stringify({ kind: "browser", name: "gh", fields: { cookies: cookiesUntracked } })), grantContext(ws, "r_once_untracked")),
      at: Math.floor(nowMs / 1000),
    }, TAG.grant) as unknown as Grant;
    assert.equal(secrets.keeper.accept(currentLock, vBr, itBr, reqUntracked, grantUntracked, "alice"), null);
    assert.equal(secrets.keeper.spend("r_once_untracked"), true);
    secrets.passkeysAgain(session);
    await settle();
    await browsers.whenIdle(session);
    assert.deepEqual([...chrome.passkeys.get(ctx)!.keys()], ["pk-once"], "tracked once grant restored passkeys while untracked grant was skipped");
    assert.equal(secrets.keeper.activeHeld(session).find((h) => h.request.id === "r_once_pk")?.uses, 1, "passkeysAgain did not mutate uses");
    assert.equal(secrets.keeper.activeHeld(session).find((h) => h.request.id === "r_once_untracked")?.uses, 1, "untracked once grant uses unchanged");
  } finally {
    await secrets.close();
    await browsers.close();
    db.close();
  }

  // 2. Unreadable / malformed contexts.json (syntax error AND bad inner shapes like signedIn:true or signedIn:{s:{}})
  //    must NEVER throw in constructor, fail closed without clobbering, and recover + reconcile once fixed!
  for (const badContent of ["{corrupt json", JSON.stringify({ ws: "", contexts: {}, signedIn: true }), JSON.stringify({ ws: "", contexts: {}, signedIn: { "chat:bad": {} } })]) {
    const rootBad = await scratch("bsr-badledger-");
    const sessionBad = "chat:bad";
    const fvBad = await makeFakeFarviewEnv(rootBad, [sessionBad]);
    const profileBad = join(rootBad, "fv-data", chatDir(sessionBad), "profile");
    await mkdir(profileBad, { recursive: true });
    await writeFile(join(profileBad, "cookies.json"), JSON.stringify([{ name: "sec", value: "1", domain: "github.com", path: "/" }]));
    await mkdir(join(rootBad, "browser"), { recursive: true });
    const ledgerPath = join(rootBad, "browser", "contexts.json");
    await writeFile(ledgerPath, badContent);
    const chromeBad = fakeChrome();
    const bBad = new Browsers({ later: () => () => {}, dir: join(rootBad, "browser"), chrome: chromeBad.host, clock, awaitReconcile: true });
    const tabsBad = fvBad.makeTabs();
    bBad.useFarview(tabsBad);
    try {
      await assert.rejects(bBad.reconcileSignIns(() => false), /contexts\.json/);
      await assert.rejects(bBad.open(sessionBad), /contexts\.json/);
      await assert.rejects(tabsBad.endpoint(sessionBad), /contexts\.json/);
      assert.equal(await readFile(ledgerPath, "utf8"), badContent, "unreadable/malformed contexts.json must never be overwritten");
      // Restore readable ledger -> next access reloads, reconciles, and scrubs Farview profile before publish!
      await writeFile(ledgerPath, JSON.stringify({
        ws: "",
        contexts: {},
        signedIn: { [sessionBad]: [{ request: "r_bad", workspace: "ws1", sites: ["github.com"], until: 999999, engine: "farview" }] },
      }));
      await tabsBad.endpoint(sessionBad);
      assert.deepEqual(JSON.parse(await readFile(join(profileBad, "cookies.json"), "utf8")), [], "recovered ledger reconciled and scrubbed Farview profile before publish");
    } finally {
      await tabsBad.closeOf(sessionBad).catch(() => {});
      await bBad.close();
    }
  }

  // 3. Dual-engine normal expiry renews ONLY from the currently active engine, while sole-engine copy still renews even if preferred engine switched!
  const rootDual = await scratch("bsr-dual-renew-");
  const sessionDual = "chat:dual-renew";
  const fvDual = await makeFakeFarviewEnv(rootDual, [sessionDual]);
  const chromeDual = fakeChrome();
  const bDual = new Browsers({ later: () => () => {}, dir: join(rootDual, "browser"), chrome: chromeDual.host, clock });
  const tabsDual = fvDual.makeTabs();
  bDual.useFarview(tabsDual);
  const renewals: string[] = [];
  bDual.onTakenOut((_s, _req, cookies) => renewals.push(cookies));
  try {
    const until = Math.floor(clock.currentTimeMillisUnsafe() / 1000) + 1;
    await bDual.signIn(sessionDual, {
      request: "r_dual_exp", workspace: "ws1", sites: ["github.com"],
      cookies: JSON.stringify([{ name: "gh", value: "stale-fv-val", domain: "github.com", path: "/" }]),
      until,
    });
    // Sole-engine Farview grant (not installed in Chrome) MUST still renew on expiry after switching preferred engine to Chrome!
    await bDual.signIn(sessionDual, {
      request: "r_sole_fv", workspace: "ws1", sites: ["sole.example.test"],
      cookies: JSON.stringify([{ name: "sl", value: "sole-fv-val", domain: "sole.example.test", path: "/" }]),
      until,
    });
    await tabsDual.choose(sessionDual, "chrome");
    await bDual.signIn(sessionDual, {
      request: "r_dual_exp", workspace: "ws1", sites: ["github.com"],
      cookies: JSON.stringify([{ name: "gh", value: "fresh-chrome-val", domain: "github.com", path: "/" }]),
      until,
    });
    // Simulate Farview host failing on the first cleanup attempt for r_dual_exp while Chrome succeeds and removes its entry:
    // the 250ms retry must scrub Farview WITHOUT emitting stale-fv-val over fresh-chrome-val!
    const origTakeOut = tabsDual.takeOut.bind(tabsDual);
    let failFirstDual = true;
    tabsDual.takeOut = async (s, sites, opts) => {
      if (failFirstDual && sites.includes("github.com")) {
        failFirstDual = false;
        throw new Error("simulated temporary Farview host outage");
      }
      return origTakeOut(s, sites, opts);
    };
    await adjust(2000);
    await settle();
    await bDual.whenIdle(sessionDual);
    // Advance past the 250ms retry backoff so Farview scrubs the remaining stale copy.
    await adjust(500);
    await settle();
    await bDual.whenIdle(sessionDual);
    assert.equal(failFirstDual, false, "first Farview cleanup attempt failed and triggered retry");
    assert.equal(renewals.length, 2, "active Chrome copy for dual-engine request AND sole Farview request both emit renewal (retry never re-emits stale Farview copy)");
    assert.ok(renewals.some((r) => r.includes("fresh-chrome-val")), "dual-engine renewal comes from active Chrome engine, not stale Farview copy");
    assert.ok(!renewals.some((r) => r.includes("stale-fv-val")), "stale Farview copy stays suppressed across cleanup retries");
    assert.ok(renewals.some((r) => r.includes("sole-fv-val")), "sole Farview copy still renews even after preferred engine switched to Chrome");
    const profileDual = join(rootDual, "fv-data", chatDir(sessionDual), "profile");
    assert.deepEqual(JSON.parse(await readFile(join(profileDual, "cookies.json"), "utf8")), [], "Farview profile scrubbed on expiry retry");
  } finally {
    await tabsDual.closeOf(sessionDual).catch(() => {});
    await bDual.close();
  }
});
