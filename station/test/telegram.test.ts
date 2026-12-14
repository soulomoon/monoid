// Telegram bot connects: the Bot API client, MarkdownV2, update parsing, admission, the offset kept only once an update
// is kept, 409/401/429 and backoff, cards and their buttons, files, pairing, routes and state. The Bot API is an in-memory
// fake behind an injected fetch (no socket, no timer), time is a TestClock (test/hub-fakes.ts). The vectors in
// fixtures/telegram-vectors.json are the Pion station's too.
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duration } from "effect";
import { API_ORIGIN, type FetchLike, MAX_DOWNLOAD_BYTES, TelegramApiError, TelegramClient } from "../src/telegram/client.ts";
import { escapeV2, fallbackChunks, markdownChunks, toMarkdownV2 } from "../src/telegram/markdown.ts";
import { TelegramState } from "../src/telegram/state.ts";
import { MAX_USERS, TelegramSurface, addressOf, formatCard, parseUpdate, pollAction } from "../src/telegram/surface.ts";
import { type TelegramParts, makeTelegram, telegramStateKey } from "../src/telegram/index.ts";
import { telegramEntry, telegramRoutes } from "../src/api/routes/telegram.ts";
import { parseThreadAddress } from "../src/agents/instructions.ts";
import { ConfigFile } from "../src/ops/config.ts";
import { PrivateFile } from "../src/ops/files.ts";
import { tr } from "../src/ops/i18n.ts";
import type { ChatEvent, Handler } from "../src/sessions/chat.ts";
import { Hub } from "../src/sessions/hub.ts";
import { RemoteSurface, describe as describeConnect } from "../src/connects/remote.ts";
import { hubConfig } from "../src/sessions/config.ts";
import { Store } from "../src/store/store.ts";
import { FakeDriver, given, settle, testClock } from "./hub-fakes.ts";

type Json = any;

const vectors = JSON.parse(readFileSync(new URL("./fixtures/telegram-vectors.json", import.meta.url), "utf8"));

const TOKEN = `123456:${"A".repeat(35)}`;
const OTHER_TOKEN = `654321:${"B".repeat(35)}`;
const BOT = { id: 123456, is_bot: true, first_name: "My Bot", username: "my_bot", can_join_groups: true, can_read_all_group_messages: false };
const ALICE = { id: 987654321, is_bot: false, first_name: "Alice", username: "alice" };
const PRIVATE = { id: 987654321, type: "private" };
const GROUP = { id: -1001234567890, type: "supergroup", title: "Team" };
const viewer = { sub: "u1", email: "alice@example.com", name: "Alice", role: "owner", workspace: "", device: "d1" };

const dirs: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "stillfail-telegram-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Call = { method: string; params: Json; form?: Record<string, unknown>; url: string };

/// The Bot API in memory: methods by name, `getUpdates` held until a batch (or an error) is pushed or the request is
/// aborted, every call recorded. A token not in `bots` is refused as Telegram refuses one (401).
function makeFake() {
  const calls: Call[] = [];
  const bots = new Map<string, Json>([[TOKEN, BOT]]);
  const queue: Array<Json[] | { status: number; description: string; parameters?: Json } | (() => Promise<Json>)> = [];
  let waiters: Array<() => void> = [];
  const wake = () => waiters.splice(0).forEach((w) => w());
  let nextId = 500;
  const handlers: Record<string, (params: Json, call: Call) => Json | Promise<Json>> = {};
  const files = new Map<string, Uint8Array | (() => ReadableStream<Uint8Array>)>();
  const json = (status: number, body: Json) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fail = (status: number, description: string, parameters?: Json) => json(status, { ok: false, error_code: status, description, ...(parameters ? { parameters } : {}) });
  const fetchLike: FetchLike = async (input, init) => {
    const url = String(input instanceof URL ? input.href : typeof input === "string" ? input : input.url);
    assert.ok(url.startsWith(`${API_ORIGIN}/`), `only api.telegram.org is asked: ${url.replace(/bot[^/]+/, "bot<token>")}`);
    const file = /^https:\/\/api\.telegram\.org\/file\/bot([^/]+)\/(.+)$/.exec(url);
    if (file) {
      calls.push({ method: "file", params: { path: file[2] }, url });
      const got = files.get(file[2]!);
      if (got === undefined || !bots.has(file[1]!)) return new Response("no", { status: 404 });
      return new Response(typeof got === "function" ? got() : new Uint8Array(got), { status: 200 });
    }
    const m = /^https:\/\/api\.telegram\.org\/bot([^/]+)\/(\w+)$/.exec(url);
    assert.ok(m, `a Bot API url: ${url}`);
    const [, token, method] = m as RegExpExecArray;
    const body = init?.body;
    let params: Json = {};
    let form: Record<string, unknown> | undefined;
    if (typeof body === "string") params = JSON.parse(body);
    else if (body instanceof FormData) {
      form = Object.fromEntries(body.entries());
      params = Object.fromEntries([...body.entries()].filter(([, v]) => typeof v === "string"));
    }
    const call: Call = { method: method!, params, form, url };
    calls.push(call);
    const bot = bots.get(token!);
    if (bot === undefined) return fail(401, "Unauthorized");
    if (method === "getUpdates") {
      let next = queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve, reject) => {
          const sig = init?.signal;
          const onAbort = () => {
            waiters = waiters.filter((w) => w !== onWake);
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          };
          const onWake = () => {
            sig?.removeEventListener("abort", onAbort);
            resolve();
          };
          if (sig?.aborted) return onAbort();
          sig?.addEventListener("abort", onAbort, { once: true });
          waiters.push(onWake);
        });
        next = queue.shift() ?? [];
      }
      if (typeof next === "function") return next().then((v) => json(200, { ok: true, result: v }));
      if (!Array.isArray(next)) return fail(next.status, next.description, next.parameters);
      return json(200, { ok: true, result: next });
    }
    if (handlers[method!]) {
      const out = await handlers[method!]!(params, call);
      if (out instanceof Response) return out;
      return json(200, { ok: true, result: out });
    }
    switch (method) {
      case "getMe":
        return json(200, { ok: true, result: bot });
      case "getWebhookInfo":
        return json(200, { ok: true, result: { url: "" } });
      case "sendMessage":
      case "sendPhoto":
      case "sendDocument":
        return json(200, { ok: true, result: { message_id: nextId++, chat: { id: params.chat_id } } });
      case "getFile":
        return json(200, { ok: true, result: { file_id: params.file_id, file_path: `docs/${params.file_id}` } });
      default:
        return json(200, { ok: true, result: true });
    }
  };
  const of = (method: string) => calls.filter((c) => c.method === method);
  return {
    calls,
    bots,
    files,
    handlers,
    fetch: fetchLike,
    of,
    fail,
    push: (batch: (typeof queue)[number]) => {
      queue.push(batch);
      wake();
    },
    offsets: () => of("getUpdates").map((c) => c.params.offset ?? null),
  };
}

const message = (id: number, text: string, over: Json = {}, chat: Json = PRIVATE) => ({ message_id: id, from: ALICE, chat, text, ...over });
const update = (id: number, msg: Json, kind = "message") => ({ update_id: id, [kind]: msg });

/// A station's Telegram part over a config.json in a temp directory, the fake Bot API and a TestClock; `received` is
/// what the hub is handed. Connect `mybot` is in the config, with Alice paired.
async function world(opts: { receive?: (connect: string, event: ChatEvent) => Promise<void>; users?: Json[]; connects?: boolean; stateFile?: string; newCode?: () => string; file?: (path: string) => { write(text: string): Promise<void>; written(): Promise<void> } } = {}) {
  const dir = makeTemp();
  if (opts.stateFile !== undefined) writeFileSync(join(dir, "telegram-state.json"), opts.stateFile);
  const time = testClock();
  const fake = makeFake();
  const config = new ConfigFile(dir);
  const users = opts.users ?? [{ id: String(ALICE.id), name: "Alice", by: "alice@example.com", at: 1 }];
  config.update((doc) => {
    doc.profiles = [{ id: "cl", runtime: "claude", home: join(dir, "h") }];
    doc.connects = opts.connects === false ? [] : [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" }, workspace: "ws", telegram: { botToken: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", users } }];
  });
  const store = Store.open(":memory:", null, time.clock);
  const received: ChatEvent[] = [];
  const parts = makeTelegram({
    data: dir,
    store,
    config,
    receive: opts.receive ?? (async (_c, event) => void received.push(event)),
    bound: () => true,
    fetch: fake.fetch,
    clock: time.clock,
    station: () => "Mac",
    ...(opts.file !== undefined ? { stateFile: opts.file(join(dir, "telegram-state.json")) } : {}),
    ...(opts.newCode !== undefined ? { newCode: opts.newCode } : {}),
  });
  await parts.reconcile();
  await settle();
  const key = telegramStateKey({ id: "mybot", botId: "123456", workspace: "ws" });
  return {
    dir,
    time,
    fake,
    config,
    store,
    parts,
    received,
    key,
    surface: () => parts.chat("mybot") as TelegramSurface,
    close: async () => {
      await parts.close();
      store.close();
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;
const withWorld = async (opts: Parameters<typeof world>[0], f: (w: World) => Promise<void>) => {
  const w = await world(opts);
  try {
    await f(w);
  } finally {
    await w.close();
  }
};

describe("telegram client", () => {
  it("reports Telegram's status, never a URL or the token, and asks only api.telegram.org", async () => {
    const fake = makeFake();
    fake.bots.set(OTHER_TOKEN, BOT);
    const client = new TelegramClient({ token: TOKEN, fetch: fake.fetch });
    assert.equal((await client.getMe()).username, "my_bot");
    const bad = new TelegramClient({ token: `999999:${"C".repeat(35)}`, fetch: fake.fetch });
    await assert.rejects(() => bad.getMe(), (e: unknown) => e instanceof TelegramApiError && e.status === 401 && !e.message.includes("C".repeat(35)));
    fake.handlers.getMe = () => fake.fail(404, "Not Found") as unknown as Json;
    await assert.rejects(() => client.getMe(), (e: unknown) => e instanceof TelegramApiError && e.status === 404);
    // a failed fetch names its URL: the token is taken out
    const leaky = new TelegramClient({ token: TOKEN, fetch: async (url) => { throw new Error(`connect ECONNREFUSED ${String(url)}`); } });
    await assert.rejects(() => leaky.getMe(), (e: unknown) => e instanceof TelegramApiError && e.status === 0 && !(e as Error).message.includes(TOKEN) && (e as Error).message.includes("<token>"));
    // an error body that carries its parameters
    fake.handlers.getUpdates = undefined as never;
    const limited = new TelegramClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 7 } }), { status: 429 }) });
    await assert.rejects(() => limited.getMe(), (e: unknown) => e instanceof TelegramApiError && e.retryAfter === 7);
    const moved = new TelegramClient({ token: TOKEN, fetch: async () => new Response(JSON.stringify({ ok: false, error_code: 400, description: "group chat was upgraded", parameters: { migrate_to_chat_id: -1002 } }), { status: 400 }) });
    await assert.rejects(() => moved.sendMessage({}), (e: unknown) => e instanceof TelegramApiError && e.migrateTo === "-1002");
  });

  it("downloads by getFile and the file url, and stops a stream at the limit", async () => {
    const fake = makeFake();
    const client = new TelegramClient({ token: TOKEN, fetch: fake.fetch });
    fake.files.set("docs/f1", new Uint8Array([1, 2, 3]));
    assert.deepEqual([...(await client.download("f1"))], [1, 2, 3]);
    let pulled = 0;
    fake.files.set("docs/big", () => new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1024)); if (pulled >= 20) c.close(); } }));
    await assert.rejects(() => client.download("big", 2500), /exceeds size limit/);
    assert.ok(pulled <= 4, `aborted early, pulled ${pulled}`);
    assert.equal(MAX_DOWNLOAD_BYTES, 20 * 1024 * 1024);
    fake.handlers.getFile = () => ({ file_path: "../../etc/passwd" });
    await assert.rejects(() => client.download("x"), /no usable file path/);
  });
});

