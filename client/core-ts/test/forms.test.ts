// The Rust core's decision_form.rs, slack_tokens.rs and profile_flow.rs tests, ported.
import { request as opRequest } from "../src/ops.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { conform } from "../src/conform.ts";
import { CoreError } from "../src/error.ts";
import * as format from "../src/format.ts";
import { ConnectFlows, DecisionForms, PolicyForms, ProfileFlows, stationRuntimes, telegramPairingQr, Tokens, ultraEntries } from "../src/forms.ts";
import { qr } from "../src/qr.ts";
import { holdLanguage } from "../src/i18n.ts";
import { profile as shownProfile, signInOf } from "../src/present.ts";
import type { Topic } from "../src/protocol.ts";
import { Runner } from "../src/runtime.ts";
import { Store } from "../src/store.ts";
import { FakeHost } from "../src/testing.ts";

holdLanguage();
// deno-lint-ignore no-explicit-any
type J = any;
const store = () => {
  const host = new FakeHost();
  const s = new Store(host, new Runner(host.time.clock));
  s.setSource({ start: () => {}, stop: () => {} });
  // (the station's overview kept up, as the form's page keeps it by reading it as the form is made)
  s.watch({ topic: "overview", station: "ws/st" }, () => {});
  return s;
};
const overview: Topic = { topic: "overview", station: "ws/st" };

test("model_control_uses_only_decision_candidates_and_confirms_in_core", () => {
  const s = store();
  const forms = new DecisionForms(s);
  const form: Topic = { topic: "decisionForm", station: "ws/st", form: "model" };
  forms.change(form, 1, "open", {});
  s.set(overview, { ok: { automaticDecisions: { settings: { completion: { enabled: true, model: "gpt-6-luna" } }, models: [{ id: "gpt-6-luna", name: "GPT-6 Luna" }, { id: "jev", name: "Jev" }] }, profiles: [{ models: ["unverified-chat-model"] }] } });
  const view = forms.value(form);
  assert.ok("ok" in conform("AutomaticDecisionDraft", view), JSON.stringify(conform("AutomaticDecisionDraft", view)));
  assert.equal(view.pick.options.length, 2);
  assert.deepEqual(view.pick.runtimes, []);
  forms.change(form, 1, "edit", { pickOpen: true });
  forms.change(form, 1, "edit", { pickModel: "jev" });
  assert.equal(forms.value(form).model, "gpt-6-luna");
  assert.equal(forms.value(form).dirty, false);
  assert.equal(forms.value(form).pick.changed, true);
  forms.change(form, 1, "edit", { pickOpen: true });
  assert.equal(forms.value(form).pick.draft.model, "gpt-6-luna");
  assert.throws(() => forms.change(form, 1, "edit", { pickModel: "unverified-chat-model" }));
  forms.change(form, 1, "edit", { pickModel: "jev", pickConfirm: true });
  assert.equal(forms.value(form).model, "jev");
  assert.equal(forms.value(form).dirty, true);
});

test("late_settings_update_clean_drafts_but_do_not_overwrite_edits", () => {
  const s = store();
  const forms = new DecisionForms(s);
  const form: Topic = { topic: "decisionForm", station: "ws/st", form: "late" };
  forms.change(form, 1, "open", {});
  s.set(overview, { ok: { automaticDecisions: { settings: { completion: { enabled: true, model: "gpt-6-luna" } } } } });
  const current = forms.value(form);
  assert.equal(current.enabled, true);
  assert.equal(current.model, "gpt-6-luna");
  forms.change(form, 1, "edit", { model: "gpt-6-luna" });
  assert.equal(forms.value(form).dirty, false);
  forms.change(form, 1, "edit", { enabled: false });
  assert.equal(forms.value(form).dirty, true);
  forms.change(form, 1, "edit", { enabled: true });
  assert.equal(forms.value(form).dirty, false);
  forms.change(form, 1, "edit", { model: "another" });
  s.set(overview, { ok: { automaticDecisions: { settings: { completion: { enabled: false, model: null } } } } });
  assert.equal(forms.value(form).model, "another");
  forms.change(form, 1, "drop", {});
});

test("the archive policy draft follows the station until edited, moves an option to the other group's end, and saves whole", () => {
  const s = store();
  const forms = new PolicyForms(s);
  const form: Topic = { topic: "policyForm", station: "ws/st", form: "p" };
  const policy = (text: string) => ({ ok: { automaticDecisions: { policy: { text, options: [
    { id: "answered", name: "已回答", rubric: "给了答案", archive: true, count: 0, chats: [] },
    { id: "awaiting_review", name: "等人看结果", rubric: "等人看", archive: false, count: 0, chats: [] },
    { id: "uncertain", name: "看不出来", rubric: "不够判断", archive: false, count: 0, chats: [] },
  ], days: 7, checked: 0, failed: 0, edited: false } } } });
  forms.change(form, 1, "open", {});
  s.set(overview, policy("看用户要的"));
  let v = forms.value(form);
  assert.ok("ok" in conform("ArchivePolicyDraft", v), JSON.stringify(conform("ArchivePolicyDraft", v)));
  assert.equal(v.policy, "看用户要的");
  assert.equal(v.dirty, false);
  // Changed elsewhere while not edited here: shown so.
  s.set(overview, policy("只看最初要的"));
  assert.equal(forms.value(form).policy, "只看最初要的");
  const review = forms.value(form).options[1].key;
  forms.change(form, 1, "edit", { option: review, archive: true });
  v = forms.value(form);
  assert.deepEqual(v.options.map((o: J) => [o.id, o.archive]), [["answered", true], ["uncertain", false], ["awaiting_review", true]]);
  assert.equal(v.dirty, true);
  forms.change(form, 1, "edit", { add: false });
  const added = forms.value(form).options.at(-1);
  forms.change(form, 1, "edit", { option: added.key, name: "等部署", rubric: "等人部署" });
  // An edited draft is not overwritten by the station's.
  s.set(overview, policy("又改了"));
  assert.equal(forms.value(form).policy, "只看最初要的");
  assert.throws(() => forms.change(form, 2, "edit", { policy: "x" }), CoreError);
  const input = forms.begin(form, 1);
  assert.deepEqual(input.options.at(-1), { name: "等部署", rubric: "等人部署", archive: false });
  assert.equal(input.options[0].id, "answered");
  assert.equal(forms.value(form).pending, true);
  forms.finish(form, 1, true);
  assert.equal(forms.value(form).dirty, false);
  forms.change(form, 1, "drop", {});
  assert.equal(forms.value(form), null);
});

const tokensTopic = (station: string): Topic => ({ topic: "slackTokens", station, form: "form" });

test("edits_and_install_changes_invalidate_verification_and_late_answers", () => {
  const forms = new Tokens();
  const t = tokensTopic("w/s");
  forms.edit(t, 1, { appToken: "old" });
  let [revision] = forms.begin(t, 1);
  forms.edit(t, 1, { appToken: "new" });
  const ok = { ok: { identity: { team: "team" }, errors: [] } };
  assert.ok(!forms.finish(t, revision, ok));
  assert.equal(forms.value(t).verified, null);
  [revision] = forms.begin(t, 1);
  assert.ok(forms.finish(t, revision, ok));
  forms.edit(t, 1, { install: "another-app" });
  assert.equal(forms.value(t).verified, null);
});

test("saved_tokens_and_installs_have_the_same_rules_in_every_view", () => {
  const forms = new Tokens();
  const t = tokensTopic("w/s");
  assert.equal(forms.edit(t, 1, { connect: "c" }).ready, true);
  assert.equal(forms.edit(t, 1, { connect: null, botToken: "bot" }).ready, true);
  assert.equal(forms.edit(t, 1, { install: "oauth" }).ready, false);
  assert.equal(forms.edit(t, 1, { appToken: "app" }).ready, true);
  assert.throws(() => forms.begin(t, 2));
  forms.edit(tokensTopic("other/s"), 2, { appToken: "other" });
  forms.disconnect(1);
  assert.throws(() => forms.begin(t, 1));
  forms.begin(tokensTopic("other/s"), 2);
});

test("a_closed_and_reopened_form_does_not_take_the_old_result", () => {
  const forms = new Tokens();
  const t = tokensTopic("w/s");
  forms.edit(t, 1, { appToken: "old" });
  const [revision] = forms.begin(t, 1);
  assert.throws(() => forms.begin(t, 1));
  forms.drop(t, 1);
  forms.edit(t, 1, { appToken: "new" });
  assert.ok(!forms.finish(t, revision, { ok: { identity: { team: "old" }, errors: [] } }));
  assert.equal(forms.value(t).verified, null);
});

const flow = () => {
  const s = store();
  // (and its workspace, for the viewer's role: whether they may install a runtime)
  s.watch({ topic: "workspace", workspace: "ws" }, () => {});
  return { s, flows: new ProfileFlows(s), topic: { topic: "profileFlow", station: "ws/st", form: "t" } as Topic };
};

