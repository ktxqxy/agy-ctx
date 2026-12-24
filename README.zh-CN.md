<p align="center">
  <img src="./assets/logo.svg" alt="agy-ctx 标志" width="96" height="96" />
</p>

<h1 align="center">agy-ctx</h1>

<p align="center">
  <strong>AGY Context Copilot — Antigravity 上下文遥测与智能护航专家</strong><br />
  零运行时依赖、严格只读的上下文窗口拆解、4 维自动护航哨兵（<code>!ctx</code> / <code>!ctx coach</code> / 并发安全 <code>Stop</code> 护航）、Prompt 缓存取证、压缩经济学、原生 Aux Pane 看板、CLI、<code>/statusline</code>、4 标签页 TUI、Skills 与可选只读 MCP。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.13-339933?logo=node.js&logoColor=white" alt="Node >=22.13" />
  <img src="https://img.shields.io/badge/运行时依赖-0-0ea5e9" alt="零运行时依赖" />
  <img src="https://img.shields.io/badge/开源协议-MIT-6366f1" alt="MIT 协议" />
  <img src="https://img.shields.io/badge/额外_LLM_Token-0-10b981" alt="零额外 Token 消耗" />
  <img src="https://img.shields.io/badge/插件严格校验-通过-8b5cf6" alt="严格插件校验通过" />
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

---

## 为什么选择 `agy-ctx`？

在 **Antigravity**（CLI、Desktop、IDE）的长对话编码过程中，上下文窗口和 Prompt Cache 常常在不知不觉中被消耗：重复读取未修改的文件、常驻规则与 MCP Schema 拉高 Turn-0 启动税、过早执行 `/compact` 触发冷缓存重读返工、后台子智能体悄悄叠加 Token 开销。

`agy-ctx` 为你的每一次对话提供**透明、可验证、零侵入**的全链路观测能力：

- **双源遥测融合引擎**：同时解析 WAL 安全的只读 **SQLite + Protobuf** 会话数据库（`conversations/*.db`、`conversation_summaries.db`）与细粒度 **`transcript.jsonl`** 日志流，自动发现 `antigravity-cli`、`antigravity`（Desktop）、`antigravity-ide` 及自定义数据目录。
- **绝不篡改 `app.asar` 或注入 CDP**：作为严格合规的原生 Antigravity 插件与独立 Node.js CLI 运行；永不以可写模式打开宿主 `.db` 文件，永不发起外部网络请求。
- **上下文自动护航专家（`!ctx` + `Stop` 哨兵）**：原生覆盖 **Remote Control 网页、iOS/Android App、桌面 App 与 CLI**。聊天框发送 `!ctx` / `!ctx detail` / `!ctx m`（iOS 0 Token 兼容）秒出遥测卡片；发送 `!ctx coach` 随时召唤专家裁决并生成**一键复制的新对话无缝交接词或 `/compact` 定制压缩词**；内置均衡档 4 维自动哨兵（水位、重复读噪音、缓存断链、压缩疲劳），严格遵守 `fullyIdle` 与主会话门禁，后台任务与子智能体运行期间绝不误打断。
- **全形态触达**：原生 **Aux Pane Web UI**（SSE 实时 Bento 看板）、双语 **CLI**（含 `--json`）、极速 **`/statusline`**（`<30ms` stdin 快速路径）、**4 标签页 ANSI TUI**、渐进式披露 **Skills**、默认开启的 0 Token **护航 Hooks**，以及按需开启的**只读 MCP 服务**（`--with-mcp`）。
- **零第三方运行时依赖**：基于纯 Node.js `>=22.13` ESM，仅调用内置标准库（`node:sqlite`、`node:http`、`node:util`、`node:crypto`、`node:fs` 等），无需 `npm install`。

---

## 架构总览

