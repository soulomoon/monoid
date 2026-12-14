import test from "node:test";
import assert from "node:assert/strict";
import * as choose from "../src/choose.ts";
import * as format from "../src/format.ts";
import { ProfileFlows, groups, stationRuntimes } from "../src/forms.ts";
import * as ops from "../src/ops.ts";
import * as present from "../src/present.ts";
import { fallback } from "../src/shapes/reasoning.ts";
import { Store } from "../src/store.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import * as modelsView from "../src/views/models.ts";

// deno-lint-ignore no-explicit-any
type J = any;

test("acp runtime label, short name, fallback efforts, and profile.add op", () => {
  assert.equal(format.RUNTIMES[12], "acp");
  assert.equal(format.runtimeLabel("acp"), "ACP");
  assert.equal(format.runtimeShort("acp"), "ACP");
  assert.deepEqual(fallback("acp"), []);

  const req = ops.request("profile.add", {
    station: "ws1/st1",
    runtime: "acp",
    name: "My Harness",
    access: { kind: "env" },
    acp: { command: "/usr/local/bin/my-acp", args: ["--stdio", "--fast"] },
  });
  assert.ok(req !== null);
  assert.equal(req.method, "POST");
  assert.equal(req.path, "/profiles");
  assert.deepEqual(req.body, {
    runtime: "acp",
    name: "My Harness",
    access: { kind: "env" },
    acp: { command: "/usr/local/bin/my-acp", args: ["--stdio", "--fast"] },
  });
});

test("acp-custom tile only appears for home managers when station lists acp, with no duplicate env-acp", () => {
  assert.equal(stationRuntimes({ updates: [] }).includes("acp"), false);
  assert.equal(stationRuntimes({ updates: [{ id: "acp", installed: true }] }).includes("acp"), true);

  const localWithoutManage = groups([], ["claude", "acp"], false, [], false).find((g) => g.id === "local");
  const idsWithout = (localWithoutManage?.providers ?? []).map((p: J) => p.id);
  assert.equal(idsWithout.includes("acp-custom"), false);
  assert.equal(idsWithout.includes("env-acp"), false);

  const localWithManage = groups([], ["claude", "acp"], false, [], true).find((g) => g.id === "local");
  const idsWith = (localWithManage?.providers ?? []).map((p: J) => p.id);
  assert.equal(idsWith.includes("acp-custom"), true);
  assert.equal(idsWith.includes("env-acp"), false);
});

test("ProfileFlows acp-custom connect form validates command and emits profile.add payload", () => {
  const host = new FakeHost();
  const s = new Store(host, new Runner(host.time.clock));
  s.setSource({ start: () => {}, stop: () => {} });
  const station = "ws1/st1";
  const overview = { topic: "overview", station };
  s.watch(overview, () => {});
  const topic = { topic: "profileFlow", station, form: "f-acp" };
  s.set(overview, {
    ok: {
      canManageAcp: true,
      updates: [{ id: "acp", name: "ACP", installed: true }],
      apiProviders: [],
    },
  });
  const flows = new ProfileFlows(s);
  flows.change(topic, 1, "edit", { provider: "acp-custom" });
  let view = flows.value(topic);
  assert.equal(view.step, "connect");
  assert.equal(view.showAcp, true);
  assert.equal(view.canSubmit, false);

  // Reject newline or NUL in command
  flows.change(topic, 1, "edit", { acpCommand: "bad\ncmd" });
  assert.equal(flows.value(topic).canSubmit, false);
  flows.change(topic, 1, "edit", { acpCommand: "bad\0cmd" });
  assert.equal(flows.value(topic).canSubmit, false);

  // Valid command + multiline args + optional name
  flows.change(topic, 1, "edit", {
    acpName: "  Custom Agent  ",
    acpCommand: "  /opt/acp-agent  ",
    acpArgs: " --stdio \n\n --profile=dev \r\n",
  });
  view = flows.value(topic);
  assert.equal(view.canSubmit, true);

  const payload = flows.begin(topic, 1);
  assert.deepEqual(payload, {
    runtime: "acp",
    name: "Custom Agent",
    access: { kind: "env" },
    acp: { command: "/opt/acp-agent", args: ["--stdio", "--profile=dev"] },
  });
});

