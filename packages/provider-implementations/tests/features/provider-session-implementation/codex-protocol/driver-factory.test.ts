import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createCodexDriverFactory } from '../../../../src/codex.ts'
import { context, opened, selection, input, ref, until } from './driver-support.ts'

test('canonical capabilities and exact binding reject before any native protocol IO', async t => {
  let resolved = 0
  const factory = createCodexDriverFactory({ capabilities: ['text'], resolveConfiguration: async (): Promise<undefined> => { resolved++; }, readCheckpoint: async () => {} })
  await assert.rejects(factory.open({ ...selection(), requiredCapabilities: ['question'] }), /codex.driver.unsupported/)
  assert.equal(resolved, 0)
  assert.throws(() => createCodexDriverFactory({ capabilities: ['question'], resolveConfiguration: async (): Promise<undefined> => {}, readCheckpoint: async () => {} }), /unsupported/)
  const c = await context(t)
  await assert.rejects(c.factory.open({ ...c.request, tenantId: 'foreign' }), /invalid-config/)
  await assert.rejects(c.factory.open({ ...c.request, checkpointRef: 'missing' }), /checkpoint-missing/)
  c.checkpoint({ version: 1, engine: 'codex-app-server', nativeThreadId: 'foreign', compatibility: 'foreign' })
  await assert.rejects(c.factory.open({ ...c.request, checkpointRef: 'incompatible' }), /checkpoint-incompatible/)
  assert.equal(c.native.writes.length, 0)
})

test('malformed JavaScript Host configuration fails before native IO instead of trusting declared types', async t => {
  const c = await context(t)
  for (const configuration of [null, { ...c.config, binding: null }, { ...c.config, transport: null },
    { ...c.config, limits: { ...c.config.limits, outputEvents: '50' } },
    { ...c.config, initialize: { clientInfo: { name: 'TEST', version: 42 } } },
    { ...c.config, threadParams: { ...c.config.threadParams, threadId: 'foreign' } }]) {
    const factory = createCodexDriverFactory({ ...c.host, resolveConfiguration: async () => configuration as never })
    await assert.rejects(factory.open(c.request), /codex.driver.invalid-config/)
  }
  assert.equal(c.native.writes.length, 0)
})

test('explicit selected restore resumes the checkpoint thread and never falls back when native resume fails', async t => {
  const original = await opened(t)
  await original.driver.submit(input()); await original.native.command({ kind: 'finish', ...ref(original.native) })
  await until(() => original.events.some(event => event.kind === 'result'))
  const checkpoint = original.driver.checkpoint(); assert(checkpoint.ok)
  assert.deepEqual(await original.driver.close(), { logicallyClosed: true, cleanup: 'unknown' })
  const c = await context(t); c.checkpoint(checkpoint.value)
  const restored = await c.factory.open({ ...c.request, checkpointRef: 'selected-reference' }); t.after(() => restored.driver.close())
  assert.equal(c.native.writes.some(frame => frame.method === 'thread/start'), false)
  const params = c.native.writes.find(frame => frame.method === 'thread/resume')?.params as Record<string, unknown>
  assert.equal(params.threadId, 'thread-1')
  const incompatible = await context(t); incompatible.checkpoint(checkpoint.value)
  const factory = createCodexDriverFactory({ ...incompatible.host, resolveConfiguration: async () => ({ ...incompatible.config, accountBinding: 'different-account' }) })
  await assert.rejects(factory.open({ ...incompatible.request, checkpointRef: 'selected-reference' }), /checkpoint-incompatible/)
  assert.equal(incompatible.native.writes.length, 0)
  const missing = await context(t); missing.checkpoint(checkpoint.value)
  await missing.native.command({ kind: 'reject-next-resume' })
  await assert.rejects(missing.factory.open({ ...missing.request, checkpointRef: 'selected-reference' }), /open-failed/)
  assert.equal(missing.native.writes.some(frame => frame.method === 'thread/start'), false)
})

test('configuration is captured before await and native custody cleanup is independently attested', async t => {
  const c = await context(t)
  let release!: () => void
  const probe = new Promise<void>(resolve => { release = resolve })
  let entered!: () => void
  const called = new Promise<void>(resolve => { entered = resolve })
  const factory = createCodexDriverFactory({ ...c.host, resolveConfiguration: async () => ({ ...c.config,
    probe: async () => { entered(); await probe; return true }, confirmStopped: async () => true }) })
  const opening = factory.open(c.request); await called
  ;(c.config.threadParams as Record<string, unknown>).model = 'mutated'
  release(); const { driver } = await opening; t.after(() => driver.close())
  const start = c.native.writes.find(frame => frame.method === 'thread/start'); assert.ok(start)
  assert.equal((start.params as Record<string, unknown>).model, 'TEST-model')
  const closing = driver.close(); assert.equal(closing, driver.close())
  assert.deepEqual(await driver.submit(input()), { ok: false, code: 'unavailable', delivery: 'known-not-sent' })
  assert.deepEqual(await closing, { logicallyClosed: true, cleanup: 'confirmed' })
})

