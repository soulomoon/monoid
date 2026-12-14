import assert from "node:assert/strict";
import test from "node:test";
import { PageHistory, placeOf, type HistoryPort, type Went } from "../web/src/mbui/page-history.ts";

/// A tab's session history as a browser keeps it: entries of a state and an address, `go` landing later (`land`), as
/// a browser's does, and telling it (popstate) only then.
class Tab implements HistoryPort {
  entries: { state: unknown; url: string }[];
  at = 0;
  moves: string[] = [];
  #pending: number[] = [];
  onpop: () => void = () => {};
  constructor(url: string, state: unknown = null) {
    this.entries = [{ state, url }];
  }
  state() { return this.entries[this.at]!.state; }
  here() { return this.entries[this.at]!.url; }
  push(state: unknown, to: string) {
    this.entries.length = this.at + 1;
    this.entries.push({ state, url: to });
    this.at += 1;
    this.moves.push(`push ${to}`);
  }
  replace(state: unknown, to: string) {
    this.entries[this.at] = { state, url: to };
    this.moves.push(`replace ${to}`);
  }
  go(by: number) {
    this.moves.push(`go ${by}`);
    this.#pending.push(by);
  }
  /// What was asked with `go` lands: out of the entries, nothing happens (as in a browser).
  land() {
    while (this.#pending.length > 0) this.person(this.#pending.shift()!);
  }
  /// The person's own back (-1) or forward (+1), or what `go` asked.
  person(by: number) {
    const to = this.at + by;
    if (to < 0 || to >= this.entries.length) return;
    this.at = to;
    this.onpop();
  }
  urls() { return this.entries.map((e) => e.url); }
}

function page(tab: Tab) {
  const went: Went[] = [];
  const h = new PageHistory(tab, (w) => went.push(w), () => (tab.here() === "/" ? "" : `https://app.example${tab.here()}`));
  tab.onpop = () => h.popped();
  return { h, went };
}

test("the app's entries are the tab's: where it starts in place, each act an entry at its chat's address", () => {
  const tab = new Tab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/c", by: 1 });
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"]);
  assert.deepEqual(tab.entries.map((e) => (e.state as { sf: number }).sf), [0, 1, 2]);
  // (said again as it is: nothing written)
  const before = tab.moves.length;
  h.place({ kind: "replace", path: "/o/ws/st/c", by: 0 });
  assert.equal(tab.moves.length, before);
  assert.deepEqual(went, []);
});

test("the browser's back and forward tell the app how far, and what the app says back moves the tab no further", () => {
  const tab = new Tab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/c", by: 1 });
  tab.moves.length = 0;
  tab.person(-1);
  assert.deepEqual(went, [{ go: -1, link: "https://app.example/o/ws/st/b" }]);
  // the app went back along its own history and says where it is: the address there already, nothing moved
  h.place({ kind: "replace", path: "/o/ws/st/b", by: 0 });
  assert.deepEqual(tab.moves, []);
  // two at once (the browser's history menu), then forward
  tab.person(-1);
  tab.person(2);
  assert.deepEqual(went.slice(1), [{ go: -1, link: "https://app.example/o/ws/st/a" }, { go: 2, link: "https://app.example/o/ws/st/c" }]);
  assert.deepEqual(tab.moves, []);
  assert.equal(tab.here(), "/o/ws/st/c");
});

test("the app's own back and forward move the tab, its landing never told back to the app", () => {
  const tab = new Tab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "go", path: "/o/ws/st/a", by: -1 });
  tab.land();
  assert.equal(tab.here(), "/o/ws/st/a");
  assert.deepEqual(went, []);
  h.place({ kind: "go", path: "/o/ws/st/b", by: 1 });
  tab.land();
  assert.equal(tab.here(), "/o/ws/st/b");
  assert.deepEqual(went, []);
  // the entry it lands on shows another page by now (the app's back came to where the stack decides): put right
  h.place({ kind: "go", path: "/o/ws/st/z", by: -1 });
  tab.land();
  assert.deepEqual(tab.urls(), ["/o/ws/st/z", "/o/ws/st/b"]);
  assert.deepEqual(went, []);
  // an act after going back: the tab's forward entries forgotten with the app's
  h.place({ kind: "push", path: "/o/ws/st/d", by: 1 });
  assert.deepEqual(tab.urls(), ["/o/ws/st/z", "/o/ws/st/d"]);
});

test("the page loaded again keeps its place among the tab's entries; back to one the app has no more opens its address", () => {
  const first = new Tab("/");
  const before = page(first);
  before.h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  before.h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  // loaded again at b: a new app, a new page over the same entries
  const tab = new Tab("/o/ws/st/a", { sf: 0 });
  tab.entries.push({ state: { sf: 1 }, url: "/o/ws/st/b" });
  tab.at = 1;
  const { h, went } = page(tab);
  assert.equal(h.known, true);
  // the app says where it starts: in place, the entry's number kept
  h.place({ kind: "replace", path: "/o/ws/st/b", by: 0 });
  assert.deepEqual(tab.moves, []);
  tab.person(-1);
  assert.deepEqual(went, [{ go: -1, link: "https://app.example/o/ws/st/a" }]);
  // the app has no entry before: it opens the link in place and says so, no entry added
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  tab.person(1);
  assert.deepEqual(went[1], { go: 1, link: "https://app.example/o/ws/st/b" });
});