```mermaid
flowchart TB
    subgraph Sources["本地 Antigravity 数据源（严格只读）"]
        DB["SQLite 会话库 (.db + -wal/-shm)"]
        SUM["conversation_summaries.db"]
        TR["transcript.jsonl / transcript_full.jsonl"]
        CFG["工作区 Rules / SKILL.md / mcp_config.json"]
        QUOTA["可选: agy usage --json（只读配额探测）"]
    end

    subgraph Core["零依赖核心分析引擎 (src/core/)"]
        DISC["多端数据目录发现与去重"]
        SQL["WAL 安全只读 SQLite + 零依赖 Protobuf 解码"]
        CTX["上下文分析器（10 维拆解 / Hogs / 重复读 / 启动税）"]
        ECON["压缩经济学（LangWatch 周期最优点 T* 与 10 轮 ROI）"]
        CACHE["缓存取证（11 类归因 / 自适应 MLE TTL / 生存曲线）"]
        LEDGER["用量账本（增量缓存 / 90 天归档 / IQR 速率 / 多币种）"]
        SUB["递归子智能体汇总与失控告警"]
    end

    subgraph Surfaces["多端呈现形态（默认消耗 0 额外 LLM Token）"]
        AUX["Aux Pane Web 看板与回环 SSE (127.0.0.1)"]
        CLI["CLI 命令行与 JSON/CSV/Markdown 导出"]
        SL["自适应 /statusline（pills / lines / classic）"]
        TUI["4 标签页交互式 ANSI TUI 看板"]
        SKILLS["内置 Skills（agy-ctx-inspect / agy-ctx-setup）"]
        HOOKS["4 个 Hooks（2 个护航默认开启，2 个传统防呆默认关闭）"]
    end

    DB --> DISC
    SUM --> DISC
    TR --> DISC
    CFG --> CTX
    QUOTA --> LEDGER

    DISC --> SQL
    DISC --> CTX
    SQL --> CTX
    SQL --> CACHE
    SQL --> LEDGER
    SQL --> SUB
    CTX --> ECON

    CTX --> AUX
    ECON --> AUX
    CACHE --> AUX
    LEDGER --> AUX
    SUB --> AUX

    CTX --> CLI
    ECON --> CLI
    CACHE --> CLI
    LEDGER --> CLI
    SUB --> CLI

    CTX --> SL
    CTX --> TUI
    ECON --> TUI
    CACHE --> TUI
    LEDGER --> TUI
    SUB --> TUI
    CLI --> SKILLS
    CTX --> HOOKS
```

---

## 核心能力矩阵

