import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { sessionContentAddress } from "../../integration/learning-content/sources/session-address.js";
import { createNormalTaskContentRuntime } from "../../integration/learning-content/task-runtime.js";
import { isCentralUnreadNavigationMaterial } from "../../learning/central/runtime/material-role.js";
import { MAX_PAYLOAD_BYTES } from "../../protocol/envelope.js";
import { parseEnvelope } from "../../protocol/validate.js";
import type { CliContext } from "./context.js";
import { createCentralRuntimeMaterials } from "./central-runtime-materials.js";
import { createRuntimeSessionMaterials } from "./central-runtime-materials-session.js";
import { sessionPath } from "./session-paths.js";

const at = "2026-11-08T03:30:00.000Z", signal = new AbortController().signal;

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "trylo-session-source-failure-")), home = path.join(root, "profile");

  mkdirSync(home);
  t.after(() => { assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("trylo-session-source-failure-"));
  rmSync(root, { recursive: true, force: true }); });
  const ctx: CliContext = { cwd: path.join(root, "workspace"), homeDir: root, env: { TRYLO_HOME: home },
    nodeVersion: "test", stdinIsTty: false, now: () => Date.parse(at), newId: prefix => prefix,
    readFile: file => existsSync(file) ? readFileSync(file, "utf8") : undefined,
    isDirectory: file => existsSync(file) && statSync(file).isDirectory(),
    readDir: directory => existsSync(directory) ? readdirSync(directory).map(name => {
      const stat = statSync(path.join(directory, name));
      return { name, bytes: stat.size, modifiedAtMs: stat.mtimeMs }; }) : [],
    writeFile: () => false, stdout() {}, stderr() {}, readStdin: async () => "",
    readLine: async () => undefined, readSecret: async () => undefined };
  const workspaceId = "source-failure-workspace";
  const journal = async (sessionId: string, oversized?: "tool_result" | "tool_use" | "subagent_update") => {
    const store = createNdjsonSessionStore({ path: sessionPath(ctx.homeDir, ctx.env, sessionId) }), turnId = `turn-${sessionId}`;

    try {
      assert.ok((await store.start({ sessionId, createdAt: at, fingerprint: { schemaVersion: "1", workspaceId,
        providerId: "local", model: "source-regression", toolCatalogHash: "catalog" } })).ok);
      assert.ok((await store.append({ type: "turn_start", sessionId, turnId, at, payload: {} })).ok);
      assert.ok((await store.append({ type: "turn_input", sessionId, turnId, at, payload: { text: "HEALTHY_ORIGINAL_REQUIREMENT" } })).ok);

      if (oversized !== undefined) {
        const body = "PRIVATE_RESULT_MARKER".padEnd(MAX_PAYLOAD_BYTES + 4000, "x");
        const payloads = {
          tool_result: { toolCallId: "real-public-tool", status: "succeeded", output: body, truncated: false },
          tool_use: { toolCallId: "write-call", name: "write_file", arguments: { content: body } },
          subagent_update: { subagentId: "member", taskId: "task", status: "completed", result: body },
        };
        const envelope = { protocolVersion: "0.0", eventId: "oversized-event", sequence: 3, timestamp: at, sessionId, turnId, attemptId: "attempt-1",
          kind: oversized, producerId: "loop", producerSequence: 3, payload: payloads[oversized] };
        assert.deepEqual(parseEnvelope(envelope), { ok: false, code: "payload_too_large" });
        assert.ok((await store.append({ type: "envelope", sessionId, turnId, at, payload: { envelope } })).ok);
      }
    } finally { await store.release(); }

    return { sessionId, turnId, filename: sessionPath(ctx.homeDir, ctx.env, sessionId), address: sessionContentAddress({ sessionId, journalSequence: 2 }) };
  };

  return { ctx, workspaceId, enabled: () => true, journal };
}

