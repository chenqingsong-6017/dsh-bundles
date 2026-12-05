/**
 * memory-snapshot.mjs —— 为评测制作**一致性** SQLite 快照（源库只读，绝不写源）。
 *
 * 为什么不能直接 copy 文件：生产库开着 WAL，`memory.db-wal` 比主库还大（实测 4.5MB vs 1.7MB），
 * 未 checkpoint 的最新条目只在 WAL 里。直接拷 memory.db 会得到「少一批条目」的旧快照，
 * 这正是 2026-11-14 之前中文探针读 memory.json 得到 88 条（实际 164 条）的那类错误的翻版。
 *
 * 做法：以 readOnly 打开源库，`VACUUM INTO` 目标文件——SQLite 自己完成一致性导出（含 WAL 内容）。
 * 复核三条：① 源文件字节哈希前后不变；② 快照条目数 = 源库条目数；③ 快照可被 readOnly 打开。
 *
 * 用法：node _selftest/memory-snapshot.mjs [--src <memory.db>] [--out <dir>]
 * 产出：<out>/memory-snapshot-<时间>.db，以及同名 .json 元数据（含源/快照哈希与条目数）。
 */
import { createHash } from 'node:crypto'
import { readFileSync, mkdirSync, writeFileSync, statSync, existsSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'

const requireModule = createRequire(import.meta.url)
const argv = process.argv.slice(2)
const argOf = (name, fallback) => {
  const i = argv.indexOf('--' + name)
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback
}
const SRC = resolve(argOf('src', 'D:\\AI\\dsh-data\\memory\\memory.db'))
const OUT_DIR = resolve(argOf('out', 'D:\\AI\\dsh-data\\tmp\\memory-snapshot'))

const sha256 = (file) => {
  try {
    return createHash('sha256').update(readFileSync(file)).digest('hex')
  } catch {
    return 'missing'
  }
}

const hashBefore = { db: sha256(SRC), wal: sha256(SRC + '-wal') }
if (!existsSync(SRC)) {
  console.error('源库不存在：' + SRC)
  process.exit(2)
}

mkdirSync(OUT_DIR, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
const target = join(OUT_DIR, `memory-snapshot-${stamp}.db`)
if (existsSync(target)) unlinkSync(target)

const { DatabaseSync } = requireModule('node:sqlite')
const countOf = (file) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return Number(db.prepare('SELECT COUNT(*) AS c FROM entries').get().c)
  } finally {
    db.close()
  }
}

const sourceCount = countOf(SRC)
let snapshotCount = -1
let mode = ''
{
  const db = new DatabaseSync(SRC, { readOnly: true })
  try {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
    mode = 'vacuum-into'
  } catch (error) {
    // 只读连接不允许 VACUUM 时退回：主库 + WAL 三件一起拷（SQLite 打开时会重放 WAL）
    mode = 'copy-with-wal'
    const files = [[SRC, target], [SRC + '-wal', target + '-wal'], [SRC + '-shm', target + '-shm']]
    for (const [from, to] of files) {
      try {
        writeFileSync(to, readFileSync(from))
      } catch {
        /* 缺 -shm 不致命 */
      }
    }
    db.close()
    snapshotCount = countOf(target)
    finish(error)
  }
  try {
    db.close()
  } catch {}
}
if (snapshotCount < 0) snapshotCount = countOf(target)
finish(null)

function finish(vacuumError) {
  const hashAfter = { db: sha256(SRC), wal: sha256(SRC + '-wal') }
  const sourceUnchanged = hashAfter.db === hashBefore.db && hashAfter.wal === hashBefore.wal
  const consistent = snapshotCount === sourceCount
  const meta = {
    generatedAt: new Date().toISOString(),
    source: SRC,
    sourceCount,
    snapshot: target,
    snapshotCount,
    snapshotBytes: statSync(target).size,
    mode,
    vacuumError: vacuumError ? String(vacuumError.message || vacuumError).slice(0, 200) : null,
    sourceUnchanged,
    consistent,
    hashBefore,
    hashAfter,
  }
  writeFileSync(target.replace(/\.db$/, '.json'), JSON.stringify(meta, null, 2))
  console.log('源库条目      ' + sourceCount)
  console.log('快照条目      ' + snapshotCount + '（' + (consistent ? '一致' : '不一致') + '）')
  console.log('导出方式      ' + mode)
  console.log('源库哈希前后  ' + (sourceUnchanged ? '未变（未写源库）' : '已变 —— 立即停止使用该快照'))
  console.log('快照文件      ' + target)
  if (!consistent || !sourceUnchanged) {
    console.error('快照不合格，不得用于评测。')
    process.exit(1)
  }
}
