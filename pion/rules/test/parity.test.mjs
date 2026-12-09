// Full differential parity test: pion/rules/js/rules-wasm.mjs vs rules/js/rules.js
// Runs:
//   1. Cloudflare Worker module-load constraint check (zero Math.random / crypto.getRandomValues at import)
//   2. Export surface parity (all 36 functions)
//   3. Direct unit/edge-case parity across form, role, fork, history, lock, vault, carried, supersedes
//   4. Full station/test/rules-fork-check.ts random & scripted worlds (lock, person, M2/M5/M6/M7/M8/M9)
//      comparing Pion Wasm against BOTH MoonBit JS (every call) and the TS models (0 diffs)
//   5. Latency benchmark (Pion Wasm vs MoonBit JS) + .wasm artifact size report
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import module from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const wasmPath = fileURLToPath(new URL("../js/rules.wasm", import.meta.url));
const pionUrl = new URL("../js/rules-wasm.mjs", import.meta.url).href;
const mbUrl = new URL("../../../rules/js/rules.js", import.meta.url).href;

// 1. Verify zero RNG calls during module load (Cloudflare Worker constraint)
let pionRules;
{
  const origRandom = Math.random;
  const origGetRandomValues = globalThis.crypto?.getRandomValues?.bind(globalThis.crypto);
  Math.random = () => { throw new Error("Math.random called at module load!"); };
  if (globalThis.crypto) {
    globalThis.crypto.getRandomValues = () => { throw new Error("crypto.getRandomValues called at module load!"); };
  }
  try {
    pionRules = await import(pionUrl);
  } finally {
    Math.random = origRandom;
    if (globalThis.crypto && origGetRandomValues) {
      globalThis.crypto.getRandomValues = origGetRandomValues;
    }
  }
}

const mbRules = await import(mbUrl);