test("the_picker_has_cues_groups_in_its_order_and_only_what_the_station_takes", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }, { id: "groq" }, { id: "custom" }, { id: "openai" }] } });
  const view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const ids = view.groups.map((g: J) => [g.id, g.providers.map((p: J) => p.id)]);
  assert.deepEqual(ids[0], ["labs", ["openai", "anthropic", "deepseek"]]);
  assert.deepEqual(ids[1], ["gateways", ["opencode-go"]]);
  assert.deepEqual(ids[2], ["hosted", ["groq"]]);
  assert.deepEqual(ids[3], ["local", ["custom", "env-claude", "env-codex"]]);
  assert.equal(view.step, "pick");
  s.set(overview, { ok: {} });
  const old = flows.value(topic);
  assert.deepEqual(old.groups.flatMap((g: J) => g.providers.map((p: J) => p.id)), ["openai", "anthropic", "opencode-go", "env-claude", "env-codex"]);
  const openai = old.groups[0].providers[0];
  assert.deepEqual([openai.hasKey, openai.hasPlan], [false, true]);
});

test("command_code_and_open_design_are_gateways_with_a_key_that_run_every_key_runtime", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "openrouter" }, { id: "command-code" }, { id: "open-design" }, { id: "cloudflare-ai-gateway" }], updates: [{ id: "station" }, { id: "dsh" }, { id: "pi", name: "Pi", installed: true }] } });
  const view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const gateways = view.groups.find((g: J) => g.id === "gateways").providers;
  assert.deepEqual(gateways.map((p: J) => p.id), ["openrouter", "opencode-go", "command-code", "open-design", "cloudflare-ai-gateway"]);
  for (const [id, name, key] of [["command-code", "Command Code", "cc-1"], ["open-design", "Open Design", "od-1"]]) {
    const tile = gateways.find((p: J) => p.id === id);
    assert.deepEqual([tile.name, tile.mark, tile.usesText], [name, id, "Claude Code · Codex · DeepSeek Harness · Pi · 自动决策"]);
    flows.change(topic, 1, "edit", { provider: id });
    let form = flows.value(topic);
    assert.deepEqual([form.step, form.title, form.usesLine, form.canSubmit], ["connect", `连接 ${name}`, "添加后可用于：Claude Code · Codex · DeepSeek Harness · Pi · 自动决策", false]);
    flows.change(topic, 1, "edit", { key: ` ${key} ` });
    form = flows.value(topic);
    assert.equal(form.canSubmit, true);
    assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", key, provider: id } });
    flows.finish(topic, 1, null);
  }
});

test("a_vendor_with_a_plan_and_a_key_asks_which_and_one_with_a_key_goes_straight_to_the_form", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "openai" }, { id: "deepseek" }, { id: "azure-openai" }, { id: "custom" }] } });
  flows.change(topic, 1, "edit", { provider: "anthropic" });
  let view = flows.value(topic);
  assert.deepEqual([view.step, view.title], ["method", "连接 Anthropic"]);
  assert.equal(view.choices[0].title, "订阅 · Claude");
  assert.equal(view.choices[0].hint, "Claude Pro / Max，用于运行 Claude Code。在浏览器中登录一次。");
  s.set(overview, { ok: { claudeTokenSignIn: true, apiProviders: [{ id: "openai" }, { id: "deepseek" }, { id: "azure-openai" }, { id: "custom" }] } });
  view = flows.value(topic);
  assert.equal(view.choices[0].hint, "Claude Pro / Max，用于运行 Claude Code。可在浏览器中登录，或粘贴 claude setup-token 令牌。");
  flows.change(topic, 1, "edit", { method: "key" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.usesLine], ["connect", "添加后可用于：Claude Code"]);
  flows.change(topic, 1, "edit", { back: true });
  assert.equal(flows.value(topic).step, "method");
  flows.change(topic, 1, "edit", { back: true });
  assert.equal(flows.value(topic).step, "pick");
  flows.change(topic, 1, "edit", { provider: "deepseek" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.usesLine, view.canSubmit], ["connect", "添加后可用于：自动决策", false]);
  flows.change(topic, 1, "edit", { key: " sk-1 " });
  assert.equal(flows.value(topic).canSubmit, true);
  assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", key: "sk-1", provider: "deepseek" } });
  assert.throws(() => flows.begin(topic, 1));
  flows.finish(topic, 1, CoreError.invalid("DeepSeek 拒绝了这个 key（401）"));
  assert.equal(flows.value(topic).error, "DeepSeek 拒绝了这个 key（401）");
  flows.change(topic, 1, "edit", { key: "sk-2" });
  assert.equal(flows.value(topic).error, null);
});

test("opencode_go_is_signed_in_to_with_an_opencode_account_where_the_station_can_and_given_a_key_elsewhere", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }], consoleSignIn: true } });
  flows.change(topic, 1, "edit", { provider: "opencode-go" });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.choices.map((c: J) => c.id), view.choices[0].title], ["method", ["plan", "key"], "订阅 · OpenCode Go"]);
  flows.change(topic, 1, "edit", { method: "plan" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.signIn, view.usesLine], ["connect", { runtime: "claude", access: "opencode-go", provider: "OpenCode", kind: "opencode" }, "添加后可用于：Claude Code · Codex"]);
  // A vendor's plan says whose sign-in it is too.
  flows.change(topic, 1, "edit", { provider: "openai" });
  flows.change(topic, 1, "edit", { method: "plan" });
  assert.deepEqual(flows.value(topic).signIn, { runtime: "codex", provider: "ChatGPT", kind: "chatgpt" });
  // A station from before it: a key, straight to the form.
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }] } });
  flows.change(topic, 1, "edit", { provider: "opencode-go" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.showKey, view.signIn], ["connect", true, null]);
});

test("kimi_is_one_tile_its_plan_kimi_code_signed_in_with_a_kimi_account_beside_the_open_platforms_key", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "moonshotai" }, { id: "kimi-code" }] } });
  // One tile, as OpenAI's is with ChatGPT's plan: Kimi Code has none of its own.
  const labs = flows.value(topic).groups.find((g: J) => g.id === "labs").providers;
  assert.deepEqual(labs.map((p: J) => p.id), ["openai", "anthropic", "moonshotai"]);
  assert.deepEqual([labs[2].hasKey, labs[2].hasPlan, labs[2].mark, labs[2].usesText], [true, true, "kimi", "Claude Code · Codex · 自动决策"]);
  flows.change(topic, 1, "edit", { provider: "moonshotai" });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.choices.map((c: J) => c.id), view.choices[0].title], ["method", ["plan", "key"], "订阅 · Kimi Code"]);
  // Signed in: Claude Code and Codex (both reload the rotating token from kimi-code.token).
  flows.change(topic, 1, "edit", { method: "plan" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.signIn, view.usesLine, view.regions], ["connect", { runtime: "claude", access: "kimi-code", provider: "Kimi", kind: "kimi" }, "添加后可用于：Claude Code · Codex", []]);
  // Station advertising both China and Global Kimi Code offers region choice (Global default, switchable to China).
  s.set(overview, { ok: { apiProviders: [{ id: "moonshotai" }, { id: "kimi-code" }, { id: "kimi-code-global" }] } });
  view = flows.value(topic);
  assert.deepEqual([view.region, view.signIn?.access, view.regions.map((r: J) => r.id)], ["kimi-code-global", "kimi-code-global", ["kimi-code-global", "kimi-code"]]);
  flows.change(topic, 1, "edit", { region: "kimi-code" });
  view = flows.value(topic);
  assert.deepEqual([view.region, view.signIn?.access], ["kimi-code", "kimi-code"]);
  s.set(overview, { ok: { apiProviders: [{ id: "moonshotai" }, { id: "kimi-code" }] } });
  // Its key: the open platform's, in the region chosen.
  flows.change(topic, 1, "edit", { back: true });
  flows.change(topic, 1, "edit", { method: "key", key: "sk-moon" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.usesLine, view.regions.length], ["connect", "添加后可用于：自动决策", 2]);
  assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", key: "sk-moon", provider: "moonshotai" } });
  // A station from before it: the open platform's key alone, straight to its form.
  s.set(overview, { ok: { apiProviders: [{ id: "moonshotai" }] } });
  flows.finish(topic, 1, CoreError.invalid("x"));
  flows.change(topic, 1, "edit", { provider: "moonshotai" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.showKey, view.signIn], ["connect", true, null]);
});

test("deepseek_harness_is_offered_where_the_station_runs_it_on_any_endpoint", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }], updates: [{ id: "station" }, { id: "dsh" }] } });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const tiles = view.groups.flatMap((g: J) => g.providers);
  assert.deepEqual(view.groups.find((g: J) => g.id === "local").providers.map((p: J) => p.id), ["env-claude", "env-codex", "env-dsh"]);
  assert.equal(tiles.find((p: J) => p.id === "anthropic").usesText, "Claude Code · DeepSeek Harness");
  assert.equal(tiles.find((p: J) => p.id === "opencode-go").usesText, "Claude Code · Codex · DeepSeek Harness · 自动决策");
  flows.change(topic, 1, "edit", { provider: "deepseek", key: "k" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：DeepSeek Harness · 自动决策");
  flows.change(topic, 1, "edit", { provider: "env-dsh" });
  view = flows.value(topic);
  assert.deepEqual([view.title, view.usesLine], ["连接 环境变量（DeepSeek Harness）", "添加后可用于：DeepSeek Harness"]);
  assert.deepEqual(flows.begin(topic, 1), { runtime: "dsh", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  // A station from before it: not offered, and a key is said to be for what that station runs.
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }], updates: [{ id: "station" }] } });
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "env-dsh" }));
  flows.change(topic, 1, "edit", { provider: "deepseek", key: "k" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：自动决策");
});

