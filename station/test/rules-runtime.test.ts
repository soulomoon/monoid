import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import * as rules from "../../shared/rules-runtime.ts";
// @ts-ignore: untyped Wasm wrapper
import * as wasm from "../../pion/rules/js/rules-wasm.mjs";
import { handover, world } from "./lock-moved-world.ts";
import { walk, walkOf } from "./rules-walk.ts";

test("the shared API exports all 38 Pion rules unchanged", () => {
  assert.equal(rules.RULES_FUNCTIONS.length, 38);
  assert.deepEqual(Object.keys(wasm).sort(), [...rules.RULES_FUNCTIONS, "initWasm", "preloadWasm", "wasmMemoryStats", "releaseLockHandle"].sort());
  for (const name of rules.RULES_FUNCTIONS) assert.equal(rules[name], wasm[name], name);
});

test("Node preloads once, Workers supply the module, and both wait for the first call to instantiate", () => {
  for (const worker of [false, true]) {
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs";
      const mod = new WebAssembly.Module(fs.readFileSync(new URL(${JSON.stringify(new URL("../../pion/rules/js/rules.wasm", import.meta.url).href)})));
      const read = fs.readFileSync;
      let reads = 0;
      fs.readFileSync = (...args) => {
        if (String(args[0]).endsWith(".wasm")) reads++;
        return read(...args);
      };
      const getBuiltinModule = process.getBuiltinModule;
      if (${worker}) {
        globalThis.WebSocketPair = class {};
        process.getBuiltinModule = () => { throw new Error("Worker touched a Node module"); };
      }
      const random = Math.random, get = crypto.getRandomValues;
      Math.random = crypto.getRandomValues = () => { throw new Error("RNG at load"); };
      const r = await import(${JSON.stringify(new URL("../../shared/rules-runtime.ts", import.meta.url).href)});
      if (${worker}) r.initWasm(mod);
      const before = r.wasmMemoryStats().initialized, startupReads = reads;
      process.getBuiltinModule = getBuiltinModule;
      Math.random = random;
      crypto.getRandomValues = get;
      const got = r.canonical_of({ b: 2, a: 1 });
      console.log(JSON.stringify({ before, startupReads, reads, got, after: r.wasmMemoryStats().initialized }));
    `], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(out), { before: false, startupReads: worker ? 0 : 1, reads: worker ? 0 : 1, got: '{"a":1,"b":2}', after: true });
  }
});

test("a moved workspace keeps its roster and signers through the Wasm handles", () => {
  const w = world();
  handover(w);
  const got = walk(rules, walkOf(w));
  assert.equal(got.s4.on, "on");
  assert.equal(got.roster.members.length, 3);
  assert.deepEqual(got.s4, got.moved4);
  assert.equal(got.s4signer.sub, "carol");
});
