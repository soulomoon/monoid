// The console a page at a time (src/directory/admin-pages.ts): the first page's counts, each list's pages and one
// user's or workspace's own read are what the console's views make of the whole lists (web/src/admin/views/admin.ts),
// as the console puts them together (web/src/admin/pages.ts); pages neither repeat nor miss a row; what is asked wrong
// is refused; a key reads them by its scopes; and the reads go by their indexes.
import assert from "node:assert/strict";
import test from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { harness } from "./harness.ts";

// deno-lint-ignore no-explicit-any
type J = any;
/** A module of the console's, untyped here: each is checked by its own tsconfig, not the cloud's. */
const untyped = (path: string): Promise<J> => import(path);
await untyped("../../test/admin-words.ts");
const { list, overview, user, workspace } = await untyped("../../web/src/admin/views/admin.ts");
const { overviewOf, pagedView, pagesValue, userLists, workspaceLists } = await untyped("../../web/src/admin/pages.ts");
type Page = { now: number; all: number; total: number; counts: Record<string, number>; filter: string; sort: string; next_cursor: string | null; has_more: boolean; [rows: string]: J };

/** A cursor's parts, read back. */
const atobUrl = (cursor: string) => Buffer.from(cursor, "base64url").toString("utf8");
/** The workflow that puts releases out (status.ts RELEASING), as GitHub's OIDC token says it. */
const RELEASING = await (async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: "actions", alg: "RS256", use: "sig" } };
})();
const releaseToken = (h: { origin: string }) =>
  new SignJWT({ repository: "o/r", repository_id: "42", workflow_ref: "o/r/.github/workflows/pipeline.yml@refs/heads/main" })
    .setProtectedHeader({ alg: "RS256", kid: "actions" })
    .setIssuer("https://token.actions.githubusercontent.com")
    .setAudience(h.origin)
    .setIssuedAt()
    .setExpirationTime("10 years")
    .sign(RELEASING.privateKey);

const SPEC = { users: 260, workspaces: 140, codes: 120, pending: 25, feedback: 40, seed: 11 };

async function seeded(spec = SPEC) {
  const h = await harness();
  const tokens = await h.login("alice");
  const admin = h.as(tokens, "admin");
  assert.equal(await (await h.object("DIRECTORY", "primary")).seedScale(spec), null);
  const get = async (path: string): Promise<J> => {
    const answer = await admin("GET", path);
    assert.equal(answer.status, 200, `${path}: ${answer.status}`);
    return answer.json();
  };
  return { h, tokens, admin, get };
}

/** An answer of an object, as plain values. */
const plain = (v: unknown): J => JSON.parse(JSON.stringify(v));

/** Every page of `name` as asked, `limit` at a time, of the Directory itself (as many as the console's checks ask, more
 * than an account's requests a minute let through the API: what that adds is held by the tests after this). */
async function pages(directory: J, name: string, ask: { q?: string; filter?: string; sort?: string }, limit: number): Promise<Page[]> {
  const out: Page[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const asked = { limit, cursor, q: ask.q ?? "", filter: ask.filter ?? null, sort: ask.sort ?? null };
    const page: Page = plain(name === "users" ? await directory.adminUsersPage(asked) : name === "workspaces" ? await directory.adminWorkspacesPage(asked) : await directory.adminInviteCodesPage(asked, false));
    out.push(page);
    if (!page.has_more) return out;
    assert.ok(page.next_cursor);
    cursor = page.next_cursor;
  }
  throw new Error("pages without end");
}

const FILTERS: Record<string, string[]> = {
  users: ["all", "active", "new", "stuck", "dormant", "creators", "beta", "blocked", "pending", "bogus"],
  workspaces: ["all", "bare", "stale", "outdated", "invited", "full", "hub", "bogus"],
  "invite-codes": ["all", "open", "used", "expired", "revoked"],
};
const SORTS: Record<string, (string | undefined)[]> = {
  users: [undefined, "created", "workspaces", "name", "bogus"],
  workspaces: [undefined, "created", "members", "name"],
  "invite-codes": [undefined],
};
const QUERIES = ["", "acme", "user1 example", "ΟΔΥΣΣΕΑΣ", "i̇lkay", "st00001"];

for (const which of ["users", "workspaces", "invite-codes"]) for (const [searching, half] of [[false, 0], [false, 1], [true, 0], [true, 1]] as const) test(`${which}' pages${searching ? " searched" : ""} (${half + 1} of 2) are the console's list of the whole: the same rows in the same order, counted the same, none twice or missed`, async () => {
  const { h } = await seeded({ ...SPEC, users: 100, workspaces: 60, codes: 60, pending: 12 });
  try {
    const now = h.now();
    const directory = await h.object("DIRECTORY", "primary");
    const whole: Record<string, J> = {
      users: { users: plain(await directory.adminUsers()), pending: plain(await directory.adminPending()) },
      workspaces: { workspaces: plain(await directory.adminWorkspaces()) },
      "invite-codes": { codes: plain(await directory.inviteCodes()) },
    };
    for (const name of [which]) {
      const key = name === "invite-codes" ? "codes" : name;
      const byId = new Map((whole[name][key] as J[]).map((v) => [v.sub ?? v.id ?? v.code, v]));
      // Every filter by every sort; each search in every filter, and by every sort in all.
      const asks = [
        ...FILTERS[name]!.flatMap((filter) => SORTS[name]!.map((sort) => ({ q: "", filter, sort }))),
        ...QUERIES.filter((q) => q !== "").flatMap((q) => [...FILTERS[name]!.map((filter) => ({ q, filter, sort: undefined })), ...SORTS[name]!.slice(1).map((sort) => ({ q, filter: "all", sort }))]),
      ];
      for (const { q, filter, sort } of asks.filter((a, i) => (a.q !== "") === searching && i % 2 === half)) {
        {
          {
            const label = `${name} q=${q} filter=${filter} sort=${sort}`;
            const expected = list(name, whole[name], q, filter === "all" ? null : filter, sort ?? null, 1_000_000, now);
            for (const limit of q === "" && filter === "all" ? [37, 50] : [50]) {
              const read = await pages(directory, name, { q, filter, sort }, limit);
              // The console's view of them (store.ts): the console's list of the rows read, as the cloud counted the whole.
              const made = pagedView(list(name, pagesValue(name, read), "", null, expected.sort, 1_000_000, now), read.at(-1)!);
              assert.deepEqual(made.rows, expected.rows, `${label} limit=${limit}`);
              assert.deepEqual({ ...made, rows: [] }, { ...expected, rows: [], more: false }, `${label} limit=${limit}`);
              // Its first page, as the console shows it first, is the console's first rows.
              const first = pagedView(list(name, pagesValue(name, read.slice(0, 1)), "", null, expected.sort, 1_000_000, now), read[0]!);
              assert.deepEqual(first, list(name, whole[name], q, filter === "all" ? null : filter, sort ?? null, limit, now), `${label} first ${limit}`);
              // The rows a page holds are the list's whole records, read alone.
              for (const p of read) for (const v of p[key] as J[]) assert.deepEqual(v, byId.get(v.sub ?? v.id ?? v.code), label);
            }
          }
        }
      }
    }
  } finally {
    await h.close();
  }
});

