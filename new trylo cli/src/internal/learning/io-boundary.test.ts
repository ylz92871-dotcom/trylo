import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The learning layer's IO boundary (WP-F OPEN-5).
 *
 * Learning reads episodes and writes proposals. It must never *reach* anything:
 * no socket, no filesystem, no child process, no provider SDK, and above all no
 * permission machinery. Every effect it needs arrives through a port someone
 * else owns, so that a learned proposal can be refused by the permission gate
 * instead of having already happened.
 *
 * Two detectors, because the two failure modes are different:
 *
 *  - **Import specifiers.** A layer segment (`adapters`, `loop`, `desktop`,
 *    `permission`, `surface`) or an IO builtin (`node:fs`, `node:http`,
 *    `node:child_process`, …) in a `from`/`import()` clause.
 *  - **Network globals.** `fetch` and `WebSocket` need no import at all on
 *    modern Node, so an import-only scan would report a clean layer that can
 *    still talk to the internet. This is the hole the negative fixture exists
 *    to prove closed.
 *
 * Both are run over the two fixtures in `testdata/architecture/` first: a
 * boundary test that cannot fail is worse than no test, because it is trusted.
 *
 * The scanner is deliberately a second copy of the one in `loop/boundary.test.ts`
 * rather than a shared helper: this pack's write set does not include a common
 * module both tests could import, and a wrong shared abstraction across two
 * boundaries (loop forbids `learning`; learning forbids `loop`) is worse than
 * fifteen duplicated lines. Extracting one detector is registered as a
 * follow-up in `Q-HANDOFF-MANIFEST.md`.
 */

const hereDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(hereDir, "..", "..", "..");
const learningRoot = join(repoRoot, "src", "internal", "learning");
const fixtureDir = join(repoRoot, "testdata", "architecture");

/**
 * These responsibilities lived outside learning/** before the directory move.
 * They remain effect/composition adapters, with their original tooling and
 * verification-authority boundaries. Pure domain, asset and orchestration
 * modules (including new files) remain subject to every IO rule below.
 */
const PERIPHERAL_ROOTS = [
  join(learningRoot, "agent", "subsystems", "method", "adapters"),
  join(learningRoot, "agent", "subsystems", "tool", "runtime"),
  join(learningRoot, "agent", "subsystems", "tool", "adapters"),
];

