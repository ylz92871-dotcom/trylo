# Trylo 离线身体仿真

`simulate_body` 解决一次搬运。`study_bodies` 按顺序解决一批任务，利用或撤回前面任务产生的经验。两者都由 Code 和 Work 共享的 `trylo-body` 提供。它们不会连接设备、读写用户工程、调用外部模型或把经验写入长期记忆。

## 从原料合成机构

Code 和 Work 在通过隔离环境检查后均可调用 `mcp__trylo-body__synthesize_body`。只传 `task` 即可使用默认材料。下面的例子不指定机型、连杆数量、杆长或动作路径。

```json
{
  "task": {"start_mm": [-80, 0], "target_mm": [80, 0]},
  "resources": {"max_link_mm": 62, "stroke_mm": 0, "hinges": 3},
  "world": {"friction_scale": 0.22},
  "output": "model"
}
```

机构由固定安装点、平面串联转轴、切杆和可选末端伸缩段构成。工具自带维持方向的腕轴、升降和双指夹爪。可选资源字段为安装点 `base_mm`（默认 [0, -150]）、可用杆料 `bar_mm`（420）、单杆长度上限 `max_link_mm`（240）、可用水平转轴数 `hinges`（3）、局部正 X 方向最大伸缩行程 `stroke_mm`（100）、最大开口 `opening_mm`（42）、每指可选限力 `grip_forces_n`（[1, 6, 14]）和名义指垫摩擦 `pad_friction`（1.1）。零行程表示没有伸缩段，零转轴时只支持沿安装点的正 X 轴移动。每段切杆至少 40 mm。仿真条件限 `offset_mm`、`friction_scale`、`blind`。旧滑台工具的轴反装开关在这里不适用。

先在空载夹具上测量安装偏移。规划器用两端相对基座的距离推导切长，通过等转角多边形弦长解算各关节，并在传送时抵消末端转角。模型用不同高度的水平连杆、带力矩上限的转动关节、理想导轨及重力补偿。没有模拟立柱、轴承实体和线缆。动作仍按抓取、移送和释放等阶段规划，未搜索任意分支拓扑、工具形状、其他任务或全局最优解。标定与尝试都在新世界里进行，允许重用同一份虚拟库存。

只有 `verdict=pass` 且 `selected_id` 匹配已通过尝试才可采用。资源不足、试完候选和观测不足分别查看 `reason`、`attempts`，其中 `unknown` 不算失败证据。`output=model` 时 `last_model` 仅代表最后完成试验的模型，也可能失败。其控制量按 MJCF 执行器顺序，以弧度或米为单位，用 `body_chain.execute` 复演内部生成的数据。不要向工具传入 XML 或路径。仿真通过仅表示该次任务的采样证据成立。

### 实测失载后的不等长改版

先试原有的等长方案和库存替代品。如果有多段杆在移送或下降时失载，且候选已用尽，规划器保持该次用料总长、转轴数、夹力和行程，在两端仍可达的范围内搜索沿杆序逐渐增减的切长。通过从末端逐级反推关节姿态生成新动作，并在移送段估算夹具水平加速度峰值。预测仅用于选择复测方案。真实接触仍可能失载，此时会缩小改动再试。一次未知结论会停止搜索。

```json
{"task":{"start_mm":[-80,0],"target_mm":[10,-60]},"resources":{"hinges":2,"bar_mm":170,"stroke_mm":0,"grip_forces_n":[1]},"world":{"friction_scale":0.334}}
```

参考环境中初版两杆各 85 mm。第一次改版仍失载，下一版约为 63.68 和 106.32 mm，放稳 400 ms。每次改版从原始虚拟库存重新出发，控制指令和运动时长也会改变。回放时逐段读取 `assembly.links_mm`，不能把第一段长度套用到其余各段。

## 从任务开始

下面这份输入只给出起点、托盘中心和仿真实验条件。规划器看不到 `world`。在 Windows x64 参考环境中，按每指 1 N 设计的第一副夹爪碰到了方块但没能抬起。观察结果触发换型，每指 6 N 的方案通过。

```json
{
  "task": {"start_mm": [-80, 0], "target_mm": [80, 0]},
  "world": {"offset_mm": [4, -3, 2], "friction_scale": 0.22},
  "output": "model"
}
```

默认物体为 30 mm、65 g 的自由立方体，托盘内宽 90 mm，四周有 12 mm 高、4 mm 厚的边。目标位置按世界坐标 [x,y] 输入。可选 `size_mm`、`mass_g`、`tray_inner_mm`、`rim_mm` 和 `hold_ms` 在 task 下设置。默认要求夹爪退出后连续稳定 400 ms。

可选 `stock` 中每一列均为可用零件的离散选项。缺省列使用标准库存，空列表示没有该类零件。默认可选 XZ、XYZ，行程 220 或 320 mm，开口 42 或 60 mm，每指限力 1、6 或 14 N，垫片名义摩擦系数 0.35 或 1.1。构型来自这些模块的组合。无可行构型时查看 `search.rejected` 和 `search.suggestions`。物理库和单位范围见 [输入检查](body_inputs.py) 与 [工具契约](../../src/tooling/physical-design/contract.mjs)。

可选 `world` 中的 `offset_mm` 是夹具相对末级滑台的三维偏移，`reverse_x` 和 `reverse_y` 可反装水平轴，`friction_scale` 改变垫片实际接触系数，`blind` 关闭观测。仿真器先在高处逐轴试动，用位置反馈判断各轴方向和刚性装配偏移。换装后再次测量。升降轴、可用关节和物体类型已知，只有部分参数及水平驱动方向未知。

