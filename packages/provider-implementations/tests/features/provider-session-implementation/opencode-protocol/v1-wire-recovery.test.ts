import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { test } from 'node:test'
import { performance } from 'node:perf_hooks'
import { setImmediate as turn } from 'node:timers/promises'
import { createOpenCodeV1DriverFactory } from '../../../../src/opencode.ts'
import type { OpenCodeV1DriverConfig } from '../../../../src/opencode.ts'
import type { Event, OpenConfig, Session } from '@agent-teams/provider-session-contracts'
import type { OpenCodeMessage } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/types.ts'

/**
 * v1-wire-recovery.test.ts drives the public V1 session against finite native
 * protocol facts. Each accepted fixture prompt writes one original user message
 * and its bound assistant reply. Independent counters distinguish submitted
 * prompts from transport attempts, so an uncertain network result cannot stand
 * in for proof that a native effect did or did not occur.
 *
 * The cases retain the original input identity while reads recover within their
 * existing operation budget. Lost write responses, repeated read failures,
 * cancellation, and unreadable bodies remain uncertain. Cleanup closes every opened driver
 * and waits for its observable stream to end, which also checks that recovery
 * leaves no work outside the original session lifetime.
 */
const request: OpenConfig = { tenantId: 'TEST-tenant', projectId: 'TEST-project', sessionId: 'TEST-session', generation: 1, configRevision: 'TEST-r1', requiredCapabilities: ['text'] }
const nativeSessionId = 'ses_TESTreset', directory = '/TEST/v1-reset'
const reset = () => new TypeError('TEST transport reset', { cause: { code: 'ECONNRESET' } })
async function until(predicate: () => boolean) { for (let i = 0; i < 100; i++) { if (predicate()) return; await turn() }; assert.fail('TEST bounded memory observation') }
function fixture(intercept?: (request: Request) => Promise<Response | undefined> | Response | undefined, timeoutMs = 3000) {
  const calls: { method: string; path: string }[] = [], messages: OpenCodeMessage[] = [], submitted: string[] = []
  const config: OpenCodeV1DriverConfig = {
    endpoint: 'http://127.0.0.1:1', workspacePath: directory, nativeSessionId, version: '1.19.4',
    binding: { tenantId: request.tenantId, projectId: request.projectId, sessionId: request.sessionId, generation: request.generation }, configRevision: request.configRevision,
    trustedBinding: 'TEST-host', accountBinding: 'TEST-account', profileBinding: 'TEST-profile', runBinding: 'TEST-run', model: { providerID: 'TEST-provider', modelID: 'TEST-model' },
    limits: { queuedInputs: 2, inputBytes: 4096, outputEvents: 100, outputBytes: 100_000, pendingInteractions: 2, timeoutMs }, probe: async () => true, confirmStopped: async () => true,
    fetchImpl: async (input, init) => {
      const incoming = new Request(input, init), path = new URL(incoming.url).pathname
      calls.push({ method: incoming.method, path })
      const supplied = await intercept?.(incoming)
      if (supplied !== undefined) return supplied
      let value: unknown
      if (incoming.method === 'GET') {
        value = path.endsWith('/message') ? messages : path === '/permission' || path === '/question' ? [] : path === '/session/status' ? {} : { id: nativeSessionId, directory }
      } else {
        assert.equal(incoming.method, 'POST'); assert.equal(path, '/session/' + nativeSessionId + '/prompt_async')
        const body = await incoming.json() as { messageID: string; parts: { type: string; text: string }[] }
        submitted.push(body.messageID)
        const assistant = body.messageID + 'TEST'
        messages.push({ info: { id: body.messageID, sessionID: nativeSessionId, role: 'user', time: { created: 1 } }, parts: [{ id: 'prt_TESTuser', sessionID: nativeSessionId, messageID: body.messageID, type: 'text', text: body.parts[0]!.text }] },
          { info: { id: assistant, parentID: body.messageID, sessionID: nativeSessionId, role: 'assistant', providerID: 'TEST-provider', modelID: 'TEST-model', time: { created: 2, completed: 3 }, finish: 'stop' },
            parts: [{ id: 'prt_TESTreply', sessionID: nativeSessionId, messageID: assistant, type: 'text', text: 'TEST reply' }] })
        return new Response(null, { status: 204 })
      }
      return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
    },
  }
  return { calls, submitted, config, async open() {
    const { driver } = await createOpenCodeV1DriverFactory({ capabilities: ['text'], resolveConfiguration: async () => config, readCheckpoint: async () => undefined }).open(request)
    const events: Event[] = []; const done = (async () => { for await (const event of driver.observe()) events.push(event) })()
    return { driver, events, async close() { await driver.close(); await done } }
  } }
}
const input = { inputId: 'TEST-input', operationRef: 'TEST-operation', content: 'TEST original input' }

