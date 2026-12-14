// What the app's sweep of its screens at a workspace's real size is given (pion/app/packages/sfrealsize, swept by
// pion/app/packages/sfapp_realsize): each way the app asks a topic (`ASKED`), and the value the core sends it
// whole as it subscribes, on the rig topic-bytes.test.ts weighs (real-size.ts), so the app's screens and the byte bar
// hold to one real size. Its test (`checkRealSizeApp`) runs in topic-bytes.test.ts's process, on the one sweep of
// real-size-asked.ts both read (`sweep`): a file of its own made every rig of that sweep again in a process of its own.
// A value an initializer of sfrealsize's src/00_init_order.pion (`init_v_<name>`,
// with its file `v_<name>.pion` beside it, saying so), so two changes to different topics touch different blocks;
// not the chat's six pages (the app opens a chat on its last). REAL_SIZE_WRITE=1 writes them (`WRITE_AGAIN`); otherwise
// this fails naming each block that differs, is missing or is left over: a change to real-size.ts or to what a topic
// sends writes them again in the same change. With them, what each cause of real-size-asked.ts `CAUSES` sends each name it reaches,
// in order, as the keyed ops a device applies to the value (a value sent whole as itself): a block a name and cause
// (`init_c_<name>__<cause>`, beside it `c_<name>__<cause>.pion`), for the app's sweep of what changes
// frames as it comes; each cause on a rig of its own, its value before it `v_<name>`'s; its first `FIRST_MESSAGES` messages. A name and cause one of whose messages
// weighs more than `LEFT_OUT_KB` is left out, listed in `LEFT_OUT` (all of them would be 654 KB, 105 files, the largest
// 126 KB: the coordinator, 2026-11-11), which only falls: one brought under it is written then.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdLanguage } from "../src/i18n.ts";
import { frameBytes, logicalFrame } from "./inline-preview-wire.ts";
import { ASKED, LONG, causesOfAll, firstOfAll } from "./real-size-asked.ts";

holdLanguage();

const DIR = join(import.meta.dirname, "../../../pion/app/packages/sfrealsize/src");
const INIT = join(DIR, "00_init_order.pion");
const write = process.env.REAL_SIZE_WRITE === "1";
/// The test, by its name (topic-bytes.test.ts registers it, so its time is that file's), and what writes the values
/// again (from client/core-ts).
export const REAL_SIZE_APP_NAME = "the app's real-size values are what the core sends each way it asks a topic";
const WRITE_AGAIN = `REAL_SIZE_WRITE=1 node --import ./test/setup-env.mjs --test --test-name-pattern="${REAL_SIZE_APP_NAME}" test/topic-bytes.test.ts`;

/// The messages of a cause written for a name, the first of them.
const FIRST_MESSAGES = 3;
/// What a message (as sent) may weigh for its name and cause to be written, in KB.
const LEFT_OUT_KB = 16;
/// The names and causes left out, by `<name>/<cause>`: their heaviest message, KB rounded up to the next 8 (as
/// topic-bytes.test.ts's tables, where each is in `OVER_DELTA`). It only falls.
const LEFT_OUT: Record<string, number> = {
  "vaultUses/used": 128,
  "drive/file": 72,
  "chatLetters/letter": 40,
  "devices/device": 24,
  "connects/down": 24,
  "connect/session": 24,
  "connectCandidates/session": 24,
  "longJobs/down": 24,
  "chats mine/grown": 24,
  "chats/grown": 24,
  "chats grouped/grown": 24,
  "notices/card": 24,
};
/// KB rounded up to the next multiple of 8.
const tableKb = (n: number) => Math.max(8, Math.ceil(n / 1024 / 8) * 8);

/// A name of `ASKED` as a file's: its words joined by `_`, lowercased.
const slug = (name: string) => name.replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
/// The block (and file, `.pion`) a name of `ASKED` is written to.
const fileOf = (name: string) => `v_${slug(name)}`;
/// The block (and file) what `cause` sends a name of `ASKED` is written to.
const changesFile = (name: string, cause: string) => `c_${slug(name)}__${cause}`;

