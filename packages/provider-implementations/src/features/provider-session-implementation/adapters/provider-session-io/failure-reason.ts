import type { ProviderFailureObserver, ProviderFailureReason } from '../../contracts/failure-reason.ts';

export function failureReasonFromStatus(status: unknown): ProviderFailureReason {
  switch (status) {
    case 401: case 403: return 'auth';
    case 402: case 429: return 'rate-limited';
    case 404: return 'model-unavailable';
    default: return 'provider-error';
  }
}

/** Passive observation: a failing observer never changes the native outcome or its cleanup. */
export function reportFailureReason(observe: ProviderFailureObserver | undefined, reason: ProviderFailureReason): void {
  try { void Promise.resolve(observe?.(reason)).catch(() => {}); } catch { /* Observation only. */ }
}
