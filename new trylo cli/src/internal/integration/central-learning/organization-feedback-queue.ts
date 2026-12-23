import type { BoardState } from "../../learning/control/state.js";
import { assetAvailable } from "../../learning/agent/subsystems/tool/runtime/index.js";
import { decodeToolTaskFeedbackArtifact } from "../../learning/agent/subsystems/tool/domain/evolution/task-feedback.js";
import type { CentralRuntimeMaterial } from "../../learning/central/runtime/contracts.js";
import type { OrganizationFeedback, OrganizationProjection } from "../../learning/central/organization/contracts.js";
import { organizationFeedbackKey } from "../../learning/central/organization/retrieval.js";
import { projectOrganizationCosts } from "./organization-feedback-cost.js";
import { projectOrganizationNativeFeedbackChanges } from "./organization-feedback-changes.js";
import { projectOrganizationDomainFeedback } from "./organization-feedback-sources.js";
import { projectOrganizationExactFeedbackFrame } from "./organization-feedback-exact.js";
import { indexOrganizationDomainRows } from "./organization-feedback-domain.js";
import type { OrganizationDecisionRelationIndex } from "./organization-feedback-relations.js";
import { organizationFeedbackBackground, type OrganizationFeedbackRelation } from "./organization-feedback-views.js";

export interface OrganizationFeedbackSelection {
  readonly decisionRefs?: readonly string[]; readonly issueRefs?: readonly string[]; readonly sourceRefs?: readonly string[];
}

const unique = (refs: readonly string[]) => [...new Set(refs)];

/** Original native issue metadata is indexed once, independently of model query
 * truncation. Shared roots and same-issue membership remain background only. */
function issueReferences(board: BoardState, scope: string) {
  const refs = new Map<string, Set<string>>();
  const add = (ref: string | undefined, issueId: string) => {
    if (ref === undefined) return;
    const ids = refs.get(ref) ?? new Set();
    ids.add(issueId);
    refs.set(ref, ids);
  };
  const issues = (board.learningIssues ?? []).filter(issue => issue.scope === scope);

  for (const issue of issues) for (const ref of [issue.issueId, issue.grantId, issue.jobId]) add(ref, issue.issueId);

  const known = new Set(issues.map(issue => issue.issueId));

  for (const grant of board.centralLearningGrants ?? []) if (grant.scope === scope && known.has(grant.issueId)) {
    add(grant.grantId, grant.issueId);
    add(grant.jobId, grant.issueId);
  }

  return (values: readonly string[]) => unique(values.flatMap(ref => [...refs.get(ref) ?? []]));
}

type NativeChanges = ReturnType<typeof projectOrganizationNativeFeedbackChanges>;

/** Only the owner's scoped task assessments can supply an alias. A feedback
 * ID is version-local, so two different facts sharing an alias need their exact
 * revision. Arbitrary call IDs and evidence refs never identify a verdict. */
function selectedAssessments(board: BoardState, sources: ReadonlySet<string>, changes: NativeChanges) {
  const versions = new Map<string, string>(), selected = new Set<string>();
  const aliases = new Map<string, string | null>();
  const assets = new Map(board.assets.map(asset => [asset.versionId, asset]));
  const match = (name: string, fact: string) => {
    if (!sources.has(name)) return;
    const previous = aliases.get(name);
    aliases.set(name, previous === undefined || previous === fact ? fact : null);
  };

  for (const { domain, kind, factRef, revisionRef, unitRef } of changes) {
    if (domain !== "tool" || factRef !== revisionRef || kind !== "quality" && kind !== "correction") continue;
    const delivery = unitRef.startsWith("tool-assessment:delivery:") ? unitRef.slice("tool-assessment:".length) : undefined;
    if (!sources.has(factRef) && !sources.has(unitRef) && (delivery === undefined || !sources.has(delivery))) continue;

    const assessment = decodeToolTaskFeedbackArtifact(assets.get(factRef)?.content);
    if (assessment === undefined) continue;
    const { feedback } = assessment;
    versions.set(factRef, feedback.versionId);
    if (sources.has(factRef)) selected.add(factRef);
    match(unitRef, factRef);
    if (delivery === feedback.feedbackId && feedback.source === "verifier") match(delivery, factRef);
  }

  for (const fact of aliases.values()) if (fact !== null) selected.add(fact);
  return new Map([...selected].map(ref => [ref, versions.get(ref)!]));
}

/** Receipts locate additional issues, never a producer or selector. The active
 * agenda and a delayed verdict can name different issues in one wake. */
