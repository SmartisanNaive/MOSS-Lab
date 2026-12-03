import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createDelegation } from './delegation.mjs'
import { createVoiceFeedback, spokenReply, spokenSummary } from './voice-feedback.mjs'
import { handleMessage } from './bridge.mjs'

function fixture() {
  const handlers = new Map(), requests = [], removed = []
  let created = 0
  const events = { on(name, fn) {
    if (!handlers.has(name)) handlers.set(name, new Set())
    handlers.get(name).add(fn)
    return () => handlers.get(name).delete(fn)
  } }
  const emit = (name, ...args) => { for (const fn of [...handlers.get(name) ?? []]) fn(...args) }
  const delegation = createDelegation({ events, workspaces: { list: () => [{ id: 'w' }] },
    controller: { create: async () => ({ sessionId: 's' + ++created }), rename: async () => {}, prompt: async input => { requests.push(input) } },
    removePendingVoice: async (id, requestId) => removed.push({ id, requestId }) })
  return { delegation, requests, removed, get created() { return created },
    claim(index, turn = 1) { const request = requests[index]; emit('agent/inbox/claimed', { agent: { id: request.sessionId }, message: { source: { rpcId: request.requestId } }, turn }) },
    end(index, text = 'done', turn = 1, reason = 'completed') {
      const request = requests[index]
      emit('session/event', { id: request.sessionId }, { type: 'assistant/message', data: { turn, message: { content: [{ type: 'text', text }] } } })
      emit('session/event', { id: request.sessionId }, { type: 'turn/end', data: { turn, reason: { kind: reason } } })
    },
  }
}

test('amendments immediately supersede older jobs and cannot publish an older intent', async () => {
  const f = fixture()
  try {
    const first = await f.delegation.submit('3 repeats'); f.claim(0)
    const originalGuard = f.delegation.captureIntent(first.sessionId).assertCurrent
    const firstFocus = f.delegation.workbench().focusSequence
    const amended = await f.delegation.submit('actually 4 repeats')
    assert.equal(amended.sessionId, first.sessionId)
    assert.equal(f.requests[1].mode, 'steer')
    assert.equal(f.delegation.get(first.jobId).status, 'superseded')
    assert.equal(f.delegation.get(first.jobId).supersededBy, amended.jobId)
    assert.equal(f.delegation.get(first.jobId).cycleId, f.delegation.get(amended.jobId).cycleId)
    assert.equal(f.delegation.workbench().focusSequence, firstFocus)
    assert.deepEqual(f.removed, [{ id: first.sessionId, requestId: f.requests[0].requestId }])
    assert.throws(originalGuard, error => error.code === 'VOICE_SUPERSEDED')
    assert.throws(() => f.delegation.captureIntent(first.sessionId), error => error.code === 'VOICE_INTENT_PENDING')
    assert.throws(originalGuard, error => error.code === 'VOICE_SUPERSEDED')
    f.end(0, 'old result')
    assert.equal(f.delegation.get(amended.jobId).status, 'running')
    f.claim(1, 2)
    f.delegation.captureIntent(first.sessionId).assertCurrent()
    assert.equal(f.delegation.captureIntent(first.sessionId).previewReady({ id: 'e', revision: 2 }), true)
    const readyFocus = f.delegation.workbench().focusSequence
    assert.ok(readyFocus > firstFocus)
    f.delegation.captureIntent(first.sessionId).previewReady({ id: 'e', revision: 2 })
    assert.equal(f.delegation.workbench().focusSequence, readyFocus)
    f.end(1, 'new result', 2)
    assert.equal(f.delegation.get(amended.jobId).phase, 'preview_ready')
    assert.equal(f.delegation.get(amended.jobId).result, 'new result')
  } finally { f.delegation.close() }
})

