// Host cost of one read of entry rows through the web shell (pion-shell.ts `bsh_ask`), `sql.all` (JSON rows) against
// `sql.all.bin` (frame), on SQLite's WASM build in Node: from the ask to its answer copied into the core's memory, and
// what the core is handed. `node test/web-sql-all-bin.bench.ts [rows] [bytes per row] [runs]`.
import { pionShell } from "../web/src/core/pion-shell.ts";
import { type WasmDb, WasmSql, wasmCapiOf } from "../web/src/core/wasm-sql.ts";
import { SqlMeter } from "../web/src/core/sql-meter.ts";

const [rows = 200, size = 2500, runs = 60] = process.argv.slice(2).map(Number);
const sqlite3 = await (await import("@sqlite.org/sqlite-wasm")).default();
const capi = wasmCapiOf(sqlite3);

// An entry.json as the core keeps it: nested JSON with quotes, escapes, CJK and emoji in its text.
function entry(i: number): string {
  const text: string[] = [];
  let n = 0;
  while (n < size) {
    const part = `第${i}条消息 "quoted" path C:\\work\\${i} 表情🧪 line\n`;
    text.push(part);
    n += new TextEncoder().encode(part).length * 1.3;
  }
  return JSON.stringify({ id: `e-${i}`, kind: "assistant", at: 1797184171000 + i, seq: i, parts: [{ type: "text", text: text.join("") }], meta: { tokens: 1234 + i, model: "m" } });
}

const memory = new WebAssembly.Memory({ initial: 1, maximum: 65536 });
let heap = 1 << 16;
const view = (ptr: bigint, len: bigint) => new Uint8Array(memory.buffer, Number(ptr), Number(len));
const unused = (): never => { throw new Error("unused") };
const db = new WasmSql(new sqlite3.oo1.DB(":memory:") as unknown as WasmDb, capi, new SqlMeter());
const shell = pionShell({
  suspending: false, view, free: unused, alloc: unused,
  cstr(ptr) {
    const tail = new Uint8Array(memory.buffer, Number(ptr));
    return new TextDecoder().decode(tail.subarray(0, tail.indexOf(0)));
  },
  answer(bytes, out) {
    new DataView(memory.buffer).setBigInt64(Number(out), BigInt(bytes?.length ?? 0), true);
    if (!bytes) return 0n;
    while (heap + bytes.length > memory.buffer.byteLength) memory.grow(Math.ceil(bytes.length / 65536));
    view(BigInt(heap), BigInt(bytes.length)).set(bytes);
    return BigInt(heap);
  },
}, "x", { get: unused, set: unused, delete: unused }, () => db as never, { totalCalls: 0, totalUs: 0, turn: unused, table: unused }, () => {});
const sh = shell.imports;
view(8n, 2n).set(new TextEncoder().encode("x\0"));
sh.bsh_start(8n);
function ask(op: string, args: unknown): number {
  const o = new TextEncoder().encode(op + "\0");
  const a = new TextEncoder().encode(JSON.stringify(args));
  view(64n, BigInt(o.length)).set(o);
  view(1024n, BigInt(a.length)).set(a);
  sh.bsh_ask(64n, 1024n, BigInt(a.length), 512n);
  return Number(new DataView(memory.buffer).getBigInt64(512, true));
}

ask("sql.open", { name: "bench" });
ask("sql.exec", { id: 1, sql: "CREATE TABLE entry(chat TEXT, seq INTEGER, at INTEGER, json TEXT, PRIMARY KEY (chat, seq))" });
let stored = 0;
for (let i = 0; i < rows; i++) {
  const json = entry(i);
  stored += new TextEncoder().encode(json).length;
  db.run("INSERT INTO entry VALUES (?, ?, ?, ?)", ["c", i, 1797184171000 + i, json]);
}
const read = { id: 1, sql: "SELECT seq, at, json FROM entry WHERE chat = ? ORDER BY seq", params: ["c"] };

function measure(op: string) {
  const times: number[] = [];
  let bytes = 0;
  for (let r = 0; r < runs + 5; r++) {
    const t0 = performance.now();
    bytes = ask(op, read);
    const t = performance.now() - t0;
    if (r >= 5) times.push(t);
  }
  times.sort((a, b) => a - b);
  return { median: times[times.length >> 1]!, p90: times[Math.floor(times.length * 0.9)]!, bytes };
}
// Alternate so neither runs only warm.
const json1 = measure("sql.all");
const bin1 = measure("sql.all.bin");
const json2 = measure("sql.all");
const bin2 = measure("sql.all.bin");
const json = json1.median < json2.median ? json1 : json2;
const bin = bin1.median < bin2.median ? bin1 : bin2;
const pct = (a: number, b: number) => `${(((a - b) / a) * 100).toFixed(1)}%`;
const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
console.log(`rows ${rows}, entry.json ${kb(stored)} in all, ${runs} runs each, ${sqlite3.capi.sqlite3_libversion()}, Node ${process.version}`);
console.log(`sql.all      median ${json.median.toFixed(3)} ms  p90 ${json.p90.toFixed(3)} ms  answer ${kb(json.bytes)}`);
console.log(`sql.all.bin  median ${bin.median.toFixed(3)} ms  p90 ${bin.p90.toFixed(3)} ms  answer ${kb(bin.bytes)}`);
console.log(`median -${pct(json.median, bin.median)}, p90 -${pct(json.p90, bin.p90)}, answer -${pct(json.bytes, bin.bytes)}`);
console.log(`page cache: ${JSON.stringify(db.pageStats())}`);
sh.bsh_stop();
