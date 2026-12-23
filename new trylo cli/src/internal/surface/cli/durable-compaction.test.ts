import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { createFakePermission } from "../../loop/fakes.js";
import type { Transcript } from "../../protocol/transcript.js";
import type { SessionPort } from "../../ports/session.js";
import { executeTurn, isTurnFailure, type TurnHostInput } from "./host.js";

for (const failure of ["read", "window", "append"] as const) {
  test("live compaction " + failure + " failure degrades to a warning without discarding the completed turn", async () => {
    const root = mkdtempSync(join(os.tmpdir(), "trylo-compact-failure-"));
    const store = createNdjsonSessionStore({ path: join(root, "s.ndjson") });
    const output: string[] = [];
    let reached = false;
    const session: SessionPort = {
      ...store,

      async readRecords() {
        reached = true;
        if (failure === "read") return { ok: false, code: "checksum_mismatch", detail: "injected" };
        if (failure === "window") return { ok: true, view: { records: [], tornTail: false } };
        return store.readRecords();
      },

      append: record => record.type === "compact" && failure === "append"
        ? Promise.resolve({ ok: false, code: "disk_full" }) : store.append(record),
    };
    const history: Transcript = [{ kind: "user", sequence: 0, text: "An earlier completed request." },
      { kind: "assistant_text", sequence: 1, blockId: "old", text: "Historical completed analysis. ".repeat(1000) }];
    const input: TurnHostInput = {
      text: "write and read back ".repeat(100), sessionId: "s", turnId: "t", correlationId: "c",
      workspaceRoot: root, workspaceId: "w", checkpointRoot: join(root, "undo"),
      providerId: "fixture-write", model: "m", endpoint: "", apiKey: undefined,
      permission: createFakePermission("approved"), format: "stream-json", session,
      contextTokenLimit: 4000, compactSummary: "extractive", resumeTranscript: history, sink: { stdout: line => output.push(line), stderr: line => output.push(line) }, now: () => 0,
    };

    try {
      await store.start({ sessionId: "s", createdAt: "1970-01-01T00:00:00Z",
        fingerprint: { schemaVersion: "1", workspaceId: "w", providerId: "fixture-write", model: "m", toolCatalogHash: "h" },
      });
      for (const item of history) assert.ok((await store.append({ type: "transcript_item", sessionId: "s", turnId: "old",
        at: "1970-01-01T00:00:00Z", payload: { ...item } })).ok);
      const result = await executeTurn(input);

      assert.equal(reached, true, "the real loop must author a window before injecting persistence failure");
      assert.equal(isTurnFailure(result), false, "the finished answer survives an unstored window");

      if (isTurnFailure(result)) return;

      const code = failure === "read" ? "checksum_mismatch" : failure === "window" ? "window_not_on_journal" : "disk_full";

      assert.equal(result.exitCode, 0);
      assert.ok(result.warnings.some(warning => warning.startsWith("session_append_failed:") && warning.includes(code)),
        "the unstored window is reported, never swallowed");
      assert.equal(output.some(line => line.includes('"type":"run_result"') && line.includes('"status":"completed"')), true);
    } finally {
      await store.release();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
