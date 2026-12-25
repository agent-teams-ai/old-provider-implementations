import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { nativeManagementConfiguration } from './native-management-config.ts';
import type { ClaudeNativeManagementConfig } from './native-management-config.ts';
import { nativeRetryLimit, reportFailureReason } from '../provider-session-io/failure-reason.ts';
import type { ProviderFailureObserver, ProviderFailureReason } from '../../contracts/failure-reason.ts';
import type { ModelInfo, Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

export type ClaudeModelProbeConfig = ClaudeNativeManagementConfig & {
  model: string;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  context?: 'model-default' | 'one-million';
  /** Caller rechecks the original authority immediately before the only SDK input. */
  canSubmit: () => boolean;
  /** At most once, after cleanup, when the probe did not succeed and the native API reported why. */
  observeFailure?: ProviderFailureObserver;
  /** Passive finite diagnostic only; never receives native payloads or changes the outcome. */
  observeRefusal?: (reason: 'eof' | 'initialization-invalid' | 'assistant-invalid' | 'result-invalid' | 'forbidden-event' | 'authority-lost'
    | 'assistant-before-init' | 'assistant-session' | 'assistant-parent' | 'assistant-model' | 'assistant-content' | 'assistant-content-block'
    | 'assistant-api-authentication_failed' | 'assistant-api-billing_error' | 'assistant-api-rate_limit' | 'assistant-api-invalid_request' | 'assistant-api-server_error' | 'assistant-api-unknown') => void;
};
export type ClaudeModelProbeBoundary = {
  query(input: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): AsyncIterable<unknown> & Pick<Query, 'supportedModels' | 'close'>;
};
const configuration = nativeManagementConfiguration.safeExtend({
  model: z.string().min(1).max(256).refine(value => !/[\0\r\n]/u.test(value)),
  effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional(),
  context: z.enum(['model-default', 'one-million']).optional(),
  canSubmit: z.custom<() => boolean>(value => typeof value === 'function'),
  observeFailure: z.custom<ProviderFailureObserver>(value => typeof value === 'function').optional(),
  observeRefusal: z.custom<NonNullable<ClaudeModelProbeConfig['observeRefusal']>>(value => typeof value === 'function').optional(),
});
const record = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const disallowedTypes = new Set<unknown>(['tool_progress', 'tool_use_summary', 'auth_status']);

function expectedModel(rows: ModelInfo[], selected: string, effort?: ClaudeModelProbeConfig['effort']): string {
  if (!Array.isArray(rows) || rows.length > 256) { throw new Error('claude.probe.invalid-response'); }
  const base = selected.endsWith('[1m]') ? selected.slice(0, -4) : selected;
  const matches = rows.filter(row => record(row).value === base);
  if (matches.length > 1) { throw new Error('claude.probe.invalid-response'); }
  const resolved = matches[0]?.resolvedModel ?? base;
  const capabilities = matches.length ? matches : rows.filter(row => record(row).resolvedModel === base);
  if (effort !== undefined && (!capabilities.length || capabilities.some(row => row.supportedEffortLevels?.includes(effort) !== true))) {
    throw new Error('claude.probe.invalid-response');
  }
  if (typeof resolved !== 'string' || !resolved || resolved.length > 256 || /[\0\r\n]/u.test(resolved)) { throw new Error('claude.probe.invalid-response'); }
  return resolved;
}

function assistantText(value: Record<string, unknown>, expected: string, session: string): boolean | undefined {
  const message = record(value.message);
  if (value.session_id !== session || value.parent_tool_use_id !== null || message.model !== expected || !Array.isArray(message.content)) { return undefined; }
  let text = false;
  for (const item of message.content) {
    const part = record(item);
    if (part.type === 'text' && typeof part.text === 'string') { text ||= part.text.trim().length > 0; }
    else if (part.type !== 'thinking' && part.type !== 'redacted_thinking') { return undefined; }
  }
  return text;
}
/** The SDK keys one-million usage as `<model>[1m]`; any other extra or missing key stays a refusal. */
function usageKey(usage: Record<string, unknown>, expected: string, oneMillion: boolean): string | undefined {
  if (Object.hasOwn(usage, expected)) return expected;
  const suffixed = `${expected}[1m]`;
  return oneMillion && Object.hasOwn(usage, suffixed) ? suffixed : undefined;
}

/** The SDK's closed error code on this probe's own main thread; connection retries have no HTTP status. */
function apiFailure(value: Record<string, unknown>, session: string): ProviderFailureReason | undefined {
  if (value.session_id !== session) { return undefined; }
  const retry = value.type === 'system' && value.subtype === 'api_retry';
  if (!retry && (value.type !== 'assistant' || value.parent_tool_use_id !== null || value.error === undefined)) { return undefined; }
  if (retry && value.error_status === null) { return 'network'; }
  switch (value.error) {
    // Claude Code uses this code for every 403 too, including region and policy refusals.
    case 'authentication_failed': return (retry ? value.error_status : value.api_error_status) === 403 ? 'provider-error' : 'auth';
    case 'oauth_org_not_allowed': case 'account_on_hold': case 'verification_required':
    case 'cloud_credential_error': return 'auth';
    case 'rate_limit': case 'billing_error': return 'rate-limited';
    case 'model_not_found': return 'model-unavailable';
    default: return 'provider-error';
  }
}

/** Finite failed predicates only; no native identifiers, text or content. */
function observeAssistantRefusal(value: Record<string, unknown>, expected: string, session: string,
  initialized: boolean, refuse: (reason: Parameters<NonNullable<ClaudeModelProbeConfig['observeRefusal']>>[0]) => false): void {
  const message = record(value.message);
  if (!initialized) { refuse('assistant-before-init'); }
  if (value.session_id !== session) { refuse('assistant-session'); }
  if (value.parent_tool_use_id !== null) { refuse('assistant-parent'); }
  if (value.error !== undefined || value.isApiErrorMessage === true) {
    switch (value.error) {
      case 'authentication_failed': refuse('assistant-api-authentication_failed'); break;
      case 'billing_error': refuse('assistant-api-billing_error'); break;
      case 'rate_limit': refuse('assistant-api-rate_limit'); break;
      case 'invalid_request': refuse('assistant-api-invalid_request'); break;
      case 'server_error': refuse('assistant-api-server_error'); break;
      default: refuse('assistant-api-unknown');
    }
  }
  if (message.model !== expected) { refuse('assistant-model'); }
  if (!Array.isArray(message.content)) { refuse('assistant-content'); }
  else if (message.content.some(item => {
    const part = record(item);
    return !(part.type === 'text' && typeof part.text === 'string') &&
      part.type !== 'thinking' && part.type !== 'redacted_thinking';
  })) { refuse('assistant-content-block'); }
}
function successfulResult(value: Record<string, unknown>, expected: string, session: string, oneMillion: boolean): boolean {
  const usage = record(value.modelUsage);
  const key = usageKey(usage, expected, oneMillion);
  const modelUsage = record(key === undefined ? undefined : usage[key]);
  return value.session_id === session && value.subtype === 'success' && value.is_error === false &&
    Object.keys(usage).length === 1 && key !== undefined &&
    typeof modelUsage.outputTokens === 'number' && Number.isSafeInteger(modelUsage.outputTokens) && modelUsage.outputTokens > 0 &&
    (!oneMillion || (typeof modelUsage.contextWindow === 'number' && modelUsage.contextWindow >= 1000000));
}

/** Requires actual main-thread text and terminal usage of exactly the selected native model. */
async function consume(native: AsyncIterable<unknown>, expected: string, session: string, oneMillion: boolean,
  refuse: (reason: Parameters<NonNullable<ClaudeModelProbeConfig['observeRefusal']>>[0]) => false,
  observe: (reason: ProviderFailureReason, retry: boolean) => void): Promise<boolean> {
  const hopeless = nativeRetryLimit();
  let text = false;
  let initialized = false;
  let bytes = 0;
  let events = 0;
  // Query.return() closes SDK input. Leave teardown to finally after owned cleanup.
  const iterator = native[Symbol.asyncIterator]();
  for (;;) {
    const next = await iterator.next();
    if (next.done === true) { return refuse('eof'); }
    const raw = next.value;
    bytes += Buffer.byteLength(serialized(raw)); events++;
    if (bytes > 512 * 1024 || events > 256) { throw new Error('claude.probe.output-limit'); }
    const value = record(raw), failure = apiFailure(value, session);
    if (failure !== undefined) {
      const retry = value.type === 'system';
      observe(failure, retry);
      if (retry && hopeless(failure, typeof value.retry_delay_ms === 'number' ? value.retry_delay_ms : 0)) { return false; }
    }
    if (value.type === 'system' && value.subtype === 'init') {
      if (value.session_id !== session || value.permissionMode !== 'dontAsk' || !Array.isArray(value.tools) || value.tools.length) { return refuse('initialization-invalid'); }
      initialized = true;
    } else if (value.type === 'assistant') {
      const assistant = assistantText(value, expected, session);
      if (!initialized || assistant === undefined) {
        observeAssistantRefusal(value, expected, session, initialized, refuse);
        return refuse('assistant-invalid');
      }
      text ||= assistant;
    } else if (value.type === 'result') {
      return (initialized && text && successfulResult(value, expected, session, oneMillion)) || refuse('result-invalid');
    } else if (disallowedTypes.has(value.type)) { return refuse('forbidden-event'); }
  }
}

function signalAborted(signal: AbortSignal | undefined): boolean { return signal?.aborted === true; }
function serialized(value: unknown): string {
  const json: unknown = JSON.stringify(value);
  return typeof json === 'string' ? json : '';
}
function probeFailure(error: unknown): Error {
  const code = error instanceof Error && ['claude.probe.timeout', 'claude.probe.cancelled', 'claude.probe.invalid-response', 'claude.probe.output-limit'].includes(error.message) ? error.message : 'claude.probe.unavailable';
  return new Error(code);
}

/** One explicit no-tool input; no retries, product state, checkpoint or persisted conversation. */
export async function probeClaudeModel(selected: ClaudeModelProbeConfig, signal?: AbortSignal, sdk: ClaudeModelProbeBoundary = { query }): Promise<boolean> {
  const parsed = configuration.safeParse(selected);
  if (!parsed.success) { throw new Error('claude.probe.invalid-config'); }
  if (signal?.aborted === true) { throw new Error('claude.probe.cancelled'); }
  const captured = parsed.data;
  const refuse = (reason: Parameters<NonNullable<ClaudeModelProbeConfig['observeRefusal']>>[0]): false => {
    try { void Promise.resolve(captured.observeRefusal?.(reason)).catch(() => {}); }
    catch { /* A diagnostic observer cannot change the probe or original cleanup. */ }
    return false;
  };
  const abortController = new AbortController();
  const session = randomUUID();
  let inputSealed = false;
  // A timeout can seal input while native metadata or the generator is awaiting.
  const sealed = (): boolean => inputSealed;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  let releaseInput!: () => void;
  const held = new Promise<void>(resolve => { releaseInput = resolve; });
  const prompt = (async function* (): AsyncGenerator<SDKUserMessage> {
    await ready;
    if (!sealed() && !abortController.signal.aborted && signal?.aborted !== true && captured.canSubmit()) {
      yield { type: 'user', uuid: randomUUID(), session_id: session, parent_tool_use_id: null,
        message: { role: 'user', content: 'Reply only OK. Do not use tools, access files or run commands.' } };
    }
    await held;
  })();
  let native: ReturnType<ClaudeModelProbeBoundary['query']> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  let result = false;
  let failed: Error | undefined;
  let aborted = false;
  // A generic final error keeps the more specific cause of the native retry before it.
  let nativeFailure: ProviderFailureReason | undefined;
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => { reject(new Error('claude.probe.cancelled')); };
      signal?.addEventListener('abort', cancel, { once: true });
    });
    const timeout = new Promise<never>((_resolve, reject) => { timer = setTimeout(() => { reject(new Error('claude.probe.timeout')); }, captured.timeoutMs); });
    native = sdk.query({ prompt, options: {
      cwd: captured.cwd, pathToClaudeCodeExecutable: captured.executablePath,
      env: { ...captured.environment }, settingSources: [...(captured.settingSources ?? [])],
      model: captured.model, sessionId: session, tools: [], allowedTools: [], mcpServers: {}, strictMcpConfig: true,
      ...(captured.effort === undefined ? {} : { effort: captured.effort }),
      ...(captured.context === 'one-million' ? { betas: ['context-1m-2025-08-07' as const] } : {}),
      settings: { disableAllHooks: true }, persistSession: false, permissionMode: 'dontAsk',
      maxTurns: 1, abortController,
      canUseTool: async () => ({ behavior: 'deny', message: 'Tools are disabled for model connection tests.' }),
      spawnClaudeCodeProcess: request => captured.launch({ ...request, env: { ...captured.environment } }),
    } });
    const read = (async (active: NonNullable<typeof native>) => {
      const expected = expectedModel(await active.supportedModels(), captured.model, captured.effort);
      if (sealed() || signal?.aborted === true || abortController.signal.aborted || !captured.canSubmit()) { throw new Error('claude.probe.cancelled'); }
      release();
      return consume(active, expected, session, captured.context === 'one-million' || captured.model.endsWith('[1m]'), refuse,
        (reason, retry) => { if (retry || nativeFailure === undefined || reason !== 'provider-error') { nativeFailure = reason; } });
    })(native);
    result = await Promise.race([read, timeout, cancelled]);
    if (signalAborted(signal) || !captured.canSubmit()) { result = refuse('authority-lost'); }
  } catch (error) {
    failed = probeFailure(error);
  } finally {
    // Host cleanup may abort this same signal; only an earlier abort is the caller's cancellation.
    aborted = signalAborted(signal);
    // Seal new input independently: SDK abort/EOF must remain behind original owner cleanup.
    inputSealed = true;
    if (timer !== undefined) { clearTimeout(timer); }
    if (cancel) { signal?.removeEventListener('abort', cancel); }
    try {
      const confirmed: unknown = await captured.confirmStopped();
      if (confirmed !== true) { failed = new Error('claude.probe.cleanup-unconfirmed'); }
    } catch { failed = new Error('claude.probe.cleanup-unconfirmed'); }
    abortController.abort(); release(); releaseInput();
    try { native?.close(); } catch { failed = new Error('claude.probe.cleanup-unconfirmed'); }
  }
  if (!result && nativeFailure !== undefined && !aborted) { reportFailureReason(captured.observeFailure, nativeFailure); }
  if (failed) { throw failed; }
  return result;
}
