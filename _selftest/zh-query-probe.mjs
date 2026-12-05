/**
 * zh-query-probe.mjs —— 用**真实用户消息**探记忆相关性门槛（只读，不改插件）。
 *
 * 为什么需要它：LoCoMo 的条目只有 {id,text}，aliases / tags / 中文同义全部不参与，
 * 真机制在外部基准上不可测。而自撰用例（97.1%）不可信。两个极端之间需要一个中间判据：
 * **真实问法 × 真实记忆库**——只测「会不会把无关记忆注入」，能证伪，且标注成本低。
 *
 * 做法：从会话转录（dsh-home/sessions/**\/session.v4.jsonl.zstd，多帧 zstd）里抽
 * data.source.kind === 'user' 的真实消息，配当前记忆库，跑 relevanceCoverage + gateDecision，
 * 输出一张待标注表：这条 query 会不会注入？注入了哪条？对不对？
 *
 * 用法：node _selftest/zh-query-probe.mjs [--limit 120] [--min 3] [--max 60]
 * 产出：D:\AI\dsh-data\eval\zh\probe-<日期>.md 与 .json
 *
 * 标注口径：判定列填 √（注入的条目确实该给）或 ×（不该给＝误注入），留空＝未标。
 * 全部标完，「×条数 ÷ 已标条数」就是误注入率——这是自撰基准给不了、LoCoMo 测不到的那个数。
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import zlib from 'node:zlib'
import { scoreEntries, relevanceCoverage, gateDecision } from '../dsh-memory/lib/score.js'
import { RELEVANT_COMPOSITE_MARGIN } from '../dsh-memory/lib/constants.js'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const SESSIONS = argOf('sessions', 'D:\\AI\\dsh-data\\dsh-home\\sessions')
const MEM = argOf('mem', 'D:\\AI\\dsh-data\\memory\\memory.json')
const LIMIT = Number(argOf('limit', '120'))
const MIN = Number(argOf('min', '3'))
const MAX = Number(argOf('max', '60'))

/* ---------- 多帧 zstd：Node 的解压只吃第一帧，按魔数切帧，失败则吞下一帧重试 ---------- */
function readZstdFrames(buf) {
  const pos = []
  for (let i = 0; i < buf.length - 3; i += 1) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) pos.push(i)
  }
  const chunks = []
  let i = 0
  while (i < pos.length) {
    let ok = false
    for (let j = i + 1; j <= pos.length; j += 1) {
      const end = j < pos.length ? pos[j] : buf.length
      try {
        chunks.push(zlib.zstdDecompressSync(buf.subarray(pos[i], end)))
        i = j
        ok = true
        break
      } catch {
        /* 假魔数切点：把下一帧一起吞进来再试 */
      }
    }
    if (!ok) i += 1
  }
  return Buffer.concat(chunks).toString('utf8')
}

function walkSessionFiles(root) {
  const out = []
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    let items
    try {
      items = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const it of items) {
      const p = join(dir, it.name)
      if (it.isDirectory()) stack.push(p)
      else if (it.name === 'session.v4.jsonl.zstd') out.push(p)
    }
  }
  return out
}

/* ---------- 抽真实用户消息 ---------- */
const isCjk = (s) => /[\u4e00-\u9fa5]/.test(s)
const queries = new Map()
const files = walkSessionFiles(SESSIONS)
let sessionCount = 0
let rawUserMsgs = 0
for (const file of files) {
  let text
  try {
    text = readZstdFrames(readFileSync(file))
  } catch {
    continue
  }
  sessionCount += 1
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    let rec
    try {
      rec = JSON.parse(line)
    } catch {
      continue
    }
    if (rec?.type !== 'user/message') continue
    if (rec?.data?.source?.kind !== 'user') continue
    const parts = Array.isArray(rec?.data?.content) ? rec.data.content : []
    const msg = parts.filter((p) => p?.type === 'text').map((p) => String(p.text ?? '')).join(' ').trim()
    if (!msg) continue
    rawUserMsgs += 1
    const q = msg.replace(/\s+/g, ' ').trim()
    if (q.length < MIN || q.length > MAX) continue
    if (q.startsWith('/') || q.startsWith('http')) continue
    if (q.includes('<') || q.includes('```')) continue
    if (!isCjk(q)) continue
    if (!queries.has(q)) queries.set(q, 0)
    queries.set(q, queries.get(q) + 1)
  }
}

/* ---------- 记忆库 ---------- */
const store = JSON.parse(readFileSync(MEM, 'utf8'))
const entries = (store.entries || []).filter((e) => !e.supersededBy && e.status !== 'deprecated')

/* ---------- 逐条探 ---------- */
// 2026-11-14 修正：原先直接把 coverageReport.docMatched 的 value 当 rankEvidence 传，
// 而生产 lib/render.js:172-176 传的是 { units:<数字>, matchedDf:[], coverage:byId }。
// 传错形状会让 gateDecision 退回「覆盖率 top」的单位数（lib/score.js:167），护栏判错对象。
function rankEvidenceOf(cov, rankTopId) {
  const matched = rankTopId === null || rankTopId === undefined ? undefined : cov.docMatched?.get?.(rankTopId)
  return {
    units: matched ? matched.units.length : 0,
    matchedDf: matched ? matched.matchedDf : [],
    coverage: rankTopId === null || rankTopId === undefined ? 0 : (cov.byId?.get?.(rankTopId) ?? 0),
  }
}

