<div align="center">

<img src="assets/logo.svg" alt="O-monitor for Codex Logo" width="84" />

# O-monitor for Codex

**面向 OpenAI Codex Desktop、Codex VS Code 扩展与 Codex CLI 的实时用量、吞吐速率、首字延迟、10 通道上下文构成、5h/7d 配额池、费用统计与加密多账号监控插件。**

*零外部 npm 依赖 · 应用内原生 CDP 胶囊与原地四标签浮窗 · 支持 9 种界面语言*

<p>
  <a href="https://github.com/Oerian/O-monitor-codex/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-GPLv3-blue.svg" alt="License: GPLv3" /></a>
  <img src="https://img.shields.io/badge/Node.js-22.15%2B-339933.svg" alt="Node.js 22.15+" />
  <img src="https://img.shields.io/badge/零外部依赖-0%20npm%20packages-brightgreen.svg" alt="零外部依赖" />
  <img src="https://img.shields.io/badge/多语言-9%20种语言-6366f1.svg" alt="9 种语言" />
  <img src="https://img.shields.io/badge/支持宿主-Codex%20Desktop%20%7C%20VS%20Code%20%7C%20CLI-0ea5e9.svg" alt="支持宿主" />
</p>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong> · <a href="README.ja-JP.md">日本語</a>
</p>

</div>

---

## 实机效果（Codex Desktop 应用内原生挂载）

O-monitor 通过本地 CDP 将双 Shadow Host 胶囊直接内嵌到 **Codex Desktop 顶栏右侧或输入框工具栏** —— **零修改 `app.asar`、无黑色全局悬浮窗、不额外拉起外部浏览器**。悬停原地速览，点击原地展开完整四标签监控面板。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="assets/codex-inapp-capsule.png" alt="Codex Desktop 应用内顶栏胶囊" /><br/>
      <sub><strong>应用内原生顶栏胶囊</strong>（运行状态、实时吞吐、首字延迟、上下文圆环）</sub>
    </td>
    <td width="50%" align="center">
      <img src="assets/codex-inapp-popover.png" alt="Codex Desktop 应用内原地展开四标签面板" /><br/>
      <sub><strong>应用内原地四标签面板</strong>（实时监控 / 用量统计 / 调用明细 / 控制中心）</sub>
    </td>
  </tr>
</table>

---

## 核心功能

### 1. 实时监控与 Bento 自由编排
- **9 项可拖拽指标**：输出速度（`tok/s`，按真实事件边界扣除本地工具执行等待）、原生 `TTFT`（直读 Codex `task_complete.time_to_first_token_ms`）、会话均速与平均首字延迟、单步/累计 API 等效费用、提示词缓存命中率与节省金额、最紧缺配额池、会话总 Token。
- **10 通道校准上下文构成**：模型回复、工具结果、用户输入、子代理、压缩摘要、系统提示词、系统工具、MCP 工具、Skills、规则 10 大维度，结合真实输入 Token 实时校准，支持主/子代理切换查看。
- **宿主智能跟随**：自动匹配 Codex Desktop 当前窗口标题切换会话，实时同步浅色 / 深色（`data-theme`）主题极性。

### 2. 官方 5 小时 / 每周配额池与容量校准
- 直接只读解析本地 Codex 日志中的 `rate_limits`（5h `primary` + 7d `secondary` + `credits` + `plan_type`），默认零网络轮询、零风控风险。
- 展示剩余/已用百分比、重置倒计时、本周期 Token / 等效费用 / 调用次数底部汇总，并根据本周期实际消耗自动估算 **100% 满周配额等效美元与 Token 容量**。

### 3. 调用明细、压缩诊断与精细计费
- **原生解码 `.jsonl` 与 `.jsonl.zst` 归档轨迹**：基于 Node.js 内置 `node:zlib`（`zstdDecompressSync`）与磁盘级增量解析缓存（`rollout-parse-cache.json`），重复扫描时复用未变更的文件。
- 严格拆分未缓存输入与 `cached_input_tokens` 杜绝重复计费；精确输出每步 `cacheHitPct`、费用三项拆解（`inCostUsd` / `cacheCostUsd` / `outCostUsd`）、`compacted` 自动压缩高亮、轮次竖条导轨与提问气泡，以及 LOESS 速度 / TTFT / 缓存命中曲线。

