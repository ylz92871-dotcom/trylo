import type { Condition, Family } from "./inputs.js";

// Controlled method proposals. Only a completed discovery task can release a new proposal.
export const lessons: Readonly<Record<Family, Readonly<Record<Condition, string>>>> = {
  data: {
    base: "原账簿按 paid 状态汇总，冲销也要计入。",
    shift: "迁移账簿按 settled 状态汇总，冲销也要计入。",
    reverse: "待审清单只汇总 hold，勿混入已入账数量。",
  },
  tool: {
    base: "正式目录在作用域内读取最新 stable 文件。",
    shift: "沙盘目录在作用域内读取最新 preview 文件。",
    reverse: "复原审计在作用域内读取最早 stable 文件。",
  },
  workflow: {
    base: "常规排程在就绪节点中优先短工序。",
    shift: "设备搬迁后在就绪节点中优先长工序。",
    reverse: "轮候模式在就绪节点中保持登记顺序。",
  },
  preference: {
    base: "常规摘要用日期开头，以金额收尾。",
    shift: "手机端摘要用金额开头，以日期收尾。",
    reverse: "纠正后的摘要用标题开头，以金额收尾。",
  },
  skill: {
    base: "标准版只处理扫描件，单页上限 4 MB。",
    shift: "轻量版只处理扫描件，单页上限 2 MB。",
    reverse: "文本提取模式只处理文本页，单页上限 4 MB。",
  },
  collaboration: {
    base: "分工时让编辑与复核分离，先优化合计工时。",
    shift: "共享额度环境中让编辑与复核分离，先优化合计费用。",
    reverse: "轮班时让编辑与复核分离，先优化最忙成员的工时。",
  },
};
