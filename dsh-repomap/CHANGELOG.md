# CHANGELOG — dsh-repomap

本文件于 2026-10-31 按「改到谁补谁」的规则建立；当前版本为存量版本，本节为补记。

## v1.1.0 — 2026-11-16

### Changed（排序算法，取经 Aider repo map）
- 文件排序从「符号跨文件被引用次数求和」换成**引用图 PageRank**（`lib/rank.js`，零依赖 power iteration，30–100 次迭代收敛）：referee→definer 边权重 = 标识符乘子 × √提及次数；自引用不计边（与旧口径扣 own 的语义一致）。
- 保留 Aider 的三条标识符启发式（长命名/连字符/驼峰 ×10、下划线开头 ×0.1、同一名字定义者 >5 ×0.1）；不做个人化（无 chat 文件上下文）。
- `repo_map.score` 口径改为「相对重要性 ×1e6 取整」；排序 tiebreak 仍是符号数 → 路径。
- `index.js` 879 → 867 行（排序逻辑迁入 `lib/rank.js`）。

### Verification
- 新增 `_selftest/tests/repomap-rank.test.mjs` 7 组：链式引用下上游核心胜出、反证（旧口径先排 xx_top.js）、标识符乘子、PageRank 质量守恒、确定性、空输入、无符号输入。
- 既有 `repomap.test.mjs` 17 组全过；插件门 51 个测试全绿。
- 真机对比（dsh-创建 87 文件）：前 10 从「工具函数堆」换成「核心检查脚本堆」（8 个新面孔，如 code-quality-check / code-structure-check / config-consistency），更贴合「哪些文件是机制本体」。

## v1.0.4 — 2026-11-03

### Fixed（正确性，来源：`_reports/global-audit-memory-2026-11-03.md` M7）
- **`repo_*` 默认扫描根落到插件进程 cwd（profile 目录）**：声明 `inject: ['tools','workingDirectory']` 后，默认根 = 会话工作目录；拿不到时回退 `config.workspaceDir` → DSH `storages/workspace.json` 最近工作区；都没有则报 `REPO_NO_WORKSPACE`，不再静默扫 profile（那会报「可用 0 个源文件」的假绿）。
- `repo_status` 新增 `rootSource`（`workingDirectory` / `workspaceDir` / `path` / `relative`）与 `warning`（默认根识别到 0 个源文件时提示显式传 `path`）。

### Verification
- `_selftest/tests/repomap.test.mjs` 17 项全过；默认根用例先在 HEAD 上红（0 源文件）再转绿；真机口径模拟 `rootSource=workingDirectory`、`sources=28`。
## v1.0.3 — 2026-11-02

### Fixed
- 超大文件跳过与符号截断在 `block` / render 里明示，不再静默失真——此前 `repo_map` 只给不全的结果，看不出「少了什么」（误报扫描 #50）。

### Verification
- `_selftest/tests/repomap.test.mjs` 补 27 行回归（先红后绿）；README「2026-11-02 升级记录」。

## v1.0.2（补记于 2026-10-31）

### Added
- `repo_map`：按符号被引用热度排序的文件地图，适配字符预算（`maxChars`）。
- `repo_outline`：单文件符号纲要（名称 / 类型 / 行号）。
- `repo_find_symbol`：符号定义定位（文件 / 行 / 类型）。
- 扫描时跳过超大文件并报告，避免把上下文撑爆。

### Verification
- 单测 + 验证门通过；真机：`repo_outline` 对 dsh-memory/index.js 返回 6 个符号及行号。