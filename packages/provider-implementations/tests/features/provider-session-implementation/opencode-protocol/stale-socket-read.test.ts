import assert from 'node:assert/strict'
import { stat } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'
import { OpenCodeClientFactory } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/OpenCodeClientFactory.ts'
import type { OpenCodeV1DriverConfig } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/v1-driver-config.ts'
import { isOpenCodeConnectionReset } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/http-request.ts'
import { createV1DriverWire } from '../../../../src/features/provider-session-implementation/adapters/opencode-protocol/v1-driver-wire.ts'

/**
 * stale-socket-read.test.ts sends real requests through global fetch to a real
 * HTTP server that closes idle keep-alive sockets. The server runs in its own
 * thread, so its idle close lands while this thread is blocked inside an I/O
 * callback, as a native server's close lands during a stalled Host. undici
 * yields once before writing to an idle socket, so a stall outside an I/O
 * callback would let it see that close; inside one, the next request is still
 * written to the closed socket and fails before any response. The server never
 * receives that request. Node reports it as UND_ERR_SOCKET or ECONNRESET
 * depending on the platform, so only the shared predicate classifies it. The
 * server thread signals each socket close through shared memory, so the stall
 * ends on that close rather than on a guessed duration.
 */
const SERVER_IDLE_MS = 1000
/** Loopback delivery of the server's FIN after its socket closed, still inside the stall. */
const FIN_DELIVERY_MS = 20
const nativeSessionId = 'ses_TESTstale', directory = '/TEST/stale-socket'
type ServerStats = { connections: number; seen: string[] }

// No Keep-Alive hint: a sub-second one would stop undici from pooling the socket at all.
const serverSource = `
const { parentPort, workerData } = require('node:worker_threads');
let stats = { connections: 0, seen: [] };
const server = require('node:http').createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    stats.seen.push(request.method + ' ' + request.url);
    response.setHeader('connection', 'keep-alive');
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.method === 'POST' ? true : workerData.session));
  });
});
server.keepAliveTimeout = workerData.idleMs;
server.keepAliveTimeoutBuffer = 0;
server.on('connection', socket => {
  stats.connections++;
  socket.on('close', () => { Atomics.add(workerData.closes, 0, 1); Atomics.notify(workerData.closes, 0); });
});
parentPort.on('message', () => {
  parentPort.postMessage(stats);
  stats = { connections: 0, seen: [] };
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`

async function nativeServer(t: TestContext) {
  const closes = new Int32Array(new SharedArrayBuffer(4))
  const worker = new Worker(serverSource, { eval: true, workerData: { idleMs: SERVER_IDLE_MS, closes, session: { id: nativeSessionId, directory } } })
  t.after(() => worker.terminate())
  const port = await new Promise<number>(resolve => worker.once('message', resolve))
  const origin = `http://127.0.0.1:${port}`
  // One pooled keep-alive socket for the next request to find idle.
  await (await fetch(origin + '/warm')).text()
  return {
    origin,
    /** Count of server sockets closed so far. */
    closes,
    /** What the server accepted and received since the previous call. */
    stats: () => new Promise<ServerStats>(resolve => { worker.once('message', resolve); worker.postMessage('stats') }),
  }
}

/**
 * Blocks one poll-phase callback until the server closes the idle pooled socket,
 * then sends from it. A close before the stall began refuses the run instead of
 * testing a socket undici could already have dropped.
 */
async function acrossStall<T>(server: { closes: Int32Array }, send: () => Promise<T>): Promise<T> {
  const before = Atomics.load(server.closes, 0)
  return new Promise<T>((resolve, reject) => stat(import.meta.filename, () => {
    if (Atomics.wait(server.closes, 0, before, 10_000) !== 'ok') { reject(new Error('TEST idle close did not land inside the stall')); return }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, FIN_DELIVERY_MS)
    send().then(resolve, reject)
  }))
}

/** Global fetch that records whether each send failed on a stale socket. */
function recordedFetch() {
  const sends: ('response' | 'stale' | 'other')[] = []
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit) => {
    try { const response = await fetch(input, init); sends.push('response'); return response }
    catch (error) { sends.push(isOpenCodeConnectionReset(error) ? 'stale' : 'other'); throw error }
  }
  return { sends, fetchImpl }
}

function v1Config(endpoint: string, fetchImpl: NonNullable<OpenCodeV1DriverConfig['fetchImpl']>): OpenCodeV1DriverConfig {
  return {
    endpoint, workspacePath: directory, nativeSessionId, version: '1.19.5',
    binding: { tenantId: 'TEST-tenant', projectId: 'TEST-project', sessionId: 'TEST-session', generation: 1 }, configRevision: 'TEST-r1',
    trustedBinding: 'TEST-host', accountBinding: 'TEST-account', profileBinding: 'TEST-profile', runBinding: 'TEST-run', model: { providerID: 'TEST-provider', modelID: 'TEST-model' },
    limits: { queuedInputs: 1, inputBytes: 4096, outputEvents: 10, outputBytes: 10_000, pendingInteractions: 1, timeoutMs: 10_000 },
    probe: async () => true, confirmStopped: async () => true, fetchImpl,
  }
}

test('each GET of one V1 wire use that meets a stale keep-alive socket is sent once more', { timeout: 20_000 }, async t => {
  const server = await nativeServer(t)
  const recorded = recordedFetch()
  const lifetime = new AbortController()
  const wire = createV1DriverWire(v1Config(server.origin, recorded.fetchImpl), lifetime.signal)
  const sessions = await wire.use(async client => [
    await acrossStall(server, () => client.getSession(nativeSessionId)),
    await acrossStall(server, () => client.getSession(nativeSessionId)),
  ])
  lifetime.abort(); await wire.dispose()
  assert.deepEqual(sessions, [{ id: nativeSessionId, directory }, { id: nativeSessionId, directory }])
  assert.deepEqual(recorded.sends, ['stale', 'response', 'stale', 'response'])
  // The stale sends never arrived; each repeat opened its own connection.
  assert.deepEqual(await server.stats(), {
    connections: 3,
    seen: ['GET /warm', 'GET /session/' + nativeSessionId, 'GET /session/' + nativeSessionId],
  })
})

test('a bodiless POST that meets a stale keep-alive socket fails once and is never sent again', { timeout: 20_000 }, async t => {
  const server = await nativeServer(t)
  const recorded = recordedFetch()
  const client = new OpenCodeClientFactory({ fetchImpl: recorded.fetchImpl }).create(server.origin)
  await assert.rejects(acrossStall(server, () => client.abortSession(nativeSessionId)), isOpenCodeConnectionReset)
  assert.deepEqual(recorded.sends, ['stale'])
  assert.deepEqual(await server.stats(), { connections: 1, seen: ['GET /warm'] })
})
