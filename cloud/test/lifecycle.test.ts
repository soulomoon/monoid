import assert from "node:assert/strict";
import test from "node:test";
import { ulid } from "ulid";
import { decodeJwt } from "jose";
import { randomSecret, SESSION_IDLE_SEC, SESSION_TTL_SEC, type Tokens } from "../src/auth.ts";
import { harness } from "./harness.ts";
import { TEST_CONNECTIONS } from "./relay-limit.ts";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

function auth(token: string) {
  return { authorization: "Bearer " + token, "content-type": "application/json" };
}

test("only an operator can retire the relay process during a cutover", async () => {
  const h = await harness();
  try {
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    const session = await h.login();
    for (const token of ["invalid", session.access_token]) {
      assert.equal((await h.fetch("/v1/admin/relay/restart", { method: "POST", headers: auth(token) })).status, 401);
    }
    assert.equal(await relay.destroyCount(), 0);
    assert.equal((await h.fetch("/v1/admin/relay/restart", { method: "POST", headers: auth(h.adminToken) })).status, 200);
    assert.equal(await relay.destroyCount(), 1);
  } finally {
    await h.close();
  }
});

test("logout does not cancel a pending native relay upgrade", async () => {
  const h = await harness();
  try {
    const session = await h.login();
    const relays: any = await h.mf.getDurableObjectNamespace("RELAY", "relay");
    const relay = relays.get(relays.idFromName("primary"));
    // The upgrade held at the relay, signed out meanwhile, then let go.
    await relay.hold();
    const pending = h.fetch("/relay", {
      headers: {
        ...auth(session.access_token),
        upgrade: "websocket",
        "sec-websocket-protocol": "iroh-relay",
      },
    });
    await relay.arrived(1);
    assert.equal(
      (
        await h.fetch("/v1/auth/logout", {
          method: "POST",
          headers: auth(session.refresh_token),
          body: '{"all":false}',
        })
      ).status,
      200,
    );
    await relay.release();
    const response = await pending;
    assert.equal(response.status, 101);
    response.webSocket!.accept();
    response.webSocket!.close();
  } finally {
    await h.close();
  }
});

test("the daily frame budget drops connections and refuses new ones even when frames carry no bytes", async () => {
  const h = await harness();
  try {
    const session = await h.login();
    const upgrade = (token: string) =>
      h.fetch("/relay", {
        headers: {
          ...auth(token),
          upgrade: "websocket",
          "sec-websocket-protocol": "iroh-relay",
        },
      });
    const response = await upgrade(session.access_token);
    assert.equal(response.status, 101);
    const socket = response.webSocket!;
    socket.accept();
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    await budgets.get(budgets.idFromName("primary")).exhaustBudget("frames");
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code), { once: true }));
    await budgets.get(budgets.idFromName("primary")).poll();
    assert.equal(await closed, 1012);
    const anotherSession = await h.login();
    assert.equal((await upgrade(anotherSession.access_token)).status, 429);
  } finally {
    await h.close();
  }
});

// What a test asserts is its result, never how long it took (the tests' only time limit is the run's own, a minute:
// package.json's --test-timeout, a hang's guard): a CI runner stalled for seconds (2026-11-04, three tests of two
// files ten times slower at once, those with limits of their own failed) leaves the result as it was. Here workerd
// itself stopped for longer than such a limit was, in the middle of the budget dropping a connection.
test("the frame budget's drop is the same with workerd stopped for eleven seconds midway", async () => {
  const h = await harness();
  try {
    const session = await h.login();
    const upgrade = (token: string) =>
      h.fetch("/relay", {
        headers: {
          ...auth(token),
          upgrade: "websocket",
          "sec-websocket-protocol": "iroh-relay",
        },
      });
    const response = await upgrade(session.access_token);
    assert.equal(response.status, 101);
    const socket = response.webSocket!;
    socket.accept();
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    await budgets.get(budgets.idFromName("primary")).exhaustBudget("frames");
    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code), { once: true }));
    // (asked, then the workerd this file runs stopped as a starved runner stops it, and let go on)
    const polled = budgets.get(budgets.idFromName("primary")).poll();
    const workerd = execFileSync("pgrep", ["-P", String(process.pid), "workerd"]).toString().trim().split("\n").map(Number);
    assert.ok(workerd.length > 0, "workerd is this file's child");
    for (const pid of workerd) process.kill(pid, "SIGSTOP");
    await new Promise((go) => setTimeout(go, 11_000));
    for (const pid of workerd) process.kill(pid, "SIGCONT");
    await polled;
    assert.equal(await closed, 1012);
    const anotherSession = await h.login();
    assert.equal((await upgrade(anotherSession.access_token)).status, 429);
  } finally {
    await h.close();
  }
});

