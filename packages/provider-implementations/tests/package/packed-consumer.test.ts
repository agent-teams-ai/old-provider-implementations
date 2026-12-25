import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { installPackedConsumer, retainCheckedArchive, runConsumer } from './install-consumer.ts'

test('packed consumer imports codecs and declarations without donor checkout or private paths', async t => {
  const root = process.cwd()
  const sandbox = await mkdtemp(join(tmpdir(), 'TEST-provider-packed-'))
  t.after(() => rm(sandbox, { recursive: true, force: true }))
  const { archive, contractArchive, packageDir } = await installPackedConsumer(root, sandbox)
  const files = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
  assert.ok(!files.split('\n').some(path => /^package\/(?:src|tests|node_modules)\//u.test(path)))
  // A fresh installed consumer cannot borrow SDK modules loaded by the broader API checks.
  await writeFile(join(sandbox, 'configuration-only.mjs'), `
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
let sdkAttempts = 0;
const refused = () => { sdkAttempts++; throw Error('TEST narrow entry requested an SDK'); };
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@anthropic-ai/') || specifier === '@modelcontextprotocol/sdk' || specifier.startsWith('@modelcontextprotocol/sdk/')) return refused();
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.includes('/@anthropic-ai/') || url.includes('/@modelcontextprotocol/sdk/')) return refused();
    return nextLoad(url, context);
  },
});
try {
  const captured = await import('@agent-teams/provider-implementations/captured-configuration');
  const catalog = await import('@agent-teams/provider-implementations/codex-mcp-catalog');
  assert.deepEqual(Object.keys(captured).sort(), ['captureClaudeExtraArgs', 'captureCodexConfiguredMcpCatalog', 'captureCodexExtraArgs', 'captureOpenCodeExtraArgs']);
  assert.deepEqual(Object.keys(catalog), ['readCodexConfiguredMcpCatalog']);
  assert.deepEqual(captured.captureClaudeExtraArgs(['--max-turns', '2']), ['--max-turns', '2']);
  assert.deepEqual(captured.captureCodexExtraArgs(['--strict-config']), ['--strict-config']);
  assert.deepEqual(captured.captureOpenCodeExtraArgs(['--log-level', 'DEBUG']), ['--log-level', 'DEBUG']);
  assert.deepEqual(captured.captureCodexConfiguredMcpCatalog({ digest: '0'.repeat(64), servers: [] }), { digest: '0'.repeat(64), servers: [] });
  let launches = 0, disposals = 0;
  const config = { cwd: process.cwd(), executablePath: process.execPath,
    environment: { HOME: process.cwd(), CODEX_HOME: process.cwd() }, timeoutMs: 1000, canRead: () => true,
    launch(request) {
      launches++;
      assert.deepEqual(request.args, ['mcp', 'list', '--json']);
      assert.equal(request.command, process.execPath);
      assert.equal(request.cwd, process.cwd());
      assert.deepEqual(request.env, { HOME: process.cwd(), CODEX_HOME: process.cwd() });
      return { async *read() { yield Buffer.from('[]'); },
        terminal: Promise.resolve({ exitCode: 0, signal: null }),
        async dispose() { disposals++; return true; } };
    },
  };
  await assert.rejects(catalog.readCodexConfiguredMcpCatalog({ ...config, canRead: () => false }), /cancelled/);
  assert.equal(launches, 0); assert.equal(disposals, 0);
  const observed = await catalog.readCodexConfiguredMcpCatalog(config);
  assert.deepEqual(observed.servers, []); assert.match(observed.digest, /^[a-f0-9]{64}$/);
  assert.equal(launches, 1); assert.equal(disposals, 1);
  assert.equal(sdkAttempts, 0);
  await assert.rejects(import('@anthropic-ai/claude-agent-sdk'), /TEST narrow entry requested an SDK/);
  assert.equal(sdkAttempts, 1, 'The SDK refusal hook is active before any SDK module is loaded');
} finally { hooks.deregister(); }
`)
  execFileSync(process.execPath, ['configuration-only.mjs'], { cwd: sandbox, stdio: 'pipe', timeout: 5000 })
  const consumer = `import { CodexAppServerClient, createCodexDriverFactory, mapCodexNativeExecLine, captureCodexExtraArgs, captureCodexConfiguredMcpCatalog, readCodexConfiguredMcpCatalog } from '@agent-teams/provider-implementations/codex';
import type { CodexDriverConfig, CodexDriverHost } from '@agent-teams/provider-implementations/codex';
import { createClaudeDriverFactory, openClaudeSession, readClaudeMetadata, probeClaudeModel, captureClaudeExtraArgs } from '@agent-teams/provider-implementations/claude';
import * as capturedConfiguration from '@agent-teams/provider-implementations/captured-configuration';
import { readCodexConfiguredMcpCatalog as narrowCatalogReader } from '@agent-teams/provider-implementations/codex-mcp-catalog';
import type { CodexConfiguredMcpCatalog } from '@agent-teams/provider-implementations/codex-mcp-catalog';
import { EventFeed } from '@agent-teams/provider-implementations/session-io';
import { supportsNativeCodexSampling, nativeSuggestionCandidate } from '@agent-teams/provider-implementations/prompt-suggestions';
import type { NativePromptSuggestionBinding } from '@agent-teams/provider-implementations/prompt-suggestions';
import type { DriverFactory, Session, EventPayload, Input } from '@agent-teams/provider-session-contracts';
import type { ClaudeConfig, ClaudeDriverHost } from '@agent-teams/provider-implementations/claude';
const mandatoryTools: CodexDriverConfig['requiredMcpTools'] = { team: ['look-up.raw'] };
const finiteStatusMethod: CodexAppServerClient['listMcpServerStatus'] | undefined = undefined;
if (mandatoryTools.team?.[0] !== 'look-up.raw' || finiteStatusMethod !== undefined) throw Error('finite native MCP contracts');
const capturedCatalog: CodexConfiguredMcpCatalog = capturedConfiguration.captureCodexConfiguredMcpCatalog({ digest: '0'.repeat(64), servers: [] });
if (capturedCatalog.servers.length !== 0 || narrowCatalogReader !== readCodexConfiguredMcpCatalog || capturedConfiguration.captureCodexConfiguredMcpCatalog !== captureCodexConfiguredMcpCatalog || capturedConfiguration.captureClaudeExtraArgs !== captureClaudeExtraArgs || capturedConfiguration.captureCodexExtraArgs !== captureCodexExtraArgs) throw Error('narrow public exports retain original bindings');
const compaction: EventPayload = { kind: 'compaction', sourceRef: 'opaque', reason: 'automatic' };
const thinking: Extract<EventPayload, { kind: 'thinking' }> = { kind: 'thinking', messageRef: 'TEST-message', block: 0, text: 'TEST reasoning', phase: 'complete' };
const output: Extract<EventPayload, { kind: 'text' }> = { ...thinking, kind: 'text' };
if (thinking.kind !== 'thinking' || output.kind !== 'text') throw Error('distinct thinking and output contracts');
const nativeOptions: ClaudeConfig['nativeOptions'] = { permissionMode: 'acceptEdits', settingSources: ['project'], projectInstructions: { append: 'TEST' }, effort: 'high', fastMode: false, context: 'model-default' };
const namespace: ClaudeConfig['configNamespace'] = 'native-default';
const attachmentRefs: Input['attachments'] = [{ artifactId: 'TEST-image', mimeType: 'image/png', byteLength: 1, digest: '0'.repeat(64) }];
const attachmentResolver: NonNullable<ClaudeConfig['attachments']> = { model: 'TEST-model', revision: 'TEST-policy', mimeTypes: ['image/png'], resolve: async binding => ({ binding, bytes: new Uint8Array([0]) }) };
if (attachmentRefs.length !== 1 || attachmentResolver.model !== 'TEST-model') throw Error('attachment contracts');
if (compaction.kind !== 'compaction' || nativeOptions.fastMode !== false || namespace !== 'native-default') throw Error('selected Claude contracts');
const factory: (host: ClaudeDriverHost) => DriverFactory = createClaudeDriverFactory;
const codexFactory: (host: CodexDriverHost) => DriverFactory = createCodexDriverFactory;
if (typeof codexFactory !== 'function') throw Error('Codex canonical adapter');
const optionalSuggestionBinding: NativePromptSuggestionBinding = { eligible: () => false, offer: () => {} };
if (!optionalSuggestionBinding || !supportsNativeCodexSampling('0.165.0', true, false) || typeof nativeSuggestionCandidate !== 'function') throw Error('optional native suggestion facade');
if (typeof factory !== 'function' || typeof openClaudeSession !== 'function' || typeof readClaudeMetadata !== 'function' || typeof probeClaudeModel !== 'function' || typeof EventFeed !== 'function') throw Error('provider API');
type ConsumerSession = Pick<Session, 'submit' | 'observe' | 'interrupt' | 'close'>;
export type { ConsumerSession };
import type { CodexApprovalReply, CodexNativeNormalizedEvent } from '@agent-teams/provider-implementations/codex';
import { createOpenCodeV1DriverFactory, createOpenCodeV2DriverFactory, createOpenCodeV2OwnedSessionClient, createOpenCodeV2CredentialClient, readOpenCodeV2CheckpointSessionId, isCanonicalOpenCodeAscendingMessageId, captureOpenCodeExtraArgs, isOpenCodeRequestTimeout, OpenCodeRequestTimeoutError } from '@agent-teams/provider-implementations/opencode';
import type { OpenCodeV1DriverHost, OpenCodeV2DriverHost, OpenCodeV2TransportConfig, OpenCodeV2OwnedSessionSelection } from '@agent-teams/provider-implementations/opencode';
if (capturedConfiguration.captureOpenCodeExtraArgs !== captureOpenCodeExtraArgs) throw Error('narrow OpenCode capture retains its original binding');
const nativeVersion: OpenCodeV2TransportConfig['version'] = '2.1.4';
const nativeSelection: OpenCodeV2OwnedSessionSelection = { agent: 'build', model: { providerID: 'TEST-provider', id: 'TEST-model' }, permissions: [{ action: 'external_directory', resource: '*', effect: 'deny' }] };
if (typeof createOpenCodeV2OwnedSessionClient !== 'function' || typeof createOpenCodeV2CredentialClient !== 'function' || typeof readOpenCodeV2CheckpointSessionId !== 'function' || nativeVersion !== '2.1.4' || nativeSelection.agent !== 'build') throw Error('OpenCode owned native API');
const openCodeFactory: (host: OpenCodeV2DriverHost) => DriverFactory = createOpenCodeV2DriverFactory;
const openCodeV1Factory: (host: OpenCodeV1DriverHost) => DriverFactory = createOpenCodeV1DriverFactory;
if (typeof openCodeFactory !== 'function') throw Error('OpenCode canonical adapter');
if (typeof openCodeV1Factory !== 'function') throw Error('OpenCode V1 canonical adapter');
if (!isCanonicalOpenCodeAscendingMessageId('msg_00000000000100000000000000')) throw Error('OpenCode codec');
if (!isOpenCodeRequestTimeout(new OpenCodeRequestTimeoutError(1, '/TEST')) || isOpenCodeRequestTimeout(new Error('OpenCode request timed out after 1ms for /TEST'))) throw Error('OpenCode request timeout predicate');
const unknownUsage: CodexNativeNormalizedEvent = { type: 'usage_updated' };
if (unknownUsage.inputTokens !== undefined) throw Error('unknown usage');
if (typeof CodexAppServerClient !== 'function') throw Error('app-server export');
const reply: CodexApprovalReply = { kind: 'decision', decision: 'decline' };
if (reply.decision !== 'decline' || mapCodexNativeExecLine('{"type":"thread.started","thread_id":"packed"}')[0]?.type !== 'thread_started') throw Error('codec');
await import('@agent-teams/provider-implementations/src/features/codex-protocol/exec-jsonl.js').then(() => {throw Error('private path exposed')}, e => {if(e.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw e});
`
  await writeFile(join(sandbox, 'consumer.ts'), consumer)
  execFileSync(process.execPath, ['consumer.ts'], { cwd: sandbox, stdio: 'pipe' })
  // Type consumer excludes the deliberate runtime-only forbidden import probe.
  await writeFile(join(sandbox, 'types.ts'), consumer.slice(0, consumer.indexOf('await import(')))
  await writeFile(join(sandbox, 'root-types.ts'), "import type { CodexNativeNormalizedEvent } from '@agent-teams/provider-implementations';\nexport type RootContract = CodexNativeNormalizedEvent;\n")
  await writeFile(join(sandbox, 'tsconfig.root.json'), JSON.stringify({ compilerOptions: { strict: true, types: [], lib: ['ES2024'], module: 'NodeNext', moduleResolution: 'NodeNext', noEmit: true }, files: ['root-types.ts'] }))
  runConsumer(['exec', 'tsc', '--project', 'tsconfig.root.json'], sandbox)
  assert.deepEqual(JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', "console.log(JSON.stringify(Object.keys(await import('@agent-teams/provider-implementations'))))"], { cwd: sandbox, encoding: 'utf8' })), [])
  // Run the packed app-server implementation across an actual synthetic subprocess boundary.
  await writeFile(join(sandbox, 'lifecycle.ts'), `
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { CodexAppServerClient, createCodexDriverFactory } from '@agent-teams/provider-implementations/codex';
import { createOpenCodeV2DriverFactory } from '@agent-teams/provider-implementations/opencode';
import type { CodexAppServerTransport } from '@agent-teams/provider-implementations/codex';
function native() {
const child = spawn(process.execPath, [process.argv[2]!], { cwd: process.cwd(), env: { HOME: process.cwd() }, stdio: ['pipe','pipe','pipe','ipc'] });
const { stdin, stdout } = child;
if (!stdin || !stdout) throw Error('fixture pipes');
const transport: CodexAppServerTransport = {
  async *read(signal) {
    const abort = () => { stdout.destroy(); };
    signal.addEventListener('abort', abort, { once: true });
    try { for await (const chunk of stdout) yield chunk; }
    finally { signal.removeEventListener('abort', abort); }
  },
  write(frame) { return new Promise<void>((yes, no) => stdin.write(frame, error => error ? no(error) : yes())); }
};
return { child, transport };
}
const original = native();
const client = new CodexAppServerClient({ transport: original.transport, onEvent() {}, async requestApproval() { return { kind: 'decision', decision: 'decline' }; } });
try {
  await client.initialize({ clientInfo: { name: 'packed-consumer', version: '0' } });
  assert.equal(typeof client.getRuntimeIdentity().codexHome, 'string');
  await new Promise<void>(resolve => { const ack = (value: unknown) => { if ((value as { commandId?: string }).commandId === 'metadata') { original.child.off('message', ack); resolve(); } }; original.child.on('message', ack); original.child.send({ kind: 'metadata', method: 'account/read', response: { account: null, requiresOpenaiAuth: true }, id: 'metadata' }); });
  assert.deepEqual(await client.readAccount(), { account: null, requiresOpenaiAuth: true });
  const session = await client.resumeThread('packed-native-thread');
  const submission = session.submitTurn({ input: [{ type: 'text', text: 'packed' }] });
  const ref = await submission.accepted;
  original.child.send({ kind: 'finish', ...ref, id: 'packed' });
  assert.deepEqual(await submission.completed, { ...ref, outcome: 'completed' });
} finally { client.close(); original.child.kill('SIGTERM'); }
const canonical = native();
const request = { tenantId: 'TEST-tenant', projectId: 'TEST-project', sessionId: 'packed-runtime-session', generation: 1, configRevision: 'TEST-config', requiredCapabilities: ['text', 'checkpoint'] };
const factory = createCodexDriverFactory({ capabilities: ['text', 'checkpoint'], async readCheckpoint() { return undefined; }, async resolveConfiguration() { return {
  binding: request, configRevision: request.configRevision, protocolRevision: 'TEST-native', accountBinding: 'TEST-account', trustedBinding: 'TEST-binding',
  transport: canonical.transport, initialize: { clientInfo: { name: 'packed-consumer', version: '0' } }, threadParams: {},
  limits: { queuedInputs: 1, inputBytes: 4096, outputBytes: 8192, outputEvents: 20, pendingInteractions: 1, timeoutMs: 2000 },
  async probe() { return true; }, async confirmStopped() { return false; }
}; } });
let driver: import('@agent-teams/provider-session-contracts').Session | undefined;
try {
  ({ driver } = await factory.open(request));
  const completed = (async () => { for await (const event of driver!.observe()) if (event.kind === 'result') return event; throw Error('missing terminal'); })();
  assert.deepEqual(await driver.submit({ inputId: 'input', operationRef: 'operation', content: 'packed' }), { ok: true, value: { inputId: 'input', operationRef: 'operation', delivery: 'client-consumed', providerAcceptance: 'unknown' } });
  canonical.child.send({ kind: 'finish', threadId: 'thread-1', turnId: 'turn-1', id: 'packed' });
  assert.deepEqual(await completed, { kind: 'result', outcome: 'succeeded', sessionRef: request.sessionId, inputId: 'input', operationRef: 'operation' });
  const checkpoint = driver.checkpoint(); assert(checkpoint.ok);
  assert.equal((checkpoint.value as Record<string, unknown>).nativeThreadId, 'thread-1');
} finally { await driver?.close(); canonical.child.kill('SIGTERM'); }
// Exercise the EXACT installed V2 Session SPI package across the packed boundary.
// A serialized future 2.1.5 profile must fail before a native probe or secret read.
let v2ProbeCalls = 0, v2CredentialReads = 0, v2CheckpointReads = 0;
const v2Config = (version: '2.0.21' | '2.1.5') => ({
  binding: { tenantId: request.tenantId, projectId: request.projectId,
    sessionId: request.sessionId, generation: request.generation },
  configRevision: request.configRevision,
  endpoint: 'http://127.0.0.1:19991',
  // Deliberately cast the untrusted serialized 2.1.5 value through the public
  // type to exercise the runtime security guard rather than TS assignability.
  version: version as '2.0.21',
  directory: process.cwd(), nativeSessionId: 'ses_PACKED001',
  trustedBinding: 'TEST-packed-host', accountBinding: 'TEST-packed-account',
  limits: { queuedInputs: 1, inputBytes: 4096, outputBytes: 8192,
    outputEvents: 20, pendingInteractions: 1, timeoutMs: 2000 },
  readPassword: () => { v2CredentialReads++; return 'TEST-unused'; },
  probe: async () => { v2ProbeCalls++; return true; },
  confirmStopped: async () => true,
});
const unsupportedV2 = createOpenCodeV2DriverFactory({
  capabilities: ['text', 'checkpoint'],
  async resolveConfiguration() { return v2Config('2.1.5'); },
  async readCheckpoint() { v2CheckpointReads++; return undefined; },
});
await assert.rejects(unsupportedV2.open(request), /opencode\\.driver\\.invalid-config/);
assert.equal(v2ProbeCalls, 0);
assert.equal(v2CredentialReads, 0);
assert.equal(v2CheckpointReads, 0);
// A captured V1 checkpoint can never silently become a V2 resume, even when
// the private V2 version is otherwise allowed.
const incompatibleResume = createOpenCodeV2DriverFactory({
  capabilities: ['text', 'checkpoint'],
  async resolveConfiguration() { return v2Config('2.0.21'); },
  async readCheckpoint() {
    v2CheckpointReads++;
    return { version: 1, engine: 'opencode-v1', nativeSessionId: 'ses_PACKED001' };
  },
});
await assert.rejects(incompatibleResume.open({ ...request, checkpointRef: 'TEST-v1-checkpoint' }),
  /opencode\\.driver\\.checkpoint-incompatible/);
assert.equal(v2CheckpointReads, 1);
assert.equal(v2ProbeCalls, 0);
assert.equal(v2CredentialReads, 0);
`)
  runConsumer(['exec', 'tsc', '--ignoreConfig', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2024', '--noEmit', '--strict', '--types', 'node', 'types.ts', 'lifecycle.ts'], sandbox)
  execFileSync(process.execPath, ['lifecycle.ts', resolve(root, 'tests/fixtures/codex-app-server.ts')], { cwd: sandbox, stdio: 'pipe', timeout: 10000 })
  const manifest = JSON.parse(await readFile(join(packageDir, 'package.json'), 'utf8'))
  assert.deepEqual(manifest.engines, { node: '>=24.21.0 <25 || >=26.11.1 <27' })
  assert.deepEqual(manifest.dependencies, { '@anthropic-ai/claude-agent-sdk': '0.3.305', zod: '4.6.7', '@anthropic-ai/sdk': '0.122.0', '@modelcontextprotocol/sdk': '1.32.0', '@agent-teams/provider-session-contracts': '0.0.0' })
  assert.equal(manifest.peerDependencies, undefined)
  const lock = await readFile(join(sandbox, 'pnpm-lock.yaml'), 'utf8')
  assert.ok(!lock.includes('link:'))
  if (process.env.AGENT_TEAMS_PROVIDER_PACK_TEST_RETAIN_DIR) {
    const destination = process.env.AGENT_TEAMS_PROVIDER_PACK_TEST_RETAIN_DIR
    // Retain exactly the two archives installed and tested by this consumer.
    // A separate repack could produce different bytes despite a green test.
    const provider = await retainCheckedArchive(archive, destination)
    const contracts = await retainCheckedArchive(contractArchive, destination)
    assert.notEqual(provider.archiveSha256, contracts.archiveSha256)
    console.log(JSON.stringify({ checkedProvider: provider, checkedSessionSPI: contracts }))
  }
})
