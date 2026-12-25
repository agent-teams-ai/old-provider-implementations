import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { DriverFactory, Event, OpenConfig } from '@agent-teams/provider-session-contracts';
import { createClaudeDriverFactory, openClaudeSession } from '../../../../src/claude.ts';
import type { ClaudeConfig, ClaudeDriverHost, ClaudeSdkBoundary } from '../../../../src/claude.ts';
import { compatibility, connectionCompatibility, readCheckpoint, restoreSelectionCompatible } from '../../../../src/features/provider-session-implementation/adapters/claude-sdk/config.ts';
import { configuration, QueryFixture, request } from './support.ts';

test('canonical DriverFactory uses a pinned Host projection and preserves runtime input/operation ownership', async () => {
  const sdk = new QueryFixture();
  const capabilities = ['text', 'permission'];
  let observed: OpenConfig | undefined;
  const c = configuration();
  const factory: DriverFactory = createClaudeDriverFactory({
    capabilities,
    resolveConfiguration: async value => { observed = value; return c; },
    readCheckpoint: async () => { throw new Error('fresh open must not read checkpoint'); },
  }, sdk.boundary);
  capabilities.push('not-qualified');
  const opened = await factory.open(request);
  assert.deepEqual(opened.capabilities, ['text', 'permission']);
  assert.deepEqual(observed, request);
  assert.ok(Object.isFrozen(observed) && Object.isFrozen(observed?.requiredCapabilities));
  const events: Event[] = [];
  const observer = (async () => { for await (const event of opened.driver.observe()) { events.push(event); } })();
  try {
    c.model = 'later-mutation';
    const receipt = await opened.driver.submit({ inputId: 'input-1', operationRef: 'operation-1', content: 'test' });
    assert.deepEqual(receipt, { ok: true, value: { inputId: 'input-1', operationRef: 'operation-1', delivery: 'client-consumed', providerAcceptance: 'unknown' } });
    await setImmediate();
    assert.equal(sdk.options.model, 'fixture-model');
    sdk.emit({ type: 'result', subtype: 'success', session_id: sdk.options.sessionId, user_message_uuid: sdk.inputs[0]?.uuid });
    await setImmediate();
    assert.ok(events.some(event => event.kind === 'result' && event.outcome === 'succeeded' && event.inputId === 'input-1' && event.operationRef === 'operation-1'));
  } finally { assert.equal((await opened.driver.close()).cleanup, 'confirmed'); await observer; }
});

test('unsupported capability and mismatched configuration reject before query construction', async () => {
  const sdk = new QueryFixture();
  let resolutions = 0;
  let c = configuration();
  const factory = createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => { resolutions++; return c; }, readCheckpoint: async () => {} }, sdk.boundary);
  await assert.rejects(factory.open({ ...request, requiredCapabilities: ['unqualified'] }), /claude.driver.unsupported/u);
  assert.equal(resolutions, 0);
  for (const bad of [{ ...c, sessionRef: 'other-session' }, { ...c, configRevision: 'other-revision' }]) {
    c = bad;
    await assert.rejects(factory.open(request), /claude.driver.invalid-config/u);
  }
  assert.equal(sdk.calls, 0);
});

