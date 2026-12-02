/** Bound automatic speech across one task, its amendments, and a completion the device missed; result queries stay cancellable. */

/** Spoken line shown when the workbench must release the device without a result. */
const RELEASE_LINE = '实验还在准备，你可以稍后再问我。'

/** Strip Markdown, links and code so a value can be read aloud. */
function plainText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*\|.*$/gm, ' ')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[#>`*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Keep up to a few leading sentences within a character budget, for a completion summary. */
export function spokenSummary(value, { limit = 80, sentences = 3 } = {}) {
  const text = plainText(value)
  if (!text) return ''
  const chunks = text.match(/[^。！？!?]*[。！？!?]/g)
  if (!chunks || chunks.length === 0) return spokenReply(text, { limit })
  const kept = []
  let total = 0
  for (const raw of chunks) {
    const head = raw.replace(/[。！？!?，、,；;：:]+$/, '').trim()
    if (!head) continue
    if (kept.length >= sentences) break
    const room = limit - total
    if (room <= 0) break
    if (head.length <= room) { kept.push(head); total += head.length + 1 }
    else { kept.push(head.slice(0, room).replace(/[，、,；;：:]$/, '')); total = limit; break }
  }
  if (kept.length === 0) return spokenReply(text, { limit })
  const result = kept.join('。') + '。'
  const more = result.length < text.length
  return more ? `${result.replace(/[。！？!?]$/, '')}。详情看电脑。` : result
}

/** Spoken line for each checkpoint; derived from the checkpoint count when not overridden. */
function waitingMessages(offsetsMs, provided) {
  if (provided) return provided
  const list = ['实验正在准备。']
  for (let i = 1; i < offsetsMs.length; i++) {
    if (i === offsetsMs.length - 1) list.push(RELEASE_LINE)
    else if (i === 1) list.push('实验还在准备。')
    else list.push('实验还在准备，请稍等。')
  }
  return list
}

/**
 * Render one assistant reply as a single short spoken sentence. Markdown tables,
 * code fences, links and headings are dropped, then the first sentence is kept
 * and clipped to the spoken limit so a voice turn never reads a report aloud.
 * @param {unknown} value Assistant reply text.
 * @param {{ limit?: number }} [options] Maximum spoken length before clipping.
 * @returns {string} Spoken summary, or an empty string when nothing speakable remains.
 */
export function spokenReply(value, { limit = 60 } = {}) {
  const text = plainText(value)
  if (!text) return ''
  const sentence = (text.match(/^[^。！？!?]*[。！？!?]/)?.[0] ?? text).trim()
  const head = sentence.replace(/[，、,；;：:]$/, '')
  const clipped = head.length <= limit ? head : `${head.slice(0, limit).replace(/[，、,；;：:]$/, '')}。`
  const more = clipped.length < text.length
  if (!more) return clipped
  return `${clipped.replace(/[。！？!?]$/, '')}。详情看电脑。`
}

export function createVoiceFeedback({ delegation, offsetsMs, pollWaitMs, settleMs = 0, messages, now = Date.now }) {
  if (!Array.isArray(offsetsMs) || offsetsMs.length < 2 || offsetsMs.length > 8 || offsetsMs[0] !== 0 || offsetsMs.some((value, index) => !Number.isSafeInteger(value) || value < 0 || index > 0 && value <= offsetsMs[index - 1])) throw new Error('voice feedback requires at least two increasing offsets beginning at zero')
  if (!Number.isSafeInteger(pollWaitMs) || pollWaitMs < 1) throw new Error('voice feedback requires a positive pollWaitMs')
  if (messages !== undefined && (!Array.isArray(messages) || messages.length !== offsetsMs.length || messages.some(value => typeof value !== 'string' || !value.trim()))) throw new Error('voice feedback messages must match the offsets and be non-empty')
  if (!Number.isSafeInteger(settleMs) || settleMs < 0) throw new Error('voice feedback requires a non-negative settleMs')
  const waiting = waitingMessages(offsetsMs, messages)
  const cycles = new Map()
  const lifetime = new AbortController()
  /**
   * Keep spoken answers short: a long console question is condensed to its leading
   * clause plus a pointer to the workbench, so the device never reads tables or lists.
   * @param {unknown} value Console-side question or result text.
   * @returns {string} Text safe to read aloud once.
   */
  const spoken = value => {
    const flat = String(value ?? '').replace(/\s+/g, ' ').trim()
    if (!flat || flat.length <= 80) return flat
    const colon = flat.indexOf('：')
    const head = (colon > 0 && colon <= 80 ? flat.slice(0, colon) : flat.slice(0, 80)).replace(/[，、,：:；;]$/, '')
    return `${head}。详细问题请看电脑。`
  }
  /**
   * One spoken decision. `next` tells the voice caller how the reply must end:
   * `poll` keeps observing, `end-turn` releases the device to listen again, and
   * `wait` stays quiet while observation continues.
   * @param {object} cycle Speech budget for this task cycle.
   * @param {boolean} speak Whether the caller should read `text` aloud.
   * @param {string} text Sentence to read.
   * @param {string} reason Why this decision was made.
   * @param {'poll'|'end-turn'|'wait'} next Required turn continuation.
   * @returns {object} Public speech decision.
   */
  const speech = (cycle, speak, text, reason, next = 'wait') => ({
    speak, text, reason, next,
    waitingCount: cycle.count, waitingLimit: offsetsMs.length,
    instruction: reason === 'needs_input'
      ? (speak ? '只朗读 text 一次，不加任何口头语、不复述用户原话；然后开始等用户回答；不要朗读 result 或 question 里的详细内容。' : '保持安静，等用户回答。')
      : next === 'poll'
        ? '只朗读 text 一次，不加任何口头语、不复述用户原话；然后继续调用 moss_task_status 观察该任务，不要结束本轮。'
        : next === 'end-turn'
          ? '只朗读 text 一次，不加任何口头语、不复述用户原话；然后立即结束本轮回复，不要再调用任何工具，让设备回到聆听状态。'
          : '保持安静，不播报等待、处理中或任何同义句。继续调用 moss_task_status 观察当前任务，不要结束本轮；用户改口应立即调用 moss_delegate。',
  })
  const state = id => delegation.get(id)
  const cycleFor = job => {
    if (!cycles.has(job.cycleId)) {
      if (cycles.size >= 100) cycles.delete(cycles.keys().next().value)
      cycles.set(job.cycleId, { startedAt: now(), count: 0, reported: false })
    }
    return cycles.get(job.cycleId)
  }
  const terminal = job => !['running', 'timeout'].includes(job.status)
  const pendingQuestion = job => job.phase === 'needs_input' && job.status !== 'superseded' && !job.followJobId && job.question
  const questionReported = (job, cycle) => cycle.question?.jobId === job.jobId && cycle.question.text === job.question
  /** Spoken clarification line: a short progress summary first, then the missing facts. */
  const questionText = job => job.voiceProgress
    ? job.voiceQuestion ? `${job.voiceProgress}。${job.voiceQuestion}` : job.voiceProgress
    : typeof job.voiceQuestion === 'string' && job.voiceQuestion ? job.voiceQuestion : spoken(job.question)
  /**
   * Report one job for a voice caller. A missed completion is never replayed
   * here; the caller asks for it with an explicit status query instead.
   * @param {object} job Public job state.
   * @param {boolean} userQuery Whether the operator asked for progress.
   * @param {boolean} accepted Whether this is the receipt of a new delegation.
   * @returns {object} Public report with a speech decision.
   */
  function report(job, userQuery = false, accepted = false) {
    const cycle = cycleFor(job)
    if (job.status === 'superseded' || job.followJobId) return { ...job, result: null, question: null, awaitingConfirmation: false, speech: speech(cycle, false, '', job.followJobId ? 'continued' : 'superseded'), followJobId: job.followJobId ?? job.supersededBy }
    if (pendingQuestion(job)) {
      const speak = userQuery || !questionReported(job, cycle)
      const short = questionText(job)
      cycle.question = { jobId: job.jobId, text: job.question }
      return { ...job, result: short, question: short, awaitingConfirmation: true, detailsAvailableInWorkbench: true, speech: speech(cycle, speak, speak ? short : '', 'needs_input', 'end-turn') }
    }
    job = { ...job, awaitingConfirmation: false }
    if (terminal(job)) {
      const duplicate = cycle.reported
      cycle.reported = true
      // Speak the answer itself, not a pointer to the screen; the full report stays in the workbench.
      const summary = spokenSummary(job.result)
      const fallback = job.status === 'error' ? '这次没做成，原因在电脑上。' : '已经完成了，详细结果在电脑上。'
      const text = summary || fallback
      return { ...job, result: text, detailsAvailableInWorkbench: true, speech: speech(cycle, userQuery || !duplicate, userQuery || !duplicate ? text : '', duplicate ? 'already_reported' : job.phase, 'end-turn') }
    }
    if (accepted) {
      // A receipt always answers the operator who just spoke; an amendment is
      // acknowledged even when the next timed hint is not due yet.
      const first = cycle.count === 0
      if (first) cycle.count = 1
      return { ...job, speech: speech(cycle, true, first ? waiting[0] : '收到修改，正在准备。', 'waiting', 'poll') }
    }
    if (userQuery) return { ...job, speech: speech(cycle, true, '实验正在准备。', 'user_query', 'poll') }
    const due = cycle.count < offsetsMs.length && now() - cycle.startedAt >= offsetsMs[cycle.count]
    if (due) {
      const text = waiting[cycle.count]
      const next = cycle.count === offsetsMs.length - 1 ? 'end-turn' : 'poll'
      cycle.count++
      return { ...job, speech: speech(cycle, true, text, 'waiting', next) }
    }
    return { ...job, speech: speech(cycle, false, '', 'quiet_wait') }
  }
  const ready = job => terminal(job) || (pendingQuestion(job) && !questionReported(job, cycleFor(job)))
  const waitUntilReady = async (id, timeoutMs, signal) => {
    if (ready(state(id))) return
    const scope = AbortSignal.any([signal, lifetime.signal])
    if (scope.aborted) return
    await new Promise(resolve => {
      let timer
      const finish = () => { clearTimeout(timer); stop(); scope.removeEventListener('abort', finish); resolve() }
      timer = setTimeout(finish, timeoutMs)
      const stop = delegation.subscribe(() => { if (ready(state(id))) finish() })
      scope.addEventListener('abort', finish, { once: true })
    })
  }
  return {
    receipt(id) { return report(state(id), false, true) },
    /**
     * Wait briefly for this job to finish, then report it. Used so one delegate
     * call can already carry the answer for short tasks.
     * @param {string} id Receipt job id.
     * @param {{ waitMs?: number, signal?: AbortSignal }} [options] Bound wait and caller cancellation.
     * @returns {Promise<object>} Latest speech report.
     */
    async settle(id, { waitMs = settleMs, signal = new AbortController().signal } = {}) {
      if (lifetime.signal.aborted) throw new Error('语音反馈服务已关闭')
      const job = state(id)
      if (!job) throw new Error('任务不存在')
      if (waitMs > 0 && ['running', 'timeout'].includes(job.status)) {
        await waitUntilReady(id, waitMs, signal)
      }
      return report(state(id))
    },
    /**
     * Explicitly report the latest job, including a finished answer that was not
     * spoken while the device was disconnected. Only a caller that asked for it
     * receives an old result, so a new request never replays the previous one.
     * @param {string} id Receipt job id.
     * @param {{ userQuery?: boolean, signal?: AbortSignal }} [options] Explicit-query and cancellation options.
     * @returns {Promise<object>} Latest speech report.
     */
    async status(id, { userQuery = false, signal = new AbortController().signal } = {}) {
      if (lifetime.signal.aborted) throw new Error('语音反馈服务已关闭')
      if (signal.aborted) throw new Error('语音状态查询已取消')
      let job = state(id)
      if (!ready(job) && !userQuery) {
        const scope = AbortSignal.any([signal, lifetime.signal])
        if (!scope.aborted) await new Promise(resolve => {
          const finish = () => { clearTimeout(timer); stop(); scope.removeEventListener('abort', finish); resolve() }
          const timer = setTimeout(finish, pollWaitMs)
          const stop = delegation.subscribe(() => { if (ready(state(id))) finish() })
          scope.addEventListener('abort', finish, { once: true })
        })
        if (scope.aborted) throw new Error('语音状态查询已取消')
        job = state(id)
      }
      return report(job, userQuery)
    },
    snapshot() {
      const latest = delegation.workbench().jobId
      const current = latest ? cycles.get(state(latest).cycleId) : null
      return { waitingCount: current?.count ?? 0, waitingLimit: offsetsMs.length }
    },
    close() { lifetime.abort() },
  }
}


