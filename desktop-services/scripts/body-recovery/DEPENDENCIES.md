# 仿真内核依赖与许可范围

此恢复包仅保留 Trylo 工程的 Python 源码、测试、运行说明、样例和依赖清单。没有复制第三方发行包、原生库或许可证正文。恢复包不为 Trylo 自身代码另行授予许可。

版本以 [基础依赖清单](desktop-services/toolchain/physical-design/requirements-simulation.txt) 和 [可选几何清单](desktop-services/toolchain/physical-design/requirements-solid.txt) 为准。下表根据参考环境发行包的 METADATA、LICENSE 和随附说明整理。软件包名称链接到对应的版本页面。

| 组件 | 主许可信息 |
| --- | --- |
| [MuJoCo 3.3.7](https://pypi.org/project/mujoco/3.3.7/) | Apache-2.0，另见发行包的 LICENSES_THIRD_PARTY.md |
| [NumPy 2.3.5](https://pypi.org/project/numpy/2.3.5/) | BSD，二进制包内的附带库另有声明 |
| [absl-py 2.5.1](https://pypi.org/project/absl-py/2.5.1/) | Apache-2.0 |
| [etils 1.15.0](https://pypi.org/project/etils/1.15.0/) | Apache-2.0 |
| [fsspec 2026.9.0](https://pypi.org/project/fsspec/2026.9.0/) | BSD-3-Clause |
| [glfw 2.11.1](https://pypi.org/project/glfw/2.11.1/) | Python 封装为 MIT，附带 GLFW 以原发行说明为准 |
| [PyOpenGL 3.1.10](https://pypi.org/project/PyOpenGL/3.1.10/) | BSD |
| [typing-extensions 4.16.0](https://pypi.org/project/typing-extensions/4.16.0/) | PSF-2.0 |
| [zipp 4.1.2](https://pypi.org/project/zipp/4.1.2/) | MIT |
| [manifold3d 4.0.0](https://pypi.org/project/manifold3d/4.0.0/) | 可选，Apache-2.0 |

参考环境为 Windows x64 和 CPython 3.11。解释器需单独提供。恢复包的 SHA256SUMS 校验本包文件，无法验证外部软件源或所有 wheel。若后续分发第三方组件，应针对所选平台和具体发行包重新核对其许可证、附带库和通知文件。