test('restore reads only an explicit checkpoint reference and never falls back to a fresh native session', async () => {
  const sdk = new QueryFixture();
  let checkpoint: unknown;
  const reads: string[] = [];
  const factory = createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => configuration(), readCheckpoint: async reference => { reads.push(reference); return checkpoint; } }, sdk.boundary);
  await assert.rejects(factory.open({ ...request, checkpointRef: 'missing' }), /claude.driver.checkpoint-missing/u);
  assert.equal(sdk.calls, 0);
  const first = await factory.open(request);
  const cp = first.driver.checkpoint(); assert.ok(cp.ok);
  checkpoint = cp.value;
  const native = sdk.options.sessionId;
  await first.driver.close();
  // A new physical SDK iterator represents the caller-owned recovered execution.
  const restoredSdk = new QueryFixture();
  const restored = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => configuration(), readCheckpoint: async reference => { reads.push(reference); return checkpoint; } }, restoredSdk.boundary).open({ ...request, generation: 2, checkpointRef: 'original' });
  try {
    assert.equal(restoredSdk.options.resume, native);
    assert.equal(restoredSdk.options.sessionId, undefined);
    assert.deepEqual(reads, ['missing', 'original']);
  } finally { await restored.driver.close(); }

  // This no-path controlled checkpoint is a synthetic unit fixture, not an old-Host native corpus.
  const originalBytes = JSON.stringify(checkpoint), originalCheckpoint = readCheckpoint(checkpoint);
  assert.ok(originalCheckpoint);
  const originalNativeSession = originalCheckpoint.nativeSession;
  const executablePath = '/TEST-unused/pinned-claude', sha256 = 'a'.repeat(64);
  const selectedRequest: OpenConfig = { ...request, generation: 2, checkpointRef: 'TEST-original' };
  type SourceReader = NonNullable<ClaudeDriverHost['readCheckpointSource']>;
  const sourceProof: NonNullable<ReturnType<SourceReader>> = {
    reference: selectedRequest.checkpointRef!, request: selectedRequest,
    originalExecutable: { path: executablePath, sha256 },
    selectedExecutable: { path: executablePath, sha256 },
  };
  function guarded(reader?: SourceReader, opaque: unknown = checkpoint, sessionAvailable = true) {
    const sdk = new QueryFixture(), calls = { checkpoint: 0, source: 0, session: 0, probe: 0 }, order: string[] = [];
    const selectedConfig = { ...configuration(), executablePath };
    selectedConfig.probe = async () => { calls.probe++; order.push('probe'); return true; };
    const boundary: ClaudeSdkBoundary = {
      query: args => { order.push('query'); return sdk.boundary.query(args); },
      sessionExists: async (session, config) => {
        calls.session++; order.push('session');
        assert.equal(session, originalNativeSession); assert.equal(config.executablePath, executablePath);
        return sessionAvailable;
      },
    };
    const factory = createClaudeDriverFactory({
      capabilities: ['text'], resolveConfiguration: async () => selectedConfig,
      readCheckpoint: async (reference, selected) => {
        calls.checkpoint++; order.push('checkpoint');
        assert.equal(reference, selectedRequest.checkpointRef); assert.deepEqual(selected, selectedRequest);
        return opaque;
      },
      ...(reader ? { readCheckpointSource: (reference: string, selected: OpenConfig) => {
        calls.source++; order.push('source');
        assert.equal(reference, selectedRequest.checkpointRef); assert.deepEqual(selected, selectedRequest);
        assert.ok(Object.isFrozen(selected) && Object.isFrozen(selected.requiredCapabilities));
        return reader(reference, selected);
      } } : {}),
    }, boundary);
    return { sdk, calls, order, selectedConfig, boundary, factory };
  }
  const strict = guarded();
  assert.deepEqual(await openClaudeSession(strict.selectedConfig, checkpoint, strict.boundary),
    { ok: false, code: 'checkpoint-incompatible' });
  assert.deepEqual(strict.calls, { checkpoint: 0, source: 0, session: 0, probe: 0 }); assert.equal(strict.sdk.calls, 0);
  const wrongRequests: readonly OpenConfig[] = [
    { ...selectedRequest, tenantId: 'other' }, { ...selectedRequest, projectId: 'other' },
    { ...selectedRequest, sessionId: 'other' }, { ...selectedRequest, generation: 3 },
    { ...selectedRequest, configRevision: 'other' }, { ...selectedRequest, requiredCapabilities: [] },
    { ...selectedRequest, checkpointRef: 'other' },
  ];
  const refusals: readonly { name: string; reader?: SourceReader }[] = [
    { name: 'absent reader' }, { name: 'missing source', reader: () => undefined },
    { name: 'revoked source', reader: () => { throw new Error('TEST original source revoked'); } },
    { name: 'foreign reference', reader: () => ({ ...sourceProof, reference: 'other' }) },
    ...wrongRequests.map((value, index) => ({
      name: 'foreign request field ' + index, reader: () => ({ ...sourceProof, request: value }),
    })),
    { name: 'foreign original path', reader: () => ({ ...sourceProof, originalExecutable: { path: '/TEST-other/claude', sha256 } }) },
    { name: 'foreign selected path', reader: () => ({ ...sourceProof, selectedExecutable: { path: '/TEST-other/claude', sha256 } }) },
    { name: 'mutually matching foreign paths', reader: () => ({ ...sourceProof,
      originalExecutable: { path: '/TEST-other/claude', sha256 }, selectedExecutable: { path: '/TEST-other/claude', sha256 } }) },
    { name: 'different selected bytes', reader: () => ({ ...sourceProof, selectedExecutable: { path: executablePath, sha256: 'b'.repeat(64) } }) },
    { name: 'invalid full digest', reader: () => ({ ...sourceProof,
      originalExecutable: { path: executablePath, sha256: 'a' }, selectedExecutable: { path: executablePath, sha256: 'a' } }) },
  ];
  for (const item of refusals) {
    const next = guarded(item.reader);
    await assert.rejects(next.factory.open(selectedRequest), /checkpoint-incompatible/u, item.name);
    assert.deepEqual(next.calls, { checkpoint: 1, source: item.reader ? 1 : 0, session: 0, probe: 0 }, item.name);
    assert.equal(next.sdk.calls, 0, item.name);
  }
  for (const incompatible of [
    { ...originalCheckpoint, engine: '0.3.304' },
    { ...originalCheckpoint, compatibility: 'b'.repeat(64) },
  ]) {
    const next = guarded(() => sourceProof, incompatible);
    await assert.rejects(next.factory.open(selectedRequest), /checkpoint-incompatible/u);
    assert.deepEqual(next.calls, { checkpoint: 1, source: 0, session: 0, probe: 0 }); assert.equal(next.sdk.calls, 0);
  }
  const unavailable = guarded(() => sourceProof, checkpoint, false);
  await assert.rejects(unavailable.factory.open(selectedRequest), /checkpoint-missing/u);
  assert.deepEqual(unavailable.calls, { checkpoint: 1, source: 1, session: 1, probe: 0 }); assert.equal(unavailable.sdk.calls, 0);
  const compatible = guarded(() => structuredClone(sourceProof));
  const accepted = await compatible.factory.open(selectedRequest);
  let upgraded: unknown;
  try {
    assert.deepEqual(compatible.order, ['checkpoint', 'source', 'session', 'query', 'probe']);
    assert.deepEqual(compatible.calls, { checkpoint: 1, source: 1, session: 1, probe: 1 }); assert.equal(compatible.sdk.calls, 1);
    assert.equal(compatible.sdk.options.resume, native); assert.equal(compatible.sdk.options.sessionId, undefined);
    assert.equal(compatible.sdk.options.pathToClaudeCodeExecutable, executablePath);
    assert.equal(compatible.sdk.inputs.length, 0);
    const current = accepted.driver.checkpoint(); assert.ok(current.ok); upgraded = current.value;
    const parsed = readCheckpoint(upgraded); assert.ok(parsed);
    assert.equal(parsed.nativeSession, originalCheckpoint.nativeSession);
    assert.equal(parsed.compatibility, compatibility(compatible.selectedConfig));
    assert.notEqual(parsed.compatibility, originalCheckpoint.compatibility);
  } finally { assert.equal((await accepted.driver.close()).cleanup, 'confirmed'); }
  const current = guarded(() => { throw new Error('current hash must not use legacy proof'); }, upgraded);
  const currentOpened = await current.factory.open(selectedRequest);
  try {
    assert.deepEqual(current.calls, { checkpoint: 1, source: 0, session: 1, probe: 1 }); assert.equal(current.sdk.calls, 1);
    assert.equal(current.sdk.options.resume, native); assert.equal(current.sdk.options.pathToClaudeCodeExecutable, executablePath);
  } finally { assert.equal((await currentOpened.driver.close()).cleanup, 'confirmed'); }
  assert.equal(JSON.stringify(checkpoint), originalBytes);
});

