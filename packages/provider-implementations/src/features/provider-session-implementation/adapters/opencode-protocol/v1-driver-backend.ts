import { createHash } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
import type { DriverProtocol } from './driver-protocol.ts'
import type { OpenCodeV1DriverConfig } from './v1-driver-config.ts'
import { isOpenCodeRequestTimeout } from './http-request.ts'
import { buildOpenCodeRuntimePromptMessageId, getGreatestOpenCodePromptOrderingMessageId } from './OpenCodeMessageIds.ts'
import { createV1DriverWire, v1NotSubmitted } from './v1-driver-wire.ts'
import { readV1Window } from './v1-native-read.ts'
import { readV1DriverCut, verifyV1Session } from './v1-driver-cut.ts'
import { createV1DriverOutput } from './v1-driver-output.ts'
import { assertSerializedAttachments } from '../provider-session-io/attachments.ts'

/**
 * MAX_OBSERVATION_READ_TIMEOUTS bounds consecutive turn observations that end in
 * the client's own request timeout. Each such observation is a GET-only cut with
 * no native effect, so the observer may read it again on its next tick instead of
 * retiring the session. Two cover a transient Host event-loop stall that spans
 * adjacent ticks; the third consecutive timeout still leaves the input unknown,
 * so a hung native server costs at most two more endpoint budgets before failing.
 * The observer's original turn deadline is unchanged and bounds every re-read.
 */
const MAX_OBSERVATION_READ_TIMEOUTS = 2
const toleratedReadChannel = channel('agent-teams:opencode-v1:observation-read-tolerated')

/** Passive counts and a binding digest only; never native text, paths or error messages. */
function publishToleratedRead(config: OpenCodeV1DriverConfig, consecutiveTimeouts: number, timeoutMs: number): void {
  try {
    if (!toleratedReadChannel.hasSubscribers) {return}
    toleratedReadChannel.publish(Object.freeze({ bindingDigest: createHash('sha256').update(config.trustedBinding).digest('hex'),
      generation: config.binding.generation, consecutiveTimeouts, maxTolerated: MAX_OBSERVATION_READ_TIMEOUTS, timeoutMs }))
  } catch { /* Passive diagnostics cannot replace the tolerated observation. */ }
}

export function createV1DriverBackend(config: OpenCodeV1DriverConfig, signal: AbortSignal): DriverProtocol {
  const wire = createV1DriverWire(config, signal)
  const turns = new Map<string, { id: string; text: string }>()
  return {
    pollIntervalMs: 100,
    dispose: () => wire.dispose(),
    async replyPermission(requestId, decision, revoked) {
      const owner = turns.get(requestId)
      if (!owner) {throw v1NotSubmitted('stale_native_permission')}
      await wire.use(async (client, questions) => {
        try {
          const cut = await readV1DriverCut(client, questions, config, owner.id, owner.text)
          if (cut?.permissions.some(value => value.requestId === requestId) !== true) {throw new Error('stale')}
          revoked.throwIfAborted()
        } catch { throw v1NotSubmitted('native_permission_preflight') }
        await client.answerPermission({ requestId, sessionId: config.nativeSessionId, decision: decision === 'allow' ? 'allow' : 'reject' })
        turns.delete(requestId)
      }, revoked)
    },
    async queue(operationKey, text, attachments = []) {
      turns.clear()
      const parts = [{ type: 'text', text }, ...attachments.map(item => ({ type: 'file', mime: item.reference.mimeType,
        url: 'data:' + item.reference.mimeType + ';base64,' + Buffer.from(item.bytes).toString('base64'), filename: item.reference.artifactId }))]
      assertSerializedAttachments(parts)
      const nativeInputID = await wire.use(async client => {
        let id: string
        try {
          await verifyV1Session(client, config)
          const messages = await readV1Window(client, config.nativeSessionId)
          // Retain donor's exclusion of old random128-bit msg_0... IDs from ascending ordering.
          const greatest = getGreatestOpenCodePromptOrderingMessageId(messages.map(value => String(value.info.id)).filter(value => !/^msg_0[0-9a-f]{31}$/.test(value)))
          id = ''
          for (let attempt = 0; attempt < 16; attempt++) {
            const candidate = buildOpenCodeRuntimePromptMessageId({ randomSuffix: operationKey.slice(-14) })
            if (greatest === null || candidate > greatest) { id = candidate; break }
            await delay(1, undefined, { signal })
          }
          if (!id) {throw new Error('unqualified_native_id_order')}
        } catch { throw v1NotSubmitted('native_preflight') }
        await client.promptSessionAsync(config.nativeSessionId, { messageID: id, model: config.model,
          ...(config.agent !== undefined && config.agent.length > 0 ? { agent: config.agent } : {}), ...(config.variant !== undefined && config.variant.length > 0 ? { variant: config.variant } : {}), parts })
        return id
      })
      const output = createV1DriverOutput()
      let consecutiveReadTimeouts = 0
      return {
        nativeInputId: nativeInputID,
        async read() {
          let cut: Awaited<ReturnType<typeof readV1DriverCut>>
          try { cut = await wire.use((client, questions) => readV1DriverCut(client, questions, config, nativeInputID, text)) }
          catch (error) {
            // Only this client's own deadline on the GET-only observation cut is
            // tolerated, as an unconfirmed cut. Resets, transport failures, the
            // wire's own `use()` deadline and lifetime cancellation keep failing
            // the turn as before.
            if (!isOpenCodeRequestTimeout(error) || signal.aborted || ++consecutiveReadTimeouts > MAX_OBSERVATION_READ_TIMEOUTS) {throw error}
            publishToleratedRead(config, consecutiveReadTimeouts, error.timeoutMs)
            return { facts: [], permissions: [] }
          }
          consecutiveReadTimeouts = 0
          if (!cut) {return { facts: [], permissions: [] }}
          for (const permission of cut.permissions) {turns.set(permission.requestId, { id: nativeInputID, text })}
          return { facts: output(cut), terminal: cut.terminal, ...(cut.terminalCode ? { terminalCode: cut.terminalCode } : {}), permissions: cut.permissions,
            ...(config.capture ? { observations: cut.messages.flatMap(message => message.toolCalls.flatMap(tool =>
              typeof message.id === 'string' && message.id.length > 0 && typeof tool.partId === 'string' && tool.partId.length > 0
                && typeof tool.callId === 'string' && tool.callId.length > 0 && typeof tool.toolName === 'string' && tool.toolName.length > 0 ? [{ messageId: message.id, partId: tool.partId,
                callId: tool.callId, tool: tool.toolName, status: tool.status, input: tool.input, metadata: tool.metadata ?? null,
                startedAt: tool.startedAt, completedAt: tool.completedAt }] : [])) } : {}) }
        },
        async interrupt() {
          turns.clear()
          await wire.use(async (client, questions) => {
            const cut = await readV1DriverCut(client, questions, config, nativeInputID, text)
            if (!cut) {throw new Error('unknown_native_turn')}
            if (!cut.terminal && typeof await client.abortSession(config.nativeSessionId) !== 'boolean') {throw new Error('invalid_native_abort_receipt')}
          })
        },
      }
    },
  }
}
