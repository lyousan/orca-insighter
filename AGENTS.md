# orca-insighter 开发与 Agent 导航

**Insighter for Orca** 是运行在 Orca `trusted-worker` 模式下的本地优先多 Agent 可观测性插件（Codex / Antigravity / Pi），自带零依赖 CLI（`bin/orca-insighter.mjs`）与只读 MCP Server（`bin/orca-insighter-mcp.mjs`），Node.js `>= 22.20.0`，无外部 runtime 依赖。

## 仓内结构

- `src/domain/`：指标、归因关联（`join.ts`）、复盘（`retro.ts`）、事件图与模型定义（纯领域层）
- `src/worker/`：各端日志增量解析（`collectors/parsers/`）、SQLite 归档、工作区空间采集与运行时
- `src/panel/`、`src/web/`：Orca 侧栏 HTML 面板与本地 `127.0.0.1` 独立宽屏看板
- `src/cli/`、`src/mcp/`、`bin/`：零依赖 CLI 与 11 个只读 MCP 工具入口
- `skills/orca-insighter/`：对外发布的 Agent Skill（变更公开指标、MCP/CLI 参数或语义边界时须同步更新）
- `test/`：基于 `node:test` 与 `orca plugin test` 的单测与集成夹具

## 验证与预检命令

> 以下全量测试/校验命令由 Implementer / Fixer / 验证 Worker 执行；Coordinator 纯调度器不亲自跑全量验证。

```sh
npm run test       # orca plugin test .（全量测试）
npm run check      # orca plugin check .（插件配置与面板检查）
npm run validate   # orca plugin validate .（manifest 与权限校验）
npm run types      # orca plugin types .（刷新 .orca/types 类型声明）
```

## 关键工程不变量

- **本地优先与隐私边界**：严禁持久化原始对话正文，严禁从面板或采集器发起未授权外网请求；外部仓库/worktree 发现仅限只读本地 Git 查询与有界路径，严禁全盘递归扫描。
- **向后兼容（fail-open）**：历史 SQLite 归档或旧日志缺少新增字段时必须平滑降级（如默认 `0`），不崩溃、不污染既有统计。
- **对外契约同步**：修改 MCP schema、CLI 标志或核心指标口径时，同步更新 `skills/orca-insighter/SKILL.md` 与 `README*.md`。

## jsk 工作流与交付规约

本仓已安装 `lyousan/agent-kit` 的 `.agents/skills/{jsk-spec,jsk-workflow-orca,jsk-pr}`（版本锁见 `skills-lock.json`），AGY 恢复与 Coordinator 硬护栏配置在 `.agents/hooks.json`：

- **环境自检**：`node .agents/skills/jsk-workflow-orca/scripts/hook.mjs doctor`
- **执行快照 / 进度 / 非阻塞暂存**：`node .agents/skills/jsk-workflow-orca/scripts/checkpoint.mjs`
- **变更分布（`/jsk-pr` 与独审）**：`node .agents/skills/jsk-pr/scripts/diff-summary.mjs --base origin/main`（复审追加 `--previous <sha>`）
- **合并门禁**：`node .agents/skills/jsk-pr/scripts/merge-gate.mjs <pr-number>`
- **PR 与合入标准**：
  - 基线分支 `main`；子票 PR 首行写 `Closes #<子票>`（多票 Spec 附 `Part of #<父票>`）。
  - 本仓当前无 `.github/workflows` 远端 CI，合入前必须具备本地 `npm run test`、`npm run check`、`npm run validate` 绿灯证据与独立三轴审查结论，且仅在用户明确授权后执行 `gh pr merge <pr> --match-head-commit <sha>`。

## Agent skills

### Issue tracker

Issues and specs are tracked in GitHub Issues (`lyousan/orca-insighter`, via `gh`). See `docs/agents/issue-tracker.md`.

### Triage labels

Uses the five canonical triage labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.