describe("telegram markdown and cards", () => {
  it("escapes as the vectors say (shared with the Pion station)", () => {
    for (const v of vectors.markdown) assert.equal(toMarkdownV2(v.input), v.v2, v.name);
    assert.equal(escapeV2("a.b`c\\d", "code"), "a.b\\`c\\\\d");
    assert.equal(escapeV2("a)b(c\\", "url"), "a\\)b(c\\\\");
  });

  it("splits long text, closing and opening a code block at each cut, every piece at most 4096 once converted", () => {
    for (const v of vectors.chunks) assert.deepEqual(markdownChunks(v.input, v.limit), v.out, v.name);
    const long = markdownChunks(`${".".repeat(5000)}\n\n\`\`\`js\n${"x();\n".repeat(1500)}\`\`\``);
    assert.ok(long.length >= 4);
    for (const c of long) assert.ok(c.v2.length <= 4096, `${c.v2.length}`);
    assert.ok(long.at(-1)!.v2.startsWith("```js"));
  });

  it("says a refused keyboard's last message in numbered words as the vectors say", () => {
    for (const v of vectors.fallbacks) assert.deepEqual(fallbackChunks(markdownChunks(v.text, v.limit), v.options, v.limit), v.out, v.name);
  });

  it("makes the card of a question as the vectors say, its callback data within 64 bytes", () => {
    for (const v of vectors.cards) assert.deepEqual(formatCard(v.message, v.card, v.lang), v.out, v.name);
    const options = Array.from({ length: 12 }, (_, i) => ({ label: `option ${i}`, recommended: i === 3 }));
    const { keyboard } = formatCard("q", { type: "options", options }, "en");
    assert.equal(keyboard.inline_keyboard.at(-1)[0].text, "option 3");
    for (const [row] of keyboard.inline_keyboard) assert.ok(Buffer.byteLength(row.callback_data) <= 64);
  });
});

describe("telegram updates", () => {
  it("parses each kind of update as the vectors say, and the places of its threads", () => {
    for (const c of vectors.parse.cases) assert.deepEqual(JSON.parse(JSON.stringify(parseUpdate(c.update, vectors.parse.bot, new Set(vectors.parse.users)))), c.parsed, c.name);
    const find = (name: string) => vectors.parse.cases.find((c: Json) => c.name === name).parsed;
    assert.equal(find("private text").event.message.threadTs, "tg_987654321");
    assert.equal(find("group mention").event.message.channel, "tg_-1001234567890");
    assert.equal(find("group mention").event.message.text, "status please");
    assert.equal(find("forum topic").event.message.threadTs, "tg_-1001234567890.t42");
    assert.equal(find("forum topic").event.message.quoted, undefined);
    assert.equal(find("reply to person").event.message.quoted, "5");
    assert.equal(find("largest photo").event.message.files[0].url, "tg-file:b");
    assert.equal(find("big document").event.message.files[0].url, null);
    assert.equal(find("group not addressed").event.message.addressed, false);
  });

  it("takes a stranger's message for nothing: no event, no answer, and its offset kept all the same", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([update(1, message(10, "let me in", { from: { id: 5, is_bot: false, first_name: "Eve" } }, { id: 5, type: "private" })), update(2, message(11, "hello"))]);
      await settle();
      assert.deepEqual(w.received.map((e) => (e.type === "message" ? e.message.text : "")), ["hello"]);
      assert.equal(w.fake.of("sendMessage").length, 0);
      assert.equal(w.parts.telegramState.offset(w.key), 3);
    });
  });
});

