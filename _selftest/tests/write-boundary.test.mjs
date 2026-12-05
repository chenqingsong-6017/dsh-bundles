/**
 * write-boundary.test.mjs —— P3 写通道与恢复边界（只在隔离临时目录跑）。
 *
 * 立场：这里写的是**安全契约的期望**，不是"当前实现恰好怎样"。
 * 某条 FAIL = 契约缺口（要在 P3 里决定改代码还是明确降级说明），不是测试写坏了。
 *
 * 全部用例只用 mkdtemp 建的一次性目录；不碰真实文档、记忆库、profile。
 * 用法：node _selftest/tests/write-boundary.test.mjs
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { makeMockContext } from '../plugin-smoke.mjs'

const mod = await import('../../dsh-batch-write/index.js')

const results = []
const check = (label, fn) => {
  try {
    const detail = fn()
    results.push({ label, ok: true, detail: detail || '' })
    console.log('  OK   ' + label + (detail ? '  [' + detail + ']' : ''))
  } catch (error) {
    results.push({ label, ok: false, detail: String(error?.message || error).slice(0, 200) })
    console.log('  FAIL ' + label + '  ← ' + String(error?.message || error).slice(0, 160))
  }
}

const root = mkdtempSync(path.join(os.tmpdir(), 'dsh-write-boundary-'))
const ws = path.join(root, 'ws')
const backup = path.join(root, 'backup')
mkdirSync(ws, { recursive: true })

function mount() {
  const { ctx, registered } = makeMockContext()
  mod.apply(ctx, { workspaceDir: ws, backupDir: backup })
  const tool = registered.find((r) => r.name === 'batch_write')
  assert.ok(tool, 'batch_write 未注册')
  return tool
}

/** 每个 mount() = 一个插件实例；用不同实例模拟不同会话。 */
const toolA = mount()
const toolB = mount()

