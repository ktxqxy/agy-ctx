# `agy-ctx` 技术方案规格书（As-Built 正本）

> 本文档按现网最终合入代码实态校准，完整记录 **Antigravity Context & Token Intelligence Suite (`agy-ctx`)** 的架构分层、协议与存储契约、数学分析算法、全交互界面契约、安全与隐私边界、配置阈值、设计权衡及验收回滚门禁。

---

## 1. 文档元信息与定位

| 字段 | 实态值 |
| --- | --- |
| **项目名称** | `agy-ctx`（Antigravity Context & Token Intelligence Suite） |
| **文档版本** | `1.0.0`（对应 `package.json` / `plugin.json` `version: "1.0.0"`） |
| **校准日期** | `2026-12-22` |
| **文档状态** | `As-Built / Active` |
| **运行基线** | Node.js `>=22.13.0`（纯 ESM `"type": "module"`，依赖内置 `node:sqlite`） |
| **适用范围** | Antigravity CLI (`~/.gemini/antigravity-cli`)、Desktop (`~/.gemini/antigravity`)、IDE (`~/.gemini/antigravity-ide`) 及自定义数据目录 |
| **许可证** | `MIT` |

### 1.1 五大不可违背的核心不变量（Hard Invariants）

1. **零运行时第三方依赖（`0 Runtime Deps`）**：`package.json` 严格保持 `"dependencies": {}`。全栈（SQLite 读取、Protobuf 线格式编解码、HTTP/SSE 服务、CLI 参数解析、CJK 视觉宽计算、MLE/IQR 统计、ZIP 打包、浏览器前端 UI）仅使用 Node.js `>=22.13` 内置模块（`node:sqlite`、`node:http`、`node:fs`、`node:path`、`node:os`、`node:crypto`、`node:util`、`node:child_process`、`node:zlib`、`node:url`）与原生浏览器 ES Module。
2. **默认零额外 LLM Token 消耗（`0 Extra LLM Tokens Default`）**：全部核心监控、CLI、`/statusline`、TUI 与 Aux Pane 均为被动只读本地遥测；`hooks.json` 内置的两个生命周期护栏默认以 `"enabled": false` 交付，未显式启用前不会向模型上下文注入任何提示。
3. **宿主只读与 WAL 安全（`Read-Only WAL Safety`）**：绝不以读写模式打开任何 Antigravity 宿主 `.db` 文件，绝不修改 `transcript.jsonl`，绝不触碰或修补宿主安装包二进制/电子壳资源，绝不注入远程调试端口。
4. **仅本地回环隔离（`Loopback-Only, Zero Egress`）**：Sidecar HTTP/SSE 服务强制校验并仅允许绑定 `127.0.0.1`、`localhost` 或 `::1`，拒绝 `0.0.0.0` 与外部网卡地址；后端与前端零外网请求（前端仅声明标准 SVG XML 命名空间常量 `http://www.w3.org/2000/svg`）。
5. **严格插件合规与默认隐私安全（`Strict Plugin Validation & Privacy-by-Construction`）**：通过 `agy plugin validate --strict .`（0 error、0 warning，插件根目录禁止放置 `AGENTS.md` / `GEMINI.md`）；底层读取仅保留对话正文长度而非原文，`/statusline` 在解析入口即深度剥离 PII 字段，API 负载统一将宿主家目录前缀脱敏为 `~`。

---

## 2. 产品目标与信息架构

### 2.1 产品目标

解决 Antigravity 长会话与多代理协作中的五大可观测性盲区：

- **上下文预算透明化**：区分物理模型窗口、宿主生效 `max_context_tokens`（如 Gemini 4 CLI 的 `512K` 自动压缩线）与 `AGY_CLI_AUTO_COMPACT_OVERRIDE`，通过 10 维精确配额拆解、Top Context Hogs、重复读文件检测与 Turn-0 启动税审计定位膨胀根因。
- **压缩时机经济学量化**：以读放大倍数（Read Amplification）、LangWatch 周期摊销最优压缩带（`T*`）及压缩后 10 轮文件重读返工 ROI 替代盲目手动 `/compact`。
- **Prompt Cache 取证与自适应 TTL**：11 类失效根因优先级归因、指数时间衰减 Logistic MLE 自适应模型 TTL 学习、8 分桶实证生存曲线与实时余温倒计时。
- **跨会话账本与抗失真性能度量**：统一聚合 CLI / Desktop / IDE 历史与 90 天归档，过滤缓冲刷写突发并应用 Tukey 1.5x IQR 围栏计算真实吞吐（TPS）与 TTFT P50/P90，集成多币种估算成本、缓存节省、52 周热力图与子智能体递归汇总/失控告警。
- **多交付面统一内核**：单一只读核心同时驱动 CLI、`<30ms` `/statusline`、4-Tab ANSI TUI、原生 Aux Pane Web UI、渐进披露 Skills 与可选护栏 Hooks。

### 2.2 系统分层架构图

```mermaid
flowchart TB
    subgraph Sources["Local Antigravity Data Sources (Read-Only)"]
        DB["Conversation SQLite DBs (.db + -wal / -shm / -journal)"]
        SUM["Summary Index (conversation_summaries.db)"]
        TR["JSONL Streams (transcript.jsonl / transcript_full.jsonl)"]
        CUST["Workspace & Global Customizations (Rules / SKILL.md / mcp_config.json)"]
        QUOTA["Optional Read-Only CLI Probe (agy usage --json)"]
    end

    subgraph L0L1["Core L0 & L1: Primitives & Safe Read-Only I/O (src/core/)"]
        PB["protobuf.mjs (Wire Decoder / Encoder)"]
        MOD["models.mjs (Catalog / Enum Map / Budget Resolver)"]
        FMT["formatters.mjs (EN/ZH Formatters / JSON / CSV / MD)"]
        DISC["source-discovery.mjs (Multi-Root Discovery & Dedup)"]
        SQLR["sqlite-reader.mjs (WAL-Safe immutable / wal-staged)"]
        TRR["transcript-reader.mjs (Byte-Offset Stream / Rewind / Pairing)"]
        QR["quota-reader.mjs (TTL Cache / Backoff / Pace)"]
    end

    subgraph L2["Core L2: Pure Domain Analytics Engines (src/core/)"]
        CTX["context-analyzer.mjs (10-Dim / Hogs / Dup Reads / Startup Tax / Orch)"]
        ECON["compaction-econ.mjs (Read Amp / LangWatch T* / 10-Turn ROI)"]
        CACHE["cache-forensics.mjs (11 Causes / Adaptive MLE TTL / 8-Bucket Curve)"]
        PRICE["pricing.mjs (Multi-Currency & Cache Savings)"]
        SPD["speed-metrics.mjs (Tail-Flush Filter & Tukey 1.5x IQR)"]
        SUB["subagent-rollup.mjs (Recursive Tree / Cycle & Depth Guards / Alerts)"]
        LED["usage-ledger.mjs (Incremental Cache / 90d Archive / 52w Heatmap)"]
    end

    subgraph L3["Core L3: Unified Facade"]
        IDX["src/core/index.mjs (loadSessionSnapshot & Unified Re-Exports)"]
    end

    subgraph L4["Delivery Surfaces (src/cli, sidecars, src/hooks, skills, scripts)"]
        CLI["CLI & Doctor (bin/agy-ctx.mjs -> commands.mjs / doctor.mjs)"]
        SL["Adaptive /statusline (statusline.mjs Fast-Path)"]
        TUI["4-Tab ANSI TUI (tui.mjs)"]
        SIDECAR["Dual-Mode Aux Pane Sidecar (server.mjs + public/)"]
        SKILLS["Agent Skills (agy-ctx-inspect / agy-ctx-setup)"]
        HOOKS["Opt-In Guardrail Hooks (guardrail-hook.mjs, Default OFF)"]
    end

    DB --> DISC
    SUM --> DISC
    TR --> DISC
    CUST --> CTX
    QUOTA --> QR

    DISC --> SQLR
    DISC --> TRR
    PB --> SQLR
    SQLR --> CTX
    SQLR --> CACHE
    SQLR --> LED
    SQLR --> SUB
    TRR --> CTX
    TRR --> CACHE
    TRR --> LED
    TRR --> SUB
    TRR --> HOOKS

    MOD --> CTX
    MOD --> CACHE
    MOD --> LED
    MOD --> SL
    PRICE --> LED
    PRICE --> SL
    FMT --> LED
    FMT --> SL
    SPD --> LED
    CTX --> ECON

    CTX --> IDX
    ECON --> IDX
    CACHE --> IDX
    SUB --> IDX
    LED --> IDX
    QR --> IDX

    IDX --> CLI
    IDX --> TUI
    IDX --> SIDECAR
    IDX -. "Lazy Import (--live only)" .-> SL
    CLI --> SKILLS
```

### 2.3 双源读取与实时推送数据流图

```mermaid
flowchart TB
    REQ["Client Trigger (CLI / TUI / Aux Pane SSE / Hook)"] --> DISC["discoverConversations() Multi-Root Dedup"]
    DISC --> WAL{"inspectWalState(dbPath): Active -wal or -journal?"}
    WAL -- "No" --> IMM["Strategy A: file://URI?mode=ro&immutable=1 + Pre/Post Stat Verify"]
    IMM -- "Mutated or SQLite Error" --> STAGE
    WAL -- "Yes" --> STAGE["Strategy B: Bounded Temp Copy (<=256MiB) + PRAGMA query_only=ON"]
    STAGE --> SHM{"SQLite Error with copied -shm?"}
    SHM -- "Yes" --> RETRY["Unlink Staged -shm & Retry Once"]
    SHM -- "No" --> CLEAN["Guaranteed finally rmSync(tempDir)"]
    RETRY --> CLEAN
    IMM -- "Unchanged" --> MERGE
    CLEAN --> MERGE["Dual-Source Merge (SQLite + TranscriptCache Byte-Offset Stream)"]
    MERGE --> ENGINE["Core Analytics (Context / Econ / Cache / Speed / Subagents / Ledger)"]
    ENGINE --> SANITIZE["Privacy Sanitizer (~ Path Masking & Zero Raw Excerpts)"]
    SANITIZE --> OUT["Output (CLI Table / JSON / CSV / MD / TUI Frame / SSE Event)"]
```

