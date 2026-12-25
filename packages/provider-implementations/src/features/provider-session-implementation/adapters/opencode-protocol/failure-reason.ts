import { failureReasonFromStatus } from '../provider-session-io/failure-reason.ts'
import type { ProviderFailureReason } from '../../contracts/failure-reason.ts'
import { record } from './v2-projection-helpers.ts'

/**
 * Native error to a closed reason, by exact type and status only. V2 uses `type`/`status`
 * (2.1.4 toSessionError); V1 assistant errors use `name`/`data.statusCode`.
 */
export function openCodeFailureReason(value: unknown): ProviderFailureReason {
  const error = record(value)
  switch (error?.type ?? error?.name) {
    // V2 reports 401 and 403 with the same type.
    case 'provider.auth': return error?.status === 403 ? 'provider-error' : 'auth'
    case 'ProviderAuthError': return 'auth'
    case 'provider.rate-limit': case 'provider.quota': case 'provider.free-limit': return 'rate-limited'
    case 'provider.transport': case 'provider.timeout': return 'network'
    case 'provider.no-route': return 'model-unavailable'
    case 'provider.invalid-request': return failureReasonFromStatus(error?.status)
    case 'APIError': {
      const data = record(error?.data)
      // Without a status V1 also reports errors from inside a response stream; those carry its body.
      return data?.statusCode === undefined && data?.responseBody === undefined && data?.isRetryable === true
        ? 'network' : failureReasonFromStatus(data?.statusCode)
    }
    default: return 'provider-error'
  }
}