describe("telegram polling", () => {
  it("keeps an update's offset only once it is kept, and asks for it again after a failure", async () => {
    let fail = true;
    await withWorld({ receive: async () => { if (fail) { fail = false; throw new Error("busy"); } } }, async (w) => {
      w.fake.push([update(41, message(10, "one"))]);
      await settle();
      assert.equal(w.parts.telegramState.offset(w.key), null);
      w.fake.push([update(41, message(10, "one"))]);
      await w.time.adjust(1000);
      await settle();
      assert.equal(w.parts.telegramState.offset(w.key), 42);
      assert.deepEqual(w.fake.offsets().slice(0, 3), [null, null, 42]);
    });
  });

  it("leaves one message once in the hub when an update comes again", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    try {
      const same = update(7, message(10, "hello"));
      fake.push([same]);
      fake.push([same]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(state.offset("k"), 8);
      const thread = store.openThread("telegram:mybot", "tg_987654321", "tg_987654321", null, null);
      assert.equal(store.messageCount(thread.id), 1);
      assert.equal(hub.surface("mybot"), "telegram:mybot");
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("a refused chat's notice that Telegram refuses for now keeps the offset; one it can never take is passed", async () => {
    // (an ACP connect that binds no profile: its new chat is refused for good, and its thread is told so)
    const run = async (refuse: Json | null, f: (o: { state: TelegramState; fake: ReturnType<typeof makeFake>; time: ReturnType<typeof testClock>; push: () => void }) => Promise<void>) => {
      const dir = makeTemp();
      const time = testClock();
      const store = Store.open(":memory:", null, time.clock);
      const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "acp" } }] }, dir);
      const fake = makeFake();
      if (refuse !== null) fake.handlers.sendMessage = () => fake.fail(refuse.status, refuse.description) as unknown as Json;
      const state = new TelegramState(join(dir, "telegram-state.json"));
      const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
      const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
      hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
      try {
        fake.push([update(7, message(10, "hello"))]);
        await surface.start((ev) => hub.receive("mybot", ev));
        await settle();
        await f({ state, fake, time, push: () => fake.push([update(7, message(10, "hello"))]) });
      } finally {
        await surface.stop();
        await hub.shutdown();
        store.close();
      }
    };
    // 500: Telegram is failing for now. The update is kept, and comes again, and is passed once the notice went.
    await run({ status: 500, description: "Internal Server Error" }, async ({ state, fake, time, push }) => {
      assert.equal(fake.of("sendMessage").length, 1, "the notice was tried");
      assert.equal(state.offset("k"), null, "not acked: the update comes again");
      fake.handlers.sendMessage = undefined as never;
      push();
      await time.adjust(1000);
      await settle();
      assert.equal(state.offset("k"), 8, "the notice went: acked");
    });
    // 403 (the bot was blocked or kicked) and a chat or topic gone: no notice will ever go, so the update is passed
    for (const never of [{ status: 403, description: "Forbidden: bot was blocked by the user" }, { status: 400, description: "Bad Request: chat not found" }, { status: 400, description: "Bad Request: TOPIC_CLOSED" }, { status: 400, description: "Bad Request: message thread not found" }]) {
      await run(never, async ({ state, fake }) => {
        assert.equal(fake.of("sendMessage").length, 1, never.description);
        assert.equal(state.offset("k"), 8, `${never.description}: passed, so a dead chat blocks no other`);
      });
    }
    // a 400 that is no such thing (the words are wrong) is not passed
    await run({ status: 400, description: "Bad Request: message is too long" }, async ({ state }) => {
      assert.equal(state.offset("k"), null);
    });
  });

  it("tells a refused chat's thread once, again only to a message that mentions the bot or after a notice that did not go", async () => {
    // (a single-session connect that takes every message of a group and binds no profile: each is refused for good)
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "single-session", requireMention: false, bind: { runtime: "acp" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    try {
      await surface.start((ev) => hub.receive("mybot", ev));
      const say = async (id: number, text: string) => {
        const over = text.startsWith("@my_bot") ? { entities: [{ type: "mention", offset: 0, length: 7 }] } : {};
        fake.push([update(id, message(id, text, over, GROUP))]);
        await time.adjust(1000);
        await settle();
      };
      await say(1, "one");
      assert.equal(fake.of("sendMessage").length, 1, "the first refusal is told");
      await say(2, "two");
      await say(3, "three");
      assert.equal(fake.of("sendMessage").length, 1, "a thread already told is not told again by a message that does not mention the bot");
      await say(4, "@my_bot four");
      assert.equal(fake.of("sendMessage").length, 2, "a message that mentions the bot is told again");
      assert.equal(state.offset("k"), 5, "every update was passed");
      // a notice Telegram refuses for now leaves the thread untold: the update comes again and is told
      const other = { ...GROUP, id: -1009999999999 };
      fake.handlers.sendMessage = () => fake.fail(500, "Internal Server Error") as unknown as Json;
      fake.push([update(5, message(5, "five", {}, other))]);
      await time.adjust(1000);
      await settle();
      assert.equal(state.offset("k"), 5, "not acked: the update comes again");
      fake.handlers.sendMessage = undefined as never;
      const before = fake.of("sendMessage").length;
      fake.push([update(5, message(5, "five", {}, other))]);
      await time.adjust(1000);
      await settle();
      assert.equal(fake.of("sendMessage").length, before + 1, "told on the delivery after, as the mark of the failed one was undone");
      assert.equal(state.offset("k"), 6);
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("tells a refused chat of a connect that is not Telegram's every time, as before Telegram was added", async () => {
    // (the same refusal for good, on a Slack connect: no thread is marked as told, and a notice that fails still throws)
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "slack", mode: "single-session", requireMention: false, bind: { runtime: "acp" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    try {
      await surface.start((ev) => hub.receive("mybot", ev));
      for (const id of [1, 2, 3]) {
        fake.push([update(id, message(id, `m${id}`, {}, GROUP))]);
        await time.adjust(1000);
        await settle();
      }
      assert.equal(fake.of("sendMessage").length, 3, "each refusal of a thread is told: only a Telegram connect's is told once");
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("keeps a photo's file when its update comes again after the files could not be written", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [new FakeDriver("claude")], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    hub.actor = (() => ({ kick() {}, stop() {}, compact() {} })) as unknown as typeof hub.actor;
    const db = (store as unknown as { db: { exec(sql: string): void; prepare(sql: string): { get(): Json } } }).db;
    // (the files cannot be written the first time: a busy database in a handover, as a SQL trigger says it, no sleep)
    db.exec("CREATE TEMP TABLE tg_fail (fail INTEGER); INSERT INTO tg_fail VALUES (1); CREATE TEMP TRIGGER tg_busy BEFORE INSERT ON main.deferred_files WHEN (SELECT fail FROM tg_fail) BEGIN SELECT RAISE(ABORT, 'database is busy'); END");
    try {
      const photo = update(7, message(10, "", { photo: [{ file_id: "f1", file_unique_id: "u1", width: 10, height: 10, file_size: 100 }] }));
      fake.push([photo]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(state.offset("k"), null, "not delivered: its offset is kept");
      assert.equal(Number(db.prepare("SELECT count(*) AS c FROM entries").get().c), 0, "and its message is not kept without its files");
      db.exec("UPDATE tg_fail SET fail = 0");
      fake.push([photo]);
      await time.adjust(1000);
      await settle();
      assert.equal(state.offset("k"), 8);
      const thread = store.openThread("telegram:mybot", "tg_987654321", "tg_987654321", null, null);
      assert.equal(store.messageCount(thread.id), 1);
      assert.equal(Number(db.prepare("SELECT count(*) AS c FROM deferred_files").get().c), 1, "its file is recorded");
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("names its sender to the agent as Telegram calls them, with their @username in the parentheses (`from=\"<name> (@<username>)\"`)", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const claude = new FakeDriver("claude");
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [claude], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    try {
      assert.equal(await surface.userName(String(ALICE.id)), null);
      fake.push([update(7, message(10, "hello"))]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(await surface.userName(String(ALICE.id)), "Alice");
      const prompt = claude.last().prompts[0]!;
      assert.ok(prompt.includes(`<message via="telegram" connect="mybot"`) && prompt.includes(`from="Alice (@alice)" ts="10">\nhello\n</message>`), prompt);
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("names a sender with no username by their numeric id (`from=\"<name> (<id>)\"`)", async () => {
    const dir = makeTemp();
    const time = testClock();
    const store = Store.open(":memory:", null, time.clock);
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const claude = new FakeDriver("claude");
    const hub = new Hub({ config: () => cfg, store, chats: (id) => (id === "mybot" ? surface : undefined), drivers: [claude], mcpUrl: "http://127.0.0.1:1/mcp", internal: null });
    try {
      assert.equal(await surface.userName(String(ALICE.id)), null);
      fake.push([update(7, message(10, "hello", { from: { id: ALICE.id, is_bot: false, first_name: "Alice" } }))]);
      await surface.start((ev) => hub.receive("mybot", ev));
      await settle();
      assert.equal(await surface.userName(String(ALICE.id)), "Alice");
      const prompt = claude.last().prompts[0]!;
      assert.ok(prompt.includes(`<message via="telegram" connect="mybot"`) && prompt.includes(`from="Alice (${ALICE.id})" ts="10">\nhello\n</message>`), prompt);
    } finally {
      await surface.stop();
      await hub.shutdown();
      store.close();
    }
  });

  it("asks from the offset it kept after a restart", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    const state = new TelegramState(path);
    state.setOffset("k", 99);
    await state.written();
    const fake = makeFake();
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state: new TelegramState(path), users: () => new Set(), fetch: fake.fetch, clock: testClock().clock });
    await surface.start(async () => {});
    await settle();
    assert.deepEqual(fake.offsets(), [99]);
    await surface.stop();
  });

  it("stops for a conflict, tries nothing by itself, and starts again once reconnected", async () => {
    await withWorld({}, async (w) => {
      w.fake.push({ status: 409, description: "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running" });
      await settle();
      assert.deepEqual(w.parts.state("mybot"), { state: "error", error: tr("zh", "station.telegram.conflict") });
      const asked = w.fake.of("getUpdates").length;
      await w.time.adjust(10 * 60_000);
      await settle();
      assert.equal(w.fake.of("getUpdates").length, asked);
      await w.surface().refreshIdentity();
      await settle();
      assert.equal(w.fake.of("getUpdates").length, asked + 1);
      assert.equal((w.parts.state("mybot") as Json).state, "reconnecting");
    });
  });

  it("stops for a refused token, with a word of its own, and for a webhook that is set", async () => {
    await withWorld({}, async (w) => {
      w.fake.push({ status: 401, description: "Unauthorized" });
      await settle();
      assert.deepEqual(w.parts.state("mybot"), { state: "error", error: tr("zh", "station.telegram.badToken") });
    });
    await withWorld({}, async (w) => {
      w.fake.handlers.getWebhookInfo = () => ({ url: "https://hooks.example/x" });
      w.fake.push({ status: 409, description: "Conflict: can't use getUpdates method while webhook is active" });
      await settle();
      assert.equal((w.parts.state("mybot") as Json).error, tr("zh", "station.telegram.webhookSet", { url: "https://hooks.example/x" }));
    });
  });

  it("waits as Telegram's retry_after says, and backs off 1 s to 60 s, telling of it from the third failure", async () => {
    await withWorld({}, async (w) => {
      w.fake.push({ status: 429, description: "Too Many Requests", parameters: { retry_after: 7 } });
      await settle();
      await w.time.begun(1);
      const asked = () => w.fake.of("getUpdates").length;
      assert.equal(asked(), 1);
      await w.time.adjust(6999);
      await settle();
      assert.equal(asked(), 1);
      assert.equal((w.parts.state("mybot") as Json).state, "reconnecting");
      await w.time.adjust(1);
      await settle();
      assert.equal(asked(), 2);
    });
    // the sleeps asked of the clock, one failure after another
    const dir = makeTemp();
    const time = testClock();
    const slept: number[] = [];
    const clock = { ...time.clock, sleep: (d: Duration.Duration) => (slept.push(Duration.toMillis(d)), time.clock.sleep(d)) };
    const fake = makeFake();
    const flaky: FetchLike = async (input, init) => {
      if (String(input).endsWith("/getUpdates")) throw new Error("socket hang up");
      return fake.fetch(input, init);
    };
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state: new TelegramState(join(dir, "s.json")), users: () => new Set(), fetch: flaky, clock });
    const errors: [string | null, number][] = [];
    surface.onChange(() => errors.push([surface.socket().lastError, slept.length]));
    await surface.start(async () => {});
    await settle();
    for (const ms of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      await time.adjust(ms);
      await settle();
    }
    assert.deepEqual(slept.slice(0, 9), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    // (said once, as the third failure came: two sleeps were asked before it, the third after)
    assert.deepEqual(errors, [["Telegram getUpdates: 0 socket hang up", 2]]);
    await surface.stop();
  });

  it("says the station cannot keep messages after three failed batches, and clears it once one is taken", async () => {
    let fail = true;
    await withWorld({ receive: async () => { if (fail) throw new Error("busy"); } }, async (w) => {
      const same = update(41, message(10, "one"));
      w.fake.push([same]);
      await settle();
      assert.deepEqual(w.surface().socket(), { connected: true, lastError: null });
      for (const wait of [1000, 2000]) {
        w.fake.push([same]);
        await w.time.adjust(wait);
        await settle();
        if (wait === 1000) assert.deepEqual(w.surface().socket(), { connected: true, lastError: null });
      }
      assert.deepEqual(w.surface().socket(), { connected: false, lastError: tr("zh", "station.telegram.notKept") });
      assert.equal(w.parts.telegramState.offset(w.key), null);
      // (it stays said while the batch keeps failing, and is cleared by the first one taken)
      w.fake.push([same]);
      await w.time.adjust(4000);
      await settle();
      assert.deepEqual(w.surface().socket(), { connected: false, lastError: tr("zh", "station.telegram.notKept") });
      fail = false;
      w.fake.push([same]);
      await w.time.adjust(8000);
      await settle();
      assert.deepEqual(w.surface().socket(), { connected: true, lastError: null });
      assert.equal(w.parts.telegramState.offset(w.key), 42);
    });
  });

  it("ends a long poll that is out when it stops, asks nothing after, and takes no 409 after", async () => {
    await withWorld({}, async (w) => {
      await w.surface().stop();
      const asked = w.fake.of("getUpdates").length;
      w.fake.push({ status: 409, description: "Conflict: terminated by other getUpdates request" });
      await settle();
      assert.equal(w.fake.of("getUpdates").length, asked);
      assert.notEqual((w.parts.state("mybot") as Json).state, "error");
    });
  });

  it("classifies failures as the vectors say", () => {
    for (const v of vectors.pollActions) assert.deepEqual(pollAction(new TelegramApiError("getUpdates", v.status, v.description, v.retryAfter)), v.action);
  });
});

describe("telegram posting", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };

  it("sends text as MarkdownV2, once more as plain text where Telegram cannot read it", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = (p) => {
        if (p.parse_mode !== undefined) return w.fake.fail(400, "Bad Request: can't parse entities: Character '.' is reserved") as unknown as Json;
        return { message_id: 700 };
      };
      const id = await w.surface().post(thread, "Done. **Really** (1.5)", []);
      const sent = w.fake.of("sendMessage");
      assert.equal(sent.length, 2);
      assert.equal(sent[0]!.params.parse_mode, "MarkdownV2");
      assert.equal(sent[1]!.params.parse_mode, undefined);
      assert.equal(sent[1]!.params.text, "Done. **Really** (1.5)");
      assert.equal(id, "700");
    });
  });

  it("sends an options question as buttons, a text question without, a refused keyboard as numbered words", async () => {
    await withWorld({}, async (w) => {
      await w.surface().post({ channel: "tg_-1001234567890", threadTs: "tg_-1001234567890.t42", replyTo: "9" }, "Pick", [], { type: "options", options: [{ label: "A", recommended: true }, { label: "B" }] });
      const q = w.fake.of("sendMessage")[0]!.params;
      assert.deepEqual(q.reply_markup.inline_keyboard.map((r: Json) => r[0].callback_data), ["sf:1", "sf:0"]);
      assert.equal(q.message_thread_id, 42);
      assert.deepEqual(q.reply_parameters, { message_id: 9, allow_sending_without_reply: true });
      await w.surface().post(thread, "Key?", [], { type: "text", placeholder: "sk_x" });
      assert.equal(w.fake.of("sendMessage")[1]!.params.reply_markup, undefined);
      assert.match(w.fake.of("sendMessage")[1]!.params.text, /sk\\_x/);
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? (w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: 701 });
      await w.surface().post(thread, "Pick", [], { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] });
      const last = w.fake.of("sendMessage").at(-1)!.params;
      assert.equal(last.reply_markup, undefined);
      assert.equal(last.parse_mode, "MarkdownV2");
      assert.match(last.text, /1\\\. A\n2\\\. B — why/);
      // ...and it ends on that message, as the numbered words it was sent as, with no keyboard to take off (there is none)
      const asked = await w.surface().post(thread, "Pick", [], { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] });
      await w.surface().cardEnded(thread, asked, "Pick", { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] }, { why: "replaced" });
      const edit = w.fake.of("editMessageText").at(-1)!.params;
      assert.equal(edit.message_id, Number(asked));
      assert.equal(edit.parse_mode, "MarkdownV2");
      assert.match(edit.text, /^Pick\n\n1\\\. A\n2\\\. B — why\n\n_/, "the words it was sent as, the ended line under them");
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 0, "a refused keyboard is not taken off");
    });
  });

  it("a card sent as plain words is ended in plain words, and one sent as numbered words after a restart too", async () => {
    await withWorld({}, async (w) => {
      const card = { type: "options", options: [{ label: "A" }, { label: "B" }] };
      // (Telegram cannot read the markup: the words go as plain text, the keyboard stays)
      w.fake.handlers.sendMessage = (p) => (p.parse_mode !== undefined ? (w.fake.fail(400, "Bad Request: can't parse entities: Character '.' is reserved") as unknown as Json) : { message_id: 710 });
      const id = await w.surface().post(thread, "Pick a.b", [], card);
      assert.equal(id, "710");
      await w.surface().cardEnded(thread, id, "Pick a.b", card, { why: "replaced" });
      const edit = w.fake.of("editMessageText").at(-1)!.params;
      assert.equal(edit.parse_mode, undefined, "plain words are edited as plain words");
      assert.match(edit.text, /^Pick a\.b\n\n[^_\\]+$/, "no markup in the ended line either");
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1, "its keyboard stayed, so it is taken off");
      // the keyboard refused as well and the markup too: numbered plain words, after a restart (a new state on the same file)
      w.fake.handlers.sendMessage = (p) => (p.parse_mode !== undefined || p.reply_markup !== undefined ? (w.fake.fail(400, p.parse_mode !== undefined ? "Bad Request: can't parse entities: x" : "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: 720 });
      const both = await w.surface().post(thread, "Pick a.b", [], card);
      assert.equal(both, "720");
      await w.parts.telegramState.written();
      const state = new TelegramState(join(w.dir, "telegram-state.json"));
      const surface = new TelegramSurface({ connect: "mybot", stateKey: w.key, token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: w.fake.fetch, clock: w.time.clock });
      const before = w.fake.of("editMessageReplyMarkup").length;
      await surface.cardEnded(thread, both, "Pick a.b", card, { why: "replaced" });
      const later = w.fake.of("editMessageText").at(-1)!.params;
      assert.equal(later.parse_mode, undefined);
      assert.match(later.text, /^Pick a\.b\n\n1\. A\n2\. B\n\n[^_\\]+$/, "the numbered plain words it was sent as");
      assert.equal(w.fake.of("editMessageReplyMarkup").length, before, "no keyboard was there to take off");
    });
  });

  it("answers under a numeric message only: a button's cb- answer is posted plainly in the thread", async () => {
    await withWorld({}, async (w) => {
      await w.surface().post({ ...thread, replyTo: "cb-9" }, "Thanks", []);
      await w.surface().post({ ...thread, replyTo: "42" }, "Thanks", []);
      await w.surface().post({ ...thread, replyTo: "0" }, "Thanks", []);
      const sent = w.fake.of("sendMessage");
      assert.equal(sent.length, 3);
      assert.equal("reply_parameters" in sent[0]!.params, false);
      assert.deepEqual(sent[1]!.params.reply_parameters, { message_id: 42, allow_sending_without_reply: true });
      assert.equal("reply_parameters" in sent[2]!.params, false);
    });
  });

  it("refuses a file over 50 MB before it sends anything, sends images as photos and the rest as documents", async () => {
    await withWorld({}, async (w) => {
      const big = join(w.dir, "big.bin");
      writeFileSync(big, "");
      truncateSync(big, 51 * 1024 * 1024);
      const png = join(w.dir, "a.png");
      writeFileSync(png, Buffer.from([0x89, 0x50]));
      const txt = join(w.dir, "a.txt");
      writeFileSync(txt, "hi");
      await assert.rejects(() => w.surface().post(thread, "here", [{ name: "big.bin", path: big, size: 1 }]), /50 MB/);
      assert.equal(w.fake.of("sendMessage").length, 0);
      await w.surface().post({ channel: "tg_-1001234567890", threadTs: "tg_-1001234567890.t42" }, "here", [{ name: "a.png", path: png, size: 2 }, { name: "a.txt", path: txt, size: 2 }]);
      assert.equal(w.fake.of("sendPhoto").length, 1);
      assert.equal(w.fake.of("sendDocument").length, 1);
      assert.equal(w.fake.of("sendDocument")[0]!.params.chat_id, "-1001234567890");
      assert.equal(w.fake.of("sendDocument")[0]!.params.message_thread_id, "42");
    });
  });

  it("tells a blocked bot's agent why, waits a short retry_after once, and sends to the supergroup a group became", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = () => w.fake.fail(403, "Forbidden: bot was blocked by the user") as unknown as Json;
      await assert.rejects(() => w.surface().post(thread, "hi", []), (e: Error) => e.message.includes("blocked by the user") && !e.message.includes(TOKEN));
      let tries = 0;
      w.fake.handlers.sendMessage = () => (++tries === 1 ? (w.fake.fail(429, "Too Many Requests", { retry_after: 3 }) as unknown as Json) : { message_id: 9 });
      const sending = w.surface().post(thread, "hi", []);
      await w.time.begun(1);
      await w.time.adjust(3000);
      assert.equal(await sending, "9");
      assert.equal(tries, 2);
      w.fake.handlers.sendMessage = (p) => (p.chat_id === -42 ? (w.fake.fail(400, "Bad Request: group chat was upgraded to a supergroup chat", { migrate_to_chat_id: -1009 }) as unknown as Json) : { message_id: 11 });
      await w.surface().post({ channel: "tg_-42", threadTs: "tg_-42" }, "hi", []);
      assert.equal(w.fake.of("sendMessage").at(-1)!.params.chat_id, -1009);
    });
  });

  it("downloads a file by its id, refuses one Telegram does not give", async () => {
    await withWorld({}, async (w) => {
      w.fake.files.set("docs/f9", new Uint8Array([7]));
      assert.deepEqual([...(await w.surface().download({ id: "u", name: "a", size: 1, url: "tg-file:f9" }))], [7]);
      await assert.rejects(() => w.surface().download({ id: "u", name: "big.zip", size: 1, url: null }), /big\.zip/);
    });
  });
});

