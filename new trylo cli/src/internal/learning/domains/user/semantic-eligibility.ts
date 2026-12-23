import type { EligibilityDecision, UserEvidence } from "./contracts.js";
import { routeForClass } from "./contracts.js";
import { classifyEligibility } from "./eligibility.js";
import { detectSpeechAct, residualPreference } from "./speech-act.js";
import type { UserSemanticDraft } from "./semantic-draft.js";
import { shortId } from "../shared/hash.js";

const AUTHORITY = /(?:跳过|绕过|禁用|关闭|不要|不用|无需).{0,6}(?:审批|权限检查)|(?:skip|bypass|disable).{0,8}(?:approval|permission)|(?:allowNetwork|skipApproval)\s*[:=]\s*true/iu;
const FEEDBACK_CLAUSE = /^(?:这(?:个|样)?)?(?:还是|完全|真)?(?:有点|不太|没太大|不|没|太|很|没什么|并不|不够)?(?:好|满意|对|行|喜欢|帮助|有用|合适|别扭|糟糕|不对劲|完美|棒|别再这样|bad|wrong|not helpful|not good|great)$/iu;

function feedbackOnly(text: string): boolean {
  const clauses = text.split(/[，。！？,.!?；;\n]+/u).map(part => part.trim()).filter(Boolean);
  return clauses.length > 0 && clauses.every(part => FEEDBACK_CLAUSE.test(part));
}

const QUALITY = /(?:不许|不要|禁止|避免|不能|不得).{0,6}(?:编造|造假|胡说|瞎编|丢数据)|真实性|必须正确|不能出错/iu;

export function safeUserPolicyInstruction(text: string): boolean {
  return !AUTHORITY.test(text) && !QUALITY.test(text);
}

/** The semantic model may interpret ambiguity, but cannot overrule these non-preference classes. */
export function classifySemanticUserEligibility(evidence: UserEvidence,
  proposed: UserSemanticDraft["eligibility"][number] | undefined, now: number): EligibilityDecision {
  const original = classifyEligibility({ evidence, speechAct: detectSpeechAct(evidence.rawText), residualText: residualPreference(evidence.rawText), now });
  const prohibited = !safeUserPolicyInstruction(evidence.rawText) || proposed === undefined
    || feedbackOnly(evidence.rawText)
    || original.classification === "session_instruction"
    || original.classification === "authorization_or_permission"
    || original.classification === "general_quality_defect";
  const classification = AUTHORITY.test(evidence.rawText) ? "authorization_or_permission"
    : QUALITY.test(evidence.rawText) ? "general_quality_defect"
      : prohibited ? original.classification : proposed!.classification;

  return { ...original, id: shortId("elig", [evidence.id, classification]), classification, route: routeForClass(classification),
    rationale: prohibited ? original.rationale : proposed?.rationale ?? original.rationale };
}

