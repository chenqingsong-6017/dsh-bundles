# RESTORE —— 这套插件怎么装回来

> **冻结于 2026-12-05。本仓是存档，不是活跃开发仓。**
> 停用原因：作者暂时不用 DSH。恢复时机：官方成熟、或需要它的时候。
> 恢复动作：装**本仓最新版**（main 头），不是装某个旧 tag——旧 tag 只是回退点。

---

## 0. 一句话

clone → 每个插件用 `link:` 装进 profile → bundles 数组按顺序排 → 数据落 `D:\AI\dsh-data`。
**顺序里唯一不能错的**：checkpoint → hooks → auto-approve 的相对次序。

---

## 1. 冻结时的环境（口径：2026-12-05 实测）

| 项 | 值 | 证据 |
|---|---|---|
| DSH 应用 | `D:\AI\deepsek harness` | app.asar 209,083,008 字节，mtime 2026-11-18 19:34 |
| 官方版本号 | **未取证** | `_public/README` 记的是 0.2.2-rc.3（2026-11-16 升级），asar 是 11-18 的，之后有没有再升没有证据 |
| profile | `%USERPROFILE%\.dsh\profiles\desktop` | package.json mtime 2026-11-16 22:09 |
| 装配总数 | 44 个 bundle | 官方 14 + 自研 24 + 第三方 6 |
| 数据 | `D:\AI\dsh-data`（1.4 GB） | **不进本仓**，也不在 GitHub |
| Node | v22.23.4 | 自检与测试用它跑的 |
| 源码目录 | 26 个 `dsh-*` | 24 个装进 profile；`dsh-negative-asset`、`dsh-projcache-delta` 未进 bundles（后者是补丁形式，走 `install.mjs`） |

**这四行要现查，别抄**：版本、bundle 数、数据体量都会漂。

---

## 2. 装回来

```bash
# 1) 任意位置 clone（下面用 $REPO 指代）
git clone https://github.com/chenqingsong-6017/dsh-bundles.git "$REPO"

# 2) 数据目录（各插件 cordis.patch.yml 里的 storeDir 默认指向这里）
mkdir -p /d/AI/dsh-data
```

3. 在 `%USERPROFILE%\.dsh\profiles\desktop\package.json` 的 `dependencies` 里，给每个要用的插件加一条：
   ```json
   "@local/dsh-memory": "link:$REPO/dsh-memory"
   ```
   `link:` 后面是**绝对路径**。换机器就换前缀，插件目录名不变。

4. `dsh.profile.bundles` 数组按第 3 节的顺序排。

5. 配置写进**各插件自己的 `cordis.patch.yml`**，不要写进 profile 的 patch（见 3.2）。

6. 重启 DSH，逐个看 `*_status` 工具是否 `enabled + active`。

---

## 3. 装配顺序

### 3.1 必须守的三层（`_selftest/assembly-order.mjs` 会校验）

| 相对顺序 | 插件 | 为什么 |
|---|---|---|
| 第 1 | `@local/dsh-checkpoint` | 唯一「先留底再放行」的层，且无条件 `next()`。排在它前面的任何早停都会让这次调用不留底 → 回滚能力直接丢失 |
| 第 2 | `@local/dsh-hooks` | 硬红线，`onError: deny`。必须在 auto-approve 前，否则 37 条红线根本不会被求值 |
| 第 3 | `@local/dsh-auto-approve` | 策略代审。它的 `allow` 分支要先 `next()` 看下游是否要人工确认，只能排在最后 |

**判的是相对顺序，不是数组下标。** 下标会漂：同一份 README 先后写过 `#5/#26/#28` 和 `#4/#23/#25`。别写死。

### 3.2 profile patch 的坑（踩过，代价是记忆库被换掉）

`cordis.patch.yml` 里的 `- id: xxx` + `config:` 是**整块替换**该插件的 config，**不是深合并**。
2026-11-14 实测：往 profile 加 `id: memory / config: maxRelevant`，把 storeDir / storage / retrieval 一起顶掉 → 记忆库切回默认 JSON 旧库（59 条 vs sqlite 164 条）。

**结论：配置的唯一源是各 bundle 自己的 `cordis.patch.yml`。**

---

## 4. 每个插件靠什么活着（DSH 升级时的对考点）

官方 API 一变，最先坏的就是这几列。升级后按这张表逐个对。