test("pi_runs_on_every_key_deepseek_harness_does_and_its_own_variables_where_the_station_runs_it", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }], consoleSignIn: true, updates: [{ id: "station" }, { id: "dsh" }, { id: "pi", name: "Pi", installed: true }] } });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const tiles = view.groups.flatMap((g: J) => g.providers);
  assert.deepEqual(view.groups.find((g: J) => g.id === "local").providers.map((p: J) => p.id), ["env-claude", "env-codex", "env-dsh", "env-pi"]);
  assert.equal(tiles.find((p: J) => p.id === "anthropic").usesText, "Claude Code · DeepSeek Harness · Pi");
  assert.equal(tiles.find((p: J) => p.id === "opencode-go").usesText, "Claude Code · Codex · DeepSeek Harness · Pi · 自动决策");
  // Pi takes no plan of its own: no tile of its own among the makers, nothing to sign in to.
  assert.ok(!tiles.some((p: J) => p.id === "pi" || (p.hasPlan === true && p.runtime === "pi")));
  flows.change(topic, 1, "edit", { provider: "deepseek", key: "k" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：DeepSeek Harness · Pi · 自动决策");
  flows.change(topic, 1, "edit", { provider: "opencode-go" });
  flows.change(topic, 1, "edit", { method: "plan" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：Claude Code · Codex · DeepSeek Harness · Pi");
  flows.change(topic, 1, "edit", { provider: "env-pi" });
  view = flows.value(topic);
  assert.deepEqual([view.title, view.usesLine], ["连接 环境变量（Pi）", "添加后可用于：Pi"]);
  assert.deepEqual(flows.begin(topic, 1), { runtime: "pi", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  // A station that lists Pi but not DeepSeek Harness: a key runs Pi alone of the two.
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }], updates: [{ id: "station" }, { id: "pi", name: "Pi", installed: true }] } });
  flows.change(topic, 1, "edit", { provider: "deepseek", key: "k" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：Pi · 自动决策");
  // A station from before it: not offered, and a key is said to be for what that station runs.
  s.set(overview, { ok: { apiProviders: [{ id: "deepseek" }], updates: [{ id: "station" }, { id: "dsh" }] } });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：DeepSeek Harness · 自动决策");
  assert.ok(!flows.value(topic).groups.flatMap((g: J) => g.providers).some((p: J) => p.id === "env-pi"));
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "env-pi" }));
});

test("supergrok_is_xais_plan_and_an_xai_key_runs_grok_build_where_the_station_runs_it", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "xai" }], updates: [{ id: "station" }, { id: "grok" }] } });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const tiles = view.groups.flatMap((g: J) => g.providers);
  const xai = tiles.find((p: J) => p.id === "xai");
  assert.deepEqual([xai.hasKey, xai.hasPlan, xai.runtime, xai.usesText], [true, true, "grok", "Codex · Grok Build"]);
  assert.equal(tiles.find((p: J) => p.id === "openai").usesText, "Codex");
  assert.deepEqual(view.groups.find((g: J) => g.id === "local").providers.map((p: J) => p.id), ["env-claude", "env-codex", "env-grok"]);
  // The plan or the key.
  flows.change(topic, 1, "edit", { provider: "xai" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.choices.map((c: J) => [c.id, c.title])], ["method", [["plan", "订阅 · SuperGrok"], ["key", "API key"]]]);
  assert.equal(view.choices[0].hint, "SuperGrok / X Premium+，用于运行 Grok Build。用设备码登录一次。");
  flows.change(topic, 1, "edit", { method: "plan" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  // Signed in with Grok Build's own command: a station without it installs it first (a manager can, here), then signs in.
  assert.deepEqual([view.step, view.signIn, view.install, view.usesLine], ["connect", null, { runtime: "grok", state: "missing", title: "此 station 尚未安装 Grok Build", note: "需由 workspace 的 owner 或管理员安装" }, "添加后可用于：Grok Build"]);
  s.set({ topic: "workspace", workspace: "ws" }, { ok: { role: "owner" } });
  const updates = (grok: J) => s.set(overview, { ok: { apiProviders: [{ id: "xai" }], updates: [{ id: "station" }, { id: "grok", name: "Grok Build", updatable: true, ...grok }] } });
  updates({});
  assert.deepEqual(flows.value(topic).install, { runtime: "grok", state: "missing", title: "此 station 尚未安装 Grok Build", action: "安装" });
  updates({ state: "updating", percent: 40 });
  assert.deepEqual(flows.value(topic).install, { runtime: "grok", state: "installing", title: "正在安装 Grok Build", percent: 40 });
  updates({ installed: true });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.signIn, view.install, view.usesLine], ["connect", { runtime: "grok", provider: "Grok", kind: "grok" }, undefined, "添加后可用于：Grok Build"]);
  flows.change(topic, 1, "edit", { method: "key" });
  flows.change(topic, 1, "edit", { key: "xai-1" });
  view = flows.value(topic);
  assert.deepEqual([view.showKey, view.usesLine], [true, "添加后可用于：Codex · Grok Build"]);
  assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", key: "xai-1", provider: "xai" } });
  flows.finish(topic, 1, null);
  flows.change(topic, 1, "edit", { provider: "env-grok" });
  assert.deepEqual(flows.value(topic).usesLine, "添加后可用于：Grok Build");
  assert.deepEqual(flows.begin(topic, 1), { runtime: "grok", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  // A station from before it: no plan, the key straight to its form, for what that station runs.
  s.set(overview, { ok: { apiProviders: [{ id: "xai" }], updates: [{ id: "station" }] } });
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "env-grok" }));
  flows.change(topic, 1, "edit", { provider: "xai" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.tile.hasPlan, view.tile.runtime, view.showKey, view.usesLine], ["connect", false, null, true, "添加后可用于：Codex"]);
});

test("a_google_account_is_googles_plan_running_the_antigravity_cli_beside_its_key_where_the_station_runs_it", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "station" }, { id: "dsh" }, { id: "agy", name: "Antigravity CLI", installed: true }] } });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const google = view.groups.flatMap((g: J) => g.providers).find((p: J) => p.id === "google");
  assert.deepEqual([google.hasKey, google.hasPlan, google.runtime], [true, true, "agy"]);
  // The plan (signed in with Google) or the key.
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  // A person's plan, a company's (Gemini Enterprise: signed in with a work Google account), or the key.
  assert.deepEqual([view.step, view.choices.map((c: J) => [c.id, c.title])], ["method", [["plan", "订阅 · Google AI"], ["enterprise", "企业版 · Gemini Enterprise"], ["key", "API key"]]]);
  assert.match(view.choices[0].hint, /^Google AI Pro \/ Ultra.*Antigravity CLI.*有封号风险）$/);
  assert.match(view.choices[1].hint, /^Google Workspace \/ Cloud 公司账号.*Antigravity CLI.*有封号风险）$/);
  flows.change(topic, 1, "edit", { method: "enterprise" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.signIn, view.usesLine], ["connect", { runtime: "agy", access: "agy-enterprise", provider: "Google", kind: "google" }, "添加后可用于：Antigravity CLI"]);
  // Back: to the ways again.
  flows.change(topic, 1, "edit", { back: true });
  assert.deepEqual([flows.value(topic).step, flows.value(topic).choices.length], ["method", 3]);
  flows.change(topic, 1, "edit", { method: "plan" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.signIn, view.usesLine], ["connect", { runtime: "agy", provider: "Google", kind: "google" }, "添加后可用于：Antigravity CLI"]);
  flows.change(topic, 1, "edit", { method: "key" });
  flows.change(topic, 1, "edit", { key: "AIza-1" });
  assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", key: "AIza-1", provider: "google" } });
  flows.finish(topic, 1, null);
  // A station that runs it but takes no Google key: the two plans, no key; a company's not installed yet is installed first.
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "station" }, { id: "dsh" }, { id: "agy", name: "Antigravity CLI", installed: true }] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.choices.map((c: J) => c.id)], ["method", ["plan", "enterprise"]]);
  flows.change(topic, 1, "edit", { provider: "" });
  // A station that does not run it: no plan, the key straight to its form.
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "station" }, { id: "dsh" }] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.tile.hasPlan, view.tile.runtime, view.showKey], ["connect", false, null, true]);
});

test("cursor_is_a_plan_alone_last_of_the_makers_and_runs_on_variables_by_hand_where_the_station_runs_it", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "openai" }], updates: [{ id: "station" }, { id: "cursor", name: "Cursor", installed: true }] } });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const labs = view.groups.find((g: J) => g.id === "labs").providers;
  assert.deepEqual(labs.map((p: J) => p.id), ["openai", "anthropic", "cursor"]);
  const cursor = labs.at(-1);
  // Its account is its plan: no key to add (Cursor takes no provider's).
  assert.deepEqual([cursor.name, cursor.mark, cursor.hasKey, cursor.hasPlan, cursor.runtime, cursor.usesText], ["Cursor", "cursor", false, true, "cursor", "Cursor"]);
  assert.deepEqual(view.groups.find((g: J) => g.id === "local").providers.map((p: J) => p.id), ["env-claude", "env-codex", "env-cursor"]);
  // Straight to signing in, with no choice of plan or key.
  flows.change(topic, 1, "edit", { provider: "cursor" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.method, view.choices, view.showKey, view.signIn, view.install, view.usesLine], ["connect", "plan", [], false, { runtime: "cursor", provider: "Cursor", kind: "cursor" }, undefined, "添加后可用于：Cursor"]);
  assert.throws(() => flows.begin(topic, 1));
  // Back from it is back to the picker.
  flows.change(topic, 1, "edit", { back: true });
  assert.equal(flows.value(topic).step, "pick");
  // A station without it installs it first.
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "station" }, { id: "cursor", name: "Cursor" }] } });
  flows.change(topic, 1, "edit", { provider: "cursor" });
  view = flows.value(topic);
  assert.deepEqual([view.signIn, view.install?.state, view.install?.title], [null, "missing", "此 station 尚未安装 Cursor"]);
  flows.change(topic, 1, "edit", { provider: "env-cursor" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：Cursor");
  assert.deepEqual(flows.begin(topic, 1), { runtime: "cursor", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  // A station from before it: neither.
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "station" }] } });
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "cursor" }));
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "env-cursor" }));
  assert.ok(!flows.value(topic).groups.flatMap((g: J) => g.providers).some((p: J) => p.runtime === "cursor"));
});

