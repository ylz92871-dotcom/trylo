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
