
/**
 * 方法子系统（M2）的数据形状。
 *
 * 这一份文件只放**形状与上限**，不放算法：卡 v2、适用范围、标签词表、钩子、
 * 记账、放权。放在一个文件里是因为它们互为定义——`MethodCard` 的
 * `appliesWhen.labels` 与 `labels` 都是词表成员，`niche` 由 `family` +
 * `labels` + `appliesWhen.tools` 派生，记账的 `state` 又只由 `supports` /
 * `counterexamples` 决定——拆开会让「什么算同一张卡」变成读者要在两个文件间
 * 拼出来的结论。
 *
 * 三条与 M1 不同的地方，都是所有者否定的那一处：
 *
 *  - **课题不在闭集里。** M1 的 `constraint` 是两枚举之一，卡被锁死成两条
 *    教训。M2 里课题由 `hint` 承载（一段自由语义，只受禁词扫描），闭集只
 *    留在**索引与度量**位（`labels` / `family` / `appliesWhen`）。
 *  - **寿命不绑 turn。** M1 的 `until: "end_of_this_turn"` 没了：卡过门即入档，
 *    跨 turn 可上场。`lineage.createdFrom` 只记它从哪一拍来，不是它活到哪。
 *  - **指针不是可写状态。** 档里没有 `pointer` 字段；「这一 niche 当前最好的
 *    一张」由排序结果派生（`compile.ts`），所以不存在「指针与实际分数不一致」
 *    这种双写风险。
 *
 * 禁名（`AGENTS.md` 明令不得复活旧稿）：`MethodGuard`、`LearningDirective`、
 * `TaskLearningPlan`。本文件里叫「适用范围」的字段是 `appliesWhen`。
 */

/**
 * 失败族，闭集。
 *
 * 它是**度量与索引**，不是课题：门不要求 `hint` 谈某一族，只要求 `family`
 * 若给就必须在这里面。增长要过门（新增一族 = 这里一行 + 一次评审），因为
 * 它会被写进档、被上场时的免费求值读，是最容易被悄悄扩成自由文本的位置。
 */
export const FAILURE_FAMILIES = [
  "containment",
  "repeat_call",
  "format",
  "availability",
  "budget",
  "unknown",
] as const;

export type FailureFamily = (typeof FAILURE_FAMILIES)[number];

export const FAILURE_FAMILY_SET: ReadonlySet<string> = new Set(FAILURE_FAMILIES);

export function isFailureFamily(value: string): value is FailureFamily {
  return FAILURE_FAMILY_SET.has(value);
}