test("session rotations and revocations survive a Worker restart", async () => {
  const persist = await fs.mkdtemp(path.join(os.tmpdir(), "zork-account-do-"));
  const signingKey = randomSecret();
  let h = await harness({ persist, signingKey });
  try {
    const session = await h.login();
    await h.close();
    h = await harness({ persist, signingKey });
    const rotated = await h.fetch("/v1/auth/refresh", {
      method: "POST",
      headers: auth(session.refresh_token),
      body: JSON.stringify({ request_id: ulid() }),
    });
    assert.equal(rotated.status, 200);
    const next = (await rotated.json()) as Tokens;
    assert.equal(
      (
        await h.fetch("/v1/auth/logout", {
          method: "POST",
          headers: auth(next.refresh_token),
          body: '{"all":true}',
        })
      ).status,
      200,
    );
    await h.close();
    h = await harness({ persist, signingKey });
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(next.access_token) })).status, 401);
    assert.equal(
      (
        await h.fetch("/v1/auth/refresh", {
          method: "POST",
          headers: auth(next.refresh_token),
          body: JSON.stringify({ request_id: ulid() }),
        })
      ).status,
      401,
    );
  } finally {
    await h.close();
    await fs.rm(persist, { recursive: true, force: true });
  }
});

test("real Worker login, rotation retries/reuse, session revocation and account isolation", async () => {
  const h = await harness();
  try {
    const flow = await h.begin();
    const oauthCallback =
      "/v1/auth/google/callback?" +
      new URLSearchParams({
        state: flow.google.searchParams.get("state")!,
        code: flow.googleCode,
      });
    assert.equal((await h.fetch(oauthCallback, { redirect: "manual" })).status, 400, "callback needs browser binding");
    const completed = await h.complete(flow);
    assert.equal(completed.redirect.searchParams.get("state"), flow.state);
    assert.equal(completed.redirect.searchParams.has("token"), false);
    assert.equal((await h.exchange(flow, completed.code, randomSecret())).status, 401);
    const exchange = await h.exchange(flow, completed.code);
    assert.equal(exchange.status, 200);
    const original = (await exchange.json()) as Tokens;
    assert.equal((await h.exchange(flow, completed.code)).status, 401, "code is single use");
    assert.equal((await h.fetch(oauthCallback, { headers: { cookie: flow.cookie }, redirect: "manual" })).status, 400);
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(original.refresh_token) })).status, 401, "refresh is not access");
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(original.access_token) })).status, 200);
    const other = await h.login("different-account");
    const requestId = ulid();
    const refresh = () =>
      h.fetch("/v1/auth/refresh", {
        method: "POST",
        headers: auth(original.refresh_token),
        body: JSON.stringify({ request_id: requestId }),
      });
    const first = await refresh(),
      retry = await refresh();
    assert.equal(first.status, 200);
    const next = (await first.json()) as Tokens;
    assert.equal(JSON.stringify(await retry.json()) === JSON.stringify(next), true, "lost response retry returns the identical rotation");
    assert.equal(next.refresh_token !== original.refresh_token, true);
    // Another client of the device racing this one (a second tab's core) within the retry window: the same rotation.
    const raced = await h.fetch("/v1/auth/refresh", {
      method: "POST",
      headers: auth(original.refresh_token),
      body: JSON.stringify({ request_id: ulid() }),
    });
    assert.equal(raced.status, 200);
    assert.equal(JSON.stringify(await raced.json()) === JSON.stringify(next), true, "a racing refresh gets the same rotation");
    // Once rotated again, a credential two rotations old is reuse: the family is revoked.
    const again = await h.fetch("/v1/auth/refresh", {
      method: "POST",
      headers: auth(next.refresh_token),
      body: JSON.stringify({ request_id: ulid() }),
    });
    assert.equal(again.status, 200);
    const latest = (await again.json()) as Tokens;
    const reused = await h.fetch("/v1/auth/refresh", {
      method: "POST",
      headers: auth(original.refresh_token),
      body: JSON.stringify({ request_id: ulid() }),
    });
    assert.equal(reused.status, 401);
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(latest.access_token) })).status, 401, "reuse revokes access");
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(other.access_token) })).status, 200, "other account remains valid");
    const loggedOut = await h.fetch("/v1/auth/logout", {
      method: "POST",
      headers: auth(other.refresh_token),
      body: '{"all":false}',
    });
    assert.equal(loggedOut.status, 200);
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(other.access_token) })).status, 401);
    assert.equal(
      (
        await h.fetch("/v1/auth/logout", {
          method: "POST",
          headers: auth(other.refresh_token),
          body: '{"all":false}',
        })
      ).status,
      200,
    );
  } finally {
    await h.close();
  }
});

