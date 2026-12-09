// An account's referral (still.fail cloud's GET /v1/me/referral, POST /v1/me/referral/claim; ops.ts `account.referral`,
// `account.claimReferral`): read as that account and answered as the cloud said it; someone's code claimed, then the
// account's `/v1/me` read again (sync/cloud.ts `afterWrite`); a code refused answered with the cloud's code, its status
// and the person's words for it. And the web page's own claim (web/src/mbui/referral.ts `ReferralClaimer`) on a
// connection as the web's worker makes it (hosts/web.ts: `authHandshake`, `requireCallAuth`), which takes the claim
// only with the `CallAuth` of what it said of its authorization.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Core } from "../src/core.ts";
import { FakeHost, jsonResponse } from "../src/testing.ts";
import { answers, call, nowS, signIn } from "./helpers.ts";
import { PENDING, ReferralClaimer, REFERRAL_CLAIM, taken } from "../../../web/src/mbui/referral.ts";

function answering(host: FakeHost, claim: () => ReturnType<typeof jsonResponse>): [string, string, unknown][] {
  const sent: [string, string, unknown][] = [];
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    sent.push([req.method, path, req.body ? JSON.parse(new TextDecoder().decode(req.body)) : null]);
    if (path === "/v1/me") return jsonResponse(200, { user: { sub: "s1", email: "lin@example.com", name: "Lin", picture: "" }, workspaces: [], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/me/referral") {
      return jsonResponse(200, { code: "ABCD2345", url: "https://stillfail.test/?ref=ABCD2345", activated: 1, pending: 0, claimed_by_me: false, claimed_activated: false, plan: "free", limits: {}, cap: {} });
    }
    if (path === "/v1/me/referral/claim") return claim();
    return jsonResponse(404, { error: "not_found" });
  });
  return sent;
}

test("an_accounts_referral_is_read_as_the_cloud_answered_it_and_reads_nothing_else_again", async () => {
  const host = new FakeHost();
  signIn(host);
  const sent = answering(host, () => jsonResponse(200, { ok: true }));
  const core = await Core.create(host, { clock: host.time.clock });
  const ui = core.connect();
  await host.settle();
  host.takeEmitted();
  const before = sent.length;
  call(core, ui, 1, "account.referral", { account: "s1" });
  await host.settle();
  const answer = answers(host.takeEmitted(), 1);
  assert.deepEqual((answer?.ok as { code: string; url: string }).code, "ABCD2345");
  assert.equal((answer?.ok as { url: string }).url, "https://stillfail.test/?ref=ABCD2345");
  assert.deepEqual(sent.slice(before).map(([m, p]) => `${m} ${p}`), ["GET /v1/me/referral"]);
  core.close();
});

test("someones_code_claimed_as_the_account_is_sent_as_given_and_its_me_read_again", async () => {
  const host = new FakeHost();
  signIn(host);
  const sent = answering(host, () => jsonResponse(200, { ok: true, inviter_name: "Alice" }));
  const core = await Core.create(host, { clock: host.time.clock });
  const ui = core.connect();
  await host.settle();
  host.takeEmitted();
  const before = sent.length;
  call(core, ui, 1, "account.claimReferral", { account: "s1", code: "ABCD2345" });
  await host.settle();
  assert.deepEqual(answers(host.takeEmitted(), 1)?.ok, { ok: true, inviter_name: "Alice" });
  assert.deepEqual(sent.slice(before), [["POST", "/v1/me/referral/claim", { code: "ABCD2345" }], ["GET", "/v1/me", null]]);
  core.close();
});

test("a_code_the_cloud_refuses_is_answered_with_its_code_status_and_words", async () => {
  for (const [status, code] of [[404, "referral_invalid"], [409, "referral_self"], [409, "referral_already_claimed"], [409, "referral_cycle"], [403, "referral_ineligible"]] as const) {
    const host = new FakeHost();
    signIn(host);
    answering(host, () => jsonResponse(status, { error: code }));
    const core = await Core.create(host, { clock: host.time.clock });
    const ui = core.connect();
    await host.settle();
    host.takeEmitted();
    call(core, ui, 1, "account.claimReferral", { account: "s1", code: "ABCD2345" });
    await host.settle();
    const error = answers(host.takeEmitted(), 1)?.error as { code: string; status: number; message: string };
    assert.deepEqual([error.code, error.status], [code, status]);
    assert.notEqual(error.message, code, `${code} is said in words`);
    core.close();
  }
});

