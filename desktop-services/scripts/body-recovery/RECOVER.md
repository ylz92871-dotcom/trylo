# Trylo 离线仿真内核恢复

压缩包提供计算内核、正式 Python 测试、依赖清单、样例请求和完整性校验。无需 Trylo 桌面、Node、外部模型、硬件或用户会话。依赖需提前准备，包内没有解释器、第三方软件包、安装器、设备驱动、桌面界面或持久学习记录。依赖来源和许可证见 [DEPENDENCIES.md](DEPENDENCIES.md)。

## 1　确认来源并校验

先通过可信渠道核对 ZIP 的 SHA-256，再解压到新的空目录。外部 .zip.sha256 可以检查传输损坏，同时拿到的压缩包和摘要无法单独证明发送者身份。以下命令适用于 Windows x64、PowerShell、CPython 3.11，均从**解压根目录**运行。

~~~powershell
py -3.11 -I -S -B verify_body_snapshot.py --integrity-only
if ($LASTEXITCODE -ne 0) { throw '文件校验失败，请检查来源并重新解压' }
~~~

核验程序对照 SHA256SUMS 逐项检查，并拒绝内核或测试目录中未列入清单的 Python 文件。手动修改后请保留原始目录用于复核，在另一份工作副本中开展开发。

## 2　准备可信的独立虚拟环境

若已有包含下列依赖的独立环境，只需将 $python 指向该环境的 Python 可执行文件绝对路径，跳过安装。参考环境使用 Python 3.11。以下创建环境的命令用于独立解压目录。

~~~powershell
$dir = 'desktop-services/toolchain/physical-design'
py -3.11 -m venv .venv
$python = (Resolve-Path '.venv/Scripts/python.exe').Path
& $python -m pip install --only-binary=:all: -r "$dir/requirements-simulation.txt"
if ($LASTEXITCODE -ne 0) { throw '请检查 Python 版本和仿真依赖' }
~~~

可选的几何检查还需在相同环境安装 Manifold。哈希对应 CPython 3.11 Windows x64 发行包。缺少该可选包时，涉及实体干涉的结果可显示 unavailable，相关测试可能跳过。

~~~powershell
& $python -m pip install --only-binary=:all: --no-deps --require-hashes -r "$dir/requirements-solid.txt"
~~~

若不能联网，可在上述 pip 安装命令加上 --no-index 和 --find-links 指向已备好的可信 wheel 目录。恢复核验和仿真本身都不会下载或安装软件。

## 3　复测改版、盲测和正式测试

~~~powershell
& $python -I -B verify_body_snapshot.py --tests
if ($LASTEXITCODE -ne 0) { throw '恢复检查未通过，请保留原始输出' }
~~~

去掉 --tests 即可只做文件核验和短流程验证。脚本在当前解压目录运行 worker，要求标准任务有失败记录、换型和通过记录，最后模型绑定到通过的那次尝试，并且在移除观测时明确返回 unknown。查看输出中的 tests.run 和 tests.skipped，按实际执行的测试与跳过项目判断覆盖范围。缺少项目文档、授权资料或原始任务数据不影响这套流程。

## 4　读取结构和运动计划

~~~powershell
$worker = 'desktop-services/toolchain/physical-design/worker.py'
$run = Get-Content -Raw -Encoding UTF8 request.json | & $python -I -S -B $worker | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $run.error) { throw '请求失败，请检查虚拟环境和请求参数' }
$run.value.attempts | Select-Object verdict,reason,@{Name='每指限力_N'; Expression={$_.body.grip_force_n}}
$run.value.attempts[-1].metrics
$run.value.last_model.replay
~~~

标准请求只给出搬运起点、终点、夹具偏移和低摩擦环境。仿真根据库存选型并实际试抓。应以验收结果 verdict、过程记录 attempts 和测量值 metrics 为准。last_model.xml 给出最后一次尝试的 MJCF，重放前从 start 关键帧初始化，再按 last_model.plan 和 last_model.replay 依次执行。

若要复测最后一版面对负载、摩擦和装配方向变化的表现，可以打开 verify。若进一步打开 optimize，程序可在候选库存中搜索其他设计。要区分原场景结果、扰动复测记录和最终采用的设计。

~~~powershell
$request = Get-Content -Raw -Encoding UTF8 request.json | ConvertFrom-Json
$request.input | Add-Member -NotePropertyName optimize -NotePropertyValue $true
$checked = $request | ConvertTo-Json -Depth 20 -Compress | & $python -I -S -B $worker | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $checked.error) { throw '改版请求未完成' }
$checked.value.resilience
$checked.value.robustness
$checked.value.solid
~~~

自定义时复制 request.json 并修改 input。跨任务复用或撤回可按[内核说明](desktop-services/toolchain/physical-design/README.md)构造 study_bodies 请求。说明中提到的桌面开发命令和仓库其他路径只适用于完整工程。所有结果限于仿真场景和采样条件，不能据此推断实体设备的能力。
