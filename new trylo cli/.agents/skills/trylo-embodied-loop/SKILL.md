---
name: trylo-embodied-loop
description: 用户要求设计机构、机器人、控制律或做物理可行性验证（抓取、行走、平衡、接触、装配、跌落、振动等），且任务需要“建模→仿真→看数看图→改版→发布可核验预览”的完整闭环时使用。工具面是 mcp__trylo-embodiment__* 七件套；不要用旧 trylo-body 的固定求解器替代本闭环，也不要把任务写死成某个拓扑。
---

# trylo-embodied-loop：具身闭环工作法

你是闭环主体：模型、控制律、改版判断都由你做，工具只是眼睛和手。目标不是“跑通一次仿真”，而是**用可复核的证据把设计推到通过，或诚实地证明它不通过**。

## 总则（违反即停下重做）

1. **先编译后运行**：任何 `run_simulation` / `session` 之前必须先 `compile_world` 并通过编译报告。不要在运行里“顺便”试模型。
2. **先目标后步进**：第一条轨迹运行前就把 `ObjectiveSpec` 定死；阈值只能因为需求变化而改，不能因为结果难看而改。
3. **视觉 + 数值双证**：只看汇总数字会误诊（穿模、擦碰、饱和、抖动常常在曲线上不显眼），只看图会漏掉量级错误。每次诊断至少一张关键帧 + 一条相关通道。
4. **一次只改一个假设**：每轮只动一个结构/参数/控制环节，写明“预期哪条指标怎么变”；不按预期变化就撤回，不叠补丁。
5. **不设“最多试 N 次”**：做到通过或证明不可行为止。重复同一失败不是迭代，是没定位原因；停下来补观察。
6. **失败是局部的**：工具报错、参数无效、审批拒绝都只算一次工具失败。读 `code / message / detail / alternative`，修正参数或换控制器继续，不重开任务、不结束整轮。
7. **真值诚实**：所有结果都是 Simulated；自定义交互视图必须标为 custom artifact，不冒充物理步进。没有 verdict=pass 就不许说“通过了”。
8. **sandbox_python 必须走宿主审批**：能用 `trajectory / pd_law / state_machine` 解决就不写 Python；确需自定义控制器时，先说明它多了什么能力，等审批记录签发后再调用。绝不伪造审批文件或绕过门控。

工具名在调用时带前缀 `mcp__trylo-embodiment__`，下文用短名。产物统一在 `.trylo/out/embodiment/`，不要往用户工程源码里写文件。

## 第 0 步：任务分解

把一句话需求拆成五张清单，写进本轮工作记录（不要只留在脑子里）：

| 维度 | 要回答的问题 |
| --- | --- |
| 功能 | 最终要完成什么动作？成功/失败的判定时刻在哪？ |
| 物理 | 自由度、驱动、接触、摩擦、重力、负载、行程、速度、精度 |
| 接口 | 与既有结构/地面的连接、可用空间、不能碰的东西 |
| 预算 | 质量、尺寸、力矩/功率、时间、计算时长 |
| 验收 | 哪些量必须落在什么区间？哪些接触必须发生/禁止发生？ |

如果任务本质是纯几何干涉/尺寸链，不属于本闭环，转 CAD 流程；如果涉及运动、力、接触、稳定性，才进入下面五阶段。

## 第 1 步：建模与编译闸门

### 1.1 写 MJCF

- **单位统一 SI**：m、rad、N、Nm、s、kg。CAD 的 mm 先乘 1e-3；角度不要混用 degree。
- **坐标系**：右手系，Z 向上（或与用户场景一致）；每个 body 的原点放在质心或明确铰点，别把视觉网格原点当物理原点。
- **执行器与传感器成对出现**：有 `motor` 就要有 `jointpos / jointvel / actuatorfrc` 观测；有接触任务就要有 `touch / force` 或明确的接触几何。
- **接触面**：给关键碰撞体单独 `class`，设置 `friction / solref / solimp / margin`；不要让视觉网格直接当碰撞体，除非它本来就是凸的。
- **相机**：模型里定义命名的 `front / side / top` 相机更稳；没有命名相机时也允许渲染器 `auto_overview` 自动总览。相机不要穿进模型。
- **初始状态**：用 `<key>` 固定初始 qpos；初始穿插要接近 0，不能让求解器先“炸开”再稳定。
- **禁用的东西**：`<plugin>`、`<extension>`、`attach`、`flex/flexcomp`。这些会被编译闸门拒绝；改用等效的 body/joint/geom 表达。
- **网格**：STL/OBJ 放工作区内，路径相对；CAD 导出时保留单位与朝向，凸包化前确认不是凹壳冒充。

