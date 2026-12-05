/**
 * dsh-auto-approve —— 分类器代审（v0.2：规则引擎 + 策略档位 + 批准→规则草稿）
 *
 * 学谁：Claude Code 的 auto 档——机器守住边界、人不必逐条点。
 * v0.2 大改（2026-11-13，陛下「不要屎山、宁做大改」）：
 *   1) 入口从 929 行拆成装配层，逻辑进 lib/（rules / builtins / policy / drafts / observer / tools）；
 *   2) 批准 → 规则草稿：只读观察 session/event 的 tool/call + approval/asked + approval/decided，
 *      从「人真的批准过的那一次调用」提炼窄规则候选（命令前缀 / 精确路径），人工收下才生效；
 *   3) 规则可写可选 tier（1–5）+ priority：合成顺序 = 严重度 → 档位 → priority → 文件顺序。
 *
 * 不做的（诚实）：不接管审批、不改审批结果；不自动接受草稿；不做工具名整类放行；
 * run_code 内部 PTC 子调用不经过这里；观察不到就如实报不可用，不猜。
 */
import { readFileSync, statSync } from 'node:fs'
import { MAX_CONFIG_BYTES, dshHome, ruleFiles, parseRulesConfig } from './lib/rules.js'
import { BUILTIN_REDLINES } from './lib/builtins.js'
import { decideCall, decisionMessage, normalizeConfig } from './lib/policy.js'
import { addDraft, appendRuleToFile, deriveDraft, draftStorePath, loadDrafts, pruneDrafts, saveDrafts } from './lib/drafts.js'
import { createObserver } from './lib/observer.js'
import { buildTools } from './lib/tools.js'

export const name = 'dsh-auto-approve'
export const inject = ['tools']

// 兼容 v0.1 的导出面（旧测试与外部脚本直接 import 这些名字）。
export { BUILTIN_REDLINES } from './lib/builtins.js'
export { dshHome, fieldTexts, parseRulesConfig, ruleFiles } from './lib/rules.js'
export { decideCall } from './lib/policy.js'

const HARD_MAX_RECORDS = 200
const TOOL_EXEMPT = new Set(['auto_approve_check', 'auto_approve_status', 'auto_approve_drafts', 'auto_approve_accept'])

