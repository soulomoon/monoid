import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";

const passkeyChallenge = "stillfail member passkey fixture";
const passkeyCredential = Buffer.from("fixture-device-key").toString("base64url");
const passkeyFixture = process.env.STILLFAIL_TEST_BROWSER_PASSKEY === "1";
const signingKey = passkeyFixture ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : null;

function hash(bytes) { return createHash("sha256").update(bytes).digest(); }

export function signBrowserFixturePasskey(ask) {
  const authData = Buffer.concat([hash(ask.rpId), Buffer.from([5, 0, 0, 0, 1])]);
  return {
    t: "passkey", id: ask.id, credential: passkeyCredential,
    authenticatorData: authData.toString("base64url"),
    signature: sign("sha256", Buffer.concat([authData, hash(ask.clientData)]), signingKey.privateKey).toString("base64url"),
  };
}

async function receivedPasskey(clicks, req, res) {
  let result = "passkey-failed";
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const credential = JSON.parse(Buffer.concat(chunks));
    if (credential.id === passkeyCredential) {
      const data = Buffer.from(credential.response.clientDataJSON, "base64url");
      const auth = Buffer.from(credential.response.authenticatorData, "base64url");
      const parsed = JSON.parse(data);
      const url = new URL("http://" + req.headers.host);
      if (parsed.type === "webauthn.get" && parsed.origin === url.origin && parsed.crossOrigin === false &&
          parsed.challenge === Buffer.from(passkeyChallenge).toString("base64url") &&
          auth.subarray(0, 32).equals(hash(url.hostname)) &&
          verify("sha256", Buffer.concat([auth, hash(data)]), signingKey.publicKey, Buffer.from(credential.response.signature, "base64url"))) {
        result = "passkey-signed";
      }
    }
  } finally {
    res.writeHead(204).end();
    clicks.dispatchEvent(new MessageEvent("passkey", { data: result }));
  }
}

const micScript = `async function recordFixture() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: 'stillfail-mic' } } });
    const audio = new AudioContext({ sampleRate: 48000 });
    const source = audio.createMediaStreamSource(stream);
    const processor = audio.createScriptProcessor(1024, 1, 1);
    processor.onaudioprocess = event => {
      const heard = event.inputBuffer.getChannelData(0);
      const stale = heard.some(n => n < -0.15);
      if (!stale && !heard.some(n => n > 0.15)) return;
      processor.onaudioprocess = null;
      for (const track of stream.getTracks()) track.stop();
      void audio.close();
      fetch('/browser-screen-' + (stale ? 'mic-stale' : 'mic-played'));
    };
    source.connect(processor).connect(audio.destination);
    await audio.resume();
  } catch { fetch('/browser-screen-mic-failed'); }
}`;

export function browserScreenPage(clicks, req, res) {
  if (passkeyFixture && req.url === "/browser-screen-passkey-signed" && req.method === "POST") {
    void receivedPasskey(clicks, req, res).catch(() => {});
    return true;
  }
  const [path, query] = req.url.split("?");
  if (path === "/browser-popup-fixture") {
    res.writeHead(200, { "content-type": "text/html" }).end("<title>Fixture popup</title><p>Opened by the fixture</p>");
    return true;
  }
  const page = /^\/(browser|farview)-screen-fixture$/.exec(path);
  if (page) {
    const name = page[1];
    const record = name === "browser" && process.env.STILLFAIL_TEST_BROWSER_MIC === "1";
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Screen fixture</title>
      <form><input id="paste" autocomplete="username" style="position:fixed;opacity:0"><input id="password" type="password" style="position:fixed;opacity:0"></form><button style="position:fixed;inset:0">Click</button>
      <script>
      ${record ? micScript : ""}
      const input = document.querySelector('#paste');
      const password = document.querySelector('#password');
      document.querySelector('button').onclick = () => {
        fetch('/${name}-screen-clicked');
        input.focus();
        ${name === "farview" ? "" : "navigator.clipboard?.writeText('fixture copy');"}
        ${passkeyFixture && name === "browser" ? `
          navigator.credentials.get({ publicKey: { challenge: new TextEncoder().encode(${JSON.stringify(passkeyChallenge)}), userVerification: "required" } })
            .then(assertion => fetch("/browser-screen-passkey-signed", { method: "POST", body: JSON.stringify(assertion.toJSON()) }))
            .catch(() => fetch("/browser-screen-passkey-failed"));` : ""}

      };
      ${new URLSearchParams(query).has("popup") ? `
        addEventListener("keydown", event => {
          if (event.code !== "F2") return;
          event.preventDefault();
          window.open("/browser-popup-fixture");
        });` : ""}
      input.oninput = ({ target }) => {
        if (target.value === 'wrong fixture') fetch('/${name}-screen-wrong-fill');
        if (target.value !== 'fixture paste') return;
        fetch('/${name}-screen-pasted');
        ${name === "farview" ? "target.setSelectionRange(0, 7);" : ""}
        ${record ? "void recordFixture();" : ""}
      };
      password.oninput = () => {
        if (input.value === 'lin@example.test' && password.value === 'fixture password') fetch('/${name}-screen-filled');
      };
      addEventListener('gamepadconnected',event=>{if(event.gamepad.mapping==='standard'&&event.gamepad.buttons[0].pressed)fetch('/browser-screen-pad-connected')});
      addEventListener('gamepaddisconnected',event=>{if(event.gamepad.connected===false)fetch('/browser-screen-pad-disconnected')});
      </script>`);
    return true;
  }
  const signal = /^\/(browser|farview)-screen-(clicked|pasted|filled|wrong-fill|pad-connected|pad-disconnected|mic-played|mic-stale|mic-failed|passkey-failed)$/.exec(req.url);
  if (!signal) return false;
  res.writeHead(204).end();
  const type = signal[2];
  if (type === "passkey-failed") clicks.dispatchEvent(new MessageEvent("passkey", { data: type }));
  else if (type.startsWith("mic-")) clicks.dispatchEvent(new MessageEvent("mic", { data: type }));
  else if (type === "filled" || type === "wrong-fill") clicks.dispatchEvent(new MessageEvent("fill", { data: type }));
  else clicks.dispatchEvent(new Event(type === "clicked" ? signal[1] : signal[1] === "farview" ? "farview-" + type : type));
  return true;
}
