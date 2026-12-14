// Black-box parity of station/test/search-bounded.test.ts against `stillfail-station-pion`: GET /search over the member
// door pages a kind's hits bounded by ?limit= and ?offset=, newest first with `more`, each hit carrying its own
// excerpt; title hits come before body hits, equal times keep the chat's order; another workspace's messages are never
// read into a page; an empty query is refused; and the binary's own database answers the bounded batch statement
// (SEARCH_NEXT_MESSAGES) by its covering indexes, never a temporary sort. What only the process can see (the date
// read once per match, a body read only while its document is read, a cancelled scan between batches, a chat growing
// under a scan) is held by the Pion unit tests the parity table names.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { SEARCH_NEXT_MESSAGES } from "../../../../station/test/reference/search-sources.ts";
import { loadAddon } from "../../../../station/src/mesh/endpoint.ts";
import { adminRaw, makeGrantKeysAndSigner, openAdminConn } from "./member-door.ts";
import { stationDir, plane, launch, given, readJson, binOf, fresh, setupRetireHarness, skip, binary } from "./fault-replica-retire-harness.ts";

setupRetireHarness();

test("blackbox HTTP: GET /search pages bounded by ?limit=/?offset= with excerpts, title priority, time order, ties, workspace isolation, 400 empty query and indexed batches", { skip, timeout: 120000 }, async () => {
  const { grantKeys, signMemberJwt } = makeGrantKeysAndSigner();
  const a = stationDir({
    language: "en",
    profiles: [{ id: "cc", name: "Claude", runtime: "claude", home: "homes/cc", access: { kind: "anthropic-api", key: "sk-ant-fixture-key" }, models: ["claude-opus-5-5"] }],
  });
  const peers = [{ id: a.id, name: "a", ips: [] as string[] }];
  const membership = {
    workspace: "w1",
    workspace_name: "Home",
    name: "a",
    peers,
    grant_keys: grantKeys,
    joined: [{ workspace: "w2", workspace_name: "Joined", name: "a", peers, revocations: [] }],
  };
  const p = await plane(() => ({ ...membership, workspaces: membership.joined }));
  mkdirSync(join(a.data, "mesh"), { recursive: true });
  writeFileSync(join(a.data, "mesh", "cloud.json"), JSON.stringify({ ...membership, station: a.id, origin: p.origin, revocations: [] }));

  const env = { PATH: binOf("a-reply"), FAKE_OUT: fresh("out"), FAKE_STATION: "a", STILLFAIL_MESH_BIND_ADDR: "127.0.0.1:0" };
  const addon = loadAddon([process.env.STILLFAIL_MESH_NATIVE!]);
  const bound = () => addon.bind({ secretKey: randomBytes(32), relayUrls: [], alpns: [], discovery: false, dht: false, bindAddr: "127.0.0.1:0" });

  const station = await launch(a.data, a.app, env);
  const eps = [await bound(), await bound()];
  try {
    const port = await given("mesh listening", () => station.meshPort(), station.err);
    await given("online", () => readJson(join(a.data, "run", "presence.json"))?.online === true, station.err);
    const at = `127.0.0.1:${port}`;
    const w1 = await openAdminConn(eps[0]!, a.id, at, signMemberJwt("w1", eps[0]!.id(), "owner", { sub: "u-w1", email: "w1@example.com" }));
    const w2 = await openAdminConn(eps[1]!, a.id, at, signMemberJwt("w2", eps[1]!.id(), "owner", { sub: "u-w2", email: "w2@example.com" }));
    assert.ok(w1.helloReply.ok && w2.helloReply.ok);

    const ask = async (c: typeof w1, method: string, path: string, body?: unknown) => {
      const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
      const r = await adminRaw(c.conn, method, path, {
        "content-type": "application/json",
        "stillfail-lang": "en",
        ...(bytes ? { "content-length": String(bytes.length) } : {}),
      }, bytes);
      const text = r.body.toString("utf8");
      let json: any = null;
      try { json = JSON.parse(text); } catch {}
      return { status: r.status, text, json };
    };

    const chat = async (c: typeof w1, title: string) => {
      const r = await ask(c, "POST", "/sessions", { runtime: "claude", profile: "cc", model: "claude-opus-5-5", title });
      assert.equal(r.status, 200, r.text);
      return (r.json.thread?.id ?? r.json.threadId) as number;
    };
    const db = new DatabaseSync(join(a.data, "stillfail.db"), { timeout: 5000 });
    /// Messages `texts[i]` at `ats[i]` appended to thread `tid` in one transaction; their seqs.
    const seed = (tid: number, texts: string[], ats: number[], author = "w1@example.com") => {
      const m = Number((db.prepare("SELECT COALESCE(MAX(n), 0) AS m FROM entries WHERE thread = ?").get(tid) as { m: number }).m);
      const add = db.prepare("INSERT INTO entries (thread, n, kind, ts, author_kind, author, text, at) VALUES (?, ?, 'message', ?, 'person', ?, ?, ?)");
      db.exec("BEGIN IMMEDIATE");
      try {
        texts.forEach((t, i) => add.run(tid, m + 1 + i, `${tid}.${m + 1 + i}`, author, t, ats[i]!));
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return texts.map((_, i) => m + 1 + i);
    };
    const group = async (c: typeof w1, query: string) => {
      const r = await ask(c, "GET", `/search?${query}`);
      assert.equal(r.status, 200, r.text);
      return { r, groups: (r.json?.groups ?? []) as any[] };
    };
    const base = Date.now() - 10_000_000;
    try {
      // 1. A result page does not compare every match again: 2,003 matches, each at its own time, paged 5 after 3.
      const count = 2_003;
      const t1 = await chat(w1, "Pages");
      const seqs1 = seed(t1, Array.from({ length: count }, (_, i) => `apageneedle ${i}`), Array.from({ length: count }, (_, i) => base + ((i * 593) % count)));
      const newest1 = Array.from({ length: count }, (_, i) => i).sort((a, b) => ((b * 593) % count) - ((a * 593) % count));
      const expected1 = newest1.slice(3, 8).map((i) => `m:${t1}:${seqs1[i]}`);
      const g1 = (await group(w1, "q=apageneedle&kinds=message&limit=5&offset=3")).groups.find((g) => g.kind === "message");
      assert.ok(g1, "a message group");
      assert.deepEqual(g1.hits.map((h: any) => h.key), expected1);
      assert.deepEqual(g1.hits.map((h: any) => h.at), expected1.map((_, k) => base + ((count - 1 - (3 + k)))), "each hit says its own time");
      assert.equal(g1.more, true);
      const last = (await group(w1, `q=apageneedle&kinds=message&limit=5&offset=${count - 2}`)).groups.find((g) => g.kind === "message");
      assert.equal(last.hits.length, 2, "the last page holds what is left");
      assert.equal(last.more, false);

      // 2. The page keeps its own excerpts: 1,000 matches, the two newest each with its own body.
      const t2 = await chat(w1, "Excerpts");
      const seqs2 = seed(t2, Array.from({ length: 1_000 }, (_, i) => `bexcerptneedle ${i}`), Array.from({ length: 1_000 }, (_, i) => base + i));
      const g2 = (await group(w1, "q=bexcerptneedle&kinds=message&limit=2")).groups.find((g) => g.kind === "message");
      assert.deepEqual(g2.hits.map((h: any) => [h.key, h.text]), [[`m:${t2}:${seqs2[999]}`, "bexcerptneedle 999"], [`m:${t2}:${seqs2[998]}`, "bexcerptneedle 998"]]);
      assert.equal(g2.more, true);

      // 3. A bounded page keeps timestamps first and the chat's order for ties: 100 matches at i % 5, 7 after 8.
      const t3 = await chat(w1, "Ties");
      const seqs3 = seed(t3, Array.from({ length: 100 }, (_, i) => `ctieneedle ${i}`), Array.from({ length: 100 }, (_, i) => base + (i % 5)));
      const expected3 = Array.from({ length: 100 }, (_, i) => i)
        .sort((a, b) => (b % 5) - (a % 5) || a - b)
        .slice(8, 15).map((i) => `m:${t3}:${seqs3[i]}`);
      const g3 = (await group(w1, "q=ctieneedle&kinds=message&limit=7&offset=8")).groups.find((g) => g.kind === "message");
      assert.deepEqual(g3.hits.map((h: any) => h.key), expected3);
      assert.equal(g3.more, true);
      // ... and title hits before body hits however recent: a chat titled with the word, said long ago, before two
      // chats whose sessions name it (their chat's own title another) and that said something since.
      const titled = await chat(w1, "dtitleneedle report");
      seed(titled, ["nothing to see"], [base + 1]);
      const bodyOf = async (sessionTitle: string, chatTitle: string, at: number) => {
        const tid = await chat(w1, sessionTitle);
        const renamed = await ask(w1, "PUT", `/threads/${tid}/title`, { title: chatTitle });
        assert.equal(renamed.status, 200, renamed.text);
        seed(tid, ["unrelated words"], [at]);
        return tid;
      };
      const bodyA = await bodyOf("dtitleneedle session A", "Plain A", base + 5_000);
      const bodyB = await bodyOf("dtitleneedle session B", "Plain B", base + 9_000);
      const g4 = (await group(w1, "q=dtitleneedle&kinds=chat&limit=10")).groups.find((g) => g.kind === "chat");
      assert.ok(g4, "a chat group");
      assert.deepEqual(g4.hits.map((h: any) => h.thread), [titled, bodyB, bodyA], JSON.stringify(g4.hits));
      assert.deepEqual(g4.hits.map((h: any) => h.title), ["dtitleneedle report", "Plain B", "Plain A"]);
      assert.equal(g4.hits[0].text, "dtitleneedle report", "a title hit's excerpt is its title");
      assert.ok(g4.hits[1].text.includes("dtitleneedle session B"), `a body hit's excerpt is its body: ${g4.hits[1].text}`);
      assert.deepEqual(g4.hits.slice(1).map((h: any) => h.at), [base + 9_000, base + 5_000], "a chat's time is its latest message's");
      assert.equal(g4.more, false);

      // 4. Another workspace's messages are never read into a page, either way; each sees its own.
      const tw2 = await chat(w2, "Theirs");
      seed(tw2, ["apageneedle w2secret"], [base + 99_999], "w2@example.com");
      const mine = await group(w1, "q=apageneedle&kinds=message&limit=3");
      assert.ok(!mine.r.text.includes("w2secret"), `w1 search leaked w2 message: ${mine.r.text}`);
      assert.equal(mine.groups.find((g) => g.kind === "message").hits[0].key, `m:${t1}:${seqs1[newest1[0]!]}`, "w1's newest stays first");
      const theirs = (await group(w2, "q=apageneedle&kinds=message&limit=10")).groups.find((g) => g.kind === "message");
      assert.deepEqual(theirs.hits.map((h: any) => h.text), ["apageneedle w2secret"]);
      assert.equal(theirs.more, false);

      // 5. An empty query is refused.
      assert.equal((await ask(w1, "GET", "/search?q=")).status, 400);
      assert.equal((await ask(w1, "GET", "/search?q=%20%20")).status, 400);
    } finally {
      db.close();
    }

    // 6. A cancelled search stops between batches and lets another request run: the binary's search builder (the
    //    reader the station runs, `--builder search`) told a query over the 2,003 matches, its cancel and a second
    //    query in one write answers the first "the search took too long" and the second whole.
    {
      const child = spawn(binary!, ["--builder", "search", "--db", join(a.data, "stillfail.db"), "--data", a.data], { stdio: ["pipe", "pipe", "pipe"] });
      const said: any[] = [];
      createInterface({ input: child.stdout! }).on("line", (l) => { try { said.push(JSON.parse(l)); } catch {} });
      let err = "";
      child.stderr!.on("data", (d) => (err += d));
      const asker = { workspace: "w1", home: true, scopes: ["write"] };
      child.stdin!.write([
        { type: "query", id: 1, query: "apageneedle", asker, kinds: ["message"], limit: 5 },
        { type: "cancel", id: 1 },
        { type: "query", id: 2, query: "bexcerptneedle", asker, kinds: ["message"], limit: 2 },
      ].map((m) => JSON.stringify(m) + "\n").join(""));
      try {
        await given("both answered", () => said.length >= 2, () => `${JSON.stringify(said)} ${err}`);
        const first = said.find((m) => m.id === 1);
        const second = said.find((m) => m.id === 2);
        assert.deepEqual(first, { id: 1, error: "the search took too long" });
        assert.deepEqual(second.groups.find((g: any) => g.kind === "message").hits.map((h: any) => h.text), ["bexcerptneedle 999", "bexcerptneedle 998"]);
      } finally {
        child.stdin!.end();
        await new Promise<void>((r) => (child.exitCode !== null ? r() : child.once("exit", () => r())));
      }
      assert.equal(child.exitCode, 0, err);
    }

    // 7. The binary's own database answers the later batches by index: ordinary messages by entries_said, legacy
    //    letters by entries_letters, each message fetched by its key, never a temporary sort.
    const read = new DatabaseSync(join(a.data, "stillfail.db"), { readOnly: true, timeout: 5000 });
    try {
      const plan = (read.prepare(`EXPLAIN QUERY PLAN ${SEARCH_NEXT_MESSAGES}`).all(1, 512, 1_024, 256) as { detail: string }[]).map((r) => r.detail).join(" | ");
      assert.match(plan, /SEARCH entries USING COVERING INDEX entries_said \(thread=\? AND n>\? AND n<\?\)/, plan);
      assert.match(plan, /SEARCH entries USING INDEX entries_letters \(thread=\? AND n>\? AND n<\?\)/, plan);
      assert.match(plan, /SEARCH m USING INDEX \S+ \(thread=\? AND n=\?\)/, plan);
      assert.doesNotMatch(plan, /USE TEMP B-TREE FOR ORDER BY/);
    } finally {
      read.close();
    }
  } finally {
    await Promise.all(eps.map((e) => e.close()));
    await station.stop();
  }
});
