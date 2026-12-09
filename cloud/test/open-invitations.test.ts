// An invitation by link to no email (members.ts `invite`): whoever opens it first, signed in with any email, joins with
// its role; never an owner's; it holds a seat until it is used, once.
import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";

const said = async (response: { ok: boolean; status: number; json(): Promise<unknown> }) => (response.ok ? response.status : [response.status, ((await response.json()) as any).error]);

test("a link to anyone: a member's or an admin's, never an owner's; opened once; holding a seat until then", async () => {
  const h = await harness();
  try {
    const aliceAdmin = h.as(await h.login("alice"), "admin");
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const dave = h.as(await h.login("dave"));
    const erin = h.as(await h.login("erin"));
    const { code } = (await (await aliceAdmin("POST", "/v1/admin/invite-codes", {})).json()) as any;
    const w = ((await (await bob("POST", "/v1/workspaces", { name: "Team", invite_code: code })).json()) as any).id as string;
    const link = (body: Record<string, unknown>) => bob("POST", `/v1/workspaces/${w}/invitations`, body);

    // Never an owner's, however the email is left out.
    for (const body of [{ role: "owner" }, { role: "owner", email: null }, { role: "owner", email: "  " }]) assert.deepEqual(await said(await link(body)), [400, "owner_invitation_needs_email"]);
    assert.deepEqual(await said(await link({ role: "member", email: "not an email" })), [400, "invalid_email"]);
    // A member makes none.
    assert.deepEqual(await said(await carol("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })), [404, "workspace_not_found"]);

    // An admin's link to anyone makes members alone.
    const daveSub = ((await (await dave("GET", "/v1/me")).json()) as any).user.sub as string;
    assert.equal((await bob("POST", `/v1/workspaces/${w}/members`, { role: "admin", emails: ["dave@example.test"] })).status, 200);
    assert.deepEqual(await said(await dave("POST", `/v1/workspaces/${w}/invitations`, { role: "admin" })), [403, "forbidden"]);
    const byAdmin = (await (await dave("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })).json()) as any;
    assert.equal((await dave("DELETE", `/v1/workspaces/${w}/invitations/${byAdmin.id}`)).status, 200);
    assert.equal((await bob("DELETE", `/v1/workspaces/${w}/members/${daveSub}`)).status, 200);

    const member = (await (await link({ role: "member" })).json()) as any;
    assert.match(member.url, /\/invite#/);
    const admin = (await (await link({ role: "admin", email: null })).json()) as any;
    const listed = ((await (await bob("GET", `/v1/workspaces/${w}`)).json()) as any).invitations;
    assert.deepEqual(listed.map((i: any) => [i.role, i.email]).sort(), [["admin", null], ["member", null]]);

    const preview = (await (await erin("POST", "/v1/invitations/preview", { token: member.token })).json()) as any;
    assert.deepEqual([preview.name, preview.role, preview.email, preview.inviter], ["Team", "member", null, "Name of bob"]);

    // Anyone signed in opens it; it is used up.
    assert.equal((await carol("POST", "/v1/invitations/accept", { token: member.token })).status, 200);
    assert.deepEqual(await said(await erin("POST", "/v1/invitations/accept", { token: member.token })), [404, "invitation_not_found"]);
    assert.equal((await dave("POST", "/v1/invitations/accept", { token: admin.token })).status, 200);
    const view = ((await (await bob("GET", `/v1/workspaces/${w}`)).json()) as any);
    assert.deepEqual(view.members.map((m: any) => [m.email, m.role]), [["bob@example.test", "owner"], ["carol@example.test", "member"], ["dave@example.test", "admin"]]);
    assert.deepEqual(view.invitations, []);

    // One already in, given nothing more by it, leaves it for whom it was meant.
    const third = (await (await link({ role: "member" })).json()) as any;
    assert.equal((await carol("POST", "/v1/invitations/accept", { token: third.token })).status, 200);
    assert.equal((await (await erin("POST", "/v1/invitations/preview", { token: third.token })).json() as any).role, "member", "still open");

    // Five seats: three members and two links; a third link, or adding, is refused; a link used frees nothing extra.
    assert.equal((await link({ role: "member" })).status, 200);
    assert.deepEqual(await said(await link({ role: "member" })), [429, "too_many_members"]);
    assert.deepEqual(await said(await link({ role: "member", email: "frank@example.test" })), [429, "too_many_members"]);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${w}/members`, { role: "member", emails: ["frank@example.test"] })), [429, "too_many_members"]);
    assert.equal((await erin("POST", "/v1/invitations/accept", { token: third.token })).status, 200);
    assert.deepEqual(await said(await link({ role: "member" })), [429, "too_many_members"]);
  } finally {
    await h.close();
  }
});

test("on the free plan, one link fills its second seat", async () => {
  const h = await harness();
  try {
    const bob = h.as(await h.login("bob"));
    const carol = h.as(await h.login("carol"));
    const w = ((await (await bob("POST", "/v1/workspaces", { name: "Free" })).json()) as any).id as string;
    const link = (await (await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member", email: "" })).json()) as any;
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })), [429, "too_many_members"]);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member", email: "dave@example.test" })), [429, "too_many_members"]);
    assert.equal((await carol("POST", "/v1/invitations/accept", { token: link.token })).status, 200);
    assert.deepEqual(await said(await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })), [429, "too_many_members"]);
    // Revoked, its seat is free again.
    const again = h.as(await h.login("dave"));
    const carolSub = ((await (await carol("GET", "/v1/me")).json()) as any).user.sub as string;
    assert.equal((await bob("DELETE", `/v1/workspaces/${w}/members/${carolSub}`)).status, 200);
    const second = (await (await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })).json()) as any;
    assert.equal((await bob("DELETE", `/v1/workspaces/${w}/invitations/${second.id}`)).status, 200);
    assert.deepEqual(await said(await again("POST", "/v1/invitations/accept", { token: second.token })), [404, "invitation_not_found"]);
    assert.equal((await bob("POST", `/v1/workspaces/${w}/invitations`, { role: "member" })).status, 200);
  } finally {
    await h.close();
  }
});
