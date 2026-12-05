/**
 * zh-label-sheet.mjs —— 用真实问法生成「相关条目数」标注表，用来决定 MAX_RELEVANT 该是几。
 *
 * 为什么只让人填一个数字：全量相关性标注成本高到不会有人做完。
 * 我们只需要回答一个问题——**同一条真实问法，库里到底有几条是真正相关的**，
 * 因为现在 `MAX_RELEVANT = 2` 是硬编码的，若真实分布里有相当比例 >2，那就是硬漏。
 *
 * 做法：真实会话消息 → 过滤 → 生产口径挑候选（inject!=false / 时态成立 / 工作区适用）
 *      → 按 byId 覆盖率取前 5 → 出一张表，每行只填「相关编号」或「无」。
 *
 * 用法：
 *   node _selftest/zh-label-sheet.mjs                # 生成标注表
 *   node _selftest/zh-label-sheet.mjs --score        # 读回标注，出分布与结论
 * 产出：D:\AI\dsh-data\tmp\label\label-sheet-<日期>.md / .json
 * 隐私：候选摘要只落 tmp；不写记忆库、不改 usedCount。
 */
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { scoreEntries, relevanceCoverage } from '../dsh-memory/lib/score.js'
import { isTrueAt, applicableAt } from '../dsh-memory/lib/entry.js'

const requireModule = createRequire(import.meta.url)
const argv = process.argv.slice(2)
const LIMIT = Number((argv.indexOf('--limit') >= 0 && argv[argv.indexOf('--limit') + 1]) || 30)
const CWD = 'D:\\AI-date\\dsh-date\\dsh-创建'
const SNAP_DIR = 'D:\\AI\\dsh-data\\tmp\\memory-snapshot'
const LABEL_DIR = 'D:\\AI\\dsh-data\\tmp\\label'
const SESSIONS = 'D:\\AI\\dsh-data\\dsh-home\\sessions'
const TOP = 5

function readZstdFrames(buf) {
  const magic = [0x28, 0xb5, 0x2f, 0xfd]
  const pos = []
  for (let i = 0; i < buf.length - 3; i += 1) if (magic.every((b, k) => buf[i + k] === b)) pos.push(i)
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
        /* 假魔数切点，吞下一帧再试 */
      }
    }
    if (!ok) i += 1
  }
  return Buffer.concat(chunks).toString('utf8')
}