test("Google identity validation rejects wrong nonce, audience and unverified email", async () => {
  const h = await harness();
  try {
    for (const invalid of ["nonce", "aud", "email"]) {
      const flow = await h.begin("google-test-user", invalid);
      const callback = await h.complete(flow);
      assert.equal(callback.redirect.searchParams.get("error"), "google_login_failed");
      assert.equal(callback.redirect.searchParams.has("code"), false);
    }
  } finally {
    await h.close();
  }
});

test("cloud logout, expired credentials and account blocking do not govern Mesh transport", async () => {
  const h = await harness();
  try {
    const session = await h.login();
    const response = await h.fetch("/relay?token=ignored", {
      headers: { ...auth(session.access_token), cookie: "private=ignored", upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" },
    });
    assert.equal(response.status, 101);
    const socket = response.webSocket!;
    socket.accept();
    const echo = async () => {
      const message = new Promise<unknown>((resolve) => socket.addEventListener("message", (e) => resolve(e.data), { once: true }));
      socket.send(new Uint8Array([1, 2, 3]));
      assert.deepEqual(new Uint8Array((await message) as ArrayBuffer), new Uint8Array([1, 2, 3]));
    };
    assert.equal((await h.fetch("/v1/auth/logout", { method: "POST", headers: auth(session.refresh_token), body: '{"all":true}' })).status, 200);
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(session.access_token) })).status, 401);
    await echo();
    assert.equal((await h.fetch("/v1/admin/accounts/" + session.subject, { method: "POST", headers: auth(h.adminToken), body: '{"blocked":true}' })).status, 200);
    await echo();
    const expired = await h.fetch("/__test/access", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sub: session.subject, sid: session.session_id, seconds: -1 }) });
    const reconnect = await h.fetch("/relay", { headers: { ...auth(((await expired.json()) as any).token), upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" } });
    assert.equal(reconnect.status, 101);
    reconnect.webSocket!.accept();
    reconnect.webSocket!.close();
    socket.close();
  } finally {
    await h.close();
  }
});

test("relay budgets span anonymous and account sessions; account idle expiry still prevents renewal", async () => {
  const h = await harness();
  const sockets: Array<{ close(): void }> = [];
  try {
    const first = await h.login(),
      second = await h.login();
    const upgrade = (token: string) =>
      h.fetch("/relay", {
        headers: { ...auth(token), upgrade: "websocket", "sec-websocket-protocol": "iroh-relay" },
      });
    for (let i = 0; i < TEST_CONNECTIONS; i++) {
      const response = await upgrade((i % 2 ? first : second).access_token);
      assert.equal(response.status, 101);
      response.webSocket!.accept();
      sockets.push(response.webSocket!);
    }
    assert.equal((await upgrade(second.access_token)).status, 429);
    const accounts: any = await h.mf.getDurableObjectNamespace("ACCOUNTS", "api");
    const budgets: any = await h.mf.getDurableObjectNamespace("RELAY_BUDGET", "relay");
    await budgets.get(budgets.idFromName("primary")).exhaustBudget();
    const close = new Promise<number>((resolve) =>
      (sockets[0] as any).addEventListener("close", (event: any) => resolve(event.code), {
        once: true,
      }),
    );
    await budgets.get(budgets.idFromName("primary")).poll();
    assert.equal(await close, 1012, "over the budget, the relay process restarts and every connection drops");
    assert.equal((await upgrade(second.access_token)).status, 429, "reconnecting does not reset bytes");
    const other = await h.login("different-account");
    const response = await upgrade(other.access_token);
    assert.equal(response.status, 429, "a different account cannot bypass the relay budget");
    const isolated = accounts.get(accounts.idFromName(other.subject)) as any;
    await isolated.expire(other.session_id, "idle");
    assert.equal(
      (
        await h.fetch("/v1/auth/refresh", {
          method: "POST",
          headers: auth(other.refresh_token),
          body: JSON.stringify({ request_id: ulid() }),
        })
      ).status,
      401,
    );
  } finally {
    for (const socket of sockets) socket.close();
    await h.close();
  }
});

