import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { placeSoon } from "../src/replica/carry.ts";
import { carriedTo, moved } from "../src/replica/restore.ts";
import { importHandedUsage, importRows, newCtx } from "../src/store/handover.ts";
import { Store } from "../src/store/store.ts";

const NOW = 1_700_000_000_000;
const cleanupDirs: string[] = [];
after(() => {
  for (const d of cleanupDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(d);
  return d;
};
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

test("moved and carriedTo rewrite Windows and POSIX data-directory prefixes across OSes", () => {
  const winData = "C:\\Users\\alice\\.stillfail";
  const posixData = "/Users/alice/.stillfail";
  const localData = join(tmpdir(), "stillfail-cross-os");

  assert.equal(
    moved(`${winData}\\sessions\\chat\\c1\\workspace`, winData, localData),
    join(localData, "sessions", "chat", "c1", "workspace"),
  );
  assert.equal(
    moved(`${winData}\\sessions\\chat\\c1\\workspace`, `${winData}\\`, localData),
    join(localData, "sessions", "chat", "c1", "workspace"),
  );
  assert.equal(
    moved(`${winData}2\\sessions\\a`, winData, localData),
    `${winData}2\\sessions\\a`,
  );
  assert.equal(moved(winData, winData, localData), localData);

  assert.equal(
    moved(`${posixData}/sessions/chat/c1/workspace`, posixData, localData),
    join(localData, "sessions", "chat", "c1", "workspace"),
  );
  assert.equal(
    moved(`${posixData}/sessions/chat/c1/workspace`, `${posixData}/`, localData),
    join(localData, "sessions", "chat", "c1", "workspace"),
  );
  assert.equal(
    moved(`${posixData}2/sessions/a`, posixData, localData),
    `${posixData}2/sessions/a`,
  );

  const room = join(localData, "sessions", "chat", "c1", "workspace");
  const claudeWin = `${winData}\\transcripts\\claude\\C--old-ws\\sess.jsonl`;
  const remapped = carriedTo(claudeWin, winData, localData, room);
  assert.ok(remapped.startsWith(join(localData, "transcripts", "claude")), `unexpected remapped path: ${remapped}`);
  assert.ok(remapped.endsWith(join("sess.jsonl")));
  assert.ok(!remapped.includes("C--old-ws"));
});

test("importRows and importHandedUsage rewrite Windows source paths to local dataDir", () => {
  const dataDir = tempDir("sf-cross-os-import-");
  const store = Store.open(join(dataDir, "stillfail.db"), join(dataDir, "archive"));
  try {
    const winData = "C:\\Users\\alice\\.stillfail";
    const ctx = newCtx({
      from: "a".repeat(64),
      here: "b".repeat(64),
      fromData: winData,
      toData: dataDir,
      connects: {},
      profiles: {},
      ws: "coming:ws1",
    });

    const touched = { sessions: new Set<string>(), threads: new Set<number>() };
    importRows(store.db, ctx, "threads", [
      { id: 1, surface: "chat", channel: "CHAT", thread_ts: "1700.001", title: "cross-os", creator: "a@x", created_at: NOW },
    ], touched);
    importRows(store.db, ctx, "sessions", [
      {
        key: "chat:c-win",
        connect: "chat",
        scope: "all",
        runtime: "agy",
        profile: "p1",
        workspace: `${winData}\\sessions\\chat\\c-win\\workspace`,
        cwd: `${winData}\\sessions\\chat\\c-win\\workspace\\sub`,
        token: "tok-win",
        running: 0,
        created_at: NOW,
        last_active_at: NOW,
        ws: "ws1",
      },
    ], touched);
    importRows(store.db, ctx, "thread_sessions", [
      { thread: 1, session: "chat:c-win", connect: "chat", joined_at: NOW },
    ], touched);
    importRows(store.db, ctx, "entries", [
      {
        id: 1,
        thread: 1,
        n: 1,
        ts: "1700.002",
        kind: "message",
        author_kind: "person",
        author: "a@x",
        text: "shot",
        attachments: JSON.stringify([{ name: "a.png", path: `${winData}\\sessions\\chat\\c-win\\workspace\\uploads\\a.png`, size: 12 }]),
        at: NOW,
      },
    ], touched);
    importRows(store.db, ctx, "usage_files", [
      { path: `${winData}\\transcripts\\agy\\conv-1.jsonl`, session: "chat:c-win", offset: 100 },
    ], touched);

    const sess = store.getSession("chat:c-win");
    assert.ok(sess !== null);
    assert.equal(sess.workspace, join(dataDir, "sessions", "chat", "c-win", "workspace"));
    assert.equal(sess.cwd, join(dataDir, "sessions", "chat", "c-win", "workspace", "sub"));

    const entry = store.db.prepare("SELECT attachments FROM entries WHERE n = 1").get() as { attachments: string };
    const atts = JSON.parse(entry.attachments) as Array<{ path: string }>;
    assert.equal(atts[0]!.path, join(dataDir, "sessions", "chat", "c-win", "workspace", "uploads", "a.png"));

    const uf = store.db.prepare("SELECT path FROM usage_files WHERE session = ?").get("chat:c-win") as { path: string };
    assert.equal(uf.path, join(dataDir, "transcripts", "agy", "conv-1.jsonl"));

    importHandedUsage(store.db, {
      session: "chat:c-win",
      threads: { "1": 1 },
      profiles: {},
      fromData: winData,
      toData: dataDir,
      usage: [],
      files: [{ path: `${winData}\\transcripts\\agy\\conv-2.jsonl`, session: "chat:c-win", offset: 200 }],
    });
    const uf2 = store.db.prepare("SELECT path FROM usage_files WHERE path = ?").get(join(dataDir, "transcripts", "agy", "conv-2.jsonl"));
    assert.ok(uf2 !== undefined);
  } finally {
    store.close();
  }
});

test("placeSoon places Windows-origin carry files onto local dataDir under the reader", async (t) => {
  if (pionBinary() === null) return t.skip("the reader (stillfail-pion) is not built here");
  const engine = "pion";
  {
    {
      const base = tempDir(`sf-cross-os-place-${engine}-`);
      const dataDir = join(base, "data");
      const fromDir = join(base, "from");
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(fromDir, { recursive: true });

      const winData = "C:\\Users\\alice\\.stillfail";
      const wsBody = "hello from windows";
      const wsHash = sha256(wsBody);
      writeFileSync(join(fromDir, wsHash), wsBody);

      const trBody = '{"type":"start"}\n';
      const trHash = sha256(trBody);
      writeFileSync(join(fromDir, trHash), trBody);

      const listLines = [
        { path: `${winData}\\sessions\\chat\\c-win\\workspace\\notes.txt`, hash: wsHash, size: wsBody.length, mode: 0o644, mtimeMs: NOW },
        { path: `${winData}\\transcripts\\agy\\conv-win.jsonl`, hash: trHash, size: trBody.length, mode: 0o644, mtimeMs: NOW },
      ];
      writeFileSync(join(fromDir, "list.jsonl"), `${listLines.map((x) => JSON.stringify(x)).join("\n")}\n`);

      const indexPath = join(fromDir, "index.json");
      writeFileSync(
        indexPath,
        JSON.stringify({
          v: 2,
          dataDir: winData,
          sessions: [
            {
              key: "chat:c-win",
              workspace: `${winData}\\sessions\\chat\\c-win\\workspace`,
              room: `${winData}\\sessions\\chat\\c-win`,
              list: "list.jsonl",
              files: listLines.length,
              bytes: wsBody.length + trBody.length,
              at: "",
            },
          ],
          gits: [],
          skipped: [],
          jobs: [],
          bundles: {},
          files: listLines.length,
          bytes: wsBody.length + trBody.length,
          agent: null,
        }),
      );

      const roomHere = join(dataDir, "sessions", "chat", "c-win");
      const wsHere = join(roomHere, "workspace");
      const trHere = join(dataDir, "transcripts", "agy", "conv-win.jsonl");

      const res = await placeSoon(dataDir, indexPath, fromDir, null, null, null, true, {
        allowedRooms: { "chat:c-win": roomHere },
        allowedWorkspaces: { "chat:c-win": wsHere },
        allowedTranscripts: [trHere],
      });

      assert.equal(res.placed, 2, `${engine}: expected 2 placed files`);
      assert.equal(res.missing, 0, `${engine}: expected 0 missing files`);
      assert.ok(existsSync(join(wsHere, "notes.txt")), `${engine}: workspace file missing`);
      assert.equal(readFileSync(join(wsHere, "notes.txt"), "utf8"), wsBody);
      assert.ok(existsSync(trHere), `${engine}: transcript file missing`);
      assert.equal(readFileSync(trHere, "utf8"), trBody);
    }
  }
});
