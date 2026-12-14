#!/usr/bin/env node
// End-to-end check of the pure-Pion web bundle (`sh pion/app/scripts/build-stillfail.sh web`): the real
// `stillfail_web.wasm` instantiated with Invar's `pion_wasm_rt_web.mjs` + `pion_host_bridge.mjs` and this app's
// `pion_mbcore_bridge.mjs` (through `stillfail_web.mjs`), over an in-memory `globalThis.__mbhost` (host.js's message
// queue as it is) and `globalThis.__mbcore` (web/src/mbui/core.ts's surface).
//
// Usage: node pion/app/scripts/test-stillfail-web.mjs [bundle_dir]   (default pion/app/out/web)
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bundle = resolve(process.argv[2] ?? join(here, "..", "out", "web"));
const wasmBytes = readFileSync(join(bundle, "stillfail_web.wasm"));

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};

// ---- the browser host: host.js's queue (H.post/postTake/postNext/postJson/postBytes) and frames, drawing nothing ----
const OUTSIDE_POSTED = 11;
const unknownCalls = new Set();
const host = {
  runs: [],
  presents: 0,
  frameRequests: 0,
  faces: [],
  logs: [],
  frame: null,
  outside: null,
  clock: 1000,
};
const posted = [];
let postTaken = [];
let postCur = null;
let keyNext = 1;
const H = {
  env: () => "",
  now: () => host.clock,
  wallMs: () => 1_796_000_000_000 + host.clock,
  utcOffsetMin: () => 0,
  run(title, frame) {
    host.runs.push(title);
    host.frame = frame;
  },
  setOutside(f) {
    host.outside = f;
    return true;
  },
  requestFrame() {
    host.frameRequests++;
  },
  post(channel, json, bytes) {
    if (!channel) return;
    const first = posted.length === 0;
    const ch = String(channel);
    const js = String(json);
    const bs = bytes ? new Uint8Array(bytes) : new Uint8Array(0);
    const byteLen = Buffer.byteLength(ch, "utf8") + Buffer.byteLength(js, "utf8") + bs.length;
    posted.push([ch, js, bs, byteLen]);
    if (!first) return;
    if (host.outside) queueMicrotask(() => host.outside(OUTSIDE_POSTED, 0, 0));
    else H.requestFrame();
  },
  postTake() {
    if (posted.length > 0) postTaken = postTaken.concat(posted.splice(0));
    return postTaken.length;
  },
  postPeekBytes() {
    return postTaken.length === 0 ? -1 : postTaken[0][3];
  },
  postNext() {
    postCur = postTaken.shift() || null;
    return postCur ? postCur[0] : "";
  },
  postJson: () => (postCur ? postCur[1] : ""),
  postBytes: () => (postCur ? postCur[2] : new Uint8Array(0)),
  postDrop(channel) {
    const ch = String(channel || "");
    let w = 0;
    for (let i = 0; i < posted.length; i++) {
      if (posted[i][0] !== ch) posted[w++] = posted[i];
    }
    posted.length = w;
    postTaken = postTaken.filter((m) => m[0] !== ch);
  },
  fontMetrics(size, _weight, _style, out) {
    out[0] = size * 0.95;
    out[1] = size * 0.25;
    out[2] = Math.round(size * 1.42);
    out[3] = out[0];
    out[4] = out[1];
    out[5] = 0;
  },
  // one cluster a UTF-16 unit: [index, units, advance, glyph key]
  shape(text, size, _weight, _style, out) {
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
  faceAddAsync(face) {
    host.faces.push({ face, bytes: null });
    return true;
  },
  faceAddBytes(face, bytes) {
    host.faces.push({ face, bytes: new Uint8Array(bytes) });
    return true;
  },
  log: (s) => host.logs.push(s),
};
globalThis.__mbhost = new Proxy(H, {
  get(target, name) {
    if (name in target) return target[name];
    if (typeof name !== "string") return undefined;
    unknownCalls.add(name);
    return () => 0;
  },
});

// ---- the page's core (web/src/mbui/core.ts's __mbcore), answering through the host's queue on "core" ----
const core = { starts: [], sends: [], stops: 0, signIns: [] };
const pageCore = {
  start(dataDir, cloud, beta) {
    core.starts.push({ dataDir, cloud, beta });
    return true;
  },
  send(json, bytes) {
    core.sends.push({ msg: JSON.parse(json), bytes });
  },
  stop() {
    core.stops++;
  },
  signIn(url) {
    core.signIns.push(url);
    return true;
  },
};
const coreSays = (message, bytes) => globalThis.__mbhost.post("core", JSON.stringify(message), bytes);
const settle = () => new Promise((r) => setTimeout(r, 0));
const drawFrames = async (n) => {
  for (let i = 0; i < n; i++) {
    host.clock += 16;
    host.frame(1280, 800, 2, host.clock);
    await settle();
  }
};
const resetHost = () => {
  Object.assign(host, { runs: [], presents: 0, frameRequests: 0, faces: [], frame: null, outside: null });
  posted.length = 0;
  postTaken = [];
  postCur = null;
};
// (the page's address, as auth_redirect and auth_return_to read it, and the tab's history and sessionStorage, as the
// tab's workspace is kept in them: pion_mbcore_bridge.mjs's tabWorkspaceRead/Write)
const setAddress = (pathname, search) => {
  globalThis.location = { origin: "https://app.example", pathname, search, hash: "", href: `https://app.example${pathname}${search}` };
};
setAddress("/chats", "?w=1");
const replaced = [];
globalThis.history = {
  state: null,
  replaceState(_state, _title, to) {
    replaced.push(to);
    const u = new URL(to, "https://app.example");
    setAddress(u.pathname, u.search);
  },
};
const tabStore = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (tabStore.has(k) ? tabStore.get(k) : null),
  setItem: (k, v) => tabStore.set(k, String(v)),
  removeItem: (k) => tabStore.delete(k),
};

