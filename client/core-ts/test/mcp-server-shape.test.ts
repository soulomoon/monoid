// Verifies McpServer shape compatibility for `toolsTruncated` (defaults to false for older stations).
import assert from "node:assert/strict";
import { test } from "node:test";
import { conform } from "../src/conform.ts";

const base = {
  name: "github",
  transport: "stdio",
  enabled: true,
  shared: false,
  command: "npx",
  status: "ready",
  toolCount: 512,
  tools: ["create_issue"],
  error: null,
};

test("McpServer shape defaults toolsTruncated to false when absent and preserves boolean values", () => {
  const legacy = conform("McpServer", base);
  assert.ok("ok" in legacy);
  assert.equal((legacy.ok as Record<string, unknown>).toolsTruncated, false);

  const exact = conform("McpServer", { ...base, toolsTruncated: false });
  assert.ok("ok" in exact);
  assert.equal((exact.ok as Record<string, unknown>).toolsTruncated, false);

  const truncated = conform("McpServer", { ...base, toolsTruncated: true });
  assert.ok("ok" in truncated);
  assert.equal((truncated.ok as Record<string, unknown>).toolsTruncated, true);
});