test("every_sign_in_names_whom_it_goes_to_and_its_steps_words_alike_on_the_add_profile_pages_and_a_profiles_page", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  // (every runtime installed, and every plan offered: OpenCode Go's console, Kimi Code, Colab, Google AI Ultra)
  const updates = [{ id: "station" }, ...format.RUNTIMES.map((id) => ({ id, name: id, installed: true }))];
  s.set(overview, { ok: { apiProviders: [{ id: "moonshotai" }, { id: "kimi-code" }], consoleSignIn: true, profileServices: ["colab"], ultraRuntimes: ["pi", "fx"], updates } });
  const tiles: J[] = flows.value(topic).groups.flatMap((g: J) => g.providers);
  const signIns: J[] = [];
  for (const tile of tiles) {
    flows.change(topic, 1, "edit", { provider: tile.id });
    const view = flows.value(topic);
    // (the ways, and beneath Google's the tools of its Google AI Ultra)
    const methods: string[] = view.step === "method" ? [...view.choices.map((c: J) => c.id), ...(view.ultra?.providers ?? []).map((p: J) => p.id)] : [view.method ?? ""];
    for (const method of methods) {
      flows.change(topic, 1, "edit", { provider: tile.id });
      if (method !== "") flows.change(topic, 1, "edit", { method });
      const signIn = flows.value(topic).signIn;
      if (signIn) signIns.push(signIn);
    }
  }
  // Every runtime with a subscription is signed in to on the add-profile pages, and only those.
  const planned = new Set(signIns.flatMap((x) => (x.runtime !== undefined ? [x.runtime] : [])));
  assert.deepEqual(format.RUNTIMES.filter((r) => signInOf(r).provider !== ""), format.RUNTIMES.filter((r) => planned.has(r)));
  assert.deepEqual(
    [...new Set(signIns.map((x) => x.kind))].sort(),
    ["chatgpt", "claude", "colab", "copilot", "cursor", "devin", "google", "google-ultra", "grok", "kimi", "kiro", "opencode"],
  );
  assert.deepEqual(signIns.find((x) => x.runtime === "copilot"), { runtime: "copilot", provider: "GitHub", kind: "copilot" });
  // A runtime or access named as an object's own (a profile written by hand) is no sign-in, nor breaks the list.
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.deepEqual(signInOf(name), { provider: "", kind: "" }, name);
    assert.deepEqual(signInOf("kiro", name), { provider: "Kiro", kind: "kiro" }, name);
  }
  for (const x of signIns) {
    assert.ok(x.provider !== "" && x.kind !== "", JSON.stringify(x));
    // The profile it makes, as the station sends it (station/src/accounts/index.ts: OpenCode Go's and Kimi Code's have no
    // runtime of their own, Kimi Code's a provider's key said `env` for an older core), says the same on its own page (a
    // Kiro one names Kiro there, not whom it is signed in with).
    const [runtime, access] = x.service !== undefined
      ? [null, { kind: "service", key: "", service: x.service }]
      : x.access === "opencode-go" ? [null, { kind: "opencode-go", key: "", login: true }]
      : x.access === "kimi-code" ? [null, { kind: "env", key: "", provider: "kimi-code", login: true }]
      : [x.runtime, { kind: "subscription", key: "" }];
    const made = shownProfile({ id: "p", name: "p", runtime, service: x.service ?? null, runtimes: runtime !== null ? [runtime] : [], access, models: [], env: [] });
    assert.deepEqual([made.signInProvider, made.signInKind], [x.runtime === "kiro" ? "Kiro" : x.provider, x.kind], JSON.stringify(x));
  }
});

test("kiro_asks_which_way_its_account_is_signed_in_to_and_signs_in_that_way", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "openai" }], updates: [{ id: "station" }, { id: "kiro", name: "Kiro", installed: true }] } });
  flows.change(topic, 1, "edit", { provider: "kiro" });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  // Its account is its plan, signed in to one of three ways: the same email another way is another account, so it asks.
  assert.deepEqual([view.step, view.method, view.signIn, view.title], ["method", null, null, "连接 Kiro"]);
  assert.deepEqual(view.choices, [
    { id: "kiro-google", title: "Google 账号", hint: "用 Google 账号登录的 Kiro 账号" },
    { id: "kiro-github", title: "GitHub 账号", hint: "用 GitHub 账号登录的 Kiro 账号" },
    { id: "kiro-builder-id", title: "AWS Builder ID", hint: "用 AWS Builder ID 登录的 Kiro 账号。和同邮箱的 Google 登录不是同一个账号" },
  ]);
  for (const [method, provider] of [["kiro-google", "Google"], ["kiro-github", "GitHub"], ["kiro-builder-id", "AWS Builder ID"]]) {
    flows.change(topic, 1, "edit", { method });
    view = flows.value(topic);
    assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
    assert.deepEqual([view.step, view.method, view.title, view.signIn, view.install, view.usesLine], ["connect", method, "连接 Kiro", { runtime: "kiro", access: method, provider, kind: "kiro" }, undefined, "添加后可用于：Kiro"]);
    assert.throws(() => flows.begin(topic, 1));
    // Back from it is back to its ways, then to the picker.
    flows.change(topic, 1, "edit", { back: true });
    assert.equal(flows.value(topic).step, "method");
  }
  // The plan alone names no way: asked still, never signed in to whichever its command would choose.
  flows.change(topic, 1, "edit", { method: "plan" });
  assert.deepEqual([flows.value(topic).step, flows.value(topic).signIn], ["method", null]);
  flows.change(topic, 1, "edit", { back: true });
  assert.equal(flows.value(topic).step, "pick");
  // A station without it installs it first, whichever the way.
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "station" }, { id: "kiro", name: "Kiro" }] } });
  flows.change(topic, 1, "edit", { provider: "kiro" });
  flows.change(topic, 1, "edit", { method: "kiro-google" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.signIn, view.install?.state], ["connect", null, "missing"]);
  // Its variables by hand, as before.
  flows.change(topic, 1, "edit", { provider: "env-kiro" });
  assert.deepEqual(flows.begin(topic, 1), { runtime: "kiro", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  // Another tile takes none of its ways.
  s.set(overview, { ok: { apiProviders: [{ id: "openai" }], updates: [{ id: "station" }] } });
  flows.change(topic, 1, "edit", { provider: "openai" });
  flows.change(topic, 1, "edit", { method: "kiro-google" });
  assert.equal(flows.value(topic).signIn, null);
});

test("devin_is_a_plan_alone_after_cursor_signed_in_with_a_code_and_runs_on_variables_by_hand_where_the_station_runs_it", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "openai" }], updates: [{ id: "station" }, { id: "cursor", name: "Cursor", installed: true }, { id: "devin", name: "Devin", installed: true }] } });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const labs = view.groups.find((g: J) => g.id === "labs").providers;
  assert.deepEqual(labs.map((p: J) => p.id), ["openai", "anthropic", "cursor", "devin"]);
  const devin = labs.at(-1);
  // Its account is its plan: no key to add (Devin takes no provider's).
  assert.deepEqual([devin.name, devin.mark, devin.hasKey, devin.hasPlan, devin.runtime, devin.usesText], ["Devin", "devin", false, true, "devin", "Devin"]);
  assert.deepEqual(view.groups.find((g: J) => g.id === "local").providers.map((p: J) => p.id), ["env-claude", "env-codex", "env-cursor", "env-devin"]);
  // Straight to signing in, with no choice of plan or key.
  flows.change(topic, 1, "edit", { provider: "devin" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.method, view.choices, view.showKey, view.signIn, view.install, view.usesLine], ["connect", "plan", [], false, { runtime: "devin", provider: "Devin", kind: "devin" }, undefined, "添加后可用于：Devin"]);
  assert.throws(() => flows.begin(topic, 1));
  flows.change(topic, 1, "edit", { back: true });
  assert.equal(flows.value(topic).step, "pick");
  // A station without it installs it first.
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "station" }, { id: "devin", name: "Devin" }] } });
  flows.change(topic, 1, "edit", { provider: "devin" });
  view = flows.value(topic);
  assert.deepEqual([view.signIn, view.install?.state, view.install?.title], [null, "missing", "此 station 尚未安装 Devin"]);
  flows.change(topic, 1, "edit", { provider: "env-devin" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：Devin");
  assert.deepEqual(flows.begin(topic, 1), { runtime: "devin", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  // A station from before it: neither.
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "station" }, { id: "cursor", name: "Cursor", installed: true }] } });
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "devin" }));
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "env-devin" }));
  assert.ok(!flows.value(topic).groups.flatMap((g: J) => g.providers).some((p: J) => p.runtime === "devin"));
});

