// A station's database at a size of a real one, for the scale gate: chats (each a session in a thread of its own),
// what was said in them and the turns their agents took, some of them archived, written by the station's own writes
// (`Store`: its triggers and the rows they keep beside), never by statements of the test's. Made of a clock the test
// holds (`ScaleClock`, from `T0`) and of indexes alone: the same rows every run.
//
// A size is how many of each: `chats` (all within the last `DAYS` days of `T0`, so a 31-day window holds them all),
// the share of them archived, the entries of each chat and the turns of each chat's session, spread evenly. Its
// connection writes with `synchronous = OFF` (the test's alone: what is made is read only after it is closed), and a
// random token of `archive_last_meta` makes two makings' files differ by those bytes alone: what reads them is the same.
import { Duration, Effect } from "effect";
import type { Clock } from "effect";
import { newMessage } from "../src/store/rows.ts";
import { STILLFAIL_SURFACE, Store } from "../src/store/store.ts";

/// The moment the fixture's "now" stands at as it is finished.
export const T0 = 1_800_000_000_000;
/// How far back its chats go.
export const DAYS = 30;
const DAY = 86_400_000;
export const SCALE_WS = "01SCALE0000000000000000000";

export type ScaleSize = { chats: number; archived: number; entries: number; turns: number };
/// The sizes the gate measures: a size, and three times it, the real large station's (some 1,500 chats in a month
/// and 12,000 turns: the one `outflowChats` was read on, 2026-12-10), and ten times it for the daily run.
export const SIZES = {
  one: { chats: 500, archived: 0.9, entries: 10, turns: 8 },
  three: { chats: 1500, archived: 0.9, entries: 10, turns: 8 },
  ten: { chats: 5000, archived: 0.9, entries: 10, turns: 8 },
} as const satisfies Record<string, ScaleSize>;

/// A clock whose time is the test's: what the store writes is dated by it.
export class ScaleClock implements Clock.Clock {
  ms: number;
  constructor(ms: number) {
    this.ms = ms;
  }
  currentTimeMillisUnsafe = () => this.ms;
  currentTimeMillis = Effect.sync(() => this.ms);
  currentTimeNanosUnsafe = () => BigInt(this.ms) * 1_000_000n;
  currentTimeNanos = Effect.sync(() => BigInt(this.ms) * 1_000_000n);
  monotonicTimeNanosUnsafe = () => BigInt(this.ms) * 1_000_000n;
  monotonicTimeNanos = Effect.sync(() => BigInt(this.ms) * 1_000_000n);
  sleep = (_d: Duration.Duration) => Effect.void;
}

const WORDS = ["好的，我先跑一遍测试再合。", "Looks good to me, merging after CI.", "需要你确认一下这个改动的范围。", "Rebased onto main; two conflicts fixed.", "测试全绿，等待评审。"];

/// The store at `path` made at `size`: what it wrote, counted.
export function makeScaleStore(path: string, size: ScaleSize): { store: Store; clock: ScaleClock; sessions: number; entries: number; turns: number } {
  const start = T0 - DAYS * DAY;
  const clock = new ScaleClock(start);
  const store = Store.open(path, null, clock);
  // (a test's database made once: no write waits for the disk, whatever the machine's other work makes it take)
  store.db.exec("PRAGMA synchronous = OFF");
  const step = Math.floor((DAYS * DAY) / Math.max(1, size.chats));
  let entries = 0;
  let turns = 0;
  const archivedEvery = size.archived > 0 ? 1 / size.archived : Infinity;
  for (let i = 0; i < size.chats; i++) {
    clock.ms = start + i * step;
    const key = `k-${i}`;
    store.insertSession({ key, connect: "cl", runtime: "claude", profile: "cc", workspace: `/w/${i}`, token: key, createdAt: clock.ms, lastActiveAt: clock.ms, createdBy: "pat@example.com", ws: SCALE_WS, title: `Chat ${i}` });
    const thread = store.openThreadOf(STILLFAIL_SURFACE, `CHAT${i}`, `${1_700_000_000 + i}.000100`, `Chat ${i}`, "pat@example.com", SCALE_WS);
    store.joinThread(thread.id, key, "cl");
    // (the chat's turns and what was said in it, one after another within its step of the month)
    const per = Math.max(1, Math.floor(step / (size.entries + size.turns + 2)));
    for (let e = 0; e < size.entries; e++) {
      clock.ms += per;
      const person = e % 2 === 0;
      store.insertMessage(newMessage(thread.id, `${1_700_000_000 + i}.${String(200 + e).padStart(6, "0")}`, person ? "person" : "agent", person ? "pat@example.com" : key, WORDS[(i + e) % WORDS.length]!));
      entries++;
    }
    for (let t = 0; t < size.turns; t++) {
      clock.ms += per;
      const id = `t-${i}-${t}`;
      store.startTurnFor(id, key, "message", { profile: "cc", person: "pat@example.com", thread: thread.id });
      clock.ms += 1;
      store.endTurn(id, "ok", null, t === size.turns - 1 && i % 7 === 0 ? "need_human" : "final", null);
      turns++;
    }
    // (archived evenly through the month: the share asked of them)
    if (archivedEvery !== Infinity && Math.floor((i + 1) / archivedEvery) > Math.floor(i / archivedEvery)) {
      store.setArchived(key, true, "pat@example.com");
      store.setThreadHidden(thread.id, true, "pat@example.com");
    }
  }
  clock.ms = T0;
  return { store, clock, sessions: size.chats, entries, turns };
}
