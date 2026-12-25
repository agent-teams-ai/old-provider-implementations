import assert from 'node:assert/strict'
import { test } from 'node:test'
import { OpenCodeClientFactory } from '../../../../src/opencode.ts'

/**
 * catalog-read-budget.test.ts drives the public client against the shape and scale
 * of a real OpenCode provider directory. `/provider` lists every models.dev provider,
 * not only connected ones: OpenCode 1.19.4 answered 8.2 MB and 978 529 JSON tokens
 * for 327 providers and 9 853 models. The catalog budget must parse that, while
 * bodies past its hard byte or token ceiling and oversized metadata stay rejected.
 */
const endpoint = 'http://127.0.0.1:1'
const encoder = new TextEncoder()

/** Mirrors one OpenCode 1.19.4 `/provider` model record field for field. */
const model = (providerId: string, index: number) => ({
  id: `TEST-model-${index}`, providerID: providerId,
  api: { id: `TEST-model-${index}`, url: 'https://TEST.invalid/v1', npm: '@ai-sdk/openai-compatible' },
  name: `TEST Model ${index}`, family: 'TEST-family',
  capabilities: {
    temperature: true, reasoning: true, attachment: true, toolcall: true,
    input: { text: true, audio: false, image: true, video: true, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: {
    input: 0.5, output: 3, cache: { read: 0.05, write: 0.625 },
    tiers: [{ input: 2, output: 6, cache: { read: 0.2, write: 2.5 }, tier: { type: 'context', size: 256_000 } }],
    experimentalOver200K: { input: 2, output: 6, cache: { read: 0.2, write: 2.5 } },
  },
  limit: { context: 983_616, output: 65_536 }, status: 'active', options: {}, headers: {}, release_date: '2026-04-02',
  variants: Object.fromEntries(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(effort => [effort, { reasoningEffort: effort }])),
})
const provider = (index: number, models: number) => {
  const id = `TEST-provider-${index}`
  return {
    id, name: `TEST Provider ${index}`, source: 'custom', env: [`TEST_PROVIDER_${index}_API_KEY`], options: {},
    models: Object.fromEntries(Array.from({ length: models }, (_, m) => [`TEST-model-${m}`, model(id, m)])),
  }
}
/** Real directory scale: 330 providers, 9 900 models; 11 of them connected. */
const directory = () => {
  const all = Array.from({ length: 330 }, (_, index) => provider(index, 30))
  const connected = all.slice(0, 11).map(entry => entry.id)
  return { all, connected, default: Object.fromEntries(connected.map(id => [id, 'TEST-model-0'])) }
}
/** Streams the body in 64 KiB chunks, like a real socket, with no content-length. */
const streamed = (body: string | Uint8Array) => {
  const bytes = typeof body === 'string' ? encoder.encode(body) : body
  let offset = 0
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) { controller.close(); return }
      controller.enqueue(bytes.subarray(offset, offset += 64 * 1024))
    },
  }), { headers: { 'content-type': 'application/json' } })
}
const clientFor = (bodies: Record<string, () => Response>) => new OpenCodeClientFactory({
  fetchImpl: async url => {
    const path = String(url).slice(endpoint.length)
    const body = bodies[path]
    assert.ok(body, 'unexpected request ' + path)
    return body()
  },
}).create(endpoint)

test('catalog reads parse a real-scale provider directory and an 11-provider configured catalog', async () => {
  const native = directory()
  const configured = { providers: native.all.slice(0, 11), default: native.default }
  const nativeText = JSON.stringify(native)
  assert.ok(nativeText.length > 8_200_000, 'fixture is at least the measured real directory size')
  const client = clientFor({ '/provider': () => streamed(nativeText), '/config/providers': () => streamed(JSON.stringify(configured)) })
  const providers = await client.getProviders()
  assert.equal(providers.all?.length, 330)
  assert.equal(providers.connected?.length, 11)
  assert.equal(providers.all!.reduce((count, entry) => count + Object.keys(entry.models ?? {}).length, 0), 9_900)
  const config = await client.getConfigProviders()
  assert.equal(config.providers?.length, 11)
  assert.equal(config.providers!.reduce((count, entry) => count + Object.keys(entry.models ?? {}).length, 0), 330)
})

test('catalog reads keep a hard token ceiling below the byte ceiling', async () => {
  // 4 Mi + 1 one-byte values: about 8 MiB of bytes, past the 4 Mi token ceiling.
  const body = '{"all":[' + '0,'.repeat(4 * 1024 * 1024) + '0],"connected":[]}'
  const client = clientFor({ '/provider': () => streamed(body) })
  await assert.rejects(client.getProviders(), { message: 'V1 terminal JSON depth/token budget exceeded' })
})

test('catalog reads keep a hard byte ceiling', async () => {
  const padding = new Uint8Array(32 * 1024 * 1024 + 1).fill(0x20)
  const client = clientFor({
    '/config/providers': () => streamed(padding),
    '/provider': () => new Response('{}', { headers: { 'content-length': String(32 * 1024 * 1024 + 1) } }),
  })
  await assert.rejects(client.getConfigProviders(), { message: 'V1 terminal body byte budget exceeded' })
  await assert.rejects(client.getProviders(), { message: 'V1 terminal body byte budget exceeded' })
})

test('metadata reads keep their small budget', async () => {
  const configured = { providers: directory().all.slice(0, 11), default: {} }
  const client = clientFor({ '/config': () => streamed(JSON.stringify(configured)) })
  await assert.rejects(client.getConfig(), { message: 'V1 terminal JSON depth/token budget exceeded' })
})
