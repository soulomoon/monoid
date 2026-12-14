// What a station's first round of sync cost (src/station/first-round.ts), said the same by Pion
// `pion/client-core/packages/sync/src/station_first_round_parity_test.pion`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FirstRound, isEvents, roundKind } from "../src/station/first-round.ts";

test("each request to a station is of one kind of the round's", () => {
  const kinds: [string, string][] = [
    ["/overview", "overview"],
    ["/chats?marks=1&own=1", "marks"],
    ["/chats?marks=1&own=1&check=1", "marks"],
    ["/chats?shared=1", "shared"],
    ["/chats?shared=1&check=1", "shared"],
    ["/changed/shared", "shared"],
    ["/changed/sessions", "sessions"],
    ["/changed/threads", "threads"],
    ["/changed/threads?archived=0", "threads"],
    ["/changed/chats", "changed"],
    ["/jobs?chats=0", "jobs"],
    ["/sessions", "sessions"],
    ["/threads", "threads"],
    ["/threads?archived=0", "threads"],
    ["/batch", "batch"],
    ["/chats?remarks=1", "other"],
    ["/chats", "other"],
    ["/screens", "other"],
    ["/overviewish", "other"],
  ];
  for (const [path, kind] of kinds) assert.equal(roundKind(path), kind, path);
  assert.equal(isEvents("/events?running=1&views=1"), true);
  assert.equal(isEvents("/events"), true);
  assert.equal(isEvents("/resources"), false);
  assert.equal(isEvents("/eventsx"), false);
});

test("a round says its totals, its events' bytes, and each kind answered, in order", () => {
  const r = new FirstRound(true);
  r.replied("/threads", 200, 500, 0);
  r.replied("/overview", 304, 0, 0);
  r.replied("/overview", 200, 1200, 0);
  // A held baseline's digests sent up, nothing changed: more sent than got back.
  r.replied("/changed/shared", 304, 0, 2048);
  r.replied("/chats?marks=1&own=1&check=1", 304, 0, 0);
  r.replied("/batch", 200, 9000, 300);
  r.replied("/changed/sessions", 200, 40, 60);
  r.replied("/screens", 404, -1, -1);
  r.streamed(300);
  r.streamed(-5);
  assert.deepEqual(r.attrs(false), [
    ["stillfail.resumed", true],
    ["stillfail.round.requests", 8],
    ["stillfail.round.bytes", 10740],
    ["stillfail.round.sent_bytes", 2408],
    ["stillfail.round.unchanged", 3],
    ["stillfail.round.events_bytes", 300],
    ["stillfail.round.overview.requests", 2],
    ["stillfail.round.overview.bytes", 1200],
    ["stillfail.round.overview.sent_bytes", 0],
    ["stillfail.round.overview.unchanged", 1],
    ["stillfail.round.marks.requests", 1],
    ["stillfail.round.marks.bytes", 0],
    ["stillfail.round.marks.sent_bytes", 0],
    ["stillfail.round.marks.unchanged", 1],
    ["stillfail.round.shared.requests", 1],
    ["stillfail.round.shared.bytes", 0],
    ["stillfail.round.shared.sent_bytes", 2048],
    ["stillfail.round.shared.unchanged", 1],
    ["stillfail.round.sessions.requests", 1],
    ["stillfail.round.sessions.bytes", 40],
    ["stillfail.round.sessions.sent_bytes", 60],
    ["stillfail.round.sessions.unchanged", 0],
    ["stillfail.round.threads.requests", 1],
    ["stillfail.round.threads.bytes", 500],
    ["stillfail.round.threads.sent_bytes", 0],
    ["stillfail.round.threads.unchanged", 0],
    ["stillfail.round.batch.requests", 1],
    ["stillfail.round.batch.bytes", 9000],
    ["stillfail.round.batch.sent_bytes", 300],
    ["stillfail.round.batch.unchanged", 0],
    ["stillfail.round.other.requests", 1],
    ["stillfail.round.other.bytes", 0],
    ["stillfail.round.other.sent_bytes", 0],
    ["stillfail.round.other.unchanged", 0],
  ]);
  assert.deepEqual(new FirstRound(false).attrs(true), [
    ["stillfail.resumed", false],
    ["stillfail.cut", true],
    ["stillfail.round.requests", 0],
    ["stillfail.round.bytes", 0],
    ["stillfail.round.sent_bytes", 0],
    ["stillfail.round.unchanged", 0],
    ["stillfail.round.events_bytes", 0],
  ]);
});