test("what the first page and a list's first page read of SQLite stays the same as the lists grow threefold", async () => {
  const h = await harness();
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const reads = async () => {
      const ask = { limit: 50, cursor: null, q: "", filter: null, sort: null };
      return {
        overview: await directory.rowsOf("adminOverview"),
        users: await directory.rowsOf("adminUsersPage", ask),
        workspaces: await directory.rowsOf("adminWorkspacesPage", ask),
        "workspaces by created": await directory.rowsOf("adminWorkspacesPage", { ...ask, sort: "created" }),
        "invite-codes": await directory.rowsOf("adminInviteCodesPage", ask, false),
        "users, 2nd page": await directory.rowsOf("adminUsersPage", { ...ask, cursor: plain(await directory.adminUsersPage(ask)).next_cursor }),
      };
    };
    const spec = { users: 300, workspaces: 150, codes: 150, pending: 20, feedback: 40 };
    assert.equal(await directory.seedScale({ ...spec, seed: 21 }), null);
    const once = plain(await reads());
    assert.equal(await directory.seedScale({ ...spec, seed: 22, tag: "b" }), null);
    assert.equal(await directory.seedScale({ ...spec, seed: 23, tag: "c" }), null);
    const thrice = plain(await reads());
    // (what a page's 50 rows hold differs with which they are; nothing grows with the whole)
    for (const [call, n] of Object.entries(thrice) as [string, number][]) {
      assert.ok(n <= once[call] * 1.5 + 30 && n < 600, `${call}: ${once[call]} rows at 1x, ${n} at 3x`);
    }
    assert.ok(thrice.overview <= 20, `overview: ${thrice.overview} rows`);
    console.log(`ROWS ${JSON.stringify({ once, thrice })}`);
  } finally {
    await h.close();
  }
});

test("the first page's counts are the console's overview of the four whole lists", async () => {
  const { h, get } = await seeded();
  try {
    const now = h.now();
    const [users, workspaces, codes, feedback] = await Promise.all(["users", "workspaces", "invite-codes", "feedback"].map((l) => get(`/v1/admin/${l}`)));
    const counts = await get("/v1/admin/overview");
    assert.equal(counts.now, now);
    for (const offset of [0, 480, -300]) assert.deepEqual(overviewOf(counts, offset), overview(users, workspaces, codes, feedback, now, offset), `offset ${offset}`);
    // (each of its counts something: the seed reaches every line)
    assert.ok(counts.users.stuck > 0 && counts.workspaces.bare > 0 && counts.stations.outdated > 0 && counts.stations.stale7d > 0);
    assert.ok(counts.invite_codes.expiring3d > 0 && counts.feedback.fresh > 0 && counts.feedback.replied > 0);
  } finally {
    await h.close();
  }
});

test("one user's or workspace's own read is what the console makes of the whole lists; one not there is 404", async () => {
  const { h, get, admin } = await seeded();
  try {
    const now = h.now();
    const [users, workspaces, codes] = await Promise.all(["users", "workspaces", "invite-codes"].map((l) => get(`/v1/admin/${l}`)));
    const ids = [...(users.users as J[]).filter((_, i) => i % 7 === 0).map((u) => u.sub as string), ...(users.pending as J[]).slice(0, 5).map((p) => `email:${p.email}`)];
    for (const id of ids) {
      const item = await get(`/v1/admin/users/${encodeURIComponent(id)}`);
      const lists = userLists(item)!;
      assert.deepEqual(user(id, lists.users, lists.workspaces, lists["invite-codes"], now), user(id, users, workspaces, codes, now), id);
    }
    for (const w of (workspaces.workspaces as J[]).filter((_, i) => i % 5 === 0)) {
      const item = await get(`/v1/admin/workspaces/${w.id}`);
      const lists = workspaceLists(item)!;
      assert.deepEqual(workspace(w.id, lists.workspaces, lists.users, now), workspace(w.id, workspaces, users, now), w.id);
    }
    for (const [path, code] of [["/v1/admin/users/nobody", "user_not_found"], [`/v1/admin/users/${encodeURIComponent("email:nobody@example.test")}`, "user_not_found"], ["/v1/admin/workspaces/NOPE", "workspace_not_found"]]) {
      const answer = await admin("GET", path!);
      assert.equal(answer.status, 404, path);
      assert.deepEqual(await answer.json(), { error: code }, path);
    }
    assert.equal((await admin("GET", "/v1/admin/users/%E0%A4%A")).status, 400);
  } finally {
    await h.close();
  }
});

