// The words a vault, request, password, sign-in or ways refusal says on the main line, and the code each is told as
// (src/vault/refusal-codes.ts, src/mesh/ways.ts `waysRefusalCode`). The classifiers know main's exact words only: other
// words (a changed sentence, a pending request, a text no one wrote) have no code, never a generic one (R2).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lockHandshakeRefusalCode, refusalOf } from "../src/mesh/serve.ts";
import { AT_ODDS } from "../src/mesh/person-chains.ts";
import { NOT_GIVEN } from "../src/cloud/state.ts";
import { LockRefusal } from "../../shared/lock.ts";
import { waysRefusalCode } from "../src/mesh/ways.ts";
import { type NoticeCode, validCode } from "../src/ops/notice-code.ts";
import { CLASSIFIED_TEXTS, passwordRefusalCode, requestRefusalCode, signinRefusalCode, vaultRefusalCode } from "../src/vault/refusal-codes.ts";
import { FARVIEW_UNSUPPORTED } from "../src/vault/signin.ts";

const k = (name: string, args?: Record<string, string | number>): NoticeCode => ({ key: `station.refused.${name}`, ...(args ? { args } : {}) });
const taken = (c: NoticeCode | undefined): NoticeCode | undefined => {
  if (c !== undefined) assert.ok(validCode(c), `a code a client takes: ${JSON.stringify(c)}`);
  return c;
};

const REQUESTS: [string, string][] = [
  ["no such request", "request.gone"],
  ["no such request to rename an item of a vault", "request.gone"],
  ["no such request to rename an item of the plain library", "request.gone"],
  ["no such request to delete an item of a vault", "request.gone"],
  ["no such request to delete an item of the plain library", "request.gone"],
  ["no such cross-workspace browse request", "request.gone"],
  ["no such request to keep a secret in a vault", "request.gone"],
  ["no such request to keep a secret", "request.gone"],
  ["no such request of the plain library", "request.gone"],
  ["no such password request", "request.gone"],
  ["the request is granted", "request.granted"],
  ["the request is denied", "request.denied"],
  ["the request is expired", "request.expired"],
  ["the request is withdrawn", "request.withdrawn"],
  ["the request changed; try again", "request.changed"],
  ["this station no longer holds the request's box (it restarted): ask again", "request.lostOnRestart"],
  ["the secret is gone (the station restarted): the agent asks again", "request.lostOnRestart"],
  ["only the vault's members decide its requests", "request.notYours"],
  ["only the item's owner decides its requests", "request.notYours"],
  ["only the person it is kept for decides it", "request.notYours"],
  ["only the owner decides cross-workspace secret requests", "request.notYours"],
  ["only the requested person can approve this password request", "request.notYours"],
  ["only the requested person can deny this password request", "request.notYours"],
];

test("every request refusal of the main line has its code; a pending one and other words have none", () => {
  for (const [text, key] of REQUESTS) assert.deepEqual(taken(requestRefusalCode(text)), k(key), text);
  for (const text of ["the request is pending", "the request is granted already", "request ended", "no such request here", "", "ask for a new request"]) {
    assert.equal(requestRefusalCode(text), undefined, text);
  }
});

