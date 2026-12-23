import type { CentralLearningOpportunity } from "../../learning/central/runtime/contracts.js";
import type { CentralLearningAgentDomain as Domain, LearningIssue } from "../../learning/control/coordination-contract.js";
import { centralLearningRemaining, isTeamLearningIssueReport, learningDependencyResumable } from "../../learning/control/coordination-contract.js";
import { centralBudgetProjection } from "../../learning/control/central-budget-state.js";
import { canonicalJson } from "../../learning/control/hash.js";
import type { BoardState } from "../../learning/control/state.js";
import { centralResponseStratum } from "../../learning/control/decision/prediction-model.js";
import { centralPursuitFamilyKey } from "../../learning/control/decision/pursuit-prediction.js";
import { methodFocusedTarget } from "../../learning/agent/subsystems/method/adapters/index.js";
import { selectToolFocusedSource } from "../../learning/agent/subsystems/tool/runtime/central-source.js";
import { WORKFLOW_IMPROVEMENT_LIMITS } from "../../learning/agent/subsystems/workflow/runtime/improvement-contracts.js";
import { isContentDataSafe } from "../learning-content/content-confidentiality.js";
import { topicMeasurements } from "../learning-topics/measurement-source.js";
import { projectCentralEffectSupportFromBoard } from "../learning-allocation/effect-source.js";
import { centralResponseRegistrationsOf, type CentralResponseRegistration } from "../learning-allocation/response-registration.js";
import { readCentralPursuitObservations } from "../learning-allocation/pursuit-observations.js";
import { deliveryHints } from "./runtime-delivery-advice.js";
import { CENTRAL_PROPOSAL_DEFINITION } from "./candidates.js";
import { centralStageUnitId } from "./stage-unit.js";

/** A missing key means no mounted owner. No execution capability enters this projection. */
export type OpportunityNomination = readonly string[] | "unavailable" | undefined;

interface Inputs {
  readonly board: BoardState;
  readonly scope: string;
  readonly nominations: ReadonlyMap<Domain, OpportunityNomination>;
  readonly toolWorkspaceId?: string;
  readonly secrets?: readonly string[];
}

type Option = { readonly issue: LearningIssue; readonly domain: Domain; readonly sourceRef: string };
type Projection = ReturnType<typeof centralBudgetProjection>;
type Pursuit = ReturnType<typeof readCentralPursuitObservations>;

function withdrawn(issue: LearningIssue, hidden: ReadonlySet<string>) {
  return hidden.has(issue.issueId) || issue.reports.some(row => hidden.has(row.reportId)
    || row.evidenceRefs.some(ref => hidden.has(ref)) || ("taskId" in row.source && hidden.has(row.source.taskId))
    || ("subsystem" in row.source && hidden.has(row.source.versionId))
    || ("kind" in row.source && hidden.has(row.source.requestRef)));
}

// Paid-stage admission floors only. Tool's private prepare rejects below 128
// before packing. Neither floor includes the variable context or buys a call.
function paidFloor(domain: Domain): number | undefined {
  if (domain === "tool") return 128;
  if (domain === "workflow") return WORKFLOW_IMPROVEMENT_LIMITS.minProposalOutputTokens;
  return undefined;
}

type Check = { readonly wait: string } | { readonly condition: string };