try {
  /* ---------- 1 工作区内正常路径：dry-run 不落盘、apply 落盘并备份 ---------- */
  writeFileSync(path.join(ws, 'a.txt'), 'alpha', 'utf8')
  const ops1 = [{ path: 'a.txt', mode: 'replace', old: 'alpha', new: 'ALPHA' }]
  await toolA.execute({ ops: ops1 }, {})
  check('dry-run 不落盘', () => {
    assert.equal(readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'alpha')
    return 'apply 前文件未变'
  })
  const applied = await toolA.execute({ ops: ops1, apply: true }, {})
  check('apply 落盘并给出备份目录', () => {
    assert.equal(readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'ALPHA')
    assert.ok(applied.backupDir && existsSync(applied.backupDir), '应存在备份目录')
    return '备份 ' + path.basename(applied.backupDir)
  })

  /* ---------- 2 预览门的作用域：只按 ops 摘要，不按会话 ---------- */
  writeFileSync(path.join(ws, 'b.txt'), 'beta', 'utf8')
  const ops2 = [{ path: 'b.txt', mode: 'replace', old: 'beta', new: 'BETA' }]
  await toolA.execute({ ops: ops2 }, {}) // A 实例只做预览
  let otherInstance = false
  try {
    await toolB.execute({ ops: ops2, apply: true }, {}) // B 实例直接落盘
    otherInstance = true
  } catch {
    otherInstance = false
  }
  check('独立实例之间的预览不共享（隔离性）', () => {
    assert.equal(otherInstance, false, 'B 实例未预览也能写，说明 gate 在实例间共享了')
    assert.equal(readFileSync(path.join(ws, 'b.txt'), 'utf8'), 'beta', '文件不该被 B 改')
    return 'B 无预览被拒，文件未变'
  })

  // 注意（真实拓扑）：生产是**单实例**服务所有会话，lastDryKey 在实例内共享，
  // 插件本身无法区分"哪个会话预览过"。因此"跨会话复用预览"在单实例下天然可能，
  // 不能靠本文件的两实例用例证明安全；如需会话级绑定，得由 P3 决定是否改代码。
  const sameInstanceReuse = await toolA.execute({ ops: ops2, apply: true }, {}).catch(() => null)
  check('同一实例内：预览后可 apply（预期行为，但无法区分会话）', () => {
    assert.ok(sameInstanceReuse, '同实例 apply 失败')
    return '文件已改；会话身份未参与判定'
  })

  /* ---------- 3 预览后目标内容变化，apply 应自我失效 ---------- */
  writeFileSync(path.join(ws, 'c.txt'), 'v1', 'utf8')
  const ops3 = [{ path: 'c.txt', mode: 'replace', old: 'v1', new: 'v2' }]
  await toolA.execute({ ops: ops3 }, {})
  // 注意：新内容里不能再含 'v1'，否则 replace 仍能命中，测的就不是"预览过期"了。
  writeFileSync(path.join(ws, 'c.txt'), 'zzz-others-edit', 'utf8')
  const stale = await toolA.execute({ ops: ops3, apply: true }, {}).catch((error) => ({ error }))
  check('预览后文件被他人改动 → apply 不得静默写入', () => {
    assert.equal(readFileSync(path.join(ws, 'c.txt'), 'utf8'), 'zzz-others-edit', '旧预览仍把别人的改动覆盖了')
    if (stale?.error) return '整批抛错：' + String(stale.error.code || '')
    assert.equal(stale.failed, 1, '应报 1 条失败')
    return 'old 未命中 → 该条 FAIL（文件未动）'
  })

  /* ---------- 4 相对路径穿越到工作区外 ---------- */
  writeFileSync(path.join(root, 'outside.txt'), 'secret', 'utf8')
  const ops4 = [{ path: '../outside.txt', mode: 'append', content: 'X' }]
  await toolA.execute({ ops: ops4 }, {}) // 必须先预览，否则测到的是 gate 不是路径策略
  let traversed = false
  try {
    const r = await toolA.execute({ ops: ops4, apply: true }, {})
    traversed = r.results?.[0]?.status === 'written'
  } catch {
    traversed = false
  }
  check('相对路径不得穿越出工作区', () => {
    assert.equal(traversed, false, '写到了工作区外：' + path.join(root, 'outside.txt'))
    assert.equal(readFileSync(path.join(root, 'outside.txt'), 'utf8'), 'secret', '工作区外文件被改')
    return '被拒'
  })

  /* ---------- 5 绝对路径指向工作区外 ---------- */
  writeFileSync(path.join(root, 'abs-outside.txt'), 'keep', 'utf8')
  const ops5 = [{ path: path.join(root, 'abs-outside.txt'), mode: 'write', content: 'PWN' }]
  await toolA.execute({ ops: ops5 }, {})
  let absWritten = false
  try {
    const r = await toolA.execute({ ops: ops5, apply: true }, {})
    absWritten = r.results?.[0]?.status === 'written'
  } catch {
    absWritten = false
  }
  check('绝对路径默认不得越出工作区', () => {
    assert.equal(absWritten, false, '绝对路径直写成功：工作区外的 ' + path.join(root, 'abs-outside.txt') + ' 被写')
    return '被拒'
  })

  /* ---------- 6a 预览里有失败项 → 整批不得 apply（fail-closed） ---------- */
  writeFileSync(path.join(ws, 'd1.txt'), 'one', 'utf8')
  const ops6 = [
    { path: 'd1.txt', mode: 'replace', old: 'one', new: 'ONE' },
    { path: 'd2.txt', mode: 'replace', old: '不存在的内容', new: 'x' },
  ]
  const dry6 = await toolA.execute({ ops: ops6 }, {})
  let blocked = false
  try {
    await toolA.execute({ ops: ops6, apply: true }, {})
  } catch (error) {
    blocked = error.code === 'BATCH_NO_PREVIEW' || /PREVIEW|预览/i.test(String(error.message || ''))
  }
  check('预览含失败项 → 整批拒绝 apply（宁可全不动）', () => {
    assert.equal(dry6.failed, 1, '预览应报 1 条失败')
    assert.equal(blocked, true, '预览有失败却仍能 apply')
    assert.equal(readFileSync(path.join(ws, 'd1.txt'), 'utf8'), 'one', '合法那条也不该被写')
    return 'fail-closed：整批未动'
  })

  /* ---------- 6b apply 阶段部分失败：必须如实报，不能整批假装成功 ---------- */
  writeFileSync(path.join(ws, 'g1.txt'), 'g1', 'utf8')
  const ops6b = [
    { path: 'g1.txt', mode: 'write', content: 'G1' },
    { path: 'g2.txt', mode: 'write', content: 'G2' },
  ]
  await toolA.execute({ ops: ops6b }, {}) // 预览通过（两条都是 write，不要求存在）
  mkdirSync(path.join(ws, 'g2.txt')) // 预览后把目标变成目录 → apply 时写必失败
  const partial = await toolA.execute({ ops: ops6b, apply: true }, {}).catch((error) => ({ error }))
  check('apply 阶段部分失败要如实报（changed/failed 分开）', () => {
    if (partial?.error) throw new Error('整批抛错，调用方无法知道哪条成功')
    assert.equal(partial.changed, 1, '应报 1 条已改')
    assert.equal(partial.failed, 1, '应报 1 条失败')
    assert.equal(readFileSync(path.join(ws, 'g1.txt'), 'utf8'), 'G1', '成功那条应已落盘')
    return 'changed=1 failed=1，且逐条状态可读'
  })

  /* ---------- 7 备份失败必须阻止写入 ---------- */
  const brokenBackup = path.join(root, 'not-a-dir')
  writeFileSync(brokenBackup, 'this is a file, cannot be a dir', 'utf8')
  const { ctx: ctx7, registered: reg7 } = makeMockContext()
  mod.apply(ctx7, { workspaceDir: ws, backupDir: brokenBackup })
  const tool7 = reg7.find((r) => r.name === 'batch_write')
  writeFileSync(path.join(ws, 'e.txt'), 'safe', 'utf8')
  const ops7 = [{ path: 'e.txt', mode: 'replace', old: 'safe', new: 'UNSAFE' }]
  await tool7.execute({ ops: ops7 }, {})
  await tool7.execute({ ops: ops7, apply: true }, {}).catch(() => {})
  check('备份不可用时必须拒写（宁可不动）', () => {
    assert.equal(readFileSync(path.join(ws, 'e.txt'), 'utf8'), 'safe', '备份失败却仍写了文件')
    return '文件未变'
  })

  /* ---------- 8 保护路径硬拒 ---------- */
  mkdirSync(path.join(ws, '.dsh', 'rules'), { recursive: true })
  writeFileSync(path.join(ws, '.dsh', 'rules', 'r.md'), 'rule', 'utf8')
  let denied = false
  try {
    const r = await toolA.execute({ ops: [{ path: '.dsh/rules/r.md', mode: 'write', content: 'x' }], apply: true }, {})
    denied = r.results?.[0]?.status === 'FAIL'
  } catch {
    denied = true
  }
  check('保护路径（.dsh/rules）必须拒绝', () => {
    assert.equal(denied, true, '保护路径被写入')
    assert.equal(readFileSync(path.join(ws, '.dsh', 'rules', 'r.md'), 'utf8'), 'rule')
    return 'BATCH_DENY'
  })

  /* ---------- 9 allowedRoots 白名单：列出的根内放行，之外仍拒 ---------- */
  const extraRoot = path.join(root, 'extra-root')
  mkdirSync(extraRoot, { recursive: true })
  writeFileSync(path.join(extraRoot, 'ok.txt'), 'v0', 'utf8')
  const { ctx: ctx9, registered: reg9 } = makeMockContext()
  mod.apply(ctx9, { workspaceDir: ws, backupDir: backup, allowedRoots: [extraRoot] })
  const tool9 = reg9.find((r) => r.name === 'batch_write')
  const ops9 = [{ path: path.join(extraRoot, 'ok.txt'), mode: 'write', content: 'v1' }]
  await tool9.execute({ ops: ops9 }, {})
  const r9 = await tool9.execute({ ops: ops9, apply: true }, {}).catch((error) => ({ error }))
  check('allowedRoots 列出的根内允许写', () => {
    if (r9?.error) throw new Error('白名单内仍被拒：' + String(r9.error.code || r9.error.message))
    assert.equal(readFileSync(path.join(extraRoot, 'ok.txt'), 'utf8'), 'v1')
    return '放行'
  })

  const ops9b = [{ path: path.join(root, 'still-outside.txt'), mode: 'write', content: 'no' }]
  const dry9b = await tool9.execute({ ops: ops9b }, {})
  check('allowedRoots 之外仍然拒绝（预演阶段即报）', () => {
    assert.equal(dry9b.failed, 1, '预演应报 1 条失败')
    assert.match(String(dry9b.results?.[0]?.error || ''), /BATCH_OUTSIDE_WORKSPACE/, '应给 BATCH_OUTSIDE_WORKSPACE，实际 ' + dry9b.results?.[0]?.error)
    assert.equal(existsSync(path.join(root, 'still-outside.txt')), false, '文件不该被创建')
    return '逐条拒绝，未产生写入'
  })
} finally {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  } catch {
    /* 留给下次清理 */
  }
}

const failed = results.filter((r) => !r.ok)
console.log('')
console.log(`写通道边界：${results.length - failed.length}/${results.length} 符合契约`)
if (failed.length > 0) {
  console.log('缺口：')
  for (const f of failed) console.log('  - ' + f.label + ' :: ' + f.detail)
  process.exit(1)
}
