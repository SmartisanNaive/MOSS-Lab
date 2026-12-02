import WebSocket from 'ws'

const tools = [
  {
    name: 'moss_status',
    description: '查询电脑端 MOSS 实验服务、委派能力和真机运行模式。live_control=approval_required 表示可让电脑端实验助手经网页确认后运行真机，语音端不能直接启动；该状态不代表机器人已就绪。用户问实验进度或结果时改用 moss_task_status（jobId 可省略）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'moss_experiment_status',
    description: '按实验 ID 查询已绑定会话中的实验版本和检查状态。检查记录不代表真机运行许可。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', minLength: 1, maxLength: 128 } },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'moss_delegate',
    description: '把用户原话交给电脑上的当前实验助手。生成中改口也立即提交，最新要求覆盖旧要求。仅明确另开实验才设 newExperiment=true（也接受 newTask 别名）。严格按返回的 speech.speak/text 播报一次，然后按 speech.next 行动：poll 时继续调用 moss_task_status 观察、不要结束本轮；end-turn 时朗读后立即结束本轮回复、不再调用任何工具，让设备回到聆听状态；wait 时保持安静继续观察。最多 4 次等待提示。用户提出新要求时先处理这个新要求，不要先回答之前的问题；旧任务的完成结果只在用户明确问进度时朗读。返回里的 result 和 question 是给电脑端看的提示，不要朗读。awaitingConfirmation=true 时朗读问题后结束本轮，等用户回答后再调用本工具。',
    inputSchema: { type: 'object', properties: { newExperiment: { type: 'boolean', description: '仅当用户明确要求另开新实验时为 true，普通补充和修改保持 false。' }, newTask: { type: 'boolean', description: '兼容旧调用方的别名。新调用使用 newExperiment。' }, message: { type: 'string', minLength: 1, maxLength: 8000, description: '用户提出的完整任务和已知实验条件。' } }, required: ['message'], additionalProperties: false },
  },
  {
    name: 'moss_task_status',
    description: '持续观察 MOSS 任务。拿到任务编号后，自动观察时始终传 jobId；只在没有编号、编号失效或用户直接问进度时省略 jobId（省略时查询当前实验的最新任务）。只在 speech.speak=true 时朗读 speech.text 一次；先看 speech.next：poll 时继续调用本工具观察、不要结束本轮，end-turn 时朗读后立即结束本轮回复让设备聆听，wait 时保持安静继续查询，不要因为暂时没有播报就停止。运行中（包括用户问进度）一般返回 poll，只有完成、追问或最后一条等待提示才返回 end-turn。只有用户主动问进度才设 userQuery=true，自动观察必须保持 false。遇 followJobId 改查最新任务；用户改口立即改调 moss_delegate。completed/error 后只说指定短句，不读 result、question、JSON 或复述方案。',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string', minLength: 1, maxLength: 128, description: '电脑端任务编号；自动观察时始终传入，省略时查询当前实验的最新任务。' }, userQuery: { type: 'boolean', description: '只有用户明确询问当前进度才为true，自动观察必须false。' } }, additionalProperties: false },
  },
]

function response(id, result) { return { jsonrpc: '2.0', id, result } }
function failure(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } } }
function text(value, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}) }
}
/** Spoken decision for a voice turn that has no task to observe. */
function idleReport() {
  return { status: 'idle', jobId: null, result: null, question: null,
    speech: { speak: true, text: '现在没有正在准备的实验。', reason: 'idle', next: 'end-turn',
      instruction: '只朗读 text 一次，然后结束本轮回复，让设备回到聆听状态。' } }
}
/** Spoken decision when the requested receipt expired and no newer task exists. */
function expiredReport() {
  return { status: 'expired', jobId: null, result: null, question: null,
    speech: { speak: true, text: '之前那条任务记录已经失效了，我这边查不到结果。', reason: 'expired', next: 'end-turn',
      instruction: '只朗读 text 一次，然后结束本轮回复，让设备回到聆听状态。' } }
}

/** Handle an MCP JSON-RPC message using only the fixed session's read methods.
 * @param {unknown} message Incoming JSON value.
 * @param {object} store Experiment store service.
 * @param {string} sessionId Deployment-selected session identity.
 * @returns {Promise<object|null>} JSON-RPC response, or null for a notification.
 */