test('concurrent voice admissions share one conversation and retain only the latest pending amendment', async () => {
  const f = fixture()
  try {
    const receipts = await Promise.all(['3 repeats', '4 repeats', '5 repeats'].map(text => f.delegation.submit(text)))
    assert.equal(f.created, 1)
    assert.deepEqual(f.requests.map(request => request.mode), ['queue', 'steer', 'steer'])
    assert.deepEqual(receipts.map(receipt => f.delegation.get(receipt.jobId).status), ['superseded', 'superseded', 'running'])
    assert.equal(f.removed.length, 2)
    f.claim(2)
    f.end(2, 'five repeats')
    assert.equal(f.delegation.get(receipts[2].jobId).result, 'five repeats')
  } finally { f.delegation.close() }
})

test('three wait hints cover the whole amendment cycle; automatic completion is issued once', async () => {
  const f = fixture()
  let now = 0
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 1, now: () => now })
  try {
    const first = await f.delegation.submit('3 repeats'); f.claim(0)
    const receipt = feedback.receipt(first.jobId)
    assert.equal(receipt.speech.waitingCount, 1)
    assert.equal(receipt.speech.next, 'poll')
    now = 14
    assert.equal((await feedback.status(first.jobId)).speech.speak, false)
    now = 15
    const waiting = await feedback.status(first.jobId)
    assert.equal(waiting.speech.waitingCount, 2)
    assert.equal(waiting.speech.next, 'poll')
    assert.match(waiting.speech.instruction, /继续/)
    const latest = await f.delegation.submit('4 repeats'); f.claim(1)
    const amended = feedback.receipt(latest.jobId)
    assert.equal(amended.speech.text, '收到修改，正在准备。')
    assert.equal(amended.speech.waitingCount, 2)
    now = 45
    const released = await feedback.status(latest.jobId)
    assert.equal(released.speech.waitingCount, 3)
    assert.equal(released.speech.next, 'end-turn')
    assert.match(released.speech.instruction, /结束本轮/)
    now = 10000
    for (let i = 0; i < 65; i++) assert.equal((await feedback.status(latest.jobId)).speech.speak, false)
    const old = await feedback.status(first.jobId)
    assert.equal(old.followJobId, latest.jobId)
    assert.equal(old.speech.speak, false)
    assert.equal(feedback.snapshot().waitingCount, 3)
    f.delegation.captureIntent(latest.sessionId).previewReady({ id: 'e', revision: 4 })
    f.end(1, 'a very long assistant explanation')
    const completed = await feedback.status(latest.jobId)
    assert.equal(completed.speech.text, 'a very long assistant explanation')
    assert.equal(completed.result, completed.speech.text)
    assert.equal(completed.speech.speak, true)
    assert.equal(completed.speech.next, 'end-turn')
    assert.equal((await feedback.status(latest.jobId)).speech.speak, false)
    const next = await f.delegation.submit('another task')
    assert.equal(feedback.receipt(next.jobId).speech.waitingCount, 1)
    await feedback.status(latest.jobId)
    assert.equal(feedback.snapshot().waitingCount, 1)
  } finally { feedback.close(); f.delegation.close() }
})

test('explicit progress questions are answered without resetting the automatic speech budget', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 1, now: () => 0 })
  try {
    const accepted = await f.delegation.submit('work')
    feedback.receipt(accepted.jobId)
    const answer = await feedback.status(accepted.jobId, { userQuery: true })
    assert.equal(answer.speech.speak, true)
    assert.equal(answer.speech.waitingCount, 1)
    assert.equal(answer.speech.reason, 'user_query')
  } finally { feedback.close(); f.delegation.close() }
})

test('spoken replies carry the answer itself, stripped of report formatting', () => {
  assert.equal(spokenReply('确认了：磁力架在 C3，但台面配置缺 C3 落点。细节见下。'), '确认了：磁力架在 C3，但台面配置缺 C3 落点。详情看电脑。')
  assert.equal(spokenReply('## 标题\n\n- **第一点**：成功\n- 第二点：失败\n'), '标题 第一点：成功 第二点：失败')
  assert.equal(spokenReply('第一句。第二句不应朗读。'), '第一句。详情看电脑。')
  assert.equal(spokenReply('| a | b |\n|---|---|\n| 1 | 2 |\n\n移动完成。'), '移动完成。')
  assert.equal(spokenReply('```\ncode only\n```'), '')
  assert.equal(spokenReply(''), '')
  const long = spokenReply('第一句说明这次搬运没有发生，因为台面配置缺少 C3 的落点区域，需要在触屏重新设置一次磁力架并保存。第二句补充很多细节。')
  assert.ok(long.length <= 120)
  assert.match(long, /详情看电脑/)
})

