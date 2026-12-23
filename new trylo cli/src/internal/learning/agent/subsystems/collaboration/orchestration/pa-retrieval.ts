import { isTeamLearningIssueReport, type LearningIssue } from "../../../../control/coordination-contract.js";
import { EXPERIENCE_CARD_MAX_CHARS, type PrepareExperienceInput } from "../experience/contracts.js";
import { isPrepareExperienceInput } from "../experience/parse.js";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A background worker's task is not a business assignment. Member task IDs belong to the member. */
function sourceTask(issue: LearningIssue, context: Record<string, unknown>, presented: string): string | undefined {
  const { objective, sourceTeam } = context;
  if (record(objective) && objective.schema === "collaboration-objective-view/v1" && objective.scope === issue.scope
    && objective.taskId === presented) return presented;

  const reports = issue.reports.filter(isTeamLearningIssueReport);
  if (record(sourceTeam) && sourceTeam.configurationBasis === "frozen_team_profile" && typeof sourceTeam.runId === "string"
    && reports.some(report => report.source.teamRunId === sourceTeam.runId)) return sourceTeam.runId;

  const tasks = new Set(reports.filter(report => report.source.memberId === "personal_agent").map(report => report.source.taskId));
  if (tasks.has(presented)) return presented;
  return tasks.size === 1 ? tasks.values().next().value : undefined;
}

/** Bind the learner's view and proposal check to one source. Never rewrite a submitted condition. */
export function personalAgentRetrieval(issue: LearningIssue, context: unknown): {
  readonly context: unknown; readonly pa?: PrepareExperienceInput;
} {
  if (!record(context) || !Array.isArray(context.owners)) return { context };
  const owners: unknown[] = [...context.owners];
  const index = owners.findIndex(entry => record(entry) && entry.ref === "personal_agent");
  const entry = owners[index];
  if (!record(entry) || !record(entry.retrievalContext)) return { context };

  const input: unknown = { owner: entry.owner, context: entry.retrievalContext, maxChars: EXPERIENCE_CARD_MAX_CHARS };
  if (!isPrepareExperienceInput(input) || input.owner.kind !== "personal_agent" || !input.context) return { context };
  const { useScope, ...other } = input.context;
  if (!useScope) return { context, pa: input };

  const taskId = sourceTask(issue, context, useScope.taskId);
  const retrievalContext = taskId === undefined ? other : { ...other, useScope: { workspaceId: issue.scope, taskId } };
  owners[index] = { ...entry, retrievalContext };
  return { context: { ...context, owners }, pa: { ...input, context: retrievalContext } };
}
