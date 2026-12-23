import { sessionOnlyInstruction, specifiesOrder, taskOnlyInstruction } from "../../learning/domains/user/instruction-scope.js";
import { memoryInstructionText } from "./memory-intent.js";
import type { PolicyDimension } from "../../learning/domains/user/contracts.js";
import { extractEvidence } from "../../learning/domains/user/evidence.js";
import { classifyUserSignal } from "../../learning/domains/user/evidence-grounding.js";
import { strongSignalOf, type JournalEvent, type StrongSignal } from "../../learning/domains/user/evidence-signal.js";
import { evaluateOutcome } from "../../learning/domains/user/outcome-evaluator.js";
import { prepareUserPolicy, type UserPolicySelection } from "../../learning/domains/user/prepare.js";
import type { StrongSignalKind, UserLearningPorts, UserLearningRecord } from "../../learning/domains/user/scheduler-ports.js";
import type { UserLearningVersion, UserPolicyFielding } from "../../learning/domains/user/learning-cycle-contract.js";
import { fingerprintScopeV2 } from "../../learning/domains/user/scope-v2.js";
import { sha256Hex } from "../../learning/domains/shared/hash.js";
import { deriveUserPolicy, type DerivedUserPolicy } from "./chain.js";
import { createUserFeedbackRecords, createUserFieldingRecords, readLatestScopeFielding,
  readLearnedUserPolicy, renderLearnedUserPolicies, selectLearnedUserPolicy } from "./learned-policy.js";
import { artifactPolicyFor, observeArtifactOrigin, relativeEditEventPath, type ArtifactLearningHost } from "./artifact-runtime.js";
import type { ArtifactOrigin } from "../../learning/domains/user/artifact-edit.js";
import { captureExplicitPolicy, selectExplicitPolicy } from "./runtime-explicit-policy.js";

export const USER_POLICY_RECEIPT_PREFIX = "user-policy:";

export type UserLearningRuntimeDeps = {
  readonly ports: UserLearningPorts;
  readonly userId: string;
  readonly workspaceId: string;
  readonly now: () => number;
  readonly warn: (message: string) => void;
  /** Explicit compatibility only. Production consumes completed peer-learning versions. */
  readonly policyMode?: "learned" | "legacy";
  readonly artifactHost?: ArtifactLearningHost;
  readonly mayApply?: (dimension: PolicyDimension) => boolean;
};

export type UserPolicySlotReceipt = {
  readonly ref: string;
  readonly versionId: string;
  readonly proposalId: string;
  readonly nicheId: string;
};

export type UserPolicyFieldingNotice = {
  readonly turnId: string;
  readonly attemptId: string;
  readonly beat: number;
  readonly receipts: readonly UserPolicySlotReceipt[];
};

export type UserPolicyInjection = {
  readonly text: string;
  readonly chars: number;
  readonly receipt?: UserPolicySlotReceipt;
};

export type UserLearningRuntime = {
  readonly capture: (event: JournalEvent) => void;
  readonly policyFor: (spentChars: number, request?: { readonly turnId: string; readonly beat: number }) => UserPolicyInjection | undefined;
  readonly reservePolicySlot?: (request: { readonly turnId: string; readonly beat: number }) =>
    { readonly injection: UserPolicyInjection; readonly sharedCeiling: number } | undefined;
  /** Only the execution owner's confirmed send callback creates an exposure. */
  readonly recordFielding?: (notice: UserPolicyFieldingNotice) => void;
  readonly finishTurn: () => void;
};

type FrozenPolicy =
  | { readonly kind: "legacy"; readonly policy: UserLearningVersion; readonly legacy: DerivedUserPolicy }
  | { readonly kind: "artifact"; readonly policy: UserLearningVersion }
  | { readonly kind: "explicit"; readonly policy: UserLearningVersion }
  | { readonly kind: "compiled"; readonly policy: UserLearningVersion };

type PreparedPolicy = { readonly selection: UserPolicySelection; readonly receipt: UserPolicySlotReceipt; readonly beat?: number };

type PolicyAllowance = { readonly state: "unasked" | "denied" }
  | { readonly state: "granted"; readonly totalChars: number; readonly chars: number };