### 2.4 目录布局与模块分层边界

依赖流严格遵循**单向向下无环**原则（由 `scripts/check-invariants.mjs` 的 DFS 检测强制保证）：

| 层级 | 目录 / 文件 | 职责与边界约束 |
| --- | --- | --- |
| **清单与入口** | `package.json`, `plugin.json`, `hooks.json`, `assets/logo.svg`, `bin/agy-ctx.mjs` | 插件元数据、默认关闭的 Hook 声明、可执行 CLI 入口（优雅忽略 `EPIPE`） |
| **L0 基础原语** | `src/core/protobuf.mjs`, `src/core/models.mjs`, `src/core/formatters.mjs` | 纯函数，零文件系统 I/O；供所有上层与 `/statusline` 快速路径直接复用 |
| **L1 只读采集** | `src/core/source-discovery.mjs`, `src/core/sqlite-reader.mjs`, `src/core/transcript-reader.mjs`, `src/core/quota-reader.mjs` | 多源发现、WAL 安全 SQLite 快照、增量 JSONL 流、非致命配额探针 |
| **L2 领域分析** | `src/core/pricing.mjs`, `src/core/speed-metrics.mjs`, `src/core/context-analyzer.mjs`, `src/core/compaction-econ.mjs`, `src/core/cache-forensics.mjs`, `src/core/subagent-rollup.mjs`, `src/core/usage-ledger.mjs` | 纯计算引擎；仅向 L0/L1 依赖，禁止反向引用 CLI/Sidecar/Hooks |
| **L3 统一门面** | `src/core/index.mjs` | 统一聚合 `loadSessionSnapshot()` 并重导出全部核心 API |
| **L4 交付界面** | `src/cli/{commands,doctor,render-table,statusline,tui}.mjs`, `sidecars/monitor/{sidecar.json,server.mjs,public/*}`, `src/hooks/guardrail-hook.mjs`, `skills/agy-ctx-{inspect,setup}/SKILL.md` | 薄表现层；其中 `statusline.mjs` 静态仅导入 L0/定价模块以保证 `<30ms` 冷启动，仅在 `--live` 时动态导入 `src/core/index.mjs` |
| **生命周期与质检** | `install.sh`, `install.ps1`, `scripts/{install,package-release,check-invariants}.mjs`, `tests/*.test.mjs`, `docs/{ARCHITECTURE,MANUAL,specs/*}.md` | 跨平台安装/卸载、零依赖 ZIP 打包、静态门禁、合成夹具测试与规格书 |

---

## 3. 核心数据模型、SQLite/Protobuf 协议与存储契约

### 3.1 Antigravity 宿主 SQLite 表结构（只读契约）

#### A. 单会话数据库（`~/.gemini/<product>/conversations/<uuid>.db`）

| 表名 | 关键列与主键/索引 | 语义与用途 |
| --- | --- | --- |
| `trajectory_meta` | `trajectory_id TEXT PK`, `cascade_id TEXT`, `trajectory_type INTEGER`, `source INTEGER` | 每库 1 行。`trajectory_type`: `4`=标准会话、`22`=Side Question；`source` 枚举：`1=CASCADE_CLIENT, 12=INTERACTIVE_CASCADE, 15=SDK, 16=SUBAGENT, 17=CLI, 18=JETBOX, 22=VSCODE, 23=VISUAL_STUDIO`（本地亦观测到 `19`） |
| `trajectory_metadata_blob` | `id TEXT PK DEFAULT "main"`, `data BLOB` | Protobuf `CortexTrajectoryMetadata`，记录工作区、创建时间、父/根会话 ID、子代理规格与嵌套深度 |
| `gen_metadata` | `idx INTEGER PK`, `data BLOB`, `size INTEGER NOT NULL DEFAULT 0` | 每次 LLM 生成尝试一行，Protobuf `CortexStepGeneratorMetadata` |
| `steps` | `idx INTEGER PK`, `step_type INTEGER`, `status INTEGER`, `has_subtrajectory NUMERIC`, `metadata BLOB`, `error_details BLOB`, `permissions BLOB`, `task_details BLOB`, `render_info BLOB`, `step_payload BLOB`, `step_format INTEGER`；索引 `idx_steps_status(status)`、`idx_steps_step_type(step_type)` | 会话步骤序列（`step_format=0` 为 Protobuf） |
| `executor_metadata` | `idx INTEGER PK`, `data BLOB` | 执行器轮次元数据（`f9` `executionId`，`f10.f1` `CascadePlannerConfig`） |
| `parent_references` | `idx INTEGER PK`, `data BLOB` | Fork/父级引用（`f1` `refId`、`f2` `stepIndex`、`f4` `stepType`、`f6` `parentCascadeId`） |
| `battle_mode_infos` | `idx INTEGER PK`, `data BLOB` | Best-of-N / Battle 模式元数据（通常为 0 行） |

#### B. 汇总索引数据库（`~/.gemini/<product>/conversation_summaries.db`）

- `conversation_summaries`：`conversation_id TEXT PK`、`title`、`preview`、`step_count`、`last_modified_time`、`workspace_uris`、`status`、`source`、`project_id`、`agent_name`、`parent_conversation_id`、`nesting_depth`、`battle_id`、`winning_conversation_id`、`not_fully_idle`、`killed`、`last_user_input_time`、`last_user_input_step_index`、`app_data_dir`、`raw_summary BLOB`、`group_id`。`raw_summary` 解码自 `CascadeTrajectorySummary`（`f2` `stepCount`、`f3` `lastModifiedTime`、`f5` `runStatus`、`f7` `createdTime`、`f15` `annotations{f1: title, f4: archived, f17: sideQuestionIds[]}`、`f20` `sourceEnum`、`f21` `notFullyIdle`、`f22` `trajectoryType`、`f23` `killed`、`f24` `forkParentConversationId`）。默认 `includePreview = false`，仅返回 `previewLength` 以保护隐私。
- `conversation_parents`（`WITHOUT ROWID`）：`conversation_id PK`, `parent_id`。
- `conversations_fts`（FTS5 虚表）与 `search_schema_version`。

### 3.2 已验证 Protobuf Wire Tags（`src/core/protobuf.mjs` + `src/core/sqlite-reader.mjs`）

> 通用规则：`google.protobuf.Timestamp` / `Duration` 均为 `f1`（varint `seconds`）与 `f2`（varint `nanos`），`ms = seconds * 1000 + nanos / 1e6`；`map<string, string>` 为重复长度定界子消息 `{ f1: key, f2: value }`（解码时主动过滤 `__proto__`/`constructor`/`prototype`）；`decodeFields()` 遇截断或未知 wire type 静默终止绝不抛错。

| Protobuf 消息 | 挂载位置 | 关键字段与 Wire Type | 解析语义 |
| --- | --- | --- | --- |
| `CortexStepGeneratorMetadata` | `gen_metadata.data` | `f1`(wt2) `ChatModelMetadata`; `f2`(wt0/wt2) `step_indices`; `f3`(wt2) `CascadePlannerConfig`; `f4`(wt2) `execution_id`; `f5`(wt2) `error`; `f8`(wt2) | `f2` 兼容 packed(wt2) 与 unpacked(wt0) 两种编码 |
| `ChatModelMetadata` | `gen_metadata.f1` | `f2`(rep) `message_prompts`; `f3`(wt0) `model` enum; `f4`(wt2) `ModelUsage`; `f8`(rep) `tools`; `f9`(wt2) `chat_start_metadata` -> `f10` `ContextWindowMetadata`; `f11`(wt2) `ttft`; `f12`(wt2) `streaming_duration`; `f14`(wt0) `retry_count`; `f16`(rep) `prompt_sections`; `f17`(rep) `retry_infos{f2:usage, f3:error, f5:reasonCode, f7:delay}`; `f19`(wt2) `response_model`; `f20`(rep map) `extra_meta`; `f21`(wt2) `model_display_name`; `f22`(wt2) `response_model_full` | `f3 >= 1000` 对应 `MODEL_PLACEHOLDER_M<n-1000>`；`extra_meta` 含 `fork_boundary_step_index`、`last_execution_id` 等键 |
| `ModelUsage` | `chat_model.f4`、`retry_info.f2`、`steps.metadata.f9` | `f1`(wt0/2) `model`; `f2`(wt0) `input_tokens`(未命中缓存); `f3`(wt0) `output_tokens`; `f5`(wt0) `cache_read_tokens`; `f6`(wt0) `api_provider`(`1,3,24,26,30,31,32`); `f7`(wt2) `request_id`; `f9`(wt0) `thinking_output_tokens`; `f10`(wt0) `response_output_tokens`; `f11`(wt2) `message_id`; `f13`(wt2) `service_tier` | **总提示输入 = `f2 + f5`**；实证 `f3 == f9 + f10`；本地 Gemini (`api_provider=24`) SQLite 不填充 `cache_creation_tokens`，该字段仅来自 `/statusline` 或 Anthropic 响应 |
| `ContextWindowMetadata` & `TokenBreakdown` | `chat_model.f9.f10` | `f1`(wt0) `estimated_tokens_used`; `f3`(wt2) `TokenBreakdown`; `f4`(wt0) `max_context_tokens`（如 Gemini 4 CLI 实测 `512000`）。`f3.f1`(rep) `TokenGroup{f1:name, f2:token_type(1..10), f3:token_source(1=SYSTEM,2=USER), f4:num_tokens, f5:children[]}`；`f3.f2`(wt0) `total_tokens` | 子节点同时兼容紧凑形态（`f1:name, f2:children[], f3:num_tokens`）与顶层形态（`f4`/`f5`），递归深度上限 `MAX_TOKEN_GROUP_DEPTH = 16` |
| `CascadePlannerConfig` | `gen_metadata.f3` | `f1`(wt0) `plan_model`; `f6`(wt0) buffer; `f15`(wt2) `requested_model{f1:enum, f2:alias}`; `f28`(wt2) `model_name`; `f60`(wt2) `plan_execute_config{f1:execution_model}` | 当 `executionModelEnum > 0 && modelEnum === executionModelEnum && plannerModelEnum !== executionModelEnum` 时标记 `isOrchestratorExecution = true` |
| `CortexStep` (`steps.metadata` & `steps.step_payload`) | `steps` 行 | `step_type`: `5,7,8,9,14(USER_INPUT),15(PLANNER_RESPONSE),17(ERROR_MESSAGE),21,23(CHECKPOINT),25,28,31,33,38,51,52,81,82,85,90,91,100,101(SYSTEM_MESSAGE),127(INVOKE_SUBAGENT),132(GENERIC),138`；`status`: `1..12`（`5=CLEARED`）。`metadata`: `f1/f6/f7/f8/f32` 时间戳、`f4` `tool_call{f1:id,f2:name,f3:argsJson}`、`f9` `model_usage`、`f11` `generator_model`、`f12` `execution_id`、`f20` `source_trajectory_step_info{f2:step_index,f4:origin_cascade_id}`、`f30` `tool_summary`。`step_payload`: `f20` `planner_response{f1,f3,f7,f8,f11,f16}`、`f24` `error_message`、`f30` `checkpoint{f1:seq,f5:summary,f11/f12:stepRange}`、`f140` `generic_tool{f2:result,f6:Any}`、`f143` `invoke_subagent` | **隐私红线**：`planner_response` 与 `checkpoint.summary` 仅记录字符长度，不保留原文；真实压缩判定 `isCompaction = summaryLength > 0 \|\| (status === 5 && (modelUsage !== null \|\| hasF30))` |
| `CortexTrajectoryMetadata` | `trajectory_metadata_blob.data` | `f1`(rep) `workspaces{f1:folder_uri, f2:git_root_uri, f3:repoMeta{f1:repoName}, f4:recorded_branch}`; `f2`(wt2) `created_at`; `f5`(wt2) `parent_conversation_id`; `f6`(wt2) `root_conversation_id`; `f7`(rep) fallback URIs; `f8`(wt2) `subagent_spec{f1:type_name, f2:role}`; `f17`(wt0) `nesting_depth`; `f18`(wt2) `project_id`; `f19`(wt2) `worktree_id` | 支持 `file://` 与 `vscode-remote://` URI 解码归一化 |

