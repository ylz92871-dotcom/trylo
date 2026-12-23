// A foreground opt-out is a request about this turn's resources, never a
// permission grant or a persistent preference. Recognise only unqualified
// imperatives. A particular skill, a historical example, or an ambiguous
// aside stays with the ordinary instruction-following path.
export type SkillUse = "ordinary" | "omit";

const zhScope = /^(?:(?:这|本)(?:次任务|轮任务|次|回|轮|一轮|一次|个任务|项任务)|现在|当前任务|接下来|此次|请你|请|你|务必|一律|都|先|暂时|全程|完全|绝对|也|再|任何情况下)/u;
const reject = /^(?:不要|请勿|不准|禁止|不允许|不许|不可|不得|严禁|别再|别|勿|无需|不必|不需要|不再|不能|不)/u;
const verb = /^(?:读取|打开|查看|查阅|搜索|检索|浏览|加载|启用|调用|使用|采用|套用|应用|参考|依赖|查询|访问|读|看|查|用)/u;
const target = /^(?:任何|任意|全部|所有|任何一个|任何一项|一切)?(?:的)?(?:技能|skills?)(?:库|列表|目录|索引|文件|文档)?(?:了|吧)?$/iu;

function chinese(clause: string) {
  let rest = clause.replace(/\s+/gu, "");
  for (let i = 0; i < 5; i++) rest = rest.replace(zhScope, "");
  if (!reject.test(rest)) return false;
  rest = rest.replace(reject, "");
  for (let step = 0; step < 5; step++) {
    rest = rest.replace(/^(?:再|去|主动|自动|自行|直接|额外|先|擅自|尝试)/u, "");
    if (!verb.test(rest)) return false;
    rest = rest.replace(verb, "");
    if (target.test(rest)) return true;
    const next = rest.replace(/^(?:或是|以及|或者|同时|并且|或|和|及|与|并|也|、|\/)/u, "");
    if (next === rest) return false;
    rest = next.replace(reject, "");
  }
  return false;
}

function english(clause: string) {
  const rest = clause.toLowerCase().replace(/[’]/gu, "'").replace(/\s+/gu, " ")
    .replace(/^(?:for (?:this|the current) (?:task|turn|request)|this time) /u, "").replace(/^please /u, "")
    .replace(/ (?:please|this time|(?:in|for|during|on) this (?:task|request|turn|run))$/u, "");
  if (/^no skills?(?: at all)?$/u.test(rest)) return true;
  const action = rest.replace(/^(?:(?:you )?(?:do not|don't|must not|never)|without|avoid|skip|disable) /u, "");
  if (action === rest) return false;
  const stem = action.replace(/(?:^| )(?:(?:a|the|any|all) )?skills?(?: library| index| files?)?(?: at all)?$/u, "");
  if (stem === action) return false;
  if (!stem) return /^(?:without|avoid|skip|disable) /u.test(rest);
  const steps = stem.split(/ (?:or|and|nor) | ?\/ ?/u);
  return steps.every(step => /^(?:automatically )?(?:use|using|load|loading|consult|consulting|read|reading|access|accessing|open|opening|invoke|invoking|apply|applying|browse|browsing|look up|rely on|fetch|call)$/u.test(step));
}

export function requestedSkillUse(text: string): SkillUse {
  const prose = text.normalize("NFKC")
    .replace(/~~~[\s\S]*?(?:~~~|$)|\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)/gu, "■")
    .replace(/^ *>.*/gmu, "■")
    .replace(/“[^”\n]*”|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"|\x60[^\x60\n]*\x60/gu, "■");
  for (const part of prose.split(/[\n。.,!;，；！]/u)) {
    const clause = part.trim().replace(/^(?:[-*] |(?:要求|注意|限制|约束|指令|规则):\s*)/u, "");
    if (clause.length > 0 && clause.length < 180 && (chinese(clause) || english(clause))) return "omit";
  }
  return "ordinary";
}