| 能力域 | 功能亮点 |
| --- | --- |
| **上下文窗口透视** | 区分**物理模型窗口**与**生效自动压缩预算**（`max_context_tokens` / `AGY_CLI_AUTO_COMPACT_OVERRIDE`）、透明 `dataSource` 溯源（`provider-usage` / `post-compact-estimate` / `client-estimate` / `transcript`）、**10 维最大余数法精确分摊**（严格保证 10 维之和等于 `usedTokens`）、**Top Context Hogs** 占用排行、**重复读文件检测**（按行范围重叠判定，中间有编辑即自动重置）、**Turn-0 启动税审计**（常驻规则/指令/技能索引/MCP Schema vs 按需加载正文），以及 **Orchestrator 规划端/执行端双侧拆解**。 |
| **压缩经济学与 ROI** | **读放大倍数（Read Amplification）**、基于 **LangWatch 周期成本模型**计算最优压缩阈值 `T*` 与经济区间、实时动作建议（`stay` / `prepare` / `compact-now` / `overdue`）、未来 10 轮预计节省量，以及结合压缩后 **10 轮内文件重读返工**计算的真实 **Compaction ROI**。 |
| **Prompt 缓存取证** | **11 类优先级失效归因**（7 类核心可运维原因 + 结构与元原因：压缩重置、模型切换、对话回退、动态加载 Skill、工具 Schema 变化、Plan 模式切换、系统消息注入、错误/重试、TTL 过期、疑似 TTL 过期、服务端驱逐）、**时间衰减自适应 MLE TTL**（14 天半衰期逻辑斯蒂生存模型 + 对数正态先验）、**8 区间经验生存曲线**（`0-1m` 至 `>15m`）、实时**缓存温度倒计时**（`warm` / `cooling` / `expired`）与综合效率评分。 |
| **多周期用量、速率与费用** | 跨端增量解析缓存（按 `(filePath, mtimeMs, sizeBytes)` 命中）+ **90 天历史归档汇总**、Fork 克隆去重与 Checkpoint 压缩 Token 独立核算、**5 周期快览**（今日/本周/本月/今年/全部）、**多维拆解**（模型、工作区、会话、来源、按日/周/月、主代理 vs 子代理）、**52 周四分位热力图**、**尾部突发冲刷过滤** + **Tukey 1.5× IQR** 抗畸变吞吐（TPS）与 TTFT P50/P90、**11 种内置币种费用估算**，以及可选 `agy usage --json` **配额消耗节奏与耗尽预测**。 |
| **子智能体树与失控告警** | 递归汇总父会话与多层嵌套子智能体开销（防环检测、最大深度 6），统计子代理开销占比，自动触发失控告警（`HIGH_CONTEXT_FILL`、`EXCESSIVE_TURNS`、`LOW_CACHE_HIT`、`DEEP_NESTING`、`HIGH_ERROR_RATE`）。 |
| **上下文护航专家与自动治理** | 0 Token 聊天指令（`!ctx`、`!ctx detail`、`!ctx m` iOS 兼容纯文本、`!ctx <ID前缀>`）、随时可召唤的 `!ctx coach` 专家深度体检、单轮 85% 不中断柔和刹车，以及并发安全的 4 维均衡档 `Stop` 自动哨兵（严守 `fullyIdle` + 仅主会话 + 防抖迟滞），自动在**无缝切新对话（一键交接提示词）**与**原地精准压缩（一键 `/compact ...` 定制词）**之间做出最优裁决。 |
| **全形态交付** | 原生 **Aux Pane Web UI**（`sidecar_sdk` + `127.0.0.1` 回环 HTTP/SSE 双模，零前端框架，支持自动/深/浅主题与中英切换）、完整 **CLI**（支持 JSON / RFC 4180 CSV / 双语 Markdown 导出）、**`/statusline`**（`pills`/`lines`/`classic`、精准 CJK 双宽测算、`<30ms` stdin 快速路径）、**4 标签页 ANSI TUI**（支持 `--once` 单帧输出）、**2 个内置 Skills**、**上下文护航 Hooks** 与 **可选只读 MCP（`--with-mcp`）**。 |

---

## 快速安装与上手

### 环境要求

- **Node.js `>=22.13.0`**（需内置 `node:sqlite`）。
- 零第三方依赖，无需执行 `npm install`。

### 1. 作为原生 Antigravity 插件安装（推荐）

安装后即可在 Antigravity 内直接使用 **AGY Context Monitor** 原生 Aux Pane 侧栏、内置诊断技能与可选防呆 Hooks：

```bash
# 克隆仓库
git clone https://github.com/ktxqxy/agy-ctx.git
cd agy-ctx

# 严格校验插件规范（0 错误，0 警告）
agy plugin validate --strict .

# 使用内置安装器一键配置插件（含护航 Hooks + Aux Pane + Skills）与 /statusline
node scripts/install.mjs install --plugin --statusline

# 可选：同时注册只读 agy_ctx MCP 工具（默认关闭）
node scripts/install.mjs install --plugin --statusline --with-mcp
```

也可使用跨平台一键引导脚本：

```bash
# macOS / Linux（追加 --with-mcp 可按需开启只读 MCP）
bash install.sh --plugin --statusline
```

```powershell
# Windows (PowerShell) — 默认同时安装插件与 /statusline（传入 -WithMcp 开启可选 MCP，-NoStatusline 可跳过状态栏）
./install.ps1 -Style pills -Lines auto
```

### 2. 运行只读环境与 WAL 安全自检

```bash
node bin/agy-ctx.mjs doctor
# 可选：同时探测账号实时配额（调用只读 agy usage --json）
node bin/agy-ctx.mjs doctor --check-quota
```

`agy-ctx doctor` 执行 9 项严格只读检查，并通过读取前后 stat 比对实证宿主 `.db`、`-wal`、`-shm` 文件**零修改**。

### 3. CLI 常用命令

配置全局命令后可直接运行 `agy-ctx`（或使用 `node bin/agy-ctx.mjs`）：

