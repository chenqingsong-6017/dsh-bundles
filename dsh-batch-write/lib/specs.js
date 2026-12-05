/**
 * 两个工具的 JSON 规格（从 index.js 抽出，2026-11-16）：入口要守「≤200 行只装配」的结构闸，
 * 规格是纯声明，放 lib/ 与执行逻辑分离。
 */
const text = (v) => ({ type: 'text', text: v })

export const batchWriteSpec = {
  parameters: {
    type: 'object',
    properties: {
      ops: {
        type: 'array',
        description: 'Edits, applied in order. Relative paths resolve against the session working directory.',
        items: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            mode: { type: 'string', enum: ['write', 'append', 'replace'] },
            old: { type: 'string', description: 'replace: literal text to replace' },
            new: { type: 'string', description: 'replace: replacement' },
            content: { type: 'string', description: 'write/append: text' },
            all: { type: 'boolean', description: 'replace: replace every match' },
          },
          required: ['path', 'mode'],
          additionalProperties: false,
        },
      },
      apply: { type: 'boolean', description: 'false (default) = dry-run, writes nothing; true = write and back up.' },
    },
    required: ['ops'],
    additionalProperties: false,
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        applied: { type: 'boolean' },
        base: { type: 'string' },
        baseSource: { type: 'string' },
        changed: { type: 'integer' },
        unchanged: { type: 'integer' },
        failed: { type: 'integer' },
        backupDir: { type: 'string' },
        results: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              status: { type: 'string' },
              delta: { type: 'integer' },
              error: { type: 'string' },
            },
            required: ['path', 'status', 'delta'],
            additionalProperties: false,
          },
        },
      },
      required: ['applied', 'base', 'baseSource', 'changed', 'unchanged', 'failed', 'backupDir', 'results'],
      additionalProperties: false,
    },
    render(_args, value) {
      const head = (value.applied ? '已应用' : '预演（dry-run，未落盘）') + ' · 变更 ' + value.changed + ' · 未变 ' + value.unchanged + ' · 失败 ' + value.failed
      const lines = (value.results || []).map((r) => {
        const tag = r.status === 'FAIL' ? 'FAIL' : r.status === 'unchanged' ? ' -- ' : ' ok '
        return '[' + tag + '] ' + String(r.path).padEnd(56) + ' ' + r.status + (r.delta ? ' (' + (r.delta > 0 ? '+' : '') + r.delta + 'B)' : '') + (r.error ? '  ' + r.error : '')
      })
      const tail = value.backupDir ? '\n备份：' + value.backupDir : (value.applied ? '' : '\n落盘请再调一次 apply:true')
      return [text(head + '\n' + lines.join('\n') + tail)]
    },
  },
}

export const batchWriteStatusSpec = {
  parameters: { type: 'object', properties: {}, additionalProperties: false },
  output: {
    schema: {
      type: 'object',
      properties: {
        ready: { type: 'boolean' },
        backupRoot: { type: 'string' },
        denyCount: { type: 'integer' },
        lastRun: { type: 'string' },
      },
      required: ['ready', 'backupRoot', 'denyCount', 'lastRun'],
      additionalProperties: false,
    },
    render(_a, v) {
      return [text('batch_write 就绪 · 备份根 ' + v.backupRoot + ' · 保护规则 ' + v.denyCount + ' 条 · 上次运行 ' + (v.lastRun || '无'))]
    },
  },
}
