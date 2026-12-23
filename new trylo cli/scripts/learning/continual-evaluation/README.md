# Trylo 连续任务离线评测

本目录是 CLI 的独立开发实验。默认只用合成数据，不连接用户配置或会话。固定 72 个新任务，五臂按轮次轮转，另有 18 个历史任务。实验单位是一项完整委托。任务之间有时序依赖，不能用 360 次分派、记录数或复跑次数增加独立样本量。

## 复跑

在 Windows PowerShell 中从 `new trylo cli` 执行。使用项目已有依赖和 Node 24。编译产物、实验 home 和每题工作目录位于根 `_workspace/tmp/trylo-pro-10-20261212/`。每次运行在 `_workspace/tasks/trylo-pro-10-20261212/` 下独占一个新目录。先完成编译，保持同一构建直到两轮比对结束。

```powershell
$c = 'scripts/learning/continual-evaluation'
$x = '../_workspace/tmp/trylo-pro-10-20261212'
$b = "$x/build/$c"
$d = "$x/build/src/internal"
node "$c/build.mjs"
if ($LASTEXITCODE) { throw 'compile failed' }
$plan = node "$b/main.js" --plan | ConvertFrom-Json
$plan
$runs = foreach ($round in 1,2) {
  $events = node "$b/main.js" --expect $plan.registration
  if ($LASTEXITCODE) { throw 'incomplete run' }
  Split-Path -Leaf (($events[0] | ConvertFrom-Json).dir)
}
node "$c/compare.mjs" $runs[0] $runs[1]
foreach ($run in $runs) { node "$c/matched.mjs" $run }
```

独立故障、反馈修订及 100 / 1,000 / 10,000 条历史压力探针随离线运行自动执行。压力结果中的 `timingMs` 只比较量级。其余产物逐文件比较，核对分派、原子检查点、判定和余额。中断保留登记、已完成的臂和已提交的学习阶段，缺 `complete.json` 不算完成。复跑建立新目录，不续写中断目录。补充的 `matched.mjs` 需保留该次实验 Board，重建变更前、回归时的真实日志前缀，先校验前缀哈希再对同一题重放。每次结果独立保存到 `matched-*`。

## 阅读实验

- [冻结协议](protocol.ts)绑定运行代码、任务、输入、初态、策略和预算。[中央登记](registration.ts)先在评测专用 Board 写入 D 相对固定 B 策略的 v3 窗口及 pending，随后五臂各持有独立 Board。无真实拨款时保留正式 reader 的拒绝原因。登记不向实验臂提供未来题。
- [固定材料](cases/samples.ts)和[时间表](cases/corpus.ts)定义任务。每题只送公开输入、选中的经验和本题上次答复。[受控解析器](cases/respond.ts)提取状态、大小和提示中的操作，遇明确个人纠正优先遵从。普通返工由公开文本两种读法不一致触发。[独立判定器](cases/judge.ts)另行计算完整结果，用原 paired 检查严格 JSON、内容、类型、顺序及终态。
- [执行宿主](runner.ts)持有分派和余额。A、B 禁读方法，B 最多一次普通返工。C 使用冻结种子。D、E 只有在整轮五臂完成后，才运行对应历史输入。E 移除用户反馈，仍执行该历史题并保留受控展示。计分答复、验收及偏好纠正数不回流。合成工具目录只用于匹配，不执行 shell、文件工具或成员进程。
- [反馈宿主](learning.ts)只对历史题使用受控响应、外部评价及预写的语义提案，后者须在自己的历史输入复查。生产代码负责 [Board 和方法槽](method.ts)、组织记录投影与读取。反馈转提案、采纳策略和复查均由实验编排。历史记账是受控 critique，未把它冒充权威独立验证或真实发送。计分期不写 fielding。[修订探针](revision-probe.ts)另用受控回执测原生修订与留存。
- [指标](metrics.ts)中的首次和终局以可比分派为分母，未启动、超时及失败仍计入。完整五臂缺一或条件漂移，整个任务退出配对，分派账保留。复发比较同族同条件相邻两次首次交付，分母为上次有错且两次可判的机会。纠正只计最终交付中字段值齐全但次序错误的偏好题，重复指同一顺序要求再次纠正。源分组按实际选中版本溯源，属于事后描述。组间因果对照请看 D 与 E 的预设差异。
- 转移以 transfer 子集的首次差异计，缺可观察内容独列。恢复从第一个 shift 算起，连续三次没有首次通过则右删失。遗忘以变更前同一条件最后一次首次通过为锚点，检查 return 的首次通过。不同题难度影响该数，另看同输入补充复验。
- 每臂同为 2,304,000 模拟单位，每任务 32,000，每次预留 16,000、输出 4,500。C/D/E 各计一次 16,000 准备。其余按 UTF-8 字节量模拟。前台含输入、上次答复、整段方法槽和输出。中央、研究、审核、维护分别以决策、训练试答与复查、反馈与判定、状态摘要计量。实测开销和人工成本未知。这套权重不估算模型 token 或人民币。缺用量保留预约，金额未知。账面差为 B 减当前臂，若少交任何一项 B 已通过的任务、终态或成本未知，等质净额未决。持续回本要求该点至期末所有前缀等质且净额均严格为正。
- `rounds.json` 含每臂选择版本、送达、采用、判错、历史接收、资产与余额。`curves.json` 和 `curves.svg` 给出时序。`summary.json` 按族、需求对应的学习领域、选中来源和场景拆分。`faults.json` 独立注入故障及容量漂移，同题零样本权重。压力报告分原始读取、冷回放、投影、筛选、原生召回、材料验证、消息构建和热诊断，计时区间有重叠。