### 3.3 WAL 安全只读状态机（`withReadOnlySqlite`）

1. **状态探测**：`inspectWalState(dbPath)` 同步 `stat` 检查 `.db`、`-wal`、`-shm`、`-journal`，计算 `needsStaging = hasActiveWal || hasActiveJournal` 与 `totalCopyBytes`。
2. **策略 A（`immutable` 零拷贝快路径）**：当 `!forceStaging && !needsStaging` 时，将绝对路径编码为 `file:<uri>?mode=ro&immutable=1` 并以 `{ readOnly: true }` 打开；执行回调并关闭后二次 `stat` 校验 `(exists, dbSizeBytes, dbMtimeMs, !hasActiveWal, !hasActiveJournal)` 完全未变方可返回；若期间发生并发写入或抛 SQLite 错误（`isSqliteError`），无缝降级至策略 B。
3. **策略 B（`wal-staged` 有界临时快照）**：首先校验 `totalCopyBytes <= maxCopyBytes`（默认 `256 MiB`，超限抛出 `ERR_SQLITE_COPY_BUDGET_EXCEEDED`）；在 `os.tmpdir()` 创建唯一目录 `agy-ctx-sqlite-*`，复制 `.db` 及可选 `-wal`/`-shm`/`-journal`；以 `{ readOnly: true }` 打开副本并执行 `PRAGMA query_only = ON`。
4. **`-shm` 滞后自愈重试**：若拷贝了 `-shm` 且首次打开/查询抛 SQLite 错误（`-shm` 快照落后于 `-wal`），删除临时副本中的 `-shm` 后重试一次，让 SQLite 从临时 `-wal` 重建索引。
5. **必然清理**：`finally` 块无条件 `rmSync(tempDir, { recursive: true, force: true })`，保证零临时目录残留。

### 3.4 `transcript.jsonl` 增量流、回退、配对与去重契约

- **多根发现与去重（`source-discovery.mjs`）**：按优先级收集显式 `dataDirs` -> `AGY_CTX_DATA_DIRS` -> `ANTIGRAVITY_APP_DATA_DIR` -> 默认三产品目录（优先级 `cli:4 > desktop:3 > ide:2 > custom:1`）。跨根同 `conversationId` 去重：若 `|mtimeDelta| > 5,000ms`（`FRESHNESS_TIE_WINDOW_MS`）取更新者；5 秒内优先完整度更高者（`2`=DB+Transcript、`1`=仅 DB、`0`=仅 Transcript）；同分依次按 `mtimeMs`、`sizeBytes`、`SOURCE_PRIORITY` 决胜。
- **增量字节偏移流（`TranscriptCache`）**：`highWaterMark = 64 KiB`，LRU 默认 `maxEntries = 128`（`src/core/index.mjs` 共享实例为 `64`），按解析路径索引并以 `(ino, size, mtimeMs, hydrateTruncated, fullTranscriptPath)` 校验命中；遇未写完尾行不抛错且不推进 `nextByteOffset`（标记 `hasPartialTrailingLine: true`）。inode 变更（`rotationFullReads`）、文件截断（`truncationFullReads`）或增量段出现回退（`rewindFullReads`）自动回退字节 0 全量重读。
- **Rewind 后缀截断**：任意新行若满足 `step_index <= state.maxStepIndex`，立即丢弃 `rawActiveSteps` 中所有 `_stepIndex >= incoming.step_index` 的旧步骤并记录 `rewindEvents`，再重新计算 `maxStepIndex`。
- **选择性补全（`hydrateTruncated`）**：对回退后仍存活且带 `truncated_fields` 的步骤，从同目录 `transcript_full.jsonl` 按 `step_index` 补全对应字段。
- **工具参数反转义与位置配对**：Antigravity 将 `tool_calls[].args` 的每个值序列化为 JSON 编码字符串，`unquoteToolArg()` 通过 `JSON.parse` 还原（失败安全回退原字符串）。紧随 `PLANNER_RESPONSE` 的 `GENERIC` / `ERROR_MESSAGE` 步骤通过 `pendingToolCursor` 按位置与 `tool_calls[k]` 配对，`USER_INPUT` / `SYSTEM_MESSAGE` / `CHECKPOINT` 等非工具步骤不推进游标。
- **Fork 克隆排除与 `CHECKPOINT` 分离**：
  - `steps.metadata.f20.f4`（`originCascadeId`）若非空且 `!== currentConversationId`，标记 `isClonedFromFork = true`。
  - `usage-ledger.mjs` 严格跳过全部关联步骤均被克隆、`executionId` 仅属于克隆步骤或 `max(stepIndices) < fork_boundary_step_index` 的 `gen_metadata` 行，彻底杜绝 Fork 对话双倍计费。
  - `CHECKPOINT` 压缩摘要 LLM 调用（来自 `steps.metadata.f9` 或 transcript `CHECKPOINT`）在账本中独立记为 `kind: 'compaction'`，归入 `compactionTokens` 而不混入常规 `turns` 与 `freshInputTokens`，但计入 `totalTokens` 与总费用。

### 3.5 本地缓存、归档与状态文件 Schema

所有磁盘写入均采用“同目录临时文件 + `fs.renameSync` 原子替换”（只读文件系统静默容错）：

| 文件路径 | 所属模块 | JSON Schema 摘要 |
| --- | --- | --- |
| `<cacheDir>/ledger-cache.json` | `usage-ledger.mjs` | `{ "version": 1, "updatedAtMs": number, "files": { "<primaryFilePath>": { "mtimeMs": number, "sizeBytes": number, "session": SessionRecord } } }` |
| `<cacheDir>/archive-90d.json` | `usage-ledger.mjs` | `{ "version": 1, "updatedAtMs": number, "sessions": { "<conversationId>": { "conversationId", "sourceKind", "workspace", "isSubagent", "parentConversationId", "rootConversationId", "nestingDepth", "createdAtMs", "lastActivityMs", "mtimeMs", "sizeBytes", "archivedAtMs", "events": Event[] } } }`（默认保留超过 `90` 天会话，并在宿主清理旧文件后自动并回查询） |
| `<cacheDir>/quota-cache.json` | `quota-reader.mjs` | `{ "lastSuccess": { "fetchedAtMs": number, "rawPayload": object } \| null, "lastError": { "atMs": number, "message": string } \| null }` |
| `<artifactDirectoryPath>/scratch/.agy-ctx-hook-state.json` | `guardrail-hook.mjs` | `{ "<conversationId>": { "lastBucket": "none"\|"warn"\|"critical", "lastUsedPct": number, "updatedAtMs": number } }`（按 `updatedAtMs` 降序上限保留 `128` 条） |
| `~/.gemini/antigravity-cli/.agy-ctx-install.json` | `scripts/install.mjs` | `{ "version": string, "installedAt": ISO, "pluginDest": string, "pluginInstalled": boolean, "pluginMethod": "symlink"\|"copy"\|null, "statuslineInstalled": boolean, "createdSettingsFile": boolean, "hadPreviousStatusLine": boolean, "previousStatusLine": object\|null }` |

---

## 4. 核心分析算法与数学契约

### 4.1 上下文窗口分析（`src/core/context-analyzer.mjs` & `src/core/models.mjs`）

#### A. 权威数据溯源层次（`dataSource`）

按以下严格优先级确定当前上下文占用 `usedTokens`：

1. **`post-compact-estimate`**：当最新真实压缩检查点 `stepIndex` 大于最新实测生成/轮次步骤索引时（`postCompactPending = true`），用 `baselineTokens`（宿主静态分组之和 -> `startupTax.totalBaselineTokens` -> 保底 `12,000`）`+ summaryTokens + estimatePostCheckpointStepTokens`（`ceil(utf8Bytes / 4)`）避免在压缩后尚未完成新一轮调用期间误报压缩前旧高水位。
2. **`provider-usage`**：最新 SQLite `gen_metadata` 行中 `usage.totalPromptTokens > 0`（`inputTokens + cacheReadTokens`）。
3. **`client-estimate`**：最新 SQLite `gen_metadata` 行中 `contextWindow.estimatedTokensUsed`（回退 `breakdownTotalTokens`）。
4. **`transcript`**：最新实测 `transcript.jsonl` 轮次的 `measuredContextTokens`（若全未实测，则对活动步骤做 `ceil(utf8Bytes / 4)` 估算）。
5. **`empty`**：尚无可测量轮次。

