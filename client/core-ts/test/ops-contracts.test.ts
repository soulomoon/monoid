// The operations' contracts (src/ops.ts `PARAMS`) say exactly what each reads of its params: the UIs' bindings are
// made from them (scripts/operations.ts), so a field the core reads that a binding cannot send, or one it sends that
// the core ignores, would be a bug either way.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PARAMS, hubOperation, request } from "../src/ops.ts";
import { current, setCurrent } from "../src/i18n.ts";

const CLOUD = ["workspace", "invitation", "loginSession", "account"];
const SAMPLE: Record<string, unknown> = { string: "x", number: 1, boolean: true, strings: ["x"], json: {} };

function operation(name: string, params: Record<string, unknown>) {
  return hubOperation(name, params) ?? request(name, params);
}

/// The params' fields the operation reads, the params as given.
function read(name: string, params: Record<string, unknown>): Set<string> {
  const seen = new Set<string>();
  const watched = new Proxy(params, {
    get: (t, k) => (typeof k === "string" && seen.add(k), Reflect.get(t, k)),
    has: (t, k) => (typeof k === "string" && seen.add(k), Reflect.has(t, k)),
  });
  try {
    operation(name, watched);
  } catch {
    // A field left out that it needs: what it read up to there still counts.
  }
  return seen;
}

test("every_operation_reads_what_its_contract_names_and_nothing_else", () => {
  for (const [name, contract] of Object.entries(PARAMS)) {
    const fields = contract.split(/\s+/).filter(Boolean).map((w) => w.split(":") as [string, string]);
    const declared = new Set(fields.map(([f]) => f.replace(/\?$/, "")));
    // All given, and only those it needs: between them every branch it takes.
    const where = CLOUD.includes(name.slice(0, name.indexOf("."))) ? { account: "a" } : { station: "w/s" };
    const all: Record<string, unknown> = { ...where };
    const needed: Record<string, unknown> = { ...where };
    for (const [f, type] of fields) {
      all[f.replace(/\?$/, "")] = SAMPLE[type];
      if (!f.endsWith("?")) needed[f] = SAMPLE[type];
    }
    if (name === "connect.hubAdmin") Object.assign(all, { kind: "slack", action: "overview" });
    if (name === "connect.hubResume") all.resume = "abort";
    if (name === "slack.installed") all.state = "x/hub~A123~nonce";
    const seen = new Set([...read(name, all), ...read(name, needed)]);
    const route = Object.keys(where)[0]!;
    if (!declared.has(route)) seen.delete(route);
    assert.ok(operation(name, all) !== null, `${name}: no such operation`);
    assert.deepEqual([...seen].filter((f) => !declared.has(f)).sort(), [], `${name} reads what its contract does not name`);
    assert.deepEqual([...declared].filter((f) => !seen.has(f)).sort(), [], `${name}'s contract names what it does not read`);
  }
});

test("an_accounts_own_picture_is_put_up_and_taken_away_on_still_fail_cloud_as_that_account", () => {
  const set = request("account.setPicture", { account: "a", picture: "data:image/jpeg;base64,/9j/" });
  assert.deepEqual([set?.target, set?.method, set?.path, set?.body], [{ cloud: "a" }, "PUT", "/v1/me/picture", { picture: "data:image/jpeg;base64,/9j/" }]);
  const remove = request("account.removePicture", { account: "a" });
  assert.deepEqual([remove?.target, remove?.method, remove?.path, remove?.body], [{ cloud: "a" }, "DELETE", "/v1/me/picture", null]);
});

test("an_accounts_referral_is_read_and_someones_code_claimed_on_still_fail_cloud_as_that_account", () => {
  const read = request("account.referral", { account: "a" });
  assert.deepEqual([read?.target, read?.method, read?.path, read?.body], [{ cloud: "a" }, "GET", "/v1/me/referral", null]);
  const claim = request("account.claimReferral", { account: "a", code: "ABCD2345" });
  assert.deepEqual([claim?.target, claim?.method, claim?.path, claim?.body], [{ cloud: "a" }, "POST", "/v1/me/referral/claim", { code: "ABCD2345" }]);
});

test("an_invitation_is_made_with_no_email_as_an_open_link_whether_the_email_is_left_out_null_or_empty", () => {
  const invite = (params: Record<string, unknown>) => request("workspace.invite", { account: "a", workspace: "w", role: "member", ...params });
  const left = invite({});
  assert.deepEqual([left?.target, left?.method, left?.path, left?.body], [{ cloud: "a" }, "POST", "/v1/workspaces/w/invitations", { role: "member" }]);
  // (the cloud takes a null or empty email as none: api.ts `text("email").trim() || null`)
  assert.deepEqual(invite({ email: null })?.body, { role: "member", email: null });
  assert.deepEqual(invite({ email: "" })?.body, { role: "member", email: "" });
  assert.deepEqual(invite({ email: "lin@example.com" })?.body, { role: "member", email: "lin@example.com" });
});

test("a_card_is_closed_with_its_options_id_only_when_one_is_given", () => {
  const close = (params: Record<string, unknown>) => request("decision.close", { station: "w/s", thread: 3, seq: 4, option: "批准并应用", ...params })?.body;
  assert.deepEqual(close({ optionId: "confirm" }), { n: 4, option: "批准并应用", optionId: "confirm" });
  assert.deepEqual(close({}), { n: 4, option: "批准并应用" });
  assert.deepEqual(close({ optionId: "" }), { n: 4, option: "批准并应用" });
});

