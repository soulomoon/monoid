import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { transcriptPathsSoon } from "../src/read/transcript-soon.ts";
import { marFiles, removeMarSession } from "../src/read/mar-files.ts";

test("MAR deletes only exclusive sessions including locks and interrupted compression", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "mar-cleanup-")));
  const id = "01M9MM82A0MM7RNDKB8F4FM54C";
  const root = join(data, "transcripts", "mar", id);
  const path = join(root, "segments", "0000000000000148.jsonl");
  try {
    await mkdir(join(root, "segments"), { recursive: true });
    await mkdir(join(root, "artifacts"));
    await writeFile(path, "");
    await writeFile(path + ".zst.tmp", "");
    await writeFile(join(root, ".session.lock"), "");
    await removeMarSession(data, id, () => true);
    assert.ok((await stat(path)).isFile());
    await removeMarSession(data, id, () => false);
    await assert.rejects(stat(root), { code: "ENOENT" });
    await mkdir(join(data, "other"));
    await writeFile(join(data, "other", ".session.lock"), "");
    await symlink(join(data, "other"), root);
    await removeMarSession(data, id, () => false);
    assert.ok((await stat(join(data, "other", ".session.lock"))).isFile());
  } finally { await rm(data, { recursive: true, force: true }); }
});

test("MAR lists and removes only segments for this session and valid tool logs", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "mar-files-")));
  const id = "01M9MM82A0MM7RNDKB8F4FM54C";
  const other = "01M9MM82A0MM7RNDKB8F4FM54D";
  const root = join(data, "transcripts", "mar", id);
  const listed = [
    "segments/0000000000000148.jsonl",
    "segments/9999999999999928.jsonl.zst",
    `artifacts/live-${other}.log`,
  ];
  const cleanup = ["segments/0000000000000229.jsonl.zst.tmp", ".session.lock", "session.lock"];
  const foreign = "segments/0000000000000147.jsonl";
  const kept = [
    "segments/0000000000000000.jsonl",
    "segments/0000000000000a48.jsonl",
    "segments/0000000000000054.jsonl", // Zero with both check digits correct.
    "segments/0000000000000158.jsonl", // Wrong Verhoeff digit only.
    foreign, foreign + ".zst", foreign + ".zst.tmp",
    "segments/0000000000000148.jsonl.tmp",
    "artifacts/live-81M9MM82A0MM7RNDKB8F4FM54D.log",
    "artifacts/live-01M9MM82A0MM7RNDKB8F4FM54I.log",
  ];
  try {
    const otherRoot = join(data, "transcripts", "mar", other);
    await mkdir(join(otherRoot, "segments"), { recursive: true });
    await writeFile(join(otherRoot, foreign), "");
    assert.deepEqual(await marFiles(data, other), [join(otherRoot, foreign)]);
    await mkdir(join(root, "segments"), { recursive: true });
    await mkdir(join(root, "artifacts"));
    for (const file of [...cleanup, ...kept]) await writeFile(join(root, file), "");
    assert.deepEqual(await transcriptPathsSoon("mar", data, [], [id]), { paths: [], current: false });
    for (const file of listed) await writeFile(join(root, file), "");
    assert.deepEqual(await transcriptPathsSoon("mar", data, [], [id]), {
      paths: [join(root, "segments/0000000000000148.jsonl"), join(root, "segments/9999999999999928.jsonl")],
      current: true,
    });
    assert.deepEqual(await marFiles(data, id), listed.map(file => join(root, file)).sort());
    await removeMarSession(data, id, () => false);
    for (const file of [...listed, ...cleanup]) await assert.rejects(stat(join(root, file)), { code: "ENOENT" });
    for (const file of kept) assert.ok((await stat(join(root, file))).isFile(), file);
  } finally { await rm(data, { recursive: true, force: true }); }
});

test("MAR accepts the largest ULID and rejects a session above 128 bits", async () => {
  const data = await realpath(await mkdtemp(join(tmpdir(), "mar-ulid-")));
  try {
    for (const [id, valid] of [["7ZZZZZZZZZZZZZZZZZZZZZZZZZ", true], ["80000000000000000000000000", false]] as const) {
      const root = join(data, "transcripts", "mar", id);
      const path = join(root, "segments", "0000000000000149.jsonl");
      await mkdir(join(root, "segments"), { recursive: true });
      await writeFile(path, "");
      await writeFile(join(root, "session.lock"), "");
      const paths = valid ? [path] : [];
      assert.deepEqual(await marFiles(data, id), paths);
      assert.deepEqual(await transcriptPathsSoon("mar", data, [], [id]), { paths, current: valid });
      await removeMarSession(data, id, () => false);
      if (valid) await assert.rejects(stat(root), { code: "ENOENT" });
      else {
        assert.ok((await stat(path)).isFile());
        assert.ok((await stat(join(root, "session.lock"))).isFile());
      }
    }
  } finally { await rm(data, { recursive: true, force: true }); }
});
