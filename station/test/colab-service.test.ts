import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  COLAB_AUTH_FILE,
  COLAB_REQUIRED_SCOPE,
  COLAB_SCOPES,
  COLAB_SERVICE_ID,
  COLAB_XSSI_PREFIX,
  type ColabUrls,
  colabAuthorizeUrl,
  colabCallbackCode,
  colabCodeOf,
  colabMachineRate,
  colabMachines,
  colabPoolActive,
  colabPoolHeld,
  colabQuotaWithPool,
  colabPoolVms,
  colabQuotaSeen,
  ensureColabToken,
  exchangeColabCode,
  fetchCcuInfo,
  generateColabPkce,
  makeColabServiceAdapter,
  readColabAuth,
  writeColabAuth,
} from "../src/accounts/colab.ts";
import { checkConfig } from "../src/accounts/check.ts";
import { makeAccounts } from "../src/accounts/index.ts";
import type { QuotaMachine } from "../src/accounts/profiles.ts";
import { LoginManager } from "../src/accounts/login.ts";
import { builtInServices, defaultServiceShareRefusal } from "../src/accounts/services.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { shareRefusal, signInFiles } from "../src/share/index.ts";
import { PROFILE_SERVICES_HEADER, RUNTIMES_HEADER, runtimeCompatible } from "../src/api/runtime-compat.ts";
import { RUNTIME_KINDS } from "../src/agents/runtime.ts";
import { json, type Request } from "../src/api/request.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { Store } from "../src/store/store.ts";

type MockState = {
  tokenStatus: number;
  tokenBody: Record<string, unknown>;
  refreshStatus: number;
  refreshBody: Record<string, unknown>;
  userinfoEmail: string;
  ccuResponses: Array<{ status: number; body: string }>;
  tokenCalls: Array<Record<string, string>>;
  ccuCalls: Array<{ auth: string | undefined; agent: string | undefined }>;
  assignmentsResponse: { status: number; body: string };
  assignmentsCalls: Array<{ auth: string | undefined; agent: string | undefined; authuser: string | null }>;
};

