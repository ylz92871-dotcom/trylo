import type { SessionRecord } from "../../../../../ports/session.js";
import { isTranscriptItem } from "../../../../../protocol/transcript.js";
import { toolCallIndexByResult } from "../../../../../protocol/tool-pairing.js";
import { contentHashOf } from "../../../../control/hash.js";
import type { BoardState } from "../../../../control/state.js";
import { followUpBinding, followUpDrafts, lifecycleRecords } from "../control/application-feedback.js";
import { hermesSkillRead } from "../skill-read.js";

/** Trusted host evidence only. A transcript alone cannot tell us which
 * procedure caused an action. Never parse this link out of skill/model text. */
export type SkillApplicationInput = {
  readonly scope: string; readonly loadRef: string; readonly evidenceRef: string;
  readonly actionSequence: number; readonly actionHash: string; readonly records: readonly SessionRecord[];
};

export function applicationDrafts(board: BoardState, input: SkillApplicationInput) {
  const { scope, loadRef, evidenceRef, actionSequence, actionHash } = input;
  const load = lifecycleRecords(board, scope).find(row => row.fact.id === loadRef)?.observation;
  if (load?.kind !== "instruction_loaded") throw new Error("hermes_lifecycle_load_missing");

  const { sessionId, turnId } = load;
  const records = input.records.filter(row => row.sessionId === sessionId && row.turnId === turnId);
  const items = records.filter(row => row.type === "transcript_item");
  const transcript = items.map(row => row.payload);
  if (!transcript.every(isTranscriptItem)) throw new Error("hermes_lifecycle_transcript_invalid");
  const pairs = toolCallIndexByResult(transcript);
  const readAt = items.findIndex(row => row.sequence === load.journalSequence);
  const read = transcript[readAt], view = transcript[pairs.get(readAt) ?? -1];
  const observed = read?.kind === "tool_result" && read.sequence === load.transcriptSequence
    && read.outcome === "succeeded" && !read.truncated && read.toolCallId === load.toolCallId
    && view?.kind === "tool_call" && view.name === read.name ? hermesSkillRead(view, read.output) : undefined;
  if (observed?.name !== load.name || observed.rawContentHash !== load.instructionHash
    || observed.contentHash !== load.renderedContentHash) throw new Error("hermes_lifecycle_load_binding");

  const pair = [...pairs].find(([, index]) => transcript[index]?.sequence === actionSequence);
  const call = transcript[pair?.[1] ?? -1], result = transcript[pair?.[0] ?? -1];
  if (!pair || pair[1] <= readAt || call?.kind !== "tool_call" || result?.kind !== "tool_result"
    || transcript.filter(item => item.kind === "tool_call" && item.toolCallId === call.toolCallId).length !== 1
    || transcript.filter(item => item.kind === "tool_result" && item.toolCallId === call.toolCallId).length !== 1
    || result.name !== call.name || result.outcome !== "succeeded" || contentHashOf(call) !== actionHash
    || /(?:^|__)(?:skill_view|skills_list|skill_propose|skill_proposals)$/.test(call.name)) {
    throw new Error("hermes_lifecycle_action_binding");
  }

  const effects = records.filter(row => row.payload.key === `tool:${call.toolCallId}` && row.type.startsWith("effect_"));
  const [issued, committed] = effects;
  if (effects.length !== 2 || issued?.type !== "effect_issued" || committed?.type !== "effect_committed"
    || committed.payload.outcome !== "succeeded" || issued.sequence <= items[pair[1]]!.sequence
    || issued.sequence >= items[pair[0]]!.sequence || committed.sequence <= issued.sequence) {
    throw new Error("hermes_lifecycle_action_unconfirmed");
  }
  return followUpDrafts(board, scope, { ...followUpBinding(load), kind: "action_applied", at: committed.at,
    loadRef, sessionId, turnId, actionSequence, actionHash, toolCallId: call.toolCallId, evidenceRef });
}
