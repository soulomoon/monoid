import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DARWIN_LD_STRIP_RUSTFLAGS,
  darwinStripEnv,
  verifyMachOLinkeditAlignment,
} from "../scripts/native.ts";

function buildMachO64(opts: {
  symoff: number;
  nsyms: number;
  stroff: number;
  strsize: number;
  indirectsymoff?: number;
  nindirectsyms?: number;
  sdkMajor?: number;
}): Buffer {
  const cmds: Buffer[] = [];

  // LC_SYMTAB (0x2, size 24)
  const symtab = Buffer.alloc(24);
  symtab.writeUInt32LE(0x2, 0);
  symtab.writeUInt32LE(24, 4);
  symtab.writeUInt32LE(opts.symoff, 8);
  symtab.writeUInt32LE(opts.nsyms, 12);
  symtab.writeUInt32LE(opts.stroff, 16);
  symtab.writeUInt32LE(opts.strsize, 20);
  cmds.push(symtab);

  if (opts.indirectsymoff !== undefined || opts.nindirectsyms !== undefined) {
    // LC_DYSYMTAB (0xb, size 80)
    const dysymtab = Buffer.alloc(80);
    dysymtab.writeUInt32LE(0xb, 0);
    dysymtab.writeUInt32LE(80, 4);
    dysymtab.writeUInt32LE(opts.indirectsymoff ?? 0, 56);
    dysymtab.writeUInt32LE(opts.nindirectsyms ?? 0, 60);
    cmds.push(dysymtab);
  }

  if (opts.sdkMajor !== undefined) {
    // LC_BUILD_VERSION (0x32, size 24)
    const bv = Buffer.alloc(24);
    bv.writeUInt32LE(0x32, 0);
    bv.writeUInt32LE(24, 4);
    bv.writeUInt32LE(1, 8); // PLATFORM_MACOS
    bv.writeUInt32LE(11 << 16, 12); // minos 11.0
    bv.writeUInt32LE(opts.sdkMajor << 16, 16);
    bv.writeUInt32LE(0, 20);
    cmds.push(bv);
  }

  const cmdsBuf = Buffer.concat(cmds);
  const header = Buffer.alloc(32);
  header.writeUInt32LE(0xfeedfacf, 0); // MH_MAGIC_64
  header.writeUInt32LE(0x0100000c, 4); // CPU_TYPE_ARM64
  header.writeUInt32LE(0, 8);
  header.writeUInt32LE(6, 12); // MH_DYLIB
  header.writeUInt32LE(cmds.length, 16);
  header.writeUInt32LE(cmdsBuf.length, 20);
  return Buffer.concat([header, cmdsBuf]);
}

function wrapFatMachO(slices: Buffer[]): Buffer {
  const headerLen = 8 + slices.length * 20;
  const header = Buffer.alloc(headerLen);
  header.writeUInt32BE(0xcafebabe, 0);
  header.writeUInt32BE(slices.length, 4);
  let offset = headerLen;
  for (let i = 0; i < slices.length; i++) {
    const entry = 8 + i * 20;
    header.writeUInt32BE(0x0100000c, entry);
    header.writeUInt32BE(0, entry + 4);
    header.writeUInt32BE(offset, entry + 8);
    header.writeUInt32BE(slices[i]!.length, entry + 12);
    header.writeUInt32BE(14, entry + 16);
    offset += slices[i]!.length;
  }
  return Buffer.concat([header, ...slices]);
}

test("verifyMachOLinkeditAlignment accepts 8-byte aligned LINKEDIT tables", () => {
  const good = buildMachO64({
    symoff: 0x00fe00c0,
    nsyms: 205,
    indirectsymoff: 0x00fe0d90,
    nindirectsyms: 395,
    stroff: 0x00fe13c0,
    strsize: 3384,
    sdkMajor: 27,
  });
  assert.doesNotThrow(() => verifyMachOLinkeditAlignment(good, "mesh:mesh.node"));
});

test("verifyMachOLinkeditAlignment rejects 4-byte misaligned stroff (0.1.13989 regression)", () => {
  const bad = buildMachO64({
    symoff: 16646336,
    nsyms: 205,
    indirectsymoff: 16649616,
    nindirectsyms: 395,
    stroff: 0x00fe13bc, // 16651196: mod 8 == 4
    strsize: 3384,
    sdkMajor: 27,
  });
  assert.throws(
    () => verifyMachOLinkeditAlignment(bad, "mesh:mesh.node"),
    /mis-aligned LINKEDIT string pool.*stroff=0xfe13bc/,
  );
});

test("verifyMachOLinkeditAlignment rejects misaligned symoff, indirectsymoff, and Fat slices", () => {
  const badSym = buildMachO64({
    symoff: 0x1004,
    nsyms: 10,
    stroff: 0x2000,
    strsize: 64,
  });
  assert.throws(() => verifyMachOLinkeditAlignment(badSym, "bad-sym"), /LC_SYMTAB\.symoff/);

  const badIndirect = buildMachO64({
    symoff: 0x1000,
    nsyms: 10,
    stroff: 0x2000,
    strsize: 64,
    indirectsymoff: 0x1502,
    nindirectsyms: 3,
  });
  assert.throws(() => verifyMachOLinkeditAlignment(badIndirect, "bad-ind"), /indirectsymoff/);

  const goodSlice = buildMachO64({ symoff: 0x1000, nsyms: 1, stroff: 0x2000, strsize: 16 });
  const badSlice = buildMachO64({ symoff: 0x1000, nsyms: 1, stroff: 0x2004, strsize: 16 });
  assert.throws(
    () => verifyMachOLinkeditAlignment(wrapFatMachO([goodSlice, badSlice]), "universal"),
    /universal\[slice 1\].*mis-aligned LINKEDIT string pool/,
  );
});

test("verifyMachOLinkeditAlignment respects minSdkMajor and ignores non-Mach-O files", () => {
  const sdk26Misaligned = buildMachO64({
    symoff: 446792,
    nsyms: 929,
    indirectsymoff: 461656,
    nindirectsyms: 215,
    stroff: 462516, // mod 8 == 4
    strsize: 62800,
    sdkMajor: 26,
  });
  assert.doesNotThrow(() => verifyMachOLinkeditAlignment(sdk26Misaligned, "helper:prebuilt", { minSdkMajor: 27 }));
  assert.throws(() => verifyMachOLinkeditAlignment(sdk26Misaligned, "crate:bin"), /mis-aligned LINKEDIT string pool/);
  assert.doesNotThrow(() => verifyMachOLinkeditAlignment(Buffer.from("!<arch>\nstatic-lib"), "lib.a"));
  assert.doesNotThrow(() => verifyMachOLinkeditAlignment(Buffer.from("mesh-bytes"), "stub"));
});

test("darwinStripEnv disables Cargo llvm-objcopy strip and delegates to Apple ld only for darwin-arm64", () => {
  const darwin = darwinStripEnv("darwin-arm64", {});
  assert.equal(darwin.CARGO_PROFILE_RELEASE_STRIP, "none");
  assert.equal(darwin.CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS, DARWIN_LD_STRIP_RUSTFLAGS);

  const appended = darwinStripEnv("darwin-arm64", {
    CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS: "-C target-cpu=apple-m1",
  });
  assert.equal(
    appended.CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS,
    `-C target-cpu=apple-m1 ${DARWIN_LD_STRIP_RUSTFLAGS}`,
  );

  for (const target of ["linux-x64", "linux-arm64", "win32-x64", "win32-arm64", "android-arm64", "wasm32"] as const) {
    assert.deepEqual(darwinStripEnv(target, {}), {});
  }
});