// Helper to normalize JS values for deep comparison (ignoring opaque `rules` handle internals)
function stripHandles(v) {
  if (v === null || v === undefined || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(stripHandles);
  const out = {};
  for (const k of Object.keys(v)) {
    if (k === "rules") continue;
    out[k] = stripHandles(v[k]);
  }
  return out;
}

const EXPECTED_EXPORTS = [
  "canonical_of", "entry_text_of", "lower_role",
  "fold_js", "admit_js", "genesis_js", "apply_js", "signer_js", "admit_one_js",
  "copied_js", "stepped_js", "fold_held_js", "person_fold_js", "admit_person_js",
  "cert_ok_js", "vault_ok_js", "item_ok_js", "browser_listing_ok_js", "signer_of_js", "signers_of_js",
  "vault_supersedes_js", "item_supersedes_js",
  "tie_of_js", "fork_before_js", "lock_chain_js", "person_chain_js",
  "roster_js", "carried_js", "roster_carried_js", "roster_moved_js",
  "state4_js", "state4_carried_js", "state4_moved_js", "linear_js",
  "bind_digest_js", "ws_tag_js", "body_hash_js", "body_refusal_js",
];

test("export surface parity (all 38 functions) and Cloudflare Worker zero-RNG load", () => {
  for (const name of EXPECTED_EXPORTS) {
    assert.equal(typeof mbRules[name], "function", `MoonBit missing ${name}`);
    assert.equal(typeof pionRules[name], "function", `Pion missing ${name}`);
  }
  const wasmSize = fs.statSync(wasmPath).size;
  assert.ok(wasmSize > 0, "rules.wasm must exist and be non-empty");
  console.log(`rules.wasm size: ${wasmSize} bytes (${(wasmSize / 1024).toFixed(1)} KiB)`);
});

test("form, role, fork, supersedes, and edge-case parity", () => {
  const formCases = [
    null, true, false, 0, -0, 1, -1, 42, 9007199254740991, -9007199254740991,
    9007199254740992, 1.5, NaN, Infinity, -Infinity,
    "", "hello", "a\"b\\c\b\f\n\r\t\u0000\u001f",
    "名字 😀", "\ud800", "\udfff", "\ud800x\udfff", "\ud800\udc00",
    [], [1, "a", null, true, { z: 1, a: 2 }],
    { b: 1, a: 2, "\ud800": 3, "😀": 4, "\uffff": 5, undef: undefined },
    new String("x"), new Number(1), new Boolean(true), new Date(0),
    { a: new String("x"), b: new Number(1), c: new Boolean(true), d: new Date(0) },
    Object.assign(Object.create(null), { b: 1, a: 2 }),
    undefined, () => {}, Symbol("s"),
  ];
  for (const v of formCases) {
    const label = typeof v === "object" && v !== null && Object.getPrototypeOf(v) === null ? "[null-proto]" : String(v);
    assert.equal(pionRules.canonical_of(v), mbRules.canonical_of(v), `canonical_of(${label})`);
    assert.equal(pionRules.entry_text_of(v), mbRules.entry_text_of(v), `entry_text_of(${label})`);
  }

  const entry = { v: 1, ws: "w", seq: 0, prev: null, at: 100, kind: "genesis", body: { b: 1, a: "😀\ud800" }, sig: { key: "k" }, extra: 9 };
  assert.equal(pionRules.entry_text_of(entry), mbRules.entry_text_of(entry));

  const roles = ["owner", "admin", "member", "viewer", "unknown", ""];
  for (const a of roles) {
    for (const b of roles) {
      assert.equal(pionRules.lower_role(a, b), mbRules.lower_role(a, b), `lower_role(${a},${b})`);
    }
  }

  const c = { sha256Hex: (s) => createHash("sha256").update(s).digest("hex") };
  assert.equal(pionRules.tie_of_js("a".repeat(64), "ed25519:" + "b".repeat(64), c), mbRules.tie_of_js("a".repeat(64), "ed25519:" + "b".repeat(64), c));
  assert.equal(pionRules.ws_tag_js("ws1", "c".repeat(64), c), mbRules.ws_tag_js("ws1", "c".repeat(64), c));
  assert.deepEqual(pionRules.bind_digest_js("ws1", "alice", "a".repeat(64), "b".repeat(64), c), mbRules.bind_digest_js("ws1", "alice", "a".repeat(64), "b".repeat(64), c));

  const children = [
    { weight: 3, removal: false, tie: "b".repeat(64), hash: "b".repeat(64) },
    { weight: 2, removal: true, tie: "a".repeat(64), hash: "a".repeat(64) },
    { weight: 2, removal: false, tie: "a".repeat(64), hash: "b".repeat(64) },
    { weight: 2, removal: false, tie: "a".repeat(64), hash: "a".repeat(64) },
  ];
  for (const a of children) {
    for (const b of children) {
      assert.equal(pionRules.fork_before_js(a, b), mbRules.fork_before_js(a, b));
    }
  }

  const vs = [
    { seq: 1, epoch: 1, name: "a" },
    { seq: 1, epoch: 1, name: "bb" },
    { seq: 1, epoch: 2, name: "a" },
    { seq: 1, epoch: 1, deleted: true },
    { seq: 2, epoch: 0, name: "a" },
  ];
  for (const a of vs) {
    for (const b of vs) {
      assert.equal(pionRules.vault_supersedes_js(a, b), mbRules.vault_supersedes_js(a, b));
    }
  }
  const items = [
    { version: 0, epoch: 1, ct: "x" },
    { version: 0, epoch: 1, ct: "yy" },
    { version: 0, epoch: 1, deleted: true },
    { version: 1, epoch: 0, ct: "a" },
  ];
  for (const a of items) {
    for (const b of items) {
      assert.equal(pionRules.item_supersedes_js(a, b), mbRules.item_supersedes_js(a, b));
    }
  }
});

test("lock & vault random chains/certs/vaults/items parity against MoonBit JS", async () => {
  const { endpointBytes, endpointProof, sigValid, taggedSigValid, validKeyId } = await import("../../../shared/lock.ts");
  const { signedBytes, TAG } = await import("../../../station/src/vault/crypto.ts");
  const { WS, bases, genesisOf, key, nextOf, people, rng, signers, spare } = await import("../../../station/test/lock-chains.ts");

  const crypto = {
    sha256Hex: (s) => createHash("sha256").update(s).digest("hex"),
    sigValid,
    validKeyId,
    endpointProof,
    recordSigValid: (sig, tag, text) => {
      const digest = createHash("sha256").update(text).digest();
      const bytes = Buffer.concat([Buffer.from(tag), Buffer.from([0]), digest]);
      return sigValid(sig, bytes.toString("hex"), [], "", false);
    },
  };

  let lockChecks = 0;
  let vaultChecks = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const r = rng(seed);
    const kept = [genesisOf(r)];
    // Check genesis_js + apply_js + signer_js
    const gMb = mbRules.genesis_js(kept[0], crypto);
    const gPi = pionRules.genesis_js(kept[0], crypto);
    assert.deepEqual(stripHandles(gPi), stripHandles(gMb), `genesis_js seed ${seed}`);
    let hMb = gMb.rules;
    let hPi = gPi.rules;

    for (let i = 1; i <= 20; i++) {
      const next = nextOf(r, kept.at(-1), i);
      const tried = [...kept, next];
      for (const now of [null, 1000 + 20 * 60]) {
        const fMb = mbRules.fold_js(tried, now, crypto);
        const fPi = pionRules.fold_js(tried, now, crypto);
        assert.deepEqual(stripHandles(fPi), stripHandles(fMb), `fold_js seed ${seed} i=${i} now=${now}`);
        const aMb = mbRules.apply_js(hMb, next, now, crypto);
        const aPi = pionRules.apply_js(hPi, next, now, crypto);
        assert.deepEqual(stripHandles(aPi), stripHandles(aMb), `apply_js seed ${seed} i=${i} now=${now}`);
        lockChecks += 2;
      }
      const resMb = mbRules.apply_js(hMb, next, null, crypto);
      const resPi = pionRules.apply_js(hPi, next, null, crypto);
      if ("state" in resMb) {
        kept.push(next);
        hMb = resMb.rules;
        hPi = resPi.rules;
      }
    }
    for (const k of [...signers, ...spare]) {
      assert.deepEqual(pionRules.signer_js(hPi, k.id, null), mbRules.signer_js(hMb, k.id, null));
      assert.deepEqual(pionRules.signer_js(hPi, k.id, 1000 + 35 * 86400), mbRules.signer_js(hMb, k.id, 1000 + 35 * 86400));
    }
    const queries = [];
    for (const [i, who] of [...bases, ...spare].entries()) {
      const endpoint = spare[(i + 1) % spare.length].hex;
      const proof = who.sign(endpointBytes(WS, endpoint));
      for (const sub of people) {
        queries.push({ sub, endpoint, base: who.hex, proof, now: 2000 }, { sub, endpoint: who.hex, now: 1000 + 35 * 86400 });
      }
    }
    assert.deepEqual(pionRules.admit_js(kept, null, queries, crypto), mbRules.admit_js(kept, null, queries, crypto), `admit_js seed ${seed}`);
    for (const q of queries.slice(0, 12)) {
      assert.deepEqual(pionRules.admit_one_js(hPi, q, q.now, crypto), mbRules.admit_one_js(hMb, q, q.now, crypto), `admit_one_js seed ${seed}`);
    }

    // Build LockState Map view for vault checks
    const st = mbRules.fold_js(kept, null, crypto).state;
    const lockView = {
      ws: st.ws,
      members: new Map(st.members),
      devices: new Map(st.devices),
      signKeys: new Map(st.signKeys),
    };
    for (const k of [...signers, ...spare]) {
      assert.deepEqual(pionRules.signer_of_js(lockView, k.id), mbRules.signer_of_js(lockView, k.id));
      assert.deepEqual(pionRules.signers_of_js(lockView, k.id), mbRules.signers_of_js(lockView, k.id));
    }
    // Cross-member colliding device id + sign_key via extraDevices: parity on signers_of/cert_ok/vault_ok/item_ok.
    if (people.length >= 2) {
      const collideLock = {
        ws: WS,
        members: new Map([[people[1], { sub: people[1], email: "", role: "member" }], [people[0], { sub: people[0], email: "", role: "owner" }]]),
        devices: new Map([
          [bases[1].hex, { id: bases[1].hex, sub: people[1], kind: "app", sign_key: signers[0].id, own: true }],
          [bases[0].hex, { id: bases[0].hex, sub: people[1], kind: "app", sign_key: signers[1].id, own: true }],
        ]),
        signKeys: new Map([[bases[1].hex, [signers[0].id]], [bases[0].hex, [signers[1].id]]]),
        extraDevices: [
          { device: { id: bases[0].hex, sub: people[0], kind: "app", sign_key: signers[0].id, own: true }, signKeys: [signers[0].id] },
        ],
      };
      assert.deepEqual(pionRules.signers_of_js(collideLock, signers[0].id), mbRules.signers_of_js(collideLock, signers[0].id));
      assert.equal(pionRules.signers_of_js(collideLock, signers[0].id).length, 2);
      const realCrypto = {
        ...crypto,
        recordSigValid: (sig, tag, text) => taggedSigValid(sig.key, sig.sig, tag, createHash("sha256").update(text).digest("hex")),
      };
      const cBox = `x25519:${key(71).hex}`;
      const cObj = { v: 1, ws: WS, device: bases[0].hex, box: cBox, at: 1000 };
      const cSigned = { ...cObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(cObj, TAG.box))) } };
      assert.equal(pionRules.cert_ok_js(collideLock, cSigned, false, realCrypto), null);
      assert.equal(mbRules.cert_ok_js(collideLock, cSigned, false, realCrypto), null);
      const cvObj = { v: 1, ws: WS, id: "v_01HZZZZZZZZZZZZZZZZZZZZZZY", seq: 0, owner: people[0], name: "P", members: [people[0]], epoch: 0, keys: [{ cert: cSigned, wrapped: "A".repeat(40) }], at: 1000 };
      const cv = { ...cvObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(cvObj, TAG.vault))) } };
      assert.equal(pionRules.vault_ok_js(collideLock, null, cv, false, realCrypto), null);
      assert.equal(mbRules.vault_ok_js(collideLock, null, cv, false, realCrypto), null);
      const ciObj = { v: 1, ws: WS, vault: cv.id, id: "i_01HZZZZZZZZZZZZZZZZZZZZZZY", version: 0, epoch: 0, ct: "B".repeat(48), at: 1001 };
      const ci = { ...ciObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(ciObj, TAG.item))) } };
      assert.equal(pionRules.item_ok_js(collideLock, cv, null, ci, false, realCrypto), null);
      assert.equal(mbRules.item_ok_js(collideLock, cv, null, ci, false, realCrypto), null);
      vaultChecks += 4;
    }
    const box = `x25519:${key(70).hex}`;
    const certObj = { v: 1, ws: WS, device: bases[0].hex, box, at: 1000 };
    const certSigned = { ...certObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(certObj, TAG.box))) } };
    for (const ever of [false, true]) {
      assert.equal(pionRules.cert_ok_js(lockView, certSigned, ever, crypto), mbRules.cert_ok_js(lockView, certSigned, ever, crypto));
      vaultChecks++;
    }
    const vid = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";
    const v0Obj = { v: 1, ws: WS, id: vid, seq: 0, owner: people[0], name: "Work", members: [people[0]], epoch: 0, keys: [{ cert: certSigned, wrapped: "A".repeat(40) }], at: 1000 };
    const v0 = { ...v0Obj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(v0Obj, TAG.vault))) } };
    for (const copy of [false, true]) {
      assert.equal(pionRules.vault_ok_js(lockView, null, v0, copy, crypto), mbRules.vault_ok_js(lockView, null, v0, copy, crypto));
      vaultChecks++;
    }
    const i0Obj = { v: 1, ws: WS, vault: vid, id: "i_01HZZZZZZZZZZZZZZZZZZZZZZZ", version: 0, epoch: 0, ct: "B".repeat(48), at: 1001, listing: { name: "GH", kind: "browser", modes: ["browser"], hosts: ["github.com"] } };
    const i0 = { ...i0Obj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(i0Obj, TAG.item))) } };
    assert.equal(pionRules.item_ok_js(lockView, v0, null, i0, false, crypto), mbRules.item_ok_js(lockView, v0, null, i0, false, crypto));
    assert.equal(pionRules.browser_listing_ok_js(i0Obj.listing), mbRules.browser_listing_ok_js(i0Obj.listing));
    vaultChecks += 2;
  }
  console.log(`lock/vault parity: ${lockChecks} lock fold/apply checks, ${vaultChecks} vault checks, 0 diffs`);
});

