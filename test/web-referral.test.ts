// Someone's referral code a page of the web app was opened with (web/src/mbui/referral.ts): taken off the address and
// kept, claimed as the account that signs in, let go of once the cloud settled it and kept through a failure on the
// way; and the official site carrying it on to the app (website/main.js).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  claimAnswered, claimCall, claimer, KEPT_MS, normalizeReferral, pending, PENDING, REFERRAL_CLAIM, ReferralClaimer, refusedForGood, taken,
} from "../web/src/mbui/referral.ts";

class Storage {
  m = new Map<string, string>();
  getItem(k: string) { return this.m.has(k) ? this.m.get(k)! : null; }
  setItem(k: string, v: string) { this.m.set(k, String(v)); }
  removeItem(k: string) { this.m.delete(k); }
}

const NOW = 1_800_000_000_000;
const at = (search: string, hash = "", pathname = "/") => ({ pathname, search, hash });

test("a code is read as the cloud reads it: spaces and dashes gone, in capitals, eight of its letters", () => {
  assert.equal(normalizeReferral("abcd-2345"), "ABCD2345");
  assert.equal(normalizeReferral(" ab cd 23 45 "), "ABCD2345");
  for (const bad of ["ABCD234", "ABCD23456", "ABCD2341", "ABCDO345", "ABCDI345", "ABCD_345", "", null, 12345678]) {
    assert.equal(normalizeReferral(bad), null, String(bad));
  }
});

test("a code on the address is taken off it, the rest of the address kept, and kept in the browser", () => {
  const s = new Storage();
  const r = taken(at("?x=1&ref=abcd-2345&y=2", "#top", "/o/w"), s, NOW);
  assert.deepEqual(r, { replaceUrl: "/o/w?x=1&y=2#top", code: "ABCD2345" });
  assert.deepEqual(JSON.parse(s.getItem(PENDING)!), { code: "ABCD2345", at: NOW });
  assert.deepEqual(taken(at("?ref=ABCD2345"), new Storage(), NOW).replaceUrl, "/");
});

test("an address naming no code is left as it is, and one the cloud would refuse is taken off but not kept", () => {
  const s = new Storage();
  assert.deepEqual(taken(at("?invite=XYZ", "#a"), s, NOW), { replaceUrl: null, code: null });
  assert.deepEqual(taken(at("?ref=nope&invite=XYZ"), s, NOW), { replaceUrl: "/?invite=XYZ", code: null });
  assert.equal(s.getItem(PENDING), null);
});

test("the newest code followed is the one kept", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  taken(at("?ref=WXYZ6789"), s, NOW + 1);
  assert.deepEqual(pending(s, NOW + 2), { code: "WXYZ6789", at: NOW + 1 });
});

test("the same code followed again keeps its first day; another starts its own", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  claimCall(s, pending(s, NOW)!, "s1");
  taken(at("?ref=abcd-2345"), s, NOW + KEPT_MS - 10);
  assert.deepEqual(pending(s, NOW + KEPT_MS - 5), { code: "ABCD2345", at: NOW, account: "s1" });
  assert.equal(pending(s, NOW + KEPT_MS), null, "carried on again and again, it still goes after its while");
  taken(at("?ref=ABCD2345"), s, NOW + KEPT_MS + 1);
  taken(at("?ref=WXYZ6789"), s, NOW + KEPT_MS + 2);
  assert.deepEqual(pending(s, NOW + KEPT_MS + 3), { code: "WXYZ6789", at: NOW + KEPT_MS + 2 });
});

test("a code kept past its while, or not of its shape, goes", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  assert.notEqual(pending(s, NOW + KEPT_MS - 1), null);
  assert.equal(pending(s, NOW + KEPT_MS), null);
  assert.equal(s.getItem(PENDING), null);
  s.setItem(PENDING, "{not json");
  assert.equal(pending(s, NOW), null);
  assert.equal(s.getItem(PENDING), null);
  s.setItem(PENDING, JSON.stringify({ code: "ABCD2345" }));
  assert.equal(pending(s, NOW), null);
  assert.equal(pending(null, NOW), null);
});