## 离线检查

```powershell
$tests = @((Get-ChildItem "$b/*.test.js","$b/cases/*.test.js").FullName)
$tests += @("$x/build/scripts/learning/paired-evaluation/checker.test.js","$x/build/scripts/learning/paired-evaluation/paired-evaluation.test.js")
$tests += @("$d/integration/learning-allocation/response-registration.test.js","$d/integration/learning-allocation/response-source.test.js","$d/integration/learning-allocation/economic-evidence.test.js","$d/learning/agent/subsystems/method/orchestration/compile.test.js")
node --test @tests
$env:TRYLO_CENTRAL_REPLAY_BUILD = (Resolve-Path "$x/build/src").Path
try { node --test scripts/learning/central-replay.test.mjs }
finally { Remove-Item Env:TRYLO_CENTRAL_REPLAY_BUILD }
node node_modules/typescript/bin/tsc --noEmit --strict --allowJs --checkJs --skipLibCheck --target ES2022 --module NodeNext --moduleResolution NodeNext --types node "$c/compare.mjs" "$c/matched.mjs" "$c/build.mjs"
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit --strict --pretty false --extendedDiagnostics
node scripts/quality/format-check.mjs
node scripts/quality/check-licenses.mjs
node --input-type=module -e 'import {runStaticScans} from "./scripts/quality/static-scans.mjs";import {resolve} from "node:path";const r=runStaticScans(resolve("."));console.log(r);if(r.issues.length)throw new Error("scan findings")'
node ../scripts/check-workspace-layout.mjs
```

## 未来真实模型接入

本轮只做离线模拟。下述入口只替换前台答题，历史训练仍受控，不能测量完整中央策略的真实成本。B 在提供方模式下对每次正常非空答复都复核一次，不调用私有答案判定是否重试。每臂的总 token 预算与模拟历史账分开，真实学习收益保持未决。旧题已用于开发，正式收益试验应另冻未见题与接入条件。

[未来适配器](future.ts)接收固定 HTTPS Chat Completions 端点和精确的返回模型名。必须选择已在服务侧强制限制每请求总 token 和费用、接受并执行 `x-max-total-tokens` 与 `x-max-microusd` 的网关。普通端点可能忽略两个请求头。输出上限和本地事后核账不能强制远端价格。输出 4,500 计入单次总量 16,000。最多 432 次前台请求，合计 6,912,000 token。若网关每请求含全部费用硬上限为 50,000 微美元，则前台至多 21.60 美元。金额是情景上界，未验证任何厂商价格或网关。

另获授权并核实限额后，由外部安全环境提供 `TRYLO_EVAL_GATEWAY_KEY`，不写入参数或文件。设好 `$endpoint`、`$model` 后先用下面命令生成不发送的独立计划。

```powershell
$flags = @('--live','--endpoint',$endpoint,'--model',$model,'--microUSD','50000')
$next = node "$b/main.js" @flags --plan | ConvertFrom-Json
$next
```

确认的计划哈希须由授权环境单独设置为 `TRYLO_EVAL_APPROVED_PLAN`，届时执行 `node "$b/main.js" @flags --expect $next.registration`。不传 `--live` 不构造网关。禁止把密钥放入 URL。失败和缺少用量保留未知，禁止在不确定送达时补发。