test("empty-catalog ACP profiles appear as distinct acpDefault options and enforce single-profile binding", () => {
  const overview = {
    profiles: [
      {
        id: "acp-1",
        name: "Alpha ACP",
        runtime: "acp",
        runtimes: ["acp"],
        access: { kind: "env" },
        enabled: true,
        models: [],
      },
      {
        id: "acp-2",
        name: "Beta ACP",
        runtime: "acp",
        runtimes: ["acp"],
        access: { kind: "env" },
        enabled: true,
        models: [],
      },
    ],
  };

  const rts = modelsView.runtimes(overview);
  assert.deepEqual(rts, [{ runtime: "acp", models: [] }]);

  const opts = modelsView.models(overview, 1_700_000_000_000);
  assert.equal(opts.length, 2);
  assert.equal(opts[0].acpDefault, true);
  assert.equal(opts[0].acpProfile, "acp-1");
  assert.equal(opts[0].model, "");
  assert.equal(opts[0].name, "Alpha ACP");
  assert.equal(opts[0].maker.id, "acp");
  assert.equal(opts[1].acpDefault, true);
  assert.equal(opts[1].acpProfile, "acp-2");
  assert.equal(opts[1].name, "Beta ACP");

  // Match second ACP profile by acpProfile
  const r2 = choose.resolve(opts, { runtime: "acp", model: null, profile: "acp-2" });
  assert.equal(r2.entry?.acpProfile, "acp-2");
  assert.equal(r2.runtime, "acp");
  assert.equal(r2.profile, "acp-2");
  assert.equal(r2.profiles, null);

  // Even if multi-profile subset or auto (profile: null) is requested on ACP, resolve locks to a single concrete profile
  const rAuto = choose.resolve(opts, { runtime: "acp", model: null, profile: null });
  assert.equal(rAuto.profile, "acp-1");
  assert.equal(rAuto.profiles, null);
});

test("ProfileFlows acpEnv validation and env payload submission", () => {
  const host = new FakeHost();
  const s = new Store(host, new Runner(host.time.clock));
  s.setSource({ start: () => {}, stop: () => {} });
  const station = "ws1/st1";
  const overview = { topic: "overview", station };
  s.watch(overview, () => {});
  const topic = { topic: "profileFlow", station, form: "acp-env" };
  s.set(overview, {
    ok: {
      canManageAcp: true,
      updates: [{ id: "acp", name: "ACP", installed: true }],
      apiProviders: [],
    },
  });
  const flows = new ProfileFlows(s);
  flows.change(topic, 1, "edit", {
    provider: "acp-custom",
    acpName: "Internal ACP",
    acpCommand: "/usr/local/bin/my-acp",
    acpArgs: "--stdio",
    acpEnv: "INVALID_LINE_NO_EQUALS",
  });
  let view = flows.value(topic) as J;
  assert.equal(view.canSubmit, false);
  assert.ok(typeof view.error === "string" && view.error.length > 0);
  assert.throws(() => flows.begin(topic, 1));

  flows.change(topic, 1, "edit", {
    acpEnv: "# comment\nAPI_KEY=demo-key\nBASE_URL=https://api.example.com/v1\n",
  });
  view = flows.value(topic) as J;
  assert.equal(view.canSubmit, true);
  assert.equal(view.error, null);
  const payload = flows.begin(topic, 1);
  assert.deepEqual(payload.env, {
    API_KEY: "demo-key",
    BASE_URL: "https://api.example.com/v1",
  });

  // Wire serialization via ops.request preserves env
  const wire = ops.request("profile.add", { station, ...payload });
  assert.ok(wire !== null);
  assert.deepEqual((wire.body as J).env, {
    API_KEY: "demo-key",
    BASE_URL: "https://api.example.com/v1",
  });
});