### 4. 历史用量统计与原生导出
- **9 档时间范围**：当前周期 / 5 小时 / 今日 / 24 小时 / 当前周限周期 / 7 天 / 14 天 / 30 天 / 全部时间及自定义区间。
- **多维可视化**：平滑面积趋势图（`>90` 天自动切换日历热力图）、模型 / 工作区 / 会话三合一排行（自动识别并美化 `Documents/Codex/YYYY-MM-DD/*` 临时沙箱工作区为可读名称）、客户端来源拆解、月度堆叠柱状图。
- **零依赖原生导出**：支持多工作表 `.xlsx` 表格直接生成与 Markdown 汇总一键复制。

### 5. 加密多账号管理（AES-256-GCM）
- **本机密文保管库**（`~/.codex/o-monitor-data/accounts-vault.enc.json`），支持可选二级密码锁与防爆破冷却。
- 一键保存当前 `~/.codex/auth.json`，支持单条及批量导入（`auth.json` / JWT / Refresh Token / OpenAI API Key）、自定义别名、分组标签、置顶、搜索排序、最优余量推荐、多账号配额趋势、Markdown 汇总导出，以及**原子切换凭证 + MSIX 自动附带调试参数重启 Codex**（含失败回滚，切号后胶囊自动重连）。

### 6. 应用内挂载、Codex CLI 状态栏与 MCP
- **纯应用内 CDP 桥接**：75ms 高频 CDP RPC 通道无缝穿透页面 CSP 零报错；稳定附着后自动跳过进程探测，后台近零开销。
- **Windows MSIX 原生带参启动器**：[launch-codex-with-monitor.ps1](launch-codex-with-monitor.ps1) / [launch-codex-with-monitor.vbs](launch-codex-with-monitor.vbs) 调用 Windows `IApplicationActivationManager` 以完整 MSIX 身份附带 `--remote-debugging-port=0` 启动 Codex Desktop。
- **Codex CLI 24-bit ANSI 底栏**：支持 `--style pill|bar|compact`、`--preset compact|balanced|full`、`--json`、`--no-color`。
- **Codex MCP 与 Skill**：支持在 `~/.codex/config.toml` 注册 `[mcp_servers.o_monitor_codex]` 随 Codex 自动保活，内置 [skills/o-monitor/SKILL.md](skills/o-monitor/SKILL.md)。

---

## 多语言支持（全量 9 种语言）

完整 **1,350 条界面文案**均已针对 OpenAI Codex 生态完成地道本地化：

| 语言代码 | 语言 | 语言代码 | 语言 | 语言代码 | 语言 |
|---|---|---|---|---|---|
| `zh-CN` | 简体中文 | `zh-TW` | 繁體中文 | `en-US` | English |
| `ja-JP` | 日本語 | `ko-KR` | 한국어 | `de-DE` | Deutsch |
| `fr-FR` | Français | `ru-RU` | Русский | `vi-VN` | Tiếng Việt |

---

## 环境要求与快速开始