```bash
# 查看当前会话上下文 10 维拆解、占用大户、重复读与压缩经济学（中文输出）
agy-ctx context --hogs --compact-econ --subagents --lang zh

# 统计最近 7 天各模型用量、52 周热力图并换算为人民币
agy-ctx usage --range 7d --by model --heatmap --currency CNY --lang zh

# 查看 Prompt Cache 失效归因、自适应 TTL、8 区间生存曲线与事件时间线
agy-ctx cache --events --survival --lang zh

# 审计工作区 Turn-0 启动税（规则、工作区指令、Skills 索引与 MCP Schema）
agy-ctx audit skills --workspace /path/to/workspace --lang zh

# 导出双语 Markdown 或 RFC 4180 CSV 报告
agy-ctx export --format md --scope all --range 7d --lang zh --out report.md
```

### 4. 配置自适应 `/statusline`

先用 `--dry-run` 预览，再自动写入 `~/.gemini/antigravity-cli/settings.json`（写入前自动创建带时间戳的备份）：

```bash
agy-ctx install --statusline --dry-run
agy-ctx install --statusline
```

或手动在 `~/.gemini/antigravity-cli/settings.json` 中配置：

```json
{
  "statusLine": {
    "type": "command",
    "command": "agy-ctx statusline --style pills --lines auto --lang zh",
    "enabled": true
  }
}
```

本地预览不同样式：

```bash
agy-ctx statusline --live --style pills --lines auto --lang zh
agy-ctx statusline --live --style lines --ascii --lines 1
agy-ctx statusline --live --style classic --lang zh --currency CNY
```

### 5. 启动实时看板（Aux Pane 与 4 标签页 TUI）

- **原生 Aux Pane**：安装插件后，在 Antigravity 侧边 Aux Pane 打开 **Context** 视图即可实时监控。
- **独立本地 Web 看板**（严格监听 `127.0.0.1:3847` 并启用 SSE 实时推送）：
  ```bash
  agy-ctx serve --open --lang zh
  ```
- **4 标签页交互式 ANSI TUI**：
  ```bash
  agy-ctx tui --lang zh
  # 单帧非交互模式（适合脚本或日志抓取）
  agy-ctx tui --once --width 100 --height 30 --lang zh
  ```

---

## CLI 命令参考

### 全局选项（适用于所有子命令）

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `--json` | `false` | 输出结构化 JSON，便于脚本与 Agent 消费 |
| `--lang <en\|zh>` | `en` | 输出语言（`en` 或 `zh`） |
| `--currency <code>` | `USD` | 计价币种（内置 `USD`、`CNY`、`EUR`、`GBP`、`JPY`、`HKD`、`TWD`、`KRW`、`SGD`、`AUD`、`CAD`） |
| `--ascii` | `false` | 强制纯 ASCII 边框与进度条（亦支持 `AGY_CTX_ASCII=1`） |
| `--no-color` | `false` | 禁用 ANSI 颜色（亦遵循 `NO_COLOR` 与 `TERM=dumb`） |
| `--home <dir>` | 系统主目录 | 指定主目录用于隔离数据发现 |
| `--data-dir <dir>` | 自动发现 | 附加自定义 Antigravity 数据目录（可重复传入） |
| `-h, --help` | — | 显示总帮助或子命令帮助 |
| `-v, --version` | — | 显示版本号（`1.3.0`） |

### 子命令一览

