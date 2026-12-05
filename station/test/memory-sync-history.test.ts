// A file of the memory brought back to a version it had before (src/share/memory.ts): made again with the very content
// it had when it was deleted, or an edit undone. Records name versions by their content's hash, so the old deletion
// (or the version undone) names the version made again among the ones it came after: what tells them apart is the
// clock (`at`), which only rises along one history. Neither the old deletion nor the undone version may win again.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { memoryWorld, readAt, writeAt } from "./memory-world.ts";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const STATIONS = [{ id: A, name: "station-a" }, { id: B, name: "station-b" }, { id: C, name: "station-c" }];
const SKILL = "skills/notes/SKILL.md";
const TEXT = "---\nname: notes\ndescription: notes\n---\n\nkeep notes\n";

const kept = (s: { data: string }) => JSON.parse(readFileSync(join(s.data, "share", "memory", "w.json"), "utf8")).files as Record<string, { hash: string; at: number }>;

test("a file deleted, then made again with the same content, is not deleted again by the old deletion", async () => {
  const w = memoryWorld(STATIONS);
  try {
    writeAt(w.at(A), SKILL, TEXT);
    await w.level(A, B, C);
    for (const id of [A, B, C]) assert.equal(readAt(w.at(id), SKILL), TEXT);

    // Deleted on B; everyone takes the deletion.
    rmSync(join(w.at(B).home, "skills", "notes"), { recursive: true });
    await w.level(B, A, C);
    for (const id of [A, B, C]) assert.equal(readAt(w.at(id), SKILL), null);
    const deletion = kept(w.at(C))[SKILL]!;
    assert.equal(deletion.hash, "");

    // C, holding only the deletion, is off while A makes the file again exactly as it was.
    w.at(C).up = false;
    writeAt(w.at(A), SKILL, TEXT);
    await w.level(A, B);
    assert.equal(readAt(w.at(B), SKILL), TEXT, "the file made again reaches B");
    assert.ok(kept(w.at(A))[SKILL]!.at > deletion.at);

    // C comes back with the old deletion and brings everyone level in every order: the file stays everywhere.
    w.at(C).up = true;
    await w.level(C, A, B, C, B, A);
    for (const id of [A, B, C]) assert.equal(readAt(w.at(id), SKILL), TEXT, `the file made again stays on ${id.slice(0, 1)}`);
    for (const id of [A, B, C]) assert.notEqual(kept(w.at(id))[SKILL]!.hash, "");
  } finally {
    await w.done();
  }
});

test("an edit undone back to the version before is not overwritten by the version undone", async () => {
  const w = memoryWorld(STATIONS);
  try {
    writeAt(w.at(A), "MEMORY.md", "- one\n");
    await w.level(A, B, C);
    writeAt(w.at(A), "MEMORY.md", "- two\n");
    await w.level(A, B, C);
    for (const id of [A, B, C]) assert.equal(readAt(w.at(id), "MEMORY.md"), "- two\n");

    // C keeps "two" while A undoes it.
    w.at(C).up = false;
    writeAt(w.at(A), "MEMORY.md", "- one\n");
    await w.level(A, B);
    assert.equal(readAt(w.at(B), "MEMORY.md"), "- one\n");

    w.at(C).up = true;
    await w.level(C, A, B, C, B, A);
    for (const id of [A, B, C]) assert.equal(readAt(w.at(id), "MEMORY.md"), "- one\n", `the undo stays on ${id.slice(0, 1)}`);
  } finally {
    await w.done();
  }
});

test("skills deleted by mistake and copied back from a backup reach every station again and stay after a restart", async () => {
  const w = memoryWorld(STATIONS);
  const backup = mkdtempSync(join(tmpdir(), "memory-backup-"));
  try {
    const names = Array.from({ length: 12 }, (_, i) => `skill-${String(i).padStart(2, "0")}`);
    for (const n of names) writeAt(w.at(A), `skills/${n}/SKILL.md`, `---\nname: ${n}\ndescription: ${n}\n---\n\n${n} body\n`);
    await w.level(A, B, C);
    cpSync(join(w.at(B).home, "skills"), backup, { recursive: true });

    // Deleted everywhere (what a station of before sent out as deletions).
    for (const n of names) rmSync(join(w.at(B).home, "skills", n), { recursive: true });
    await w.level(B, A, C);
    for (const n of names) assert.equal(readAt(w.at(C), `skills/${n}/SKILL.md`), null);

    // Copied back on C from the backup: every station has them again, whoever brings whom level.
    cpSync(backup, join(w.at(C).home, "skills"), { recursive: true });
    await w.level(C, A, B, A, C, B);
    for (const id of [A, B, C]) for (const n of names) assert.match(readAt(w.at(id), `skills/${n}/SKILL.md`) ?? "", new RegExp(`${n} body`), `${n} on ${id.slice(0, 1)}`);

    // And they stay once each is started again from what it wrote.
    for (const id of [A, B, C]) await w.restart(id);
    await w.level(A, B, C, A);
    for (const id of [A, B, C]) for (const n of names) assert.notEqual(readAt(w.at(id), `skills/${n}/SKILL.md`), null);
  } finally {
    rmSync(backup, { recursive: true, force: true });
    await w.done();
  }
});
