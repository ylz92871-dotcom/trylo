import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { createProcessContext } from "../../../cmd/trylo/main.js";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { sessionContentAddress } from "../../integration/learning-content/sources/session-address.js";
import { contentHashOf } from "../../learning/control/hash.js";
import type { JsonObject } from "../../protocol/envelope.js";
import { testScratchPath } from "../../testing/scratch.js";
import { createToolResearchSourceAccess } from "./tool-research-wiring.js";
import { sessionPath } from "./session-paths.js";
import { workspaceIdentity } from "./workspace-identity.js";

const at = "2026-12-03T01:00:00.000Z", reportAt = "2026-12-03T01:00:01.000Z", late = "2026-12-03T01:00:02.000Z";
const secret = "fixture-secret-used-only-by-this-test-7432", signal = new AbortController().signal;

function fixture(t: TestContext) {
  const root = mkdtempSync(testScratchPath("tool-task-file-inputs-"));
  const owned = createProcessContext();
  const ctx = { ...owned, homeDir: root, cwd: path.join(root, "workspace"), env: { TRYLO_HOME: path.join(root, "profile") },
    stdout() {}, stderr() {} };
  mkdirSync(ctx.cwd);
  const workspaceId = workspaceIdentity(ctx.cwd);
  const sourceAccess = createToolResearchSourceAccess({ ctx, workspaceId, enabled: () => true, secrets: [secret] });
  const stores: ReturnType<typeof createNdjsonSessionStore>[] = [];
  const open = async (sessionId: string, nativeWorkspace = workspaceId) => {
    const store = createNdjsonSessionStore({ path: sessionPath(ctx.homeDir, ctx.env, sessionId) });
    assert.ok((await store.start({ sessionId, createdAt: at, fingerprint: { schemaVersion: "1", workspaceId: nativeWorkspace,
      providerId: "local", model: "local", toolCatalogHash: "catalog" } })).ok);
    stores.push(store);
    return { store, sessionId };
  };
  t.after(async () => {
    for (const store of stores) await store.release();
    owned.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { open, sourceAccess, root, workspace: ctx.cwd };
}

type Session = Awaited<ReturnType<ReturnType<typeof fixture>["open"]>>;

async function turn(session: Session, turnId: string, task: string, learningOnly = false) {
  const { store, sessionId } = session;
  assert.ok((await store.append({ type: "turn_start", sessionId, turnId, at, payload: { userSourceAvailable: !learningOnly } })).ok);
  assert.ok((await store.append({ type: "turn_input", sessionId, turnId, at, payload: { text: task } })).ok);
  let next = 0;

  return {
    anchor: { turnId, contentHash: contentHashOf(task), createdAt: reportAt },
    async read(toolCallId: string, input: { readonly path: string; readonly text: string; readonly output?: string;
      readonly at?: string; readonly callAt?: string; readonly name?: string; readonly result?: JsonObject; readonly transcriptTruncated?: boolean }) {
      const recordedAt = input.at ?? at, name = input.name ?? "read_file", output = input.output ?? input.text;
      assert.ok((await store.append({ type: "transcript_item", sessionId, turnId, at: input.callAt ?? recordedAt,
        payload: { kind: "tool_call", sequence: next++, toolCallId, name, arguments: { path: input.path } } })).ok);
      const transcript = await store.append({ type: "transcript_item", sessionId, turnId, at: recordedAt,
        payload: { kind: "tool_result", sequence: next++, toolCallId, name, output, outcome: "succeeded", truncated: input.transcriptTruncated ?? false } });
      assert.ok(transcript.ok);

      const sequence = next++;
      const receipt = await store.append({ type: "envelope", sessionId, turnId, at: recordedAt, payload: { envelope: {
        protocolVersion: "0.0", producerId: "loop", producerSequence: sequence, eventId: `event-${toolCallId}`, sequence,
        timestamp: recordedAt, sessionId, turnId, attemptId: "original-request", kind: "tool_result", payload: {
          toolCallId, status: "succeeded", output, truncated: false, value: { path: input.path, content: input.text,
            startLine: 1, endLine: 1, totalLines: 1, truncatedBytes: false, truncatedLines: false, ...input.result },
        },
      } } });
      assert.ok(receipt.ok);
      return { transcript: transcript.sequence, receipt: receipt.sequence };
    },
  };
}

test("the scoped original reads yield exact source bytes and locators before the native plan was created", async t => {
  const { open, sourceAccess } = fixture(t), session = await open("original-task");
  const origin = await turn(session, "turn-original", "Read requested.json and use it as raw calculation input");
  const requested = { path: "requested.json", text: '[{"amount":7}]\n' };
  const markers = await origin.read("requested", requested);
  const displayed = { path: "second.csv", text: "7,2", output: "a display header\n7,2\nlocal rules" };
  await origin.read("displayed", displayed);
  const duplicate = await origin.read("duplicate", displayed);
  await origin.read("later", { path: "late.json", text: "[false]", callAt: at, at: late });
  await origin.read("missing-end", { path: "partial.json", text: "part", result: { totalLines: 2, nextOffset: 1 } });
  await origin.read("truncated-output", { path: "truncated.json", text: "[99]", transcriptTruncated: true });
  await origin.read("other-tool", { path: "write.json", name: "write_file", text: "[100]" });
  await origin.read("secret-text", { path: "text.json", text: secret });
  await origin.read("secret-path", { path: `${secret}.json`, text: "[1]" });
  await origin.read("wrong-receipt-path", { path: "matched.json", text: "[4]", result: { path: "wrong.json" } });

  const foreign = await open("foreign-task", "foreign-workspace");
  const foreignTurn = await turn(foreign, origin.anchor.turnId, "Read requested.json and use it as raw calculation input");
  await foreignTurn.read("foreign", { path: "requested.json", text: "[999]" });

  const values = await sourceAccess.readTaskFileInputs(origin.anchor, signal);
  assert.deepEqual(values.map(({ toolCallId, path, contentHash, text }) => ({ toolCallId, path, contentHash, text })), [
    { toolCallId: "requested", ...requested, contentHash: contentHashOf(requested.text) },
    { toolCallId: "duplicate", path: displayed.path, text: displayed.text, contentHash: contentHashOf(displayed.text) },
  ]);
  assert.equal(values[0]?.sourceRef, sessionContentAddress({ sessionId: session.sessionId, turnId: origin.anchor.turnId,
    journalSequence: markers.transcript }));
  assert.equal(values[1]?.sourceRef, sessionContentAddress({ sessionId: session.sessionId, turnId: origin.anchor.turnId,
    journalSequence: duplicate.receipt }));
  assert.deepEqual(await sourceAccess.readTaskFileInputs({ ...origin.anchor, contentHash: contentHashOf("Different user source") }, signal), []);
});

test("the same scoped reader refreshes for a second original turn and ignores learning-only turns", async t => {
  const { open, sourceAccess } = fixture(t), session = await open("open-original-session");
  const first = await turn(session, "first-turn", "Read the first source");
  await first.read("first", { path: "first.json", text: "[1]" });
  assert.deepEqual((await sourceAccess.readTaskFileInputs(first.anchor, signal)).map(row => row.text), ["[1]"]);

  const second = await turn(session, "second-turn", "Read the second source");
  await second.read("second", { path: "second.json", text: "[2]" });
  assert.deepEqual((await sourceAccess.readTaskFileInputs(second.anchor, signal)).map(row => row.text), ["[2]"]);

  const hidden = await turn(session, "learning-turn", "Read a learning-only source", true);
  await hidden.read("hidden", { path: "hidden.json", text: "[3]" });
  assert.deepEqual(await sourceAccess.readTaskFileInputs(hidden.anchor, signal), []);
});

test("an ambiguous original task has no file-input projection", async t => {
  const { open, sourceAccess } = fixture(t);
  const first = await turn(await open("first-session"), "colliding-turn", "Read the source");
  await first.read("first", { path: "one.json", text: "[1]" });
  const second = await turn(await open("second-session"), first.anchor.turnId, "Read the source");
  await second.read("second", { path: "two.json", text: "[2]" });
  assert.deepEqual(await sourceAccess.readTaskFileInputs(first.anchor, signal), []);
});

test("only same-workspace historical reads can contribute file inputs", async t => {
  const { open, root, sourceAccess, workspace } = fixture(t), session = await open("historical-paths");
  const origin = await turn(session, "historic-read-turn", "Read own.json and retained.json within the workspace");
  const outside = path.join(root, "other-workspace");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "fixture.json"), "[9]");
  symlinkSync(outside, path.join(workspace, "redirect"), "junction");
  const inside = path.join(workspace, "own.json");
  writeFileSync(inside, "[3]");

  await origin.read("relative", { path: "retained.json", text: "[1]" });
  await origin.read("absolute-inside", { path: inside, text: "[3]" });
  await origin.read("absolute-outside", { path: path.join(outside, "fixture.json"), text: "[9]" });
  await origin.read("forward-slash-outside", { path: "D:/elsewhere/private-fixture.json", text: "[9]" });
  await origin.read("posix-outside", { path: "/opt/private-fixture.json", text: "[9]" });
  await origin.read("parent-escape", { path: "../private-fixture.json", text: "[9]" });
  await origin.read("mixed-separators", { path: "..\\private-fixture.json", text: "[9]" });
  await origin.read("drive-relative", { path: "C:private-fixture.json", text: "[9]" });
  await origin.read("external-junction", { path: "redirect/fixture.json", text: "[9]" });
  await origin.read("missing-behind-junction", { path: "redirect/gone/deleted.json", text: "[9]" });

  const values = await sourceAccess.readTaskFileInputs(origin.anchor, signal);
  assert.deepEqual(values.map(({ path, text }) => ({ path, text })), [
    { path: "own.json", text: "[3]" },
    { path: "retained.json", text: "[1]" },
  ]);
});

test("opaque values under exact JSON credential properties stay out of learning inputs", async t => {
  const { open, sourceAccess } = fixture(t), session = await open("structured-privacy");
  const origin = await turn(session, "credential-read-turn", "Read business.json");
  const business = '{"records":[{"token_count":3,"password_reset":false,"password":"","api_key":null,"quantity":0}]}';
  await origin.read("business", { path: "business.json", text: business });
  await origin.read("api-key", { path: "credential.json", text: '{"nested":{"api_key":"opaque-fixture-example"}}' });
  await origin.read("password", { path: "settings.json", text: String.raw`{"rows":[{"\u0070assword":"opaque-fixture-example"}]}` });
  await origin.read("token", { path: "token.json", text: '\uFEFF{"token":"opaque-fixture-example"}' });

  const values = await sourceAccess.readTaskFileInputs(origin.anchor, signal);
  assert.deepEqual(values.map(({ path, text }) => ({ path, text })), [{ path: "business.json", text: business }]);
});