test('completion summaries keep a few leading sentences within the budget', () => {
  assert.equal(spokenSummary('第一句。第二句。第三句。'), '第一句。第二句。第三句。')
  assert.equal(spokenSummary('确认了：磁力架在 C3，但台面配置缺 C3 落点。细节见下。'), '确认了：磁力架在 C3，但台面配置缺 C3 落点。细节见下。')
  const clipped = spokenSummary('第一句说明这次搬运没有发生，因为台面配置缺少 C3 的落点区域，需要在触屏重新设置一次磁力架并保存。第二句补充很多细节，包括落点坐标和磁力架型号。第三句还要说明目标板孔位。')
  assert.ok(clipped.length <= 120)
  assert.match(clipped, /详情看电脑/)
})

test('one delegate call can already return the finished answer', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 1, settleMs: 40 })
  const delegation = { ...f.delegation, voiceReceipt: feedback.receipt, voiceStatus: feedback.status,
    voiceSettle: (id, options) => feedback.settle(id, options) }
  const call = name => handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { message: '帮我把 C2 的板子搬到 C3' } } }, {}, null, delegation)
  try {
    const pending = call('moss_delegate')
    await new Promise(resolve => setImmediate(resolve))
    f.claim(0)
    f.end(0, '确认了：磁力架在 C3，但台面配置缺少 C3 落点，板子没有移动。')
    const answer = JSON.parse((await pending).result.content[0].text)
    assert.equal(answer.status, 'completed')
    assert.equal(answer.speech.speak, true)
    assert.equal(answer.speech.text, '确认了：磁力架在 C3，但台面配置缺少 C3 落点，板子没有移动。')
  } finally { feedback.close(); f.delegation.close() }
})

test('a new request never replays an answer the device already heard, but an explicit progress query still reports it', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 1, settleMs: 0 })
  const delegation = { ...f.delegation, voiceReceipt: feedback.receipt, voiceStatus: feedback.status,
    voiceSettle: (id, options) => feedback.settle(id, options) }
  const call = (id, message) => handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'moss_delegate', arguments: { message } } }, {}, null, delegation)
  const status = (id, args = { jobId: id }) => handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'moss_task_status', arguments: args } }, {}, null, delegation)
  try {
    const first = JSON.parse((await call(1, '设计一个实验')).result.content[0].text)
    f.claim(0)
    f.end(0, '第一件事已经完成：协议已通过本地模拟。')
    const heard = JSON.parse((await status(first.jobId)).result.content[0].text)
    assert.equal(heard.speech.speak, true)
    const second = JSON.parse((await call(2, '再改一下体积')).result.content[0].text)
    assert.equal(second.previousSpeech, undefined)
    assert.equal(second.speech.speak, true)
    const old = JSON.parse((await status(first.jobId, { jobId: first.jobId, userQuery: true })).result.content[0].text)
    assert.equal(old.speech.text, '第一件事已经完成：协议已通过本地模拟。')
    assert.equal(old.speech.next, 'end-turn')
  } finally { feedback.close(); f.delegation.close() }
})

test('a missed completion is not announced on the next delegation and is reported only when asked', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 1, now: () => 0 })
  try {
    const first = await f.delegation.submit('长时间实验', { source: 'xiaozhi' }); f.claim(0)
    // The device ends its turn before the workbench answers.
    f.end(0, '方案已经准备好，请在电脑上查看。')
    const next = await f.delegation.submit('新的问题', { source: 'xiaozhi' }); f.claim(1)
    const receipt = feedback.receipt(next.jobId)
    assert.equal(receipt.previousSpeech, undefined)
    assert.equal(receipt.speech.text, '实验正在准备。')
    const asked = await feedback.status(first.jobId, { userQuery: true })
    assert.equal(asked.speech.text, '方案已经准备好，请在电脑上查看。')
  } finally { feedback.close(); f.delegation.close() }
})