test('native team message/registry tools cannot bypass the external product authority', async () => {
  const sdk = new QueryFixture();
  for (const nativeTool of ['SendMessage', 'ListAgents', 'TeamCreate', 'TaskUpdate', 'Agent']) {
    const c = configuration(); c.nativeTools = [nativeTool];
    const factory = createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => c, readCheckpoint: async () => {} }, sdk.boundary);
    await assert.rejects(factory.open(request), /claude.driver.invalid-config/u);
  }
  assert.equal(sdk.calls, 0);
});

test('close during the awaited per-input readiness probe cannot release a late SDK handoff', async () => {
  const sdk = new QueryFixture(); const c = configuration();
  let finishProbe!: (healthy: boolean) => void; let probes = 0;
  const held = new Promise<boolean>(resolve => { finishProbe = resolve; });
  c.probe = () => { probes++; return probes === 1 ? Promise.resolve(true) : held; };
  const opened = await createClaudeDriverFactory({ capabilities: ['text'],
    resolveConfiguration: async () => c, readCheckpoint: async () => {},
  }, sdk.boundary).open(request);
  try {
    const submission = opened.driver.submit({ inputId: 'held-input', operationRef: 'held-operation', content: 'TEST' });
    await setImmediate(); assert.equal(probes, 2);
    const closing = opened.driver.close(); finishProbe(true);
    assert.deepEqual(await submission, { ok: false, code: 'unknown' });
    assert.equal((await closing).cleanup, 'confirmed'); await setImmediate();
    assert.equal(sdk.inputs.length, 0);
  } finally { finishProbe(false); await opened.driver.close(); }
});


