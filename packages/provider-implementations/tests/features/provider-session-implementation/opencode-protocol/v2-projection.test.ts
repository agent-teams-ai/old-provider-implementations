import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectOpenCodeV2NativeTurn } from '../../../../src/opencode.ts'
import type { OpenCodeV2NativeTurnCut } from '../../../../src/opencode.ts'

import { openCodeFailureReason } from '../../../../src/opencode.ts'
import { cut, editCut, rejectedRequestCut, sessionID, assistantID, content, toolInput } from './v2-cut-fixture.ts'

function assistant(value: OpenCodeV2NativeTurnCut) { return value.messages.data.find(row => row.id === assistantID)! }

function markLogExecuted(value: OpenCodeV2NativeTurnCut, index: number) {
  const event = value.log.events[index]!
  event.data = { ...event.data, executed: true }
}

test('both native dialects retain exact input, text and raw tool facts without inferring product completion', () => {
  for (const pin of ['2.0.0', '2.0.21', '2.1.4'] as const) {
    const projected = projectOpenCodeV2NativeTurn(cut(pin))
    assert.equal(projected.state, 'succeeded')
    assert.equal(projected.text, 'TEST reply')
    assert.deepEqual(projected.assistantMessageIds, [assistantID])
    assert.deepEqual(projected.tools, [{ assistantMessageId: assistantID, toolCallId: 'TEST-tool',
      toolName: 'agent-teams_task_done', status: 'completed', providerExecuted: false,
      input: toolInput, content, error: null, metadata: null,
      calledEvent: { id: 'evt_TEST5', seq: 5 },
      completedEvent: { id: 'evt_TEST6', seq: 6, type: 'session.tool.success' } }])
    assert.equal('visibleReplies' in projected, false)
    // A false provider-executed bit does not claim that local tools were not run.
    assert.equal(Object.hasOwn(projected.tools[0]!, 'executed'), false)
    assert.equal('kind' in projected.tools[0]!, false)
  }
})

test('2.1.4 requires a native idle snapshot matching the durable execution terminal', () => {
  const missing = cut('2.1.4')
  missing.messages.data = missing.messages.data.filter(item => item.type !== 'idle')
  assert.equal(projectOpenCodeV2NativeTurn(missing).state, 'unknown')
  assert.equal(projectOpenCodeV2NativeTurn(missing).reason, 'terminal_snapshot_mismatch')
  for (const status of [400, 422] as const) {
    const value = rejectedRequestCut(status), projected = projectOpenCodeV2NativeTurn(value)
    assert.equal(projected.state, 'failed'); assert.equal(projected.terminalCode, 'unsupported')
    assert.deepEqual(projected.assistantMessageIds, [assistantID])
    assert.equal(JSON.stringify(projected).includes('TEST private provider error'), false)
    const negatives: Array<(row: OpenCodeV2NativeTurnCut) => void> = [
      row => { row.messages.data[0]!.data = { ...row.messages.data[0]!.data, text: 'TEST foreign input' } },
      row => { const event = row.log.events.at(-1)!; event.data = { ...event.data, error: { type: 'TEST other', message: 'TEST other error' } } },
      row => { const event = row.log.events.find(event => event.type === 'session.step.failed')!; event.data = { ...event.data, assistantMessageID: 'msg_foreign' } },
      row => { const message = row.messages.data.find(message => message.type === 'idle')!; message.data = { ...message.data, outcome: 'succeeded' } },
      row => { row.messages.next = 'TEST unread page' },
      row => { assistant(row).data = { ...assistant(row).data, error: { type: 'TEST other', message: 'TEST other error' } } },
    ]
    for (const alter of negatives) {
      const changed = structuredClone(value); alter(changed)
      assert.equal(projectOpenCodeV2NativeTurn(changed).terminalCode, undefined)
    }
    const serverError = structuredClone(value), error = { type: 'provider.invalid-request', status: 500, message: 'TEST server failure' }
    assistant(serverError).data = { ...assistant(serverError).data, error }
    for (const event of serverError.log.events) {
      if (event.type === 'session.step.failed' || event.type === 'session.execution.failed') { event.data = { ...event.data, error } }
    }
    const failed = projectOpenCodeV2NativeTurn(serverError)
    assert.equal(failed.state, 'failed'); assert.equal(failed.terminalCode, undefined)
  }
})

