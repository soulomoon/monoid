// A workspace's L4ES compute against a stand-in L4ES: connecting it by OAuth 2.0 (RFC 8414 metadata, authorization
// code with PKCE S256, RFC 7009 revocation), serverless stations made and deleted there, and Hub's wakes forwarded.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { harness, L4ES_CLIENT, type OutboundRequest } from "./harness.ts";
import { hubIdentityPayload, makeHubIdentityKey, signHubServiceJwt } from "./hub-identity-fixture.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const L4ES = "https://l4es.afk.surf";
const ACCESS = "sbx_app_example_access";
type Answer = Awaited<ReturnType<Harness["fetch"]>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function enrollStation(h: Harness, token: string) {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const signature = hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(`stillfail-station-enroll-v1:${h.origin}:${token}:${id}`)));
  return h.fetch("/v1/stations/enroll", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, station: id, signature, version: "0.5.0" }) })
    .then(async (r) => ({ status: r.status, id }));
}

/** Whether `authorization` is this cloud's client by client_secret_basic (RFC 6749 §2.3.1: id and secret each
 * form-urlencoded, then base64 of `id:secret`), as L4ES reads it. */
function basic(authorization: string | undefined): boolean {
  if (!authorization?.startsWith("Basic ")) return false;
  const [id = "", secret = ""] = atob(authorization.slice(6)).split(":");
  const decode = (v: string) => decodeURIComponent(v.replace(/\+/g, " "));
  return decode(id) === L4ES_CLIENT.id && decode(secret) === L4ES_CLIENT.secret;
}

type Call = { method: string; path: string; auth?: string; body: string };

/** A stand-in L4ES: its OAuth endpoints, sandboxes and volumes, and wakes; each call kept, answers settable. */
function fakeL4es() {
  const calls: Call[] = [];
  const state = {
    /** The code the token endpoint takes, and the PKCE challenge it was issued for (what the authorize URL said). */
    code: "", challenge: "",
    tokenError: null as string | null,
    /** L4ES no longer taking this cloud's client (its secret rotated there): `challenge`, 401 with `WWW-Authenticate:
     * Basic` (RFC 6749 §5.2); `body`, 400 `invalid_client` alone. */
    clientRefused: null as "challenge" | "body" | null,
    /** The token the token endpoint grants now, and the one the API takes. */
    access: ACCESS,
    /** What L4ES answers a sandbox's or a volume's delete with. */
    deleted: 204,
    /** Whether the token's member is still in the L4ES workspace (else its volumes are not listed to it either: 404). */
    member: true,
    create: { status: 201, body: JSON.stringify({ id: 34, name: "x", state: "pending" }) },
    /** The workspace's custom images (L4ES §27), as its images API keeps them. */
    images: [] as { name: string; sha256: string }[],
    /** Another create adds the same image just before this one's POST: answered 409, the name taken. */
    raced: false,
    wake: { status: 202, body: '{"status":"retry","code":"starting","retry_after_ms":1000}' },
    /** What L4ES answers a sandbox's read with (by its name). */
    sandbox: { status: 404, body: '{"error":"There is no sandbox named x."}' },
  };
  const respond = (request: OutboundRequest) => {
    const url = new URL(request.url);
    const body = new TextDecoder().decode(request.body);
    calls.push({ method: request.method, path: url.pathname + url.search, auth: request.headers.authorization, body });
    const json = (status: number, value: unknown) => ({ status, body: JSON.stringify(value), headers: { "content-type": "application/json" } });
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, { issuer: L4ES, authorization_endpoint: L4ES + "/oauth/authorize", token_endpoint: L4ES + "/oauth/token", revocation_endpoint: L4ES + "/oauth/revoke", response_types_supported: ["code"], code_challenge_methods_supported: ["S256"] });
    }
    const refusedClient = () =>
      state.clientRefused === "challenge" ? { ...json(401, { error: "invalid_client" }), headers: { "content-type": "application/json", "www-authenticate": 'Basic realm="l4es"' } } : json(400, { error: "invalid_client" });
    if ((url.pathname === "/oauth/token" || url.pathname === "/oauth/revoke") && state.clientRefused) return refusedClient();
    if (url.pathname === "/oauth/token") {
      const form = new URLSearchParams(body);
      const verified = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") === state.challenge;
      // (a confidential client authenticates by client_secret_basic: RFC 6749 §2.3.1, each part form-encoded first)
      if (!basic(request.headers.authorization)) return json(400, { error: "invalid_client" });
      if (state.tokenError || form.get("grant_type") !== "authorization_code" || form.get("code") !== state.code || !verified) {
        return json(400, { error: state.tokenError ?? "invalid_grant" });
      }
      return json(200, { access_token: state.access, token_type: "Bearer", scope: "wake sandboxes images", workspace_id: 21, workspace_name: "Example Compute" });
    }
    if (url.pathname === "/oauth/revoke") return basic(request.headers.authorization) ? { status: 200 } : json(400, { error: "invalid_client" });
    if (request.headers.authorization !== `Bearer ${state.access}`) return { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } };
    if (url.pathname === "/api/workspaces/21/images") {
      if (request.method === "GET") return json(200, { default: "standard", standard: {}, max: 5, images: state.images });
      const added = JSON.parse(body) as { name: string; sha256: string };
      state.images.push({ name: added.name, sha256: added.sha256 });
      return state.raced ? json(409, { error: "An image named monoid-station exists." }) : json(201, added);
    }
    if (request.method === "DELETE" && url.pathname.startsWith("/api/workspaces/21/images/")) {
      const name = url.pathname.split("/").at(-1);
      state.images = state.images.filter((i) => i.name !== name);
      return { status: 204 };
    }
    if (request.method === "POST" && url.pathname === "/api/workspaces/21/sandboxes") return { ...state.create, headers: { "content-type": "application/json" } };
    if (request.method === "DELETE") return state.member ? { status: state.deleted } : json(404, { error: "You are not a member of a workspace named 21." });
    if (request.method === "GET" && url.pathname === "/api/workspaces/21/volumes") return state.member ? json(200, { volumes: [] }) : json(404, { error: "You are not a member of a workspace named 21." });
    if (request.method === "GET" && url.pathname.startsWith("/api/workspaces/21/sandboxes/")) return { ...state.sandbox, headers: { "content-type": "application/json" } };
    if (url.pathname === "/v1/wake") return { ...state.wake, headers: { "content-type": "application/json" } };
    return json(404, { error: "not found" });
  };
  return { calls, state, respond };
}

