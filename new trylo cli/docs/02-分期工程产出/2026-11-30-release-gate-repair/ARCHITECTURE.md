# 发布门禁修复：模块职责与核验范围

日期：2026-11-30。范围：Trylo CLI 当前源码及 Desktop 2.2.0 的源码发布准备。

## 保持的系统边界

Execution Loop 仍拥有任务执行、工具调度、审批、取消与恢复；学习子系统使用既有端口，Permission 仍是权限唯一所有者。学习事实只通过共享 Board 的既有读写口持久化。本轮未增加依赖、执行入口、持久化格式、学习机制或授权渠道。

本轮将过长模块中的公开 DTO、纯投影、展示、事务机械过程与流事件归并分开。原公共模块继续导出原有名称，原执行状态及资金绑定仍由原 owner 持有。Method 流响应的事件折叠与 transport 生命周期分开；原有错误分类、用量结算、取消及清理顺序保持。Method admission、复议绑定与观察筛选按既有职责分解。

## 职责提取映射

以下路径以 `src/internal/` 为基准。新模块位于原 owner 内，旧公开导入路径通过显式 re-export 保持兼容。

| 原模块 | 提取模块 |
| --- | --- |
| `credentials/verbs.ts` | `credentials/credential-ledger-views.ts` |
| `learning/agent/subsystems/method/domain/contracts.ts` | `learning/agent/subsystems/method/domain/failure-families.ts` |
| `domain/schedule.ts` | `domain/schedule-settlement.ts` |
| `loop/runner.ts` | `loop/runner-contract.ts` |
| `loop/method-feedback-channel.ts` | `loop/method-feedback-instruction.ts` |
| `loop/method-signal.ts` | `loop/method-signal-contract.ts` |
| `loop/runner-effects.ts` | `loop/tool-execution-gate.ts` |
| `loop/runner-effects.ts` | `loop/execution-state-query.ts` |
| `loop/turn-diff.ts` | `loop/turn-diff-contract.ts` |
| `surface/cli/args-providers.ts` | `surface/cli/args-providers-contract.ts` |
| `surface/cli/args-run-options.ts` | `surface/cli/args-permission-options.ts` |
| `surface/cli/args-watch.ts` | `surface/cli/args-watch-contract.ts` |
| `surface/cli/central-runtime-materials-session.ts` | `surface/cli/central-runtime-session-projection.ts` |
| `surface/cli/commands-schedule.ts` | `surface/cli/schedule-refusal.ts` |
| `surface/cli/commands-session.ts` | `surface/cli/session-command-failures.ts` |
| `surface/cli/providers-wiring.ts` | `surface/cli/provider-declaration.ts` |
| `surface/cli/repl.ts` | `surface/cli/repl-session.ts` |
| `surface/cli/run-one-turn.ts` | `surface/cli/fallback-turn.ts` |
| `surface/cli/stream-projection.ts` | `surface/cli/terminal-diagnostic.ts` |
| `surface/cli/tui/composer.ts` | `surface/cli/tui/composer-contract.ts` |
| `surface/cli/tui/slash-actions.ts` | `surface/cli/tui/tool-result-details.ts` |
| `learning/agent/subsystems/method/orchestration/experience-runtime.ts` | `learning/agent/subsystems/method/orchestration/experience-runtime-contract.ts` |
| `learning/agent/subsystems/method/domain/experience-state.ts` | `learning/agent/subsystems/method/domain/experience-validation.ts` |
| `learning/agent/subsystems/method/orchestration/experience-runtime.ts` | `learning/agent/subsystems/method/orchestration/experience-runtime-state.ts` |

## 静态门禁修正

- Learning isolation 按解析后的目标路径识别执行实现；子系统自身的 `domain`、`provider` 名称与 canonical type-only 端口不再被目录片段误判。既有 Check/Skill 执行桥和唯一 test-support fixture 使用精确文件登记，其他文件仍扫描。正反样例证明真实执行实现被拒绝、纯领域及端口类型允许。
- Learning IO 边界补齐既有 Board、Check、Skill host 与测试夹具的精确归属记录。未新增目录级排除，新的相邻文件仍受扫描。既有网络/权限违规注入检查保留。
- Verification Authority 的构造能力扫描区分运行时导入和纯类型导入；仅登记实际创建 registry 的既有 CLI 组合根。纯合同层、Board reducer 和其他 writer 限制保留。
- MCP broker 失败转换模块属于既有 MCP transport 到 canonical ToolOutcome 的适配，不是新的工具执行或权限 owner。扫描保留这一精确映射。
- Method Board 进口清单补齐既有历史、研究、恢复与 focused adapters；所有接口仍指向同一个共享 Board writer，原始文件写入及生产导入测试支撑的拒绝检查保留。
- 原文件/函数阈值及 runner 冻结阈值没有提高；新提取文件已加入原体积清单，避免提取后退出覆盖面。

## 分阶段验证

本轮 7 个架构专项在真实源码 loader 下通过 49 项。随后扩大到 31 个受影响测试文件：286 项中 285 项通过；一个 fallback-turn 用例在源码执行模式下不能读取只在编译产物中存在的 Windows stdin host `.js` 资源。该启动失败完整保留，不能记作产品行为通过；最终应使用正常编译的 dist 重新核验该用例。

