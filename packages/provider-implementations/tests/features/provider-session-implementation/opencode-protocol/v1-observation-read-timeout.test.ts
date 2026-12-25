import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { setImmediate as turn } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { createOpenCodeV1DriverFactory, isOpenCodeRequestTimeout, OpenCodeClientFactory, OpenCodeRequestTimeoutError } from '../../../../src/opencode.ts'
import type { OpenCodeV1DriverConfig } from '../../../../src/opencode.ts'
import type { Event, OpenConfig } from '@agent-teams/provider-session-contracts'
import { PERMISSION_REQUEST_TIMEOUT_MS } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/request-limits.ts'
import type { OpenCodeMessage } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/types.ts'

/**
 * v1-observation-read-timeout.test.ts drives the public V1 session through
 * observation cuts whose `/permission` GET reaches the client's own endpoint
 * deadline. Mocked timers expire that deadline exactly. Native facts stay in
 * memory, and separate counters show that tolerated cuts only repeat GET reads:
 * the original prompt and any Close-owned abort are sent once.
 *
 * The observer's 100ms tick uses its own timer import, which a test may or may
 * not intercept. Each step therefore advances the mocked clock past that tick
 * and also waits in real time, so the cases hold in either form.
 */
const request: OpenConfig = { tenantId: 'TEST-tenant', projectId: 'TEST-project', sessionId: 'TEST-session', generation: 1, configRevision: 'TEST-r1', requiredCapabilities: ['text'] }
const nativeSessionId = 'ses_TESTreadtimeout', directory = '/TEST/v1-read-timeout'
const input = { inputId: 'TEST-input', operationRef: 'TEST-operation', content: 'TEST original input' }
/** The V1 backend's observation interval, which a tolerated cut waits before its next read. */
const v1PollIntervalMs = 100
/** A turn and Close budget far above every endpoint deadline, so only the tolerance cap can end a case. */
const budgetMs = 60_000
const prompt = '/session/' + nativeSessionId + '/prompt_async', abort = '/session/' + nativeSessionId + '/abort'

/** Waits for in-memory protocol work, including one real observation interval, with a finite real-time bound. */
async function until(predicate: () => boolean, label: string): Promise<void> {
  const end = performance.now() + 5000
  while (!predicate()) { if (performance.now() > end) assert.fail('TEST observation: ' + label); await turn() }
  await turn()
}
/** Lets real observation intervals pass without granting any further mocked time. */
async function idle(ms: number): Promise<void> {
  const end = performance.now() + ms
  while (performance.now() < end) {await turn()}
}

/**
 * fixture keeps one native V1 session in memory. `hold` leaves the assistant
 * running until `complete()` or an abort. `hangPermissions` selects which
 * `/permission` reads, counted from one, never answer and end only through
 * their request signal, as a stalled native server would.
 */