建议使用 Node.js 24。22.x 最低版本为 22.15，23.x 为 23.8，取决于 [Node.js 内置 Zstd 支持](https://nodejs.org/api/zlib.html#zlibzstddecompresssyncbuffer-options)。

**HTTP 接入变更**　所有 `/api/` 调用需要令牌。默认回环网页和应用内胶囊自动处理。自定义客户端请设置环境变量 `O_MONITOR_CODEX_TOKEN`，并发送 `Authorization: Bearer <token>`。配置固定令牌后，独立网页每次加载会要求输入令牌。服务使用 HTTP，建议保持回环监听。

**统计口径**　费用为按模型价格估算的 API 等效费用。只有 SQLite 总量的会话保留在会话列表中，不推算输入、缓存、输出和费用。过期的配额快照在下一次上报前按未知处理。

- **Node.js 22.15+**（使用内置 `node:sqlite`、`node:zlib` zstd 与原生 `WebSocket`，**无需 `npm install`**）。
- **OpenAI Codex Desktop**、**Codex VS Code 扩展**或 **Codex CLI**。

### 1. 启动带应用内胶囊的 Codex Desktop（Windows）

```powershell
# 通过原生 MSIX 激活接口以 --remote-debugging-port=0 启动 Codex Desktop，
# 同时拉起本机 O-monitor CDP 注入守护（127.0.0.1:8788）
.\launch-codex-with-monitor.ps1
```

也可直接双击 `launch-codex-with-monitor.vbs` 静默无黑框启动（推荐作为桌面快捷方式目标）。

### 2. 独立启动后台守护进程

```powershell
node sidecars/panel/standalone.mjs --port 8788
```

如需在浏览器查看大屏独立面板，随时访问 `http://127.0.0.1:8788/`。

### 3. Codex CLI 24-bit ANSI 状态栏

```powershell
node sidecars/panel/cli-statusline.mjs --style pill --preset full
node sidecars/panel/cli-statusline.mjs --style bar --preset balanced
node sidecars/panel/cli-statusline.mjs --json
```

### 4. 配置为 Codex MCP 服务（`~/.codex/config.toml`）

```toml
[mcp_servers.o_monitor_codex]
command = "node"
args = ["C:/path/to/O-monitor-codex/sidecars/panel/mcp-entry.mjs"]
```

---

## 系统架构

```text
~/.codex/
 ├── sessions/**/*.jsonl(.zst)       ──┐
 ├── archived_sessions/*.jsonl(.zst) ──┤  codex-scanner.mjs（增量扫描 + zstd 解压 + 磁盘缓存）
 ├── state_5.sqlite & codex.db       ──┼─▶ codex-telemetry-builder.mjs + usage-aggregator.mjs
 ├── session_index.jsonl             ──┤        │
 ├── models_cache.json & auth.json   ──┘        ├──▶ codex-server.mjs（本地 HTTP 127.0.0.1:8788）
                                                ├──▶ codex-window-bridge.mjs（应用内 CDP 注入 + 75ms RPC）
                                                ├──▶ cli-statusline.mjs（CLI 24-bit ANSI 底栏）
                                                └──▶ mcp-entry.mjs（Codex MCP 工具入口）
```

---

## 开发与测试

```powershell
cd sidecars/panel
npm run build   # 重新打包前端 app.js 与 styles.css
npm test        # 运行全部 31 项单元、i18n、UI 与端到端测试
```

贡献规范与变更历史详见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [CHANGELOG.md](CHANGELOG.md)。

---

## 隐私与安全承诺

- **本地只读、零侵入**：仅读取本机 `~/.codex/` 日志与状态数据库，绝不修改 `app.asar`，绝不向第三方服务器上传你的对话或代码。
- **默认仅监听回环地址**：HTTP 服务默认绑定 `127.0.0.1`（非回环监听强制校验 `--token`）。
- **凭证本地加密**：多账号凭据仅以 AES-256-GCM 密文保存在本机，并支持二级密码二次加密保护。

---

## 致谢、上游声明与开源协议

本项目为面向 OpenAI Codex 的独立非官方开源移植项目，衍生自：
- **[`Oerian/O-monitor`](https://github.com/Oerian/O-monitor)**（多账号增强：分组、别名、置顶、批量导入、最优推荐与 Markdown 汇总导出）
- **[`yuhuan-dev/antigravity-usage-monitor`](https://github.com/yuhuan-dev/antigravity-usage-monitor)**（原始 UI/UX 交互体系、指标统计框架与用量聚合引擎）

本项目与 OpenAI 无任何官方关联、背书或赞助关系。  
基于 **GNU General Public License v3.0 (GPLv3)** 开源，完整版权与修改说明见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
