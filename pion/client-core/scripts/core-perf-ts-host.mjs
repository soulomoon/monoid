// The TypeScript core (`client/core-ts`, `hosts/node.ts` on real `NodeSql` SQLite WAL) as a process of its own that
// speaks what `core_runtime_stdio` speaks: a JSON message a line on stdin to it, a line on stdout of each it sends, so
// `core-perf-bench.mjs` drives both cores alike. Its stations answer at the cloud's origin (`hostWire`).
//
//   node pion/client-core/scripts/core-perf-ts-host.mjs <data dir> <cloud origin>
import readline from "node:readline";

import { start } from "../../../client/core-ts/src/hosts/node.ts";

const [dir, origin] = process.argv.slice(2);
const out = (_client, json) => process.stdout.write(`${json}\n`);
const core = start(dir, origin, out, undefined, { hostWire: true });
const ui = core.connect();
const lines = readline.createInterface({ input: process.stdin });
lines.on("line", (line) => line.trim() && core.receive(ui, line));
lines.on("close", () => process.exit(0));