| 子命令 | 主要选项 | 功能说明 |
| --- | --- | --- |
| `agy-ctx context` | `--session <id>`、`--workspace <dir>`、`--hogs`、`--compact-econ`、`--subagents` | 单会话上下文窗口、10 维拆解、Top Hogs、重复读、压缩经济学、Orchestrator 双侧与子智能体树 |
| `agy-ctx usage` | `--range <session\|today\|24h\|7d\|30d\|daily\|weekly\|monthly\|all>`、`--since <date>`、`--until <date>`、`--by <model\|workspace\|session\|source\|day>`、`--model`、`--workspace`、`--source`、`--heatmap`、`--quota`、`--cache-dir <dir>` | 跨会话用量账本、5 周期汇总、多币种费用、IQR 速率与 TTFT、52 周热力图及可选配额节奏 |
| `agy-ctx cache` | `--session <id>`、`--ttl-override <sec>`、`--events`、`--survival` | Prompt Cache 命中率、温度倒计时、自适应 TTL、11 类归因、失效时间线与 8 区间生存曲线 |
| `agy-ctx audit [skills\|startup]` | `--workspace <dir>` | 审计工作区 Turn-0 常驻启动税与按需加载开销（规则、工作区指令、`SKILL.md`、MCP Schema） |
| `agy-ctx statusline` | `--lines <auto\|1\|2>`、`--style <pills\|lines\|classic>`、`--width <cols>`、`--live`、`--session <id>` | 渲染 Antigravity CLI 底部状态栏（极速 stdin JSON 路径或 `--live` 本地遥测增强） |
| `agy-ctx tui` | `--session <id>`、`--range <r>`、`--once`、`--width <cols>`、`--height <rows>` | 4 标签页交互式全屏 ANSI 终端看板（上下文 / 用量 / 缓存 / 审计与代理） |
| `agy-ctx serve` | `--port <num>`（默认 `3847`）、`--host <127.0.0.1\|localhost\|::1>`、`--open` | 本地回环 HTTP/SSE 实时监控看板服务与只读 REST/导出 API |
| `agy-ctx export` | `--format <json\|csv\|md>`、`--scope <session\|usage\|all>`、`--range <r>`、`--session <id>`、`--by <dim>`、`--out <file>` | 导出 JSON、RFC 4180 CSV 或双语 Markdown 报告 |
| `agy-ctx handoff` | `[create\|anchor]`、`--title <t>`、`--prompt-file <f>`、`--stdin`、`--model <m>`、`--archive-source`、`--keep-source`、`--inherit-auto <on\|run>`、`--chain-hops-left <n>`、`--workspace-file`、`--anchor-only`、`--dry-run`、`--force` | 落盘零污染工作区的 scratch 交接锚点（可选 `.agy-handoff.md`），通过本地 `ConversationService` 建新对话、按需预置链式续航并归档隐藏旧会话 |
| `agy-ctx doctor` | `--check-quota` | 9 项只读运行时、数据目录、插件清单、状态栏配置与 SQLite WAL 零修改自检 |
| `agy-ctx install` | `--statusline`、`--plugin`、`--with-mcp`、`--dry-run`、`--force`、`--yes`、`--scope <scope>`、`--all` | 安装 Antigravity 插件、`/statusline` 与/或可选只读 MCP（自动时间戳备份） |
| `agy-ctx uninstall` | `--statusline`、`--plugin`、`--with-mcp`、`--dry-run`、`--force`、`--yes`、`--scope <scope>`、`--all` | 无损卸载插件、`/statusline` 与/或 MCP 配置，不影响其他个人配置项 |

---

## 上下文治理、`/compact` vs 新开对话与 3 层自动交接策略

> **策略与文档对拍铁律**：以下阈值、决策条件与自动接力规则均与 `src/hooks/governor-core.mjs` 及 `src/core/handoff.mjs` 现网实现严格一致；后续任何策略调整必须在同一提交中同步更新中英文 README 与 [v1.3.0 规格书](./docs/specs/2026-12-24-scoped-auto-handoff.md)。

### 1. 极简 `!ctx` 聊天快捷命令表