test('selected trusted native configuration is forwarded, snapshotted and checked at initialization', async () => {
  const sdk = new QueryFixture(); const c = configuration();
  const disallowedTools = ['Bash']; c.disallowedTools = disallowedTools;
  c.configNamespace = 'native-default'; delete c.environment.CLAUDE_CONFIG_DIR;
  c.nativeOptions = { permissionMode: 'acceptEdits', settingSources: ['user', 'project'],
    projectInstructions: { append: 'TEST trusted instructions' }, effort: 'high', fastMode: false, context: 'one-million' };
  const opened = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => c, readCheckpoint: async () => {} }, sdk.boundary).open(request);
  try {
    c.nativeOptions.settingSources?.push('local'); c.nativeOptions.projectInstructions!.append = 'mutated';
    disallowedTools.push('Read'); assert.deepEqual(sdk.options.disallowedTools, ['Bash']);
    assert.equal(sdk.options.permissionMode, 'acceptEdits');
    assert.deepEqual(sdk.options.settingSources, ['user', 'project']);
    assert.deepEqual(sdk.options.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'TEST trusted instructions' });
    assert.equal(sdk.options.effort, 'high'); assert.deepEqual(sdk.options.settings, { fastMode: false });
    assert.deepEqual(sdk.options.betas, ['context-1m-2025-08-07']);
    assert.equal(Object.hasOwn(sdk.options.env ?? {}, 'CLAUDE_CONFIG_DIR'), false);
    assert.equal(sdk.options.env?.HOME, '/TEST-unused/home');
    assert.equal(sdk.options.strictMcpConfig, true); assert.deepEqual(sdk.options.tools, c.nativeTools);
    sdk.emit({ type: 'system', subtype: 'init', session_id: sdk.options.sessionId, permissionMode: 'acceptEdits' });
    await setImmediate();
    assert.equal((await opened.driver.submit({ inputId: 'selected', operationRef: 'selected', content: 'TEST' })).ok, true);
  } finally { await opened.driver.close(); }
});

test('native tool deny rules bind restore and reject invalid selections before SDK construction', async () => {
  const c = configuration(); c.disallowedTools = ['Bash']; const sdk = new QueryFixture();
  const first = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => c,
    readCheckpoint: async () => {} }, sdk.boundary).open(request);
  const checkpoint = first.driver.checkpoint(); assert.ok(checkpoint.ok); await first.driver.close();
  for (const disallowedTools of [undefined, ['Read']]) {
    const next = new QueryFixture(); const changed = { ...configuration(), ...(disallowedTools ? { disallowedTools } : {}) };
    await assert.rejects(createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => changed,
      readCheckpoint: async () => checkpoint.value }, next.boundary).open({ ...request, generation: 2, checkpointRef: 'TEST' }), /checkpoint-incompatible/u);
    assert.equal(next.calls, 0);
  }
  for (const disallowedTools of [[''], ['Bash\0'], Array.from({ length: 257 }, () => 'Read')]) {
    const next = new QueryFixture();
    await assert.rejects(createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => ({ ...c, disallowedTools }),
      readCheckpoint: async () => {} }, next.boundary).open(request), /invalid-config/u);
    assert.equal(next.calls, 0);
  }
});

test('default native configuration remains isolated and unoverridden', async () => {
  const sdk = new QueryFixture();
  const opened = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => configuration(), readCheckpoint: async () => {} }, sdk.boundary).open(request);
  try {
    assert.equal(sdk.options.permissionMode, 'default'); assert.deepEqual(sdk.options.settingSources, []);
    for (const key of ['settings', 'systemPrompt', 'effort', 'betas', 'allowDangerouslySkipPermissions']) { assert.equal(Object.hasOwn(sdk.options, key), false); }
    assert.equal(sdk.options.env?.CLAUDE_CONFIG_DIR, '/TEST-unused/config');
    assert.equal(sdk.options.persistSession, true);
  } finally { await opened.driver.close(); }
});