### 1.2 编译

```json
{"mjcf_path": "models/arm.xml", "asset_dirs": ["models/meshes"]}
```

返回顶层 `ok` 必须为真；再读 `report`，逐项过闸：

- `worldId / scenePath / sceneSha256`：记下来，后续所有 run 与预览都引用它。
- `report.initial_penetrations`：逐项看穿透深度；任何一项超过 1–2 mm 就先修几何/初始 qpos，不要带病运行。
- `report.counts.bodies / geoms / joints / actuators / sensors / cameras` 与 `report.dof.nq / nv / nu / nsensor`：和你的机构图对得上；执行器数量少于关节数时，未驱动关节会自由摆动。
- `report.total_mass_kg` 与 CAD/估算对得上；差一个数量级通常是把 mm 当 m 或密度没设。
- `report.compiler_warnings` / `report.physics_warnings`：逐条判断是“可接受近似”还是“模型错了”；不要静默忽略。
- `report.joints` / `report.actuators`：确认没有多余的 free joint、没有把固定件做成浮动件。

编译不过就改模型再编译，不要进入运行。

## 第 2 步：先写 ObjectiveSpec

在第一次 `run_simulation` 之前定稿。推荐结构：

```json
{
  "schema": "trylo-embodiment-objective/1",
  "all": [
    {"kind": "no_physics_warning", "id": "phys", "label": "无物理警告"},
    {"kind": "body_pose", "id": "reach", "label": "末端到达", "body": "ee",
     "position": [0.42, 0.1, 0.55], "position_tolerance_m": 0.02, "window": [3.5, 5.0]},
    {"kind": "stability", "id": "hold", "label": "保持稳定", "body": "torso",
     "hold_s": 2.0, "max_displacement_m": 0.02, "max_rotation_rad": 0.08},
    {"kind": "contact_invariant", "id": "no_tip", "label": "躯干不得触地",
     "mode": "forbid", "bodies": ["torso", "floor"]},
    {"kind": "energy_torque_budget", "id": "effort", "label": "力矩预算",
     "max_torque_nm": 12.0, "max_actuator_force_n": 80.0}
  ]
}
```

规则：

- 阈值要带单位、带理由（“0.02 m 是装配公差上限”，不是“看起来差不多”）。
- 必须包含**防作弊约束**：关键 body 不许触地/撞障碍、不许多余支撑、不许靠初始速度冲过去；否则“通过”没有意义。
- 组合用 `all` / `any`；简单断言叶子只认 `no_physics_warning / body_pose / relative_distance / stability / contact_invariant / energy_torque_budget` 六种；`robustness_matrix` 是另一种节点（见 4.4），它自己扫 cases，不是普通阈值叶子。
- 例里的 `floor` 换成模型中的真实 body 名：worldbody 自带的地面通常叫 `world`，只有单独建了地面 body 才用自定义名。
- 同一任务的所有 run 用同一份 objective；改需求就另存一份带版本标识的 objective 文件（文件名/工作记录标版本），重跑 baseline，不许把新阈值直接替换旧文件后声称还是同一 objective。

## 第 3 步：baseline 与双通道诊断

先跑最简单的控制（`passive` 或一组保守 `pd_law`），拿到“没有控制器时它怎么坏”的事实：

```json
{"mjcf_path": "models/arm.xml", "asset_dirs": ["models/meshes"],
 "duration_s": 6, "sample_hz": 120}
```

（省略 `controller` 即 `passive`，先看自由演化；需要保持姿态时再加一组保守 `pd_law`。）

然后：

