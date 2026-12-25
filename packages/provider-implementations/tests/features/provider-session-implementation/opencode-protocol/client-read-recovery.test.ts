import assert from 'node:assert/strict'
import { test } from 'node:test'
import { OpenCodeClientFactory } from '../../../../src/opencode.ts'
import { createOpenCodeRequest } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/http-request.ts'

/**
 * client-read-recovery.test.ts exercises readonly transport recovery through the
 * public client. Controlled fetch outcomes distinguish an absent response from
 * an unreadable body, preserve original cancellation and deadlines, and count
 * permission writes independently from read attempts.
 */
const endpoint = 'http://127.0.0.1:1', id = 'ses_TESTreadiness'
const reset = () => new TypeError('TEST reset', { cause: { code: 'ECONNRESET' } })
const response = () => new Response(JSON.stringify({ id, directory: '/TEST-only' }), { headers: { 'content-type': 'application/json' } })

test('public client recovers exactly one pre-response readiness GET reset with unchanged request/controller', async () => {
  const urls: (RequestInfo | URL)[] = [], options: (RequestInit | undefined)[] = []
  const client = new OpenCodeClientFactory({ fetchImpl: async (url, init) => {
    urls.push(url); options.push(init)
    if (urls.length === 1) throw reset()
    return response()
  } }).create(endpoint)
  assert.deepEqual(await client.getSession(id), { id, directory: '/TEST-only' })
  assert.deepEqual(urls, [endpoint + '/session/' + id, endpoint + '/session/' + id])
  assert.equal(options[0], options[1], 'original endpoint timer/controller/options are shared, not restarted')
  assert.equal(options[0]!.signal, options[1]!.signal)
})
test('public client second GET reset is returned after two total attempts', async () => {
  let calls = 0
  const client = new OpenCodeClientFactory({ fetchImpl: async () => { calls++; throw reset() } }).create(endpoint)
  await assert.rejects(client.getSession(id)); assert.equal(calls, 2)
})
test('public client never repeats an uncertain permission POST', async () => {
  let calls = 0
  const client = new OpenCodeClientFactory({ fetchImpl: async (url, init) => {
    calls++; assert.equal(url, endpoint + '/permission/per_TEST/reply'); assert.equal(init?.method, 'POST'); throw reset()
  } }).create(endpoint)
  await assert.rejects(client.answerPermission({ requestId: 'per_TEST', sessionId: id, decision: 'allow' }))
  assert.equal(calls, 1)
})
test('public client caller cancellation prevents recovery after rejected GET', async () => {
  let calls = 0; const abort = new AbortController()
  const client = new OpenCodeClientFactory({ fetchImpl: async () => { calls++; abort.abort(); throw reset() } }).create(endpoint, { signal: abort.signal })
  await assert.rejects(client.getSession(id)); assert.equal(calls, 1)
})
for (const callerDeadline of [false, true]) {
  test('public client expired original ' + (callerDeadline ? 'caller' : 'endpoint') + ' deadline prevents recovery', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: 100_000 }); let calls = 0
    const client = new OpenCodeClientFactory({ fetchImpl: async () => { calls++; t.mock.timers.setTime(callerDeadline ? 101_001 : 115_001); throw reset() } }).create(endpoint, callerDeadline ? { remainingMs: () => 101_000 - Date.now() } : {})
    await assert.rejects(client.getSession(id)); assert.equal(calls, 1)
  })
}
for (const kind of ['body-reset', 'timeout', 'invalid-json', 'http-error'] as const) {
  test('public client never retries ' + kind + ' as a rejected pre-response GET reset', async () => {
    let calls = 0
    const client = new OpenCodeClientFactory({ fetchImpl: async () => {
      calls++
      if (kind === 'timeout') throw new DOMException('TEST timeout', 'TimeoutError')
      if (kind === 'body-reset') return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(reset()) } }), { headers: { 'content-type': 'application/json' } })
      return new Response('TEST invalid', { status: kind === 'http-error' ? 503 : 200, headers: { 'content-type': 'application/json' } })
    } }).create(endpoint)
    await assert.rejects(client.getSession(id)); assert.equal(calls, 1)
  })
}