test("a page asked wrong is refused, never a 500; a cursor whose row is gone goes on where it was; no page holds more than 200", async () => {
  const { h, get, admin } = await seeded();
  try {
    for (const bad of ["limit=0", "limit=201", "limit=abc", "limit=-1", "limit=1.5", "limit=50&cursor=nope", "limit=50&cursor=12.%21%21", `limit=50&cursor=${"9".repeat(10)}.QQ`, `limit=50&q=${"x".repeat(321)}`, `limit=50&cursor=1.${"A".repeat(900)}`, `limit=50&sort=${"s".repeat(65)}`]) {
      for (const name of ["users", "workspaces", "invite-codes"]) {
        const answer = await admin("GET", `/v1/admin/${name}?${bad}`);
        assert.equal(answer.status, 400, `${name}?${bad}`);
      }
    }
    // (an injected word is a word: nothing found, nothing run)
    const injected = (await get(`/v1/admin/users?limit=50&q=${encodeURIComponent("' OR 1=1 --")}&filter=${encodeURIComponent("all'; DROP TABLE users")}`)) as Page;
    assert.equal(injected.total, 0);
    assert.equal((await get("/v1/admin/users")).users.length, SPEC.users + 1);
    const most = (await get("/v1/admin/users?limit=200")) as Page;
    assert.equal((most.users as unknown[]).length + (most.pending as unknown[]).length, 200);
    // A cursor whose last row is no longer listed goes on from where it was.
    const first = (await get("/v1/admin/workspaces?limit=10&sort=created")) as Page;
    const second = (await get(`/v1/admin/workspaces?limit=10&sort=created&cursor=${first.next_cursor}`)) as Page;
    const gone = (first.workspaces as J[]).at(-1).id as string;
    assert.equal((await admin("POST", `/v1/admin/workspaces/${gone}/delete`)).status, 200);
    const after = (await get(`/v1/admin/workspaces?limit=10&sort=created&cursor=${first.next_cursor}`)) as Page;
    assert.deepEqual((after.workspaces as J[]).map((w) => w.id), (second.workspaces as J[]).map((w) => w.id));
    // Without `limit`, each list is whole as before (the scripts', an older console's).
    const whole = await get("/v1/admin/invite-codes");
    assert.deepEqual(Object.keys(whole), ["codes"]);
  } finally {
    await h.close();
  }
});