async function startMockColabServer(state: MockState): Promise<{ urls: ColabUrls; close: () => Promise<void> }> {
  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    });

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/token") {
      const form = Object.fromEntries(new URLSearchParams(await readBody(req)).entries());
      state.tokenCalls.push(form);
      if (form.grant_type === "refresh_token") {
        res.writeHead(state.refreshStatus, { "content-type": "application/json" });
        res.end(JSON.stringify(state.refreshBody));
        return;
      }
      res.writeHead(state.tokenStatus, { "content-type": "application/json" });
      res.end(JSON.stringify(state.tokenBody));
      return;
    }
    if (req.method === "GET" && url.pathname === "/userinfo") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ email: state.userinfoEmail }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/tun/m/ccu-info") {
      state.ccuCalls.push({
        auth: req.headers.authorization,
        agent: typeof req.headers["x-colab-client-agent"] === "string" ? req.headers["x-colab-client-agent"] : undefined,
      });
      const next = state.ccuResponses.length > 1 ? state.ccuResponses.shift()! : state.ccuResponses[0]!;
      res.writeHead(next.status, { "content-type": "application/json" });
      res.end(next.body);
      return;
    }
    if (req.method === "GET" && url.pathname === "/tun/m/assignments") {
      state.assignmentsCalls.push({
        auth: req.headers.authorization,
        agent: typeof req.headers["x-colab-client-agent"] === "string" ? req.headers["x-colab-client-agent"] : undefined,
        authuser: url.searchParams.get("authuser"),
      });
      res.writeHead(state.assignmentsResponse.status, { "content-type": "application/json" });
      res.end(state.assignmentsResponse.body);
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    urls: {
      authUri: `${base}/oauth2/auth`,
      tokenUri: `${base}/token`,
      userinfoUri: `${base}/userinfo`,
      colabDomain: base,
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function defaultMockState(): MockState {
  return {
    tokenStatus: 200,
    tokenBody: {
      access_token: "ya29.initial-token",
      refresh_token: "1//refresh-token",
      expires_in: 3600,
      scope: COLAB_SCOPES.join(" "),
    },
    refreshStatus: 200,
    refreshBody: {
      access_token: "ya29.refreshed-token",
      expires_in: 3600,
      scope: COLAB_SCOPES.join(" "),
    },
    userinfoEmail: "colab-user@example.com",
    ccuResponses: [
      {
        status: 200,
        body: `${COLAB_XSSI_PREFIX}${JSON.stringify({
          currentBalance: 2500.0,
          consumptionRateHourly: 10.05,
          assignmentsCount: 1,
        })}`,
      },
    ],
    tokenCalls: [],
    ccuCalls: [],
    assignmentsResponse: { status: 404, body: "not found" },
    assignmentsCalls: [],
  };
}

const PROXY_TOKEN = "proxy-token-never-kept";
const ccuBody = (assignmentsCount: number, consumptionRateHourly: number | null = assignmentsCount * 1.76) =>
  `${COLAB_XSSI_PREFIX}${JSON.stringify({ currentBalance: 12.5, ...(consumptionRateHourly !== null ? { consumptionRateHourly } : {}), assignmentsCount })}`;
const listBody = (...assignments: unknown[]) => `${COLAB_XSSI_PREFIX}${JSON.stringify({ assignments })}`;
const assignment = (endpoint: string, accelerator: string, machineShape: number) => ({
  endpoint,
  variant: 1,
  machineShape,
  accelerator,
  runtimeProxyInfo: { token: PROXY_TOKEN, tokenExpiresInSeconds: 3600, url: "https://proxy.example.com/" },
});

describe("Google Colab service profile adapter", () => {
  test("PKCE authorize URL, code extraction, and station-browser callback capture", () => {
    const pkce = generateColabPkce();
    assert.ok(pkce.state.length >= 24);
    assert.ok(pkce.codeVerifier.length >= 32);
    assert.ok(pkce.codeChallenge.length >= 32);

    const authUrl = colabAuthorizeUrl(
      { authUri: "https://accounts.google.com/o/oauth2/auth", tokenUri: "", userinfoUri: "", colabDomain: "" },
      pkce.state,
      pkce.codeChallenge,
      "gpu@example.com",
    );
    const parsed = new URL(authUrl);
    assert.equal(parsed.searchParams.get("response_type"), "code");
    assert.equal(parsed.searchParams.get("access_type"), "offline");
    assert.equal(parsed.searchParams.get("prompt"), "consent");
    assert.equal(parsed.searchParams.get("token_usage"), "remote");
    assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
    assert.equal(parsed.searchParams.get("code_challenge"), pkce.codeChallenge);
    assert.equal(parsed.searchParams.get("state"), pkce.state);
    assert.equal(parsed.searchParams.get("login_hint"), "gpu@example.com");
    assert.ok((parsed.searchParams.get("scope") ?? "").includes(COLAB_REQUIRED_SCOPE));

    // Direct code & full callback URL extraction
    assert.equal(colabCodeOf("4/0A-direct-code", pkce.state, "en"), "4/0A-direct-code");
    assert.equal(
      colabCodeOf(`https://sdk.cloud.google.com/applicationdefaultauthcode.html?code=4/0A-url-code&state=${encodeURIComponent(pkce.state)}`, pkce.state, "en"),
      "4/0A-url-code",
    );
    assert.throws(
      () => colabCodeOf("https://sdk.cloud.google.com/applicationdefaultauthcode.html?code=4/0A-url-code&state=wrong", pkce.state, "en"),
      /match/i,
    );

    // Station browser callback capture
    assert.equal(
      colabCallbackCode(`https://sdk.cloud.google.com/applicationdefaultauthcode.html?code=4/0A-auto&state=${encodeURIComponent(pkce.state)}`, pkce.state),
      "4/0A-auto",
    );
    assert.equal(colabCallbackCode("https://accounts.google.com/signin", pkce.state), null);
    assert.equal(colabCallbackCode("https://sdk.cloud.google.com/applicationdefaultauthcode.html?code=4/0A-auto&state=other", pkce.state), null);
  });

  test("exchangeColabCode rejects partial scope missing colaboratory", async () => {
    const state = defaultMockState();
    state.tokenBody.scope = "openid https://www.googleapis.com/auth/userinfo.email";
    const mock = await startMockColabServer(state);
    try {
      await assert.rejects(
        () => exchangeColabCode(mock.urls, "code-1", "verifier-1", "en", 1_700_000_000_000),
        /Google Colab permission was not granted/i,
      );
    } finally {
      await mock.close();
    }
  });

  test("token refresh, invalid_grant signedOut, and ccu-info XSSI stripping + 401 retry", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stillfail-colab-"));
    const state = defaultMockState();
    const mock = await startMockColabServer(state);
    try {
      const auth = await exchangeColabCode(mock.urls, "code-ok", "verifier-ok", "zh", 1_700_000_000_000);
      assert.equal(auth.email, "colab-user@example.com");
      await writeColabAuth(dir, auth);
      const st = await stat(join(dir, COLAB_AUTH_FILE));
      if (process.platform !== "win32") assert.equal(st.mode & 0o777, 0o600);

      // Near expiry triggers refresh and persists new token
      const refreshed = await ensureColabToken(dir, mock.urls, 1_700_003_590_000);
      assert.equal(refreshed.ok, true);
      if (refreshed.ok) assert.equal(refreshed.token, "ya29.refreshed-token");
      const saved = await readColabAuth(dir);
      assert.equal(saved?.token, "ya29.refreshed-token");

      // Direct ccu-info call strips XSSI prefix and sends X-Colab-Client-Agent
      const ccu = await fetchCcuInfo(mock.urls, "ya29.refreshed-token");
      assert.equal(ccu.ok, true);
      if (ccu.ok) {
        assert.equal(ccu.info.currentBalance, 2500);
        assert.equal(ccu.info.consumptionRateHourly, 10.05);
        assert.equal(ccu.info.assignmentsCount, 1);
      }
      assert.equal(state.ccuCalls[0]?.agent, "colab-cli");

      // Adapter quota retries once on 401 then succeeds
      state.ccuResponses = [
        { status: 401, body: "unauthorized" },
        {
          status: 200,
          body: `${COLAB_XSSI_PREFIX}${JSON.stringify({
            currentBalance: 2489.95,
            consumptionRateHourly: 10.05,
            assignmentsCount: 1,
          })}`,
        },
      ];
      const adapter = makeColabServiceAdapter(mock.urls);
      const profile = hubConfig(
        { profiles: [{ id: "colab-1", home: dir, access: { kind: "service", service: COLAB_SERVICE_ID } }] },
        dir,
      ).profiles[0]!;
      const q = await adapter.quota(profile, { env: {}, lang: "zh" });
      assert.equal(q.state, "ok");
      assert.deepEqual(q.windows, []);
      assert.deepEqual(q.credits, { hasCredits: true, unlimited: false, balance: "2489.95 CU" });
      assert.equal(q.detail, "1 台运行中 · 10.05 CU/h");

      // invalid_grant marks signedOut
      state.refreshStatus = 400;
      state.refreshBody = { error: "invalid_grant", error_description: "Token has been expired or revoked." };
      state.ccuResponses = [{ status: 401, body: "unauthorized" }];
      const expired = await adapter.quota(profile, { env: {}, lang: "en" });
      assert.equal(expired.state, "unavailable");
      assert.equal(expired.signedOut, true);
      const checkedExpired = await adapter.check(profile, { env: {}, lang: "en" });
      assert.equal(checkedExpired.state, "login");
    } finally {
      await mock.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("quota lists the account's machines, matched to this station's pool, never its proxy token", async () => {
    const data = await mkdtemp(join(tmpdir(), "stillfail-colab-machines-"));
    const home = join(data, "homes", "colab-1");
    const state = defaultMockState();
    const mock = await startMockColabServer(state);
    try {
      await mkdir(home, { recursive: true });
      await writeColabAuth(home, {
        token: "ya29.live-token",
        refresh_token: "1//refresh-token",
        token_uri: mock.urls.tokenUri,
        client_id: "client",
        client_secret: "secret",
        scopes: [...COLAB_SCOPES],
        expiry: null,
        email: "lin@example.com",
      });
      // The pool (colab-sandbox.mjs): t4-0a1b2c3d and l4-0e0f1011 this profile's, g4-22334455 another profile's,
      // c-55667788 this profile's with no start time; the CLI's records name each VM's endpoint.
      const pool = join(data, "colab");
      await mkdir(join(pool, "vms"), { recursive: true });
      await writeFile(join(pool, "state.json"), JSON.stringify({
        vms: {
          "t4-0a1b2c3d": { account: "colab-1", gpu: "T4", state: "ready", holder: 4242, chat: "s-train", used: 1, started: 1_700_000_000_000 },
          "l4-0e0f1011": { account: "colab-1", gpu: "L4", state: "ready", holder: null, chat: "s-eval", used: 1, started: 1_700_000_300_000 },
          "g4-22334455": { account: "colab-2", gpu: "G4", state: "ready", holder: null, chat: "s-other", used: 1, started: 1_700_000_000_000 },
          "c-55667788": { account: "colab-1", gpu: "T4", state: "ready", holder: null, chat: "s-cpu", used: 1 },
          "../escape": { account: "colab-1", gpu: "T4", state: "ready", holder: 4242, started: 1_700_000_000_000 },
        },
        queue: [],
        refused: {},
      }));
      const record = (vm: string, endpoint: string) => JSON.stringify({ [vm]: { name: vm, token: PROXY_TOKEN, url: "https://proxy.example.com/", endpoint } });
      await writeFile(join(pool, "vms", "t4-0a1b2c3d.json"), record("t4-0a1b2c3d", "gpu-t4-s-aaaa"));
      await writeFile(join(pool, "vms", "l4-0e0f1011.json"), record("l4-0e0f1011", "gpu-l4-s-bbbb"));
      await writeFile(join(pool, "vms", "g4-22334455.json"), record("g4-22334455", "gpu-g4-s-cccc"));
      await writeFile(join(pool, "vms", "c-55667788.json"), record("c-55667788", "cpu-s-dddd"));

      const adapter = makeColabServiceAdapter(mock.urls);
      const profile = hubConfig({ profiles: [{ id: "colab-1", home, access: { kind: "service", service: COLAB_SERVICE_ID } }] }, data).profiles[0]!;

      // Read: each listed machine, the pool's own matched by endpoint (another profile's VM is not this one's, one with
      // no start time is matched to nothing); of mixed kinds, so none has a rate.
      state.ccuResponses = [{ status: 200, body: ccuBody(4) }];
      state.assignmentsResponse = {
        status: 200,
        body: `${COLAB_XSSI_PREFIX}${JSON.stringify({
          assignments: [
            assignment("gpu-t4-s-aaaa", "T4", 0),
            assignment("gpu-l4-s-bbbb", "L4", 1),
            assignment("gpu-g4-s-cccc", "G4", 0),
            assignment("cpu-s-dddd", "NONE", 1),
          ],
        })}`,
      };
      const q = await adapter.quota(profile, { env: {}, lang: "zh", data });
      assert.equal(q.state, "ok");
      assert.equal(q.detail, "4 台运行中 · 7.04 CU/h");
      assert.deepEqual(q.credits, { hasCredits: true, unlimited: false, balance: "12.50 CU" });
      assert.deepEqual(q.machines, [
        { id: "gpu-t4-s-aaaa", gpu: "T4", highRam: false, pool: { startedAt: 1_700_000_000_000 } },
        { id: "gpu-l4-s-bbbb", gpu: "L4", highRam: true, pool: { startedAt: 1_700_000_300_000 } },
        { id: "gpu-g4-s-cccc", gpu: "G4", highRam: false },
        { id: "cpu-s-dddd", gpu: null, highRam: true },
      ]);
      assert.equal(JSON.stringify(q).includes(PROXY_TOKEN), false);
      assert.equal(JSON.stringify(q).includes("busy"), false);
      assert.deepEqual(state.assignmentsCalls.at(-1), { auth: "Bearer ya29.live-token", agent: "colab-cli", authuser: "0" });

      // Without the station's data directory the list is still sent, matched to nothing.
      const bare = await adapter.quota(profile, { env: {}, lang: "en" });
      assert.deepEqual(bare.machines?.map((m) => m.pool), [undefined, undefined, undefined, undefined]);

      // A list that fails (non-2xx, bad JSON, no array) leaves the quota ok as before, without machines.
      for (const failed of [{ status: 500, body: "oops" }, { status: 200, body: `${COLAB_XSSI_PREFIX}{not json` }, { status: 200, body: "{}" }]) {
        state.assignmentsResponse = failed;
        const kept = await adapter.quota(profile, { env: {}, lang: "zh", data });
        assert.equal(kept.state, "ok");
        assert.equal(kept.detail, "4 台运行中 · 7.04 CU/h");
        assert.deepEqual(kept.credits, { hasCredits: true, unlimited: false, balance: "12.50 CU" });
        assert.equal("machines" in kept, false);
      }

      // Colab says it runs none: its list is not asked for.
      const asked = state.assignmentsCalls.length;
      state.ccuResponses = [{ status: 200, body: ccuBody(0) }];
      state.assignmentsResponse = { status: 200, body: JSON.stringify({ assignments: [assignment("gpu-t4-s-aaaa", "T4", 0)] }) };
      const idle = await adapter.quota(profile, { env: {}, lang: "zh", data });
      assert.equal(idle.state, "ok");
      assert.equal(idle.detail, null);
      assert.equal("machines" in idle, false);
      assert.equal(state.assignmentsCalls.length, asked);

      // Machines all of one kind, and every one the total counts: each takes its share, in hundredths.
      state.ccuResponses = [{ status: 200, body: ccuBody(1, 1.76) }];
      state.assignmentsResponse = { status: 200, body: listBody(assignment("gpu-t4-s-aaaa", "T4", 0)) };
      assert.deepEqual((await adapter.quota(profile, { env: {}, lang: "zh", data })).machines, [
        { id: "gpu-t4-s-aaaa", gpu: "T4", highRam: false, rateHourly: 1.76, pool: { startedAt: 1_700_000_000_000 } },
      ]);
      const threeT4 = listBody(assignment("gpu-t4-s-aaaa", "T4", 0), assignment("gpu-t4-s-x2", "T4", 0), assignment("gpu-t4-s-x3", "T4", 0));
      state.ccuResponses = [{ status: 200, body: ccuBody(3, 5.29) }];
      state.assignmentsResponse = { status: 200, body: threeT4 };
      const three = await adapter.quota(profile, { env: {}, lang: "zh", data });
      assert.deepEqual(three.machines?.map((m) => m.rateHourly), [1.76, 1.76, 1.76]);
      assert.equal(three.detail, "3 台运行中 · 5.29 CU/h");
      // The total counts machines the list does not hold (or the other way round): no share is told.
      state.ccuResponses = [{ status: 200, body: ccuBody(4, 7.04) }];
      assert.deepEqual((await adapter.quota(profile, { env: {}, lang: "zh", data })).machines?.map((m) => m.rateHourly), [undefined, undefined, undefined]);
      // No total, or none above zero: none either.
      for (const total of [0, null]) {
        state.ccuResponses = [{ status: 200, body: ccuBody(3, total) }];
        assert.deepEqual((await adapter.quota(profile, { env: {}, lang: "zh", data })).machines?.map((m) => m.rateHourly), [undefined, undefined, undefined]);
      }

      // At most 32 machines.
      state.ccuResponses = [{ status: 200, body: ccuBody(40) }];
      state.assignmentsResponse = { status: 200, body: JSON.stringify({ assignments: Array.from({ length: 40 }, (_, i) => assignment(`gpu-t4-s-${i}`, "T4", 0)) }) };
      assert.equal((await adapter.quota(profile, { env: {}, lang: "zh", data })).machines?.length, 32);
    } finally {
      await mock.close();
      await rm(data, { recursive: true, force: true });
    }
  });

  test("the pool's VMs are read by account, unreadable records skipped", async () => {
    const pool = await mkdtemp(join(tmpdir(), "stillfail-colab-pool-"));
    try {
      assert.equal((await colabPoolVms(pool, "colab-1")).size, 0);
      await mkdir(join(pool, "vms"));
      await writeFile(join(pool, "state.json"), JSON.stringify({
        vms: {
          "t4-01": { account: "colab-1", started: 1_700_000_000_000 },
          "t4-02": { account: "colab-1", started: 1_700_000_060_000 },
          "t4-03": { account: "colab-1", started: 1_700_000_000_000 },
          "t4-04": { account: "colab-1", started: "soon" },
          "t4-05": { account: "colab-1", started: 0 },
        },
      }));
      await writeFile(join(pool, "vms", "t4-01.json"), JSON.stringify({ "t4-01": { endpoint: "gpu-t4-s-1" } }));
      await writeFile(join(pool, "vms", "t4-02.json"), JSON.stringify({ "t4-02": { endpoint: "gpu-t4-s-2" } }));
      await writeFile(join(pool, "vms", "t4-03.json"), "{broken");
      await writeFile(join(pool, "vms", "t4-04.json"), JSON.stringify({ "t4-04": { endpoint: "gpu-t4-s-4" } }));
      await writeFile(join(pool, "vms", "t4-05.json"), JSON.stringify({ "t4-05": { endpoint: "gpu-t4-s-5" } }));
      const vms = await colabPoolVms(pool, "colab-1");
      assert.deepEqual([...vms.entries()], [["gpu-t4-s-1", 1_700_000_000_000], ["gpu-t4-s-2", 1_700_000_060_000]]);
      assert.equal((await colabPoolVms(pool, "colab-2")).size, 0);
      await writeFile(join(pool, "state.json"), "not json");
      assert.equal((await colabPoolVms(pool, "colab-1")).size, 0);
      assert.deepEqual(colabMachines([{ endpoint: "tpu-s-1", accelerator: "V6E1", machineShape: 0 }], new Map()), [{ id: "tpu-s-1", gpu: "V6E1", highRam: false }]);
      // A share is told only of one kind (GPU and high RAM alike; no accelerator, "" or NONE, is one kind).
      const vm = (accelerator: string, machineShape: number) => ({ endpoint: "e", accelerator, machineShape });
      assert.equal(colabMachineRate([vm("L4", 1), vm("L4", 1)], 2, 9.5), 4.75);
      assert.equal(colabMachineRate([vm("NONE", 0), vm("", 0)], 2, 0.16), 0.08);
      assert.equal(JSON.stringify(colabMachineRate([vm("T4", 0)], 1, 3)), "3");
      assert.equal(JSON.stringify(colabMachineRate([vm("T4", 0)], 1, 1.5)), "1.5");
      assert.equal(colabMachineRate([vm("T4", 0), vm("T4", 1)], 2, 3.52), undefined);
      assert.equal(colabMachineRate([], 0, 1), undefined);
      assert.equal(colabMachineRate([vm("T4", 0)], 1, Number.NaN), undefined);
    } finally {
      await rm(pool, { recursive: true, force: true });
    }
  });

  test("the pool's VMs a chat's task holds: a live holder, a chat and its workspace written with it", async () => {
    const pool = await mkdtemp(join(tmpdir(), "stillfail-colab-held-"));
    try {
      await mkdir(join(pool, "vms"));
      const vm = (holder: unknown, chat: unknown, ws?: unknown) => ({ account: "colab-1", started: 1, holder, chat, ...(ws === undefined ? {} : { ws }) });
      await writeFile(join(pool, "state.json"), JSON.stringify({
        vms: {
          "g4-01": vm(101, "chat:c-1", "ws-a"),
          "g4-02": vm(102, `${"a".repeat(64)}:chat:c-2`, ""),
          "g4-03": vm(103, "chat:c-3", "ws-a"),
          "g4-04": vm(null, "chat:c-4", "ws-a"),
          "g4-05": vm(105, "chat:c-5"),
          "g4-06": vm(106, "", "ws-a"),
          "g4-07": { ...vm(107, "chat:c-7", "ws-a"), account: "colab-2" },
        },
      }));
      for (let i = 1; i <= 7; i++) await writeFile(join(pool, "vms", `g4-0${i}.json`), JSON.stringify({ [`g4-0${i}`]: { endpoint: `gpu-g4-s-${i}` } }));
      // (103's process has ended; 104 is held by none; 105 was taken by a pool from before workspaces were written)
      const held = await colabPoolHeld(pool, "colab-1", (pid) => pid !== 103);
      assert.deepEqual([...held.entries()], [
        ["gpu-g4-s-1", { chat: "chat:c-1", ws: "ws-a" }],
        ["gpu-g4-s-2", { chat: `${"a".repeat(64)}:chat:c-2`, ws: "" }],
      ]);

      // Told only where the viewer sees the chat's workspace: another station's chat by that station and its key.
      const machine = (id: string): QuotaMachine => ({ id, gpu: "G4", highRam: false, pool: { startedAt: 1 } });
      const quota = { state: "ok", windows: [], detail: null, checkedAt: 2, machines: [machine("gpu-g4-s-1"), machine("gpu-g4-s-2"), { id: "gpu-g4-s-9", gpu: "G4", highRam: false }] as QuotaMachine[] };
      const seenA = colabQuotaSeen(quota, held, (ws) => ws === "ws-a");
      assert.deepEqual(seenA.machines!.map((m) => m.pool?.chat ?? null), [{ session: "chat:c-1" }, null, null]);
      const seenHome = colabQuotaSeen(quota, held, (ws) => ws === null);
      assert.deepEqual(seenHome.machines!.map((m) => m.pool?.chat ?? null), [null, { station: "a".repeat(64), session: "chat:c-2" }, null]);
      // (another workspace's viewer is told the quota as it was, the very object: nothing of the chat at all)
      assert.equal(colabQuotaSeen(quota, held, (ws) => ws === "ws-b"), quota);
      assert.equal(JSON.stringify(quota).includes("chat"), false);
    } finally {
      await rm(pool, { recursive: true, force: true });
    }
  });

  test("an account's page tells a Colab machine's chat to a viewer of that chat's workspace alone, never another's", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stillfail-colab-seen-"));
    const store = Store.open(join(dir, "stillfail.db"));
    const config = new ConfigFile(dir);
    await config.updateSoon((raw) => {
      // (named a Colab account by its access alone, as a sign-in writes it)
      raw.profiles = [{ id: "colab-1", name: "colab-1", home: join(dir, "homes", "colab-1"), access: { kind: "service", service: COLAB_SERVICE_ID } }];
      raw.connects = [];
    });
    const accounts = makeAccounts({
      data: dir,
      store,
      config,
      services: builtInServices(),
      machine: null,
      checkOnStart: false,
      workspaces: () => ["ws-home", "ws-other"],
      quota: async () => ({ state: "ok", windows: [], detail: null, checkedAt: 0, machines: [{ id: "gpu-g4-s-1", gpu: "G4", highRam: false, pool: { startedAt: 1 } }] }),
    });
    accounts.start();
    const viewer = (workspace: string, home: boolean) => ({ sub: "u1", email: "owner@example.com", name: "Owner", role: "owner" as const, workspace, home, device: "d1" });
    const chatOf = (v: ReturnType<typeof viewer> | undefined) => {
      const p = accounts.profilesView(v).find((x) => x.id === "colab-1");
      return p?.quota?.machines?.[0]?.pool?.chat ?? null;
    };
    try {
      await mkdir(join(dir, "colab", "vms"), { recursive: true });
      await writeFile(join(dir, "colab", "state.json"), JSON.stringify({ vms: { "g4-01": { account: "colab-1", gpu: "G4", state: "ready", started: 1, holder: process.pid, chat: "chat:c-other", ws: "ws-other" } } }));
      await writeFile(join(dir, "colab", "vms", "g4-01.json"), JSON.stringify({ "g4-01": { endpoint: "gpu-g4-s-1" } }));
      assert.equal((await accounts.askedQuota("colab-1"))?.state, "ok");
      await accounts.colabHeldSoon();
      assert.deepEqual(chatOf(viewer("ws-other", false)), { session: "chat:c-other" });
      assert.equal(chatOf(viewer("ws-home", true)), null);
      assert.equal(chatOf(undefined), null);
      const home = JSON.stringify(accounts.profilesView(viewer("ws-home", true)));
      assert.equal(home.includes("c-other"), false);
      // (what is kept of its allowance, and told a member asking it again or a station borrowing it, has no chat)
      assert.equal(JSON.stringify(await accounts.askedQuota("colab-1")).includes("c-other"), false);
      assert.equal(JSON.stringify(accounts.health("colab-1")).includes("c-other"), false);
    } finally {
      await accounts.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Accounts.newLogin({ service: 'colab' }) end-to-end creates profile, checks, and reads quota", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stillfail-colab-acct-"));
    const state = defaultMockState();
    const mock = await startMockColabServer(state);
    const services = builtInServices({ colab: mock.urls });
    const store = Store.open(join(dir, "stillfail.db"));
    const config = new ConfigFile(dir);
    await config.updateSoon((raw) => {
      raw.profiles = [];
      raw.connects = [];
    });
    const accounts = makeAccounts({
      data: dir,
      store,
      config,
      services,
      machine: null,
      checkOnStart: false,
    });
    accounts.start();
    const viewer = { sub: "u1", email: "owner@example.com", name: "Owner", role: "owner" as const, workspace: "ws1", device: "d1" };
    try {
      assert.deepEqual(accounts.profileServices(), ["colab"]);
      const started = await accounts.newLogin({ service: "colab" }, viewer, "en");
      assert.equal(started.job.service, "colab");
      assert.equal(started.job.state, "needs_code");
      assert.ok(started.job.url?.startsWith(`${mock.urls.authUri}?`));

      const loginState = new URL(started.job.url!).searchParams.get("state")!;
      // Submitting a callback URL with mismatched state fails synchronously without aborting the login job.
      await assert.rejects(
        () =>
          accounts.logins.submitCode(
            started.id,
            "https://sdk.cloud.google.com/applicationdefaultauthcode.html?code=4/0A-e2e&state=wrong-state",
            "en",
          ),
        /does not match/,
      );
      assert.equal(accounts.logins.get(started.id)?.state, "needs_code");

      // Event-driven wait for pendingSettled to create the profile (no sleep polling).
      const createdPromise = new Promise<string>((resolve) => {
        const check = () => {
          const entry = accounts.loginsView(viewer).find((l) => l.id === started.id);
          if (entry?.created) {
            stop();
            resolve(entry.created);
          }
        };
        const stop = accounts.onChange(check);
        check();
      });

      await accounts.logins.submitCode(
        started.id,
        `https://sdk.cloud.google.com/applicationdefaultauthcode.html?code=4/0A-e2e&state=${encodeURIComponent(loginState)}`,
        "en",
      );

      const createdId = await createdPromise;
      assert.ok(createdId, "service login should create a profile");
      const created = accounts.profiles().find((p) => p.id === createdId)!;
      assert.equal(created.runtime, undefined);
      assert.equal(created.service, "colab");
      assert.deepEqual(created.runtimes, []);
      assert.equal(created.name, "colab-user@example.com");

      // Check signInFiles & shareRefusal
      assert.deepEqual(signInFiles(created, services), [COLAB_AUTH_FILE]);
      assert.equal(shareRefusal(created, services), defaultServiceShareRefusal("colab"));

      // Credential file persisted with 0600 permissions
      const saved = JSON.parse(await readFile(join(created.home, COLAB_AUTH_FILE), "utf8"));
      assert.equal(saved.email, "colab-user@example.com");
      assert.equal(saved.refresh_token, "1//refresh-token");

      // Explicit check & quota
      const chk = await accounts.check(createdId, "en");
      assert.equal(chk.state, "ok");
      assert.equal(chk.models, null);
      assert.match(chk.detail, /colab-user@example\.com/);

      const q = await accounts.askedQuota(createdId);
      assert.equal(q?.state, "ok");
      assert.equal(q?.credits?.balance, "2500.00 CU");

      // Legacy clients without stillfail-profile-services omit colab profile
      const overview = { profiles: accounts.profilesView(viewer), logins: accounts.loginsView(viewer) };
      const req = (headers: Record<string, string>): Request => ({ path: "/overview", headers, method: "GET", query: [], body: Buffer.alloc(0), viewer, lang: "en" });
      const oldOut = JSON.parse(String(runtimeCompatible(req({ [RUNTIMES_HEADER]: RUNTIME_KINDS.join(",") }), json(200, JSON.stringify(overview))).body));
      assert.equal(oldOut.profiles.length, 0);
      const newOut = JSON.parse(String(runtimeCompatible(req({ [RUNTIMES_HEADER]: RUNTIME_KINDS.join(","), [PROFILE_SERVICES_HEADER]: "1" }), json(200, JSON.stringify(overview))).body));
      assert.equal(newOut.profiles.length, 1);
      assert.equal(newOut.profiles[0].service, "colab");
    } finally {
      await accounts.close();
      store.close();
      await mock.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("LoginManager.attach auto-captures callback code from station browser tab", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stillfail-colab-browser-"));
    const logins = new LoginManager(dir);
    let capturedCode: string | null = null;
    let tabUrl: string | null = null;
    let closedKey: string | null = null;
    let listener: ((key: string) => void) | null = null;
    logins.attach({
      can: () => true,
      changes: (fn: (key: string) => void) => {
        listener = fn;
        return () => {};
      },
      screenOf: () => "tab-1",
      urlOf: () => tabUrl,
      open: async () => "tab-1",
      close: (key: string) => {
        closedKey = key;
      },
    } as never);
    try {
      await logins.startOAuthCode(
        { id: "p-colab", home: join(dir, "h"), service: "colab" },
        {
          authUrl: "https://accounts.google.com/o/oauth2/auth?state=st-123",
          callbackCode: (u) => colabCallbackCode(u, "st-123"),
          exchange: async (code) => {
            capturedCode = code;
          },
        },
        "en",
      );
      const donePromise = new Promise<void>((resolve) => {
        const check = (id?: string) => {
          if (id && id !== "p-colab") return;
          if (logins.get("p-colab")?.state === "done") {
            stop();
            resolve();
          }
        };
        const stop = logins.changes(check);
        check();
      });
      tabUrl = "https://sdk.cloud.google.com/applicationdefaultauthcode.html?code=4/0A-tab-code&state=st-123";
      listener!("profile:p-colab");
      await donePromise;
      assert.equal(capturedCode, "4/0A-tab-code");
      assert.equal(closedKey, "profile:p-colab");
      assert.equal(logins.get("p-colab")?.state, "done");
    } finally {
      await logins.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("colabPoolActive and colabQuotaWithPool include warm keep-alive VMs, synthesize unpolled VMs on ok, and isolate workspaces", async () => {
    const pool = await mkdtemp(join(tmpdir(), "stillfail-colab-active-"));
    try {
      await mkdir(join(pool, "vms"));
      const other = "b".repeat(64);
      await writeFile(join(pool, "state.json"), JSON.stringify({
        vms: {
          "g4-01": { account: "colab-1", gpu: "G4", state: "ready", started: 1000, holder: 101, chat: "chat:c-1", ws: "ws-a" },
          "l4-02": { account: "colab-1", gpu: "L4", state: "ready", started: 2000, holder: null, chat: `${other}:chat:c-2`, ws: "" },
          "t4-03": { account: "colab-1", gpu: "T4", state: "starting", started: 3000, holder: 103, chat: "chat:c-3", ws: "ws-a" },
          "t4-04": { account: "colab-1", gpu: "T4", state: "stopping", started: 4000, holder: null, chat: "chat:c-4", ws: "ws-a" },
          "t4-05": { account: "colab-1", gpu: "T4", state: "ready", started: 5000, holder: 105, chat: "chat:c-5", ws: "ws-a" },
          "t4-06": { account: "colab-1", gpu: "T4", state: "ready", started: 6000, holder: null, chat: "chat:c-6" },
          "t4-07": { account: "colab-1", gpu: "T4", started: 7000, holder: null, chat: "chat:c-7", ws: "ws-a" },
        },
      }));
      for (const [vm, ep] of [
        ["g4-01", "gpu-g4-s-1"],
        ["l4-02", "gpu-l4-s-2"],
        ["t4-03", "gpu-t4-s-3"],
        ["t4-04", "gpu-t4-s-4"],
        ["t4-05", "gpu-t4-s-5"],
        ["t4-06", "gpu-t4-s-6"],
        ["t4-07", "gpu-t4-s-7"],
      ]) {
        await writeFile(join(pool, "vms", `${vm}.json`), JSON.stringify({ [vm]: { endpoint: ep } }));
      }
      // 105 is dead; 03 is starting; 04 is stopping; 06 misses ws; 07 has holder:null without state:"ready".
      const active = await colabPoolActive(pool, "colab-1", (pid) => pid !== 105);
      assert.deepEqual([...active.entries()], [
        ["gpu-g4-s-1", { id: "gpu-g4-s-1", gpu: "G4", startedAt: 1000, chat: "chat:c-1", ws: "ws-a" }],
        ["gpu-l4-s-2", { id: "gpu-l4-s-2", gpu: "L4", startedAt: 2000, chat: `${other}:chat:c-2`, ws: "" }],
      ]);

      // Existing listed machine gets pool.chat; missing warm VM gets synthesized on state:"ok" only for matching workspace.
      const baseQuota = { state: "ok", windows: [], detail: null, checkedAt: 5000, machines: [{ id: "gpu-g4-s-1", gpu: "G4", highRam: true, rateHourly: 12.35 }] as QuotaMachine[] };
      const seenA = colabQuotaWithPool(baseQuota, active, (ws) => ws === "ws-a");
      assert.equal(seenA.machines?.length, 1);
      assert.deepEqual(seenA.machines![0], {
        id: "gpu-g4-s-1",
        gpu: "G4",
        highRam: true,
        rateHourly: 12.35,
        pool: { startedAt: 1000, chat: { session: "chat:c-1" } },
      });

      const seenHome = colabQuotaWithPool(baseQuota, active, (ws) => ws === null);
      assert.equal(seenHome.machines?.length, 2);
      assert.equal(seenHome.machines![0]!.pool, undefined);
      assert.deepEqual(seenHome.machines![1], {
        id: "gpu-l4-s-2",
        gpu: "L4",
        highRam: false,
        pool: { startedAt: 2000, chat: { station: other, session: "chat:c-2" } },
      });

      // Synthesizes machines array when quota had none yet (previously 0 active VMs on last poll).
      const emptyQuota: { state: string; windows: never[]; detail: null; checkedAt: number; machines?: QuotaMachine[] } = { state: "ok", windows: [], detail: null, checkedAt: 5000 };
      const synthA = colabQuotaWithPool(emptyQuota, active, (ws) => ws === "ws-a");
      assert.equal(synthA.machines?.length, 1);
      assert.equal(synthA.machines![0]!.id, "gpu-g4-s-1");

      // Strict workspace isolation: another workspace sees neither pool.chat nor synthesized VMs.
      assert.equal(colabQuotaWithPool(baseQuota, active, (ws) => ws === "ws-b"), baseQuota);
      assert.equal(colabQuotaWithPool(emptyQuota, active, (ws) => ws === "ws-b"), emptyQuota);

      // Unavailable quota never synthesizes machines.
      const unavail = { state: "unavailable", windows: [], detail: "err", checkedAt: 5000 };
      assert.equal(colabQuotaWithPool(unavail, active, () => true), unavail);
    } finally {
      await rm(pool, { recursive: true, force: true });
    }
  });

  test("Accounts.colabPoolChanged surfaces newly started warm VMs without waiting for quota machines and notifies listeners", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stillfail-colab-changed-"));
    const store = Store.open(join(dir, "stillfail.db"));
    const config = new ConfigFile(dir);
    await config.updateSoon((raw) => {
      raw.profiles = [{ id: "colab-1", name: "colab-1", home: join(dir, "homes", "colab-1"), access: { kind: "service", service: COLAB_SERVICE_ID } }];
      raw.connects = [];
    });
    let quotaCalls = 0;
    const accounts = makeAccounts({
      data: dir,
      store,
      config,
      services: builtInServices(),
      machine: null,
      checkOnStart: false,
      workspaces: () => ["ws-home", "ws-other"],
      quota: async () => {
        quotaCalls++;
        return { state: "ok", windows: [], detail: null, checkedAt: 0 };
      },
    });
    accounts.start();
    const viewer = (workspace: string, home: boolean) => ({ sub: "u1", email: "owner@example.com", name: "Owner", role: "owner" as const, workspace, home, device: "d1" });
    let changes = 0;
    const stop = accounts.onChange(() => { changes++; });
    try {
      assert.equal((await accounts.askedQuota("colab-1"))?.state, "ok");
      const beforeChanges = changes;
      const beforeQuotas = quotaCalls;
      await mkdir(join(dir, "colab", "vms"), { recursive: true });
      await writeFile(join(dir, "colab", "state.json"), JSON.stringify({
        vms: { "g4-01": { account: "colab-1", gpu: "G4", state: "ready", started: 1000, holder: null, chat: "chat:c-warm", ws: "ws-other" } },
      }));
      await writeFile(join(dir, "colab", "vms", "g4-01.json"), JSON.stringify({ "g4-01": { endpoint: "gpu-g4-s-warm" } }));
      accounts.colabPoolChanged();
      const deadline = Date.now() + 3000;
      while (changes === beforeChanges && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(changes > beforeChanges, "colabPoolChanged should notify onChange listeners");
      assert.ok(quotaCalls > beforeQuotas, "colabPoolChanged should trigger background quota refresh");
      const otherView = accounts.profilesView(viewer("ws-other", false)).find((x) => x.id === "colab-1");
      assert.deepEqual(otherView?.quota?.machines?.[0]?.pool?.chat, { session: "chat:c-warm" });
      const homeView = accounts.profilesView(viewer("ws-home", true)).find((x) => x.id === "colab-1");
      assert.equal(homeView?.quota?.machines, undefined);
    } finally {
      stop();
      await accounts.close();
      store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