test("named ACP models preserve raw model IDs without merging provider prefixes", () => {
  const overview = {
    profiles: [
      {
        id: "acp-router",
        name: "Router ACP",
        runtime: "acp",
        runtimes: ["acp"],
        usable: true,
        models: ["openai/gpt-6", "openrouter/gpt-6"],
      },
    ],
  };

  const models = modelsView.models(overview, 0);
  const acpModels = models.filter((m: J) => Array.isArray(m.runtimes) && m.runtimes.includes("acp"));
  assert.equal(acpModels.length, 2);
  assert.deepEqual(
    acpModels.map((m: J) => m.model).sort(),
    ["openai/gpt-6", "openrouter/gpt-6"],
  );
  assert.deepEqual(
    acpModels.map((m: J) => m.name).sort(),
    ["openai/gpt-6", "openrouter/gpt-6"],
  );

  const opts = modelsView.choices(overview, { runtime: "acp" }, 0);
  assert.equal(opts.length, 2);
  assert.deepEqual(
    opts.map((o: J) => o.model).sort(),
    ["openai/gpt-6", "openrouter/gpt-6"],
  );
  const rOpenAI = choose.resolve(models, { runtime: "acp", model: "openai/gpt-6", profile: "acp-router" });
  const rOpenRouter = choose.resolve(models, { runtime: "acp", model: "openrouter/gpt-6", profile: "acp-router" });
  assert.equal(rOpenAI.entry?.model, "openai/gpt-6");
  assert.equal(rOpenRouter.entry?.model, "openrouter/gpt-6");
});

test("present.profile sets kindText to Custom ACP Harness for runtime acp", () => {
  const presented = present.profile({
    id: "acp-1",
    name: "Internal ACP",
    runtime: "acp",
    access: { kind: "env" },
    usable: true,
    check: { ok: true, models: [] },
  });
  assert.equal(presented.kindText, "自定义 ACP Harness");
});

test("optionOf / choose.resolve disambiguates same model ID across codex and acp by runtime", () => {
  const overview = {
    profiles: [
      {
        id: "cx-1",
        name: "Codex Account",
        runtime: "codex",
        runtimes: ["codex"],
        usable: true,
        models: ["gpt-6"],
      },
      {
        id: "acp-1",
        name: "ACP Account",
        runtime: "acp",
        runtimes: ["acp"],
        usable: true,
        models: ["gpt-6"],
      },
    ],
  };
  const models = modelsView.models(overview, 0);
  const rAcp = choose.resolve(models, { runtime: "acp", model: "gpt-6", profile: "acp-1" });
  const rCodex = choose.resolve(models, { runtime: "codex", model: "gpt-6", profile: "cx-1" });
  assert.deepEqual(rAcp.entry?.runtimes, ["acp"]);
  assert.equal(rAcp.runtime, "acp");
  assert.equal(rAcp.profile, "acp-1");
  assert.deepEqual(rCodex.entry?.runtimes, ["codex"]);
  assert.equal(rCodex.runtime, "codex");
  assert.equal(rCodex.profile, "cx-1");
});

test("ProfileFlows rejects oversized ACP draft fields before mutating draft", () => {
  const host = new FakeHost();
  const s = new Store(host, new Runner(host.time.clock));
  s.setSource({ start: () => {}, stop: () => {} });
  const station = "ws1/st1";
  const overview = { topic: "overview", station };
  s.watch(overview, () => {});
  const topic = { topic: "profileFlow", station, form: "acp-oversize" };
  s.set(overview, {
    ok: {
      canManageAcp: true,
      updates: [{ id: "acp", name: "ACP", installed: true }],
      apiProviders: [],
    },
  });
  const flows = new ProfileFlows(s);
  flows.change(topic, 1, "edit", {
    provider: "acp-custom",
    acpName: "Internal ACP",
    acpCommand: "/usr/local/bin/my-acp",
    acpArgs: "--stdio",
    acpEnv: "A=1",
  });
  const huge = "A=" + "x".repeat(32768);
  assert.throws(() => flows.change(topic, 1, "edit", { acpEnv: huge }));
  assert.throws(() => flows.change(topic, 1, "edit", { acpArgs: "x".repeat(4096) }));
  assert.throws(() => flows.change(topic, 1, "edit", { acpCommand: "x".repeat(2048) }));
  assert.throws(() => flows.change(topic, 1, "edit", { acpName: "x".repeat(512) }));
  // Multi-byte UTF-8: 86 * 3 = 258 bytes > 256 byte limit, 85 * 3 = 255 bytes <= 256
  assert.throws(() => flows.change(topic, 1, "edit", { acpName: "中".repeat(86) }));
  const view = flows.value(topic) as J;
  assert.equal(view.acpEnv, "A=1");
  assert.equal(view.acpArgs, "--stdio");
  assert.equal(view.acpCommand, "/usr/local/bin/my-acp");
  assert.equal(view.acpName, "Internal ACP");
  flows.change(topic, 1, "edit", { acpName: "中".repeat(85) });
  assert.equal((flows.value(topic) as J).acpName, "中".repeat(85));
});
