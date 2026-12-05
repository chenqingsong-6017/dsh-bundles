// 工具层（v0.2 从 index.js 拆出）：四个模型工具的定义、schema 与人话 render。
// 入口只装配；这里的 execute 通过 deps 拿运行时对象（不 import 单例，便于测试）。
import { DECISION_LABEL } from './policy.js'
import { SOURCE_LABEL } from './rules.js'
import { lintDraft } from './drafts.js'


const text = (value) => ({ type: 'text', text: value })

const checkSchema = {
  type: 'object',
  properties: {
    tool: { type: 'string' },
    decision: { type: 'string' },
    label: { type: 'string' },
    rule: { type: 'string' },
    source: { type: 'string' },
    reason: { type: 'string' },
    matched: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          source: { type: 'string' },
          decision: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['name', 'source', 'decision', 'reason'],
        additionalProperties: false,
      },
    },
    ms: { type: 'integer' },
  },
  required: ['tool', 'decision', 'label', 'rule', 'source', 'reason', 'matched', 'ms'],
  additionalProperties: false,
}

const statusSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    ready: { type: 'boolean' },
    unavailableReason: { type: 'string' },
    builtinsEnabled: { type: 'boolean' },
    llmEnabled: { type: 'boolean' },
    draftsEnabled: { type: 'boolean' },
    draftCount: { type: 'integer' },
    files: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          scope: { type: 'string' },
          exists: { type: 'boolean' },
          rules: { type: 'integer' },
          errors: { type: 'array', items: { type: 'string' } },
        },
        required: ['file', 'scope', 'exists', 'rules', 'errors'],
        additionalProperties: false,
      },
    },
    projectRules: { type: 'integer' },
    userRules: { type: 'integer' },
    builtinRules: { type: 'integer' },
    tierRules: { type: 'integer' },
    maxRecords: { type: 'integer' },
    stats: {
      type: 'object',
      properties: {
        checks: { type: 'integer' },
        allow: { type: 'integer' },
        ask: { type: 'integer' },
        deny: { type: 'integer' },
        pass: { type: 'integer' },
        errors: { type: 'integer' },
        dryRuns: { type: 'integer' },
        llmCalls: { type: 'integer' },
      },
      required: ['checks', 'allow', 'ask', 'deny', 'pass', 'errors', 'dryRuns', 'llmCalls'],
      additionalProperties: false,
    },
    recent: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          time: { type: 'string' },
          tool: { type: 'string' },
          decision: { type: 'string' },
          rule: { type: 'string' },
          ms: { type: 'integer' },
        },
        required: ['time', 'tool', 'decision', 'rule', 'ms'],
        additionalProperties: false,
      },
    },
    errors: { type: 'array', items: { type: 'string' } },
    lastError: { type: 'string' },
  },
  required: ['enabled', 'ready', 'builtinsEnabled', 'llmEnabled', 'draftsEnabled', 'draftCount', 'files', 'projectRules', 'userRules', 'builtinRules', 'tierRules', 'maxRecords', 'stats', 'recent', 'errors', 'lastError'],
  additionalProperties: false,
}

const issueSchema = {
  type: 'object',
  properties: { level: { type: 'string' }, message: { type: 'string' } },
  required: ['level', 'message'],
  additionalProperties: false,
}

const draftItemSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    tool: { type: 'string' },
    match: { type: 'string' },
    reason: { type: 'string' },
    createdAt: { type: 'string' },
    issues: { type: 'array', items: issueSchema },
  },
  required: ['id', 'tool', 'match', 'reason', 'createdAt', 'issues'],
  additionalProperties: false,
}

const draftsSchema = {
  type: 'object',
  properties: {
    enabled: { type: 'boolean' },
    total: { type: 'integer' },
    action: { type: 'string' },
    dismissed: { type: 'boolean' },
    drafts: { type: 'array', items: draftItemSchema },
    message: { type: 'string' },
  },
  required: ['enabled', 'total', 'action', 'dismissed', 'drafts', 'message'],
  additionalProperties: false,
}

const acceptSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    dryRun: { type: 'boolean' },
    id: { type: 'string' },
    file: { type: 'string' },
    rules: { type: 'integer' },
    backup: { type: 'string' },
    message: { type: 'string' },
    issues: { type: 'array', items: issueSchema },
  },
  required: ['ok', 'dryRun', 'id', 'file', 'rules', 'backup', 'message', 'issues'],
  additionalProperties: false,
}

function renderCheckNone(value) {
  const tool = value?.tool ?? ''
  return [
    '不干预：没有规则命中 ' + (tool === '' ? '这个工具' : tool) + ' —— 这次调用交回原有审批链路，该问还是会问。',
    '要给这类调用定策略：在 .dsh/auto-approve.json 加一条规则（tool 写工具名正则、match 写参数正则），改完不用重启。',
    '想看现在读的是哪些文件、有多少条规则：调 auto_approve_status。',
  ].join('\n')
}

function renderCheckMatched(matched) {
  if (!Array.isArray(matched) || matched.length <= 1) return ''
  const head = matched.slice(0, 20).map((item) => item.source + '「' + item.name + '」').join('、')
  return '同时命中 ' + matched.length + ' 条：' + head + (matched.length > 20 ? '… 还有 ' + (matched.length - 20) + ' 条' : '')
}

function renderCheckHit(value) {
  const label = DECISION_LABEL[value?.decision] ?? String(value?.decision ?? '')
  const lines = [label + '：命中' + (value?.source ?? '') + '「' + (value?.rule ?? '') + '」']
  const reason = typeof value?.reason === 'string' ? value.reason : ''
  if (reason !== '') lines.push('理由：' + reason)
  const matchedText = renderCheckMatched(value?.matched)
  if (matchedText !== '') lines.push(matchedText)
  if (value?.decision === 'allow') lines.push('说明：放行只在原有链路本来要人工确认时才生效；本就要拒绝的调用照样拒绝。')
  lines.push('判定耗时 ' + (value?.ms ?? 0) + ' ms；改规则不用重启，下一次调用就读新文件。')
  return lines.join('\n')
}

function renderCheck(_args, value) {
  return [text(value?.decision === 'none' ? renderCheckNone(value) : renderCheckHit(value))]
}

const DECISION_LABEL_HOST = { allow: '放行', ask: '要确认', deny: '拒绝', pass: '不干预' }

function statusHeadline(value) {
  const stats = value?.stats ?? {}
  return 'dsh-auto-approve ' + (value?.enabled ? '已启用' : '已禁用') + '：本次运行判断 ' + (stats.checks ?? 0) + ' 次（放行 ' +
    (stats.allow ?? 0) + '、要确认 ' + (stats.ask ?? 0) + '、拒绝 ' + (stats.deny ?? 0) + '、不干预 ' + (stats.pass ?? 0) + '，异常 ' + (stats.errors ?? 0) + ' 次）。'
}

function statusFileLines(files) {
  const lines = []
  for (const entry of files ?? []) {
    const mark = entry.exists ? '✓' : '✗'
    const scope = entry.scope === 'project' ? '项目级' : '用户级'
    const bad = entry.errors.length > 0 ? '，' + entry.errors.length + ' 处问题' : ''
    lines.push('  ' + mark + ' ' + entry.file + '（' + scope + '，' + entry.rules + ' 条规则' + bad + '）')
  }
  return lines
}

function statusRecentLines(recent, maxRecords) {
  const list = Array.isArray(recent) ? recent : []
  if (list.length === 0) return ['还没有判断记录：下一次工具调用就会产生一条。']
  const lines = ['最近判断（最多 ' + (maxRecords ?? 0) + ' 条）：']
  for (const item of list) lines.push('  ' + item.time + '  ' + (item.tool || '-') + '  ' + (DECISION_LABEL_HOST[item.decision] ?? item.decision) + '  ' + (item.rule || '-') + '  ' + item.ms + 'ms')
  return lines
}

function statusErrorLines(errors) {
  const list = Array.isArray(errors) ? errors : []
  if (list.length === 0) return []
  const lines = ['配置问题（坏文件按空规则处理，不影响工具调用）：']
  for (const error of list.slice(0, 8)) lines.push('  ' + error)
  if (list.length > 8) lines.push('  … 还有 ' + (list.length - 8) + ' 条')
  return lines
}

