/**
 * 批量写的路径边界判定（2026-11-14 P3 从 index.js 拆出）。
 *
 * 为什么单独成文件：`dsh-batch-write/index.js` 已超结构闸基线（超标文件只许减不许增），
 * 边界逻辑是纯函数，天然适合移出；入口只留装配与 ops 执行。
 *
 * 语义：
 *  - `inside(root, abs)`：词法判断（不解析符号链接最终目标），含相等；
 *  - `outsideReason(...)`：不在工作区、也不在白名单内时返回人话原因，否则返回 ''。
 */
import path from 'node:path'

/** abs 是否落在 root 之内（含相等）。空 root 视为不匹配。 */
export function inside(root, abs) {
  if (typeof root !== 'string' || root === '') return false
  const rel = path.relative(root, abs)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 规范化白名单：绝对化 + 丢弃空值。 */
export function normalizeRoots(roots) {
  if (!Array.isArray(roots)) return []
  return roots
    .map((item) => String(item ?? '').trim())
    .filter((item) => item !== '')
    .map((item) => path.resolve(item))
}

// 自保护：护栏、规则、凭据、系统目录一律不经此通道（字符串匹配，不是路径策略）
const DENY = [
  '.dsh/rules/', '.dsh/hooks', 'hooks.json', 'guard-', '_ops/net-guard.mjs',
  'C:/Windows', 'C:/Program Files', '/.ssh/', '.credentials', '.npmrc',
]

/** 保护规则条数（batch_write_status 报 read 用；不要在外面读私有 DENY）。 */
export function denyCount() {
  return DENY.length
}

/** 是否命中受保护路径（大小写不敏感、分隔符统一为 /）。 */
export function isDenied(abs) {
  const target = String(abs || '').replace(/\\/g, '/').toLowerCase()
  return DENY.some((item) => target.includes(item.toLowerCase()))
}

/**
 * 越界原因（空串 = 允许）。
 * allowOutside 为 true 时整体放行（显式关掉检查的逃生口）。
 */
export function outsideReason(abs, base, allowedRoots, allowOutside) {
  if (allowOutside === true) return ''
  if (inside(base, abs)) return ''
  if (Array.isArray(allowedRoots) && allowedRoots.some((root) => inside(root, abs))) return ''
  return (
    '目标不在工作区内，批量通道默认不越界：' +
    abs +
    '（工作区 ' +
    base +
    '）。确需改别处请配 allowedRoots，或显式 allowOutside:true。'
  )
}