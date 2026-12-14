#!/usr/bin/env node
// Cold start, end to end: the real client core (client/core-ts on Node, an empty data directory, a cloud that answers
// nothing) as the page's `__mbcore`, and the real pure-Pion web app (`sh pion/app/scripts/build-stillfail.sh web`'s
// `stillfail_web.wasm`, through Invar's `pion_wasm_rt_web.mjs` + `pion_host_bridge.mjs` and this app's
// `pion_mbcore_bridge.mjs`, over an in-memory `__mbhost` that draws nothing and keeps the words it lays out). The app
// starts the core and subscribes; the core says `{ id: 0, auth }` and `accounts: []` as a fresh install does; the app
// draws the sign-in page (its button's words laid out) and asks the core to begin signing in (`auth.begin`). Fails on the core's `fatal`, the app
// stopping, or any of that not come within its deadline (the MoonBit app's cold-start-smoke.mjs, for this app).
//
// Usage: node pion/app/scripts/cold-start-web.mjs [bundle_dir]   (default pion/app/out/web; run from anywhere, with
//        client/core-ts's packages installed)
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const bundle = resolve(process.argv[2] ?? join(here, "..", "out", "web"));
const wasmBytes = readFileSync(join(bundle, "stillfail_web.wasm"));
/// How long the whole may take at most (what a run that hangs is given, not what it takes: ~1 s).
const DEADLINE_MS = 20_000;

// ---- the browser host: host.js's queue and frames, drawing nothing; each text it lays out kept ----
const OUTSIDE_POSTED = 11;
const host = { frame: null, outside: null, clock: 1000, presents: 0, said: new Set() };
const posted = [];
let taken = [];
let cur = null;
let keyNext = 1;
const H = {
  env: () => "",
  now: () => host.clock,
  wallMs: () => Date.now(),
  utcOffsetMin: () => 0,
  run(_title, frame) {
    host.frame = frame;
  },
  setOutside(f) {
    host.outside = f;
    return true;
  },
  requestFrame() {},
  post(channel, json, bytes) {
    if (!channel) return;
    const first = posted.length === 0;
    const ch = String(channel);
    const js = String(json);
    const bs = bytes ? new Uint8Array(bytes) : new Uint8Array(0);
    const byteLen = Buffer.byteLength(ch, "utf8") + Buffer.byteLength(js, "utf8") + bs.length;
    posted.push([ch, js, bs, byteLen]);
    if (first && host.outside) queueMicrotask(() => host.outside(OUTSIDE_POSTED, 0, 0));
  },
  postTake() {
    if (posted.length > 0) taken = taken.concat(posted.splice(0));
    return taken.length;
  },
  postPeekBytes() {
    return taken.length === 0 ? -1 : taken[0][3];
  },
  postNext() {
    cur = taken.shift() || null;
    return cur ? cur[0] : "";
  },
  postJson: () => (cur ? cur[1] : ""),
  postBytes: () => (cur ? cur[2] : new Uint8Array(0)),
  postDrop(channel) {
    const ch = String(channel || "");
    let w = 0;
    for (let i = 0; i < posted.length; i++) {
      if (posted[i][0] !== ch) posted[w++] = posted[i];
    }
    posted.length = w;
    taken = taken.filter((m) => m[0] !== ch);
  },
  fontMetrics(size, _weight, _style, out) {
    out[0] = size * 0.95;
    out[1] = size * 0.25;
    out[2] = Math.round(size * 1.42);
    out[3] = out[0];
    out[4] = out[1];
    out[5] = 0;
  },
  shape(text, size, _weight, _style, out) {
    host.said.add(String(text));
    const cap = out.length / 4;
    let k = 0;
    for (let i = 0; i < text.length && k < cap; i++, k++) {
      const cu = text.charCodeAt(i);
      out[k * 4] = i;
      out[k * 4 + 1] = 1;
      out[k * 4 + 2] = cu === 0x0a ? 0 : cu >= 0x2e80 ? size : size * 0.55;
      out[k * 4 + 3] = cu === 0x20 || cu === 0x0a ? -1 : keyNext++;
    }
    return k;
  },
  textKey: () => keyNext++,
  glyph: (_key, out) => out.fill(0),
  atlasSize: () => 4096,
  atlasGeneration: () => 0,
  present() {
    host.presents++;
  },
  faceAddAsync: () => true,
  faceAddBytes: () => true,
  log: () => {},
};
globalThis.__mbhost = new Proxy(H, {
  get: (target, name) => (name in target ? target[name] : typeof name === "string" ? () => 0 : undefined),
});
globalThis.location = { origin: "https://app.example", pathname: "/", search: "", href: "https://app.example/" };