test("one invalid public envelope is visible as unavailable navigation while healthy sessions remain readable", async t => {
  const f = fixture(t), bad = await f.journal("bad-public", "tool_result"), good = await f.journal("healthy");
  const original = readFileSync(bad.filename), source = createCentralRuntimeMaterials(f);
  const snapshot = await source.snapshot(f.ctx.cwd, signal);

  assert.ok(JSON.stringify(snapshot.materials).includes("HEALTHY_ORIGINAL_REQUIREMENT"));
  const diagnostic = snapshot.materials.find(material => material.text.includes('"status":"unavailable"'));

  assert.ok(diagnostic, "automatic discovery reports the rejected original instead of silently dropping it");
  assert.equal(isCentralUnreadNavigationMaterial(diagnostic), true);
  assert.deepEqual(diagnostic.sourceRefs, [], "the diagnostic delivers no original source body");
  const failure = JSON.parse(diagnostic.text);

  assert.equal(failure.sessionId, "bad-public");
  assert.equal(failure.journalSequence, 3);
  assert.equal(failure.reason, "content_source_envelope_invalid");
  assert.equal(failure.validationCode, "payload_too_large");
  assert.equal(JSON.stringify(snapshot).includes("PRIVATE_RESULT_MARKER"), false);
  const failurePage = await source.pageReader.read(diagnostic.ref, signal, 0, 4096);
  assert.ok(failurePage.ok);
  assert.equal(failurePage.value.text, diagnostic.text, "the advertised diagnostic remains readable as navigation");
  const read = await createRuntimeSessionMaterials(f).reader.readMaterial(bad.address, signal);

  assert.deepEqual(read, { ok: false, reason: "content_source_envelope_invalid" });
  const page = await source.pageReader.read(good.address, signal, 0, 4096);
  assert.ok(page.ok);
  assert.equal(page.value.text, "HEALTHY_ORIGINAL_REQUIREMENT");
  const later = await source.snapshot(f.ctx.cwd, signal, { subjects: [], sourceRefs: [diagnostic.ref] });

  assert.equal(later.materials.some(material => material.ref === diagnostic.ref), false, "an unchanged diagnostic does not keep waking the central loop");
  assert.deepEqual(readFileSync(bad.filename), original, "original invalid records are retained byte for byte");
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(source.snapshot(f.ctx.cwd, cancelled.signal), /cancelled/u);
});

test("large native tool input and subagent updates preserve the original session evidence", async t => {
  const f = fixture(t), command = await f.journal("large-command", "tool_use"), member = await f.journal("large-member", "subagent_update");
  const reader = createRuntimeSessionMaterials(f).reader;

  for (const journal of [command, member]) {
    const original = readFileSync(journal.filename);
    const read = await reader.readMaterial(journal.address, signal);
    assert.ok(read.ok, JSON.stringify(read));
    assert.equal(read.value.text, "HEALTHY_ORIGINAL_REQUIREMENT");

    const runtime = createNormalTaskContentRuntime({ boardRoot: path.join(f.ctx.homeDir, "board"), scope: f.ctx.cwd,
      domain: "collaboration", session: createNdjsonSessionStore({ path: journal.filename }), sessionId: journal.sessionId,
      turnId: journal.turnId, enabled: f.enabled, now: f.ctx.now });
    const prepared = await runtime.prepare({}, signal);
    assert.ok(prepared.ok, JSON.stringify(prepared));
    assert.deepEqual(readFileSync(journal.filename), original);
  }

  const commandAddress = sessionContentAddress({ sessionId: "large-command", journalSequence: 3 });
  const toolPage = await reader.readMaterial(commandAddress, signal, 0, 8192);
  assert.ok(toolPage.ok, JSON.stringify(toolPage));
  assert.ok(toolPage.value.text.includes("PRIVATE_RESULT_MARKER"));
  assert.ok(toolPage.value.totalChars > toolPage.value.end, "the complete journal input remains paged");

  const memberAddress = sessionContentAddress({ sessionId: "large-member", journalSequence: 3 });
  const memberPage = await reader.readMaterial(memberAddress, signal);
  assert.equal(memberPage.ok, false, "native member updates have no public source role");
});
