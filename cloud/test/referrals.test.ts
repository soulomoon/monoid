// Referrals (src/directory/referrals.ts): each account's own code; a claim on the free plan counts once the one who
// claimed it enrolls a whole station whose identity (public key) was never enrolled before, never twice for one
// identity; each counted claim
// raises both accounts one step of the free plan, three of them the standard plan, and nothing goes beyond it. What
// the console lists of a workspace is what refuses.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof key>>;

const said = async (response: { ok: boolean; status: number; json(): Promise<unknown> }) => (response.ok ? response.status : [response.status, ((await response.json()) as any).error]);
const referral = async (who: As) => (await (await who("GET", "/v1/me/referral")).json()) as any;
const claim = async (who: As, code: unknown) => said(await who("POST", "/v1/me/referral/claim", { code }));
const limits = async (who: As) => {
  const r = await referral(who);
  return [r.plan, r.limits.workspaces, r.limits.members, r.limits.stations, r.limits.rigs];
};

async function made(who: As, name = "W"): Promise<string> {
  const response = await who("POST", "/v1/workspaces", { name });
  assert.equal(response.status, 200);
  return ((await response.json()) as any).id as string;
}

async function token(who: As, workspace: string, rig = false): Promise<string> {
  const response = await who("POST", rig ? `/v1/workspaces/${workspace}/rigs/enrollments` : `/v1/workspaces/${workspace}/enrollments`, { name: rig ? "rig" : "box" });
  assert.equal(response.status, 200, `a token of ${workspace}`);
  return ((await response.json()) as any).token as string;
}