test('completed step/tool does not imply native execution terminal', () => {
  const value = cut()
  value.log.events.pop(); value.log.watermark = 8
  const projected = projectOpenCodeV2NativeTurn(value)
  assert.equal(projected.state, 'pending')
  assert.equal(projected.reason, 'no_execution_terminal')
})

test('gaps, mixed sessions, duplicate delivery and mismatching snapshots remain unknown', () => {
  const negatives: Array<(value: OpenCodeV2NativeTurnCut) => void> = [
    value => { value.messages.next = 'unread_page' },
    value => { value.log.events[4]!.seq = 50 },
    value => { value.log.watermark = 8 },
    value => { value.log.watermark = Number.NaN },
    value => { value.log.watermark = Number.POSITIVE_INFINITY },
    value => { value.log.events[4]!.data = { ...value.log.events[4]!.data, sessionID: 'ses_foreign' } },
    value => { value.log.events[4]!.type = 'session.inbox.delivered' },
    value => { value.messages.data[0]!.data = { ...value.messages.data[0]!.data, text: 'foreign input' } },
    value => { value.log.events[7]!.data = { ...value.log.events[7]!.data, text: 'foreign text' } },
    value => { value.messages.data.pop() },
    value => { const row = assistant(value); row.data = { ...row.data, time: { completed: NaN } } },
    value => { const parts = assistant(value).data.content as unknown[]; parts.push(parts[1]) },
    value => { value.log.events[6]!.data = { ...value.log.events[6]!.data, content: [{ type: 'text', text: 'foreign result' }] } },
  ]
  for (const alter of negatives) {
    const value = cut(); alter(value)
    const projected = projectOpenCodeV2NativeTurn(value)
    assert.equal(projected.state, 'unknown')
    assert.deepEqual(projected.tools, [])
  }
})


test('native log sync may safely include filtered bus sequence beyond final session event', () => {
  const value = cut()
  value.log.watermark = 50
  assert.equal(projectOpenCodeV2NativeTurn(value).state, 'succeeded')
})

test('only adjacent clean retry lineage can reuse one native assistant identity', () => {
  const value = cut()
  const original = value.log.events[3]!
  const retry = { ...original, id: 'evt_retry', type: 'session.retry.scheduled', seq: 4,
    data: { sessionID, assistantMessageID: assistantID, attempt: 2, at: 100, error: { type: 'TEST retry', message: 'TEST' } } }
  value.log.events.splice(4, 0, retry, { ...original, id: 'evt_retry_start', seq: 5 })
  for (const row of value.log.events.slice(6)) {row.seq += 2}
  value.log.watermark = 11
  value.messages.data[2]!.id = 'msg_TEST9' // Native event ID remains original terminal ID after fixture sequence shift.
  assert.equal(projectOpenCodeV2NativeTurn(value).state, 'succeeded')
  const wrong = structuredClone(value)
  wrong.log.events[4]!.data = { ...wrong.log.events[4]!.data, attempt: 9 }
  assert.equal(projectOpenCodeV2NativeTurn(wrong).state, 'unknown')
})

test('native tool running and failure remain technical observations', () => {
  const running = cut()
  running.log.events = running.log.events.slice(0, 6); running.log.watermark = 5
  assistant(running).data = { ...assistant(running).data, content: [{ type: 'tool', id: 'TEST-tool', name: 'agent-teams_task_done', executed: false,
    state: { status: 'running', input: toolInput } }] }
  const pending = projectOpenCodeV2NativeTurn(running)
  assert.equal(pending.state, 'pending')
  assert.equal(pending.tools[0]?.status, 'running')
  const failed = cut(), error = { type: 'TEST tool error', message: 'TEST failure' }
  assistant(failed).data = { ...assistant(failed).data, content: [{ type: 'tool', id: 'TEST-tool', name: 'agent-teams_task_done', executed: false,
    state: { status: 'error', input: toolInput, error } }] }
  failed.log.events[6]!.type = 'session.tool.failed'
  failed.log.events[6]!.data = { sessionID, assistantMessageID: assistantID, id: 'TEST-tool', error, executed: false }
  const projected = projectOpenCodeV2NativeTurn(failed)
  assert.equal(projected.state, 'succeeded')
  assert.equal(projected.tools[0]?.status, 'error')
  assert.deepEqual(projected.tools[0]?.completedEvent, { id: 'evt_TEST6', seq: 6, type: 'session.tool.failed' })
})