export function organizationFeedbackNavigation(board: BoardState, scope: string, workspaceId: string, selection: OrganizationFeedbackSelection) {
  const issuesFor = issueReferences(board, scope);
  const money = new Set((board.centralLearningBudgets ?? []).flatMap(budget => [budget.budgetId,
    ...(budget.accounting ?? []).map(reservation => reservation.reservationId)]));
  const sources = new Set((selection.sourceRefs ?? []).filter(ref => !money.has(ref)));
  const requestedIssues = new Set(issuesFor([...(selection.issueRefs ?? []), ...sources]));
  let changes: NativeChanges | undefined;
  const nativeChanges = () => changes ??= projectOrganizationNativeFeedbackChanges(board, { scope, workspaceId });
  const recovered = new Set<string>();
  const navigation = { issuesFor, sources, requestedIssues, recovered, nativeChanges };
  if (sources.size === 0 || !(board.learningIssues ?? []).some(issue => issue.scope === scope && !requestedIssues.has(issue.issueId)
    && issue.reports.some(row => "subsystem" in row.source && row.source.subsystem === "tool"))) return navigation;

  const receipts = new Map((board.toolUses ?? []).filter(use => use.workspaceId === workspaceId
    && (sources.has(use.useId) || sources.has(use.versionId))).map(use => [use.useId, use.versionId]));
  const hasAssessment = [...sources].some(ref => /^(?:tool-feedback|tool-assessment|tool-correction|delivery):/.test(ref));
  const assessments = hasAssessment ? selectedAssessments(board, sources, nativeChanges()) : new Map<string, string>();
  if (receipts.size === 0 && assessments.size === 0) return navigation;

  // The Tool owner verifies plan lineage, workspace, version and use hash.
  // Historical receipts may outlive withdrawal. They cannot reopen that asset.
  const versions = new Set([...receipts.values(), ...assessments.values()]);
  const available = new Set(board.assets.filter(asset => versions.has(asset.versionId) && asset.kind === "tool_package"
    && assetAvailable(board, asset)).map(asset => asset.versionId));
  if (available.size === 0) return navigation;

  for (const change of nativeChanges()) {
    if (change.domain !== "tool" || change.revisionRef !== change.factRef || requestedIssues.has(change.issueId)) continue;
    const version = change.kind === "adoption" ? receipts.get(change.factRef)
      : change.kind === "quality" ? assessments.get(change.factRef) : undefined;
    if (version === undefined || !available.has(version) || !change.sourceRefs.includes(version)) continue;
    if (issuesFor([change.issueId]).includes(change.issueId)) recovered.add(change.issueId);
  }

  for (const issueId of recovered) requestedIssues.add(issueId);
  return navigation;
}

/** Prepare a finite reconciliation queue, not a paged semantic agenda. Owners
 * read each original issue once; only actual source-unit relationships fan out. */
