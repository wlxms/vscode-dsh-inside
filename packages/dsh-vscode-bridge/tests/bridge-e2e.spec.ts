import http from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DSH_VSCODE_BRIDGE_ROUTES,
  DSH_VSCODE_BRIDGE_TOKEN_HEADER,
  type BridgeChangeSignal,
  type BridgeServerFrame,
} from '@vscode-dsh-inside/protocol'
import { composeDshVscodeBridge } from '../src/composition.js'
import type { IDshHostFacade, IDshRouteHandle, IDshUpgradeHandle } from '../src/interfaces/dsh-host-facade.js'

async function startMockDshServer() {
  const routes: IDshRouteHandle[] = []
  const upgrades = new Map<string, IDshUpgradeHandle>()
  let emitChange: (signal: BridgeChangeSignal) => void = () => {}
  let emitRebuilt: (id: string, rev: string) => void = () => {}

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const exact = routes.find(r => r.kind === 'exact' && r.path === pathname)
    if (exact) {
      await exact.handler(req, res)
      return
    }
    const prefix = routes
      .filter(r => r.kind === 'prefix' && (pathname === r.path || pathname.startsWith(`${r.path}/`)))
      .sort((a, b) => b.path.length - a.path.length)[0]
    if (prefix) {
      await prefix.handler(req, res)
      return
    }
    res.writeHead(404)
    res.end()
  })

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const handle = upgrades.get(pathname)
    if (!handle) {
      socket.destroy()
      return
    }
    handle.handler(req, socket as Duplex, head)
  })

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0

  const facade: IDshHostFacade = {
    dshVersion: '0.3.0-rc.4',
    port,
    registerRoute(route) {
      routes.push(route)
      return () => {
        const idx = routes.indexOf(route)
        if (idx >= 0) routes.splice(idx, 1)
      }
    },
    registerUpgrade(route) {
      upgrades.set(route.path, route)
      return () => { upgrades.delete(route.path) }
    },
    getBootGraph: () => ({ rev: 'boot-1', entries: [], batches: [] }),
    fetchBundle: request => new Response(`// served ${new URL(request.url).search}`, {
      status: 200,
      headers: { 'content-type': 'text/javascript; charset=utf-8' },
    }),
    dispatchApi: async request => new Response(JSON.stringify({ ok: true, path: new URL(request.url).pathname }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    async *openStream(endpoint, payload, signal) {
      yield { type: 'ready', endpoint, payload }
      await new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => resolve(), { once: true })
        setTimeout(() => resolve(), 25)
      })
      if (!signal.aborted) yield { type: 'tick', n: 1 }
    },
    onBundleRebuilt(listener) {
      emitRebuilt = listener
      return () => { emitRebuilt = () => {} }
    },
    onChangeSignal(listener) {
      emitChange = listener
      return () => { emitChange = () => {} }
    },
    readFrontendIndex: async () => '<html><head><link rel="stylesheet" href="/assets/app.css"></head><body></body></html>',
    readFrontendAsset: async () => undefined,
  }

  const bridge = composeDshVscodeBridge(facade, { token: 'e2e-secret' })
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    wsUrl: `ws://127.0.0.1:${port}${DSH_VSCODE_BRIDGE_ROUTES.ws}?token=e2e-secret`,
    token: bridge.token,
    emitChange: (signal: BridgeChangeSignal) => emitChange(signal),
    emitRebuilt: (id: string, rev: string) => emitRebuilt(id, rev),
    close: async () => {
      bridge.dispose()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

describe('dsh-vscode-bridge HTTP + WebSocket E2E', () => {
  it('serves health, boot, bundle, and api routes with strict token checks', async () => {
    const ctx = await startMockDshServer()
    cleanups.push(ctx.close)

    const unauth = await fetch(`${ctx.baseUrl}${DSH_VSCODE_BRIDGE_ROUTES.health}`)
    expect(unauth.status).toBe(401)

    const authHeaders = { [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: ctx.token }
    const health = await fetch(`${ctx.baseUrl}${DSH_VSCODE_BRIDGE_ROUTES.health}`, { headers: authHeaders })
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true, bridgeName: 'dsh-vscode-bridge', dshVersion: '0.3.0-rc.4' })

    const boot = await fetch(`${ctx.baseUrl}${DSH_VSCODE_BRIDGE_ROUTES.boot}`, { headers: authHeaders })
    expect(boot.status).toBe(200)
    expect(await boot.json()).toMatchObject({ dshVersion: '0.3.0-rc.4', boot: { rev: 'boot-1' } })

    const bundleUrl = encodeURIComponent('/plugins/??demo/client.js&rev=r1')
    const bundle = await fetch(`${ctx.baseUrl}${DSH_VSCODE_BRIDGE_ROUTES.bundle}?url=${bundleUrl}`, { headers: authHeaders })
    expect(bundle.status).toBe(200)
    expect(await bundle.text()).toContain('rev=r1')

    const api = await fetch(`${ctx.baseUrl}${DSH_VSCODE_BRIDGE_ROUTES.api}/session/list`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ args: {} }),
    })
    expect(api.status).toBe(200)
    expect(await api.json()).toEqual({ ok: true, path: '/api/session/list' })

    const deniedProxy = await fetch(`${ctx.baseUrl}${DSH_VSCODE_BRIDGE_ROUTES.proxy}/secret/path`, { headers: authHeaders })
    expect(deniedProxy.status).toBe(403)
  })

  it('multiplexes streams and pushes change/bundle-rebuilt events over WebSocket', async () => {
    const ctx = await startMockDshServer()
    cleanups.push(ctx.close)

    const received: BridgeServerFrame[] = []
    const ws = new WebSocket(ctx.wsUrl)

    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true })
      ws.addEventListener('error', () => reject(new Error('ws open failed')), { once: true })
    })

    const done = new Promise<void>((resolve) => {
      ws.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data)) as BridgeServerFrame
        received.push(frame)
        if (frame.type === 'ready') {
          ws.send(JSON.stringify({ type: 'subscribe.changes' }))
          ws.send(JSON.stringify({ type: 'stream.open', streamId: 's1', endpoint: '$events', payload: {} }))
          ctx.emitRebuilt('@local/demo', 'rev-2')
          return
        }
        if (frame.type === 'stream.item' && frame.streamId === 's1') {
          ctx.emitChange({ kind: 'file-changed', path: 'src/a.ts', action: 'modified', sourceTool: 'edit' })
          return
        }
        if (frame.type === 'stream.end' && frame.streamId === 's1') resolve()
      })
    })

    await done
    ws.close()

    expect(received.some(f => f.type === 'ready' && f.dshVersion === '0.3.0-rc.4')).toBe(true)
    expect(received.some(f => f.type === 'stream.item' && f.streamId === 's1')).toBe(true)
    expect(received.some(f => f.type === 'bundle.rebuilt' && f.id === '@local/demo')).toBe(true)
    expect(received.some(f => f.type === 'session.change' && f.event.kind === 'file-changed')).toBe(true)
  })
})
