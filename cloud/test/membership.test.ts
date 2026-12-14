// A station's membership token (grants.ts `membershipFrame`): which workspaces the cloud lists it in as a whole
// station, signed with the credentials' key under a type of its own, for the origin it is told on; given as its
// presence socket opens and again as its workspaces change, a rig's workspace never in it.
import assert from "node:assert/strict";
import test from "node:test";
import { decodeProtectedHeader, importJWK, jwtVerify } from "jose";
import { MEMBERSHIP_TOKEN_TYPE, MEMBERSHIP_TTL_SEC, wholeWorkspacesOf } from "../src/grants.ts";
import { giveMembership, membershipDue } from "../src/membership.ts";
import { signer } from "./lock-signer.ts";
import type { Env } from "../src/env.ts";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}
type Station = Awaited<ReturnType<typeof key>>;

async function enroll(h: Harness, station: Station, token: string, join = false, body: Record<string, unknown> = {}): Promise<number> {
  const signature = await station.sign(`stillfail-station-enroll-v1:${h.origin}:${token}:${station.id}`);
  const response = await h.fetch(join ? "/v1/stations/join" : "/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token, station: station.id, signature, version: "0.5.0", ...body }),
  });
  await response.body?.cancel();
  return response.status;
}

async function connect(h: Harness, station: Station) {
  const ts = h.now();
  const response = await h.fetch("/v1/stations/connect", {
    headers: { upgrade: "websocket", "x-stillfail-station": station.id, "x-stillfail-ts": String(ts), "x-stillfail-signature": await station.sign(`stillfail-station-connect-v1:${h.origin}:${station.id}:${ts}`) },
  });
  assert.equal(response.status, 101);
  const ws = response.webSocket!;
  const frames: any[] = [];
  ws.addEventListener("message", (event) => void (event.data === "pong" || frames.push(JSON.parse(event.data as string))));
  ws.accept();
  /** The membership frames it was told since the last time, all sent for what was done before having arrived. */
  const memberships = async () => {
    await h.heard(ws);
    return frames.splice(0).filter((f) => f.type === "membership");
  };
  return { memberships, close: () => ws.close(1000) };
}

test("a station's membership token names its whole workspaces for its origin, given anew as they change", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const home = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
    const other = ((await (await alice("POST", "/v1/workspaces", { name: "Other" })).json()) as any).id as string;
    const third = ((await (await alice("POST", "/v1/workspaces", { name: "Third" })).json()) as any).id as string;
    const station = await key();
    const token = (ws: string, path = "enrollments") => alice("POST", `/v1/workspaces/${ws}/${path}`, { name: "willow" }).then(async (r) => ((await r.json()) as any).token as string);
    assert.equal(await enroll(h, station, await token(home)), 200);
    const keys = ((await (await h.fetch("/.well-known/stillfail-grant-keys")).json()) as any).keys;
    const grant = await importJWK(keys.find((k: any) => k.kty === "OKP"), "EdDSA");
    const verified = async (frame: any) => {
      const { payload, protectedHeader } = await jwtVerify(frame.token, grant, { issuer: "stillfail-cloud", typ: MEMBERSHIP_TOKEN_TYPE, audience: h.origin, currentDate: new Date(h.now() * 1000) });
      assert.equal(protectedHeader.alg, "EdDSA");
      assert.equal(frame.expires_at, payload.exp);
      assert.equal(payload.exp! - payload.iat!, MEMBERSHIP_TTL_SEC);
      return { st: payload.st, ws: payload.ws, sub: payload.sub, device: payload.device, role: payload.role };
    };

    const presence = await connect(h, station);
    const first = await presence.memberships();
    assert.equal(first.length, 1, "given as its socket opens");
    assert.deepEqual(await verified(first[0]), { st: station.id, ws: [home], sub: undefined, device: undefined, role: undefined }, "nothing of a member's credential");
    // Never a member's credential nor a relay token.
    assert.equal(decodeProtectedHeader(first[0].token).typ, "stillfail-membership+jwt");
    await assert.rejects(jwtVerify(first[0].token, grant, { typ: "stillfail-member+jwt", currentDate: new Date(h.now() * 1000) }));
    await assert.rejects(jwtVerify(first[0].token, grant, { typ: "stillfail-membership+jwt", audience: "https://beta.example.test", currentDate: new Date(h.now() * 1000) }), "another origin's");

    // Joining another workspace as a whole station: given one naming both, sorted.
    assert.equal(await enroll(h, station, await token(other), true), 200);
    const joined = await presence.memberships();
    assert.equal(joined.length, 1);
    assert.deepEqual((await verified(joined.at(-1))).ws, [home, other].sort());
    // A change of its state that changes none of its workspaces gives none anew.
    assert.equal((await alice("PATCH", `/v1/workspaces/${home}`, { name: "House" })).status, 200);
    assert.deepEqual(await presence.memberships(), []);
    // A rig's workspace is never in it.
    const rigToken = ((await (await alice("POST", `/v1/workspaces/${third}/rigs/enrollments`, { name: "box" })).json()) as any).token as string;
    assert.equal(await enroll(h, station, rigToken, true, { rig: true }), 200);
    assert.deepEqual(await presence.memberships(), [], "its whole workspaces unchanged: none anew");
    // Taken out of one: given one without it at once.
    assert.equal((await alice("DELETE", `/v1/workspaces/${other}/stations/${station.id}`)).status, 200);
    const left = await presence.memberships();
    assert.equal(left.length, 1);
    assert.deepEqual((await verified(left[0])).ws, [home]);
    presence.close();
  } finally {
    await h.close();
  }
});

