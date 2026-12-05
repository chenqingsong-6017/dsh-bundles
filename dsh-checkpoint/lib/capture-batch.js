/**
 * batch_write 的留底逻辑（2026-11-14 从 index.js 拆出）。
 *
 * 为什么单独成文件：`dsh-checkpoint/index.js` 已超结构闸基线（超标文件只许减不许增），
 * 而这段是纯流程（解析 ops → 逐个解析路径 → 交给 captureTarget），适合移出入口。
 *
 * 两条口径（与 README 一致）：
 *  ① 只抓 `apply:true`：dry-run（默认）不产生写入，留底等于制造垃圾快照；
 *  ② 逐个 op 抓**改前原文**：replace/append/write 都一样，pre-image 才是回滚依据。
 */
export function batchOpsOf(args) {  if (!args || args.apply !== true) return { skip: true, paths: [] }
  const ops = Array.isArray(args.ops) ? args.ops : []
  return { skip: false, paths: ops.map((op) => (typeof op?.path === 'string' ? op.path.trim() : '')) }
}

/**
 * 逐个目标留底。依赖注入（resolve / captureTarget / cwd / owner / stats），不直接碰 ctx。
 * 空路径记 noPath、解析失败记 missing —— 都进 stats，不静默。
 */
export async function captureBatchTargets({ exec, resolve, captureTarget, cwd, owner, stats }) {
  const { skip, paths } = batchOpsOf(exec?.arguments)
  if (skip) return
  if (paths.length === 0) {
    stats.skipped.noPath += 1
    return
  }
  for (const raw of paths) {
    if (raw === '') {
      stats.skipped.noPath += 1
      continue
    }
    let target
    try {
      target = await resolve(raw, cwd === undefined ? {} : { cwd })
    } catch {
      stats.skipped.missing += 1
      continue
    }
    await captureTarget(target, true, owner)
  }
}

/** 单个路径工具（write/edit）：参数里取 file_path 或 path，空则记 noPath。 */
export async function captureToolArgs({ exec, resolve, captureTarget, cwd, owner, stats }) {
  const args = exec?.arguments ?? {}
  const raw = typeof args.file_path === 'string' ? args.file_path : typeof args.path === 'string' ? args.path : undefined
  if (raw === undefined || raw.trim() === '') {
    stats.skipped.noPath += 1
    return
  }
  let target
  try {
    target = await resolve(raw, cwd === undefined ? {} : { cwd })
  } catch {
    stats.skipped.missing += 1
    return
  }
  await captureTarget(target, true, owner)
}

/** shell 工具：只对含破坏性命令的调用扫描候选路径；allowCreated=false（不认新文件）。 */
export async function captureShellArgs({ exec, resolve, captureTarget, cwd, owner, stats, destructive, candidatesOf }) {
  const command = typeof exec?.arguments?.command === 'string' ? exec.arguments.command : undefined
  if (command === undefined || !destructive.test(command)) return
  stats.shellScanned += 1
  for (const candidate of candidatesOf(command)) {
    let target
    try {
      target = await resolve(candidate, cwd === undefined ? {} : { cwd })
    } catch {
      continue
    }
    await captureTarget(target, false, owner)
  }
}
