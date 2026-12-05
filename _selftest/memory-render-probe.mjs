/**
 * memory-render-probe.mjs —— 用**生产渲染函数**跑真实/负例查询，测「实际注入」而不是「门槛放行」。
 *
 * 与前一代探针（zh-query-probe.mjs）的区别，也是它存在的理由：
 *  - 数据：读一致性 SQLite 快照（memory-snapshot.mjs 产出），源库 readOnly，不读旧 memory.json；
 *  - 路径：调生产 `renderMemory`（pinned 配额 / cwd 工作区过滤 / 有效期 / 合成排序 / byId 校验 /
 *    预算裁剪全在内），因此 stats 里的 full / relevant / indexed / dropped 就是真实注入结果；
 *  - 判定：不再拿 gate.pass 当"注入"，只看**哪些条目真的进了 full**。
 *
 * 用法：node _selftest/memory-render-probe.mjs [--snapshot <file>] [--budget 3200] [--json]
 *       node _selftest/memory-render-probe.mjs --self-test   # 反例自检（能红）
 *
 * 注意：本脚本只读快照；不写记忆库、不更新 usedCount、不跑维护。
 */
import { readFileSync, existsSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { renderMemory } from '../dsh-memory/lib/render.js'

const requireModule = createRequire(import.meta.url)
const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback
}
const SNAP_DIR = resolve(argOf('snapshot-dir', 'D:\\AI\\dsh-data\\tmp\\memory-snapshot'))
const BUDGET = Number(argOf('budget', '3200'))
const SCOPE_CWD = argOf('cwd', 'D:\\AI-date\\dsh-date\\dsh-创建')

function latestSnapshot(dir) {
  if (!existsSync(dir)) return ''
  const files = readdirSync(dir)
    .filter((n) => n.endsWith('.db'))
    .sort()
  return files.length === 0 ? '' : join(dir, files[files.length - 1])
}

function loadEntries(snapshot) {
  const { DatabaseSync } = requireModule('node:sqlite')
  const db = new DatabaseSync(snapshot, { readOnly: true })
  try {
    const rows = db.prepare('SELECT payload FROM entries ORDER BY seq').all()
    const entries = []
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.payload)
        if (parsed !== null && typeof parsed === 'object' && typeof parsed.text === 'string') entries.push(parsed)
      } catch {
        /* 单条坏 payload 跳过，与插件加载口径一致 */
      }
    }
    return entries
  } finally {
    db.close()
  }
}

/**
 * 用例集：分三类
 *  - risky：此前 zh-query-probe 标出的可疑短句（要验证是否真注入无关条目）
 *  - expect-hit：应当拿到全文的明确问法（漏注入是另一种病）
 *  - negative：明显无关的负例（**这条被注入就是误注入**）
 */
export const CASES = [
  { kind: 'risky', q: '我自己的理解是，如GitHub，GitHub是啥，做啥的，有啥用' },
  { kind: 'risky', q: '做，标准世界级别' },
  { kind: 'risky', q: '不用，那是创建的事情' },
  { kind: 'risky', q: 'deepseek在那' },
  { kind: 'expect-hit', q: '记忆注入预算超了怎么处理' },
  { kind: 'expect-hit', q: '命令行批处理怎么写' },
  { kind: 'negative', q: '今天北京天气怎么样适合去爬香山吗' },
  { kind: 'negative', q: '帮我写一个快速排序的 Python 实现' },
  { kind: 'negative', q: '红烧肉要炖多久才软烂' },
  { kind: 'negative', q: '推荐几部 2024 年的科幻电影' },
]

function runCase(entries, item, cwd, budget) {
  const stats = {}
  const block = renderMemory(entries, { query: item.q, cwd, maxInjectChars: budget, stats })
  const shot = (entry) => String(entry?.text ?? '').replace(/\s+/g, ' ').slice(0, 48)
  // 重要：stats.full 只装 pinned 层（render.js:373），相关层在 stats.relevant（:374）。
  // 两者都拿到**全文**，所以"本轮被注入了什么"= full + relevant；只看 full 会把注入读成 0。
  const pinnedIds = stats.full || []
  const relevantIds = stats.relevant || []
  const byId = new Map(entries.map((e) => [e.id, e]))
  const pack = (id) => ({ id, text: shot(byId.get(id)) })
  return {
    kind: item.kind,
    q: item.q,
    coverage: stats.relevanceCoverage,
    pinned: pinnedIds.map(pack),
    relevant: relevantIds.map(pack),
    injectedCount: pinnedIds.length + relevantIds.length,
    indexedCount: (stats.indexed || []).length,
    droppedCount: (stats.dropped || []).length,
    blockChars: block.length,
    pinnedDowngraded: (stats.pinnedDowngraded || []).length,
  }
}