/** closed supplies the Node fetch wrapper and Undici socket code expected by these transport recovery assertions. */
const closed = () => new TypeError('TEST peer closed', { cause: { code: 'UND_ERR_SOCKET' } })

// A fetch rejection reports the Undici socket code before any response exists.
// The client reuses its original request options for one bounded GET recovery.
test('public client recovers one Undici socket close with the original request controller', async () => {
  const options: (RequestInit | undefined)[] = []
  const client = new OpenCodeClientFactory({ fetchImpl: async (_url, init) => {
    options.push(init)
    if (options.length === 1) throw closed()
    return response()
  } }).create(endpoint)
  assert.deepEqual(await client.getSession(id), { id, directory: '/TEST-only' })
  assert.equal(options.length, 2)
  assert.equal(options[0], options[1])
  assert.equal(options[0]!.signal, options[1]!.signal)
})

// The peer closes a permission write before its response can be observed.
// The client preserves uncertainty and never repeats that potentially applied POST.
test('public client does not replay a permission POST after an Undici socket close', async () => {
  let calls = 0
  const client = new OpenCodeClientFactory({ fetchImpl: async () => {
    calls++
    throw closed()
  } }).create(endpoint)
  await assert.rejects(client.answerPermission({ requestId: 'per_TEST', sessionId: id, decision: 'allow' }))
  assert.equal(calls, 1)
})

// Response headers exist before the body reports a socket closure.
// The client rejects that incomplete body instead of treating it as a pre-response recovery.
test('public client does not retry an Undici socket close while reading the response body', async () => {
  let calls = 0
  const client = new OpenCodeClientFactory({ fetchImpl: async () => {
    calls++
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(closed()) },
    }), { headers: { 'content-type': 'application/json' } })
  } }).create(endpoint)
  await assert.rejects(client.getSession(id))
  assert.equal(calls, 1)
})

// Both attempts fail before response headers with the same socket code.
// The client stops after one recovery instead of restarting the original request budget.
test('public client stops after its second pre-response Undici socket close', async () => {
  let calls = 0
  const client = new OpenCodeClientFactory({ fetchImpl: async () => {
    calls++
    throw closed()
  } }).create(endpoint)
  await assert.rejects(client.getSession(id))
  assert.equal(calls, 2)
})

// Other fetch failures carry codes that do not establish a closed socket.
// Each remains a single failed read without receiving the socket recovery allowance.
for (const code of ['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ECONNREFUSED']) {
  test('public client excludes ' + code + ' from closed-socket recovery', async () => {
    let calls = 0
    const client = new OpenCodeClientFactory({ fetchImpl: async () => {
      calls++
      throw new TypeError('TEST transport failure', { cause: { code } })
    } }).create(endpoint)
    await assert.rejects(client.getSession(id))
    assert.equal(calls, 1)
  })
}

// Node fetch nests the socket error at different depths and codes per platform.
// Every stale-socket code anywhere in that short cause chain earns the one repeat.
for (const code of ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE']) {
  test('public client repeats once a pre-response GET whose nested cause is ' + code, async () => {
    let calls = 0
    const client = new OpenCodeClientFactory({ fetchImpl: async () => {
      if (++calls === 1) throw new TypeError('TEST fetch failed', { cause: new Error('TEST socket', { cause: { code } }) })
      return response()
    } }).create(endpoint)
    assert.deepEqual(await client.getSession(id), { id, directory: '/TEST-only' })
    assert.equal(calls, 2)
  })
}

const isClosed = (error: unknown) => error instanceof TypeError && (error.cause as { code?: unknown }).code === 'UND_ERR_SOCKET'
// Only bodiless reads are repeatable; a stale socket never resends any other method.
for (const [method, sends] of [['GET', 2], ['get', 2], ['HEAD', 2], ['head', 2], ['POST', 1], ['post', 1], ['PUT', 1], ['PATCH', 1], ['DELETE', 1]] as const) {
  test('bounded request sends a stale-socket ' + method + ' ' + sends + ' time(s) in total', async () => {
    let calls = 0
    const request = createOpenCodeRequest(endpoint, {}, async () => { calls++; throw closed() })
    await assert.rejects(request('/TEST', { method }), isClosed)
    assert.equal(calls, sends)
  })
}
