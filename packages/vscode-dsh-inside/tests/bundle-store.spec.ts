import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { StorageBundleStore } from '../src/transport/bundle-stores/storage-bundle-store.js'
import type { ITransportCarrier } from '../src/transport/interfaces/transport-carrier.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

function stubCarrier(fetchBundleImpl: ITransportCarrier['fetchBundle']): ITransportCarrier {
  return {
    health: async () => ({ ok: true, protocolVersion: 1, dshVersion: '0.3.0-rc.4', bridgeName: 'dsh-vscode-bridge', capabilities: [] }),
    fetchBoot: async () => ({ protocolVersion: 1, dshVersion: '0.3.0-rc.4', boot: {} }),
    fetchBundle: fetchBundleImpl,
    sendRequest: async () => ({ status: 200, headers: [], body: new Uint8Array() }),
    openStream: () => () => {},
    onChangeSignal: () => () => {},
    onBundleRebuilt: () => () => {},
    onConnectionState: () => () => {},
    connect: () => {},
    dispose: () => {},
  }
}

describe('StorageBundleStore caching (A7)', () => {
  it('caches bundles by rev, avoids duplicate fetches, and refetches on rev change', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-vscode-bundle-'))
    tempDirs.push(dir)

    const fetchBundle = vi.fn(async (url: string) => ({
      status: 200,
      headers: [['content-type', 'text/javascript']] as const,
      body: new Uint8Array(Buffer.from(`// bundle:${url}`)),
    }))
    const store = new StorageBundleStore(dir, stubCarrier(fetchBundle))

    const urlV1 = '/plugins/??@local/demo/client.js&rev=v1'
    const first = await store.resolveBundlePath(urlV1)
    const second = await store.resolveBundlePath(urlV1)
    expect(second).toBe(first)
    expect(fetchBundle).toHaveBeenCalledTimes(1)
    expect(await readFile(first, 'utf8')).toBe(`// bundle:${urlV1}`)

    const urlV2 = '/plugins/??@local/demo/client.js&rev=v2'
    const third = await store.resolveBundlePath(urlV2)
    expect(third).not.toBe(first)
    expect(fetchBundle).toHaveBeenCalledTimes(2)
  })
})
