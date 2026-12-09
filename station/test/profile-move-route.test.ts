// POST /profiles/:id/move (api/routes/accounts.ts): the overview as every profile write answers it, and the id the
// account has on the station it went to (`movedId`), so a page of it follows it there; a refusal says why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "../src/api/routes/accounts.ts";
import type { Request } from "../src/api/request.ts";

const owner = { sub: "sub-owner", email: "owner@example.com", name: "", role: "owner", workspace: "ws", device: "d" };
const TO = "b".repeat(64);

function rig(move: (id: string, to: string) => Promise<{ id: string; share?: string }>) {
  const table = routes({
    accounts: {} as never,
    sharing: { moveProfile: (id: string, to: string) => move(id, to) } as never,
    overview: () => ({ profiles: [{ id: "cc" }], logins: [], connects: [] }),
  });
  return async (path: string, body: unknown): Promise<[number, any]> => {
    const r: Request = { method: "POST", path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: owner, lang: "zh" } as Request;
    for (const route of table) {
      const found = route.method === "POST" ? route.pattern.exec(path) : null;
      if (found) {
        const a = await route.handle(r, found.slice(1));
        return [a.status, JSON.parse(String(a.body))];
      }
    }
    return [404, null];
  };
}

test("a profile moved answers the overview whole and the id it has where it went", async () => {
  const asked: [string, string][] = [];
  const call = rig(async (id, to) => {
    asked.push([id, to]);
    return { id: "cx-2" };
  });
  const [status, body] = await call("/profiles/cx/move", { station: TO });
  assert.equal(status, 200);
  assert.deepEqual(asked, [["cx", TO]]);
  assert.deepEqual(body, { profiles: [{ id: "cc" }], logins: [], connects: [], movedId: "cx-2" });
});

test("a move refused says why, with no movedId", async () => {
  const call = rig(async () => {
    throw new Error("the other station is away");
  });
  const [status, body] = await call("/profiles/cx/move", { station: TO });
  assert.equal(status, 409);
  assert.equal(body.movedId, undefined);
  assert.match(body.error, /away/);
});