export async function handleMessage(message, store, sessionId, delegation, context = {}) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') return failure(null, -32600, 'Invalid Request')
  const hasId = Object.hasOwn(message, 'id')
  if (hasId && !(typeof message.id === 'string' || (typeof message.id === 'number' && Number.isFinite(message.id)) || message.id === null)) return failure(null, -32600, 'Invalid Request')
  if (!hasId) return null
  const { id, method, params } = message
  if (method === 'initialize') {
    const supported = ['2024-11-05', '2025-03-26', '2025-06-18']
    const version = supported.includes(params?.protocolVersion) ? params.protocolVersion : '2024-11-05'
    return response(id, { protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'moss-xiaozhi-readonly', version: '0.1.0' } })
  }
  if (method === 'ping') return response(id, {})
  if (method === 'tools/list') return response(id, { tools })
  if (method !== 'tools/call') return failure(id, -32601, 'Method not found')
  const name = params?.name
  const args = params?.arguments ?? {}
  if (!args || typeof args !== 'object' || Array.isArray(args)) return failure(id, -32602, 'Invalid tool arguments')
  if (name === 'moss_status') {
    if (Object.keys(args).length) return failure(id, -32602, 'Invalid tool arguments')
    let live = null
    try { live = typeof context.liveControl === 'function' ? context.liveControl() : context.liveControl } catch { live = null }
    const liveControl = live?.configured ? live?.allowLive ? 'approval_required' : 'disabled' : 'unavailable'
    const supportedTasks = ['experiment_protocol_authoring', 'local_analysis', '3d_preview', 'same_experiment_revision']
    if (delegation && liveControl === 'approval_required') supportedTasks.push('gated_real_robot_run')
    return response(id, text({
      experiment_store: 'available',
      delegation: Boolean(delegation),
      supported_tasks: delegation ? supportedTasks : [],
      device_status: 'not_checked',
      live_control: liveControl,
      note: liveControl === 'approval_required'
        ? '真机运行由电脑端实验助手执行，须协议分析通过并在网页上由现场操作员确认；语音端不能直接启动机器人，也不能代替确认。'
        : '这是电脑端 MOSS。可在此生成与修改实验协议并显示预览；当前语音桥不能启动真机运行。',
    }))
  }
  if (name === 'moss_delegate' || name === 'moss_task_status') {
    const submitting = name === 'moss_delegate'
    const valid = submitting
      ? Object.keys(args).every(arg => ['message', 'newExperiment', 'newTask'].includes(arg)) &&
        (args.newExperiment === undefined || typeof args.newExperiment === 'boolean') &&
        (args.newTask === undefined || (typeof args.newTask === 'boolean' && (args.newExperiment === undefined || args.newExperiment === args.newTask))) &&
        typeof args.message === 'string' && Boolean(args.message.trim()) && args.message.length <= 8000
      : Object.keys(args).every(arg => ['jobId', 'userQuery'].includes(arg)) &&
        (args.userQuery === undefined || typeof args.userQuery === 'boolean') &&
        (args.jobId === undefined || (typeof args.jobId === 'string' && Boolean(args.jobId.trim()) && args.jobId.length <= 128))
    if (!valid) return failure(id, -32602, 'Invalid tool arguments')
    if (!delegation) return response(id, text({ error: '委派服务不可用。' }, true))
    try {
      if (submitting) {
        const accepted = await delegation.submit(args.message, { newExperiment: args.newExperiment ?? args.newTask ?? false, source: 'xiaozhi' })
        const receipt = delegation.voiceReceipt ? { ...accepted, ...delegation.voiceReceipt(accepted.jobId) } : accepted
        let settled = null
        if (typeof delegation.voiceSettle === 'function') {
          settled = await delegation.voiceSettle(accepted.jobId, { signal: context.signal })
        }
        const finished = settled !== null && !['running', 'timeout'].includes(settled.status)
        return response(id, text(finished ? { ...receipt, ...settled } : receipt))
      }
      const latestJobId = () => delegation.workbench?.().jobId ?? null
      const omitted = args.jobId === undefined
      // An omitted receipt must not turn an automatic poll into a progress
      // question: that reply would end the turn before the answer exists. Only
      // the caller's userQuery flag decides that.
      const userQuery = args.userQuery ?? false
      const read = async (jobId, jobIdSource = omitted ? 'latest' : 'explicit') => delegation.voiceStatus
        ? await delegation.voiceStatus(jobId, { userQuery, signal: context.signal, jobIdSource })
        : delegation.get(jobId)
      let jobId = args.jobId
      if (omitted) {
        jobId = latestJobId()
        if (!jobId) return response(id, text(idleReport()))
      }
      try {
        return response(id, text(await read(jobId)))
      } catch {
        if (omitted) throw new Error('任务记录不可读')
        const latest = latestJobId()
        if (!latest || latest === jobId) return response(id, text(expiredReport()))
        return response(id, text({ ...await read(latest, 'fallback'), note: '旧任务记录已失效，以下是最新任务。' }))
      }
    } catch (error) {
      return response(id, text({ error: String(error.message).slice(0, 300) }, true))
    }
  }
  if (name !== 'moss_experiment_status') return failure(id, -32602, 'Unknown tool')
  if (Object.keys(args).length !== 1 || typeof args.id !== 'string' || !args.id.trim() || args.id.length > 128) return failure(id, -32602, 'Invalid tool arguments')
  sessionId = delegation?.activeSessionId?.() ?? sessionId
  if (sessionId === null) return response(id, text({ error: '尚未绑定网页实验会话。' }, true))
  try {
    const experiment = await store.getForSession(sessionId, args.id)
    const checks = await store.getChecksForSession(sessionId, args.id, experiment.revision)
    const latest = new Map()
    for (const check of checks) latest.set(check.name, check.status)
    return response(id, text({ id: experiment.id, revision: experiment.revision, created_at: experiment.createdAt, checks: [...latest].slice(-20).map(([name, status]) => ({ name: String(name).slice(0, 100), status })), note: '检查记录由本地存储提供，不表示真机就绪。' }))
  } catch {
    return response(id, text({ error: '实验不存在、不可访问或存储不可用。' }, true))
  }
}