| 命令 | Token 消耗 | 用途说明 |
| --- | :---: | --- |
| `!ctx` / `!ctx d`（`detail`） | 0 | 看当前水位精简卡 / 10 维拆分、重复读与累计费用（`!ctx <id>` 跨会话查询；加 `m` 适配手机纯文本） |
| `!ctx coach` | 1 轮 | 专家体检（0 副作用，不写文件），生成精准 `/compact` 指令或 Clean Handoff 交接词 |
| `!ctx new` / `!ctx go` | 1 轮 | `!ctx new` 起草交接包等待确认（0 写入）；`!ctx go` 立刻落盘锚点并调用本地 API 创建新对话 |
| `!ctx auto` | 0 | 查看当前自动交接状态、生效层级（单对话 / 工作区 / 全局）、链式剩余棒数与旧会话策略 |
| `!ctx auto on [chain]` | 0 | 本会话开启**静默建好待命**（默认单棒；加 `chain` 开启链式续航，默认上限 3 棒） |
| `!ctx auto run [chain]` | 0 | 本会话开启**建好即自动续跑**（默认单棒；加 `chain` 开启链式续航，默认上限 3 棒） |
| `!ctx auto off` / `reset` | 0 | `off` 显式关闭本会话自动交接（压过工作区/全局）；`reset` 清除覆盖恢复继承上层配置 |
| `!ctx auto project <on\|run\|off\|reset> [chain]` | 0 | 设置/清除当前工作区级默认（写入本机 `~/.gemini/config/agy-ctx-governor.json`，**0 污染 git 仓库**） |
| `!ctx -h` / `!ctx auto -h` | 0 | 分级帮助（精简主帮助 / `auto` 进阶指南；手机端支持 `!ctx m -h`、`!ctx m auto -h`） |

### 2. 4 维上下文健康监测阈值（均衡档默认）

`Stop` 哨兵（`agy-ctx-governor`）在每轮自然结束时以 **0 LLM Token** 静默评估 4 个维度：

| 监测维度 | `warn`（轻预警）条件 | `critical`（高危）条件 |
| --- | --- | --- |
| **1. 水位压力** | 有效预算占用 `>= 65%` | 占用 `>= 80%`，或（预计距自动压缩 `<= 5` 轮 且 水位 `>= 50%`） |
| **2. 反复压缩疲劳** | 历史已压缩 `>= 2` 次 且 水位 `>= 50%` | 历史已压缩 `>= 2` 次 且 水位 `>= 65%` |
| **3. 重复读噪音** | 水位 `>= 45%` 且（重复读 `>= 4` 次 或 浪费 Token `>= 20k`） | — |
| **4. 提示词缓存断链** | 水位 `>= 50%` 且（可避免断链 `>= 2` 次 或 总断链 `>= 3` 次） | — |

滞回重置：当水位回落至 `< 55%`（如执行 `/compact` 后），自动重置回 `healthy` 并解除单会话防重锁。

### 3. 何时建议 `/compact` vs 何时建议新开对话

1. **并发安全一票否决（最高优先级）**：只要当前仍有正在运行的后台任务或子智能体，**严禁建议立刻新开对话**（切窗会切断回调），强制改为建议等待回收完成，或紧急时先用 `/compact`（`/compact` 会保留活跃后台任务与子智能体）。
2. **优先建议「新开对话（Clean Handoff）」**——满足以下**任意一条**即倾向换窗：
   - 本会话已压缩 **`>= 2` 次**（继续叠压会导致早期细节严重失真）；
   - 当前水位 **`>= 82%`**（逼近自动压缩线，干净切窗收益明显高于原地压缩）；
   - 缓存总断链 **`>= 3` 次** 且水位 **`>= 65%`**（缓存性价比已崩，不值得继续拉长窗口）。
3. **优先建议「原地精准 `/compact`」**：命中 `warn` / `critical` 预警，但**尚未触达上述 3 条换窗红线**（例如水位 `65% ~ 81.9%`、历史压缩 `0~1` 次、膨胀主要来自文件读取或命令日志）。
4. **任务语义最终裁决**：专家会结合真实进度微调——若当前阶段刚好收尾准备切新模块、或前面排错走了大量死胡同，果断推荐**新开对话**；若紧耦合任务正写到一半，优先给**定制 `/compact` 压缩词**。

### 4. 3 层全自动交接与旧会话无损归档策略

全自动交接**全局默认关闭（`off`）**，日常闲聊零打扰；按 **`单对话级 > 本机工作区级 > 全局默认级`** 严格生效：

