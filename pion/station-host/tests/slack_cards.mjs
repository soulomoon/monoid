// A Slack connect's card closed loop on the real host (station/src/slack/surface.ts, cards.ts) against a mock Slack: the
// Web API (auth.test, apps.connections.open, chat.postMessage, users.info, chat.update, chat.postEphemeral) and a Socket
// Mode WebSocket of the test's own. A mention opens the thread; the agent's `chat_post` with an options card goes out
// as one message with Block Kit radio buttons (the recommended last and chosen) and a send button; a press
// (`interactive` `block_actions`) is acknowledged by its envelope id, said in the thread as the person's message, and the
// card changed to say who answered what with nothing left to press; a second press is told it was answered, alone.
// Usage: node tests/slack_cards.mjs <host binary>
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

/// A Socket Mode server of the test's: one client at a time, text frames each way.
function socketMode(server) {
  let client = null;
  const heard = [];
  const waiting = [];
  server.on("upgrade", (req, sock) => {
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    client = sock;
    let buf = Buffer.alloc(0);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
        const masked = (buf[1] & 0x80) !== 0;
        const need = at + (masked ? 4 : 0) + len;
        if (buf.length < need) return;
        const mask = masked ? buf.subarray(at, at + 4) : null;
        const body = Buffer.from(buf.subarray(at + (masked ? 4 : 0), need));
        if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i % 4];
        buf = buf.subarray(need);
        if (op === 1) {
          const msg = JSON.parse(body.toString("utf8"));
          heard.push(msg);
          for (const w of waiting.splice(0)) w();
        } else if (op === 9) {
          sock.write(Buffer.concat([Buffer.from([0x8a, body.length]), body]));
        }
      }
    });
    sock.on("error", () => {});
    for (const w of waiting.splice(0)) w();
  });
  const send = (obj) => {
    const body = Buffer.from(JSON.stringify(obj));
    const head = body.length < 126 ? Buffer.from([0x81, body.length]) : body.length < 65536 ? Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]) : null;
    assert.ok(head, "frame too long for the test's server");
    client.write(Buffer.concat([head, body]));
  };
  const until = async (what, ok) => {
    const deadline = Date.now() + 10000;
    for (;;) {
      const got = ok();
      if (got) return got;
      assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
      await new Promise((r) => { waiting.push(r); setTimeout(r, 50); });
    }
  };
  return { send, heard, until, connected: () => client !== null };
}

/// The station's own words in the thread (marked as the station's, sessions/chat.ts `markNotice`: where a new chat is
/// followed, said first, or why its agent could not start): kept apart from the calls the test reads.
const isStationNotice = (form) => typeof form.text === "string" && form.text.endsWith("\u2063");
const isSessionLink = (form) => form.text.startsWith("<http") && form.text.endsWith(">\u2063");

/// The Web API of the test's: every call recorded with its form fields.
function webApi() {
  const calls = [];
  const notices = [];
  let n = 0;
  let port = 0;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const method = req.url.replace(/^\/api\//, "").split("?")[0];
    const form = Object.fromEntries(new URLSearchParams(raw));
    const ok = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, ...o })); };
    if (method === "chat.postMessage" && isStationNotice(form)) { notices.push(form); return ok({ ts: `199.${String(notices.length).padStart(6, "0")}`, channel: form.channel }); }
    calls.push({ method, form });
    if (method === "auth.test") return ok({ team_id: "T1", user_id: "UBOT", bot_id: "B1", team: "Team", user: "bot" });
    if (method === "apps.connections.open") return ok({ url: `ws://127.0.0.1:${port}/socket` });
    if (method === "chat.postMessage") return ok({ ts: `200.${String(++n).padStart(6, "0")}`, channel: form.channel });
    if (method === "users.info") return ok({ user: { id: form.user, real_name: "Lin Real", profile: { display_name: "Lin" } } });
    return ok({});
  });
  return { server, calls, links: () => notices.filter(isSessionLink), setPort: (p) => { port = p; } };
}

