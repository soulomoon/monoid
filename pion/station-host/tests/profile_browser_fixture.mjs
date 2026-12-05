import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, watch } from "node:fs/promises";
import { dirname } from "node:path";
import { adminCall, LineReader, writeLine } from "./e2e/member-door.ts";

export function profileBrowserPage(events, req, res) {
  if (req.url === "/profile-browser" || req.url.startsWith("/profile-browser?")) {
    const cookie = req.headers.cookie ?? "";
    res.writeHead(200, { "content-type": "text/html", "set-cookie": "login_fixture=profile-only; Path=/; HttpOnly" });
    res.end(`<!doctype html><title>Profile fixture</title><script>
(async () => {
  try {
    const challenge = new Uint8Array(32).fill(17);
    const credential = ${JSON.stringify(cookie.includes("login_fixture=profile-only"))}
      ? await navigator.credentials.get({ publicKey: { challenge, rpId: "localhost", userVerification: "required" } })
      : await navigator.credentials.create({ publicKey: {
        challenge, rp: { id: "localhost", name: "Local fixture" },
        user: { id: new Uint8Array([1, 2, 3]), name: "fixture@example.com", displayName: "Fixture" },
        pubKeyCredParams: [{ type: "public-key", alg: -7 }], authenticatorSelection: { residentKey: "required", userVerification: "required" },
      } });
    await fetch("/profile-browser-result", { method: "POST", body: credential.id });
  } catch (e) {
    await fetch("/profile-browser-result", { method: "POST", body: "error: " + e.name + " " + e.message });
  }
})();
</script>`);
    return true;
  }
  if (req.url === "/profile-browser-result") {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      res.writeHead(204).end();
      events.emit("profile", Buffer.concat(chunks).toString());
    });
    return true;
  }
  return false;
}

export async function openProfileBrowser({ member, foreign, readonly, path, events }) {
  const registered = once(events, "profile", { signal: AbortSignal.timeout(14000) });
  void registered.catch(() => {});
  const opened = await adminCall(member, "POST", path);
  assert.equal(opened.status, 200, opened.body);
  const [credential] = await registered.catch(error => {
    throw new Error(`Profile browser ${path} did not complete its WebAuthn request after opening ${opened.body}`, { cause: error });
  });
  assert.match(credential, /^[a-zA-Z0-9_-]+$/);
  const { screen } = JSON.parse(opened.body);
  assert.match(screen, /^browser:[A-Fa-f0-9]{32}$/);
  const repeat = await adminCall(member, "POST", path);
  assert.equal(repeat.status, 200, repeat.body);
  assert.equal(JSON.parse(repeat.body).screen, screen);
  const listing = await adminCall(member, "GET", "/screens");
  assert.equal(listing.status, 200, listing.body);
  assert.ok(JSON.parse(listing.body).screens.some(item => item.id === screen && item.closable));
  if (foreign) {
    const forbidden = await adminCall(foreign, "GET", "/screens");
    assert.equal(forbidden.status, 200, forbidden.body);
    assert.ok(!JSON.parse(forbidden.body).screens.some(item => item.id === screen));
    const streamed = await foreign.openBi();
    await writeLine(streamed, { method: "POST", path: "/admin/api/screens/" + encodeURIComponent(screen) + "/view",
      screen: { codecs: ["jpeg"], control: true } });
    assert.equal((await new LineReader(streamed).line()).status, 404);
    await streamed.finish();
    const conflict = await adminCall(foreign, "POST", path);
    assert.equal(conflict.status, 409, conflict.body);
    assert.match(conflict.body, /another workspace/);
  }
  if (readonly) assert.equal((await adminCall(readonly, "POST", path)).status, 403);
  return { screen, credential };
}

export async function profileState(path, credential, signCount = 0) {
  const stop = new AbortController();
  const events = watch(dirname(path), { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]) });
  const nextChange = () => events.next().then(() => null, error => error);
  let changed = nextChange();
  const read = () => readFile(path, "utf8").then(JSON.parse, error => {
    if (error.code !== "ENOENT") throw error;
  });
  try {
    for (;;) {
      const state = await read();
      if (state?.passkeys?.some(item => item.signCount >= signCount && item.credentialId.replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_") === credential)) {
        assert.ok(state.cookies.some(cookie => cookie.name === "login_fixture" && cookie.value === "profile-only"));
        return state;
      }
      const error = await changed;
      if (error) {
        throw new Error(`No persisted profile passkey reached signCount ${signCount}; counts: ${state?.passkeys?.map(item => item.signCount) ?? "missing"}`, { cause: error });
      }
      changed = nextChange();
    }
  } finally {
    stop.abort();
    await events.return();
  }
}

export async function verifyMachineLoginBrowser({ member, foreign, readonly, origin, token, command, events }) {
  const started = await fetch(origin + "/mcp", {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "login", arguments: { command: [command] },
    } }),
  });
  const toolReply = (await started.json()).result;
  assert.equal(toolReply.isError ?? false, false, toolReply.content[0].text);
  const { id: machineId } = JSON.parse(toolReply.content[0].text.split("\n\nScreen:")[0]);
  const entry = "/machine-logins/" + machineId;
  assert.equal((await adminCall(foreign, "POST", entry + "/browser")).status, 404);
  const details = JSON.parse((await adminCall(member, "GET", entry)).body);
  assert.equal(details.browser, true);
  const { screen } = await openProfileBrowser({ member: member, readonly: readonly, path: entry + "/browser", events });
  assert.equal(JSON.parse((await adminCall(member, "GET", entry)).body).screen, screen);
  assert.equal(JSON.parse((await adminCall(readonly, "GET", entry)).body).screen, undefined);
  assert.equal((await adminCall(member, "DELETE", entry)).status, 200);
  assert.equal((await adminCall(member, "POST", entry + "/browser")).status, 409);
  const listed = await adminCall(member, "GET", "/screens");
  assert.ok(!JSON.parse(listed.body).screens.some(item => item.id === screen));
}
