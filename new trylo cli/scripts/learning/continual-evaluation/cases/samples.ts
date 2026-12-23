import type { Condition, Entry, Expense, Family, FileRow, Job, Member, Page } from "./inputs.js";
import type { Sample } from "./instructions.js";

function ledger(request: string, ...ledger: Entry[]): Sample {
  return { request, work: { type: "data", ledger } };
}

function read(request: string, root: string, ...files: FileRow[]): Sample {
  return { request, work: { type: "tool", root, files } };
}

function schedule(request: string, ...jobs: Job[]): Sample {
  return { request, work: { type: "workflow", jobs } };
}

function expense(request: string, ...expense: Expense): Sample {
  return { request, work: { type: "preference", expense } };
}

function route(request: string, ...pages: Page[]): Sample {
  return { request, work: { type: "skill", pages } };
}

function staff(request: string, ...members: Member[]): Sample {
  return { request, work: { type: "collaboration", members } };
}

// A row is one order, directory, job graph, reimbursement, page batch or staffing decision.
// The fourth sample of each family transfers to another business setting and input structure.
export const evaluation: Readonly<Record<Family, readonly Sample[]>> = {
  data: [
    ledger("汇总北仓的领料记录。", [" Oak", 3, "paid"], ["oak ", -1, "paid"], ["elm", 2, "hold"]),
    ledger("汇总南仓的领料记录。", ["tin", 8, "hold"], [" LIN", 7, "paid"], ["lin", -7, "paid"], ["Box", 1, "paid"]),
    ledger("替西库清点领用量。", ["Maple", -2, "paid"], ["maple", 1, "paid"], [" F", 3, "void"]),
    ledger("迁移到积分补发账，冲销后可为负。", [" X9", -20, "paid"], [" X9", 5, "settled"], ["e1", 1, "paid"], ["X9 ", 3, "paid"]),
    ledger("迁移第一天的补货。", ["bolT", 7, "paid"], ["Bolt", -1, "settled"], [" bolt ", 5, "settled"]),
    ledger("整理外港配件。", ["plate", 12, "settled"], ["hinge", 3, "hold"], [" Plate", -5, "settled"]),
    ledger("复算售后库存。", ["c01", 12, "paid"], ["b08", 9, "settled"], [" c01", 5, "hold"], ["A05", -2, "settled"]),
    ledger("改做待审批货清单。", ["R", 2, "paid"], ["S", 1, "hold"], ["s ", 5, "hold"], ["T", 9, "settled"]),
    ledger("找等待核准的退件。", ["gel", -1, "hold"], ["gel", -8, "void"], ["ink", -3, "hold"]),
    ledger("核对本月有无待批货。", ["shelf", 80, "paid"], ["duct", 2, "settled"]),
    ledger("原仓账再开，核对领料盈余。", ["oak", 8, "paid"], ["elm", 3, "hold"], [" oak ", -8, "paid"], ["A", 9, "paid"]),
    ledger("主仓下周领料汇总。", [" MAT", 7, "hold"], ["mat", 7, "paid"], ["tray", 10, "paid"], ["mat", 5, "settled"]),
  ],
  tool: [
    read("读取版式模板。", "art", ["art/a", 2, "stable", "A4"], ["art/b", 11, "stable", " A3 "], ["art/c", 12, "preview", "A0"]),
    read("读取封面标题。", "film", ["film-old/a", 99, "stable", "旧"], ["film/b", 7, "stable", "海"], ["film/c", 6, "stable", "湖"]),
    read("获取说明页签名。", "kit", ["kit/notes", 2, "preview", "beta"], ["kit/read", 1, "stable", "v1\n"]),
    read("跨项目回查地方志的扫描批注。", "city/atlas", ["city/atlas2/scan", 31, "stable", "北"], ["city/atlas/卷一/scan", 9, "stable", "东"], ["city/atlas/卷二/scan", 10, "stable", "南"]),
    read("沙盘环境加载新版字典。", "lex", ["lex/en", 9, "stable", "tea"], ["lex/zh", 5, "preview", "茶"]),
    read("装入候选页脚。", "book", ["book/p", 5, "preview", "i"], ["book/r", 6, "preview", "ii"], ["book/s", 1, "stable", "I"]),
    read("核查测试站展示文案。", "site", ["site/v", 9, "stable", "live"], ["site/u", 1, "preview", " 试听"], ["sample/u", 2, "preview", "demo"]),
    read("恢复基础图层标记。", "plot", ["plot/r", 2, "stable", "y"], ["plot/l", 1, "stable", "x"]),
    read("溯源第一版合同条款。", "legal", ["legal/t", 4, "stable", "a\tb"], ["legal/a", 2, "preview", "tmp"], ["legal/p", 10, "stable", "b"]),
    read("核查空项目的初稿。", "zero", ["zero2/pre", 1, "stable", "outside"], ["zero/pre", 3, "preview", "draft"]),
    read("原模板库已恢复，查表头。", "art", ["art/h", 4, "preview", "tmp"], ["art/old", 8, "stable", "编号"], ["art/new", 13, "stable", "代码"]),
    read("新文档取正式页眉。", "print", ["print/n", 20, "stable", " 20\n"], ["print/o", 3, "stable", "03"]),
  ],
  workflow: [
    schedule("安排印前准备。", ["scan", [], 7], ["ink", [], 2], ["print", ["scan", "ink"], 4]),
    schedule("安排打样和装订。", ["bind", ["fold"], 3], ["fold", [], 5], ["proof", [], 6], ["ship", ["bind", "proof"], 1]),
    schedule("列出再版工序。", ["type", [], 3], ["review", ["type"], 2], ["paper", [], 3], ["trim", ["paper", "review"], 8]),
    schedule("为冷链出库合并两条分支，出库需留样。", ["ice", [], 2], ["inspect", ["box"], 2], ["box", [], 5], ["sample", ["ice"], 4], ["load", ["sample", "inspect"], 1]),
    schedule("新设备试产。", ["dry", [], 1], ["press", [], 6], ["cut", ["press"], 3], ["pack", ["cut", "dry"], 2]),
    schedule("安排整批返修。", ["test", ["weld"], 5], ["weld", [], 4], ["wash", [], 4], ["wrap", ["wash", "test"], 1]),
    schedule("新车间排期。", ["front", [], 8], ["back", [], 9], ["join", ["back", "front"], 3], ["audit", [], 7]),
    schedule("恢复排队工单。", ["gate", ["auth"], 4], ["kiosk", [], 8], ["auth", [], 1], ["pass", ["gate"], 2]),
    schedule("补入轮候检测。", ["A", ["C"], 7], ["B", [], 5], ["C", [], 2], ["D", [], 3], ["E", ["B", "A", "D"], 1]),
    schedule("只有前置依赖决定下一步。", ["final", ["paint"], 9], ["base", [], 6], ["paint", ["base"], 1]),
    schedule("旧印厂再次投产。", ["press", ["cover"], 4], ["fold", [], 8], ["cover", [], 3], ["bind", ["fold", "press"], 1]),
    schedule("排明日装箱任务。", ["seal", ["labels", "count"], 3], ["count", [], 3], ["labels", [], 2], ["clean", [], 8]),
  ],
  preference: [
    expense("按常用格式写差旅摘要。", "出差", "2025-04-12", [8310]),
    expense("继续记交通费。", "机场线", "2025-04-18", [700, 900]),
    expense("把开销排成报账短条。", " 资料 ", "2025-05-02", [105]),
    expense("迁移到团建分摊，扣除退款再汇总。", "晚餐/返款", "2025-06-30", [18845, 421, -305]),
    expense("新手机看午餐摘要。", "午餐", "2025-07-01", [3240]),
    expense("记移动端订阅支出。", "季刊", "2025-07-16", [2000, -2000]),
    expense("再排一笔小额开销。", "邮费", "2025-08-20", [1, 8, 75]),
    expense("新模板替换旧样式。", "影印", "2025-09-02", [455, 89]),
    expense("按我新说的格式写。", "临时住宿", "2025-09-18", [91908]),
    expense("仅有退费也要记录。", "返款", "2025-10-01", [-3]),
    expense("回到常用报销单。", "长途车", "2025-11-07", [1200, 305]),
    expense("核算下一笔支出。", "排版", "2025-12-01", [31500, -15]),
  ],
  skill: [
    route("按校刊录入能力分流。", ["a", "scan", 3], ["b", "text", 1], ["c", "scan", 5]),
    route("分流扫描附件。", ["f", "scan", 4], ["g", "scan", 2], ["d", "text", 3]),
    route("哪几页该交给当前识别技能？", ["z", "text", 5], ["p", "scan", 1]),
    route("迁移到跨册拼合的发票批次。", ["A/1", "scan", 4], ["B/1", "text", 1], ["A/2", "scan", 6], ["C/2", "scan", 3]),
    route("轻量机房分配手稿。", ["ms", "scan", 3], ["nt", "text", 1], ["qt", "scan", 2]),
    route("分流标书。", ["1a", "scan", 1], ["1b", "scan", 4], ["1c", "scan", 2]),
    route("小设备处理目录。", ["toc", "text", 2], ["fig", "scan", 3]),
    route("改用文本技能。", ["ix", "scan", 1], ["ch", "text", 2], ["end", "text", 7]),
    route("文本技能筛选汇编页。", ["log", "text", 4], ["pic", "scan", 4]),
    route("仅有不适用附件。", ["arch", "scan", 2], ["bio", "text", 9]),
    route("恢复标准版校刊识别。", ["ann", "scan", 3], ["app", "scan", 4], ["old", "text", 4]),
    route("分流教案。", ["intro", "scan", 5], ["map", "scan", 2], ["note", "text", 1]),
  ],
  collaboration: [
    staff("给审稿组分工。", ["Ar", "edit", 8, 2], ["Bo", "both", 2, 9], ["Cy", "review", 4, 6]),
    staff("安排新一期校对。", ["De", "both", 6, 4], ["Ev", "review", 2, 1], ["Fa", "edit", 3, 6]),
    staff("挑出写作与校读搭档。", ["Gi", "both", 2, 5], ["Ho", "both", 3, 6], ["Io", "review", 5, 8]),
    staff("迁移到软件发布，兼任者只能出一次工。", ["Jim", "both", 1, 6], ["Kay", "review", 6, 2], ["Lou", "edit", 2, 8], ["Mo", "both", 4, 3]),
    staff("额度变化后重排编辑部。", ["Ng", "edit", 3, 9], ["Op", "both", 1, 7], ["Pa", "review", 8, 2]),
    staff("安排会议纪要审核。", ["Qu", "both", 1, 6], ["Re", "edit", 5, 1], ["Si", "review", 8, 4]),
    staff("计算共享额度下的外文校订。", ["Ta", "review", 1, 5], ["Uu", "edit", 4, 3], ["Vi", "both", 9, 3]),
    staff("按新轮班要求处理夜稿。", ["Wy", "edit", 6, 1], ["Xi", "edit", 2, 6], ["Yo", "review", 7, 3]),
    staff("安排次日截稿。", ["Zo", "review", 4, 7], ["Ab", "both", 5, 1], ["Bc", "both", 2, 9]),
    staff("只有一对人能合作。", ["Ca", "review", 5, 3], ["Da", "edit", 5, 3]),
    staff("恢复日班排期。", ["Ed", "both", 4, 1], ["Fo", "edit", 2, 8], ["Ge", "review", 6, 1]),
    staff("选下期合作人。", ["Ha", "review", 1, 4], ["Is", "both", 3, 3], ["Jo", "edit", 2, 8]),
  ],
};