`output` 默认返回摘要。使用 `model` 还会得到最后一次实际执行的 MJCF、装配说明及九段控制计划。先检查 `verdict`。最后一版也可能失败或证据不足。MJCF 中包含试验场景的实际偏置和摩擦，装配清单展示名义设计。载入后用 `start` 关键帧恢复初始控制。每段 `tcp_mm` 是已补偿的滑台指令，固定 Y 为安装坐标。驱动轴位置和二分之一爪缝换算为米，逐毫秒五次插值。可以调用 [执行器](body_execute.py) 的 `simulate(xml, plan)` 复演内部生成的模型。不要在该内部函数加载不受信任的 XML。MCP 输入不开放 XML、命令、路径或外部记忆。

## 复用和撤回

把下面的输入交给 `study_bodies`。第二个任务需要横移和更长导轨，还反装了两个水平轴。第三个任务在相同条件下撤回前两个任务的证据。比较每次选型的 `choice`、夹持力和尝试次数。撤回按任务编号从 1 开始，原始记录仍可审查。

```json
{
  "episodes": [
    {"task":{"start_mm":[-80,0],"target_mm":[80,0]},"world":{"offset_mm":[4,-3,2],"friction_scale":0.22}},
    {"task":{"start_mm":[-80,10],"target_mm":[120,-34]},"world":{"offset_mm":[-2,5,0],"reverse_x":true,"reverse_y":true,"friction_scale":0.22}},
    {"task":{"start_mm":[-80,10],"target_mm":[120,-34]},"world":{"offset_mm":[-2,5,0],"reverse_x":true,"reverse_y":true,"friction_scale":0.22},"withdraw":[1,2]}
  ]
}
```

学习只从单个任务中装配几何相同、相邻的接触失败与恢复中提取建议。跨构型比较的是名义夹持能力和物重之比。发现更弱方案也能成功或更强方案也会失败时保留冲突证据。重新生成候选并实测，建议永远不能代替验收。

## 观测与验收的边界

每次试验从相同场景初态重新开始。方块运动由 MuJoCo 刚体、重力、碰撞和摩擦产生。手爪与物体间没有锁定约束。控制计划运行中没有逐帧视觉纠偏。每 10 ms 将几何位姿量化到 0.1 mm，并分别采样两指对方块的法向接触力，精度为 0.001 N。这是合成传感器，没有像素识别。主循环要求离桌承载时每个样本都能测到左右两指受力。独立判据检查起点、抬升、抓持、越沿、释放、离开和完整留存，不能证明采样点之间的所有事件。丢失观测或几何证据含糊时返回 `unknown` 并停止换型。

驱动估计来自同一次仿真的每毫秒执行器力和速度。电流按假设的线性力常数换算，绕组热耗为电流平方乘电阻的积分，正向机械功只累计正功。结果不包含虚拟重力补偿的供电、驱动器损耗、再生或温升。这里没有电路联仿、制造、真实工况或设备安全结论。

## 本地开发与复测

从仓库根运行。已存在可用的环境时跳过创建和安装。仅在准备环境时下载依赖。没有在工具调用中自动安装软件。

```powershell
$sim = '_workspace/cache/embodiment-mj337'
$env:UV_CACHE_DIR = [IO.Path]::GetFullPath('_workspace/cache/embodiment-uv')
uv venv --no-python-downloads --python 3.11 $sim
uv pip install --only-binary :all: --python "$sim/Scripts/python.exe" -r desktop-services/toolchain/physical-design/requirements-simulation.txt
```

将可信的解释器绝对路径仅传给当前宿主进程。未设置、依赖损坏或版本不匹配时仍提供原有 11 项分析能力。普通会话工程内的解释器不参与自动发现。开发服务自身源码时，允许宿主显式指定该源码仓库中的隔离环境。已安装的产品需要单独配置受信的外部虚拟环境和含新源文件的服务版本。

```powershell
$env:TRYLO_SIMULATION_PYTHON = (Resolve-Path '_workspace/cache/embodiment-mj337/Scripts/python.exe').Path
& $env:TRYLO_SIMULATION_PYTHON -I -B -m unittest discover -s desktop-services/tests/physical-design -p 'test_body*.py'
node --test desktop-services/tests/services/physical-design.test.mjs desktop-services/tests/services/physical-simulation.test.mjs
node desktop-services/scripts/verify-body-simulation.mjs --bundle --optimize --synthesize
```

最后一项还需要仓库现有的 CLI 构建和 Desktop Services 开发依赖。它在临时目录构建服务宿主，实际走两个模式的配置、CLI、stdio 和 Python，不开原生窗口。去掉 `--bundle` 可测源码版宿主。

[依赖锁定列表](requirements-simulation.txt) 对应测试使用的 Windows CPython 3.11 环境。引擎来自 [MuJoCo 3.3.7](https://pypi.org/project/mujoco/3.3.7/)，Python 调用参考[同版本文档](https://mujoco.readthedocs.io/en/3.3.7/python.html)。MuJoCo 的 Apache-2.0 许可证、第三方说明及 NumPy 等依赖的许可随各自安装包提供。仓库只保留自研源码和版本要求，未复制或分发虚拟环境、引擎二进制或第三方包。
