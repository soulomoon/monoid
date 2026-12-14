// FB-146: a borrowed subscription whose host answered that its login runs out soon and could not be renewed for now
// is told as that (the host online), never as the host maybe offline; and an Antigravity CLI sign-in whose refresh
// token Google refused is known on its host as a login over (LOGIN_OVER), so its borrowers fall over and say to sign in
// again, though `agy models` says the same "Please sign in" for that and for a network it could not reach.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { checkConfig } from "../src/accounts/check.ts";
import { ProfileLoginOver, ShareNotLent } from "../src/accounts/console.ts";
import { AGY_RENEW_REFUSED, agyRefusalIn, agyRenew, agyToken, geminiDir } from "../src/agents/agy.ts";
import { Cloud } from "../src/cloud/state.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Sharing } from "../src/share/index.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const dirs: string[] = [];
const made: Sharing[] = [];
after(async () => {
  await Promise.all(made.map((s) => s.close()));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

// What `agy` 1.5.18 logs as `agy models` renews a sign-in marked run out (seen 2026-12-11): its refresh token refused
// by Google, and Google not reached.
const REFUSED_LOG = [
  'I1211 18:22:17.444577     339 keyring.go:60] keyringAuth: loaded token, expiry=2026-12-11 10:00:00 +0000 UTC expired=true',
  'W1211 18:22:18.454419     339 browser.go:405] token refresh failed: oauth2: "invalid_grant" "Bad Request"',
  'I1211 18:22:18.454480     339 keyring.go:73] keyringAuth: saved token invalid: oauth2: "invalid_grant" "Bad Request"',
].join("\n");
const UNREACHED_LOG = [
  'I1211 18:22:24.832829     325 keyring.go:60] keyringAuth: loaded token, expiry=2026-12-11 10:00:00 +0000 UTC expired=true',
  'W1211 18:22:24.833164     325 browser.go:403] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": dial tcp: connection refused',
  'W1211 18:22:24.833187     325 keyring.go:71] keyringAuth: token validation failed due to network error (token may still be valid): Post "https://oauth2.googleapis.com/token": dial tcp: connection refused',
].join("\n");

test("agyRefusalIn: a refresh token Google refused is read from agy's log; a network not reached is not that", () => {
  assert.equal(agyRefusalIn(REFUSED_LOG), 'oauth2: "invalid_grant" "Bad Request"');
  assert.equal(agyRefusalIn(UNREACHED_LOG), null);
  assert.equal(agyRefusalIn(""), null);
});

/// An `agy` that, asked `models`, logs `log` where its `--gemini-dir` says and fails as 1.5.18 does.
function fakeAgy(log: string): string {
  const bin = tmp("agy-fake-");
  const logFile = join(bin, "said.log");
  writeFileSync(logFile, log);
  const script = join(bin, "agy");
  writeFileSync(script, `#!/bin/sh\nmkdir -p "$ANTIGRAVITY_GEMINI_DIR/antigravity-cli/log"\ncp "${logFile}" "$ANTIGRAVITY_GEMINI_DIR/antigravity-cli/log/cli-20261211_182217.log"\necho "Fetching available models..." >&2\necho "Error: Please sign in to view available models. Launch the CLI without arguments to sign in." >&2\nexit 1\n`);
  chmodSync(script, 0o755);
  return script;
}

const signIn = (access: string, minutes: number, refresh = "refresh-here") => JSON.stringify({ token: { access_token: access, token_type: "Bearer", refresh_token: refresh, expiry: new Date(Date.now() + minutes * 60_000).toISOString(), expires_in: 3599 }, auth_method: "consumer", id_token_email: "lin@example.com" });

test("agyRenew: a refresh token refused says the renewal was refused (a login over); a network not reached says agy's own words", { skip: process.platform === "win32" ? "a POSIX shell fake of agy" : false }, async () => {
  const home = tmp("agy-home-");
  mkdirSync(join(geminiDir(home), "antigravity-cli"), { recursive: true });
  writeFileSync(agyToken(home), signIn("old", 10));
  await assert.rejects(agyRenew(home, fakeAgy(REFUSED_LOG)), (e: Error) => e.message === `${AGY_RENEW_REFUSED}oauth2: "invalid_grant" "Bad Request"`);
  assert.equal(JSON.parse(readFileSync(agyToken(home), "utf8")).token.access_token, "old", "a failed renewal leaves the sign-in as it was");
  await assert.rejects(agyRenew(home, fakeAgy(UNREACHED_LOG)), (e: Error) => !e.message.includes(AGY_RENEW_REFUSED) && /Please sign in/.test(e.message));
});

/// Two stations of one workspace: A hosts an Antigravity CLI subscription (its renewal `renew`), B borrows it.
async function pair(renew: (home: string) => Promise<void>) {
  const peers = [{ id: A, name: "studio" }, { id: B, name: "mini" }];
  const cloudFor = (station: string) => Object.defineProperties(Object.create(Cloud.prototype), Object.getOwnPropertyDescriptors({
    peersCurrent: true,
    lock: null,
    get state() {
      return { station, workspace: "w", workspace_name: "w", peers, revocations: [], joined: [] } as any;
    },
    listen: () => () => {},
  })) as any;
  const stations = new Map<string, { sharing: Sharing; data: string; config: ConfigFile }>();
  const unavailable: [string, boolean | undefined][] = [];
  const expired: string[] = [];
  const make = (id: string, profiles: any[], extra: object) => {
    const data = tmp("share-fb146-");
    writeFileSync(join(data, "config.json"), JSON.stringify({ profiles }));
    const config = new ConfigFile(data);
    config.check = checkConfig;
    mkdirSync(join(data, "agent", "skills"), { recursive: true });
    const sharing = new Sharing({
      data, config, cloud: cloudFor(id),
      ask: async (to, _ws, request) => {
        const other = stations.get(to);
        if (!other) throw new Error("peer unavailable");
        return other.sharing.handle(id, request, "w");
      },
      agentHome: () => join(data, "agent"),
      env: {},
      claudeToken: async () => ({ token: "t", expiresAt: Date.now() + 2 * 3600_000 }),
      codexRenewRunning: async () => false,
      status: async () => ({ check: { state: "ok", detail: "", models: null, checkedAt: 1 }, quota: null }),
      changed: () => {},
      ...extra,
    });
    made.push(sharing);
    stations.set(id, { sharing, data, config });
    return { sharing, data, config };
  };
  const AGY = { id: "gem", name: "Google AI Pro", runtime: "agy", access: { kind: "subscription" }, home: "homes/gem", env: {} };
  const a = make(A, [AGY], { agyRenew: renew });
  const b = make(B, [], { borrowUnavailable: (id: string, notRenewed?: boolean) => unavailable.push([id, notRenewed]), loginExpired: (id: string) => expired.push(id) });
  const hostHome = join(a.data, "homes", "gem");
  mkdirSync(join(hostHome, "agy", ".gemini", "antigravity-cli"), { recursive: true });
  await a.sharing.shareProfile("gem", true, null);
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all([a.sharing.reconcile(), b.sharing.reconcile()]);
  }
  const copy = b.config.raw().profiles[0];
  assert.equal(copy?.runtime, "agy");
  return { a, b, hostHome, copy: { ...copy, home: join(b.data, copy.home) }, unavailable, expired, drop: () => stations.delete(A) };
}

test("a host that answers its Antigravity CLI sign-in runs out soon and cannot be renewed now: told as that, the host not marked unreachable", async () => {
  const { b, hostHome, copy, unavailable } = await pair(async () => {
    throw new Error("Command failed: agy models\nError: Please sign in to view available models.");
  });
  writeFileSync(agyToken(hostHome), signIn("closer", 20));
  let thrown: unknown;
  await b.sharing.lendAgy(copy).catch((e) => (thrown = e));
  assert.ok(thrown instanceof ShareNotLent, "a session falls over as for any login not lent");
  assert.deepEqual((thrown as ShareNotLent).code, { key: "station.share.notRenewed" });
  assert.doesNotMatch((thrown as Error).message, /可能已离线|may be offline/);
  assert.equal(b.sharing.isHostUnreachable(copy), false, "the host answered: it is not one that did not");
  assert.deepEqual(unavailable, [[copy.id, true]]);
});

test("a host whose Antigravity CLI refresh token Google refused says its login is over: the borrower is told to sign in again, not that the host may be offline", async () => {
  const { b, hostHome, copy, expired } = await pair(async () => {
    throw new Error(`${AGY_RENEW_REFUSED}oauth2: "invalid_grant" "Bad Request"`);
  });
  writeFileSync(agyToken(hostHome), signIn("closer", 20));
  await assert.rejects(b.sharing.lendAgy(copy), (e) => e instanceof ProfileLoginOver);
  assert.deepEqual(expired, [copy.id]);
  assert.equal(b.sharing.isHostUnreachable(copy), false);
});

test("a host that does not answer is still said maybe offline and marked unreachable", async () => {
  const { b, copy, unavailable, drop } = await pair(async () => {});
  drop();
  let thrown: unknown;
  await b.sharing.lendAgy(copy).catch((e) => (thrown = e));
  assert.ok(thrown instanceof ShareNotLent);
  assert.deepEqual((thrown as ShareNotLent).code, { key: "station.share.notLent" });
  assert.equal(b.sharing.isHostUnreachable(copy), true);
  assert.deepEqual(unavailable, [[copy.id, false]]);
});
