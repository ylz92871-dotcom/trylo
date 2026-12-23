import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILTIN_EXPERTS, ExpertLibrary, executeExpertCommand, instantiateExpert } from "./index.js";
import type { ExpertVersion } from "./contracts.js";
import type { ExpertStorePort } from "./contracts.js";

function emptyStore(): ExpertStorePort {
  const snapshot = { schemaVersion: 1 as const, sequence: 0, experts: [], requests: [] };
  return { read: () => snapshot, update: () => { throw new Error("built-in reads must not write the store"); } };
}

function libraryWithBuiltins(): ExpertLibrary {
  return new ExpertLibrary({
    store: emptyStore(),
    authorization: { async authorize() { throw new Error("built-ins must not request authorization"); } },
    builder: { async build() { throw new Error("built-ins must not trigger construction"); } },
    builtins: BUILTIN_EXPERTS,
  });
}

test("built-in catalog is valid, unique, and covers several categories and seats", () => {
  assert.ok(BUILTIN_EXPERTS.length >= 8);
  assert.equal(new Set(BUILTIN_EXPERTS.map(v => v.expertId)).size, BUILTIN_EXPERTS.length);
  assert.equal(new Set(BUILTIN_EXPERTS.map(v => v.experienceKey)).size, BUILTIN_EXPERTS.length);
  assert.equal(new Set(BUILTIN_EXPERTS.map(v => v.configuration.displayName)).size, BUILTIN_EXPERTS.length);
  for (const expert of BUILTIN_EXPERTS) {
    assert.ok(expert.expertId.startsWith("builtin:"));
    assert.ok(expert.builtin !== undefined);
    assert.ok(!expert.configuration.baseRole.startsWith("cad-"), "built-ins must work on both Code and Work surfaces");
    assert.ok(expert.builtin!.tags.length > 0 && expert.builtin!.examples.length > 0);
    for (const method of expert.configuration.methods) {
      assert.ok(expert.configuration.sources.some(source => method.sourceUris.includes(source.uri)));
    }
  }
  const categories = new Set(BUILTIN_EXPERTS.map(v => v.builtin!.category));
  assert.ok(categories.size >= 5);
  assert.ok(BUILTIN_EXPERTS.some(v => v.builtin!.featured === true));
});

test("every built-in instantiates on both surfaces inside the overlay budget", async () => {
  for (const expert of BUILTIN_EXPERTS) {
    for (const surface of ["code", "work"] as const) {
      const instance = await instantiateExpert({
        expert,
        memberId: `member-${expert.expertId}`,
        task: "验证内置专家可以派发",
        runId: "run-builtin",
        surface,
        catalog: [],
        parent: { model: "m", allowedTools: ["read_file", "write_file"], maxIterations: 5 },
        signal: new AbortController().signal,
      });
      assert.equal(instance.identity.expertId, expert.expertId);
      assert.equal(instance.identity.version, expert.version);
      assert.ok(instance.overlay !== undefined);
      assert.ok(instance.overlay!.systemPromptOverlay.length <= 2000);
      assert.ok(instance.overlay!.systemPromptOverlay.includes(expert.configuration.methods[0]!.title));
      assert.equal(instance.member.displayName, expert.configuration.displayName);
    }
  }
});

test("built-ins appear in query/get, are searchable by tag, and reject edits or archive", async () => {
  const library = libraryWithBuiltins();
  const all = await executeExpertCommand(library, { operation: "query", text: "" }) as ExpertVersion[];
  assert.equal(all.length, BUILTIN_EXPERTS.length);
  assert.equal(all[0]!.builtin?.featured, true, "featured built-ins lead the catalog order");

  const byTag = library.query("输入校验");
  assert.ok(byTag.some(expert => expert.expertId === "builtin:security-reviewer"));
  const byExample = library.query("PPT");
  assert.ok(byExample.some(expert => expert.expertId === "builtin:slide-designer"));

  const reviewer = library.get("builtin:code-reviewer");
  assert.equal(reviewer?.version, 1);
  assert.equal(reviewer?.builtin?.category, "编程开发");
  assert.equal(library.get("builtin:code-reviewer", 2), undefined);

  await assert.rejects(() => library.submitRequest({ origin: "settings", expertId: "builtin:code-reviewer", instruction: "改一改" }),
    { code: "invalid_input" });
  await assert.rejects(() => library.draftRevision("builtin:code-reviewer"), { code: "invalid_input" });
  await assert.rejects(() => library.archive("builtin:code-reviewer"), { code: "invalid_input" });
});

test("saved user experts take precedence over built-ins with the same identity", async () => {
  const base = BUILTIN_EXPERTS[0]!;
  const saved: ExpertVersion = {
    expertId: base.expertId,
    experienceKey: base.experienceKey,
    version: base.version,
    requestId: "user-request",
    createdAt: 42,
    configuration: { ...base.configuration, displayName: "我的审查专家" },
  };
  const snapshot = {
    schemaVersion: 1 as const,
    sequence: 1,
    experts: [{ expertId: saved.expertId, experienceKey: saved.experienceKey, status: "active" as const, versions: [saved] }],
    requests: [],
  };
  const library = new ExpertLibrary({
    store: { read: () => snapshot, update: () => { throw new Error("read only"); } },
    authorization: { async authorize() { throw new Error("unused"); } },
    builder: { async build() { throw new Error("unused"); } },
    builtins: BUILTIN_EXPERTS,
  });
  const matches = library.query("").filter(expert => expert.expertId === "builtin:code-reviewer");
  assert.equal(matches.length, 1);
  assert.equal(matches[0]!.configuration.displayName, "我的审查专家");
  assert.equal(matches[0]!.builtin, undefined, "persisted user records never inherit built-in catalog metadata");
});