test("the account that claims is the newest just signed in, else the one it was last tried as, else none", () => {
  const p = { code: "ABCD2345", at: NOW };
  assert.equal(claimer(p, [{ sub: "s1" }, { sub: "s2" }]), "s2");
  assert.equal(claimer({ ...p, account: "s0" }, [{ sub: "s3" }]), "s3");
  assert.equal(claimer({ ...p, account: "s0" }, []), "s0");
  assert.equal(claimer(p, []), null);
});

test("a claim is the core's account.claimReferral as that account, which the code is kept as tried by", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  const call = claimCall(s, pending(s, NOW)!, "s1");
  assert.deepEqual(call, { id: REFERRAL_CLAIM, call: "account.claimReferral", params: { account: "s1", code: "ABCD2345" } });
  assert.deepEqual(pending(s, NOW), { code: "ABCD2345", at: NOW, account: "s1" });
});

test("claimed, or refused by the cloud for good, the code goes and is never asked again", () => {
  const refusals = [
    { code: "referral_invalid", status: 404 }, { code: "referral_self", status: 409 }, { code: "referral_already_claimed", status: 409 },
    { code: "referral_cycle", status: 409 }, { code: "referral_ineligible", status: 403 }, { code: "invalid_request", status: 400 },
    { code: "referral_invalid" },
  ];
  for (const answer of [{ ok: { ok: true, inviter_name: "Alice" } }, ...refusals.map((error) => ({ error }))]) {
    const s = new Storage();
    taken(at("?ref=ABCD2345"), s, NOW);
    claimCall(s, pending(s, NOW)!, "s1");
    assert.equal(claimAnswered(s, { id: REFERRAL_CLAIM, ...answer }, { code: "ABCD2345", at: NOW, account: "s1" }), true);
    assert.equal(s.getItem(PENDING), null, JSON.stringify(answer));
  }
});

test("a failure on the way keeps the code with its account, to be claimed as the next page loads", () => {
  const failures = [
    { code: "host", message: "network" }, { code: "http_502", status: 502 }, { code: "http_500", status: 500 },
    { code: "rate_limited", status: 429 }, { code: "signed_out", message: "sign in" }, { code: "http_401", status: 401 }, undefined,
  ];
  for (const error of failures) {
    const s = new Storage();
    taken(at("?ref=ABCD2345"), s, NOW);
    claimCall(s, pending(s, NOW)!, "s1");
    assert.equal(claimAnswered(s, { id: REFERRAL_CLAIM, error }, { code: "ABCD2345", at: NOW, account: "s1" }), true);
    assert.equal(refusedForGood(error), false, JSON.stringify(error));
    const kept = pending(s, NOW + 1)!;
    assert.deepEqual(kept, { code: "ABCD2345", at: NOW, account: "s1" });
    assert.equal(claimer(kept, []), "s1", "the next page claims it as the same account");
  }
});

test("only the claim's own answer is the claim's: the app's and the others' pass", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  assert.equal(claimAnswered(s, { id: 7, ok: null }, null), false);
  assert.equal(claimAnswered(s, { id: 2 ** 31, ok: null }, null), false);
  assert.equal(claimAnswered(s, null, null), false);
  assert.notEqual(s.getItem(PENDING), null);
});

const SNAPSHOT = { id: 0, auth: { conn: 7, global: 3, aggregate: 3, vaultGlobal: 1, scopes: {}, vaults: {} } };

test("the claim waits for the connection's authorization and goes once, with its CallAuth", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  const posted: unknown[] = [];
  const c = new ReferralClaimer(() => s, [{ sub: "s1" }], (m) => posted.push(m), () => NOW);
  c.want();
  assert.equal(posted.length, 0, "no authorization heard yet");
  assert.equal(c.heard(SNAPSHOT), false, "the authorization is the app's too");
  assert.deepEqual(posted, [{ id: REFERRAL_CLAIM, call: "account.claimReferral", params: { account: "s1", code: "ABCD2345" }, auth: { conn: 7, authGen: 3, account: "s1" } }]);
  c.heard({ id: 0, auth: { conn: 7, global: 4 } });
  assert.equal(posted.length, 1, "asked once");
  assert.equal(c.heard({ id: REFERRAL_CLAIM, ok: { ok: true } }), true);
  assert.equal(s.getItem(PENDING), null);
});