async function enroll(h: Harness, station: Station, issued: string, { rig = false, join = false } = {}) {
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${issued}:${station.id}`);
  const response = await h.fetch(join ? "/v1/stations/join" : "/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: issued, station: station.id, signature, version: "0.5.0", ...(rig ? { rig: true } : {}) }),
  });
  return said(response);
}

test("a code is made once, as asked for, and read back in any case, with spaces or dashes", async () => {
  const h = await harness();
  try {
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const first = await referral(bob);
    assert.match(first.code, /^[A-HJ-NP-Z2-9]{8}$/, "eight letters, none that read alike");
    assert.equal(first.url, `${h.origin}/?ref=${first.code}`);
    assert.deepEqual([first.activated, first.pending, first.claimed_by_me, first.claimed_activated, first.steps], [0, 0, false, false, 0]);
    assert.deepEqual([first.plan, first.limits, first.cap], ["free", { workspaces: 2, members: 2, stations: 3, rigs: 3 }, { workspaces: 5, members: 5, stations: 10, rigs: 10 }]);
    assert.equal((await referral(bob)).code, first.code, "the same code each time");
    assert.notEqual((await referral(carol)).code, first.code);

    const typed = ` ${first.code.slice(0, 4).toLowerCase()}-${first.code.slice(4)} `;
    assert.deepEqual(await claim(carol, typed), 200);
    const after = await referral(bob);
    assert.deepEqual([after.activated, after.pending], [0, 1], "claimed, not counted yet");
    assert.deepEqual([(await referral(carol)).claimed_by_me, (await referral(carol)).claimed_activated], [true, false]);
  } finally {
    await h.close();
  }
});

test("a claim is refused: no such code, one's own, a second one, back to whom one brought, or past the free plan's beginning", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const aliceAdmin = h.as(aliceTokens, "admin");
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const dave = h.as(await h.login("dave"));
    const erin = h.as(await h.login("erin"));
    const frank = h.as(await h.login("frank"));
    const code = async (who: As) => (await referral(who)).code as string;

    assert.deepEqual(await claim(carol, "not a code"), [404, "referral_invalid"]);
    assert.deepEqual(await claim(carol, "ABCDEFGO"), [404, "referral_invalid"], "O is no letter of a code");
    assert.deepEqual(await claim(carol, "ABCDEFGH"), [404, "referral_invalid"], "no account has it");
    assert.deepEqual(await claim(carol, 12345678), [404, "referral_invalid"]);
    assert.deepEqual(await claim(bob, await code(bob)), [409, "referral_self"]);

    assert.equal(await claim(carol, await code(bob)), 200);
    assert.deepEqual(await claim(carol, await code(dave)), [409, "referral_already_claimed"]);
    assert.deepEqual(await claim(carol, await code(bob)), [409, "referral_already_claimed"]);
    assert.deepEqual(await claim(bob, await code(carol)), [409, "referral_cycle"], "bob brought carol: carol brings no bob");

    // One with a station of its own already counts nothing by its first.
    const w = await made(dave);
    assert.equal(await enroll(h, await key(), await token(dave, w)), 200);
    assert.deepEqual(await claim(dave, await code(bob)), [403, "referral_ineligible"]);

    // On the standard plan already (a code), or the admin.
    const { code: invite } = (await (await aliceAdmin("POST", "/v1/admin/invite-codes", {})).json()) as any;
    assert.equal((await erin("POST", "/v1/workspaces", { name: "E", invite_code: invite })).status, 200);
    assert.deepEqual(await claim(erin, await code(bob)), [403, "referral_ineligible"]);
    assert.deepEqual(await claim(h.as(aliceTokens), await code(bob)), [403, "referral_ineligible"]);

    // Nothing claimed by a refusal: frank still may.
    assert.equal(await claim(frank, await code(bob)), 200);
    assert.equal((await referral(bob)).pending, 2);
  } finally {
    await h.close();
  }
});

test("give and get: a rig counts nothing; the invitee's first whole station raises both one step at once", async () => {
  const h = await harness();
  try {
    const aliceAdmin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const bobWs = await made(bob, "Bob");
    assert.equal(await claim(carol, (await referral(bob)).code), 200);
    const carolWs = await made(carol, "Carol");
    const seats = async (workspace: string) => {
      const w = ((await (await aliceAdmin("GET", "/v1/admin/workspaces")).json()) as any).workspaces.find((x: any) => x.id === workspace);
      return [w.plan, w.seats, w.station_seats, w.rig_seats];
    };
    assert.deepEqual(await seats(bobWs), ["free", 2, 3, 3]);

    // A rig is no station: nothing counts.
    assert.equal(await enroll(h, await key(), await token(carol, carolWs, true), { rig: true }), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(carol)).claimed_activated], [0, false]);
    assert.deepEqual(await limits(bob), ["free", 2, 2, 3, 3]);

    // Carol's first whole station: both up a step, at once.
    assert.equal(await enroll(h, await key(), await token(carol, carolWs)), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(bob)).pending, (await referral(carol)).claimed_activated], [1, 0, true]);
    // (each side a step: bob's for carol, carol's for her own claim)
    assert.deepEqual([(await referral(bob)).steps, (await referral(carol)).steps], [1, 1]);
    assert.deepEqual(await limits(bob), ["free", 3, 3, 6, 6]);
    assert.deepEqual(await limits(carol), ["free", 3, 3, 6, 6]);
    assert.deepEqual(await seats(bobWs), ["free", 3, 6, 6]);
    assert.deepEqual(await seats(carolWs), ["free", 3, 6, 6]);

    // What is listed is what refuses: carol creates a third workspace without a code, a fourth asks for one.
    await made(carol, "C2");
    await made(carol, "C3");
    assert.deepEqual(await said(await carol("POST", "/v1/workspaces", { name: "C4" })), [403, "invite_code_required"]);
    // Bob's workspace holds three people (open invitations hold a seat), then refuses.
    for (const who of ["p1", "p2"]) assert.equal((await bob("POST", `/v1/workspaces/${bobWs}/invitations`, { role: "member", email: `${who}@example.test` })).status, 200);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${bobWs}/invitations`, { role: "member", email: "p3@example.test" })), [429, "too_many_members"]);
    // Six whole stations and six rigs, then none.
    for (let i = 0; i < 6; i++) assert.equal(await enroll(h, await key(), await token(bob, bobWs)), 200);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${bobWs}/enrollments`, { name: "x" })), [429, "too_many_stations"]);
    for (let i = 0; i < 6; i++) assert.equal(await enroll(h, await key(), await token(bob, bobWs, true), { rig: true }), 200);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${bobWs}/rigs/enrollments`, { name: "x" })), [429, "too_many_rigs"]);
    assert.equal((await referral(bob)).activated, 1, "bob's own stations count for no one");
  } finally {
    await h.close();
  }
});

