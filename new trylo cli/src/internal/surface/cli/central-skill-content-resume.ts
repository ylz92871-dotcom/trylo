import { createBoardReader } from "../../adapters/learning-store/file-event-store.js";
import { createNdjsonSessionStore } from "../../adapters/session-store/ndjson.js";
import { contentStageRecords } from "../../integration/learning-content/staged-records.js";
import { validateSessionContentJournal } from "../../integration/learning-content/sources/session-decode.js";
import { canonicalJson, contentHashOf } from "../../learning/control/hash.js";
import type { SessionPort } from "../../ports/session.js";
import type { CliContext } from "./context.js";
import { listSessions, sessionsDir } from "./session-paths.js";

export interface CentralSkillContentSource {
  readonly session: Pick<SessionPort, "readRecords" | "append">;
  readonly sessionId: string;
  readonly turnId: string;
  readonly issueRevision: number;
}

/** Reuse only an applied stage from this explicit request's billed, finished
 * coordinator. The managed domain still rechecks current publication/admission. */
export async function recoverCentralSkillContentSource(ctx: CliContext, input: { readonly boardRoot: string; readonly scope: string;
  readonly budgetId: string; readonly issueId: string; readonly workspaceId: string; readonly learnRequest: string }, signal: AbortSignal):
  Promise<CentralSkillContentSource | undefined> {
  const loaded = await createBoardReader(input.boardRoot).load();
  if (!loaded.ok || signal.aborted) return undefined;

  const board = loaded.state, issue = board.learningIssues?.find(row => row.issueId === input.issueId && row.scope === input.scope);
  if (issue?.decision.kind !== "focused_learning") return undefined;

  const roots = board.centralLearningBudgets?.find(row => row.budgetId === input.budgetId && row.scope === input.scope)?.accounting ?? [];
  const stages = contentStageRecords(board.rewardV2Facts ?? [], input.scope, board.sequence);
  const entries = listSessions(ctx, sessionsDir(ctx.homeDir, ctx.env));
  const focus = canonicalJson(issue);

  for (const applied of [...stages].reverse()) {
    if (signal.aborted) return undefined;
    if (applied.body.kind !== "applied" || stages.some(row => row.body.kind === "reviewed" && row.body.applicationRef === applied.ref)) continue;

    const { sessionId, turnId, preparationRef } = applied.body;
    const prepared = stages.find(row => row.ref === preparationRef);
    if (prepared?.body.kind !== "prepared" || prepared.body.sessionId !== sessionId || prepared.body.turnId !== turnId
      || prepared.body.packet.domain !== "skill" || prepared.body.packet.focus === undefined || canonicalJson(prepared.body.packet.focus) !== focus
      || stages.some(row => row.body.kind === "prepared" && row.body.extendsStageRef === preparationRef)) continue;

    const ownerId = `central-skill-coordination:${contentHashOf([input.scope, sessionId])}`;
    const charges = roots.filter(row => row.owner.kind === "central_deliberation" && row.owner.ownerId === ownerId);
    if (charges.length === 0 || charges.some(row => row.state !== "settled")) continue;

    const found = entries.find(entry => entry.id === sessionId);
    if (found === undefined) continue;

    const session = createNdjsonSessionStore({ path: found.path }), journal = await session.readRecords();
    if (!journal.ok || journal.view.tornTail || signal.aborted) continue;

    const identity = validateSessionContentJournal(journal.view, sessionId);
    if (!identity.ok || identity.workspaceId !== input.workspaceId) continue;

    const turn = journal.view.records.filter(row => row.turnId === turnId);
    if (!turn.some(row => row.type === "turn_start" && row.payload.userSourceAvailable === false) || !turn.some(row => row.type === "terminal")) continue;

    const requests = new Set(turn.filter(row => row.type === "turn_input" || row.type === "transcript_item" && row.payload.kind === "user")
      .map(row => row.payload.text));
    if (requests.size === 1 && requests.has(input.learnRequest)) return { session, sessionId, turnId, issueRevision: issue.revision };
  }

  return undefined;
}