const rows = []
for (const [q, freq] of queries) {
  const cov = relevanceCoverage(entries, q)
  const ranked = scoreEntries(entries, q).sort((a, b) => b.score - a.score)
  const rankTop = ranked[0]
  const rankTopId = rankTop?.entry?.id ?? null
  const agree = Boolean(rankTop && cov.topId && rankTop.entry.id === cov.topId)
  const gate = gateDecision({
    coverage: cov.coverage,
    matchedUnits: cov.matchedUnits,
    matchedDf: cov.matchedDf,
    unitCount: cov.unitCount,
    agreeWithRanking: agree,
    rankEvidence: rankEvidenceOf(cov, rankTopId),
  })
  rows.push({
    q,
    times: freq,
    coverage: cov.coverage,
    units: cov.unitCount ?? 0,
    matched: (cov.matchedUnits || []).length,
    pass: gate.pass,
    relaxed: gate.relaxed,
    topId: rankTopId,
    topText: String(rankTop?.entry?.text ?? '').slice(0, 60),
    composite: Number(rankTop?.score ?? 0) >= RELEVANT_COMPOSITE_MARGIN,
  })
}

rows.sort((a, b) => b.coverage - a.coverage)
const shown = rows.slice(0, LIMIT)
const passCount = rows.filter((r) => r.pass).length

/* ---------- 输出 ---------- */
const outDir = join(dirname(MEM), '..', 'eval', 'zh')
mkdirSync(outDir, { recursive: true })
const stamp = new Date().toISOString().slice(0, 10)
const mdPath = join(outDir, `probe-${stamp}.md`)
const jsonPath = join(outDir, `probe-${stamp}.json`)

const lines = []
lines.push(`# 中文真实问法探针 ${stamp}`)
lines.push('')
lines.push('> **这不是生产注入率。** 本脚本只调 `relevanceCoverage` + `gateDecision`，没有生产 `render` 的 pinned / workspace / 有效期 / 合成排序 / byId / 预算裁剪，')
lines.push('> 默认输入还是迁移前的 `memory.json`（生产 bundle 配的是 `storage: sqlite`）。所以下表只能当**候选风险清单**，不能当"会注入什么"的证据。')
lines.push('> 要定性，必须拿一致性 SQLite 快照 + 生产 render 的隔离夹具重做。')
lines.push('')
lines.push('## 概览')
lines.push('')
lines.push(`- 会话文件 ${sessionCount} 个 · 原始用户消息 ${rawUserMsgs} 条 · 过滤后去重 ${queries.size} 条`)
lines.push(`- 记忆库 ${entries.length} 条（来源：${MEM}）`)
lines.push(`- 门槛放行 ${passCount} 条（${((passCount / (rows.length || 1)) * 100).toFixed(1)}%）—— **口径止于门槛，不等于注入**`)
lines.push(`- 本表按覆盖率降序取前 ${shown.length} 条（只用于挑可疑样本）`)
lines.push('')
lines.push('## 待标注')
lines.push('')
lines.push('| # | 真实问法 | 覆盖 | 单元 | 过门 | 注入条目 | 摘要 | 判定 |')
lines.push('|---|---|---|---|---|---|---|---|')
shown.forEach((r, i) => {
  const cov = (r.coverage * 100).toFixed(1) + '%'
  const gateCell = r.pass ? (r.relaxed ? '过(松)' : '过') : '—'
  const summary = r.topText.replace(/\|/g, '\\|').replace(/\n/g, ' ')
  lines.push(`| ${i + 1} | ${r.q.replace(/\|/g, '\\|')} | ${cov} | ${r.matched}/${r.units} | ${gateCell} | ${r.topId ?? '-'} | ${summary} |  |`)
})
lines.push('')
lines.push('## 怎么用这份表')
lines.push('')
lines.push('1. 只挑「过门」的行看——没过门的连门槛都没过，更不可能注入。')
lines.push('2. 看到明显不相关 → 记为**候选缺陷**，再去一致性快照上用生产 render 复现，不要直接改阈值。')
lines.push('3. 这张表**不能**算误注入率，也**不能**当回归门。')
lines.push('4. 能守中文注入行为的，只有"SQLite 一致快照 + 生产 render"的隔离夹具；LoCoMo 守不到（无 aliases/tags、不过门槛）。')

writeFileSync(mdPath, lines.join('\n'))
writeFileSync(jsonPath, JSON.stringify({
  generatedAt: new Date().toISOString(),
  sessions: sessionCount,
  rawUserMsgs,
  uniqueQueries: queries.size,
  memoryEntries: entries.length,
  passCount,
  rows,
}, null, 2))

console.log(`会话 ${sessionCount} · 原始用户消息 ${rawUserMsgs} · 去重后 ${queries.size}`)
console.log(`记忆库 ${entries.length} 条 · 会注入 ${passCount} 条（${((passCount / (rows.length || 1)) * 100).toFixed(1)}%）`)
console.log(`待标注表：${mdPath}`)
console.log(`原始数据：${jsonPath}`)
