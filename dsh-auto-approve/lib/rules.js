// 规则层（v0.2 从 index.js 拆出）：路径、解析、匹配、标签。纯函数，不碰 ctx。
// 为什么单独成文件：入口只装配；解析与匹配可独立单测；禁屎山要求函数 ≤50 行、CCN ≤20。
import os from 'node:os'
import path from 'node:path'

export const MAX_CONFIG_BYTES = 64 * 1024
export const DECISIONS = ['allow', 'ask', 'deny']
/** 内置红线与默认规则只看这些字段：命令/代码文本、路径。 */
export const COMMAND_FIELDS = ['command', 'code', 'script', 'text']
export const PATH_FIELDS = ['file_path', 'filePath', 'path', 'target', 'target_path', 'new_path', 'old_path']
export const DEFAULT_RULE_FIELDS = [...PATH_FIELDS, ...COMMAND_FIELDS]
export const SOURCE_LABEL = { project: '项目规则', user: '用户规则', builtin: '内置红线', classifier: 'v2 分类器', draft: '批准草稿' }

/** $DSH_HOME：优先环境变量（跟 DSH 本身一致），否则 <用户主目录>/.dsh。 */
export function dshHome(env = process.env) {
  const fromEnv = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  if (fromEnv !== '') return fromEnv
  return path.join(os.homedir(), '.dsh')
}

/** 两层规则文件的路径，项目级在前（优先）。 */
export function ruleFiles(options = {}) {
  const cwd = typeof options.cwd === 'string' ? options.cwd.trim() : ''
  const home = typeof options.dshHome === 'string' && options.dshHome.trim() !== '' ? options.dshHome.trim() : dshHome()
  const files = []
  if (cwd !== '') files.push({ file: path.join(cwd, '.dsh', 'auto-approve.json'), scope: 'project' })
  files.push({ file: path.join(home, 'auto-approve.json'), scope: 'user' })
  return files
}

/** 可选 tier（1–5 档位）归一：不写 → null（合成时按来源取默认档）。 */
function tierOf(item) {
  return typeof item.tier === 'number' && Number.isFinite(item.tier) ? Math.min(5, Math.max(1, Math.round(item.tier))) : null
}

/** 可选 priority（同档位内排序，越大越优先）归一。 */
function priorityOf(item) {
  return typeof item.priority === 'number' && Number.isFinite(item.priority) ? item.priority : 0
}

/** 字符串 → 编译好的正则；空串返回 null；坏正则记错误并返回 undefined（调用方丢弃这条）。 */
function compileRegex(value, label, errors, at) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    return new RegExp(value.trim(), 'i')
  } catch {
    errors.push(at + '：' + label + ' 不是合法正则：' + value)
    return undefined
  }
}

/** fields 归一：缺省 = 默认字段；['*'] = 整段 JSON；非空字符串数组 = 指定字段；其余 → 记错误。 */
function fieldsOf(item, errors, at) {
  if (item.fields === undefined) return { fields: DEFAULT_RULE_FIELDS }
  const wildcard = item.fields === '*' || (Array.isArray(item.fields) && item.fields.length === 1 && item.fields[0] === '*')
  if (wildcard) return { fields: null }
  const list = Array.isArray(item.fields) ? item.fields.filter((entry) => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim()) : []
  if (list.length === 0) {
    errors.push(at + '：fields 必须是非空字符串数组（如 ["command"]），要匹配整段参数写 ["*"]')
    return { error: true }
  }
  return { fields: list }
}

/** 解析一条规则；坏规则返回 null 并往 errors 里记一条，不连累整份文件。 */
function parseRuleItem(item, index, source, errors) {
  const at = '第 ' + (index + 1) + ' 条'
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    errors.push(at + '：不是对象')
    return null
  }
  const decision = DECISIONS.includes(item.decision) ? item.decision : ''
  if (decision === '') {
    errors.push(at + '：decision 必须是 allow / ask / deny')
    return null
  }
  const tool = compileRegex(item.tool, 'tool', errors, at)
  if (tool === undefined) return null
  const match = compileRegex(item.match, 'match', errors, at)
  if (match === undefined) return null
  const fieldState = fieldsOf(item, errors, at)
  if (fieldState.error === true) return null
  const name = typeof item.name === 'string' && item.name.trim() !== '' ? item.name.trim() : '#' + (index + 1)
  return {
    name,
    source,
    decision,
    tool,
    match,
    fields: fieldState.fields,
    tier: tierOf(item),
    priority: priorityOf(item),
    reason: typeof item.reason === 'string' ? item.reason.trim() : '',
  }
}

/** 解析一份规则文件。永不抛错：顶层可以是数组，也可以是 { rules: [...] }。 */
export function parseRulesConfig(raw, source = 'user') {
  let data
  try {
    data = JSON.parse(String(raw ?? ''))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { rules: [], errors: ['不是合法 JSON：' + message] }
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.rules) ? data.rules : null
  if (list === null) return { rules: [], errors: ['顶层应是数组，或含 rules 数组的对象'] }
  const errors = []
  const rules = []
  for (const [index, item] of list.entries()) {
    const rule = parseRuleItem(item, index, source, errors)
    if (rule !== null) rules.push(rule)
  }
  return { rules, errors }
}

/** 工具参数转成一段可匹配的文本；不可 JSON 化时退回空串（规则不命中，不抛错）。 */
export function argText(args) {
  try {
    const rendered = JSON.stringify(args)
    return typeof rendered === 'string' ? rendered : ''
  } catch {
    return ''
  }
}

/** 取 params 里指定字段的字符串值，用于「只查路径/命令，不查文件内容」。 */
export function fieldTexts(args, fields) {
  const texts = []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return texts
  for (const key of fields) {
    const value = args[key]
    if (typeof value === 'string' && value !== '') texts.push(value)
  }
  return texts
}

/** 一条规则是否命中这次调用（tool 过滤工具名，match 过滤参数文本；都不写 = 全命中）。 */
export function ruleMatches(rule, toolName, argsJson, args) {
  if (rule === null || rule === undefined) return false
  if (rule.tool instanceof RegExp && !rule.tool.test(String(toolName ?? ''))) return false
  if (rule.match instanceof RegExp) {
    const fields = Array.isArray(rule.fields) && rule.fields.length > 0 ? rule.fields : null
    if (fields === null) return rule.match.test(String(argsJson ?? ''))
    const texts = fieldTexts(args, fields)
    if (texts.length === 0) return false
    return texts.some((piece) => rule.match.test(piece))
  }
  return true
}

/** 命中规则的人话标签：项目规则「禁止删库」。 */
export function ruleLabel(rule) {
  if (rule === null || rule === undefined) return ''
  const source = SOURCE_LABEL[rule.source] ?? '规则'
  return source + '「' + String(rule.name ?? '未命名') + '」'
}