/// `value` with each name the core made here (src/ids.ts `localId`, random by design: a new chat's `next`) written as
/// the n-th of its kind made, so the same rig writes the same files each run.
function steady(value: unknown, made = new Map<string, string>()): unknown {
  const named = (s: string) =>
    s.replace(/\b([a-z]+)-[0-9a-f]{18}\b/g, (id, kind: string) => {
      let n = made.get(id);
      if (n === undefined) made.set(id, (n = `${kind}-made-${made.size + 1}`));
      return n;
    });
  const walk = (v: unknown): unknown =>
    typeof v === "string"
      ? named(v)
      : Array.isArray(v)
        ? v.map(walk)
        : v !== null && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [named(k), walk(x)]))
          : v;
  return walk(value);
}

/// The initializer putting `asked` with `value` as the program starts (sfrealsize's `put`).
function source(name: string, asked: unknown, value: unknown): string {
  return [
    `let init_${fileOf(name)} : Unit = {`,
    "  let asked =",
    `  #|${JSON.stringify(asked)}`,
    "  let value =",
    `  #|${JSON.stringify(value)}`,
    "  put(asked, value)",
    "}",
  ].join("\n");
}

/// The initializer putting what `cause` sends `asked`, each message the ops a device applies or `{value}` (sfrealsize's
/// `put_changes`).
function changesSource(name: string, cause: string, asked: unknown, messages: unknown[]): string {
  return [
    `let init_${changesFile(name, cause)} : Unit = {`,
    "  let asked =",
    `  #|${JSON.stringify(asked)}`,
    "  let messages =",
    `  #|${JSON.stringify(messages)}`,
    `  put_changes(asked, ${JSON.stringify(cause)}, messages)`,
    "}",
  ].join("\n");
}

/// The file beside its block, saying where it is (as each was left when the blocks moved into 00_init_order.pion).
function stub(file: string, name: string, cause?: string): string {
  return [
    `// Made by client/core-ts/test/real-size-app.ts (REAL_SIZE_WRITE=1): what the core sends \`${name}\`${cause ? ` as \`${cause}\`` : " whole on a"}`,
    cause ? "// happens (real-size-asked.ts CAUSES), each message the ops applied to what it holds, in order." : "// workspace of real size.",
    "///|",
    `// moved to 00_init_order.pion: init_${file}`,
    "",
  ].join("\n");
}

/// 00_init_order.pion's blocks of `v_` and `c_` (by their file's name: each `// origin:` line and its initializer),
/// and the file cut where they stand: [blocks, the text before the c_ ones, between them, after the v_ ones].
function blocksOf(text: string): { blocks: Map<string, { origin: string; body: string }>; parts: string[][] } {
  const lines = text.split("\n");
  const blocks = new Map<string, { origin: string; body: string }>();
  const at = { c: [Infinity, -1], v: [Infinity, -1] } as Record<string, number[]>;
  for (let i = 0; i < lines.length; i++) {
    const m = /^\/\/ origin: ([cv])_([^.]+)\.mbt\b/.exec(lines[i]);
    if (!m || !lines[i + 1]?.startsWith("let init_")) continue;
    let end = i + 1;
    while (lines[end] !== "}") end++;
    blocks.set(`${m[1]}_${m[2]}`, { origin: lines[i], body: lines.slice(i + 1, end + 1).join("\n") });
    if (lines[end + 1] === "") end++;
    at[m[1]] = [Math.min(at[m[1]][0], i), end];
    i = end;
  }
  return { blocks, parts: [lines.slice(0, at.c[0]), lines.slice(at.c[1] + 1, at.v[0]), lines.slice(at.v[1] + 1)] };
}

