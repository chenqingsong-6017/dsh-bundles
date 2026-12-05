// 审批观察层（v0.2 新增）：只读订阅 session/event，把「人批准了哪一次调用」对上那次调用的参数。
// 不改审批结果、不接管审批——观测失败最多没有草稿（fail-safe），绝不影响工具调用。
// 依据：dsh-user-approval 在每次请求时追加 approval/asked + approval/decided；tool/call 带 callId 与 arguments。
const MAX_CALLS = 300
const MAX_PENDING = 100

function trimMap(map, max) {
  while (map.size > max) map.delete(map.keys().next().value)
}

/** 参数是 JSON 字符串（tool/call 事件形状）；坏 JSON 退回 null，不抛。 */
export function parseArgs(text) {
  if (typeof text !== 'string' || text.trim() === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 观察器：handle(session, event) 逐条喂会话事件；onApproved({toolName, args, callId}) 在允许后回调。 */
export function createObserver(options = {}) {
  const onApproved = typeof options.onApproved === 'function' ? options.onApproved : () => {}
  const maxCalls = Number.isFinite(options.maxCalls) ? options.maxCalls : MAX_CALLS
  const maxPending = Number.isFinite(options.maxPending) ? options.maxPending : MAX_PENDING
  const calls = new Map()
  const pending = new Map()
  const onToolCall = (data) => {
    const callId = data?.callId
    if (callId === undefined || callId === null) return
    const toolName = String(data?.name ?? '')
    if (toolName === '') return
    calls.set(String(callId), { toolName, args: parseArgs(data?.arguments) })
    trimMap(calls, maxCalls)
  }
  const onAsked = (data) => {
    const id = data?.id
    if (id === undefined || id === null) return
    pending.set(String(id), { toolName: String(data?.toolName ?? ''), callId: data?.callId })
    trimMap(pending, maxPending)
  }
  const onDecided = (data) => {
    const id = data?.id
    if (id === undefined || id === null) return
    const asked = pending.get(String(id))
    pending.delete(String(id))
    if (asked === undefined) return
    if (String(data?.outcome ?? '') !== 'allowed-once') return
    const call = asked.callId === undefined || asked.callId === null ? undefined : calls.get(String(asked.callId))
    if (call === undefined) return
    onApproved({ toolName: asked.toolName !== '' ? asked.toolName : call.toolName, args: call.args, callId: asked.callId })
  }
  return {
    calls,
    pending,
    handle(session, event) {
      const type = event?.type
      if (type === 'tool/call') onToolCall(event?.data ?? {})
      else if (type === 'approval/asked') onAsked(event?.data ?? {})
      else if (type === 'approval/decided') onDecided(event?.data ?? {})
    },
  }
}