test("an address typed over this one is an entry further on, told as a link", () => {
  const tab = new Tab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  // (a fragment typed: a new entry with no state)
  tab.entries.push({ state: null, url: "/invite#tok" });
  tab.at = 1;
  tab.onpop();
  assert.deepEqual(went, [{ go: 0, link: "https://app.example/invite#tok" }]);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  assert.deepEqual((tab.state() as { sf: number }).sf, 1);
  tab.person(-1);
  assert.deepEqual(went[1], { go: -1, link: "https://app.example/o/ws/st/a" });
});

test("what the app says of its place is read strictly", () => {
  assert.deepEqual(placeOf('{"kind":"push","path":"/o/ws/st/a","by":1}'), { kind: "push", path: "/o/ws/st/a", by: 1 });
  assert.deepEqual(placeOf('{"kind":"replace","path":"/"}'), { kind: "replace", path: "/", by: 0 });
  for (const said of ["", "{", '{"kind":"jump","path":"/"}', '{"kind":"push","path":"https://other.example/"}', '{"kind":"push","path":"//other.example/"}', '{"kind":"push"}']) {
    assert.equal(placeOf(said), null, said);
  }
});

test("the app's back twice before the tab has landed: both landings its own, none told back, the address the last", () => {
  const tab = new Tab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/c", by: 1 });
  h.place({ kind: "go", path: "/o/ws/st/b", by: -1 });
  h.place({ kind: "go", path: "/o/ws/st/a", by: -1 });
  tab.land();
  assert.deepEqual(went, []);
  assert.equal(tab.here(), "/o/ws/st/a");
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b", "/o/ws/st/c"]);
  // the person's own forward after that is told as theirs
  tab.person(1);
  assert.deepEqual(went, [{ go: 1, link: "https://app.example/o/ws/st/b" }]);
  // back and forward at once come to rest where they began
  h.place({ kind: "replace", path: "/o/ws/st/b", by: 0 });
  h.place({ kind: "go", path: "/o/ws/st/a", by: -1 });
  h.place({ kind: "go", path: "/o/ws/st/b", by: 1 });
  tab.land();
  assert.equal(tab.here(), "/o/ws/st/b");
  assert.equal(went.length, 1);
});

test("rapid app navigation waits for each browser landing before asking for the next", () => {
  const tab = new Tab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/c", by: 1 });
  tab.moves.length = 0;
  h.place({ kind: "go", path: "/o/ws/st/b", by: -1 });
  h.place({ kind: "go", path: "/o/ws/st/c", by: 1 });
  h.place({ kind: "go", path: "/o/ws/st/b", by: -1 });
  h.place({ kind: "replace", path: "/o/ws/st/renamed", by: 0 });
  assert.deepEqual(tab.moves, ["go -1"]);

  tab.land();
  assert.deepEqual(tab.moves, ["go -1", "go 1", "go -1", "replace /o/ws/st/renamed"]);
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/renamed", "/o/ws/st/c"]);
  assert.equal(tab.here(), "/o/ws/st/renamed");
  assert.deepEqual(went, []);

  tab.person(1);
  assert.deepEqual(went, [{ go: 1, link: "https://app.example/o/ws/st/c" }]);
});

test("a traversal that lands on an unnumbered entry leaves its address for the app to open", () => {
  const tab = new Tab("/invite#token");
  tab.entries.push({ state: { sf: 1 }, url: "/o/ws/st/b" });
  tab.at = 1;
  const { h, went } = page(tab);

  h.place({ kind: "go", path: "/o/ws/st/a", by: -1 });
  h.place({ kind: "replace", path: "/o/ws/st/renamed", by: 0 });
  tab.land();

  assert.deepEqual(went, [{ go: 0, link: "https://app.example/invite#token" }]);
  assert.equal(tab.here(), "/invite#token");
  assert.deepEqual(tab.moves, ["go -1"]);
});

test("a traversal that produces no popstate releases later address changes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const tab = new Tab("/");
  const { h, went } = page(tab);
  h.place({ kind: "replace", path: "/o/ws/st/a", by: 0 });
  h.place({ kind: "go", path: "/o/ws/st/missing", by: 1 });
  h.place({ kind: "push", path: "/o/ws/st/b", by: 1 });
  tab.land();
  assert.equal(tab.here(), "/o/ws/st/a");

  t.mock.timers.tick(1_000);
  assert.deepEqual(tab.urls(), ["/o/ws/st/a", "/o/ws/st/b"]);
  assert.deepEqual(went, []);

  tab.person(-1);
  assert.deepEqual(went, [{ go: -1, link: "https://app.example/o/ws/st/a" }]);
});
