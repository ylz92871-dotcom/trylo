import { sessionOnlyInstruction, specifiesOrder, taskOnlyInstruction } from "./instruction-scope.js";
import { shortId } from "../shared/hash.js";
import { detectsExplicitGlobal, detectsPermissionLanguage } from "./speech-act.js";
import { safeUserPolicyInstruction } from "./semantic-eligibility.js";
import type { PolicyDimension, UserEvidence } from "./contracts.js";

const FAMILIES = {
  change_summary: {
    dimension: "reporting_information_density",
    matches: /(?:代码|源码|补丁)(?:的|本次)?(?:改动|变更|修改)(?:说明|摘要|总结)|说明.{0,10}(?:代码|源码|补丁)(?:改动|变更|修改)|(?:合并请求|拉取请求|提交)(?:的)?(?:摘要|说明|总结)|\b(?:changelog|(?:pull|merge) request (?:summary|description)|code change (?:summary|report))\b/iu,
  },
  status_update: {
    dimension: "reporting_information_density",
    matches: /(?:周|月|季)报|工作简报|(?:项目|阶段|工作)?(?:进展|进度)(?:更新|简报|汇报|报告)|\b(?:weekly|monthly) (?:report|update)|\b(?:project|status|progress) update\b/iu,
  },
  report: {
    dimension: "reporting_information_density",
    matches: /(?:报告|汇报|交付说明)|\b(?:report|briefing|handoff summary)\b/iu,
  },
  draft: {
    dimension: "work_artifact_workflow",
    matches: /(?:提案|方案|文稿|文档|幻灯片|草稿|演示稿|表格)|\b(?:proposal|document|presentation|spreadsheet|draft)\b/iu,
  },
} as const satisfies Record<string, { readonly dimension: PolicyDimension; readonly matches: RegExp }>;

export type UserPolicyTaskFamily = keyof typeof FAMILIES;
type Family = UserPolicyTaskFamily;
type Behavior = "conclusion_first" | "background_first" | "outline_first" | "draft_first";
const BEHAVIORS: ReadonlyArray<{ readonly name: Behavior; readonly dimension: PolicyDimension; readonly instruction: string; readonly pattern: RegExp }> = [
  { name: "conclusion_first", dimension: "reporting_information_density", instruction: "先给结论，再展开依据。",
    pattern: /(?:先|开头)(?:给|说|写|列|交代|放)(?:出)?(?:结论|重点)|(?:把|将)?(?:结论|重点|判断)(?:放|写|排)(?:在|到)?(?:最前面?|开头|首位|第一段)|结论优先|只要结论|\b(?:lead with|start with|put) (?:the )?(?:conclusion|bottom line)(?: first)?\b/iu },
  { name: "background_first", dimension: "reporting_information_density", instruction: "先交代背景，再给结论与依据。",
    pattern: /先(?:交代|说|写|给|补|放)(?:一下|必要的?)?背景|(?:把|将)?背景(?:放|写|排)(?:在|到)?(?:最前面?|开头|首位|第一段)|背景优先|\b(?:lead with|start with|put) (?:the )?(?:background|context)(?: first)?\b/iu },
  { name: "outline_first", dimension: "work_artifact_workflow", instruction: "先给提纲或结构，再展开完整产物。",
    pattern: /先(?:给|看|出|写|列)?(?:提纲|大纲|目录|结构)|(?:提纲|结构)优先|\b(?:start with|show me|provide) (?:an? |the )?outline first\b/iu },
  { name: "draft_first", dimension: "work_artifact_workflow", instruction: "先交付一版可读的完整初稿。",
    pattern: /先(?:给|出|写)?(?:一版|完整)?(?:初稿|草稿)|先出一版|\b(?:start with|show me|provide) (?:an? |the )?(?:complete )?draft first\b/iu },
];

const OBJECTIVE_OR_HIGH_RISK =
  /(?:事实核查|客观排错|核实真伪|高风险|核心路径|强制验证|合规审计|安全审计|生产事故|权限审查|生产数据库|线上数据迁移|支付或审批)|\b(?:fact[- ]check|incident response|root[- ]cause analysis|mandatory validation|security audit|compliance audit|high risk)\b/iu;
