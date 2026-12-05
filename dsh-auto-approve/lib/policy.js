// 判定层（v0.2 从 index.js 拆出）：严重度合成 + 档位/优先级 + 人话消息 + 配置归一。
// 档位取经 gemini-cli policy-engine（tier × priority）：谁定的规则赢要一眼可查，别靠文件顺序猜。
// 取经台账 id：policy-tier（adopted；落地判据见 _ops/upstream-ledger.json，文件里必须出现该 id）。
import { ruleMatches, argText, ruleLabel } from './rules.js'
import { compiledRedlines } from './builtins.js'

const SEVERITY = { deny: 0, ask: 1, allow: 2 }
/** 不写 tier 时按来源取默认档：项目级 3 > 用户级 2 > 内置/分类器 1（保持 v0.1 的隐式优先级）。 */
const DEFAULT_TIER = { builtin: 1, classifier: 1, draft: 2, user: 2, project: 3 }
export const DECISION_LABEL = { allow: '放行', ask: '需人工确认', deny: '拒绝', none: '不干预' }

/** 规则档位：显式 tier 优先，否则按来源。 */
export function tierOf(rule) {
  if (rule === null || rule === undefined) return 1
  if (typeof rule.tier === 'number' && Number.isFinite(rule.tier)) return Math.min(5, Math.max(1, Math.round(rule.tier)))
  return DEFAULT_TIER[rule.source] ?? 1
}

/** 同档位内的显式优先值（默认 0）。 */
export function priorityOf(rule) {
  if (rule === null || rule === undefined) return 0
  return typeof rule.priority === 'number' && Number.isFinite(rule.priority) ? rule.priority : 0
}

/** 排序：严重度 > 档位（高者先）> priority（高者先）；完全并列保持传入顺序。 */
function compareRules(a, b) {
  const severity = SEVERITY[a.decision] - SEVERITY[b.decision]
  if (severity !== 0) return severity
  const tier = tierOf(b) - tierOf(a)
  if (tier !== 0) return tier
  return priorityOf(b) - priorityOf(a)
}

/** 纯函数判定：收集全部命中，按 compareRules 取最严的一条。 */
export function pickVerdict(matches) {
  const list = Array.isArray(matches) ? matches : []
  if (list.length === 0) return { decision: 'none', rule: null, matches: [] }
  let winner = list[0]
  for (const rule of list) {
    if (compareRules(rule, winner) < 0) winner = rule
  }
  return { decision: winner.decision, rule: winner, matches: list }
}

/** 纯函数判定入口。builtins: false 可关闭内置红线（默认开）。 */
export function decideCall(input = {}) {
  const toolName = String(input.toolName ?? '')
  const argsJson = argText(input.args)
  const layers = [
    ...(Array.isArray(input.projectRules) ? input.projectRules : []),
    ...(Array.isArray(input.userRules) ? input.userRules : []),
    ...(input.builtins === false ? [] : compiledRedlines()),
  ]
  const matches = []
  for (const rule of layers) {
    if (ruleMatches(rule, toolName, argsJson, input.args)) matches.push(rule)
  }
  return pickVerdict(matches)
}

/** 拒绝/确认理由：发生了什么 + 为什么 + 下一步（plugin-ux R3）。 */
export function decisionMessage(verdict) {
  const rule = verdict?.rule
  const label = ruleLabel(rule)
  const why = typeof rule?.reason === 'string' && rule.reason.trim() !== '' ? rule.reason.trim() : '这条规则没有写理由'
  if (verdict?.decision === 'deny') {
    return [
      'dsh-auto-approve 拒绝了这次调用（命中' + label + '）。',
      why,
      '要放行同类调用：把 .dsh/auto-approve.json 里这条规则改成 ask 或删掉；想先试规则：调 auto_approve_check；想看当前规则：调 auto_approve_status。',
    ].join('\n')
  }
  if (verdict?.decision === 'ask') {
    return [
      'dsh-auto-approve 需要你确认这次调用（命中' + label + '）。',
      why,
      '确认一次就会执行；批准过的那类调用可以收进规则草稿（auto_approve_drafts），下次就不用再点。',
    ].join('\n')
  }
  return 'dsh-auto-approve 没有命中任何规则，这次调用交回原有审批链路。'
}

function clampNumber(value, min, max, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback
}

/** 配置归一化：开关、内置红线、记录条数、文件覆盖、v2 分类器、草稿（v0.2 新增）。 */
export function normalizeConfig(config) {
  const llm = config?.llm ?? {}
  const drafts = config?.drafts ?? {}
  return {
    enabled: config?.enabled !== false,
    builtins: config?.builtins !== false,
    maxRecords: clampNumber(config?.maxRecords, 1, 200, 20),
    userFile: typeof config?.userFile === 'string' ? config.userFile.trim() : '',
    projectFile: typeof config?.projectFile === 'string' ? config.projectFile.trim() : '',
    classifier: typeof config?.classifier === 'function' ? config.classifier : null,
    llm: {
      enabled: llm?.enabled === true,
      timeoutMs: clampNumber(llm?.timeoutMs, 50, 10_000, 1200),
    },
    drafts: {
      enabled: drafts?.enabled !== false,
      max: clampNumber(drafts?.max, 1, 200, 50),
      ttlDays: clampNumber(drafts?.ttlDays, 1, 365, 30),
      maxTokens: clampNumber(drafts?.maxTokens, 2, 5, 3),
    },
  }
}
