import { describe, expect, it } from 'vitest'
import {
  DSH_TURN_CHANGES_ROUTES,
  type BridgeChangeSignal,
  type IBridgeHttpRequest,
  type IBridgeHttpResponse,
} from '@vscode-dsh-inside/protocol'
import { BridgeTurnChangesClient } from '../src/diff/clients/bridge-turn-changes-client.js'
import { buildTurnDiffUriPath, parseTurnDiffUri } from '../src/diff/uri/diff-uri-codec.js'
import type { ITransportCarrier } from '../src/transport/interfaces/transport-carrier.js'

function jsonResponse(body: unknown): IBridgeHttpResponse {
  return {
    status: 200,
    headers: [['content-type', 'application/json']],
    body: new TextEncoder().encode(JSON.stringify(body)),
  }
}

describe('BridgeTurnChangesClient and diff URI codec', () => {
  it('syncs list/diff/mutations via ITransportCarrier and live turn-changes-updated signals', async () => {
    const requests: IBridgeHttpRequest[] = []
    let signalListener: ((signal: BridgeChangeSignal) => void) | undefined

    const entry = {
      path: 'src/a.ts',
      absolutePath: '/ws/src/a.ts',
      action: 'modified' as const,
      origin: 'merged' as const,
      resolution: 'pending' as const,
      updatedAt: 1,
    }

    const fakeCarrier: ITransportCarrier = {
      health: async () => ({ protocolVersion: 1, dshVersion: '0.3.0-rc.4', ok: true }),
      fetchBoot: async () => ({ protocolVersion: 1, dshVersion: '0.3.0-rc.4', boot: {} }),
      fetchBundle: async () => jsonResponse({}),
      async sendRequest(req) {
        requests.push(req)
        if (req.url === DSH_TURN_CHANGES_ROUTES.list) {
          return jsonResponse({ entries: [entry], turns: [] })
        }
        if (req.url.startsWith(DSH_TURN_CHANGES_ROUTES.diff)) {
          return jsonResponse({ path: 'src/a.ts', sessionId: 's1', turn: 1, before: 'old', after: 'new' })
        }
        return jsonResponse({ entries: [{ ...entry, resolution: 'accepted' }], turns: [] })
      },
      openStream: () => () => undefined,
      onChangeSignal(listener) {
        signalListener = listener
        return () => { signalListener = undefined }
      },
      onBundleRebuilt: () => () => undefined,
      onConnectionState: () => () => undefined,
      connect: () => undefined,
      dispose: () => undefined,
    }

    const client = new BridgeTurnChangesClient(fakeCarrier)
    const snapshots: number[] = []
    const off = client.watch(entries => snapshots.push(entries.length))

    await client.refresh()
    expect(client.entryFor('./src\\a.ts')?.path).toBe('src/a.ts')

    const diff = await client.diff({ path: 'src/a.ts', sessionId: 's1', turn: 1 })
    expect(diff.before).toBe('old')
    expect(diff.after).toBe('new')

    await client.accept('src/a.ts')
    expect(client.entryFor('src/a.ts')?.resolution).toBe('accepted')
    expect(requests.map(r => r.url)).toContain(DSH_TURN_CHANGES_ROUTES.accept)

    signalListener?.({ kind: 'turn-changes-updated', pendingCount: 0, entries: [] })
    expect(client.entries()).toHaveLength(0)
    expect(snapshots.length).toBeGreaterThanOrEqual(4)

    off()
    client.dispose()
  })

  it('round-trips latest and per-turn diff URIs cleanly', () => {
    const turnUri = buildTurnDiffUriPath('before', 'src/hello world.ts', 'sess/1', 3)
    expect(parseTurnDiffUri(turnUri.authority, turnUri.path)).toEqual({
      side: 'before',
      path: 'src/hello world.ts',
      sessionId: 'sess/1',
      turn: 3,
    })

    const latestUri = buildTurnDiffUriPath('after', 'pkg/a.ts')
    expect(parseTurnDiffUri(latestUri.authority, latestUri.path)).toEqual({
      side: 'after',
      path: 'pkg/a.ts',
    })
  })
})
