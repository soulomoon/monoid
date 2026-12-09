// Parity tests for `station/test/browser-passkey.test.ts:84-391` executing the ACTUAL
// `CHROME_PASSKEY_HOOK` JS source embedded in `pion/station-host/host_connects/src/chrome_screen_passkey_hook.pion`
// inside `node:vm`: overlapping TabView viewers, newer-viewer close handback (:117), immediate abort (:148),
// legacy unowned hook replacement (:160), conditional mediation, 10 KB / >32 KB challenge boundary,
// device=false uvpa + a.available (:208), and same-origin iframe a.browser vault passkey (:354) + cross/sandwiched realms.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK_PION_PATH = resolve(HERE, "../../host_connects/src/chrome_screen_passkey_hook.pion");

function loadPionPasskeyHook(): string {
  const src = readFileSync(HOOK_PION_PATH, "utf8");
  const lines = src.split("\n");
  const jsLines: string[] = [];
  let capturing = false;
  for (const line of lines) {
    if (!capturing) {
      if (line.includes("let CHROME_PASSKEY_HOOK : String =")) capturing = true;
      continue;
    }
    if (line.startsWith("#|")) jsLines.push(line.slice(2));
    else if (jsLines.length > 0) break;
  }
  assert.ok(jsLines.length > 50, "extracted CHROME_PASSKEY_HOOK from chrome_screen_passkey_hook.pion");
  return jsLines.join("\n");
}

interface FakeWindow {
  window: FakeWindow;
  top: FakeWindow;
  parent: FakeWindow;
  frames: FakeWindow[];
  location: { origin: string; hostname: string };
  navigator: { credentials: { get: (opts: any) => Promise<any> } };
  PublicKeyCredential: any;
  AuthenticatorAssertionResponse: any;
  DOMException: typeof DOMException;
  Uint8Array: typeof Uint8Array;
  Promise: typeof Promise;
  btoa: typeof btoa;
  atob: typeof atob;
  addEventListener: (ev: string, fn: () => void) => void;
  dispatchPageHide: () => void;
  [k: string]: any;
}

function makeRealm(
  origin: string,
  topRef?: FakeWindow,
  parentRef?: FakeWindow,
  nativeLabel = "native",
): { win: FakeWindow; nativeCalls: any[] } {
  const nativeCalls: any[] = [];
  const listeners = new Map<string, Array<() => void>>();
  const host = origin === "null" ? "" : new URL(origin).hostname;
  class FakePKC {
    static isUserVerifyingPlatformAuthenticatorAvailable() { return Promise.resolve(true); }
    static isConditionalMediationAvailable() { return Promise.resolve(true); }
  }
  class FakeAAR {}
  const win: any = {
    frames: [],
    location: { origin, hostname: host },
    navigator: {
      credentials: {
        get: (opts: any) => {
          nativeCalls.push(opts);
          return Promise.resolve({ native: true, label: nativeLabel, opts });
        },
      },
    },
    PublicKeyCredential: FakePKC,
    AuthenticatorAssertionResponse: FakeAAR,
    DOMException,
    Uint8Array,
    Promise,
    btoa,
    atob,
    addEventListener(ev: string, fn: () => void) {
      const arr = listeners.get(ev) ?? [];
      arr.push(fn);
      listeners.set(ev, arr);
    },
    dispatchPageHide() {
      for (const fn of listeners.get("pagehide") ?? []) fn();
    },
  };
  win.window = win;
  win.top = topRef ?? win;
  win.parent = parentRef ?? win;
  return { win, nativeCalls };
}

function installHook(win: FakeWindow, hookJs: string, owner: string, device: boolean): FakeWindow {
  const ctx = vm.isContext(win) ? win : vm.createContext(win);
  vm.runInContext(`(${hookJs})(${JSON.stringify(owner)}, ${device ? "true" : "false"})`, ctx);
  return vm.runInContext("window", ctx);
}

