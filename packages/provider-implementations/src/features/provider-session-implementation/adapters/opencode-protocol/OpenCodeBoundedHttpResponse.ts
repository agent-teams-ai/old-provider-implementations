const MiB = 1024 * 1024
export class OpenCodeV1ReadUnavailableError extends Error {}
const MAX_DEPTH = 32
export type OpenCodeResponseKind = 'metadata' | 'catalog' | 'transcript'
/**
 * Hard memory ceilings per response kind; every JSON response is read against exactly one.
 * - metadata: small control and session objects.
 * - catalog: `/provider` returns the whole provider directory, not only connected providers.
 *   OpenCode 1.19.4 with the models.dev cache of 2026-12 answered 8.2 MB, 978 529 JSON
 *   tokens and depth 9 for 327 providers and 9 853 models. The ceiling keeps about 4x headroom.
 * - transcript: JSON tokens each consume at least one byte, so the byte budget bounds tokens.
 */
const RESPONSE_BUDGETS: Readonly<Record<OpenCodeResponseKind, { readonly bytes: number, readonly tokens: number }>> = {
  metadata: { bytes: MiB, tokens: 16_384 },
  catalog: { bytes: 32 * MiB, tokens: 4 * MiB },
  transcript: { bytes: 32 * MiB, tokens: 32 * MiB },
}
/** Bound consumed bytes and JSON complexity BEFORE parsing, including chunked lists. */
export async function readOpenCodeBoundedHttpResponse(response: Response, signal: AbortSignal, maxItems: number, remainingMs?: () => number, kind: OpenCodeResponseKind = 'metadata'): Promise<unknown> {
  const { bytes: maxBytes, tokens: maxTokens } = RESPONSE_BUDGETS[response.ok ? kind : 'metadata']
  const cancelBody = () => { void response.body?.cancel().catch(() => {}) }
  let deadlineExpired = false
  const check = () => { signal.throwIfAborted(); if (deadlineExpired || remainingMs && remainingMs() <= 0) {throw new OpenCodeV1ReadUnavailableError('V1 terminal operation deadline expired')} }
  try { check() } catch (error) { cancelBody(); throw error }
  const declared = Number(response.headers.get('content-length'))
  if (!response.ok || declared > maxBytes) {
    cancelBody()
    if (!response.ok) {throw new Error(`OpenCode request failed (${response.status} ${response.statusText})`)}
    throw new OpenCodeV1ReadUnavailableError('V1 terminal body byte budget exceeded')
  }
  const reader = response.body?.getReader()
  if (!reader) {return undefined}
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  const remaining = remainingMs?.()
  const deadline = remaining !== undefined && Number.isFinite(remaining)
    ? setTimeout(() => { deadlineExpired = true; cancel() }, Math.max(0, remaining)) : undefined
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = '', bytes = 0, depth = 0, tokens = 0, items = 0
  let quoted = false, escaped = false, primitive = false, topValue = true
  const scanStringCharacter = (char: string): boolean => {
    if (!quoted) { return false }
    if (escaped) { escaped = false }
    else if (char === '\\') { escaped = true }
    else if (char === '"') { quoted = false }
    return true
  }
  const enforceScanBudget = () => { if (depth > MAX_DEPTH || tokens > maxTokens) { throw new Error('V1 terminal JSON depth/token budget exceeded') } }
  const scan = (chunk: string) => {
    for (const char of chunk) {
      if (scanStringCharacter(char)) { continue }
      if (/\s/.test(char)) {continue}
      if (depth === 1 && topValue && char !== ']' && char !== ',') {
        topValue = false
        if (++items > maxItems) {throw new Error('V1 terminal list count budget exceeded')}
      }
      if (char === '"') { quoted = true; tokens++; primitive = false }
      else if (char === '{' || char === '[') { depth++; tokens++; primitive = false }
      else if (char === '}' || char === ']') { depth--; primitive = false }
      else if (char === ',' || char === ':') { primitive = false; if (depth === 1 && char === ',') {topValue = true} }
      else if (!primitive) { primitive = true; tokens++ }
      enforceScanBudget()
    }
  }
  try {
    for (;;) {
      check()
      const chunk = await reader.read()
      check()
      if (chunk.done) {break}
      bytes += chunk.value.byteLength
      if (bytes > maxBytes) {throw new OpenCodeV1ReadUnavailableError('V1 terminal body byte budget exceeded')}
      const decoded = decoder.decode(chunk.value, { stream: true })
      scan(decoded)
      text += decoded
    }
    const last = decoder.decode()
    scan(last)
    text += last
    check()
    const value: unknown = text.trim() ? JSON.parse(text) : undefined
    check()
    return value
  } catch (error) { cancel(); throw error }
  finally { clearTimeout(deadline); signal.removeEventListener('abort', cancel); reader.releaseLock() }
}