test("a cursor goes on after its last row's key: rows that moved, or both rows about it gone, neither repeat nor lose those that did not; an email of 64@190 characters lists and opens", async () => {
  const { h, admin, get } = await seeded({ ...SPEC, users: 90, workspaces: 10, codes: 10, pending: 0 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const ask = { limit: 20, cursor: null as string | null, q: "", filter: null, sort: null };
    const ids = (p: J) => [...p.users.map((u: J) => u.sub), ...p.pending.map((x: J) => `email:${x.email}`)];
    const first = plain(await directory.adminUsersPage(ask));
    const before = [...ids(first)];
    let cursor = first.next_cursor;
    const rest: string[] = [];
    const wholeBefore = plain(await directory.adminUsers()).map((u: J) => u.sub as string);
    // The first page's last moves first; one not read yet moves first; the two after the cursor go.
    const page2 = plain(await directory.adminUsersPage({ ...ask, cursor })).users.map((u: J) => u.sub as string);
    const moved = page2[10]!;
    const [gone1, gone2] = [page2[0]!, page2[1]!];
    await directory.sqlRun("UPDATE users SET last_seen = ? WHERE sub IN (?, ?)", h.now(), before.at(-1)!, moved);
    await directory.sqlRun("DELETE FROM users WHERE sub IN (?, ?)", gone1, gone2);
    for (;;) {
      const p = plain(await directory.adminUsersPage({ ...ask, cursor }));
      rest.push(...ids(p));
      if (!p.has_more) break;
      cursor = p.next_cursor;
    }
    const read = [...before, ...rest];
    assert.equal(new Set(read).size, read.length, "no row twice");
    const still = wholeBefore.filter((s: string) => ![gone1, gone2, moved, before.at(-1)].includes(s));
    for (const s of still) assert.ok(read.includes(s), `${s} read`);

    // An email given rights, as long as one is let be (64@190), in Chinese: listed, paged past, and opened.
    const email = `${"长".repeat(64)}@${"邮".repeat(186)}.com`;
    assert.equal((await admin("POST", "/v1/admin/pending", { email, beta: true })).status, 200);
    let found = false;
    let c: string | null = null;
    for (;;) {
      const p = (await get(`/v1/admin/users?limit=7&filter=pending${c ? `&cursor=${c}` : ""}`)) as J;
      if ((p.pending as J[]).some((x) => x.email === email)) found = true;
      if (!p.has_more) break;
      assert.ok(p.next_cursor.length < 200);
      c = p.next_cursor;
    }
    assert.ok(found);
    // Two of them by name, a page each: the cursor says the name, and holds it.
    const other = `${"短".repeat(64)}@${"邮".repeat(186)}.com`;
    assert.equal((await admin("POST", "/v1/admin/pending", { email: other })).status, 200);
    const byName: string[] = [];
    for (let c2: string | null = null; ;) {
      const p = (await get(`/v1/admin/users?limit=1&filter=pending&sort=name${c2 ? `&cursor=${c2}` : ""}`)) as J;
      byName.push(...(p.pending as J[]).map((x) => x.email as string));
      if (!p.has_more) break;
      assert.ok(p.next_cursor.length <= 2048, `${p.next_cursor.length}`);
      c2 = p.next_cursor;
    }
    assert.deepEqual(byName.sort(), [email, other].sort());
    // Emails of control characters (each six in JSON): by name, a page each.
    const [x1, x2] = [`${"\u0001".repeat(64)}@${"\u0001".repeat(190)}`, `${"\u0002".repeat(64)}@${"\u0002".repeat(190)}`];
    for (const e of [x1, x2]) assert.equal((await admin("POST", "/v1/admin/pending", { email: e })).status, 200);
    const control: string[] = [];
    let longest = 0;
    for (let c3: string | null = null; ;) {
      const p = (await get(`/v1/admin/users?limit=1&filter=pending&sort=name${c3 ? `&cursor=${c3}` : ""}`)) as J;
      control.push(...(p.pending as J[]).map((x) => x.email as string));
      if (!p.has_more) break;
      longest = Math.max(longest, p.next_cursor.length);
      c3 = p.next_cursor;
    }
    assert.ok(control.includes(x1) && control.includes(x2));
    assert.ok(longest > 2048 && longest <= 4096, `${longest}`);
    // A cursor's parts each of its kind for the sort, or refused.
    const cursorOf = (key: unknown[]) => Buffer.from(JSON.stringify(key)).toString("base64url");
    for (const [sort, key] of [["seen", ["oops", 0, 0, "x"]], ["seen", [0, 0, 0, 3]], ["seen", [0, 0, 1, "x"]], ["seen", [0, 0, 2, "x"]], ["created", [0, 0]], ["name", [1, 0, 0, "x"]]] as const) {
      assert.equal((await admin("GET", `/v1/admin/users?limit=5&sort=${sort}&cursor=${cursorOf([...key])}`)).status, 400, `${sort} ${JSON.stringify(key)}`);
    }
    assert.equal((await admin("GET", `/v1/admin/workspaces?limit=5&sort=created&cursor=${cursorOf([0, 1])}`)).status, 400);
    assert.equal((await admin("GET", `/v1/admin/invite-codes?limit=5&cursor=${cursorOf([0, "C1"])}`)).status, 400);
    const item = await get(`/v1/admin/users/${encodeURIComponent(`email:${email}`)}`);
    assert.equal(item.pending.email, email);
    assert.equal((await admin("GET", `/v1/admin/users/${encodeURIComponent(`email:${"x".repeat(300)}@x.io`)}`)).status, 400);
    // An account's whole email of 64@190 (255 characters) looked for: found, it alone.
    const whole = `${"a".repeat(64)}@${"b".repeat(186)}.com`;
    assert.equal(whole.length, 255);
    await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('longest', ?, 'Longest', '', ?, NULL)", whole, h.now() - 60);
    const found255 = (await get(`/v1/admin/users?limit=50&q=${encodeURIComponent(whole)}`)) as J;
    assert.deepEqual([found255.total, (found255.users as J[]).map((u) => u.sub)], [1, ["longest"]]);
  } finally {
    await h.close();
  }
});

// (lower case past ASCII, its length changed as JavaScript lowers it: İ, and one of two UTF-16 units: 𐐀)
for (const admin of ["Élodie@example.test", "İnci@example.test", "𐐀lodie@example.test"]) test(`an ADMIN_EMAIL with letters past ASCII (${admin}) is its account's in any case, as the whole list has it`, async () => {
  const h = await harness({ adminEmail: admin });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    assert.equal(await directory.seedScale({ ...SPEC, users: 20, workspaces: 6, codes: 2, pending: 0, feedback: 0 }), null);
    await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('elodie', ?, 'Élodie', '', ?, NULL)", admin.toLowerCase(), h.now() - 60);
    await directory.sqlRun("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('WSELODIE', 'Élodie', 'elodie', ?)", h.now() - 30);
    const whole = plain(await directory.adminUsers()) as J[];
    assert.equal(whole.find((u) => u.sub === "elodie").admission, "admin");
    const now = h.now();
    const users = { users: whole, pending: plain(await directory.adminPending()) };
    for (const filter of ["stuck", "creators"]) {
      const page = plain(await directory.adminUsersPage({ limit: 200, cursor: null, q: "", filter, sort: "created" }));
      assert.deepEqual(page.users.map((u: J) => u.sub), list("users", users, "", filter, "created", 1000, now).rows.map((r: J) => r.id), filter);
    }
    const ws = plain(await directory.adminWorkspacesPage({ limit: 200, cursor: null, q: "", filter: "full", sort: "created" }));
    assert.deepEqual(ws.workspaces.map((w: J) => w.id), list("workspaces", { workspaces: plain(await directory.adminWorkspaces()) }, "", "full", "created", 1000, now).rows.map((r: J) => r.id));
  } finally {
    await h.close();
  }
});

test("ADMIN_EMAIL's accounts are found by their email as JavaScript lowers it, in one read however many accounts there are", async () => {
  for (const [admin, email] of [["İnci@example.test", "İnci@example.test"], ["k@example.test", "\u212a@example.test"]]) {
    const h = await harness({ adminEmail: admin });
    try {
      const directory = await h.object("DIRECTORY", "primary");
      await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('boss', ?, 'Boss', '', ?, NULL)", email, h.now() - 60);
      const ask = { limit: 50, cursor: null, q: "", filter: "stuck", sort: "created" };
      const reads: number[] = [];
      for (const [seed, tag] of [[31, "x"], [32, "y"], [33, "z"]] as const) {
        assert.equal(await directory.seedScale({ ...SPEC, users: 300, workspaces: 5, codes: 0, pending: 0, feedback: 0, seed, tag }), null);
        // (the rows written without it lowered first, then each read alone)
        await directory.adminOverview();
        reads.push(plain(await directory.rowsOf("adminOverview")));
        const page = plain(await directory.adminUsersPage(ask));
        assert.ok(!page.users.some((u: J) => u.sub === "boss"), `${admin}: its account is the admin's, not stuck`);
        assert.equal(plain(await directory.adminUsers()).find((u: J) => u.sub === "boss").admission, "admin");
      }
      assert.ok(reads.every((n) => n === reads[0]), `${admin}: ${reads.join(", ")}`);
      // An email changed as code from before the lowered one changes it (only the email): found by the new one again.
      await directory.sqlRun("UPDATE users SET email = 'other@example.test' WHERE sub = 'boss'");
      await directory.sqlRun("UPDATE users SET email = ?, admitted = NULL WHERE sub = 'scalex-u000001'", email);
      await directory.sqlRun("DELETE FROM members WHERE sub = 'scalex-u000001'");
      const whole = plain(await directory.adminUsers()) as J[];
      assert.equal(whole.find((u) => u.sub === "scalex-u000001").admission, "admin");
      // (its stuck count is the whole list's: the new account the admin's, the one that was stuck as it was)
      assert.equal(plain(await directory.adminOverview()).users.stuck, whole.filter((u) => u.admission === null).length, admin);
      const stuck = plain(await directory.adminUsersPage({ ...ask, limit: 200 }));
      assert.ok(!stuck.users.some((u: J) => u.sub === "scalex-u000001") && stuck.users.some((u: J) => u.sub === "boss"), admin);
    } finally {
      await h.close();
    }
  }
});

