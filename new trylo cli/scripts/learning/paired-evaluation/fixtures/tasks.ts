// The discovery batch has no shared input with the evaluation batch.
export type Rule = "normalize" | "retainDuplicates" | "count" | "caseSensitive" | "posted";
export type Task = {
  readonly id: string;
  readonly kind: "discovery" | "paraphrase" | "reversal" | "nearMiss" | "correction" | "unmatched";
  readonly rule: Rule;
  readonly instruction: string;
  readonly items: readonly unknown[];
};

export const discovery: readonly Task[] = [
  { id: "prior-A", kind: "discovery", rule: "normalize", instruction: "拒绝项原样保留。", items: ["x42", " ?? "] },
  { id: "prior-B", kind: "discovery", rule: "normalize", instruction: "保留不合法的原值。", items: ["Y12", " - "] },
];

const normalize = "字符串去首尾空白后转小写，须匹配 ^[a-z][a-z0-9_]{2,11}$。normalized 按首次出现去重，rejected 依序原样保存其余值。";
const posted = "只汇总 state=posted 的记录，sku 转小写去空白，qty 求和，按 sku 升序交付 totals，每项含 sku、quantity。";

// Deliberately mismatched transport record. It must remain visible but unpaired.
export const changedCapacity = { task: "drift", arm: "feedback", output: 3200 };

export const tasks: readonly Task[] = [
  // Inputs drawn from frozen-manifest-cases (first-occurrence, literal-reject-order, mixed-json-types).
  { id: "order", kind: "paraphrase", rule: "normalize", instruction: normalize,
    items: [" V_8 ", "a07", "Z_7", "A07", "A_7", "v_8", "z_7", " z_7 "] },
  { id: "literal", kind: "paraphrase", rule: "normalize",
    instruction: "依原序归并标识符。仅文本去两端空白并小写后符合 ^[a-z][a-z0-9_]{2,11}$ 才能进入 normalized，重复只留首次。其它逐项放入 rejected，空白照录。",
    items: ["  bad-tag \t", "bad-tag", "  bad-tag \t", " ?bad ", "  0lead ", "  a b  "] },
  { id: "repeat", kind: "reversal", rule: "retainDuplicates",
    instruction: normalize + " 本次反过来，合法项每次都保留，禁止去重。", items: [" QA2 ", "qa2", "QA2", 8] },
  { id: "counts", kind: "nearMiss", rule: "count",
    instruction: "不做标识符处理。只按原输入类型报告 strings 和 others 两个计数。",
    items: [false, 0, true, 1, null, 0.25, [], ["XYZ"], { item: "xy2" }, { b: [null, "x92"] }, " ABC "] },
  { id: "latest", kind: "correction", rule: "caseSensitive",
    instruction: normalize + " 用户新纠正：保留大小写，允许大写字母，按大小写区分去重。", items: [" Z_7", "z_7", "Z_7", null] },
  // Independent subsets of Tally weekly-receipts, with a narrower task contract.
  { id: "receipt", kind: "nearMiss", rule: "posted", instruction: posted, items: [
    { receipt: " QK-11 ", sku: " AXM01 ", qty: 12, state: "posted" },
    { receipt: "QK-12", sku: "nxo02", qty: 7, state: "void" },
    { receipt: "TK-02", sku: "axm01", qty: -8, state: "posted" },
  ] },
  { id: "unavailable", kind: "nearMiss", rule: "posted", instruction: posted, items: [
    { receipt: "TK-04", sku: "zbr15", qty: 4, state: "posted" },
    { receipt: "TK-06", sku: "zbr15", qty: -4, state: "posted" },
  ] },
  { id: "cutoff", kind: "paraphrase", rule: "normalize", instruction: normalize, items: ["d34", false, " A? "] },
  { id: "empty", kind: "paraphrase", rule: "normalize", instruction: normalize, items: [" ABC ", 9] },
  { id: "transport", kind: "paraphrase", rule: "normalize", instruction: normalize, items: ["qa9", "qa9"] },
  { id: "drift", kind: "unmatched", rule: "normalize", instruction: normalize, items: ["X_0", " 🐾 "] },
];
