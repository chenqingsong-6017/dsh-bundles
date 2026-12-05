/**
 * locomo-ablation.mjs —— LoCoMo 上的检索层消融实验（只读，不改插件源码）。
 *
 * 为什么要有这个：`memory-locomo.mjs --compare` 只报「我们 vs 朴素 BM25」两个数，
 * 看不出分数差来自哪一项机制。本脚本把打分拆成可单独开关的部件，逐项关掉看分数怎么变。
 * 判据：**关掉某项分数不降甚至上升 → 该项在这个基准上是纯负债。**
 *
 * 先决条件（脚本自己会验，不通过就 exit 1）：
 *   1. 参数化重写在「全开」时必须与插件的 scoreEntries 逐条一致 —— 否则消融不可信。
 *   2. 报告本基准**能测什么、不能测什么**（见「可测范围」一节）。
 *
 * 用法：node _selftest/locomo-ablation.mjs [--data <locomo10.json>] [--k 5] [--repeat 1]
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { scoreEntries, scoreEntriesStrict, bm25Doc } from '../dsh-memory/lib/score.js'
import { tokenize, expandQuery } from '../dsh-memory/lib/text.js'
import { isStaleEntry, localDateOf } from '../dsh-memory/lib/entry.js'
import { BM25_ALIAS_WEIGHT, BM25_B, BM25_K1, BM25_TAG_WEIGHT, STALE_PENALTY } from '../dsh-memory/lib/constants.js'

const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const DATA = argOf('data', 'D:\\AI\\dsh-data\\eval\\locomo\\data\\locomo10.json')
const K = Number(argOf('k', '5'))
const CATEGORY = { 1: 'multi-hop', 2: 'temporal', 3: 'open-domain', 4: 'single-hop', 5: 'adversarial' }

/* ---------- 参数化重写：与 lib/score.js 的 scoreEntries 逐行对应，只把三个权重变成参数 ---------- */
function scoreVariant(entries, query, opts = {}) {
  const aliasWeight = opts.aliasWeight ?? BM25_ALIAS_WEIGHT
  const tagWeight = opts.tagWeight ?? BM25_TAG_WEIGHT
  const expand = opts.expand ?? true
  const docs = (Array.isArray(entries) ? entries : []).map(bm25Doc)
  if (docs.length === 0) return []
  const queryTerms = tokenize(query)
  const expansion = expand ? expandQuery(query) : new Map()
  if (queryTerms.size === 0 && expansion.size === 0) return docs.map((doc) => ({ entry: doc.entry, score: 0 }))
  const weights = new Map()
  for (const term of queryTerms.keys()) weights.set(term, 1)
  for (const [term, weight] of expansion) if (!weights.has(term)) weights.set(term, weight)
  let totalLength = 0
  for (const doc of docs) totalLength += doc.length
  const avgLength = totalLength / docs.length || 1
  const df = new Map()
  for (const term of weights.keys()) df.set(term, docs.filter((doc) => doc.terms.has(term)).length)
  const today = localDateOf()
  return docs.map((doc) => {
    let score = 0
    for (const [term, weight] of weights) {
      const frequency = doc.terms.get(term) ?? 0
      if (frequency === 0) continue
      const hit = df.get(term) ?? 0
      const idf = Math.log(1 + (docs.length - hit + 0.5) / (hit + 0.5))
      const tagBoost = doc.tagText.includes(term) ? tagWeight : 1
      const aliasBoost = doc.aliasTerms.has(term) ? aliasWeight : 1
      score += weight * tagBoost * aliasBoost * idf * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + (BM25_B * doc.length) / avgLength)))
    }
    if (isStaleEntry(doc.entry, today)) score *= STALE_PENALTY
    return { entry: doc.entry, score }
  })
}

function buildEntries(conversation) {
  const entries = []
  for (const [key, value] of Object.entries(conversation)) {
    if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
    for (const turn of value) {
      if (!turn || !turn.dia_id) continue
      entries.push({ id: turn.dia_id, text: (turn.speaker || '') + ': ' + (turn.text || '') })
    }
  }
  return entries
}

const samples = JSON.parse(readFileSync(DATA, 'utf8'))

/* ---------- 可测范围：先证明这个基准能测到什么 ---------- */
const probe = { entries: 0, withAliases: 0, withTags: 0, stale: 0, qa: 0, scored: 0 }
{
  const today = localDateOf()
  for (const sample of samples) {
    for (const e of buildEntries(sample.conversation)) {
      probe.entries += 1
      const doc = bm25Doc(e)
      if (doc.aliasTerms.size > 0) probe.withAliases += 1
      if (doc.tagText.trim() !== '') probe.withTags += 1
      if (isStaleEntry(e, today)) probe.stale += 1
    }
    for (const qa of sample.qa || []) {
      probe.qa += 1
      if (Array.isArray(qa.evidence) && qa.evidence.length > 0) probe.scored += 1
    }
  }
}

