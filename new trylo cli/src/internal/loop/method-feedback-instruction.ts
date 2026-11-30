
/**
 * 反馈围栏：从**同一回答**里切出模型对方法卡的帮助自报（ME0-3）。
 *
 * 这是本包第三台剥离器，与前两台（`method-channel.ts` 的 `trylo-learning`、
 * `tool-gap-channel.ts` 的工具缺口自报）**刻意互不共享实现**。理由与 `stream.ts`
 * 给第二台写下的一样：三台只在「围栏长什么样」这一点上相同，把它们抽成一个带
 * 参数的机器，会让「改教学围栏」有可能静默改掉「反馈围栏何时被剥离」。所以这里
 * 自己拥有一台解析状态机，自己有一套错误码。
 *
 * 规则少而硬，与 `method-channel.ts` 同口径：
 *
 *  - **fail-visible，不许吞字。** 只剥**正面认出来**的东西：闭合、能解析成 JSON、
 *    且通过闭集校验的围栏。闭合不了、超帽、不是 JSON、形状不对、引用未知或重复
 *    ——一律把扣住的那一段原样外发，只报一个码。模型写了半个围栏然后把活干完，
 *    用户看到的就是那半个。
 *  - **整块拒绝。** 一个块里只要有一条 item 非法，整块都不剥、不落账，原文可见。
 *    不做「接受合法的那几条、丢掉非法的那条」——半接受的反馈块会让「模型说了什么」
 *    与「账上记了什么」对不上。
 *  - **引用只在本请求内有效。** 校验 unknown ref 时比对的是**本请求发出去的那一组
 *    receipts**（构造时注入），不是任何跨请求的清单（`method-port.ts::MethodSlotReceipt`
 *    的 ref 语义）。判完未知，同一个 map 顺手把 ref 解析成 versionId——ref 是执行侧
 *    的、本请求内的短名，versionId 才是账认的持久身份，解析只在这一处发生。
 *  - **零缓冲零延迟。** 文本里没有出现围栏标记时一个字符都不扣；出现半个标记时才
 *    扣住那半个。
 *
 * 合法载荷为 `{items:[{ref,helped:boolean,application?}]}`；application 仅允许
 * practice/result 两个有界字符串，描述实际使用。旧 bool-only 反馈仍兼容。
 * 未知键、非布尔 helped、非数组 items 都是 `feedback_shape_invalid`。
 */

/** 与 `learning/method/port.ts::METHOD_FEEDBACK_FENCE` 同字，由合同测试要求相等。 */
export const FEEDBACK_FENCE = "trylo-method-feedback";
