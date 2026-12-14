// A job's log's lines numbered as it grows (src/log-lines.ts): each line keeps its number from one time the station
// says the log to the next, those new count on from them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { firstNumber, linesOf, logged } from "../src/log-lines.ts";

const E = "\u001b";
/// The lines of `text` as said before, its first numbered `from`.
const was = (text: string, from: number) => ({ from, lines: linesOf(text) });
/// The number the first of `text`'s lines has after `old`.
const first = (old: { from: number; lines: ReturnType<typeof linesOf> } | null, text: string) => firstNumber(old, linesOf(text));

test("the first read numbers its lines from 0", () => {
  assert.equal(first(null, "a\nb\nc"), 0);
  assert.deepEqual(logged(undefined, "a\nb", 5), { text: "a\nb", outputAt: 5, from: 0 });
});

test("lines appended keep the numbers of those before and count on from them, one or several at once", () => {
  assert.equal(first(was("a\nb\nc", 7), "a\nb\nc\nd"), 7);
  assert.equal(first(was("a\nb\nc", 7), "a\nb\nc\nd\ne\nf"), 7);
  // (the same said again: nothing moves)
  assert.equal(first(was("a\nb\nc", 7), "a\nb\nc"), 7);
});

test("at its most, the first lines gone: those left keep their numbers", () => {
  assert.equal(first(was("a\nb\nc", 7), "b\nc\nd"), 8);
  assert.equal(first(was("a\nb\nc", 7), "c\nd\ne"), 9);
  // (in colour: by its runs, the codes done)
  const line = (k: number) => `${E}[2m${k}${E}[22m ${E}[32m✔${E}[39m test ${k}`;
  const log = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => line(from + i)).join("\n");
  assert.equal(first(was(log(0, 300), 40), log(1, 301)), 41);
});

test("the last line written again or finished keeps its number", () => {
  // (a progress bar written again in place: \r)
  assert.equal(first(was("build\n[==   ] 40%", 3), "build\n[==   ] 40%\r[=====] 100%"), 3);
  // (a line not ended yet, ended since, and one more under it)
  assert.equal(first(was("build\ntesting", 3), "build\ntesting ok\nnext"), 3);
  // (at its most too: the last line alone left of what was said, finished)
  assert.equal(first(was("a\nb\ntest", 3), "testing ok\nx\ny"), 5);
  // (rewritten all through, that line alone overlapping: not the same line)
  assert.equal(first(was("a\nb\n40%", 3), "100%\nx\ny"), 6);
});

test("the station's read beginning inside a line: what is left of it keeps that line's number", () => {
  // (its last 64 KB from wherever they begin: the first line cut, a character cut through U+FFFD)
  assert.equal(first(was("first line\nsecond line\nthird", 10), "nd line\nthird\nfourth"), 11);
  assert.equal(first(was("first line\n中文第二行\nthird", 10), "�文第二行\nthird\nfourth"), 11);
  assert.equal(first(was(`${E}[31mred line${E}[0m\nb\nc`, 10), "d line\nb\nc\nd"), 10);
});

test("nothing in common: the log begun again or all of it new, numbered on from the last", () => {
  assert.equal(first(was("a\nb\nc", 7), "x\ny"), 10);
  assert.equal(first(was("a\nb\nc", 7), ""), 10);
});

test("repeated lines alike: the most of them kept", () => {
  assert.equal(first(was("x\nx\nx", 0), "x\nx\nx\nx"), 0);
  assert.equal(first(was("x\ny\nx\ny", 0), "x\ny\nx\ny\nx"), 0);
  // (at its most, a pair gone and a pair come: as alike as before, nothing moved)
  assert.equal(first(was("x\ny\nx\ny", 0), "x\ny\nx\ny"), 0);
});

test("an empty log has no lines; what follows it begins where it would have", () => {
  assert.deepEqual(linesOf(""), []);
  assert.equal(first(was("", 4), "a\nb"), 4);
  assert.equal(first(was("a", 4), ""), 5);
});

test("what the link keeps: kept before numbers (no `from`) taken as from 0", () => {
  assert.deepEqual(logged({ text: "a\nb", outputAt: 1 }, "b\nc", 2), { text: "b\nc", outputAt: 2, from: 1 });
  assert.deepEqual(logged({ text: "a\nb", outputAt: 1, from: 9 }, "a\nb\nc", 2), { text: "a\nb\nc", outputAt: 2, from: 9 });
  assert.deepEqual(logged(null, "a", null), { text: "a", outputAt: null, from: 0 });
});