全量 typecheck、正常 verify 及最终发布绑定由主任务收口；本记录不以源码 loader 执行替代类型检查，不宣称安装、付费模型或其他平台已验证。原始日志仅保留在开发任务区，不随公共源码分发。


## 发布前全量复验（2026-12-01）

本节记录公开 Windows 候选的最终正常 CLI 验证。生产源码对应已推送检查点 `1a3f6e7fd67baee0e5a45c8aff8288a068f8838f`，同时包含本次提交的 Desktop stdio 测试夹具；不能将早期未提交该夹具的源码描述为同一测试快照。后续正式发行标签绑定最终说明提交，生产代码保持该检查点内容。

正常执行 `node scripts/quality/verify.mjs`，退出0，11/11步骤通过，用时1548.35秒。37组原始TAP逐组求和：8,635 tests、8,633 pass、0 fail、0 cancelled、2 skipped。两个跳过项分别是Windows不可观察的POSIX 0600 ledger权限，以及POSIX允许而Windows保留的设备文件名。38项协议合同和转换矩阵另由原门禁执行，不与TAP计数相加。此前源码loader缺失Windows编译资源的局部启动失败，已由本次正常编译执行覆盖。

Desktop stdio夹具的原10秒看门狗曾在正常进程完成前终止子进程。本轮全套中的允许审批用例实际10034毫秒，拒绝9458毫秒、EOF取消9276毫秒，均保留审批前不得写入、拒绝无写入、取消和单一终态断言。本次仅将夹具看门狗改为30秒并增加明确超时诊断，未增加产品运行时限。已验证夹具的LF规范化SHA256为 `054a074c80879ae559f5d12bf510a72a11a134aff53b3ea0826cda2a93acd54e`。

Windows其他writer intent在枚举后进入删除中状态的EPERM按竞争处理；主锁IO错误、未知owner与原写入权威保持。全套中的四个独立恢复进程实际Board写入场景通过。项目规则的物理路径与工作区祖先边界、协作检查凭证覆盖完整状态，以及workflow使用原授权的focus revision修复，也由本轮全套覆盖；Permission和Board仍是既有唯一所有者。

打包前封存6,278个CLI文件，完整全量复验后无新增、缺失或字节变动。5,367个dist非生成清单文件与907个依赖/package文件逐字节匹配。普通verify第8步重新生成的 `dist/sbom.json` 与 `dist/THIRD_PARTY_NOTICES.md` 是原始dist的两处差异：发布清单生成器记11个分发组件，许可证检查生成器记10个包并含时间戳。安装包继续使用已封存的发布清单，不将原始dist整体描述为相同。

原始完整报告、37组TAP和逐文件绑定保留于开发任务区的 `failure-diagnosis/final-cli-verify-result.json`、`final-cli-verify-tests.tap`、`final-cli-verify-binding.json`，不随公开源码分发。新Windows安装包与发行绑定见下节；未执行原生安装、付费模型或macOS/Linux构建。


## Windows安装包与发行绑定（2026-12-01）

正常准备、Desktop类型检查、Vite、Rust release和beforeBundle预览检查均通过。完整正常构建随后仅在NSIS读取266字符的Playwright资源路径时退出1，原结果保留。单独包装恢复仅将File及MAINBINARY读取前缀映射到同一持久目录的短路径：23,720处输入前缀、最长266→206字符；逆向文本与原脚本相同，最长输入SHA相同，压缩参数及安装命令不变。

实际makensis退出0，输出 `Trylo_2.2.0_x64-setup.exe`，374,632,694字节，SHA256为 `449737c8f893df5d7074d9e195a4dd3b6a22ea79fcedc2e92f19c98254ab625c`。执行包装层曾返回143，单独保留该事实；编译器实际0、复制后双哈希断言、最终回执及临时盘符清理均独立确认。不能把原完整构建的退出1或执行包装层143改写为0。

新安装包全归档检查退出0，23,727个归档项、1,260,512,174未压缩字节。安装清单含23,726个payload文件，二者计数范围不同。实际提取并逐文件SHA核对6,294项，覆盖全部6,278个封存CLI文件、Node、服务宿主、软件工作区辅助脚本及内置工具入口。原生FileVersion与ProductVersion均2.2.0，签名状态NotSigned。三次独立打包CLI进程验证未知历史结果保持、历史写入不重放、0付费调用；安装器和原生GUI未执行。

发行前生产源码保持 `1a3f6e7` 的内容，已验证夹具及验收记录以 `56beb9f` 补推，Windows、Linux、macOS平台合同CI均实际通过。最终标签仅进一步记录本节及发行说明；完整源码提交与安装包SHA由随发行提供的 `release.json` 和 `SHA256SUMS.txt` 绑定。预览引擎源码伴随包也沿用正常beforeBundle通过的版本与哈希。其他平台保留各自已有版本，网站未部署。

本地新证据索引为 `final-installer-checks.json`、`installer-inspection.json`、`installer-integrity-repaired.log`、`nsis-repaired-short-path-receipt.json` 及 `failure-diagnosis/final-nsis-execution-check.json`；它们位于开发任务区，不随公开源码分发。可读性、可维护性与既有架构边界检查通过；没有新增产品依赖、执行入口、状态或权限所有者。
