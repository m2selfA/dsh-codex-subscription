import assert from 'node:assert/strict'
import test from 'node:test'
import { HttpsProxyAgent } from 'https-proxy-agent'
import { normalizePluginProxyUrl } from '../src/settings-contract.js'
import { resolveCodexProxy } from '../src/oauth-proxy.js'
import { withCodexNetwork } from '../src/oauth-network.js'

test('the plugin proxy accepts empty, bare and scheme-qualified HTTP(S) values', () => {
  assert.equal(normalizePluginProxyUrl(''), '')
  assert.equal(normalizePluginProxyUrl(undefined), '')
  assert.equal(normalizePluginProxyUrl('  '), '')
  assert.equal(normalizePluginProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890/')
  assert.equal(normalizePluginProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890/')
  assert.equal(normalizePluginProxyUrl('https://proxy.example:8443'), 'https://proxy.example:8443/')
})

test('the plugin proxy rejects values that are not an HTTP(S) proxy', () => {
  for (const value of ['ftp://127.0.0.1:21', 'socks5://127.0.0.1:1080', 'http://', 'http://exa mple:1', 'x'.repeat(3000)]) {
    assert.throws(() => normalizePluginProxyUrl(value), /Invalid proxy URL/u, value)
  }
  assert.throws(() => normalizePluginProxyUrl(42), /Invalid proxy URL/u)
})

test('a plugin proxy outranks the environment and system defaults', async () => {
  const env = { HTTPS_PROXY: 'http://env.example:8080', NO_PROXY: 'chatgpt.com' }
  assert.deepEqual(await resolveCodexProxy({ env, platform: 'linux' }), { url: 'http://env.example:8080/', source: 'environment' })
  assert.deepEqual(
    await resolveCodexProxy({ env, platform: 'linux', pluginProxy: 'http://127.0.0.1:7890', target: new URL('https://chatgpt.com/') }),
    { url: 'http://127.0.0.1:7890/', source: 'plugin' },
  )
  // An empty setting keeps the host policy; it is not treated as "no proxy".
  assert.deepEqual(await resolveCodexProxy({ env, platform: 'linux', pluginProxy: '' }), { url: 'http://env.example:8080/', source: 'environment' })
})

test('plugin-owned fetch covers Codex hosts and other HTTPS hosts this plugin uses', async () => {
  const seen = []
  const proxyFetch = async (input, init, proxy) => {
    seen.push([new URL(typeof input === 'string' ? input : input.url).hostname, proxy])
    return new Response('ok')
  }
  await withCodexNetwork(async () => {
    await fetch('https://auth.openai.com/api/accounts/deviceauth/usercode')
    await fetch('https://chatgpt.com/backend-api/wham/usage')
    // Not a Codex host: without a plugin proxy it would use the host fetch chain.
    await fetch('https://api.openai.com/v1/live')
    await fetch('https://example.com/not-plugin-traffic')
  }, {
    pluginProxyUrl: 'http://127.0.0.1:7890/',
    hosts: new Set(['auth.openai.com', 'chatgpt.com']),
    fetchThroughProxy: proxyFetch,
    standardHttps: true,
  })
  assert.deepEqual(seen, [
    ['auth.openai.com', 'http://127.0.0.1:7890/'],
    ['chatgpt.com', 'http://127.0.0.1:7890/'],
    ['api.openai.com', 'http://127.0.0.1:7890/'],
    // Once the plugin owns a proxy, every HTTPS request it makes uses it.
    ['example.com', 'http://127.0.0.1:7890/'],
  ])
})

test('without a plugin proxy, non-Codex hosts stay on the host fetch chain', async () => {
  let hostFetches = 0
  const proxied = []
  const previous = globalThis.fetch
  globalThis.fetch = async () => { hostFetches += 1; return new Response('host') }
  try {
    await withCodexNetwork(async () => {
      await fetch('https://api.openai.com/v1/live')
      await fetch('https://auth.openai.com/token')
    }, {
      hosts: new Set(['auth.openai.com']),
      fetchThroughProxy: async (input, _init, proxy) => {
        proxied.push([new URL(typeof input === 'string' ? input : input.url).hostname, proxy])
        return new Response('proxy')
      },
      standardHttps: true,
    })
  } finally {
    globalThis.fetch = previous
  }
  // Only the non-Codex host stays on the host chain; the Codex host keeps the
  // pre-existing direct path with no proxy.
  assert.equal(hostFetches, 1)
  assert.deepEqual(proxied, [['auth.openai.com', undefined]])
})

test('the plugin proxy covers WebSocket endpoints this plugin opens', async () => {
  const sockets = []
  class FakeSocket {
    constructor(url, options) {
      sockets.push({ url: String(url), agent: options?.agent })
    }
    once() {}
    send() {}
  }
  await withCodexNetwork(async () => {
    // eslint-disable-next-line no-new
    new WebSocket('wss://api.openai.com/v1/live')
    // eslint-disable-next-line no-new
    new WebSocket('wss://example.com/socket')
  }, {
    websocket: true,
    pluginProxyUrl: 'http://127.0.0.1:7891/',
    WebSocket: FakeSocket,
  })
  assert.equal(sockets.length, 1)
  assert.equal(sockets[0].url, 'wss://api.openai.com/v1/live')
  assert.ok(sockets[0].agent instanceof HttpsProxyAgent)
})

test('a stalled plugin-proxy GET is retried once on a fresh attempt', async () => {
  let calls = 0
  const proxyFetch = async (input, init, proxy) => {
    calls += 1
    if (calls === 1) {
      // A tunnel that never answers: only the per-attempt deadline ends it.
      await new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
      })
    }
    return new Response('ok', { status: 200 })
  }
  const response = await withCodexNetwork(() => fetch('https://chatgpt.com/backend-api/wham/usage'), {
    pluginProxyUrl: 'http://127.0.0.1:7890/',
    hosts: new Set(['chatgpt.com']),
    fetchThroughProxy: proxyFetch,
    proxyAttemptTimeoutMs: 25,
  })
  assert.equal(response.status, 200)
  assert.equal(calls, 2)
})