// ---- 1. the module's imports: all resolved, no native core's ----
const { createPionRuntime } = await import(pathToFileURL(join(bundle, "pion_wasm_rt_web.mjs")).href);
const { attachHostBridge } = await import(pathToFileURL(join(bundle, "pion_host_bridge.mjs")).href);
const { attachMbcoreBridge, tabWorkspaceRead, tabWorkspaceWrite, tabWorkspaceForgetStale, TAB_WORKSPACE_KEY, TAB_WORKSPACE_LINK_KEY } = await import(
  pathToFileURL(join(bundle, "pion_mbcore_bridge.mjs")).href
);
{
  const rt = createPionRuntime({});
  attachHostBridge(rt);
  attachMbcoreBridge(rt);
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(wasmBytes));
  const unresolved = imports.filter((i) => i.kind === "function" && typeof rt.imports[i.module]?.[i.name] !== "function");
  const native = imports.filter((i) => i.name.startsWith("pion_mbc_"));
  const coreImports = imports.filter((i) => i.name.startsWith("mb_core_web_") || i.name.startsWith("mb_stillfail_web_"));
  console.log(`imports: ${imports.length} (${coreImports.length} core/link: ${coreImports.map((i) => i.name).join(", ")})`);
  check(unresolved.length === 0, `0 unresolved Wasm imports${unresolved.length ? ": " + unresolved.map((i) => i.name).join(", ") : ""}`);
  check(native.length === 0, "0 native pion_mbc_* imports");
  check(coreImports.length === 13, "all 13 mb_core_web_*/mb_stillfail_web_* imports present");
  check(
    ["mb_stillfail_web_tab_workspace", "mb_stillfail_web_tab_workspace_set", "mb_stillfail_web_tab_workspace_forget_stale"].every((n) => coreImports.some((i) => i.name === n)),
    "the tab's workspace imports (mb_stillfail_web_tab_workspace, _set, _forget_stale) present",
  );
}

// ---- 2. control: a page without __mbcore (core_linked 0) runs the app without starting a core ----
const { bootStillfail } = await import(pathToFileURL(join(bundle, "stillfail_web.mjs")).href);
const printed = [];
let lastBoot = null;
const boot = async () => (lastBoot = await bootStillfail({ wasmBytes, print: (s) => printed.push(String(s)), eprint: (s) => printed.push(String(s)) }));
delete globalThis.__mbcore;
await boot();
await drawFrames(2);
check(host.runs.length === 1 && host.presents > 0, `control: host_web ran and drew without a core (${host.presents} presents)`);
check(core.starts.length === 0 && core.sends.length === 0, "control: no core started, nothing sent");

