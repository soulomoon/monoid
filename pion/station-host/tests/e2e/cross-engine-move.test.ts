// A chat moved between a Node station and a Pion one (this host) over real iroh and back, each way, both under the real
// launcher (cross-engine-harness.ts): what the other asks of a plan answered, the hand-over back a told step
// (move/told.ts), its files byte for byte, its messages and usage carried, answered there and home again.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Station, Twins, addon, closers, commandOf, controlPlane, events, fresh, mcp, script, settled, skip, turn, until, withTimeout, type Answer, type Made } from "./cross-engine-harness.ts";

/// Start at the source stream's length before POST. Earlier moves of the same chat cannot satisfy this check.
function moveSnapshots(stream: Awaited<ReturnType<typeof events>>, start: number, key: string) {
  type Moving = { sessions: string[]; to: string; held: boolean; stage?: string };
  return [...stream.text().slice(start).matchAll(/^event: overview\ndata: (.+)\n\n/gm)].map((m) => {
    const chats: Moving[] = JSON.parse(m[1]!).move.chats;
    return chats.find((chat) => chat.sessions.includes(key));
  });
}

async function toldMove(stream: Awaited<ReturnType<typeof events>>, start: number, key: string, to: Station, way: string) {
  const seen = () => moveSnapshots(stream, start, key);
  const snapshots = await until(way + ": moving, then released", () => {
    const all = seen();
    return all.some((chat) => chat?.stage) && !all.at(-1) && all;
  }, () => JSON.stringify(seen()));
  for (const chat of snapshots) {
    if (!chat) continue;
    assert.equal(chat.to, to.id, way);
    assert.equal(typeof chat.held, "boolean", way);
    if (chat.stage) assert.match(chat.stage, /^(begin|gather|lacking|put|place|turn|rows|prune|counts|show)$/, way);
  }
  const stages = snapshots.map((chat) => chat?.stage).filter(Boolean);
  console.log(`[move] ${way} to ${to.kind}: ${stages.join(" → ")} → released`);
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

/// Park the fake's first answer on a loopback request. The station can still serve member writes and tell
/// the move's progress. Release the answer only after the refusal and the actual wait for this turn.
async function moveDuringTurn(twins: Twins, from: Station, to: Station, stream: Awaited<ReturnType<typeof events>>) {
  const way = `${from.kind} -> ${to.kind}`;
  const created = await from.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
  assert.equal(created.status, 200, created.text);
  const made: Made = { key: created.json.key, thread: created.json.thread?.id ?? created.json.thread?.thread?.id };
  const name = `held-${from.kind}`;
  const reply = `finished ${name}`;
  const key = `move-send-${name}`;
  const text = `do: resume-${from.kind}`;
  const body = Buffer.from(JSON.stringify({ text }));
  const send = (s: Station, thread: number) => s.ask("POST", `/threads/${thread}/messages`, body, {
    "content-type": "application/json", "content-length": String(body.length), "idempotency-key": key,
  });
  // Unique markers across both stations, including any copy written to the wrong thread.
  const message = (s: Station, value: string) => rowOf<{ copies: number; thread: number; n: number; author_kind: string }>(s,
    "SELECT count(*) OVER () AS copies, thread, n, author_kind FROM entries WHERE kind = 'message' AND text = ?", value);
  const absent = () => {
    for (const s of [from, to]) assert.equal(message(s, text), undefined, `${way}: unexpected write on ${s.kind}`);
  };
  const post = (answer: string) => script([["post", mcp(1, "chat_post", {
    to: "$TO", text: answer, title: "Move during a turn", kind: "all_done", done: "answered",
  })]]);
  const arrived = Promise.withResolvers<ServerResponse>();
  let waiting: ServerResponse | undefined;
  const gate = createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/hold" || waiting) {
      res.writeHead(404).end();
      return;
    }
    waiting = res;
    arrived.resolve(res);
  });
  let start = 0;
  try {
    gate.listen(0, "127.0.0.1");
    await withTimeout(once(gate, "listening"), 5_000, `${way}: local gate`);
    const addr = gate.address();
    assert.ok(addr && typeof addr !== "string" && addr.address === "127.0.0.1");
    const hold = `/usr/bin/curl -q --noproxy '*' -fsS --max-time 90 http://127.0.0.1:${addr.port}/hold || exit 1\n`;
    writeFileSync(join(twins.scripts, `${name}.sh`), hold + post(reply));
    writeFileSync(join(twins.scripts, `resume-${from.kind}.sh`), post(`received ${name}`));
    const first = await from.ask("POST", `/threads/${made.thread}/messages`, { text: `do: ${name}` });
    assert.equal(first.status, 200, first.text);
    const held = await withTimeout(arrived.promise, 30_000, `${way}: original turn running`);
    start = stream.text().length;
    const move = await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true, wait: true });
    assert.equal(move.status, 202, move.text);
    const rejected = await send(from, made.thread);
    assert.equal(rejected.status, 409, rejected.text);
    assert.equal(rejected.json.errorCode?.key, "station.refused.chat.moving");
    assert.equal(Object.hasOwn(rejected.json, "moved"), false);
    absent();
    const turn = await until(`${way}: waiting for the original reply`, () =>
      moveSnapshots(stream, start, made.key).find((chat) => chat?.stage === "turn"));
    assert.equal(turn.to, to.id);
    assert.equal(turn.held, false);
    assert.ok(!held.destroyed && !held.writableEnded);
    console.log("[blocked]", way, move.status, rejected.status, rejected.json.errorCode.key, "held=false moved=false copies=0/0");
  } finally {
    if (waiting && !waiting.writableEnded) waiting.writeHead(204, { connection: "close" }).end();
    gate.close();
  }

  const stages = await until(`${way}: shown and released`, () => {
    const all = moveSnapshots(stream, start, made.key);
    return all.some((chat) => chat?.stage === "show" && chat.to === to.id) && !all.at(-1) && all.map((chat) => chat?.stage).filter(Boolean);
  }, () => JSON.stringify(moveSnapshots(stream, start, made.key)), 60_000);
  assert.equal(rowOf<{ station: string }>(from, "SELECT station FROM handed_over WHERE session = ?", made.key)?.station, to.id);
  const there = rowOf<{ thread: number }>(to, "SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", made.key)!.thread;
  const original = message(to, reply);
  assert.equal(original?.copies, 1, `${way}: original reply carried once`);
  assert.equal(original.thread, there);
  const redirect = await send(from, made.thread);
  assert.equal(redirect.status, 409, redirect.text);
  assert.deepEqual(redirect.json.moved, { station: to.id, session: made.key, thread: made.thread, there });
  absent();
  console.log("[redirect]", way, stages.join(" -> "), "-> released", "reply=1 moved=true copies=0/0");
  const retried = await send(to, there);
  assert.equal(retried.status, 200, retried.text);
  assert.ok(Number.isInteger(retried.json.n));
  await until(`${way}: answered on the new station`, () => message(to, `received ${name}`) && settled(to, made.key));
  const found = message(to, text);
  assert.equal(message(from, text), undefined);
  assert.equal(found?.copies, 1);
  assert.equal(found.thread, there);
  assert.equal(found.author_kind, "person");
  assert.equal(found.n, retried.json.n);
  console.log("[accepted]", way, `key=${key} status=200 copies=0/1 entry=${found.n} receipt=${retried.json.n}`);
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
    twins.stations = [await twins.station("node", { peer: true, later: true }), await twins.station("pion", { peer: true, later: true })];
    for (const s of twins.stations) await twins.launch(s);
    const [node, pion] = twins.stations as [Station, Station];
    await twins.wirePeers(twins.stations);
    assert.ok(commandOf(node.takenOver().at(-1)!).includes("main.js"), `node: ${commandOf(node.takenOver().at(-1)!)}`);
    assert.ok(commandOf(pion.takenOver().at(-1)!).includes("stillfail-station-pion"), `pion: ${commandOf(pion.takenOver().at(-1)!)}`);

    const streams = new Map([[node, await events(node)], [pion, await events(pion)]]);
    for (const [from, to] of [[node, pion], [pion, node]] as [Station, Station][]) {
      const way = `${from.kind} → ${to.kind}`;
      at = `${way}: a chat`;
      const said = await from.ask("POST", "/sessions", { runtime: "claude", profile: "cc" });
      assert.equal(said.status, 200, said.text);
      const made: Made = { key: said.json.key, thread: said.json.thread?.id ?? said.json.thread?.thread?.id };
      const only = { scripts: twins.scripts, stations: [from] } as unknown as Twins;
      // Send the first turn with a real upload. The other station must replay its receipt even though
      // the upload path in the original body belongs to the source.
      const key = `move-note-${from.kind}-to-${to.kind}`;
      const note = Buffer.from(`note.txt / ${key}\n一份跨站附件\n`);
      const upload = await from.ask("POST", "/uploads?name=note.txt", note, { "content-length": String(note.length) });
      assert.equal(upload.status, 200, upload.text);
      assert.equal(upload.json.size, note.length);
      assert.ok(typeof upload.json.path === "string" && upload.json.path.length > 0);
      const name = `${from.kind}-first`;
      const text = `do: ${name}`;
      const body = Buffer.from(JSON.stringify({ text, attachments: [{ path: upload.json.path, name: "note.txt" }] }));
      const send = (s: Station, thread: number) => s.ask("POST", `/threads/${thread}/messages`, body, {
        "idempotency-key": key, "content-type": "application/json", "content-length": String(body.length),
      });
      let sent!: Answer;
      await turn(only, [made], name, [["post", mcp(1, "chat_post", { to: "$TO", text: `first on ${from.kind}`, title: "Moving", kind: "all_done", done: "answered" })]],
        undefined, async (s, thread) => sent = await send(s, thread));
      assert.equal(sent.status, 200, sent.text);
      assert.ok(Number.isInteger(sent.json.n), sent.text);
      const checkNote = async (s: Station, thread: number, phase: string) => {
        const row = rowOf<{ copies: number; n: number; attachments: string }>(s,
          "SELECT count(*) OVER () AS copies, n, attachments FROM entries WHERE thread = ? AND kind = 'message' AND author_kind = 'person' AND text = ?", thread, text);
        assert.ok(row, `${way}: first message ${phase}`);
        assert.equal(row.copies, 1, `${way}: first message once ${phase}`);
        assert.equal(row.n, sent.json.n, `${way}: entry matches receipt ${phase}`);
        const attachments = JSON.parse(row.attachments);
        assert.ok(Array.isArray(attachments));
        assert.equal(attachments.length, 1);
        assert.equal(attachments[0].name, "note.txt");
        const file = basename(attachments[0].path);
        const read = await s.ask("GET", `/sessions/${encodeURIComponent(made.key)}/files?name=${encodeURIComponent(file)}`);
        assert.equal(read.status, 200, read.text);
        assert.deepEqual(Buffer.from(read.text), note, `${way}: note.txt ${phase}`);
        console.log(`[note] ${way} ${phase}: entry=${row.n} receipt=${sent.json.n} copies=${row.copies} bytes=${note.length}`);
      };
      await checkNote(from, made.thread, "at source");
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
      const outStream = streams.get(from)!;
      const backStream = streams.get(to)!;
      const outStart = outStream.text().length;
      const moved = await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true });
      assert.equal(moved.status, 202, `${way}: ${moved.text}`);
      await until(`${way}: the chat there`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "there" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      assert.equal(rowOf<{ station: string }>(from, "SELECT station FROM handed_over WHERE session = ?", made.key)?.station, to.id);
      await toldMove(outStream, outStart, made.key, to, at);
      const there = await until(`${way}: its room there`, () => room(to), to.tail);
      assert.deepEqual(treeOf(there), files, `${way}: its files byte for byte`);
      const threadThere = rowOf<{ thread: number }>(to, "SELECT thread FROM thread_sessions WHERE session = ? ORDER BY thread LIMIT 1", made.key)!.thread;
      assert.deepEqual(await texts(to, threadThere), before, `${way}: its messages there`);
      assert.equal(usage(to), usedBefore, `${way}: its usage there`);
      await checkNote(to, threadThere, "on arrival");
      const replay = await send(to, threadThere);
      assert.equal(replay.status, sent.status, replay.text);
      assert.equal(replay.text, sent.text, `${way}: original receipt`);
      await checkNote(to, threadThere, "after replay");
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
      const backStart = backStream.text().length;
      const back = await from.ask("POST", "/move/back", { from: to.id, module: "chats", item: made.key });
      assert.equal(back.status, 202, `${way}: ${back.text}`);
      await until(`${way}: the chat home`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "here" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      assert.equal(rowOf(from, "SELECT station FROM handed_over WHERE session = ?", made.key), undefined, `${way}: not handed away any more`);
      assert.deepEqual(treeOf(room(from)!), files, `${way}: its files as they were`);
      await toldMove(backStream, backStart, made.key, from, at);
      await checkNote(from, made.thread, "back home");
      const home = await texts(from, made.thread);
      for (const t of [...before, `answered on ${to.kind}`]) assert.equal(home.filter((x) => x === t).length, 1, `${way}: ${t} once: ${JSON.stringify(home)}`);
      assert.ok(usage(from) >= usage(to), `${way}: the usage made there home too`);
      await turn(only, [made], `${from.kind}-home`, [["post", mcp(1, "chat_post", { to: "$TO", text: `home on ${from.kind}`, kind: "all_done", done: "answered home" })]]);
      await until(`${way}: answered home`, async () => (await texts(from, made.thread)).includes(`home on ${from.kind}`), from.tail);

      // ── the same chat there and back once more: another hand-over back, never the first one's answer again ──
      at = `${way}: again`;
      const againStart = outStream.text().length;
      assert.equal((await from.ask("POST", "/move", { to: to.id, module: "chats", item: made.key, withNeeds: true })).status, 202);
      await until(`${way}: there again`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "there" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      await toldMove(outStream, againStart, made.key, to, at);
      at = `${way}: back again`;
      const backAgainStart = backStream.text().length;
      assert.equal((await from.ask("POST", "/move/back", { from: to.id, module: "chats", item: made.key })).status, 202);
      await until(`${way}: home again`, async () => {
        const p = await page(from, to);
        return p?.moving === null && itemOf(p)?.state === "here" ? p : null;
      }, () => `${from.tail()}\n--- ${to.kind} ---\n${to.tail()}`, 60_000);
      await toldMove(backStream, backAgainStart, made.key, from, at);
      assert.equal(rowOf(from, "SELECT station FROM handed_over WHERE session = ?", made.key), undefined, `${way}: home again, not handed away`);
      assert.equal(rowOf<{ ws: string | null }>(to, "SELECT ws FROM sessions WHERE key = ?", made.key)?.ws, "handed:w1", `${way}: out of sight there again`);
      assert.deepEqual(treeOf(room(from)!), files, `${way}: its files as they were, again`);
      await checkNote(from, made.thread, "back home again");
      await turn(only, [made], `${from.kind}-home-again`, [["post", mcp(1, "chat_post", { to: "$TO", text: `home again on ${from.kind}`, kind: "all_done", done: "answered home again" })]]);
      await until(`${way}: answered home again`, async () => (await texts(from, made.thread)).includes(`home again on ${from.kind}`), from.tail);
    }
    for (const [from, to] of [[node, pion], [pion, node]] as [Station, Station][]) {
      at = `${from.kind} → ${to.kind}: move during a turn`;
      await moveDuringTurn(twins, from, to, streams.get(from)!);
    }
  } catch (e) {
    const said = twins.stations.map((x) => `\n--- ${x.kind} ---\n${x.said.slice(-3000)}`).join("");
    throw new Error(`[at ${at}] ${(e as Error).message}${said}`, { cause: e });
  } finally {
    await twins.stop();
  }
});

