# CHANGELOG — dsh-auto-approve

## 0.2.1 — 2026-11-13

- 新增「收下前 lint」（取经 `approval-to-rule` 的下一步，对齐 codex 的规则校验）：`lib/drafts.js` 导出纯函数 `lintDraft`——被内置红线或已有 deny 规则先拦下的草稿报 **error**（收下也不生效，`auto_approve_accept` 直接拒收）；已有同规则 / 已有 allow 规则覆盖该调用报 **warning**（照收但提示）。
- `auto_approve_drafts` 每条草稿新增 `issues`；`auto_approve_accept` 返回 `issues`，lint 不过时不写文件。
- 删掉 `tools.js` 里与 lint 重复的 `deriveCheck`（判据只留一份）。
- 测试：26 → 27 项（干净草稿 / 红线遮住 / 重复 / 多余四类断言）。

## 0.2.0 — 2026-11-13

- 大改（陛下「不要屎山，宁做大改」）：929 行入口拆成装配层 + 6 个 lib 模块（rules / builtins / policy / drafts / observer / tools）；`index.js` 292 行、只装配。
- 新增「批准 → 规则草稿」：只读观察 `session/event`（`tool/call` + `approval/asked` + `approval/decided`），从人真的批准过的那次调用提炼窄规则候选（命令前缀 / 精确路径）；`auto_approve_drafts` 列 / 丢，`auto_approve_accept` 收下（原子写 + 备份、坏 JSON 拒写、`dryRun` 预演）。不自动接受、不自动放行。
- 新增规则档位 `tier`（1–5）与 `priority`：合成顺序 = 严重度 → 档位 → priority → 文件顺序；不写 tier 的旧规则行为不变。
- `auto_approve_status` 新增 `draftsEnabled` / `draftCount` / `tierRules` 字段；四个工具（check / status / drafts / accept）。
- 测试：21 项 → 26 项（档位、草稿派生 / 自检 / 去重 / 过期、规则追加、观察器、端到端批准→收下→放行）。
- 行为保持：v0.1 的 21 项旧测试全绿（规则解析 / 优先级 / 7 条红线不误伤 / fail-safe / 分类器接口）。
## 0.1.2 — 2026-11-02

- 修复（扫描 #1 #2 收尾）：两条凭据/`.ssh` 红线维持「写动词 + 目标」成对判定；补回归样本：`git log -- .credentials.yaml`、`echo 'see .credentials'`、`Select-String 'ssh|credentials'` 放行，`Set-Content` 写 `.ssh` 拒绝。
- 修复（扫描 #4）：用户规则未写 `fields` 时默认只看命令/路径字段，不再对整段参数 JSON 匹配；显式 `fields: ["content"]` / `["*"]` 才扩大范围（写文档正文提到规则关键词不再误命中）。
- 修复（扫描 #3）：规则文件 >64KB / 读失败整份忽略时，`lastError` + `status.errors` 可见（不静默 fail-open），补端到端断言。
- 备注：本片只跑单测（`node _selftest/tests/auto-approve.test.mjs`），未做真机工具调用。

## 0.1.1 — 2026-10-30

- 修复：干跑/诊断工具（`auto_approve_check` / `auto_approve_status`）自身也会被策略判断，导致无法用它调试危险规则；改为豁免，真实工具仍照拦，并补第 19 项测试。
- 真机验证：参数含危险命令的调用被插件拒绝（中文人话理由）；豁免后干跑可正常返回 deny 判定。

## 0.1.0 — 2026-10-30

- 首版：在 `tools/pre-execute` 上做确定性规则代审（allow / ask / deny + 5 条内置红线 + fail-safe 不干预），`auto_approve_check` 干跑、`auto_approve_status` 诊断。