test("one station identity counts once: another account enrolling it, joining or anew, counts nothing", async () => {
  const h = await harness();
  try {
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const dave = h.as(await h.login("dave"));
    const erin = h.as(await h.login("erin"));
    const code = (await referral(bob)).code as string;
    for (const who of [carol, dave, erin]) assert.equal(await claim(who, code), 200);
    const identity = await key();

    const carolWs = await made(carol);
    assert.equal(await enroll(h, identity, await token(carol, carolWs)), 200);
    assert.equal((await referral(bob)).activated, 1);

    // The same identity joins dave's workspace too: held already, it counts nothing.
    const daveWs = await made(dave);
    assert.equal(await enroll(h, identity, await token(dave, daveWs), { join: true }), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(dave)).claimed_activated], [1, false]);

    // Let go of everywhere, then enrolled anew under erin: still the identity that counted.
    assert.equal((await carol("DELETE", `/v1/workspaces/${carolWs}/stations/${identity.id}`)).status, 200);
    assert.equal((await dave("DELETE", `/v1/workspaces/${daveWs}/stations/${identity.id}`)).status, 200);
    const erinWs = await made(erin);
    assert.equal(await enroll(h, identity, await token(erin, erinWs)), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(erin)).claimed_activated], [1, false]);
    assert.deepEqual(await limits(erin), ["free", 2, 2, 3, 3]);

    // An identity of their own counts (dave's claim waited for it).
    assert.equal(await enroll(h, await key(), await token(dave, daveWs)), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(dave)).claimed_activated], [2, true]);
  } finally {
    await h.close();
  }
});

test("three counted make the standard plan; a fourth goes no further; the console says the same", async () => {
  const h = await harness();
  try {
    const aliceAdmin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const bobSub = ((await (await bob("GET", "/v1/me")).json()) as any).user.sub as string;
    const code = (await referral(bob)).code as string;
    const bobWs = await made(bob, "Bob");
    const steps: unknown[] = [];
    for (const name of ["carol", "dave", "erin", "frank"]) {
      const invitee = h.as(await h.login(name));
      assert.equal(await claim(invitee, code), 200);
      const w = await made(invitee);
      assert.equal(await enroll(h, await key(), await token(invitee, w)), 200);
      steps.push(await limits(bob));
    }
    assert.deepEqual(steps, [
      ["free", 3, 3, 6, 6],
      ["free", 4, 4, 9, 9],
      ["standard", 5, 5, 10, 10],
      ["standard", 5, 5, 10, 10],
    ]);
    assert.equal((await referral(bob)).activated, 4);
    assert.equal((await referral(bob)).steps, 3, "at most the steps to the standard plan");
    const users = ((await (await aliceAdmin("GET", "/v1/admin/users")).json()) as any).users;
    const listed = users.find((u: any) => u.sub === bobSub);
    assert.deepEqual([listed.admission, listed.plan, listed.may_create], ["referral", "standard", true]);
    const w = ((await (await aliceAdmin("GET", "/v1/admin/workspaces")).json()) as any).workspaces.find((x: any) => x.id === bobWs);
    assert.deepEqual([w.plan, w.seats, w.station_seats, w.rig_seats], ["standard", 5, 10, 10]);

    // At the standard plan's end: five workspaces, then 429 (no code would give more); five people; ten stations.
    for (let i = 1; i < 5; i++) await made(bob, `B${i}`);
    assert.deepEqual(await said(await bob("POST", "/v1/workspaces", { name: "B5" })), [429, "too_many_workspaces"]);
    for (let i = 0; i < 4; i++) assert.equal((await bob("POST", `/v1/workspaces/${bobWs}/invitations`, { role: "member", email: `p${i}@example.test` })).status, 200);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${bobWs}/invitations`, { role: "member", email: "p9@example.test" })), [429, "too_many_members"]);
    for (let i = 0; i < 10; i++) assert.equal(await enroll(h, await key(), await token(bob, bobWs)), 200);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${bobWs}/enrollments`, { name: "x" })), [429, "too_many_stations"]);
  } finally {
    await h.close();
  }
});

test("an account deleting itself: its claims not counted go, those counted stay counted for the other", async () => {
  const h = await harness();
  try {
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const dave = h.as(await h.login("dave"));
    const code = (await referral(bob)).code as string;
    assert.equal(await claim(carol, code), 200);
    assert.equal(await claim(dave, code), 200);
    const identity = await key();
    const w = await made(carol);
    assert.equal(await enroll(h, identity, await token(carol, w)), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(bob)).pending], [1, 1]);

    assert.equal((await carol("DELETE", "/v1/me")).status, 200);
    assert.equal((await dave("DELETE", "/v1/me")).status, 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(bob)).pending], [1, 0]);
    assert.deepEqual(await limits(bob), ["free", 3, 3, 6, 6]);

    // Signed up again: no claim on record, and the identity still counted once.
    const again = h.as(await h.login("carol"));
    assert.equal(await claim(again, code), 200);
    const w2 = await made(again);
    assert.equal(await enroll(h, identity, await token(again, w2)), 200);
    assert.equal((await referral(bob)).activated, 1);
  } finally {
    await h.close();
  }
});

