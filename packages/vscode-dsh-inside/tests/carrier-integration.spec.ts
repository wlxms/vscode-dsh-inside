import http from 'node:http'
import type { Duplex } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DSH_VSCODE_BRIDGE_ROUTES,
  type BridgeChangeSignal,
} from '@vscode-dsh-inside/protocol'
import { composeDshVscodeBridge } from '../../dsh-vscode-bridge/src/composition.js'
import type { IDshHostFacade, IDshRouteHandle, IDshUpgradeHandle } from '../../dsh-vscode-bridge/src/interfaces/dsh-host-facade.js'
import { WsHttpCarrier } from '../src/transport/carriers/ws-http-carrier.js'
import { LoopbackHostProbe } from '../src/transport/probes/loopback-host-probe.js'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

describe('WsHttpCarrier <-> dsh-vscode-bridge integration', () => {
  it('probes, fetches boot/bundle/api, streams items, and receives pushed change signals', async () => {
    const routes: IDshRouteHandle[] = []
    const upgrades = new Map<string, IDshUpgradeHandle>()
    let emitChange: (signal: BridgeChangeSignal) => void = () => {}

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
      upgrades.get(pathname)?.handler(req, socket as Duplex, head)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0

    const facade: IDshHostFacade = {
      dshVersion: '0.3.0-rc.4',
      port,
      registerRoute(route) {
        routes.push(route)
        return () => {}
      },
      registerUpgrade(route) {
        upgrades.set(route.path, route)
        return () => {}
      },
      getBootGraph: () => ({ rev: 'int-1', entries: [], batches: [] }),
      fetchBundle: () => new Response('console.log("ok")', { status: 200 }),
      dispatchApi: async () => new Response('{"result":"pong"}', { status: 200 }),
      async *openStream() {
        yield { seq: 1 }
        yield { seq: 2 }
      },
      onBundleRebuilt: () => () => {},
      onChangeSignal(listener) {
        emitChange = listener
        return () => {}
      },
      readFrontendIndex: async () => undefined,
      readFrontendAsset: async () => undefined,
    }

    const bridge = composeDshVscodeBridge(facade, { token: 'carrier-test-token' })
    const baseUrl = `http://127.0.0.1:${port}`
    const carrier = new WsHttpCarrier(() => ({ baseUrl, token: 'carrier-test-token' }))
    cleanups.push(async () => {
      carrier.dispose()
      bridge.dispose()
      await new Promise<void>(resolve => server.close(() => resolve()))
    })

    const probe = new LoopbackHostProbe()
    const probed = await probe.probe(baseUrl, 'carrier-test-token')
    expect(probed?.bridgeName).toBe('dsh-vscode-bridge')

    const boot = await carrier.fetchBoot()
    expect(boot.dshVersion).toBe('0.3.0-rc.4')

    const bundle = await carrier.fetchBundle('/plugins/??demo/client.js&rev=v1')
    expect(new TextDecoder().decode(bundle.body)).toBe('console.log("ok")')

    const api = await carrier.sendRequest({
      url: '/api/session/ping',
      method: 'POST',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode('{}'),
    })
    expect(new TextDecoder().decode(api.body)).toBe('{"result":"pong"}')

    const items: unknown[] = []
    const signals: BridgeChangeSignal[] = []
    carrier.onChangeSignal(s => signals.push(s))

    await new Promise<void>((resolve, reject) => {
      carrier.openStream('$events', {}, {
        onItem: (item) => {
          items.push(item)
          if (items.length === 1) {
            emitChange({ kind: 'file-changed', path: 'src/x.ts', action: 'created', sourceTool: 'write' })
          }
        },
        onEnd: () => resolve(),
        onError: msg => reject(new Error(msg)),
      })
    })

    await new Promise(resolve => setTimeout(resolve, 40))
    expect(items).toEqual([{ seq: 1 }, { seq: 2 }])
    expect(signals).toEqual([{ kind: 'file-changed', path: 'src/x.ts', action: 'created', sourceTool: 'write' }])
    expect(DSH_VSCODE_BRIDGE_ROUTES.ws).toBe('/dsh-vscode-bridge/ws')
  })
})