test('a clarification the device never heard is reported only when asked', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 10000, now: () => 0 })
  try {
    const first = await f.delegation.submit('搬板', { source: 'xiaozhi' }); f.claim(0)
    f.delegation.captureIntent(first.sessionId).needsInput('需要确认型号', '还需要：PCR板型号', '已记下：搬板')
    f.end(0, '已记下：搬板。还需要：PCR板型号')
    const asked = await feedback.status(first.jobId, { userQuery: true })
    assert.equal(asked.speech.text, '已记下：搬板。还需要：PCR板型号')
  } finally { feedback.close(); f.delegation.close() }
})

test('waiting hints name the preparation instead of terse acknowledgements', async () => {
  const f = fixture()
  let now = 0
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 1, now: () => now })
  try {
    const accepted = await f.delegation.submit('准备实验'); f.claim(0)
    assert.equal(feedback.receipt(accepted.jobId).speech.text, '实验正在准备。')
    now = 15
    assert.equal((await feedback.status(accepted.jobId)).speech.text, '实验还在准备。')
    assert.equal((await feedback.status(accepted.jobId, { userQuery: true })).speech.text, '实验正在准备。')
    const amended = await f.delegation.submit('再加一个条件'); f.claim(1)
    assert.equal(feedback.receipt(amended.jobId).speech.text, '收到修改，正在准备。')
  } finally { feedback.close(); f.delegation.close() }
})

test('cancelling a status watch removes its subscription without cancelling the actual task', async () => {
  const f = fixture()
  let subscriptions = 0
  const watchable = { ...f.delegation, subscribe(listener) { subscriptions++; const stop = f.delegation.subscribe(listener); return () => { subscriptions--; stop() } } }
  const feedback = createVoiceFeedback({ delegation: watchable, offsetsMs: [0, 15, 45], pollWaitMs: 10000 })
  try {
    const job = await f.delegation.submit('work')
    feedback.receipt(job.jobId)
    const controller = new AbortController()
    const pending = feedback.status(job.jobId, { signal: controller.signal })
    assert.equal(subscriptions, 1)
    controller.abort()
    await assert.rejects(pending, /取消/)
    assert.equal(subscriptions, 0)
    assert.equal(f.delegation.get(job.jobId).status, 'running')
  } finally { feedback.close(); f.delegation.close() }
})

test('a clarification focuses once and finishes as needs_input rather than a preview completion', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 10000 })
  try {
    const accepted = await f.delegation.submit('missing conditions'); f.claim(0)
    assert.equal(feedback.receipt(accepted.jobId).speech.waitingCount, 1)
    const firstPoll = feedback.status(accepted.jobId)
    const concurrentPoll = feedback.status(accepted.jobId)
    const initialFocus = f.delegation.workbench().focusSequence
    assert.equal(f.delegation.captureIntent(accepted.sessionId).needsInput('每孔最终体积是多少？'), true)
    const confirmationFocus = f.delegation.workbench().focusSequence
    assert.ok(confirmationFocus > initialFocus)
    const [heard, silent] = await Promise.all([firstPoll, concurrentPoll])
    assert.equal(heard.status, 'running')
    assert.equal(heard.awaitingConfirmation, true)
    assert.equal(heard.speech.text, '每孔最终体积是多少？')
    assert.equal(heard.speech.next, 'end-turn')
    assert.equal(heard.speech.waitingCount, 1)
    assert.equal(silent.speech.speak, false)
    f.delegation.captureIntent(accepted.sessionId).needsInput('每孔最终体积是多少？')
    assert.equal(f.delegation.workbench().focusSequence, confirmationFocus)
    f.end(0, '每孔最终体积是多少？')
    assert.equal((await feedback.status(accepted.jobId)).speech.speak, false)
    assert.equal((await feedback.status(accepted.jobId, { userQuery: true })).speech.text, '每孔最终体积是多少？')
  } finally { feedback.close(); f.delegation.close() }
})