test('a Host-proven earlier selection resumes the same thread on a new model and effort, and relaxes nothing else', async t => {
  const original = await context(t)
  Object.assign(original.config, { turnParams: { effort: 'low', summary: 'auto' }, launchBinding: 'TEST-launch' })
  const first = await original.factory.open(original.request)
  const saved = first.driver.checkpoint(); assert(saved.ok); await first.driver.close()
  const earlier = { configRevision: 'config-1', model: 'TEST-model', effort: 'low' }
  const reopen = async (change: object, checkpoint: unknown = saved.value) => {
    const c = await context(t); c.checkpoint(checkpoint)
    Object.assign(c.config, { configRevision: 'config-2', launchBinding: 'TEST-launch', turnParams: { effort: 'high', summary: 'auto' }, threadParams: { ...c.config.threadParams, model: 'TEST-next' } }, change)
    return { ...c, opening: () => c.factory.open({ ...c.request, configRevision: 'config-2', checkpointRef: 'TEST-selected' }) }
  }
  const next = await reopen({ restoreSelection: earlier }), restored = await next.opening()
  t.after(() => restored.driver.close())
  const resume = next.native.writes.find(frame => frame.method === 'thread/resume')?.params as Record<string, unknown>
  assert.equal(resume.threadId, 'thread-1'); assert.equal(resume.model, 'TEST-next')
  assert.equal(Object.hasOwn(resume, 'restoreSelection'), false)
  await restored.driver.submit(input())
  const turn = next.native.writes.find(frame => frame.method === 'turn/start')?.params as Record<string, unknown>
  assert.equal(turn.effort, 'high')
  for (const change of [{}, { restoreSelection: { ...earlier, model: 'other' } }, { restoreSelection: { ...earlier, effort: 'medium' } },
    { restoreSelection: earlier, launchBinding: 'TEST-other-api' }, { restoreSelection: earlier, accountBinding: 'other' }, { restoreSelection: earlier, trustedBinding: 'other' },
    { restoreSelection: earlier, threadParams: { ...next.config.threadParams, cwd: '/other' } },
    { restoreSelection: earlier, threadParams: { ...next.config.threadParams, sandbox: 'danger-full-access' } }]) {
    const refused = await reopen(change)
    await assert.rejects(refused.opening(), /checkpoint-incompatible/); assert.equal(refused.native.writes.length, 0)
  }
  for (const launchBinding of [undefined, '']) {
    await assert.rejects((await reopen({ restoreSelection: earlier, launchBinding })).opening(), /invalid-config/)
  }
  // A checkpoint written before launchBinding cannot prove the launch, but still restores unchanged.
  const { launch: _launch, ...older } = saved.value as Record<string, unknown>
  await assert.rejects((await reopen({ restoreSelection: earlier }, older)).opening(), /checkpoint-incompatible/)
  const same = await context(t); same.checkpoint(older)
  Object.assign(same.config, { turnParams: { effort: 'low', summary: 'auto' }, launchBinding: 'TEST-launch' })
  await (await same.factory.open({ ...same.request, checkpointRef: 'TEST-selected' })).driver.close()
})

test('a changed developer instruction resumes the same thread, but nothing else may change with it', async t => {
  const original = await context(t)
  Object.assign(original.config, { launchBinding: 'TEST-launch', threadParams: { ...original.config.threadParams, developerInstructions: 'role A' } })
  const first = await original.factory.open(original.request)
  const saved = first.driver.checkpoint(); assert(saved.ok); await first.driver.close()
  const reopen = async (change: object, instructions = 'role B', checkpoint: unknown = saved.value) => {
    const c = await context(t); c.checkpoint(checkpoint)
    Object.assign(c.config, { launchBinding: 'TEST-launch', threadParams: { ...c.config.threadParams, developerInstructions: instructions } }, change)
    return { ...c, opening: () => c.factory.open({ ...c.request, checkpointRef: 'TEST-selected' }) }
  }
  const next = await reopen({}), resumed = await next.opening()
  t.after(() => resumed.driver.close())
  const resume = next.native.writes.find(frame => frame.method === 'thread/resume')?.params as Record<string, unknown>
  assert.equal(resume.threadId, 'thread-1'); assert.equal(resume.developerInstructions, 'role B')
  for (const change of [{ launchBinding: 'TEST-other-api' }, { accountBinding: 'other' }, { trustedBinding: 'other' },
    { threadParams: { ...next.config.threadParams, cwd: '/other' } }, { threadParams: { ...next.config.threadParams, sandbox: 'danger-full-access' } }]) {
    const refused = await reopen(change)
    await assert.rejects(refused.opening(), /checkpoint-incompatible/); assert.equal(refused.native.writes.length, 0)
  }
  // Without the launch proof, or from a checkpoint written before the field, only identical instructions resume.
  const { instructionFree: _free, ...older } = saved.value as Record<string, unknown>
  await assert.rejects((await reopen({}, 'role B', older)).opening(), /checkpoint-incompatible/)
  await (await (await reopen({}, 'role A', older)).opening()).driver.close()
  const { launch: _launch, instructionFree: _free2, ...unproved } = saved.value as Record<string, unknown>
  await assert.rejects((await reopen({}, 'role B', unproved)).opening(), /checkpoint-incompatible/)
  const noLaunch = await context(t); noLaunch.checkpoint(saved.value)
  Object.assign(noLaunch.config, { threadParams: { ...noLaunch.config.threadParams, developerInstructions: 'role B' } })
  await assert.rejects(noLaunch.factory.open({ ...noLaunch.request, checkpointRef: 'TEST-selected' }), /checkpoint-incompatible/)
})