test("a session in use never reaches an end: each refresh gives it its whole lifetime again", async () => {
  const h = await harness();
  try {
    const session = await h.login("every-day");
    const accounts: any = await h.mf.getDurableObjectNamespace("ACCOUNTS", "api");
    const account = accounts.get(accounts.idFromName(session.subject)) as any;
    // Signed in 30 days ago less a minute and used every day since (2026-10-31: signed out 30 days to the second after
    // signing in, in the middle of using it).
    await account.signedInEarlier(session.session_id, SESSION_TTL_SEC - 60);
    const refreshed = await h.fetch("/v1/auth/refresh", { method: "POST", headers: auth(session.refresh_token), body: JSON.stringify({ request_id: ulid() }) });
    assert.equal(refreshed.status, 200);
    const next = (await refreshed.json()) as Tokens;
    assert.equal(next.session_expires_at, h.now() + SESSION_TTL_SEC, "the session lives on from now");
    assert.equal(decodeJwt(next.refresh_token).exp, h.now() + SESSION_TTL_SEC, "and so does its refresh credential");
    assert.equal(next.refresh_expires_at, h.now() + SESSION_IDLE_SEC, "unused, it still ends after its idle time");
  } finally {
    await h.close();
  }
});

test("a refresh answered after its retry window: the same credentials while the new ones are unused, a fresh access", async () => {
  const h = await harness();
  try {
    const session = await h.login("sleepy-phone");
    const accounts: any = await h.mf.getDurableObjectNamespace("ACCOUNTS", "api");
    const account = accounts.get(accounts.idFromName(session.subject)) as any;
    const refresh = (token: string, request_id = ulid()) =>
      h.fetch("/v1/auth/refresh", { method: "POST", headers: auth(token), body: JSON.stringify({ request_id }) });
    const requestId = ulid();
    const first = await refresh(session.refresh_token, requestId);
    assert.equal(first.status, 200);
    const next = (await first.json()) as Tokens;
    // The phone slept with the answer on its way, and sends the same request again minutes later (2026-10-03: 142 s).
    await account.age(session.session_id, 600);
    for (const id of [requestId, ulid()]) {
      const late = await refresh(session.refresh_token, id);
      assert.equal(late.status, 200, "not taken for reuse");
      const again = (await late.json()) as Tokens;
      assert.equal(again.refresh_token, next.refresh_token, "the credential it never got");
      assert.ok(again.expires_at > h.now(), "an access credential that works");
      assert.equal((await h.fetch("/v1/auth/session", { headers: auth(again.access_token) })).status, 200);
    }
    // Once the new credential is used, the old one is reuse again: the family is revoked.
    const used = await refresh(next.refresh_token);
    assert.equal(used.status, 200);
    const latest = (await used.json()) as Tokens;
    assert.equal((await refresh(session.refresh_token)).status, 401);
    assert.equal((await h.fetch("/v1/auth/session", { headers: auth(latest.access_token) })).status, 401, "reuse revokes access");
  } finally {
    await h.close();
  }
});