class Storage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
}

/// A core as the web's worker runs it, the page's connection to it, and the referral it arrived with kept: the sign-in
/// page's account handed to it (`migrate`, as handover.ts does), then the claim asked.
async function webClaim(status: number, body: unknown) {
  const host = new FakeHost();
  const claims: unknown[] = [];
  host.onFetch((req) => {
    const path = req.url.replace("https://stillfail.test", "");
    if (path === "/v1/me") return jsonResponse(200, { user: { sub: "s1", email: "lin@example.com", name: "Lin", picture: "" }, workspaces: [], invitations: [], relay_url: "https://relay.test" });
    if (path === "/v1/me/referral/claim") {
      claims.push(req.body ? JSON.parse(new TextDecoder().decode(req.body)) : null);
      return jsonResponse(status, body);
    }
    return jsonResponse(404, { error: "not_found" });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  const client = core.connect({ authHandshake: true, requireCallAuth: true });
  const storage = new Storage();
  const now = host.nowMs();
  taken({ pathname: "/", search: "?ref=abcd-2345", hash: "" }, storage, now);
  const heard: unknown[] = [];
  const claimer = new ReferralClaimer(() => storage, [{ sub: "s1" }], (m) => core.receiveRaw(client, m), () => now);
  const pump = async () => {
    await host.settle();
    for (const [to, m] of host.takeEmitted()) if (to === client && claimer.heard(m)) heard.push(m);
  };
  await pump();
  core.receiveRaw(client, { id: 2 ** 31, call: "migrate", params: { accounts: [{ sub: "s1", email: "lin@example.com", name: "Lin", picture: "", access: "tok", refresh: "r0", accessExpires: nowS(host) + 3600 }] } });
  await pump();
  claimer.want();
  await pump();
  await pump();
  core.close();
  return { claims, heard, kept: storage.getItem(PENDING) };
}

test("the web page's claim goes with the connection's authorization and the code goes once the cloud took it", async () => {
  const { claims, heard, kept } = await webClaim(200, { ok: true, inviter_name: "Alice" });
  assert.deepEqual(claims, [{ code: "ABCD2345" }]);
  assert.deepEqual(heard.map((m) => [(m as { id: number }).id, "ok" in (m as object)]), [[REFERRAL_CLAIM, true]]);
  assert.equal(kept, null);
});

test("the web page's claim refused by the cloud for good lets the code go, one failing on the way keeps it", async () => {
  for (const [status, code] of [[403, "referral_ineligible"], [404, "referral_invalid"], [409, "referral_already_claimed"]] as const) {
    const { claims, kept } = await webClaim(status, { error: code });
    assert.deepEqual([claims, kept], [[{ code: "ABCD2345" }], null], code);
  }
  const { claims, kept } = await webClaim(500, { error: "internal" });
  assert.deepEqual(claims, [{ code: "ABCD2345" }]);
  assert.deepEqual(JSON.parse(kept!), { code: "ABCD2345", at: JSON.parse(kept!).at, account: "s1" });
});

test("a claim without the connection's authorization is refused before it reaches the cloud", async () => {
  const host = new FakeHost();
  signIn(host);
  const sent: string[] = [];
  host.onFetch((req) => {
    sent.push(req.url);
    return jsonResponse(200, { user: { sub: "s1", email: "lin@example.com", name: "Lin", picture: "" }, workspaces: [], invitations: [] });
  });
  const core = await Core.create(host, { clock: host.time.clock });
  const client = core.connect({ authHandshake: true, requireCallAuth: true });
  await host.settle();
  host.takeEmitted();
  core.receiveRaw(client, { id: REFERRAL_CLAIM, call: "account.claimReferral", params: { account: "s1", code: "ABCD2345" } });
  await host.settle();
  const answer = host.takeEmitted().map(([, m]) => m as { id?: number; error?: { code: string } }).find((m) => m.id === REFERRAL_CLAIM);
  assert.equal(answer?.error?.code, "auth_stale");
  assert.equal(sent.some((u) => u.endsWith("/v1/me/referral/claim")), false);
  core.close();
});