test("only the first and last lines of a multi-line overlap may change", () => {
  assert.equal(first(was("old\n", 7), "x"), 9);
  assert.equal(first(was("old\n", 7), "\nx"), 8);
  assert.equal(first(was("pre😀", 7), "��😀"), 8);
  assert.equal(first(was("pre😀\np", 7), "��😀\nnew"), 7);
  assert.equal(first(was("pre😀\np", 7), "��\nnew"), 9);
  assert.equal(first(was("x\n" + E + "[1;31ma" + E + "[m\np", 7), "x\n" + E + "[31;1ma" + E + "[m\nnew"), 10);
  assert.equal(first(was("x\nab\np", 7), "x\n" + E + "[31ma" + E + "[mb\nnew"), 10);
  assert.equal(first(was("a\nb\nc", 2 ** 53), "b\nnew"), 2 ** 53);
});

test("a repeated interior can have a different head, even down to the empty interior", () => {
  assert.equal(first(was("b\nz\nt\na\npreb\na\nc\na\npreb\na\np", 7), "b\na\npreb\na\nc\na\npreb\na\nu\nv\nw"), 15);
  assert.equal(first(was("x\nz\na\nx\na\np", 7), "x\na\nx\na\nq\nr"), 10);
  assert.equal(first(was("x\nz\na\nx\np", 7), "x\na\nx\ny\nz"), 10);
  assert.equal(first(was("pre😀\nz\na\nold😀\na\np", 7), "��😀\na\nq\na\nr\ns"), 10);
  assert.equal(first(was("x\n".repeat(398) + "z\np", 7), "x\n".repeat(399) + "x"), 407);
});

test("a second matching head can keep the whole interior or give way to a later start", () => {
  assert.equal(first(was("x\nz\nz\nz\nprex\na\nb\np", 7), "x\na\nb\nq\nr\ns\nt\nu"), 11);
  assert.equal(first(was("b\nb\nt\na\npreb\na\nc\na\npreb\na\np", 7), "b\na\npreb\na\nc\na\npreb\na\nu\nv\nw"), 15);
  assert.equal(first(was("x\nz\nx\nt\nz\na\nx\np", 7), "x\na\nx\nc\nd\ne\nf\ng"), 13);
  assert.equal(first(was("x\n" + E + "[1;31ma" + E + "[m\nz\nz\np", 7), "x\n" + E + "[31;1ma" + E + "[m\nz\nz\nq"), 12);
  assert.equal(first(was("x\nz\nx\na\np", 7), "x\na\nb\nq\nr"), 9);
  assert.equal(first(was("x\nz\nx\nb\np", 7), "x\na\nb\nq\nr"), 12);
});

test("all pairs of binary windows up to five lines match a scan of every start", () => {
  const windows = [""];
  for (let i = 1; i < 63; i++) windows.push((i + 1).toString(2).slice(1).split("").join("\n"));
  for (const a of windows) {
    const old = was(a, 7);
    for (const b of windows) {
      const next = linesOf(b);
      const n = old.lines.length;
      const offset = old.lines.findIndex((_, i) => {
        const k = n - i;
        return k <= next.length && old.lines.slice(i).every((line, j) => {
          const other = next[j]!;
          if (line.length === other.length && JSON.stringify(line) === JSON.stringify(other)) return true;
          const left = line.map((r) => r.text).join("");
          const right = other.map((r) => r.text).join("");
          if (k === 1) return left !== "" && right.startsWith(left);
          const cut = right.replace(/^�+/, "");
          return j === k - 1 || (j === 0 && cut !== "" && left.endsWith(cut));
        });
      });
      assert.equal(firstNumber(old, next), old.from + (offset < 0 ? n : offset), JSON.stringify([a, b]));
    }
  }
});

test("a nested read cannot replace the interrupted read's overlap state", () => {
  const old = was("x\nz\na\nx\na\np", 7);
  const lines = old.lines.slice();
  lines[3] = [{
    get text() {
      assert.equal(first(was("y\ny\ny\nz\np", 20), "y\ny\ny\ny\ny"), 25);
      return "x";
    },
  }];
  assert.equal(firstNumber({ ...old, lines }, linesOf("x\na\nx\na\nq\nr")), 10);
});