const VAULT: [string, string, string, NoticeCode][] = [
  ["vault_needs_lock", "the vault needs the workspace's security mode (its lock) pinned on this station", "", k("vault.needsLock")],
  ["vault_box_missing", "publish this device's box certificate before requesting to join", "", k("vault.boxMissing")],
  ["join_cancelled", "that join request was cancelled or superseded before approval", "", k("vault.joinCancelled")],
  ["lock_changed", "the workspace's security mode changed while the requests were prepared; try again", "", k("vault.lockChanged")],
  ["lock_unconfirmed", "this device is no longer admitted to the workspace", "", k("vault.deviceNotAdmitted")],
  ["vault_not_admin", "only an existing managing admin of this workspace vault may update it", "", k("vault.notAdmin")],
  ["vault_locked", "secrets now go into the encrypted vault", "", k("vault.nowEncrypted")],
  ["vault_handover", "the previous station has not finished handing over", "", k("station.stopping")],
  ["vault_invalid", "the box certificate's device is not an app device in the lock", "", k("vault.keyDeviceGone")],
  ["vault_invalid", "a vault is signed by one of its owner's devices in the lock", "", k("vault.signerGone")],
  ["vault_invalid", "member user-kai is not in the lock", "", k("vault.memberNotInLock")],
  ["vault_invalid", "the key ask's device is not an app device in the lock", "", k("vault.deviceNotAdmitted")],
  ["vault_invalid", "the join ask's device is not an app device of that member in the lock", "", k("vault.deviceNotAdmitted")],
  ["vault_invalid", "an item is signed by a vault member's device in the lock", "", k("vault.deviceNotAdmitted")],
  ["vault_invalid", "only a managing member of the vault may dismiss join requests", "", k("vault.notAdmin")],
  ["vault_invalid", "only a workspace owner or admin may dismiss join requests", "", k("workspace.managersOnly")],
  ["vault_refused", "the item does not say so here: bring its copy first", "", k("vault.copyFirst")],
  ["vault_refused", "the item is not deleted here: bring its copy first", "", k("vault.copyFirst")],
  ["vault_refused", "the item is not in that vault here: bring its copy first", "", k("vault.copyFirst")],
  ["vault_refused", "the cross-workspace secret is no longer listed for this chat", "", k("vault.crossGone")],
  ["vault_refused", "the item changed; try again", "", k("vault.itemChanged")],
  ["vault_refused", "the request's vault or item changed; try again", "", k("vault.itemChanged")],
  ["vault_refused", "the item is there already", "", k("vault.itemExists")],
  ["vault_refused", "the item is gone, or not one agents may ask for", "", k("vault.itemGone")],
  ["vault_refused", "the item is gone already", "", k("vault.itemGone")],
  ["vault_refused", "the request's vault or item is gone", "", k("vault.itemGone")],
  ["vault_refused", "the item is not one agents may ask for", "", k("vault.itemGone")],
  ["vault_refused", "a grant is signed by a vault member's device in the lock", "", k("vault.deviceNotAdmitted")],
  ["vault_refused", "a cross-workspace grant is signed by its owner's device in the lock", "", k("vault.deviceNotAdmitted")],
  ["vault_refused", "secrets now go into the encrypted vault", "", k("vault.nowEncrypted")],
  ["vault_refused", "the item is in the encrypted vault, changed by the app", "", k("vault.nowEncrypted")],
  ["vault_refused", "plain-library secrets are moved into the encrypted vault, not given out", "", k("vault.nowEncrypted")],
  ["vault_refused", "no such request", "", k("request.gone")],
  ["vault_refused", "the request is expired", "", k("request.expired")],
  ["vault_refused", "only the vault's members decide its requests", "", k("request.notYours")],
];

test("every vault refusal of the main line has its code, by its legacy code and its words together", () => {
  for (const [legacy, text, , want] of VAULT) assert.deepEqual(taken(vaultRefusalCode(legacy, text)), want, `${legacy}: ${text}`);
  // (the words alone are not enough where the legacy code is another's; nor the legacy code alone where words differ)
  assert.equal(vaultRefusalCode("vault_not_admin", "only the workspace's owners and admins write the plain library an item open to the workspace"), undefined, "OPEN_REFUSED stays without a code");
  assert.equal(vaultRefusalCode("vault_invalid", "the item is there already"), undefined);
  assert.equal(vaultRefusalCode("vault_refused", "something no one wrote"), undefined);
  assert.equal(vaultRefusalCode("vault_refused", "the request is pending"), undefined);
  assert.equal(vaultRefusalCode("lock_unconfirmed", "another sentence"), undefined);
  // (a legacy code whose words are not the main line's says text alone)
  for (const legacy of ["vault_needs_lock", "vault_box_missing", "join_cancelled", "vault_not_member", "lock_changed", "vault_handover"]) assert.equal(vaultRefusalCode(legacy, "another sentence"), undefined, legacy);
  // A site no request reaches: `joinAskOk` refuses first, so the sentence stays words alone.
  assert.equal(vaultRefusalCode("vault_not_member", "only workspace members may request to join"), undefined);
  assert.equal(vaultRefusalCode("vault_refused", "only the owner's device in the lock may answer a browse request"), undefined, "one sentence for two causes: no key");
  assert.equal(vaultRefusalCode("vault_unknown", "no such vault here, or not one of yours"), undefined);
  assert.equal(vaultRefusalCode("vault_invalid", "a workspace vault is signed by a workspace owner or admin in the lock"), undefined, "the workspace vault's signer sentence has no key");
});

