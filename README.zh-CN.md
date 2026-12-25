<div align="center">

<img src="assets/logo.svg" alt="O-monitor for Codex Logo" width="84" />

# O-monitor for Codex

OpenAI **Codex Desktop**、**Codex VS Code 扩展**与 **Codex CLI** 的像素级复刻监控插件（复刻自 [`Oerian/O-monitor`](https://github.com/Oerian/O-monitor)），**0 外部 npm 依赖**。

[简体中文](README.zh-CN.md) · [English](README.md)

</div>

---

## 核心功能（100% 像素级复刻 O-monitor）

- **实时指标与自由编排**：输出速度（`tok/s`）、首字延迟（`TTFT`，直接读取 Codex `task_complete.time_to_first_token_ms`）、会话平均速度、单步/累计等效 API 费用、缓存命中率与缓存节省金额、最紧缺配额与已用 Token；9 项指标自由勾选与拖拽排序。
- **10 类上下文窗口构成**：实时解析并按真实输入 Token 校准模型回复、工具结果、用户消息、子代理、压缩摘要、系统提示词、系统工具、MCP 工具、Skills 与规则 10 大通道占用，支持主代理与子代理切换查看。
- **5 小时 / 每周配额池与重置倒计时**：原生读取 Codex `rate_limits`（5h `primary` + 7d `secondary` + `credits` + `plan_type`），展示剩余百分比、重置倒计时、周期累计费用、等效满池参考及低配额切换预警。
- **调用明细、耗时拆解与压缩诊断**：精确解析每条 `token_usage_record`（自动扣除 `cached_input_tokens` 杜绝重复计费），支持按步查看与按模型汇总（含多模型 LOESS 拟合曲线）、`compacted` 压缩行高亮诊断、2–14 列自由定制、`context:in:cache` 自定义语法与实时搜索筛选。
- **历史用量、项目归因、日历热力图与原生 Excel 导出**：9 档时间窗（当前周期 / 今天 / 24h / 7d / 14d / 30d / 全部 / 自定义）、平滑折线图（`>90` 天自动切日历热力图）、模型 / 工作区 / 会话三合一排行、客户端来源（Codex Desktop / VS Code / CLI）、月度堆叠柱状图、多工作表 `.xlsx` 与 Markdown 一键导出。
- **多账号增强管理（AES-256-GCM 加密保管库）**：保存当前 `~/.codex/auth.json`、单条及多行/JSON 数组批量导入（支持 `auth.json` / JWT / Refresh Token / API Key）、自定义别名、分组标签、置顶、排序筛选、智能最优切换推荐、二级密码保护、一键切换并重启 Codex、配额变化趋势图与 Markdown 多账号汇总导出。
- **应用内原生 CDP 挂载（与反重力 O-monitor 100% 一致）**：
  - **不修改 `app.asar`、无外部悬浮窗、不弹外部浏览器**：通过本地 CDP 内存注入将原版双 Shadow Host 胶囊直接内嵌到 Codex Desktop 顶栏右侧或输入框工具栏中，悬停原地速览、左键原地展开完整四标签面板、右键强制刷新，并通过 75ms 高频 CDP RPC 通道无缝穿透页面 CSP。
  - **MSIX 原生带参启动器**：提供 [launch-codex-with-monitor.ps1](launch-codex-with-monitor.ps1) / `.vbs`，通过 Windows `IApplicationActivationManager` 以完整 MSIX 身份附带 `--remote-debugging-port=0` 启动 Codex Desktop，自动跟随当前打开的会话标题。
  - **Codex CLI 24-bit ANSI `statusLine`** 与 **Codex Plugin / MCP** 随 Codex 自启保活入口。

---

## 快速启动

要求：Node.js 22.5+（使用内置 `node:sqlite` 与原生 `WebSocket`，无需 `npm install`）。

```powershell
# 1. 启动 Codex Desktop（带应用内原生胶囊与原地四标签面板）
.\launch-codex-with-monitor.ps1

# 2. 仅后台启动 O-monitor 应用内注入守护（默认端口 8788，不弹外部浏览器）
.\start-o-monitor-codex.ps1

# 3. 输出 Codex CLI 24-bit ANSI 底部状态栏
node sidecars/panel/cli-statusline.mjs --style pill --preset full
```

## 本地开发与测试

```powershell
cd sidecars/panel
npm run build   # 重新打包 app.js 与 styles.css
npm test        # 运行全部单元测试与端到端测试
```