type PendingFeedback = {
  readonly fielding: UserPolicyFielding;
  readonly eventId: string;
  readonly text: string;
  readonly signal: "steer" | "correction";
  readonly at: number;
  readonly sourceEvidenceId?: string;
};

type ActiveTurn = {
  readonly sessionId: string | undefined;
  readonly turnId: string | undefined;
  readonly taskText: string;
  collection: "enabled" | "disabled";
  override?: "current_instruction";
  sourceState: "available" | "unavailable";
  generation?: string | undefined;
  records: readonly UserLearningRecord[];
  frozen: FrozenPolicy | undefined;
  allowance: PolicyAllowance;
  readonly prepared: Map<string, PreparedPolicy>;
  readonly feedback: PendingFeedback[];
  artifactOrigin?: ArtifactOrigin | "ambiguous" | undefined;
  latestFielding: UserPolicyFielding | undefined;
};

/** Human evidence is collection-controlled; policy preparation and actual delivery
 * have separate boundaries. A learned version is frozen before this turn's input
 * is collected, so background learning cannot rewrite an in-flight request. */
export function createUserLearningRuntime(deps: UserLearningRuntimeDeps): UserLearningRuntime {
  let active: ActiveTurn | undefined;
  let warned = false;
  const scopeFingerprint = fingerprintScopeV2({ userId: deps.userId, workspaceId: deps.workspaceId });

  function report(reason: string): void {
    if (warned) return;
    warned = true;
    deps.warn(`user_learning_degraded:${reason}`);
  }

  function append(turn: ActiveTurn, records: readonly UserLearningRecord[]): boolean {
    if (records.length === 0) return true;
    if (turn.generation === undefined && deps.ports.ledger.isCurrent !== undefined) return false;
    const written = deps.ports.ledger.append(records, turn.generation);
    if (!written.ok) {
      turn.sourceState = "unavailable";
      turn.frozen = undefined;
      report(written.reason);
      return false;
    }
    if (written.appended === 0) return false;
    turn.records = [...turn.records, ...records];
    return true;
  }

  function begin(event: JournalEvent): ActiveTurn {
    const enabled = deps.ports.collection.capture({ turnId: event.turnId ?? "" });
    const taskText = enabled ? strongSignalOf(event)?.text ?? "" : "";
    const collection = enabled && !sessionOnlyInstruction(memoryInstructionText(taskText)) ? "enabled" : "disabled";
    const turn: ActiveTurn = { turnId: event.turnId, sessionId: event.sessionId, taskText, collection,
      sourceState: "unavailable", records: [], frozen: undefined, allowance: { state: "unasked" }, prepared: new Map(), feedback: [], latestFielding: undefined };

    if (collection === "disabled") return turn;

    const ledger = deps.ports.ledger;
    const read = deps.policyMode === "legacy" ? ledger.read() : (ledger.readOnline ?? ledger.read)();
    if (!read.ok) {
      report(read.reason);
      return turn;
    }

    turn.records = read.records;
    turn.generation = read.generation;

    // An unreadable row may be the policy's withdrawal. Keep collecting human
    // evidence, but do not interpret a partial prefix as a usable policy head.
    if (read.unreadable > 0) {
      report(`ledger_unreadable:${read.unreadable}`);
      return turn;
    }

    turn.sourceState = "available";
    turn.latestFielding = readLatestScopeFielding(read.records, scopeFingerprint, event.turnId);

    if (deps.policyMode !== "legacy") {
      const at = deps.now();
      const explicit = selectExplicitPolicy({ records: read.records, userId: deps.userId, workspaceId: deps.workspaceId,
        at, taskText: turn.taskText, scopeFingerprint });
      if (explicit.state === "apply") turn.frozen = { kind: "explicit", policy: explicit.policy };
      if (explicit.state === "uncovered" && deps.artifactHost !== undefined) {
        const policy = artifactPolicyFor({ records: read.records, scope: scopeFingerprint, surface: deps.artifactHost.surface,
          task: turn.taskText, at });
        if (policy !== undefined) turn.frozen = { kind: "artifact", policy };
      }
      if (explicit.state === "uncovered" && turn.frozen === undefined) {
        const learned = readLearnedUserPolicy({ records: read.records, userId: deps.userId, workspaceId: deps.workspaceId, now: at });
        if (learned.status === "ready") turn.frozen = { kind: "compiled", policy: learned.policy };
      }
    }

    return turn;
  }

  function capture(event: JournalEvent): void {
    if (event.kind === "turn_start") {
      // Replayed starts must not reset an override or flush prepared receipts.
      if (active !== undefined && event.turnId !== undefined && active.turnId === event.turnId && active.sessionId === event.sessionId) return;
      active = begin(event);
    }

    const turn = active;
    if (turn === undefined || turn.collection === "disabled") return;

    if (event.turnId !== undefined && event.turnId !== turn.turnId
      || event.sessionId !== undefined && event.sessionId !== turn.sessionId) return;

    const artifact = deps.artifactHost;
    if (artifact !== undefined && turn.sourceState === "available") {
      if (event.kind === "file_write" && turn.artifactOrigin !== "ambiguous") {
        const previous = turn.artifactOrigin;
        if (relativeEditEventPath(event) === previous?.path) turn.artifactOrigin = undefined;
        const origin = observeArtifactOrigin({ host: artifact, event, taskText: turn.taskText,
          userId: deps.userId, workspaceId: deps.workspaceId, at: deps.now() });
        if (origin !== undefined) turn.artifactOrigin = previous !== undefined && previous.path !== origin.path ? "ambiguous" : origin;
      }
      if (event.kind === "terminal" && event.payload.reason === "completed" && turn.artifactOrigin !== undefined && turn.artifactOrigin !== "ambiguous") {
        const origin = turn.artifactOrigin;
        const content = artifact.readArtifact(origin.path);
        if (content !== undefined && sha256Hex(content) === origin.beforeHash) append(turn, [{ record: "artifact_origin", origin }]);
        turn.artifactOrigin = undefined;
      }
    }

    const signal = strongSignalOf(event);
    if (signal === undefined) return;

    if (signal.signal === "correction" && signal.text !== undefined) {
      const instruction = memoryInstructionText(signal.text);
      if (sessionOnlyInstruction(instruction)) {
        turn.collection = "disabled";
        return;
      }
      // Keep the frozen version for real in-flight receipts. Only later slots yield.
      if (specifiesOrder(instruction) || taskOnlyInstruction(instruction)) turn.override = "current_instruction";
    }

    const at = deps.now();
    const evidence = evidenceRecord(event, signal, at, deps.workspaceId);

    const explicit = deps.policyMode === "legacy" ? []
      : captureExplicitPolicy({ records: turn.records, evidence: evidence[0], latestFielding: turn.latestFielding,
        userId: deps.userId, workspaceId: deps.workspaceId, at });
    if (signal.signal === "correction" && explicit.length > 0) turn.override = "current_instruction";
    if (!append(turn, [...evidence, signalRecord(event, signal.signal, at), ...explicit])) return;

    if (turn.latestFielding !== undefined && signal.text !== undefined && (signal.signal === "steer" || signal.signal === "correction")) {
      const source = evidence.find(record => record.record === "evidence");
      turn.feedback.push({ fielding: turn.latestFielding, eventId: event.eventId, text: signal.text, signal: signal.signal,
        at, ...(source?.record === "evidence" ? { sourceEvidenceId: source.evidence.id } : {}) });
    }
  }

  function policyAllowance(turn: ActiveTurn): PolicyAllowance {
    if (turn.allowance.state !== "unasked") return turn.allowance;
    const budget = deps.ports.budget.allowance();
    const order = budget.available ? deps.ports.workOrder.grant({ turnId: turn.turnId ?? "", taskText: turn.taskText, scopeFingerprint }) : undefined;
    turn.allowance = order === undefined || budget.totalChars <= 0 || order.chars <= 0 ? { state: "denied" }
      : { state: "granted", totalChars: budget.totalChars, chars: order.chars };
    return turn.allowance;
  }

  function frozenFor(turn: ActiveTurn): FrozenPolicy | undefined {
    if (turn.sourceState === "unavailable") return undefined;

    if (turn.frozen !== undefined || deps.policyMode !== "legacy") return turn.frozen;

    const legacy = deriveUserPolicy({ records: turn.records, userId: deps.userId, workspaceId: deps.workspaceId, now: deps.now() });
    const policy: UserLearningVersion = { schemaVersion: 1, versionId: `legacy-user-policy:${legacy.bundleChecksum}`,
      questionRef: "legacy-user-policy", sourcePrefixRef: `legacy-user-policy:${legacy.bundleChecksum}`, scopeFingerprint,
      evidenceIds: legacy.evidence.map(item => item.id), eligibility: [], conclusions: [], models: legacy.models,
      policies: legacy.rules.map(rule => ({ rule, includeTerms: [], excludeTerms: [], applicability: "legacy dimension match" })),
      bundleChecksum: legacy.bundleChecksum, at: deps.now() };

    turn.frozen = { kind: "legacy", policy, legacy };

    return turn.frozen;
  }

  function policyFor(spentChars: number, request?: { readonly turnId: string; readonly beat: number }): UserPolicyInjection | undefined {
    const turn = active;
    if (turn === undefined || turn.collection === "disabled" || turn.override !== undefined || request !== undefined && request.turnId !== turn.turnId) return undefined;

    const allowance = policyAllowance(turn);
    if (allowance.state !== "granted") return undefined;

    const budgetChars = Math.min(allowance.totalChars - Math.max(0, spentChars), allowance.chars);
    if (budgetChars <= 0) return undefined;

    if (turn.generation !== undefined && deps.ports.ledger.isCurrent?.(turn.generation) === false) {
      report("ledger_generation_changed");
      return undefined;
    }
    const frozen = frozenFor(turn);
    if (frozen === undefined) return undefined;

    const paused = new Set(turn.records.flatMap(row => row.record === "policy_feedback"
      && row.feedback.disposition === "pause" && row.feedback.scopeFingerprint === scopeFingerprint ? row.feedback.ruleIds : []));
    const selected = {
      ...frozen.policy,
      policies: frozen.policy.policies.filter(item => !paused.has(item.rule.id) && (deps.mayApply?.(item.rule.domain) ?? true)),
    };
    const selection = (frozen.kind === "explicit" || frozen.kind === "artifact") ? renderLearnedUserPolicies(selected.policies, budgetChars)
      : frozen.kind === "compiled" ? selectLearnedUserPolicy(selected, turn.taskText, budgetChars)
      : prepareUserPolicy({ rules: frozen.legacy.rules, models: frozen.legacy.models, scopeFingerprint, taskText: turn.taskText, budgetChars });
    if (selection.segment === undefined) return undefined;

    const ref = `${USER_POLICY_RECEIPT_PREFIX}${sha256Hex(JSON.stringify([turn.turnId, request?.beat, frozen.policy.versionId, selection.adoptedRuleIds])).slice(0, 24)}`;
    const receipt: UserPolicySlotReceipt = { ref, versionId: frozen.policy.versionId, proposalId: frozen.policy.questionRef, nicheId: scopeFingerprint };

    turn.prepared.set(ref, { selection, receipt, ...(request === undefined ? {} : { beat: request.beat }) });

    return { text: selection.segment, chars: selection.chars, receipt };
  }

  function recordFielding(notice: UserPolicyFieldingNotice): void {
    const turn = active;
    if (turn === undefined || turn.collection === "disabled" || turn.turnId !== notice.turnId || turn.frozen === undefined) return;

    for (const receipt of notice.receipts) {
      const prepared = turn.prepared.get(receipt.ref);
      if (prepared === undefined || prepared.receipt.versionId !== receipt.versionId || prepared.beat !== undefined && prepared.beat !== notice.beat) continue;

      const records = createUserFieldingRecords({ policy: turn.frozen.policy, selectedRuleIds: prepared.selection.adoptedRuleIds,
        turnId: notice.turnId, attemptId: notice.attemptId, beat: notice.beat, at: deps.now(),
        ...(deps.artifactHost?.conversationId === undefined ? {} : { recipient: {
          conversationId: deps.artifactHost.conversationId, surface: deps.artifactHost.surface,
        } }) });
      const fielding = records.find(record => record.record === "policy_fielding");
      if (fielding?.record !== "policy_fielding" || turn.records.some(record => record.record === "policy_fielding" && record.fielding.receiptId === fielding.fielding.receiptId)) continue;

      const legacyReceipts = legacyReceiptsFor(turn.frozen, fielding.fielding.ruleIds, turn.records);
      if (!append(turn, [...records, ...legacyReceipts, { record: "policy", adopted: true, ruleIds: fielding.fielding.ruleIds,
        matched: prepared.selection.adoptedRuleIds.length + prepared.selection.droppedRuleIds.length, chars: prepared.selection.chars,
        scopeFingerprint, bundleChecksum: turn.frozen.policy.bundleChecksum, turnId: notice.turnId, at: deps.now() }])) continue;

      turn.latestFielding = fielding.fielding;
    }
  }

  function finishTurn(): void {
    const turn = active;
    if (turn !== undefined && turn.collection === "enabled") {
      for (const feedback of turn.feedback) {
        append(turn, createUserFeedbackRecords({ records: turn.records, ...feedback }));
        const legacy = turn.frozen?.kind === "legacy" ? turn.frozen.legacy : undefined;
        if (legacy === undefined || turn.frozen?.policy.versionId !== feedback.fielding.versionId) continue;

        const commitmentIds = [...new Set(legacy.rules.filter(rule => feedback.fielding.ruleIds.includes(rule.id)).flatMap(rule => rule.sourceCommitmentIds))];
        const outcome = evaluateOutcome({ commitmentIds, events: [{ kind: feedback.signal === "correction" ? "correction" : "feedback_text", text: feedback.text }],
          traceId: feedback.fielding.receiptId, now: feedback.at });

        append(turn, outcome.observations.map(observation => ({ record: "observation" as const, observation })));
      }
    }

    active = undefined;
  }

  return {
    capture, policyFor, recordFielding, finishTurn,
    ...(deps.policyMode === "legacy" ? {} : {
      reservePolicySlot(request: { readonly turnId: string; readonly beat: number }) {
        const injection = policyFor(0, request);
        return injection !== undefined && active?.allowance.state === "granted"
          ? { injection, sharedCeiling: active.allowance.totalChars } : undefined;
      },
    }),
  };
}

