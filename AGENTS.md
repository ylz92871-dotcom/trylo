# Trylo 项目宪法：目录与开发纪律

适用于全仓及所有 Agent。子工程的架构、质量、许可证和发布合同继续生效；本文件统一文件落位与开发纪律，不授权改变产品机制。用户最新明确决定优先于旧文档。

## 所有代码改动必须加载质量技能

- **任何 Trylo 代码任务，在开始改动前都必须加载、阅读并应用唯一的 [Trylo 代码质量技能](new%20trylo%20cli/.agents/skills/trylo-code-quality/SKILL.md)。** 主 Agent 和参与改码的子 Agent 均须遵守；技能已经在当前任务上下文中加载时可复用，内容变化后须重新核对。
- 此要求覆盖全部产品工程及共享维护代码，包括源码、测试、脚本、构建配置、工具链和服务代码。不得以“不是 CLI”“不是 UI”“只是小改动”或技能未被自动列出为由跳过；应直接读取上述仓库路径。按所属工程执行检查，技能的 CLI 专用阶段和迁移规则只适用于对应 CLI 工作。
- **UI 改动必须同步检查并落实 Code 与 Work。** 同一能力的布局、交互、状态和反馈必须使用共享实现或同一接线规则，不能只更新一边、让另一边保留旧 UI。还须读取技能中的 [UI 可维护性规则](new%20trylo%20cli/.agents/skills/trylo-code-quality/references/ui-maintainability.md)，按影响对照验证两模式；领域专属数据可以不同，但不能据此维护两套相同功能的 UI。

## 根目录只呈现核心工程

根目录固定保留 `desktop/`、`new trylo cli/`、`desktop-services/`、`remote-relay/`、`mobile-app/`、`trylocode-site/` 六个产品工程，`docs/`、`scripts/`、`_workspace/`，以及必要的根配置和 `AGENTS.md`、`README.md`。`.git/` 是版本元数据；`.trylo/` 是产品原生工作区状态，包含用户会话和签名等私密数据，不为整洁擅自搬动。

- 核心源码、正式测试、固定测试数据、合同、许可证、依赖清单与锁文件、维护中的脚本和构建配置放在所属工程。
- 工程需要的一套 `node_modules/`、`dist/`、`target/` 等原生依赖与构建目录可留在所属工程；候选构建、历史副本、额外缓存和测试运行输出进入 `_workspace/`。
- Desktop 工具源与注册表由 `desktop-services/toolchain/` 持有。它们是维护中的运行/打包输入，不是研究缓存。
- 产品唯一执行引擎是 `new trylo cli/`。旧 CLI 已退役，源码与历史验证只保存在 `_workspace/archive/`；不得恢复运行器、设置切换、资源解析或打包入口。
- `@trylo/work` 已退出产品。不得把归档重新接成共享包、旧运行器或审批权威。当前能力分别归 Desktop 的结果、附件、预览和宿主协议模块。
- 正式设计、决策及维护说明进入 `docs/` 或工程文档。历史技术稿须标明状态，不能覆盖当前合同。

## 开发副产物只有一个总入口

**所有可指定位置的开发副产物都进入根 `_workspace/`，禁止散落到根目录、核心工程或源码旁。**

| 内容 | 位置 |
| --- | --- |
| 调查、实验、验证日志、失败证据、候选快照、过程记录 | `_workspace/tasks/<任务-日期>/` |
| 截图、录屏、生成报告、演示、安装包及交付产物 | `_workspace/artifacts/<任务-日期>/` |
| 比赛、演讲、媒体、历史演示项目与素材 | `_workspace/materials/<主题>/` |
| 第三方研究 checkout、参考资料及探索性副本 | `_workspace/research/<主题>/` |
| Agent 草稿、一次性脚本、探针、旧工具记忆 | `_workspace/agents/<工具或任务>/` |
| 额外缓存、隔离测试及临时输出 | `_workspace/cache/`、`_workspace/tmp/<任务>/` |
| 现用维护记录与运维证据 | `_workspace/operations/<主题>/` |
| Git 工作副本 | `_workspace/worktrees/<名称>/`，用 Git 维护登记 |
| 停用材料与历史代码 | `_workspace/archive/<主题-日期>/` |
| 迁移清单、恢复说明和定位表 | `_workspace/maintenance/` |