test('public V1 retries one preflight GET reset and completes the original input with one POST', async () => {
  let resets = 0
  const f = fixture(incoming => { if (incoming.method === 'GET' && resets++ === 0) throw reset() })
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => opened.events.some(event => event.kind === 'result'))
    assert.deepEqual(opened.events.filter(event => event.kind === 'result').map(event => [event.inputId, event.operationRef, event.outcome]), [[input.inputId, input.operationRef, 'succeeded']])
    assert.equal(f.submitted.length, 1); assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
    assert.deepEqual(f.calls.slice(0, 2), [{ method: 'GET', path: '/session/' + nativeSessionId }, { method: 'GET', path: '/session/' + nativeSessionId }])
  } finally { await opened.close() }
})

test('public V1 never replays a POST reset after the native mutation may already have happened', async () => {
  let nativeEffects = 0
  const f = fixture(incoming => { if (incoming.method === 'POST') { nativeEffects++; throw reset() } })
  const opened = await f.open()
  try {
    assert.deepEqual(await opened.driver.submit(input), { ok: false, code: 'unknown' })
    await until(() => opened.events.some(event => event.kind === 'result'))
    assert.equal(nativeEffects, 1); assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
    assert.ok(opened.events.some(event => event.kind === 'result' && event.outcome === 'unknown'))
  } finally { await opened.close() }
})

test('public V1 second GET reset preserves unknown after one accepted native input', async () => {
  let posted = false
  const f = fixture(incoming => { if (incoming.method === 'POST') posted = true; else if (posted) throw reset() })
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => opened.events.some(event => event.kind === 'result'))
    assert.equal(f.submitted.length, 1)
    assert.equal(f.calls.filter(call => call.method === 'GET' && f.calls.indexOf(call) > f.calls.findIndex(item => item.method === 'POST')).length, 2)
    assert.ok(opened.events.some(event => event.kind === 'result' && event.outcome === 'unknown'))
  } finally { await opened.close() }
})

test('public V1 lifetime cancellation prevents a GET reset retry', async () => {
  let driver: Session | undefined, close: Promise<unknown> | undefined
  const f = fixture(() => { close = driver!.close(); throw reset() })
  const opened = await f.open(); driver = opened.driver
  try {
    assert.equal((await driver.submit(input)).ok, false)
    await close; assert.equal(f.calls.length, 1); assert.equal(f.submitted.length, 0)
  } finally { await opened.close() }
})

test('public V1 exhausted original operation deadline prevents a GET reset retry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 })
  const f = fixture(() => { t.mock.timers.setTime(Date.now() + 1001); throw reset() }, 1000)
  const opened = await f.open()
  try { assert.equal((await opened.driver.submit(input)).ok, false); assert.equal(f.calls.length, 1); assert.equal(f.submitted.length, 0) }
  finally { await opened.close() }
})

// The endpoint abort ends its observation cut without a reset retry inside that
// cut. The cut is tolerated as unconfirmed, and the next observation tick rereads
// native facts and completes the original with one prompt and no abort.
test('public V1 forwards endpoint abort before the longer wire budget, never retries its reset, and rereads next tick', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  let endpointSignal: AbortSignal | undefined
  const tolerated = channel('agent-teams:opencode-v1:observation-read-tolerated'), toleratedReads: unknown[] = []
  const observeTolerated = (message: unknown) => { toleratedReads.push(message) }
  tolerated.subscribe(observeTolerated)
  const f = fixture(incoming => {
    if (incoming.method === 'GET' && new URL(incoming.url).pathname === '/permission' && endpointSignal === undefined) {
      endpointSignal = incoming.signal
      return new Promise<Response>((_, reject) => incoming.signal.addEventListener('abort', () => reject(reset()), { once: true }))
    }
    return undefined
  }, 5000)
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => endpointSignal !== undefined)
    assert.equal(endpointSignal!.aborted, false); t.mock.timers.tick(2500)
    assert.equal(endpointSignal!.aborted, true, '2500ms endpoint deadline must reach fetch before 5000ms wire deadline')
    await until(() => toleratedReads.length === 1); await turn()
    assert.equal(f.calls.filter(call => call.path === '/permission').length, 1, 'no reset retry inside the timed-out cut')
    // The observer's 100ms tick may use an unmocked timer; grant it both ways.
    t.mock.timers.tick(100)
    const end = performance.now() + 5000
    while (!opened.events.some(event => event.kind === 'result') && performance.now() < end) await turn()
    assert.deepEqual(opened.events.filter(event => event.kind === 'result').map(event => [event.inputId, event.operationRef, event.outcome]), [[input.inputId, input.operationRef, 'succeeded']])
    assert.equal(f.calls.filter(call => call.path === '/permission').length, 2)
    assert.equal(f.submitted.length, 1); assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
  } finally { tolerated.unsubscribe(observeTolerated); await opened.close() }
})

