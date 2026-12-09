import assert from "node:assert/strict";
import test from "node:test";
import { begunAt, returnTo, signInFrom } from "../web/src/login/return-to.ts";

const query = (to: string) => new URLSearchParams({ return_to: to }).toString();

test("signing in returns only to a path on this origin after the browser resolves it", () => {
  for (const to of [
    "https://other.example/", "//other.example/", "/\\other.example/", "/\n/other.example/",
    "/\t/other.example/", "/a/..//other.example/", "/\\[", "relative",
  ]) {
    const next = returnTo(query(to));
    assert.equal(new URL(next, "https://app.example/login").origin, "https://app.example", JSON.stringify(to));
    assert.equal(next, "/", JSON.stringify(to));
  }
});

test("a return path cannot normalize back into the sign-in pages", () => {
  for (const to of ["/login", "/login?again=1", "/auth/callback", "/a/../login", "/a/%2e%2e/auth/callback", "/a\\..\\login"]) {
    assert.equal(returnTo(query(to)), "/", to);
  }
});

test("a return path keeps the app destination, query and fragment", () => {
  for (const to of ["/", "/w/team/chats?thread=a%2Fb#latest", "/admin/users?email=a%40example.com", "/docs/%2Fname"]) {
    assert.equal(returnTo(query(to)), to);
  }
  assert.equal(returnTo(""), "/");
  assert.equal(returnTo(query("/a/../w/team")), "/w/team");
});

test("an invitation opened signed out comes back with its token after signing in", () => {
  const at = { pathname: "/invite", search: "", hash: "#tok_1-AbC" };
  const login = signInFrom(at);
  assert.equal(login, "/login?return_to=%2Finvite%23tok_1-AbC");
  assert.equal(returnTo(login.slice(login.indexOf("?"))), "/invite#tok_1-AbC");
  // (a chat's link with a query and a fragment alike)
  const chat = signInFrom({ pathname: "/o/ws1/st1/s-c1", search: "?message=7", hash: "#x" });
  assert.equal(returnTo(chat.slice(chat.indexOf("?"))), "/o/ws1/st1/s-c1?message=7#x");
});

test("a sign-in that failed is tried again from where it began", () => {
  assert.equal(begunAt(JSON.stringify({ verifier: "v", state: "s", returnTo: "/invite#tok1", redirectUri: "https://app.example/auth/callback" })), "/invite#tok1");
  // (none kept, not a record, or one that would leave the origin or loop through the sign-in pages: the root)
  for (const raw of [null, "", "{", "[]", JSON.stringify({ returnTo: 7 }), JSON.stringify({ returnTo: "//other.example/" }), JSON.stringify({ returnTo: "/login?return_to=/" })]) {
    assert.equal(begunAt(raw), "/", String(raw));
  }
});