// ---- the page's core: the real one, its every message posted to the app on "core" as web/src/mbui/core.ts does ----
const { start } = await import(pathToFileURL(join(repo, "client/core-ts/src/hosts/node.ts")).href);
const dataDir = mkdtempSync(join(tmpdir(), "stillfail-cold-start-web-"));
const seen = [];
const sent = [];
let core = null;
let client = 0;
let handshake = null;
let accountsId = null;
let accounts = null;
let fatal = null;
const signIns = [];
globalThis.__mbcore = {
  start(dir, cloud, beta) {
    seen.push(`start(${JSON.stringify(dir)}, ${cloud}, ${beta})`);
    // (a cloud that answers nothing: a fresh install, before anything is fetched)
    core = start(dataDir, "http://127.0.0.1:1", (_client, json, bytes) => {
      const m = JSON.parse(json);
      if (m.fatal) fatal = String(m.fatal);
      else if (m.id === 0 && m.auth) handshake = m.auth;
      else if (accountsId !== null && m.id === accountsId && "value" in m) accounts = m.value;
      seen.push(m.fatal ? `fatal` : m.id === 0 ? "auth" : m.id === accountsId ? `accounts(${JSON.stringify(m.value)})` : `id=${m.id}`);
      globalThis.__mbhost.post("core", json, bytes);
    }, undefined, { hostWire: true });
    client = core.connect();
    return true;
  },
  send(json, bytes) {
    const m = JSON.parse(json);
    sent.push(m);
    if (m.subscribe?.topic === "accounts" || m.subscribe === "accounts") accountsId = m.id;
    core.receive(client, json, bytes ?? undefined);
  },
  stop() {
    seen.push("stop");
  },
  signIn(url) {
    signIns.push(url);
    return true;
  },
};
globalThis.__mbassets = {};

const t0 = performance.now();
let failed = null;
try {
  const { bootStillfail } = await import(pathToFileURL(join(bundle, "stillfail_web.mjs")).href);
  await bootStillfail({ wasmBytes, print: () => {}, eprint: (s) => seen.push(`eprint: ${s}`) });
  if (typeof host.frame !== "function") throw new Error("the app did not start its run");
  if (!core) throw new Error("the app did not start the page's core");
  const words = JSON.parse(readFileSync(join(repo, "client/i18n/catalog/zh/android-misc.json"), "utf8"));
  const wordsEn = JSON.parse(readFileSync(join(repo, "client/i18n/catalog/en/android-misc.json"), "utf8"));
  // (the sign-in page's button, in the app's language: what it lays out only there)
  const button = [words["android-misc.signIn.google"], wordsEn["android-misc.signIn.google"]];
  const signInPage = () => button.some((w) => host.said.has(w));
  for (;;) {
    if (fatal) throw new Error(`the core's fatal: ${fatal}`);
    if (handshake && Array.isArray(accounts) && signInPage() && sent.some((m) => m.call === "auth.begin")) break;
    if (performance.now() - t0 > DEADLINE_MS) throw new Error("not on the sign-in page within its deadline");
    host.clock += 16;
    host.frame(1280, 800, 2, host.clock);
    await new Promise((r) => setTimeout(r, 5));
  }
} catch (e) {
  failed = e;
}
const ms = Math.round(performance.now() - t0);
const summary = `handshake=${JSON.stringify(handshake)} accounts=${JSON.stringify(accounts)} auth.begin=${sent.some((m) => m.call === "auth.begin")} presents=${host.presents}`;
if (failed) {
  console.error(`cold-start-web: FAIL after ${ms} ms: ${failed.message}\n  ${summary}\n  core -> app: ${seen.join(", ")}\n  app -> core: ${sent.map((m) => JSON.stringify(m)).join(" ")}\n  words drawn: ${[...host.said].slice(0, 40).join(" | ")}`);
} else {
  console.log(`cold-start-web: PASS in ${ms} ms, the sign-in page drawn; ${summary}; core -> app: ${seen.join(", ")}`);
}
await core?.close().catch(() => {});
rmSync(dataDir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