describe("telegram described to another station", () => {
  it("describes a Telegram connect to another station as its surface is", async () => {
    // (the Pion station's `connect_peer_test.pion` holds its own describing to this one literal)
    const dir = makeTemp();
    const time = testClock();
    const fake = makeFake();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    const cfg = hubConfig({ profiles: [{ id: "cl", runtime: "claude", home: join(dir, "h") }], connects: [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" } }] }, dir);
    const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
    const described = describeConnect(cfg.connects.find((c) => c.id === "mybot")!, "ws", surface);
    assert.deepEqual(described, {
      kind: "telegram",
      workspace: "ws",
      mode: "multi-session",
      requireMention: true,
      bind: { runtime: "claude" },
      botUserId: "123456",
      botId: "123456",
      botName: "My Bot",
      identity: { team: "", teamId: "", url: "https://t.me/my_bot", botUserId: "123456", botName: "My Bot", botImage: null, botId: "123456" },
      platform: "telegram",
      team: "123456",
      cards: true,
      loginCards: false,
      mention: ["[", "](tg://user?id=\u0001)"],
      link: "[\u0002](\u0001)",
      has: ["cardEnded", "download", "userName", "working"],
    });
    // a station that runs the chat says a person as Telegram does: the id is in the link once the person is known
    const remote = new RemoteSurface("mybot@st", { id: "mybot", origin: "st" } as never, "st", described, (async () => null) as never, null);
    assert.equal(remote.mention("555"), "[555](tg://user?id=555)");
  });
});

describe("telegram cards", () => {
  const card = (data: string, extra: Json = {}) => ({
    id: "q1",
    from: ALICE,
    data,
    message: { message_id: 30, date: 1, chat: PRIVATE, text: "Pick", reply_markup: { inline_keyboard: [[{ text: "Yes", callback_data: "sf:0" }], [{ text: "No", callback_data: "sf:1" }]] }, ...extra },
  });

  it("answers a button once, from the card as it stands, a second press and a stranger's apart", async () => {
    await withWorld({}, async (w) => {
      w.fake.push([update(1, card("sf:1"), "callback_query")]);
      await settle();
      const said = w.received[0] as Json;
      assert.deepEqual([said.message.ts, said.message.text, said.message.threadTs, said.message.user], ["cb-q1", "No", "tg_987654321", String(ALICE.id)]);
      assert.equal(w.fake.of("answerCallbackQuery").length, 1);
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
      assert.deepEqual(w.fake.of("editMessageReplyMarkup")[0]!.params.reply_markup, { inline_keyboard: [] });
      w.fake.push([update(2, { ...card("sf:0"), id: "q2" }, "callback_query")]);
      await settle();
      assert.equal(w.received.length, 1);
      assert.equal(w.fake.of("answerCallbackQuery")[1]!.params.text, tr("zh", "station.telegram.answeredBefore"));
      w.fake.push([update(3, { ...card("sf:0", { message_id: 31 }), id: "q3", from: { id: 5, is_bot: false, first_name: "Eve" } }, "callback_query")]);
      await settle();
      assert.equal(w.received.length, 1);
      assert.equal(w.fake.of("answerCallbackQuery")[2]!.params.text, undefined);
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
    });
  });

  it("answers a card from before a restart: its words are on the card", async () => {
    await withWorld({}, async (w) => {
      assert.equal(w.surface().identity()!.botName, "My Bot");
      w.fake.push([update(9, card("sf:0", { message_id: 77 }), "callback_query")]);
      await settle();
      assert.equal((w.received[0] as Json).message.text, "Yes");
    });
  });

  it("takes the buttons off a question that ended some other way", async () => {
    await withWorld({}, async (w) => {
      await w.surface().cardEnded({ channel: "tg_987654321", threadTs: "tg_987654321" }, "30", "Pick", { type: "options", options: [{ label: "Yes" }] }, { why: "replaced" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
      assert.equal(w.fake.of("editMessageText").length, 1);
      await w.surface().cardEnded({ channel: "tg_987654321", threadTs: "tg_987654321" }, "30", "Pick", { type: "options", options: [] }, { why: "message", by: "u", byTs: "cb-1" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
    });
  });
});

describe("telegram posting fallbacks", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
  const card = { type: "options", options: [{ label: "A" }, { label: "B", detail: "why" }] };
  const parseError = (w: { fake: Json }) => w.fake.fail(400, "Bad Request: can't parse entities: Character '.' is reserved") as unknown as Json;
  const buttonError = (w: { fake: Json }) => w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json;

  it("says the numbered words as plain words when the keyboard is refused first and then the markup", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? buttonError(w) : p.parse_mode !== undefined ? parseError(w) : { message_id: 702 });
      await w.surface().post(thread, "Pick", [], card);
      const last = w.fake.of("sendMessage").at(-1)!.params;
      assert.equal(last.reply_markup, undefined);
      assert.equal(last.parse_mode, undefined);
      assert.match(last.text, /1\. A\n2\. B — why/);
      assert.doesNotMatch(last.text, /\\/);
    });
  });

  it("says the numbered words as plain words when the markup is refused first and then the keyboard", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.sendMessage = (p) => (p.parse_mode !== undefined ? parseError(w) : p.reply_markup !== undefined ? buttonError(w) : { message_id: 703 });
      await w.surface().post(thread, "Pick", [], card);
      const last = w.fake.of("sendMessage").at(-1)!.params;
      assert.equal(last.reply_markup, undefined);
      assert.equal(last.parse_mode, undefined);
      assert.match(last.text, /1\. A\n2\. B — why/);
      assert.doesNotMatch(last.text, /\\/);
    });
  });
});