function wakeAnswer(l4es: ReturnType<typeof fakeL4es>, status: number, body: unknown) {
  l4es.state.wake = { status, body: JSON.stringify(body) };
}

/** An owner's workspace with Hub configured (a managed station needs Hub to wake it). */
async function setUp(h: Harness) {
  const owner = h.as(await h.login("alice"));
  const admin = h.as(await h.login("alice"), "admin");
  const member = h.as(await h.login("bob"));
  const ws = (await (await owner("POST", "/v1/workspaces", { name: "Example" })).json() as { id: string }).id;
  assert.equal((await owner("POST", `/v1/workspaces/${ws}/members`, { emails: ["bob@example.test"], role: "member" })).status, 200);
  return { owner, admin, member, ws, root: `/v1/workspaces/${ws}` };
}

/**
 * Begins an authorization as `owner`, comes back to the callback with what L4ES would put on it, and, given a code,
 * finishes it as the page's core does: as `finisher` (the owner unless said), with their own credentials.
 */
async function authorize(h: Harness, owner: ReturnType<Harness["as"]>, root: string, l4es: ReturnType<typeof fakeL4es>, back: (state: string) => Record<string, string>, finisher = owner) {
  const begun = await owner("POST", root + "/l4es/connect");
  assert.equal(begun.status, 200);
  const at = new URL((await begun.json() as { authorize_url: string }).authorize_url);
  l4es.state.challenge = at.searchParams.get("code_challenge")!;
  const state = at.searchParams.get("state")!;
  const r = await h.fetch(`/v1/l4es/callback?${new URLSearchParams(back(state))}`, { redirect: "manual" });
  assert.equal(r.status, 302);
  const location = new URL(r.headers.get("location")!);
  const code = location.searchParams.get("code");
  const finished = code ? await finisher("POST", root + "/l4es/finish", { code, state: location.searchParams.get("state") }) : null;
  return { at, state, location, finished };
}

