/**
 * dsh-batch-write v0.2.0 —— 把「记得用 _ops/bulk-write.mjs」这条提示词规则下沉成工具。
 *
 * 一次调用改 N 个文件：内部先 read 再写（绕开 read-before-write 摩擦），
 * 默认 dry-run，落盘前备份，受保护路径一律拒绝。
 *
 * 2026-11-16 重构（质量闸）：ops 执行 + 目录解析 + 变更计算移到模块级函数，
 *   入口 apply 只留装配；runOps 的分支拆到 computeAfter（复杂度 32 → ≤20）。
 *   同轮修 UNDEF：batch_write_status 曾直接引用 lib 私有的 DENY（未定义），改走 denyCount()。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { denyCount, isDenied, normalizeRoots, outsideReason } from './lib/path-guard.js'
import { batchWriteSpec, batchWriteStatusSpec } from './lib/specs.js'

export const name = 'dsh-batch-write'
export const inject = ['tools', 'workingDirectory']

const DEFAULT_BACKUP = 'D:\\AI\\dsh-data\\batch-write\\backup'
const text = (v) => ({ type: 'text', text: v })
const fail = (code, message) => Object.assign(new Error(message), { code })

function opsKey(ops) {
  try {
    return createHash('sha256').update(JSON.stringify(ops)).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

/** 按 mode 算出写入后的内容；不合法就抛带 code 的错误（分支集中在这里，runOps 保持低复杂度）。 */
function computeAfter(op, before) {
  if (op.mode === 'write') return String(op.content ?? '')
  if (op.mode === 'append') return before + String(op.content ?? '')
  if (op.mode !== 'replace') throw fail('BATCH_BAD_MODE', '未知 mode: ' + op.mode)
  const oldS = String(op.old ?? '')
  const newS = String(op.new ?? '')
  if (!oldS) throw fail('BATCH_NO_OLD', 'replace 缺少 old')
  const hits = before.split(oldS).length - 1
  if (hits === 0) throw fail('BATCH_OLD_MISS', 'old 未命中（文件里没有这段）')
  if (hits > 1 && !op.all) throw fail('BATCH_OLD_AMBIGUOUS', 'old 命中 ' + hits + ' 处，歧义；给更多上下文或用 all:true')
  return op.all ? before.split(oldS).join(newS) : before.replace(oldS, newS)
}

async function baseOf(exec, wd, configuredWorkspaceDir) {
  if (wd && typeof wd.ensure === 'function' && exec && exec.agent) {
    const ensured = await wd.ensure(exec.agent, exec.signal).catch(() => undefined)
    if (typeof ensured === 'string' && ensured.trim() !== '') return { base: path.resolve(ensured.trim()), source: 'workingDirectory' }
  }
  if (configuredWorkspaceDir !== '') return { base: path.resolve(configuredWorkspaceDir), source: 'workspaceDir' }
  throw fail('BATCH_NO_WORKSPACE', '拿不到会话工作目录，也没有配置 workspaceDir。请传绝对路径，或设 config.workspaceDir。')
}

function resolveTarget(op, base, opts) {
  if (!op.path) throw fail('BATCH_NO_PATH', '缺少 path')
  const abs = path.isAbsolute(String(op.path)) ? path.resolve(String(op.path)) : path.resolve(base, String(op.path))
  const outside = outsideReason(abs, base, opts.allowedRoots, opts.allowOutside)
  if (outside !== '') throw fail('BATCH_OUTSIDE_WORKSPACE', outside)
  if (isDenied(abs)) throw fail('BATCH_DENY', '该路径受保护，不经批量通道改：' + abs)
  return abs
}

