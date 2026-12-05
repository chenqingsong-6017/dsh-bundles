// 规则草稿层（v0.2 新增）：把「人批准过一次的调用」提炼成窄规则候选，等人工收下。
// 安全底线：只接受「命令前缀」「精确路径」两类窄规则；绝不自动接受、绝不自动放行。
// 取经：codex exec_policy 的 prefix_rule_would_approve_all_commands（防一条规则放行全部命令）。
// 取经台账 id：approval-to-rule（adopted；观察审批结果→起草窄规则，人工收下才生效）。
import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_REDLINES } from './builtins.js'

export const MAX_DRAFTS = 50
export const DRAFT_TTL_DAYS = 30
const SHELL_TOOLS = /^(bash|pwsh|run_code|terminal|terminal_send|exec)$/i
const PATH_TOOLS = /^(write|edit|multi_edit|apply_patch|patch)$/i
const COMMAND_KEYS = ['command', 'code', 'script']
const PATH_KEYS = ['file_path', 'filePath', 'path', 'new_path', 'old_path', 'target']
/** 首词太宽的常见命令：单靠它放行等于放行一大类工具。 */
const GENERIC_FIRST = new Set([
  'node', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'python', 'python3', 'pip', 'pip3',
  'git', 'docker', 'kubectl', 'pwsh', 'powershell', 'cmd', 'bash', 'sh', 'zsh', 'sudo', 'rm', 'mv',
  'cp', 'chmod', 'chown', 'curl', 'wget', 'ssh', 'scp', 'tee', 'xargs', 'find', 'grep', 'rg', 'ls',
  'cat', 'echo', 'sed', 'awk', 'tar', 'unzip', 'make', 'go', 'cargo', 'java', 'dotnet',
])
const SHELL_META = /[;&|<>$`\n\r]/

/** 正则转义（规则里 match 是正则，不能把命令原样塞进去）。 */
export function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function firstString(args, keys) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return ''
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

export function commandOf(args) {
  return firstString(args, COMMAND_KEYS)
}

export function pathOf(args) {
  return firstString(args, PATH_KEYS)
}

/** 命令前缀草稿：只认首段（不含管道/重定向/变量），单 token 太宽直接拒。 */
export function buildCommandDraft(toolName, command, maxTokens = 3) {
  if (SHELL_META.test(command)) return { skipped: '命令含管道/重定向/变量，前缀会放宽太多' }
  const tokens = command.trim().split(/\s+/).filter((token) => token !== '')
  if (tokens.length < 2) return { skipped: '命令只有一个词，放行范围太宽' }
  const first = tokens[0].toLowerCase()
  if (GENERIC_FIRST.has(first) && tokens[1].startsWith('-')) return { skipped: '首词太宽且第二个是开关，无法收窄' }
  const prefix = tokens.slice(0, Math.min(maxTokens, tokens.length)).join(' ')
  return {
    draft: {
      name: '批准过：' + prefix,
      tool: '^' + escapeRegex(toolName) + '$',
      fields: COMMAND_KEYS,
      match: '^' + escapeRegex(prefix) + '(?:\\s|$)',
      decision: 'allow',
      reason: '你批准过「' + prefix + '」，收下后这类命令直接放行（其它命令照旧）。',
    },
    sample: { command: prefix },
  }
}

/** 精确路径草稿：只放行同一个路径，不做目录级放行。 */
export function buildPathDraft(toolName, target) {
  return {
    draft: {
      name: '批准过：' + target,
      tool: '^' + escapeRegex(toolName) + '$',
      fields: PATH_KEYS,
      match: '^' + escapeRegex(target) + '$',
      decision: 'allow',
      reason: '你批准过写「' + target + '」，收下后同一路径直接放行（其它路径照旧）。',
    },
    sample: { path: target },
  }
}

/** 从一次被批准的调用提炼草稿；提炼不出就如实说为什么。 */
export function deriveDraft(call, options = {}) {
  const toolName = String(call?.toolName ?? '')
  const args = call?.args ?? null
  if (toolName === '') return { skipped: '没有工具名' }
  const maxTokens = Number.isFinite(options.maxTokens) ? options.maxTokens : 3
  if (SHELL_TOOLS.test(toolName)) {
    const command = commandOf(args)
    if (command === '') return { skipped: '没有命令文本，提炼不出前缀' }
    return buildCommandDraft(toolName, command, maxTokens)
  }
  if (PATH_TOOLS.test(toolName)) {
    const target = pathOf(args)
    if (target === '') return { skipped: '没有路径参数，提炼不出精确规则' }
    return buildPathDraft(toolName, target)
  }
  return { skipped: '这类工具的参数无法安全提炼成窄规则（只支持命令前缀与精确路径）' }
}

/** 草稿自检：match 不能匹配空串、必须锚定开头；tool 必须是合法正则。 */
export function validateDraft(draft) {
  if (draft === null || typeof draft !== 'object') return '草稿不是对象'
  if (String(draft.decision ?? '') !== 'allow') return '草稿只允许 allow'
  let match
  try {
    match = new RegExp(String(draft.match ?? ''), 'i')
  } catch {
    return '草稿 match 不是合法正则'
  }
  if (match.test('')) return '草稿 match 能匹配空串，等于放行全部调用'
  try {
    new RegExp(String(draft.tool ?? ''), 'i')
  } catch {
    return '草稿 tool 不是合法正则'
  }
  return ''
}

export function draftSignature(draft) {
  return String(draft?.tool ?? '') + '|' + String(draft?.match ?? '')
}

/** 取规则里的正则（编译好的 RegExp 直接用，手改的字符串尝试编译）。 */
function ruleRegex(value) {
  if (value instanceof RegExp) return value
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    return new RegExp(value, 'i')
  } catch {
    return null
  }
}

function ruleMatchesSample(rule, toolName, sampleText) {
  const toolRe = ruleRegex(rule?.tool ?? rule?.tools)
  if (toolRe !== null && toolName !== '' && !toolRe.test(toolName)) return false
  const matchRe = ruleRegex(rule?.match)
  return matchRe !== null && matchRe.test(sampleText)
}

function redlineErrors(toolName, sampleText) {
  return BUILTIN_REDLINES
    .filter((redline) => ruleMatchesSample(redline, toolName, sampleText))
    .map((redline) => '内置红线「' + redline.name + '」会先拦下这类调用，收下草稿也不会生效')
}

function denyErrors(rules, toolName, sampleText) {
  return rules
    .filter((rule) => String(rule?.decision ?? '') === 'deny' && ruleMatchesSample(rule, toolName, sampleText))
    .map((rule) => '已有拒绝规则「' + String(rule?.name ?? '') + '」会先拦下这类调用，草稿不会生效')
}

function duplicateWarnings(draft, rules, toolName, sampleText) {
  const sameRule = (rule) => String(rule?.tool ?? '') === String(draft.tool ?? '') && String(rule?.match ?? '') === String(draft.match ?? '')
  return rules
    .filter((rule) => String(rule?.decision ?? '') === 'allow')
    .map((rule) => {
      if (sameRule(rule)) return '已有同规则「' + String(rule?.name ?? '') + '」，收下会产生重复'
      if (ruleMatchesSample(rule, toolName, sampleText)) return '已有允许规则「' + String(rule?.name ?? '') + '」已覆盖这类调用，草稿多余'
      return ''
    })
    .filter((message) => message !== '')
}

/**
 * 收下前 lint：静态判断这条草稿值不值得收（近似匹配，不做真实策略求值）。
 * errors = 收下也不会生效；warnings = 收下会重复/多余。两者都不自动放行。
 */
export function lintDraft(draft, options = {}) {
  const invalid = validateDraft(draft)
  if (invalid !== '') return { errors: [invalid], warnings: [] }
  const toolName = String(options.toolName ?? '')
  const sampleText = String(options.sampleText ?? '')
  if (sampleText === '') return { errors: [], warnings: [] }
  const rules = Array.isArray(options.rules) ? options.rules : []
  const errors = [...redlineErrors(toolName, sampleText), ...denyErrors(rules, toolName, sampleText)]
  const warnings = duplicateWarnings(draft, rules, toolName, sampleText)
  return { errors, warnings }
}

export function emptyStore() {
  return { version: 1, drafts: [] }
}

/** 加入草稿：同签名去重、最多 max 条；返回新 store 与是否新增。 */
export function addDraft(store, entry, max = MAX_DRAFTS) {
  const base = store !== null && typeof store === 'object' && Array.isArray(store.drafts) ? store : emptyStore()
  const rule = entry?.draft ?? entry
  const signature = draftSignature(rule)
  if (base.drafts.some((item) => draftSignature(item.draft) === signature)) return { store: base, added: false }
  const id = 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const drafts = [{ id, createdAt: Date.now(), draft: rule, sample: entry?.sample ?? null }, ...base.drafts].slice(0, max)
  return { store: { version: 1, drafts }, added: true }
}

/** 清掉过期草稿。 */
export function pruneDrafts(store, ttlDays = DRAFT_TTL_DAYS, now = Date.now()) {
  const list = Array.isArray(store?.drafts) ? store.drafts : []
  const keep = list.filter((item) => now - Number(item.createdAt ?? 0) <= ttlDays * 86400000)
  return { version: 1, drafts: keep }
}

export function loadDrafts(file) {
  if (typeof file !== 'string' || file === '' || !fs.existsSync(file)) return emptyStore()
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(data?.drafts) ? { version: 1, drafts: data.drafts } : emptyStore()
  } catch {
    return emptyStore()
  }
}

export function saveDrafts(file, store) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(store, null, 2) + '\n')
    return true
  } catch {
    return false
  }
}

/** 草稿库路径：<DSH_HOME>/storages/auto-approve/drafts.json（不碰记忆库）。 */
export function draftStorePath(home) {
  return path.join(String(home), 'storages', 'auto-approve', 'drafts.json')
}

/** 读规则文件：数组或 {rules:[]}；坏文件拒绝写入，绝不覆盖。 */
function readRuleList(file) {
  if (!fs.existsSync(file)) return { list: [], shape: 'array' }
  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    return { error: '现有规则文件不是合法 JSON，拒绝写入：' + file }
  }
  if (Array.isArray(data)) return { list: data, shape: 'array' }
  if (data !== null && typeof data === 'object' && Array.isArray(data.rules)) return { list: data.rules, shape: 'object' }
  return { error: '现有规则文件结构不认识（应为数组或 {rules:[]}），拒绝写入：' + file }
}

/** 收下草稿：追加到规则文件（原子写 + 备份），失败不改文件。 */
export function appendRuleToFile(file, rule) {
  const read = readRuleList(file)
  if (read.error !== undefined) return { error: read.error }
  const nextList = [...read.list, rule]
  const payload = read.shape === 'array' ? nextList : { rules: nextList }
  let backup = ''
  try {
    if (fs.existsSync(file)) {
      backup = file + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-')
      fs.copyFileSync(file, backup)
    }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n')
    fs.renameSync(tmp, file)
    return { ok: true, file, rules: nextList.length, backup }
  } catch (error) {
    return { error: '写入失败：' + (error instanceof Error ? error.message : String(error)) }
  }
}