for (const kind of ['timeout', 'body-reset', 'bad-media', 'invalid-json'] as const) {
  test('public V1 does not retry ' + kind + ' as a pre-response connection reset', async () => {
    const f = fixture(() => {
      if (kind === 'timeout') throw new DOMException('TEST timeout', 'TimeoutError')
      if (kind === 'body-reset') return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(reset()) } }), { headers: { 'content-type': 'application/json' } })
      return new Response('TEST invalid', { headers: { 'content-type': kind === 'bad-media' ? 'text/plain' : 'application/json' } })
    })
    const opened = await f.open()
    try { assert.equal((await opened.driver.submit(input)).ok, false); assert.equal(f.calls.length, 1); assert.equal(f.submitted.length, 0) }
    finally { await opened.close() }
  })
}

test('public V1 gives every GET of one wire use its own single reset repeat', async () => {
  let gets = 0
  const f = fixture(incoming => { if (incoming.method === 'GET' && ++gets % 2 === 1) throw reset() })
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => opened.events.some(event => event.kind === 'result'))
    assert.deepEqual(opened.events.filter(event => event.kind === 'result').map(event => event.outcome), ['succeeded'])
    assert.deepEqual(f.calls.slice(0, 4).map(call => call.path), ['/session/' + nativeSessionId, '/session/' + nativeSessionId, '/session/' + nativeSessionId + '/message', '/session/' + nativeSessionId + '/message'])
    assert.equal(f.submitted.length, 1); assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
  } finally { await opened.close() }
})


/** closed supplies the Node fetch wrapper and Undici socket code expected by these transport recovery assertions. */
const closed = () => new TypeError('TEST peer closed', { cause: { code: 'UND_ERR_SOCKET' } })

// An original input is accepted before its first message read loses the socket.
// Recovery rereads native facts and completes that input without another prompt POST.
test('public V1 recovers a post-handoff Undici message GET close without replaying input', async () => {
  let posted = false
  let losses = 0
  const f = fixture(incoming => {
    if (incoming.method === 'POST') posted = true
    if (posted && incoming.method === 'GET' && new URL(incoming.url).pathname.endsWith('/message') && losses++ === 0) throw closed()
  })
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => opened.events.some(event => event.kind === 'result'))
    assert.deepEqual(opened.events.filter(event => event.kind === 'result').map(event => [event.inputId, event.operationRef, event.outcome]), [[input.inputId, input.operationRef, 'succeeded']])
    assert.equal(f.submitted.length, 1)
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
  } finally { await opened.close() }
})

// The first post-handoff read and its recovery both lose their sockets.
// The driver preserves an unknown outcome after its original single prompt effect.
test('public V1 remains unknown after two post-handoff Undici GET closes', async () => {
  let posted = false
  const f = fixture(incoming => {
    if (incoming.method === 'POST') posted = true
    else if (posted) throw closed()
  })
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => opened.events.some(event => event.kind === 'result'))
    const firstPost = f.calls.findIndex(call => call.method === 'POST')
    assert.equal(f.calls.slice(firstPost + 1).filter(call => call.method === 'GET').length, 2)
    assert.equal(f.submitted.length, 1)
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
    assert.ok(opened.events.some(event => event.kind === 'result' && event.outcome === 'unknown'))
  } finally { await opened.close() }
})

// The fixture records an effect for a prompt whose response socket is lost.
// The driver preserves uncertainty and leaves that potentially applied POST unreplayed.
test('public V1 never replays an Undici prompt POST close', async () => {
  let effects = 0
  const f = fixture(incoming => {
    if (incoming.method === 'POST') {
      effects++
      throw closed()
    }
  })
  const opened = await f.open()
  try {
    assert.deepEqual(await opened.driver.submit(input), { ok: false, code: 'unknown' })
    await until(() => opened.events.some(event => event.kind === 'result'))
    assert.equal(effects, 1)
    assert.equal(f.calls.filter(call => call.method === 'POST').length, 1)
  } finally { await opened.close() }
})

// Caller close aborts the driver while its GET reports an Undici socket failure.
// Neither recovery nor prompt submission may begin after that original lifetime ends.
test('public V1 cancellation prevents recovery of an Undici socket close', async () => {
  let driver: Session | undefined
  let close: Promise<unknown> | undefined
  const f = fixture(() => {
    close = driver!.close()
    throw closed()
  })
  const opened = await f.open()
  driver = opened.driver
  try {
    assert.equal((await driver.submit(input)).ok, false)
    await close
    assert.equal(f.calls.length, 1)
    assert.equal(f.submitted.length, 0)
  } finally { await opened.close() }
})