function walk(root) {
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

function realQueries() {
  const seen = new Set()
  const out = []
  for (const file of walk(SESSIONS)) {
    let text
    try {
      text = readZstdFrames(readFileSync(file))
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let rec
      try {
        rec = JSON.parse(line)
      } catch {
        continue
      }
      if (rec?.type !== 'user/message' || rec?.data?.source?.kind !== 'user') continue
      const msg = (rec.data.content || [])
        .filter((p) => p?.type === 'text')
        .map((p) => String(p.text ?? ''))
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (msg.length < 12 || msg.length > 40) continue
      if (!/[\u4e00-\u9fa5]/.test(msg)) continue
      if (msg.startsWith('/') || msg.includes('<') || seen.has(msg)) continue
      // 排除明显不可判的：测试句、纯确认词、单指令
      if (/回复 ?OK|测试|^好$|^做$|^继续$|^嗯+$|^对$/.test(msg)) continue
      seen.add(msg)
      out.push(msg)
    }
  }
  return out
}

function latestSnapshot() {
  if (!existsSync(SNAP_DIR)) return ''
  const files = readdirSync(SNAP_DIR).filter((n) => n.endsWith('.db')).sort()
  return files.length === 0 ? '' : join(SNAP_DIR, files[files.length - 1])
}

function loadEntries(snapshot) {
  const { DatabaseSync } = requireModule('node:sqlite')
  const db = new DatabaseSync(snapshot, { readOnly: true })
  try {
    return db
      .prepare('SELECT payload FROM entries ORDER BY seq')
      .all()
      .map((r) => {
        try {
          return JSON.parse(r.payload)
        } catch {
          return null
        }
      })
      .filter((e) => e && typeof e.text === 'string')
  } finally {
    db.close()
  }
}

const snapshot = latestSnapshot()
if (snapshot === '') {
  console.error('没找到快照，先跑 memory-snapshot.mjs')
  process.exit(2)
}
const entries = loadEntries(snapshot)
const pool = entries.filter((e) => e.inject !== false && isTrueAt(e) && applicableAt(e, CWD))

if (argv.includes('--score')) {
  const file = join(LABEL_DIR, 'label-sheet-' + new Date().toISOString().slice(0, 10) + '.json')
  if (!existsSync(file)) {
    console.error('还没生成标注表：' + file)
    process.exit(2)
  }
  const data = JSON.parse(readFileSync(file, 'utf8'))
  const labeled = data.rows.filter((r) => typeof r.answer === 'string' && r.answer.trim() !== '' && !/^(skip|不可判|\?)$/i.test(r.answer.trim()))
  if (labeled.length === 0) {
    console.error('表里还没有标注（在 md 的「相关编号」列填 1,3 或 无，再回填 json）')
    process.exit(2)
  }
  const counts = labeled.map((r) => (/无|0/.test(r.answer) ? 0 : new Set(r.answer.split(/[,，\s]+/).filter(Boolean)).size))
  const over = counts.filter((c) => c > 2).length
  const dist = counts.reduce((m, c) => ((m[c] = (m[c] || 0) + 1), m), {})
  console.log('已标注 ' + labeled.length + ' 条')
  console.log('相关条数分布 ' + JSON.stringify(dist))
  console.log('相关 > 2 条的占比 ' + ((over / labeled.length) * 100).toFixed(1) + '%（这些会被 MAX_RELEVANT=2 截断）')
  console.log(over / labeled.length > 0.2 ? '结论：MAX_RELEVANT=2 偏小，存在系统性硬漏。' : '结论：多数查询相关 ≤2，2 条基本够用。')
  process.exit(0)
}

const queries = realQueries().slice(0, LIMIT)
const rows = []
for (const q of queries) {
  const cov = relevanceCoverage(pool, q)
  const scored = scoreEntries(pool, q)
    .map((s) => ({ entry: s.entry, score: s.score, own: cov.byId?.get?.(s.entry.id) ?? 0 }))
    .filter((s) => s.own > 0)
    .sort((a, b) => b.own - a.own)
    .slice(0, TOP)
  if (scored.length === 0) continue
  rows.push({
    q,
    coverage: cov.coverage,
    candidates: scored.map((s, i) => ({ n: i + 1, id: s.entry.id, own: Number(s.own.toFixed(3)), text: String(s.entry.text).replace(/\s+/g, ' ').slice(0, 56) })),
    answer: '',
  })
}

mkdirSync(LABEL_DIR, { recursive: true })
const stamp = new Date().toISOString().slice(0, 10)
const md = []
md.push('# 相关条目数标注表 ' + stamp)
md.push('')
md.push('> 每行只需填**一个**答案：真正相关的候选编号（如 `1,3`），或 `无`。')
md.push('> 目的：决定 `MAX_RELEVANT`（当前硬编码 2）该不该放大。选中 >2 的比例高，就说明存在系统性硬漏。')
md.push('> 表在 tmp 下，含记忆摘要，别外传。')
md.push('')
md.push('| # | 真实问法 | 候选（编号·覆盖率·摘要） | 相关编号 |')
md.push('|---|---|---|---|')
rows.forEach((r, i) => {
  const cand = r.candidates.map((c) => `${c.n}. [${c.own}] ${c.text}`).join('<br>')
  md.push(`| ${i + 1} | ${r.q} | ${cand} |  |`)
})
writeFileSync(join(LABEL_DIR, `label-sheet-${stamp}.md`), md.join('\n'))
writeFileSync(join(LABEL_DIR, `label-sheet-${stamp}.json`), JSON.stringify({ generatedAt: new Date().toISOString(), snapshot, cwd: CWD, pool: pool.length, rows }, null, 2))
console.log('候选池 ' + pool.length + ' 条 · 生成 ' + rows.length + ' 行')
console.log('标注表 ' + join(LABEL_DIR, `label-sheet-${stamp}.md`))
console.log('填完把答案回填到同名 json 的 answer 字段，再跑 --score')