function legacyReceiptsFor(frozen: FrozenPolicy, ruleIds: readonly string[], records: readonly UserLearningRecord[]): UserLearningRecord[] {
  if (frozen.kind !== "legacy") return [];
  const commitments = new Set(frozen.legacy.rules.filter(rule => ruleIds.includes(rule.id)).flatMap(rule => rule.sourceCommitmentIds));
  return frozen.legacy.newReceipts.filter(receipt => commitments.has(receipt.commitmentId)
    && !records.some(record => record.record === "receipt" && record.receipt.id === receipt.id))
    .map(receipt => ({ record: "receipt", receipt }));
}

function evidenceRecord(event: JournalEvent, signal: StrongSignal, at: number, workspaceId: string): readonly UserLearningRecord[] {
  if (signal.text === undefined || event.sessionId === undefined) return [];

  const eventKind = signal.signal === "correction" ? "correction" : "explicit_statement";
  const grounding = classifyUserSignal(signal.text, eventKind);
  const evidence = extractEvidence({ text: signal.text, eventKind, source: { sessionId: event.sessionId,
    ...(event.turnId === undefined ? {} : { turnId: event.turnId }), workspaceId },
    informedness: event.kind === "turn_start" ? "pre_task" : "in_task", durability: grounding.durability,
    signalKind: grounding.signalKind, now: at });

  return evidence === null ? [] : [{ record: "evidence", evidence }];
}

function signalRecord(event: JournalEvent, signal: StrongSignalKind, at: number): UserLearningRecord {
  return { record: "signal", signal, eventId: event.eventId, ...(event.sessionId === undefined ? {} : { sessionId: event.sessionId }),
    ...(event.turnId === undefined ? {} : { turnId: event.turnId }), at };
}