test('explicit ephemeral runs disable native persistence and cannot advertise, create or restore checkpoints', async () => {
  const sdk = new QueryFixture(), c = configuration();
  c.sessionPersistence = 'ephemeral';
  let reads = 0;
  const factory = createClaudeDriverFactory({
    capabilities: ['text', 'checkpoint'], resolveConfiguration: async () => c,
    readCheckpoint: async () => { reads++; return {}; },
  }, sdk.boundary);
  await assert.rejects(factory.open({ ...request, checkpointRef: 'TEST-old-conversation' }), /checkpoint-incompatible/u);
  await assert.rejects(factory.open({ ...request, requiredCapabilities: ['checkpoint'] }), /unsupported/u);
  assert.equal(reads, 0); assert.equal(sdk.calls, 0);
  const opened = await factory.open(request);
  try {
    delete c.sessionPersistence;
    assert.equal(sdk.options.persistSession, false);
    assert.equal(sdk.options.resume, undefined);
    assert.deepEqual(opened.capabilities, ['text']);
    assert.deepEqual(opened.driver.checkpoint(), { ok: false, code: 'unsupported' });
    assert.equal((await opened.driver.submit({ inputId: 'TEST-once', operationRef: 'TEST-once', content: 'TEST' })).ok, true);
    await setImmediate();
    assert.equal(sdk.inputs.length, 1);
  } finally { assert.equal((await opened.driver.close()).cleanup, 'confirmed'); }
});

test('invalid namespace, permission escalation and arbitrary native bags reject before constructing SDK', async () => {
  const sdk = new QueryFixture();
  const invalid = [
    { nativeOptions: { permissionMode: 'bypassPermissions' } },
    { nativeOptions: { settings: { hooks: {} } } },
    { nativeOptions: { hooks: {} } },
    { nativeOptions: { projectInstructions: { arbitrary: true } } },
    { nativeOptions: { effort: 'unknown' } },
    { nativeOptions: { settingSources: ['unknown'] } },
    { configNamespace: 'native-default' },
    { configNamespace: 'ambient' },
    { sessionPersistence: 'always' },
    { environment: { HOME: '/TEST-home', PATH: '/bin' } },
  ];
  for (const change of invalid) {
    const c = { ...configuration(), ...change } as ReturnType<typeof configuration>;
    await assert.rejects(createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => c, readCheckpoint: async () => {} }, sdk.boundary).open(request), /invalid-config/u);
  }
  assert.equal(sdk.calls, 0);
});

test('effective selected config changes reject checkpoint restore without constructing SDK', async () => {
  const sdk = new QueryFixture(); const c = configuration();
  c.nativeOptions = { permissionMode: 'plan', fastMode: true };
  const first = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => c, readCheckpoint: async () => {} }, sdk.boundary).open(request);
  const cp = first.driver.checkpoint(); assert.ok(cp.ok); await first.driver.close();
  for (const nativeOptions of [{ permissionMode: 'default' as const, fastMode: true }, { permissionMode: 'plan' as const, fastMode: false }, { permissionMode: 'plan' as const, fastMode: true, effort: 'high' as const }]) {
    const next = new QueryFixture();
    await assert.rejects(createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => ({ ...c, nativeOptions }), readCheckpoint: async () => cp.value }, next.boundary).open({ ...request, generation: 2, checkpointRef: 'TEST' }), /checkpoint-incompatible/u);
    assert.equal(next.calls, 0);
    const selectedSdk = new QueryFixture(); let sourceReads = 0, sessionReads = 0, probes = 0;
    await assert.rejects(createClaudeDriverFactory({
      capabilities: ['text'],
      resolveConfiguration: async () => ({ ...c, nativeOptions, executablePath: '/TEST-unused/pinned-claude',
        probe: async () => { probes++; return true; } }),
      readCheckpoint: async () => cp.value,
      readCheckpointSource: () => { sourceReads++; return undefined; },
    }, { ...selectedSdk.boundary, sessionExists: async () => { sessionReads++; return true; } })
      .open({ ...request, generation: 2, checkpointRef: 'TEST' }), /checkpoint-incompatible/u);
    assert.equal(sourceReads, 0); assert.equal(sessionReads, 0); assert.equal(probes, 0); assert.equal(selectedSdk.calls, 0);
  }
});

