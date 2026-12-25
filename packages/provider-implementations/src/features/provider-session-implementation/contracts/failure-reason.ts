/**
 * Why a provider refused or never answered. Closed codes only: no provider text, URL, status or
 * identifier leaves the adapter. `rate-limited` also covers exhausted quota and billing.
 */
export type ProviderFailureReason = 'auth' | 'rate-limited' | 'network' | 'model-unavailable' | 'provider-error';
export type ProviderFailureObserver = (reason: ProviderFailureReason) => void;