test("a refresh or a session's logout its account's object failed (moved, restarted) is asked once more; overloaded, or all sessions, is not, and neither is answered as a bad request", async () => {
  const h = await harness();
  try {
    const session = await h.login("moved-account");
    const account = await h.object("ACCOUNTS", session.subject);
    const refresh = (token: string, request_id = ulid()) => h.fetch("/v1/auth/refresh", { method: "POST", headers: auth(token), body: JSON.stringify({ request_id }) });
    const logout = (token: string, all: boolean) => h.fetch("/v1/auth/logout", { method: "POST", headers: auth(token), body: JSON.stringify({ all }) });
    const signedIn = async (tokens: Tokens) => (await h.fetch("/v1/auth/session", { headers: auth(tokens.access_token) })).status;

    // Lost before it rotated: the second ask rotates.
    await account.loseAuth(1);
    const first = await refresh(session.refresh_token);
    assert.equal(first.status, 200);
    assert.equal(await account.authAskedSince(), 2);
    const rotated = (await first.json()) as Tokens;
    assert.notEqual(rotated.refresh_token, session.refresh_token);
    assert.equal(await signedIn(rotated), 200);

    // Lost once it rotated: the second ask is its retry, the same credentials, not reuse.
    await account.loseAuth(1, false, true);
    const late = await refresh(rotated.refresh_token);
    assert.equal(late.status, 200);
    assert.equal(await account.authAskedSince(), 2);
    const kept = (await late.json()) as Tokens;
    assert.notEqual(kept.refresh_token, rotated.refresh_token);
    assert.equal(await signedIn(kept), 200, "the family is not revoked");
    const next = await refresh(kept.refresh_token);
    assert.equal(next.status, 200, "what the retry answered is the current credential");
    const current = (await next.json()) as Tokens;

    // Overloaded: not asked again, and a failure (500), never a bad request (400). Lost twice: the same.
    for (const [times, overloaded, asked] of [[1, true, 1], [2, false, 2]] as const) {
      await account.loseAuth(times, overloaded);
      assert.equal((await refresh(current.refresh_token)).status, 500);
      assert.equal(await account.authAskedSince(), asked);
    }
    await account.loseAuth(0);
    assert.equal(await signedIn(current), 200, "nothing rotated or revoked");

    // Ending all sessions is not asked again (a second ask would find its credential revoked); it ends them when asked once more.
    await account.loseAuth(1);
    assert.equal((await logout(current.refresh_token, true)).status, 500);
    assert.equal(await account.authAskedSince(), 1);
    assert.equal(await signedIn(current), 200);

    // Ending one session is asked again.
    await account.loseAuth(1);
    const ended = await logout(current.refresh_token, false);
    assert.equal(ended.status, 200);
    assert.deepEqual(await ended.json(), { revoked: true, scope: "session" });
    assert.equal(await account.authAskedSince(), 2);
    assert.equal(await signedIn(current), 401);

    // Once it ended the session, too.
    const other = await h.login("moved-account");
    await account.loseAuth(1, false, true);
    assert.equal((await logout(other.refresh_token, false)).status, 200);
    assert.equal(await account.authAskedSince(), 2);
    assert.equal(await signedIn(other), 401);

    // A body that is not JSON is still the caller's fault.
    const third = await h.login("moved-account");
    for (const path of ["/v1/auth/refresh", "/v1/auth/logout"]) {
      for (const headers of [auth(third.refresh_token), { authorization: "Bearer " + third.refresh_token, "content-type": "text/plain" }]) {
        const bad = await h.fetch(path, { method: "POST", headers, body: "{not json" });
        assert.equal(bad.status, 400);
        assert.deepEqual(await bad.json(), { error: "invalid_request" });
      }
    }
    assert.equal(await signedIn(third), 200);
  } finally {
    await h.close();
  }
});

