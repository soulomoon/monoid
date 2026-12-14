// What a viewer marks, as admin/mod.rs answers it: read positions, names, pins, keeping, dismissing, closing a card,
// widget states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Admin, readOnlyMay } from "../src/api/admin.ts";
import type { Request } from "../src/api/request.ts";
import { Store, newMessage } from "../src/store/store.ts";
import { StationParts } from "../src/parts.ts";
import { CodedRefusal, code } from "../src/ops/notice-code.ts";
import { choiceConfirms, matchCloseCardOption } from "../src/store/card-choice.ts";

const viewer = { sub: "u", email: "a@x", name: "A", role: "member", workspace: "w", device: "d" };
const readers: any = { names: new Map(), read: async (op: string, a: any) => JSON.stringify({ op, id: a.id }) };

function rig() {
  const store = Store.open(":memory:", null);
  store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
  const chat = store.openThread("ember", "CHAT", "1.1", null, "a@x");
  const slack = store.openThread("slack", "C1", "2.2", null, null);
  store.insertMessage(newMessage(chat.id, "1.2", "person", "a@x", "hi"));
  store.insertMessage(newMessage(chat.id, "1.3", "agent", "s1", "which one?"));
  const admin = new Admin(readers, { store });
  const ask = async (method: string, path: string, body?: unknown) => {
    const r: Request = { method, path, query: [], headers: {}, body: Buffer.from(body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body)), viewer, lang: "en" };
    const a = await admin.handle(r);
    return [a.status, JSON.parse(String(a.body))] as const;
  };
  return { store, chat, slack, ask };
}

test("read positions, names, keeping and dismissing", async () => {
  const { store, chat, slack, ask } = rig();
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: 1 }), [200, { viewer: "a@x", thread: chat.id, n: 1 }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: 0 }), [200, { viewer: "a@x", thread: chat.id, n: 1 }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: 1.5 }), [400, { error: "n must be an integer", errorCode: { key: "station.admin.badN" } }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/read`, { n: "x" }), [400, { error: "n must be an integer", errorCode: { key: "station.admin.badN" } }]);
  assert.equal((await ask("PUT", `/threads/${chat.id}/read`, "{")).join(), [400, { error: "invalid JSON" }].join());
  assert.deepEqual(await ask("PUT", `/threads/999/read`, { n: 1 }), [404, { error: "unknown thread 999", errorCode: { key: "station.refused.chat.gone" } }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/title`, { title: "  named  " }), [200, { op: "thread", id: String(chat.id) }]);
  assert.equal(store.getThread(chat.id)!.title, "named");
  assert.equal((await ask("PUT", `/threads/${slack.id}/title`, { title: "x" }))[0], 400);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/keep`), [200, { kept: true }]);
  assert.deepEqual([...store.keptChats("a@x")], [chat.id]);
  assert.deepEqual(await ask("DELETE", `/threads/${chat.id}/keep`), [200, { kept: false }]);
  assert.deepEqual([...store.keptChats("a@x")], []);
  assert.equal((await ask("PUT", `/threads/${chat.id}/dismissed`, { n: 1 }))[0], 404);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/dismissed`, { n: 2 }), [200, { dismissed: { thread: chat.id, n: 2 } }]);
  const [n] = store.insertMessage({ ...newMessage(chat.id, "1.4", "agent", "s1", "deploy?"), card: { type: "options", options: [{ label: "no", action: "close" }] } });
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/closed-card`, { n }), [400, { error: "option must be one the agent offered", errorCode: { key: "station.admin.badOption" } }]);
  for (const bad of [0, "x", 1.5]) assert.deepEqual(await ask("PUT", `/threads/${chat.id}/closed-card`, { n: bad, option: "no" }), [400, { error: "n must be an integer", errorCode: { key: "station.admin.badN" } }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/closed-card`, { n, option: " no " }), [200, { closedCard: { thread: chat.id, n } }]);
  assert.equal(store.readPosition("a@x", chat.id), n);
});

