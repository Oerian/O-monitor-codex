---
name: o-monitor
description: 启动并查看 O-monitor for Codex 实时用量、速度、TTFT、上下文窗口、5h/每周配额池与历史消费分析面板。
---

# O-monitor for Codex

在 O-monitor 仓库根目录运行命令。使用 Node.js 22.15+（23.x 需 23.8+），无需 npm install。
优先复用已运行的 8788 服务，通过 MCP 工具 get_codex_usage_summary 或 CLI 查看用量。
默认使用应用内胶囊，不自动打开浏览器或全局悬浮窗。

```powershell
# 在 Codex 未运行时，启动 Windows MSIX 版 Codex 和应用内胶囊
.\launch-codex-with-monitor.ps1

# 只启动本地服务和应用内桥接
node sidecars/panel/standalone.mjs --port 8788

# 只读查看 CLI 状态
node sidecars/panel/cli-statusline.mjs --style pill --preset balanced
```
