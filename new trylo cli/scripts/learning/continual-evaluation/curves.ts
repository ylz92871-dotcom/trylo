import type { report } from "./metrics.js";
type Lines = ReturnType<typeof report>["curves"];
type Point = Lines[number][number];

const series = [
  { title: "累计首次完整通过率 (%)", y: (p: Point) => 100 * (p.firstRate ?? 0) },
  { title: "累计同类错误复发次数", y: (p: Point) => p.mistakesRepeated },
  { title: "方法资产数（轮后）", y: (p: Point) => p.assets },
  { title: "累计投放字符", y: (p: Point) => p.slotChars },
  { title: "累计模拟工作量（含准备与维护）", y: (p: Point) => p.cost.total },
  { title: "相对 B 的累计模拟节省（未校正交付质量）", y: (p: Point) => p.versusB.rawSaving },
];

const colors = ["#475569", "#008876", "#8c55bd", "#c34317", "#1376ca"];

function panel(lines: Lines, spec: typeof series[number], index: number) {
  const x0 = index % 2 * 600 + 94, y0 = Math.floor(index / 2) * 280 + 125;
  const values = lines.flatMap(line => line.flatMap(p => spec.y(p) ?? []));
  const low = Math.min(0, ...values), high = Math.max(1, ...values);
  const horizon = Math.max(2, ...lines.flatMap(line => line.map(p => p.step)));
  const x = (step: number) => x0 + (step - 1) / (horizon - 1) * 460;
  const y = (value: number) => y0 + 180 * (high - value) / (high - low);
  const parts = [`<text font-weight="bold" x="${x0}" y="${y0 - 19}">${spec.title}</text>`];
  for (const tick of new Set([low, 0, (low + high) / 2, high])) {
    parts.push(`<path d="M${x0} ${y(tick)}h460" stroke="#cbd5e1"/>
      <text text-anchor="end" x="${x0 - 9}" y="${y(tick) + 5}">${Math.round(tick * 10) / 10}</text>`);
  }
  for (const tick of [1, 12, 24, 36, 48, 60, 72].filter(n => n <= horizon)) {
    parts.push(`<text text-anchor="middle" x="${x(tick)}" y="${y0 + 202}">${tick}</text>`);
  }
  lines.forEach((line, i) => {
    let last = -1, path = "";
    for (const p of line) {
      const v = spec.y(p);
      if (v === null) continue;
      path += (p.step === last + 1 ? "L" : "M") + x(p.step).toFixed(2) + " " + y(v).toFixed(2);
      last = p.step;
    }
    parts.push(`<path fill="none" stroke="${colors[i]}" stroke-width="2.2" stroke-dasharray="${["none","9 3","5 3","none","2 3"][i]}" d="${path}"/>`);
  });
  return parts.join("\n");
}

export function svg(lines: Lines) {
  const keys = ["A 关闭", "B 普通返工", "C 冻结复用", "D 持续反馈", "E 去用户反馈"];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 930" font-family="Microsoft YaHei, sans-serif" font-size="15" fill="#192d45">
    <rect width="1200" height="930" fill="white"/>
    <text x="45" y="36" font-size="22" font-weight="bold">连续离线评测　受控响应与模拟成本</text>
    ${keys.map((k, i) => `<text fill="${colors[i]}" font-weight="bold" x="${95 + i * 210}" y="72">${k}</text>`).join("")}
    ${series.map((s, i) => panel(lines, s, i)).join("\n")}
    <text x="45" y="908">横轴为任务顺序。重合曲线的逐轮数值见配套数据。出现交付损失或费用未知时，账面节省不能证明回本。</text>
  </svg>\n`;
}