test('compaction remains session scoped without a native input echo, deduplicates across turns and ignores child boundaries', async () => {
  const sdk = new QueryFixture();
  const opened = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => configuration(), readCheckpoint: async () => {} }, sdk.boundary).open(request);
  const events: Event[] = []; const observer = (async () => { for await (const event of opened.driver.observe()) { events.push(event); } })();
  try {
    await opened.driver.submit({ inputId: 'one', operationRef: 'one', content: 'TEST' }); await setImmediate();
    const compact = { type: 'system', subtype: 'compact_boundary', uuid: 'boundary-one', session_id: sdk.options.sessionId, compact_metadata: { trigger: 'auto', pre_tokens: 190000 } };
    sdk.emit({ ...compact, agent_id: 'child' }); sdk.emit({ ...compact, parent_tool_use_id: 'child-tool' });
    sdk.emit(compact); sdk.emit({ ...compact, user_message_uuid: sdk.inputs[0]?.uuid });
    sdk.emit({ type: 'result', subtype: 'success', session_id: sdk.options.sessionId, user_message_uuid: sdk.inputs[0]?.uuid });
    await setImmediate();
    await opened.driver.submit({ inputId: 'two', operationRef: 'two', content: 'TEST' }); await setImmediate();
    sdk.emit(compact); sdk.emit({ ...compact, uuid: 'boundary-two', user_message_uuid: sdk.inputs[1]?.uuid });
    await setImmediate();
    const observations = events.filter(event => event.kind === 'compaction'); assert.equal(observations.length, 2);
    assert.equal(observations[0]?.sessionRef, request.sessionId); assert.equal(observations[0]?.operationRef, undefined);
    assert.equal(observations[1]?.operationRef, 'two'); assert.equal(observations[1]?.inputId, 'two');
  } finally { await opened.driver.close(); await observer; }
});


test('explicit permission opt-in forwards only selected options and cannot replace the mandatory tool hook', async () => {
  const sdk = new QueryFixture(); const c = configuration();
  c.nativeOptions = { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true, settingSources: [], effort: 'low', fastMode: true, context: 'model-default' };
  c.toolBinding = { matchedToolNames: ['mcp__TEST__write'], prepare: async () => { throw new Error('must not run without tool ownership'); } };
  const opened = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => c, readCheckpoint: async () => {} }, sdk.boundary).open(request);
  try {
    assert.equal(sdk.options.permissionMode, 'bypassPermissions'); assert.equal(sdk.options.allowDangerouslySkipPermissions, true);
    assert.equal(sdk.options.effort, 'low'); assert.deepEqual(sdk.options.settings, { fastMode: true });
    assert.equal(sdk.options.betas, undefined); assert.equal(sdk.options.model, c.model);
    assert.equal(sdk.options.hooks?.PreToolUse?.[0]?.hooks.length, 1);
    assert.equal(typeof sdk.options.canUseTool, 'function');
    sdk.emit({ type: 'system', subtype: 'init', session_id: sdk.options.sessionId, permissionMode: 'default' });
    await setImmediate();
    assert.deepEqual(await opened.driver.submit({ inputId: 'TEST', operationRef: 'TEST', content: 'TEST' }), { ok: false, code: 'unsupported' });
  } finally { await opened.driver.close(); }
});

test('native-default checkpoints bind the captured HOME and explicit namespace', async () => {
  const sdk = new QueryFixture(); const c = configuration(); c.configNamespace = 'native-default'; delete c.environment.CLAUDE_CONFIG_DIR;
  const opened = await createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => c, readCheckpoint: async () => {} }, sdk.boundary).open(request);
  const cp = opened.driver.checkpoint(); assert.ok(cp.ok); await opened.driver.close();
  for (const changed of [{ ...c, environment: { ...c.environment, HOME: '/TEST-other-home' } }, { ...configuration(), configNamespace: 'custom-directory' as const }]) {
    const next = new QueryFixture();
    await assert.rejects(createClaudeDriverFactory({ capabilities: ['text'], resolveConfiguration: async () => changed, readCheckpoint: async () => cp.value }, next.boundary).open({ ...request, generation: 2, checkpointRef: 'TEST' }), /checkpoint-incompatible/u);
    assert.equal(next.calls, 0);
  }
});