function nativeCheck(input: Inputs, { issue, domain }: Option): Check {
  const nominated = input.nominations.get(domain);
  if (!input.nominations.has(domain) || nominated === "unavailable") return { wait: "source" };
  const missing = nominated !== undefined && !nominated.includes(issue.issueId);
  if (missing && domain !== "tool") return { wait: "nomination" };

  switch (domain) {
    case "tool": {
      if (input.toolWorkspaceId === undefined) return missing ? { wait: "nomination" } : { condition: "workspace?" };
      const source = selectToolFocusedSource(input.board, issue, input.toolWorkspaceId, input.scope);
      if (!source.ok || source.plan.fundingOrigin !== undefined) return { wait: "source" };
      const lifetime = input.board.centralLearningGrants?.find(row => row.grantId === source.grantId);
      if (issue.grantId !== lifetime?.grantId || lifetime && lifetime.issueId !== issue.issueId) return { wait: "grant" };
      if (source.job.state === "waiting_approval") return { wait: "approval" };
      if (source.job.state === "running") return { wait: "busy" };
      if (missing) return { wait: "nomination" };
      return { condition: source.job.state === "queued" && !source.job.breakerOpen ? "job" : "check job" };
    }
    case "prompt": return methodFocusedTarget(issue) === undefined ? { wait: "scope" } : { condition: "review" };
    case "collaboration": {
      const reports = issue.reports.filter(isTeamLearningIssueReport);
      const personal = reports.length > 0 && reports.every(row => row.source.memberId === "personal_agent");
      return { condition: personal ? "PA" : "team?" };
    }
    case "workflow": return { condition: "trace?" };
    case "skill": return { condition: "review?" };
  }
}

function start(input: Inputs, option: Option, pool: Projection): string {
  const { issue, domain } = option;
  const check = nativeCheck(input, option);
  if ("wait" in check) return `wait:${check.wait} cost?`;
  const grant = input.board.centralLearningGrants?.find(row => row.grantId === issue.grantId);
  const job = input.board.jobs.find(row => row.jobId === issue.jobId);
  if (issue.grantId && (!grant || grant.scope !== input.scope || grant.issueId !== issue.issueId
    || (grant.domain ?? "collaboration") !== domain || grant.status !== "open" || grant.budgetId !== pool?.budget.budgetId
    || issue.decision.kind !== "focused_learning" || grant.focusRevision !== issue.decision.revision
    || !job || job.jobId !== grant.jobId || job.breakerOpen)) return "check grant cost?";
  if (grant?.claim || job?.state === "running" || grant?.reservations.some(row => row.state === "reserved")) return "wait:busy cost?";
  const dependencies = input.board.learningDependencies?.filter(row => row.issueId === issue.issueId && row.grantId === issue.grantId);
  if (dependencies?.some(row => !learningDependencyResumable(row))) return "wait:dependency cost?";
  if (domain === "collaboration" && dependencies?.length) return "check local return cost?";
  if (job && job.state !== "queued") return "check job cost?";

  const floor = paidFloor(domain);
  const price = floor === undefined ? ">=1call+step t?" : `>=${floor}t+call+step`;
  const condition = issue.decision.kind === "unreviewed" ? "focus+" + check.condition : check.condition;
  if (!pool) return "wait:budget " + price;

  // One central thought precedes a paid stage. The current request carries
  // its live token balance. Other issues' commitments never become available.
  const own = grant && centralLearningRemaining(grant);
  const calls = Math.min(pool.available.calls - 1 + (own?.calls ?? 0), pool.available.steps - 1 + (own?.steps ?? 0));
  if (pool.status !== "available" || calls < 1 || pool.available.tokens + (own?.tokens ?? 0) < (floor ?? 1)) {
    return "wait:funds " + price;
  }
  return `${condition} ${price}${calls === 1 ? " at most 1" : ""}`;
}

function proposals(read: Pursuit, issue: LearningIssue, units: ReadonlyMap<string, string>, hidden: ReadonlySet<string>): string {
  if (read.status !== "ready") return "proposal?";
  const rows = read.observations.filter(row => (row.grantId === issue.grantId || units.get(row.unitId) === row.grantId)
    && row.unitId === centralStageUnitId(row.grantId, row.stageRef)
    && row.objective.criterion === "proposal_delivered" && row.objective.definitionRef === CENTRAL_PROPOSAL_DEFINITION
    && !hidden.has(row.grantId) && !hidden.has(row.unitId) && !hidden.has(row.stageRef) && !hidden.has(row.sourceRef) && !hidden.has(row.revisionRef));
  if (!rows.length) return "proposal n0";
  if (hidden.size && read.heads.some(head => hidden.has(head.factId)
    && rows.some(row => row.unitId === head.unitId))) return "proposal?";
  const families = new Set(rows.map(row => centralPursuitFamilyKey(row.scope, row.objective, row.conditionRef)));
  if (families.size !== 1 || new Set(rows.map(row => row.treatmentRef)).size !== 1
    || new Set(rows.map(row => row.objective.instanceId)).size !== rows.length) return "proposal mixed";
  const done = rows.filter(row => row.outcome !== "pending");
  const pending = rows.length - done.length;
  if (!done.length) return `proposal pending${pending}`;
  return `proposal ${done.filter(row => row.outcome === "qualified").length}/${done.length}${pending ? " pending" + pending : ""}`;
}