test("a key reads the new pages with `read` alone, is refused them without it, and sees codes redacted in pages and items as in the list", async () => {
  const { h, get, admin } = await seeded({ ...SPEC, users: 40, workspaces: 20, codes: 30 });
  try {
    const keyOf = async (scopes: string[]) => ((await (await admin("POST", "/v1/admin/keys/scoped", { name: `k ${scopes.join(" ")}`, scopes })).json()) as { key: string }).key;
    const call = (key: string) => (path: string) => h.fetch(path, { headers: { authorization: `Bearer ${key}`, "cf-connecting-ip": "203.0.113.10" } });
    const reader = call(await keyOf(["read"]));
    const infra = call(await keyOf(["infra"]));
    const users = await get("/v1/admin/users");
    const ws = await get("/v1/admin/workspaces");
    const someone = (users.users as J[]).find((u) => u.workspaces.length > 0).sub as string;
    const routes = ["/v1/admin/overview", "/v1/admin/users?limit=10", "/v1/admin/workspaces?limit=10", "/v1/admin/invite-codes?limit=10", `/v1/admin/users/${someone}`, `/v1/admin/workspaces/${(ws.workspaces as J[])[0].id}`];
    for (const path of routes) {
      assert.equal((await reader(path)).status, 200, path);
      const refused = await infra(path);
      assert.equal(refused.status, 403, path);
      assert.equal(((await refused.json()) as J).error, "insufficient_scope", path);
    }
    // Redacted as the whole list is to the same key, and searched as it shows them.
    const listed = (await (await reader("/v1/admin/invite-codes")).json()) as J;
    const paged = (await (await reader("/v1/admin/invite-codes?limit=200")).json()) as J;
    assert.deepEqual(paged.codes, listed.codes);
    assert.ok((paged.codes as J[]).every((c) => /\*\*\*\*-\*\*\*\*$/.test(c.code) && c.url === undefined));
    const real = (await get("/v1/admin/invite-codes")).codes[0].code as string;
    assert.equal(((await (await reader(`/v1/admin/invite-codes?limit=10&q=${encodeURIComponent(real)}`)).json()) as J).total, 0);
    const cursored = (await (await reader("/v1/admin/invite-codes?limit=5")).json()) as J;
    assert.ok(cursored.next_cursor);
    for (const c of (await get("/v1/admin/invite-codes")).codes as J[]) assert.ok(!atobUrl(cursored.next_cursor).includes(c.code));
    const usedBy = (listed.codes as J[]).find((c) => c.used_by)?.used_by?.sub as string | undefined;
    if (usedBy) {
      const item = (await (await reader(`/v1/admin/users/${usedBy}`)).json()) as J;
      assert.ok((item.codes as J[]).every((c) => /\*\*\*\*-\*\*\*\*$/.test(c.code)));
    }
  } finally {
    await h.close();
  }
});

test("the console's calls note its operator once and mark the reports in the one call that lists them; a release forgets what was held", async () => {
  const h = await harness({ changelogCacheSeconds: 30, statusRepoId: "42", push: () => ({ status: 200, body: JSON.stringify({ keys: [RELEASING.jwk] }) }) });
  try {
    const tokens = await h.login("alice");
    const admin = h.as(tokens, "admin");
    const directory = await h.object("DIRECTORY", "primary");
    plain(await directory.consoleCalls());
    await h.fetch("/__test/fixes-asked");
    for (let i = 0; i < 5; i++) assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    // One operator note for all five, the fixes asked of ServiceStatus once, and no Directory call but the list itself.
    assert.deepEqual(plain(await directory.consoleCalls()), { noteOperator: 1, markFixed: 0, adminFeedback: 5, adminOverview: 0 });
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 1);
    assert.equal((await admin("GET", "/v1/admin/overview")).status, 200);
    assert.deepEqual(plain(await directory.consoleCalls()), { noteOperator: 0, markFixed: 0, adminFeedback: 0, adminOverview: 1 });
    // Past what this isolate holds (FIXES_HELD_S, OPERATOR_NOTE_MS): asked again, once.
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 31 }) });
    assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 1);
    assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 0);
    // A release out forgets what this isolate held: the next list asks again.
    const told = await h.fetch("/v1/releases/out", { method: "POST", headers: { authorization: `Bearer ${await releaseToken(h)}` } });
    assert.equal(told.status, 200);
    await h.fetch("/__test/fixes-asked");
    assert.equal((await admin("GET", "/v1/admin/feedback")).status, 200);
    assert.equal(((await (await h.fetch("/__test/fixes-asked")).json()) as J).asked, 1);
    assert.equal(plain(await directory.consoleCalls()).noteOperator, 0);
  } finally {
    await h.close();
  }
});

