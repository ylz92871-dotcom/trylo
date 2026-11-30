import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const SRC = path.join(process.cwd(), "src", "internal");
const FORBIDDEN_ROOTS = ["loop/", "domain/", "permission/", "adapters/provider/", "adapters/tools/", "adapters/permission/"];
// Existing check/skill host bridges borrow canonical execution projections. They own no execution state or permission.
const EXECUTION_BRIDGES = new Set([
  // Test-only real execution fixture; production reachability classifies it as test_support.
  "learning/agent/subsystems/method/testing/production-fixture.ts",
  "learning/agent/subsystems/check/application/turn.ts",
  "learning/agent/subsystems/check/adapters/execution/artifacts.ts",
  "learning/agent/subsystems/skill/host/review-continuation.ts",
  "learning/agent/subsystems/skill/host/review-execution.ts",
  "learning/agent/subsystems/skill/host/view-transport.ts",
]);

test("learning control/profile/journal/knowledge/store do not import execution or permission implementations", async () => {
  const probe = path.join(SRC, "learning", "new-policy.ts");
  assert.deepEqual(implementationImports('import { runTurn } from "../loop/runner.js";', probe), ["loop/runner.js"]);
  assert.deepEqual(implementationImports('import type { ProviderPort } from "../ports/provider.js";\nimport { policy } from "./agent/subsystems/method/domain/policy.js";', probe), []);
  const roots = [
    path.join(SRC, "learning"),
    path.join(SRC, "journal"),
    path.join(SRC, "knowledge"),
    path.join(SRC, "adapters", "learning-store"),
  ];
  const offenders: string[] = [];

  for (const root of roots) {
    for (const file of await listTs(root)) {
      if (file.endsWith(".test.ts")) {
        continue;
      }

      const source = await readFile(file, "utf8");

      if (EXECUTION_BRIDGES.has(path.relative(SRC, file).replaceAll("\\", "/"))) continue;
      for (const target of implementationImports(source, file)) offenders.push(`${path.relative(SRC, file)} -> ${target}`);
    }
  }

  assert.deepEqual(offenders, []);
});

/** Resolve ownership from the target path, not any segment named domain/provider/tools inside learning itself. */
function implementationImports(source: string, file: string): string[] {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.ES2022, true), targets: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly || clause?.name === undefined && clause?.namedBindings !== undefined
        && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every(item => item.isTypeOnly)) return;
      if (ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.startsWith(".")) {
        const target = path.relative(SRC, path.resolve(path.dirname(file), node.moduleSpecifier.text)).replaceAll("\\", "/");
        if (FORBIDDEN_ROOTS.some(root => target.startsWith(root))) targets.push(target);
      }
    }
    node.forEachChild(visit);
  };
  visit(parsed);
  return targets;
}

async function listTs(target: string): Promise<string[]> {
  let info;

  try {
    info = await stat(target);
  } catch (err) {
    if (isNotFound(err)) {
      return [];
    }
    throw err;
  }

  if (info.isFile()) {
    return target.endsWith(".ts") ? [target] : [];
  }

  const entries = await readdir(target, { withFileTypes: true });
  const files: string[] = [];

  for (const entry of entries) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listTs(full)));
    } else if (entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }

  return files;
}

function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code: unknown }).code === "ENOENT"
  );
}