test("a Slack card goes out as Block Kit and a press answers it, acknowledged, said, and closed", async (t) => {
  const api = webApi();
  api.server.listen(0, "127.0.0.1");
  await once(api.server, "listening");
  const apiPort = api.server.address().port;
  api.setPort(apiPort);
  const slack = socketMode(api.server);
  const root = await mkdtemp(join(tmpdir(), "station-host-slack-"));
  await mkdir(join(root, "run"));
  await mkdir(join(root, "mesh"));
  await writeFile(join(root, "mesh/cloud.json"), JSON.stringify({ origin: "https://cloud.example", workspace: "w1", station: "station" }));
  await writeFile(join(root, "config.json"), JSON.stringify({
    language: "en",
    profiles: [{ id: "local", runtime: "claude", home: join(root, "account") }],
    connects: [{ id: "s1", kind: "slack", enabled: true, bind: { runtime: "claude", profile: "local" }, slack: { appToken: "xapp-1-test", botToken: "xoxb-test" } }],
  }));
  const child = spawn(process.argv[2], ["run", "--data", root, "--app", root], {
    env: { ...process.env, STILLFAIL_LOCAL_ADMIN: "1", STILLFAIL_JOB_CGROUP: "0", STILLFAIL_SLACK_API: `http://127.0.0.1:${apiPort}/api`, PATH: "/usr/bin:/bin" },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const ended = once(child, "exit");
  let db;
  t.after(async () => {
    db?.close();
    child.kill("SIGTERM");
    await ended;
    api.server.closeAllConnections();
    api.server.close();
    await rm(root, { recursive: true, force: true });
  });
  await slack.until("the socket", () => slack.connected());
  slack.send({ type: "hello" });
  // A mention opens the thread.
  slack.send({ type: "events_api", envelope_id: "e-mention", payload: { team_id: "T1", event: { type: "app_mention", channel: "C1", user: "U1", text: "<@UBOT> deploy?", ts: "100.000001" } } });
  await slack.until("the mention acknowledged", () => slack.heard.find((m) => m.envelope_id === "e-mention"));
  const port = await slack.until("the agents' door", () => { try { return JSON.parse(readFileSync(join(root, "run/mcp.json"), "utf8")).port; } catch { return null; } });
  db = new DatabaseSync(join(root, "stillfail.db"), { timeout: 5000 });
  const bound = await slack.until("the thread's chat", () => db.prepare("SELECT s.key, s.token, t.id AS thread FROM threads t JOIN thread_sessions ts ON ts.thread=t.id JOIN sessions s ON s.key=ts.session WHERE t.channel='C1' AND t.thread_ts='100.000001'").get());
  db.prepare("INSERT INTO turns(id,session_key,thread,kind,started_at) VALUES('test',?,?,'message',?)").run(bound.key, bound.thread, Date.now());
  const posted = await (await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", authorization: "Bearer " + bound.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: {
      to: "C1/100.000001", text: "Ship **now**?", kind: "need_human", need: "a decision",
      card: { type: "options", options: [{ label: "Ship it", recommended: true, detail: "goes to beta" }, { label: "Wait" }] },
    } } }),
  })).json();
  assert.ok(!posted.result.isError, JSON.stringify(posted));

  // Out as Block Kit: the words, the options (the recommended last and chosen), the send button.
  const post = api.calls.find((c) => c.method === "chat.postMessage");
  assert.ok(post, JSON.stringify(api.calls.map((c) => c.method)));
  const link = await slack.until("the new chat's link said in its thread", () => api.links()[0]);
  assert.equal(link.thread_ts, "100.000001");
  assert.equal(post.form.thread_ts, "100.000001");
  assert.equal(post.form.text, "Ship **now**?");
  const blocks = JSON.parse(post.form.blocks);
  assert.equal(blocks[0].type, "markdown");
  assert.equal(blocks[0].text, "Ship **now**?");
  const actions = blocks.at(-1);
  assert.equal(actions.type, "actions");
  const [pick, send] = actions.elements;
  assert.equal(pick.type, "radio_buttons");
  assert.equal(pick.action_id, "sf_pick");
  assert.deepEqual(pick.options.map((o) => o.text.text), ["Wait", "Ship it"]);
  assert.equal(pick.options[1].description.text, "goes to beta");
  assert.deepEqual(pick.initial_option, pick.options[1]);
  assert.equal(send.action_id, "sf_answer");
  assert.equal(send.style, "primary");
  assert.deepEqual(JSON.parse(send.value), { l: ["Wait", "Ship it"] });

  // Pressed: acknowledged, said as the person's message, the card changed to say who answered what.
  const press = (id) => slack.send({ type: "interactive", envelope_id: id, payload: {
    type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "C1" },
    container: { channel_id: "C1", message_ts: "200.000001", thread_ts: "100.000001" },
    message: { ts: "200.000001", thread_ts: "100.000001", text: "Ship **now**?", blocks },
    state: { values: { b1: { sf_pick: { selected_option: pick.options[1] } } } },
    actions: [{ action_id: "sf_answer", value: send.value, action_ts: `300.00000${id.length}` }],
  } });
  press("e-press");
  await slack.until("the press acknowledged", () => slack.heard.find((m) => m.envelope_id === "e-press"));
  const said = await slack.until("the answer said in the thread", () => db.prepare("SELECT author, text FROM entries WHERE thread=? AND author='U1' AND text='Ship it'").get(bound.thread));
  assert.equal(said.text, "Ship it");
  const update = await slack.until("the card changed", () => api.calls.find((c) => c.method === "chat.update"));
  assert.equal(update.form.ts, "200.000001");
  const after = JSON.parse(update.form.blocks);
  assert.ok(after.every((b) => b.type !== "actions" && b.type !== "input"), "nothing to press any more");
  assert.equal(after.at(-1).elements[0].text, "✓ Lin answered: Ship it");
  // Pressed again: they alone are told it was answered; nothing said again.
  press("e-press-again");
  await slack.until("the second press acknowledged", () => slack.heard.find((m) => m.envelope_id === "e-press-again"));
  const told = await slack.until("told it was answered", () => api.calls.find((c) => c.method === "chat.postEphemeral"));
  assert.equal(told.form.user, "U1");
  assert.equal(told.form.text, "This question was already answered");
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries WHERE thread=? AND author='U1' AND text='Ship it'").get(bound.thread).n, 1);

  // Cards that stop waiting other than by their button (card-ends.ts, surface.ts `cardEnded`): changed where they show,
  // their buttons gone, why said under their words; a press of one then is refused.
  const tool = async (args) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST", signal: AbortSignal.timeout(10000),
    headers: { "content-type": "application/json", authorization: "Bearer " + bound.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "chat_post", arguments: { to: "C1/100.000001", ...args } } }),
  })).json()).result;
  const options = { type: "options", options: [{ label: "Yes" }, { label: "No" }] };
  const updated = (ts) => slack.until(`the card ${ts} changed`, () => api.calls.find((c) => c.method === "chat.update" && c.form.ts === ts));
  const closedSaying = async (ts, words) => {
    const blocks = JSON.parse((await updated(ts)).form.blocks);
    assert.ok(blocks.every((b) => b.type !== "actions" && b.type !== "input"), `${ts}: nothing to press any more`);
    assert.equal(blocks.at(-1).elements[0].text, words, `${ts}: why it is closed`);
  };
  // replaced by a newer card
  assert.ok(!(await tool({ text: "Card B?", card: options })).isError);
  assert.ok(!(await tool({ text: "Card C?", card: options })).isError);
  await closedSaying("200.000002", "Closed: a newer question replaced it");
  // withdrawn by its agent
  const withdrawn = await tool({ withdraw: "200.000003" });
  assert.ok(!withdrawn.isError, JSON.stringify(withdrawn));
  await closedSaying("200.000003", "Withdrawn");
  // answered by a person's message in the thread
  assert.ok(!(await tool({ text: "Which branch?", card: { type: "text", placeholder: "a branch" } })).isError);
  slack.send({ type: "events_api", envelope_id: "e-reply", payload: { team_id: "T1", event: { type: "message", channel: "C1", user: "U1", text: "main", ts: "100.000009", thread_ts: "100.000001" } } });
  await slack.until("the reply acknowledged", () => slack.heard.find((m) => m.envelope_id === "e-reply"));
  await closedSaying("200.000004", "Lin replied");
  // a press of a card replaced: refused, nothing said
  const ephemerals = () => api.calls.filter((c) => c.method === "chat.postEphemeral").length;
  const before = ephemerals();
  slack.send({ type: "interactive", envelope_id: "e-old", payload: {
    type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "C1" },
    container: { channel_id: "C1", message_ts: "200.000002", thread_ts: "100.000001" },
    message: { ts: "200.000002", thread_ts: "100.000001", text: "Card B?", blocks: [] },
    state: { values: { b1: { sf_pick: { selected_option: { text: { type: "plain_text", text: "Yes" }, value: "0" } } } } },
    actions: [{ action_id: "sf_answer", value: JSON.stringify({ l: ["Yes", "No"] }), action_ts: "300.000009" }],
  } });
  await slack.until("the old press refused", () => ephemerals() > before);
  assert.equal(api.calls.filter((c) => c.method === "chat.postEphemeral").at(-1).form.text, "This question was already answered");
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries WHERE thread=? AND author='U1' AND text='Yes'").get(bound.thread).n, 0);

  // A card whose words are too long for one message (surface.ts `post`): the words before it go in parts, the card is
  // its buttons' message, and its entry names that one, so a press, a withdrawal and its close all find it.
  const long = "y".repeat(8001);
  const postsBefore = api.calls.filter((c) => c.method === "chat.postMessage").length;
  assert.ok(!(await tool({ text: long, card: options })).isError);
  const posts = api.calls.filter((c) => c.method === "chat.postMessage").slice(postsBefore);
  assert.equal(posts.length, 3, "two parts, then the card");
  assert.ok(posts.slice(0, 2).every((p) => p.form.blocks === undefined) && posts[2].form.blocks !== undefined, "the buttons on the last");
  const buttonsTs = "200.000007";
  assert.equal(db.prepare("SELECT ts FROM entries WHERE thread=? AND text=?").get(bound.thread, long).ts, buttonsTs);
  const longBlocks = JSON.parse(posts[2].form.blocks);
  const longSend = longBlocks.at(-1).elements[1];
  slack.send({ type: "interactive", envelope_id: "e-long", payload: {
    type: "block_actions", team: { id: "T1" }, user: { id: "U1" }, channel: { id: "C1" },
    container: { channel_id: "C1", message_ts: buttonsTs, thread_ts: "100.000001" },
    message: { ts: buttonsTs, thread_ts: "100.000001", text: posts[2].form.text, blocks: longBlocks },
    state: { values: { b1: { sf_pick: { selected_option: longBlocks.at(-1).elements[0].options[1] } } } },
    actions: [{ action_id: "sf_answer", value: longSend.value, action_ts: "300.000010" }],
  } });
  await slack.until("the long card's answer said", () => db.prepare("SELECT 1 FROM entries WHERE thread=? AND author='U1' AND text='No'").get(bound.thread));
  const longUpdate = await updated(buttonsTs);
  assert.equal(JSON.parse(longUpdate.form.blocks).at(-1).elements[0].text, "✓ Lin answered: No");
  // withdrawn by the ts its entry has: the buttons' message changed
  assert.ok(!(await tool({ text: long, card: options })).isError);
  assert.equal(db.prepare("SELECT ts FROM entries WHERE thread=? AND text=? ORDER BY n DESC").get(bound.thread, long).ts, "200.000010");
  assert.ok(!(await tool({ withdraw: "200.000010" })).isError);
  await closedSaying("200.000010", "Withdrawn");
  assert.equal(api.links().length, 1, "the new chat's link said once");
});
