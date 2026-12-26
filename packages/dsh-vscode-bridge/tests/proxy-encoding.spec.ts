import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { DSH_VSCODE_BRIDGE_TOKEN_HEADER } from '@vscode-dsh-inside/protocol'
import { BridgeTokenAuth } from '../src/auth/bridge-token-auth.js'
import {
  DEFAULT_PROXY_ALLOW_PREFIXES,
  DEFAULT_RPC_ALLOW_CHANNELS,
} from '../src/models/bridge-config.js'
import { registerBridgeHttpRoutes } from '../src/routes/bridge-http-routes.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

describe('bridge proxy content-encoding stripping', () => {
  it('forces identity or strips content-encoding so clients never hit Z_DATA_ERROR on compressed upstream JSON', async () => {
    const payload = JSON.stringify({ entries: Array.from({ length: 40 }, (_, i) => ({ path: `src/file-${i}.ts` })) })
    let seenAcceptEncoding = ''

    const upstream = createServer((req, res) => {
      seenAcceptEncoding = String(req.headers['accept-encoding'] ?? '')
      const gz = gzipSync(Buffer.from(payload, 'utf8'))
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': String(gz.byteLength),
      })
      res.end(gz)
    })
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const upstreamPort = (upstream.address() as AddressInfo).port

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    const auth = new BridgeTokenAuth('enc-test-token')
    const dispatchedChannels: string[] = []
    const disposeRoutes = registerBridgeHttpRoutes({
      auth,
      proxyAllowPrefixes: DEFAULT_PROXY_ALLOW_PREFIXES,
      rpcAllowChannels: DEFAULT_RPC_ALLOW_CHANNELS,
      loopbackBaseUrl: `http://127.0.0.1:${upstreamPort}`,
      host: {
        dshVersion: '0.3.0-rc.4',
        port: 0,
        registerRoute(route) {
          routes.set(route.path, route.handler)
          return () => { routes.delete(route.path) }
        },
        registerUpgrade: () => () => undefined,
        getBootGraph: () => ({}),
        fetchBundle: () => new Response(''),
        dispatchApi: () => new Response(''),
        dispatchChannel(channel, request) {
          dispatchedChannels.push(`${channel}:${new URL(request.url).pathname}`)
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        },
        openStream: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) }),
        onBundleRebuilt: () => () => undefined,
        onChangeSignal: () => () => undefined,
        readFrontendIndex: async () => undefined,
        readFrontendAsset: async () => undefined,
      },
    })

    const bridge = createServer((req, res) => {
      const handler = routes.get('/dsh-vscode-bridge/proxy')
      if (!handler) {
        res.writeHead(404)
        res.end()
        return
      }
      void handler(req, res)
    })
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const bridgePort = (bridge.address() as AddressInfo).port

    cleanups.push(async () => {
      disposeRoutes()
      await new Promise<void>(resolve => bridge.close(() => resolve()))
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    })

    const res = await fetch(`http://127.0.0.1:${bridgePort}/dsh-vscode-bridge/proxy/dsh-turn-changes/list`, {
      headers: { [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'enc-test-token' },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-encoding')).toBeNull()
    expect(seenAcceptEncoding).toBe('identity')
    expect(await res.text()).toBe(payload)

    const pptRes = await fetch(`http://127.0.0.1:${bridgePort}/dsh-vscode-bridge/proxy/dsh-ppt/state`, {
      method: 'POST',
      headers: { [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'enc-test-token', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(pptRes.status).toBe(200)
    expect(dispatchedChannels).toEqual(['/dsh-ppt:/dsh-ppt/state'])

    const blockedRes = await fetch(`http://127.0.0.1:${bridgePort}/dsh-vscode-bridge/proxy/unknown-plugin/state`, {
      method: 'POST',
      headers: { [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'enc-test-token' },
    })
    expect(blockedRes.status).toBe(403)
  })

  it('prefers dispatchWebRoute for custom RPC channels like /dsh-ppt/state and allowlisted plugin previews', async () => {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    const webRouteCalls: string[] = []
    const auth = new BridgeTokenAuth('ppt-test-token')
    const disposeRoutes = registerBridgeHttpRoutes({
      auth,
      proxyAllowPrefixes: DEFAULT_PROXY_ALLOW_PREFIXES,
      rpcAllowChannels: DEFAULT_RPC_ALLOW_CHANNELS,
      loopbackBaseUrl: 'http://127.0.0.1:1',
      host: {
        dshVersion: '0.3.0-rc.4',
        port: 0,
        registerRoute(route) {
          routes.set(route.path, route.handler)
          return () => { routes.delete(route.path) }
        },
        registerUpgrade: () => () => undefined,
        getBootGraph: () => ({}),
        fetchBundle: () => new Response(''),
        dispatchApi: () => new Response(''),
        dispatchChannel: () => new Response('not found', { status: 404 }),
        dispatchWebRoute(channel, req, res, rewrittenUrl) {
          webRouteCalls.push(`${channel}:${req.method}:${rewrittenUrl}`)
          const body = JSON.stringify({ type: 'server-response', result: { ok: true, value: { status: 'ok', data: {} } } })
          res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) })
          res.end(body)
          return true
        },
        openStream: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) }),
        onBundleRebuilt: () => () => undefined,
        onChangeSignal: () => () => undefined,
        readFrontendIndex: async () => undefined,
        readFrontendAsset: async () => undefined,
      },
    })

    const bridge = createServer((req, res) => {
      const handler = routes.get('/dsh-vscode-bridge/proxy')
      if (!handler) {
        res.writeHead(404)
        res.end()
        return
      }
      void handler(req, res)
    })
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const bridgePort = (bridge.address() as AddressInfo).port
    cleanups.push(async () => {
      disposeRoutes()
      await new Promise<void>(resolve => bridge.close(() => resolve()))
    })

    const pptRes = await fetch(`http://127.0.0.1:${bridgePort}/dsh-vscode-bridge/proxy/dsh-ppt/state`, {
      method: 'POST',
      headers: { [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'ppt-test-token', 'content-type': 'application/json' },
      body: JSON.stringify({ rpcId: 1, payload: { sessionId: 's1' } }),
    })
    expect(pptRes.status).toBe(200)
    expect(await pptRes.json()).toMatchObject({ type: 'server-response', result: { ok: true } })

    const previewRes = await fetch(`http://127.0.0.1:${bridgePort}/dsh-vscode-bridge/proxy/dsh-ppt/previews/abc.jpg`, {
      headers: { [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'ppt-test-token' },
    })
    expect(previewRes.status).toBe(200)
    expect(webRouteCalls).toEqual([
      '/dsh-ppt:POST:/dsh-ppt/state',
      '/dsh-ppt/previews/:GET:/dsh-ppt/previews/abc.jpg',
    ])
  })

  it('falls back to dispatchWebRoute when /bundle returns 404 for plugin-served assets like mermaid.js', async () => {
    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    const webRouteCalls: string[] = []
    const auth = new BridgeTokenAuth('asset-test-token')
    const disposeRoutes = registerBridgeHttpRoutes({
      auth,
      proxyAllowPrefixes: DEFAULT_PROXY_ALLOW_PREFIXES,
      rpcAllowChannels: DEFAULT_RPC_ALLOW_CHANNELS,
      loopbackBaseUrl: 'http://127.0.0.1:1',
      host: {
        dshVersion: '0.3.0-rc.4',
        port: 0,
        registerRoute(route) {
          routes.set(route.path, route.handler)
          return () => { routes.delete(route.path) }
        },
        registerUpgrade: () => () => undefined,
        getBootGraph: () => ({}),
        fetchBundle: () => new Response('not found', { status: 404 }),
        dispatchApi: () => new Response(''),
        dispatchWebRoute(channel, req, res, rewrittenUrl) {
          webRouteCalls.push(`${channel}:${req.method}:${rewrittenUrl}`)
          const body = 'window.__GenuiAssets__ = { mermaid: {} };'
          res.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            'content-length': String(Buffer.byteLength(body)),
          })
          res.end(body)
          return true
        },
        openStream: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: true, value: undefined }) }) }),
        onBundleRebuilt: () => () => undefined,
        onChangeSignal: () => () => undefined,
        readFrontendIndex: async () => undefined,
        readFrontendAsset: async () => undefined,
      },
    })

    const bridge = createServer((req, res) => {
      const handler = routes.get('/dsh-vscode-bridge/bundle')
      if (!handler) {
        res.writeHead(404)
        res.end()
        return
      }
      void handler(req, res)
    })
    await new Promise<void>(resolve => bridge.listen(0, '127.0.0.1', resolve))
    const bridgePort = (bridge.address() as AddressInfo).port
    cleanups.push(async () => {
      disposeRoutes()
      await new Promise<void>(resolve => bridge.close(() => resolve()))
    })

    const assetPath = '/plugins/@changfenhuang/dsh-genui/assets/mermaid.js?rev=r42'
    const res = await fetch(`http://127.0.0.1:${bridgePort}/dsh-vscode-bridge/bundle?url=${encodeURIComponent(assetPath)}`, {
      headers: { [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'asset-test-token' },
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('__GenuiAssets__')
    expect(webRouteCalls).toEqual([
      `/plugins/@changfenhuang/dsh-genui/assets/mermaid.js:GET:${assetPath}`,
    ])
  })
})
