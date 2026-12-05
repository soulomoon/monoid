// Where a device is in a station's log of events (src/station/cursor.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { Cursor } from "../src/station/cursor.ts";

test("a_cursor_is_the_furthest_id_heard_of_a_run_written_down_as_it_moves", () => {
  const c = new Cursor();
  assert.equal(c.since, null);
  assert.equal(c.toKeep(), null);
  assert.equal(c.restored, false);
  c.heard("1f2e3d4c.9");
  assert.equal(c.since, "1f2e3d4c.9");
  assert.equal(c.toKeep(), "1f2e3d4c.9");
  assert.equal(c.toKeep(), null, "as last written");
  // Streams overlap as one takes over: an id below the furthest heard moves nothing; what is no id either.
  c.heard("1f2e3d4c.4");
  c.heard("not an id");
  assert.equal(c.since, "1f2e3d4c.9");
  assert.equal(c.toKeep(), null);
  // The station started anew: its run's ids, however low.
  c.heard("0a0a0a0a.2");
  assert.equal(c.since, "0a0a0a0a.2");
  assert.equal(c.toKeep(), "0a0a0a0a.2");
});

test("a_cursor_goes_on_from_what_a_core_before_wrote_down", () => {
  const c = new Cursor("1f2e3d4c.9");
  assert.equal(c.since, "1f2e3d4c.9");
  assert.equal(c.restored, true);
  assert.equal(c.toKeep(), null, "written already");
  // Nothing written down, or nothing an id: it starts afresh.
  assert.equal(new Cursor(null).restored, false);
  assert.equal(new Cursor("gibberish").since, null);
});

test("a_cursor_is_not_written_down_while_its_station_is_read_afresh", () => {
  const c = new Cursor("1f2e3d4c.9");
  c.reading();
  c.heard("1f2e3d4c.12");
  assert.equal(c.toKeep(), null, "not while read");
  assert.equal(c.since, "1f2e3d4c.12", "the stream goes on from it all the same");
  // Two readings at once: written once both are done.
  c.reading();
  assert.equal(c.read(), null);
  assert.equal(c.read(), "1f2e3d4c.12", "forgotten as the reading began: written again, though it moved nothing");
  // One that could not read all of it: nothing until another reads it all.
  c.reading();
  c.owe("shared", c.epoch);
  c.heard("1f2e3d4c.13");
  assert.equal(c.read(), null);
  assert.equal(c.toKeep(), null);
  c.reading();
  assert.equal(c.read(), "1f2e3d4c.13");
});

test("a_list_a_reading_could_not_read_holds_the_cursor_back_until_a_read_of_it_begun_since_brings_it", () => {
  const c = new Cursor();
  c.reading();
  const epoch = c.epoch;
  c.heard("1f2e3d4c.5");
  // Two lists failed in passing; the reading's other reads ended.
  c.owe("shared", epoch);
  c.owe("chats", epoch);
  assert.equal(c.read(), null, "not while a list is owed");
  // A read begun before the reading brings nothing of it; a list not owed, nothing either.
  assert.equal(c.paid("shared", epoch - 1), null);
  assert.equal(c.paid("overview", epoch), null);
  // Tried again: once the last owed is read, written down.
  assert.equal(c.paid("shared", epoch), null, "one still owed");
  c.heard("1f2e3d4c.7");
  assert.equal(c.paid("chats", epoch), "1f2e3d4c.7");
  assert.equal(c.toKeep(), null, "as last written");
  // A reading begun since: what an earlier one owed is forgotten, its late reads and late failures say nothing.
  c.owe("shared", epoch);
  c.reading();
  assert.equal(c.paid("shared", epoch), null);
  c.owe("threads", epoch);
  c.heard("1f2e3d4c.8");
  assert.equal(c.read(), "1f2e3d4c.8", "an earlier reading's failure landing late holds nothing back");
});