function statusTailLines(value) {
  const drafts = value?.draftsEnabled ? '共 ' + (value?.draftCount ?? 0) + ' 条待收（调 auto_approve_drafts 看/丢，auto_approve_accept 收下）' : '已关闭'
  const lines = [
    '内置红线 ' + (value?.builtinRules ?? 0) + ' 条（' + (value?.builtinsEnabled ? '生效' : '已关闭') + '）；带档位字段的规则 ' + (value?.tierRules ?? 0) + ' 条',
    '批准草稿：' + drafts,
    ...statusErrorLines(value?.errors),
  ]
  const lastError = typeof value?.lastError === 'string' ? value.lastError : ''
  if (lastError !== '') lines.push('最近一次异常：' + lastError)
  return lines
}

function renderStatus(_args, value) {
  const lines = [statusHeadline(value), '规则来源：', ...statusFileLines(value?.files), ...statusTailLines(value), ...statusRecentLines(value?.recent, value?.maxRecords)]
  if (value?.ready === false) lines.unshift('不可用：' + (value?.unavailableReason || '未知原因'))
  return [text(lines.join('\n'))]
}

function issueLines(issues) {
  const list = Array.isArray(issues) ? issues : []
  return list.map((item) => '     ' + (item.level === 'error' ? '✗ ' : '⚠ ') + item.message)
}

function renderDrafts(_args, value) {
  const lines = []
  if (value?.message) lines.push(value.message)
  if (!value?.enabled) return [text('批准草稿已关闭（drafts.enabled=false）：不会记录任何草稿。')]
  const drafts = Array.isArray(value?.drafts) ? value.drafts : []
  if (drafts.length === 0) {
    lines.push('没有待收的草稿。批准一次需要确认的调用后，这里会出现一条窄规则候选。')
    return [text(lines.join('\n'))]
  }
  lines.push('共 ' + drafts.length + ' 条待收草稿（收下才生效，不收就一直只是候选）：')
  for (const item of drafts) {
    lines.push('  ' + item.id + '  ' + item.tool + '  match ' + item.match)
    lines.push('     ' + item.reason + '（' + item.createdAt + '）')
    for (const line of issueLines(item.issues)) lines.push(line)
  }
  lines.push('收下一条：auto_approve_accept {id}；丢掉：auto_approve_drafts {action:"dismiss", id}。')
  return [text(lines.join('\n'))]
}

function renderAccept(_args, value) {
  const issues = issueLines(value?.issues)
  if (value?.ok !== true) return [text(['没有收下草稿：' + (value?.message || '未知原因'), ...issues].join('\n'))]
  const head = value?.dryRun ? '预演通过（没有写文件）：' : '已收下草稿：'
  return [text([
    head + '规则追加到 ' + value.file + (value.dryRun ? '（预演，未写入）' : '，现在共 ' + value.rules + ' 条') + '。',
    value.backup ? '改前备份：' + value.backup : '原先没有规则文件，直接新建。',
    ...(issues.length > 0 ? ['收下前 lint：', ...issues] : []),
    '下次同类调用直接放行；改完不用重启，下一次调用就读新文件。',
  ].join('\n'))]
}

/** 工具清单工厂：deps 提供运行时对象，便于单测不启动插件。 */
export function buildTools(deps) {
  const check = {
    name: 'auto_approve_check',
    description: 'Dry-run the auto-approve policy for one tool call without executing it: shows whether the call would be allowed, sent to human confirmation, or denied, which rule matched, and why. Use it when tuning .dsh/auto-approve.json.',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Tool name to check, e.g. bash / pwsh / write / edit.' },
        arguments: { type: 'object', description: 'The arguments the tool would receive, e.g. { command: "npm test" }.', additionalProperties: true },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    output: { schema: checkSchema, render: renderCheck },
    execute(args, exec) {
      const startedAt = Date.now()
      const toolName = String(args?.tool ?? '')
      const cwd = deps.cwdOf(exec?.agent?.session ?? exec?.agent ?? exec?.session)
      const verdict = deps.evaluate(toolName, args?.arguments ?? null, cwd)
      const ms = Date.now() - startedAt
      deps.stats.dryRuns += 1
      return {
        tool: toolName,
        decision: verdict.decision,
        label: DECISION_LABEL[verdict.decision] ?? verdict.decision,
        rule: verdict.rule === null ? '' : String(verdict.rule.name ?? ''),
        source: verdict.rule === null ? '' : (SOURCE_LABEL[verdict.rule.source] ?? '规则'),
        reason: verdict.rule?.reason ?? '',
        matched: verdict.matches.map((rule) => ({
          name: String(rule.name ?? ''),
          source: SOURCE_LABEL[rule.source] ?? '规则',
          decision: String(rule.decision ?? ''),
          reason: String(rule.reason ?? ''),
        })),
        ms,
      }
    },
  }
  return [check, buildStatus(deps), buildDrafts(deps), buildAccept(deps)]
}