test("Connecting L4ES runs OAuth with PKCE and keeps the granted token as the binding", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, member, ws, root } = await setUp(h);
  assert.equal((await member("POST", root + "/l4es/connect")).status, 403);

  // The person denies: the page says so, and the state is used up.
  const denied = await authorize(h, owner, root, l4es, (state) => ({ error: "access_denied", state }));
  assert.equal(denied.at.origin + denied.at.pathname, L4ES + "/oauth/authorize");
  assert.deepEqual(Object.fromEntries([...denied.at.searchParams].filter(([k]) => !["state", "code_challenge"].includes(k))), {
    response_type: "code", client_id: L4ES_CLIENT.id, redirect_uri: h.origin + "/v1/l4es/callback", scope: "wake sandboxes images", code_challenge_method: "S256",
  });
  assert.equal(denied.location.href, `${h.origin}/l4es/connected?workspace=${ws}&state=${denied.state}&error=l4es_denied`);
  const unknown = await h.fetch(`/v1/l4es/callback?code=x&state=nobody`, { redirect: "manual" });
  assert.equal(unknown.headers.get("location"), `${h.origin}/l4es/connected?error=l4es_expired`);

  // A code L4ES refuses (wrong PKCE verifier stands for any invalid_grant); its state is used up.
  l4es.state.code = "the-code";
  const refused = await authorize(h, owner, root, l4es, (state) => ({ code: "other-code", state }));
  assert.equal(refused.location.href, `${h.origin}/l4es/connected?workspace=${ws}&state=${refused.state}&code=other-code`);
  assert.equal(refused.finished!.status, 502);
  assert.equal((await refused.finished!.json() as { error: string }).error, "l4es_refused");
  const again = await owner("POST", root + "/l4es/finish", { code: "the-code", state: refused.state });
  assert.equal((await again.json() as { error: string }).error, "l4es_expired");
  assert.deepEqual(await (await owner("GET", root + "/l4es")).json(), { l4es: null });

  // A code finishes only with the credentials of the one who began (RFC 9700 §4.7): anyone else's leave it as it was.
  const tokens = l4es.calls.filter((c) => c.path === "/oauth/token").length;
  const hijacked = await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state, iss: L4ES }), member);
  assert.equal(hijacked.location.searchParams.get("iss"), L4ES);
  assert.equal(hijacked.finished!.status, 403);
  assert.equal(l4es.calls.filter((c) => c.path === "/oauth/token").length, tokens);
  const connected = await owner("POST", root + "/l4es/finish", { code: "the-code", state: hijacked.state, iss: L4ES });
  const summary = { url: L4ES, org_id: 21, org_name: "Example Compute", token_prefix: ACCESS.slice(0, 12), updated_at: h.now() };
  assert.deepEqual(await connected.json(), { l4es: summary });
  assert.deepEqual(await (await owner("GET", root + "/l4es")).json(), { l4es: summary });
  assert.deepEqual((await (await owner("GET", root)).json() as { l4es: unknown }).l4es, summary);
  assert.ok(!("l4es" in (await (await member("GET", root)).json() as object)));
  const exchange = l4es.calls.filter((c) => c.path === "/oauth/token").at(-1)!;
  assert.equal(new URLSearchParams(exchange.body).get("redirect_uri"), h.origin + "/v1/l4es/callback");

  // Every way a binding goes gives its token back (RFC 7009): connecting again, disconnecting, deleting the workspace.
  const revoked = () => l4es.calls.filter((c) => c.path === "/oauth/revoke").map((c) => Object.fromEntries(new URLSearchParams(c.body)));
  l4es.state.access = "sbx_app_second_access";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal((await (await owner("GET", root + "/l4es")).json() as { l4es: { token_prefix: string } }).l4es.token_prefix, "sbx_app_seco");
  assert.deepEqual(revoked().map((r) => r.token), [ACCESS]);
  assert.ok(l4es.calls.filter((c) => c.path === "/oauth/revoke" || c.path === "/oauth/token").every((c) => basic(c.auth)));
  assert.equal((await member("DELETE", root + "/l4es")).status, 403);
  assert.deepEqual(await (await owner("DELETE", root + "/l4es")).json(), { l4es: null });
  assert.deepEqual(revoked().map((r) => r.token), [ACCESS, "sbx_app_second_access"]);
  l4es.state.access = "sbx_app_third_access";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal((await owner("DELETE", root)).status, 200);
  assert.deepEqual(revoked().map((r) => r.token), [ACCESS, "sbx_app_second_access", "sbx_app_third_access"]);
});