// Only compare registered contrasts in the same experiment, condition, unit,
// baseline and window. Different policies are alternatives, never pooled.
function contrast(row: CentralResponseRegistration) {
  const { target, window, protocol } = row;
  if (!protocol || window.comparison.kind === "unqualified") return undefined;
  return canonicalJson([target, window.comparison.kind, window.opportunity.baselineRef, window.opportunity.stage,
    window.measurementIds.length, window.opportunity.offer.reserve, window.opportunity.offer.maxPromptChars,
    protocol.conditionHash, protocol.experimentRef, protocol.experimentVersion, protocol.deltaBounds]);
}

// Without a current grant, only an explicit registration at this exact
// original issue digest establishes a link. Domain membership never does.
function matches({ window }: CentralResponseRegistration, option: Option) {
  const owner = window.opportunity.offer.owner;
  if (owner.plane !== "agent" || owner.domain !== option.domain) return false;
  // An explicit original digest takes precedence even if the same grant
  // survives a change of report. Do not attribute one window to two issues.
  return window.opportunity.sourceRef.startsWith("central-runtime-issue:")
    ? window.opportunity.sourceRef === option.sourceRef : window.grantId === option.issue.grantId;
}

type TaskEffect = { readonly text: string; readonly considerWaiting?: boolean };

function taskEffect(input: Inputs, group: readonly CentralResponseRegistration[], hidden: ReadonlySet<string>): TaskEffect {
  const first = group[0];
  if (!first) return { text: "task? n0" };
  const { target, protocol } = first;
  if (!protocol || new Set(group.map(row => centralResponseStratum(row.window.opportunity))).size !== 1
    || group.some(row => canonicalJson(row.protocol) !== canonicalJson(protocol))) return { text: "incomparable" };

  const support = projectCentralEffectSupportFromBoard({ board: input.board, target, measurementPolicy: protocol,
    windowIds: group.map(row => row.window.unitId) });
  const effect = support.status === "ready" ? support.effectSupport : null;
  if (!effect?.actualMeanSupport || effect.sourceRefs.some(ref => hidden.has(ref))) return { text: "task unavailable" };
  if (effect.pendingWindows) return { text: `task? n${effect.completeWindows}/${effect.population}`, considerWaiting: true };

  const mean = effect.actualMeanSupport[0];
  const name = target.estimand === "learning_policy_response" ? "policy" : "task";
  const delta = mean > 0 ? "+" + mean : String(mean);
  const label = `pair ${name}${delta} n${effect.population} ${target.utilityUnit}`;
  return /^[a-zA-Z0-9_.-]+$/.test(target.utilityUnit) && isContentDataSafe(label, input, input.secrets ?? [])
    ? { text: label, considerWaiting: mean <= 0 } : { text: "task unit?" };
}