test("a_chat_is_kept_by_put_and_let_go_by_delete", () => {
  const keep = (params: Record<string, unknown>) => request("chat.keep", { station: "w/s", thread: 3, ...params });
  assert.deepEqual([keep({})?.method, keep({})?.path], ["PUT", "/threads/3/keep"]);
  assert.equal(keep({ kept: true })?.method, "PUT");
  assert.deepEqual([keep({ kept: false })?.method, keep({ kept: false })?.path], ["DELETE", "/threads/3/keep"]);
});

test("a Codex repair is an explicit software update request", () => {
  const update = (params: Record<string, unknown>) => request("software.update", { station: "w/s", id: "codex", ...params });
  assert.deepEqual(update({ repair: true })?.body, { id: "codex", repair: true });
  assert.deepEqual(update({})?.body, { id: "codex" });
});

test("a_slack_apps_form_writes_only_what_differs_from_what_it_started_from", () => {
  const from = { name: "still.fail", description: "Coding agent", groups: { base: true, dm: true } };
  const put = (params: Record<string, unknown>) => request("connect.putSlackApp", { station: "w/s", connect: "c1", ...params });
  // the whole draft given with what it started from: its changed fields and a new icon, nothing else
  const draft = { ...from, description: "Helper", groups: { base: true, dm: false }, icon: "data:image/jpeg;base64,AA" };
  assert.deepEqual(put({ input: draft, from })?.body, { description: "Helper", groups: { base: true, dm: false }, icon: "data:image/jpeg;base64,AA" });
  // nothing changed: nothing written; without `from`, the input as it is
  assert.deepEqual(put({ input: from, from })?.body, {});
  assert.deepEqual(put({ input: { name: "x" } })?.body, { name: "x" });
});

test("runtime.setEnabled sends PUT /runtimes with runtime and enabled", () => {
  const op = request("runtime.setEnabled", { station: "w/s", runtime: "dsh", enabled: false });
  assert.deepEqual([op?.method, op?.path, op?.body], ["PUT", "/runtimes", { runtime: "dsh", enabled: false }]);
});

test("software.uninstall sends POST /updates/uninstall with the runtime's id", () => {
  const op = request("software.uninstall", { station: "w/s", id: "claude" });
  assert.deepEqual([op?.method, op?.path, op?.body], ["POST", "/updates/uninstall", { id: "claude" }]);
});

test("gitIdentity operations map to /git-identities endpoints and query strings", () => {
  assert.deepEqual(
    [request("gitIdentity.list", { station: "w/s" })?.method, request("gitIdentity.list", { station: "w/s" })?.path],
    ["GET", "/git-identities"],
  );
  const set = request("gitIdentity.set", { station: "w/s", email: "a@b.com", gitName: "Alice", gitEmail: "alice@b.com" });
  assert.deepEqual([set?.method, set?.path, set?.body], ["PUT", "/git-identities", { email: "a@b.com", gitName: "Alice", gitEmail: "alice@b.com" }]);
  const del = request("gitIdentity.delete", { station: "w/s", email: "a@b.com" });
  assert.deepEqual([del?.method, del?.path, del?.body], ["DELETE", "/git-identities?email=a%40b.com", null]);
});

test("connect.takeover goes to the station taking it over with the connect's id, origin and credentials", () => {
  const credentials = { appId: "cli_x", appSecret: "s", domain: "lark" };
  const op = request("connect.takeover", { station: "w/a", id: "c1", origin: "c", kind: "feishu", credentials });
  assert.deepEqual([op?.target, op?.method, op?.path, op?.body], [{ station: "w/a" }, "POST", "/connects/takeover", { id: "c1", origin: "c", kind: "feishu", credentials }]);
  const again = request("connect.takeover", { station: "w/a", id: "c1", origin: "c", kind: "slack", credentials: { botToken: "xoxb", appToken: "xapp" }, confirmRotate: true });
  assert.deepEqual(again?.body, { id: "c1", origin: "c", kind: "slack", credentials: { botToken: "xoxb", appToken: "xapp" }, confirmRotate: true });
});

test("connect.drain goes to the station going down for maintenance, naming where its connects go", () => {
  const op = request("connect.drain", { station: "w/c", to: "a" });
  assert.deepEqual([op?.target, op?.method, op?.path, op?.body], [{ station: "w/c" }, "POST", "/connects/drain", { to: "a" }]);
});

test("workspace.enroll passes the active UI language so cloud install commands match it", () => {
  const prev = current();
  try {
    setCurrent("en");
    const ws = request("workspace.enroll", { account: "a", workspace: "w", name: "studio" });
    assert.deepEqual([ws?.target, ws?.method, ws?.path, ws?.body], [{ cloud: "a" }, "POST", "/v1/workspaces/w/enrollments", { name: "studio", lang: "en" }]);
  } finally {
    setCurrent(prev);
  }
});

test("a_chat_deleted_with_cascade_is_asked_of_its_own_station_with_that_stations_sub_chats_alone", () => {
  const targets = [{ station: "w/t", keys: ["x"] }, { station: "w/s", keys: ["a", "b"] }];
  const op = request("session.delete", { station: "w/s", key: "k", cascade: true, targets });
  assert.deepEqual([op?.target, op?.method, op?.path, op?.body], [{ station: "w/s" }, "POST", "/sessions/delete", { root: "k", subchats: ["a", "b"] }]);
  const plain = request("session.delete", { station: "w/s", key: "k" });
  assert.deepEqual([plain?.method, plain?.path, plain?.body], ["DELETE", "/sessions/k", null]);
});