test('actual Claude Session SPI emits owned thinking separately from output without a second input', async () => {
  const sdk = new QueryFixture(), c = configuration();
  const { driver } = await createClaudeDriverFactory({
    capabilities: ['text'], resolveConfiguration: async () => c, readCheckpoint: async () => undefined,
  }, sdk.boundary).open(request);
  const events: Event[] = [];
  const observing = (async () => { for await (const event of driver.observe()) { events.push(event); } })();
  try {
    assert.equal((await driver.submit({ inputId: 'TEST-thinking', operationRef: 'TEST-thinking-op', content: 'TEST' })).ok, true);
    await setImmediate();
    const common = { type: 'stream_event', session_id: sdk.options.sessionId, parent_tool_use_id: null };
    sdk.emit({ ...common, user_message_uuid: sdk.inputs[0]?.uuid, event: { type: 'message_start', message: { id: 'TEST-native-message' } } });
    sdk.emit({ ...common, event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'TEST reasoning' } } });
    sdk.emit({ ...common, event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'TEST answer' } } });
    sdk.emit({ type: 'assistant', session_id: sdk.options.sessionId, parent_tool_use_id: null, uuid: 'TEST-native-wrapper',
      message: { id: 'TEST-native-message', content: [
        { type: 'thinking', thinking: 'TEST reasoning', signature: 'TEST-private-signature' },
        { type: 'text', text: 'TEST answer' },
      ] } });
    sdk.emit({ type: 'result', subtype: 'success', session_id: sdk.options.sessionId, user_message_uuid: sdk.inputs[0]?.uuid });
    await setImmediate();
    const owner = { sessionRef: request.sessionId, inputId: 'TEST-thinking', operationRef: 'TEST-thinking-op', messageRef: 'TEST-native-message' };
    assert.deepEqual(events.filter(event => event.kind === 'thinking'), [
      { ...owner, kind: 'thinking', block: 0, text: 'TEST reasoning', phase: 'snapshot' },
      { ...owner, kind: 'thinking', block: 0, text: 'TEST reasoning', phase: 'complete' },
    ]);
    assert.deepEqual(events.filter(event => event.kind === 'text'), [
      { ...owner, kind: 'text', block: 1, text: 'TEST answer', phase: 'snapshot' },
      { ...owner, kind: 'text', block: 1, text: 'TEST answer', phase: 'complete' },
    ]);
    assert.equal(events.filter(event => event.kind === 'result' && event.outcome === 'succeeded').length, 1);
    assert.equal(JSON.stringify(events).includes('TEST-private-signature'), false);
    assert.equal(sdk.inputs.length, 1);
  } finally { assert.equal((await driver.close()).cleanup, 'confirmed'); await observing; }
});