1. **单对话级（最高优先级）**：存于 `<artifactDirectoryPath>/scratch/.ctx-governor-state.json`，用 `!ctx auto on|run|off|reset [chain]` 零 Token 切换，零污染仓库。显式 `off` 会压过工作区和全局配置。
2. **本机工作区级**：存于 `~/.gemini/config/agy-ctx-governor.json` 的 `workspaceOverrides`（按规范化路径最长前缀匹配 `workspacePaths` / `cwd`），通过 `!ctx auto project ...` 管理，绝不往仓库写文件。
3. **全局默认级（兜底）**：位于 `~/.gemini/config/agy-ctx-governor.json`（开源默认 `handoff.autoMode: "off"`、`autoChain: false`、`maxChainHops: 3`、`postHandoffOldSession: "keep" | "archive"`）。

**安全护栏与熔断机制**：
- **仅 `critical` 才自动开窗**：`warn` 级仅给建议卡，绝不擅自建新对话；仅当命中 `critical` 且全部通过 5 道 `Stop` 并发门禁（`NO_TOOL_CALL`、`fullyIdle === true`、非续跑态、仅主会话、非 `!ctx` 轮次）才自动执行交接。
- **`on`（静默待命）vs `run`（自动续跑）**：`on` 建好新窗后明确要求新对话吸收上下文并**静默待命、等用户发话，严禁擅自改文件或跑命令**；`run` 指示新对话核对未完成待办后无缝续跑。
- **单会话防重复建窗锁**：老对话成功触发一次自动交接后即写入 `autoHandoffDone: true`，后续补发消息绝不再多开新窗（仅压缩回落 `<55%` 或手动重发 `!ctx auto on|run` 时解锁）。
- **链式续航 3 棒熔断**：加 `chain` 时自动预写新对话的 `.ctx-governor-state.json`（`hopsRemaining - 1`，上限 `maxChainHops` 默认 `3`），归零后自动停用全自动并交回人工，彻底杜绝半夜死循环烧配额。
- **旧会话无损归档隐藏（`postHandoffOldSession: "archive"`）**：仅在新对话**创建成功后**调用 `ConversationService/UpdateConversation` 设为 `archived: true` + `tags: ["handed-off"]`，立刻从活跃列表隐藏保持清爽，但完整保留聊天记录、`.db` 与锚点文件，100% 可逆反悔（绝不调用不可逆的 `DeleteConversation`）。

---

## 隐私保护、WAL 只读安全与零额外 Token 承诺

- **100% 本地离线运行**：绝不向任何外部服务器发送遥测、日志或网络请求。
- **SQLite WAL 严格只读**：宿主 `.db` 永不以读写模式打开。无活跃 WAL 时采用 `file:<uri>?mode=ro&immutable=1` 并校验读取前后 `(size, mtimeMs)`；存在活跃 `-wal`/`-journal` 时自动复制至 `os.tmpdir()` 下的临时隔离目录（默认拷贝上限 `256 MiB`），以 `PRAGMA query_only = ON` 只读查询并在 `finally` 中立即清理。
- **仅限本机回环绑定**：`agy-ctx serve` 与 Aux Pane 服务端强制拒绝 `0.0.0.0` 及任意非回环地址，内置严格 CSP、路径穿越拦截、仅允许 `GET`/`HEAD`，并在宿主托管模式下以恒定时间比对校验 `ANTIGRAVITY_SIDECAR_UI_TOKEN`。
- **零 PII 泄露**：`/statusline` 解析 stdin 后第一时间递归剥离 `session_id`、`conversation_id`、`transcript_path`、`email` 等敏感字段；API 载荷自动将用户主目录替换为 `~`；SQLite 解码器仅统计文本长度，绝不留存或回显原始对话正文。
- **日常 0 额外 LLM Token**：所有被动监测入口均不消耗任何 LLM Token；`hooks.json` 共内置 4 个 Hook——其中 2 个 Context Copilot 护航 Hook（`agy-ctx-shortcut`、`agy-ctx-governor`）默认开启但在常规轮次直接 0-Token 放行（仅在显式触发 `!ctx coach` / `!ctx new` / `!ctx go` 或跨过健康阈值时生效，且全自动交接全局默认 `off`），另外 2 个传统防呆 Hook（`agy-ctx-context-guard`、`agy-ctx-reread-guard`）默认均为 `"enabled": false`，仅在用户显式开启后生效。

---

## 文档与技术规格书导航