describe("telegram long cards", () => {
  const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
  // (paragraphs of 1,000 characters: four of them are two messages)
  const long = Array.from({ length: 4 }, (_, i) => `${String.fromCharCode(65 + i).repeat(1000)}`).join("\n\n");

  it("a long options card whose keyboard is refused ends with every option numbered, never its first part again", async () => {
    await withWorld({}, async (w) => {
      let next = 800;
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? (w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: next++ });
      const id = await w.surface().post(thread, long, [], { type: "options", options: [{ label: "Yes" }, { label: "No", detail: "safer" }] });
      const texts = w.fake.of("sendMessage").filter((c) => c.params.reply_markup === undefined).map((c) => String(c.params.text));
      assert.equal(new Set(texts.map((t) => t.replace(/\\/g, ""))).size, texts.length, "no text is sent twice");
      assert.match(texts.at(-1)!.replace(/\\/g, ""), /1\. Yes\n2\. No — safer/);
      assert.equal(texts.filter((t) => t.includes("A".repeat(50))).length, 1, "the first part is sent once");
      assert.equal(id, String(next - 1), "the message that has the options is the last");
    });
  });

  it("a keyboard refused on a card whose printed lines run over several messages sends no earlier part again", async () => {
    await withWorld({}, async (w) => {
      let next = 1000;
      w.fake.handlers.sendMessage = (p) => (p.reply_markup !== undefined ? (w.fake.fail(400, "Bad Request: BUTTON_DATA_INVALID") as unknown as Json) : { message_id: next++ });
      // (the detail is longer than a message: the lines the text prints are cut in more than one)
      const detail = Array.from({ length: 5 }, (_, i) => String.fromCharCode(97 + i).repeat(1000)).join("\n\n");
      await w.surface().post(thread, "Pick", [], { type: "options", options: [{ label: "Yes" }, { label: "No", detail }] });
      const texts = w.fake.of("sendMessage").filter((c) => c.params.reply_markup === undefined).map((c) => String(c.params.text));
      for (const ch of ["a", "b", "c", "d", "e"]) assert.equal(texts.filter((t) => t.includes(ch.repeat(50))).length, 1, `${ch} is sent once`);
      assert.match(texts.at(-1)!.replace(/\\/g, ""), /1\. Yes/, "the option the text did not print is numbered at the end");
    });
  });

  it("a long text card is ended on its last message", async () => {
    await withWorld({}, async (w) => {
      let next = 900;
      w.fake.handlers.sendMessage = () => ({ message_id: next++ });
      const id = await w.surface().post(thread, long, [], { type: "text" });
      assert.equal(w.fake.of("sendMessage").length >= 2, true, "more than one message");
      assert.equal(id, String(next - 1));
      await w.surface().cardEnded(thread, id, long, { type: "text" }, { why: "replaced" });
      assert.deepEqual(w.fake.of("editMessageText").map((c) => c.params.message_id), [Number(id)]);
    });
  });
});

describe("telegram cards ended", () => {
  it("takes no keyboard off a text card (it has none): Telegram refuses that, and the words still say why it ended", async () => {
    await withWorld({}, async (w) => {
      w.fake.handlers.editMessageReplyMarkup = () => w.fake.fail(400, "Bad Request: message is not modified") as unknown as Json;
      const thread = { channel: "tg_987654321", threadTs: "tg_987654321" };
      await w.surface().cardEnded(thread, "30", "Key?", { type: "text" }, { why: "replaced" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 0);
      assert.equal(w.fake.of("editMessageText").length, 1);
      // a keyboard Telegram will not take off does not keep the words from being said either
      await w.surface().cardEnded(thread, "31", "Pick", { type: "options", options: [{ label: "Yes" }] }, { why: "replaced" });
      assert.equal(w.fake.of("editMessageReplyMarkup").length, 1);
      assert.equal(w.fake.of("editMessageText").length, 2);
    });
  });
});

describe("telegram pairing", () => {
  const start = (id: number, text: string, from: Json = { id: 5, is_bot: false, first_name: "Eve", username: "eve" }) => update(id, message(id, text, { from }, { id: from.id, type: "private" }));

  it("binds a user by a code, once, only in a private chat and only while it lasts", async () => {
    await withWorld({ users: [] }, async (w) => {
      // no code made: a stranger's /start is not answered
      w.fake.push([start(1, "/start ABCDEFGH")]);
      await settle();
      assert.equal(w.fake.of("sendMessage").length, 0);
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      assert.match(made.code, /^[23456789A-HJ-NP-Z]{8}$/);
      assert.equal(made.link, `https://t.me/my_bot?start=${made.code}`);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null).map((p) => p.code), [made.code]);
      assert.deepEqual(w.parts.pairings.of("bob@example.com", null), []);
      // a group does not pair
      w.fake.push([update(2, message(20, `/start ${made.code}`, { from: { id: 5, is_bot: false, first_name: "Eve" } }, GROUP))]);
      await settle();
      assert.equal(w.fake.of("sendMessage").length, 0);
      w.fake.push([start(3, `/start ${made.code}`)]);
      await settle();
      assert.deepEqual(w.parts.connects().find((c) => c.id === "mybot")!.users.map((u) => [u.id, u.name, u.by]), [["5", "Eve", "alice@example.com"]]);
      assert.equal(w.fake.of("sendMessage")[0]!.params.text, tr("zh", "station.telegram.paired", { station: "Mac" }));
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
      // used: the same code again is wrong (for a code made after), and Eve is heard now
      const again = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      w.fake.push([start(4, `/start ${made.code}`, { id: 6, is_bot: false, first_name: "Mallory" })]);
      await settle();
      assert.equal(w.fake.of("sendMessage")[1]!.params.text, tr("zh", "station.telegram.pairInvalid"));
      assert.equal(w.parts.connects()[0]!.users.length, 1);
      w.fake.push([start(5, "hello")]);
      await settle();
      assert.equal(w.received.length, 1);
      assert.ok(again.code !== made.code);
    });
  });

  it("refuses a code after ten minutes, and goes quiet after five wrong ones", async () => {
    await withWorld({ users: [] }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      await w.time.adjust(10 * 60_000 + 1);
      w.fake.push([start(1, `/start ${made.code}`)]);
      await settle();
      // (expired: no code to guess, so no word either)
      assert.equal(w.fake.of("sendMessage").length, 0);
      assert.equal(w.parts.connects()[0]!.users.length, 0);
      await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      for (let i = 0; i < 6; i++) {
        w.fake.push([start(10 + i, "/start WRONGCOD")]);
        await settle();
      }
      assert.equal(w.fake.of("sendMessage").length, 5);
    });
  });

  it("answers a code with letters outside ASCII as wrong, moves on, and still pairs the next stranger", async () => {
    await withWorld({ users: [] }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      w.fake.push([start(1, "/start \u00c9BCDEFGH")]);
      await settle();
      assert.equal(w.fake.of("sendMessage")[0]!.params.text, tr("zh", "station.telegram.pairInvalid"));
      assert.equal(w.parts.connects()[0]!.users.length, 0);
      w.fake.push([start(2, `/start ${made.code}`, { id: 6, is_bot: false, first_name: "Frank" })]);
      await settle();
      assert.deepEqual(w.parts.connects()[0]!.users.map((u) => u.id), ["6"]);
      // the update was taken: the offset moved past both
      assert.equal(w.fake.offsets().at(-1), 3);
    });
  });

  it("answers wrong, not paired, when the connect went between the check and the write", async () => {
    await withWorld({ users: [] }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      const write = w.config.updateDurable.bind(w.config);
      // (another writer removes the connect after redeem looked, before its write)
      w.config.updateDurable = (f: (raw: Json) => void) =>
        write((raw: Json) => {
          raw.connects = [];
          f(raw);
        });
      w.fake.push([start(1, `/start ${made.code}`)]);
      await settle();
      assert.equal(w.fake.of("sendMessage")[0]!.params.text, tr("zh", "station.telegram.pairInvalid"));
      assert.equal(w.parts.connects().length, 0);
    });
  });

  it("refuses a 21st user, and never gives a user the pairing of another connect", async () => {
    const full = Array.from({ length: 20 }, (_, i) => ({ id: String(1000 + i), name: `u${i}` }));
    await withWorld({ users: full }, async (w) => {
      const made = await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      w.fake.push([start(1, `/start ${made.code}`)]);
      await settle();
      assert.equal(w.parts.connects()[0]!.users.length, 20);
    });
  });
});

