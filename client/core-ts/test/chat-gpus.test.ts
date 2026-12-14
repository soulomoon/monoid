import assert from "node:assert/strict";
import { test } from "node:test";
import { holdLanguage, setCurrent } from "../src/i18n.ts";
import { colabGpuShort, presentChatGpus, type ChatGpuInput } from "../src/present.ts";
import { overview, setup, ui, workspace } from "./views-rig.ts";

holdLanguage();

// deno-lint-ignore no-explicit-any
type J = any;

const overviewOf = (profiles: J[]): J => ({
  viewer: { via: "local" },
  connects: [],
  profiles,
  processes: [],
  counts: { sessions: 0, running: 0, warm: 0 },
  mesh: null,
  slackUsers: [],
  slackTeams: [],
  slackApps: [],
  disk: null,
  logins: [],
});

const colabProfile = (id: string, email: string, machines: J[], checkedAt = 1_797_107_500_000): J => ({
  id,
  name: id,
  email,
  service: "google-colab",
  runtime: "colab",
  runtimes: [],
  access: { kind: "subscription", key: "" },
  home: "/h",
  homeExists: true,
  model: null,
  models: [],
  env: [],
  usedBy: [],
  loginCommand: "",
  check: null,
  login: null,
  quota: { state: "ok", checkedAt, windows: [], machines },
});

test("colabGpuShort formats known GPUs, TPUs, unknown GPUs, and CPU", () => {
  setCurrent("en");
  assert.equal(colabGpuShort("G4"), "RTX PRO 6000");
  assert.equal(colabGpuShort("L4"), "L4");
  assert.equal(colabGpuShort("T4"), "T4");
  assert.equal(colabGpuShort("A100"), "A100");
  assert.equal(colabGpuShort("H100"), "H100");
  assert.equal(colabGpuShort("V5E1"), "v5e-1 TPU");
  assert.equal(colabGpuShort("B200"), "B200 GPU");
  assert.equal(colabGpuShort(null), "CPU");
  assert.equal(colabGpuShort(""), "CPU");
});

test("presentChatGpus formats empty, single, cross-station, multi-GPU, and unpolled VMs in en and zh", () => {
  const checkedAt = 1_797_107_500_000;
  const startedTwoHours = checkedAt - (2 * 60 + 5) * 60_000;
  const g4: ChatGpuInput = {
    station: "ws/st1",
    stationName: "Willow",
    profile: "colab-1",
    account: "lin@colab.example",
    isCrossStation: false,
    checkedAt,
    machine: { id: "m-1", gpu: "G4", highRam: false, rateHourly: 12.35, pool: { startedAt: startedTwoHours, chat: { session: "s-1" } } },
  };
  const l4Cross: ChatGpuInput = {
    station: "ws/st2",
    stationName: "Maple",
    profile: "colab-2",
    account: "lin-lab@colab.example",
    isCrossStation: true,
    checkedAt,
    machine: { id: "m-2", gpu: "L4", highRam: false, rateHourly: 4.24, pool: { startedAt: startedTwoHours + 60_000, chat: { session: "s-1", station: "st1" } } },
  };
  const freshUnpolled: ChatGpuInput = {
    station: "ws/st1",
    stationName: "Willow",
    profile: "colab-1",
    account: "lin@colab.example",
    isCrossStation: false,
    checkedAt: checkedAt - 10_000,
    machine: { id: "m-fresh", gpu: "T4", highRam: false, pool: { startedAt: checkedAt, chat: { session: "s-1" } } },
  };

  setCurrent("zh");
  assert.deepEqual(presentChatGpus([]), { items: [], capsuleTitle: "", infoTitle: "", infoEnd: "" });

  const singleZh: J = presentChatGpus([g4]);
  assert.equal(singleZh.capsuleTitle, "RTX PRO 6000");
  assert.equal(singleZh.infoTitle, "NVIDIA RTX PRO 6000 Blackwell");
  assert.equal(singleZh.infoEnd, "2 小时 5 分 · 12.35 CU/h");
  assert.equal(singleZh.items.length, 1);
  assert.equal(singleZh.items[0]!.note, "lin@colab.example · G4 · 显存 96 GB");
  assert.equal(singleZh.items[0]!.usage, "已运行 2 小时 5 分 · 约 25.73 CU · 12.35 CU/h");

  const multiZh: J = presentChatGpus([l4Cross, g4]);
  assert.equal(multiZh.capsuleTitle, "2");
  assert.equal(multiZh.infoTitle, "Colab GPU");
  assert.equal(multiZh.infoEnd, "2 台 · 16.59 CU/h");
  // Sorted by startedAt ascending: g4 before l4Cross
  assert.equal(multiZh.items[0]!.id, "m-1");
  assert.equal(multiZh.items[1]!.id, "m-2");
  assert.equal(multiZh.items[1]!.note, "lin-lab@colab.example · Maple · L4 · 显存 24 GB");

  const freshZh: J = presentChatGpus([freshUnpolled]);
  assert.equal(freshZh.capsuleTitle, "T4");
  assert.equal(freshZh.infoTitle, "NVIDIA Tesla T4");
  assert.equal(freshZh.infoEnd, "已运行不到 1 分钟");
  assert.equal(freshZh.items[0]!.usage, "已运行不到 1 分钟");

  setCurrent("en");
  const multiEn: J = presentChatGpus([g4, l4Cross]);
  assert.equal(multiEn.capsuleTitle, "2");
  assert.equal(multiEn.infoTitle, "Colab GPU");
  assert.equal(multiEn.infoEnd, "2 GPUs · 16.59 CU/h");
  assert.equal(multiEn.items[1]!.note, "lin-lab@colab.example · Maple · L4 · 24 GB VRAM");
});