test("hiding is a personal mark, can be undone, and does not archive the chat", async () => {
  const { store, chat, ask } = rig();
  const changes: unknown[] = [];
  store.subscribe((change) => changes.push(change));
  assert.equal(readOnlyMay({ method: "PUT", path: `/threads/${chat.id}/hidden` }), true);
  assert.equal((await ask("PUT", `/threads/${chat.id}/hidden`, { hidden: "yes" }))[0], 400);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/hidden`, { hidden: true }), [200, { hidden: true }]);
  assert.deepEqual(store.db.prepare("SELECT viewer, thread FROM hidden_chats").all().map((r) => [r.viewer, r.thread]), [["a@x", chat.id]]);
  assert.equal(store.getThread(chat.id)!.hiddenAt, null);
  assert.deepEqual(changes.at(-1), { type: "hidden", viewer: "a@x", thread: chat.id, hidden: true });
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/hidden`, { hidden: false }), [200, { hidden: false }]);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM hidden_chats").get()!.n, 0);
  assert.equal(readOnlyMay({ method: "PUT", path: `/threads/${chat.id}/muted` }), true);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/muted`, { muted: true }), [200, { muted: true }]);
  assert.deepEqual(await ask("PUT", `/threads/${chat.id}/muted`, { muted: false }), [200, { muted: false }]);
  store.close();
});

test("sessions' names, pins and widget states", async () => {
  const { store, ask } = rig();
  assert.deepEqual(await ask("POST", "/sessions/s1/title", { title: "x".repeat(100) }), [200, { ok: true }]);
  assert.equal(store.getSession("s1")!.title, "x".repeat(80));
  assert.deepEqual(await ask("POST", "/sessions/nope/title", {}), [404, { error: "unknown session nope", errorCode: { key: "station.refused.chat.gone" } }]);
  assert.deepEqual(await ask("PUT", "/sessions/s1/pin"), [200, { session: "s1", pinned: true }]);
  assert.deepEqual(await ask("DELETE", "/sessions/s1/pin"), [200, { session: "s1", pinned: false }]);
  assert.deepEqual(await ask("PUT", "/sessions/s1/widget-state", { state: {} }), [400, { error: "path is required" }]);
  assert.deepEqual(await ask("PUT", "/sessions/s1/widget-state", { path: "w.html", state: { modelContent: { a: 1 } } }), [200, { ok: true }]);
  assert.equal(store.widgetState("s1", "w.html"), '{"modelContent":{"a":1}}');
  assert.equal((await ask("PUT", "/sessions/s1/widget-state", { path: "w.html", state: "x".repeat(17000) }))[0], 400);
});

test("a card is closed by its option's id when it gives ids, keeping its own label, and never by a wrong id", async () => {
  const store = Store.open(":memory:", null);
  store.insertSession({ key: "s1", connect: "ds", runtime: "claude", profile: "cc", workspace: "/w/s1", token: "t", createdAt: 1, lastActiveAt: 1 });
  const chat = store.openThread("ember", "CHAT", "1.1", null, "a@x");
  store.insertMessage(newMessage(chat.id, "1.2", "person", "a@x", "hi"));
  const told: [string, string | undefined][] = [];
  let refused: string | CodedRefusal | null = null;
  const parts = new StationParts();
  parts.cardChoice("mcpServer", { may: () => refused, chosen: (_v, _c, option, _at, optionId) => void told.push([option, optionId]) });
  const admin = new Admin(readers, { store, parts });
  const ask = async (body: unknown) => {
    const r: Request = { method: "PUT", path: `/threads/${chat.id}/closed-card`, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer, lang: "en" };
    const a = await admin.handle(r);
    return [a.status, JSON.parse(String(a.body))] as const;
  };
  const kept = (n: number) => store.db.prepare("SELECT option FROM card_choices WHERE thread = ? AND n = ?").get(chat.id, n)?.option ?? null;
  const closed = (n: number) => store.db.prepare("SELECT 1 FROM closed_cards WHERE thread = ? AND n = ?").get(chat.id, n) !== undefined;
  // (posted by a station speaking Chinese)
  const post = (ts: string, ids: boolean) => store.insertMessage({
    ...newMessage(chat.id, ts, "agent", "s1", "批准吗？"),
    card: {
      type: "options",
      options: [
        { ...(ids ? { id: "confirm" } : {}), label: "批准并应用", action: "close", recommended: true },
        { ...(ids ? { id: "decline" } : {}), label: "拒绝", action: "close" },
      ],
      mcpServer: { ask: "mcp_1", action: "upsert", name: "docs" },
    },
  })[0];

  const n = post("1.3", true);
  assert.equal((await ask({ n }))[0], 400, "neither a label nor an id");
  assert.equal((await ask({ n, option: " ", optionId: " " }))[0], 400);
  // Who may choose is asked first: refused, the card stays.
  refused = "Only workspace owners or admins can approve MCP server changes.";
  assert.deepEqual(await ask({ n, option: "Approve and apply", optionId: "confirm" }), [403, { error: refused }]);
  assert.equal(closed(n), false);
  // A coded refusal of the part says its code beside the same words.
  refused = new CodedRefusal(refused, { errorCode: code("station.refused.mcp.askGone") });
  assert.deepEqual(await ask({ n, option: "Approve and apply", optionId: "confirm" }), [403, { error: refused.message, errorCode: { key: "station.refused.mcp.askGone" } }]);
  assert.equal(closed(n), false);
  refused = null;
  // A wrong id closes nothing, even with a label of the card's beside it.
  assert.equal((await ask({ n, option: "批准并应用", optionId: "nope" }))[0], 409);
  assert.equal(closed(n), false);
  assert.equal((await ask({ n, option: "批准并应用", optionId: "decline " }))[0], 200, "the id decides, not the label");
  assert.deepEqual([kept(n), told], ["拒绝", [["拒绝", "decline"]]]);

  // The label shown in the viewer's language (not the card's) closes it by its id; the card's own label is kept.
  const n2 = post("1.4", true);
  assert.deepEqual(await ask({ n: n2, option: "Approve and apply", optionId: "confirm" }), [200, { closedCard: { thread: chat.id, n: n2 } }]);
  assert.deepEqual([kept(n2), told.at(-1)], ["批准并应用", ["批准并应用", "confirm"]]);
  // Only its id: the same.
  const n3 = post("1.5", true);
  assert.equal((await ask({ n: n3, optionId: "confirm" }))[0], 200);
  assert.deepEqual([kept(n3), told.at(-1)], ["批准并应用", ["批准并应用", "confirm"]]);

  // A card from before ids: its label decides; an id asked for is not the part's to go by.
  const n4 = post("1.6", false);
  assert.equal((await ask({ n: n4, option: "Approve and apply", optionId: "confirm" }))[0], 409, "a label not the card's closes nothing");
  assert.equal(closed(n4), false);
  assert.equal((await ask({ n: n4, option: " 拒绝 ", optionId: "confirm" }))[0], 200);
  assert.deepEqual([kept(n4), told.at(-1)], ["拒绝", ["拒绝", undefined]]);
  store.close();
});

test("choiceConfirms: the id wins over the label, a blank id falls back to it, both trimmed", () => {
  assert.equal(choiceConfirms("anything", "Yes", " confirm "), true);
  assert.equal(choiceConfirms("Yes", "Yes", "decline"), false);
  assert.equal(choiceConfirms(" Yes ", "Yes", "   "), true);
  assert.equal(choiceConfirms("No", "Yes", ""), false);
  assert.equal(choiceConfirms(" Yes ", "Yes"), true);
  assert.equal(choiceConfirms("No", "Yes"), false);
});

test("a card whose only id is on a non-closing option is still chosen by label", () => {
  const card = { type: "options", options: [{ label: "Yes", action: "close" }, { label: "Later", id: "later", action: "reply" }] };
  assert.deepEqual(matchCloseCardOption(card, "Yes", "later"), { label: "Yes" });
  assert.equal(matchCloseCardOption(card, "Later", "later"), null);
  const ids = { type: "options", options: [{ label: "Yes", id: "yes", action: "close" }] };
  assert.equal(matchCloseCardOption(ids, "Yes", "nope"), null);
  assert.deepEqual(matchCloseCardOption(ids, "x", "yes"), { label: "Yes", id: "yes" });
});