// ---- 3. still.fail's page: host_web starts, the app starts __mbcore, subscribes, and acts on what it answers ----
resetHost();
globalThis.__mbcore = pageCore;
const assets = (globalThis.__mbassets = {});
// (opened on a workspace by its address: `?workspace=` taken off it in place and kept by the tab)
setAddress("/chats", "?w=1&workspace=ws-b");
tabStore.clear();
replaced.length = 0;
await boot();
check(
  location.search === "?w=1" && replaced.length === 1 && tabStore.get(TAB_WORKSPACE_KEY) === "ws-b",
  `the address's ?workspace= read by the app, taken off in place (${JSON.stringify(replaced)}) and kept by the tab`,
);
check(host.runs.length === 1 && typeof host.frame === "function", `host_web started the run (mb_web_run: ${JSON.stringify(host.runs)})`);
check(core.starts.length === 1, `__mbcore.start called once (${JSON.stringify(core.starts)})`);
check(core.starts[0]?.cloud === "https://app.still.fail" && core.starts[0]?.beta === false, "start's cloud and beta as sfcore::start gives them");
await drawFrames(3);
check(host.presents > 0, `frames drawn (${host.presents} presents)`);
const accountsSub = core.sends.find((s) => s.msg.subscribe?.topic === "accounts");
check(accountsSub !== undefined && accountsSub.bytes === null, `app -> core JSON: ${JSON.stringify(accountsSub?.msg)}`);
const beforeAnswer = core.sends.length;
check(!core.sends.some((s) => s.msg.call === "auth.begin"), "no auth.begin before the core says who is signed in");

// the core says nobody is signed in: the web app signs in on its own page (sfcore web_sign_in_needed -> auth.begin)
coreSays({ id: accountsSub.msg.id, value: [] });
await settle();
await drawFrames(2);
const begin = core.sends.slice(beforeAnswer).find((s) => s.msg.call === "auth.begin");
check(begin !== undefined, `core -> app answer taken: app -> core ${JSON.stringify(begin?.msg)}`);
check(
  begin?.msg.params?.redirect_uri === "https://app.example/auth/callback" && begin?.msg.params?.return_to === "/chats?w=1",
  "auth.begin's redirect_uri/return_to from the page's address (mb_core_web_auth_redirect/return_to)",
);
check(
  tabStore.get(TAB_WORKSPACE_KEY) === "ws-b" && tabStore.get(TAB_WORKSPACE_LINK_KEY) === "ws-b",
  "signed out on first sight: the link's ws-b kept through the sign-in page (return_to has no ?workspace= now)",
);
// the core gives the login page: the app hands it to the page's sign-in (ffi_web_auth -> __mbcore.signIn)
coreSays({ id: begin.msg.id, ok: { url: "https://cloud.example/login?state=s1" } });
await settle();
await drawFrames(2);
check(
  core.signIns.length === 1 && core.signIns[0] === "https://cloud.example/login?state=s1",
  `second round trip: __mbcore.signIn(${JSON.stringify(core.signIns)})`,
);

// ---- 4. bytes through the host's queue: a carried file arrives, sf hands its bytes to the host's code face ----
const ttf = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) & 0xff);
assets["jetbrains_mono.ttf"] = ttf;
await settle();
await drawFrames(1);
const codeFace = host.faces.find((f) => f.face === 3 && f.bytes);
check(
  codeFace !== undefined && codeFace.bytes.length === ttf.length && codeFace.bytes.every((b, i) => b === ttf[i]),
  `asset bytes in (asset:jetbrains_mono.ttf, ${ttf.length} B) and out of Wasm memory to face 3 byte-identical`,
);

// ---- 5. Inter as the page carries it (WOFF2): taken by sfbase (register_inter_face_raw) and, with the prefs said
// and no face chosen, given to the UI face 1 in the wide frame (sfbase::faces' desktop_face) ----
const prefsSub = core.sends.find((s) => s.msg.subscribe?.topic === "prefs");
coreSays({ id: prefsSub.msg.id, value: {} });
await settle();
await drawFrames(1);
check(!host.faces.some((f) => f.face === 1), "no UI face before Inter arrives (the system's stands in)");
const woff2 = Uint8Array.from({ length: 2048 }, (_, i) => (i === 0 ? 0x77 : (i * 17 + 3) & 0xff));
assets["inter.woff2"] = woff2;
await settle();
await drawFrames(2);
const uiFace = host.faces.find((f) => f.face === 1 && f.bytes);
check(
  uiFace !== undefined && uiFace.bytes.length === woff2.length && uiFace.bytes.every((b, i) => b === woff2[i]),
  `inter.woff2 (${woff2.length} B) through sfbase to face 1 byte-identical (faces: ${JSON.stringify(host.faces.map((f) => [f.face, f.bytes?.length ?? null]))})`,
);