test("chatGpus topic aggregates same-station and cross-station GPUs, isolates workspaces/sessions, and refreshes live", async () => {
  setCurrent("en");
  const t = setup({ all: true });
  t.set(workspace(), {
    id: "ws",
    stations: [
      { id: "st1", name: "Willow", last_seen: null, version: null },
      { id: "st2", name: "Maple", last_seen: null, version: null },
    ],
  });

  const checkedAt = 1_797_107_500_000;
  const t0 = checkedAt - 125 * 60_000;

  // st1 has one machine for s-1 and one for an unrelated session s-other
  t.set(overview("ws/st1"), overviewOf([
    colabProfile("colab-a", "lin@colab.example", [
      { id: "vm-a", gpu: "G4", highRam: false, rateHourly: 12.35, pool: { startedAt: t0, chat: { session: "s-1" } } },
      { id: "vm-other", gpu: "T4", highRam: false, rateHourly: 1.96, pool: { startedAt: t0, chat: { session: "s-other" } } },
    ], checkedAt),
  ]));

  // st2 has a cross-station machine serving chat ws/st1 session s-1, and one serving st2's own s-1 (must NOT match ws/st1!)
  t.set(overview("ws/st2"), overviewOf([
    colabProfile("colab-b", "lin-lab@colab.example", [
      { id: "vm-b", gpu: "L4", highRam: false, rateHourly: 4.24, pool: { startedAt: t0 + 60_000, chat: { session: "s-1", station: "st1" } } },
      { id: "vm-st2-own", gpu: "A100", highRam: false, rateHourly: 13.08, pool: { startedAt: t0 + 120_000, chat: { session: "s-1" } } },
    ], checkedAt),
  ]));

  // Another workspace's station must never leak into ws
  t.set(overview("ws2/st1"), overviewOf([
    colabProfile("colab-leak", "other@colab.example", [
      { id: "vm-leak", gpu: "H100", highRam: false, rateHourly: 20.0, pool: { startedAt: t0, chat: { session: "s-1", station: "st1" } } },
    ], checkedAt),
  ]));

  const gpusUi = ui();
  t.subscribe(1, { topic: "chatGpus", station: "ws/st1", session: "s-1" });
  await t.read(gpusUi, 1);

  assert.equal(gpusUi.error, undefined);
  assert.equal(gpusUi.value.capsuleTitle, "2");
  assert.equal(gpusUi.value.infoTitle, "Colab GPU");
  assert.equal(gpusUi.value.infoEnd, "2 GPUs · 16.59 CU/h");
  assert.deepEqual(gpusUi.value.items.map((x: J) => [x.id, x.station, x.shortTitle]), [
    ["vm-a", "ws/st1", "RTX PRO 6000"],
    ["vm-b", "ws/st2", "L4"],
  ]);
  assert.equal(gpusUi.value.items[0].note, "lin@colab.example · G4 · 96 GB VRAM");
  assert.equal(gpusUi.value.items[1].note, "lin-lab@colab.example · Maple · L4 · 24 GB VRAM");

  // Live update: cross-station VM on st2 stops -> collapses cleanly back to single GPU
  t.set(overview("ws/st2"), overviewOf([colabProfile("colab-b", "lin-lab@colab.example", [], checkedAt)]));
  await t.read(gpusUi, 1);
  assert.equal(gpusUi.value.capsuleTitle, "RTX PRO 6000");
  assert.equal(gpusUi.value.infoTitle, "NVIDIA RTX PRO 6000 Blackwell");
  assert.equal(gpusUi.value.items.length, 1);

  // Live update: st1 VM stops -> empty state
  t.set(overview("ws/st1"), overviewOf([colabProfile("colab-a", "lin@colab.example", [], checkedAt)]));
  await t.read(gpusUi, 1);
  assert.deepEqual(gpusUi.value, { items: [], capsuleTitle: "", infoTitle: "", infoEnd: "" });
});