function buildStatus(deps) {
  return {
    name: 'auto_approve_status',
    description: 'Diagnostics for the auto-approve plugin: rule file paths and whether each loaded, rule counts per layer, decision statistics for this run, the most recent decisions, pending approval-derived rule drafts, and config errors. Read-only.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: statusSchema, render: renderStatus },
    execute(_args, exec) {
      const cwd = deps.cwdOf(exec?.agent?.session ?? exec?.agent ?? exec?.session)
      const loaded = deps.layersOf(cwd)
      const layers = [loaded.project, loaded.user]
      const errors = []
      for (const entry of layers) for (const error of entry.errors) errors.push(entry.file + '：' + error)
      const projectUsable = loaded.project.exists && loaded.project.errors.length === 0
      const userUsable = loaded.user.exists && loaded.user.errors.length === 0
      const builtinRules = deps.settings.builtins ? deps.builtinCount() : 0
      const { ready, unavailableReason } = deps.readiness(projectUsable, userUsable, builtinRules)
      const store = deps.loadDrafts()
      return {
        enabled: deps.settings.enabled,
        ready,
        unavailableReason,
        builtinsEnabled: deps.settings.builtins,
        llmEnabled: deps.settings.llm.enabled,
        draftsEnabled: deps.settings.drafts.enabled,
        draftCount: store.drafts.length,
        files: layers.map((entry) => ({ file: entry.file, scope: entry.scope, exists: entry.exists, rules: entry.rules.length, errors: entry.errors.slice() })),
        projectRules: layers[0].rules.length,
        userRules: layers[1].rules.length,
        builtinRules,
        tierRules: layers.flatMap((entry) => entry.rules).filter((rule) => typeof rule.tier === 'number').length,
        maxRecords: deps.settings.maxRecords,
        stats: { ...deps.stats },
        recent: deps.recent.slice(-deps.settings.maxRecords).reverse().map((item) => ({ time: String(item.at ?? '').slice(11, 19), tool: item.tool, decision: item.decision, rule: item.rule, ms: item.ms })),
        errors,
        lastError: deps.lastError(),
      }
    },
  }
}

/** 当前工作目录下已加载的规则（lint 用：看草稿会不会重复/被拒规则遮住）。 */
function rulesFor(deps, cwd) {
  const loaded = deps.layersOf(cwd)
  return [...loaded.project.rules, ...loaded.user.rules]
}

function issueView(list) {
  return list.map((message) => ({ level: String(message.level ?? ''), message: String(message.message ?? '') }))
}

/** 草稿 + lint：errors = 收下也不会生效；warnings = 收下会重复/多余。 */
function draftLint(item, rules) {
  const sample = item?.sample ?? null
  const sampleText = typeof sample?.command === 'string' ? sample.command : typeof sample?.path === 'string' ? sample.path : ''
  const lint = lintDraft(item?.draft, { sampleText, rules })
  return [
    ...lint.errors.map((message) => ({ level: 'error', message })),
    ...lint.warnings.map((message) => ({ level: 'warning', message })),
  ]
}

function draftView(item, rules) {
  return {
    id: String(item.id ?? ''),
    tool: String(item.draft?.tool ?? ''),
    match: String(item.draft?.match ?? ''),
    reason: String(item.draft?.reason ?? ''),
    createdAt: new Date(Number(item.createdAt ?? 0)).toLocaleString('zh-CN'),
    issues: issueView(draftLint(item, rules)),
  }
}

