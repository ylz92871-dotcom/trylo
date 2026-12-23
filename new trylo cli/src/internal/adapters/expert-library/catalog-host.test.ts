import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { testScratchPath } from "../../testing/scratch.js";
import { createExpertCatalogHost } from "./catalog-host.js";

test("catalog host serves built-in reads from an empty profile and rejects mutations", async () => {
  const prefix = testScratchPath("expert-catalog-host-20261222", "catalog-");
  mkdirSync(path.dirname(prefix), { recursive: true });
  const root = mkdtempSync(prefix);
  try {
    const host = createExpertCatalogHost({ rootDir: path.join(root, "experts") });
    const catalog = await host.execute({ operation: "query", text: "" }) as Array<{ expertId: string }>;
    assert.ok(catalog.some((item) => item.expertId === "builtin:code-reviewer"));
    assert.deepEqual(await host.execute({ operation: "requests" }), []);
    assert.throws(() => host.execute({ operation: "submit", origin: "settings", instruction: "create" }), { code: "invalid_input" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});