test("outside security mode the lock a refusal went by is the member's own: told so, never sent to approve in security mode", () => {
  const personal: [string, string, NoticeCode][] = [
    ["vault_invalid", "the box certificate's device is not an app device in the lock", k("vault.personalKeyDeviceGone")],
    ["vault_invalid", "a vault is signed by one of its owner's devices in the lock", k("vault.personalSignerGone")],
    ["vault_invalid", "the key ask's device is not an app device in the lock", k("vault.personalDeviceNotAdmitted")],
    ["vault_invalid", "the join ask's device is not an app device of that member in the lock", k("vault.personalDeviceNotAdmitted")],
    ["vault_invalid", "an item is signed by a vault member's device in the lock", k("vault.personalDeviceNotAdmitted")],
    ["lock_unconfirmed", "this device is no longer admitted to the workspace", k("vault.personalDeviceNotAdmitted")],
    ["vault_refused", "a grant is signed by a vault member's device in the lock", k("vault.personalDeviceNotAdmitted")],
    ["vault_refused", "a cross-workspace grant is signed by its owner's device in the lock", k("vault.personalDeviceNotAdmitted")],
  ];
  for (const [legacy, text, want] of personal) {
    assert.deepEqual(taken(vaultRefusalCode(legacy, text, { personal: true })), want, `personal ${legacy}: ${text}`);
    // (in security mode, and where it is not said, as before)
    const before = VAULT.find(([l, t]) => l === legacy && t === text)![3];
    assert.deepEqual(vaultRefusalCode(legacy, text, { personal: false }), before, `security mode ${legacy}: ${text}`);
    assert.deepEqual(vaultRefusalCode(legacy, text), before, `unsaid ${legacy}: ${text}`);
  }
  // (every other sentence the same either way)
  for (const [legacy, text, , want] of VAULT) {
    if (personal.some(([l, t]) => l === legacy && t === text)) continue;
    assert.deepEqual(vaultRefusalCode(legacy, text, { personal: true }), want, `personal unchanged ${legacy}: ${text}`);
  }
});

test("a password decision's refusal: its lock, and the request words", () => {
  assert.deepEqual(taken(passwordRefusalCode("password_needs_lock", "password grants require a lock pinned on this station; enable safe mode or set up your personal lock in Settings > Security")), k("password.needsLock"));
  assert.deepEqual(taken(passwordRefusalCode("password_refused", "no such password request")), k("request.gone"));
  assert.deepEqual(taken(passwordRefusalCode("password_refused", "the request is expired")), k("request.expired"));
  assert.deepEqual(taken(passwordRefusalCode("password_refused", "only the requested person can deny this password request")), k("request.notYours"));
  assert.equal(passwordRefusalCode("password_needs_lock", "another sentence"), undefined);
  assert.equal(passwordRefusalCode("password_invalid", "a decision, as JSON"), undefined);
  assert.equal(passwordRefusalCode("password_refused", "another sentence"), undefined);
});

test("a sign-in refusal's eight sentences, and the rest without a code", () => {
  const table: [string, string][] = [
    ["no such sign-in", "signin.gone"],
    ["only the person the chat's agent works for signs it in", "signin.notYours"],
    ["the sign-in is done already", "signin.ended"],
    ["the sign-in is denied already", "signin.ended"],
    ["the sign-in was let go (a day undecided)", "signin.letGo"],
    ["the sign-in is being filled", "signin.filling"],
    ["nothing to fill: give username, password or code", "signin.nothing"],
    ["the password manager's login is no longer held: pick it again on the card", "signin.loginGone"],
    [FARVIEW_UNSUPPORTED, "signin.farviewUnsupported"],
  ];
  for (const [text, key] of table) assert.deepEqual(taken(signinRefusalCode(text)), k(key), text);
  // (only an ended sign-in: an open one, `pending`, `filling`, `code`, `person` or `left`, never reaches this sentence)
  for (const text of ["the sign-in is pending already", "the sign-in is filling already", "the sign-in is left already"]) assert.equal(signinRefusalCode(text), undefined, text);
  // the Farview words, changed in one word, no longer take their code
  assert.equal(signinRefusalCode("Bitwarden autofill is not available in Farview yet: switch this chat's browser to Chrome, or sign in on the screen. Try later."), undefined);
  for (const text of ["the sign-in is done", "give site and rule: …", "a password manager's login gives its password", ""]) assert.equal(signinRefusalCode(text), undefined, text);
});

