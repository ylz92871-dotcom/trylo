/** Suggested positive observation IDs for the existing evaluation contract.
 * A contrary observation raises a question for PA. It cannot assign blame. */
export const COORDINATION_OBSERVATIONS = [
  { id: "coord.v1.split_coverage", check: "Deliverables cover every requirement with clear interfaces", reconsider: "核对拆分边界、遗漏项和接口" },
  { id: "coord.v1.role_fit", check: "The assigned role can do the work with verified inputs and permitted tools", reconsider: "先排除缺料和拒权，再核对角色能力" },
  { id: "coord.v1.input_ready", check: "Required materials are complete and accessible to the recipient", reconsider: "先补齐可访问的输入材料" },
  { id: "coord.v1.unique_work", check: "Ownership avoids duplicate production work apart from deliberate independent review", reconsider: "去除重复分工，保留必要的独立复核" },
  { id: "coord.v1.dependency_ready", check: "The consumer receives the right predecessor output before use", reconsider: "先确认前置产物交付，再安排下游" },
  { id: "coord.v1.review_detection", check: "A separate check catches a defect confirmed independently before delivery", reconsider: "对照漏检项安排独立复核，检查是否真能发现错误" },
  { id: "coord.v1.merge_integrity", check: "Integration preserves valid member outputs in the final accepted artifact", reconsider: "对照各成员产物和最终交付检查合并遗漏" },
  { id: "coord.v1.coordination_cost", check: "Under equal acceptance criteria the split saves time or work after handoffs and repairs", reconsider: "与同等验收的本地完成比较等待、交接与返工" },
] as const;