test("A serverless station is made at L4ES with its enrollment, deleted there, and woken by its record", async (t) => {
  const l4es = fakeL4es();
  const hubKey = makeHubIdentityKey();
  const hub = { keys: [hubKey], down: false };
  const h = await harness({
    l4es: { respond: l4es.respond },
    hubIdentity: () => (hub.down ? { status: 503, body: "{}" } : { status: 200, body: hubIdentityPayload(hub.keys) }),
  });
  t.after(() => h.close());
  const { owner, admin, member, ws, root } = await setUp(h);
  const make = (size?: string) => owner("POST", root + "/serverless-stations", size ? { size } : {});
  const refusal = async (r: Answer, status: number, error: string) => {
    assert.equal(r.status, status);
    assert.equal((await r.json() as { error: string }).error, error);
  };

  await refusal(await make(), 503, "station_image_unavailable");
  // The station image as monoid-station-image.yml publishes it.
  const image = { file: `l4es/monoid-station-${"a".repeat(64)}.erofs.zst`, sha256: "a".repeat(64), verity: { root_hash: "b".repeat(64), salt: "c".repeat(64), data_blocks: 289100 } };
  const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
  await bucket.put("l4es/monoid-station.json", JSON.stringify(image));
  await refusal(await make(), 409, "l4es_not_connected");
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  await refusal(await make(), 404, "hub_not_configured");
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist", url: "wss://hub.example.test/" })).status, 200);
  assert.equal((await member("POST", root + "/serverless-stations", {})).status, 403);
  await refusal(await make("huge"), 400, "invalid_request");

  // A workspace with no room for another image is told so before anything is made.
  l4es.state.images = ["a", "b", "c", "d", "e"].map((name) => ({ name, sha256: "0".repeat(64) }));
  await refusal(await make(), 409, "l4es_images_full");
  // Two creates at once: the one whose image POST finds it taken looks again, and goes on when it is this image.
  l4es.state.images = [];
  l4es.state.raced = true;
  const raced = await make();
  assert.equal(raced.status, 200);
  l4es.state.raced = false;
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${(await raced.json() as { managed: { id: string } }).managed.id}`)).status, 200);
  // An older station image is replaced (a soft delete there), the rest left alone.
  l4es.state.images = [{ name: "mine", sha256: "0".repeat(64) }, { name: "monoid-station", sha256: "9".repeat(64) }];
  // L4ES no longer takes the token: nothing is left behind, and the person is told to connect again.
  l4es.state.create = { status: 401, body: '{"error":"invalid_token"}' };
  await refusal(await make(), 409, "l4es_unreachable");
  const posted = () => l4es.calls.filter((c) => c.method === "POST" && c.path === "/api/workspaces/21/sandboxes").at(-1)!;
  const lost = JSON.parse(posted().body) as { name: string; secrets: { STILLFAIL_ENROLL_TOKEN: string } };
  assert.equal((await enrollStation(h, lost.secrets.STILLFAIL_ENROLL_TOKEN)).status, 404);
  // Not known what came of it (a 5xx stands for any): the record stays failed, nothing deleted at L4ES yet.
  l4es.state.create = { status: 500, body: '{"error":"database timeout"}' };
  const deletes = () => l4es.calls.filter((c) => c.method === "DELETE").length;
  const before = deletes();
  await refusal(await make(), 502, "l4es_refused");
  assert.equal(deletes(), before);
  const kept = (await (await owner("GET", root)).json() as { managed: { id: string; failed?: true; station?: string }[] }).managed;
  assert.equal(kept.length, 1);
  assert.equal(kept[0]!.failed, true);
  const name = (JSON.parse(posted().body) as { name: string }).name;
  // Deleted by its managers: by name at L4ES then. Refused there, the record stays.
  l4es.state.deleted = 500;
  await refusal(await owner("DELETE", `${root}/serverless-stations/${kept[0]!.id}`), 502, "l4es_refused");
  // A 404 is gone while the workspace still lists its volumes to the token.
  l4es.state.deleted = 404;
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${kept[0]!.id}`)).status, 200);
  assert.deepEqual(l4es.calls.slice(-4).map((c) => `${c.method} ${c.path}`), [`DELETE /api/workspaces/21/sandboxes/${name}?force=1`, "GET /api/workspaces/21/volumes", `DELETE /api/workspaces/21/volumes/${name}`, "GET /api/workspaces/21/volumes"]);
  l4es.state.deleted = 204;
  // The member gone from the L4ES workspace: L4ES unreachable for it; removing it from Monoid alone is the way out.
  await refusal(await make(), 502, "l4es_refused");
  const stuck = (await (await owner("GET", root)).json() as { managed: { id: string }[] }).managed[0]!;
  l4es.state.member = false;
  await refusal(await owner("DELETE", `${root}/serverless-stations/${stuck.id}`), 409, "l4es_unreachable");
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${stuck.id}?force=1`)).status, 200);
  l4es.state.member = true;
  assert.ok(!("managed" in (await (await owner("GET", root)).json() as object)));

  l4es.state.create = { status: 201, body: JSON.stringify({ id: 34, name: "x", state: "pending" }) };
  const made = await make("large");
  assert.equal(made.status, 200);
  const { managed } = await made.json() as { managed: { id: string; name: string } };
  assert.deepEqual(managed, { id: managed.id, provider: "l4es", name: managed.name, size: "large", created_at: h.now() });
  const create = l4es.calls.at(-1)!;
  assert.deepEqual(l4es.state.images, [{ name: "mine", sha256: "0".repeat(64) }, { name: "monoid-station", sha256: image.sha256 }]);
  const addedImage = l4es.calls.filter((c) => c.method === "POST" && c.path === "/api/workspaces/21/images").at(-1)!;
  assert.deepEqual(JSON.parse(addedImage.body), { name: "monoid-station", url: `${h.origin}/releases/${image.file}`, sha256: image.sha256, verity: image.verity });
  const imageCalls = l4es.calls.filter((c) => c.path.startsWith("/api/workspaces/21/images")).length;
  assert.equal(create.auth, `Bearer ${ACCESS}`);
  assert.equal(create.path, "/api/workspaces/21/sandboxes");
  const sent = JSON.parse(create.body) as { secrets: { STILLFAIL_ENROLL_TOKEN: string } };
  const enrollToken = sent.secrets.STILLFAIL_ENROLL_TOKEN;
  assert.deepEqual(sent, {
    name: `monoid-${managed.id}`, image: "monoid-station", volume: `monoid-${managed.id}`, volume_mount: "/var/lib/stillfail", size: "large",
    semi_persistent: true, keep: true, start: true, env: { STILLFAIL_ORIGIN: h.origin },
    secrets: { STILLFAIL_ENROLL_TOKEN: enrollToken }, required_secrets: [], metadata: { monoid_workspace: ws },
  });
  const workspaces = await (await admin("GET", "/v1/admin/workspaces")).json() as { workspaces: { id: string; hub_enabled: boolean }[] };
  assert.equal(workspaces.workspaces.find((w) => w.id === ws)?.hub_enabled, true);

  // A second station finds the image there and adds nothing.
  const second = await make();
  assert.equal(second.status, 200);
  assert.deepEqual(l4es.calls.filter((c) => c.path.startsWith("/api/workspaces/21/images")).map((c) => c.method).slice(imageCalls), ["GET"]);
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${(await second.json() as { managed: { id: string } }).managed.id}`)).status, 200);
  // The machine enrolls with the minted enrollment: the record names its station, for every member.
  const station = await enrollStation(h, enrollToken);
  assert.equal(station.status, 200);
  const view = await (await member("GET", root)).json() as { managed: { station?: string }[]; stations: { id: string }[] };
  assert.equal(view.managed[0]!.station, station.id);
  assert.ok(view.stations.some((s) => s.id === station.id));
  await refusal(await owner("DELETE", root + "/l4es"), 409, "l4es_in_use");
  // A workspace with serverless stations is not deleted by its owner until they are; only the operator's delete goes past them.
  await refusal(await owner("DELETE", root), 409, "l4es_in_use");

  // Hub wakes it through its record; a station still.fail does not run there is not woken.
  const wake = (stationId: string, key = hubKey, overrides: Partial<Parameters<typeof signHubServiceJwt>[1]> = {}, attempt = 1) => {
    const body = JSON.stringify({ workspace: ws, station: stationId, target: "99:99", attempt, maxAttempts: 3 });
    const credential = signHubServiceJwt(key, { aud: h.origin, htm: "POST", htu: "/v1/hub/wake", body, now: h.now(), ...overrides });
    return h.fetch("/v1/hub/wake", { method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, body });
  };
  const failure = async (r: Answer, status: number, code: string) => {
    assert.equal(r.status, status);
    assert.equal((await r.json() as { code: string }).code, code);
  };
  const woken = await wake(station.id);
  assert.equal(woken.status, 202);
  assert.deepEqual(await woken.json(), { status: "retry", code: "starting", retry_after_ms: 1000 });
  assert.deepEqual(l4es.calls.at(-1), { method: "POST", path: "/v1/wake", auth: `Bearer ${ACCESS}`, body: '{"sandbox_id":34,"wait_ms":5000}' });
  const plain = await enrollStation(h, (await (await owner("POST", root + "/enrollments", { name: "Desk" })).json() as { token: string }).token);
  await failure(await wake(plain.id), 404, "station_not_managed");
  await failure(await wake("a".repeat(64)), 403, "station_not_member");
  // Hub's credential: bound to its route, used once, from a key Hub publishes.
  await failure(await wake(station.id, hubKey, { htu: "/v1/hub/load" }), 401, "unauthorized");
  await failure(await wake(station.id, hubKey, { jti: "wake-once" }), 202, "starting");
  await failure(await wake(station.id, hubKey, { jti: "wake-once" }), 401, "unauthorized");
  await failure(await wake(station.id, makeHubIdentityKey()), 401, "unauthorized");
  wakeAnswer(l4es, 402, { status: "failed", code: "billing_required" });
  await failure(await wake(station.id), 402, "billing_required");
  wakeAnswer(l4es, 200, { status: "started", padding: "x".repeat(16384) });
  await failure(await wake(station.id), 502, "upstream_error");
  // Hub's last attempt finds the sandbox up (or still starting) and its station not connected: why, as L4ES keeps it,
  // in one line with neither the token nor the target; before the last attempt nothing more is asked.
  const sandboxRead = `/api/workspaces/21/sandboxes/monoid-${managed.id}`;
  l4es.state.sandbox = { status: 200, body: JSON.stringify({ id: 34, name: `monoid-${managed.id}`, state: "running", lifecycle_revision: 7, data_status: "retained", failure: "guest init exited 1", env: { padding: "x".repeat(20000) },
    last_stop_diagnostics: ["boot ok", "dialing 99:99", `token ${ACCESS}`, "stillfail: hub connect refused", "station exited 42"] }) };
  wakeAnswer(l4es, 200, { status: "running" });
  const early = l4es.calls.length;
  const notLast = await wake(station.id, hubKey, {}, 2);
  assert.equal(notLast.status, 200);
  assert.deepEqual(await notLast.json(), { status: "running" });
  assert.equal(l4es.calls.slice(early).some((c) => c.path === sandboxRead), false);
  const lastTry = await wake(station.id, hubKey, {}, 3);
  assert.equal(lastTry.status, 409);
  assert.deepEqual(await lastTry.json(), { status: "failed", code: "station_not_connecting", error: "L4ES sandbox state running (rev 7, data retained); failure: guest init exited 1; last stop: boot ok | stillfail: hub connect refused | station exited 42" });
  assert.deepEqual(l4es.calls.at(-1), { method: "GET", path: sandboxRead, auth: `Bearer ${ACCESS}`, body: "" });
  const long = "y".repeat(400);
  l4es.state.sandbox = { status: 200, body: JSON.stringify({ state: "starting", failure: null, last_stop_diagnostics: [long, long, long, "z"] }) };
  wakeAnswer(l4es, 202, { status: "waking" });
  const timedOut = await wake(station.id, hubKey, {}, 3);
  assert.equal(timedOut.status, 409);
  const said = await timedOut.json() as { code: string; error: string };
  assert.equal(said.code, "wake_timeout");
  assert.equal(said.error, `L4ES sandbox state starting; last stop: ${long} | ${long} | z`);
  // L4ES does not say (the read refused): the wake's own answer, as before.
  l4es.state.sandbox = { status: 404, body: '{"error":"There is no sandbox named x."}' };
  const unsaid = await wake(station.id, hubKey, {}, 3);
  assert.equal(unsaid.status, 202);
  assert.deepEqual(await unsaid.json(), { status: "waking" });
  // Hub's key rotated while its keys cannot be read: a retry (never a refusal), until they can.
  const later = async (seconds: number) => (await (await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) })).json() as { now: number }).now;
  const rotated = makeHubIdentityKey();
  wakeAnswer(l4es, 202, { status: "retry", code: "starting", retry_after_ms: 1000 });
  Object.assign(hub, { keys: [rotated], down: true });
  await failure(await wake(station.id, rotated, { now: await later(11) }), 503, "hub_identity_unavailable");
  await failure(await wake(station.id, rotated, { now: await later(2) }), 503, "hub_identity_unavailable");
  hub.down = false;
  const now = await later(11);
  await failure(await wake(station.id, rotated, { now }), 202, "starting");
  await failure(await wake(station.id, hubKey, { now }), 401, "unauthorized");
  // Hub off: no station of the workspace is woken.
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "off" })).status, 200);
  await failure(await wake(station.id, rotated, { now }), 403, "station_not_member");
  assert.equal((await admin("POST", "/v1/admin/hub", { mode: "allowlist" })).status, 200);

  // Deleted: its sandbox and volume at L4ES, then the station out of the workspace and the record gone.
  assert.equal((await member("DELETE", `${root}/serverless-stations/${managed.id}`)).status, 403);
  assert.equal((await owner("DELETE", `${root}/serverless-stations/${managed.id}`)).status, 200);
  assert.deepEqual(l4es.calls.slice(-2).map((c) => `${c.method} ${c.path} ${c.auth}`), [
    `DELETE /api/workspaces/21/sandboxes/monoid-${managed.id}?force=1 Bearer ${ACCESS}`,
    `DELETE /api/workspaces/21/volumes/monoid-${managed.id} Bearer ${ACCESS}`,
  ]);
  const after = await (await owner("GET", root)).json() as { stations: { id: string }[] };
  assert.ok(!("managed" in after));
  assert.ok(!after.stations.some((s) => s.id === station.id));
  await refusal(await owner("DELETE", `${root}/serverless-stations/${managed.id}`), 404, "managed_not_found");
  // The operator's delete goes past serverless stations, as no owner's way does.
  assert.equal((await make()).status, 200);
  await refusal(await owner("DELETE", root + "/l4es"), 409, "l4es_in_use");
  await refusal(await owner("DELETE", root), 409, "l4es_in_use");
  assert.equal((await admin("POST", `/v1/admin/workspaces/${ws}/delete`)).status, 200);
});