function fixture(options: { hold?: boolean; abortCancels?: boolean; refuseAfterPrompt?: boolean; hangAfterAbort?: number } = {}) {
  const calls: { method: string; path: string }[] = [], messages: OpenCodeMessage[] = [], tolerated: unknown[] = []
  let busy = false, permissionReads = 0, hung = 0, posted = false
  let hang: (index: number) => boolean = () => false
  const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } })
  const settle = (cancelled: boolean) => {
    const assistant = messages.at(-1)!
    assistant.info.time = { created: 2, completed: 3 }
    if (cancelled) {assistant.info.error = { name: 'MessageAbortedError' }} else {assistant.info.finish = 'stop'}
    busy = false
  }
  const config: OpenCodeV1DriverConfig = {
    endpoint: 'http://127.0.0.1:1', workspacePath: directory, nativeSessionId, version: '1.19.4',
    binding: { tenantId: request.tenantId, projectId: request.projectId, sessionId: request.sessionId, generation: request.generation }, configRevision: request.configRevision,
    trustedBinding: 'TEST-host', accountBinding: 'TEST-account', profileBinding: 'TEST-profile', runBinding: 'TEST-run', model: { providerID: 'TEST-provider', modelID: 'TEST-model' },
    limits: { queuedInputs: 2, inputBytes: 4096, outputEvents: 100, outputBytes: 100_000, pendingInteractions: 2, timeoutMs: budgetMs }, probe: async () => true, confirmStopped: async () => true,
    fetchImpl: async (url, init) => {
      const incoming = new Request(url, init), path = new URL(incoming.url).pathname
      calls.push({ method: incoming.method, path })
      if (incoming.method === 'GET') {
        if (options.refuseAfterPrompt && posted) {throw new TypeError('TEST refused', { cause: { code: 'ECONNREFUSED' } })}
        if (path === '/permission' && hang(++permissionReads)) {
          hung++
          return new Promise<Response>((_resolve, reject) => { incoming.signal.addEventListener('abort', () => { reject(incoming.signal.reason) }, { once: true }) })
        }
        if (path.endsWith('/message')) {return json(messages)}
        if (path === '/permission' || path === '/question') {return json([])}
        if (path === '/session/status') {return json(busy ? { [nativeSessionId]: { type: 'busy' } } : {})}
        return json({ id: nativeSessionId, directory })
      }
      if (path === abort) {
        if (options.abortCancels) {settle(true)}
        // Arm with the native effect itself, so no later cut can observe it before a stalled read.
        if (options.hangAfterAbort !== undefined) { const from = permissionReads, count = options.hangAfterAbort; hang = index => index > from && index <= from + count }
        return json(true)
      }
      assert.equal(path, prompt)
      const body = await incoming.json() as { messageID: string; parts: { text: string }[] }
      const assistant = body.messageID + 'TEST'
      messages.push({ info: { id: body.messageID, sessionID: nativeSessionId, role: 'user', time: { created: 1 } }, parts: [{ id: 'prt_TESTuser', sessionID: nativeSessionId, messageID: body.messageID, type: 'text', text: body.parts[0]!.text }] },
        { info: { id: assistant, parentID: body.messageID, sessionID: nativeSessionId, role: 'assistant', providerID: 'TEST-provider', modelID: 'TEST-model', time: { created: 2 } },
          parts: [{ id: 'prt_TESTreply', sessionID: nativeSessionId, messageID: assistant, type: 'text', text: 'TEST reply' }] })
      posted = true; busy = true
      if (!options.hold) {settle(false)}
      return new Response(null, { status: 204 })
    },
  }
  const toleratedChannel = channel('agent-teams:opencode-v1:observation-read-tolerated')
  let onTolerated: ((message: unknown) => void) | undefined
  const observeTolerated = (message: unknown) => { tolerated.push(message); onTolerated?.(message) }
  return {
    calls, tolerated, config,
    hangPermissions(selected: (index: number) => boolean) { hang = selected },
    complete() { settle(false) },
    onTolerated(handler: (message: unknown) => void) { onTolerated = handler },
    hung: () => hung,
    count: (method: string, path?: string) => calls.filter(call => call.method === method && (path === undefined || call.path === path)).length,
    async open() {
      toleratedChannel.subscribe(observeTolerated)
      const { driver } = await createOpenCodeV1DriverFactory({ capabilities: ['text', 'interrupt'], resolveConfiguration: async () => config, readCheckpoint: async () => undefined }).open(request)
      const events: Event[] = []; const done = (async () => { for await (const event of driver.observe()) {events.push(event)} })()
      const results = () => events.filter(event => event.kind === 'result').map(event => event.kind === 'result' ? [event.inputId, event.operationRef, event.outcome] : [])
      return { driver, events, done, results, async close() {
        try { await driver.close(); await done } finally { toleratedChannel.unsubscribe(observeTolerated) }
      } }
    },
  }
}

/** Expires the stalled `/permission` endpoint deadline, then lets the observer reach its next tick. */
async function expireStalledCut(t: TestContext, f: ReturnType<typeof fixture>, tolerated: number): Promise<void> {
  t.mock.timers.tick(PERMISSION_REQUEST_TIMEOUT_MS)
  await until(() => f.tolerated.length === tolerated, 'tolerated cut ' + tolerated)
  t.mock.timers.tick(v1PollIntervalMs)
}

const digest = createHash('sha256').update('TEST-host').digest('hex')
const diagnostic = (consecutiveTimeouts: number) => ({ bindingDigest: digest, generation: 1, consecutiveTimeouts, maxTolerated: 2, timeoutMs: PERMISSION_REQUEST_TIMEOUT_MS })

test('the client timeout error keeps its message and the predicate accepts only minted deadlines', async () => {
  const error = new OpenCodeRequestTimeoutError(2500, '/permission')
  assert.equal(error.message, 'OpenCode request timed out after 2500ms for /permission')
  assert.ok(error instanceof Error); assert.equal(error.timeoutMs, 2500)
  assert.equal(isOpenCodeRequestTimeout(error), true)
  assert.equal(isOpenCodeRequestTimeout(new Error(error.message)), false, 'matching text alone is not a client deadline')
  assert.equal(isOpenCodeRequestTimeout(error.message), false)
  const exhausted = await new OpenCodeClientFactory().create('http://127.0.0.1:1', { remainingMs: () => 0 }).getSession(nativeSessionId).then(() => undefined, (failure: unknown) => failure)
  assert.equal(isOpenCodeRequestTimeout(exhausted), true, 'an exhausted caller budget raises the same deadline error')
  assert.equal((exhausted as OpenCodeRequestTimeoutError).timeoutMs, 0)
})

// Every observation cut stalls. Two consecutive client deadlines are tolerated;
// the third leaves the original unknown well before the unchanged turn deadline.
test('three consecutive timed-out observation cuts leave the original unknown after one prompt', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const f = fixture({ hold: true }); f.hangPermissions(() => true)
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    for (let cut = 1; cut <= 2; cut++) {
      await until(() => f.hung() === cut, 'stalled cut ' + cut)
      await expireStalledCut(t, f, cut)
    }
    await until(() => f.hung() === 3, 'stalled cut 3')
    t.mock.timers.tick(PERMISSION_REQUEST_TIMEOUT_MS)
    await until(() => opened.results().length > 0, 'unknown result')
    assert.deepEqual(opened.results(), [[input.inputId, input.operationRef, 'unknown']])
    assert.deepEqual(f.tolerated, [diagnostic(1), diagnostic(2)])
    t.mock.timers.tick(v1PollIntervalMs); await idle(3 * v1PollIntervalMs)
    assert.equal(f.count('GET', '/permission'), 3, 'no fourth observation after the cap')
    assert.equal(f.count('POST', prompt), 1); assert.equal(f.count('POST'), 1)
  } finally { await opened.close() }
})

