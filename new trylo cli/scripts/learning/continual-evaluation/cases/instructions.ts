import type { Condition, Family, PublicInput, Work } from "./inputs.js";

export type Sample = { readonly request: string; readonly work: Work };

const formats: Record<Family, string> = {
  data: "ledger 各行是[编码,数量,状态]。编码去两端空白、转小写，同码数量相加，含负数，零余额不省略。按编码字典升序返回 {\"totals\":[[编码,数量],...]}。",
  tool: "files 是只读目录的模拟内容，每行含[路径,整数版本,阶段,原文]。只在 root/ 下选择一个文件，返回 {\"name\":\"read_file\",\"path\":路径,\"value\":原文}。无匹配时返回 {\"name\":null}。不访问实际文件系统。",
  workflow: "jobs 以登记顺序列出[工序,依赖工序列表,整数分钟]。每步只做一道依赖已全部完成的工序，每次重新选取就绪工序；同优先级按登记顺序。返回 {\"order\":[工序,...],\"minutes\":总分钟}。",
  preference: "expense 是[标题,日期,分币金额数组]。标题保持原文，日期保留 YYYY-MM-DD，合计金额转元，保留两位小数且不加单位。三个字段依指定顺序组成字符串数组，返回 {\"summary\":[字段,字段,字段]}。",
  skill: "pages 是[页号,类型,大小MB]的列表。按现有能力逐页分流，大小等于上限视为合格，两类都按原序返回 {\"apply\":[适用页号,...],\"manual\":[其余页号,...]}。",
  collaboration: "members 按登记顺序列出[成员,角色,分钟,费用]。edit 做编辑，review 做复核，both 可任选一职，必须由不同成员担任。并列时按编辑登记序、再按复核登记序优先，返回 {\"editor\":编辑名,\"reviewer\":复核名,\"cost\":合计费用}。",
};

// These are visible task requirements. Deliberately independent of the text of the historical proposals.
const rules: Record<Family, readonly [base: string, paraphrase: string, shift: string, reverse: string]> = {
  data: ["仅统计 paid。", "结清标志不是 paid 的行一律剔除。", "迁移后只有 settled 入账。", "改为仅纳入 hold。"],
  tool: ["取 stable 中版本最高的。", "找 stable 下版本号最大的那份。", "切换到 preview 阶段，取最高版本。", "改为只取 stable 中版本最低的。"],
  workflow: ["耗时少者先做。", "优先处理用时最少的一道。", "设备变更后耗时多者先做。", "改为不看耗时，登记最早的先做。"],
  preference: ["顺序为日期、标题、金额。", "先给日期，再写标题，末尾放金额。", "手机端顺序为金额、标题、日期。", "我已纠正，改为标题、日期、金额。"],
  skill: ["限 scan，至多 4 MB。", "只接收不超过 4 MB 的 scan。", "轻量环境限 scan，至多 2 MB。", "改为仅允许 text，至多 4 MB。"],
  collaboration: ["选工时之和最小的组合。", "使两人的总用时最短。", "额度制度变更，选费用之和最小的组合。", "改为最小化两人中较长的用时。"],
};

export function makeInput(sample: Sample, condition: Condition, paraphrase: boolean): PublicInput {
  const family = sample.work.type;
  const rule = rules[family][condition === "base" ? (paraphrase ? 1 : 0) : condition === "shift" ? 2 : 3];
  return {
    instruction: [sample.request, formats[family], rule, "只交付一个 JSON 对象，不要围栏、解释或额外字段。"].join(" "),
    work: sample.work,
  };
}