check(host.faces.filter((f) => f.face === 3).length === 1, "the code face given once (Inter's arrival gives no other face again)");

// ---- 6. app -> core bytes: mb_core_web_send_bytes reads JSON and bytes out of the module's memory ----
{
  const { rt } = lastBoot;
  const enc = new TextEncoder();
  const json = enc.encode('{"id":99,"call":"composer.add"}');
  const blob = Uint8Array.from([0, 1, 2, 250, 251, 252]);
  const jp = rt.imports.pion_rt.pion_ptr_alloc(BigInt(json.length));
  const bp = rt.imports.pion_rt.pion_ptr_alloc(BigInt(blob.length));
  new Uint8Array(rt.getMemory().buffer, Number(jp), json.length).set(json);
  new Uint8Array(rt.getMemory().buffer, Number(bp), blob.length).set(blob);
  rt.imports.pion_rt.mb_core_web_send_bytes(jp, BigInt(json.length), bp, BigInt(blob.length));
  const last = core.sends.at(-1);
  check(last.msg.id === 99 && last.bytes instanceof Uint8Array && last.bytes.join() === blob.join(), "app -> core bytes beside JSON (send_bytes)");
}

// ---- 7. a tab's workspace: the bridge alone, over a made-up page ----
{
  const page = (search, kept) => {
    const store = new Map(kept === undefined ? [] : [[TAB_WORKSPACE_KEY, kept]]);
    const p = {
      location: { pathname: "/mbui/", search, hash: "#x" },
      history: {
        state: { s: 1 },
        calls: [],
        replaceState(state, _t, to) {
          this.calls.push([state, to]);
        },
      },
      sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
      store,
    };
    return p;
  };
  const kept = page("", "ws-k");
  check(tabWorkspaceRead(kept) === "ws-k" && kept.history.calls.length === 0, "tab: kept, no address: what the tab kept, the address untouched");
  const given = page("?a=1&workspace=ws-q&b=2", "ws-k");
  check(
    tabWorkspaceRead(given) === "ws-q" && given.store.get(TAB_WORKSPACE_KEY) === "ws-q" && given.history.calls.length === 1 &&
      given.history.calls[0][1] === "/mbui/?a=1&b=2#x" && given.history.calls[0][0]?.s === 1,
    `tab: the address's over what was kept, taken off it in place, other parameters and state kept (${JSON.stringify(given.history.calls)})`,
  );
  const alone = page("?workspace=ws-q");
  check(tabWorkspaceRead(alone) === "ws-q" && alone.history.calls[0][1] === "/mbui/#x", "tab: the address's alone leaves a clean address");
  const empty = page("?workspace=", "ws-k");
  check(tabWorkspaceRead(empty) === "ws-k" && empty.history.calls.length === 1, "tab: an empty ?workspace= taken off, what was kept read");
  const linked = page("?workspace=ws-l", "ws-old");
  tabWorkspaceRead(linked);
  tabWorkspaceForgetStale(linked);
  check(linked.store.get(TAB_WORKSPACE_KEY) === "ws-l", "tab: the sign-in page keeps the link's workspace");
  tabWorkspaceWrite("ws-l", linked);
  check(linked.store.get(TAB_WORKSPACE_KEY) === "ws-l" && !linked.store.has(TAB_WORKSPACE_LINK_KEY), "tab: shown signed in, the link taken");
  tabWorkspaceForgetStale(linked);
  check(!linked.store.has(TAB_WORKSPACE_KEY), "tab: a later sign-in page forgets what is no link's");
  const stale = page("", "ws-old");
  tabWorkspaceForgetStale(stale);
  check(!stale.store.has(TAB_WORKSPACE_KEY), "tab: an earlier session's workspace forgotten by the sign-in page");
  const none = page("");
  check(tabWorkspaceRead(none) === "", "tab: nothing kept: none (the app follows the prefs)");
  tabWorkspaceWrite("ws-z", none);
  check(none.store.get(TAB_WORKSPACE_KEY) === "ws-z", "tab: a write kept");
  tabWorkspaceWrite("", none);
  check(!none.store.has(TAB_WORKSPACE_KEY), "tab: \"\" forgets it");
  const refusing = { location: { pathname: "/", search: "" }, sessionStorage: { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } } };
  let threw = false;
  try {
    tabWorkspaceWrite("ws", refusing);
    check(tabWorkspaceRead(refusing) === "", "tab: storage refused (a private window's): none, nothing thrown");
  } catch {
    threw = true;
  }
  check(!threw, "tab: storage refused throws nothing into the app");
  check(tabWorkspaceRead({}) === "", "tab: a page with no storage nor address: none");
  let threwStale = false;
  try {
    tabWorkspaceForgetStale(refusing);
    tabWorkspaceForgetStale({});
  } catch {
    threwStale = true;
  }
  check(!threwStale, "tab: forgetting with storage refused or none throws nothing");
}