test("a ways refusal's four sentences; the limit is the one the words name", () => {
  assert.deepEqual(taken(waysRefusalCode("not a relay's URL: https://host[:port][/path], with no account, query or fragment")), k("relay.badUrl"));
  assert.deepEqual(taken(waysRefusalCode("a workspace has at most 4 relays of its own")), k("relay.tooMany", { limit: 4 }));
  assert.deepEqual(taken(waysRefusalCode("no such way: a registered relay, or ours, lan, tailnet, direct")), k("relay.noSuchWay"));
  assert.deepEqual(taken(waysRefusalCode("the last relay stays on: the web app and a device new to the workspace reach its stations by relays alone")), k("relay.lastOn"));
  assert.equal(waysRefusalCode("the last relay stays on: another reason"), undefined);
  assert.equal(waysRefusalCode("a workspace has at most 4 relays of its own: remove one first"), undefined);
  assert.equal(waysRefusalCode("a workspace has at most many relays of its own"), undefined);
  assert.equal(waysRefusalCode("read-only members cannot change this workspace's ways"), undefined);
});

test("every sentence the classifiers take is, word for word, in the station's source", () => {
  const files = (dir: string, ext: string[]): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name), ext) : ext.some((x) => e.name.endsWith(x)) && e.name !== "refusal-codes.ts" ? [join(dir, e.name)] : []));
  // (the station's own, and the lock rules' words, which `pion/rules/packages` defines)
  const here = (rel: string) => new URL(rel, import.meta.url).pathname;
  const source = [...files(here("../src"), [".ts"]), ...files(here("../../pion/rules/packages"), [".pion"])].map((f) => readFileSync(f, "utf8")).join("\n");
  for (const text of CLASSIFIED_TEXTS) assert.ok(source.includes(text), `not in src: ${text}`);
  // (the templates: a request's and a sign-in's status, which a pattern takes)
  assert.ok(source.includes("the request is ${"), "the request status template");
  assert.ok(source.includes("the sign-in is ${x.status} already"), "the sign-in ended template");
  const ways = readFileSync(new URL("../src/mesh/ways.ts", import.meta.url), "utf8");
  for (const text of ["not a relay's URL: https://host[:port][/path], with no account, query or fragment", "no such way: a registered relay, or ours, lan, tailnet, direct", "the last relay stays on: the web app and a device new to the workspace reach its stations by relays alone"]) {
    assert.ok(ways.split(text).length > 2, `thrown and classified in ways.ts: ${text}`);
  }
  assert.ok(ways.includes("`a workspace has at most ${MAX_OWN_RELAYS} relays of its own`"), "the tooMany sentence as thrown");
});

test("member-door lock handshake refusals carry their code right after error, and unknown LockRefusal text has none", () => {
  assert.deepEqual(taken(lockHandshakeRefusalCode("this station's workspace lock is broken; run `stillfail lock reset` on it")), k("lock.broken"));
  assert.deepEqual(taken(lockHandshakeRefusalCode("this device goes by its person's own lock in this workspace, and it brought none")), k("lock.needsPersonLock"));
  assert.deepEqual(taken(lockHandshakeRefusalCode(AT_ODDS)), k("lock.atOdds"));
  assert.equal(lockHandshakeRefusalCode("this device is not in the lock"), undefined);
  assert.equal(lockHandshakeRefusalCode(""), undefined);

  const cloud = {
    home: () => "ws-home",
    chain: () => null,
    locked: () => null,
    lockAfter: () => [],
    leftOut: () => null,
    rigIn: () => null,
  } as any;

  const waiting = refusalOf(cloud, {}, "dev1", new LockRefusal(NOT_GIVEN));
  assert.deepEqual(waiting, { error: NOT_GIVEN, errorCode: k("lock.notGiven"), code: "lock_station", why: "waiting" });
  assert.deepEqual(Object.keys(waiting), ["error", "errorCode", "code", "why"]);

  for (const [msg, key] of [
    ["this station's workspace lock is broken; run `stillfail lock reset` on it", "lock.broken"],
    ["this device goes by its person's own lock in this workspace, and it brought none", "lock.needsPersonLock"],
    [AT_ODDS, "lock.atOdds"],
  ] as const) {
    const line = refusalOf(cloud, {}, "dev1", new LockRefusal(msg));
    assert.equal(line.error, msg);
    assert.deepEqual(line.errorCode, k(key));
    assert.deepEqual(Object.keys(line).slice(0, 3), ["error", "errorCode", "code"]);
  }

  const unknown = refusalOf(cloud, {}, "dev1", new LockRefusal("this device is not in the lock"));
  assert.equal("errorCode" in unknown, false);
  assert.deepEqual(Object.keys(unknown).slice(0, 2), ["error", "code"]);
});
