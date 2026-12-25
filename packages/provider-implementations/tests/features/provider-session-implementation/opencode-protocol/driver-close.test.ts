import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Event } from '@agent-teams/provider-session-contracts'
import { OpenCodeDriverSession } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/driver-session.ts'
import type { DriverSessionConfig } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/driver-protocol.ts'

/**
 * driver-close.test.ts checks terminal observation and physical cleanup as
 * separate close results. Controlled protocol observations prove that only a
 * native terminal can settle the captured input; queue retirement, interruption
 * receipts and process cleanup cannot manufacture that input outcome.
 */

/**
 * fixture retains one submitted original behind a controlled native protocol.
 * The selected mode changes its interrupt response while all public calls and
 * event observations still use the actual driver-session implementation.
 */
function fixture(mode: 'terminal' | 'unconfirmed' | 'throw') {
  const calls = { queued: 0, interrupted: 0, disposed: 0, stopped: 0 }
  let terminal = false
  const config: DriverSessionConfig = {
    binding: { tenantId: 'TEST-tenant', projectId: 'TEST-project', sessionId: 'TEST-close', generation: 1 },
    nativeSessionId: 'ses_TESTclose', trustedBinding: 'TEST-host', engine: 'opencode-v1', compatibility: 'TEST-close',
    // Keep the unconfirmed control finite without changing production allowances.
    limits: { queuedInputs: 2, inputBytes: 4096, outputEvents: 100, outputBytes: 100_000, pendingInteractions: 2, timeoutMs: 80 },
    probe: async () => true,
    confirmStopped: async () => { calls.stopped++; return true },
  }
  const session = new OpenCodeDriverSession(config, () => ({
    pollIntervalMs: 1,
    dispose: async () => { calls.disposed++ },
    replyPermission: async () => { assert.fail('TEST no permission may be granted') },
    queue: async () => {
      calls.queued++
      return {
        nativeInputId: 'msg_TESToriginal',
        read: async () => ({ facts: [], permissions: [], ...(terminal ? { terminal: 'cancelled' as const } : {}) }),
        interrupt: async () => { calls.interrupted++; if (mode === 'throw') throw new Error('TEST uncertain abort'); terminal = mode === 'terminal' },
      }
    },
  }))
  const events: Event[] = []
  const observed = (async () => { for await (const event of session.observe()) events.push(event) })()
  return { session, events, observed, calls }
}

// Close starts while one original is handed off and a second is queued. Only
// native proof settles the first, and no queued or late input reaches protocol.
test('close observes exact native cancellation once and retires queued admissions', async () => {
  const f = fixture('terminal')
  assert.equal((await f.session.submit({ inputId: 'TEST-first', operationRef: 'TEST-op1', content: 'TEST held' })).ok, true)
  const queued = f.session.submit({ inputId: 'TEST-second', operationRef: 'TEST-op2', content: 'TEST queued' })
  const closing = f.session.close()
  assert.equal(f.session.close(), closing)
  assert.deepEqual(await f.session.submit({ inputId: 'TEST-late', operationRef: 'TEST-op3', content: 'TEST late' }), { ok: false, code: 'unavailable', delivery: 'known-not-sent' })
  assert.deepEqual(await queued, { ok: false, code: 'unknown', delivery: 'known-not-sent' })
  assert.deepEqual(await closing, { logicallyClosed: true, cleanup: 'confirmed' })
  await f.observed
  assert.deepEqual(f.events.filter(event => event.kind === 'result'), [{ kind: 'result', outcome: 'cancelled', sessionRef: 'TEST-close', inputId: 'TEST-first', operationRef: 'TEST-op1' }])
  assert.deepEqual(f.calls, { queued: 1, interrupted: 1, disposed: 1, stopped: 1 })
})

// An explicit interrupt already owns the native mutation before Close begins.
// Close may observe its terminal result but cannot submit another abort request.
test('close reuses the original explicit interrupt without replaying its mutation', async () => {
  const f = fixture('terminal')
  assert.equal((await f.session.submit({ inputId: 'TEST-first', operationRef: 'TEST-op1', content: 'TEST held' })).ok, true)
  assert.equal((await f.session.interrupt('TEST-op1')).ok, true)
  assert.deepEqual(await f.session.close(), { logicallyClosed: true, cleanup: 'confirmed' })
  await f.observed
  assert.ok(f.events.some(event => event.kind === 'result' && event.outcome === 'cancelled'))
  assert.equal(f.calls.interrupted, 1)
})

// A failed abort does not prove cancellation even when physical cleanup succeeds.
// The original outcome remains unknown and the actual cleanup receipt stays separate.
test('uncertain interrupt retains unknown input while permitting confirmed physical cleanup', async () => {
  const f = fixture('throw')
  assert.equal((await f.session.submit({ inputId: 'TEST-first', operationRef: 'TEST-op1', content: 'TEST held' })).ok, true)
  assert.deepEqual(await f.session.close(), { logicallyClosed: true, cleanup: 'confirmed' })
  await f.observed
  assert.ok(f.events.some(event => event.kind === 'result' && event.outcome === 'unknown'))
  assert.equal(f.events.some(event => event.kind === 'result' && event.outcome === 'cancelled'), false)
  assert.equal(f.calls.interrupted, 1)
})

// A requested interrupt with no native terminal consumes the existing work budget.
// Close retains uncertainty and cannot claim cleanup after that original work deadline.
test('missing terminal proof stays unknown at the original close deadline', async () => {
  const f = fixture('unconfirmed')
  assert.equal((await f.session.submit({ inputId: 'TEST-first', operationRef: 'TEST-op1', content: 'TEST held' })).ok, true)
  assert.deepEqual(await f.session.close(), { logicallyClosed: true, cleanup: 'unknown' })
  await f.observed
  assert.ok(f.events.some(event => event.kind === 'result' && event.outcome === 'unknown'))
  assert.equal(f.calls.interrupted, 1)
  assert.equal(f.calls.stopped, 0)
})