test("full rules-fork-check.ts worlds parity (Pion Wasm vs MoonBit JS vs TS models) + latency comparison", async () => {
  // Dual-execution proxy: intercepts rules/js/rules.js inside rules-fork-check.ts so EVERY call runs both
  // MoonBit JS and Pion Wasm on identical inputs, asserts 0 diffs, and times both.
  const pairHandle = new WeakMap();
  const stats = { calls: 0, diffs: [], mbMs: 0, pionMs: 0, byFn: {} };

  function recordCall(name, fn) {
    return (...args) => {
      const mbArgs = args.map((a) => (a && typeof a === "object" && pairHandle.has(a) ? pairHandle.get(a).mb : a));
      const piArgs = args.map((a) => (a && typeof a === "object" && pairHandle.has(a) ? pairHandle.get(a).pi : a));

      const t0 = performance.now();
      const mbOut = mbRules[name](...mbArgs);
      const t1 = performance.now();
      const piOut = pionRules[name](...piArgs);
      const t2 = performance.now();

      stats.calls++;
      stats.mbMs += t1 - t0;
      stats.pionMs += t2 - t1;
      const entry = stats.byFn[name] ?? (stats.byFn[name] = { n: 0, mbMs: 0, pionMs: 0 });
      entry.n++;
      entry.mbMs += t1 - t0;
      entry.pionMs += t2 - t1;

      if (name === "carried_js") {
        const proxy = {};
        pairHandle.set(proxy, { mb: mbOut, pi: piOut });
        return proxy;
      }

      const mbClean = stripHandles(mbOut);
      const piClean = stripHandles(piOut);
      try {
        assert.deepEqual(piClean, mbClean);
      } catch (e) {
        if (stats.diffs.length < 10) {
          stats.diffs.push(`${name}: ${e.message.slice(0, 300)}`);
        }
      }

      if (piOut && typeof piOut === "object" && "rules" in piOut && mbOut && typeof mbOut === "object" && "rules" in mbOut) {
        const proxy = {};
        pairHandle.set(proxy, { mb: mbOut.rules, pi: piOut.rules });
        return { ...piOut, rules: proxy };
      }
      return piOut;
    };
  }

  const dualExports = {};
  for (const name of EXPECTED_EXPORTS) {
    dualExports[name] = recordCall(name);
  }
  globalThis.__PION_RULES_DUAL__ = dualExports;

  const hook = module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.endsWith("rules/js/rules.js") && context.parentURL && context.parentURL.includes("rules-fork-check")) {
        return { url: "pion-dual://rules", shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "pion-dual://rules") {
        const code = EXPECTED_EXPORTS.map((n) => `export const ${n} = globalThis.__PION_RULES_DUAL__.${n};`).join("\n");
        return { format: "module", source: code, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });

  try {
    // Load rules-fork-check.ts with a query string so Node loads a fresh instance bound to our dual hook
    const checkMod = await import("../../../station/test/rules-fork-check.ts?dual=1");
    const { VARIANTS } = await import("../../../station/test/lock-fork-choice-model.ts");
    const { V3 } = await import("../../../station/test/lock-roster-model.ts");

    const LOCK_V = VARIANTS.filter((v) => v.removal === "device" && v.hashfield === "as-is").map((v) => ({ ...v, tie: "signer" }));
    const FAMILIES = ["free", "faults"];
    const LOCK_SEEDS = Number(process.env.PARITY_LOCK_SEEDS ?? 6);
    const PERSON_SEEDS = Number(process.env.PARITY_PERSON_SEEDS ?? 8);
    const STEPS = Number(process.env.PARITY_STEPS ?? 80);
    const SCRIPTED = Number(process.env.PARITY_SCRIPTED ?? 6);

    let totalWorlds = 0;
    let totalChecks = 0;
    let totalBranched = 0;
    let totalRefused = 0;
    let totalStatements = 0;
    let totalCarried = 0;
    const modelDiffs = [];

    const accum = (o) => {
      totalWorlds += o.worlds;
      totalChecks += o.checks;
      totalBranched += o.branched;
      totalRefused += o.refusedSeen;
      totalStatements += o.statements;
      totalCarried += o.more.carried;
      for (const d of o.differ) modelDiffs.push(d);
    };

    for (const v of LOCK_V) {
      for (const family of FAMILIES) {
        accum(checkMod.lockWorlds(v, family, 1, LOCK_SEEDS, STEPS));
      }
    }
    for (const v of V3) {
      for (const family of FAMILIES) {
        accum(checkMod.personWorlds(v, family, 1, PERSON_SEEDS, STEPS));
      }
    }
    accum(checkMod.scriptedWorlds(1, SCRIPTED));

    const avgMbUs = (stats.mbMs * 1000) / Math.max(1, stats.calls);
    const avgPiUs = (stats.pionMs * 1000) / Math.max(1, stats.calls);
    console.log(
      `parity worlds=${totalWorlds} chains=${totalChecks} branched=${totalBranched} refused=${totalRefused} statements=${totalStatements} carried=${totalCarried} | dual_calls=${stats.calls} pion_vs_mb_diffs=${stats.diffs.length} model_diffs=${modelDiffs.length}`,
    );
    console.log(
      `latency (total across ${stats.calls} calls): MoonBit JS ${stats.mbMs.toFixed(1)} ms (${avgMbUs.toFixed(1)} us/call) vs Pion Wasm ${stats.pionMs.toFixed(1)} ms (${avgPiUs.toFixed(1)} us/call)`,
    );
    for (const [fn, s] of Object.entries(stats.byFn).sort((a, b) => b[1].n - a[1].n)) {
      console.log(`  ${fn}: ${s.n} calls | MB ${(s.mbMs * 1000 / s.n).toFixed(1)} us/call | Pion ${(s.pionMs * 1000 / s.n).toFixed(1)} us/call`);
    }

    assert.equal(stats.diffs.length, 0, `Pion Wasm vs MoonBit JS diffs:\n${stats.diffs.join("\n")}`);
    assert.equal(modelDiffs.length, 0, `Pion Wasm vs TS model diffs:\n${modelDiffs.slice(0, 5).join("\n")}`);
    assert.ok(totalWorlds > 0 && totalChecks > 0 && totalBranched > 0 && totalRefused > 0 && totalCarried > 0);
  } finally {
    hook.deregister();
    delete globalThis.__PION_RULES_DUAL__;
  }
});