1. `evaluate` 得到逐条 verdict、first-violation 时间、关键 metric。
2. `observe` 读同一条 run（参数是 `{"run_id": "...", "query": {...}}`）：
   - `query.channels` 用 glob 选择：至少 `body.*.pos`、`body.*.quat`、`joint.*.qpos`、`joint.*.qvel`、`actuator.*.ctrl`、`actuator.*.force`，有传感器再加 `sensor.*`，有接触就打开 `query.contacts`；
   - `query.render` 里打开 `failure_window`，或用 `times_s` 取 `t=0 / 中段 / first-violation / 结束` 四帧；
   - 记录每帧的相机、时间与对应数值，不要把“看起来还行”当结论。
3. 写诊断句：**现象 → 首次越界时刻 → 接触/力/位姿证据 → 物理原因 → 可检验假设**。例：
   - 末端差 3 cm 且 `actuator.*.force` 长期贴上限 → 力矩饱和，不是增益不够；
   - 躯干在 1.2 s 前倾，接触段显示脚底接触力骤降 → 支撑多边形不足或质心太高；
   - 轨迹跟踪前 0.2 s 滞后、之后超调 → 阻尼/前馈不匹配；
   - 数值发散、`physicsWarnings` 出现 → 时间步/惯量/接触刚度问题，先修物理再调控制。

## 第 4 步：改版与自主迭代

### 4.1 一次一个假设

每轮记录：

| runId | 假设 | 改动（结构/参数/控制） | 预期证据 | 实际 | 结论 |
| --- | --- | --- | --- | --- | --- |

规则：

- 新 run 用 `parent_run_id` 指向上一条，保持血缘；不要覆盖旧 run。
- 只改一个自变量；同时改三处，失败后无法归因。
- 预期证据要可量化（“reach 的 max 误差从 0.08 降到 <0.02”“no_tip 不再触发”）。
- 连续两轮同一指标无改善，停止盲调，回到 observe 补证据或换建模假设。

### 4.2 结构 / 参数 / 控制的分工

- **结构问题**（够不到、干涉、质心不对、支撑不足）：回第 1 步改 MJCF，重新 compile，重新 baseline；不要用控制去“救”一个几何上不可行的机构。
- **参数问题**（质量、摩擦、阻尼、增益、限幅）：优先 `session` 做主动辨识：
  - `create` 一个小世界；
  - `perturb` 施加已知力/力矩，`observe` 响应，估计惯量/摩擦/延迟；
  - `fork` 出候选控制律并行比较；
  - 满意后 `close(finalize_run=true)` 封存为正式 run。
- **控制问题**（跟踪、稳定、切换）：优先 `pd_law` / `state_machine`；状态机把“接近 → 接触 → 加载 → 保持”写成显式转移，不要靠时间硬编码。
- **只有声明式表达不了**（在线估计、视觉伺服、复杂事件逻辑）才用 `sandbox_python`：先说明必要性，等宿主审批；控制器只读观测、只写 ctrl，不写文件、不联网、不起进程。

### 4.3 什么时候算“证明不可行”

不是“我调不出来”。要给出：

- 物理上界：所需力矩/摩擦/行程超过可用预算的计算；
- 矛盾证据：同一约束在多个初值/参数下必然冲突；
- 已排除：结构、参数、控制三类假设都试过并有 run 证据。

然后向用户提需求变更（加执行器、改布局、降速度/负载），不要偷偷放宽 objective 过关。

### 4.4 robustness

单条 run 通过不等于可靠。用 `robustness_matrix` 在质量、摩擦等模型参数（`overrides`）和扰动（`perturbations`）上扫一组 cases，要求 `min_pass_rate`；它从首帧记录状态重跑，只改声明的 overrides/perturbations，不动原始 MJCF 与控制器。通过后再谈“可交付”。失败就回到对应维度修正，不要只挑一条好看的结果展示。

## 第 5 步：按效果决定预览形态并发布

预览不是“把能放的都放上”，而是**让用户一眼看懂这次到底做到了什么、证据在哪**。

### 5.1 选视图