test('a Host-proven earlier selection resumes the same conversation on a new model and effort, and relaxes nothing else', async () => {
  type Change = { [K in keyof ClaudeConfig]?: ClaudeConfig[K] | undefined };
  const policy = (model: string) => ({ model, revision: 'policy-' + model, mimeTypes: ['image/png'] });
  const servers = (url: string, token: string): ClaudeConfig['mcpServers'] => ({ user: { type: 'http', url: 'http://TEST-user' },
    team: { type: 'http', url, headers: { Authorization: token } } });
  const selected = (model: string, effort: 'low' | 'high', configRevision: string, change: Change = {}): ClaudeConfig => ({
    ...configuration(), model, configRevision, nativeOptions: { effort, settingSources: ['user'] },
    attachments: { ...policy(model), resolve: async () => undefined }, mcpServers: servers('http://TEST/1', 'a'), requiredTools: { team: ['send'] },
    runtimeMcpServer: 'team', environment: { ...configuration().environment, ANTHROPIC_BASE_URL: 'http://TEST-api' }, ...change } as ClaudeConfig);
  class TeamFixture extends QueryFixture { override async mcpServerStatus() { return [{ name: 'team', status: 'connected', tools: [{ name: 'send' }] }] as never[]; } }
  const open = (config: ClaudeConfig, checkpoint: unknown, sdk = new TeamFixture()) => ({ sdk, opened: createClaudeDriverFactory({ capabilities: ['text'],
    resolveConfiguration: async () => config, readCheckpoint: async () => checkpoint }, sdk.boundary)
    .open({ ...request, configRevision: config.configRevision, generation: 2, ...(checkpoint === undefined ? {} : { checkpointRef: 'TEST' }) }) });
  const first = open(selected('old-model', 'low', 'revision-1'), undefined), original = await first.opened;
  const saved = original.driver.checkpoint(); assert.ok(saved.ok); await original.driver.close();
  const earlier = { configRevision: 'revision-1', model: 'old-model', effort: 'low', attachments: policy('old-model') } as const;

  const next = open(selected('new-model', 'high', 'revision-2', { restoreSelection: earlier, mcpServers: servers('http://TEST/2', 'b') }), saved.value), restored = await next.opened;
  const renewed = restored.driver.checkpoint(); assert.ok(renewed.ok); await restored.driver.close();
  assert.equal(next.sdk.options.resume, first.sdk.options.sessionId);
  assert.equal(next.sdk.options.model, 'new-model'); assert.equal(next.sdk.options.effort, 'high');
  // The new checkpoint belongs to the new selection and needs no further proof.
  await (await open(selected('new-model', 'high', 'revision-2'), renewed.value).opened).driver.close();

  const refused: readonly [string, Change][] = [
    ['no proof', {}],
    ['other earlier model', { restoreSelection: { ...earlier, model: 'other', attachments: policy('other') } }],
    ['other earlier effort', { restoreSelection: { ...earlier, effort: 'max' } }],
    ['other earlier revision', { restoreSelection: { ...earlier, configRevision: 'other' } }],
    ['other earlier attachment policy', { restoreSelection: { ...earlier, attachments: { ...policy('old-model'), revision: 'other' } } }],
    ['account', { restoreSelection: earlier, accountBinding: 'other' }],
    ['workspace', { restoreSelection: earlier, cwd: '/other' }],
    ['authority', { restoreSelection: earlier, trustedBinding: 'other' }],
    ['tools', { restoreSelection: earlier, nativeTools: ['Bash'] }],
    ['fast mode', { restoreSelection: earlier, nativeOptions: { effort: 'high', settingSources: ['user'], fastMode: true } }],
    ['context', { restoreSelection: earlier, nativeOptions: { effort: 'high', settingSources: ['user'], context: 'one-million' } }],
    ['one-million suffix', { restoreSelection: earlier, model: 'new-model[1m]', attachments: { ...policy('new-model[1m]'), resolve: async () => undefined } }],
    ['MCP address', { restoreSelection: earlier, mcpServers: { ...servers('http://TEST/1', 'a'), user: { type: 'http', url: 'http://TEST-other' } } }],
    ['extra MCP server', { restoreSelection: earlier, mcpServers: { ...servers('http://TEST/1', 'a'), extra: { command: 'TEST' } } }],
    ['runtime MCP server not declared', { restoreSelection: earlier, runtimeMcpServer: undefined }],
    ['API address', { restoreSelection: earlier, environment: { ...configuration().environment, ANTHROPIC_BASE_URL: 'http://TEST-other' } }],
    ...['CLOUD_ML_REGION', 'ANTHROPIC_VERTEX_PROJECT_ID', 'AWS_REGION', 'https_proxy'].map((key): [string, Change] =>
      [key, { restoreSelection: earlier, environment: { ...configuration().environment, ANTHROPIC_BASE_URL: 'http://TEST-api', [key]: 'TEST' } }]),
    ['API provider', { restoreSelection: earlier, environment: { ...configuration().environment, ANTHROPIC_BASE_URL: 'http://TEST-api', CLAUDE_CODE_USE_BEDROCK: '1' } }],
    ['permission mode', { restoreSelection: earlier, nativeOptions: { effort: 'high', settingSources: ['user'], permissionMode: 'plan' } }],
  ];
  for (const [name, change] of refused) {
    const attempt = open(selected('new-model', 'high', 'revision-2', change), saved.value);
    await assert.rejects(attempt.opened, /checkpoint-incompatible/u, name); assert.equal(attempt.sdk.calls, 0, name);
  }
  // A checkpoint written before MCP and API route were recorded cannot prove them, but still restores unchanged.
  const { connection: _connection, ...older } = saved.value as Record<string, unknown>;
  await assert.rejects(open(selected('new-model', 'high', 'revision-2', { restoreSelection: earlier }), older).opened, /checkpoint-incompatible/u);
  await (await open(selected('old-model', 'low', 'revision-1'), older).opened).driver.close();
  const malformed = open(selected('new-model', 'high', 'revision-2', { restoreSelection: { configRevision: 'revision-1', model: 'old-model' } }), saved.value);
  await assert.rejects(malformed.opened, /invalid-config/u, 'missing earlier attachment policy');
});

test('a change between the standard and one-million model suffix never resumes, in either direction', () => {
  for (const [before, after, expected] of [['opus[1m]', 'opus', false], ['opus', 'opus[1m]', false], ['opus[1m]', 'sonnet[1m]', true]] as const) {
    const old = { ...configuration(), model: before }, restoreSelection = { configRevision: old.configRevision, model: before };
    assert.equal(restoreSelectionCompatible({ ...configuration(), model: after, restoreSelection },
      { version: 1, engine: 'TEST', nativeSession: 'TEST', compatibility: compatibility(old), connection: connectionCompatibility(old) }), expected);
  }
});