#### B. 三元上下文预算区分（`resolveEffectiveContextBudget`）

严格区分三个量：

- **物理窗口（`physicalWindowTokens`）**：Gemini 4/3.8/3.1 系列 `1,048,576`；Claude 4.6/5.5 `1,000,000`；Claude 4.5 `200,000`；GPT-5 `400,000`；GPT-OSS 120B `131,072`；GPT-4o `128,000`；未知模型默认 `200,000`。
- **生效预算分母（`effectiveBudgetTokens` / `autoCompactTokens`）**，按优先级：
  1. `env-override`：`AGY_CLI_AUTO_COMPACT_OVERRIDE`（支持整数、`K`/`M` 简写如 `800K`/`0.5M`、物理窗口百分比如 `80%`，钳制在 `[1, physicalWindowTokens]`）；
  2. `host-reported`：SQLite `contextWindow.maxContextTokens > 0`（如 Gemini 4 CLI 实测 `512,000`）；
  3. `catalog-default`：模型目录默认自动压缩线（Gemini 4/3.8/3.1 默认 `512,000`，其余等于物理窗口）。
- **精确预算守恒**：`freeSpaceTokens = max(0, effectiveBudgetTokens - usedTokens)`、`overflowTokens = max(0, usedTokens - effectiveBudgetTokens)`、`usedPct = usedTokens / effectiveBudgetTokens * 100`、`physicalUsedPct = usedTokens / physicalWindowTokens * 100`。

#### C. 10 维最大余数精确守恒拆解（`largestRemainderAllocate`）

固定 10 维键：`systemPrompt`、`skills`、`rules`、`mcpTools`、`files`、`terminal`、`web`、`thinking`、`assistant`、`userMessages`。

- **权重归集**：存在宿主 `TokenBreakdown` 时，静态组（`System Prompt`/`Tools`/`Plugins` -> `systemPrompt`，`Skills` -> `skills`，`Rules`/`Workflows` -> `rules`，`Mcp Tools` -> `mcpTools`）直接取宿主值，`Chat Messages` 目标值按 transcript/DB 步骤动态权重分配至 `files`/`terminal`/`web`/`thinking`/`assistant`/`userMessages`，`Subagents` 并入 `assistant`；无 `TokenBreakdown` 时以 transcript 动态权重 + `startupTax` 计入，剩余未归属前缀 `(usedTokens - accounted)` 归入 `systemPrompt`。
- **Hamilton / 最大余数法**：对每个正权重 $w_i$ 计算 $q_i = \lfloor \frac{w_i}{\sum w} \cdot U \rfloor$ 与余数 $r_i = \frac{w_i}{\sum w} \cdot U - q_i$，将差额 $U - \sum q_i$ 按 `余数降序 -> 权重降序 -> 索引升序` 逐一分配（含 IEEE-754 溢出回退与全零权重均匀兜底），数学上严格保证：
  $$\sum_{i=1}^{10} \text{dimension}_i.\text{tokens} \equiv \text{usedTokens}$$

#### D. Top Context Hogs、重复文件读取、启动税与 Orchestrator 拆解

- **Top Context Hogs（`computeTopHogs`）**：默认取前 `10` 大具名工具/文件负载（文件读、编辑、终端输出、网页抓取、MCP 响应），按 `ceil(bytes / 4)` 或宿主 `Chat Messages` 子步骤 Token 降序排列。
- **重复读文件检测（`computeDuplicateReads`）**：按 `(stepIndex, turnIndex, seq)` 排序读/写事件；区间重叠条件为 `r.start <= curEnd && curStart <= r.end`（省略行号时默认 `[1, +Infinity]`）。**关键防误报规则**：同一文件路径只要出现任何 `file_edit` 事件，即刻清空 `seenRanges = []`，编辑后的重读不计为冗余浪费。
- **Turn-0 启动税审计（`auditStartupTax`）**：扫描工作区与全局路径（`AGENTS.md`/`CLAUDE.md`/`GEMINI.md`、`rules/`、`skills/*/SKILL.md`、`.mcp.json`/`mcp_config.json`，`realpathSync` 符号链接去重），零依赖解析 YAML Frontmatter（`trigger` / `alwaysApply`），将 **Turn-0 常驻基线**（工作区指令 + 常驻规则 + 技能名称/描述索引 `+ 32B` 包装开销 + 已启用 MCP Schema：`max(ceil(bytes/4), tools * 200)`，无显式工具列表默认 `6 tools/server`）与 **按需加载池**（技能正文 + `model_decision`/`manual`/`glob`/`conditional` 规则）彻底分离。
- **Orchestrator 规划/执行双端拆解（`computeOrchestratorSplit`）**：通过 `isOrchestratorExecution`、`plannerModelEnum !== executionModelEnum` 或 `modelInfo.isOrchestrator` 识别编排器会话，分别统计 `planner` 与 `executor` 的模型、生成次数、峰值/最新上下文及压缩次数。

### 4.2 压缩经济学（`src/core/compaction-econ.mjs`）

- **读放大倍数（Read Amplification）**：对实测轨迹 $u_0, \dots, u_{n-1}$（$n \le 1$ 时回退 `1.0`）：
  $$\text{RA} = \max\left(1.0,\; \frac{\sum_{i=0}^{n-1} u_i}{u_0 + \sum_{i=1}^{n-1} \max(0, u_i - u_{i-1})}\right)$$
- **每轮净增 $d$**：连续同模型非压缩轮次（排除跌幅 $> 30\%$ 的间隔）正增量的均值。
- **有效缓存读成本权重 $c_{\text{read}}$**：默认原始权重 `cFresh = 1.0`、`cCached = 0.1`、`cOut = 5.0`；未显式覆盖时结合观测缓存命中率 $h$ 计算混合权重 $c_{\text{read}} = h \cdot 0.1 + (1 - h) \cdot 1.0$。
- **LangWatch 周期摊销最优压缩带（`T*`）**：
  - 候选阈值 $T$ 对应单周期轮数 $K = \max(1, \lfloor (T - B) / d \rfloor)$，周期末上下文 $E = B + Kd$：
    $$\text{Cost}(T) = \frac{K(c_{\text{read}} B + c_{\text{fresh}} d) + c_{\text{read}} d \frac{K(K-1)}{2} + \underbrace{(c_{\text{read}} E + c_{\text{out}} S_{\text{out}})}_{C_{\text{compact}}} + \underbrace{(\max(0, c_{\text{fresh}} - c_{\text{read}}) B + c_{\text{fresh}} R_{\text{rework}})}_{C_{\text{cold}}}}{K}$$
  - 在 $[B + 2d,\; 0.92 \cdot \text{effectiveBudget}]$ 区间取 `28` 个均匀采样点并加入解析最优点 $K^* = \sqrt{\frac{2(c_{\text{fresh}} B + c_{\text{out}} S_{\text{out}} + c_{\text{fresh}} R_{\text{rework}})}{c_{\text{read}} d}}$，取最小单轮摊销成本对应阈值为 `T*`；最优带 `optimalBandTokens` 取成本在 `1.05 * minCost` 以内并钳制在 `[0.85 T*, 1.15 T*]` 的区间。
  - 决策状态：`overdue`（超过 `bandHigh` 或 `>= 85%` 预算）、`compact-now`（`>= T*` 或进入带内且 `turnsUntilOptimal <= 1`）、`prepare`（进入带内或 `turnsUntilOptimal <= 3`）、`stay`、`insufficient-data`；同步输出未来 10 轮预计节省 Token（`estimatedSavingsNext10TurnsTokens`）。
- **压缩 ROI 与 10 轮重读返工**：合并 DB 检查点、transcript 检查点及同模型 `>30%` 实证跌落事件；扫描每次压缩后连续 `10` 轮（至下一次压缩前）对压缩前已读文件的重读行为，计算 `reworkTokens`、`netFreedTokens = freedTokens - reworkTokens` 及 `roiRatio = netFreedTokens / freedTokens`。

### 4.3 Prompt Cache 取证与自适应 TTL 学习（`src/core/cache-forensics.mjs`）

- **缓存失效判定（`isCacheBreak`）**：满足任一即判定失效：
  1. `significantDrop`：`cur.cacheReadTokens < prevTotalPrompt * 0.80 && cacheDropTokens >= 1,000`；
  2. `lowWarmHit`：`cacheHitPct < 50% && prevTotalPrompt >= 2,000 && cur.cacheReadTokens < prevTotalPrompt * 0.95`（末尾 `< 0.95` 保护条防止读取超大新文件导致命中占比下降但旧前缀实际全命中的误报）。
- **11 类根因与严格归因优先级（1 -> 11）**：
  1. `compaction`（结构性，不可避免）
  2. `model_switch`（结构性，不可避免）
  3. `rewind`
  4. `skill`
  5. `tools`（优先比对 DB `Tools`/`Mcp Tools` 声明分组签名与 Token 变化 `>=50`；无 DB 分组时仅在引入新动态/MCP 工具或显式 `declaredToolSetSignature` 变化时触发，避免把常规切换内置工具误报为工具定义变更）
  6. `plan_mode`
  7. `system_message`
  8. `error`（含错误步骤、失败生成与重试）
  9. `ttl_expired`（`gapMs >= estimatedTtlMs`）
  10. `likely_ttl_expired`（`0.70 * estimatedTtlMs <= gapMs < estimatedTtlMs`）
  11. `cache_evicted`（`gapMs < 0.70 * estimatedTtlMs` 且无本地结构变化；同步检测 `routeVariantShifted` 路由漂移，归为不可避免）。
