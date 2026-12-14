// Two accounts signed in at once on the native `core_runtime` (`live-contract-cloud-station.test.mjs`'s loopback
// cloud and station, `core_runtime_stdio`): started cold with no `account.switch`, each account's slot links its own
// station (one stream each), what the app asks of no workspace counts every account's (`slot_peers.pion`), and what
// the company's account sends and hears stays its own. Then the same data directory across both cores, in place: the
// account databases the TypeScript core's own database layer writes (`ts-account-db.mjs`) read whole by the Pion core,
// and those the Pion core writes opened by the TypeScript core's layer with nothing made again and no sidecar of a chat
// that is not there.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { nodeSql, openTsAccount, schemaOf } from "./ts-account-db.mjs";

const COMPANY = { sub: "u-company", email: "boss@example.com", name: "Boss", sid: "c" };

/// The account database `name` of `dir` (`databases/account-<sub>.db`), wherever the shell keeps it.
function dbFile(dir, name) {
  const file = fs.readdirSync(dir, { recursive: true }).map(String).find((n) => path.basename(n) === name);
  assert.ok(file, `${name} kept`);
  return path.join(dir, file);
}

/// What the TypeScript core's database layer reads of an account database the Pion core left: it opens it writable,
/// makes no table, index or trigger again (first or second time), and keeps no sidecar of a chat that is not there.
function tsReadsBack(file, sub, check) {
  const left = (() => {
    const sql = nodeSql(file, { readOnly: true });
    try {
      return schemaOf(sql);
    } finally { sql.close(); }
  })();
  const was = (() => {
    const a = openTsAccount(file, sub);
    try {
      return schemaOf(a.sql);
    } finally { a.close(); }
  })();
  // (the same tables, indexes and triggers whichever core made them: neither makes the other's again, schema.ts
  // `ensureChatColumns`, `chat_tag.pion` `ensure_chat_tag`)
  assert.deepEqual({ made: was.filter((x) => !left.includes(x)), dropped: left.filter((x) => !was.includes(x)) }, { made: [], dropped: [] }, `${sub}: the TypeScript core made nothing again of what the Pion core left`);
  const a = openTsAccount(file, sub);
  try {
    assert.equal(a.readOnly, false, `${sub}: opened writable, its version one the TypeScript core reads`);
    assert.deepEqual(schemaOf(a.sql), was, `${sub}: nothing made again as it opened a second time`);
    const orphans = a.sql.all("SELECT s.station, s.id FROM shared_sidecar s WHERE NOT EXISTS (SELECT 1 FROM chat c WHERE c.station = s.station AND c.id = s.id)");
    assert.deepEqual(orphans, [], `${sub}: no sidecar of a chat that is not there`);
    check(a);
  } finally { a.close(); }
}