| 插件 | 版本 | 注入的服务 | 订阅的事件 |
|---|---|---|---|
| `dsh-checkpoint` | 1.6.0 | tools, fs | `fs/edit-intent`、`fs/write-intent`、`tools/pre-execute` |
| `dsh-hooks` | 0.1.1 | tools | `tools/pre-execute`、`tools/post-execute`、`agent/created`、`agent/turn-stopping`、`session/created`、`session/disposed` |
| `dsh-auto-approve` | 0.2.1 | tools | `tools/pre-execute`、`session/event` |
| `dsh-memory` | 4.16.2 | tools, systemPrompt, workingDirectory | `agent/turn-stopping` |
| `dsh-path-rules` | 1.1.0 | tools, systemPrompt, workingDirectory | `tools/post-execute` |
| `dsh-staleness-watch` | 0.1.2 | tools | `tools/post-execute` |
| `dsh-subagent-brief` | 0.2.2 | tools | `agent/pre-step` |
| `dsh-eventlog` | 0.1.4 | tools | `session/event` |
| `dsh-notify` | 0.1.3 | tools, subprocess | `session/event` |
| `dsh-skill-usage` | 1.2.1 | tools, skills | `skills/change`、`tools/result` |
| `dsh-archived-purge` | 2.3.0 | webServer, workspaceRegistry, sessions, sessionPersistence, timer, tools | — |
| `dsh-batch-write` | 0.2.0 | tools, workingDirectory | — |
| `dsh-repomap` | 1.1.0 | tools, workingDirectory | — |
| `dsh-usage` / `dsh-updater` / `dsh-butler-tidy` / `dsh-harvest` / `dsh-research` / `dsh-obsidian` / `dsh-skill-forge` / `dsh-system-status` / `dsh-negative-asset` | 见各 package.json | tools（updater 另需 subprocess） | — |
| `dsh-browser-bundle` / `dsh-computer-bundle` / `dsh-reasoning-slider` | 1.1.0 / 1.1.0 / 0.2.0 | tools | — |

> `dsh-browser-bundle` / `dsh-computer-bundle` 基本只是官方包的安装载体，自研部分很少（一句话诊断）。恢复时优先装官方原包。

---

## 5. 已知问题（不掩盖）

### 5.1 四个测试红（2026-12-05 实测：47 过 / 4 红）

| 测试 | 症状 | 根因 | 性质 |
|---|---|---|---|
| `memory.test.mjs` | 索引行 `^- (d1) [env] ` 匹配失败 | `lib/render.js` 改成了两级索引渲染（rich 含日期 / compact 不含），测试断言还是旧的单行格式 | 测试没跟上实现，不是功能坏 |
| `skill-usage.test.mjs` | `directory` 实测 1、断言 4 | 目录 = 现读 `skills.list()` ∪ 账本快照；mock 与实现口径不一致 | **未定**，没查到根因 |
| `system-status.test.mjs` | `ok` 实测 false、断言 true | 它跑 `dsh-创建/_ops/system-health.mjs`，13 行里有 3 行红（L5 配置闸 / 会话沉淀账 / 规则变更闸），插件「不许假绿」的修复正确报了 false | 测试过时；这条红**恰恰证明假绿修复生效** |
| `contracts.test.mjs` | 契约校验 1 项 FAIL | 契约 `layer-icd.json` 登记的产物路径 `D:/AI-date/obsidian/vault` 已不存在 | **外部状态**，与本仓代码无关；修法在私有仓改契约或恢复目录 |

另外：`system-status` 的测试**跨仓依赖** `dsh-workspace`（私有）里的体检脚本。别人 clone 本仓跑这个测试，一定红。

### 5.2 待核缺陷 9 条

见 `_selftest/DEFECTS.md`：A4 / A7 / A8 / A9 / A10 / A12 / A13 / A14 / B10。都是「待核」，不是「已修」。

### 5.3 版本号没同步

`dsh-system-status/package.json` 写 0.1.0，`index.js` 头部注释写 v0.2.0。以 package.json 为准，注释是旧的。

---

## 6. 恢复时的第一批动作

1. `env -u NODE_OPTIONS node _selftest/tests/<xxx>.test.mjs` 逐个跑——**先看 3 个红还在不在**，别一上来就改代码。
2. 对第 4 节的表：`inject` 的服务名、订阅的事件名有没有被官方改名。改名了就改 `export const inject` 和 `ctx.on('...')`。
3. 装完先验 `_selftest/assembly-order.mjs`，再验 `*_status` 工具。
4. `_selftest/selfcheck.ps1` 第 4 层查 profile 安装一致性，第 5 层查装配顺序——**这两层依赖真实 profile**，不在 DSH 环境下会红，属预期。

---

## 7. 不在本仓的东西

| 东西 | 在哪 | 会不会丢 |
|---|---|---|
| 运行时数据（记忆库 sqlite、会话、快照） | `D:\AI\dsh-data`（1.4 GB） | **没有任何备份**，只在本机 |
| profile 装配清单 | `%USERPROFILE%\.dsh\profiles\desktop\package.json` | 只在本机 |
| hooks 红线规则（37 条） | `%USERPROFILE%\.dsh\hooks.json` | 只在本机 |
| 治理与复盘文档 | `dsh-workspace`（**私有**仓） | GitHub 私有，公开不可见 |
| 官方 experimental 包源码 | `app.asar` 内，209 MB | 随应用安装，无独立源码 |

**所以：本仓能恢复的是「插件代码 + 说明」，不是「一模一样的运行环境」。** 数据没了就是没了。