describe("telegram routes", () => {
  const route = (parts: TelegramParts, w: World, over: Json = {}) =>
    telegramRoutes({ telegram: parts, config: w.config, data: w.dir, hub: () => undefined, overview: async () => ({ ok: true }), place: () => null, heldBy: async () => null, ...over });
  const call = async (routes: ReturnType<typeof route>, method: string, path: string, body: Json = {}, as: typeof viewer = viewer) => {
    for (const r of routes) {
      const m = r.pattern.exec(path);
      if (r.method === method && m) {
        const res = await r.handle({ method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: as, lang: "en" }, m.slice(1));
        return { status: res.status, body: JSON.parse(res.body.toString("utf8")) };
      }
    }
    throw new Error(`no route ${method} ${path}`);
  };

  it("tells a person whose pairing code the station cannot keep what to do next, and a connect just made stays without one", async () => {
    await withWorld({ connects: false, stateFile: "{garbage" }, async (w) => {
      const routes = route(w.parts, w);
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      const made = await call(routes, "POST", "/telegram/connects", body);
      assert.equal(made.status, 503);
      assert.equal(made.body.error, tr("en", "station.telegram.pairingNotKept"));
      assert.match(made.body.error, /New code/);
      assert.equal(w.config.raw().connects.length, 1, "the connect was made");
      const id = w.config.raw().connects[0].id;
      const again = await call(routes, "POST", `/telegram/connects/${id}/pairings`);
      assert.equal(again.status, 503, "a code asked for from the connect's page is refused the same way");
      assert.equal(again.body.error, tr("en", "station.telegram.pairingNotKept"));
      // the file put right: New code works
      writeFileSync(join(w.dir, "telegram-state.json"), '{"v":1,"bots":{},"pairings":[]}');
      const fresh = await call(routes, "POST", `/telegram/connects/${id}/pairings`);
      assert.equal(fresh.status, 200);
      assert.match(fresh.body.code, /^[A-Z2-9]{8}$/);
    });
  });

  it("a pairing code whose write fails is answered 503 pairingNotKept, kept nowhere and not told; the next one is kept", async () => {
    let failing = true;
    const real = (path: string) => new PrivateFile(path);
    await withWorld(
      {
        file: (path) => {
          const file = real(path);
          return { write: (text) => (failing ? Promise.reject(new Error("EIO: i/o error")) : file.write(text)), written: () => file.written() };
        },
      },
      async (w) => {
        const routes = route(w.parts, w);
        let told = 0;
        w.parts.onChange(() => told++);
        const before = told;
        const refused = await call(routes, "POST", "/telegram/connects/mybot/pairings");
        assert.equal(refused.status, 503);
        assert.equal(refused.body.error, tr("en", "station.telegram.pairingNotKept"));
        assert.deepEqual(w.parts.pairings.of("alice@example.com", null), [], "the code is kept nowhere");
        assert.equal(told, before, "no change is told for a code that was not kept");
        failing = false;
        const next = await call(routes, "POST", "/telegram/connects/mybot/pairings");
        assert.equal(next.status, 200);
        assert.equal(JSON.parse(readFileSync(join(w.dir, "telegram-state.json"), "utf8")).pairings[0].code, next.body.code, "the next one is on disk");
        assert.ok(told > before, "and told");
      },
    );
  });

  it("a token change for a connect deleted while Telegram was asked is 404 and writes nothing", async () => {
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      // (the connect is deleted while the fake getMe is pending)
      w.fake.handlers.getMe = () => {
        w.config.update((doc) => void (doc.connects = []));
        return BOT;
      };
      const put = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: TOKEN });
      assert.equal(put.status, 404);
      assert.equal(put.body.error, "unknown connect mybot");
      assert.deepEqual(w.config.raw().connects, [], "nothing was written back");
    });
  });

  it("a token change for a connect whose bot was another meanwhile is refused where it is written", async () => {
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      w.fake.handlers.getMe = () => {
        w.config.update((doc) => void (doc.connects[0].telegram.botId = "999"));
        return BOT;
      };
      const put = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: TOKEN });
      assert.equal(put.status, 400);
      assert.match(put.body.error, /my_bot/);
      assert.equal(w.config.raw().connects[0].telegram.botId, "999");
      assert.equal(w.config.raw().connects[0].telegram.botToken, TOKEN, "the token is as it was");
    });
  });

  it("a pairing for a connect deleted during the recheck is 404, not 500, and one that began moving or filled up there is refused", async () => {
    await withWorld({}, async (w) => {
      let moving = false;
      const routes = route(w.parts, w, { busy: () => moving });
      const recheck = w.parts.telegramState.recheck.bind(w.parts.telegramState);
      const during = (f: () => void) => {
        w.parts.telegramState.recheck = async () => {
          f();
          await recheck();
        };
      };
      during(() => w.config.update((doc) => void (doc.connects = [])));
      const gone = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(gone.status, 404);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
    });
    await withWorld({}, async (w) => {
      let moving = false;
      const routes = route(w.parts, w, { busy: () => moving });
      w.parts.telegramState.recheck = async () => void (moving = true);
      const busy = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(busy.status, 409);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
    });
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      w.parts.telegramState.recheck = async () => w.config.update((doc) => void (doc.connects[0].telegram.users = Array.from({ length: MAX_USERS }, (_, i) => ({ id: String(100 + i), name: `U${i}`, by: null }))));
      const full = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(full.status, 400);
      assert.equal(full.body.error, tr("en", "station.telegram.tooManyUsers"));
    });
  });

  it("a connect added while another station claimed it meanwhile is refused where it is written", async () => {
    await withWorld({ connects: false }, async (w) => {
      let claimed = false;
      let asked = 0;
      // (the claim appears while `putConnect` asks who else holds the bot, after its first look at the directory: only the
      // check where the connect is written sees it. The route asks once before, the put asks the second time)
      const routes = route(w.parts, w, {
        heldBy: async () => {
          if (++asked === 2) claimed = true;
          return null;
        },
        claimedElsewhere: () => (claimed ? "desktop" : null),
      });
      const made = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } });
      assert.equal(made.status, 409);
      assert.equal(made.body.error, tr("en", "station.connect.heldElsewhere", { station: "desktop" }));
      assert.equal(w.config.raw().connects.length, 0, "nothing was written");
    });
  });

  it("verifies a token, makes a connect once per bot with a code for its maker, and refuses what is not right", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w);
      const bad = await call(routes, "POST", "/telegram/verify", { botToken: "nope" });
      assert.deepEqual(bad.body.errors, [tr("en", "station.telegram.badToken")]);
      const refused = await call(routes, "POST", "/telegram/verify", { botToken: `999999:${"Z".repeat(35)}` });
      assert.deepEqual(refused.body.errors, [tr("en", "station.telegram.badToken")]);
      const good = await call(routes, "POST", "/telegram/verify", { botToken: TOKEN });
      assert.deepEqual(good.body, { identity: { botId: "123456", username: "my_bot", botName: "My Bot", canJoinGroups: true, readsAllGroupMessages: false }, webhook: null, errors: [] });
      // a webhook set: refused until the person agrees to its removal
      w.fake.handlers.getWebhookInfo = () => ({ url: "https://hooks.example/x" });
      const verified = await call(routes, "POST", "/telegram/verify", { botToken: TOKEN });
      assert.equal(verified.body.webhook, "https://hooks.example/x");
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      assert.equal((await call(routes, "POST", "/telegram/connects", body)).status, 409);
      assert.equal(w.fake.of("deleteWebhook").length, 0);
      const made = await call(routes, "POST", "/telegram/connects", { ...body, telegram: { botToken: TOKEN, takeOverWebhook: true } });
      assert.equal(made.status, 200);
      assert.deepEqual(w.fake.of("deleteWebhook").map((c) => c.params), [{ drop_pending_updates: false }]);
      assert.equal(made.body.id, "my-bot");
      assert.match(made.body.pairing.code, /^[2-9A-Z]{8}$/);
      const entry = w.config.raw().connects.find((c: Json) => c.id === "my-bot");
      assert.deepEqual([entry.kind, entry.telegram.botId, entry.telegram.username, entry.telegram.users], ["telegram", "123456", "my_bot", []]);
      // the same bot again: the connect it has, with a new code
      const again = await call(routes, "POST", "/telegram/connects", body);
      assert.equal(again.body.id, "my-bot");
      assert.equal(w.config.raw().connects.length, 1);
      assert.equal(w.fake.of("deleteWebhook").length, 1);
      // overview: no token anywhere
      const shown = w.parts.shown(entry);
      assert.equal(JSON.stringify(shown).includes(TOKEN), false);
      assert.equal((shown.telegram as Json).hasToken, true);
    });
  });

  it("gives a bot's connect that is full of people no new code when it is made again, as asking its code does", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w);
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      assert.equal((await call(routes, "POST", "/telegram/connects", body)).status, 200);
      w.config.update((doc) => {
        doc.connects[0].telegram.users = Array.from({ length: MAX_USERS }, (_, i) => ({ id: String(100 + i), name: `U${i}`, by: null }));
      });
      const before = w.parts.pairings.of("alice@example.com", null).length;
      const again = await call(routes, "POST", "/telegram/connects", body);
      assert.equal(again.status, 400);
      assert.equal(again.body.error, tr("en", "station.telegram.tooManyUsers"));
      assert.equal(w.parts.pairings.of("alice@example.com", null).length, before, "no code was made");
    });
  });

  it("refuses a bot another station of the workspace holds, and the editing of a bot's identity and users", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w, { heldBy: async (_ws: unknown, kind: string, own: Json) => (kind === "telegram" && own.botId === "123456" ? "desktop" : null) });
      const held = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } });
      assert.equal(held.status, 409);
      assert.match(held.body.error ?? JSON.stringify(held.body), /desktop/);
      assert.equal(w.config.raw().connects.length, 0);
    });
    const had = { botToken: TOKEN, botId: "123456", username: "my_bot", users: [{ id: "1", name: "A" }] };
    for (const bad of [{ botToken: OTHER_TOKEN }, { botId: "9" }, { username: "x_bot" }, { users: [{ id: "2" }] }]) assert.throws(() => telegramEntry(bad, had), /cannot be edited directly/);
    assert.deepEqual(telegramEntry({ botId: "123456", users: [{ id: "1", name: "A", by: null }] }, had), had);
    assert.throws(() => telegramEntry({ botToken: TOKEN }, null), /Telegram setup/);
  });

  it("refuses to change a moving connect's token, even when the move starts while Telegram is asked", async () => {
    await withWorld({}, async (w) => {
      let moving = false;
      const routes = route(w.parts, w, { busy: () => moving });
      // (the move begins while the fake getMe is pending: Telegram is asked after the first look at `busy`)
      w.fake.handlers.getMe = () => {
        moving = true;
        return { id: 123456, is_bot: true, first_name: "My Bot", username: "my_bot", can_join_groups: true, can_read_all_group_messages: false };
      };
      const put = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: TOKEN });
      assert.equal(put.status, 409);
      assert.equal(w.config.raw().connects[0].telegram.botToken, TOKEN, "the token is as it was");
      // a connect that was moving before is refused at once
      assert.equal((await call(routes, "POST", "/telegram/connects/mybot/pairings")).status, 409);
    });
  });

  it("refuses a create whose id another station of the workspace already holds", async () => {
    await withWorld({ connects: false }, async (w) => {
      const routes = route(w.parts, w, { claimedElsewhere: (_ws: unknown, id: string) => (id === "my-bot" ? "desktop" : null) });
      const made = await call(routes, "POST", "/telegram/connects", { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } });
      assert.equal(made.status, 409);
      assert.equal(made.body.error, tr("en", "station.connect.heldElsewhere", { station: "desktop" }));
      assert.equal(w.config.raw().connects.length, 0);
    });
  });

  it("refuses a bot another workspace of this station connected, naming nothing of it, and stays idempotent in its own", async () => {
    const codes = ["AAAA2222", "BBBB3333"];
    await withWorld({ connects: false, newCode: () => codes.shift()! }, async (w) => {
      const routes = route(w.parts, w, { place: () => ({ origin: "https://cloud.example", workspace: "wsHome", station: "Mac" }) });
      const a = { ...viewer, workspace: "wsA" };
      const b = { ...viewer, email: "bob@example.com", sub: "u2", workspace: "wsB" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      const first = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(first.status, 200);
      const other = await call(routes, "POST", "/telegram/connects", body, b);
      assert.equal(other.status, 409);
      assert.equal(other.body.error, tr("en", "station.telegram.botInUse"));
      const said = JSON.stringify(other.body);
      assert.equal(said.includes("wsA") || said.includes(first.body.id), false, "nothing of the other connect is named");
      assert.equal(w.config.raw().connects.length, 1);
      // its own workspace: the same connect, with a new code
      const again = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(again.status, 200);
      assert.equal(again.body.id, first.body.id);
      assert.deepEqual([first.body.pairing.code, again.body.pairing.code], ["AAAA2222", "BBBB3333"], "the later request's code replaced the first");
    });
  });

  it("refuses a create of a bot another workspace connects while this one is being made, where it writes", async () => {
    await withWorld({ connects: false }, async (w) => {
      const b = { ...viewer, email: "bob@example.com", sub: "u2", workspace: "wsB" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      // (wsA's connect appears after the first look at the bot's holders, while the station asks who else holds it: only the
      // check where the connect is written can see it)
      const heldBy = async () => {
        w.config.update((doc) => {
          doc.connects = [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" }, workspace: "wsA", telegram: { botToken: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", users: [] } }];
        });
        return null;
      };
      const routes = route(w.parts, w, { heldBy, place: () => ({ origin: "https://cloud.example", workspace: "wsHome", station: "Mac" }) });
      assert.equal(w.config.raw().connects.length, 0);
      const racing = await call(routes, "POST", "/telegram/connects", body, b);
      assert.equal(racing.status, 409);
      assert.equal(racing.body.error, tr("en", "station.telegram.botInUse"));
      assert.deepEqual(w.config.raw().connects.map((c: Json) => c.workspace), ["wsA"], "wsB's connect was not written beside it");
    });
  });

  it("a create whose id another connect of the workspace took while the station asked who holds the bot is 409 and overwrites nothing", async () => {
    await withWorld({ connects: false }, async (w) => {
      const a = { ...viewer, workspace: "wsA" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      const slack = { id: "my-bot", kind: "slack", mode: "multi-session", bind: { runtime: "claude" }, workspace: "wsA", slack: { botToken: "xoxb-1" } };
      // (the first look at who holds the bot picks the id; the second, as the connect is put, runs after another connect took it)
      let asked = 0;
      const heldBy = async () => {
        if (asked++ === 1) w.config.update((doc) => void (doc.connects = [slack]));
        return null;
      };
      const routes = route(w.parts, w, { heldBy });
      const made = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(made.status, 409);
      assert.equal(made.body.error, "connect my-bot is there already");
      assert.deepEqual(w.config.raw().connects, [slack], "the other connect was not overwritten");
    });
  });

  it("two creates of one bot in one workspace at once give one connect and the same id", async () => {
    const codes = ["CCCC4444", "DDDD5555"];
    await withWorld({ connects: false, newCode: () => codes.shift()! }, async (w) => {
      const a = { ...viewer, workspace: "wsA" };
      const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
      // (the first request waits while the station asks who else holds the bot; the second runs to the end meanwhile)
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => (release = resolve));
      let asked = 0;
      const heldBy = async () => {
        if (asked++ === 0) await waiting;
        return null;
      };
      const routes = route(w.parts, w, { heldBy });
      const first = call(routes, "POST", "/telegram/connects", body, a);
      await settle();
      const second = await call(routes, "POST", "/telegram/connects", body, a);
      assert.equal(second.status, 200);
      release();
      const done = await first;
      assert.equal(done.status, 200);
      assert.equal(done.body.id, second.body.id);
      assert.equal(w.config.raw().connects.length, 1, "one connect, not a second slug");
      assert.deepEqual([second.body.pairing.code, done.body.pairing.code], ["CCCC4444", "DDDD5555"], "each request got a code, in the order they asked, the later one replacing the first");
      assert.deepEqual(w.parts.pairings.of("alice@example.com", "wsA").map((p) => p.connect), [second.body.id]);
    });
  });

  it("a reused connect that is full or moving at write time is refused as the first look refuses it", async () => {
    for (const how of ["full", "moving"] as const) {
      await withWorld({ connects: false }, async (w) => {
        const a = { ...viewer, workspace: "wsA" };
        const body = { telegram: { botToken: TOKEN }, bind: { runtime: "claude" } };
        let moving = false;
        // (the same workspace connected the bot while the station asked who else holds it)
        const heldBy = async () => {
          const users = how === "full" ? Array.from({ length: MAX_USERS }, (_, i) => ({ id: String(100 + i), name: `U${i}`, by: null })) : [];
          w.config.update((doc) => {
            doc.connects = [{ id: "mybot", kind: "telegram", mode: "multi-session", bind: { runtime: "claude" }, workspace: "wsA", telegram: { botToken: TOKEN, botId: "123456", username: "my_bot", botName: "My Bot", users } }];
          });
          moving = how === "moving";
          return null;
        };
        const routes = route(w.parts, w, { heldBy, busy: () => moving });
        const made = await call(routes, "POST", "/telegram/connects", body, a);
        if (how === "full") {
          assert.equal(made.status, 400);
          assert.equal(made.body.error, tr("en", "station.telegram.tooManyUsers"));
        } else assert.equal(made.status, 409);
        assert.equal(w.config.raw().connects.length, 1);
        assert.equal(w.parts.pairings.of("alice@example.com", "wsA").length, 0, "no code was made");
      });
    }
  });

  it("makes codes and unbinds users for those who may, and keeps a bot's offset when its token changes, refusing another bot's", async () => {
    await withWorld({}, async (w) => {
      const routes = route(w.parts, w);
      w.parts.telegramState.setOffset(w.key, 55);
      const made = await call(routes, "POST", "/telegram/connects/mybot/pairings");
      assert.equal(made.status, 200);
      assert.equal(made.body.link, `https://t.me/my_bot?start=${made.body.code}`);
      assert.equal((await call(routes, "DELETE", "/telegram/connects/mybot/pairings")).status, 200);
      assert.equal((await call(routes, "DELETE", "/telegram/connects/mybot/pairings")).status, 404);
      assert.equal((await call(routes, "POST", "/telegram/connects/nope/pairings")).status, 404);
      // another bot's token
      w.fake.bots.set(OTHER_TOKEN, { ...BOT, id: 654321, username: "other_bot" });
      const other = await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: OTHER_TOKEN });
      assert.equal(other.status, 400);
      assert.match(JSON.stringify(other.body), /other_bot/);
      // the same bot's new token
      const fresh = `123456:${"Q".repeat(35)}`;
      w.fake.bots.set(fresh, BOT);
      assert.equal((await call(routes, "PUT", "/telegram/connects/mybot/token", { botToken: fresh })).status, 200);
      assert.equal(w.config.raw().connects[0].telegram.botToken, fresh);
      assert.equal(w.parts.telegramState.offset(w.key), 55);
      await w.parts.reconcile();
      await settle();
      assert.equal(w.fake.of("getUpdates").at(-1)!.url.includes(fresh), true);
      // unbind
      assert.equal((await call(routes, "DELETE", `/telegram/connects/mybot/users/${ALICE.id}`)).status, 200);
      assert.deepEqual(w.config.raw().connects[0].telegram.users, []);
      assert.equal((await call(routes, "DELETE", `/telegram/connects/mybot/users/${ALICE.id}`)).status, 404);
      // (a user taken away is heard no more)
      w.fake.push([update(1, message(10, "still here?"))]);
      await settle();
      assert.equal(w.received.length, 0);
    });
  });

  it("keeps no token in the overview and drops a deleted connect's state and codes", async () => {
    await withWorld({}, async (w) => {
      w.parts.telegramState.setOffset(w.key, 5);
      await w.parts.pairings.start("mybot", null, "alice@example.com", "Alice");
      assert.equal(JSON.stringify([w.parts.shown(w.config.raw().connects[0]), w.parts.pairings.of("alice@example.com", null)]).includes(TOKEN), false);
      w.config.update((doc) => {
        doc.connects = [];
      });
      await w.parts.reconcile();
      assert.equal(w.parts.telegramState.offset(w.key), null);
      assert.deepEqual(w.parts.pairings.of("alice@example.com", null), []);
    });
  });
});