test("idempotent account, directory and socket DO calls retry once on transient loss, never on overload or application refusals", async () => {
  const h = await harness();
  try {
    const owner = await h.login("retry-owner");
    const outsider = await h.login("retry-outsider");
    const wsRes = await h.fetch("/v1/workspaces", { method: "POST", headers: auth(owner.access_token), body: JSON.stringify({ name: "Retry WS" }) });
    assert.equal(wsRes.status, 200);
    const { id: ws } = (await wsRes.json()) as { id: string };
    const enrollRes = await h.fetch(`/v1/workspaces/${ws}/enrollments`, { method: "POST", headers: auth(owner.access_token), body: JSON.stringify({ name: "Retry Station" }) });
    assert.equal(enrollRes.status, 200);
    const { token: enrollToken } = (await enrollRes.json()) as { token: string };

    const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const stationId = Buffer.from((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer).toString("hex");
    const sign = async (msg: string) => Buffer.from(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(msg))).toString("hex");
    const enrolled = await h.fetch("/v1/stations/enroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: enrollToken, station: stationId, signature: await sign(`stillfail-station-enroll-v1:${h.origin}:${enrollToken}:${stationId}`) }),
    });
    assert.equal(enrolled.status, 200);

    const account = await h.object("ACCOUNTS", owner.subject);
    const dir = await h.object("DIRECTORY", "primary");
    const stationObj = await h.object("STATIONS", stationId);
    const deviceKey = "aa".repeat(32);

    // 1. Account.live (`liveOf`) retries once on transient loss, never on overload or past 1 retry.
    await account.lose(1);
    assert.equal((await h.fetch("/v1/me", { headers: auth(owner.access_token) })).status, 200);
    assert.equal(await account.askedSince(), 2);
    for (const [times, overloaded, asked] of [[1, true, 1], [2, false, 2]] as const) {
      await account.lose(times, overloaded);
      assert.equal((await h.fetch("/v1/me", { headers: auth(owner.access_token) })).status, 500);
      assert.equal(await account.askedSince(), asked);
    }
    await account.lose(0);

    // 2. GET /v1/workspaces/:id retries once on transient Directory loss; skips overload and 403/404 refusals.
    await dir.loseRead(1);
    assert.equal((await h.fetch(`/v1/workspaces/${ws}`, { headers: auth(owner.access_token) })).status, 200);
    assert.equal(await dir.readAskedSince(), 2);
    for (const [times, overloaded, asked] of [[1, true, 1], [2, false, 2]] as const) {
      await dir.loseRead(times, overloaded);
      assert.equal((await h.fetch(`/v1/workspaces/${ws}`, { headers: auth(owner.access_token) })).status, 500);
      assert.equal(await dir.readAskedSince(), asked);
    }
    await dir.loseRead(0);
    assert.equal((await h.fetch(`/v1/workspaces/${ws}`, { headers: auth(outsider.access_token) })).status, 404);
    assert.equal(await dir.readAskedSince(), 1, "404 outsider refusal must not retry");
    await dir.loseRead(0);
    assert.equal((await h.fetch(`/v1/workspaces/${ulid()}`, { headers: auth(owner.access_token) })).status, 404);
    assert.equal(await dir.readAskedSince(), 1, "404 workspace_not_found refusal must not retry");

    // 3. POST /v1/workspaces/:id/credential retries once on transient Directory loss; skips overload and 404 refusals.
    await dir.loseRead(1);
    const cred = await h.fetch(`/v1/workspaces/${ws}/credential`, { method: "POST", headers: auth(owner.access_token), body: JSON.stringify({ device: deviceKey, kind: "app" }) });
    assert.equal(cred.status, 200);
    const credBody = (await cred.json()) as { credential?: string; relay_token?: string };
    assert.ok(credBody.credential && credBody.relay_token);
    assert.equal(await dir.readAskedSince(), 2);
    await dir.loseRead(1, true);
    assert.equal((await h.fetch(`/v1/workspaces/${ws}/credential`, { method: "POST", headers: auth(owner.access_token), body: JSON.stringify({ device: deviceKey, kind: "app" }) })).status, 500);
    assert.equal(await dir.readAskedSince(), 1);
    await dir.loseRead(0);
    assert.equal((await h.fetch(`/v1/workspaces/${ws}/credential`, { method: "POST", headers: auth(outsider.access_token), body: JSON.stringify({ device: deviceKey, kind: "app" }) })).status, 404);
    assert.equal(await dir.readAskedSince(), 1, "404 credential refusal must not retry");

    // 4. GET /v1/me/personal-lock retries once on transient Account loss; skips overload.
    await account.losePersonLock(1);
    assert.equal((await h.fetch("/v1/me/personal-lock", { headers: auth(owner.access_token) })).status, 200);
    assert.equal(await account.personLockAskedSince(), 2);
    await account.losePersonLock(1, true);
    assert.equal((await h.fetch("/v1/me/personal-lock", { headers: auth(owner.access_token) })).status, 500);
    assert.equal(await account.personLockAskedSince(), 1);
    await account.losePersonLock(0);

    // 5. GET /v1/events retries once on transient Account DO WebSocket upgrade loss; skips overload.
    await account.loseEvents(1);
    const ev = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${owner.access_token}` } });
    assert.equal(ev.status, 101);
    assert.equal(await account.eventsAskedSince(), 2);
    ev.webSocket!.accept();
    ev.webSocket!.close(1000);
    await account.loseEvents(1, true);
    assert.equal((await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${owner.access_token}` } })).status, 500);
    assert.equal(await account.eventsAskedSince(), 1);
    await account.loseEvents(0);

    // 6. GET /v1/stations/connect retries once on transient Station DO WebSocket upgrade loss; skips overload.
    const ts = h.now();
    const connectHeaders = { upgrade: "websocket", "x-stillfail-station": stationId, "x-stillfail-ts": String(ts), "x-stillfail-signature": await sign(`stillfail-station-connect-v1:${h.origin}:${stationId}:${ts}`) };
    await stationObj.loseConnect(1);
    const st = await h.fetch("/v1/stations/connect", { headers: connectHeaders });
    assert.equal(st.status, 101);
    assert.equal(await stationObj.connectAskedSince(), 2);
    st.webSocket!.accept();
    st.webSocket!.close(1000);
    await stationObj.loseConnect(1, true);
    assert.equal((await h.fetch("/v1/stations/connect", { headers: connectHeaders })).status, 500);
    assert.equal(await stationObj.connectAskedSince(), 1);
    await stationObj.loseConnect(0);

    // 7. Deterministic program errors (e.g. TypeError on RPC method mismatch) never retry.
    await dir.loseReadTypeError(1);
    assert.equal((await h.fetch(`/v1/workspaces/${ws}`, { headers: auth(owner.access_token) })).status, 500);
    assert.equal(await dir.readAskedSince(), 1, "deterministic TypeError must not retry");
    await dir.loseRead(0);

    // 8. Late reply loss after Account.live charges slot 120/120: retry succeeds without double-charging; next independent request gets 429.
    const liveQuotaUser = await h.login("live-quota-retry");
    const liveClaims = decodeJwt(liveQuotaUser.access_token) as any;
    const liveAccount = await h.object("ACCOUNTS", liveQuotaUser.subject);
    await liveAccount.spendQuota(liveClaims, 119);
    await liveAccount.lose(1, false, true);
    assert.equal((await h.fetch("/v1/me", { headers: auth(liveQuotaUser.access_token) })).status, 200, "120th request succeeds on late-reply retry");
    assert.equal(await liveAccount.askedSince(), 2);
    await liveAccount.lose(0);
    assert.equal((await h.fetch("/v1/me", { headers: auth(liveQuotaUser.access_token) })).status, 429, "121st independent request is rate-limited");

    // 9. /v1/events failure in Directory.seen AFTER Account.charge consumes slot 120/120: retry succeeds without double-charging; next independent request gets 429.
    const evQuotaUser = await h.login("events-quota-retry");
    const evClaims = decodeJwt(evQuotaUser.access_token) as any;
    const evAccount = await h.object("ACCOUNTS", evQuotaUser.subject);
    await evAccount.spendQuota(evClaims, 119);
    await evAccount.loseEvents(0);
    await evAccount.loseOpened(1);
    const evRetry = await h.fetch("/v1/events", { headers: { upgrade: "websocket", "sec-websocket-protocol": `stillfail-events, stillfail-token.${evQuotaUser.access_token}` } });
    assert.equal(evRetry.status, 101, "120th events upgrade succeeds when Directory.seen drops once after charge");
    assert.equal(await evAccount.eventsAskedSince(), 2);
    assert.equal(await evAccount.openedAskedSince(), 2);
    evRetry.webSocket!.accept();
    evRetry.webSocket!.close(1000);
    await evAccount.loseOpened(0);
    assert.equal((await h.fetch("/v1/me", { headers: auth(evQuotaUser.access_token) })).status, 429, "121st independent request after events retry is rate-limited");

    // 10. Cross-minute boundary retry: request charges slot 120/120 in minute M, clock rolls into minute M+1 before retry;
    //     retry succeeds without consuming a slot in minute M+1, all 120 new independent requests in M+1 succeed, 121st gets 429.
    const crossUser = await h.login("cross-minute-quota-retry");
    const crossClaims = decodeJwt(crossUser.access_token) as any;
    const crossAccount = await h.object("ACCOUNTS", crossUser.subject);
    assert.equal(await crossAccount.spendQuota(crossClaims, 119), 119);
    await crossAccount.lose(1, false, true, 60_000);
    assert.equal((await h.fetch("/v1/me", { headers: auth(crossUser.access_token) })).status, 200, "cross-minute retry succeeds");
    assert.equal(await crossAccount.askedSince(), 2);
    await crossAccount.lose(0);
    assert.equal(await crossAccount.spendQuota(crossClaims, 119), 119, "first 119 new independent requests in M+1 succeed");
    assert.equal((await h.fetch("/v1/me", { headers: auth(crossUser.access_token) })).status, 200, "120th new independent request in M+1 succeeds");
    assert.equal((await h.fetch("/v1/me", { headers: auth(crossUser.access_token) })).status, 429, "121st new independent request in M+1 is rate-limited");
  } finally {
    await h.close();
  }
});
