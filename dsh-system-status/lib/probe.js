/**
 * 体检探针（从 index.js 抽出，2026-11-16）：入口只装配，探测/规范化进 lib/。
 * 纪律不变：不重写体检逻辑，spawn 工作区的 _ops/system-health.mjs（单一实现）。
 */
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MAX_BUFFER = 8 * 1024 * 1024

export function resolveWorkspace(ctx, cfg) {
  if (cfg.workspaceDir !== '') return cfg.workspaceDir
  try {
    const wd = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
    const v = typeof wd?.get === 'function' ? wd.get() : undefined
    if (typeof v === 'string' && v !== '') return v
  } catch {
    /* 取不到工作目录就退回进程 cwd */
  }
  return process.cwd()
}

function parseHealthJson(text) {
  try {
    const data = JSON.parse(text)
    return Array.isArray(data?.rows) ? data : null
  } catch {
    return null
  }
}

async function execHealth(script, dir, timeoutMs) {
  try {
    const { stdout } = await execFileAsync(process.execPath, [script, '--json', '--readonly'], {
      cwd: dir,
      timeout: timeoutMs,
      maxBuffer: MAX_BUFFER,
      encoding: 'utf8',
      windowsHide: true,
    })
    return { data: parseHealthJson(stdout), error: null }
  } catch (err) {
    // execFile 在 exit≠0 时 reject；但体检「发现问题」本来就 exit 1，stdout 里已带完整 JSON
    const stdout = typeof err?.stdout === 'string' ? err.stdout : ''
    return { data: parseHealthJson(stdout), error: String(err?.message ?? err) }
  }
}

export async function runHealth(dir, cfg) {
  const script = join(dir, '_ops', 'system-health.mjs')
  if (!existsSync(script)) {
    return { ok: false, unavailableReason: '该工作区没有体系体检脚本：' + script, rows: [], durationMs: 0 }
  }
  const t0 = Date.now()
  const { data, error } = await execHealth(script, dir, cfg.timeoutMs)
  const durationMs = Date.now() - t0
  if (data !== null) return { ok: true, data, rows: data.rows, durationMs }
  const reason = error === null ? '体检脚本返回的 JSON 里没有 rows 数组' : '体检脚本执行失败：' + error
  return { ok: false, unavailableReason: reason, rows: [], durationMs }
}

/** 规范化：源数据里个别行的 ok 可能缺失（undefined），必须收敛成布尔，
 *  否则会出现「failed=0 但 render 里打 ✗」的自相矛盾（v0.1.0 实测踩到）。 */
export function normalizeRows(rows, want) {
  const src = want === null ? rows : rows.filter((r) => want.has(String(r?.layer ?? '')))
  return src.map((r) => ({
    layer: String(r?.layer ?? ''),
    name: String(r?.name ?? ''),
    value: r?.value,
    limit: r?.limit,
    ok: r?.ok === true,
    note: typeof r?.note === 'string' ? r.note : '',
  }))
}
