/**
 * memory-context-report.mjs —— A 轴「上下文装配决策账」：每一轮到底给了什么、为什么没给别的。
 *
 * 为什么这条轴值得做：公开产品（Claude Code / Codex）在上下文上限时只截断，不解释决策；
 * 我们已经在 renderMemory 里做了四档降级 + 分层预算 + byId 校验，但从来没有把这个决策
 * **逐条摊开**给人看。本脚本把它变成可复核的账，供外部复算。
 *
 * 三条纪律：
 *  ① 数字来自生产 renderMemory 的 stats（full/relevant/indexed/dropped/pinnedDowngraded），不是本脚本自算；
 *  ② 「为什么没给」是**推导**：按 render.js:75-84 的同一组谓词重放过滤条件，标注 derived；
 *  ③ 只读快照，不写记忆库、不跑维护、不动 usedCount。
 *
 * 用法：node _selftest/memory-context-report.mjs [--budget 3200] [--compare-budget 1600] [--json]
 */
import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { renderMemory } from '../dsh-memory/lib/render.js'
import { isStaleEntry, isTrueAt, applicableAt, localDateOf } from '../dsh-memory/lib/entry.js'

const requireModule = createRequire(import.meta.url)
const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const SNAP_DIR = resolve(argOf('snapshot-dir', 'D:\\AI\\dsh-data\\tmp\\memory-snapshot'))
const BUDGET = Number(argOf('budget', '3200'))
const COMPARE = Number(argOf('compare-budget', '1600'))
const CWD = argOf('cwd', 'D:\\AI-date\\dsh-date\\dsh-创建')

const QUERIES = [
  { kind: 'hit', q: '记忆注入预算超了怎么处理' },
  { kind: 'hit', q: '写文件之前要先备份吗' },
  { kind: 'miss', q: '命令行批处理怎么写' },
  { kind: 'negative', q: '红烧肉要炖多久才软烂' },
]

function latestSnapshot(dir) {
  if (!existsSync(dir)) return ''
  const files = readdirSync(dir).filter((n) => n.endsWith('.db')).sort()
  return files.length === 0 ? '' : join(dir, files[files.length - 1])
}

function loadEntries(snapshot) {
  const { DatabaseSync } = requireModule('node:sqlite')
  const db = new DatabaseSync(snapshot, { readOnly: true })
  try {
    return db
      .prepare('SELECT payload FROM entries ORDER BY seq')
      .all()
      .map((row) => {
        try {
          return JSON.parse(row.payload)
        } catch {
          return null
        }
      })
      .filter((e) => e && typeof e.text === 'string')
  } finally {
    db.close()
  }
}

/** 与 render.js:75-84 同口径的过滤谓词重放（用于解释"为什么没进候选池"）。 */
function preFilterReason(entry, cwd, today) {
  if (typeof entry?.supersededBy === 'string' && entry.supersededBy !== '') return '被取代（supersededBy）'
  if (entry?.status === 'deprecated') return 'deprecated'
  if (entry?.inject === false) return 'inject:false（冷层，只检索不注入）'
  if (!isTrueAt(entry)) return '时态不成立（invalidAt 已到或 validAt 未到）'
  if (!applicableAt(entry, cwd)) return 'workspaces 不匹配当前 cwd'
  return ''
}

function report(entries, query, budget, cwd) {
  const stats = {}
  const block = renderMemory(entries, { query, cwd, maxInjectChars: budget, stats })
  const byId = new Map(entries.map((e) => [e.id, e]))
  const today = localDateOf()
  const injected = new Set([...(stats.full || []), ...(stats.relevant || [])])
  const indexesd = new Set([...(stats.indexed || []), ...(stats.compact || [])])
  const downgraded = new Set(stats.pinnedDowngraded || [])

  const why = []
  for (const entry of entries) {
    if (injected.has(entry.id)) continue
    const pre = preFilterReason(entry, cwd, today)
    let reason = pre
    if (reason === '') {
      if (downgraded.has(entry.id)) reason = 'pinned 配额溢出 → 降级为索引行'
      else if (indexesd.has(entry.id)) reason = '进了索引层（只给 id/摘要，不给全文）'
      else if (isStaleEntry(entry, today)) reason = '过期（staleAfter 已过）→ 不给全文'
      else reason = '未过相关性门槛或未进预算（推导）'
    }
    why.push({ id: entry.id, reason })
  }

  return {
    query,
    budget,
    blockChars: block.length,
    coverage: stats.relevanceCoverage,
    pinned: (stats.full || []).length,
    relevant: (stats.relevant || []).length,
    indexed: (stats.indexed || []).length + (stats.compact || []).length,
    dropped: (stats.dropped || []).length,
    injectedChars: stats.fullChars !== undefined || stats.indexedChars !== undefined
      ? { full: stats.fullChars, indexed: stats.indexedChars }
      : null,
    whyNot: why,
  }
}

const snapshot = latestSnapshot(SNAP_DIR)
if (snapshot === '') {
  console.error('没找到快照。先跑 node _selftest/memory-snapshot.mjs')
  process.exit(2)
}
const entries = loadEntries(snapshot)
const total = entries.length
console.log('快照 ' + snapshot)
console.log('条目 ' + total + ' · cwd ' + CWD + ' · 预算 ' + BUDGET + '（对照 ' + COMPARE + '）')
console.log('')

const rows = []
for (const item of QUERIES) {
  const main = report(entries, item.q, BUDGET, CWD)
  const tight = report(entries, item.q, COMPARE, CWD)
  rows.push({ kind: item.kind, main, tight })
  console.log('【' + item.q + '】 覆盖 ' + (main.coverage === undefined ? '-' : (main.coverage * 100).toFixed(1) + '%'))
  console.log(
    '  预算 ' + BUDGET + '：注入 ' + (main.pinned + main.relevant) + ' 条（pinned ' + main.pinned + ' / relevant ' + main.relevant +
      '）· 索引 ' + main.indexed + ' 条 · 出局 ' + main.dropped + ' 条 · 块 ' + main.blockChars + ' 字',
  )
  console.log(
    '  预算 ' + COMPARE + '：注入 ' + (tight.pinned + tight.relevant) + ' 条 · 索引 ' + tight.indexed +
      ' 条 · 出局 ' + tight.dropped + ' 条 · 块 ' + tight.blockChars + ' 字',
  )
  const counts = new Map()
  for (const w of main.whyNot) counts.set(w.reason, (counts.get(w.reason) || 0) + 1)
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4)
  console.log('  为什么没给（前四类）：' + top.map(([r, c]) => r + ' ×' + c).join('；'))
  console.log('')
}

const outDir = join(SNAP_DIR, 'context-report-' + new Date().toISOString().slice(0, 10) + '.json')
mkdirSync(SNAP_DIR, { recursive: true })
writeFileSync(outDir, JSON.stringify({
  generatedAt: new Date().toISOString(),
  snapshot,
  entries: total,
  cwd: CWD,
  budget: BUDGET,
  compareBudget: COMPARE,
  source: 'renderMemory 生产路径；whyNot 为按 render.js:75-84 谓词推导',
  rows,
}, null, 2))
console.log('账本 ' + outDir)
