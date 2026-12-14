// Exercise both the shared lock API and the underlying Wasm handles in a bundled station.
import { readFileSync } from "node:fs";
import * as lock from "../../shared/lock.ts";
import * as rules from "../../shared/rules-runtime.ts";
import { walk } from "./rules-walk.ts";

const before = rules.wasmMemoryStats().initialized;
lock.bodyHash({ ws: "w", kind: "open", prev: null, salt: "s" });
const after = rules.wasmMemoryStats().initialized;
console.log(JSON.stringify({ before, after, walk: walk(rules, JSON.parse(readFileSync(process.argv[2]!, "utf8"))) }));