- **综合缓存效率分**：`round(clamp(overallHitPct * 0.7 + (1 - avoidableBreakCount / (turns - 1)) * 100 * 0.3, 0, 100), 1)`。
- **指数时间衰减 Logistic MLE 自适应 TTL（`estimateModelTtl`）**：
  - 仅纳入纯净样本（`gapMs >= 0 && prevTotalPrompt > 0 && !hasAnyLocalInvalidation`）。
  - 样本时间衰减权重：$w_i = \exp\left(-\frac{\text{ageDays}_i \cdot \ln 2}{14}\right)$（`halfLifeDays = 14`）。
  - 带噪声平滑 Logistic 存活模型：$p_{\text{raw}}(g; \tau) = \frac{1}{1 + \exp((g - \tau)/(s \tau))}$，$p(g; \tau) = (1 - 2\epsilon) p_{\text{raw}} + \epsilon$（默认 `slope = 0.15`、`noiseEpsilon = 0.005`）。
  - 对数正态先验正则化：$\log \pi(\tau) = -\frac{1}{2} \lambda \left(\frac{\ln(\tau / \tau_0)}{\sigma}\right)^2$（默认 $\tau_0 = 300\text{s}$、`priorSigma = 0.75`、`priorStrength = 1.0`）。
  - 搜索网格：`[30s, 60m]` 粗网格（`<=10m` 步长 `5s`、`<=30m` 步长 `15s`、`<=60m` 步长 `30s`）定位峰值后，在邻域做 `1s` 精细搜索。
  - 置信分级：`'override'`（手动覆盖）> `'learned'`（有效样本 `>= 5` 且同时存在命中与失效，或有效样本 `>= 7.5` 且对数后验提升 `>= 2.0`）> `'prior'`（双向小样本在对数空间按最高 `0.65` 权重平滑收缩，单侧样本退回先验）。
- **8 分桶生存曲线（`SURVIVAL_BUCKETS`）**：`0-1m`、`1-2m`、`2-3m`、`3-5m`、`5-7m`、`7-10m`、`10-15m`、`>15m`。
- **缓存余温倒计时（`computeCacheWarmth`）**：`elapsed / ttl < 0.70` 为 `'warm'`，`[0.70, 1.0)` 为 `'cooling'`，`>= 1.0` 为 `'expired'`，缺时间戳或 TTL 为 `'unknown'`。

### 4.4 用量账本、抗失真速率、多币种计价、配额节奏与子代理汇总

- **抗失真速率与延迟（`src/core/speed-metrics.mjs`）**：
  - `isBufferedTailFlush` 过滤：`streamingMs <= 0`、`outputTokens < 4`、`streamingMs < 120ms && outputTokens >= 15`、或原始 `rawTps > 600 tok/s`。
  - `computeIqrStats` 采用 R-7 线性插值分位数；样本数 `n >= 4` 时以 Tukey 围栏 `[Q1 - 1.5*IQR, Q3 + 1.5*IQR]` 剔除极端离群点，基于内点输出 `avgTps`、`medianTps`、`peakTps`，同步计算 `ttftAvgMs`、`ttftP50Ms`、`ttftP90Ms`、`errorRatePct`、`totalRetries` 与 `routeVariants`。
- **52 周自适应分位热力图（`buildHeatmap52Weeks`）**：覆盖以当前日期结尾的 53 周列（365–371 天），`level = 0` 表示 0 Token；对全部活跃日计算 `Q1/Q2/Q3` 分位点，将日消耗映射至 `1..4` 四档强度。
- **多币种计价与缓存节省（`src/core/pricing.mjs`）**：三级定价溯源（`custom-override` > `builtin-reference` > `family-fallback`）；内置 11 种币种参考汇率（`USD, CNY, EUR, GBP, JPY, HKD, TWD, KRW, SGD, AUD, CAD`，`JPY`/`KRW` 零小数展示）；缓存节省公式：`(cacheReadTokens / 1e6) * max(0, rates.input - rates.cacheRead)`。
- **账号配额与耗尽预测（`src/core/quota-reader.mjs`）**：非致命子进程调用 `agy usage --json`（超时 `12s`、缓存 TTL `180s`、错误退避 `60s`、故障回退旧缓存）；识别 `gemini` / `3p` 配额池与 `5h` (`18,000,000ms`) / `weekly` (`604,800,000ms`) 窗口；若 `resetTimeMs <= nowMs` 判为 `expired` 绝不展示过时余量；计算消耗速率比 `paceRatio = usedFraction / windowElapsedFraction`、五级节奏状态（`under-pace` / `on-pace` / `fast` / `critical` / `expired`）及预计耗尽时间 `elapsedMs * (remainingFraction / usedFraction)`。
- **子智能体递归汇总与失控告警（`src/core/subagent-rollup.mjs`）**：聚合 4 种父子关联来源（DB `steps.subagentCalls`、`dbData.childConversationIds`/`children`、transcript `subagentInvocations`、外部 `knownChildrenByParent`）；通过 `visited` 集合检测环路（`cyclesDetected`）并设硬递归上限 `maxDepth = 6`（`depthCapHits`）；对每个子代理节点评估 5 类失控告警：`HIGH_CONTEXT_FILL`、`EXCESSIVE_TURNS`、`LOW_CACHE_HIT`、`DEEP_NESTING`、`HIGH_ERROR_RATE`。

---

## 5. CLI、`/statusline`、TUI、Sidecar API 与 Hooks 接口契约与权限边界

### 5.1 CLI 子命令矩阵与退出码（`src/cli/commands.mjs` & `src/cli/doctor.mjs`）

全局选项：`--json`、`--lang <en|zh>`、`--currency <code>`、`--ascii`、`--no-color`、`--home <dir>`、`--data-dir <dir>`（可重复）、`-h/--help`、`-v/--version`。

| 子命令 | 专属选项 | 功能契约 |
| --- | --- | --- |
| `context` | `--session`, `--workspace`, `--hogs`, `--compact-econ`, `--subagents` | 单会话上下文窗口、10 维占比、Hogs、重复读、压缩经济学、Orchestrator 与子代理 |
| `usage` | `--range`, `--since`, `--until`, `--by <model\|workspace\|session\|source\|day>`, `--model`, `--workspace`, `--source`, `--heatmap`, `--quota`, `--cache-dir` | 跨会话用量账本、5 周期汇总、费用/节省、速率/TTFT、52 周热力图与可选配额 |
| `cache` | `--session`, `--ttl-override <sec>`, `--events`, `--survival` | Prompt Cache 效率、实时余温、自适应 TTL、失效归因与 8 区间生存曲线 |
| `audit` | `[skills\|startup]`, `--workspace` | 工作区 + 全局 Turn-0 常驻启动税与按需池审计及优化告警 |
| `statusline` | `--lines <auto\|1\|2>`, `--style <pills\|lines\|classic>`, `--width <cols>`, `--live`, `--session` | 渲染 Antigravity CLI 底部状态栏（熔断器安全，恒返回 `0`） |
| `tui` | `--session`, `--range`, `--once`, `--width`, `--height` | 启动 4-Tab 全屏 ANSI 交互看板（`--once` 或非 TTY 输出单帧） |
| `serve` | `--port <0..65535>`（默认 `3847`）, `--host <127.0.0.1\|localhost\|::1>`, `--open` | 启动本地回环 HTTP/SSE 实时看板服务；非回环 `--host` 直接拒绝返回 `2` |
| `export` | `--format <json\|csv\|md>`, `--scope <session\|usage\|all>`, `--range`, `--session`, `--out <file>`, `--by` | 导出结构化 JSON、RFC 4180 CSV 或双语 Markdown 报告 |
| `doctor` | `--check-quota` | 执行 9 项严格只读健康自检（Node 版本、`node:sqlite`、零依赖、数据根、WAL 零修改前后 `stat` 校验、`plugin.json`、`settings.json` 状态栏、`agy` CLI、可选配额探针） |
| `install` | `--statusline`, `--plugin`, `--dry-run`, `--force`, `--yes`, `--scope`, `--all` | 委派 `scripts/install.mjs` 注册插件与配置 `/statusline`（自动备份） |
| `uninstall` | `--statusline`, `--plugin`, `--dry-run`, `--force`, `--yes`, `--scope`, `--all` | 委派 `scripts/install.mjs` 无残留卸载并还原既有配置 |

**退出码契约**：`0` = 成功；`1` = 运行时故障或 `doctor` 存在 `fail` 项；`2` = 参数/校验错误或安全策略拒绝（如非回环主机）。`runCli()` 绝不直接调用 `process.exit()`。

### 5.2 `/statusline` 协议契约（`src/cli/statusline.mjs`）

- **宿主生命周期约束**：Antigravity CLI 节流间隔 `300ms`、单次超时 `5s`、连续 `30` 次失败触发熔断禁用。`agy-ctx statusline` 内部设 `1,500ms` stdin 读取超时与 `2 MiB` 上限，任意异常均捕获降级并**恒返回退出码 `0`**。
- **Stdin Schema 与隐私红线**：兼容 `version`、`product`、`model{id,display_name,effort}`、`agent`、`agent_state`、`plan_tier`、`context_window{context_window_size,used_percentage,remaining_percentage,total_input_tokens,total_output_tokens,current_usage}`、`exceeds_200k_tokens`、`quota`、`cost`、`vcs`、`sandbox`、`terminal_width`、`artifact_count`、`subagents`、`task_count`、`pending_input_count`、`tool_confirmation_pending`、`cycle_mode`、`vim`、`battle`。解析入口 `parseStatuslineInput()` 立即递归剔除 `SENSITIVE_KEYS`（`session_id`、`conversation_id`、`transcript_path`、`email`、`user_email`、`account_email` 及驼峰变体），绝不日志化、持久化或渲染。
- **三种样式与自适应排版**：支持 `pills`（默认，256 色胶囊 / 无色 `‹text›` / ASCII `<text>`）、`lines`（竖线 `│` / ASCII `|` 分隔）、`classic`（`[text]` 方括号）。`--lines auto` 在 `terminalWidth < 80` 时切为单行，否则双行；内置 `Intl.Segmenter` 字素簇 + 东亚宽字符（CJK/Emoji）宽度测量、按优先级逐级压缩/裁减及末级 ANSI 安全硬截断，确保永不折行；`--ascii` 或 `AGY_CTX_ASCII=1` 强制剥离 ANSI 后仅含 `0x20..0x7E` 可打印 ASCII。

### 5.3 4-Tab ANSI TUI 状态机与几何不变量（`src/cli/tui.mjs`）

