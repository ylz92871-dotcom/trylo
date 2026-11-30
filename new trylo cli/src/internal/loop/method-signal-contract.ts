import type { TranscriptItem } from "../protocol/transcript.js";

/**
 * 执行侧传感器：一拍结算了什么。
 *
 * 执行环只掌握一件学习侧查不到的事实——哪些工具调用刚结算、它们怎么失败的。
 * 这个文件把那件事从 transcript 尾部投影出来，**就这些**：它不持策略、不做
 * 决定、不调端口。拿到失败之后该怎么办是板的事，而它连板都不能 import
 * （`loop/boundary.test.ts`）。
 *
 * 与 M1 的 `intra-signal.ts` 相比只有两处变化，都是 M2 机理要求的：
 *
 *  - 上报里多了**本拍真实的工具名**。门的第七条杠要拿它挡幻觉工具，而
 *    `tools.snapshot()` 是执行侧的东西，学习层拿不到——所以由这一层随事实一起
 *    报出去，而不是让学习层去取。
 *  - 上报里多了**附加通道抽出的原文**。M1 的卡来自另一枪 LLM；M2 的卡来自这
 *    一拍的正常回答（共枪），所以「这一拍有没有产出」是执行侧的观察，不是学习
 *    层的判断。
 *
 * 两条性质是承重的，逐字保留 M1 的写法：
 *
 *  - **拍域。** 只投影**最近一拍**结算的工具。transcript 是累积的，按 turn 读
 *    会把第一次失败在之后每一拍重报一次，让一次失败看起来像一个模式。由构造
 *    保证：当前拍的工具结果就是尾部连续的 `tool_result` 段。
 *  - **失败闭合带码。** 失败结果读不出失败码时报一次显式的投影失败，**绝不
 *    跳过**：静默丢弃会让传感器的证据取决于工具怎么措辞它的错误。
 */

/** 一条已结算的工具失败，缩到策略会比较的三项。 */
export type ToolFailureFact = {
  readonly tool: string;
  readonly code: string;
  /** 规范化参数 JSON 的哈希；参数本身从不出现。 */
  readonly fingerprint: string;
};

export type FailureProjectionCode = "tool_call_missing" | "failure_code_missing";

export type ToolResultItem = Extract<TranscriptItem, { readonly kind: "tool_result" }>;

export type ProjectedBeat = {
  readonly failures: ReadonlyArray<ToolFailureFact>;
  readonly succeededTools: ReadonlyArray<string>;
};

export type FailureProjection =
  | { readonly kind: "ok"; readonly beat: ProjectedBeat }
  | { readonly kind: "unreadable"; readonly code: FailureProjectionCode };

/**
 * 结算一拍时要交给板的东西。
 *
 * 与 M1 的 `IntraTurnObservation` 同形，加了两项执行侧才知道的事实（工具目录、
 * 附加通道产出）。它仍然是**事实**而不是请求：没有一处能让学习层改变这一拍
 * 执行了什么。
 */
export type MethodBeatContext = {
  readonly turnId: string;
  /** 1-based 迭代序号：一次 provider 请求加它结算的一切。 */
  readonly beat: number;
  readonly failures: ReadonlyArray<ToolFailureFact>;
  readonly succeededTools: ReadonlyArray<string>;
  readonly toolNames: ReadonlyArray<string>;
  /** 本拍抽出的 proposal 原文；缺席 = 这一拍没有产出。 */
  readonly proposal?: string;
};