test(
  "parity(browser-passkey): CHROME_PASSKEY_HOOK overlapping viewers, legacy off, conditional mediation, and 10KB/32KB challenge",
  { timeout: 10_000 },
  async () => {
    const hookJs = loadPionPasskeyHook();
    const { win, nativeCalls } = makeRealm("https://login.example.com");

    // Legacy unowned hook replacement: __stillfailPasskeyOff(true) must be invoked on first install.
    let legacyOffCalled = false;
    win.__stillfailPasskeyOff = (v: boolean) => { if (v === true) legacyOffCalled = true; };

    const eventsA: any[] = [];
    const eventsB: any[] = [];
    win.__stillfailPasskey_ownera = (raw: string) => eventsA.push(JSON.parse(raw));
    win.__stillfailPasskey_ownerb = (raw: string) => eventsB.push(JSON.parse(raw));

    installHook(win, hookJs, "owner-a", true);
    assert.equal(legacyOffCalled, true, "legacy unowned hook disabled on upgrade");
    assert.equal(await win.PublicKeyCredential.isConditionalMediationAvailable(), false);
    assert.equal(await win.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), true);

    // Conditional mediation falls through to native credentials.get without emitting viewer events.
    const condP = win.navigator.credentials.get({
      mediation: "conditional",
      publicKey: { challenge: new Uint8Array([1, 2, 3]) },
    });
    assert.equal(eventsA.length, 0, "conditional mediation must not emit viewer ask");
    assert.equal((await condP).native, true, "conditional mediation passes through");
    assert.equal(nativeCalls.length, 1);

    // >32768 base64url challenge falls through synchronously without emitting a viewer ask.
    const ch25k = new Uint8Array(25000).fill(0x42);
    const bigP = win.navigator.credentials.get({ publicKey: { challenge: ch25k } });
    assert.equal(eventsA.length, 0, ">32768 base64url challenge must not be intercepted");
    assert.equal((await bigP).native, true, ">32768 base64url challenge falls through");
    assert.equal(nativeCalls.length, 2);

    // 10 KB challenge is intercepted (<= 32768 base64url chars).
    const ch10k = new Uint8Array(10240).fill(0x41);
    const pending = win.navigator.credentials.get({ publicKey: { challenge: ch10k, rpId: "example.com" } });
    assert.equal(eventsA.length, 1, "10 KB challenge intercepted by active owner-a");
    assert.equal(eventsA[0].rpId, "example.com");
    const askId = eventsA[0].id;

    // Overlapping viewer B arrives: A gets gone:true, B receives the handed-over ask.
    installHook(win, hookJs, "owner-b", true);
    assert.equal(eventsA.some((e) => e.id === askId && e.gone === true), true, "old viewer A told gone");
    assert.equal(eventsB.some((e) => e.id === askId && e.rpId === "example.com"), true, "new viewer B receives ask");

    // Old viewer A disconnecting MUST NOT disable active viewer B or reject the handed-over request.
    win.__stillfailPasskeyWatch("owner-a", false, true);
    win.__stillfailPasskeyReply("owner-a", askId, { error: "NotAllowedError" });

    // Active viewer B replies with credential assertion -> resolves!
    win.__stillfailPasskeyReply("owner-b", askId, {
      credential: "Y3JlZC0x",
      clientData: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
      authenticatorData: "AQIDBA",
      signature: "BQYHCA",
      userHandle: "dXNlcg",
    });
    const cred = await pending;
    assert.equal(cred.id, "Y3JlZC0x");
    assert.equal(cred.type, "public-key");
    assert.equal(cred.toJSON().id, "Y3JlZC0x");

    // When no device-capable viewer remains, pending request settles as NotAllowedError.
    const p2 = win.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([9, 8, 7]) } });
    win.__stillfailPasskeyWatch("owner-b", false, true);
    await assert.rejects(p2, (err: any) => err?.name === "NotAllowedError");
  },
);

