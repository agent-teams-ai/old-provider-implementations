import { OpenCodeInputWindowCapture } from './input-window-capture.ts'
import { createHash, randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { setTimeout as delay } from 'node:timers/promises'
import type { CloseReceipt, Event, EventPayload, FailureCode, Input, InteractionReply, Reply, Session } from '@agent-teams/provider-session-contracts'
import { bounded, deferred, EventFeed } from '../provider-session-io/io.ts'
import type { DriverPermission, DriverProtocol, DriverSessionConfig, DriverTurn } from './driver-protocol.ts'
import { executionWasNotSubmitted } from './v2-failures.ts'
import { AttachmentFailure, inputFingerprint, prepareAttachments, snapshotInput, validCanonicalInput, validateAttachments } from '../provider-session-io/attachments.ts'

/**
 * driver-session.ts serializes provider inputs and preserves their original
 * native attribution through observation, interaction replies and session close.
 * The consumer owns durable outcomes; this adapter emits a terminal event only
 * after its protocol supplies the corresponding native proof. Process cleanup
 * alone therefore cannot convert an accepted input into a cancelled outcome.
 *
 * Close stops new admissions before interrupting an already handed-off original.
 * The existing observer retains that turn until it proves a terminal result or
 * exhausts the original-work close budget. Queued inputs stay known not sent,
 * uncertain outcomes remain unknown, and physical cleanup is confirmed separately
 * after original observation and protocol work have stopped.
 */

const closeFailureChannel = channel('agent-teams:opencode-v2:driver-close-failed')
const failure = (code: FailureCode, unsent = false) => ({ ok: false as const, code, ...(unsent ? { delivery: 'known-not-sent' as const } : {}) })
const handoff = (input: Input) => ({ ok: true as const, value: { inputId: input.inputId, operationRef: input.operationRef,
  delivery: 'client-consumed' as const, providerAcceptance: 'unknown' as const } })
type Pending = { capture?: OpenCodeInputWindowCapture; input: Input; nativeId: string; done: ReturnType<typeof deferred<ReturnType<typeof handoff> | ReturnType<typeof failure>>>; handed: boolean; preparing: boolean; interactionsRevoked: boolean; interactionAbort: AbortController; turn?: DriverTurn }
type Interaction = { permission: DriverPermission; owner: Pending; answering: boolean }

/**
 * OpenCodeDriverSession consumes one captured native session and serializes its
 * public input handoffs. The Runtime remains responsible for durable records,
 * authority and recovery. Observations carry each original input and operation
 * reference, including terminal facts published while Close has already blocked
 * new admissions. Concurrent Close callers share one operation and one receipt;
 * they cannot create additional native interruption requests or replace an
 * uncertain original with queued work.
 */
export class OpenCodeDriverSession implements Session {
  readonly sessionRef: string
  private readonly config: DriverSessionConfig
  private readonly abort = new AbortController()
  private readonly protocol: DriverProtocol
  private readonly feed: EventFeed<Event>
  private readonly queued: Pending[] = []
  private readonly interactions = new Map<string, Interaction>()
  private readonly settledInteractions = new Set<string>()
  private active: Pending | undefined
  // Closing blocks new public work while the original observer may still settle its captured input.
  private state: 'open' | 'closing' | 'unavailable' | 'closed' = 'open'
  private wakeup = deferred<void>()
  private readonly loop: Promise<void>
  private closing: Promise<CloseReceipt> | undefined
  private control: Promise<Reply<{ requested: true; terminal: 'unconfirmed' }>> | undefined
  private readonly replies = new Set<Promise<Reply<void>>>()
  private turnEvents = 0
  private turnBytes = 0
  private knownTerminal: Extract<Event, { kind: 'result' }> | undefined
  constructor(config: DriverSessionConfig, createProtocol: (signal: AbortSignal) => DriverProtocol) {
    this.config = config; this.sessionRef = config.binding.sessionId
    this.protocol = createProtocol(this.abort.signal)
    this.feed = new EventFeed(config.limits.outputEvents, config.limits.outputBytes)
    this.loop = this.run()
  }
  submit(supplied: Input) {
    if (!this.isOpen()) {return Promise.resolve(failure('unavailable', true))}
    let input: Input
    try { input = snapshotInput(supplied); validateAttachments(input, this.config.engine, this.config.attachmentModel, this.config.attachments) }
    catch (error) { return Promise.resolve(failure(error instanceof AttachmentFailure ? error.code : 'invalid-config', true)) }
    if (!validCanonicalInput(input, Math.min(this.config.limits.inputBytes, 256 * 1024))) {return Promise.resolve(failure('backpressure', true))}
    if (this.active?.input.inputId === input.inputId || this.active?.input.operationRef === input.operationRef
      || this.queued.some(item => item.input.inputId === input.inputId || item.input.operationRef === input.operationRef)) {return Promise.resolve(failure('stale', true))}
    if (this.queued.length >= this.config.limits.queuedInputs) {return Promise.resolve(failure('backpressure', true))}
    const nativeId = 'msg_' + createHash('sha256').update(JSON.stringify([this.config.trustedBinding,
      this.config.nativeSessionId, this.sessionRef, input.inputId, input.operationRef, ...((input.attachments?.length ?? 0) > 0 ? [inputFingerprint(input)] : [])])).digest('hex')
    const pending: Pending = { input, nativeId, done: deferred(), handed: false, preparing: (input.attachments?.length ?? 0) > 0, interactionsRevoked: false, interactionAbort: new AbortController() }
    this.queued.push(pending); this.wake(); return pending.done.promise
  }
  observe(): AsyncIterable<Event> { return this.feed }
  async checkReadiness(): Promise<Reply<void>> {
    if (!this.isOpen()) {return failure('unavailable')}
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.abort.signal])
    try {
      const ready = await bounded(this.config.probe(signal), this.config.limits.timeoutMs)
      if (!ready || signal.aborted || !this.isOpen()) {return failure('dependency-unavailable')}
      return { ok: true, value: undefined }
    } catch { return failure('dependency-unavailable') } finally { controller.abort() }
  }
  respondToInteraction(ref: string, reply: InteractionReply): Promise<Reply<void>> {
    const interaction = this.interactions.get(ref)
    if (!this.isOpen() || !interaction || interaction.owner !== this.active || interaction.owner.interactionsRevoked || interaction.answering || this.control) {return Promise.resolve(failure('stale'))}
    if (reply.kind !== 'permission' || !['allow', 'deny'].includes(reply.decision)) {return Promise.resolve(failure('unsupported'))}
    interaction.answering = true
    const work = this.answer(interaction, ref, reply.decision)
    this.replies.add(work)
    void work.finally(() => { this.replies.delete(work); this.wake() }).catch(() => {})
    return work
  }
  private async answer(interaction: Interaction, ref: string, decision: 'allow' | 'deny'): Promise<Reply<void>> {
    try {
      await this.protocol.replyPermission(interaction.permission.requestId, decision, interaction.owner.interactionAbort.signal)
      this.interactions.delete(ref); this.settledInteractions.add(ref)
      if (!this.isOpen() || this.active !== interaction.owner || interaction.owner.interactionsRevoked) {return failure('stale')}
      return { ok: true, value: undefined }
    } catch (error) {
      if (interaction.owner.interactionsRevoked && executionWasNotSubmitted(error)) {return failure('stale')}
      this.seal('unknown'); return failure('unknown')
    }
  }
  interrupt(operationRef: string): Promise<Reply<{ requested: true; terminal: 'unconfirmed' }>> {
    if (!this.isOpen() || !this.active || this.active.input.operationRef !== operationRef) {return Promise.resolve(failure('stale'))}
    if (this.active.preparing) {return Promise.resolve(failure('stale'))}
    if (this.control) {return this.control}
    const pending = this.active
    pending.interactionsRevoked = true; pending.interactionAbort.abort(); this.interactions.clear()
    const done = deferred<Reply<{ requested: true; terminal: 'unconfirmed' }>>(); this.control = done.promise
    void (async () => {
      try {
        if (!pending.turn) {throw new Error('unknown_native_handoff')}
        await pending.turn.interrupt()
        done.resolve({ ok: true, value: { requested: true, terminal: 'unconfirmed' } })
      } catch { this.seal('unknown'); done.resolve(failure('unknown')) }
      finally { this.control = undefined; this.wake() }
    })()
    return done.promise
  }
  checkpoint(): Reply<unknown> {
    if (!this.isOpen() || this.active || this.queued.length || this.control || this.replies.size || this.interactions.size) {return failure('unavailable')}
    return { ok: true, value: { version: 1, engine: this.config.engine, nativeSessionId: this.config.nativeSessionId,
      compatibility: this.config.compatibility } }
  }
  /**
   * close retires new admissions and settles only the captured handed-off input
   * before disposing this session. The first call owns the close operation;
   * subsequent calls observe the same receipt without issuing another interrupt.
   * A prior interrupt is reused, and queued inputs remain known not sent.
   *
   * Native terminal observation shares the existing original-work budget with
   * accepted controls and the observer loop. Failure to obtain that proof keeps
   * the input unknown. Physical cleanup still uses its separate original steps
   * and cannot supply an input outcome by itself.
   */
  close(): Promise<CloseReceipt> {
    if (this.closing) {return this.closing}
    const pending = this.active, interrupted = pending?.interactionsRevoked === true, control = this.control
    if (this.state === 'open') this.state = 'closing'
    // Close owns the captured original only; queued admissions cannot become a
    // second native input while the original terminal observation is settling.
    for (const item of this.queued.splice(0)) item.done.resolve(failure('unknown', true))
    if (pending) { pending.interactionsRevoked = true; pending.interactionAbort.abort() }
    this.interactions.clear()
    // No handed-off original can yield a terminal proof; preserve immediate
    // revocation for empty sessions and an uncertain queue callback still running.
    if (!pending?.handed || !pending.turn) {
      this.seal('unknown'); this.state = 'closed'; this.abort.abort(); this.wake()
    }
    this.closing = (async () => {
      let stage: 'original-work' | 'protocol-dispose' | 'confirm-stopped' = 'original-work'
      const observeFailure = (outcome: 'threw' | 'unconfirmed'): void => {
        try {
          if (!closeFailureChannel.hasSubscribers) return
          const engine = Object.getOwnPropertyDescriptor(this.config, 'engine')
          if (!engine || !('value' in engine) || engine.value !== 'opencode-v2') return
          const field = Object.getOwnPropertyDescriptor(this.config, 'trustedBinding')
          const trustedBinding: unknown = field && 'value' in field ? field.value : undefined
          if (typeof trustedBinding !== 'string' || !/^[a-f0-9]{64}$/.test(trustedBinding)) return
          closeFailureChannel.publish(Object.freeze({ stage, outcome, trustedBinding }))
        } catch { /* Passive producer diagnostics cannot replace the original close receipt. */ }
      }
      const deadline = Date.now() + this.config.limits.timeoutMs
      // remaining shares one original-work deadline across control settlement,
      // terminal observation and loop shutdown. Exhaustion fails closed instead
      // of restarting the allowance for the next awaited operation.
      const remaining = () => {
        const budget = deadline - Date.now()
        if (budget <= 0) throw new Error('original_close_deadline')
        return budget
      }
      try {
        try {
          await bounded(Promise.all([control, ...this.replies]), remaining())
          if (pending?.handed && pending.turn && this.canObserveOriginal(pending)) {
            // A previous public interrupt owns its one native mutation. Only a
            // previously uninterrupted original receives the close-owned interrupt.
            if (!interrupted && !this.knownTerminal) await bounded(pending.turn.interrupt(), remaining())
            while (this.canObserveOriginal(pending)) await bounded(this.wakeup.promise, remaining())
          }
        } catch {
          // Failed interruption supplies no input outcome. Revoke the observer
          // and still attempt ordinary cleanup within the remaining work budget.
        } finally {
          // Whether terminal proof arrived or not, stop observation before
          // physical cleanup; the seal preserves uncertainty instead of replaying.
          this.seal('unknown'); this.state = 'closed'; this.abort.abort(); this.wake()
        }
        await bounded(this.loop, remaining())
        stage = 'protocol-dispose'
        await bounded(this.protocol.dispose(), this.config.limits.timeoutMs)
        stage = 'confirm-stopped'
        const stopped = await bounded(this.config.confirmStopped(), this.config.limits.timeoutMs)
        if (!stopped) observeFailure('unconfirmed')
        return { logicallyClosed: true as const, cleanup: stopped ? 'confirmed' as const : 'unknown' as const }
      } catch { observeFailure('threw'); return { logicallyClosed: true as const, cleanup: 'unknown' as const } }
      finally { this.feed.end() }
    })()
    return this.closing
  }
  private async run(): Promise<void> {
    try {
      while (this.state !== 'closed') {
        if (!this.isOpen() || this.active || this.control || this.replies.size || this.queued.length === 0) { await this.wakeup.promise; continue }
        const ready = await this.checkReadiness()
        if (!ready.ok) { this.seal(ready.code); continue }
        if (!this.isOpen() || this.hasControl()) {continue}
        const pending = this.queued.shift(); if (!pending) {continue}
        this.active = pending; this.turnEvents = 0; this.turnBytes = 0; this.settledInteractions.clear()
        try {
          const attachments = await prepareAttachments(pending.input, { trustedBinding: this.config.trustedBinding, sessionRef: this.sessionRef, port: this.config.attachments, signal: pending.interactionAbort.signal, timeoutMs: this.config.limits.timeoutMs })
          if (!this.canSubmit(pending)) { pending.done.resolve(failure('stale', true)); continue }
          if (!await this.observeBefore(pending)) { pending.done.resolve(failure('stale', true)); continue }
          pending.preparing = false
          const turn = await this.protocol.queue(pending.nativeId, pending.input.content, attachments)
          if (!this.isOpen()) { pending.done.resolve(failure('unknown')); continue }
          pending.turn = turn; pending.nativeId = turn.nativeInputId; pending.handed = true; pending.done.resolve(handoff(pending.input))
          await this.poll(pending, turn)
        } catch (error) {
          if (this.rejectAttachments(error, pending)) { continue }
          pending.capture?.gap('transport')
          if (!pending.handed && executionWasNotSubmitted(error)) {
            pending.done.resolve(failure('dependency-unavailable', true)); this.active = undefined; this.seal('dependency-unavailable')
          } else { pending.done.resolve(failure('unknown')); this.seal('unknown') }
        }
      }
    } finally { this.feed.end() }
  }
  private async observeBefore(pending: Pending): Promise<boolean> {
    if (this.config.capture) {
      pending.preparing = true
      pending.capture = new OpenCodeInputWindowCapture({ identity: { sessionRef: this.sessionRef, windowRef: randomUUID(),
        inputId: pending.input.inputId, operationRef: pending.input.operationRef, nativeSessionId: this.config.nativeSessionId,
        ...(this.config.engine === 'opencode-v2' ? { dialect: 'v2' as const } : {}) },
        port: this.config.capture, abort: this.abort.signal, timeoutMs: this.config.limits.timeoutMs,
        maxItems: this.config.limits.outputEvents, maxBytes: this.config.limits.outputBytes })
      await pending.capture.before()
    }
    return this.canSubmit(pending)
  }
  private canSubmit(pending: Pending): boolean { return this.isOpen() && this.active === pending && !pending.interactionsRevoked && !this.hasControl() }
  private rejectAttachments(error: unknown, pending: Pending): boolean {
    if (!(error instanceof AttachmentFailure) || pending.handed) { return false }
    pending.done.resolve(failure(error.code, true)); pending.interactionAbort.abort()
    if (this.active === pending) { this.active = undefined } this.wake(); return true
  }
  /**
   * poll publishes native observations for the exact handed-off input until its
   * protocol proves a terminal outcome or its original turn deadline expires.
   * Close may retire admission while this observation remains active, so public
   * openness does not decide whether a captured terminal can still be recorded.
   * Terminal capture finishes before the result event, and releasing the active
   * original wakes a Close waiter without admitting another queued input.
   *
   * A read that throws seals the original as unknown. A protocol may instead
   * answer an empty snapshot when it could not confirm a cut: V1 does so for a
   * mismatched cut and for at most two consecutive GET-only cuts that ended in
   * the client's own request timeout. Such re-reads never repeat a native
   * mutation, and none starts after this unchanged turn deadline.
   */
  private async poll(pending: Pending, turn: DriverTurn): Promise<void> {
    const deadline = Date.now() + this.config.limits.timeoutMs
    while (this.canObserveOriginal(pending)) {
      if (Date.now() >= deadline) { this.seal('unknown'); return }
      const snapshot = await turn.read()
      if (!this.canObserveOriginal(pending)) {return}
      const terminalCode = snapshot.terminal === 'failed' && snapshot.terminalCode === 'unsupported' ? 'unsupported' as const : undefined
      this.knownTerminal = snapshot.terminal ? { kind: 'result', outcome: snapshot.terminal, sessionRef: this.sessionRef,
        inputId: pending.input.inputId, operationRef: pending.input.operationRef, ...(terminalCode ? { code: terminalCode } : {}) } : undefined
      for (const fact of snapshot.facts) {this.emit(fact, pending)}
      if (!this.canObserveOriginal(pending)) {return}
      if (snapshot.terminal) {
        pending.interactionsRevoked = true; pending.interactionAbort.abort()
        await pending.capture?.after(turn.nativeInputId, snapshot.terminal, snapshot.observations ?? [])
        if (!this.canObserveOriginal(pending)) {return}
        this.emit({ kind: 'result', outcome: snapshot.terminal, ...(terminalCode ? { code: terminalCode } : {}) }, pending)
        this.knownTerminal = undefined; this.interactions.clear(); if (this.active === pending) {this.active = undefined}
        // Terminal publication releases the close waiter; it never admits a
        // queued input because Close already retired the public admission state.
        this.wake()
        return
      }
      if (!this.control && !pending.interactionsRevoked) {this.admitPermissions(snapshot.permissions, pending)}
      await delay(this.protocol.pollIntervalMs, undefined, { signal: this.abort.signal })
    }
  }
  private admitPermissions(permissions: readonly DriverPermission[], owner: Pending): void {
    if (!this.isOpen() || this.active !== owner || owner.interactionsRevoked || this.control) {return}
    for (const permission of permissions) {
      const ref = owner.nativeId + ':' + permission.requestId
      if (this.interactions.has(ref) || this.settledInteractions.has(ref)) {continue}
      if (this.interactions.size >= this.config.limits.pendingInteractions) { this.seal('output-limit'); return }
      this.interactions.set(ref, { permission, owner, answering: false })
      this.emit({ kind: 'interaction', interactionRef: ref, request: { kind: 'permission', tool: permission.tool, input: permission.input } }, owner)
    }
  }
  private emit(fact: EventPayload, owner: Pending): void {
    this.turnEvents++; this.turnBytes += Buffer.byteLength(JSON.stringify(fact))
    const event: Event = structuredClone({ ...fact, sessionRef: this.sessionRef, inputId: owner.input.inputId, operationRef: owner.input.operationRef })
    if (this.turnEvents > this.config.limits.outputEvents || this.turnBytes > this.config.limits.outputBytes || !this.feed.push(event)) {
      this.seal('output-limit', event.kind === 'result' ? { ...event, code: 'output-limit' } : undefined)
    }
  }
  /**
   * seal retires the active original and queued submissions when observation can
   * no longer establish a safe continuation. It also accepts the closing state,
   * because a failed close-owned interrupt must retain the same uncertainty as
   * a failed public operation. A supplied terminal fact survives output limits;
   * otherwise an accepted original stays unknown, and queued originals remain
   * known not sent. The wakeup releases observers waiting for that disposition.
   */
  private seal(code: FailureCode, knownTerminal?: Extract<Event, { kind: 'result' }>): void {
    if (this.state !== 'open' && this.state !== 'closing') {return}
    this.state = 'unavailable'
    const pending = this.active; this.active = undefined
    if (pending) {
      pending.interactionsRevoked = true; pending.interactionAbort.abort()
      pending.capture?.gap(code === 'output-limit' ? 'limit' : 'transport')
      pending.done.resolve(failure(code, pending.preparing))
      this.feed.finishWith(pending.preparing ? { kind: 'diagnostic', code, sessionRef: this.sessionRef } : knownTerminal ?? (code === 'output-limit' && this.knownTerminal ? { ...this.knownTerminal, code } : undefined) ?? { kind: 'result', outcome: 'unknown', code, sessionRef: this.sessionRef,
        inputId: pending.input.inputId, operationRef: pending.input.operationRef })
    } else {this.feed.finishWith({ kind: 'diagnostic', code, sessionRef: this.sessionRef })}
    for (const item of this.queued.splice(0)) {item.done.resolve(failure(code, true))}
    this.interactions.clear(); this.wake()
  }
  /**
   * canObserveOriginal keeps only the captured input observable during Close.
   * Public methods still require the open admission state, so settling this
   * original never authorizes another submission or an interaction reply.
   */
  private canObserveOriginal(pending: Pending): boolean {
    return (this.state === 'open' || this.state === 'closing') && this.active === pending
  }
  private isOpen(): boolean { return this.state === 'open' }
  private hasControl(): boolean { return this.control !== undefined }
  private wake(): void { this.wakeup.resolve(); this.wakeup = deferred<void>() }
}