test("jev_is_added_for_the_decisions_alone_and_its_key_is_not_tried_on_adding", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "jev" }, { id: "deepseek" }] } });
  flows.change(topic, 1, "edit", { provider: "jev", key: "k" });
  const view = flows.value(topic);
  assert.deepEqual([view.usesLine, view.submitLabel, view.canSubmit], ["添加后可用于：自动决策", "添加", true]);
  flows.change(topic, 1, "edit", { provider: "deepseek", key: "k" });
  assert.equal(flows.value(topic).submitLabel, "验证并添加");
});

test("a_provider_in_two_regions_is_one_tile_and_the_region_is_asked_on_its_page", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "qwen" }, { id: "qwen-cn" }, { id: "moonshotai" }, { id: "moonshotai-cn" }, { id: "deepseek" }] } });
  let view = flows.value(topic);
  assert.deepEqual(view.groups.find((g: J) => g.id === "labs").providers.map((p: J) => p.id), ["openai", "anthropic", "deepseek", "qwen", "moonshotai"]);
  flows.change(topic, 1, "edit", { provider: "qwen" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view));
  assert.deepEqual([view.regions[0].id, view.regions[1].id, view.region], ["qwen", "qwen-cn", "qwen"]);
  flows.change(topic, 1, "edit", { region: "qwen-cn", key: "k" });
  assert.equal(flows.value(topic).region, "qwen-cn");
  assert.equal(flows.begin(topic, 1).access.provider, "qwen-cn");
  flows.finish(topic, 1, null);
  flows.change(topic, 1, "edit", { provider: "deepseek" });
  assert.deepEqual(flows.value(topic).regions, []);
});

test("an_address_of_the_readers_own_and_its_protocol_are_asked_and_decide_what_it_can_do", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "azure-openai" }, { id: "custom" }, { id: "ollama" }] } });
  flows.change(topic, 1, "edit", { provider: "azure-openai", key: "k" });
  let view = flows.value(topic);
  assert.deepEqual([view.showEndpoint, view.protocols.length, view.canSubmit], [true, 0, false]);
  flows.change(topic, 1, "edit", { endpoint: "https://r.openai.azure.com/openai/v1" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：Codex");
  flows.change(topic, 1, "edit", { provider: "custom", endpoint: "http://127.0.0.1:4000/v1" });
  view = flows.value(topic);
  assert.deepEqual([view.protocols.length, view.protocol, view.canSubmit, view.keyLabel], [3, "chat_completions", true, "API key（可选）"]);
  assert.equal(view.endpointExample, "https://api.example.com/v1");
  flows.change(topic, 1, "edit", { protocol: "anthropic" });
  view = flows.value(topic);
  assert.equal(view.usesLine, "添加后可用于：Claude Code");
  // Anthropic's protocol is spoken at the root: the example has no /v1.
  assert.deepEqual([view.endpointExample, view.endpointHint], ["https://api.example.com", "填写自己的地址，例如 https://api.example.com"]);
  assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", provider: "custom", endpoint: "http://127.0.0.1:4000/v1", protocol: "anthropic" } });
  flows.finish(topic, 1, null);
  flows.change(topic, 1, "edit", { provider: "ollama" });
  assert.equal(flows.value(topic).protocols.length, 0);
  flows.change(topic, 1, "edit", { provider: "env-codex" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.canSubmit, view.showKey], ["connect", true, false]);
  assert.deepEqual(flows.begin(topic, 1), { runtime: "codex", access: { kind: "env" } });
  assert.throws(() => flows.change(topic, 2, "edit", {}));
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "nope" }));
});

test("weixin_rebind_does_not_report_done_until_connectId_is_saved", () => {
  const s = store();
  const flows = new ConnectFlows(s, () => undefined, () => {});
  const topic: Topic = { topic: "connectFlow", station: "ws/st", form: "wx-rebind" };
  const setOv = (regs: J[]) =>
    s.set(overview, {
      ok: {
        weixin: true,
        weixinRegistrations: regs,
        connects: [{ id: "wc1", kind: "weixin", weixin: { botId: "wx_bot_1", hasToken: true } }],
        profiles: [{ id: "p1", name: "Work", runtimes: ["claude"], models: ["claude-opus-5-5"], access: { kind: "subscription" }, check: { state: "ok" } }],
      },
    });
  setOv([]);
  flows.open(topic, 1, { rebindWeixin: "wc1" });
  const [gen, name, params] = flows.begin(topic, 1, "register", {}, false);
  assert.equal(name, "weixin.register");
  assert.equal(params.rebindConnectId, "wc1");
  flows.finish(topic, gen, "register", { ok: { id: "wr-rebind", url: "https://ilinkai.weixin.qq.com/qr", expiresAt: 9 } });

  // Station reports state: "done" with connectId: null and an autoSave error -> MUST NOT close as done;
  // instead ready() asks caller to try fallback createConnect once, keeping step on weixinScan.
  setOv([{ id: "wr-rebind", url: "", expiresAt: 9, state: "done", botId: "wx_bot_1", connectId: null, rebindConnectId: "wc1", error: "save failed" }]);
  assert.equal(flows.ready(topic), true);
  let v = flows.value(topic);
  assert.equal(v.step, "weixinScan");
  assert.equal(v.weixin.connect, null);
  assert.equal(v.weixin.error, "save failed");

  // Once station persists and returns connectId -> transitions to done and needs no fallback create.
  setOv([{ id: "wr-rebind", url: "", expiresAt: 9, state: "done", botId: "wx_bot_1", connectId: "wc1", rebindConnectId: "wc1", error: null }]);
  assert.equal(flows.ready(topic), false);
  v = flows.value(topic);
  assert.equal(v.step, "done");
  assert.equal(v.weixin.connect, "wc1");
});

test("telegram_is_offered_only_where_its_station_says_so_and_its_ops_name_the_stations_routes", () => {
  const s = store();
  const flows = new ConnectFlows(s, () => undefined, () => {});
  const topic: Topic = { topic: "connectFlow", station: "ws/st", form: "tg" };
  const setOv = (extra: J) => s.set(overview, { ok: { profiles: [{ id: "p1", name: "Work", runtimes: ["claude"], models: ["claude-opus-5-5"], access: { kind: "subscription" }, check: { state: "ok" } }], ...extra } });
  // A station from before the Telegram connect says no `telegram`: Slack's steps, and no way into Telegram's.
  setOv({});
  flows.open(topic, 1, {});
  let v = flows.value(topic);
  assert.deepEqual([v.step, v.platforms], ["team", ["slack"]]);
  assert.throws(() => flows.go(topic, 1, "telegramBind"));
  // `telegram: true` (even with the switch off: the app's to judge) offers it as a platform, after WeChat.
  setOv({ telegram: true, weixin: true });
  v = flows.value(topic);
  assert.deepEqual([v.step, v.platforms], ["platform", ["slack", "weixin", "telegram"]]);
  assert.throws(() => flows.edit(topic, 1, { platform: "nope" }));
  flows.go(topic, 1, "telegramBind");
  v = flows.value(topic);
  assert.deepEqual([v.step, v.platform, v.back, v.number, v.total], ["telegramBind", "telegram", "platform", 2, 4]);
  // (its model is not picked yet: the token step is not reached)
  assert.throws(() => flows.go(topic, 1, "telegramToken"));
  // A token that is not a bot's is said so, and is not sent to Telegram.
  flows.edit(topic, 1, { telegram: { token: "not a token" } });
  v = flows.value(topic);
  assert.deepEqual([v.telegram.canVerify, typeof v.telegram.tokenError], [false, "string"]);
  assert.throws(() => flows.edit(topic, 1, { telegram: { token: 5 } }));
  assert.throws(() => flows.edit(topic, 1, { telegram: { takeOver: "yes" } }));
  const token = "123456789:xAH_0123456789abcdefghijklmnopqrstuv";
  flows.edit(topic, 1, { telegram: { token: ` ${token} ` } });
  v = flows.value(topic);
  assert.deepEqual([v.telegram.canVerify, v.telegram.tokenError, v.telegram.verified], [true, null, false]);
  // The six ops: method, path and body.
  const at = (name: string, p: J) => opRequest(name, { station: "ws/st", ...p });
  assert.deepEqual([at("telegram.verify", { botToken: token })?.method, at("telegram.verify", { botToken: token })?.path, at("telegram.verify", { botToken: token })?.body], ["POST", "/telegram/verify", { botToken: token }]);
  const created = at("telegram.createConnect", { telegram: { botToken: token, takeOverWebhook: false }, bind: { runtime: "claude" }, mode: "multi-session", requireMention: true });
  assert.deepEqual([created?.method, created?.path, created?.effect], ["POST", "/telegram/connects", { kind: "connect", id: null }]);
  assert.deepEqual(created?.body, { telegram: { botToken: token, takeOverWebhook: false }, bind: { runtime: "claude" }, mode: "multi-session", requireMention: true });
  assert.deepEqual([at("telegram.pair", { id: "mybot" })?.method, at("telegram.pair", { id: "mybot" })?.path, at("telegram.pair", { id: "mybot" })?.body], ["POST", "/telegram/connects/mybot/pairings", null]);
  assert.deepEqual([at("telegram.cancelPairing", { id: "mybot" })?.method, at("telegram.cancelPairing", { id: "mybot" })?.path], ["DELETE", "/telegram/connects/mybot/pairings"]);
  assert.deepEqual([at("telegram.unbind", { id: "mybot", user: "987" })?.method, at("telegram.unbind", { id: "mybot", user: "987" })?.path], ["DELETE", "/telegram/connects/mybot/users/987"]);
  assert.deepEqual([at("telegram.setToken", { id: "mybot", botToken: token })?.method, at("telegram.setToken", { id: "mybot", botToken: token })?.path, at("telegram.setToken", { id: "mybot", botToken: token })?.body], ["PUT", "/telegram/connects/mybot/token", { botToken: token }]);
});

