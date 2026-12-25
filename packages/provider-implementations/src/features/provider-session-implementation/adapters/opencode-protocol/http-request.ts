import { readOpenCodeBoundedHttpResponse, type OpenCodeResponseKind } from './OpenCodeBoundedHttpResponse.ts'
import type { OpenCodeClientRequestContext } from './OpenCodeClientRequestContext.ts'
import { DEFAULT_REQUEST_TIMEOUT_MS } from './request-limits.ts'

/**
 * http-request.ts sends bounded OpenCode HTTP requests through the caller's fetch
 * implementation. Each request combines its endpoint timeout with any remaining
 * reconciliation budget and caller cancellation, keeping those same controls
 * until the response body has been read. A GET or HEAD is sent exactly once more
 * when fetch rejected before returning a response with a stale-socket error: a
 * pooled keep-alive connection the server had already closed takes the request,
 * for example after a blocked event loop outlived the native idle timeout. This is
 * the only automatic repeat for every OpenCode client, including the V1 custody
 * wire, and the repeat's own outcome is final (RFC 9110 section 9.2.2).
 *
 * Permission writes and other mutations remain single attempts because a missing
 * response does not prove their effect was absent. Body failures, invalid JSON,
 * HTTP failures, cancellation, and expired deadlines never enter that recovery
 * path. The repeat keeps the original timer, controller and caller budget.
 */
export type OpenCodeRequest = <T>(path: string, init?: RequestInit, timeoutMs?: number,
  maxItems?: number, responseKind?: OpenCodeResponseKind) => Promise<T>

/**
 * OpenCodeRequestTimeoutError is this client's own request deadline, raised when
 * the timer expires before the response body has been read. Each request uses
 * `min(endpoint timeout, remaining caller budget)`, so an exhausted caller budget
 * may raise it too, including the `0ms` form thrown before dispatch. An expired V1
 * wire `use()` deadline may instead surface as that wire's own `Error('deadline')`
 * or its transport failure, which are not this error. Caller cancellation,
 * transport, HTTP and body failures never produce it. The message text is
 * unchanged from the plain Error it replaces.
 */
export class OpenCodeRequestTimeoutError extends Error {
  readonly timeoutMs: number
  constructor(timeoutMs: number, path: string) {
    super(`OpenCode request timed out after ${timeoutMs}ms for ${path}`)
    this.name = 'OpenCodeRequestTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

/**
 * isOpenCodeRequestTimeout accepts only an error this client minted for its own
 * deadline. Matching message text, caller aborts and transport failures are refused.
 */
export function isOpenCodeRequestTimeout(error: unknown): error is OpenCodeRequestTimeoutError {
  return error instanceof OpenCodeRequestTimeoutError
}

/** Methods an automatic repeat may resend; fetch refuses a body on either. */
const REPEATABLE_METHODS = new Set(['GET', 'HEAD'])
/** Socket codes of a connection that broke before any response; refusals and timeouts are absent. */
const STALE_SOCKET_CODES = new Set(['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE'])
/** fetch nests the socket error up to twice; the V1 wire adds its transport failure. */
const STALE_SOCKET_CAUSE_DEPTH = 4

/**
 * isOpenCodeConnectionReset finds a stale-socket code on the error or its cause
 * chain. Node fetch reports the same failure as UND_ERR_SOCKET, ECONNRESET or
 * EPIPE depending on platform and timing. Callers may use this only for a send
 * that rejected before a response exists. It never authorizes mutation replay or
 * restarts a request deadline.
 */
export function isOpenCodeConnectionReset(error: unknown): boolean {
  let current = error
  for (let depth = 0; depth < STALE_SOCKET_CAUSE_DEPTH && current !== null && typeof current === 'object'; depth++) {
    const { code, cause } = current as { code?: unknown; cause?: unknown }
    if (typeof code === 'string' && STALE_SOCKET_CODES.has(code)) {return true}
    current = cause
  }
  return false
}

function resolveRequestTimeoutMs(
  endpointTimeoutMs: number,
  context: OpenCodeClientRequestContext,
): number {
  const remainingMs = context.remainingMs?.()
  if (remainingMs === undefined || remainingMs === Number.POSITIVE_INFINITY) {
    return endpointTimeoutMs
  }
  if (!Number.isFinite(remainingMs)) {
    return 0
  }
  return Math.max(0, Math.min(endpointTimeoutMs, Math.floor(remainingMs)))
}

function resolveAbortReason(signal: AbortSignal, fallback: Error): unknown {
  return signal.reason === undefined ? fallback : signal.reason
}

export function createOpenCodeRequest(baseUrl: string, context: OpenCodeClientRequestContext,
  fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>): OpenCodeRequest {
  return async <T>(
      path: string,
      init?: RequestInit,
      endpointTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
      maxItems?: number,
      responseKind: OpenCodeResponseKind = 'metadata',
    ): Promise<T> => {
      const contextAborted = () => context.signal?.aborted === true
      const timeoutMs = resolveRequestTimeoutMs(endpointTimeoutMs, context)
      const deadline = Date.now() + timeoutMs
      const timeoutError = new OpenCodeRequestTimeoutError(timeoutMs, path)
      if (timeoutMs <= 0) {throw timeoutError}
      if (contextAborted()) {
        throw resolveAbortReason(context.signal!, timeoutError)
      }

      const controller = new AbortController()
      const abortFromContext = () => {
        if (!controller.signal.aborted && context.signal) {
          controller.abort(resolveAbortReason(context.signal, timeoutError))
        }
      }
      context.signal?.addEventListener('abort', abortFromContext, { once: true })
      const timeout = setTimeout(() => {
        controller.abort(timeoutError)
      }, timeoutMs)

      try {
        const requestInit: RequestInit = {
          ...init,
          redirect: 'error',
          signal: controller.signal,
          headers: (() => { const headers = new Headers(init?.headers); if (!headers.has('content-type')) { headers.set('content-type', 'application/json') }; return headers })(),
        }
        const attempt = () => fetchImpl(baseUrl + path, requestInit)
        let response: Response
        try { response = await attempt() }
        catch (error) {
          // One repeat of a rejected pre-response read; its outcome is final and keeps the original timer and controller.
          if (!REPEATABLE_METHODS.has((init?.method ?? 'GET').toUpperCase()) || !isOpenCodeConnectionReset(error)
            || controller.signal.aborted || contextAborted() || Date.now() >= deadline
            || context.remainingMs && !(context.remainingMs() > 0)) { throw error }
          response = await attempt()
        }
        // Keep the timer and caller abort listener until the body is consumed.
        try {
          controller.signal.throwIfAborted()
          if (context.remainingMs && context.remainingMs() <= 0) {throw timeoutError}
        } catch (error) { void response.body?.cancel().catch(() => {}); throw error }
        const result = await readOpenCodeBoundedHttpResponse(response, controller.signal, maxItems ?? 256, context.remainingMs, responseKind) as T
        controller.signal.throwIfAborted()
        return result
      } catch (error) {
        if (contextAborted()) {
          throw resolveAbortReason(context.signal!, timeoutError)
        }
        if (controller.signal.aborted) {
          throw resolveAbortReason(controller.signal, timeoutError)
        }
        throw error
      } finally {
        clearTimeout(timeout)
        context.signal?.removeEventListener('abort', abortFromContext)
      }
    }

}