function selfTest() {
  const entries = [
    { id: 'r1', text: '规则：删除前必须先备份', kind: 'rule', pinned: true },
    { id: 'f1', text: '记忆注入预算默认 3200 字符', kind: 'fact', tags: ['memory'] },
    { id: 'f2', text: '茄子要先用盐腌十分钟', kind: 'fact' },
  ]
  const cases = []
  const hit = runCase(entries, { kind: 'expect-hit', q: '记忆注入预算' }, 'D:/tmp', 3200)
  cases.push(['明确问法应触发查询驱动的注入', hit.relevant.length > 0])
  // 负例只能断言「查询驱动层为空」：pinned 硬规则按设计无条件在场，与 query 无关，
  // 把它算成误注入会把设计行为误判成缺陷（本探针第一版就踩了这个）。
  const neg = runCase(entries, { kind: 'negative', q: '红烧肉要炖多久' }, 'D:/tmp', 3200)
  cases.push(['无关问法不得触发相关层注入', neg.relevant.length === 0])
  const starved = runCase(entries, { kind: 'x', q: '记忆注入预算' }, 'D:/tmp', 60)
  cases.push(['极小预算下不崩且注入不增', starved.blockChars > 0 && starved.injectedCount <= hit.injectedCount])
  const bad = cases.filter((c) => !c[1])
  if (bad.length > 0) {
    console.error('自检失败：' + bad.map((c) => c[0]).join('；'))
    return 1
  }
  console.log('自检通过：' + cases.length + '/' + cases.length + '（命中/负例/预算三向都能按期望判）')
  return 0
}

if (argv.includes('--self-test')) process.exit(selfTest())

const snapshot = argOf('snapshot', '') || latestSnapshot(SNAP_DIR)
if (snapshot === '' || !existsSync(snapshot)) {
  console.error('没找到快照：' + SNAP_DIR + '。先跑 node _selftest/memory-snapshot.mjs')
  process.exit(2)
}
const entries = loadEntries(snapshot)
const rows = CASES.map((item) => runCase(entries, item, SCOPE_CWD, BUDGET))

const label = { risky: '可疑短句', 'expect-hit': '应命中', negative: '负例' }
console.log('快照 ' + snapshot)
console.log('条目 ' + entries.length + ' · 预算 ' + BUDGET + ' · cwd ' + SCOPE_CWD)
console.log('')
console.log('类别'.padEnd(10) + '覆盖'.padStart(7) + '注入'.padStart(5) + '索引'.padStart(5) + '出局'.padStart(5) + '  问法')
for (const r of rows) {
  const head =
    String(label[r.kind] || r.kind).padEnd(10) +
    (r.coverage === undefined ? '-' : (r.coverage * 100).toFixed(1) + '%').padStart(7) +
    String(r.injectedCount).padStart(5) +
    String(r.indexedCount).padStart(5) +
    String(r.droppedCount).padStart(5)
  console.log(head + '  ' + r.q.slice(0, 26))
  const detail = r.pinned.length + r.relevant.length === 0
    ? '（无全文注入）'
    : [...r.pinned.map((x) => 'P:' + x.id + '「' + x.text + '」'), ...r.relevant.map((x) => 'R:' + x.id + '「' + x.text + '」')].join(' / ')
  console.log(' '.repeat(10) + '→ ' + detail)
}

// 误注入/漏注入只按**查询驱动**层（relevant）判定；pinned 是无条件注入的硬规则，另计。
const negInjected = rows.filter((r) => r.kind === 'negative' && r.relevant.length > 0).length
const negTotal = rows.filter((r) => r.kind === 'negative').length
const missHit = rows.filter((r) => r.kind === 'expect-hit' && r.relevant.length === 0).length
const hitTotal = rows.filter((r) => r.kind === 'expect-hit').length
console.log('')
console.log('负例被注入全文：' + negInjected + '/' + negTotal + '（越接近 0 越好）')
console.log('应命中却无全文：' + missHit + '/' + hitTotal + '（越接近 0 越好）')

const reportPath = join(SNAP_DIR, 'render-probe-' + new Date().toISOString().slice(0, 10) + '.json')
mkdirSync(dirname(reportPath), { recursive: true })
writeFileSync(reportPath, JSON.stringify({
  generatedAt: new Date().toISOString(),
  snapshot,
  entries: entries.length,
  budget: BUDGET,
  cwd: SCOPE_CWD,
  path: 'renderMemory（生产注入路径）',
  summary: { negInjected, negTotal, missHit, hitTotal },
  rows,
}, null, 2))
console.log('报告 ' + reportPath)