test(
  "parity(browser-passkey): closing newer viewer hands request back (:117) and sync abort never resurrects (:148)",
  { timeout: 10_000 },
  async () => {
    const hookJs = loadPionPasskeyHook();
    const { win, nativeCalls } = makeRealm("https://login.example.com");
    const oldEv: any[] = [];
    const curEv: any[] = [];
    const againEv: any[] = [];
    win.__stillfailPasskey_oldv = (raw: string) => oldEv.push(JSON.parse(raw));
    win.__stillfailPasskey_curv = (raw: string) => curEv.push(JSON.parse(raw));
    win.__stillfailPasskey_againv = (raw: string) => againEv.push(JSON.parse(raw));

    installHook(win, hookJs, "old-v", true);
    installHook(win, hookJs, "cur-v", true);

    const ac = new AbortController();
    const p = win.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([1, 2, 3]) }, signal: ac.signal });
    assert.equal(oldEv.length, 0, "only active newer viewer receives initial ask");
    assert.equal(curEv.length, 1);
    const askId = curEv[0].id;

    // Closing the newer viewer hands the pending request BACK to the older viewer.
    win.__stillfailPasskeyWatch("cur-v", false, true);
    assert.equal(curEv.some((e) => e.id === askId && e.gone === true), true, "closing newer viewer gets gone");
    assert.equal(oldEv.some((e) => e.id === askId), true, "older viewer receives handed-back request");

    // Aborting clears the handed-back request and notifies old-v with gone:true.
    ac.abort();
    await assert.rejects(p, (err: any) => err?.name === "AbortError");
    assert.equal(oldEv.at(-1)?.gone, true);

    // After old-v leaves and a new viewer reconnects, no stale request is re-emitted.
    win.__stillfailPasskeyWatch("old-v", false, true);
    installHook(win, hookJs, "again-v", true);
    assert.equal(againEv.length, 0, "reconnecting viewer sees zero stale requests");

    // (:148) Synchronous abort right after ask never resurrects even if a late reply arrives.
    const ac2 = new AbortController();
    const p2 = win.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([4, 5]) }, signal: ac2.signal });
    const id2 = againEv.at(-1)?.id;
    ac2.abort();
    await assert.rejects(p2, (err: any) => err?.name === "AbortError");
    assert.equal(againEv.at(-1)?.gone, true, "sync abort notifies viewer gone");
    // Late reply for aborted id must be a no-op.
    win.__stillfailPasskeyReply("again-v", id2, { credential: "Y3JlZA", clientData: "e30", authenticatorData: "YQ", signature: "YQ" });
    assert.equal(nativeCalls.length, 0);
  },
);

test(
  "parity(browser-passkey): device=false viewer queries uvpa with a.available and settles pending device asks (:208)",
  { timeout: 10_000 },
  async () => {
    const hookJs = loadPionPasskeyHook();
    const { win, nativeCalls } = makeRealm("https://login.example.org");
    const desktopEv: any[] = [];
    const phoneEv: any[] = [];
    win.__stillfailPasskey_desktop = (raw: string) => desktopEv.push(JSON.parse(raw));
    win.__stillfailPasskey_phone = (raw: string) => phoneEv.push(JSON.parse(raw));

    // 1. Desktop (device=true) takes an ask, then phone (device=false) becomes active -> settles NotAllowedError.
    installHook(win, hookJs, "desktop", true);
    assert.equal(await win.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable(), true);
    const pending = win.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([7, 8]) } });
    assert.equal(desktopEv.length, 1);

    installHook(win, hookJs, "phone", false);
    assert.equal(desktopEv.at(-1)?.gone, true, "desktop told gone when phone (device=false) takes over");
    assert.equal(phoneEv.length, 0, "device=false viewer is not handed device passkey ask");
    await assert.rejects(pending, (err: any) => err?.name === "NotAllowedError");

    // 2. With device=false, uvpa queries the active viewer and honors a.available (false then true).
    const uvpaFalseP = win.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    assert.equal(phoneEv.length, 1, "device=false sends uvpa query to active viewer");
    assert.equal(phoneEv[0].uvpa, "login.example.org");
    win.__stillfailPasskeyReply("phone", phoneEv[0].id, { available: false });
    assert.equal(await uvpaFalseP, false, "uvpa resolves false when viewer replies available:false");

    const uvpaTrueP = win.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    assert.equal(phoneEv.length, 2, "second uvpa query sent to active viewer");
    win.__stillfailPasskeyReply("phone", phoneEv[1].id, { available: true });
    assert.equal(await uvpaTrueP, true, "uvpa resolves true when viewer replies available:true");

    // 3. credentials.get under device=false with NotAllowedError reply never triggers native OS dialog.
    const deniedP = win.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([1, 2]) } });
    assert.equal(phoneEv.length, 3);
    win.__stillfailPasskeyReply("phone", phoneEv[2].id, { error: "NotAllowedError" });
    await assert.rejects(deniedP, (err: any) => err?.name === "NotAllowedError");
    assert.equal(nativeCalls.length, 0, "must never invoke headful Chrome OS WebAuthn dialog");
  },
);