test('a long clarification is condensed before it is spoken', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 10000 })
  try {
    const accepted = await f.delegation.submit('missing conditions'); f.claim(0)
    const long = '请提供这个新实验的必要信息，我好写协议：\n1. 机器型号是 Flex 还是 OT-2？\n2. 源板、目标板、枪头盒分别放哪个槽位？\n3. 源液是什么、初始体积多少、每孔转移多少微升？\n4. 需要混匀吗、每次换枪头吗？'
    assert.ok(long.length > 80)
    f.delegation.captureIntent(accepted.sessionId).needsInput(long)
    const heard = await feedback.status(accepted.jobId)
    assert.equal(heard.awaitingConfirmation, true)
    assert.equal(heard.speech.text, '请提供这个新实验的必要信息，我好写协议。详细问题请看电脑。')
    assert.equal(heard.result, heard.speech.text)
    assert.equal(heard.question, heard.speech.text)
    assert.match(heard.speech.instruction, /不要朗读/)
    assert.equal(heard.speech.speak, true)
  } finally { feedback.close(); f.delegation.close() }
})

test('the workbench voice question names only the missing facts', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 10000 })
  try {
    const accepted = await f.delegation.submit('missing conditions'); f.claim(0)
    const long = '请提供这个新实验的必要信息：机器型号是 Flex 还是 OT-2，源板、目标板、枪头盒放哪个槽位，源液是什么，每孔转移多少微升。'
    f.delegation.captureIntent(accepted.sessionId).needsInput(long, '还需要：目标板孔位、每孔体积')
    const heard = await feedback.status(accepted.jobId)
    assert.equal(heard.speech.text, '还需要：目标板孔位、每孔体积')
    assert.equal(heard.question, '还需要：目标板孔位、每孔体积')
    assert.equal(heard.speech.next, 'end-turn')
  } finally { feedback.close(); f.delegation.close() }
})

test('a clarification speaks the progress summary before the missing facts', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 10000 })
  try {
    const accepted = await f.delegation.submit('missing conditions'); f.claim(0)
    f.delegation.captureIntent(accepted.sessionId).needsInput('请提供参数', '还需要：每孔体积', '我按默认参数先做了')
    const heard = await feedback.status(accepted.jobId)
    assert.equal(heard.awaitingConfirmation, true)
    assert.equal(heard.speech.text, '我按默认参数先做了。还需要：每孔体积')
    assert.equal(heard.speech.next, 'end-turn')
  } finally { feedback.close(); f.delegation.close() }
})

test('voice answers follow the original experiment even when the caller sets the new-task flag', async () => {
  const f = fixture()
  const feedback = createVoiceFeedback({ delegation: f.delegation, offsetsMs: [0, 15, 45], pollWaitMs: 1 })
  const delegation = { ...f.delegation, voiceReceipt: feedback.receipt, voiceStatus: feedback.status }
  const request = (name, args) => handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, {}, null, delegation)
  const call = async (name, args) => JSON.parse((await request(name, args)).result.content[0].text)
  try {
    const first = await call('moss_delegate', { message: '设计一个实验' })
    f.claim(0)
    f.delegation.captureIntent(first.sessionId).needsInput('每孔最终体积是多少？')
    const early = await call('moss_delegate', { message: '50 微升', newExperiment: true })
    assert.equal(early.sessionId, first.sessionId)
    assert.equal(f.requests[1].mode, 'queue')
    assert.equal((await call('moss_task_status', { jobId: first.jobId })).followJobId, early.jobId)
    f.claim(1, 2)
    f.delegation.captureIntent(early.sessionId).needsInput('重复几次？')
    f.end(1, '', 2)
    assert.equal((await call('moss_task_status', { jobId: early.jobId })).status, 'completed')
    const conflict = await request('moss_delegate', { message: '50 微升', newExperiment: true, newTask: false })
    assert.equal(conflict.error.code, -32602)
    const next = await call('moss_delegate', { message: '三次，继续这个实验', newTask: true })
    assert.equal(next.sessionId, first.sessionId)
    assert.match(f.requests[2].content[0].text, /对刚才实验问题的回复/)
    const previous = await call('moss_task_status', { jobId: early.jobId })
    assert.equal(previous.followJobId, next.jobId)
    assert.equal(previous.awaitingConfirmation, false)
    assert.equal(previous.speech.speak, false)
    f.claim(2, 3)
    f.delegation.captureIntent(next.sessionId).needsInput('用哪种移液器？')
    const fresh = await call('moss_delegate', { message: '另外开一个实验，研究温度对反应速率的影响', newExperiment: true })
    assert.notEqual(fresh.sessionId, next.sessionId)
    assert.equal(f.created, 2)
  } finally { feedback.close(); f.delegation.close() }
})