test("R4 (Astra P1-3) vault_ok_js parity: same-epoch cross-member colliding-device box swap rejected by both MoonBit and Pion", () => {
  const ws = "ws1";
  const vid = "v_01HZZZZZZZZZZZZZZZZZZZZZZ1";
  const aliceDev = "a".repeat(64);
  const sharedDev = "c".repeat(64);
  const aliceKey = `ed25519:${"1".repeat(64)}`;
  const carolKey = `ed25519:${"2".repeat(64)}`;
  const bobKey = `ed25519:${"3".repeat(64)}`;
  const lock = {
    ws,
    members: new Map([
      ["alice", { sub: "alice", email: "a@example.com", role: "owner" }],
      ["bob", { sub: "bob", email: "b@example.com", role: "member" }],
      ["carol", { sub: "carol", email: "c@example.com", role: "member" }],
    ]),
    devices: new Map([
      [aliceDev, { id: aliceDev, sub: "alice", kind: "app", label: "a", own: true, sign_key: aliceKey }],
      [sharedDev, { id: sharedDev, sub: "carol", kind: "app", label: "c", own: true, sign_key: carolKey }],
    ]),
    extraDevices: [
      { device: { id: sharedDev, sub: "bob", kind: "app", label: "b", own: true, sign_key: bobKey }, signKeys: new Set() },
    ],
    signKeys: new Map(),
  };
  const crypto = {
    verify: () => true,
    recordSigValid: () => true,
    sha256Hex: (b) => createHash("sha256").update(b).digest("hex"),
  };
  const cert = (device, boxByte, key) => ({
    v: 1, ws, device, box: `x25519:${boxByte.repeat(64)}`, at: 1000,
    sig: { key, alg: "Ed25519", sig: "0".repeat(128) },
  });
  const aliceCert = cert(aliceDev, "a", aliceKey);
  const aliceRotCert = cert(aliceDev, "d", aliceKey);
  const carolCert = cert(sharedDev, "c", carolKey);
  const bobCert = cert(sharedDev, "b", bobKey);
  const prev = {
    v: 1, ws, id: vid, seq: 0, owner: "alice", name: "Team", scope: "workspace",
    members: ["alice", "bob", "carol"], epoch: 0,
    keys: [
      { cert: aliceCert, wrapped: "x".repeat(48) },
      { cert: carolCert, wrapped: "x".repeat(48) },
    ],
    at: 1000,
    sig: { key: aliceKey, alg: "Ed25519", sig: "0".repeat(128) },
  };
  const swapSameEpoch = {
    ...prev, seq: 1,
    keys: [
      { cert: aliceCert, wrapped: "x".repeat(48) },
      { cert: bobCert, wrapped: "x".repeat(48) },
    ],
  };
  const swapNextEpoch = { ...swapSameEpoch, epoch: 1 };
  const selfRotateSameEpoch = {
    ...prev, seq: 1,
    keys: [
      { cert: aliceRotCert, wrapped: "x".repeat(48) },
      { cert: carolCert, wrapped: "x".repeat(48) },
    ],
  };

  for (const [label, nextV, expectNull] of [
    ["swap colliding member box at same epoch", swapSameEpoch, false],
    ["swap colliding member box at next epoch", swapNextEpoch, true],
    ["same active member rotate own box at same epoch", selfRotateSameEpoch, true],
  ]) {
    const mbRes = mbRules.vault_ok_js(lock, prev, nextV, false, crypto);
    const piRes = pionRules.vault_ok_js(lock, prev, nextV, false, crypto);
    assert.equal(piRes, mbRes, `Pion vs MoonBit mismatch on ${label}`);
    if (expectNull) assert.equal(mbRes, null, `${label} must pass, got: ${mbRes}`);
    else assert.notEqual(mbRes, null, `${label} must fail`);
  }
});