test("an_overview_that_names_the_new_code_before_its_call_answers_then_drops_it_does_not_bring_the_code_back", () => {
  const s = store();
  const picked = { value: { runtime: "claude", model: "m", effort: "" }, valueOption: { id: "m" } };
  const flows = new ConnectFlows(s, () => ({ ok: picked }), () => {});
  const topic: Topic = { topic: "connectFlow", station: "ws/st", form: "tg-late" };
  const pairing = (code: string) => ({ connect: "mybot", code, link: `https://t.me/my_bot?start=${code}`, expiresAt: 1_790_000_600_000 });
  const setOv = (pairings: J[]) => s.set(overview, { ok: { telegram: true, telegramPairings: pairings, profiles: [{ id: "p1", name: "Work", runtimes: ["claude"], models: ["claude-opus-5-5"], access: { kind: "subscription" }, check: { state: "ok" } }] } });
  setOv([]);
  flows.open(topic, 1, {});
  flows.go(topic, 1, "telegramBind");
  flows.go(topic, 1, "telegramToken");
  const token = "123456789:xAH_0123456789abcdefghijklmnopqrstuv";
  flows.edit(topic, 1, { telegram: { token } });
  const [verify] = flows.begin(topic, 1, "verify", {}, false);
  flows.finish(topic, verify, "verify", { ok: { identity: { botId: "123456789", username: "my_bot" }, errors: [] } });
  const [create] = flows.begin(topic, 1, "create", {}, false);
  // (the station's overview has the code it gave while the call was out: the flow, busy, heard of none)
  setOv([pairing("FIRST111")]);
  assert.equal(flows.ready(topic), false);
  flows.finish(topic, create, "create", { ok: { id: "mybot", pairing: pairing("FIRST111") } });
  // the code is used, or let go, before the flow heard of another overview
  setOv([]);
  assert.equal(flows.value(topic).telegram.pairing, undefined, "a code the station had and let go is not shown again: create");
  // the same for a code asked for again
  const [pair] = flows.begin(topic, 1, "pair", {}, false);
  setOv([pairing("SECOND22")]);
  flows.finish(topic, pair, "pair", { ok: pairing("SECOND22") });
  setOv([]);
  assert.equal(flows.value(topic).telegram.pairing, undefined, "a code the station had and let go is not shown again: pair");
  // a code no overview has (an older station's answer) is shown till one has it, as it was
  const [again] = flows.begin(topic, 1, "pair", {}, false);
  flows.finish(topic, again, "pair", { ok: pairing("THIRD333") });
  assert.equal(flows.value(topic).telegram.pairing.code, "THIRD333");
  // (an overview with another code does not make it seen: that code is shown, and this one is let go with it)
  setOv([pairing("OTHER444")]);
  assert.equal(flows.value(topic).telegram.pairing.code, "OTHER444");
});

test("a_telegram_pairing_code_has_a_qr_code_of_its_link_only_while_it_has_a_link", () => {
  const link = "https://t.me/my_bot?start=K7Q2M9XA";
  assert.deepEqual(telegramPairingQr({ connect: "mybot", code: "K7Q2M9XA", link }), qr(link));
  assert.equal(telegramPairingQr({ connect: "mybot", code: "K7Q2M9XA", link: "" }), null);
  assert.equal(telegramPairingQr({ connect: "mybot", code: "K7Q2M9XA" }), null);
  assert.equal(telegramPairingQr(null), null);
});

test("LM Studio, llama.cpp and this machine's Ollama are offered where the station lists them, each with nothing to fill in", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "ollama" }, { id: "ollama-local" }, { id: "llama-cpp" }, { id: "lmstudio" }] } });
  const tiles = flows.value(topic).groups.find((g: J) => g.id === "local").providers;
  const marks = Object.fromEntries(tiles.map((p: J) => [p.id, p.mark]));
  assert.deepEqual([marks["ollama-local"], marks["lmstudio"], marks["llama-cpp"]], ["ollama", "lmstudio", "llamacpp"]);
  for (const id of ["ollama-local", "llama-cpp", "lmstudio"]) {
    flows.change(topic, 1, "edit", { provider: id });
    const view = flows.value(topic);
    assert.deepEqual([view.canSubmit, view.showKey, view.showEndpoint], [true, false, false], id);
    assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", provider: id } });
    flows.finish(topic, 1, null);
  }
  // The Ollama of an address typed in is as it was: its address asked.
  flows.change(topic, 1, "edit", { provider: "ollama" });
  assert.equal(flows.value(topic).showEndpoint, true);
});

test("a check a person asks for says so; the station starts a model server of its own only for those", () => {
  // (the core's own check of an account never seen checked takes this off again, choose-calls.ts: nothing started)
  assert.deepEqual(opRequest("profile.check", { station: "ws/st", id: "portato" })?.body, { byPerson: true });
});

test("Portato is offered only by a station that can run it, and asks for no address or key", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  // A station that does not list it (no Portato on that machine, or a station from before): no tile.
  s.set(overview, { ok: { apiProviders: [{ id: "custom" }, { id: "ollama" }] } });
  const tiles = () => flows.value(topic).groups.find((g: J) => g.id === "local").providers.map((p: J) => p.id);
  assert.ok(!tiles().includes("portato"));
  assert.throws(() => flows.change(topic, 1, "edit", { provider: "portato" }));
  s.set(overview, { ok: { apiProviders: [{ id: "custom" }, { id: "ollama" }, { id: "portato" }] } });
  assert.ok(tiles().includes("portato"));
  flows.change(topic, 1, "edit", { provider: "portato" });
  const view = flows.value(topic);
  assert.deepEqual([view.step, view.canSubmit, view.showKey, view.showEndpoint], ["connect", true, false, false]);
  assert.equal(view.usesLine, "添加后可用于：Claude Code。station 在用到时自动启动它，闲置后自动关闭。");
  // Nothing but which provider is sent: where it listens is the station's.
  assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", provider: "portato" } });
});

test("Splash is offered where the station lists it, needs no address or key, and runs all four API runtimes", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "custom" }, { id: "splash" }], updates: [{ id: "station" }, { id: "dsh" }, { id: "pi", name: "Pi", installed: true }] } });
  const tiles = () => flows.value(topic).groups.find((g: J) => g.id === "local").providers.map((p: J) => p.id);
  assert.ok(tiles().includes("splash"));
  flows.change(topic, 1, "edit", { provider: "splash" });
  const splashView = flows.value(topic);
  assert.deepEqual([splashView.step, splashView.canSubmit, splashView.showKey, splashView.showEndpoint], ["connect", true, false, false]);
  assert.equal(splashView.usesLine, "添加后可用于：Claude Code · Codex · DeepSeek Harness · Pi。station 在用到时自动启动它，闲置后自动关闭。");
  assert.deepEqual(flows.begin(topic, 1), { access: { kind: "api-provider", provider: "splash" } });
});

test("Hermes variables are offered only on stations that support Hermes", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "hermes", name: "Hermes Agent", installed: true }] } });
  const local = flows.value(topic).groups.find((g: J) => g.id === "local").providers;
  assert.ok(local.some((p: J) => p.id === "env-hermes"));
  flows.change(topic, 1, "edit", { provider: "env-hermes" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：Hermes Agent");
  assert.deepEqual(flows.begin(topic, 1), { runtime: "hermes", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  s.set(overview, { ok: { apiProviders: [], updates: [] } });
  flows.change(topic, 1, "edit", { back: true });
  assert.ok(!flows.value(topic).groups.find((g: J) => g.id === "local").providers.some((p: J) => p.id === "env-hermes"));
});

test("CodeBuddy variables are offered only on stations that support CodeBuddy", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [], updates: [{ id: "codebuddy", name: "CodeBuddy Code", installed: true }] } });
  const local = flows.value(topic).groups.find((g: J) => g.id === "local").providers;
  assert.ok(local.some((p: J) => p.id === "env-codebuddy"));
  flows.change(topic, 1, "edit", { provider: "env-codebuddy" });
  assert.equal(flows.value(topic).usesLine, "添加后可用于：CodeBuddy Code");
  assert.match(flows.value(topic).hint, /\bHOME\b/);
  assert.match(flows.value(topic).hint, /CODEBUDDY_CONFIG_DIR/);
  assert.deepEqual(flows.begin(topic, 1), { runtime: "codebuddy", access: { kind: "env" } });
  flows.finish(topic, 1, null);
  s.set(overview, { ok: { apiProviders: [], updates: [] } });
  flows.change(topic, 1, "edit", { back: true });
  assert.ok(!flows.value(topic).groups.find((g: J) => g.id === "local").providers.some((p: J) => p.id === "env-codebuddy"));
});

