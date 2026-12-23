# Phase 0 核心验证门禁报告（G1–G6 Findings）

> **日期**：2026-12-23  
> **环境**：Orca `1.4.320` · Host Node `v26.15.0` · Worker Node **`v24.23.0`** · macOS  
> **MVP 范围**：Codex / Antigravity（`agy`）/ Pi（Manifest `id: "insighter"`，`historyDays: 14`）  
> **复现脚本**：[verify-spike.mjs](file:///Users/jsonny/workspace/orca-insighter/scripts/verify-spike.mjs)  
> **脱敏样本**：`test/fixtures/`（已通过个人路径与业务词脱敏核查）

---

## 1. 门禁结论总览（G1–G6）

| 门禁 | 结论 | 核心实测数据 | 关键工程决策（流入 Phase 1–2） |
| --- | --- | --- | --- |
| **G1 · Worker 调 CLI** | **PASS** | `trusted-worker` 内直调 `orca` 成功：`run-list` `112.9ms`，`worker-list` 单页 `102.4ms`（`avg 110.3ms / max 114.7ms`，4 页拉全 `307` 条）；`run-show --id` / `task-list` / `worker-show` / `dispatch-show` / `gate-list` 均 `114–148ms`；外部 `brief` 返回 `forbidden` | CLI 默认用 `process.env.ORCA_CLI_COMMAND \|\| 'orca'`（worker `PATH` 不含 `/Applications/Orca.app/.../bin` 但可直调）；翻页读 `result.page.nextCursor`；禁用 `brief` 作全局采集 |
| **G2 · 编排树重建** | **PASS（历史条件降级）** | 3 个历史 Run（`run_0c36e5c6939d` / `run_0bcfc63113c3` / `run_1afde158cf5e`，共 `126` 任务）：`parent_id` = `0`、`deps` = `0`、`spec` meta = `0`；但 `dispatch-show` 100% 返回 `assignee_orca_session_id` / `creator_orca_session_id`，且返修链 **`follow_up_of_dispatch_id` 达 `54/126`**、`retry_of_dispatch_id` 为 `2/126`；`worker-show` 抽样 10 条中均含 `5` 条 follow-up | 历史 Run 稳定还原 `Run → Task → Dispatch(followUpOf / retry_of_dispatch_id)`；新 Run 遵循原生 `--parent`/`--deps`/`--retry-of`（`reset` 仅支持全局 `--all/--tasks/--messages`，故未向线上状态写入测试脏数据，已在 `--help` 核实全部 DAG 参数） |
| **G3 · `Dispatch ↔ Session` 关联** | **PASS（远超预期）** | 仅对 307 条历史 Worker 跑 `dispatch-show`（仅覆盖 3 个 Run 的 126 任务）+ `agy-sessions` 哈希反查 + `workspace + 时间窗` 回溯，即实现 **`exact: 68`（全靠 Agy `sha256_32` 硬匹配）、`inferred: 212`、`unlinked: 27`（仅 8.8%）**；探针 `dev hook`/`dev emit` 全部毫秒级送达 | Phase 2 将 `sha256(assignee_orca_session_id).slice(0, 32)` 纳入 **Agy 第 1 层无 Hook 硬关联**；Codex/Pi 通过 Hook + `workspace/时间窗` 与 `agent.status.changed.sessionId` 补齐 |
| **G4 · `structworker` Hook 覆盖性** | **PASS（模拟验证）** | 探针确认 `agent.launch.before`（`0ms`）、`agent.prompt.before`（`0.01ms`）、`agent.status.changed`（含 `sessionId`/`paneKey`/`terminalId`/`state`/`worktreeId`）均可送达 `trusted-worker`；历史 307 条 Worker 中 `131` 为 `structworker_*`、`122` 为终端 handle、`54` 为 `null` | 真实 `structworker` 启动期载荷待 Phase 2 首次标准 Run 实测复核；即使缺失 Hook，Agy 仍可通过 `sha256_32` + `conversation_summaries.db` 硬关联，Codex/Pi 可通过 `task-list.spec` meta 与时间窗兜底 |
| **G5 · 三端 Parser 数值核对** | **PASS** | 全部 **0 解析错误**（Codex `255` 文件 / Pi `89` 文件 / Agy `310` 文件），且三端 Token 包含关系 100% 厘清（见第 2 节）；`agent.listSessions` 交叉核对发现其对 `antigravity` 全部返回 `totalTokens: 0`（64 会话 / 841 消息） | 严格采用实测归一化方程；本地流式 JSONL 直读是必须方案，不可依赖 `agent.listSessions` 汇总 |
| **G6 · 内存与响应体积** | **PASS** | 14 天窗口共 `654` 文件 / **`987.8 MB`**：冷启动流式扫描 **`2.42s`**、峰值 RSS **`199.9 MB`**（`< 250 MB`）、峰值堆 **`57.4 MB`**；热 `mtime+size` 命中 **`2.4ms`**（651/654 命中，3 个活跃文件实时变动）；IPC 负载：Overview `15.3 KB` / Tree `19.5 KB` / Requests(50 条) `17.7 KB` | 完全满足性能与 IPC 红线（均比 `1 MiB` 上限小 **50 倍以上**） |

---

## 2. 重大技术发现（直接指导 Phase 1–2 实现）

### 2.1 Agy 历史硬关联与内部子会话树（重大突破）
- **目录哈希公式**：`~/Library/Application Support/orca/agy-sessions/<hash>/` 中的 32 位十六进制 `<hash>` 已实测验证为：
  ```text
  sha256(dispatch_show.assignee_orca_session_id).slice(0, 32)
  ```
  无需任何 Hook 即可对历史 Agy Dispatch 实现 **100% `exact` 硬关联**。
- **`conversation_summaries.db` 表结构**：每个 `<hash>` 目录下存在只读 SQLite 文件 `conversation_summaries.db`，表 `conversation_summaries` 包含关键列：
  `conversation_id`, `title`, `step_count`, `last_modified_time`, `workspace_uris`, `status`, `source`, `project_id`, `agent_name`, **`parent_conversation_id`**, **`nesting_depth`**, `app_data_dir`, `group_id`。
  这同时补齐了 Agy 的**工作区归属**和**精确子代理父子树**（与 `transcript.jsonl` 内 `invoke_subagent` 互补）。
- *Worker Node v24.23.0 注意事项*：宿主 CLI 为 Node `v26.15.0`，但插件 `trusted-worker` 运行在 **`v24.23.0`**。Phase 1 若在 worker 内读取 `conversation_summaries.db`，需先验证 `node:sqlite` 在 `v24.23.0` 是否免 flag 可用（不可用则降级调系统 `sqlite3 -readonly -json`）。
- *文件匹配红线*：`agy-sessions` 与 `~/.gemini/antigravity/brain` 下同时存在 `transcript.jsonl` 和 `transcript_full.jsonl`，Parser 必须严格匹配 basename `transcript.jsonl`（避免体积暴涨与重复计入）。

### 2.2 三端 Token 归一化与防双算实测方程

| Provider | 原始字段包含关系（实测） | 归一化 `uncachedInputTokens` | 归一化 `cacheReadTokens` | 归一化 `totalTokens` | 异常/去重实测 |
| --- | --- | --- | --- | --- | --- |
| **Codex** | `input_tokens` **包含** `cached_input_tokens`（18,897 事件 `0` 违例）；`last_usage_includes_reasoning` 同时存在 `true`（7,931）与 `false`（10,966） | `input_tokens - cached_input_tokens` | `cached_input_tokens` | `input_tokens + output_tokens`（51 条有 `total_tokens` 轻微偏差，优先按差分校验） | **关键**：`27/255` 文件累加 `last_token_usage` 与最终 `total_token_usage` 不一致（比值 `0.88`，共 `89` 条连续重复事件）；而对 `total_token_usage` 做**单调差分**达成 **`0/255` 误差（delta = 0）**！ |
| **Pi** | `input` **排除** `cacheRead` 与 `cacheWrite`（`3,686/3,686` 严格满足 `input + output + cacheRead + cacheWrite === totalTokens`） | `input` | `cacheRead`（另有 `cacheWrite`） | `totalTokens` | `3,797/3,797` 条均自带 `durationMs` 与 **`usage.cost` 对象**（`{ input, output, cacheRead, cacheWrite, total, totalFromProvider }`，本机样本 `totalFromProvider` 全为 `false`，属 Pi 本地单价表估算，累计 `$7.55`） |
| **Agy** | `input_tokens` **排除** `cache_read_tokens`（`20,568/20,642` 条 `cache_read_tokens > input_tokens`） | `input_tokens` | `cache_read_tokens` | `input_tokens + cache_read_tokens + output_tokens` | `invoke_subagent` 出现 `32` 次，参数键为 `Prompt` / `Role` / `TypeName` / `Model` / `Workspace`；无单步耗时，需相邻步时间差估算 |

> **Codex 特别提醒**：Phase 1 实现 `codex.ts` 时，必须**以 `total_token_usage` 单调差分作为主账本口径**（遇负数视为 session reset 重新基线），仅在缺少 `total_token_usage` 时回退 `last_token_usage`。

### 2.3 Orca `1.4.320` CLI 与 Host API 实测修正
1. **`run-show`** 参数是 `--id <run_id>`，不是 `--run`。
2. **`worker-list --full`** 分页信息在 **`result.page`**（`limit`, `total`, `hasMore`, `nextCursor`），不是顶层 `nextCursor`；`projection.provider` 在历史 307 条中仅 **2 条非空**（305 条 `unknown`），但 `projection.workspace.id` **307/307 全非空**。
3. **`dispatch-show --task <task_id>`** 返回关键硬键：`assignee_orca_session_id`、`creator_orca_session_id`、`assignee_pane_key`、`process_incarnation`、`retry_of_dispatch_id`、`follow_up_of_dispatch_id`、`depth`、`dispatched_at`、`completed_at`。
4. **`brief --dispatch <id>`** 外部调用返回 `forbidden`（仅限所属 caller/Run），从全局采集链路移除。
5. **Plugin API 签名（来自 `orca plugin types` 实测）**：
   - Worker 入口必须是 `export default function activate(orca: OrcaWorkerApi)`。
   - Hook 放行必须返回 **`next(event)`**（符号品牌化 `HookContinue`），不是 `{ kind: 'continue', event }`。
   - `orca.host.call('agent.listSessions', { limit: 200 })` 可用，但**对 Antigravity 全报 `totalTokens: 0`**，且不含 cache 分项与逐请求明细，仅适合做辅助交叉校验。
   - 临时探针 `local.insighter-phase0-probe` 已通过 `orca plugin dev unload` 彻底卸载，并校验 `probe_remaining: 0`。

### 2.4 文件规模与剪枝要点
- **Codex**：255 文件，全部在 14 天内，单文件最高 ~50 MB → 必须流式按行读取。
- **Pi**：共 `5,070` 文件，14 天内仅 `89` 文件 → 必须先 `stat.mtimeMs` 剪枝再打开文件。
- **Agy**：Orca 端 `104`（14 天内 `103`），Gemini 端 `348`（14 天内 `207`）→ 严格只读 `transcript.jsonl`。

---

## 3. Phase 0 退出闸门判定

- **判定结论：PASS · 允许进入 Phase 1**（插件底座 + Codex / Pi / Agy 三端核心解析 + `Overview` & `StatusBarItem`）。
- **留待 Phase 2 实测复核的小项**：
  1. 在 `trusted-worker`（Node `v24.23.0`）内实测 `node:sqlite` 读取 `conversation_summaries.db` 的兼容性（否则走 `sqlite3 -readonly -json`）。
  2. 在真实发起的 1 个标准参数 Run（带 `--parent` / `--deps` / `--retry-of`）上复核 `structworker` 实跑期 Hook 载荷与 `exact` 关联率。