function runOps(ops, willApply, base, opts) {
  const backupDir = path.join(opts.backupRoot, new Date().toISOString().replace(/[:.]/g, '-'))
  const results = []
  let changed = 0
  let unchanged = 0
  let failed = 0
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i] || {}
    const label = String(op.path || '(no path)')
    try {
      const abs = resolveTarget(op, base, opts)
      const exists = existsSync(abs)
      const before = exists ? readFileSync(abs, 'utf8') : ''
      const after = computeAfter(op, before)
      if (after === before) {
        unchanged += 1
        results.push({ path: label, status: 'unchanged', delta: 0 })
        continue
      }
      if (willApply) {
        mkdirSync(backupDir, { recursive: true })
        if (exists) copyFileSync(abs, path.join(backupDir, i + '-' + path.basename(abs)))
        mkdirSync(path.dirname(abs), { recursive: true })
        writeFileSync(abs, after, 'utf8')
      }
      changed += 1
      results.push({ path: label, status: willApply ? 'written' : 'would-write', delta: after.length - before.length })
    } catch (e) {
      failed += 1
      results.push({ path: label, status: 'FAIL', delta: 0, error: String(e?.code || '') + ' ' + String(e?.message || e) })
    }
  }
  return { results, changed, unchanged, failed, backupDir: willApply && changed ? backupDir : '' }
}

export function apply(ctx, config) {
  const cfg = config || {}
  const opts = {
    backupRoot: String(cfg.backupDir || DEFAULT_BACKUP),
    allowOutside: cfg.allowOutside === true,
    allowedRoots: normalizeRoots(cfg.allowedRoots),
  }
  const configuredWorkspaceDir = typeof cfg.workspaceDir === 'string' ? cfg.workspaceDir : ''
  const wd = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : undefined
  let last = null
  let lastDryKey = '' // B4 write gate：apply 前必须用完全相同的 ops 跑过 dry-run

  async function executeOps(args, exec) {
    const ops = Array.isArray(args?.ops) ? args.ops : []
    if (!ops.length) throw fail('BATCH_NO_OPS', 'ops 为空')
    const willApply = args?.apply === true
    const { base, source } = await baseOf(exec, wd, configuredWorkspaceDir)
    const key = opsKey(ops)
    if (willApply && key !== lastDryKey) {
      throw fail('BATCH_NO_PREVIEW', 'write gate：apply 前必须先用完全相同的 ops 跑一次 dry-run 预览。先不带 apply 调一次、确认 would-write 结果无误，再原样传 apply:true。')
    }
    const r = runOps(ops, willApply, base, opts)
    if (!willApply && r.failed === 0) lastDryKey = key
    last = { at: new Date().toISOString(), applied: willApply, changed: r.changed, failed: r.failed, base }
    return { applied: willApply, base, baseSource: source, ...r }
  }

  ctx.effect(() => ctx.tools.register({
    name: 'batch_write',
    description:
      'Batch file edits in one call: N files, auto read-before-write, dry-run by default, backup before write. Prefer it over many read+write/edit pairs (and over _ops/bulk-write.mjs) when touching 2+ files. Modes: write (replace whole file), append, replace (old to new; old must be unique unless all:true). Targets must stay inside the session workspace (config allowedRoots can whitelist extra roots; allowOutside:true disables the check). Protected paths (rules, hooks, credentials, system dirs) are always refused.',
    parameters: batchWriteSpec.parameters,
    output: {
      schema: batchWriteSpec.output.schema,
      render: batchWriteSpec.output.render,
    },
    execute: executeOps,
  }))

  ctx.effect(() => ctx.tools.register({
    name: 'batch_write_status',
    description: 'Readiness of the batch writer: tool mounted, backup root, protected-path rules, last run. Read-only.',
    parameters: batchWriteStatusSpec.parameters,
    output: {
      schema: batchWriteStatusSpec.output.schema,
      render: batchWriteStatusSpec.output.render,
    },
    async execute() {
      return { ready: true, backupRoot: opts.backupRoot, denyCount: denyCount(), lastRun: last ? JSON.stringify(last) : '' }
    },
  }))
}