const SCENE = /在?这个(?:项目|工作区|场景)|项目(?:里|内)|本项目|\b(?:in|for) this (?:project|workspace|scenario)\b/iu;
const DURABLE = /记住|长期|以后|今后|每次|一律|默认|习惯|继续遵守|\b(?:remember|from now on|always|by default|going forward)\b/iu;
const UNSPECIFIED_PHASE = /暂时|临时|这段时间|这个阶段|这一阶段|(?:到|直至|直到).{1,30}(?:为止|结束|完成)|今日|今天|本周|本月|\b(?:for now|until|during this phase|today|this (?:week|month))\b/iu;
const LIMIT_WORKSPACE = /(?:仅|只)(?:限于?|在|用于)(?:当前|这个|本)(?:项目|工作区)|\bonly (?:in|for) this (?:workspace|project)\b/iu;
const LIMIT_FAMILY = /(?:仅|只)(?:用在|用于|适用于|限于)|\bonly (?:for|when)\b/iu;
const REFERENT = /刚才|那个|那条|原来|之前|这条|这样|这么|\b(?:that|previous|earlier) (?:way|rule|preference|format)\b/iu;
const REVOKE = /撤回|撤销|不用了|不再用|不要再|别再|别照|恢复原来|\b(?:revoke|drop|stop using|do not use)\b/iu;
const SCOPED_NEGATION = /(?:不要|别)\s*(?=先|开头|结论优先|背景优先|提纲优先|结构优先)/u;
const CORRECTION_CLAUSE = /[，,。；;！？?!]|改为|改成|instead/iu;
const POLICY_TARGET = /^(?:的\s*)?(?:(?:刚才|之前|原来|那条|那个|那种|这条|这个|这种|the\b|previous\b|that\b)\s*)*(?:偏好|写法|做法|章节|顺序|结构|格式|开头|\b(?:preference|format|order|style|layout|outline|way)\b)/iu;
const BEHAVIOR_NEGATION = /(?:不要(?:再)?|别(?:再)?|不必|不用|禁止|not|never)\s*$/iu;
const POLITE_QUESTION_TAG = /[，,]\s*(?:好吗|可以吗|行吗|okay|ok)\s*[？?]\s*$/iu;
const QUESTION_CLAUSE = /是否|是不是|要不要|可不可以|能不能|该不该|还是|怎么样|[吗么呢]\s*$|\b(?:should|could|can|would) (?:we|you|i|it)\b/iu;
const GLOBAL = /(?:所有|各个|每个)(?:工作区|项目)|跨(?:项目|工作区)|\b(?:all|across) (?:projects|workspaces)\b/iu;

export type ExplicitPolicyChange = {
  readonly id: string;
  readonly evidenceId: string;
  readonly userId: string;
  readonly workspaceId?: string;
  readonly family: Family;
  readonly behavior: Behavior | "baseline";
  readonly expiresAt?: number;
  readonly at: number;
};

export function isExplicitPolicyChange(value: unknown): value is ExplicitPolicyChange {
  if (value === null || typeof value !== "object") return false;
  const row = Object.fromEntries(Object.entries(value));
  return [row.id, row.evidenceId, row.userId].every(part => typeof part === "string" && part.trim().length > 0)
    && (row.workspaceId === undefined || typeof row.workspaceId === "string" && row.workspaceId.trim().length > 0)
    && typeof row.family === "string" && Object.hasOwn(FAMILIES, row.family)
    && (row.behavior === "baseline" || BEHAVIORS.some(item => item.name === row.behavior
      && FAMILIES[row.family as Family].dimension === item.dimension))
    && typeof row.at === "number" && Number.isFinite(row.at) && row.at >= 0
    && (row.expiresAt === undefined || typeof row.expiresAt === "number" && Number.isFinite(row.expiresAt) && row.expiresAt > row.at);
}

export function userPolicyTaskFamily(text: string): Family | undefined {
  return (Object.keys(FAMILIES) as Family[]).find(family => FAMILIES[family].matches.test(text));
}

function requestedBehavior(text: string, family: Family): Behavior | undefined {
  const candidates = BEHAVIORS.flatMap(item => {
    if (item.dimension !== FAMILIES[family].dimension) return [];
    const match = item.pattern.exec(text);
    if (!match || BEHAVIOR_NEGATION.test(text.slice(0, match.index))) return [];
    return [{ behavior: item.name, index: match.index }];
  });
  return candidates.sort((a, b) => a.index - b.index)[0]?.behavior;
}

function targetsLearnedBehavior(instruction: string, retract: RegExpExecArray, family: Family, referential: boolean): boolean {
  const applies = BEHAVIORS.filter(item => item.dimension === FAMILIES[family].dimension);
  if (retract[0] === "不用了") {
    const preceding = instruction.slice(0, retract.index).split(CORRECTION_CLAUSE).at(-1) ?? "";
    return applies.some(item => item.pattern.test(preceding))
      || (referential && /(?:写法|做法|顺序|格式|偏好)(?:以后|今后)?(?:就)?\s*$/u.test(preceding));
  }

  const following = instruction.slice(retract.index + retract[0].length).split(CORRECTION_CLAUSE)[0]?.trimStart() ?? "";
  const withoutArticle = following.replace(/^the\s+/iu, "");
  const namedFamily = FAMILIES[family].matches.exec(withoutArticle);
  const target = namedFamily?.index === 0 ? withoutArticle.slice(namedFamily[0].length).trimStart() : following;
  return POLICY_TARGET.test(target) || applies.some(item => item.pattern.exec(target)?.index === 0);
}