/* ---------- 对照：参数化重写必须与插件完全一致 ---------- */
{
  let mismatch = 0
  let checked = 0
  for (const sample of samples.slice(0, 2)) {
    const entries = buildEntries(sample.conversation)
    for (const qa of (sample.qa || []).slice(0, 30)) {
      const a = scoreEntries(entries, qa.question)
      const b = scoreVariant(entries, qa.question)
      const mapB = new Map(b.map((r) => [r.entry.id, r.score]))
      for (const r of a) {
        checked += 1
        if (Math.abs((mapB.get(r.entry.id) ?? 0) - r.score) > 1e-9) mismatch += 1
      }
    }
  }
  if (mismatch > 0) {
    console.error(`对照失败：${mismatch}/${checked} 条分数不一致，消融不可信，终止。`)
    process.exit(1)
  }
  console.log(`对照通过：${checked} 条分数与插件 scoreEntries 完全一致`)
}

/* ---------- 变体 ---------- */
const variants = [
  ['control', (es, q) => scoreEntries(es, q)],
  ['no-expand', (es, q) => scoreVariant(es, q, { expand: false })],
  ['no-alias-weight', (es, q) => scoreVariant(es, q, { aliasWeight: 1 })],
  ['no-tag-weight', (es, q) => scoreVariant(es, q, { tagWeight: 1 })],
  ['bare-bm25', (es, q) => scoreVariant(es, q, { expand: false, aliasWeight: 1, tagWeight: 1 })],
  ['strict-api', (es, q) => scoreEntriesStrict(es, q)],
]

const perVariant = new Map()
for (const [label] of variants) perVariant.set(label, { hit1: new Map(), hitK: new Map() })

let scoredTotal = 0
for (const sample of samples) {
  const entries = buildEntries(sample.conversation)
  for (const qa of sample.qa || []) {
    const evidence = Array.isArray(qa.evidence) ? qa.evidence : []
    if (evidence.length === 0) continue
    scoredTotal += 1
    const key = String(scoredTotal)
    for (const [label, ranker] of variants) {
      const ranked = ranker(entries, qa.question).sort((a, b) => b.score - a.score)
      const top = ranked.slice(0, K).map((r) => r.entry.id)
      const top1 = ranked[0]?.entry.id
      const st = perVariant.get(label)
      st.hit1.set(key, Boolean(top1 && evidence.includes(top1)))
      st.hitK.set(key, top.some((id) => evidence.includes(id)))
    }
  }
}

/* ---------- 统计 + 配对检验（以 control 为基准） ---------- */
const pct = (a, b) => (b === 0 ? 0 : a / b)
const controlHitK = perVariant.get('control').hitK
const rows = []
for (const [label] of variants) {
  const st = perVariant.get(label)
  let h1 = 0
  let hk = 0
  for (const v of st.hit1.values()) if (v) h1 += 1
  for (const v of st.hitK.values()) if (v) hk += 1
  // 配对：control 未中 & 变体中 = b；control 中 & 变体未中 = c
  let b = 0
  let c = 0
  for (const [key, v] of st.hitK) {
    const base = controlHitK.get(key) === true
    if (!base && v) b += 1
    if (base && !v) c += 1
  }
  const n = b + c
  const z = n === 0 ? 0 : (Math.abs(b - c) - 1) / Math.sqrt(n)
  const p = n === 0 ? 1 : Math.min(1, 2 * (1 - normCdf(Math.max(0, z))))
  rows.push({ label, recallAt1: pct(h1, scoredTotal), recallAtK: pct(hk, scoredTotal), better: b, worse: c, p })
}

function normCdf(x) {
  // Abramowitz–Stegun 7.1.26 近似，误差 < 1.5e-7
  const t = 1 / (1 + 0.2316419 * Math.abs(x))
  const d = 0.3989423 * Math.exp((-x * x) / 2)
  const poly = t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))))
  return x >= 0 ? 1 - d * poly : d * poly
}

console.log('')
console.log('可测范围（本基准的结构决定）')
console.log(`  条目 ${probe.entries} · 带 aliases ${probe.withAliases} · 带 tags ${probe.withTags} · 过期 ${probe.stale}`)
console.log(`  可评分 QA ${scoredTotal} / 总 QA ${probe.qa} · K=${K}`)
console.log('')
console.log('变体'.padEnd(18) + 'recall@1'.padStart(10) + 'recall@' + K + ' 变化(中/丢)'.padStart(16) + '  p'.padStart(9))
for (const r of rows) {
  const delta = r.better - r.worse
  const sign = delta > 0 ? '+' : ''
  console.log(
    r.label.padEnd(18) +
      (r.recallAt1 * 100).toFixed(1).padStart(9) + '%' +
      (r.recallAtK * 100).toFixed(1).padStart(9) + '%' +
      `${sign}${delta} (${r.better}/${r.worse})`.padStart(16) +
      r.p.toFixed(3).padStart(9),
  )
}

const outPath = join(dirname(DATA), 'ablation-' + new Date().toISOString().slice(0, 10) + '.json')
mkdirSync(dirname(outPath), { recursive: true })
writeFileSync(outPath, JSON.stringify({
  generatedAt: new Date().toISOString(),
  data: DATA,
  k: K,
  metric: 'retrieval-evidence-hit',
  note: '仅检索层；配对检验以 control 为基准；p 为 McNemar 正态近似（双侧）',
  probe,
  rows,
}, null, 2))
console.log('')
console.log('报告已写入 ' + outPath)
console.log('解读：变化列的「中/丢」= 相对 control 新命中 / 丢失 的 QA 条数；p>0.05 视为与 control 无显著差别。')
