// A chat moved between a Node station and a Pion one (this host) over real iroh and back, each way, both under the real
// launcher (cross-engine-harness.ts): what the other asks of a plan answered, the hand-over back a told step
// (move/told.ts), its files byte for byte, its messages and usage carried, answered there and home again.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createSocket } from "node:dgram";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Station, Twins, addon, closers, commandOf, controlPlane, fresh, mcp, readJson, script, skip, turn, until, type Made } from "./cross-engine-harness.ts";

/// A UDP port free now below the system's ephemeral range (Linux's from 32768, macOS's from 49152): one a station's
/// own `:0` binds, here or in a file run beside this one, never takes before the station it is picked for binds it.
async function freeUdpPort(): Promise<number> {
  for (let port = 20000 + Math.floor(Math.random() * 10000); ; port = 20000 + ((port - 20000 + 1) % 12000)) {
    const socket = createSocket("udp4");
    const bound = await new Promise<boolean>((r) => {
      socket.once("error", () => r(false));
      socket.bind(port, "127.0.0.1", () => r(true));
    });
    await new Promise<void>((r) => socket.close(() => r()));
    if (bound) return port;
  }
}

/// The files a test put in a chat's room (`paths`), by their path: each one's mode and its bytes' hash (what each
/// station puts there of its own, its agents' skills, is that station's).
function treeOf(dir: string, paths = ["notes.md", "deep/er/blob.bin", "run.sh"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of paths) {
    const full = join(dir, p);
    if (!existsSync(full)) continue;
    out[p] = `${(statSync(full).mode & 0o777).toString(8)} ${createHash("sha256").update(readFileSync(full)).digest("hex")}`;
  }
  return out;
}

/// A row of a station's store now (the program writing it is another process: each read opened and closed).
function rowOf<T>(s: Station, sql: string, ...args: (string | number)[]): T | undefined {
  const db = s.db();
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return db.prepare(sql).get(...args) as T | undefined;
  } finally {
    db.close();
  }
}


