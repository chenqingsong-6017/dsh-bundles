#!/usr/bin/env node
/**
 * repomap 图排序回归（2026-11-16 取经 Aider 后新增）。
 * 判据：链式引用下「被重要文件引用」应胜出——旧「引用计数」在这组里全部并列，会按路径字母序排出相反结果。
 */
import assert from 'node:assert/strict'

import {
  buildReferenceGraph,
  identifierWeight,
  pageRank,
  rankFilesByGraph,
} from '../../dsh-repomap/lib/rank.js'

let passed = 0
const ok = (label) => {
  passed += 1
  console.log('  \u2713 ' + label)
}

const makeFile = (rel, symbols, words) => ({
  rel,
  symbols: symbols.map((name) => ({ name, kind: 'def', line: 1 })),
  words: new Map(Object.entries(words)),
})

// ---------- 1. 链式引用：图排序应让「上游核心」胜出 ----------
const chain = [
  makeFile('zz_core.js', ['sharedCoreApi'], { sharedCoreApi: 1 }),
  makeFile('yy_mid.js', ['midLayerApi'], { midLayerApi: 1, sharedCoreApi: 1 }),
  makeFile('xx_top.js', ['topLevelApi'], { topLevelApi: 1, midLayerApi: 1 }),
  makeFile('ww_leaf.js', ['leafHelper'], { leafHelper: 1, topLevelApi: 1 }),
]
const ranked = rankFilesByGraph(chain)
assert.deepEqual(
  ranked.map((file) => file.rel),
  ['zz_core.js', 'yy_mid.js', 'xx_top.js', 'ww_leaf.js'],
  '链式引用应按「上游优先」排序',
)
ok('链式引用：上游核心文件排第一（旧引用计数在这里并列）')

// 旧口径（跨文件引用计数）：三份文件并列 1 分、按路径字母序会先排 xx_top.js——对证新排序不是同义反复。
const global = new Map()
for (const other of chain) for (const [word, count] of other.words) global.set(word, (global.get(word) ?? 0) + count)
const oldRanked = [...chain]
  .map((file) => {
    let score = 0
    for (const symbol of file.symbols) {
      score += Math.max(0, (global.get(symbol.name) ?? 0) - (file.words.get(symbol.name) ?? 0))
    }
    return { file, score }
  })
  .sort((a, b) => b.score - a.score || b.file.symbols.length - a.file.symbols.length || a.file.rel.localeCompare(b.file.rel))
  .map((entry) => entry.file.rel)
assert.equal(oldRanked[0], 'xx_top.js', '旧口径应按路径字母序先排 xx_top.js（反例前提）')
assert.equal(ranked[0].rel, 'zz_core.js', '新排序应让上游核心胜出')
assert.notEqual(oldRanked[0], ranked[0].rel, '新旧排序必须真的不同（否则改了个寂寞）')
ok('对证成立：旧口径先排 xx_top.js，新图排序先排 zz_core.js')

// ---------- 2. 标识符乘子 ----------
assert.equal(identifierWeight('longCamelName', 1), 10)
assert.equal(identifierWeight('_privateThing', 1), 1)
assert.equal(identifierWeight('short', 1), 1)
assert.equal(identifierWeight('longCamelName', 6), 1)
ok('标识符乘子：长命名 ×10、下划线开头 ×0.1、定义过多 ×0.1')

// ---------- 3. 建图与 PageRank 守恒 ----------
const graph = buildReferenceGraph(chain)
assert.equal(graph.edges.size, 3, '三条引用边（叶子→顶层→中层→核心）')
const rank = pageRank(chain, graph.edges, graph.outWeight)
const total = [...rank.values()].reduce((sum, value) => sum + value, 0)
assert.ok(Math.abs(total - 1) < 1e-6, 'PageRank 质量守恒（dangling 均分）')
ok('建图 3 条边；PageRank 质量守恒')

// ---------- 4. 稳定与边界 ----------
const again = rankFilesByGraph(chain)
assert.deepEqual(again.map((file) => file.rel), ranked.map((file) => file.rel))
assert.ok(ranked.every((file) => Number.isInteger(file.score)))
ok('确定性：两次排序一致且 score 为整数')

assert.deepEqual(rankFilesByGraph([]), [])
ok('空输入返回空数组')

const noSymbols = [makeFile('b.txt', [], { foo: 1 }), makeFile('a.txt', [], { bar: 1 })]
const plain = rankFilesByGraph(noSymbols)
assert.deepEqual(plain.map((file) => file.rel), ['a.txt', 'b.txt'])
assert.ok(plain.every((file) => file.score === 0))
ok('无符号输入不崩：score 0，按路径稳定排序')

console.log('repomap-rank: ' + passed + ' 组通过')