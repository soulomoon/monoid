// A new chat's page (`newChat`) over a workspace of many stations, each with several accounts of many models, some
// of them not this workspace's (`serves: false`), automatic assignment on and the picked preset binding a model: what
// one page takes to make, and what the page takes as each station's machine meters move (`stations` told again with
// one row's `host` changed, every few seconds a station). `models` counts the station model lists made (views/models.ts).
//
//   node bench/new-chat-stations.ts [stations=15] [rounds=60]
import { Effect } from "effect";
import { Choose } from "../src/choose.ts";
import { Data } from "../src/data.ts";
import { holdLanguage } from "../src/i18n.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";
import { work } from "../src/work.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
const STATIONS = Number(process.argv[2] ?? 15);
const ROUNDS = Number(process.argv[3] ?? 60);
const NOW = 1_700_000_000_000;

const host = new FakeHost();
const runner = new Runner(host.time.clock);
const data = new Data(host, runner, { owner: () => "s1" });
Effect.runSync(data.open(["s1"]));
const store = new Store(host, runner);
const choose = new Choose({ store, data, now: () => NOW, agent: () => null });

const ids = (n: number, at: number) => Array.from({ length: n }, (_, i) => [`claude-opus-5-${i % 6}`, `gpt-6.${i % 4}-sol`, `gemini-4-${["neon", "carbon", "hydrogen"][i % 3]}`, `deepseek-v4-${i}`][(i + at) % 4]);
const profile = (st: number, i: number): J => ({
  id: `p${st}-${i}`, name: `account-${i}@example.test`, runtime: ["claude", "codex", "agy"][i % 3], runtimes: i % 4 === 0 ? ["claude", "codex"] : [["claude", "codex", "agy"][i % 3]],
  access: { kind: i % 2 === 0 ? "subscription" : "env" }, models: ["claude-opus-5-5", ...ids(24, i)], enabled: true, serves: i % 4 !== 3,
  check: { state: "ok", checkedAt: 1 },
  quota: { state: "ok", checkedAt: 2, windows: [{ label: "5 小时", usedPercent: i === 1 ? 100 : 30 + i, resetsAt: NOW + 600_000 }, { label: "周", usedPercent: 10, resetsAt: NOW + 86_400_000 }] },
});
const row = (st: number, cpu: number): J => ({
  id: `st${st}`, station: `ws1/st${st}`, name: `Station ${st}`, online: true, acceptAutoChats: true, joined: false,
  host: { identity: `host-${st}`, os: "linux", meters: [{ label: "CPU", value: cpu }, { label: "RAM", value: 40 }], egressText: "" },
  overview: { viewer: {}, counts: { working: st % 3, idle: 1 } },
});
const rows: J[] = [];
for (let st = 0; st < STATIONS; st++) {
  rows.push(row(st, 10 + st));
  const profiles = Array.from({ length: 8 }, (_, i) => profile(st, i));
  const ov = { topic: "overview" as const, station: `ws1/st${st}` };
  store.watch(ov, () => {});
  store.set(ov, { ok: { profiles, claudeTui: true, accountSubsets: true } });
  const part = { topic: "stationPart" as const, scope: "ws1", station: `ws1/st${st}`, part: "profiles" };
  store.watch(part, () => {});
  store.set(part, { ok: profiles.filter((p) => p.serves) });
}
store.watch({ topic: "stations", scope: "ws1" }, () => {});
store.set({ topic: "stations", scope: "ws1" }, { ok: rows });
data.put("presetRecords", "ws1", {
  before: [],
  records: { "p-a": { id: "p-a", name: "Opus", dirs: [], instructions: "", owner: "u1", createdBy: "u1@x", createdAt: 1, updatedAt: 1, rev: 1, home: "st0", model: { model: "claude-opus-5-5", runtime: "claude" } } },
}, false);
choose.pickNew("ws1", { preset: "p-a", presetStation: "ws1/st0" });

const page = () => {
  const v = choose.compute({ topic: "newChat", scope: "ws1" }) as J;
  if (v === undefined || !("ok" in v)) throw new Error("no page");
  return v.ok;
};
for (let i = 0; i < 20; i++) page();
let models = work.models;
let t0 = performance.now();
for (let i = 0; i < ROUNDS; i++) page();
const once = (performance.now() - t0) / ROUNDS;
const onceModels = (work.models - models) / ROUNDS;

// a station's meters moving, one station at a time
models = work.models;
t0 = performance.now();
for (let i = 0; i < ROUNDS; i++) {
  const st = i % STATIONS;
  rows[st] = row(st, 10 + ((st + i) % 80));
  store.set({ topic: "stations", scope: "ws1" }, { ok: [...rows] });
  page();
}
const jitter = (performance.now() - t0) / ROUNDS;
const jitterModels = (work.models - models) / ROUNDS;
const v = page();
console.log(JSON.stringify({ stations: STATIONS, rounds: ROUNDS, pageMs: +once.toFixed(3), pageModels: onceModels, meterMs: +jitter.toFixed(3), meterModels: jitterModels, station: v.station?.id, model: v.model?.model, offered: v.stations.length, presetModel: v.presetModel }));