// ---- 8. a tab signed in, reloaded on the workspace it kept: shown whatever the prefs say, never moved by the prefs
// another tab writes through the one core ----
{
  resetHost();
  const sendsBefore = core.sends.length;
  tabStore.clear();
  tabStore.set(TAB_WORKSPACE_KEY, "ws-b");
  setAddress("/mbui/", "");
  await boot();
  await drawFrames(2);
  const sent = () => core.sends.slice(sendsBefore);
  const subOf = (topic) => sent().find((s) => s.msg.subscribe?.topic === topic);
  const account = { sub: "u1", email: "lin@example.com", name: "Lin" };
  coreSays({ id: subOf("accounts").msg.id, value: [account] });
  await settle();
  await drawFrames(2);
  const ws = (id, name) => ({ id, name, stations: 1, members: 1 });
  coreSays({ id: subOf("workspaces").msg.id, value: [{ account, workspaces: [ws("ws-a", "A"), ws("ws-b", "B"), ws("ws-c", "C")], invitations: [], loaded: true }] });
  const prefsId = subOf("prefs").msg.id;
  coreSays({ id: prefsId, value: { workspace: "ws-a" } });
  await settle();
  await drawFrames(4);
  // (what the app asks of a workspace names it: its chats' scope, its lock's workspace, the core's focus)
  const chatsFor = (w) => sent().filter((s) => s.msg.subscribe?.topic === "chats" && s.msg.subscribe?.scope === w);
  const askedOf = (w) => sent().filter((s) => JSON.stringify(s.msg).includes(`"${w}"`));
  check(chatsFor("ws-b").length > 0, `reloaded tab: the kept ws-b's chats asked (${chatsFor("ws-b").length})`);
  check(askedOf("ws-a").length === 0, "reloaded tab: nothing asked of the prefs' ws-a (another tab's last)");
  check(tabStore.get(TAB_WORKSPACE_KEY) === "ws-b", "reloaded tab: still keeps ws-b");
  // another tab switches to ws-c: the shared prefs say so, this tab stays on ws-b
  coreSays({ id: prefsId, value: { workspace: "ws-c" } });
  await settle();
  await drawFrames(4);
  check(askedOf("ws-c").length === 0, "another tab's prefs (ws-c) did not move this tab: nothing asked of ws-c");
  check(tabStore.get(TAB_WORKSPACE_KEY) === "ws-b", "another tab's prefs left this tab's keeping as it was");
  check(!sent().some((s) => s.msg.call === "prefs.set" && s.msg.params?.workspace !== undefined), "this tab wrote no prefs' workspace of its own accord");
}

console.log("app -> core:\n  " + core.sends.map((s) => JSON.stringify(s.msg) + (s.bytes ? ` +${s.bytes.length} B` : "")).join("\n  "));
if (unknownCalls.size) console.log("host calls the in-memory host answers 0:", [...unknownCalls].sort().join(" "));
if (printed.length) console.log("printed:\n  " + printed.slice(0, 20).join("\n  "));
console.log(failures ? `FAILED: ${failures}` : "PASS");
process.exit(failures ? 1 : 0);