export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  /** 文件路径 -> { mtimeMs, size, exists, rules, errors }（按 mtime+size 缓存） */
  const cache = new Map()
  const recent = []
  let lastError = ''
  const stats = { checks: 0, allow: 0, ask: 0, deny: 0, pass: 0, errors: 0, dryRuns: 0, llmCalls: 0 }
  const draftsFile = draftStorePath(dshHome())
  let draftsStore = pruneDrafts(loadDrafts(draftsFile), settings.drafts.ttlDays)

  const noteError = (error) => {
    stats.errors += 1
    lastError = error instanceof Error ? error.message : String(error)
  }

  const record = (tool, decision, rule, ms) => {
    recent.push({ at: new Date().toISOString(), tool: String(tool ?? ''), decision, rule: String(rule ?? ''), ms })
    while (recent.length > HARD_MAX_RECORDS) recent.shift()
  }

  const emptyLayer = (file, scope) => ({ file, scope, exists: false, rules: [], errors: [] })

  const readLayerEntry = (file, scope, stat) => {
    if (!stat.isFile()) return { ...emptyLayer(file, scope), exists: false }
    if (stat.size > MAX_CONFIG_BYTES) {
      return { file, scope, exists: true, mtimeMs: stat.mtimeMs, size: stat.size, rules: [], errors: ['文件超过 ' + MAX_CONFIG_BYTES + ' 字节，整份忽略'] }
    }
    try {
      const parsed = parseRulesConfig(readFileSync(file, 'utf8'), scope)
      return { file, scope, exists: true, mtimeMs: stat.mtimeMs, size: stat.size, rules: parsed.rules, errors: parsed.errors }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { file, scope, exists: true, mtimeMs: stat.mtimeMs, size: stat.size, rules: [], errors: ['读不到：' + message] }
    }
  }

  /** 读一层规则文件：按 mtime 缓存；读不到/坏 JSON 只丢弃这一层，绝不抛错。 */
  const loadLayer = (file, scope) => {
    if (typeof file !== 'string' || file === '') return emptyLayer('', scope)
    let stat
    try {
      stat = statSync(file)
    } catch {
      cache.delete(file)
      return emptyLayer(file, scope)
    }
    const cached = cache.get(file)
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached
    const entry = readLayerEntry(file, scope, stat)
    cache.set(file, entry)
    if (entry.errors.length > 0) {
      lastError = file + '：' + entry.errors[0]
      stats.errors += 1
    }
    return entry
  }

  const cwdOf = (session) => {
    try {
      const service = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
      const workingDirectory = service ?? ctx.workingDirectory
      if (workingDirectory !== undefined && workingDirectory !== null && typeof workingDirectory.get === 'function') {
        const value = workingDirectory.get(session)
        if (typeof value === 'string' && value !== '') return value
      }
    } catch {
      /* 工作目录服务没就绪时退回会话 header */
    }
    const fromHeader = session?.header?.cwd
    if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader
    return process.cwd()
  }

  const layersOf = (cwd) => {
    const defaults = ruleFiles({ cwd, dshHome: dshHome() })
    const projectFile = settings.projectFile !== '' ? settings.projectFile : (defaults.find((entry) => entry.scope === 'project')?.file ?? '')
    const userFile = settings.userFile !== '' ? settings.userFile : (defaults.find((entry) => entry.scope === 'user')?.file ?? '')
    return { project: loadLayer(projectFile, 'project'), user: loadLayer(userFile, 'user') }
  }

  /** 纯策略计算，不碰 next()；抛错由调用方兜底。 */
  const evaluate = (toolName, args, cwd) => {
    const layers = layersOf(cwd)
    return decideCall({ toolName, args, projectRules: layers.project.rules, userRules: layers.user.rules, builtins: settings.builtins })
  }

  const normalizeClassifierAnswer = (answer) => {
    if (answer === null || answer === undefined || typeof answer !== 'object') {
      lastError = 'v2 分类器没有给出决策，已按不干预处理'
      return null
    }
    const decision = ['allow', 'ask', 'deny'].includes(answer.decision) ? answer.decision : ''
    if (decision === '') {
      lastError = 'v2 分类器返回的 decision 认不出（可用 allow / ask / deny），已按不干预处理'
      return null
    }
    return {
      decision,
      rule: {
        name: typeof answer.name === 'string' && answer.name.trim() !== '' ? answer.name.trim() : 'v2 分类器',
        source: 'classifier',
        decision,
        reason: typeof answer.reason === 'string' ? answer.reason.trim() : '',
      },
      matches: [],
    }
  }

  /** v2 预留：只调用宿主注入的分类器；超时/抛错/形状不对 → null（不干预）。 */
  const runClassifier = async (payload) => {
    if (!settings.llm.enabled || typeof settings.classifier !== 'function') return null
    stats.llmCalls += 1
    try {
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), settings.llm.timeoutMs)
        if (typeof timer.unref === 'function') timer.unref()
      })
      const answer = await Promise.race([Promise.resolve(settings.classifier(payload)), timeout])
      if (timer !== undefined) clearTimeout(timer)
      return normalizeClassifierAnswer(answer)
    } catch (error) {
      noteError(error)
      lastError = 'v2 分类器异常：' + lastError
      return null
    }
  }

  const denyResult = (verdict) => ({
    kind: 'deny',
    reason: decisionMessage(verdict),
    info: { name: 'AutoApproveDeniedError', code: 'AUTO_APPROVE_DENIED', reason: verdict.rule?.reason ?? '' },
  })

  const askResult = (verdict) => ({
    kind: 'ask',
    reason: decisionMessage(verdict),
    displayReason: {
      en: 'dsh-auto-approve needs your confirmation: ' + (verdict.rule?.reason || verdict.rule?.name || ''),
      zh: 'dsh-auto-approve 需要你确认：' + (verdict.rule?.reason || verdict.rule?.name || ''),
    },
  })

  const policyOf = async (toolName, exec) => {
    const cwd = cwdOf(exec?.agent?.session ?? exec?.agent ?? exec?.session)
    let verdict = evaluate(toolName, exec?.arguments, cwd)
    if (verdict.decision === 'none') {
      const viaClassifier = await runClassifier({ tool: toolName, arguments: exec?.arguments ?? null, cwd })
      if (viaClassifier !== null) verdict = viaClassifier
    }
    return verdict
  }

  // ---- tools/pre-execute：唯一能拦动作的地方 ----
  const handlePreExecute = async (exec, next) => {
    const startedAt = Date.now()
    const toolName = String(exec?.name ?? '')
    let nextCalled = false
    const callNext = () => {
      nextCalled = true
      return next()
    }
    try {
      if (!settings.enabled) return callNext()
      if (TOOL_EXEMPT.has(toolName)) return callNext()
      const verdict = await policyOf(toolName, exec)
      const ms = Date.now() - startedAt
      return await settleDecision(verdict, toolName, ms, callNext)
    } catch (error) {
      noteError(error)
      lastError = 'pre-execute 异常：' + lastError
      ctx.logger?.warn?.('auto-approve: pre-execute 失败 %o', error)
      if (nextCalled) throw error
      return callNext()
    }
  }

  /** 把判定落成对下游的结果：deny 早停；ask/allow 先问下游，只收紧不放松。 */
  const settleDecision = async (verdict, toolName, ms, callNext) => {
    if (verdict.decision === 'deny') {
      stats.checks += 1
      stats.deny += 1
      record(toolName, 'deny', verdict.rule?.name ?? '', ms)
      return denyResult(verdict)
    }
    if (verdict.decision === 'none') {
      const downstream = await callNext()
      stats.checks += 1
      stats.pass += 1
      record(toolName, 'pass', '', ms)
      return downstream
    }
    const downstream = await callNext()
    if (downstream?.kind === 'deny' || downstream?.kind === 'cancel') {
      stats.checks += 1
      stats.deny += 1
      record(toolName, downstream.kind === 'cancel' ? 'pass' : 'deny', '下游拦截', ms)
      return downstream
    }
    stats.checks += 1
    stats[verdict.decision] += 1
    if (verdict.decision === 'ask') {
      record(toolName, 'ask', verdict.rule?.name ?? '', ms)
      return askResult(verdict)
    }
    record(toolName, 'allow', (verdict.rule?.name ?? '') + (downstream?.kind === 'ask' ? '' : '（本次未用到）'), ms)
    return downstream?.kind === 'ask' ? { kind: 'allow' } : (downstream ?? { kind: 'allow' })
  }

  ctx.on('tools/pre-execute', (exec, next) => handlePreExecute(exec, next))

  // ---- 批准 → 规则草稿（只读观察，失败最多没草稿）----
  const persistDrafts = (next) => {
    draftsStore = next
    if (!saveDrafts(draftsFile, next)) noteError(new Error('草稿写入失败：' + draftsFile))
  }
  const onApproved = (call) => {
    if (settings.drafts.enabled !== true) return
    try {
      const derived = deriveDraft(call, { maxTokens: settings.drafts.maxTokens })
      if (derived.draft === undefined) return
      const added = addDraft(draftsStore, { draft: derived.draft, sample: derived.sample ?? null }, settings.drafts.max)
      if (added.added) persistDrafts(added.store)
    } catch (error) {
      noteError(error)
    }
  }
  const observer = createObserver({ onApproved })
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    try {
      observer.handle(session, event)
    } catch (error) {
      noteError(error)
    }
  }))

  // ---- 模型工具（定义在 lib/tools.js，这里只接线）----
  const readiness = (projectUsable, userUsable, builtinRules) => {
    if (!settings.enabled) return { ready: false, unavailableReason: '插件已停用（enabled: false），规则不参与审批' }
    if (projectUsable || userUsable || builtinRules > 0) return { ready: true, unavailableReason: '' }
    return { ready: false, unavailableReason: '规则文件都读不出来，且内置红线已关闭：先按 errors 排查规则文件，或把 builtins 打开' }
  }
  const toolDeps = {
    settings,
    stats,
    recent,
    cwdOf,
    layersOf,
    evaluate,
    readiness,
    builtinCount: () => BUILTIN_REDLINES.length,
    lastError: () => lastError,
    loadDrafts: () => pruneDrafts(loadDrafts(draftsFile), settings.drafts.ttlDays),
    saveDrafts: persistDrafts,
    appendRuleToFile,
  }
  for (const def of buildTools(toolDeps)) ctx.effect(() => ctx.tools.register(def))
}