/** Relocated from integration/testing; only this existing IO fixture is peripheral. */
const PERIPHERAL_FILES = new Set([
  join(learningRoot, "agent", "subsystems", "tool", "testing", "production-fixtures.ts"),
  // Test-only isolated Board fixture: consumers are .test.ts and main reachability classifies it as test_support.
  // It owns temporary directory cleanup and the actual file-backed test composition; no directory exemption.
  join(learningRoot, "agent", "subsystems", "workflow", "testing", "improvement-runtime-fixtures.ts"),
  // Former integration/collaboration-learning/board-port.ts: the same canonical Board/archival IO adapter.
  // Exact file only; new collaboration domain, policy and runtime files retain this boundary.
  join(learningRoot, "agent", "subsystems", "collaboration", "runtime", "board-port.ts"),
  // Existing workflow Board adapters moved from integration/workflow-learning.
  // Keep exact file mappings: new workflow domain/runtime files retain this gate.
  join(learningRoot, "agent", "subsystems", "workflow", "runtime", "archive.ts"),
  join(learningRoot, "agent", "subsystems", "workflow", "runtime", "automatic-classification-retries.ts"),
  join(learningRoot, "agent", "subsystems", "workflow", "runtime", "automatic-jobs.ts"),
  join(learningRoot, "agent", "subsystems", "workflow", "adapters", "workflow-worker.ts"),
  // New workflow-owned composition adapters use the canonical shared Board writer.
  // They do not make the pure improvement policy or future adapter files peripheral.
  join(learningRoot, "agent", "subsystems", "workflow", "adapters", "improvement-board.ts"),
  join(learningRoot, "agent", "subsystems", "workflow", "adapters", "improvement-funding.ts"),
  // Exact current host/test adapters; new modules in these directories remain subject to this detector.
  // Focused route uses shared Board reader/writer and the same canonical grant.
  join(learningRoot, "agent", "subsystems", "workflow", "adapters", "focused-learning.ts"),
  // Research persistence is the workflow Board adapter, never a separate ledger.
  join(learningRoot, "agent", "subsystems", "workflow", "adapters", "research-board.ts"),
  // Test-only real runtime composition; production reachability excludes this fixture.
  join(learningRoot, "agent", "subsystems", "method", "testing", "production-fixture.ts"),
  // Test-only process/Board fixture, retained under the original isolated testing owner.
  join(learningRoot, "agent", "subsystems", "tool", "testing", "acquisition-recovery-fixture.ts"),
  // Test-only process/Board fixture, retained under the original isolated testing owner.
  join(learningRoot, "agent", "subsystems", "tool", "testing", "feedback-inquiry-fixture.ts"),
  // Test-only process/Board fixture, retained under the original isolated testing owner.
  join(learningRoot, "agent", "subsystems", "tool", "testing", "local-node-contract.ts"),
  // Test-only process/Board fixture, retained under the original isolated testing owner.
  join(learningRoot, "agent", "subsystems", "tool", "testing", "npm-contract-data-fixture.ts"),
  // Test-only process/Board fixture, retained under the original isolated testing owner.
  join(learningRoot, "agent", "subsystems", "tool", "testing", "npm-learning-fixture.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "central-provenance.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "client.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "delegated-experience.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "explicit-resolver.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "journal-experience-fixture.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "journal-opportunity.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "mcp-client-for.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "native-context.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "review-continuation.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "review-execution.ts"),
  // Existing Skill host bridge: borrowed journal/process/MCP/execution owner, no domain authority.
  join(learningRoot, "agent", "subsystems", "skill", "host", "view-transport.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "index.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "runtime", "v2", "generation.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "runtime", "v2", "jobs.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "runtime", "v2", "learning.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "runtime", "v2", "run-claims.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "runtime", "v2", "runtime.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "runtime", "legacy", "runtime.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "application", "operations.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "application", "turn-contracts.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "application", "turn.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "adapters", "provider", "provider-generator.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "adapters", "execution", "artifacts.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "adapters", "execution", "checker-executor.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "adapters", "board", "artifacts.ts"),
  // Existing Check composition/execution/Board bridge; pure policy remains scanned.
  join(learningRoot, "agent", "subsystems", "check", "adapters", "board", "store.ts"),

]);

/** Layers whose behaviour is somebody else's to own. */
const FORBIDDEN_LAYERS = new Set(["adapters", "loop", "desktop", "permission", "surface"]);

/** Builtins that would make learning an IO performer rather than a proposer. */
const FORBIDDEN_BUILTINS = new Set([
  "node:fs",
  "node:fs/promises",
  "node:http",
  "node:https",
  "node:net",
  "node:tls",
  "node:dgram",
  "node:child_process",
]);

/** Provider SDKs: a model call from inside learning is an unapproved effect. */
const FORBIDDEN_PACKAGES = ["openai", "@anthropic-ai/sdk", "undici", "axios", "node-fetch"];