- **[技术方案规格书 — 核心遥测（`v1.0.0`）](./docs/specs/2026-12-22-agy-ctx-spec.md)** — 完整记录系统架构、数据模型、API 契约、核心公式、安全红线与验收门禁。
- **[技术方案规格书 — Context Copilot 与可选 MCP（`v1.1.0`）](./docs/specs/2026-12-23-context-copilot-governor.md)** — `!ctx` / `!ctx coach` 快捷指令、4 维 `Stop` 自动哨兵、5 道并发安全门禁与可选只读 MCP。
- **[技术方案规格书 — Phase 2 自动交接与长期记忆归档（`v1.2.0`）](./docs/specs/2026-12-23-phase2-handoff-copilot.md)** — `agy-ctx handoff`、零脏工作区锚点落盘、本地 `ConversationService` 回环调用与可配置记忆归档协议。
- **[技术方案规格书 — 3 层自动交接、旧会话归档与极简命令（`v1.3.0`）](./docs/specs/2026-12-24-scoped-auto-handoff.md)** — 单对话/工作区/全局 3 层自动交接、3 棒链式熔断、旧会话可逆归档与无包袱极简 `!ctx` 语法。
- **[用户与进阶手册](./docs/MANUAL.md)** — 详解指标计算公式、数据溯源规则、压缩经济学、缓存取证、CLI 用法、`/statusline` 定制、TUI 快捷键与可选 Hooks 开关。
- **[架构与贡献者指南](./docs/ARCHITECTURE.md)** — 模块分层、WAL 只读快照策略、零依赖 Protobuf 解码、Fork 去重机制与模型/币种扩展方式。
- **[安全与隐私说明](./SECURITY.md)** — 威胁模型、回环与 CSP 加固、PII 剥离机制及漏洞披露方式。
- **[参与贡献](./CONTRIBUTING.md)** — 开发环境、零依赖与隐私规范、自检命令与 PR 清单。
- **[更新日志](./CHANGELOG.md)** — 版本演进与发布说明（`v1.0.0` → `v1.3.0`）。
- **[llms.txt](./llms.txt)** — 面向 AI Agent 与工具链的精炼速查索引。

---

## 常见问题（FAQ）

**运行 `agy-ctx` 会消耗额外的 LLM Token 或拖慢 Antigravity 吗？**
不会。Aux Pane、CLI、`/statusline` 与 TUI 全部通过旁路读取本地文件完成，消耗 **0 额外 LLM Token**；`/statusline` 的 stdin 快速路径冷启动低于 30ms。`hooks.json` 共含 4 个 Hook：2 个 Context Copilot 护航 Hook（`agy-ctx-shortcut`、`agy-ctx-governor`）默认开启但在日常对话中不注入任何额外 Token，仅在主动调用 `!ctx coach`/`!ctx new`/`!ctx go` 或命中阈值时触发；另外 2 个传统防呆 Hook（`agy-ctx-context-guard`、`agy-ctx-reread-guard`）默认关闭（`"enabled": false`）。

**为什么上下文预算会同时显示“生效预算（如 512K）”和“物理上限（如 1.05M）”？**
Gemini 1M 模型物理窗口为 `1,048,576` tokens，而 Antigravity 默认在 `512,000`（或由 `AGY_CLI_AUTO_COMPACT_OVERRIDE` / 宿主 `max_context_tokens` 决定）触发自动压缩。同时展示两者既能防止在无感状态下撞上自动压缩线，也能直观掌握物理窗口余量。

**Antigravity 正在写入对话数据库时运行 `agy-ctx` 安全吗？**
完全安全。`agy-ctx` 会先检查 `-wal` 和 `-journal` 状态；只要检测到活跃 WAL，就会拷贝到系统临时目录以只读方式解析，绝不与宿主进程争锁，也不会对原文件产生任何写入。

**在精简终端或 SSH 环境下图标/边框显示为方框怎么办？**
传入 `--ascii` 参数（或设置环境变量 `AGY_CTX_ASCII=1`），所有表格边框、进度条与状态徽章都会自动切换为纯可打印 ASCII 字符。

---

## 开源协议

基于 [MIT 协议](./LICENSE) 开源。Copyright (c) 2026 agy-ctx Contributors.