test("a membership token goes by the state as it is now: a late signing never sends an older list, a failed one is given again", async () => {
  const env = { PUBLIC_ORIGIN: "https://cloud.example.test" } as unknown as Env;
  const station = "a".repeat(64);
  const frame = (...ws: string[]) => JSON.stringify({ type: "state", workspace: ws[0], origin: env.PUBLIC_ORIGIN, workspaces: ws.slice(1).map((w) => ({ workspace: w })) });
  // A socket as the runtime keeps one: its attachment, what it was sent.
  const socket = () => {
    let att: any = { station };
    const sent: string[] = [];
    return { sent, att: () => att, ws: { readyState: WebSocket.OPEN, deserializeAttachment: () => att, serializeAttachment: (v: unknown) => (att = structuredClone(v)), send: (f: string) => void sent.push(f) } as unknown as WebSocket };
  };
  const sign = async (_e: Env, _aud: string, _st: string, ws: string[]) => JSON.stringify({ type: "membership", ws });
  const at = 1_000_000_000_000;
  assert.deepEqual(wholeWorkspacesOf(JSON.stringify({ type: "state", workspace: "b", membership_excluded: true, workspaces: [{ workspace: "a" }, { workspace: "r", rig: { owner: "x" } }, { workspace: "c", membership_excluded: true }] })), ["a"], "never a rig's nor one its lock keeps it out of");

  // ② two signings: the one asked for first comes back last, and is dropped.
  const s1 = socket();
  let letFirst = () => {};
  const first = giveMembership(env, s1.ws, frame("a", "b"), at, (e, aud, st, ws) => new Promise((resolve) => (letFirst = () => resolve(sign(e, aud, st, ws)))));
  await giveMembership(env, s1.ws, frame("a"), at + 1, sign);
  letFirst();
  await first;
  assert.deepEqual(s1.sent.map((f) => JSON.parse(f).ws), [["a"]], "the newer list alone");
  assert.deepEqual(s1.att().member.ws, ["a"]);

  // ② the state back to the list given while a signing for another is under way: that signing is dropped.
  const s3 = socket();
  await giveMembership(env, s3.ws, frame("a"), at, sign);
  let letB = () => {};
  const b = giveMembership(env, s3.ws, frame("a", "b"), at + 1, (e, aud, st, ws) => new Promise((resolve) => (letB = () => resolve(sign(e, aud, st, ws)))));
  await giveMembership(env, s3.ws, frame("a"), at + 2, sign);
  letB();
  await b;
  assert.deepEqual(s3.sent.map((f) => JSON.parse(f).ws), [["a"]], "the late one for another list never sent");
  assert.deepEqual(s3.att().member.ws, ["a"]);
  assert.equal(membershipDue(s3.att(), at + 3), false, "nothing owed: what is given is what is wanted");

  // ① a workspace left while signing fails: no token of the old list given again, the new one given at the next check.
  const s2 = socket();
  await giveMembership(env, s2.ws, frame("a", "b"), at, sign);
  await giveMembership(env, s2.ws, frame("a"), at + 1000, async () => {
    throw new Error("signing failed");
  });
  assert.deepEqual(s2.att().member.ws, ["a", "b"], "what was given");
  assert.deepEqual(s2.att().memberWant.ws, ["a"], "what is to be given");
  assert.equal(membershipDue(s2.att(), at + 2000), true, "due again at the next check, whatever half its life");
  await giveMembership(env, s2.ws, frame("a"), at + 2000, sign);
  assert.deepEqual(s2.sent.map((f) => JSON.parse(f).ws), [["a", "b"], ["a"]]);
  assert.equal(membershipDue(s2.att(), at + 3000), false);

  // Renewed at half its life, for the state then; one from before tokens is due at once.
  assert.equal(membershipDue(s2.att(), at + 2000 + (MEMBERSHIP_TTL_SEC * 1000) / 2), true);
  assert.equal(membershipDue({ station }, at), true, "a socket from before tokens");
  assert.equal(MEMBERSHIP_TTL_SEC, 600, "ten minutes: the most a station cut off can show an old one");
});