test('stopping the final reply retains the preview published for that exact job', async () => {
  const f = fixture()
  try {
    const accepted = await f.delegation.submit('analyze current experiment')
    f.claim(0)
    f.delegation.captureIntent(accepted.sessionId).previewReady({ id: 'e', revision: 3 })
    f.end(0, 'partial reply', 1, 'aborted')
    assert.equal(f.delegation.workbench().status, 'error')
    assert.deepEqual(f.delegation.workbench().preview, { id: 'e', revision: 3 })
    assert.deepEqual(f.delegation.get(accepted.jobId).preview, { id: 'e', revision: 3 })
  } finally { f.delegation.close() }
})


test('a normal Web publication after voice completion opens its current preview without changing the old receipt', async () => {
  const f = fixture()
  try {
    const accepted = await f.delegation.submit('voice request'); f.claim(0); f.end(0)
    const oldReceipt = f.delegation.get(accepted.jobId)
    const before = f.delegation.workbench()
    const intent = f.delegation.captureIntent(accepted.sessionId)
    intent.assertCurrent()
    assert.equal(intent.previewReady({ id: 'manual', revision: 2 }), true)
    const view = f.delegation.workbench()
    assert.equal(view.jobId, null)
    assert.equal(view.sessionId, accepted.sessionId)
    assert.equal(view.sequence, before.sequence)
    assert.ok(view.focusSequence > before.focusSequence)
    assert.deepEqual(view.preview, { id: 'manual', revision: 2 })
    assert.deepEqual(f.delegation.get(accepted.jobId), oldReceipt)
  } finally { f.delegation.close() }
})

test('a new voice intent invalidates an in-flight normal Web publication', async () => {
  const f = fixture()
  try {
    const first = await f.delegation.submit('first'); f.claim(0); f.end(0)
    const normal = f.delegation.captureIntent(first.sessionId)
    const next = await f.delegation.submit('new voice')
    const focus = f.delegation.workbench().focusSequence
    assert.throws(normal.assertCurrent, error => error.code === 'VOICE_SUPERSEDED')
    assert.equal(normal.previewReady({ id: 'old', revision: 1 }), false)
    assert.equal(f.delegation.workbench().jobId, next.jobId)
    assert.equal(f.delegation.workbench().focusSequence, focus)
    assert.equal(f.delegation.workbench().preview, null)
  } finally { f.delegation.close() }
})

test('an already captured voice publication can finish after its final reply was stopped', async () => {
  const f = fixture()
  try {
    const accepted = await f.delegation.submit('analyze'); f.claim(0)
    const intent = f.delegation.captureIntent(accepted.sessionId)
    f.end(0, 'partial', 1, 'aborted')
    intent.assertCurrent()
    assert.equal(intent.previewReady({ id: 'e', revision: 3 }), true)
    assert.equal(f.delegation.get(accepted.jobId).status, 'error')
    assert.deepEqual(f.delegation.get(accepted.jobId).preview, { id: 'e', revision: 3 })
  } finally { f.delegation.close() }
})