function negatesLearnedBehavior(text: string, family: Family): boolean {
  return BEHAVIORS.some(item => {
    if (item.dimension !== FAMILIES[family].dimension) return false;
    const match = item.pattern.exec(text);
    return match !== null && BEHAVIOR_NEGATION.test(text.slice(0, match.index));
  });
}

function timeLimitOf(text: string, now: number): number | undefined {
  const estimate = /(?:接下来|未来|从今天开始的?)\s*(\d+)\s*(小时|天|周)|\b(?:for|next) (\d+)\s*(hour|day|week)s?\b/iu.exec(text);
  if (estimate === null) return undefined;
  const count = Number(estimate[1] ?? estimate[3]);
  const unit = estimate[2] ?? estimate[4];
  const hours = count * (unit === "周" || unit === "week" ? 168 : unit === "天" || unit === "day" ? 24 : 1);
  const expiry = now + hours * 3_600_000;
  return Number.isSafeInteger(expiry) && expiry > now ? expiry : undefined;
}

type PolicyInput = {
  readonly instruction: string;
  readonly evidence: UserEvidence;
  readonly userId: string;
  readonly workspaceId: string;
  readonly at: number;
  readonly exposed?: ExplicitPolicyChange | Pick<ExplicitPolicyChange, "family" | "workspaceId">;
};

function isReportSubtype(family: Family): boolean {
  return family === "change_summary" || family === "status_update";
}

// A narrowing is one append of two existing v1 changes. Both cite the same
// human evidence. An inferred rule can never supply an explicit behavior.
function narrowedChanges(input: PolicyInput, instruction: string): readonly ExplicitPolicyChange[] | undefined {
  const prior = input.exposed;
  if (prior === undefined || !("behavior" in prior) || prior.behavior === "baseline"
    || prior.expiresAt !== undefined || prior.userId !== input.userId || !REFERENT.test(instruction)
    || !/(?:写法|做法|顺序|格式|偏好|规则|习惯|that (?:way|rule|preference))/iu.test(instruction)) return undefined;

  const named = userPolicyTaskFamily(instruction);
  const local = LIMIT_WORKSPACE.test(instruction);
  const family = named ?? prior.family;
  const narrowerFamily = prior.family === "report" && isReportSubtype(family) && LIMIT_FAMILY.test(instruction);
  if (family !== prior.family && !narrowerFamily) return undefined;
  if (!narrowerFamily && !(local && prior.workspaceId === undefined)) return undefined;

  const { userId, evidence, at } = input;
  const target = local ? input.workspaceId : prior.workspaceId;
  const behavior = requestedBehavior(instruction, family) ?? prior.behavior;
  return [
    { ...prior, id: shortId("explicit-user-policy", [userId, evidence.id, prior.family, "baseline"]),
      evidenceId: evidence.id, behavior: "baseline", at },
    { id: shortId("explicit-user-policy", [userId, evidence.id, family, behavior]), evidenceId: evidence.id,
      userId, ...(target === undefined ? {} : { workspaceId: target }), family, behavior, at },
  ];
}

