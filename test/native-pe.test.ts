import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkWinPrograms, peOf } from "../scripts/native.ts";

// A Windows part's programs, checked before `prebuild` puts it (scripts/native.ts checkWinPrograms): each for its
// target's machine, none needing the Visual C++ redistributable. A PE32+ file made here: its headers, one section holding
// its import table and the DLL names it imports.
function pe(machine: number, dlls: string[]): Buffer {
  const b = Buffer.alloc(0x400);
  b.writeUInt16LE(0x5a4d, 0);
  b.writeUInt32LE(0x80, 0x3c);
  b.writeUInt32LE(0x4550, 0x80);
  b.writeUInt16LE(machine, 0x84);
  b.writeUInt16LE(1, 0x86); // one section
  b.writeUInt16LE(240, 0x94); // the optional header's size (PE32+, 16 data directories)
  const opt = 0x98;
  b.writeUInt16LE(0x20b, opt);
  b.writeUInt32LE(0x1000, opt + 112 + 8); // the import table's RVA
  const sh = opt + 240;
  b.write(".idata", sh, "latin1");
  b.writeUInt32LE(0x200, sh + 8); // its size
  b.writeUInt32LE(0x1000, sh + 12); // its RVA
  b.writeUInt32LE(0x200, sh + 16);
  b.writeUInt32LE(0x200, sh + 20); // where it is in the file
  let name = 0x200 + 20 * (dlls.length + 1);
  dlls.forEach((d, i) => {
    b.writeUInt32LE(0x1000 + (name - 0x200), 0x200 + 20 * i + 12);
    name += b.write(`${d}\0`, name, "latin1");
  });
  return b;
}

test("a PE file's machine and the DLLs it imports are read off its headers", () => {
  assert.deepEqual(peOf(pe(0xaa64, ["KERNEL32.dll", "bcrypt.dll"])), { machine: 0xaa64, imports: ["KERNEL32.dll", "bcrypt.dll"] });
  assert.equal(peOf(Buffer.from("not a program")), null);
});

test("a Windows part is put only when each program is its target's machine's and needs no redistributable", () => {
  const dir = mkdtempSync(join(tmpdir(), "native-pe-"));
  try {
    mkdirSync(join(dir, "tests"));
    writeFileSync(join(dir, "stillfail_shell.dll"), pe(0xaa64, ["KERNEL32.dll", "ws2_32.dll"]));
    writeFileSync(join(dir, "tests", "lib.exe"), pe(0xaa64, ["KERNEL32.dll"]));
    writeFileSync(join(dir, "manifest.json"), "{}");
    assert.equal(checkWinPrograms(dir, "win32-arm64").length, 2);
    // the same for x64: not its machine
    assert.throws(() => checkWinPrograms(dir, "win32-x64"), /stillfail_shell\.dll: machine 0xaa64, not win32-x64's 0x8664/);
    writeFileSync(join(dir, "tests", "lib.exe"), pe(0xaa64, ["KERNEL32.dll", "VCRUNTIME140.dll", "MSVCP140_1.dll"]));
    assert.throws(() => checkWinPrograms(dir, "win32-arm64"), /tests\/lib\.exe: needs the Visual C\+\+ redistributable \(VCRUNTIME140\.dll, MSVCP140_1\.dll\)/);
    writeFileSync(join(dir, "tests", "lib.exe"), pe(0x8664, ["KERNEL32.dll"]));
    assert.throws(() => checkWinPrograms(dir, "win32-arm64"), /tests\/lib\.exe: machine 0x8664/);
    rmSync(join(dir, "tests"), { recursive: true });
    rmSync(join(dir, "stillfail_shell.dll"));
    assert.throws(() => checkWinPrograms(dir, "win32-arm64"), /no \.exe or \.dll/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