test(
  "parity(browser-passkey): same-origin iframe a.browser vault passkey (:354), cross/sandwiched realms, AbortSignal, and pagehide",
  { timeout: 10_000 },
  async () => {
    const hookJs = loadPionPasskeyHook();
    const top = makeRealm("https://app.example.com", undefined, undefined, "top-native");
    const sameChild = makeRealm("https://app.example.com", top.win, top.win, "child-native");
    const crossChild = makeRealm("https://evil.example.org", top.win, top.win, "cross-native");
    const sandwiched = makeRealm("https://app.example.com", top.win, crossChild.win, "sand-native");

    const events: any[] = [];
    top.win.__stillfailPasskey_topowner = (raw: string) => events.push(JSON.parse(raw));

    const topG = installHook(top.win, hookJs, "top-owner", false);
    sameChild.win.top = topG;
    sameChild.win.parent = topG;
    crossChild.win.top = topG;
    crossChild.win.parent = topG;
    sandwiched.win.top = topG;
    const sameG = installHook(sameChild.win, hookJs, "top-owner", false);
    const crossG = installHook(crossChild.win, hookJs, "top-owner", false);
    sandwiched.win.parent = crossG;
    const sandG = installHook(sandwiched.win, hookJs, "top-owner", false);
    topG.frames = [sameG, crossG];
    crossG.frames = [sandG];
    // Re-run top-level watch scan after child frames attach to exercise all 4 `sameAncestors` checks.
    topG.__stillfailPasskeyWatch("top-owner", true, false);

    // Cross-origin child and sandwiched same-origin-inside-cross-origin child MUST NOT be intercepted.
    const crossP = crossG.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([1]) } });
    const sandP = sandG.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([2]) } });
    assert.equal(events.length, 0, "cross-origin and sandwiched iframes emit zero passkey asks synchronously");
    assert.equal((await crossP).label, "cross-native");
    assert.equal((await sandP).label, "sand-native");

    // (:354) Same-origin iframe vault passkey: uvpa -> available:true, credentials.get -> a.browser:true
    // delegates to the IFRAME's own native credentials.get (never top's!).
    const childUvpaP = sameG.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    assert.equal(events.length, 1, "same-origin iframe uvpa asks viewer");
    topG.__stillfailPasskeyReply("top-owner", events[0].id, { available: true });
    assert.equal(await childUvpaP, true);

    const vaultP = sameG.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([3, 4]) } });
    assert.equal(events.length, 2, "same-origin iframe credentials.get intercepted");
    topG.__stillfailPasskeyReply("top-owner", events[1].id, { browser: true });
    const vaultRes = await vaultP;
    assert.equal(vaultRes.label, "child-native", "a.browser delegates to iframe's own authenticator");
    assert.equal(sameChild.nativeCalls.length, 1, "iframe native credentials.get called once");
    assert.equal(top.nativeCalls.length, 0, "top frame authenticator was NOT called for child iframe vault passkey");

    // Same-origin iframe pagehide emits gone:true for pending ask.
    const hideAsk = sameG.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([5, 6]) } });
    const hideId = events.at(-1).id;
    sameG.dispatchPageHide();
    assert.equal(events.some((e) => e.id === hideId && e.gone === true), true, "pagehide emits gone:true");
    hideAsk.catch(() => {});

    // Pre-aborted AbortSignal rejects synchronously with 0 viewer notifications.
    const preAbort = new AbortController();
    preAbort.abort();
    const beforePre = events.length;
    const preP = topG.navigator.credentials.get({ publicKey: { challenge: new Uint8Array([7]) }, signal: preAbort.signal });
    assert.equal(events.length, beforePre, "pre-aborted signal emits 0 notifications synchronously");
    await assert.rejects(preP, (err: any) => err?.name === "AbortError");
  },
);