test("Google Colab is aggregated under Google tile across all runtime/key/service combinations", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});

  // 1. agy + key + colab -> 4 choices under Google tile (no separate services group)
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "agy", name: "Antigravity CLI", installed: true }], profileServices: ["colab"] } });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.equal(view.groups.find((g: J) => g.id === "services"), undefined);
  const googleTile = view.groups.find((g: J) => g.id === "labs").providers.find((p: J) => p.id === "google");
  assert.ok(googleTile);
  assert.equal(googleTile.name, "Google");
  assert.equal(googleTile.service, "colab");
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.equal(view.step, "method");
  assert.deepEqual(view.choices.map((c: J) => c.id), ["plan", "enterprise", "colab", "key"]);
  flows.change(topic, 1, "edit", { method: "colab" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.equal(view.step, "connect");
  assert.equal(view.title, "连接 Google Colab");
  assert.deepEqual(view.signIn, { service: "colab", provider: "Google Colab", kind: "colab" });
  assert.equal(view.usesLine, "添加后可用于 Google Colab GPU 算力任务");

  // 2. key + colab (no agy) -> 2 choices (colab + key, NO plan)
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [], profileServices: ["colab"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.equal(view.step, "method");
  assert.deepEqual(view.choices.map((c: J) => c.id), ["colab", "key"]);

  // 3. colab only (no agy, no key) -> skips method step straight to Google Colab connect step
  s.set(overview, { ok: { apiProviders: [], updates: [], profileServices: ["colab"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.equal(view.step, "connect");
  assert.equal(view.title, "连接 Google Colab");
  assert.deepEqual(view.signIn, { service: "colab", provider: "Google Colab", kind: "colab" });

  // 4. agy + key without profileServices -> original 3 choices (no colab)
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "agy", name: "Antigravity CLI", installed: true }] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.equal(view.step, "method");
  assert.deepEqual(view.choices.map((c: J) => c.id), ["plan", "enterprise", "key"]);
});

test("Google Vertex AI is offered as a way under the Google tile when google-vertex is listed and agy is available", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});

  // 1. google + google-vertex + agy + colab -> 5 choices under Google, vertex after enterprise and before colab/key; no separate google-vertex tile.
  s.set(overview, {
    ok: {
      apiProviders: [{ id: "google" }, { id: "google-vertex" }],
      updates: [{ id: "agy", name: "Antigravity CLI", installed: true }],
      profileServices: ["colab"],
    },
  });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  const labs = view.groups.find((g: J) => g.id === "labs").providers;
  assert.equal(labs.find((p: J) => p.id === "google-vertex"), undefined);
  const googleTile = labs.find((p: J) => p.id === "google");
  assert.ok(googleTile);
  assert.equal(googleTile.hasVertex, true);

  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.equal(view.step, "method");
  assert.deepEqual(view.choices.map((c: J) => c.id), ["plan", "enterprise", "vertex", "colab", "key"]);
  assert.deepEqual(view.choices[2], {
    id: "vertex",
    title: "Vertex AI",
    hint: "Google Cloud 项目的服务账号密钥，运行 Antigravity CLI，按量计费",
  });

  // Connect step for vertex: empty key cannot submit, non-empty key can submit, begin() produces google-vertex api-provider input.
  flows.change(topic, 1, "edit", { method: "vertex" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual(
    [view.step, view.method, view.showKey, view.showEndpoint, view.keyLabel, view.keyHint, view.usesLine, view.submitLabel, view.canSubmit],
    ["connect", "vertex", true, false, "服务账号密钥（JSON）", "粘贴服务账号 JSON 密钥的全部内容，仅保存在此 station 上", "添加后可用于：Antigravity CLI", "添加", false],
  );
  const saJson = '{\n  "type": "service_account",\n  "project_id": "proj-1",\n  "client_email": "a@proj-1.iam.gserviceaccount.com",\n  "private_key": "-----BEGIN PRIVATE KEY-----\\nkey\\n-----END PRIVATE KEY-----\\n"\n}';
  flows.change(topic, 1, "edit", { key: `  ${saJson}  ` });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.equal(view.canSubmit, true);
  assert.deepEqual(flows.begin(topic, 1), {
    access: { kind: "api-provider", provider: "google-vertex", key: saJson },
  });
  assert.equal(flows.value(topic).canSubmit, false, "cannot submit while pending");
  flows.finish(topic, 1, null);

  // 2. Without google-vertex listed: no vertex choice.
  s.set(overview, {
    ok: {
      apiProviders: [{ id: "google" }],
      updates: [{ id: "agy", name: "Antigravity CLI", installed: true }],
    },
  });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.equal(view.tile.hasVertex, false);
  assert.deepEqual(view.choices.map((c: J) => c.id), ["plan", "enterprise", "key"]);

  // 3. With google-vertex listed but no agy runtime: vertex is not offered.
  s.set(overview, {
    ok: {
      apiProviders: [{ id: "google" }, { id: "google-vertex" }],
      updates: [{ id: "station" }],
    },
  });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.equal(view.step, "connect");
  assert.equal(view.method, "key");
  assert.equal(view.tile.hasVertex, false);

  // 4. With only google-vertex + agy (no google key, no colab): Google tile exists with plan, enterprise, vertex.
  s.set(overview, {
    ok: {
      apiProviders: [{ id: "google-vertex" }],
      updates: [{ id: "agy", name: "Antigravity CLI", installed: true }],
    },
  });
  flows.change(topic, 1, "edit", { provider: "google" });
  view = flows.value(topic);
  assert.equal(view.step, "method");
  assert.deepEqual(view.choices.map((c: J) => c.id), ["plan", "enterprise", "vertex"]);
});

test("google_ai_ultra_in_pi_is_a_section_of_its_own_beneath_the_google_tiles_ways_where_the_station_runs_pi_and_signs_in_pi", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  // A station that advertises and runs Pi (and the Antigravity CLI): the ways as they were, the tools of Ultra in a section beneath.
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "agy", name: "Antigravity CLI", installed: true }, { id: "pi", name: "Pi", installed: true }], ultraRuntimes: ["pi"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.equal(view.step, "method");
  assert.deepEqual(view.choices.map((c: J) => c.id), ["plan", "enterprise", "key"]);
  assert.deepEqual([view.ultra.id, view.ultra.title], ["ultra", "Google AI Ultra · 合作工具"]);
  assert.deepEqual(view.ultra.providers.map((p: J) => [p.id, p.name, p.runtime, p.kind]), [["ultra-pi", "Pi", "pi", "subscription"]]);
  // (the plan of the Antigravity CLI as it was)
  assert.deepEqual(view.choices[0].title, "订阅 · Google AI");
  flows.change(topic, 1, "edit", { method: "ultra-pi" });
  view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual([view.step, view.method, view.canSubmit, view.usesLine], ["connect", "ultra-pi", false, "添加后可用于：Pi"]);
  assert.deepEqual(view.signIn, { runtime: "pi", plan: "google-ai-ultra", provider: "Google", kind: "google-ultra" });
  // Back goes to the ways, the plan's sign-in is still the Antigravity CLI's.
  flows.change(topic, 1, "edit", { back: true });
  assert.equal(flows.value(topic).step, "method");
  flows.change(topic, 1, "edit", { method: "plan" });
  assert.deepEqual(flows.value(topic).signIn, { runtime: "agy", provider: "Google", kind: "google" });
  // Pi listed and advertised but not installed: installed first, the sign-in after.
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "pi", name: "Pi", installed: false, updatable: true }], ultraRuntimes: ["pi"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  assert.deepEqual(flows.value(topic).choices.map((c: J) => c.id), ["key"]);
  assert.deepEqual(flows.value(topic).ultra.providers.map((p: J) => p.id), ["ultra-pi"]);
  flows.change(topic, 1, "edit", { method: "ultra-pi" });
  view = flows.value(topic);
  assert.equal(view.signIn, null);
  assert.equal(view.install?.state, "missing");
  // An older station that lists Pi in `updates` but does not advertise `ultraRuntimes`: no Ultra, and Google goes straight to its one way.
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "pi", name: "Pi", installed: true }] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  assert.deepEqual([flows.value(topic).step, flows.value(topic).method, flows.value(topic).ultra], ["connect", "key", undefined]);
  // A station that does not list Pi: no Ultra even if advertised.
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "agy", name: "Antigravity CLI", installed: true }], ultraRuntimes: ["pi"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  assert.deepEqual(flows.value(topic).choices.map((c: J) => c.id), ["plan", "enterprise", "key"]);
  assert.equal(flows.value(topic).ultra, undefined);
  // A profile signed in so names Google as whom it signs in to, as the Antigravity CLI's does.
  assert.deepEqual(signInOf("pi"), { provider: "Google", kind: "google-ultra" });
  // Its plan says whom it signs in to, whichever runtime: Google AI Ultra Google's, another plan of Pi's not.
  assert.deepEqual(signInOf("pi", "", "", "google-ai-ultra"), { provider: "Google", kind: "google-ultra" });
  assert.deepEqual(signInOf("pi", "", "", "chatgpt"), { provider: "", kind: "" });
});

