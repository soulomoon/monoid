// The test channel's plan (src/directory/types.ts PLANS.beta): an account let into the test channel (`users.beta`, by
// the console, an email given it before signing in, or a code made with it) makes and holds what that plan says, above
// the standard plan; let out of it, it is on its own plan again, and nothing already held goes. What the console lists
// is what refuses. alice is the admin in every harness.
import assert from "node:assert/strict";
import test from "node:test";
import { PLANS } from "../src/directory/types.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
type As = ReturnType<Harness["as"]>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");
const said = async (response: { ok: boolean; status: number; json(): Promise<unknown> }) => (response.ok ? response.status : [response.status, ((await response.json()) as any).error]);

async function made(who: As, name = "W", code?: string): Promise<string> {
  const response = await who("POST", "/v1/workspaces", { name, ...(code ? { invite_code: code } : {}) });
  assert.equal(response.status, 200, `${name} made`);
  return ((await response.json()) as any).id as string;
}

/** A station (or rig) enrolled into `workspace` with a token `who` asks for: 200, or the refusal. */
async function enroll(h: Harness, who: As, workspace: string, rig = false) {
  const issued = await who("POST", rig ? `/v1/workspaces/${workspace}/rigs/enrollments` : `/v1/workspaces/${workspace}/enrollments`, { name: rig ? "rig" : "box" });
  if (!issued.ok) return said(issued);
  const token = ((await issued.json()) as any).token as string;
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const station = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signature = hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(`stillfail-station-enroll-v1:${h.origin}:${token}:${station}`)));
  return said(await h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, station, signature, version: "0.5.0", ...(rig ? { rig: true } : {}) }) }));
}

const addPeople = async (who: As, workspace: string, emails: string[]) => said(await who("POST", `/v1/workspaces/${workspace}/members`, { role: "member", emails }));

/** What the console lists of a workspace: its plan and the three caps. */
async function listed(admin: As, workspace: string) {
  const w = ((await (await admin("GET", "/v1/admin/workspaces")).json()) as any).workspaces.find((x: any) => x.id === workspace);
  return [w.plan, w.seats, w.station_seats, w.rig_seats];
}

async function user(admin: As, sub: string) {
  const u = ((await (await admin("GET", "/v1/admin/users")).json()) as any).users.find((x: any) => x.sub === sub);
  return [u.plan, u.may_create, u.beta];
}

const referral = async (who: As) => {
  const r = (await (await who("GET", "/v1/me/referral")).json()) as any;
  return [r.plan, r.limits, r.cap];
};

test("each plan holds at least the one before it in every bound: free ≤ standard ≤ beta ≤ admin", () => {
  const order = [PLANS.free, PLANS.standard, PLANS.beta, PLANS.admin];
  for (const bound of ["workspaces", "members", "stations", "rigs"] as const) {
    for (let i = 1; i < order.length; i++) assert.ok(order[i - 1]![bound] <= order[i]![bound], `${bound}: ${order.map((p) => p[bound]).join(" ≤ ")}`);
  }
  assert.ok(PLANS.beta.stations > PLANS.standard.stations && PLANS.beta.members > PLANS.standard.members, "the test channel's is above the standard plan");
});

test("an account let into the test channel holds the test channel's plan; let out, it keeps what it holds and takes no more", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const bobSub = bobTokens.subject;
    assert.deepEqual((await referral(bob))[0], "free");
    // Let in before it made anything: the workspaces it makes on the test channel's plan must not make it standard.
    assert.equal((await admin("POST", `/v1/admin/users/${bobSub}/beta`, { on: true })).status, 200);
    const w = await made(bob, "Bob");
    const beta = [PLANS.beta.members, PLANS.beta.stations, PLANS.beta.rigs];
    assert.deepEqual(await listed(admin, w), ["beta", ...beta]);
    assert.deepEqual(await user(admin, bobSub), ["beta", false, true], "its own plan is still free (may_create false)");
    assert.deepEqual(await referral(bob), ["beta", { ...PLANS.beta }, { ...PLANS.standard }], "/v1/me/referral: the plan it is on; the cap referrals raise to stays the standard plan's");

    // People: the sixth (past the standard plan's five) and up to ten; the eleventh refused.
    assert.equal(await addPeople(bob, w, ["p1@example.test", "p2@example.test", "p3@example.test", "p4@example.test", "p5@example.test"]), 200, "the sixth person");
    assert.equal(await addPeople(bob, w, ["p6@example.test", "p7@example.test", "p8@example.test", "p9@example.test"]), 200, "the tenth");
    assert.deepEqual(await addPeople(bob, w, ["p10@example.test"]), [429, "too_many_members"]);
    // Stations: the eleventh (past the standard plan's ten), and up to sixty; rigs alike.
    const directory = (await h.object("DIRECTORY", "primary")) as { fillStations(workspace: string, n: number): Promise<void>; fillRigs(workspace: string, n: number): Promise<void> };
    await directory.fillStations(w, 10);
    assert.equal(await enroll(h, bob, w), 200, "the eleventh station");
    const second = await made(bob, "Second");
    await directory.fillStations(second, PLANS.beta.stations - 1);
    assert.equal(await enroll(h, bob, second), 200, "the sixtieth station");
    assert.deepEqual(await enroll(h, bob, second), [429, "too_many_stations"]);
    await directory.fillRigs(second, PLANS.beta.rigs - 1);
    assert.equal(await enroll(h, bob, second, true), 200, "the sixtieth rig");
    assert.deepEqual(await enroll(h, bob, second, true), [429, "too_many_rigs"]);
    // Workspaces: ten with no code, though its own plan is free; then the end.
    for (let i = 3; i <= PLANS.beta.workspaces; i++) await made(bob, `B${i}`);
    assert.deepEqual(await said(await bob("POST", "/v1/workspaces", { name: "B11" })), [429, "too_many_workspaces"]);

    // Let out: its own plan again (free, not standard: making those workspaces noted it `free`, so it is no member from
    // before codes), all it holds stays.
    assert.equal((await admin("POST", `/v1/admin/users/${bobSub}/beta`, { on: false })).status, 200);
    assert.deepEqual(await user(admin, bobSub), ["free", false, false]);
    assert.deepEqual(await listed(admin, w), ["free", 2, 3, 3]);
    assert.deepEqual((await referral(bob))[0], "free");
    const view = (await (await bob("GET", `/v1/workspaces/${w}`)).json()) as any;
    assert.deepEqual([view.members.length + view.added.length, view.stations.length], [10, 11], "none taken out");
    assert.deepEqual(((await (await bob("GET", `/v1/workspaces/${second}`)).json()) as any).rigs.length, PLANS.beta.rigs);
    assert.deepEqual(await addPeople(bob, w, ["p10@example.test"]), [429, "too_many_members"]);
    assert.deepEqual(await enroll(h, bob, w), [429, "too_many_stations"]);
    assert.deepEqual(await enroll(h, bob, second, true), [429, "too_many_rigs"]);
    assert.deepEqual(await said(await bob("POST", "/v1/workspaces", { name: "B11" })), [429, "too_many_workspaces"]);
  } finally {
    await h.close();
  }
});

