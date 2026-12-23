import assert from "node:assert/strict";
import { createCeilingBudgetPort, createFlagCollectionPort, createLocalWorkOrderPort } from "../../../learning/domains/user/scheduler-ports.js";
import { createFakePermission, createFakeProvider, createFakeTools, emptyProfileLoader } from "../../../loop/fakes.js";
import { runTurn } from "../../../loop/runner.js";
import type { ProviderPort, ProviderRequest } from "../../../ports/provider.js";
import { createFileLedgerPort } from "../ledger-file.js";
import { userLearningObserver } from "../observer.js";
import { composeLearningPorts } from "../port.js";
import { createUserLearningRuntime } from "../runtime.js";

export function openObserver(root: string, workspaceId = "alpha", warn: (message: string) => void = message => assert.fail(message)) {
  const ledger = createFileLedgerPort(root);
  const runtime = createUserLearningRuntime({
    ports: { ledger, collection: createFlagCollectionPort(true), budget: createCeilingBudgetPort(1200),
      workOrder: createLocalWorkOrderPort(true, 1200) },
    userId: "local-user", workspaceId, policyMode: "learned", now: () => 100, warn,
  });
  const records = () => {
    const read = ledger.read();
    assert.ok(read.ok);
    assert.equal(read.unreadable, 0);
    return read.records;
  };
  return { runtime, records };
}

// A controlled receiver orders fixed facts from the actual request only.
// Inspect the system segment independently so a compliant answer cannot hide a conflicting default.
function render(request: ProviderRequest) {
  const user = request.messages.filter(message => message.role === "user").at(-1)?.content ?? "";
  const policy = request.messages.find(message => message.role === "system" && message.content.includes("[user policy]"))?.content;
  const result = "结论：可交付。", evidence = "证据：三项验收均通过。", context = "背景：本周完成复验。";
  const risk = "风险：待确认。", done = "完成项：已交付。";
  if (policy?.includes("先列风险") || user.includes("风险放在最后")) {
    return { policy, delivery: user.includes("风险放在最后") ? done + risk : risk + done };
  }
  const delivery = user.includes("先列证据") ? evidence + result
    : policy?.includes("先给结论") ? result + evidence : context + result;
  return { policy, delivery };
}

export async function deliver(root: string, sessionId: string, turnId: string, text: string, workspaceId = "alpha") {
  const { runtime, records } = openObserver(root, workspaceId);
  const method = composeLearningPorts({ method: undefined, user: runtime });
  assert.ok(method);

  const requests: ProviderRequest[] = [];
  const provider: ProviderPort = {
    stream(request, signal) {
      requests.push(request);
      return createFakeProvider([[
        { type: "stream_start", providerId: "controlled", model: "fixture", warnings: [] },
        { type: "text_start", blockId: "answer" },
        { type: "text_delta", text: render(request).delivery, blockId: "answer" },
        { type: "text_end", blockId: "answer" },
        { type: "finish", reason: "stop", rawReason: "stop", requiresFollowUp: false },
      ]]).stream(request, signal);
    },
  };

  const result = await runTurn({ provider, tools: createFakeTools([], []), permission: createFakePermission("denied"),
    profile: emptyProfileLoader(), method }, { sessionId, turnId, correlationId: turnId, text, onEnvelope: userLearningObserver(runtime) });
  assert.equal(requests.length, 1);
  const request = requests[0]!;
  const { policy, delivery } = render(request);
  const output = result.transcript.flatMap(item => item.kind === "assistant_text" ? [item.text] : []).join("");
  assert.equal(output, delivery);
  const sent = records().flatMap(row => row.record === "policy_fielding" && row.fielding.turnId === turnId ? [row.fielding] : []);
  assert.equal(sent.length, policy === undefined ? 0 : 1);
  if (sent.length) assert.equal(sent[0]?.attemptId, request.attemptId);
  assert.equal(result.state.terminalReason, "completed");
  return { sessionId, turnId, workspaceId, text, policy, output, sent };
}