test("person_fold_js / person_chain_js recovery_pub & recovery_succeeds parity", async () => {
  const { generateKeyPairSync, sign: cryptoSign } = await import("node:crypto");
  const key = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const hex = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
    return { id: `ed25519:${hex}`, hex, sign: (msg) => cryptoSign(null, msg, privateKey).toString("hex") };
  };
  const {
    canonical,
    entryHash,
    personRecoveryPubDigest,
    personRecoverySucceedDigest,
    PERSON_RECOVERY_PUB_TAG,
    PERSON_RECOVERY_SUCCEED_TAG,
    recoveryWsTag,
    signedBytes,
    sigValid,
    taggedSigValid,
    validKeyId,
  } = await import("../../../shared/lock.ts");
  const realCrypto = {
    sha256Hex: (s) => createHash("sha256").update(s).digest("hex"),
    sigValid: (sig, hash) => sigValid(sig, hash, [], "", false),
    validKeyId,
    endpointProof: () => true,
    taggedSigValid,
  };
  const sub = "u_rec";
  const ws = "ws_rec";
  const t = recoveryWsTag(sub, ws);
  const t2 = recoveryWsTag(sub, "ws_other");
  const devA = key(91);
  const devB = key(92);
  const recKey = key(93);
  const wrongRecKey = key(94);
  const baseA = key(95).hex;
  const baseB = key(96).hex;

  const signEntry = (e, k) => {
    const h = entryHash({ ...e, sig: { key: k.id, alg: "Ed25519", sig: "" } });
    return { ...e, sig: { key: k.id, alg: "Ed25519", sig: k.sign(signedBytes(h)) } };
  };
  const signTagged = (k, tag, digestHex) =>
    k.sign(Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digestHex, "hex")]));

  const gA = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key: devA.id, id: baseA, label: "A", sign_key: devA.id } } },
    devA,
  );
  const rootA = entryHash(gA);
  const pubSigA = signTagged(recKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, recKey.id));
  const eA1 = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 1, prev: rootA, at: 1010, kind: "device", body: { key: devA.id, id: baseA, label: "A", sign_key: devA.id, recovery_pub: { t, pub: recKey.id, sig: pubSigA } } },
    devA,
  );
  const hA1 = entryHash(eA1);
  const eA2Revoke = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 2, prev: hA1, at: 1020, kind: "device", body: { key: devA.id, id: baseA, label: "A", sign_key: devA.id, recovery_pub: { t, pub: "revoked" } } },
    devA,
  );
  const eA2SecondKey = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 2, prev: hA1, at: 1020, kind: "device",
      body: {
        key: devA.id, id: baseA, label: "A", sign_key: devA.id,
        recovery_pub: { t, pub: wrongRecKey.id, sig: signTagged(wrongRecKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, wrongRecKey.id)) },
      },
    },
    devA,
  );
  const eA1BadSig = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 1, prev: rootA, at: 1010, kind: "device", body: { key: devA.id, id: baseA, label: "A", sign_key: devA.id, recovery_pub: { t, pub: recKey.id, sig: signTagged(wrongRecKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, recKey.id)) } } },
    devA,
  );
  const gABad = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key: devA.id, id: baseA, label: "A" }, recovery_pub: { t, pub: recKey.id, sig: pubSigA } } },
    devA,
  );

  // Chain B succeeds A atomically in seq 1 (setting both recovery_pub and recovery_succeeds).
  const gB = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 2000, kind: "genesis", body: { sub, device: { key: devB.id, id: baseB, label: "B", sign_key: devB.id } } },
    devB,
  );
  const rootB = entryHash(gB);
  const pubSigB = signTagged(recKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootB, recKey.id));
  const sucSigBA = signTagged(recKey, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootA, rootB));
  const eB1 = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_pub: { t, pub: recKey.id, sig: pubSigB },
        recovery_succeeds: { t, roots: [{ root: rootA, sig: sucSigBA }] },
      },
    },
    devB,
  );
  const eB1Self = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_pub: { t, pub: recKey.id, sig: pubSigB },
        recovery_succeeds: { t, roots: [{ root: rootB, sig: signTagged(recKey, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootB, rootB)) }] },
      },
    },
    devB,
  );
  const eB1NoPub = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_succeeds: { t: t2, roots: [{ root: rootA, sig: sucSigBA }] },
      },
    },
    devB,
  );
  const eB1BadSucSig = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_pub: { t, pub: recKey.id, sig: pubSigB },
        recovery_succeeds: { t, roots: [{ root: rootA, sig: signTagged(wrongRecKey, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootA, rootB)) }] },
      },
    },
    devB,
  );

  for (const [label, chain, expectError] of [
    ["plain genesis omits recovery fields", [gA], false],
    ["genesis with recovery_pub rejected", [gABad], true],
    ["valid recovery_pub on seq 1", [gA, eA1], false],
    ["invalid recovery_pub signature rejected", [gA, eA1BadSig], true],
    ["unsigned revoked recovery_pub rejected", [gA, eA1, eA2Revoke], true],
    ["changing or appending a second recovery_pub rejected", [gA, eA1, eA2SecondKey], true],
    ["valid atomic recovery_pub + recovery_succeeds on B", [gB, eB1], false],
    ["self-succeeding root rejected", [gB, eB1Self], true],
    ["recovery_succeeds without active recovery_pub rejected", [gB, eB1NoPub], true],
    ["recovery_succeeds with wrong sig rejected", [gB, eB1BadSucSig], true],
  ]) {
    const mbOut = mbRules.person_fold_js(chain, sub, realCrypto);
    const piOut = pionRules.person_fold_js(chain, sub, realCrypto);
    assert.deepEqual(piOut, mbOut, `Pion vs MoonBit mismatch on ${label}`);
    if (expectError) assert.ok("error" in mbOut, `${label} must fail`);
    else assert.ok(!("error" in mbOut), `${label} must pass, got ${JSON.stringify(mbOut)}`);
  }
  const plainOut = mbRules.person_fold_js([gA], sub, realCrypto);
  assert.equal("recovery_pubs" in plainOut, false, "plain person_fold_js omits recovery_pubs");
  assert.equal("recovery_succeeds" in plainOut, false, "plain person_fold_js omits recovery_succeeds");
  const aOut = mbRules.person_fold_js([gA, eA1], sub, realCrypto);
  assert.deepEqual(aOut.recovery_pubs, { [t]: recKey.id });
  const bOut = mbRules.person_fold_js([gB, eB1], sub, realCrypto);
  assert.deepEqual(bOut.recovery_pubs, { [t]: recKey.id });
  assert.deepEqual(bOut.recovery_succeeds, { [t]: [{ root: rootA, at: 2010 }] });
  // Also verify person_chain_js branching isolation (sibling fork cannot alias recovery maps).
  const mbCh = mbRules.person_chain_js([gA, eA1, eA2SecondKey, eA2Revoke], rootA, realCrypto);
  const piCh = pionRules.person_chain_js([gA, eA1, eA2SecondKey, eA2Revoke], rootA, realCrypto);
  assert.deepEqual(piCh, mbCh, "person_chain_js parity on recovery_pub branching");
  assert.ok(canonical({ v: 1 }) === '{"v":1}');
});