test('native edit metadata and original called/success anchors must agree with the immutable log', () => {
  const value = editCut(), projected = projectOpenCodeV2NativeTurn(value)
  assert.equal(projected.state, 'succeeded')
  assert.deepEqual(projected.tools[0]?.metadata, value.log.events[6]!.data.metadata)
  assert.deepEqual(projected.tools[0]?.calledEvent, { id: 'evt_TEST5', seq: 5 })
  for (const mismatch of ['snapshot-only', 'event-only', 'different-patch', 'null-snapshot'] as const) {
    const changed = structuredClone(value)
    const parts = assistant(changed).data.content as Record<string, unknown>[]
    const state = parts.find(part => part.type === 'tool')!.state as Record<string, unknown>
    if (mismatch === 'snapshot-only') { const { metadata: _absent, ...data } = changed.log.events[6]!.data; changed.log.events[6]!.data = data }
    if (mismatch === 'event-only') { delete state.metadata }
    if (mismatch === 'different-patch') { state.metadata = { files: [{ patch: 'TEST substituted patch' }] } }
    if (mismatch === 'null-snapshot') { state.metadata = null }
    const rejected = projectOpenCodeV2NativeTurn(changed)
    assert.equal(rejected.state, 'unknown', mismatch)
    assert.equal(rejected.reason, 'tool_success_snapshot_mismatch', mismatch)
    assert.deepEqual(rejected.tools, [], mismatch)
  }
})

test('native failed-tool progress metadata must also match its durable failure event', () => {
  const value = editCut(), error = { type: 'TEST failure', message: 'TEST interrupted edit' }
  const parts = assistant(value).data.content as Record<string, unknown>[]
  const state = parts.find(part => part.type === 'tool')!.state as Record<string, unknown>
  state.status = 'error'; state.error = error
  value.log.events[6]!.type = 'session.tool.failed'
  value.log.events[6]!.data = { ...value.log.events[6]!.data, error }
  assert.equal(projectOpenCodeV2NativeTurn(value).tools[0]?.status, 'error')
  state.metadata = { files: [{ patch: 'TEST fabricated success patch' }] }
  assert.equal(projectOpenCodeV2NativeTurn(value).reason, 'tool_failure_snapshot_mismatch')
})


test('tool execution evidence combines durable called and terminal flags without losing effects', () => {
  for (const pin of ['2.0.0', '2.0.21', '2.1.4'] as const) {
    // Native message-updater cumulatively ORs executed bits. If Called says
    // executed=true, a later false terminal cannot erase that evidence.
    const calledExecuted = cut(pin)
    markLogExecuted(calledExecuted, 5)
    const parts = assistant(calledExecuted).data.content as Record<string, unknown>[]
    const tool = parts.find(part => part.type === 'tool')!
    tool.executed = true
    const accepted = projectOpenCodeV2NativeTurn(calledExecuted)
    assert.equal(accepted.state, 'succeeded')
    assert.equal(accepted.tools[0]?.providerExecuted, true)

    // Both log and projected message must agree with the OR of the durable
    // Called/Success bits; a false tool snapshot must not claim no execution.
    const falseSnapshot = structuredClone(calledExecuted)
    const falseParts = assistant(falseSnapshot).data.content as Record<string, unknown>[]
    falseParts.find(part => part.type === 'tool')!.executed = false
    const inconsistent = projectOpenCodeV2NativeTurn(falseSnapshot)
    assert.equal(inconsistent.state, 'unknown')
    assert.equal(inconsistent.reason, 'tool_success_snapshot_mismatch')
    assert.deepEqual(inconsistent.tools, [])

    const terminalExecuted = cut(pin)
    markLogExecuted(terminalExecuted, 6)
    const contradicted = projectOpenCodeV2NativeTurn(terminalExecuted)
    assert.equal(contradicted.state, 'unknown')
    assert.equal(contradicted.reason, 'tool_success_snapshot_mismatch')
  }
})