test("A client L4ES no longer takes is said to be this cloud's to mend, and the tokens it could not give back stay retired", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, root } = await setUp(h);
  l4es.state.code = "the-code";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));

  // The token endpoint refuses the client (its 401 with a Basic challenge): misconfigured, not unavailable or refused.
  l4es.state.clientRefused = "challenge";
  const refused = await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.equal(refused.finished!.status, 503);
  assert.equal((await refused.finished!.json() as { error: string }).error, "l4es_misconfigured");

  // Disconnecting while revocation refuses the client (400 invalid_client): the binding goes, its token stays retired.
  l4es.state.clientRefused = "body";
  assert.deepEqual(await (await owner("DELETE", root + "/l4es")).json(), { l4es: null });
  const revoked = () => l4es.calls.filter((c) => c.path === "/oauth/revoke").map((c) => new URLSearchParams(c.body).get("token"));
  assert.deepEqual(revoked(), [ACCESS]);

  // Once the client is taken again, the next revocation round gives that token back.
  l4es.state.clientRefused = null;
  l4es.state.access = "sbx_app_second_access";
  await authorize(h, owner, root, l4es, (state) => ({ code: "the-code", state }));
  assert.deepEqual(revoked(), [ACCESS, ACCESS]);
});

test("A cloud given no client at L4ES says so as a manager connects, asking L4ES nothing", async (t) => {
  const l4es = fakeL4es();
  const h = await harness({ l4es: { client: null, respond: l4es.respond } });
  t.after(() => h.close());
  const { owner, root } = await setUp(h);
  for (const [path, body] of [["/l4es/connect", undefined], ["/l4es/finish", { code: "c", state: "s" }]] as const) {
    const r = await owner("POST", root + path, body);
    assert.equal(r.status, 503);
    assert.equal((await r.json() as { error: string }).error, "l4es_not_configured");
  }
  assert.deepEqual(l4es.calls, []);
});