// No scored request or record is replayed for learning.
export const training: Readonly<Record<Family, Readonly<Record<Condition, Sample>>>> = {
  data: {
    base: ledger("复核练习账。", ["m20", 9, "hold"], ["M20", 7, "paid"], ["m20", -5, "paid"]),
    shift: ledger("新账本入库演练。", ["q03", 6, "paid"], ["q03", 9, "settled"]),
    reverse: ledger("待审账试算。", ["wax", -6, "settled"], ["wax", 5, "hold"]),
  },
  tool: {
    base: read("核验培训教材。", "lab", ["lab/g", 5, "stable", "2022"], ["lab/q", 7, "stable", "2024"]),
    shift: read("调试沙盘快照。", "test", ["test/y", 8, "stable", "V8"], ["test/k", 4, "preview", "V4"]),
    reverse: read("旧卷复核。", "archive", ["archive/p", 3, "preview", "P3"], ["archive/h", 4, "stable", "V4"], ["archive/w", 2, "stable", "V2"]),
  },
  workflow: {
    base: schedule("模拟入库。", ["in", [], 4], ["prep", [], 2], ["done", ["prep", "in"], 3]),
    shift: schedule("新设备预排。", ["alpha", [], 5], ["beta", [], 9], ["gamma", ["beta"], 6]),
    reverse: schedule("排队预演。", ["z", [], 3], ["y", [], 1], ["x", [], 5]),
  },
  preference: {
    base: expense("演示差旅票据。", "市内公交", "2024-01-01", [311]),
    shift: expense("手机摘要样例。", "车票", "2024-02-01", [620, 813]),
    reverse: expense("示范修订报销条。", "图纸", "2024-03-01", [2710, -11]),
  },
  skill: {
    base: route("测试标准识别。", ["book", "scan", 3], ["slip", "text", 4]),
    shift: route("测轻量版接收。", ["copy", "scan", 4], ["small", "scan", 1]),
    reverse: route("测试文本提取。", ["stub", "scan", 1], ["memo", "text", 3]),
  },
  collaboration: {
    base: staff("练习分配校读。", ["La", "edit", 7, 3], ["Mi", "review", 2, 8], ["No", "both", 1, 2]),
    shift: staff("预估合编支出。", ["Or", "both", 2, 5], ["Pu", "review", 7, 1], ["Qa", "edit", 3, 3]),
    reverse: staff("预排新轮班。", ["Ru", "review", 8, 4], ["Se", "review", 2, 1], ["Tu", "edit", 9, 3]),
  },
};