for (const [outcome, answer] of [
  ["success", { ok: { ok: true, inviter_name: "Alice" } }],
  ["permanent refusal", { error: { code: "referral_invalid", status: 404 } }],
] as const) {
  test(`a claim's ${outcome} preserves a newer code saved by another tab`, () => {
    const s = new Storage();
    taken(at("?ref=ABCD2345"), s, NOW);
    const posted: unknown[] = [];
    const first = new ReferralClaimer(() => s, [{ sub: "s1" }], (call) => posted.push(call), () => NOW);
    first.heard(SNAPSHOT);
    first.want();
    assert.equal(posted.length, 1);

    taken(at("?ref=WXYZ6789"), s, NOW + 1);
    assert.equal(first.heard({ id: REFERRAL_CLAIM, ...answer }), true);
    assert.deepEqual(pending(s, NOW + 2), { code: "WXYZ6789", at: NOW + 1 });
  });
}

test("an old reply preserves a new claim for the same code and account", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  const first = new ReferralClaimer(() => s, [{ sub: "s1" }], () => {}, () => NOW);
  first.heard(SNAPSHOT);
  first.want();

  taken(at("?ref=WXYZ6789"), s, NOW + 1);
  taken(at("?ref=ABCD2345"), s, NOW + 2);
  const second = new ReferralClaimer(() => s, [{ sub: "s1" }], () => {}, () => NOW + 2);
  second.heard(SNAPSHOT);
  second.want();

  assert.equal(first.heard({ id: REFERRAL_CLAIM, ok: { ok: true } }), true);
  assert.deepEqual(pending(s, NOW + 3), { code: "ABCD2345", at: NOW + 2, account: "s1" });
});

test("an old reply preserves the same pending code when another account is now claiming it", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  const first = new ReferralClaimer(() => s, [{ sub: "s1" }], () => {}, () => NOW);
  first.heard(SNAPSHOT);
  first.want();

  const second = new ReferralClaimer(() => s, [{ sub: "s2" }], () => {}, () => NOW + 1);
  second.heard(SNAPSHOT);
  second.want();

  assert.equal(first.heard({ id: REFERRAL_CLAIM, ok: { ok: true } }), true);
  assert.deepEqual(pending(s, NOW + 2), { code: "ABCD2345", at: NOW, account: "s2" });
});

test("an authorization heard before the claim is asked: it goes as asked; nothing kept, nothing asked", () => {
  const s = new Storage();
  const posted: unknown[] = [];
  const c = new ReferralClaimer(() => s, [{ sub: "s1" }], (m) => posted.push(m), () => NOW);
  c.heard(SNAPSHOT);
  c.want();
  assert.equal(posted.length, 0, "no code kept");
  taken(at("?ref=ABCD2345"), s, NOW);
  const d = new ReferralClaimer(() => s, [], (m) => posted.push(m), () => NOW);
  d.heard(SNAPSHOT);
  d.want();
  assert.equal(posted.length, 0, "no account to claim as");
  const e = new ReferralClaimer(() => s, [{ sub: "s1" }], (m) => posted.push(m), () => NOW);
  e.heard(SNAPSHOT);
  e.want();
  assert.equal(posted.length, 1);
});

test("a claim refused as asked under an older authorization goes again with the newer, a few times, then waits for the next page", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  const posted: { auth?: { authGen: number } }[] = [];
  const c = new ReferralClaimer(() => s, [{ sub: "s1" }], (m) => posted.push(m as never), () => NOW);
  c.heard(SNAPSHOT);
  c.want();
  c.heard({ id: 0, auth: { conn: 7, global: 5 } });
  const stale = { id: REFERRAL_CLAIM, error: { code: "auth_stale", message: "again" } };
  assert.equal(c.heard(stale), true);
  assert.deepEqual(posted.map((m) => m.auth?.authGen), [3, 5]);
  c.heard(stale);
  c.heard(stale);
  assert.equal(posted.length, 3, "two more at most");
  assert.deepEqual(pending(s, NOW), { code: "ABCD2345", at: NOW, account: "s1" }, "kept for the next page");
});

