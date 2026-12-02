# dsh-vivado-automation

DeepSeek Harness（DSH）插件：为智能体提供常驻 Vivado 会话与**阶段工作流**（工程 → 仿真 → 综合 → 实现 + 比特流）自动化。一个 bundle 内包含两个插件行：

- **vivado-session**（会话层）：`vivado_start_session` / `vivado_run_tcl` / `vivado_close_session`，并向其他插件暴露 `vivado.sessions` Cordis 服务。
- **vivado-flow**（流程层）：声明式 FLOW（关卡 + 流程状态）与 7 个阶段工具，并注册 `vivado-flow` 技能。

## 特性

- headless Vivado（`vivado -mode tcl -nojournal -notrace -nolog`）通过 stdin/stdout 管道通信；GUI 模式仅启动/关闭（无 GUI 通信）。
- 会话生命周期：进程 `exit`/`error` 事件驱动状态；插件卸载/HMR 重载时终止所有遗留进程；工具调用中止时杀掉对应进程。
- 流程关卡：每阶段要求前置阶段完成（`vivado_run_flow` 可 `force` 绕过）；流程状态随会话关闭自动清理。
- 仿真：自动把 `$fopen`/`$readmemh` 相对读取的数据文件拷入 xsim 运行目录；识别测试台“总计/通过/失败”统计并给出判定。
- 报告：综合/实现写 `<project>/reports`，`vivado_get_report` 有界读取返回摘要。
- `relax_drc`：逻辑验证工程（无 XDC）在 Kria 等板卡上可豁免 KLOC-1/NSTD-1/UCIO-1 DRC 以生成比特流——**仅限验证，禁止上板**。

## 安装

DSH 版本：在 **0.2.2-rc.5** 上开发并验证。需要已安装 Vivado（插件不随附）。

1. 克隆本仓库到本地目录。
2. 在 DSH Web GUI 中：**插件（Plugins）→ 添加插件（Add plugin）**，选择该目录安装；
   或让智能体执行 `plugin_manager install_bundle`（target 为该目录绝对路径）。
3. 确认两个插件行 `vivado-session` 与 `vivado-flow` 均启用；10 个工具进入模型工具列表。

## 使用（对话式）

- “启动一个 Vivado 会话” → `vivado_start_session`
- “建工程 int4-simd-validation，源文件 sim/int4_simd.v，顶层 int4_simd” → `vivado_stage_project`
- “跑仿真（tb_int4_simd），然后综合、实现出比特流” → `vivado_stage_simulate` → `vivado_stage_synthesize` → `vivado_stage_implement`
- “把剩余阶段一口气跑完” → `vivado_run_flow stages: ["synthesize","implement"]`
- “流程跑到哪了 / 看利用率报告” → `vivado_flow_status` / `vivado_get_report`
- “关掉会话” → `vivado_close_session`

## 工具一览

| 工具 | 说明 |
|---|---|
| `vivado_start_session` | 启动常驻 Vivado 进程，返回 session ID（默认 headless） |
| `vivado_run_tcl` | 向会话发送 Tcl 并返回合并输出；超时（≤600s）不杀会话 |
| `vivado_close_session` | 终止进程并清理（SIGTERM→SIGKILL 升级；幂等） |
| `vivado_stage_project` | 工程（编写）：create_project/加源/约束/part/top |
| `vivado_stage_simulate` | 仿真：xsim 行为仿真（launch_simulation/run/close_sim） |
| `vivado_stage_synthesize` | 综合：synth_design + 利用率/时序报告 |
| `vivado_stage_implement` | 实现+比特流：opt/place/route + 时序报告 + write_bitstream |
| `vivado_run_flow` | 按 FLOW 顺序执行阶段，关卡校验，失败即停 |
| `vivado_flow_status` | 查询流程状态与工程上下文 |
| `vivado_get_report` | 读取阶段报告（utilization/timing_synth/timing_route/任意路径） |
| 技能 `vivado-flow` | 模型可按需加载的阶段工作流说明 |

## 配置（可选）

在 profile 的 `cordis.patch.yml` 中给插件行加 `config`：

```yaml
- id: vivado-session
  name: "dsh-vivado-automation"
  config:
    vivadoPath: ""            # 留空 = 从 PATH 查找 vivado
    defaultMode: headless     # headless | gui
    defaultTimeoutSeconds: 120  # vivado_run_tcl 默认等待，硬上限 600
```

```yaml
- id: vivado-flow
  name: "dsh-vivado-automation/flow"
  config:
    projectsDir: ""           # 留空 = 会话工作区；工程默认在 <workspace>/vivado-projects/<name>
    stageTimeoutSeconds: 600  # 阶段默认等待，硬上限 600
    reportMaxBytes: 65536     # 报告返回上限
```

非法配置在插件加载时直接失败。

## 注意事项

- **xsim 与 iverilog 的 `$fscanf` 差异**：xsim 的 `%b` 会把字段内下划线吞掉。若测试台用 `"%b_%b %h %h %h"` 解析 `op_signed` 型字段，需把数据分隔符改为空格、格式改为 `"%b %b %h %h %h"`（或改用 `%s` 自行解析）。插件在“0 组向量”时会判定仿真失败，防止假 PASS。
- 所有新建文件均在工作区/工程目录内；原始源文件只读不改。
- 同一 session 的并发 `vivado_run_tcl` 不支持（默认串行）。
- 插件卸载/禁用会终止所有遗留 Vivado 进程。

## 开发

`dev-test/` 内含两套自包含冒烟测试（无需外部源文件）：

```bash
cd dev-test
node ../dev-test/smoke.mjs        # 会话层：启动/hello/超时/关闭/清理
node ../dev-test/smoke-flow.mjs   # 流程层：fixture 计数器全流程 + 关卡 + run_flow
```

运行前确保 `vivado` 在 PATH 中；测试工程生成在 `dev-test/smoke-prj*`（已 gitignore）。导入解析依赖 `node_modules/@deepseek-ai` 到 DSH 安装目录的符号链接（本地开发用，同样 gitignore）。

## License

[MIT](./LICENSE) © 2026 Dreamweaver1919