- **纯函数内核**：`createTuiState()` -> `reduceTuiAction(state, key)` -> `renderTuiFrame(state, { width, height })`。
- **4 个标签页**：`TUI_TABS = ['context', 'usage', 'cache', 'audit']`。
- **键位映射**：`1`–`4` 切页、`Tab`/`l`/`→` 下一页、`Shift+Tab`/`h`/`←` 上一页、`j`/`k`/`↑`/`↓`/`PgUp`/`PgDn` 滚动、`r` 立即刷新、`L` 切换 EN/ZH、`a` 切换 ASCII/Unicode、`?` 帮助浮层、`Esc`/`q`/`Ctrl+C` 关闭浮层或退出。
- **硬几何与终端恢复不变量**：输出严格等于 `height` 行（顶栏 + Tab 栏 + 分隔条 + `height - 4` 视口 + 底栏）；每行满足 `visualWidth(line) <= width`；零 `NaN`/`undefined` 泄漏；`color: false` 时零 ANSI 码；交互模式在 `finally` 与 `SIGINT`/`SIGTERM` 中必然恢复 `\x1b[?25h\x1b[?1049l` 与原始 TTY 模式。

### 5.4 Sidecar HTTP/SSE API 契约与安全边界（`sidecars/monitor/{sidecar.json,server.mjs}`）

#### A. 三种运行模式

1. **`sidecar-sdk`**：检测到 `ANTIGRAVITY_SIDECAR_WEB_PORT` 且宿主注入的 `sidecar_sdk`（`SidecarApp`）可导入时，通过 `app.page('/')` 与 `app.api(...)` 注册只读路由。
2. **`sidecar-http`**：检测到 `ANTIGRAVITY_SIDECAR_WEB_PORT` 但无 `sidecar_sdk` 时，回退 `node:http` 严格绑定 `127.0.0.1:<webPort>`。
3. **`standalone`**：通过 `agy-ctx serve` 启动，默认 `127.0.0.1:3847`，严格拒绝非回环主机。

#### B. HTTP / SSE 路由契约（严格仅允许 `GET` / `HEAD`，其余返回 `405` + `Allow: GET, HEAD`）

| 路径 | 查询参数 | 响应类型与契约 |
| --- | --- | --- |
| `GET /health` | 无 | `200 JSON`: `{ ok, service: "agy-ctx-monitor", version, mode, host, port, uptimeMs }` |
| `GET /api/sessions` | `source`, `limit` | `200 JSON`: `{ generatedAtMs, count, activeConversationId, sessions[] }`（工作区仅暴露 basename） |
| `GET /api/snapshot` | `session`, `currency`, `workspace`, `quota=0\|1`, `audit=0\|1` | `200 JSON`: 脱敏后完整会话快照（含 `context`, `compaction`, `cache`, `speed`, `tokens`, `subagents`, `workspaceLabel`, `sessionsCount`） |
| `GET /api/usage` | `range`, `since`, `until`, `source`, `model`, `workspace`, `session`, `currency`, `quota=0\|1` | `200 JSON`: 脱敏后跨会话账本（含 `totals`, `byModel/Workspace/Session/Source/Day/Week/Month`, `periods`, `speed`, `heatmap52w`） |
| `GET /api/audit` | `workspace`, `session` | `200 JSON`: 脱敏后 Turn-0 启动税审计结果 |
| `GET /api/export` | `format=json\|csv\|md`, `scope=session\|usage\|all`, `range`, `session`, `lang`, `currency`, `by` | `200` 附件下载（`Content-Disposition: attachment; filename="agy-ctx-export.<ext>"`） |
| `GET /api/events` | `session`, `intervalMs`, `currency`, `token` | `text/event-stream` SSE：`event: snapshot`（建连即发及指纹变更时发送）、`event: heartbeat`（无变化保活）、`event: error`。轮询间隔钳制 `[1000, 30000]ms`（默认 `3000ms`），并发上限 `16`（超限 `429`），每次轮询先做轻量文件指纹 `computeFastFingerprint` 避免空转解码 SQLite |
| `GET /`, `/styles.css`, `/app.js`, `/logo.svg` | 无 | 静态资源托管（MIME 白名单 + `realpathSync` 根沙箱校验） |

#### C. 安全响应头、路径穿越防御与令牌鉴权

