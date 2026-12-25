import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { probeCodexModel, codexModelOptionArgs, type CodexModelProbeConfig } from '../../../../src/codex.ts'
import { fixture } from './subprocess-fixture.ts'

async function setup(t: TestContext) {
  const native = await fixture(t)
  await native.command({ kind: 'metadata', method: 'thread/start', response: {
    thread: { id: 'TEST-thread' }, model: 'TEST-model', modelProvider: 'TEST-provider', cwd: '/TEST-workspace',
  } })
  await native.command({ kind: 'metadata', method: 'initialize', response: { codexHome: '/TEST-config', platformFamily: 'unix', platformOs: process.platform } })
  let launchArgs: readonly string[] = []
  let current = true, launches = 0, disposals = 0, cleaned = true
  const config: { -readonly [K in keyof CodexModelProbeConfig]: CodexModelProbeConfig[K] } = { cwd: '/TEST-workspace', executablePath: '/TEST-codex',
    environment: { HOME: '/TEST-home', PATH: '/TEST-bin', CODEX_HOME: '/TEST-config' },
    model: 'TEST-model', modelProvider: 'TEST-provider', timeoutMs: 2000, canSubmit: () => current,
    launch(request) {
      launches++
      assert.equal(request.command, '/TEST-codex')
      launchArgs = request.args
      assert.equal(request.cwd, '/TEST-workspace')
      assert.deepEqual(request.env, { HOME: '/TEST-home', PATH: '/TEST-bin', CODEX_HOME: '/TEST-config' })
      return { transport: native.transport, async dispose() { disposals++; current = false; return cleaned } }
    },
  }
  const started = () => native.waitFor(row => (row.message as Record<string, unknown> | undefined)?.method === 'turn/start')
  const finish = async (text = 'OK', status = 'completed') => {
    if (text) {await native.command({ kind: 'notify', method: 'item/completed', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-text', type: 'agentMessage', text } } })}
    await native.command({ kind: 'finish', threadId: 'TEST-thread', turnId: 'turn-1', status })
  }
  return { native, config, started, finish, launchArgs: () => launchArgs, revoke() { current = false }, failCleanup() { cleaned = false }, counts: () => ({ launches, disposals }) }
}

test('finite probe uses selected child/model and no-tools output; own disposal seals custody without erasing success', async t => {
  const s = await setup(t)
  const pending = probeCodexModel(s.config)
  await s.started()
  s.config.model = 'mutated'; s.config.environment.HOME = '/foreign'
  await s.finish()
  assert.equal(await pending, true)
  assert.deepEqual(s.counts(), { launches: 1, disposals: 1 })
  const params = s.native.writes.find(row => row.method === 'thread/start')?.params as Record<string, unknown>
  assert.equal(params.model, 'TEST-model'); assert.equal(params.sandbox, 'read-only'); assert.equal(params.approvalPolicy, 'never')
  assert.equal(s.native.writes.filter(row => row.method === 'turn/start').length, 1)
})

test('native model/provider/cwd mismatch refuses inference rather than guessing or retrying', async t => {
  for (const delta of [{ model: 'foreign' }, { modelProvider: 'foreign' }, { cwd: '/foreign' }, { model: null }]) {
    const s = await setup(t)
    await s.native.command({ kind: 'metadata', method: 'thread/start', response: { thread: { id: 'TEST-thread' }, model: 'TEST-model', modelProvider: 'TEST-provider', cwd: '/TEST-workspace', ...delta } })
    assert.equal(await probeCodexModel(s.config), false)
    assert.equal(s.native.writes.some(row => row.method === 'turn/start'), false)
    assert.deepEqual(s.counts(), { launches: 1, disposals: 1 })
  }
})

test('absent selected provider stays absent and is proven by native thread selection', async t => {
  const s = await setup(t); delete s.config.modelProvider
  const pending = probeCodexModel(s.config); await s.started(); await s.finish()
  assert.equal(await pending, true)
  assert.equal(Object.hasOwn(s.native.writes.find(row => row.method === 'thread/start')?.params as object, 'modelProvider'), false)
})

test('empty output and failed terminal are not inference success', async t => {
  for (const [text, status] of [['', 'completed'], ['OK', 'failed']]) {
    const s = await setup(t); const pending = probeCodexModel(s.config)
    await s.started(); await s.finish(text, status)
    assert.equal(await pending, false)
    assert.equal(s.counts().disposals, 1)
  }
})

test('native tool items and unknown native control attempts disqualify otherwise successful text', async t => {
  for (const control of [false, true]) {
    const s = await setup(t); const pending = probeCodexModel(s.config); await s.started()
    if (control) {
      await s.native.command({ kind: 'approval', requestId: 'TEST-request', method: 'TEST/unknown', params: { threadId: 'TEST-thread', turnId: 'turn-1' } })
      await s.native.waitFor(row => row.event === 'wire' && (row.message as Record<string, unknown> | undefined)?.id === 'TEST-request')
    } else {
      await s.native.command({ kind: 'notify', method: 'item/started', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-tool', type: 'commandExecution', command: 'TEST' } } })
    }
    await s.finish(); assert.equal(await pending, false)
  }
})

test('preallocation refusal, cancelled pending wire and finite timeout never replay and clean captured child', async t => {
  const refused = await setup(t); refused.revoke()
  await assert.rejects(probeCodexModel(refused.config), /codex.probe.cancelled/u)
  assert.deepEqual(refused.counts(), { launches: 0, disposals: 0 })
  const s = await setup(t), blocked = s.native.blockNextWrite(), abort = new AbortController()
  const pending = probeCodexModel(s.config, abort.signal)
  const rejection = assert.rejects(pending, /codex.probe.cancelled/u)
  await blocked.started; abort.abort(); blocked.release(); await rejection
  assert.equal(s.native.writes.some(row => row.method === 'turn/start'), false)
  assert.equal(s.counts().disposals, 1)
  const timed = await setup(t); timed.config.timeoutMs = 60
  await assert.rejects(probeCodexModel(timed.config), /codex.probe.timeout/u)
  assert.equal(timed.counts().disposals, 1)
})

test('unconfirmed captured-child cleanup overrides successful native result; caller exceptions are redacted', async t => {
  const s = await setup(t); s.failCleanup()
  const pending = probeCodexModel(s.config), rejection = assert.rejects(pending, /codex.probe.cleanup-unconfirmed/u)
  await s.started(); await s.finish(); await rejection
  const bad = await setup(t); bad.config.launch = () => { throw new Error('TEST-private-secret') }
  await assert.rejects(probeCodexModel(bad.config), error => error instanceof Error && error.message === 'codex.probe.unavailable')
})

test('wrong native namespace refuses thread allocation', async t => {
  const s = await setup(t)
  await s.native.command({ kind: 'metadata', method: 'initialize', response: { codexHome: '/foreign', platformFamily: 'unix', platformOs: process.platform } })
  await assert.rejects(probeCodexModel(s.config), /codex.probe.namespace-mismatch/u)
  assert.equal(s.native.writes.some(row => row.method === 'thread/start'), false)
  assert.equal(s.counts().disposals, 1)
})

test('lost native terminal remains unknown and revoked original custody cannot report success', async t => {
  const lost = await setup(t), pending = probeCodexModel(lost.config)
  const rejection = assert.rejects(pending, /codex.probe.unknown/u)
  await lost.started(); await lost.native.command({ kind: 'disconnect' }); await rejection
  assert.deepEqual(lost.counts(), { launches: 1, disposals: 1 })
  const revoked = await setup(t), stale = probeCodexModel(revoked.config)
  const refused = assert.rejects(stale, /codex.probe.cancelled/u)
  await revoked.started(); revoked.revoke(); await revoked.finish(); await refused
  assert.deepEqual(revoked.counts(), { launches: 1, disposals: 1 })
})

// These are actual native CLI TOML flags, not a second translation in the Host.
test('native model option arguments preserve extensible catalog effort and true-only Fast settings', () => {
  assert.deepEqual(codexModelOptionArgs({}), [])
  assert.deepEqual(codexModelOptionArgs({ fastMode: false }), [])
  assert.deepEqual(codexModelOptionArgs({ reasoningEffort: 'none', fastMode: true }), [
    '-c', 'model_reasoning_effort="none"', '-c', 'service_tier="fast"', '-c', 'features.fast_mode=true',
  ])
  assert.deepEqual(codexModelOptionArgs({ reasoningEffort: 'future-native-value' }), ['-c', 'model_reasoning_effort="future-native-value"'])
  assert.throws(() => codexModelOptionArgs({ reasoningEffort: 'bad\nvalue' }), /codex.options.invalid-config/u)
})

test('finite inference proves captured effort and Fast tier before its only input and keeps native turn effort', async t => {
  const s = await setup(t)
  s.config.reasoningEffort = 'ultra'; s.config.fastMode = true
  await s.native.command({ kind: 'metadata', method: 'thread/start', response: { thread: { id: 'TEST-thread' }, model: 'TEST-model', modelProvider: 'TEST-provider', cwd: '/TEST-workspace', reasoningEffort: 'ultra', serviceTier: 'fast' } })
  const pending = probeCodexModel(s.config); await s.started()
  s.config.reasoningEffort = 'low'; s.config.fastMode = false
  assert.deepEqual(s.launchArgs(), ['-c', 'model_reasoning_effort="ultra"', '-c', 'service_tier="fast"', '-c', 'features.fast_mode=true', 'app-server', '--listen', 'stdio://'])
  const turn = s.native.writes.find(row => row.method === 'turn/start'); assert.ok(turn)
  assert.equal((turn.params as Record<string, unknown>).effort, 'ultra')
  await s.finish(); assert.equal(await pending, true)
})

test('native effort/tier mismatch cannot run a default-model probe in place of selected options', async t => {
  for (const proof of [{ reasoningEffort: 'low', serviceTier: 'fast' }, { reasoningEffort: 'ultra', serviceTier: null }, {}]) {
    const s = await setup(t); s.config.reasoningEffort = 'ultra'; s.config.fastMode = true
    await s.native.command({ kind: 'metadata', method: 'thread/start', response: { thread: { id: 'TEST-thread' }, model: 'TEST-model', modelProvider: 'TEST-provider', cwd: '/TEST-workspace', ...proof } })
    assert.equal(await probeCodexModel(s.config), false)
    assert.equal(s.native.writes.some(row => row.method === 'turn/start'), false)
  }
  const inherited = await setup(t); inherited.config.fastMode = false
  await inherited.native.command({ kind: 'metadata', method: 'thread/start', response: { thread: { id: 'TEST-thread' }, model: 'TEST-model', modelProvider: 'TEST-provider', cwd: '/TEST-workspace', serviceTier: 'fast', reasoningEffort: 'high' } })
  const pending = probeCodexModel(inherited.config); await inherited.started(); await inherited.finish()
  assert.equal(await pending, true)
  assert.deepEqual(inherited.launchArgs(), ['app-server', '--listen', 'stdio://'])
  assert.equal(Object.hasOwn(inherited.native.writes.find(row => row.method === 'turn/start')?.params as object, 'effort'), false)
})


test('current-turn native input echoes and empty assistant starts preserve readonly probe success', async t => {
  for (const method of ['item/started', 'item/completed']) {
    const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
    await s.native.command({ kind: 'notify', method, params: { threadId: 'TEST-thread', turnId: 'turn-1',
      item: { id: 'TEST-user', type: 'userMessage', content: [{ type: 'text', text: 'Reply only OK. Do not use tools, access files or run commands.', text_elements: [] }] } } })
    await s.native.command({ kind: 'notify', method: 'item/started', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-text', type: 'agentMessage', text: '' } } })
    await s.finish(); assert.equal(await pending, true)
    assert.deepEqual(s.counts(), { launches: 1, disposals: 1 })
  }
})

test('foreign, malformed or changed probe echoes and unknown lifecycle remain refused', async t => {
  const input = { id: 'TEST-user', type: 'userMessage', content: [{ type: 'text', text: 'Reply only OK. Do not use tools, access files or run commands.', text_elements: [] }] }
  const ids = { threadId: 'TEST-thread', turnId: 'turn-1' }
  const cases = [
    { method: 'item/completed', params: { ...ids, turnId: 'foreign', item: input } },
    { method: 'item/completed', params: { ...ids, threadId: 'foreign', item: input } },
    { method: 'item/completed', params: { threadId: 'TEST-thread', item: input } },
    { method: 'item/completed', params: { ...ids, item: { ...input, id: '' } } },
    { method: 'item/completed', params: { ...ids, item: { ...input, content: [{type:'text', text:'different input', text_elements:[]}] } } },
    { method: 'item/completed', params: { ...ids, item: { ...input, content: [...input.content, ...input.content] } } },
    { method: 'item/started', params: { ...ids, item: { id:'TEST-text', type:'agentMessage' } } },
    { method: 'TEST/unknown', params: { ...ids, item: input } },
  ]
  for (const frame of cases) {
    const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
    await s.native.command({ kind: 'notify', ...frame })
    await s.finish(); assert.equal(await pending, false, JSON.stringify(frame))
  }
})

// The original native 0.162.0 witness had completed OK, but also these non-output notifications.
const rates = { limitId: 'codex', limitName: null, normalModelSlug: null, primary: null, secondary: null,
  credits: null, individualLimit: null, spendControlReached: null, planType: null, rateLimitReachedType: null }
const metadataFrames = [
  { method: 'remoteControl/status/changed', params: { status: 'disabled', serverName: 'TEST-server', installationId: 'TEST-installation', environmentId: null } },
  { method: 'warning', params: { threadId: 'TEST-thread', message: 'TEST native diagnostic' } },
  { method: 'warning', params: { threadId: null, message: 'TEST global diagnostic' } },
  { method: 'thread/status/changed', params: { threadId: 'TEST-thread', status: { type: 'active', activeFlags: [] } } },
  { method: 'account/rateLimits/updated', params: { rateLimits: rates } },
  { method: 'thread/status/changed', params: { threadId: 'TEST-thread', status: { type: 'idle' } } },
]
test('witnessed readonly metadata and nonempty assistant starts do not erase completed inference', async t => {
  const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
  for (const frame of metadataFrames) await s.native.command({ kind: 'notify', ...frame })
  await s.native.command({ kind: 'notify', method: 'item/started', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-text', type: 'agentMessage', text: 'OK', phase: null, memoryCitation: null, delivery: null, questions: null } } })
  await s.finish(); assert.equal(await pending, true); assert.deepEqual(s.counts(), { launches: 1, disposals: 1 })
})
test('ordinary nonnull quota windows and known native status variants remain metadata only', async t => {
  const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
  await s.native.command({ kind: 'notify', method: 'account/rateLimits/updated', params: { rateLimits: { ...rates,
    primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1792960000 }, secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: 1793000000 },
    credits: { hasCredits: true, unlimited: false, balance: '10' }, individualLimit: { limit: '100', used: '35', remainingPercent: 65, resetsAt: 1792960000 },
    spendControlReached: false, rateLimitReachedType: 'rate_limit_reached' } } })
  for (const status of [{ type: 'notLoaded' }, { type: 'systemError' }, { type: 'active', activeFlags: ['waitingOnApproval', 'waitingOnUserInput'] }])
    await s.native.command({ kind: 'notify', method: 'thread/status/changed', params: { threadId: 'TEST-thread', status } })
  await s.finish(); assert.equal(await pending, true)
})
test('started text and diagnostics without completed nonempty text never prove inference', async t => {
  for (const completed of [false, true]) {
    const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
    for (const frame of metadataFrames) await s.native.command({ kind: 'notify', ...frame })
    await s.native.command({ kind: 'notify', method: 'item/started', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-text', type: 'agentMessage', text: 'OK' } } })
    if (completed) await s.native.command({ kind: 'notify', method: 'item/completed', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-text', type: 'agentMessage', text: '' } } })
    await s.finish(''); assert.equal(await pending, false)
  }
})
// Real Codex 0.162.0 sends more than the witnessed list (user hooks, MCP startup, account facts, reasoning items). Those
// carry no output, tool or command authority, so unknown notifications of this thread no longer erase a completed inference.
const informationalFrames = [
  { method: 'account/updated', params: { authMode: 'chatgpt', planType: 'pro' } },
  { method: 'mcpServer/startupStatus/updated', params: { threadId: 'TEST-thread', name: 'TEST-server', status: 'failed', error: 'TEST', failureReason: null } },
  { method: 'hook/started', params: { threadId: 'TEST-thread', turnId: 'turn-1', run: { id: 'TEST-hook', eventName: 'userPromptSubmit', status: 'running' } } },
  { method: 'hook/completed', params: { threadId: 'TEST-thread', turnId: 'turn-1', run: { id: 'TEST-hook', eventName: 'userPromptSubmit', status: 'completed' } } },
  { method: 'TEST/newNativeNotice', params: { anything: true } },
  { method: 'item/started', params: { threadId: 'TEST-thread', turnId: 'turn-1', startedAtMs: 1, item: { id: 'TEST-reasoning', type: 'reasoning', summary: [], content: [] } } },
  { method: 'item/completed', params: { threadId: 'TEST-thread', turnId: 'turn-1', completedAtMs: 2, item: { id: 'TEST-reasoning', type: 'reasoning', summary: [], content: [] } } },
]
test('informational native notifications of this thread and turn do not erase completed inference', async t => {
  const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
  for (const frame of informationalFrames) await s.native.command({ kind: 'notify', ...frame })
  await s.finish(); assert.equal(await pending, true); assert.deepEqual(s.counts(), { launches: 1, disposals: 1 })
})
test('an unknown method cannot smuggle an item, a foreign thread or turn, or a tool item past the probe', async t => {
  const refused = [
    { method: 'TEST/unknown', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-x', type: 'agentMessage', text: 'OK' } } },
    { method: 'hook/started', params: { threadId: 'foreign', turnId: 'turn-1', run: {} } },
    { method: 'hook/started', params: { threadId: 'TEST-thread', turnId: 'foreign', run: {} } },
    { method: 'item/started', params: { threadId: 'TEST-thread', turnId: 'turn-1', item: { id: 'TEST-tool', type: 'mcpToolCall' } } },
  ]
  for (const frame of refused) {
    const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
    await s.native.command({ kind: 'notify', ...frame })
    await s.finish(); assert.equal(await pending, false, JSON.stringify(frame))
  }
})
test('malformed or foreign metadata, unknown notifications and metadata-looking requests remain refused', async t => {
  const frames: Array<{ method: string; params: Record<string, unknown>; closesConnection?: true }> = [
    { method: 'warning', params: { threadId: 'foreign', message: 'TEST' } },
    { method: 'warning', params: { threadId: 'TEST-thread', turnId: 'foreign', message: 'TEST' } },
    { method: 'warning', params: { threadId: 'TEST-thread', message: 42 } },
    { method: 'warning', params: { threadId: 'TEST-thread', message: 'TEST', id: 'request' } },
    { method: 'thread/status/changed', params: { threadId: 'foreign', status: { type: 'idle' } } },
    { method: 'thread/status/changed', params: { threadId: 'TEST-thread', status: { type: 'active', activeFlags: ['unknown'] } } },
    { method: 'remoteControl/status/changed', params: { ...metadataFrames[0]!.params, threadId: 'foreign' }, closesConnection: true },
    { method: 'remoteControl/status/changed', params: { status: 'unknown', serverName: 'TEST', installationId: 'TEST', environmentId: null }, closesConnection: true },
    { method: 'account/rateLimits/updated', params: { rateLimits: { ...rates, primary: { usedPercent: 'bad' } } } },
    { method: 'account/rateLimits/updated', params: { rateLimits: {} } },
    { method: 'account/rateLimits/updated', params: { rateLimits: { ...rates, turnId: 'foreign' } } },
    { method: 'thread/status/changed', params: { threadId: 'TEST-thread', status: { type: ['idle'] } } },
    { method: 'remoteControl/status/changed', params: { status: ['disabled'], serverName: 'TEST', installationId: 'TEST', environmentId: null }, closesConnection: true },
    { method: 'account/rateLimits/updated', params: { rateLimits: { ...rates, rateLimitReachedType: ['rate_limit_reached'] } } },
    { method: 'TEST/unknown', params: { threadId: 'foreign' } },
    { method: 'TEST/unknown', params: { threadId: 'TEST-thread', turnId: 'foreign' } },
    { method: 'TEST unknown', params: {} },
  ]
  for (const { closesConnection, ...frame } of frames) {
    const s = await setup(t)
    // Retain either original outcome before any awaited fixture traffic can reject it.
    const pending = probeCodexModel(s.config).then(
      value => ({ kind: 'value' as const, value }),
      (error: unknown) => ({ kind: 'error' as const, error }),
    )
    await s.started()
    await s.native.command({ kind: 'notify', ...frame })
    if (!closesConnection) {await s.finish()}
    const outcome = await pending
    if (closesConnection) {
      assert.ok(outcome.kind === 'error')
      assert.ok(outcome.error instanceof Error)
      assert.equal(outcome.error.message, 'codex.probe.unknown')
    } else {assert.deepEqual(outcome, { kind: 'value', value: false }, frame.method)}
    assert.deepEqual(s.counts(), { launches: 1, disposals: 1 })
    assert.equal(s.native.writes.filter(row => row.method === 'turn/start').length, 1)
  }
  const request = await setup(t)
  const pending = probeCodexModel(request.config).then(
    value => ({ kind: 'value' as const, value }),
    (error: unknown) => ({ kind: 'error' as const, error }),
  )
  await request.started()
  await request.native.command({ kind: 'approval', requestId: 'TEST-request', method: 'warning', params: { threadId: 'TEST-thread', message: 'TEST' } })
  await request.native.waitFor(row => row.event === 'wire' && (row.message as Record<string, unknown> | undefined)?.id === 'TEST-request')
  await request.finish(); assert.deepEqual(await pending, { kind: 'value', value: false })
  assert.deepEqual(request.counts(), { launches: 1, disposals: 1 })
  assert.equal(request.native.writes.filter(row => row.method === 'turn/start').length, 1)
})

test('a failed native turn reports one closed reason and never the native text', async t => {
  for (const [codexErrorInfo, expected] of [
    ['unauthorized', 'auth'], ['usageLimitExceeded', 'rate-limited'], ['rateLimitExceeded', 'rate-limited'],
    [{ responseStreamDisconnected: { httpStatusCode: null } }, 'network'], [{ httpConnectionFailed: { httpStatusCode: 401 } }, 'auth'],
    [{ responseTooManyFailedAttempts: { httpStatusCode: 429 } }, 'rate-limited'], [{ responseStreamConnectionFailed: { httpStatusCode: 404 } }, 'model-unavailable'],
    ['badRequest', 'provider-error'], [undefined, 'provider-error'],
  ] as const) {
    const s = await setup(t), reasons: string[] = []
    s.config.observeFailure = reason => { reasons.push(reason) }
    const pending = probeCodexModel(s.config); await s.started()
    await s.native.command({ kind: 'notify', method: 'turn/completed', params: { threadId: 'TEST-thread',
      turn: { id: 'turn-1', status: 'failed', error: { message: 'TEST-private-body', codexErrorInfo } } } })
    assert.equal(await pending, false); assert.deepEqual(reasons, [expected])
  }
})

test('a probe that ends on its deadline reports the cause of the native retries', async t => {
  const s = await setup(t), reasons: string[] = []
  s.config.timeoutMs = 300; s.config.observeFailure = reason => { reasons.push(reason) }
  const pending = probeCodexModel(s.config); const refused = assert.rejects(pending, /codex.probe.timeout/); await s.started()
  await s.native.command({ kind: 'notify', method: 'error', params: { threadId: 'TEST-thread', turnId: 'turn-1', willRetry: true,
    error: { message: 'TEST-private-body', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } } })
  await refused; assert.deepEqual(reasons, ['network'])
})

test('a refused key ends the probe on its second native retry, and Host cleanup aborting the same signal keeps the reason', async t => {
  const s = await setup(t), host = new AbortController(), reasons: string[] = [], launch = s.config.launch
  s.config.timeoutMs = 20_000; s.config.observeFailure = reason => { reasons.push(reason) }
  s.config.launch = request => { const owned = launch(request); return { transport: owned.transport, dispose() { host.abort(); return owned.dispose() } } }
  const pending = probeCodexModel(s.config, host.signal); await s.started()
  // A later generic error must not hide the specific cause.
  for (const codexErrorInfo of ['unauthorized', 'unauthorized', 'other']) {
    await s.native.command({ kind: 'notify', method: 'error', params: { threadId: 'TEST-thread', turnId: 'turn-1', willRetry: true, error: { message: 'TEST-private-body', codexErrorInfo } } })
  }
  assert.equal(await pending, false); assert.deepEqual(reasons, ['auth'])
})

test('a specific native cause survives a later generic error and failed turn', async t => {
  const s = await setup(t), reasons: string[] = []
  s.config.observeFailure = reason => { reasons.push(reason) }
  const pending = probeCodexModel(s.config); await s.started()
  for (const codexErrorInfo of ['usageLimitExceeded', 'other']) {
    await s.native.command({ kind: 'notify', method: 'error', params: { threadId: 'TEST-thread', turnId: 'turn-1', willRetry: false, error: { message: 'TEST-private-body', codexErrorInfo } } })
  }
  await s.finish('', 'failed')
  assert.equal(await pending, false); assert.deepEqual(reasons, ['rate-limited'])
})

test('a request that recovers after native retries and the HTTPS fallback verifies access', async t => {
  // Limited retries never end the probe, whatever a proxy answered to the WebSocket upgrade.
  for (const info of [{ responseStreamDisconnected: { httpStatusCode: null } }, { responseStreamDisconnected: { httpStatusCode: 401 } }, { responseStreamDisconnected: { httpStatusCode: 404 } }]) {
    const s = await setup(t), reasons: string[] = []
    s.config.observeFailure = reason => { reasons.push(reason) }
    const pending = probeCodexModel(s.config); await s.started()
    for (const attempt of [2, 3, 4, 5]) {
      await s.native.command({ kind: 'notify', method: 'error', params: { threadId: 'TEST-thread', turnId: 'turn-1', willRetry: true, error: { message: `Reconnecting... ${attempt}/5`, codexErrorInfo: info } } })
    }
    await s.native.command({ kind: 'notify', method: 'warning', params: { threadId: 'TEST-thread', message: 'TEST fallback to HTTPS' } })
    await s.finish()
    assert.equal(await pending, true); assert.deepEqual(reasons, [])
  }
  const s = await setup(t), pending = probeCodexModel(s.config); await s.started()
  await s.native.command({ kind: 'notify', method: 'error', params: { threadId: 'TEST-thread', turnId: 'turn-1', willRetry: true, error: { message: 'Reconnecting... waiting for network', codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } } } })
  await s.finish()
  assert.equal(await pending, true)
})