export function organizationFeedbackQueue(input: { readonly board: BoardState; readonly view: OrganizationProjection;
  readonly workspaceId: string; readonly selection: OrganizationFeedbackSelection; readonly relations: OrganizationDecisionRelationIndex;
  readonly navigation?: ReturnType<typeof organizationFeedbackNavigation>;
  readonly secrets?: readonly string[];
  readonly project: typeof projectOrganizationDomainFeedback; readonly check: () => void }) {
  const { board, view, selection, relations } = input;
  const explicit = new Set(selection.decisionRefs ?? []);
  const navigation = input.navigation ?? organizationFeedbackNavigation(board, view.scope, input.workspaceId, selection);
  const { issuesFor, sources, requestedIssues } = navigation;
  const safeReferences = new Map(view.decisions.map(({ value }) => {
    const relation = relations.byDecision.get(value.decisionRef);
    return [value.decisionRef, unique([...value.sourceRefs, ...value.issueRefs, ...value.stageRefs,
      ...(relation?.produced_by ?? []), ...(relation?.selected_by ?? []), ...(relation?.related_background ?? [])])] as const;
  }));
  // Historical aggregated progress may navigate background; it cannot enter the
  // producer/selector index or assert ownership of a sibling artifact.
  const progressRefs = new Map<string, Set<string>>();

  for (const row of view.feedback) if (row.value.result.kind === "progress") {
    const refs = progressRefs.get(row.value.decisionRef) ?? new Set<string>();
    for (const ref of [...row.value.sourceRefs, ...row.value.result.resultRefs]) refs.add(ref);
    progressRefs.set(row.value.decisionRef, refs);
  }

  const backgroundRefs = new Map(view.decisions.map(({ value }) => [value.decisionRef,
    unique([...(safeReferences.get(value.decisionRef) ?? []), ...(progressRefs.get(value.decisionRef) ?? [])])] as const));
  const byIssue = new Map(view.decisions.map(row => [row.value.decisionRef, issuesFor(backgroundRefs.get(row.value.decisionRef) ?? [])]));
  const selected = view.decisions.filter(row => explicit.has(row.value.decisionRef)
    || (backgroundRefs.get(row.value.decisionRef) ?? []).some(ref => sources.has(ref))
    || (byIssue.get(row.value.decisionRef) ?? []).some(issue => requestedIssues.has(issue)));
  const issueIds = unique([...requestedIssues, ...selected.flatMap(row => byIssue.get(row.value.decisionRef) ?? [])]).sort();
  const relevant = view.decisions.filter(row => selected.includes(row) || (byIssue.get(row.value.decisionRef) ?? []).some(issue => issueIds.includes(issue)))
    .sort((a, b) => a.sequence - b.sequence);
  const entries = new Map<string, { readonly feedback: OrganizationFeedback; readonly relation: OrganizationFeedbackRelation }>();
  const priorUnits = new Map<string, typeof view.feedback>();
  const unitKey = (feedback: OrganizationFeedback) => JSON.stringify([feedback.unitRef, feedback.result.kind]);

  for (const row of view.feedback) {
    const key = unitKey(row.value);
    priorUnits.set(key, [...priorUnits.get(key) ?? [], row]);
  }

  const background: CentralRuntimeMaterial[] = [], sourceRefs: string[] = [];
  const changes = issueIds.length === 0 ? [] : navigation.nativeChanges();

  for (const issueId of issueIds) {
    input.check();
    const decisions = relevant.filter(row => byIssue.get(row.value.decisionRef)?.includes(issueId));
    if (decisions.length === 0) continue;

    background.push(...organizationFeedbackBackground(issueId, decisions.map(row => row.value.decisionRef)));
    const nativeChanges = changes.filter(change => change.issueId === issueId);
    const original = input.project(board, { scope: view.scope, workspaceId: input.workspaceId, issueId, nativeChanges });
    const frame = projectOrganizationExactFeedbackFrame(original, nativeChanges);
    if (frame === undefined) continue;

    sourceRefs.push(frame.sourceRef);

    // A version's historical frame can contain other workspaces. Invocations
    // and assessments must match an exact unit verified by this workspace's owner.
    const scoped = { ...frame, records: frame.records.filter(row =>
      row.kind !== "tool_invocation" && row.kind !== "tool_task_assessment"
      || Array.isArray(row.nativeUnits) && row.nativeUnits.length > 0) };
    for (const unit of indexOrganizationDomainRows(scoped, { scope: view.scope,
      ...(input.secrets === undefined ? {} : { secrets: input.secrets }) })) {
      const previous = priorUnits.get(unitKey(unit.feedback)) ?? [];
      const owners = new Map<string, OrganizationFeedbackRelation>();

      for (const ref of unit.references) {
        const related = relations.byReference.get(ref);
        for (const decisionRef of related?.selected_by ?? []) if (!owners.has(decisionRef)) owners.set(decisionRef, "selected_by");
        for (const decisionRef of related?.produced_by ?? []) owners.set(decisionRef, "produced_by");
      }

      if (owners.size === 0) {
        // A legacy source-bound background fact needs one stable anchor, never
        // a fictitious producer or one duplicate sample per later decision.
        const existing = previous.find(row => decisions.some(decision => decision.value.decisionRef === row.value.decisionRef));
        const anchor = existing?.value.decisionRef ?? decisions.find(row => (safeReferences.get(row.value.decisionRef) ?? [])
          .some(ref => unit.references.includes(ref)))?.value.decisionRef ?? decisions[0]!.value.decisionRef;
        owners.set(anchor, "related_background");
      }

      // Existing legacy associations must follow the original unit's correction
      // too. Updating their head does not turn background into a producer, or
      // create a new association for every later same-issue thought.
      for (const row of previous) if (!owners.has(row.value.decisionRef)) owners.set(row.value.decisionRef, "related_background");

      for (const [decisionRef, relation] of owners) {
        const feedback = { ...unit.feedback, decisionRef };
        entries.set(organizationFeedbackKey(feedback), { feedback, relation });
      }
    }
  }

  for (const decision of relevant) for (const feedback of projectOrganizationCosts(board, view, decision, safeReferences)) {
    entries.set(organizationFeedbackKey(feedback), { feedback, relation: "related_background" });
  }

  return { entries: [...entries.values()], background, sourceRefs: unique(sourceRefs), decisions: relevant, safeReferences };
}