test("an older authorization cannot retry a newer referral entry", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  const posted: unknown[] = [];
  const c = new ReferralClaimer(() => s, [{ sub: "s1" }], (call) => posted.push(call), () => NOW + 2);
  c.heard(SNAPSHOT);
  c.want();

  taken(at("?ref=WXYZ6789"), s, NOW + 1);
  c.heard({ id: 0, auth: { conn: 7, global: 5 } });
  assert.equal(c.heard({ id: REFERRAL_CLAIM, error: { code: "auth_stale" } }), true);
  c.heard({ id: 0, auth: { conn: 7, global: 6 } });

  assert.equal(posted.length, 1);
  assert.deepEqual(pending(s, NOW + 2), { code: "WXYZ6789", at: NOW + 1 });
});

test("a core another now (rejoin) is heard anew and the claim asked of it again", () => {
  const s = new Storage();
  taken(at("?ref=ABCD2345"), s, NOW);
  const posted: { auth?: { conn: number } }[] = [];
  const c = new ReferralClaimer(() => s, [{ sub: "s1" }], (m) => posted.push(m as never), () => NOW);
  c.heard(SNAPSHOT);
  c.want();
  c.heard({ rejoin: true });
  c.heard({ id: 0, auth: { conn: 2, global: 1, aggregate: 1, vaultGlobal: 1, scopes: {}, vaults: {} } });
  assert.deepEqual(posted.map((m) => m.auth?.conn), [7, 2]);
});

/// The official site's script run on a page as it loads (website/main.js): its referral block alone, with the
/// address, the storage and the links it reads, taken out between its head comment and the next section's.
function site(href: string, links: string[], kept: Storage) {
  const js = readFileSync(new URL("../website/main.js", import.meta.url), "utf8");
  const start = js.indexOf("  // ---- A referral code");
  const end = js.indexOf("  // ---- Language:");
  assert.ok(start > 0 && end > start, "the referral block is in main.js");
  const url = new URL(href);
  const anchors = links.map((h) => ({ href: h }));
  const replaced: string[] = [];
  const store = { get: (k: string) => kept.getItem(k), set: (k: string, v: string) => kept.setItem(k, v) };
  const context = {
    URL, URLSearchParams, JSON, Date: { now: () => NOW },
    location: { search: url.search, pathname: url.pathname, hash: url.hash },
    history: { state: null, replaceState: (_s: unknown, _t: string, u: string) => replaced.push(u) },
    store, $$: (sel: string) => (sel === "a[data-app]" ? anchors : []),
  };
  vm.runInNewContext(js.slice(start, end), context);
  return { links: anchors.map((a) => a.href), replaced };
}

test("the official site carries a code on to every link opening the web app, and off its own address", () => {
  const kept = new Storage();
  const first = site("https://monoid.build/zh/?ref=abcd-2345&utm=x#faq", ["https://app.monoid.build/", "https://app.monoid.build/?a=1"], kept);
  assert.deepEqual(first.links, ["https://app.monoid.build/?ref=ABCD2345", "https://app.monoid.build/?a=1&ref=ABCD2345"]);
  assert.deepEqual(first.replaced, ["/zh/?utm=x#faq"]);
  // (another of its pages later, its address naming none: the code kept is carried on)
  const later = site("https://monoid.build/en/", ["https://app.monoid.build"], kept);
  assert.deepEqual([later.links, later.replaced], [["https://app.monoid.build/?ref=ABCD2345"], []]);
  // (one the cloud would refuse: taken off the address, nothing carried)
  const none = site("https://monoid.build/?ref=nope", ["https://app.monoid.build"], new Storage());
  assert.deepEqual([none.links, none.replaced], [["https://app.monoid.build"], ["/"]]);
});