test("the pages and items read by their indexes: a page's rows read whole by their ids, never a table whole", async () => {
  const { h } = await seeded({ ...SPEC, users: 30, workspaces: 10, codes: 10 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const ids = JSON.stringify(["a", "b"]);
    // Each of a page's reads (admin.ts adminUsers, adminWorkspaces, db.ts stationViews and rigViews of its ids) and the
    // whole-list orders, as they are written there; `sorted`: one that never sorts in a temporary b-tree.
    const plans: [string, unknown[], RegExp, boolean?][] = [
      ["SELECT sub, email, name, COALESCE(own_picture, picture) AS picture, created_at, last_seen, admitted, beta, blocked FROM users ORDER BY created_at DESC", [], /SCAN users USING INDEX users_by_created/, true],
      ["SELECT sub, email, name, COALESCE(own_picture, picture) AS picture, created_at, last_seen, admitted, beta, blocked FROM users WHERE sub IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC", [ids], /SEARCH users USING INDEX sqlite_autoindex_users_1 \(sub=\?\)/],
      ["SELECT m.sub, w.id, w.name, m.role FROM members m JOIN workspaces w ON w.id = m.workspace WHERE m.sub IN (SELECT value FROM json_each(?)) ORDER BY w.created_at", [ids], /SEARCH m USING (COVERING )?INDEX (members_by_user|sqlite_autoindex_members_1) \((sub|workspace)=\?/],
      ["SELECT m.workspace, m.sub, COALESCE(u.email, '') AS email, m.role, m.added_at, u.last_seen FROM members m LEFT JOIN users u ON u.sub = m.sub WHERE m.workspace IN (SELECT value FROM json_each(?)) ORDER BY m.added_at", [ids], /SEARCH m USING INDEX sqlite_autoindex_members_1 \(workspace=\?\)/],
      ["SELECT i.workspace, i.id FROM invitations i LEFT JOIN users u ON u.sub = i.created_by WHERE i.expires_at > ? AND i.workspace IN (SELECT value FROM json_each(?)) ORDER BY i.expires_at", [0, ids], /SEARCH i USING INDEX invitations_by_workspace \(workspace=\? AND expires_at>\?\)/],
      ["SELECT workspace, email, role, added_by, added_at FROM added WHERE workspace IN (SELECT value FROM json_each(?)) ORDER BY added_at", [ids], /SEARCH added USING INDEX sqlite_autoindex_added_1 \(workspace=\?\)/],
      ["SELECT w.id, w.name FROM workspaces w LEFT JOIN users u ON u.sub = w.created_by WHERE w.id IN (SELECT value FROM json_each(?)) ORDER BY w.created_at DESC", [ids], /SEARCH w USING INDEX sqlite_autoindex_workspaces_1 \(id=\?\)/],
      ["SELECT w.id, w.name FROM workspaces w LEFT JOIN users u ON u.sub = w.created_by ORDER BY w.created_at DESC", [], /SCAN w USING INDEX workspaces_by_created/, true],
      ["SELECT c.code, u.sub FROM invite_codes c LEFT JOIN users u ON u.sub = c.used_by LEFT JOIN workspaces w ON w.id = c.workspace WHERE c.used_by = ? ORDER BY c.created_at DESC, c.code", ["x"], /SEARCH c USING INDEX invite_codes_by_user \(used_by=\?\)/],
      ["SELECT c.code, u.sub FROM invite_codes c LEFT JOIN users u ON u.sub = c.used_by LEFT JOIN workspaces w ON w.id = c.workspace ORDER BY c.created_at DESC, c.code", [], /SCAN c USING INDEX invite_codes_by_created/, true],
      ["SELECT sub, last_seen FROM users WHERE sub IN (SELECT value FROM json_each(?))", [ids], /SEARCH users USING INDEX sqlite_autoindex_users_1 \(sub=\?\)/],
      ["SELECT email, beta, may_create, added_at FROM pending WHERE email = ?", ["x"], /SEARCH pending USING INDEX sqlite_autoindex_pending_1 \(email=\?\)/],
    ];
    // A page along its sort's index: never sorted in a temporary b-tree, no table scanned whole.
    for (const [name, plan] of Object.entries(plain(await directory.seekPlans()) as Record<string, string[]>)) {
      assert.ok(!plan.some((line) => /TEMP B-TREE/.test(line)), `${name}\n${plan.join("\n")}`);
      assert.ok(plan.some((line) => /^(SEARCH|SCAN) (u|pe|w|c) USING (COVERING )?INDEX (users_by_seen|users_by_created|users_unseen_by_created|pending_by_added|workspaces_by_created|workspaces_by_active|workspaces_unseen_by_created|invite_codes_by_created)/.test(line)), `${name}\n${plan.join("\n")}`);
      // (from a cursor, each range sought in the index: none of it read past)
      if (name.includes(", on")) assert.ok(plan.every((line) => !/^SCAN /.test(line) || /^SCAN json_each/.test(line)) && plan.some((line) => /^SEARCH (u|pe|w|c) USING/.test(line)), `${name}\n${plan.join("\n")}`);
      console.log(`EQP ${name}: ${plan.join(" | ")}`);
      // (the bounds sought to: both of a dormant's range, nothing of a new's read past a week ago)
      if (name.startsWith("users dormant")) assert.ok(plan.some((line) => /users_by_seen \((last_seen>\? AND last_seen<\?|last_seen=\?)/.test(line)), `${name}\n${plan.join("\n")}`);
      if (name === "users new by made") assert.ok(plan.some((line) => /users_by_created \(created_at>\?\)/.test(line)), `${name}\n${plan.join("\n")}`);
      // (a stale one's bound sought to: none seen within the week read past)
      if (name.startsWith("workspaces stale")) assert.ok(plan.some((line) => /workspaces_by_active \((latest_seen>\? AND latest_seen<\?|latest_seen=\?)/.test(line)), `${name}\n${plan.join("\n")}`);
    }
    // The stations of a page's workspaces, read as db.ts stationViews reads them: by each workspace, sorted by nothing whole.
    const stations = plain(await directory.stationViewsPlan(["a", "b"])) as string[];
    assert.ok(stations.some((line) => /SEARCH m USING INDEX sqlite_autoindex_station_members_1 \(workspace=\?\)/.test(line)), stations.join("\n"));
    assert.ok(stations.some((line) => /SEARCH o USING (COVERING )?INDEX station_members_whole_by_station \(station=\?\)/.test(line)), stations.join("\n"));
    // The versions machines run: each sought once along stations_by_version, then a station of it in a workspace by
    // its own index; nothing scanned whole or sorted.
    for (const [name, plan] of Object.entries(plain(await directory.versionPlans()) as Record<string, string[]>)) {
      assert.ok(!plan.some((line) => /TEMP B-TREE|SCAN station_members|SCAN m\b|SCAN stations|SCAN s\b/.test(line)), `${name}\n${plan.join("\n")}`);
      assert.ok(plan.some((line) => /SEARCH (stations|s) USING (COVERING )?INDEX stations_by_version \(version[>=]\?\)/.test(line)), `${name}\n${plan.join("\n")}`);
      console.log(`EQP ${name}: ${plan.join(" | ")}`);
    }
    for (const [query, args, want, sorted] of plans) {
      const plan = (await directory.queryPlan(query, ...args)) as string[];
      assert.ok(plan.some((line) => want.test(line)), `${query}\n${plan.join("\n")}`);
      if (sorted) assert.ok(!plan.some((line) => /TEMP B-TREE/.test(line)), `${query}\n${plan.join("\n")}`);
    }
  } finally {
    await h.close();
  }
});

/** Each workspace whose `latest_seen` is known and not what its machines say (schema.ts): none, ever. */
const drift = async (directory: J): Promise<J[]> => plain(await directory.sqlRows(`SELECT id, latest_seen, (SELECT COALESCE(MAX(CASE WHEN s.last_seen > 0 THEN s.last_seen END), 0)
  FROM station_members sm JOIN stations s ON s.id = sm.station WHERE sm.workspace = workspaces.id AND (sm.rig IS NULL OR sm.rig = 1)) AS machines
  FROM workspaces WHERE latest_seen IS NOT NULL AND latest_seen IS NOT machines`));

/** The workspaces' pages by activity (`filter`), `limit` at a time, are the console's list of the whole. */
async function activeAsCore(h: J, directory: J, filter: string, limit: number, label: string) {
  const now = h.now();
  const whole = { workspaces: plain(await directory.adminWorkspaces()) };
  const expected = list("workspaces", whole, "", filter === "all" ? null : filter, null, 1_000_000, now);
  const read = await pages(directory, "workspaces", { filter }, limit);
  const made = pagedView(list("workspaces", pagesValue("workspaces", read), "", null, expected.sort, 1_000_000, now), read.at(-1)!);
  assert.equal(expected.sort, "active", label);
  assert.deepEqual(made.rows, expected.rows, `${label} ${filter} limit=${limit}`);
  assert.deepEqual({ ...made, rows: [] }, { ...expected, rows: [], more: false }, `${label} ${filter} limit=${limit}`);
}

test("a workspace's last seen follows its machines as they are seen, go, move or change kind, as code from before writes them, and through a move: never other than they say", async () => {
  const { h } = await seeded({ ...SPEC, users: 40, workspaces: 30, codes: 0, pending: 0, feedback: 0 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const now = h.now();
    const known = async (label: string) => {
      assert.deepEqual(await drift(directory), [], label);
      plain(await directory.adminOverview());
      assert.deepEqual(plain(await directory.sqlRows("SELECT id FROM workspaces WHERE latest_seen IS NULL")), [], `${label}: all known once read`);
      assert.deepEqual(await drift(directory), [], `${label}: once read`);
      for (const filter of ["all", "stale", "bare"]) await activeAsCore(h, directory, filter, 7, label);
    };
    await known("seeded");
    const [machine] = plain(await directory.sqlRows(`SELECT sm.workspace, sm.station FROM station_members sm JOIN stations s ON s.id = sm.station
      WHERE (sm.rig IS NULL OR sm.rig = 1) AND s.last_seen > 0 ORDER BY sm.workspace LIMIT 1`)) as { workspace: string; station: string }[];
    const latest = async (ws: string) => {
      const [row] = plain(await directory.sqlRows("SELECT latest_seen FROM workspaces WHERE id = ?", ws)) as { latest_seen: number | null }[];
      return row === undefined ? "gone" : row.latest_seen;
    };
    // Seen (as a station's socket says it is: stations.ts, sockets.ts): its workspaces raised in place, nothing to work out.
    await directory.sqlRun("UPDATE stations SET last_seen = ?, version = COALESCE(?, version) WHERE id = ?", now, "0.1.9911", machine!.station);
    assert.equal(await latest(machine!.workspace), now);
    await known("seen");
    // Seen earlier than before (a clock put back, a row of code from before): not known until worked out again.
    await directory.sqlRun("UPDATE stations SET last_seen = ? WHERE id = ?", now - 10 * 86_400, machine!.station);
    assert.equal(await latest(machine!.workspace), null);
    await known("seen earlier");
    await directory.sqlRun("UPDATE stations SET last_seen = NULL WHERE id = ?", machine!.station);
    await known("never seen");
    await directory.sqlRun("UPDATE stations SET last_seen = ? WHERE id = ?", now - 60, machine!.station);
    await known("seen again");
    // Its kind changed, back and forth; moved to another workspace; let go of; enrolled again; the machine gone.
    await directory.sqlRun("UPDATE station_members SET rig = CASE WHEN rig IS NULL THEN 1 ELSE NULL END WHERE workspace = ? AND station = ?", machine!.workspace, machine!.station);
    await known("its kind changed");
    const [other] = plain(await directory.sqlRows("SELECT id FROM workspaces WHERE id <> ? AND id NOT IN (SELECT workspace FROM station_members WHERE station = ?) ORDER BY id LIMIT 1", machine!.workspace, machine!.station)) as { id: string }[];
    await directory.sqlRun("UPDATE station_members SET workspace = ? WHERE workspace = ? AND station = ?", other!.id, machine!.workspace, machine!.station);
    await known("moved");
    await directory.sqlRun("DELETE FROM station_members WHERE workspace = ? AND station = ?", other!.id, machine!.station);
    await known("let go of");
    await directory.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, 'back', ?, 'x', NULL)", machine!.workspace, machine!.station, now);
    await known("enrolled again");
    await directory.sqlRun("DELETE FROM stations WHERE id = ?", machine!.station);
    assert.equal(await latest(machine!.workspace), null);
    await known("gone");
    // A new machine seen as it is first enrolled (stations.ts: the station's row, then its membership).
    await directory.sqlRun("INSERT INTO stations (id, last_seen, version) VALUES ('newcomer', ?, '2.1.9') ON CONFLICT (id) DO UPDATE SET last_seen = excluded.last_seen, version = excluded.version", now - 5);
    await directory.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, 'newcomer', 'n', ?, 'x', 1)", other!.id, now - 5);
    await known("a newcomer");
    // Moved to another cloud: what it says has no such column (as one from before); taken in from one that said it
    // (code from before this, writing what it kept as it was), what it said is not believed.
    const snapshot = plain(await directory.moveExport());
    assert.ok(snapshot.workspaces.length > 0 && snapshot.workspaces.every((w: J) => !("latest_seen" in w)));
    await directory.moveImport({ ...snapshot, workspaces: snapshot.workspaces.map((w: J) => ({ ...w, latest_seen: 1 })) });
    await known("moved in from code from before");
    await directory.moveImport(snapshot);
    await known("moved in");
  } finally {
    await h.close();
  }
});

test("workspaces by when last seen page by their index from any cursor, on the same second and made the same second too, every filter", async () => {
  const { h } = await seeded({ ...SPEC, users: 30, workspaces: 12, codes: 0, pending: 0, feedback: 0 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const now = h.now();
    // Workspaces made the same second whose machines were seen the same second: of the week, of before it, never.
    for (const [i, seen] of [now - 30, now - 30, now - 30, now - 9 * 86_400, now - 9 * 86_400, null, null, now - 7 * 86_400].entries()) {
      const id = `WSSAME${i}`;
      await directory.sqlRun("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, ?, 'x', ?)", id, `same ${i}`, now - 3600);
      await directory.sqlRun("INSERT INTO stations (id, last_seen, version) VALUES (?, ?, '0.1.9911')", `same-st${i}`, seen);
      await directory.sqlRun("INSERT INTO station_members (workspace, station, name, enrolled_at, enrolled_by, rig) VALUES (?, ?, 's', ?, 'x', ?)", id, `same-st${i}`, now - 3600, i % 2 ? 1 : null);
    }
    for (const id of ["WSSAMEBARE1", "WSSAMEBARE2"]) await directory.sqlRun("INSERT INTO workspaces (id, name, created_by, created_at) VALUES (?, 'bare', 'x', ?)", id, now - 3600);
    for (const filter of FILTERS.workspaces!) for (const limit of [1, 2, 5]) await activeAsCore(h, directory, filter, limit, "same second");
  } finally {
    await h.close();
  }
});

test("the first page, the users' and the workspaces' pages say when what they count by the clock next changes: nothing before, something then", async () => {
  const { h } = await seeded({ ...SPEC, users: 80, workspaces: 40, codes: 60, pending: 5, feedback: 5 });
  try {
    const directory = await h.object("DIRECTORY", "primary");
    let now = h.now();
    const later = async (seconds: number) => {
      const told = (await (await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds }) })).json()) as J;
      now = told.now;
    };
    const ask = { limit: 10, cursor: null, q: "", filter: null, sort: null };
    const reads: [string, () => Promise<{ counts: J; next: number | null }>][] = [
      ["overview", async () => {
        const { now: _, weeks, next_expiry, ...counts } = plain(await directory.adminOverview());
        return { counts: { ...counts, weeks: weeks.map((w: J) => w.count) }, next: next_expiry };
      }],
      ["users", async () => {
        const p = plain(await directory.adminUsersPage(ask));
        return { counts: p.counts, next: p.next_expiry };
      }],
      ["workspaces", async () => {
        const p = plain(await directory.adminWorkspacesPage(ask));
        return { counts: p.counts, next: p.next_expiry };
      }],
    ];
    for (const [name, read] of reads) {
      // (three turns of each, one after another)
      for (let turn = 0; turn < 3; turn++) {
        const first = await read();
        assert.ok(first.next !== null && first.next > now, `${name} ${turn}: ${first.next} after ${now}`);
        await later(first.next! - 1 - now);
        assert.deepEqual((await read()).counts, first.counts, `${name} ${turn}: nothing changed a second before`);
        await later(1);
        assert.notDeepEqual((await read()).counts, first.counts, `${name} ${turn}: changed as it said`);
      }
    }
  } finally {
    await h.close();
  }
});

test("an account made into the week before as the first page's weeks turn is when it says it next changes, and its weeks move then", async () => {
  const h = await harness();
  try {
    const directory = await h.object("DIRECTORY", "primary");
    const T = h.now();
    // (nobody else, nothing else turning: never seen, made two weeks less 30 s ago)
    await directory.sqlRun("INSERT INTO users (sub, email, name, picture, created_at, last_seen) VALUES ('weeks', 'weeks@example.test', 'W', '', ?, NULL)", T - 14 * 86_400 + 30);
    const first = plain(await directory.adminOverview());
    assert.equal(first.next_expiry, T + 30);
    const counts = (o: J) => o.weeks.map((w: J) => w.count);
    assert.deepEqual(counts(first).slice(9, 11), [0, 1]);
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 29 }) });
    assert.deepEqual(counts(plain(await directory.adminOverview())), counts(first), "a second before: the same weeks");
    await h.fetch("/__test/later", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ seconds: 1 }) });
    const then = plain(await directory.adminOverview());
    assert.deepEqual(counts(then).slice(9, 11), [1, 0], "then: into the week before");
    assert.equal(then.next_expiry, T + 30 + 7 * 86_400);
  } finally {
    await h.close();
  }
});
