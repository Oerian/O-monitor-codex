---
name: o-monitor
description: 启动并查看 O-monitor for Codex 实时用量、速度、TTFT、上下文窗口、5h/每周配额池与历史消费分析面板。
---

# O-monitor for Codex

使用本机零依赖 Node.js 启动 O-monitor for Codex：

```powershell
# 启动独立 Web 面板 + CDP 窗口挂载守护 + 浏览器打开
node sidecars/panel/standalone.mjs --open

# 同时开启 Windows 透明贴窗悬浮胶囊（适用于 MSIX 默认无 CDP 启动的 Codex Desktop）
node sidecars/panel/standalone.mjs --overlay

# 查看 Codex CLI 底部状态栏（24-bit ANSI）
node sidecars/panel/cli-statusline.mjs --style pill --preset balanced
```