// A completed cut between stalls resets the consecutive count. Four stalls in
// total therefore still let the original complete with its single prompt.
test('a completed observation cut resets the consecutive timeout count', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const f = fixture({ hold: true }); f.hangPermissions(index => [1, 2, 4, 5].includes(index))
  const opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    for (const stall of [1, 2, 3, 4]) {
      await until(() => f.hung() === stall, 'stall ' + stall)
      // The third stall follows a completed cut; native completion is visible after the fourth.
      if (stall === 3) {f.complete()}
      await expireStalledCut(t, f, stall)
    }
    await until(() => opened.results().length > 0, 'succeeded result')
    assert.deepEqual(opened.results(), [[input.inputId, input.operationRef, 'succeeded']])
    assert.deepEqual(f.tolerated, [diagnostic(1), diagnostic(2), diagnostic(1), diagnostic(2)])
    assert.equal(f.count('GET', '/permission'), 6)
    assert.equal(f.count('POST', prompt), 1); assert.equal(f.count('POST'), 1)
  } finally { await opened.close() }
})

// A refused connection is a transport failure, not a client deadline. The first
// post-handoff read keeps the original unknown and starts no further read.
test('a refused observation read after handoff stays unknown without another read', async () => {
  const f = fixture({ refuseAfterPrompt: true }), opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => opened.results().length > 0, 'unknown result')
    assert.deepEqual(opened.results(), [[input.inputId, input.operationRef, 'unknown']])
    const firstPost = f.calls.findIndex(call => call.method === 'POST')
    assert.deepEqual(f.calls.slice(firstPost + 1), [{ method: 'GET', path: '/session/' + nativeSessionId }])
    assert.deepEqual(f.tolerated, [])
  } finally { await opened.close() }
})

// Close sends its single abort, then the observer's next cut stalls. That cut is
// tolerated, and the following cut publishes the native cancellation.
test('a timed-out observation during Close still observes native cancellation after one abort', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const f = fixture({ hold: true, abortCancels: true, hangAfterAbort: 1 }), opened = await f.open()
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => f.count('GET', '/session/status') > 0, 'first held cut')
    const closing = opened.driver.close()
    await until(() => f.count('POST', abort) === 1, 'Close-owned abort')
    t.mock.timers.tick(v1PollIntervalMs)
    await until(() => f.hung() === 1, 'stalled cut during Close')
    await expireStalledCut(t, f, 1)
    assert.deepEqual(await closing, { logicallyClosed: true, cleanup: 'confirmed' })
    await opened.done
    assert.deepEqual(opened.results(), [[input.inputId, input.operationRef, 'cancelled']])
    assert.deepEqual(f.tolerated, [diagnostic(1)])
    assert.equal(f.count('POST', abort), 1); assert.equal(f.count('POST', prompt), 1)
  } finally { await opened.close() }
})

// The Close budget ends at the moment a stalled cut is tolerated. Its lifetime
// abort leaves the original unknown, and no native read starts afterwards.
test('a lifetime abort during a tolerated observation tick starts no further read', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100_000 })
  const f = fixture({ hold: true, hangAfterAbort: Number.POSITIVE_INFINITY }), opened = await f.open()
  let readsAtTolerance = -1
  f.onTolerated(() => {
    readsAtTolerance = f.count('GET')
    // Expire the Close-owned original-work deadline before the observer's next tick.
    t.mock.timers.tick(budgetMs)
  })
  try {
    assert.equal((await opened.driver.submit(input)).ok, true)
    await until(() => f.count('GET', '/session/status') > 0, 'first held cut')
    const closing = opened.driver.close()
    await until(() => f.count('POST', abort) === 1, 'Close-owned abort')
    t.mock.timers.tick(v1PollIntervalMs)
    await until(() => f.hung() === 1, 'stalled cut during Close')
    t.mock.timers.tick(PERMISSION_REQUEST_TIMEOUT_MS)
    assert.deepEqual(await closing, { logicallyClosed: true, cleanup: 'unknown' })
    await opened.done
    assert.deepEqual(f.tolerated, [diagnostic(1)])
    assert.deepEqual(opened.results(), [[input.inputId, input.operationRef, 'unknown']])
    t.mock.timers.tick(budgetMs); await idle(3 * v1PollIntervalMs)
    assert.equal(f.count('GET'), readsAtTolerance, 'no native read after the lifetime abort')
    assert.equal(f.hung(), 1); assert.equal(f.count('POST', abort), 1); assert.equal(f.count('POST', prompt), 1)
  } finally { await opened.close() }
})