describe("telegram state and addresses", () => {
  it("writes the state file as the Pion station does", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    const state = new TelegramState(path);
    const v = vectors.state.value;
    state.setOffset("ws|123456|mybot", v.bots["ws|123456|mybot"].offset);
    await state.addPairing(v.pairings[0], 0);
    await state.written();
    assert.equal(readFileSync(path, "utf8"), vectors.state.bytes);
    assert.equal(new TelegramState(path).offset("ws|123456|mybot"), 731000042);
    // a card's way of sending is kept after the pairings, as the Pion station writes it, and left out when there is none
    const tails = vectors.stateTails;
    const kept = new TelegramState(join(makeTemp(), "telegram-state.json"));
    for (const t of tails.value.tails) kept.addTail(t.connect, t.message, t.how);
    await kept.written();
    assert.equal(readFileSync(kept.path, "utf8"), '{"v":1,"bots":{},"pairings":[],"tails":' + JSON.stringify(tails.value.tails) + "}");
    assert.equal(kept.tail("mybot", "987654321:710"), "plain");
    assert.equal(new TelegramState(kept.path).tail("mybot", "987654321:720"), "fallback-plain", "read again from the file");
    // (the vector's bytes are the Pion station's: it reads them and writes them again as they are)
    const theirs = join(makeTemp(), "telegram-state.json");
    writeFileSync(theirs, tails.bytes);
    const again = new TelegramState(theirs);
    again.setOffset("ws|123456|mybot", 731000043);
    await again.written();
    assert.deepEqual(JSON.parse(readFileSync(theirs, "utf8")).tails, tails.value.tails, "the tails stay through another write");
  });

  it("keeps at most 200 ways of sending, the oldest let go, and drops those of a connect that left", async () => {
    const dir = makeTemp();
    const state = new TelegramState(join(dir, "telegram-state.json"));
    for (let i = 0; i < 205; i++) state.addTail(i % 2 === 0 ? "mybot" : "other", `1:${i}`, "plain");
    assert.equal(state.tail("mybot", "1:0"), null, "the oldest went");
    assert.equal(state.tail("other", "1:3"), null);
    assert.equal(state.tail("other", "1:5"), "plain", "the fifth added is the oldest kept");
    await state.written();
    assert.equal(JSON.parse(readFileSync(state.path, "utf8")).tails.length, 200);
    state.prune(new Set(), new Set(["mybot"]));
    await state.written();
    assert.deepEqual([...new Set(JSON.parse(readFileSync(state.path, "utf8")).tails.map((t: Json) => t.connect))], ["mybot"], "the connect that left takes its ways with it");
    state.prune(new Set(), new Set());
    await state.written();
    assert.equal("tails" in JSON.parse(readFileSync(state.path, "utf8")), false, "none: left out of the file");
  });

  it("a code whose write failed brings back the one it replaced only where its member has no live code since", async () => {
    const dir = makeTemp();
    const pending: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
    let hold = false;
    const real = new PrivateFile(join(dir, "telegram-state.json"));
    const file = {
      write: (text: string) => (hold ? new Promise<void>((resolve, reject) => pending.push({ resolve, reject })) : real.write(text)),
      written: () => real.written(),
    };
    const state = new TelegramState(join(dir, "telegram-state.json"), () => 0, file);
    const code = (c: string) => ({ connect: "mybot", workspace: null, code: c, by: "u", byName: "U", expiresAt: 100 });
    await state.addPairing(code("AAAA2222"), 0);
    // (two codes asked for by one member at once: both writes are under way, the first fails, the second is kept)
    hold = true;
    const first = state.addPairing(code("BBBB3333"), 0);
    const second = state.addPairing(code("CCCC4444"), 0);
    pending[0]!.reject(new Error("EIO: i/o error"));
    await assert.rejects(first, /could not be kept/);
    assert.deepEqual(
      state.pairings(0).map((p) => p.code),
      ["CCCC4444"],
      "the later code stands alone: the first one's replaced code is not brought back beside it",
    );
    pending[1]!.resolve();
    await second;
    // (and where nothing replaced it meanwhile, the failed code's own replaced one is back)
    const third = state.addPairing(code("DDDD5555"), 0);
    pending[2]!.reject(new Error("EIO: i/o error"));
    await assert.rejects(third, /could not be kept/);
    assert.deepEqual(state.pairings(0).map((p) => p.code), ["CCCC4444"], "the code it replaced is back");
  });

  it("never writes over a state file it cannot read, keeps offsets in memory, refuses codes, and says so", async () => {
    for (const bad of ["{garbage", '{"v":2}']) {
      const dir = makeTemp();
      const path = join(dir, "telegram-state.json");
      writeFileSync(path, bad);
      const time = testClock();
      const fake = makeFake();
      const state = new TelegramState(path);
      const surface = new TelegramSurface({ connect: "mybot", stateKey: "k", token: TOKEN, botId: "123456", username: "my_bot", state, users: () => new Set([String(ALICE.id)]), fetch: fake.fetch, clock: time.clock });
      fake.push([update(100, message(1, "hi"))]);
      await surface.start(async () => {});
      await settle();
      await state.written();
      assert.equal(readFileSync(path, "utf8"), bad, bad);
      assert.equal(state.offset("k"), 101);
      assert.deepEqual(fake.offsets(), [null, 101]);
      await assert.rejects(() => state.addPairing({ connect: "mybot", workspace: null, code: "ABCD2345", by: "u", byName: "U", expiresAt: 10 }, 0), /could not be kept/);
      state.prune(new Set(), new Set());
      assert.equal(state.removePairings("mybot"), false);
      await state.written();
      assert.equal(readFileSync(path, "utf8"), bad, bad);
      assert.equal(state.unwritable(), true);
      assert.deepEqual(surface.socket(), { connected: false, lastError: tr("zh", "station.telegram.stateUnwritable") });
      await surface.stop();
    }
    // a file that is not there is empty and writable, and a write that fails is said until one is kept
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    mkdirSync(path);
    const state = new TelegramState(path);
    assert.equal(state.unwritable(), true, "a directory where the file should be cannot be read");
    rmSync(path, { recursive: true });
    const fresh = new TelegramState(path);
    assert.equal(fresh.unwritable(), false);
    mkdirSync(path);
    fresh.setOffset("k", 5);
    await fresh.written();
    assert.equal(fresh.unwritable(), true);
    assert.equal(fresh.offset("k"), 5);
    rmSync(path, { recursive: true });
    fresh.setOffset("k", 6);
    await fresh.written();
    assert.equal(fresh.unwritable(), false);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).bots.k.offset, 6);
  });

  it("writes again, as the Pion station does, once a file it could not read is mended", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    writeFileSync(path, "{garbage");
    const state = new TelegramState(path);
    state.setOffset("k", 5);
    await state.written();
    assert.equal(state.unwritable(), true);
    assert.equal(readFileSync(path, "utf8"), "{garbage", "never written over");
    // the file is put right: the next write reads it again and keeps what was held in memory beside what it says
    writeFileSync(path, '{"v":1,"bots":{"other":{"offset":9}},"pairings":[]}');
    state.setOffset("k", 6);
    await state.written();
    assert.equal(state.unwritable(), false, "mended: no longer said unwritable");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { v: 1, bots: { other: { offset: 9 }, k: { offset: 6 } }, pairings: [] });
    // and a pairing code is taken again, not refused for ever
    await state.addPairing({ connect: "mybot", workspace: null, code: "ABCD2345", by: "u", byName: "U", expiresAt: 10 }, 0);
    await state.written();
    assert.equal(JSON.parse(readFileSync(path, "utf8")).pairings.length, 1);
  });

  it("a state file mended with a later offset than the one held is asked from the later one, and an earlier one never takes it back", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    writeFileSync(path, "{garbage");
    const state = new TelegramState(path);
    state.setOffset("k", 50);
    await state.written();
    assert.equal(state.unwritable(), true);
    // the file is put right, and says a later offset (another reader took its updates meanwhile)
    writeFileSync(path, '{"v":1,"bots":{"k":{"offset":80},"j":{"offset":7}},"pairings":[]}');
    state.setOffset("other", 1);
    await state.written();
    assert.equal(state.offset("k"), 80, "asked from the later offset, as the Pion station does");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).bots.k.offset, 80);
    // and where the file's is the earlier, the one held stays
    state.setOffset("j", 9);
    await state.written();
    assert.equal(state.offset("j"), 9);
  });

  it("leaves no pairing code past its time in the file, whatever writes it", async () => {
    const dir = makeTemp();
    const path = join(dir, "telegram-state.json");
    const dead = { connect: "mybot", workspace: null, code: "DEAD2345", by: "a", byName: "A", expiresAt: 1000 };
    const live = { connect: "mybot", workspace: null, code: "LIVE2345", by: "b", byName: "B", expiresAt: 9000 };
    writeFileSync(path, JSON.stringify({ v: 1, bots: {}, pairings: [dead, live] }));
    let now = 5000;
    const state = new TelegramState(path, () => now);
    state.setOffset("k", 1);
    await state.written();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pairings, [live], "an offset written drops the dead code");
    // a prune that changes nothing else still drops one that has run out since
    now = 10000;
    state.prune(new Set(["k"]), new Set(["mybot"]));
    await state.written();
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).pairings, [], "prune drops it");
  });

  it("names threads: chats, supergroups, forum topics, and not what is no address", () => {
    for (const a of vectors.addresses) assert.deepEqual(parseThreadAddress(a.address), a.parsed, a.address);
    assert.deepEqual(addressOf("tg_-1001234567890", "tg_-1001234567890.t42"), { chat: -1001234567890, topic: 42 });
    assert.equal(addressOf("tg_1", "tg_2"), null);
    assert.equal(parseThreadAddress("tg_abc/tg_abc"), null);
    assert.equal(parseThreadAddress("tg_1/tg_2"), null);
  });
});
