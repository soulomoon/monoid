import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ManagedMcp, MCP_CATALOG_FILE } from "../src/tools/managed-mcp.ts";
import { RemoteMcpClient } from "../src/tools/managed-mcp-client.ts";
import { normalizeToolSchema } from "../src/tools/managed-mcp-config.ts";

function check(input: unknown, expected: unknown) {
  const before = JSON.stringify(input);
  const result = normalizeToolSchema(input);
  assert.deepEqual(result, expected);
  assert.equal(JSON.stringify(input), before);
  assert.equal(JSON.stringify(normalizeToolSchema(result)), JSON.stringify(result));
}

const region = {
  type: "object",
  properties: {
    board_id: { type: "string", pattern: "^[A-Za-z0-9_-]+$", description: "Board id. Omit for a board-bound endpoint or token." },
    bbox: {
      anyOf: [
        {
          type: "array",
          prefixItems: [{ type: "number" }, { type: "number" }, { type: "number", exclusiveMinimum: 0 }, { type: "number", exclusiveMinimum: 0 }],
          minItems: 4, maxItems: 4,
        },
        { type: "string" },
      ],
      description: "Positive [x,y,w,h] bounds or a comma-separated string.",
    },
    element_ids: { type: "array", items: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" }, minItems: 1 },
    frame_id: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
    version_id: { type: "integer", minimum: 1, maximum: 9999999999999 },
    label: { type: "string", maxLength: 64, description: "1 to 64 UTF-8 bytes after trimming." },
    padding: { type: "number", minimum: 0, maximum: 256, description: "Defaults to 0 for explicit bbox or 24 for elements or a frame." },
  },
  additionalProperties: false,
  anyOf: [{ required: ["bbox"] }, { required: ["element_ids"] }, { required: ["frame_id"] }],
};
const normalizedRegion = {
  type: "object",
  properties: {
    ...region.properties,
    bbox: {
      anyOf: [{ type: "array", minItems: 4, maxItems: 4, items: { type: "number" } }, { type: "string" }],
      description: region.properties.bbox.description,
    },
  },
  additionalProperties: false,
};

test("Vellum__create_region_link keeps all seven fields and the nested bbox union", () => {
  check(region, normalizedRegion);
});

test("Vellum__list_boards and Vellum__import_excalidraw keep literal values in typed enums", () => {
  const folder = { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" };
  const document = (type: unknown, version: unknown) => ({ oneOf: [
    { type: "object", required: ["type", "version"], properties: { type, version } }, { type: "string" },
  ] });
  check({
    properties: {
      folder_id: { anyOf: [folder, { const: "" }] },
      document: document({ const: "excalidraw" }, { const: 2 }),
    },
  }, {
    type: "object", properties: {
      folder_id: { anyOf: [folder, { enum: [""], type: "string" }] },
      document: document({ enum: ["excalidraw"], type: "string" }, { enum: [2], type: "number" }),
    },
  });
});

test("monoid-console__create_autoprovision_group keeps nullable objects and strings", () => {
  const external = { type: ["object", "null"], properties: { lock: { type: ["string", "null"], maxLength: 512 } } };
  const schema = { type: "object", properties: { body: { type: "object", properties: { external } } } };
  check(schema, schema);
});

test("only declared keys are required, including in definitions, items and nested unions", () => {
  const props = { x: { type: "string" } };
  check({
    $schema: "draft", type: ["string", "null"], not: {}, oneOf: [], allOf: [], required: ["obj", "toString"],
    properties: {
      obj: { properties: props, required: [null, "bad", "x", "x", 4] },
      list: { type: "array", items: { required: ["missing"] } },
      choice: { properties: {}, anyOf: [null, false, { type: "null" }, { type: "string", required: [] }] },
    },
    $defs: { A: { additionalProperties: { properties: {}, required: [] } } },
    definitions: { B: { allOf: [{ required: ["y"] }, 3] } },
  }, {
    type: "object", required: ["obj"], properties: {
      obj: { properties: props, required: ["x"], type: "object" },
      list: { type: "array", items: {} },
      choice: { properties: {}, anyOf: [{ type: "null" }, { type: "string" }] },
    },
    $defs: { A: { additionalProperties: { properties: {}, type: "object" } } },
    definitions: { B: { allOf: [{}] } },
  });
});

test("array items use only a common normalized tuple type, explicit items win", () => {
  check({ properties: {
    a: { type: "array" },
    b: { type: ["array", "null"], prefixItems: [{ type: "string" }, { type: "number" }] },
    c: { type: "array", prefixItems: [{ const: 2 }, { const: 1.5 }] },
    d: { type: "array", prefixItems: [], items: { const: false } },
    e: { type: "array", prefixItems: [{ type: "array" }] },
  } }, { type: "object", properties: {
    a: { type: "array", items: {} },
    b: { type: ["array", "null"], items: {} },
    c: { type: "array", items: { type: "number" } },
    d: { type: "array", items: { enum: [false], type: "boolean" } },
    e: { type: "array", items: { type: "array", items: {} } },
  } });
});

test("const inference leaves data and existing types and enums intact", () => {
  const data = { const: null, required: ["data"] };
  check({ properties: {
    a: { const: null }, b: { const: data }, c: { const: [data] }, d: { const: 1.5 },
    e: { const: 1, type: "integer" }, f: { const: 2, enum: [1, 2], default: data },
  } }, { type: "object", properties: {
    a: { enum: [null], type: "null" }, b: { enum: [data], type: "object" },
    c: { enum: [[data]], type: "array", items: {} }, d: { enum: [1.5], type: "number" },
    e: { type: "integer", enum: [1] }, f: { enum: [1, 2], default: data },
  } });
});

test("invalid roots fall back to empty objects and recursion stops after 32 schema levels", () => {
  for (const input of [undefined, null, [], 3, false, "bad", { properties: [], required: "x" }]) {
    check(input, { type: "object", properties: {} });
  }
  let deep: unknown = { const: "end" };
  for (let i = 0; i < 10_000; i++) deep = { items: deep };
  let expected: unknown = {};
  for (let i = 0; i < 31; i++) expected = { items: expected };
  const result = normalizeToolSchema(deep);
  assert.deepEqual(result, { type: "object", items: expected, properties: {} });
  check(result, result);
});

test("a root union's branches give the root their properties, the root's and the first branch's first, never required", () => {
  check({
    type: "object", properties: { a: { type: "string" } }, required: ["a", "b", "c", "f", "g"],
    allOf: [{ properties: { a: { type: "number" }, b: { const: 1 } }, required: ["b"] }],
    anyOf: [
      { properties: { c: { type: "string" } }, required: ["c"] },
      { properties: { c: { type: "number" }, d: { type: "boolean" } }, allOf: [{ properties: { e: { type: "array", prefixItems: [{ type: "string" }] } } }] },
    ],
    oneOf: [{ properties: { f: { type: "null" } }, required: ["f"] }, null, 3, { properties: [] }],
    not: { properties: { g: { type: "string" } } },
  }, {
    type: "object", required: ["a", "b", "c", "f"], properties: {
      a: { type: "string" }, b: { enum: [1], type: "number" }, c: { type: "string" }, d: { type: "boolean" },
      e: { type: "array", items: { type: "string" } }, f: { type: "null" },
    },
  });
  check({ oneOf: [{ properties: { x: { const: "a" } }, required: ["x"] }, { properties: { y: { type: "integer" } } }] }, {
    type: "object", properties: { x: { enum: ["a"], type: "string" }, y: { type: "integer" } },
  });
  check({ properties: [], anyOf: [{ properties: { x: { type: "string" } } }] }, { type: "object", properties: { x: { type: "string" } } });
});

test("a root union's branches are read 32 levels down at most", () => {
  let deep: Record<string, unknown> = { properties: { end: { type: "string" } } };
  for (let i = 999; i >= 0; i--) deep = { properties: { [`p${i}`]: { type: "integer" } }, allOf: [deep] };
  const result = normalizeToolSchema({ allOf: [deep] });
  assert.deepEqual(Object.keys(result.properties as object), Array.from({ length: 32 }, (_, i) => `p${i}`));
  check(result, result);
});

test("a nested union left with no schema goes, and does not keep type off a node with properties", () => {
  check({ properties: {
    a: { properties: { x: { type: "string" } }, anyOf: [] },
    b: { properties: {}, anyOf: [null, false], oneOf: [3], allOf: [] },
    c: { anyOf: [], type: "string" },
    d: { anyOf: [null, { type: "string" }] },
    e: { properties: {}, anyOf: "x" },
  } }, { type: "object", properties: {
    a: { properties: { x: { type: "string" } }, type: "object" },
    b: { properties: {}, type: "object" },
    c: { type: "string" },
    d: { anyOf: [{ type: "string" }] },
    e: { properties: {}, anyOf: "x" },
  } });
});

test("a branch property named __proto__ is kept as a property, required by the root", () => {
  const input = JSON.parse('{"required":["__proto__","a"],"allOf":[{"properties":{"__proto__":{"type":"string"},"a":{"type":"number"}}},{"properties":{"__proto__":{"type":"null"}}}]}');
  const want = '{"type":"object","required":["__proto__","a"],"properties":{"__proto__":{"type":"string"},"a":{"type":"number"}}}';
  check(input, JSON.parse(want));
  assert.equal(JSON.stringify(normalizeToolSchema(input)), want, "byte for byte as station_tools says it");
  assert.equal(Object.getPrototypeOf(normalizeToolSchema(input).properties), Object.prototype);
});

test("live tools/list and an offline peer snapshot expose the same normalized schema", async () => {
  const tools = [{ name: "create_region_link", inputSchema: region }];
  const client = new RemoteMcpClient("Vellum", { type: "http", url: "https://example.invalid/mcp" }, {}, async (_, init) => {
    const req = JSON.parse(init!.body!);
    assert.equal(req.method, "tools/list");
    return Response.json({ jsonrpc: "2.0", id: req.id, result: { tools } });
  });
  const dir = mkdtempSync(join(tmpdir(), "mcp-schema-"));
  const manager = new ManagedMcp({ dataDir: dir, config: { raw: () => ({}) } });
  try {
    assert.deepEqual((await client.listTools())[0].inputSchema, normalizedRegion);
    const peers = { ws: { peer: { servers: { Vellum: { hash: "old", tools } } } } };
    writeFileSync(join(dir, MCP_CATALOG_FILE), JSON.stringify({ v: 1, local: {}, peers }));
    await manager.start();
    const exposed = await manager.exposedFor("ws");
    assert.deepEqual(exposed.map((t) => t.name), ["Vellum__create_region_link"]);
    assert.deepEqual(exposed[0].inputSchema, normalizedRegion);
    assert.deepEqual(manager.serverToolsFor("ws", "Vellum")[0].inputSchema, normalizedRegion);
  } finally {
    await client.close();
    await manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