- **强制响应头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: no-referrer`、`Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self' vscode-webview: antigravity: http://127.0.0.1:* http://localhost:*`。
- **路径穿越防御**：在 WHATWG `new URL()` 归一化之前，先经 `inspectRawRequestPath()` 检查原始路径、一次解码与二次解码中的 `..`、`\`、`\0`（拦截 `%2e%2e`、`%252e%252e`、`%5c`、`%00`，返回 `403`/`400`）；静态文件经 `resolveSafeStaticFile()` 做 `realpathSync` 符号链接逃逸校验与后缀白名单检查。
- **`ANTIGRAVITY_SIDECAR_UI_TOKEN` 鉴权**：当环境或配置启用令牌时，从 `X-Antigravity-UI-Token`、`Authorization: Bearer` 或 `?token=` 提取并通过 `crypto.timingSafeEqual` 恒定时间比对；强制保护非读方法、`/api/export`、带 `?workspace=` 的 `/api/audit` 与 `/api/snapshot`（及 `strictApiToken` 下的全部 `/api/*`），且在任意 `/api/*` 上提供错误令牌时一律 fail-closed 返回 `401`。

### 5.5 Opt-In Hooks 与 Agent Skills 契约（`hooks.json` & `src/hooks/guardrail-hook.mjs`）

- **默认关闭与激活优先级（`isHookEnabled`）**：`hooks.json` 中 `agy-ctx-context-guard`（`PreInvocation`，超时 `5s`）与 `agy-ctx-reread-guard`（`PreToolUse`，matcher `read_file|view_file`，超时 `5s`）均默认 `"enabled": false`。判定优先级：`options.enabled` > `AGY_CTX_HOOKS_ENABLED`（同时作为全局紧急熔断开关 `=0`）> `<PLUGIN_DATA>/config.json`（`hooks[name].enabled` / `hooksEnabled`）> `<PLUGIN_ROOT>/hooks.json`（不可读则 fail-closed 返回 `false`）。
- **严格 Protojson 输出契约（零未声明字段）**：
  - `PreInvocation`：仅在 `invocationNum === 0` 触发，仅只读 `payload.transcriptPath`（绝不打开 SQLite `.db`）；按会话在 `<artifactDirectoryPath>/scratch/.agy-ctx-hook-state.json` 维护滞回防抖状态（`warnPct=80%`、`criticalPct=90%`、下降至 `< warnPct - resetHysteresisPct = 70%` 重置为 `none`，仅在向上跨越更高桶时发射）。未触发返回 `{}`；触发时严格返回：
    ```json
    {
      "injectSteps": [
        {
          "systemMessage": {
            "systemMessage": "[agy-ctx] ...",
            "metadata": { "user_markdown": "> **agy-ctx ...**" }
          }
        }
      ],
      "terminationBehavior": ""
    }
    ```
  - `PreToolUse`：仅拦截 `read_file` / `view_file`，统计最近一次同文件编辑后重叠行区间的连续读次数；当 `consecutiveReadCount >= 3` 时严格返回 `{ "decision": "ask", "reason": "..." }`（路径仅暴露 basename），否则返回 `{}`。
- **Fail-Open 铁律**：空 stdin、非法 JSON、文件缺失或任意异常一律输出 `{}\n` 并以退出码 `0` 结束，绝不阻塞宿主主循环。
- **Agent Skills**：`skills/agy-ctx-inspect/SKILL.md`（渐进披露引导模型调用只读 CLI `--json` 诊断）与 `skills/agy-ctx-setup/SKILL.md`（环境检查、`/statusline` 安装/卸载、插件严格校验与可选 Hook 开关指南）。

---

## 6. 前端组件、主题跟随与交互边界

前端位于 `sidecars/monitor/public/{index.html,styles.css,app.js}`，严格遵循零框架、零构建步骤、零外部请求：

- **XSS 免疫构造层**：全文件禁用 `innerHTML`、`outerHTML`、`insertAdjacentHTML`、`eval`、`new Function`（由静态门禁自动强制）；全部节点由 `el(tag, attrs, children)`、`svgEl(tag, attrs, children)` 与 `mount(container, ...nodes)`（底层 `replaceChildren` + `textContent` / `createTextNode`）安全组装。
- **宿主主题变量继承与三态切换**：`:root` 与 `:root[data-theme="auto"]` 优先继承宿主注入的 `--vscode-sideBar-background`、`--vscode-editor-background`、`--vscode-editor-foreground`、`--vscode-descriptionForeground`、`--vscode-input-background`、`--vscode-panel-border`、`--vscode-focusBorder`，配合 `@media (prefers-color-scheme: light)` 与色盲友好语义色板；顶部按钮支持 `Auto -> Dark -> Light` 循环切换，偏好持久化至 `localStorage`（键 `agy-ctx.ui.v1`），并尊重 `@media (prefers-reduced-motion: reduce)`。
- **响应式 Bento 网格**：
  - 窄幅 Aux Pane（`<640px`，最低 `280px` 零横向滚动，`overflow-x: hidden` + `minmax(0, 1fr)`）：单列 Bento 堆叠、紧凑粘性顶栏。
  - 中宽视图（`>=640px`）：2 列 Bento 网格、5 列周期汇总、2 列 10 维列表与 Orchestrator 双列卡。
  - 宽屏独立看板（`>=1100px`，最大宽度 `1280px`）：Hero Gauge 横向图文布局、宽松内边距。
- **4-Tab 视图与内联 SVG 图表**：ARIA `tablist` 支持 `ArrowLeft`/`ArrowRight`/`Home`/`End` 键盘导航：
  1. **Context（`panel-context`）**：半圆弧上下文仪表盘 SVG（含 LangWatch `T*` 绿色刻度标记与 Orchestrator 双端条）、10 维堆叠柱 SVG + 悬停/聚焦双向高亮联动、LangWatch 最优压缩带标尺 SVG + 历史 10 轮返工 ROI 列表、Top 10 Context Hogs 与重复读文件告警卡。
  2. **Usage（`panel-usage`）**：时间范围/来源/异常筛选芯片（`all` / `slow-ttft` / `low-cache` / `compacted`）、5 周期汇总、Token 构成堆叠 SVG、速率/TTFT/路由变体健康卡、52 周分位热力图 SVG（交互悬停读数 + Q1/Q2/Q3 图例）、多维排行卡（点击会话行直接切换并跳转 Context 页）。
  3. **Cache（`panel-cache`）**：缓存 KPI 总览、1 秒前端定时刷新的实时余温倒计时条（30% 处标注冷却线）+ 分模型自适应 TTL 表、8 区间实证生存曲线 SVG（柱状 + 折线趋势 + 节点圆点）、11 类失效归因分布与最近 15 条事件时间线。
  4. **Audit（`panel-audit`）**：Turn-0 启动税堆叠条 SVG + `Re-scan` 按钮、子代理树与失控告警卡、按需加载的账号配额池（含匀速消耗参考竖线，点击加载或 `?quota=1` 触发以保首屏毫秒级渲染）、JSON/CSV/Markdown 范围导出条。
- **双语 EN/ZH 完整对等与 SSE 容错**：`I18N.en` 与 `I18N.zh` 全键覆盖，语言优先级 `?lang=` > `localStorage` > `navigator.language`；SSE 客户端支持点击状态胶囊暂停/恢复，断线采用指数退避重连 `min(20s, 1.5s * 2^retry)`，每秒刷新余温倒计时与相对更新时间，页面可见且未暂停时每 `30s` 静默刷新会话列表。

---

## 7. 配置项、环境变量与告警阈值总表

### 7.1 环境变量总表

| 环境变量 | 读取模块 | 默认值 / 格式 | 作用与安全语义 |
| --- | --- | --- | --- |
| `ANTIGRAVITY_APP_DATA_DIR` | `source-discovery.mjs`, `server.mjs` | 未设（扫描默认三产品目录） | 宿主或用户指定的单 Antigravity 数据根目录 |
| `AGY_CTX_DATA_DIRS` | `source-discovery.mjs` | 未设（`path.delimiter` 分隔） | 附加多数据根目录（支持 `~` 展开） |
| `ANTIGRAVITY_SIDECAR_WEB_PORT` | `sidecars/monitor/server.mjs` | 未设（独立模式 `3847`） | 宿主分配的 Sidecar 监听端口；存在时切入 `sidecar-sdk`/`sidecar-http` 模式 |
| `ANTIGRAVITY_SIDECAR_UI_TOKEN` | `sidecars/monitor/server.mjs` | 未设 | 宿主注入的 UI 鉴权令牌；存在时强制恒定时间校验敏感与写请求 |
| `ANTIGRAVITY_CONVERSATION_ID` | `sidecars/monitor/server.mjs` | 未设（取最新活跃会话） | 宿主提供的当前活跃会话 UUID |
| `AGY_CLI_AUTO_COMPACT_OVERRIDE` | `models.mjs`（全引擎共享） | 未设（走宿主 `max_context_tokens`） | 自动压缩预算覆盖，支持整数、`800K`、`0.5M`、`80%`，钳制至物理窗口 |
| `AGY_CTX_ASCII` | `statusline.mjs` | `0`（设为 `1` 启用） | 强制 `/statusline` 输出纯 ASCII（无 Nerd Font 终端兼容） |
| `AGY_CTX_HOOKS_ENABLED` | `guardrail-hook.mjs` | 未设（遵循 `hooks.json` 默认关闭） | `1`/`true` 显式启用护栏，`0`/`false` 紧急全局熔断关闭 |
| `NO_COLOR` | `commands.mjs`, `render-table.mjs`, `statusline.mjs`, `tui.mjs` | 未设（遵循 no-color.org 规范） | 非空字符串时禁用所有 ANSI 颜色转义序列 |
| `NODE_USE_ENV_PROXY` | `sidecars/monitor/sidecar.json` | `"0"` | 防止代理环境变量干扰 Sidecar 本地回环通信 |
| `PLUGIN_ROOT` / `PLUGIN_DATA` | `guardrail-hook.mjs`, `SKILL.md` | 宿主注入 | 定位插件根目录及可选用户持久化配置 `<PLUGIN_DATA>/config.json` |
| `COLUMNS` / `TERM` | `statusline.mjs` | `100` / 系统值 | 状态栏终端列宽兜底；`TERM=dumb` 自动关闭色彩 |
| `AGY_CTX_REPO_URL` / `AGY_CTX_INSTALL_DIR` / `AGY_CTX_REF` | `install.sh`, `install.ps1` | 官方仓库 / `~/.local/share/agy-ctx` | 远程引导安装器仓库地址、落地目录与分支覆盖 |

### 7.2 核心算法与告警默认阈值总表

| 模块 / 领域 | 阈值项 | 默认值 | 触发行为 |
| --- | --- | --- | --- |
| **SQLite WAL 保护** | `DEFAULT_MAX_COPY_BYTES` | `256 MiB` | WAL 临时拷贝预算上限，超限抛 `ERR_SQLITE_COPY_BUDGET_EXCEEDED` |
| **多根去重 / 缓存** | `FRESHNESS_TIE_WINDOW_MS` / `TranscriptCache.maxEntries` | `5,000 ms` / `128`（共享 `64`） | 5 秒内优先双源完整记录；LRU 自动淘汰旧 transcript 缓存 |
| **启动税审计** | 指令文件 / 常驻规则 / Skill 描述 / MCP 服务器 / 总基线 | `>4K` tok / `>2K` tok / `>300` 字符 / `>=5` 台或 `>8K` tok / `>20K` tok | 生成可操作优化告警（MCP 默认估算 `6 tools * 200 tok`） |
| **压缩经济学** | 成本权重 `(fresh/cached/out)` / `maxThresholdBudgetRatio` / `empiricalDropThreshold` / `reworkScanTurns` | `1.0 / 0.1 / 5.0` / `0.92` / `0.30` / `10` 轮 | 搜索 `T*` 最优带；`>=85%` 预算或超 `bandHigh` 标为 `overdue` |
| **缓存取证 & TTL** | 先验 TTL / `halfLifeDays` / `slope` / `noiseEpsilon` / `priorSigma` / `minEffectiveSamples` / 网格 | `300,000 ms` / `14d` / `0.15` / `0.005` / `0.75` / `5` / `[30s, 60m]` | 达到有效样本即升级 `learned`；失效门槛 `dropRatio=0.80 && >=1000` 或 `hit<50% && prev>=2000 && cacheRead<0.95*prev`；余温分界 `70%` |
| **抗失真速率** | `maxPlausibleTps` / `minBurstMs` / `minBurstTokens` / `minOutputTokens` / IQR 围栏 | `600 tok/s` / `120 ms` / `15` tok / `4` tok / `1.5x IQR` (`n>=4`) | 过滤缓冲尾刷与离群尖刺，输出可信 TPS 与 TTFT P50/P90 |
| **配额探针** | `ttlMs` / `errorBackoffMs` / `timeoutMs` / 节奏线 | `180s` / `60s` / `12s` / `<0.85` 充裕、`[0.85,1.15)` 正常、`>=1.15` 偏快、`>=1.5` 或余量 `<=10%` 告急 | 非致命缓存与退避，过期重置时间自动置为 `expired` |
| **子代理失控哨兵** | `maxContextFillPct` / `maxTurns` / `minCacheHitPct` / `maxNestingDepth` / `maxErrorRatePct` / 递归硬上限 | `80%`（危 `92%`）/ `25`（危 `38`）/ `40%`（危 `20%`, 需 `>=2` 轮）/ `3`（危 `>3`）/ `25%`（危 `50%`）/ `maxDepth=6` | 触发 `HIGH_CONTEXT_FILL`、`EXCESSIVE_TURNS`、`LOW_CACHE_HIT`、`DEEP_NESTING`、`HIGH_ERROR_RATE` |
| **可选护栏 Hooks** | `warnPct` / `criticalPct` / `resetHysteresisPct` / `rereadThreshold` / `timeout` | `80%` / `90%` / `10%`（`<70%` 重置）/ `3` 次连续重叠读 / `5s` | 默认关闭；启用后按严格 protojson 注入提示或触发 `decision: "ask"` |
| **Sidecar SSE** | `DEFAULT_SSE_INTERVAL_MS` / 间隔钳制 / `DEFAULT_MAX_SSE_CLIENTS` | `3,000 ms` / `[1,000, 30,000] ms` / `16` | 防止高频轮询打满本地磁盘 I/O 或连接泄漏 |
| **`/statusline`** | `TWO_LINE_MIN_WIDTH` / `MAX_STDIN_BYTES` / `DEFAULT_STDIN_TIMEOUT_MS` / 色阶 | `80` 列 / `2 MiB` / `1,500 ms` / 上下文 `65%/85%`、缓存 `40%/75%`、配额 `35%/15%` | 零折行、永不超时、恒退出 `0` |

---

## 8. 关键踩坑、设计权衡与第一性原理决策记录

| 决策议题 | 最终方案（理想态） | 弃选方案与踩坑复盘 |
| --- | --- | --- |
| **数据源选择** | **双源融合**（SQLite + Protobuf 为权威，融合 `transcript.jsonl` 细粒度文件行号与工具输出，任一缺失均可单源降级） | **仅读 JSONL**：实测缺失宿主 `TokenBreakdown`、`thinking/response` 拆分、`ttftMs`/`streamingMs`、`max_context_tokens` 与 `isClonedFromFork` 标记；**仅读 SQLite**：缺少原始文件读行范围与截断字段补全 |
| **UI 宿主集成方式** | **原生 Antigravity 插件 Aux Pane**（`plugin.json` + `sidecar.json` + `sidecar_sdk`/`node:http` 双模） | **Electron 打包补丁 / CDP DOM 注入**：破坏宿主完整性签名、随每次 Antigravity 版本更新失效且暴露远程调试攻击面 |
| **并发 WAL 数据库读取** | **两级只读快照状态机**（静默态 `immutable=1` + 前后 `stat` 双检；活跃 WAL 态有界复制至临时目录 + `PRAGMA query_only=ON` + `-shm` 滞后自愈重试 + `finally` 必删） | 直接 `mode=ro` 打开活跃 WAL 会触发 `SQLITE_BUSY` 或尝试在宿主目录创建/修改 `-shm`；无重试直接复制在 `-wal`/`-shm` 竞态下偶发畸形报错 |
| **上下文预算分母** | **严格区分三元预算**，默认以宿主实报 `max_context_tokens`（Gemini 4 CLI 实测 `512,000`）或 `AGY_CLI_AUTO_COMPACT_OVERRIDE` 为有效分母，并同步展示 `1,048,576` 物理窗口 | 直接用 1M 物理窗口当分母会让用户看到“49%”时突然被自动压缩打断，严重误导决策 |
| **缓存失效误报消除** | ① 工具变更加权优先比对 DB 声明的 `Tools`/`Mcp Tools` 分组签名而非本轮调用工具名；② `lowWarmHit` 强制附加 `cur.cacheReadTokens < prevTotalPrompt * 0.95` 守卫 | 仅对比两轮调用到的工具名会把正常“先 `read_file` 后 `run_command`”误报为 `tools` 缓存破坏；读取 100K 大文件时旧前缀 100% 命中但总命中率跌破 50%，无 `<0.95` 守卫会误报缓存断裂 |
| **Fork 计费膨胀与检查点辨识** | 排除 `originCascadeId !== currentConversationId` 及 `fork_boundary_step_index` 之前的克隆步骤；用 `summaryLength > 0 \|\| (CLEARED && (usage \|\| f30))` 区分真实压缩检查点与普通元数据检查点 | 不排除 Fork 克隆会导致跨会话账本把父对话历史重复统计 2 次以上；把所有 `step_type=23` 当压缩会导致 ROI 统计失真 |
| **零依赖分发与终端几何** | 纯 Node.js 内置模块自实现 RFC 兼容 ZIP 打包器（`node:zlib` `deflateRawSync` + IEEE CRC-32 + Unix `0755` 属性）与 CJK 字素宽 ANSI TUI | 引入第三方 CLI/TUI/ZIP npm 包会带来供应链风险、安装耗时长及跨平台原生绑定编译失败问题 |
| **严格插件验证踩坑** | 插件根目录禁止存放 `AGENTS.md` / `GEMINI.md`，同时在 `install.mjs` 复制与 `package-release.mjs` 打包清单中显式排除 | 实测 `agy plugin validate --strict` 对根目录 `AGENTS.md` 报 warning（规则仅从 `rules/` 加载）导致严格校验失败 |

---

## 9. 验收门禁、自动化测试矩阵与回滚/卸载路径

### 9.1 七大最终验收门禁

| 序号 | 门禁名称 | 执行命令 | 通过标准 |
| --- | --- | --- | --- |
| **Gate 1** | 静态不变量门禁 | `npm run check`（`node scripts/check-invariants.mjs`） | 6 项全绿：`zero-runtime-deps`、`no-third-party-imports`、`no-circular-imports`、`manifest-and-components`、`privacy-and-security`、`syntax-check` |
| **Gate 2** | 全量自动化测试 | `npm test`（`node --test tests/*.test.mjs`） | 全部测试套件 100% 通过、0 失败、0 跳过异常 |
| **Gate 3** | 严格插件清单校验 | `agy plugin validate --strict .` | 退出码 `0`，`findings` 中 0 error、0 warning |
| **Gate 4** | 发布包构建与解压复验 | `npm run package` -> 校验 `.sha256` -> 解压至临时目录并执行 `agy plugin validate --strict <extracted>` | ZIP 完整、可执行权限 `0755` 保留、SHA-256 匹配、解压目录严格校验 0 error / 0 warning |
| **Gate 5** | 真实数据只读冒烟 | `agy-ctx doctor`、`context`、`usage`、`cache` 对本地数据目录执行 | 全部命令退出 `0`，宿主 `.db`/`-wal`/`-shm` 的 `size` 与 `mtimeMs` 前后零变化 |
| **Gate 6** | 隔离 `HOME` 生命周期闭环 | `HOME=$(mktemp -d)` 下执行 `install -> doctor -> uninstall` | 插件与 `settings.json` 备份/写入正确、幂等重装无错、卸载后零残留且原配置完美恢复 |
| **Gate 7** | 仓库卫生与隐私收尾 | `git status` & 无跟踪产物检查 | 无残留 `dist/`、`*.zip`、`*.bak`、临时文件或个人路径/凭证泄漏 |

### 9.2 自动化测试矩阵（全部采用 `tests/fixtures/factory.mjs` 合成数据）

| 测试文件 | 覆盖范围 |
| --- | --- |
| `tests/core-models.test.mjs` | 模型目录、Protobuf 数字枚举映射、`AGY_CLI_AUTO_COMPACT_OVERRIDE` 与预算优先级 |
| `tests/core-reader-sqlite.test.mjs` | Protobuf 线解码、`immutable` / `wal-staged` 读取、`-shm` 滞后重试、复制预算超限、Fork 克隆与 `CHECKPOINT` 解码 |
| `tests/core-reader-transcript.test.mjs` | 增量字节偏移流、`TranscriptCache` 轮转/截断/回退重读、`transcript_full.jsonl` 补全、参数反转义与位置配对 |
| `tests/core-context-compaction-subagents.test.mjs` | 10 维最大余数守恒、Post-Compact 估算、Top Hogs、编辑重置重复读、启动税审计、LangWatch `T*`、10 轮返工 ROI、子代理递归树/环路/深度护栏与 5 类失控告警 |
| `tests/core-cache-forensics.test.mjs` | 11 类根因优先级归因、大文件读与工具集防误报、时间衰减 Logistic MLE 自适应 TTL、8 分桶生存曲线与余温状态 |
| `tests/core-usage-pricing-speed-quota.test.mjs` | 增量账本缓存、90 天归档合并、Fork 排除、52 周分位热力图、11 币种与缓存节省、缓冲刷写过滤 + Tukey IQR、配额探针缓存/退避/过期处理 |
| `tests/cli-commands-doctor.test.mjs` | 全部 11 子命令解析、退出码 `0`/`1`/`2`、双语表格、JSON/CSV/MD 导出、回环校验与 9 项只读 `doctor` |
| `tests/cli-statusline.test.mjs` | Stdin 解析与 PII 零泄漏、3 样式、1–2 行自适应、CJK 宽度零折行、严格 ASCII、`--live` 回退与熔断安全退出 `0` |
| `tests/cli-tui.test.mjs` | 4-Tab 状态机、键位归约、几何边界不变量（精确 `height` 行 / `<=width` 列）、EN/ZH 与 ASCII 切换、`--once` 与 TTY 恢复 |
| `tests/sidecar-api.test.mjs` | `sidecar-sdk` / `sidecar-http` / `standalone` 三模式、全部 REST/SSE 端点、安全头、路径穿越拦截、UI Token 恒定时间鉴权与 `~` 路径脱敏 |
| `tests/hooks.test.mjs` | 默认关闭行为、`AGY_CTX_HOOKS_ENABLED` 覆盖、`PreInvocation` 滞回防抖、`PreToolUse` 编辑重置与严格 protojson schema、fail-open 退出 `0` |
| `tests/plugin-invariants.test.mjs` | 静态不变量门禁、跨平台安装/卸载/备份还原、幂等性与零依赖 ZIP 打包验证 |

### 9.3 零残留回滚与卸载路径

1. **标准一键卸载**（任选其一，幂等安全，重复执行不报错）：
   - `node scripts/install.mjs uninstall`（或 `agy-ctx uninstall`）
   - POSIX 引导：`./install.sh --uninstall`；Windows PowerShell：`.\install.ps1 -Uninstall`
   - 预览变更可附加 `--dry-run`；仅卸载单模块可传 `--statusline` 或 `--plugin`。
2. **精确还原机制（`scripts/install.mjs`）**：
   - 删除 `~/.gemini/config/plugins/agy-ctx` 符号链接或复制目录；
   - 读取 `~/.gemini/antigravity-cli/.agy-ctx-install.json`（缺失时自动回退读取 `settings.json.agy-ctx.bak`）：若安装前用户已有 `statusLine`，原样恢复；若安装前无 `statusLine`，仅删除该键（且当 `settings.json` 由 `agy-ctx` 新建且删键后为空对象时一并删除该文件）；
   - 默认清理 `settings.json.agy-ctx.bak`（传 `--keep-backup` 可保留）、删除 `.agy-ctx-install.json`，并移除空的 `.agy-ctx-cache` 目录。
3. **Hook 紧急熔断**：若已手动启用护栏且需即时停用，无需卸载即可设置环境变量 `AGY_CTX_HOOKS_ENABLED=0`，或将 `hooks.json` 对应项改回 `"enabled": false`。

---

## 10. Phase 2 扩展锚点

当前核心接口已预留向后兼容的参数插槽，Phase 2 演进无需破坏现有 L0–L3 函数签名：

1. **用户自定义定价与 TTL 配置文件**：在 `~/.gemini/antigravity-cli/agy-ctx.config.json`（或 `$PLUGIN_DATA/config.json`）支持声明自定义模型单价、FX 汇率与分模型 TTL 覆盖，直接注入现有 `pricing.mjs` 的 `customOverrides` / `customRates` 与 `cache-forensics.mjs` 的 `ttlOverridesMs`。
2. **可选只读 MCP Server 暴露**：在插件目录新增可选 `mcp_config.json`，将 `loadSessionSnapshot`、`buildUsageLedger`、`auditStartupTax` 包装为严格只读（`readOnlyHint: true`）MCP 工具，供外部 Agent 无需 Shell 直接按需拉取结构化遥测。
3. **跨主机加密账本导入/导出**：基于 Node.js 内置 `node:crypto`（`scrypt` 密钥派生 + `AES-256-GCM` 认证加密）封装已脱敏的 `archive-90d.json` 与账本快照，支持个人多设备间安全合并历史 Token 消费与 52 周热力图。
4. **本地模型目录动态同步**：提供可选的 `agy-ctx models sync` 命令，解析本地 `agy models --json` 输出并写入本地增量覆盖缓存，自动补充未来新发布的模型别名、数字枚举与上下文上限，免发版适配新模型。
