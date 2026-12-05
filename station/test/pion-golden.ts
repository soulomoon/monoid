// Fixed expectations for the reader program's answers, kept per test file in test/fixtures/golden/<name>.json: what
// MoonBit's `stillfail-reader` answered when both programs ran side by side, the 0-diff the tests held Pion to. A test
// checks a value by its key (`check`); a key never written fails, so a golden is never made up by the test it checks.
//
// Written again (by the program the run is given) with STILLFAIL_GOLDEN_WRITE=1: run once with
// `STILLFAIL_PION_READER=<a stillfail-reader>` to take MoonBit's answers, then without it to hold Pion to them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/// Past this many bytes of JSON, a value is kept by its digest and size alone (a database's whole state), not whole.
const WHOLE_MOST = 8192;

/// The run's own temporary directories (`mkdtemp`'s `<prefix>XXXXXX` under the run's tmpdir) said as such.
const TMP = tmpdir();
const TMP_DIR = new RegExp(`${TMP.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}/([\\w.-]*?)[A-Za-z0-9]{6}(?=[/"'\\s]|$)`, "g");
const untemp = (text: string) => text.replace(TMP_DIR, "<TMP>/$1XXXXXX");

/// The run's own time: a millisecond timestamp of it (what a fixture's rows were stamped with as it was made, a wall
/// clock a builder read), a number or in a string, is said as `<wall>`, so a golden holds across runs.
const RUN_FROM = Date.now() - 10 * 60_000;
const ofRun = (n: number) => Number.isInteger(n) && n >= RUN_FROM && n <= Date.now() + 10 * 60_000;
function unstamped(v: unknown): unknown {
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return ofRun(v) ? "<wall>" : v;
  if (typeof v === "string") return untemp(v).replace(/(?<![\d.])1\d{12}(?![\d.])/g, (m) => (ofRun(Number(m)) ? "<wall>" : m));
  if (Array.isArray(v)) return v.map(unstamped);
  if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, unstamped(x)]));
  return v;
}

/// As JSON says it (undefined left out, bigints as their digits, the run's own time unstamped), so what is checked is
/// what the file can hold; a large one as its SHA-256 and size.
function asJson(value: unknown): Json {
  const text = JSON.stringify(unstamped(value)) ?? "null";
  if (text.length <= WHOLE_MOST) return JSON.parse(text) as Json;
  return { sha256: createHash("sha256").update(text).digest("hex"), bytes: Buffer.byteLength(text) };
}

/// MoonBit's `fail()` puts its source place before what it says; Pion says only what.
const MB_FAIL_PLACE = /^\S+:\d+:\d+-\d+:\d+@\S+ FAILED: /;

/// What a program said as an error, as Pion says it: while goldens are taken from MoonBit, its `fail()` place left out
/// (and only then, so Pion is held to its words exactly).
export function bare(said: string): string {
  return process.env.STILLFAIL_GOLDEN_WRITE === "1" ? said.replace(MB_FAIL_PLACE, "") : said;
}

export function golden(name: string) {
  const path = fileURLToPath(new URL(`./fixtures/golden/${name}.json`, import.meta.url));
  const writing = process.env.STILLFAIL_GOLDEN_WRITE === "1";
  const kept: Record<string, Json> = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const written: Record<string, Json> = writing ? { ...kept } : {};
  if (writing) {
    process.on("exit", () => {
      mkdirSync(dirname(path), { recursive: true });
      const sorted = Object.fromEntries(Object.keys(written).sort().map((k) => [k, written[k]!]));
      writeFileSync(path, `${JSON.stringify(sorted, null, 2)}\n`);
    });
  }
  /// How many times each key was checked: a key checked again (in a loop) is kept as `<key> #<n>`, in the run's order.
  const seen = new Map<string, number>();
  return {
    /// `value` is what the golden keeps for `key`.
    check(asked: string, value: unknown, message = asked): void {
      const n = (seen.get(asked) ?? 0) + 1;
      seen.set(asked, n);
      const key = n === 1 ? asked : `${asked} #${n}`;
      const json = asJson(value);
      if (writing) {
        written[key] = json;
        return;
      }
      assert.ok(Object.hasOwn(kept, key), `${message}: no golden kept for ${JSON.stringify(key)} in ${path}`);
      assert.deepStrictEqual(json, kept[key], message);
    },
  };
}
