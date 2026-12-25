import type { ProviderFailureObserver, ProviderFailureReason } from '../../contracts/failure-reason.ts';

export function failureReasonFromStatus(status: unknown): ProviderFailureReason {
  switch (status) {
    // 403 also means region, policy or free-tier refusals, so alone it does not prove a bad key.
    case 401: return 'auth';
    case 402: case 429: return 'rate-limited';
    case 404: return 'model-unavailable';
    default: return 'provider-error';
  }
}

/**
 * How long a probe waits out native retries. Claude Code backs off from 0.5 s doubling and Codex waits for the network from about 8 s,
 * so this covers a short drop or burst limit; the user is waiting for an answer and can repeat the probe.
 */
const NATIVE_RETRY_LIMIT_MS = 10_000;

/** Tells after each native retry whether waiting longer is pointless. Decided only on a retry, so a recovered request is never cut. */
export function nativeRetryLimit(now: () => number = () => performance.now()): (reason: ProviderFailureReason, nextDelayMs?: number) => boolean {
  let since: number | undefined, refused = false;
  return (reason, nextDelayMs = 0) => {
    // The first refusal may be an expired token that the native client refreshes before its next attempt.
    const again = refused; refused = reason === 'auth';
    if (reason === 'auth') { return again; }
    if (reason === 'model-unavailable') { return true; }
    // Overload and server errors keep the native schedule and the probe deadline.
    if (reason === 'provider-error') { since = undefined; return false; }
    since ??= now();
    return now() - since + nextDelayMs >= NATIVE_RETRY_LIMIT_MS;
  };
}

/** Passive observation: a failing observer never changes the native outcome or its cleanup. */
export function reportFailureReason(observe: ProviderFailureObserver | undefined, reason: ProviderFailureReason): void {
  try { void Promise.resolve(observe?.(reason)).catch(() => {}); } catch { /* Observation only. */ }
}