/** Network reachable without any import statement at all. */
const NETWORK_GLOBAL_PATTERNS: ReadonlyArray<{ readonly name: string; readonly pattern: RegExp }> = [
  { name: "fetch", pattern: /\bfetch\s*\(/ },
  { name: "WebSocket", pattern: /\bnew\s+WebSocket\b/ },
  { name: "XMLHttpRequest", pattern: /\bXMLHttpRequest\b/ },
];

const specifierPattern = /(?:from\s+|import\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;

type ForbiddenHit = { readonly specifier: string; readonly layer: string };

function importedSpecifiers(source: string): string[] {
  const specifiers: string[] = [];

  for (const match of source.matchAll(specifierPattern)) {
    const specifier = match[1];
    if (specifier !== undefined) {
      specifiers.push(specifier);
    }
  }

  return specifiers;
}

function forbiddenImportsIn(source: string): ForbiddenHit[] {
  const hits: ForbiddenHit[] = [];

  for (const specifier of importedSpecifiers(source)) {
    const segments = specifier.replaceAll("\\", "/").split("/");

    for (const layer of segments) {
      if (FORBIDDEN_LAYERS.has(layer)) {
        hits.push({ specifier, layer });
      }
    }

    if (FORBIDDEN_BUILTINS.has(specifier)) {
      hits.push({ specifier, layer: specifier });
    }

    for (const pkg of FORBIDDEN_PACKAGES) {
      if (specifier === pkg || specifier.startsWith(`${pkg}/`)) {
        hits.push({ specifier, layer: pkg });
      }
    }
  }

  return hits;
}

function networkGlobalsIn(source: string): string[] {
  return NETWORK_GLOBAL_PATTERNS.filter(({ pattern }) => pattern.test(source)).map(({ name }) => name);
}

async function productionTsFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const pending: string[] = [root];

  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined) {
      break;
    }

    const entries = await readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = join(current, entry.name);

      if (entry.isDirectory()) {
        if (!PERIPHERAL_ROOTS.includes(fullPath)) {
          pending.push(fullPath);
        }
        continue;
      }

      if (entry.isFile() && fullPath.endsWith(".ts") && !fullPath.endsWith(".test.ts") && !PERIPHERAL_FILES.has(fullPath)) {
        files.push(fullPath);
      }
    }
  }

  return files;
}

test("the detector fails closed on a learning file that reaches the network", async () => {
  const source = await readFile(join(fixtureDir, "forbidden-learning-import-network.ts"), "utf8");
  const hits = forbiddenImportsIn(source);

  assert.equal(
    hits.some((hit) => hit.specifier === "node:http"),
    true,
    "node:http must be caught by the builtin rule",
  );
  assert.equal(
    hits.some((hit) => hit.layer === "openai"),
    true,
    "the openai SDK must be caught by the package rule",
  );
  // The part no import scan can see: these need no import at all.
  assert.deepEqual(networkGlobalsIn(source).sort(), ["WebSocket", "fetch"]);
});

test("the detector fails closed on a learning file that imports permission, adapters, loop or UI", async () => {
  const source = await readFile(join(fixtureDir, "forbidden-learning-import-permission.ts"), "utf8");
  const hits = forbiddenImportsIn(source);

  for (const layer of ["permission", "adapters", "loop", "desktop"]) {
    assert.equal(
      hits.some((hit) => hit.layer === layer),
      true,
      `testdata/architecture/forbidden-learning-import-permission.ts must catch ${layer}`,
    );
  }
});

test("the learning layer imports no IO builtin, provider SDK or foreign layer", async () => {
  const files = await productionTsFiles(learningRoot);

  // A boundary test that scanned nothing would pass for the wrong reason.
  assert.equal(files.length > 0, true, `${relative(repoRoot, learningRoot)} must contain production files`);

  const violations: string[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const hit of forbiddenImportsIn(source)) {
      violations.push(`${relative(repoRoot, file)} imports ${hit.layer} via ${hit.specifier}`);
    }
  }

  assert.deepEqual(violations, []);
});

test("the learning layer reaches no network global", async () => {
  const files = await productionTsFiles(learningRoot);

  assert.equal(files.length > 0, true);

  const violations: string[] = [];

  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const name of networkGlobalsIn(source)) {
      violations.push(`${relative(repoRoot, file)} uses the network global ${name}`);
    }
  }

  assert.deepEqual(violations, []);
});