test("linear_js (a chain that did not move read with its members' own logs) and `settings` parity", async () => {
  const { endpointProof, sigValid, taggedSigValid, validKeyId } = await import("../../../shared/lock.ts");
  const { passkeys, signers } = await import("../../../station/test/lock-chains.ts");
  const { AT, SUB, WS, after, bobLog, bobLogPinned, bobPhone, bobRec, bobWeb, evilLog, evilWeb, linearChain, successorLog, thiefRec } = await import("../../../station/test/lock-linear.ts");
  const { entryHash, recoveryWsTag } = await import("../../../shared/lock.ts");
  const tHere = recoveryWsTag(SUB.bob, WS);
  const tThere = recoveryWsTag(SUB.bob, "01HRULESRULESRULESRULESRU2");
  const curRoot = entryHash(bobLog()[0]);
  const realLog = successorLog(bobRec, tHere, curRoot);
  const thiefLog = successorLog(thiefRec, tHere, curRoot);
  const thereLog = successorLog(bobRec, tThere, curRoot);
  const evilRoot = entryHash(evilLog()[0]);
  const webOf = (id) => ({ id, sub: SUB.bob, kind: "web", label: "page", exp: AT + 86400 });
  const putPasskey = after("passkey", { id: "pk-bob", sub: SUB.bob, key: passkeys[0].id, label: "key" }, signers[1]);
  const phone = after("device", { id: bobPhone.hex, sub: SUB.bob, kind: "app", label: "phone", sign_key: bobPhone.id }, signers[1]);
  const crypto = { sha256Hex: (s) => createHash("sha256").update(s).digest("hex"), sigValid, validKeyId, endpointProof, taggedSigValid };
  const settings = { origins: ["https://app.monoid.build", "https://example.test"], rp_id: "app.monoid.build", cloud_keys: { keys: [{ kid: "k9" }] } };
  const chains = [
    linearChain(false),
    linearChain(true),
    linearChain(true, [after("settings", settings, signers[0])]),
    linearChain(true, [after("settings", { origins: ["https://app.monoid.build"], rp_id: "app.monoid.build" }, signers[0])]),
    linearChain(true, [after("settings", settings, signers[1])]),
    linearChain(true, [after("settings", { origins: [], rp_id: "x" }, signers[0])]),
    linearChain(true, [after("settings", { origins: ["a"], rp_id: "" }, signers[0])]),
    linearChain(true, [after("member.remove", { sub: "bob" }, signers[0])]),
    linearChain(true, [after("disable", {}, signers[0])]),
    linearChain(true, [after("device", webOf(evilWeb.hex), signers[1])]),
    linearChain(true, [after("device", webOf(bobWeb.hex), signers[1])]),
    linearChain(true, [after("person", { sub: SUB.bob, person: evilRoot }, signers[1])]),
    linearChain(true, [phone, after("person", { sub: SUB.bob, person: evilRoot }, bobPhone)]),
    linearChain(true, [putPasskey, after("device", webOf(evilWeb.hex), passkeys[0])]),
    linearChain(true, [putPasskey, after("person", { sub: SUB.bob, person: evilRoot }, passkeys[0])]),
    linearChain(true, [after("person", { sub: SUB.bob, person: entryHash(realLog[0]) }, signers[1])]),
  ];
  const logs = [[], [bobLog()], [bobLog(["phone"])], [bobLog(["phone", "web"])], [bobLog(["phone", "web", "web.remove"])], [bobLog(["phone", "laptop.remove"])], [bobLog(["phone", "laptop.remove"]), evilLog()], [bobLog(["phone", "web.remove"])], [bobLog(["phone"]).slice(0, 1), [{ bogus: 1 }]], [bobLogPinned(bobRec, tHere), realLog], [bobLogPinned(bobRec, tHere), thiefLog], [bobLog(["phone", "laptop.remove"]), realLog], [bobLogPinned(bobRec, tThere), thereLog], [realLog]];
  let checks = 0;
  for (const [ci, chain] of chains.entries()) {
    const fMb = mbRules.fold_held_js(chain, null, crypto);
    const fPi = pionRules.fold_held_js(chain, null, crypto);
    assert.deepEqual(stripHandles(fPi), stripHandles(fMb), `fold_held_js chain ${ci}`);
    if ("error" in fMb) continue;
    for (const [li, given] of logs.entries()) {
      for (const now of [AT, AT + 200, AT + 29 * 86400, AT + 31 * 86400]) {
        const mb = mbRules.linear_js(fMb.rules, chain, given, now, crypto);
        const pi = pionRules.linear_js(fPi.rules, chain, given, now, crypto);
        assert.deepEqual(stripHandles(pi), stripHandles(mb), `linear_js chain ${ci} logs ${li} now ${now}`);
        checks++;
      }
    }
  }
  assert.ok(checks > 100);
});