正式测试及 fixture 是工程基座；**测试执行产生的日志、数据库、截图和编译副本不是 fixture**。正式 ADR/验收摘要可留在工程文档中，链接 `_workspace/` 原始证据。不得以“正式证据”为由新增散落的原始输出。已冻结的历史证据不篡改正文或哈希，迁移由定位表与清单维持可追溯性。

根规则入口统一为 `AGENTS.md`。根 `CLAUDE.md` 和其他 Agent 历史目录已经退出当前规则入口；新版 CLI 不依赖这些文件。维护中的 CLI 技能放在 `new trylo cli/.agents/skills/`。新增外部工具的固定发现入口前，先说明真实消费者及不能指定路径的原因；不得自行新建另一套根 Agent 状态目录。

## 必须落实到写入方

1. 创建文件前先确定所属工程或上述分类。一次性内容直接写入 `_workspace/`，不能先随手写再等整理。
2. 开发/构建脚本默认输出使用 `scripts/workspace-paths.mjs` 或等价的工程相对定位；Python/PowerShell 同样以仓库 `_workspace/` 为边界。不得把此开发目录当作终端用户的产品运行目录。
3. 测试临时路径使用所属工程统一 scratch 入口；不要新增 `Temp/`、`tmp/`、`work/`、`output/`、`result/`、`dist-*`，不要向 `docs/` 写原始测试日志。
4. 已归档记录的路径适配使用维护定位表，不能依赖隐藏的兼容链接、放宽目录校验或伪造旧证明。
5. `node scripts/check-workspace-layout.mjs` 检查根入口和工程外围目录。维护检查规则时必须证明杂物会被拒绝、正式工程基座可以通过，不能靠宽泛排除把问题藏起来。现有物理阻碍只允许逐项登记，不能作为新增输出许可。

## 整理与交付纪律

- 先查实际消费者、Git 状态、嵌套仓库、工作副本登记、链接和活动进程。未跟踪或已忽略不等于可删除。
- 同盘可逆迁移，记录精确来源/去向；关键源码和元数据核对哈希。保留原有本地修改、失败证据和许可证，不擅自清理、覆盖、重置或提交。
- 每个产生开发或交付副产物的任务，结束前都要按 [任务产物收尾](new%20trylo%20cli/.agents/skills/trylo-code-quality/SKILL.md#clean-up-task-outputs) 清理本任务可重建且已无用途的产物。无论任务成功、失败或中止，都执行收尾；用到多个大构建时，验证完一批就清理一批。
- 活动凭据、用户运行状态和外部服务不作为普通杂物处理；不得改生产权限来完成目录美化。
- 只做与路径、完整性及受影响合同相关的本地检查。目录整理不授权付费模型、启用学习、全量回归、发布或安装。
- 完成报告必须列出未迁项与实际阻碍；不得把临时例外说成全部完成。当前迁移与恢复入口见 `_workspace/README.md` 和 `_workspace/maintenance/PENDING-MOVES.md`。

## Cross-platform ownership

The current architecture is docs/architecture/README.md. Shared product behavior stays in its owning module. Cross-cutting native Desktop operations belong to desktop/src-tauri/src/platform/, CLI OS mechanics to corresponding adapters, and computer-control integration to desktop-services/src/tooling/computer-control/. Feature-specific browser and preview backends remain with their owning feature and select the appropriate platform implementation there. Build scripts belong to desktop/scripts/build/shared/ or their platform directory. Register real tools through existing manifests and health checks. Document pending integration honestly. Preserve shared permission, cancellation and recovery contracts. Code and Work use the same interface and wiring.