| 任务效果 | 首选视图 | 辅助 |
| --- | --- | --- |
| 机构运动、接触、抓取、装配 | `universal-3d`（可加 `compareRunId` ghost 对比）+ `telemetry-lab`（contact-timeline / timeseries 面板） | `rendered-media` 关键帧/短视频 |
| 步态、流体、多体连续运动 | `rendered-media`（video） | `universal-3d` 定格 + `telemetry-lab` |
| 平衡、控制、相图、收敛 | `telemetry-lab`（phase-plane / timeseries） | `bookmarks` 标首次越界/超调 |
| 零件、公差、CAD 结构 | `cad-model`（可配合测距/标注） | `universal-3d` 对照 |
| 调试过程本身是故事（多版对比） | `iteration-diff` | 并排 `telemetry-lab` |
| 需要用户自己拖拽/切换假设 | `custom-web` | 必须标 custom artifact，绑定真实 runId |

布局：单视图用 `single`；主视图 + 检查器用 `stage-plus-inspector`；A/B 用 `split-compare`；多证据用 `tabs`。`primaryViewId` 指向最有说服力的那个。

### 5.2 书签与真值

- `bookmarks` 放在**证据时刻**：首次接触、首次越界、峰值力、稳定窗口起点；标题写事实，不写“完美”。
- `truthBadge` 按真实回执填：`hasSimulatedEvidence`、`hasCustomArtifacts`、`receiptPaths`、`verdict`。publish 会重算并拒绝伪造；矛盾会报 `forged_truth_badge` / `forged_verdict`，不要试图手写“pass”。
- 一个 preview 只讲一个结论；不要把失败 run 和通过 run 混在同一徽章下。

### 5.3 发布与自检

```json
{"manifest": { ... }, "write": true}
```

先 `write=false` 做 dry-run，检查：
- 每个 `runId` 都存在且回执可验；
- 所有路径都在 `.trylo/out` 内；
- 视图引用的媒体确实属于该 run；
- 媒体数量/帧数没有超过视图上限（看 `render_media` 返回的 `degradations`）。

再正式发布，在 Desktop 预览面板打开已发布结果并核对：
- `truthBadge.verdict` 与 evaluate 一致；
- 自定义视图没有被标成 simulated；
- 页面在 Code / Work 右侧都能打开；历史预览只读，要形成新版本就发布新的 `preview_id`，不要复用旧 id 覆盖。

最后给用户的结论必须包含：**做到了什么 / 关键数值 / 证据 runId 与回执 / 还有什么没做到**。不要只发一张图。

## 常见故障的就地处理

| 现象 | 处理 |
| --- | --- |
| `compile_world` 报 `path_parent_traversal` / `path_outside_workspace` / `path_invalid*` | 改成工作区相对路径，去掉盘符、`..`、反斜杠；修正后重试，不要重开任务 |
| `worker_engine_unavailable` / `engine_unavailable` | 宿主 `TRYLO_SIMULATION_PYTHON` 未配置或 MuJoCo 不可用；告知用户环境缺失，不要伪造数值 |
| `initial penetration` 过大 | 改初始 qpos/几何/`solref`，重新 compile |
| run `diverged` 或 `non_finite_state` | 降时间步、检查惯量/质量、接触刚度与执行器限幅；先修物理 |
| `render_unavailable` | 数值证据仍有效；预览改用 `telemetry-lab` / `cad-model`，并说明无渲染 |
| `embodiment_sandbox_python_not_authorized` | 换声明式控制器，或请用户授权；不要改审批文件 |
| 预览 `forged_truth_badge` | 按真实回执重填；不要改字段绕过 |
| 工具返回 `invalid_arguments` | 这是单次失败：读 message，改参数继续；不要把它当权限拒绝或结束条件 |

## 交付前检查

- [ ] 模型有编译报告，`worldId` 与 `sceneSha256` 已记录；
- [ ] objective 在首次运行前定稿，阈值有单位与理由；
- [ ] baseline、至少一轮改版、最终 run 有 `parent_run_id` 血缘；
- [ ] 每条结论都有数值 + 关键帧双证据；
- [ ] 通过时有 `verdict=pass` 与回执，不可行时有上界/矛盾证据；
- [ ] 预览的视图形态匹配任务效果，书签指向真实证据时刻；
- [ ] 真值徽章来自回执，custom artifact 已标明；
- [ ] 没有把失败 run、裁剪帧或模拟结果说成实测。