test("the console's list of workspaces follows an account let in or out at once", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    const carolTokens = await h.login("carol");
    const w = await made(h.as(carolTokens));
    assert.deepEqual(await listed(admin, w), ["free", 2, 3, 3]);
    await admin("POST", `/v1/admin/users/${carolTokens.subject}/beta`, { on: true });
    assert.deepEqual(await listed(admin, w), ["beta", PLANS.beta.members, PLANS.beta.stations, PLANS.beta.rigs]);
    await admin("POST", `/v1/admin/users/${carolTokens.subject}/beta`, { on: false });
    assert.deepEqual(await listed(admin, w), ["free", 2, 3, 3]);
  } finally {
    await h.close();
  }
});

test("a company's own limits stand over the test channel's, and the admin's plan over it", async () => {
  const h = await harness();
  try {
    const aliceTokens = await h.login("alice");
    const admin = h.as(aliceTokens, "admin");
    const bobTokens = await h.login("bob");
    const bob = h.as(bobTokens);
    const w = await made(bob);
    await admin("POST", `/v1/admin/users/${bobTokens.subject}/beta`, { on: true });
    assert.deepEqual(await (await admin("POST", `/v1/admin/workspaces/${w}/limits`, { members: 3, stations: 4 })).json(), { members: 3, stations: 4 });
    assert.deepEqual(await listed(admin, w), ["enterprise", 3, 4, 256]);
    assert.equal(await addPeople(bob, w, ["p1@example.test", "p2@example.test"]), 200);
    assert.deepEqual(await addPeople(bob, w, ["p3@example.test"]), [429, "too_many_members"], "the company's three, not the test channel's ten");
    assert.deepEqual(await (await admin("POST", `/v1/admin/workspaces/${w}/limits`, { reset: true })).json(), { members: PLANS.beta.members, stations: PLANS.beta.stations, reset: true }, "given back: its creator's, the test channel's");

    // The admin let into the test channel stays on the admin's plan.
    const alice = h.as(aliceTokens);
    const own = await made(alice, "Alice");
    await admin("POST", `/v1/admin/users/${aliceTokens.subject}/beta`, { on: true });
    assert.deepEqual(await listed(admin, own), ["admin", PLANS.admin.members, PLANS.admin.stations, PLANS.admin.rigs]);
    assert.deepEqual(await user(admin, aliceTokens.subject), ["admin", true, true]);
    assert.deepEqual((await referral(alice))[0], "admin");
  } finally {
    await h.close();
  }
});

test("an email given the test channel before it signs in, and a code made with it, put their accounts on its plan", async () => {
  const h = await harness();
  try {
    const admin = h.as(await h.login("alice"), "admin");
    assert.equal((await admin("POST", "/v1/admin/pending", { email: "dave@example.test", beta: true })).status, 200);
    const dave = h.as(await h.login("dave"));
    assert.deepEqual((await referral(dave))[0], "beta");
    assert.deepEqual(await listed(admin, await made(dave, "Dave")), ["beta", PLANS.beta.members, PLANS.beta.stations, PLANS.beta.rigs]);

    const code = ((await (await admin("POST", "/v1/admin/invite-codes", { note: "tester", beta: true })).json()) as any).code as string;
    const erin = h.as(await h.login("erin"));
    assert.deepEqual((await referral(erin))[0], "free");
    const w = await made(erin, "Erin", code);
    assert.deepEqual(await listed(admin, w), ["beta", PLANS.beta.members, PLANS.beta.stations, PLANS.beta.rigs], "the workspace the code made, at once");
    assert.deepEqual((await referral(erin))[0], "beta");
  } finally {
    await h.close();
  }
});
