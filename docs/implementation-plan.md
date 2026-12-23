# Orca Insighter 施工计划（Implementation Plan）

> **版本**：v0.2（Aligned · 已确认基线）  
> **对应需求**：[prd.md](file:///Users/jsonny/workspace/orca-insighter/docs/prd.md)  
> **仓库路径**：`/Users/jsonny/workspace/orca-insighter`（Manifest `id: "insighter"`）  
> **本机基线**：Orca CLI `1.4.320`（`engines.orca: ">=1.4.291"`），macOS · MVP：**Codex / Agy / Pi**

---

## 1. 总体策略与工程原则

1. **门禁先行**：先跑通 **Phase 0（G1–G6 核心技术验证）** 并沉淀结论与降级决策，再正式编写业务 UI 与采集器。
2. **分阶段小步交付**：`Phase 0 验证 → Phase 1 底座 + Overview → Phase 2 Tree + Timeline → Phase 3 Requests + 空间 + 导出 → Phase 4 bodapi Preset（可选）`（MVP 仅覆盖 Codex / Agy / Pi 三端）。
3. **分层隔离**：
   - **Worker 负责重活**：CLI 调用、流式解析、增量缓存、关联计算、聚合排序分页。
   - **Panel 负责轻渲染**：仅消费 `src/protocol.ts` 定义的强类型分页 DTO，预留未来外接主编辑区 `customEditor` 宽屏壳的能力。
   - **Parser 独立容错**：每个 Agent 一个文件，缺字段降级 `—`，不拖垮其他端。
4. **内存与 IPC 纪律**：从 Day 1 实现流式按行读取与 `mtime` / `byte offset` 增量索引；所有 `plugin.request` 响应严控在 `<< 1 MiB`。
5. **脚手架特别注意**：`orca plugin create <dir>` 仅允许写入空目录（仅允许 `.git`）。由于仓库根已存在 `docs/`，**Phase 1 不直接对仓库根运行 `orca plugin create .`**，而是采用以下二选一方式：
   - 直接按第 2.2 节骨架创建 `orca-plugin.json`、`package.json`、`tsconfig.json`、`src/`，然后运行 `orca plugin types .` 生成 `.orca/types/`；
   - 或在临时目录执行 `orca plugin create <tmp> --template worker-panel`，提取参考文件合并后删除临时目录。

---

## 2. 目标仓库结构与 Manifest 骨架

### 2.1 目标目录结构
```text
orca-insighter/
├── docs/
│   ├── prd.md                       # 需求规格说明书（本文档对应 PRD）
│   ├── implementation-plan.md       # 本文档：分阶段施工计划
│   └── phase0-findings.md           # Phase 0：G1–G6 实测报告与降级结论
├── orca-plugin.json                 # manifestVersion: 2, execution: "trusted-worker"
├── package.json
├── tsconfig.json                    # extends ./.orca/types/tsconfig.json
├── src/
│   ├── protocol.ts                  # Panel <-> Worker 强类型通信契约
│   ├── domain/
│   │   ├── model.ts                 # 统一实体与边定义
│   │   ├── join.ts                  # 三层硬关联 + 历史回溯引擎
│   │   ├── pricing.ts               # 内置离线单价快照 + overrides 合并
│   │   └── metrics.ts               # Tokens / 3 口径时间 / 空间指标聚合
│   ├── worker/
│   │   ├── index.ts                 # export default function activate(orca)
│   │   ├── collectors/
│   │   │   ├── orca-cli.ts          # run-show --id / task-list / worker-list(page+projection) / worker-show / dispatch-show / gate-list
│   │   │   └── parsers/
│   │   │       ├── codex.ts
│   │   │       ├── pi.ts
│   │   │       └── agy.ts           # Future optional: claude.ts / opencode.ts
│   │   ├── store/
│   │   │   └── index-store.ts       # mtime + byte offset 增量索引缓存
│   │   └── presets/
│   │       ├── default.ts
│   │       └── bodapi.ts            # Phase 4（可选）：Wave/Role/Ticket/复盘指标
│   └── panel/
│       ├── index.html
│       ├── app.ts
│       └── views/                   # overview / tree / timeline / requests / drawer
├── scripts/
│   └── verify-spike.mjs             # Phase 0 门禁验证脚本
└── test/
    └── fixtures/                    # 脱敏样本（严禁提交真实对话正文）
```

### 2.2 `orca-plugin.json` 目标骨架（Phase 1 落盘）
> Manifest `id` 已确认使用 `"insighter"`（不以 `orca-` 开头；不写已废弃的 `publisher`）。

```json
{
  "manifestVersion": 2,
  "id": "insighter",
  "name": "Orchestration & Usage Insight",
  "version": "0.1.0",
  "description": "Multi-agent orchestration tree, timeline, and per-request usage insights.",
  "execution": "trusted-worker",
  "engines": {
    "orca": ">=1.4.291"
  },
  "main": "src/worker/index.ts",
  "capabilities": [
    { "kind": "workspace:read" },
    { "kind": "agent:read" },
    { "kind": "storage:own" },
    { "kind": "settings:own" }
  ],
  "contributes": {
    "panels": [
      {
        "id": "insight",
        "title": "Insight",
        "icon": "activity",
        "ui": "html",
        "entry": "src/panel/index.html",
        "whenHidden": "keep"
      }
    ],
    "events": [
      { "on": "agent.status.changed" },
      { "on": "workspace.created" },
      { "on": "workspace.removed" },
      { "on": "workspace.changed" }
    ],
    "hooks": [
      { "event": "agent.launch.before", "onError": "pass" },
      { "event": "agent.prompt.before", "onError": "pass" }
    ],
    "statusBarItems": [
      {
        "id": "summary",
        "text": "Insight",
        "icon": "gauge",
        "alignment": "right",
        "command": "open-panel"
      }
    ],
    "commands": [
      {
        "id": "open-panel",
        "title": "Open Orchestration & Usage Insight"
      }
    ],
    "settings": [
      {
        "key": "historyDays",
        "title": "Default history window (days)",
        "type": "integer",
        "default": 14,
        "minimum": 1,
        "maximum": 365
      },
      {
        "key": "pricingOverridesJson",
        "title": "Model pricing overrides (JSON)",
        "type": "string",
        "default": "{}",
        "multiline": true
      }
    ]
  }
}
```

---

## 3. 分阶段施工路线

### Phase 0：核心技术验证门禁（预计 1–2 天 · 不写正式 UI）

- **交付物**：
  - `scripts/verify-spike.mjs`（必要时配最小临时 dev 探针插件实测 worker 内 CLI / Hook 行为，测完清理或隔离）
  - `docs/phase0-findings.md`（逐项记录 G1–G6 实测数据、结论与降级决定）
  - `test/fixtures/` 首批脱敏样本（覆盖 Codex / Pi / Agy 及必要 Orca JSON 结构）

| 门禁 | 验证内容与步骤 | 量化通过标准 | 失败降级方案 |
| --- | --- | --- | --- |
| **G1 · Worker 调 CLI** | 在 `trusted-worker` 中执行 `orca orchestration run-list` / `run-show --id` / `task-list` / `worker-list --full`（按 `result.page.nextCursor` 翻页）/ `worker-show` / `dispatch-show --task` / `gate-list`（`--json`）；验证 `brief` 外部权限边界 | 单页耗时 `< 1s`，无沙箱拦截，能完整翻页拉取全部 Dispatch（307+ 条） | 显式读取 `ORCA_CLI_COMMAND`，增加定时缓存 + 手动刷新入口 |
| **G2 · 编排树重建** | 选取 2–3 个真实历史 Run 检查 `task-list`、`dispatch-show`（`assignee_orca_session_id` / `creator_orca_session_id` / `follow_up_of_dispatch_id` / `retry_of_dispatch_id` / `depth`）、`worker-show`、`gate-list`；并校验 `task-create` / `worker-start` 原生 DAG 参数 | 明确历史可还原程度及新标准 Run 参数路径 | 历史 Run 退化为 `Run → Task → Dispatch(followUpOf/creator_orca_session_id)` 分组 |
| **G3 · `Dispatch ↔ Session` 关联** | 实测历史任务通过 `assignee_orca_session_id` 与 `workspace + 时间窗` 回溯，并用 `dev hook` / `dev emit` 探针验证 Hook 绑定链路 | 新任务 `exact` 关联率 `>= 90%`；历史明确区分 `inferred` / `unlinked` | 历史阶段仅按 `workspace + 时间窗` 挂在 Task 旁，不强绑单条 Dispatch |
| **G4 · `structworker` Hook 覆盖性** | 在 `trusted-worker` 探针插件实测 `agent.launch.before`、`agent.prompt.before`、`agent.status.changed` 载荷与耗时，并盘点 `ORCA_AGENT_SESSION_ID` / `ANTIGRAVITY_APP_DATA_DIR` / `conversation_summaries.db` | 明确哪些字段可用、哪些需在真实 `structworker` 运行期复核 | 缺失部分依靠 `dispatch-show.assignee_orca_session_id` + `--spec` 首行 `<!-- meta: ... -->` + `ANTIGRAVITY_APP_DATA_DIR` 兜底 |
| **G5 · 三端 Parser 数值核对** | 流式核对 Codex（`last_token_usage` 去重与 `cached_input_tokens` 包含关系）、Pi（`usage.cost` 对象与 `cacheRead`/`cacheWrite` 方程）、Agy（仅 `transcript.jsonl` + `invoke_subagent` + `conversation_summaries.db`），并与 Orca `agent.listSessions` 交叉核对 | 无双算、归一化命中率公式自洽；明确与 `agent.listSessions` 差异来源 | 字段缺失或非公开格式变化时降级为 `—` |
| **G6 · 内存与响应体积** | 用本机真实历史日志（`historyDays = 14`）跑冷启动流式全量 + 二次增量扫描，统计 RSS 峰值、耗时与典型 DTO JSON 字节数 | 冷启动稳态内存 `< 250 MB`，单页请求 JSON 远低于 `1 MiB` | 收紧默认回溯窗口（如 `7d`）并拆分按 Run 懒加载的索引分片 |

- **退出闸门**：`docs/phase0-findings.md` 中 G1–G6 全部完成实测并给出明确的「通过 / 降级」结论，方可启动 Phase 1。

---

### Phase 1：插件底座 + 三端核心采集 + `Overview` & `StatusBarItem`

- **任务拆解**：
  1. 初始化 `orca-plugin.json`、`package.json`、`tsconfig.json`，执行 `orca plugin types .` 生成 `.orca/types/`（注意不要提交 `.orca/` 和 `node_modules/`）。
  2. 编写 `src/protocol.ts` 与 `src/domain/model.ts`（锁定核心实体与 Panel ↔ Worker 分页/筛选契约）。
  3. 实现 `src/worker/store/index-store.ts`（基于文件 `mtime` + `byte offset` 的流式增量索引与缓存持久化，支持 `historyDays` 窗口裁剪）。
  4. 实现 MVP 3 端独立 Parser：`codex.ts`、`pi.ts`、`agy.ts`，基于 Phase 0 脱敏 `test/fixtures/` 编写单元测试（重点验证流式读取、Codex 去重防双算、缺字段降级、子代理线索提取）。
  5. 实现 `src/domain/pricing.ts`（内置离线模型单价快照 JSON + `pricingOverridesJson` 合并覆盖）与 `src/domain/metrics.ts`（Tokens / Cache 命中率 / 费用来源标记 / 基础时间口径聚合）。
  6. 实现 `src/worker/index.ts` 与 `StatusBarItem` 更新逻辑。
  7. 实现 `src/panel/` 基础框架（顶部常驻筛选栏）+ `Overview` Tab（3 张 KPI 卡 + `By Agent / Model / Worktree / Session` 水平条形排行）。
- **验收命令与出口标准**：
  - `orca plugin validate .`：0 错误。
  - `orca plugin test .`：全部 Parser 与指标单测通过。
  - `orca plugin check .`：静态校验通过。
  - `orca plugin dev load . --approve` + `orca plugin dev request`：验证 `Overview` 摘要 DTO 正确且远低于 `1 MiB`，数值与 Phase 0 G5 样本一致。
  - `orca plugin open` + `orca plugin shot`：人工视觉核验 `320–460px` 窄屏无横向溢出、排版可读。

---

### Phase 2：编排采集 + 三层硬关联 + `Tree` / `Timeline` & 底部详情抽屉

- **任务拆解**：
  1. 实现 `src/worker/collectors/orca-cli.ts`：`run-list` / `run-show --id` / `task-list --run --full` / `worker-list --full`（按 `result.page.nextCursor` 自动翻页并读取 `projection`） / `worker-show` / `dispatch-show --task`（提取 `assignee_orca_session_id` / `creator_orca_session_id` / `retry_of_dispatch_id` / `follow_up_of_dispatch_id`） / `gate-list --run`（决策门阻塞归因），并带轻量内存缓存与超时保护。
  2. 在 `src/worker/index.ts` 接入只读 Hook 与事件监听：
     - `agent.launch.before`（可选注入 `ORCA_INSIGHT_TRACE_ID`，`onError: "pass"`）。
     - `agent.prompt.before`（提取派工 preamble 中的 `runId`/`taskId`/`dispatchId` 与 `terminalId` 映射，`< 2s` 返回，`onError: "pass"`）。
     - `agent.status.changed`（绑定 `terminalId ↔ sessionId`，记录状态切换时间线用于切分 `Active` vs `Wait/Blocked`）。
  3. 实现 `src/domain/join.ts`：按「第 1 层 Hook/env & `assignee_orca_session_id` → 第 3 层 `task-list.spec` / transcript `--spec` meta → 历史 `workspace + 时间窗` 弱匹配」顺序产出关联关系与置信度（`exact` / `inferred` / `unlinked`），合并 Agent 内部子会话树（Codex `forked_from_id`、Pi `parentId`/`parentSession`、Agy `invoke_subagent`）。
  4. 实现 `Tree` Tab：可折叠缩进树、返修徽标 `↻N`、3 要素紧凑行、置信度小点。
  5. 实现 `Timeline` Tab：纵向泳道（按 Tree 或 Agent/Worktree 分组）、相对时间轴与缩放（`全 Run` / `当前 Task` / `1h`）、Active vs Wait/Blocked 着色、`--deps` 与 `followUpOf` 虚线连接、窄屏缩略条 + tooltip。
  6. 实现底部详情抽屉组件，打通 `Tree` / `Timeline` 点击详情与置信度来源展示。
- **验收命令与出口标准**：
  - 使用 `orca plugin dev hook` 与 `orca plugin dev emit` 模拟并验证 Hook 与事件绑定链（确认只读、不改输入、异常时放行）。
  - 使用 1 个标准参数测试 Run + 2 个真实历史 Run 验证 DAG 边、`followUpOf`/`--retry-of` 返修链与 `exact` / `inferred` / `unlinked` 三态标记。
  - `orca plugin test .`、`orca plugin validate .`、`orca plugin check .` 全部通过；`orca plugin shot` 复验 `Tree` / `Timeline` / 抽屉窄屏视觉表现。

---

### Phase 3：`Requests` 逐请求明细 + 空间指标补全 + 导出

- **任务拆解**：
  1. 实现 `Requests` Tab：双行卡片列表、游标分页（默认 `50 条/页`），支持按 `时间` / `高消耗 Top` / `Context 突增` 排序筛选。
  2. 打通双向联动：`Tree` 节点 → 抽屉 → 一键带过滤跳 `Requests`；`Requests` 卡片 → 展开元数据/子代理 → 一键跳回 `Tree` 节点。
  3. 补全空间指标：Context 占用峰值与膨胀曲线、Transcript + `brain/` 字节数统计、按需 `git diff --stat`、用户手动触发的目录磁盘统计（严禁高频扫 `node_modules`）。
  4. 实现 `files.saveAs` 快照导出功能（导出当前筛选范围的脱敏聚合/明细 JSON）。
  *(Future Optional Providers：Claude Code 与 OpenCode Parser 可在后续阶段按需独立接入，不影响 MVP 主流程。)*
- **验收命令与出口标准**：
  - 单测覆盖分页边界（空结果、首页、末页、游标失效）与响应体体积断言（单页 `<< 1 MiB`）。
  - 复测冷/热启动内存（稳态 `< 250 MB`）。
  - `orca plugin validate .` / `test` / `check` / `shot` 全部通过。

---

### Phase 4（可选）：`bodapi` Preset 与使用侧轻规范配合

- **插件侧**：新增 `src/worker/presets/bodapi.ts`
  - 解析标题规范 `[W<wave>][#<issue>][<Role>(-R<round>)?]` 与 `<!-- meta: ... -->` / `<!-- bodapi-implement -->` 标识。
  - 输出 Wave 复盘卡片：返修轮次、独审/增审次数、等待占比、`Role × Agent × Model` 成本对比。
  - 目标：可自动量化 `bodapi` 流程复盘所需的观察指标。
- **使用侧配合（外部 `bodapi` 仓库，本仓库不直接修改）**：
  - 在 `.agents/skills/bodapi-implement/SKILL.md` 的「指定 Orca 时」小节补充 3 条轻规范：
    1. 显式 `run-create --objective "..."` 与根 Task。
    2. `worker-start` / `task-create` 统一传 `--run`、`--parent`、`--deps`（如有）、`--task-title`、`--from`，失败重派传 `--retry-of`（同作者返修继续走 `orchestration send --to dispatch:<id>`）。
    3. `--spec` 首行附加 `<!-- meta: {"wave":...,"issue":...,"ticket":...,"role":"...","round":...} -->`。
  - 试跑 1–2 波后，若 Agent 仍偶发漏传原生参数，再评估是否补极薄 wrapper；前期保持零 wrapper。

---

## 4. 开发自检命令闭环速查

```bash
# 类型生成与离线校验
orca plugin types .
orca plugin validate .

# 测试与静态/渲染检查
orca plugin test .
orca plugin check .

# 本地加载、调试与截图验收
orca plugin dev load . --approve
orca plugin dev request ...
orca plugin dev emit ...
orca plugin dev hook ...
orca plugin open ...
orca plugin shot ...
```

---

## 5. 后续演进触发条件

- 当日常使用明确感到 `320–460px` 右侧边栏不足以展示超深编排树或长 Timeline 时，再新增主编辑区 `customEditor` 宽屏 Tab 壳，直接复用 `src/panel/views/` 与 `src/protocol.ts`。
