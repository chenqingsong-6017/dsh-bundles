// storeDir 写探针（2026-11-13 从 index.js 拆出：结构闸冻结，index.js 只许减不许增）。
// 判据：建目录 + 写探针再删，不碰快照存档；只有真 IO 错误码才判「不可写」。
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** 写探针失败时，只有这些 errno 才算「目录真不可写」；其余（编程错误）必须原样抛出 */
const WRITE_ERRNOS = new Set(['EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EBUSY', 'EISDIR'])

/** storeDir 真能写吗（建目录 + 写探针再删；不碰快照存档） */
export function probeStoreWritable(dir) {
  try {
    mkdirSync(dir, { recursive: true })
    const probe = path.join(dir, `.write-probe-${process.pid}-${Date.now()}`)
    writeFileSync(probe, 'ok', 'utf8')
    try {
      unlinkSync(probe)
    } catch {
      // 探针删不掉不影响「可写」判定
    }
    return { ready: true, reason: '' }
  } catch (error) {
    // 2026-11-13 修：以前把任何异常都包装成「storeDir 不可写」，结果一个未定义标识符
    // （writeFileSync 少 import）被伪装成磁盘故障，真机 ready 恒 false 12 天没人发现。
    // 现在只把真 IO 错误码判成不可写，其余原样抛出——诊断仪不许说谎。
    const code = error && typeof error === 'object' ? error.code : ''
    if (!WRITE_ERRNOS.has(code)) throw error
    const message = error instanceof Error ? error.message : String(error)
    return { ready: false, reason: `storeDir 不可写：${dir}（${message}）` }
  }
}