test("a chat moved between a Node station and a Pion one and back, each way, twice: move.open on there, its files byte for byte, its messages and usage carried, answered there, back with everything once and answered home", { skip, timeout: 240_000 }, async () => {
  const twins = new Twins();
  let at = "start";
  try {
    twins.plane = await controlPlane();
    twins.client = await addon!.bind({ secretKey: randomBytes(32), alpns: [Buffer.from("client/1")], relayUrls: [], discovery: false, bindAddr: "127.0.0.1:0" });
    closers.push(() => void twins.client.close().catch(() => undefined));
    twins.scripts = fresh("scripts-mixed");
    writeFileSync(join(twins.scripts, "nudge.sh"), script([["nudge", mcp(1, "chat_post", { to: "$TO", text: "named it", title: "Mixed chat", kind: "all_done", done: "named the chat" })]]));
    const [nodePort, pionPort] = [await freeUdpPort(), await freeUdpPort()];
    twins.stations = [await twins.station("node", { port: nodePort, later: true }), await twins.station("pion", { port: pionPort, later: true })];
    for (const s of twins.stations) await twins.launch(s);
    const [node, pion] = twins.stations as [Station, Station];
    // (each told its peers by the plane: online there, which a station is after up to 15 s of looking for a relay)
    for (const s of twins.stations) await until(`${s.kind}: online at the plane`, () => readJson(join(s.data, "run", "presence.json"))?.online === true, s.tail, 30_000);
    assert.ok(commandOf(node.takenOver().at(-1)!).includes("main.js"), `node: ${commandOf(node.takenOver().at(-1)!)}`);
    assert.ok(commandOf(pion.takenOver().at(-1)!).includes("stillfail-station-pion"), `pion: ${commandOf(pion.takenOver().at(-1)!)}`);

    for (const [from, to] of [[node, pion], [pion, node]] as [Station, Station][]) {
      const way = `${from.kind} → ${to.kind}`;
      at = `${way}: a chat`;
      const said = await from.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(said.status, 200, said.text);
      const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
      const only = { scripts: twins.scripts, stations: [from] } as unknown as Twins;
      await turn(only, [made], `${from.kind}-first`, [["post", mcp(1, "chat_post", { to: "$TO", text: `first on ${from.kind}`, title: "Moving", kind: "all_done", done: "answered" })]]);
      const room = (s: Station) => rowOf<{ workspace: string }>(s, "SELECT workspace FROM sessions WHERE key = ?", made.key)?.workspace;
      const ws = room(from)!;
      writeFileSync(join(ws, "notes.md"), `# notes\nwritten on ${from.kind}\n`);
      mkdirSync(join(ws, "deep", "er"), { recursive: true });
      writeFileSync(join(ws, "deep", "er", "blob.bin"), randomBytes(200_000));
      writeFileSync(join(ws, "run.sh"), "#!/bin/sh\necho moved\n");
      chmodSync(join(ws, "run.sh"), 0o755);
      const files = treeOf(ws);
      assert.equal(Object.keys(files).length, 3, JSON.stringify(files));
      const texts = async (s: Station, thread: number) => {
        const r = await s.ask("GET", `/threads/${thread}/entries`);
        assert.equal(r.status, 200, `${s.kind}: ${r.text}`);
        return (r.json.entries as any[]).filter((e) => e.kind === "message").map((e) => String(e.text ?? ""));
      };
      const usage = (s: Station) => rowOf<{ n: number }>(s, "SELECT COUNT(*) AS n FROM usage WHERE session = ?", made.key)?.n ?? 0;
      await until(`${way}: its usage counted where it is`, () => usage(from) >= 1, from.tail);
      const usedBefore = usage(from);
      const before = await texts(from, made.thread);

      // ── moved: the other says moving is on there, the chat goes whole ──
      at = `${way}: move`;
      const page = async (s: Station, other: Station) => (await s.ask("GET", `/move?to=${other.id}`)).json;
      const itemOf = (p: any) => p?.modules?.find((m: any) => m.id === "chats")?.items?.find((x: any) => x.id === made.key);
      await until(`${way}: the chat movable`, async () => itemOf(await page(from, to))?.state === "here", () => from.tail(), 30_000);
      const moved = await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true });
      assert.equal(moved.status, 202, `${way}: ${moved.text}`);
      await until(`${way}: the chat there`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "there" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      assert.equal(rowOf<{ station: string }>(from, "SELECT station FROM handed_over WHERE session = ?", made.key)?.station, to.id);
      const there = await until(`${way}: its room there`, () => room(to), to.tail);
      assert.deepEqual(treeOf(there), files, `${way}: its files byte for byte`);
      const threadThere = rowOf<{ thread: number }>(to, "SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", made.key)!.thread;
      assert.deepEqual(await texts(to, threadThere), before, `${way}: its messages there`);
      assert.equal(usage(to), usedBefore, `${way}: its usage there`);
      // (its login known there by the same key on both engines: nothing lent, nothing shared for it)
      for (const st of [from, to]) assert.ok(!(JSON.parse(readFileSync(join(st.data, "config.json"), "utf8")).profiles as any[]).some((p) => p.share !== undefined), `${way}: no share made on ${st.kind}`);

      // ── answered there ──
      at = `${way}: there`;
      const onlyThere = { scripts: twins.scripts, stations: [to] } as unknown as Twins;
      await turn(onlyThere, [{ key: made.key, thread: threadThere }], `${to.kind}-there`, [["post", mcp(1, "chat_post", { to: "$TO", text: `answered on ${to.kind}`, kind: "all_done", done: "answered there" })]]);
      await until(`${way}: answered there`, async () => (await texts(to, threadThere)).includes(`answered on ${to.kind}`), to.tail);
      await until(`${way}: the usage there counted`, () => usage(to) > usedBefore, to.tail);

      // ── back: everything once, the files as they were, answered home ──
      at = `${way}: back`;
      const back = await from.ask("POST", "/move/back", { from: to.id, module: "chats", item: made.key });
      assert.equal(back.status, 202, `${way}: ${back.text}`);
      await until(`${way}: the chat home`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "here" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      assert.equal(rowOf(from, "SELECT station FROM handed_over WHERE session = ?", made.key), undefined, `${way}: not handed away any more`);
      assert.deepEqual(treeOf(room(from)!), files, `${way}: its files as they were`);
      const home = await texts(from, made.thread);
      for (const t of [...before, `answered on ${to.kind}`]) assert.equal(home.filter((x) => x === t).length, 1, `${way}: ${t} once: ${JSON.stringify(home)}`);
      assert.ok(usage(from) >= usage(to), `${way}: the usage made there home too`);
      await turn(only, [made], `${from.kind}-home`, [["post", mcp(1, "chat_post", { to: "$TO", text: `home on ${from.kind}`, kind: "all_done", done: "answered home" })]]);
      await until(`${way}: answered home`, async () => (await texts(from, made.thread)).includes(`home on ${from.kind}`), from.tail);

      // ── the same chat there and back once more: another hand-over back, never the first one's answer again ──
      at = `${way}: again`;
      assert.equal((await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true })).status, 202);
      await until(`${way}: there again`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "there" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      assert.equal((await from.ask("POST", "/move/back", { from: to.id, module: "chats", item: made.key })).status, 202);
      await until(`${way}: home again`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "here" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      assert.equal(rowOf(from, "SELECT station FROM handed_over WHERE session = ?", made.key), undefined, `${way}: home again, not handed away`);
      assert.equal(rowOf<{ ws: string | null }>(to, "SELECT ws FROM sessions WHERE key = ?", made.key)?.ws, "handed:w1", `${way}: out of sight there again`);
      assert.deepEqual(treeOf(room(from)!), files, `${way}: its files as they were, again`);
      await turn(only, [made], `${from.kind}-home-again`, [["post", mcp(1, "chat_post", { to: "$TO", text: `home again on ${from.kind}`, kind: "all_done", done: "answered home again" })]]);
      await until(`${way}: answered home again`, async () => (await texts(from, made.thread)).includes(`home again on ${from.kind}`), from.tail);
    }
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