export function explicitPolicyChanges(input: PolicyInput): readonly ExplicitPolicyChange[] {
  const { evidence, userId, workspaceId, at, exposed } = input;
  const instruction = input.instruction.replace(POLITE_QUESTION_TAG, "");
  if (taskOnlyInstruction(instruction) || sessionOnlyInstruction(instruction) || !safeUserPolicyInstruction(instruction) || detectsPermissionLanguage(instruction)
    || OBJECTIVE_OR_HIGH_RISK.test(instruction) || QUESTION_CLAUSE.test(instruction)
    || /[？?]|(?:不要|别|无需|不必)\s*(?:记住|记下|保存)|\b(?:do not|don't) (?:remember|save)\b/iu.test(instruction)) return [];

  const expiry = timeLimitOf(instruction, at);
  if (expiry === undefined && UNSPECIFIED_PHASE.test(instruction)) return [];
  const narrowed = expiry === undefined && !REVOKE.test(instruction) ? narrowedChanges(input, instruction) : undefined;
  if (narrowed !== undefined) return narrowed;

  const scene = SCENE.test(instruction);
  const durable = DURABLE.test(instruction);
  const hasScope = scene || durable || expiry !== undefined;
  const retract = REVOKE.exec(instruction) ?? (hasScope ? SCOPED_NEGATION.exec(instruction) : null);
  if (!hasScope && retract === null) return [];

  const referential = exposed !== undefined && REFERENT.test(instruction);
  const family = userPolicyTaskFamily(instruction) ?? (referential ? exposed.family : undefined);
  if (family === undefined || (retract !== null && !targetsLearnedBehavior(instruction, retract, family, referential))) return [];

  // Revert/withdraw takes effect on the identified collaboration behavior only.
  const replacement = retract === null ? undefined
    : instruction.slice(retract.index + retract[0].length).split(CORRECTION_CLAUSE).slice(1).join(" ");
  const behavior = retract === null ? requestedBehavior(instruction, family)
    : requestedBehavior(replacement ?? "", family) ?? "baseline";
  if (behavior === undefined) return [];

  const global = GLOBAL.test(instruction) || detectsExplicitGlobal(instruction)
    || (retract !== null && !scene && expiry === undefined && referential && exposed.workspaceId === undefined);
  return [{
    id: shortId("explicit-user-policy", [userId, evidence.id, family, behavior]),
    evidenceId: evidence.id,
    userId,
    ...(global ? {} : { workspaceId }),
    family,
    behavior,
    ...(expiry === undefined ? {} : { expiresAt: expiry }),
    at,
  }];
}

export function explicitPolicyKey(change: ExplicitPolicyChange): string {
  return JSON.stringify([change.userId, change.workspaceId ?? null, change.family, change.expiresAt === undefined ? "durable" : "temporary"]);
}

export function resolveExplicitPolicy(input: {
  readonly changes: readonly ExplicitPolicyChange[];
  readonly instruction: string;
  readonly userId: string;
  readonly workspaceId: string;
  readonly at: number;
}): { readonly state: "suppress" | "uncovered" } | {
  readonly state: "apply";
  readonly change: ExplicitPolicyChange;
  readonly dimension: PolicyDimension;
  readonly instruction: string;
} {
  const { instruction, userId, workspaceId, at } = input;
  if (OBJECTIVE_OR_HIGH_RISK.test(instruction) || detectsPermissionLanguage(instruction)) return { state: "suppress" };
  if (taskOnlyInstruction(instruction) || sessionOnlyInstruction(instruction)
    || LIMIT_WORKSPACE.test(instruction) || LIMIT_FAMILY.test(instruction)) return { state: "suppress" };
  const family = userPolicyTaskFamily(instruction);
  if (family === undefined) return { state: "uncovered" };
  const retract = REVOKE.exec(instruction);
  if (negatesLearnedBehavior(instruction, family) || (retract !== null && targetsLearnedBehavior(instruction, retract, family, false))
    || (specifiesOrder(instruction) && requestedBehavior(instruction, family) === undefined)) return { state: "suppress" };

  const target = [...input.changes].reverse().filter(change => change.userId === userId);
  const choose = (scope: Family, workspace: string | undefined) => {
    const scoped = target.filter(change => change.workspaceId === workspace && change.family === scope);
    const durable = scoped.find(change => change.expiresAt === undefined);
    const temporary = scoped.find(change => change.expiresAt !== undefined);
    return temporary !== undefined && temporary.expiresAt! > at && (durable === undefined || scoped.indexOf(temporary) < scoped.indexOf(durable)) ? temporary : durable;
  };
  function mostSpecific(scope: Family): ExplicitPolicyChange | undefined {
    const project = choose(scope, workspaceId);
    const global = choose(scope, undefined);
    // A subsequent global revocation also reaches older project applications.
    if (global?.behavior === "baseline" && (project === undefined || target.indexOf(global) < target.indexOf(project))) return global;
    return project ?? global;
  }

  const exact = mostSpecific(family);
  const general = isReportSubtype(family)
    ? mostSpecific("report") : undefined;
  const change = exact ?? general;
  if (change === undefined) return { state: "uncovered" };
  if (change.behavior === "baseline" || requestedBehavior(instruction, family) !== undefined) return { state: "suppress" };
  const behavior = BEHAVIORS.find(item => item.name === change.behavior);
  return behavior === undefined ? { state: "suppress" }
    : { state: "apply", change, dimension: behavior.dimension, instruction: behavior.instruction };
}

/** Structured families allow a paraphrase to match without requiring the old literal to reappear. */
export function equivalentUserPolicyContext(left: string, right: string): boolean {
  const family = userPolicyTaskFamily(left);
  if (family === undefined || family !== userPolicyTaskFamily(right)) return false;
  // "Customer report" carries a condition. A family match must not erase it.
  return FAMILIES[family].matches.exec(right.trim())?.[0] === right.trim();
}

export function conflictsWithUserRequest(task: string, policy: string): boolean {
  const family = userPolicyTaskFamily(task);
  if (sessionOnlyInstruction(task) || taskOnlyInstruction(task)) return true;
  const order = specifiesOrder(task) && specifiesOrder(policy);
  if (family === undefined) return order;

  const requested = requestedBehavior(task, family);
  const learned = requestedBehavior(policy, family);
  return requested !== undefined && learned !== undefined ? requested !== learned : order;
}