export function registerMultiAccountTests({ Loopback, Core, signedIn, signedInToo, keepStorage, viewOf, onAbort, WS, WS_COMPANY, STATION_ID, BUILD }) {
  const twoSignedIn = (dataDir, server) => {
    signedIn(dataDir, server);
    signedInToo(dataDir, server, COMPANY);
    server.meWorkspaces.set("u-live", [{ id: WS, name: "Personal Workspace" }]);
    server.meWorkspaces.set("u-company", [{ id: WS_COMPANY, name: "Company Workspace" }]);
    keepStorage(dataDir, "device/prefs", { device: { workspace: WS } });
    keepStorage(dataDir, "device/choice", { workspaceOwners: { [WS_COMPANY]: "u-company", [WS]: "u-live" } });
  };
  const titlesOf = (v) => (v?.days ?? []).flatMap((d) => (d.items ?? []).map((item) => item.title));

  test("live contract: two accounts started cold link a station each; every account's marks, notices and waits said whole; each account's station kept in its own database", { timeout: 60_000 }, async (t) => {
    const server = await new Loopback().listen();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-multi-"));
    twoSignedIn(dataDir, server);
    const core = new Core(dataDir, server.origin);
    const state = { step: "two accounts start" };
    onAbort(t, core, server, state);
    try {
      await core.waitFor((m) => m.id === 0 && m.auth);
      assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD, locale: "en" })).error);
      core.send({ id: 10, subscribe: { topic: "workspaces" } });
      const entryOf = (v, sub) => (Array.isArray(v) ? v : []).find((e) => e.account?.sub === sub);
      await core.waitFor((m) => m.id === 10 && entryOf(viewOf(core, 10), "u-live")?.loaded && entryOf(viewOf(core, 10), "u-company")?.loaded, "both accounts loaded");
      state.step = "each account's station";
      const streams = () => [...server.sse];
      const personal = await core.call(2, "station.connect", { station: STATION_ID });
      assert.equal(personal.ok?.station, `${WS}/${STATION_ID}`, JSON.stringify(personal));
      await server.heard((e) => e.method === "GET" && e.path === "/events");
      const personalStream = streams()[0];
      const company = await core.call(3, "station.connect", { station: `${WS_COMPANY}/${STATION_ID}` });
      assert.equal(company.ok?.station, `${WS_COMPANY}/${STATION_ID}`, JSON.stringify(company));
      await server.heard((e) => e.method === "GET" && e.path === "/events" && streams().length === 2);
      const companyStream = streams().find((s) => s !== personalStream);
      assert.ok(companyStream, "the company's slot opened a stream of its own");
      // (each slot's own stream: its station's shared chats read and kept by its own slot, `/chats?shared=1` twice)
      await server.heard((e) => e.method === "GET" && e.path === "/chats" && e.url?.search === "?shared=1" && server.seen.filter((x) => x.path === "/chats" && x.url?.search === "?shared=1").length >= 2);
      state.step = "what is every account's";
      core.send({ id: 22, subscribe: { topic: "workspaceMarks" } });
      core.send({ id: 23, subscribe: { topic: "notify" } });
      core.send({ id: 24, subscribe: { topic: "status" } });
      core.send({ id: 25, subscribe: { topic: "doing" } });
      core.send({ id: 26, subscribe: { topic: "notices" } });
      await core.waitFor((m) => m.id === 22 && Object.keys(viewOf(core, 22)?.workspaces ?? {}).length === 2, "both workspaces marked");
      assert.deepEqual(Object.keys(viewOf(core, 22).workspaces).sort(), [WS, WS_COMPANY].sort());
      await core.waitFor((m) => m.id === 23 && (viewOf(core, 23)?.workspaces ?? []).length === 2, "both workspaces heard of");
      assert.deepEqual(viewOf(core, 23).workspaces.map((w) => w.id).sort(), [WS, WS_COMPANY].sort());
      for (const id of [24, 25, 26]) {
        await core.waitFor((m) => m.id === id && ("value" in m || "error" in m), `topic ${id}`);
        assert.ok(!core.messages.some((m) => m.id === id && "error" in m), `topic ${id} answered`);
      }
      // Non-primary account slot (`u-company`, `WS_COMPANY`) calls through `core_runtime` (`route_call` ->
      // `admit_call` -> `slot_routing` -> `emit_reply`): replies must carry handshake `conn` and `WS_COMPANY`'s `authGen`.
      state.step = "company slot calls";
      const latestAuth = [...core.messages].reverse().find((m) => m.id === 0 && m.auth)?.auth;
      assert.ok(latestAuth && typeof latestAuth.conn === "number" && latestAuth.conn > 0, "multi-account auth handshake present");
      const companyAuthGen = latestAuth.scopes?.[WS_COMPANY] ?? latestAuth.global;
      assert.equal(company.conn, latestAuth.conn, `company station.connect ok must carry conn: ${JSON.stringify(company)}`);
      assert.equal(company.authGen, companyAuthGen, `company station.connect ok must carry WS_COMPANY authGen: ${JSON.stringify(company)}`);
      const companyDraftKey = `new:${WS_COMPANY}`;
      const companyPut = await core.call(27, "draft.put", { key: companyDraftKey, text: "company slot draft" });
      assert.ok(!companyPut.error, JSON.stringify(companyPut));
      assert.equal(companyPut.conn, latestAuth.conn, `company draft.put ok must carry conn: ${JSON.stringify(companyPut)}`);
      assert.equal(companyPut.authGen, companyAuthGen, `company draft.put ok must carry WS_COMPANY authGen: ${JSON.stringify(companyPut)}`);
      const companyGet = await core.call(28, "draft.get", { key: companyDraftKey });
      assert.equal(companyGet.ok?.text, "company slot draft", JSON.stringify(companyGet));
      assert.equal(companyGet.conn, latestAuth.conn, `company draft.get ok must carry conn: ${JSON.stringify(companyGet)}`);
      assert.equal(companyGet.authGen, companyAuthGen, `company draft.get ok must carry WS_COMPANY authGen: ${JSON.stringify(companyGet)}`);
      const companyVault = await core.call(29, "vault.state", { workspace: WS_COMPANY });
      assert.ok(companyVault.ok !== undefined, JSON.stringify(companyVault));
      assert.equal(companyVault.conn, latestAuth.conn, `company vault.state ok must carry conn: ${JSON.stringify(companyVault)}`);
      assert.equal(companyVault.authGen, companyAuthGen, `company vault.state ok must carry WS_COMPANY authGen: ${JSON.stringify(companyVault)}`);
      // Secondary-account `link.parse` must route to `u-company` slot instead of primary `dev` returning null (P0-2).
      const companyLink = await core.call(30, "link.parse", { url: `${server.origin}/w/${WS_COMPANY}/s/${STATION_ID}/chats/7` });
      assert.equal(companyLink.ok?.opens, "chat", `secondary link.parse must resolve: ${JSON.stringify(companyLink)}`);
      assert.equal(companyLink.ok?.workspace, WS_COMPANY, JSON.stringify(companyLink));
      assert.equal(companyLink.ok?.station, STATION_ID, JSON.stringify(companyLink));
      assert.equal(companyLink.ok?.chat, "7", JSON.stringify(companyLink));
      // Secondary-account board composer key `new:<ws>:board:<id>` must route to `u-company` without `auth_stale` (P0-1).
      const companyBoard = await core.call(31, "composer.text", { key: `new:${WS_COMPANY}:board:card-7`, station: `${WS_COMPANY}/${STATION_ID}`, text: "company board note" });
      assert.ok(!companyBoard.error, `secondary board composer.text must succeed: ${JSON.stringify(companyBoard)}`);
      assert.ok(!core.messages.some((m) => typeof m.id === "number" && m.id < 0), "nothing said of the slots' own shadows");
      // (each account's station's chat shown by its own slot before the core stops: what was waited on above is the
      // station hearing `GET /chats?shared=1`, not the core taking its answer, which a wake does after the app's
      // messages, never the messages themselves. A slot lists the loopback station, linked under its bare address,
      // only as its own workspace is the one in view (`station_briefs_for_scope`), so each is looked at in turn, as a
      // person switching workspaces does)
      state.step = "each account's station's chat shown";
      core.send({ id: 32, subscribe: { topic: "chats", scope: WS_COMPANY } });
      core.send({ id: 33, subscribe: { topic: "chats", scope: WS } });
      await core.waitFor((m) => m.id === 33 && titlesOf(viewOf(core, 33)).length > 0, "the personal station's chat shown");
      assert.ok(!(await core.call(34, "prefs.set", { workspace: WS_COMPANY })).error, "the company's workspace looked at");
      await core.waitFor((m) => m.id === 32 && titlesOf(viewOf(core, 32)).length > 0, "the company's station's chat shown");
      await core.close();
      // each account's station read and kept by its own slot, in its own database
      for (const [name, sub, binding] of [["account-u-live.db", "u-live", WS], ["account-u-company.db", "u-company", WS_COMPANY]]) {
        const { DatabaseSync } = await import("node:sqlite");
        const db = new DatabaseSync(dbFile(dataDir, name), { readOnly: true });
        try {
          assert.deepEqual(db.prepare("SELECT id FROM chat").all().map((r) => r.id), ["chat-1"], `${sub}: its station's chat kept`);
          const bindings = JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'membership:station_bindings'").get()?.value ?? "{}");
          assert.deepEqual(Object.keys(bindings), [binding], `${sub}: its own workspace's station bound alone`);
        } finally { db.close(); }
      }
      state.step = "what the TypeScript core reads of them";
      tsReadsBack(dbFile(dataDir, "account-u-company.db"), "u-company", (a) => {
        assert.equal(a.docs.workspace(WS_COMPANY)?.name, "Company Workspace");
        assert.equal(a.docs.workspace(WS), undefined, "nothing of the personal workspace");
        // (a loopback station is linked under the address the slot's core says it by: `attach_loopback_transport`)
        assert.ok(a.chats.chat(STATION_ID, "chat-1"), "the company station's chat read as the TypeScript core reads it");
      });
      tsReadsBack(dbFile(dataDir, "account-u-live.db"), "u-live", (a) => {
        assert.equal(a.docs.workspace(WS)?.name, "Personal Workspace");
        assert.equal(a.docs.workspace(WS_COMPANY), undefined, "nothing of the company workspace");
        assert.ok(a.chats.chat(STATION_ID, "chat-1"), "the personal station's chat read as the TypeScript core reads it");
      });
      assert.deepEqual(server.broken, [], "every request is one still.fail cloud and the station take");
    } finally {
      state.ended = true;
      await core.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("live contract: two accounts' databases the TypeScript core wrote are read whole by the Pion core in place, and read back by the TypeScript core after", { timeout: 60_000 }, async (t) => {
    const server = await new Loopback().listen();
    server.cloudDown = true;
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pion-live-contract-cross-core-"));
    twoSignedIn(dataDir, server);
    // (each account's database as the TypeScript core left it: its `/v1/me`, its workspace and its station's chats)
    fs.mkdirSync(path.join(dataDir, "databases"), { recursive: true });
    const now = 1700000000000;
    for (const [sub, email, ws, name, chat] of [["u-live", "lin@example.com", WS, "Personal Workspace", "Personal plan"], ["u-company", COMPANY.email, WS_COMPANY, "Company Workspace", "Company plan"]]) {
      const a = openTsAccount(path.join(dataDir, "databases", `account-${sub}.db`), sub);
      try {
        a.docs.putAccountDoc("me", { user: { sub, email, name: sub }, workspaces: [{ id: ws, name, role: "owner", created_at: 1700000000, stations: 1, members: 1 }], relay_urls: [], invitations: [] }, now, null);
        a.docs.putWorkspace(ws, { id: ws, name, rev: 1, role: "owner", members: [{ sub, email, role: "owner" }], stations: [{ id: STATION_ID, name: "Contract Station", online: true }] }, now);
        a.chats.putChat(`${ws}/${STATION_ID}`, { id: `chat-${sub}`, session: `s-${sub}`, thread: 7, title: chat, lastActiveAt: now, mineOf: [{ email }] });
      } finally { a.close(); }
    }
    const core = new Core(dataDir, server.origin);
    const state = { step: "the Pion core over the TypeScript core's databases" };
    onAbort(t, core, server, state);
    try {
      await core.waitFor((m) => m.id === 0 && m.auth);
      assert.ok(!(await core.call(1, "client.device", { app: "desktop", build: BUILD, locale: "en" })).error);
      core.send({ id: 10, subscribe: { topic: "workspaces" } });
      const entryOf = (v, sub) => (Array.isArray(v) ? v : []).find((e) => e.account?.sub === sub);
      const both = () => entryOf(viewOf(core, 10), "u-live")?.workspaces?.length === 1 && entryOf(viewOf(core, 10), "u-company")?.workspaces?.length === 1;
      await core.waitFor((m) => m.id === 10 && both(), "both accounts' workspaces as kept");
      assert.equal(entryOf(viewOf(core, 10), "u-company").workspaces[0].id, WS_COMPANY);
      assert.equal(entryOf(viewOf(core, 10), "u-live").workspaces[0].id, WS);
      core.send({ id: 11, subscribe: { topic: "workspace", workspace: WS_COMPANY } });
      core.send({ id: 12, subscribe: { topic: "workspace", workspace: WS } });
      await core.waitFor((m) => m.id === 11 && viewOf(core, 11)?.name === "Company Workspace", "the company workspace as kept");
      await core.waitFor((m) => m.id === 12 && viewOf(core, 12)?.name === "Personal Workspace", "the personal workspace as kept");
      assert.equal(viewOf(core, 11).stations?.[0]?.id, STATION_ID, "its station roster as kept");
      core.send({ id: 13, subscribe: { topic: "chats", scope: WS_COMPANY } });
      core.send({ id: 14, subscribe: { topic: "chats", scope: WS } });
      await core.waitFor((m) => m.id === 13 && titlesOf(viewOf(core, 13)).includes("Company plan"), "the company's chat as kept");
      await core.waitFor((m) => m.id === 14 && titlesOf(viewOf(core, 14)).includes("Personal plan"), "the personal chat as kept");
      assert.ok(!titlesOf(viewOf(core, 13)).includes("Personal plan") && !titlesOf(viewOf(core, 14)).includes("Company plan"), "each its own");
      core.send({ id: 15, subscribe: { topic: "workspaceMarks" } });
      await core.waitFor((m) => m.id === 15 && Object.keys(viewOf(core, 15)?.workspaces ?? {}).length === 2, "both workspaces marked");
      await core.close();
      state.step = "the TypeScript core again";
      tsReadsBack(dbFile(dataDir, "account-u-company.db"), "u-company", (a) => {
        assert.equal(a.docs.workspace(WS_COMPANY)?.name, "Company Workspace");
        assert.equal(a.chats.chat(`${WS_COMPANY}/${STATION_ID}`, "chat-u-company")?.title, "Company plan", "its chat as it wrote it");
      });
      tsReadsBack(dbFile(dataDir, "account-u-live.db"), "u-live", (a) => {
        assert.equal(a.docs.workspace(WS)?.name, "Personal Workspace");
        assert.equal(a.chats.chat(`${WS}/${STATION_ID}`, "chat-u-live")?.title, "Personal plan");
      });
      assert.deepEqual(server.broken, []);
    } finally {
      state.ended = true;
      await core.stop();
      await server.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
