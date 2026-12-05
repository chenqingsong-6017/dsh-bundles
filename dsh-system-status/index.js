/**
 * dsh-system-status v0.2.0
 *
 * 一个工具看全局：把工作区的体系体检（_ops/system-health.mjs）包装成 system_status。
 *
 * 为什么要有它：现有 22 个插件各有一个 *_status，模型要了解全局得逐个查；
 * 脚本层其实早就有总览（system-health），只是工具层没有入口。
 *
 * 设计纪律：
 *   - 只读，不写任何文件（体检脚本自己写 health-log，这里不碰）
 *   - 不重写体检逻辑，spawn 现有脚本（单一实现，不造第二份口径）
 *   - 工作区可配，找不到脚本就明确报 unavailableReason，不编造"全部正常"
 *   - ok 的契约 = 「跑通且所有行都过」。早期版本恒为 true，13 行里 6 行红仍报绿（假绿，2026-11-16 修）。
 *   - 入口只装配：探测 / 规范化在 lib/probe.js（单文件 ≤200 行的结构闸要求）
 */
import { normalizeRows, resolveWorkspace, runHealth } from './lib/probe.js'

export const name = 'system-status'
export const inject = ['tools']

const MAX_RENDER_ROWS = 12

function buildCfg(config = {}) {
  const dir = typeof config?.workspaceDir === 'string' ? config.workspaceDir.trim() : ''
  const timeout = Number.isInteger(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : 90000
  return { workspaceDir: dir, timeoutMs: timeout }
}

function unavailableResult(dir, probe) {
  return {
    ok: false,
    workspaceDir: dir,
    at: new Date().toISOString(),
    verdict: 'unavailable',
    failed: 0,
    total: 0,
    durationMs: probe.durationMs ?? 0,
    rows: [],
    unavailableReason: probe.unavailableReason,
  }
}

function okResult(dir, probe, rows) {
  const failed = rows.filter((r) => !r.ok).length
  return {
    ok: failed === 0,
    workspaceDir: dir,
    at: typeof probe.data?.at === 'string' ? probe.data.at : new Date().toISOString(),
    verdict: typeof probe.data?.verdict === 'string' ? probe.data.verdict : '',
    failed,
    total: rows.length,
    durationMs: probe.durationMs ?? 0,
    rows,
  }
}

function renderHead(value) {
  if (value.unavailableReason) return `体系体检不可用：${value.unavailableReason}`
  return `体系体检 · ${value.failed === 0 ? '全绿' : value.failed + ' 项未过'} · ${value.total} 项 · ${value.durationMs}ms`
}

function renderRow(r) {
  const limit = r.limit === null || r.limit === undefined ? '' : ' / ' + String(r.limit)
  const note = r.note ? ' — ' + r.note : ''
  return `  ${r.ok ? '✓' : '✗'} [${r.layer}] ${r.name} = ${String(r.value)}${limit}${note}`
}

// DSH 工具契约：render 必须返回 content 数组；返回裸字符串会让宿主在 content.some 上崩（v0.1.0 真机踩到）。
function renderReport(value) {
  const lines = [renderHead(value)]
  const bad = (value.rows ?? []).filter((r) => !r.ok)
  const show = bad.length > 0 ? bad : (value.rows ?? []).slice(0, MAX_RENDER_ROWS)
  for (const r of show) lines.push(renderRow(r))
  if (bad.length === 0 && (value.rows ?? []).length > MAX_RENDER_ROWS) {
    lines.push(`  … 其余 ${value.rows.length - MAX_RENDER_ROWS} 项略`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

export function apply(ctx, config = {}) {
  const cfg = buildCfg(config)
  ctx.tools.register({
    name: 'system_status',
    description:
      'One-call workspace health. Runs the workspace system-health probe and returns a structured verdict ' +
      '(rows with layer/name/value/limit/ok/note). Use it before/after a broad change instead of querying ' +
      'each plugin status tool one by one. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        workspaceDir: { type: 'string', description: 'Workspace root to probe. Omit to use the current working directory.' },
        layers: {
          type: 'array',
          items: { type: 'string' },
          description: 'Only return rows whose layer matches one of these (e.g. ["L1"]). Omit for all.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          workspaceDir: { type: 'string' },
          at: { type: 'string' },
          verdict: { type: 'string' },
          failed: { type: 'integer' },
          total: { type: 'integer' },
          durationMs: { type: 'integer' },
          rows: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                layer: { type: 'string' },
                name: { type: 'string' },
                value: {},
                limit: {},
                ok: { type: 'boolean' },
                note: { type: 'string' },
              },
              required: ['layer', 'name', 'ok'],
              additionalProperties: false,
            },
          },
          unavailableReason: { type: 'string' },
        },
        required: ['ok', 'workspaceDir', 'failed', 'total', 'rows'],
        additionalProperties: false,
      },
      render: (_args, value) => renderReport(value),
    },
    async execute(args = {}) {
      const dir = typeof args?.workspaceDir === 'string' && args.workspaceDir.trim() !== '' ? args.workspaceDir.trim() : resolveWorkspace(ctx, cfg)
      const probe = await runHealth(dir, cfg)
      if (!probe.ok) return unavailableResult(dir, probe)
      const want = Array.isArray(args?.layers) && args.layers.length > 0 ? new Set(args.layers.map(String)) : null
      return okResult(dir, probe, normalizeRows(probe.rows, want))
    },
  })
}