export async function checkRealSizeApp(): Promise<void> {
  const first = await firstOfAll();
  const want = new Map<string, string>();
  const stubs = new Map<string, string>();
  for (const name of Object.keys(ASKED)) {
    if (LONG.has(name)) continue;
    const m = first.get(name);
    assert.ok(m !== undefined && "value" in m, `${name}: no value came`);
    want.set(fileOf(name), source(name, ASKED[name], steady(logicalFrame(m).value)));
    stubs.set(fileOf(name), stub(fileOf(name), name));
  }
  const faults: string[] = [];
  // What each cause sends, written as it applies to the value before it: the value of its own rig the same as `v_`'s,
  // the ids the core made at random named as there (`steady` of both together).
  const sizes: [string, number][] = [];
  const left = new Set<string>();
  const seen = new Set<string>();
  for (const { cause, sent, first: before } of await causesOfAll()) {
    for (const [name, sentTo] of sent) {
      if (LONG.has(name)) continue;
      const at = `${name}/${cause}`;
      seen.add(at);
      const heaviest = Math.max(...sentTo.map(frameBytes));
      if (heaviest > LEFT_OUT_KB * 1024) {
        left.add(at);
        if (LEFT_OUT[at] === undefined) faults.push(`${at}: a message of ${heaviest} B, over ${LEFT_OUT_KB} KB: list it in LEFT_OUT at ${tableKb(heaviest)}`);
        else if (heaviest > LEFT_OUT[at] * 1024) faults.push(`${at}: a message of ${heaviest} B, grew past the ${LEFT_OUT[at]} KB LEFT_OUT says`);
        continue;
      }
      if (LEFT_OUT[at] !== undefined) faults.push(`${at}: its messages ${LEFT_OUT_KB} KB or under now: write it, take it out of LEFT_OUT`);
      const m = before.get(name);
      const messages = sentTo.slice(0, FIRST_MESSAGES).map((x) => logicalFrame(x)).map((x) => ("value" in x ? { value: x.value } : x.delta));
      if (messages.some((x) => x === undefined)) faults.push(`${name}/${cause}: a message neither a value nor ops`);
      const made = new Map<string, string>();
      const was = steady(logicalFrame(m).value, made);
      if (JSON.stringify(was) !== JSON.stringify(steady(logicalFrame(first.get(name)).value))) faults.push(`${name}/${cause}: its value before the cause is not v_'s`);
      const text = changesSource(name, cause, ASKED[name], steady(messages, made) as unknown[]);
      want.set(changesFile(name, cause), text);
      stubs.set(changesFile(name, cause), stub(changesFile(name, cause), name, cause));
      sizes.push([changesFile(name, cause), Buffer.byteLength(text)]);
    }
  }
  // (what they add, the largest, what is left out)
  const largest = [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([f, n]) => `${f} ${n}`);
  console.log(`c_ files: ${sizes.length}, ${sizes.reduce((a, [, n]) => a + n, 0)} B in all; the largest: ${largest.join(", ")}; left out: ${[...left].join(", ")}`);
  for (const at of Object.keys(LEFT_OUT)) if (!seen.has(at)) faults.push(`${at}: in LEFT_OUT, and no cause sends that name anything`);
  const { blocks, parts } = blocksOf(readFileSync(INIT, "utf8"));
  for (const [file, text] of want) {
    const had = blocks.get(file);
    if (!write && (had === undefined || had.body !== text)) faults.push(`${file}: ${had ? "differs from" : "missing:"} what the core sends now`);
    const path = join(DIR, `${file}.pion`);
    if (write && !existsSync(path)) writeFileSync(path, stubs.get(file)!);
    else if (!existsSync(path)) faults.push(`${file}.pion: missing beside its block`);
  }
  for (const file of blocks.keys()) if (!want.has(file) && !write) faults.push(`${file}: nothing the core sends is written there now`);
  for (const f of readdirSync(DIR).filter((f) => /^[vc]_.*\.pion$/.test(f))) {
    if (want.has(f.slice(0, -5))) continue;
    if (write) unlinkSync(join(DIR, f));
    else faults.push(`${f}: nothing the core sends is written there now`);
  }
  if (write) {
    // (each block where it was, under its origin line; a new one's names its file; the c_ ones before the changing
    // lets, the v_ ones after, each sorted as the files are)
    const block = (file: string) => [blocks.get(file)?.origin ?? `// origin: ${file}.mbt (client/core-ts/test/real-size-app.ts)`, want.get(file)!, ""];
    const sorted = (k: string) => [...want.keys()].filter((f) => f.startsWith(k)).sort();
    const [before, between, after] = [parts[0], parts[1] ?? [], parts[2] ?? []];
    const text = [...before, ...sorted("c_").flatMap(block), ...between, ...sorted("v_").flatMap(block), ...after].join("\n");
    writeFileSync(INIT, text);
  }
  assert.deepEqual(faults, [], `write them again: ${WRITE_AGAIN}`);
}
