// Black-box HTTP parity test for Telegram bot connects (corresponds to station/test/telegram.test.ts: the `/telegram/*`
// routes, pairing by `/start <code>`, the long poll, an agent's reply and its files, the 409 stop and the offset kept
// across a restart) against `stillfail-station-pion` and a fake Bot API on 127.0.0.1 (`STILLFAIL_TELEGRAM_API_URL`).
// Every wait is on a request the fake server received (a promise it resolves), never a poll or a sleep.
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { binOf, http, launch, setupRetireHarness, skip, stationDir } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

type Json = any;
type Call = { method: string; token: string; json: Json; raw: string };

const TOKEN = "424242:AAE2E_fake_token_0123456789abcdefghij";

/// The Bot API as far as the station uses it. `expect` resolves with the next unclaimed call of a method (one that came
/// before is taken at once), so a test waits on what the station did, never on a clock.
class FakeBot {
  readonly calls: Call[] = [];
  webhook = "";
  conflict = false;
  /// While set, the first `deleteWebhook` is answered only once this settles (a station asking Telegram, after it
  /// looked at the config, so that another request can write its connect meanwhile).
  holdDelete: Promise<void> | null = null;
  #taken = new Map<string, number>();
  #waiting: { method: string; pred: (c: Call) => boolean; resolve: (c: Call) => void }[] = [];
  #queue: Json[] = [];
  #parked: { res: ServerResponse; offset: number }[] = [];
  #sent = 0;
  /// The messages sent with a keyboard: Telegram refuses to change the keyboard of one that has none.
  #keyboards = new Set<number>();
  #conflicted: (() => void)[] = [];
  readonly server = createServer((req, res) => void this.#handle(req, res));
  origin = "";

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /// The next call of `method` (matching `pred`) not claimed by an earlier `expect`.
  expect(method: string, pred: (c: Call) => boolean = () => true): Promise<Call> {
    let from = this.#taken.get(method) ?? 0;
    for (let i = 0; i < this.calls.length; i++) {
      const c = this.calls[i]!;
      if (c.method === method && i >= from && pred(c)) {
        this.#taken.set(method, i + 1);
        return Promise.resolve(c);
      }
    }
    return new Promise((resolve) => this.#waiting.push({ method, pred, resolve }));
  }

  /// The next call of `method` that comes from now on (earlier ones do not count).
  next(method: string): Promise<Call> {
    return new Promise((resolve) => this.#waiting.push({ method, pred: () => true, resolve }));
  }

  /// The 409 of a second reader: resolves once the station was answered it.
  conflicted(): Promise<void> {
    return new Promise((r) => this.#conflicted.push(r));
  }

  /// An update for the long poll: answered to a poll that waits, else kept for the next.
  push(update: Json): void {
    this.#queue.push(update);
    this.#flush();
  }

  #flush(): void {
    for (const p of [...this.#parked]) {
      const ready = this.#queue.filter((u) => u.update_id >= p.offset);
      if (ready.length === 0) continue;
      this.#parked.splice(this.#parked.indexOf(p), 1);
      this.#queue = this.#queue.filter((u) => !ready.includes(u));
      this.#answer(p.res, { ok: true, result: ready });
    }
  }

  #answer(res: ServerResponse, body: Json, status = 200): void {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("latin1");
    const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url ?? "");
    if (!m) return this.#answer(res, { ok: false, error_code: 404, description: "Not Found" }, 404);
    let json: Json = null;
    try { json = JSON.parse(raw); } catch {}
    const call: Call = { method: m[2]!, token: m[1]!, json, raw };
    this.calls.push(call);
    for (const w of [...this.#waiting]) {
      if (w.method === call.method && w.pred(call)) {
        this.#waiting.splice(this.#waiting.indexOf(w), 1);
        this.#taken.set(call.method, this.calls.length);
        w.resolve(call);
      }
    }
    if (call.token !== TOKEN) return this.#answer(res, { ok: false, error_code: 401, description: "Unauthorized" }, 401);
    switch (call.method) {
      case "getMe":
        return this.#answer(res, { ok: true, result: { id: 424242, is_bot: true, first_name: "E2E Bot", username: "e2e_bot", can_join_groups: true, can_read_all_group_messages: false } });
      case "getWebhookInfo":
        return this.#answer(res, { ok: true, result: { url: this.webhook, pending_update_count: 0 } });
      case "deleteWebhook": {
        const held = this.holdDelete;
        if (held !== null) {
          this.holdDelete = null;
          await held;
        }
        this.webhook = "";
        return this.#answer(res, { ok: true, result: true });
      }
      case "getUpdates": {
        if (this.conflict) {
          this.conflict = false;
          this.#answer(res, { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates request" }, 409);
          for (const r of this.#conflicted.splice(0)) r();
          return;
        }
        const offset = Number(json?.offset ?? 0);
        this.#parked.push({ res, offset });
        res.on("close", () => { this.#parked = this.#parked.filter((p) => p.res !== res); });
        return this.#flush();
      }
      case "sendMessage":
      case "sendDocument":
      case "sendPhoto":
        this.#sent += 1;
        if (json?.reply_markup !== undefined) this.#keyboards.add(1000 + this.#sent);
        return this.#answer(res, { ok: true, result: { message_id: 1000 + this.#sent, date: 1, chat: { id: Number(json?.chat_id ?? (/name="chat_id"\r\n\r\n(-?\d+)/.exec(raw)?.[1] ?? 0)), type: "private" } } });
      case "editMessageReplyMarkup":
        if (!this.#keyboards.has(Number(json?.message_id))) return this.#answer(res, { ok: false, error_code: 400, description: "Bad Request: message is not modified" }, 400);
        return this.#answer(res, { ok: true, result: true });
      default:
        return this.#answer(res, { ok: true, result: true });
    }
  }
}

const said = (c: Call) => String(c.json?.text ?? "").replaceAll("\\", "");

test("blackbox HTTP: /telegram verify, create (webhook), pairing, inbound, reply with file and card, 409 stop, offset resume", { skip, timeout: 90_000 }, async () => {
  const bot = new FakeBot();
  await bot.start();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ workspace: "ws_home", workspace_name: "Home", station: a.id, name: "box-tg", joined: [], peers: [], removed_at: null, rig: null }));
  const out = join(a.data, "..", "tg-out");
  mkdirSync(out, { recursive: true });
  const env = { PATH: binOf("tgreply"), FAKE_OUT: out, FAKE_STATION: "a", STILLFAIL_TELEGRAM_API_URL: bot.origin };

  let station = await launch(a.data, a.app, env);
  try {
    const ask = (method: string, path: string, body?: unknown) => http(station.door, `/admin-api${path}`, { method, body });

    // verify: a token of no shape is refused before Telegram is asked; a good one says its bot and its webhook
    const bad = await ask("POST", "/telegram/verify", { botToken: "nope" });
    assert.equal(bad.status, 200, bad.text);
    assert.equal(bad.json.identity, null);
    assert.equal(bad.json.errors.length, 1);
    assert.equal(bot.calls.length, 0, "no call for a token of no shape");
    bot.webhook = "https://hooks.example.test/in";
    const good = await ask("POST", "/telegram/verify", { botToken: TOKEN });
    assert.equal(good.status, 200, good.text);
    assert.deepEqual(good.json.identity, { botId: "424242", username: "e2e_bot", botName: "E2E Bot", canJoinGroups: true, readsAllGroupMessages: false });
    assert.equal(good.json.webhook, "https://hooks.example.test/in");
    assert.deepEqual(good.json.errors, []);

    // create: a webhook is not taken over unasked; taken over, it is deleted (pending updates kept) and the bot polls
    const bind = { runtime: "claude", profile: "cc" };
    const refused = await ask("POST", "/telegram/connects", { bind, telegram: { botToken: TOKEN } });
    assert.equal(refused.status, 409, refused.text);
    assert.ok(refused.text.includes("hooks.example.test"), refused.text);
    assert.ok(!refused.text.includes(TOKEN), "no token in an answer");
    // (two requests of one bot at once: whichever order they run in, one connect is made and both are given its id)
    // (the first is held while Telegram is asked to let the webhook go, after it looked at the config and found no
    // connect of the bot; the second runs to its end meanwhile, so the first writes after the second did)
    let release!: () => void;
    bot.holdDelete = new Promise<void>((r) => (release = r));
    const firstCall = ask("POST", "/telegram/connects", { bind, telegram: { botToken: TOKEN, takeOverWebhook: true } });
    await bot.expect("deleteWebhook");
    const twin = await ask("POST", "/telegram/connects", { bind, telegram: { botToken: TOKEN, takeOverWebhook: true } });
    release();
    const created = await firstCall;
    assert.equal(created.status, 200, created.text);
    assert.equal(twin.status, 200, twin.text);
    const id: string = created.json.id;
    assert.equal(twin.json.id, id, "the same bot, at once, is the same connect");
    assert.equal((await ask("GET", "/overview")).json.connects.filter((c: Json) => c.kind === "telegram").length, 1, "one connect, not a second slug");
    assert.match(created.json.pairing.code, /^[2-9A-HJ-NP-Z]{8}$/);
    assert.equal(created.json.pairing.link, `https://t.me/e2e_bot?start=${created.json.pairing.code}`);
    assert.equal((await bot.expect("deleteWebhook")).json.drop_pending_updates, false);
    const firstPoll = await bot.expect("getUpdates");
    assert.ok(!created.text.includes(TOKEN) && !(await ask("GET", "/overview")).text.includes(TOKEN), "the token is never shown");
    const overview = (await ask("GET", "/overview")).json;
    assert.equal(overview.telegram, true);
    const shown = overview.connects.find((c: Json) => c.id === id);
    assert.equal(shown.kind, "telegram");
    assert.equal(shown.telegram.hasToken, true);
    assert.equal(shown.telegram.link, "https://t.me/e2e_bot");
    assert.equal(overview.telegramPairings.length, 1);
    assert.equal(Number(firstPoll.json.offset ?? 0), 0);

    // the same bot again is the same connect with a new code; its bot, token and users are read-only in a plain edit
    const again = await ask("POST", "/telegram/connects", { bind, telegram: { botToken: TOKEN } });
    assert.equal(again.status, 200, again.text);
    assert.equal(again.json.id, id);
    const code: string = again.json.pairing.code;
    assert.notEqual(code, created.json.pairing.code);
    const edited = await ask("PUT", `/connects/${id}`, { telegram: { botToken: "9:other" } });
    assert.equal(edited.status, 400, edited.text);
    assert.equal((await ask("PUT", `/connects/${id}`, { telegram: { users: [] } })).status, 200, "the same users are no change");
    assert.equal((await ask("PUT", `/connects/${id}`, { telegram: { users: [{ id: "1" }] } })).status, 400);

    // pairing: a stranger is told no, the person with the code is bound and welcomed
    const user = { id: 555, is_bot: false, first_name: "Alice", username: "alice" };
    const chat = { id: 555, type: "private", first_name: "Alice" };
    const welcome = bot.expect("sendMessage", (c) => String(c.json?.chat_id) === "555");
    bot.push({ update_id: 100, message: { message_id: 1, date: 1, chat, from: user, text: `/start ${code}` } });
    assert.ok((await welcome).json.text.length > 0);
    const paired = (await ask("GET", "/overview")).json.connects.find((c: Json) => c.id === id).telegram.users;
    assert.deepEqual(paired.map((u: Json) => [u.id, u.name]), [["555", "Alice"]]);
    assert.equal((await ask("GET", "/overview")).json.telegramPairings.length, 0, "a code is used once");

    // an inbound message opens a thread of the connect; the agent's reply goes out through the Bot API
    const reply = bot.expect("sendMessage", (c) => said(c).includes("tgreply-1"));
    bot.push({ update_id: 101, message: { message_id: 2, date: 2, chat, from: user, text: "hello from telegram" } });
    const replied = await reply;
    assert.equal(replied.json.chat_id, 555);
    // the agent is told the message as Node tells it: via telegram, from the person's name and @username
    const prompts = readdirSync(out).filter((f) => /^prompt-.*-1\.json$/.test(f)).map((f) => ({ at: statSync(join(out, f)).mtimeMs, text: readFileSync(join(out, f), "utf8").replaceAll('\\"', '"') }));
    const prompt = prompts.filter((p) => p.text.includes("hello from telegram")).sort((x, y) => y.at - x.at)[0]?.text; // (the newest: the directory outlives a run)
    assert.ok(prompt, "the first prompt was kept");
    assert.ok(prompt.includes('via="telegram"'), prompt);
    assert.ok(prompt.includes('from="Alice (@alice)"'), prompt);
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true });
    const thread = db.prepare("SELECT surface, channel, thread_ts FROM threads WHERE surface = ?").get(`telegram:${id}`) as Json;
    assert.equal(thread.surface, `telegram:${id}`);
    assert.equal(thread.channel, "tg_555");

    // a file and a question's buttons posted by the agent; the answer to a button is acknowledged
    const session = db.prepare("SELECT token FROM sessions LIMIT 1").get() as Json;
    writeFileSync(join(a.data, "report.txt"), "report-bytes-123");
    const doc = bot.expect("sendDocument");
    const question = bot.expect("sendMessage", (c) => said(c).includes("Which one"));
    const posted = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "chat_post", arguments: { to: `${thread.channel}/${thread.thread_ts}`, text: "Which one", files: [join(a.data, "report.txt")], card: { type: "options", options: [{ label: "Yes" }, { label: "No" }] } } } }),
    });
    assert.equal(posted.status, 200);
    assert.ok((await doc).raw.includes("report-bytes-123"));
    const keyboard = (await question).json.reply_markup.inline_keyboard.flat();
    assert.deepEqual(keyboard.map((b: Json) => b.text).slice(0, 2), ["Yes", "No"]);
    const answered = bot.expect("answerCallbackQuery");
    bot.push({ update_id: 102, callback_query: { id: "cb1", from: user, data: keyboard[0].callback_data, message: { message_id: 1003, date: 3, chat } } });
    assert.equal((await answered).json.callback_query_id, "cb1");

    // a question with no buttons (a text card) that a message then ends: its words are changed to say why, though
    // Telegram has no keyboard of it to take off
    const key = bot.expect("sendMessage", (c) => said(c).includes("Which key"));
    const post = await fetch(`http://127.0.0.1:${station.door}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${session.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "chat_post", arguments: { to: `${thread.channel}/${thread.thread_ts}`, text: "Which key", card: { type: "text", placeholder: "sk_x" } } } }),
    });
    assert.equal(post.status, 200);
    const keyId = (await key).json;
    assert.equal(keyId.reply_markup, undefined, "a text card has no keyboard");
    const ended = bot.expect("editMessageText");
    bot.push({ update_id: 104, message: { message_id: 4, date: 5, chat, from: user, text: "here it is" } });
    assert.ok((await ended).json.text.length > 0, "the card's words were changed to say it ended");

    // a second reader of the bot (409) stops the worker; a reconnect starts it again
    const stopped = bot.conflicted();
    bot.conflict = true;
    bot.push({ update_id: 105, message: { message_id: 3, date: 4, chat, from: user, text: "wake the poll" } });
    await stopped;
    const polls = () => bot.calls.filter((c) => c.method === "getUpdates").length;
    const before = polls();
    const resumed = bot.next("getUpdates");
    assert.equal((await ask("POST", `/connects/${id}/reconnect`, {})).status, 200);
    await resumed;
    assert.equal(polls(), before + 1, "one poll, from the restarted worker");

    // restart: the offset is kept (Node's file, read once the station has stopped) and the poll goes on from it
    await station.stop();
    const state = JSON.parse(readFileSync(join(a.data, "telegram-state.json"), "utf8"));
    const offset = Object.values(state.bots as Record<string, Json>)[0]!.offset as number;
    assert.ok(offset >= 105, `an offset kept: ${offset}`);
    const resumedPoll = bot.next("getUpdates");
    station = await launch(a.data, a.app, env);
    const resumedAt = await resumedPoll;
    assert.equal(resumedAt.json.offset, offset);
    db.close();
  } finally {
    await station.kill();
    await bot.stop();
  }
});
