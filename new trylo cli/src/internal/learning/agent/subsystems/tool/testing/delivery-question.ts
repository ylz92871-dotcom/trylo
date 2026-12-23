import assert from "node:assert/strict";
import { withBoardWriter } from "../../../../../adapters/learning-store/file-event-store.js";
import { contentHashOf } from "../../../../control/hash.js";
import { productionTestTime } from "./production-fixtures.js";
import { enqueueToolLearningPlan } from "../runtime/pipeline-queue.js";
import { ensureCentralLearningBudget } from "../../../../../integration/central-learning/budget.js";
import { centralResearchRequestRef } from "../../../../../integration/central-learning/research-intake-common.js";
import { createCentralRuntimeAgentExecution } from "../../../../../integration/central-learning/runtime-agent-execution.js";
import { nominateToolLearningSource } from "../runtime/learning-funding.js";
import { savePipelineAsset } from "../runtime/pipeline-assets.js";
import { resultVersionId } from "../domain/evolution/pipeline.js";
import type { CentralRuntimeSnapshot } from "../../../../central/runtime/contracts.js";
import { emptyCentralRuntimeState } from "../../../../central/runtime/records.js";
import { packCentralDeliberationContext } from "../../../../../integration/central-learning/deliberation-context.js";
import { createCentralLearningChangeView } from "../../../../../integration/central-learning/change-prompt.js";
import { centralSingleActionMessages } from "../../../../../integration/central-learning/change-single-action.js";

type Fixture = { readonly boardRoot: string; readonly workspaceId: string; readonly origin: string; readonly versionId: string };

// Controlled prior task, finished before the CLI turn. A result link does
// not establish production authorship or a measured effect.
async function finishResearch(fx: Fixture, jobId: string, relation: "target" | "linked") {
  await withBoardWriter(fx.boardRoot, async store => {
    const issuedAt = productionTestTime;
    assert.ok((await store.apply({ type: "start_job", jobId, commandId: "fixture:start", issuedAt })).ok);
    const content = { type: "tool_learning_result", schemaVersion: 1, jobId, attempt: 1, outcome: "succeeded",
      code: "fixture", occurredAt: issuedAt, search: { status: "complete", candidates: [], failures: [] },
      ...(relation === "linked" ? { candidateVersionId: fx.origin } : {}) };
    assert.ok((await savePipelineAsset(store, { versionId: resultVersionId(jobId, 1), kind: "workflow",
      content, scope: fx.workspaceId, source: "inferred", issuedAt })).ok);
    assert.ok((await store.apply({ type: "complete_job", jobId, next: "succeeded", commandId: "fixture:end", issuedAt })).ok);
  });
}

export async function originalQuestion(fx: Fixture, relation: "target" | "linked" = "linked") {
  const scope = "central:manifest", signal = new AbortController().signal;
  const subject = { plane: "central" as const, questionRef: "purpose:manifest" };
  const proposalKey = centralResearchRequestRef(scope, subject.questionRef, "tool");
  const plan = { type: "tool_learning_plan" as const, schemaVersion: 1 as const, scope: fx.workspaceId,
    capability: "manifest", ...(relation === "target" ? { targetVersionId: fx.versionId } : {}), createdAt: productionTestTime,
    trigger: { action: "central_research" as const, runId: `tool-research:${contentHashOf(proposalKey)}`,
      proposalKey, evidenceRefs: ["source:manifest"] } };
  const queued = await enqueueToolLearningPlan(fx.boardRoot, plan);
  assert.ok(queued.ok, JSON.stringify(queued));
  const nominated = await nominateToolLearningSource({ boardRoot: fx.boardRoot, scope: fx.workspaceId,
    centralScope: scope, now: () => Date.parse(productionTestTime) }, plan, signal);
  assert.ok(nominated.ok, JSON.stringify(nominated));
  await finishResearch(fx, queued.jobId, relation);

  const allowance = { schemaVersion: 2 as const, unit: "total_model_tokens" as const,
    maxTokens: 100000, maxCalls: 16, maxSteps: 16, maxPromptChars: 40000 };
  const options = { boardRoot: fx.boardRoot, scope, authorizationRef: "authorization:manifest",
    enabled: () => true, now: () => productionTestTime, toolWorkspaceId: fx.workspaceId };
  assert.ok((await ensureCentralLearningBudget({ ...options, allowance })).ok);
  return async (questionRef = subject.questionRef) => {
    const execution = createCentralRuntimeAgentExecution({ ...options, rootAllowance: allowance, ports: [],
      control: { decide: async () => assert.fail("consult cannot fund") } });
    const material = await execution.consult({ scope, subject: { ...subject, questionRef }, allowance, signal });
    const body = JSON.parse(material.text);
    assert.ok(!material.text.includes("snake_case"));
    return body.naturalDelivery?.[0];
  };
}

/** Controlled capacity, production material packing and public decision messages. */
export function deliveryWire(scope: string, snapshot: CentralRuntimeSnapshot) {
  const { boardSequence, materials, opportunities, sourceRefs } = snapshot;
  const limits = { tokens: 100000, calls: 16, steps: 16 }, budgetId = "budget:wire";
  const request = packCentralDeliberationContext({ schemaVersion: 1, scope, boardSequence, budgetId,
    configuration: { schemaVersion: 1, configurationRef: "config:wire", authorizationRef: "auth:wire",
      allowance: { schemaVersion: 2, unit: "total_model_tokens", maxTokens: 100000, maxCalls: 16, maxSteps: 16, maxPromptChars: 60000 } },
    resources: { budgetId, boardSequence, limits, occupied: { tokens: 0, calls: 0, steps: 0 }, available: limits,
      status: "available", holdReason: null },
    stateRef: "state:wire", state: emptyCentralRuntimeState(scope), materials, opportunities, organization: [],
    operation: { kind: "think", operationId: "operation:delivery", purpose: "Inspect delivery", expectedChange: "Decide next spend", sourceRefs },
  }, candidate => JSON.stringify(candidate).length <= 60000);
  const messages = centralSingleActionMessages(request, createCentralLearningChangeView(request, []));
  const page = messages.find(message => message.role === "user" && JSON.stringify(message.content).includes("central_learning_public_input"));
  assert.ok(page);
  return JSON.stringify(page.content);
}
