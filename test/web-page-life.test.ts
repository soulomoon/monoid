import assert from "node:assert/strict";
import test from "node:test";
import { pageLife } from "../web/src/mbui/page-life.ts";

function page() {
  const t = new EventTarget();
  const show = (persisted: boolean) => { const e = new Event("pageshow"); Object.assign(e, { persisted }); t.dispatchEvent(e); };
  return { t, hide: () => t.dispatchEvent(new Event("pagehide")), show };
}

test("a page shown again from the back/forward cache asks the core again what it let go of as it was hidden", () => {
  const p = page();
  const said: string[] = [];
  pageLife(p.t, { bye: () => (said.push("bye"), true), rejoin: () => said.push("rejoin") });
  p.hide();
  p.show(true);
  assert.deepEqual(said, ["bye", "rejoin"]);
  // (once a goodbye: shown again with none between asks nothing)
  p.show(true);
  assert.deepEqual(said, ["bye", "rejoin"]);
  p.hide();
  p.show(true);
  assert.deepEqual(said, ["bye", "rejoin", "bye", "rejoin"]);
});

test("a page loaded anew, or one that said no goodbye, asks nothing again", () => {
  const p = page();
  const said: string[] = [];
  let worker = false;
  pageLife(p.t, { bye: () => (said.push("bye"), worker), rejoin: () => said.push("rejoin") });
  p.show(false);
  p.hide();
  p.show(true);
  assert.deepEqual(said, ["bye"]);
  worker = true;
  p.hide();
  p.show(false);
  assert.deepEqual(said, ["bye", "bye"]);
});
