// 内置红线（v0.2 从 index.js 拆出）：没有配置也生效，只做 deny。
// 与 dsh-hooks 六层护栏分工：hooks 拦硬红线，这里只保留最不可逆的 7 条，避免抢同一个判断。
import { COMMAND_FIELDS, PATH_FIELDS } from './rules.js'

const SHELL_TOOLS = /^(bash|pwsh|run_code|terminal|terminal_send|exec)$/i
const WRITE_TOOLS = /^(write|edit|multi_edit|apply_patch|patch)$/i
const WRITE_VERBS = '>>?|set-content|add-content|out-file|new-item|copy-item|move-item|rename-item|remove-item|\\bcp\\b|\\bmv\\b|\\bscp\\b|\\brsync\\b|writefilesync|appendfilesync|createwritestream|writefile|copyfile|renamesync'

/** 命令/代码里只认「写动作 → 目标路径」的组合，不认孤立出现的目录名。 */
function writePair(dirPattern) {
  return new RegExp('(?:' + WRITE_VERBS + ')[^|;]{0,120}' + dirPattern, 'i')
}

export const BUILTIN_REDLINES = [
  {
    id: 'rm-root',
    name: '删除根目录',
    decision: 'deny',
    tools: SHELL_TOOLS,
    match: /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\s+(?:--no-preserve-root\s+)?["']?\/(?=["'\s*]|$)/i,
    fields: COMMAND_FIELDS,
    reason: '命令行里有递归强制删除根目录，会清空整块磁盘，没有后悔药。',
  },
  {
    id: 'windows-format',
    name: '格式化磁盘',
    decision: 'deny',
    tools: SHELL_TOOLS,
    match: new RegExp('\\b' + 'format' + '\\s+[a-z]:(?=["\'\\s\\\\/]|$)|\\b' + 'format-volume\\b', 'i'),
    fields: COMMAND_FIELDS,
    reason: '命令行里有格式化磁盘的调用，会格式化整个分区。',
  },
  {
    id: 'vssadmin-shadows',
    name: '删除卷影副本',
    decision: 'deny',
    tools: SHELL_TOOLS,
    match: /\bvssadmin\s+delete\s+shadows\b/i,
    fields: COMMAND_FIELDS,
    reason: '命令里有删除卷影副本的动作，会删掉系统还原点与卷影备份。',
  },
  {
    id: 'ssh-write-path',
    name: '写 .ssh 目录',
    decision: 'deny',
    tools: WRITE_TOOLS,
    match: /[\\/]\.ssh[\\/]/i,
    fields: PATH_FIELDS,
    reason: '这次调用要写 .ssh 目录，可能改动私钥或免密登录配置。',
  },
  {
    // 命令里只认「写动作 → .ssh」：只读列目录不能误拒（2026-11-01 实测）。
    id: 'ssh-write-shell',
    name: '命令写 .ssh 目录',
    decision: 'deny',
    tools: SHELL_TOOLS,
    match: writePair('[\\\\/]\\.ssh[\\\\/]'),
    fields: COMMAND_FIELDS,
    reason: '命令里有写操作指向 .ssh 目录，可能改动私钥或免密登录配置。',
  },
  {
    id: 'credentials-write-path',
    name: '写凭据文件',
    decision: 'deny',
    tools: WRITE_TOOLS,
    // 只认整段文件名 .credentials / .credentials.yaml；`.credentials-guide.md` 是文档不是凭据。
    match: /[\\/]\.credentials(\.[a-z0-9]+)?$/i,
    fields: PATH_FIELDS,
    reason: '这次调用要写 .credentials 凭据文件。',
  },
  {
    id: 'credentials-write-shell',
    name: '命令写凭据文件',
    decision: 'deny',
    tools: SHELL_TOOLS,
    match: writePair('\\.credentials(\\.[a-z0-9]+)?'),
    fields: COMMAND_FIELDS,
    reason: '命令里有写操作指向 .credentials 凭据文件。',
  },
]

/** 内置红线转成和配置规则一样的形状（tool/match 都是编译好的正则）。 */
export function compiledRedlines() {
  return BUILTIN_REDLINES.map((entry) => ({
    id: entry.id,
    name: entry.name,
    source: 'builtin',
    decision: entry.decision,
    tool: entry.tools instanceof RegExp ? entry.tools : null,
    match: entry.match instanceof RegExp ? entry.match : null,
    fields: Array.isArray(entry.fields) ? entry.fields : null,
    reason: entry.reason,
  }))
}
