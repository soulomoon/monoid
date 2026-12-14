import assert from "node:assert/strict";
import test from "node:test";
import { webReports } from "../web/src/mbui/reports.ts";

test("the web keeps an existing opt-out and drops the previous account identifier", () => {
  const saved = new Map([["stillfail:reporting", "0"], ["stillfail:reports_account", "old"]]);
  const storage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
    removeItem: (key: string) => { saved.delete(key); },
  };
  const { tell } = webReports(storage);
  assert.equal(tell("reporting", "", "", 0), 0);
  assert.equal(saved.has("stillfail:reports_account"), false);
  tell("set_reporting", "", "", 1);
  assert.equal(tell("reporting", "", "", 0), 1);
  assert.equal(saved.has("stillfail:reporting"), false);
  const reloaded = webReports(storage);
  assert.equal(reloaded.tell("reporting", "", "", 0), 1);
  reloaded.tell("set_reporting", "", "", 0);
  assert.equal(saved.get("stillfail:reporting"), "0");
  assert.equal(webReports(storage).tell("reporting", "", "", 0), 0);
});

test("the web uses core preferences and shared bar timing without browser storage", () => {
  for (const storage of [null, { getItem() { throw Error(); }, setItem() { throw Error(); }, removeItem() { throw Error(); } }]) {
    const { tell } = webReports(storage);
    assert.equal(tell("hello", "", "", 0), 1);
    assert.equal(tell("bar_switch_ready", "", "", 0), 1);
    assert.equal(tell("reporting", "", "", 0), 1);
    tell("set_reporting", "", "", 0);
    assert.equal(tell("reporting", "", "", 0), 0);
    assert.equal(tell("signed_in", "account", "", 0), 0);
  }
});