test("only a beginning counts: an identity enrolled once before, or an account that once enrolled a whole station, counts nothing", async () => {
  const h = await harness();
  try {
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const dave = h.as(await h.login("dave"));
    const erin = h.as(await h.login("erin"));
    const code = (await referral(bob)).code as string;

    // Carol's station, taken out of every workspace: its identity was enrolled once, and never counts.
    const old = await key();
    const carolWs = await made(carol);
    assert.equal(await enroll(h, old, await token(carol, carolWs)), 200);
    assert.equal((await carol("DELETE", `/v1/workspaces/${carolWs}/stations/${old.id}`)).status, 200);
    assert.equal(await claim(dave, code), 200);
    const daveWs = await made(dave);
    assert.equal(await enroll(h, old, await token(dave, daveWs)), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(dave)).claimed_activated], [0, false]);
    // A new identity of dave's own counts.
    assert.equal(await enroll(h, await key(), await token(dave, daveWs)), 200);
    assert.deepEqual([(await referral(bob)).activated, (await referral(dave)).claimed_activated], [1, true]);

    // Erin enrolled a whole station and took it out: no claim after that.
    const erinWs = await made(erin);
    const hers = await key();
    assert.equal(await enroll(h, hers, await token(erin, erinWs)), 200);
    assert.equal((await erin("DELETE", `/v1/workspaces/${erinWs}/stations/${hers.id}`)).status, 200);
    assert.deepEqual(await claim(erin, code), [403, "referral_ineligible"]);
    // A rig taken out is no beginning: frank, who added only a rig, may still claim.
    const frank = h.as(await h.login("frank"));
    const frankWs = await made(frank);
    const rig = await key();
    assert.equal(await enroll(h, rig, await token(frank, frankWs, true), { rig: true }), 200);
    assert.equal((await frank("DELETE", `/v1/workspaces/${frankWs}/stations/${rig.id}`)).status, 200);
    assert.equal(await claim(frank, code), 200);
  } finally {
    await h.close();
  }
});

test("the admin turning an account's standard plan off stops its referrals raising it; on again, they count again", async () => {
  const h = await harness();
  try {
    const aliceAdmin = h.as(await h.login("alice"), "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const carol = h.as(await h.login("carol"));
    const bobWs = await made(bob, "Bob");
    const claimed = (await (await carol("POST", "/v1/me/referral/claim", { code: (await referral(bob)).code })).json()) as any;
    assert.deepEqual(claimed, { ok: true, inviter_name: "Name of bob" }, "the inviter's name, never their email");
    const carolWs = await made(carol);
    assert.equal(await enroll(h, await key(), await token(carol, carolWs)), 200);
    const seats = async () => {
      const w = ((await (await aliceAdmin("GET", "/v1/admin/workspaces")).json()) as any).workspaces.find((x: any) => x.id === bobWs);
      return [w.plan, w.seats, w.station_seats, w.rig_seats];
    };
    assert.deepEqual([await limits(bob), await seats()], [["free", 3, 3, 6, 6], ["free", 3, 6, 6]]);

    assert.equal((await aliceAdmin("POST", `/v1/admin/users/${bobTokens.subject}/may-create`, { on: false })).status, 200);
    assert.deepEqual([await limits(bob), await seats()], [["free", 2, 2, 3, 3], ["free", 2, 3, 3]]);
    assert.deepEqual(await limits(carol), ["free", 3, 3, 6, 6], "carol keeps the step bob gave her");
    assert.deepEqual([(await referral(bob)).activated, (await referral(bob)).steps, (await referral(carol)).steps], [1, 0, 1], "bob's steps none while his standard plan is off");
    // What refuses is what is listed: a second person's link fills bob's two seats.
    assert.equal((await bob("POST", `/v1/workspaces/${bobWs}/invitations`, { role: "member" })).status, 200);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${bobWs}/invitations`, { role: "member" })), [429, "too_many_members"]);

    assert.equal((await aliceAdmin("POST", `/v1/admin/users/${bobTokens.subject}/may-create`, { on: true })).status, 200);
    assert.deepEqual([await limits(bob), await seats()], [["standard", 5, 5, 10, 10], ["standard", 5, 10, 10]]);
    assert.equal((await aliceAdmin("POST", `/v1/admin/users/${bobTokens.subject}/may-create`, { on: false })).status, 200);
    assert.deepEqual(await limits(bob), ["free", 2, 2, 3, 3]);
  } finally {
    await h.close();
  }
});