test('a POST outside the replay-safe areas is never retried', async () => {
  let calls = 0
  const proxyFetch = async () => {
    calls += 1
    throw Object.assign(new Error('tunnel reset'), { code: 'ECONNRESET' })
  }
  await assert.rejects(withCodexNetwork(() => fetch('https://chatgpt.com/backend-api/codex/responses', {
    method: 'POST',
    body: '{}',
  }), {
    pluginProxyUrl: 'http://127.0.0.1:7890/',
    hosts: new Set(['chatgpt.com']),
    fetchThroughProxy: proxyFetch,
    proxyAttemptTimeoutMs: 25,
  }), /tunnel reset/u)
  assert.equal(calls, 1)
})

test('a model POST that fails before headers is retried through the plugin proxy', async () => {
  let calls = 0
  const proxyFetch = async () => {
    calls += 1
    throw Object.assign(new Error('tunnel reset'), { code: 'ECONNRESET' })
  }
  await assert.rejects(withCodexNetwork(() => fetch('https://chatgpt.com/backend-api/codex/responses', {
    method: 'POST',
    body: '{}',
  }), {
    pluginProxyUrl: 'http://127.0.0.1:7890/',
    pluginProxyArea: 'model',
    hosts: new Set(['chatgpt.com']),
    fetchThroughProxy: proxyFetch,
    proxyAttemptTimeoutMs: 25,
  }), /tunnel reset/u)
  assert.equal(calls, 3)
})

test('image generation POSTs are not replayed through the plugin proxy', async () => {
  let calls = 0
  const proxyFetch = async () => {
    calls += 1
    throw Object.assign(new Error('tunnel reset'), { code: 'ECONNRESET' })
  }
  await assert.rejects(withCodexNetwork(() => fetch('https://chatgpt.com/backend-api/codex/images/generations', {
    method: 'POST',
    body: '{}',
  }), {
    pluginProxyUrl: 'http://127.0.0.1:7890/',
    pluginProxyArea: 'image',
    hosts: new Set(['chatgpt.com']),
    fetchThroughProxy: proxyFetch,
    proxyAttemptTimeoutMs: 25,
  }), /tunnel reset/u)
  assert.equal(calls, 1)
})

test('a caller abort is not retried into a second attempt', async () => {
  let calls = 0
  const controller = new AbortController()
  const proxyFetch = async (input, init) => {
    calls += 1
    controller.abort(new Error('caller left'))
    if (!init.signal.aborted) await new Promise(resolve => init.signal.addEventListener('abort', resolve, { once: true }))
    throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  }
  await assert.rejects(withCodexNetwork(() => fetch('https://chatgpt.com/backend-api/wham/usage', { signal: controller.signal }), {
    pluginProxyUrl: 'http://127.0.0.1:7890/',
    hosts: new Set(['chatgpt.com']),
    fetchThroughProxy: proxyFetch,
    proxyAttemptTimeoutMs: 5_000,
  }))
  assert.equal(calls, 1)
})