/** Supervise one outbound MCP endpoint without replaying accepted Agent turns.
 * @param {object} options Endpoint, store, delegation and configurable transport budgets.
 * @returns {Function} Async disposer with a credential-free snapshot method.
 */
export function connectBridge({ url, sessionId, store, delegation, liveControl = null, WebSocketClass = WebSocket, onState = () => {}, reconnectMinMs = 1000, reconnectMaxMs = 30000, connectTimeoutMs = 10000, heartbeatMs = 20000 }) {
  if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId.trim())) throw new Error('xiaozhi requires a fixed session ID or null')
  let parsed
  try { parsed = new URL(url) } catch { throw new Error('xiaozhi endpoint is invalid') }
  if (parsed.protocol !== 'wss:' || parsed.username || parsed.password || parsed.hash) throw new Error('xiaozhi endpoint must be a secure WebSocket URL without userinfo or fragment')
  if (!store || typeof store.getForSession !== 'function' || typeof store.getChecksForSession !== 'function') throw new Error('xiaozhi requires the session-scoped experiment store')
  if (![reconnectMinMs, reconnectMaxMs, connectTimeoutMs, heartbeatMs].every(value => Number.isSafeInteger(value) && value > 0) || reconnectMaxMs < reconnectMinMs) throw new Error('xiaozhi transport budgets must be positive, with reconnectMaxMs >= reconnectMinMs')
  let socket, retryTimer, heartbeatTimer
  let attempts = 0
  let disposed = false
  let state = { status: 'connecting', reconnects: 0, registered: false, lastCall: null, clientInfo: null, updatedAt: Date.now() }
  const pending = new Set()
  const snapshot = () => ({ ...state, lastCall: state.lastCall === null ? null : { ...state.lastCall } })
  const notify = (status, extra = {}) => {
    state = { ...state, ...extra, status, updatedAt: Date.now() }
    try { onState(status, snapshot()) } catch { console.warn('xiaozhi status observer failed') }
  }
  const connect = () => {
    if (disposed) return
    notify('connecting', { registered: false })
    let current
    try { current = new WebSocketClass(parsed.href, { handshakeTimeout: connectTimeoutMs, maxPayload: 65536 }) }
    catch { scheduleRetry(); return }
    socket = current
    let alive = true
    const requests = new Map()
    current.on?.('pong', () => { alive = true })
    current.addEventListener('open', () => {
      if (disposed || socket !== current) return
      notify('connected')
      if (typeof current.ping === 'function') heartbeatTimer = setInterval(() => {
        if (!alive) { current.terminate(); return }
        alive = false
        try { current.ping() } catch { current.terminate() }
      }, heartbeatMs)
    })
    current.addEventListener('error', () => { if (!disposed && socket === current) notify('connection_error', { registered: false }) })
    current.addEventListener('close', () => {
      if (socket !== current) return
      for (const request of requests.values()) request.abort()
      clearInterval(heartbeatTimer)
      if (!disposed) scheduleRetry()
    })
    current.addEventListener('message', event => {
      if (disposed || socket !== current) return
      const controller = new AbortController()
      const operation = (async () => {
        let answer, message
        if (typeof event.data !== 'string' || event.data.length > 65536) answer = failure(null, -32600, 'Invalid Request')
        else {
          try { message = JSON.parse(event.data) } catch { answer = failure(null, -32700, 'Parse error') }
          if (message?.method === 'notifications/cancelled') { requests.get(JSON.stringify(message.params?.requestId))?.abort(); return }
          if (message && message.method === undefined && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'))) return
          if (message?.id !== undefined && requests.has(JSON.stringify(message.id))) return
          if (message?.id !== undefined) requests.set(JSON.stringify(message.id), controller)
          if (message?.method === 'initialize') notify(state.status, { clientInfo: {
            name: typeof message.params?.clientInfo?.name === 'string' ? message.params.clientInfo.name : null,
            version: typeof message.params?.clientInfo?.version === 'string' ? message.params.clientInfo.version : null,
            protocolVersion: typeof message.params?.protocolVersion === 'string' ? message.params.protocolVersion : null,
            capabilities: message.params?.capabilities && typeof message.params.capabilities === 'object' ? Object.keys(message.params.capabilities) : [],
          } })
          if (message !== undefined) {
            const name = message.method === 'tools/call' && tools.some(tool => tool.name === message.params?.name) ? message.params.name : null
            const receivedAt = Date.now()
            if (name !== null) notify(state.status, { lastCall: { name, status: 'received', receivedAt, source: 'xiaozhi-mcp' } })
            try { answer = await handleMessage(message, store, sessionId, delegation, { signal: controller.signal, liveControl }) }
            catch { answer = failure(message?.id ?? null, -32603, 'Internal error') }
            if (name !== null && !disposed && socket === current && !controller.signal.aborted) notify(state.status, { lastCall: { name, status: answer?.error || answer?.result?.isError ? 'error' : 'replied', receivedAt, source: 'xiaozhi-mcp' } })
          }
        }
        if (!disposed && !controller.signal.aborted && socket === current && answer && current.readyState === 1) {
          try {
            current.send(JSON.stringify(answer))
            if (message?.method === 'tools/list' && answer.result) {
              attempts = 0
              notify('ready', { registered: true })
            }
          } catch { if (!disposed) { notify('connection_error', { registered: false }); current.terminate?.() } }
        }
        if (message?.id !== undefined && requests.get(JSON.stringify(message.id)) === controller) requests.delete(JSON.stringify(message.id))
      })()
      pending.add(operation)
      void operation.then(() => pending.delete(operation), () => { pending.delete(operation); if (!disposed && socket === current) { notify('connection_error', { registered: false }); current.terminate?.() } })
    })
  }
  const scheduleRetry = () => {
    if (disposed) return
    clearTimeout(retryTimer)
    const wait = Math.min(reconnectMaxMs, reconnectMinMs * 2 ** Math.min(attempts++, 20))
    notify('retrying', { registered: false, reconnects: state.reconnects + 1 })
    retryTimer = setTimeout(connect, wait)
  }
  connect()
  const dispose = async () => {
    if (!disposed) {
      disposed = true
      clearTimeout(retryTimer); clearInterval(heartbeatTimer)
      if (socket && socket.readyState !== 3) {
        const current = socket
        if (typeof current.terminate === 'function') {
          await new Promise(resolve => { current.addEventListener('close', resolve, { once: true }); current.terminate() })
        } else current.close()
      }
    }
    await Promise.allSettled(pending)
    notify('stopped', { registered: false })
  }
  dispose.snapshot = snapshot
  return dispose
}

