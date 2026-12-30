import { executionAssert } from './v2-failures.ts'
import { record } from './v2-projection-helpers.ts'

export interface OpenCodeV2NativeCatalog {
  provider: { id: string; name: string; activation: 'auto' | 'enabled' | 'disabled'; integrationId?: string } | null
  defaultModel: { providerId: string; modelId: string } | null
  models: { id: string; name: string; enabled: boolean; contextTokens: number | null;
    outputTokens: number | null; supportsTools: boolean; inputModalities: readonly string[];
    variants: readonly string[]; free: boolean | null }[]
}
export function catalogText(value: unknown): string {
  executionAssert(typeof value === 'string' && value.length > 0 && value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value),
    'invalid_native_catalog')
  return value
}
const text = catalogText
const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null

/** Unknown or malformed pricing cannot establish that a model is free. */
function freeModel(cost: unknown): boolean | null {
  if (!Array.isArray(cost) || cost.length === 0 || cost.length > 256) return null
  const prices: number[] = []
  for (const raw of cost) {
    const tier = record(raw), cache = record(tier?.cache)
    const values = [tier?.input, tier?.output, cache?.read, cache?.write]
    if (!values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)) return null
    prices.push(...values as number[])
  }
  return prices.every(value => value === 0)
}

export async function readOpenCodeV2CatalogData(
  fetcher: (url: string) => Promise<Response>, endpoint: string, directory: string,
) {
  const query = new URLSearchParams({ 'location[directory]': directory })
  const read = async (route: string) => {
    const value = record(await (await fetcher(endpoint + route + '?' + query)).json() as unknown)
    executionAssert(value !== null && record(value.location)?.directory === directory, 'native_catalog_binding_mismatch')
    return value.data
  }
  // Native model reads await plugin activation; provider reads return the current snapshot.
  // Capture providers after that barrier, sharing the original owner deadline and custody lease.
  const models = await read('/api/model'), providers = await read('/api/provider'), selected = await read('/api/model/default')
  executionAssert(Array.isArray(providers) && providers.length <= 1024 &&
    Array.isArray(models) && models.length <= 4096, 'invalid_native_catalog')
  const nativeDefault = selected == null ? null : record(selected)
  executionAssert(selected == null || nativeDefault !== null, 'invalid_native_catalog')
  const defaultModel = nativeDefault ? { providerId: text(nativeDefault.providerID), modelId: text(nativeDefault.id) } : null
  return { providers, models, defaultModel, read }
}

export function projectOpenCodeV2Provider(raw: unknown): NonNullable<OpenCodeV2NativeCatalog['provider']> {
  const row = record(raw)
  executionAssert(row !== null && (row.activation === 'auto' || row.activation === 'enabled' || row.activation === 'disabled'),
    'invalid_native_catalog')
  return { id: text(row.id), name: text(row.name), activation: row.activation,
    ...(row.integrationID === undefined ? {} : { integrationId: text(row.integrationID) }) }
}

export function projectOpenCodeV2Model(model: Record<string, unknown>): OpenCodeV2NativeCatalog['models'][number] {
  const id = text(model.id), limits = record(model.limit), capabilities = record(model.capabilities)
  executionAssert(limits !== null && capabilities !== null &&
    typeof model.enabled === 'boolean' && typeof capabilities.tools === 'boolean' &&
    Array.isArray(capabilities.input) && capabilities.input.length <= 16 &&
    Array.isArray(model.variants) && model.variants.length <= 256,
  'invalid_native_catalog')
  const variants = (model.variants as unknown[]).map(value => {
    const variant = record(value)
    executionAssert(variant !== null, 'invalid_native_catalog')
    const id = text(variant.id)
    executionAssert(id.length <= 256, 'invalid_native_catalog')
    return id
  })
  executionAssert(new Set(variants).size === variants.length, 'invalid_native_catalog')
  return { id, name: text(model.name), enabled: model.enabled,
    contextTokens: positive(limits.context), outputTokens: positive(limits.output),
    supportsTools: capabilities.tools,
    inputModalities: (capabilities.input as unknown[]).map(text), variants, free: freeModel(model.cost) }
}

/** Native inventory only. Never returns provider settings, headers, auth values or native paths. */
export async function readOpenCodeV2OwnedCatalog(
  fetcher: (url: string) => Promise<Response>, endpoint: string, directory: string, selectedProvider: string,
): Promise<OpenCodeV2NativeCatalog> {
  text(selectedProvider)
  const { providers, models, defaultModel } = await readOpenCodeV2CatalogData(fetcher, endpoint, directory)
  const providerIds = new Set<string>()
  let provider: OpenCodeV2NativeCatalog['provider'] = null
  for (const raw of providers) {
    const row = record(raw)
    executionAssert(row !== null, 'invalid_native_catalog')
    const id = text(row.id)
    executionAssert(!providerIds.has(id), 'invalid_native_catalog'); providerIds.add(id)
    if (id !== selectedProvider) continue
    provider = projectOpenCodeV2Provider(row)
  }
  const projected: OpenCodeV2NativeCatalog['models'] = [], ids = new Set<string>()
  for (const raw of models) {
    const model = record(raw)
    executionAssert(model !== null, 'invalid_native_catalog')
    if (text(model.providerID) !== selectedProvider) continue
    const value = projectOpenCodeV2Model(model)
    executionAssert(!ids.has(value.id), 'invalid_native_catalog'); ids.add(value.id)
    projected.push(value)
  }
  const result = { provider, models: projected, defaultModel }
  executionAssert(Buffer.byteLength(JSON.stringify(result)) <= 512 * 1024, 'invalid_native_catalog')
  return result
}