function histories(input: Inputs, options: readonly Option[], hidden: ReadonlySet<string>) {
  const result = new Map<string, { task: TaskEffect; stage: string }>();
  if (options.length === 0) return result;

  const observed = readCentralPursuitObservations(input.board, input.scope);
  const natural = deliveryHints(input.board, input, new Set(options.filter(row => row.domain === "tool").map(row => row.issue.issueId)));
  const registered = centralResponseRegistrationsOf(input.board, input.scope);
  const rows = registered.status === "ready" ? registered.value.filter(row => options.some(option => matches(row, option))) : [];
  const keys = new Set(rows.map(contrast));
  const ids = rows.flatMap(row => row.window.measurementIds);
  const mixed = keys.size > 1 || keys.has(undefined) || ids.length !== new Set(ids).size;

  const revoked = new Set(hidden);
  if (hidden.size && rows.length) {
    // A withdrawn correction cannot expose the old value or its replacement.
    const revisions = topicMeasurements(input.board.rewardV2Facts ?? [], input.scope);
    for (const row of revisions.reverse()) {
      if (hidden.has(row.sourceRef)) revoked.add(row.id);
      if (row.supersedes && revoked.has(row.id)) revoked.add(row.supersedes);
    }
  }

  for (const option of options) {
    const group = rows.filter(row => matches(row, option));
    const withdrawnPair = group.some(({ factId, window }) => revoked.has(factId) || revoked.has(window.unitId)
      || revoked.has(window.grantId) || revoked.has(window.opportunity.sourceRef)
      || Object.values(window.comparison).some(value => revoked.has(value))
      || window.measurementIds.some(id => revoked.has(id)));
    const units = new Map((withdrawnPair ? [] : group).map(row => [row.window.unitId, row.window.grantId] as const));
    const task = registered.status !== "ready" || withdrawnPair ? { text: "task unavailable" }
      : group.length && mixed ? { text: "incomparable" } : taskEffect(input, group, hidden);
    const hint = natural.get(option.issue.issueId);
    // Observational advice only fills the absence of a registered contrast.
    // Never hide pending, withdrawn or incompatible experimental evidence.
    const show = hint && registered.status === "ready" && !group.length ? { text: hint } : task;
    result.set(option.issue.issueId, { task: show, stage: proposals(observed, option.issue, units, hidden) });
  }
  return result;
}

// Reuse the original claim warning's ASCII footprint. A new mandatory material
// could displace a source or wake the driver. Never truncate a number or unit.
function constraint(limit: number, check: string, task: TaskEffect, stage: string) {
  const base = `Claim. ${check} Board `;
  const full = `${base}${task.text} ${stage}`;
  const suggestion = task.considerWaiting ? [full + " wait?"] : [];
  return [...suggestion, full, base + task.text + " stage?", base + task.text + "...", base + "stats omitted",
    "Claim. Check owner. Cost and history unavailable."].find(line => line.length <= limit);
}

export function compareRuntimeOpportunities(input: Inputs, opportunities: readonly CentralLearningOpportunity[]) {
  if (!opportunities.length || !input.nominations.size) return [...opportunities];
  const { board, scope } = input;
  const hidden = new Set(board.tombstones.map(row => row.entityId));
  const root = board.centralLearningBudgets?.find(row => row.scope === scope);
  const pool = root && centralBudgetProjection(board, root.budgetId);
  const issues = new Map(board.learningIssues?.filter(row => row.scope === scope).map(row => [row.issueId, row]));
  const options = opportunities.flatMap(({ subject, sourceRef }) => {
    if (subject.plane !== "agent") return [];
    const issue = issues.get(subject.issueId);
    return issue && !hidden.has(sourceRef) && !withdrawn(issue, hidden) ? [{ issue, domain: subject.domain, sourceRef }] : [];
  });
  const active = new Map(options.map(option => [option.issue.issueId, option]));
  let history: ReturnType<typeof histories> | undefined;
  try { history = histories(input, options, hidden); }
  catch (error) {
    // The original decoder can reject opaque feedback in an otherwise valid
    // Board. Keep the options visible and withhold statistics from that prefix.
    if (!(error instanceof Error && error.message === "topic_measurement_corrupt")) throw error;
  }

  return opportunities.map(row => {
    const [decision, warning] = row.constraints;
    if (row.subject.plane !== "agent" || row.constraints.length !== 2 || decision === undefined || warning === undefined) return row;
    const option = active.get(row.subject.issueId);
    const stats = history?.get(row.subject.issueId);
    const check = option ? start(input, option, pool) : "wait:withdrawn cost?";
    const note = constraint(warning.length, check, stats?.task ?? { text: "task unavailable" }, stats?.stage ?? "proposal?");
    return note === undefined ? row : { ...row, constraints: [decision, note] };
  });
}
