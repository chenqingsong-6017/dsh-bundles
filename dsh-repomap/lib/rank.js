/**
 * 图排序（借鉴 Aider repo map 的 PageRank 思路，零依赖实现）。
 *
 * 来源：aider/repomap.py 的 get_ranked_tags（tree-sitter 符号 + 引用图 + PageRank + 标识符重要性乘子）。
 * 取经台账 id：aider-repomap-pagerank（_ops/upstream-ledger.json）。
 * 取舍：
 *   - 不引 networkx：power iteration 手写（~40 行），保持插件零依赖；
 *   - 不做个人化（没有 chat 文件上下文），但保留标识符形状/长度/定义数三条乘子——
 *     它们是 Aider 里与「这个名字值不值得占预算」相关的启发式，不依赖调用方状态；
 *   - 输出仍是整数 score（相对重要性 ×1e6 取整），tool schema 与调用方不用改。
 */

const DAMPING = 0.85
const EPSILON = 1e-10
const MAX_ITERATIONS = 100
const SCORE_SCALE = 1e6
const SHAPED_IDENT_BONUS = 10
const SHAPED_IDENT_MIN_LENGTH = 8
const LEADING_UNDERSCORE_PENALTY = 0.1
const MANY_DEFINERS_THRESHOLD = 5
const MANY_DEFINERS_PENALTY = 0.1

/** 标识符重要性乘子：长且带命名风格的名字更有可能是真接口（Aider 同款启发式）。 */
export function identifierWeight(name, definerCount) {
  const shaped =
    name.includes('_') || name.includes('-') || (/[a-z]/.test(name) && /[A-Z]/.test(name))
  let weight = 1
  if (shaped && name.length >= SHAPED_IDENT_MIN_LENGTH) weight *= SHAPED_IDENT_BONUS
  if (name.startsWith('_')) weight *= LEADING_UNDERSCORE_PENALTY
  if (definerCount > MANY_DEFINERS_THRESHOLD) weight *= MANY_DEFINERS_PENALTY
  return weight
}

/** 建图：referee -> definer 的有向边，权重 = 标识符乘子 × sqrt(提及次数)。 */
export function buildReferenceGraph(files) {
  const definers = new Map()
  for (const file of files) {
    for (const symbol of file.symbols) {
      if (!definers.has(symbol.name)) definers.set(symbol.name, new Set())
      definers.get(symbol.name).add(file.rel)
    }
  }
  const edges = new Map()
  const outWeight = new Map()
  for (const file of files) {
    for (const [name, count] of file.words) {
      const defs = definers.get(name)
      if (!defs) continue
      const weight = identifierWeight(name, defs.size) * Math.sqrt(count)
      for (const definer of defs) {
        // 自引用不是「被别处使用」的证据：旧口径显式扣掉 own count，图里也不加自边。
        if (definer === file.rel) continue
        if (!edges.has(file.rel)) edges.set(file.rel, new Map())
        const row = edges.get(file.rel)
        row.set(definer, (row.get(definer) ?? 0) + weight)
        outWeight.set(file.rel, (outWeight.get(file.rel) ?? 0) + weight)
      }
    }
  }
  return { edges, outWeight }
}

/** PageRank（power iteration）；无出边的节点按 dangling 质量均分，保证收敛与守恒。 */
export function pageRank(files, edges, outWeight) {
  const n = files.length
  const base = (1 - DAMPING) / n
  const rank = new Map(files.map((file) => [file.rel, 1 / n]))
  const incoming = new Map(files.map((file) => [file.rel, []]))
  for (const [referee, row] of edges) {
    for (const [definer, weight] of row) {
      const bucket = incoming.get(definer)
      if (bucket !== undefined) bucket.push([referee, weight])
    }
  }
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
    let dangling = 0
    for (const file of files) if (!edges.has(file.rel)) dangling += rank.get(file.rel)
    const next = new Map()
    let delta = 0
    for (const file of files) {
      let sum = 0
      for (const [referee, weight] of incoming.get(file.rel) ?? []) {
        sum += (rank.get(referee) * weight) / (outWeight.get(referee) ?? 1)
      }
      const value = base + DAMPING * (sum + dangling / n)
      delta += Math.abs(value - rank.get(file.rel))
      next.set(file.rel, value)
    }
    for (const [key, value] of next) rank.set(key, value)
    if (delta < EPSILON) break
  }
  return rank
}

/** 文件得分 = 各符号收到的 rank 分发之和（与 Aider ranked_definitions 同口径）。 */
function scoreFiles(files, edges, outWeight, rank) {
  const scores = new Map()
  for (const [referee, row] of edges) {
    const refereeRank = rank.get(referee) ?? 0
    const outSum = outWeight.get(referee) ?? 1
    for (const [definer, weight] of row) {
      scores.set(definer, (scores.get(definer) ?? 0) + (refereeRank * weight) / outSum)
    }
  }
  for (const file of files) {
    file.score = Math.round((scores.get(file.rel) ?? 0) * SCORE_SCALE)
  }
}

/** 对外：按图排序返回新数组；空输入 / 无符号时退回「符号数 + 路径」稳定排序。 */
export function rankFilesByGraph(files) {
  if (files.length === 0) return []
  const { edges, outWeight } = buildReferenceGraph(files)
  const rank = pageRank(files, edges, outWeight)
  scoreFiles(files, edges, outWeight, rank)
  return [...files].sort(
    (a, b) => b.score - a.score || b.symbols.length - a.symbols.length || a.rel.localeCompare(b.rel),
  )
}