test("google_ai_ultra_offers_fx_beside_pi_where_the_station_runs_it_and_signs_fx_in_to_the_plan", () => {
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  // A station that advertises and runs Pi and fx: each a tool of the plan, in the table's order.
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "pi", name: "Pi", installed: true }, { id: "fx", name: "fx", installed: true }], ultraRuntimes: ["pi", "fx"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  let view = flows.value(topic);
  assert.ok("ok" in conform("ProfileFlowView", view), JSON.stringify(conform("ProfileFlowView", view)));
  assert.deepEqual(view.ultra.providers.map((p: J) => [p.id, p.name, p.runtime, p.kind]), [["ultra-pi", "Pi", "pi", "subscription"], ["ultra-fx", "fx", "fx", "subscription"]]);
  flows.change(topic, 1, "edit", { method: "ultra-fx" });
  view = flows.value(topic);
  assert.deepEqual([view.step, view.method, view.usesLine], ["connect", "ultra-fx", "添加后可用于：fx"]);
  assert.deepEqual(view.signIn, { runtime: "fx", plan: "google-ai-ultra", provider: "Google", kind: "google-ultra" });
  // fx alone, Pi not there: fx alone offered; a station advertising only Pi offers Pi alone; one listing no fx offers none.
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "fx", name: "fx", installed: true }], ultraRuntimes: ["pi", "fx"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  assert.deepEqual(flows.value(topic).ultra.providers.map((p: J) => p.id), ["ultra-fx"]);
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "pi", name: "Pi", installed: true }, { id: "fx", name: "fx", installed: true }], ultraRuntimes: ["pi"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  assert.deepEqual(flows.value(topic).ultra.providers.map((p: J) => p.id), ["ultra-pi"]);
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates: [{ id: "agy", name: "Antigravity CLI", installed: true }], ultraRuntimes: ["pi", "fx"] } });
  flows.change(topic, 1, "edit", { provider: "google" });
  assert.equal(flows.value(topic).ultra, undefined);
  assert.deepEqual(signInOf("fx", "", "", "google-ai-ultra"), { provider: "Google", kind: "google-ultra" });
  // (a runtime the station lists only where its overview says it: fx as Kiro and Hermes are)
  assert.deepEqual(stationRuntimes({ updates: [] }).includes("fx"), false);
  assert.deepEqual(stationRuntimes({ updates: [{ id: "fx" }] }).includes("fx"), true);
});

test("an_accounts_page_starts_the_google_tiles_ultra_way_in_one_edit_and_offers_it_only_for_a_persons_own_google_account_where_pi_runs", () => {
  const updates = [{ id: "agy", installed: true }, { id: "pi", installed: true }];
  const withUltra = { updates, ultraRuntimes: ["pi"] };
  const own = { runtime: "agy", access: { kind: "subscription", key: "" }, check: { state: "ok", plan: "ultra" } };
  assert.deepEqual(ultraEntries(own, withUltra), [{ id: "ultra", label: "用 Ultra 额度登录合作工具" }]);
  assert.deepEqual(ultraEntries(own, { updates }), [], "older station without ultraRuntimes");
  // (its plan Ultra alone: not Pro's, nor one whose plan is not known)
  assert.deepEqual(ultraEntries({ ...own, check: { state: "ok", plan: "pro" } }, withUltra), [], "Pro");
  assert.deepEqual(ultraEntries({ ...own, check: undefined }, withUltra), [], "plan not known");
  assert.deepEqual(ultraEntries({ ...own, access: { kind: "subscription", key: "", enterprise: true } }, withUltra), [], "a company's");
  assert.deepEqual(ultraEntries({ ...own, access: { kind: "api-provider", key: "k", provider: "google-vertex" } }, withUltra), [], "a key");
  assert.deepEqual(ultraEntries({ runtime: "pi", access: { kind: "subscription", key: "" } }, withUltra), [], "Pi's own");
  assert.deepEqual(ultraEntries(own, { updates: [{ id: "agy", installed: true }], ultraRuntimes: ["pi"] }), [], "no Pi on the station");
  // What its page sends as it opens the add page (`profile.flow.edit`): Google's tools of Ultra alone, none of its ways.
  const { s, flows, topic } = flow();
  flows.change(topic, 1, "open", {});
  s.set(overview, { ok: { apiProviders: [{ id: "google" }], updates, ultraRuntimes: ["pi"] } });
  flows.change(topic, 1, "edit", { provider: "google", method: "ultra" });
  let view = flows.value(topic);
  assert.deepEqual([view.step, view.choices, view.ultra.providers.map((p: J) => p.id)], ["method", [], ["ultra-pi"]]);
  // A tool picked: its sign-in at once, and back to the ways.
  flows.change(topic, 1, "edit", { method: "ultra-pi" });
  view = flows.value(topic);
  assert.deepEqual(view.signIn, { runtime: "pi", plan: "google-ai-ultra", provider: "Google", kind: "google-ultra" });
  // (what Google may do with what is sent on that plan, as the page's hint; the app links its terms beneath)
  assert.equal(view.hint, "使用 Google AI Ultra 额度时，请求按 Google 的 Unpaid Services 条款处理，Google 可能记录和审阅提示词与回复。");
  flows.change(topic, 1, "edit", { back: true });
  assert.equal(flows.value(topic).step, "method");
});

test("a_connect_opened_with_its_platform_chosen_begins_on_that_platforms_first_step_and_closes_back_to_where_it_was_chosen", () => {
  const s = store();
  const flows = new ConnectFlows(s, () => undefined, () => {});
  s.set(overview, { ok: { feishuRegistrations: [], weixin: true, comma: true, group: true, slackTeams: [], profiles: [{ id: "p1" }], connects: [] } });
  for (const [platform, first, total] of [["slack", "team", 4], ["feishu", "feishuBind", 3], ["weixin", "weixinBind", 2], ["comma", "commaBind", 2], ["group", "groupBind", 2]] as const) {
    const topic: Topic = { topic: "connectFlow", station: "ws/st", form: `preset-${platform}` };
    flows.open(topic, 1, { platform });
    const v = flows.value(topic);
    assert.ok("ok" in conform("ConnectFlowView", v), JSON.stringify(conform("ConnectFlowView", v)));
    assert.deepEqual([v.step, v.platform, v.back, v.number, v.total], [first, platform, "close", 1, total]);
    assert.deepEqual(flows.go(topic, 1, "back"), { close: true });
    flows.drop(topic, 1);
  }
  // Unknown, or beside a Slack app made already or a WeChat bot bound again: as it opened before.
  const plain: Topic = { topic: "connectFlow", station: "ws/st", form: "plain" };
  flows.open(plain, 1, { platform: "nope" });
  assert.equal(flows.value(plain).step, "platform");
  assert.equal("presetPlatform" in flows.value(plain), false);
  const resumed: Topic = { topic: "connectFlow", station: "ws/st", form: "resumed" };
  flows.open(resumed, 1, { platform: "feishu", resume: "A1" });
  assert.deepEqual([flows.value(resumed).step, flows.value(resumed).platform], ["install", "slack"]);
});

test("a_platform_chosen_before_that_the_station_does_not_offer_falls_back_to_the_platform_step", () => {
  const s = store();
  const flows = new ConnectFlows(s, () => undefined, () => {});
  s.set(overview, { ok: { feishuRegistrations: [], slackTeams: [], profiles: [{ id: "p1" }], connects: [] } });
  const topic: Topic = { topic: "connectFlow", station: "ws/st", form: "unoffered" };
  flows.open(topic, 1, { platform: "comma" });
  let v = flows.value(topic);
  assert.deepEqual([v.step, v.platform, v.back, v.number, v.total], ["platform", null, "close", 1, 5]);
  assert.throws(() => flows.go(topic, 1, "commaBind"));
  flows.go(topic, 1, "feishuBind");
  v = flows.value(topic);
  assert.deepEqual([v.step, v.platform, v.back, v.number, v.total], ["feishuBind", "feishu", "platform", 2, 4]);
  // A station with Slack's alone: its first step, as one opened without a platform.
  s.set(overview, { ok: { slackTeams: [], profiles: [{ id: "p1" }], connects: [] } });
  const only: Topic = { topic: "connectFlow", station: "ws/st", form: "slack-only" };
  flows.open(only, 1, { platform: "weixin" });
  v = flows.value(only);
  assert.deepEqual([v.step, v.platform, v.back], ["team", null, "close"]);
});

test("a_platform_picked_on_the_platform_step_a_chosen_one_fell_back_to_stays_on_it_until_gone_on", () => {
  const s = store();
  const flows = new ConnectFlows(s, () => undefined, () => {});
  s.set(overview, { ok: { feishuRegistrations: [], slackTeams: [], profiles: [{ id: "p1" }], connects: [] } });
  const topic: Topic = { topic: "connectFlow", station: "ws/st", form: "unoffered-picked" };
  flows.open(topic, 1, { platform: "comma" });
  assert.deepEqual([flows.value(topic).step, flows.value(topic).platform], ["platform", null]);
  // (the platform's radio card picked, as the app says it: still the platform's step, Feishu's picked)
  flows.edit(topic, 1, { platform: "feishu" });
  let v = flows.value(topic);
  assert.ok("ok" in conform("ConnectFlowView", v), JSON.stringify(conform("ConnectFlowView", v)));
  assert.deepEqual([v.step, v.platform, v.presetPlatform, v.back], ["platform", "feishu", false, "close"]);
  flows.go(topic, 1, "feishuBind");
  v = flows.value(topic);
  assert.deepEqual([v.step, v.platform, v.presetPlatform, v.back, v.number, v.total], ["feishuBind", "feishu", false, "platform", 2, 4]);
  // A chosen platform the station offers keeps its own first step as a platform is said again.
  s.set(overview, { ok: { feishuRegistrations: [], comma: true, slackTeams: [], profiles: [{ id: "p1" }], connects: [] } });
  const offered: Topic = { topic: "connectFlow", station: "ws/st", form: "offered-picked" };
  flows.open(offered, 1, { platform: "comma" });
  flows.edit(offered, 1, { platform: "comma" });
  v = flows.value(offered);
  assert.deepEqual([v.step, v.platform, v.presetPlatform, v.back], ["commaBind", "comma", true, "close"]);
});