function loadPionMultilineConst(relPath: string, constName: string): string {
  const src = readFileSync(resolve(HERE, relPath), "utf8");
  const lines = src.split("\n");
  const out: string[] = [];
  let capturing = false;
  for (const line of lines) {
    if (!capturing) {
      if (line.includes(`let ${constName} : String =`)) capturing = true;
      continue;
    }
    if (line.startsWith("#|")) out.push(line.slice(2));
    else if (out.length > 0) break;
  }
  assert.ok(out.length > 5, `extracted ${constName} from ${relPath}`);
  return out.join("\n");
}

test(
  "parity(browser-security-boundaries): SIGNIN_ATOMIC_TYPE rejects origin mismatch and falls back to native value setter when execCommand returns false",
  { timeout: 10_000 },
  () => {
    const finder = loadPionMultilineConst("../../host_connects/src/browser_signin_form.pion", "SIGNIN_FORM_FINDER");
    const atomicFn = loadPionMultilineConst("../../host_connects/src/browser_signin_drive.pion", "SIGNIN_ATOMIC_TYPE");
    const build = (kind: string, value: string, expectedOrigin: string, focusField: boolean) =>
      `${atomicFn.replace("/*finder*/", finder)}(${JSON.stringify(kind)}, ${JSON.stringify(value)}, ${JSON.stringify(expectedOrigin)}, ${focusField})`;

    // 1. Origin mismatch returns "mismatch" synchronously before touching DOM.
    const mismatch = vm.runInNewContext(build("password", "s3cr3t", "https://github.com", true), {
      location: { protocol: "https:", hostname: "evil.test", origin: "https://evil.test" },
    });
    assert.equal(mismatch, "mismatch");

    // 2. Plaintext http (non-loopback) returns "mismatch" even if expectedOrigin matches.
    const insecure = vm.runInNewContext(build("password", "s3cr3t", "http://github.com", true), {
      location: { protocol: "http:", hostname: "github.com", origin: "http://github.com" },
    });
    assert.equal(insecure, "mismatch");

    // 3. When document.execCommand returns false, falls back to HTMLInputElement.prototype.value setter and dispatches input + change.
    let setterVal = "";
    const events: string[] = [];
    class FakeInput {
      tagName = "INPUT";
      type = "password";
      disabled = false;
      readOnly = false;
      value = "";
      getClientRects() { return [{}]; }
      getAttribute() { return null; }
      focus() { fakeDoc.activeElement = this; }
      select() {}
      getRootNode() { return fakeDoc; }
      dispatchEvent(e: any) { events.push(e.type); }
    }
    Object.defineProperty(FakeInput.prototype, "value", {
      get() { return setterVal; },
      set(v: string) { setterVal = v; },
      configurable: true,
    });
    const input = new FakeInput();
    const fakeDoc: any = {
      activeElement: null,
      querySelectorAll: (sel: string) => (sel === "*" ? [input] : []),
      execCommand: () => false,
    };
    const fallbackRes = vm.runInNewContext(build("password", "s3cr3t", "https://github.com", true), {
      location: { protocol: "https:", hostname: "github.com", origin: "https://github.com" },
      document: fakeDoc,
      getComputedStyle: () => ({ visibility: "visible" }),
      HTMLInputElement: FakeInput,
      Event: class { type: string; constructor(t: string) { this.type = t; } },
    });
    assert.equal(fallbackRes, "done");
    assert.equal(setterVal, "s3cr3t");
    assert.deepEqual(events, ["input", "change"]);
  },
);