test('failed native tool cannot erase actual execution from durable events', () => {
  const makeFailure = () => {
    const value = cut()
    const error = { type: 'TEST failed', message: 'TEST rejected result' }
    assistant(value).data = { ...assistant(value).data, content: [{
      type: 'tool', id: 'TEST-tool', name: 'agent-teams_task_done', executed: false,
      state: { status: 'error', input: toolInput, error },
    }] }
    value.log.events[6]!.type = 'session.tool.failed'
    value.log.events[6]!.data = { sessionID, assistantMessageID: assistantID, id: 'TEST-tool',
      error, executed: false }
    return value
  }
  const base = makeFailure()
  assert.equal(projectOpenCodeV2NativeTurn(base).tools[0]?.providerExecuted, false)
  for (const index of [5, 6]) {
    const inconsistent = makeFailure()
    markLogExecuted(inconsistent, index)
    const projected = projectOpenCodeV2NativeTurn(inconsistent)
    assert.equal(projected.state, 'unknown')
    assert.equal(projected.reason, 'tool_failure_snapshot_mismatch')
    assert.deepEqual(projected.tools, [])
  }
  const cumulative = makeFailure()
  markLogExecuted(cumulative, 5)
  ;(assistant(cumulative).data.content as Record<string, unknown>[])[0]!.executed = true
  const projected = projectOpenCodeV2NativeTurn(cumulative)
  assert.equal(projected.state, 'succeeded')
  assert.equal(projected.tools[0]?.status, 'error')
  assert.equal(projected.tools[0]?.providerExecuted, true)
})

test('trimmed or absent native history cannot become input-not-delivered pending', () => {
  const value = cut()
  const trimmed = { ...value, beforeCursor: 2, log: { synced: true as const, watermark: 999,
    events: [{ id: 'evt_trimmed', type: 'session.updated', aggregateID: sessionID, seq: 999, data: { sessionID } }] } }
  assert.equal(projectOpenCodeV2NativeTurn(trimmed).state, 'unknown')
  assert.equal(projectOpenCodeV2NativeTurn(trimmed).reason, 'missing_native_log_prefix')
  assert.equal(projectOpenCodeV2NativeTurn({ ...value, log: { synced: true, watermark: null, events: [] } }).state, 'unknown')
})

test('a failed native turn exposes one closed reason by exact native type and status', () => {
  for (const [error, expected] of [
    [{ type: 'provider.auth', status: 401 }, 'auth'], [{ type: 'provider.auth', status: 403 }, 'provider-error'], [{ type: 'provider.rate-limit', status: 429 }, 'rate-limited'],
    [{ type: 'provider.quota', status: 402 }, 'rate-limited'], [{ type: 'provider.transport' }, 'network'], [{ type: 'provider.timeout' }, 'network'],
    [{ type: 'provider.no-route' }, 'model-unavailable'], [{ type: 'provider.invalid-request', status: 404 }, 'model-unavailable'],
    [{ type: 'provider.invalid-request', status: 400 }, 'provider-error'], [{ type: 'TEST-private-type' }, 'provider-error'],
  ] as const) {
    const value = rejectedRequestCut(400), native = { ...error, message: 'TEST-private-body' }
    assistant(value).data = { ...assistant(value).data, error: native }
    for (const event of value.log.events) {
      if (event.type === 'session.step.failed' || event.type === 'session.execution.failed') { event.data = { ...event.data, error: native } }
    }
    const projected = projectOpenCodeV2NativeTurn(value)
    assert.equal(projected.state, 'failed'); assert.equal(projected.failureReason, expected)
    assert.doesNotMatch(JSON.stringify(projected), /TEST-private/)
  }
  assert.equal(projectOpenCodeV2NativeTurn(cut('2.1.4')).failureReason, undefined)
  // V1 assistant errors keep their own shape.
  assert.equal(openCodeFailureReason({ name: 'ProviderAuthError', data: { message: 'TEST-private' } }), 'auth')
  assert.equal(openCodeFailureReason({ name: 'APIError', data: { statusCode: 429 } }), 'rate-limited')
  assert.equal(openCodeFailureReason({ name: 'APIError', data: { statusCode: 403 } }), 'provider-error')
  assert.equal(openCodeFailureReason({ name: 'APIError', data: { isRetryable: true } }), 'network')
  assert.equal(openCodeFailureReason({ name: 'APIError', data: { isRetryable: false, responseBody: 'TEST-private' } }), 'provider-error')
})