test("a station whose socket was given no token (one from before them) is given one at the heartbeat's check", async () => {
  const h = await harness();
  try {
    const alice = h.as(await h.login("alice"));
    const home = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
    const station = await key();
    assert.equal(await enroll(h, station, ((await (await alice("POST", `/v1/workspaces/${home}/enrollments`, { name: "willow" })).json()) as any).token), 200);
    const presence = await connect(h, station);
    assert.equal((await presence.memberships()).length, 1);
    const object = await h.object("STATIONS", station.id);
    await object.forgetMembership();
    await object.sweepAt(Date.now());
    const again = await presence.memberships();
    assert.equal(again.length, 1, "given at the check");
    // A signing that fails is given at the next check, for the state then.
    await object.failMembership(1);
    await object.forgetMembership();
    await object.sweepAt(Date.now());
    assert.deepEqual(await presence.memberships(), []);
    await object.sweepAt(Date.now());
    assert.equal((await presence.memberships()).length, 1);
    presence.close();
  } finally {
    await h.close();
  }
});

test("a workspace's lock decides whether its station is named: in its lock, yes; out of it or moved, never", async () => {
  const h = await harness({ allowMoved: true });
  try {
    const alice = h.as(await h.login("alice"));
    const make = async (name: string) => ((await (await alice("POST", "/v1/workspaces", { name })).json()) as any).id as string;
    const [home, open, inLock, outLock, moved] = [await make("Home"), await make("Open"), await make("In"), await make("Out"), await make("Moved")];
    const station = await key();
    const s = signer("alice");
    const token = async (ws: string) => ((await (await alice("POST", `/v1/workspaces/${ws}/enrollments`, { name: "willow" })).json()) as any).token as string;
    assert.equal(await enroll(h, station, await token(home)), 200);
    for (const ws of [open, inLock, outLock, moved]) assert.equal(await enroll(h, station, await token(ws), true), 200, ws);
    // (each lock made once the station is in its workspace: one holding it, one not, one moved to its people's logs)
    assert.equal((await alice("POST", `/v1/workspaces/${inLock}/lock`, { entries: [await s.genesis(inLock, { stations: [{ key: station.id, name: "willow" }] })] })).status, 200);
    assert.equal((await alice("POST", `/v1/workspaces/${outLock}/lock`, { entries: [await s.genesis(outLock)] })).status, 200);
    const g = await s.genesis(moved, { stations: [{ key: station.id, name: "willow" }] });
    assert.equal((await alice("POST", `/v1/workspaces/${moved}/lock`, { entries: [g, await s.entry(moved, g, "moved", { root: "ab".repeat(32) })] })).status, 200);
    const keys = ((await (await h.fetch("/.well-known/stillfail-grant-keys")).json()) as any).keys;
    const grant = await importJWK(keys.find((k: any) => k.kty === "OKP"), "EdDSA");
    const presence = await connect(h, station);
    const last = (await presence.memberships()).at(-1);
    const { payload } = await jwtVerify(last.token, grant, { typ: MEMBERSHIP_TOKEN_TYPE, audience: h.origin, currentDate: new Date(h.now() * 1000) });
    assert.deepEqual(payload.ws, [home, open, inLock].sort(), "never one whose lock keeps it out, never a moved one");
    presence.close();
  } finally {
    await h.close();
  }
});