function buildDrafts(deps) {
  return {
    name: 'auto_approve_drafts',
    description: 'List or dismiss pending rule drafts derived from tool approvals (each draft is a narrow allow-rule candidate: a command prefix or an exact path). Listing is read-only; dismiss removes one candidate. Accepting is a separate explicit call.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'list (default) or dismiss.' },
        id: { type: 'string', description: 'Draft id to dismiss, required for action=dismiss.' },
      },
      additionalProperties: false,
    },
    output: { schema: draftsSchema, render: renderDrafts },
    execute(args, exec) {
      const action = String(args?.action ?? 'list')
      const store = deps.loadDrafts()
      const cwd = deps.cwdOf(exec?.agent?.session ?? exec?.agent ?? exec?.session)
      const rules = rulesFor(deps, cwd)
      if (action === 'dismiss') return dismissDraft(deps, store, String(args?.id ?? ''), rules)
      return { enabled: deps.settings.drafts.enabled, total: store.drafts.length, action: 'list', dismissed: false, drafts: store.drafts.map((item) => draftView(item, rules)), message: '' }
    },
  }
}

function dismissDraft(deps, store, id, rules) {
  const found = store.drafts.find((item) => String(item.id ?? '') === id)
  if (found === undefined) return { enabled: deps.settings.drafts.enabled, total: store.drafts.length, action: 'dismiss', dismissed: false, drafts: store.drafts.map((item) => draftView(item, rules)), message: '没有这个草稿：' + id }
  const next = { version: 1, drafts: store.drafts.filter((item) => String(item.id ?? '') !== id) }
  deps.saveDrafts(next)
  return { enabled: deps.settings.drafts.enabled, total: next.drafts.length, action: 'dismiss', dismissed: true, drafts: next.drafts.map((item) => draftView(item, rules)), message: '已丢弃草稿 ' + id }
}

function acceptMessage(deps, cwd, item, dryRun) {
  const userFile = deps.settings.userFile !== '' ? deps.settings.userFile : deps.layersOf(cwd).user.file
  const result = dryRun ? { ok: true, file: userFile, rules: -1, backup: '' } : deps.appendRuleToFile(userFile, item.draft)
  if (result.error !== undefined) return { ok: false, dryRun, id: String(item.id ?? ''), file: userFile, rules: 0, backup: '', message: result.error }
  return { ok: true, dryRun, id: String(item.id ?? ''), file: result.file ?? userFile, rules: Number(result.rules ?? 0), backup: String(result.backup ?? ''), message: '' }
}

function buildAccept(deps) {
  return {
    name: 'auto_approve_accept',
    description: 'Accept one pending approval-derived rule draft by appending it to the user-level auto-approve rules file. Refuses to touch a file that is not valid JSON; writes atomically with a backup. Use dryRun to preview without writing.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Draft id from auto_approve_drafts.' },
        dryRun: { type: 'boolean', description: 'Preview only; write nothing.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: { schema: acceptSchema, render: renderAccept },
    execute(args, exec) {
      const id = String(args?.id ?? '')
      const dryRun = args?.dryRun === true
      const store = deps.loadDrafts()
      const item = store.drafts.find((entry) => String(entry.id ?? '') === id)
      if (item === undefined) return { ok: false, dryRun, id, file: '', rules: 0, backup: '', message: '没有这个草稿：' + id, issues: [] }
      const cwd = deps.cwdOf(exec?.agent?.session ?? exec?.agent ?? exec?.session)
      const issues = draftLint(item, rulesFor(deps, cwd))
      const errors = issues.filter((entry) => entry.level === 'error')
      if (errors.length > 0) {
        return { ok: false, dryRun, id, file: '', rules: 0, backup: '', message: '收下前 lint 不通过', issues }
      }
      const result = { ...acceptMessage(deps, cwd, item, dryRun), issues }
      if (result.ok !== true || dryRun) return result
      deps.saveDrafts({ version: 1, drafts: store.drafts.filter((entry) => String(entry.id ?? '') !== id) })
      return result
    },
  }
}

