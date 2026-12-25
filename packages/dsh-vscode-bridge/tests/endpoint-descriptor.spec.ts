import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME,
  DSH_VSCODE_BRIDGE_TOKEN_FILENAME,
  type IBridgeEndpointRecord,
} from '@vscode-dsh-inside/protocol'
import { publishBridgeEndpoint } from '../src/discovery/endpoint-descriptor.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('publishBridgeEndpoint discovery file', () => {
  it('writes endpoint metadata next to tokenFile and cleans it up on dispose', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-bridge-ep-'))
    tempDirs.push(dir)
    const tokenFile = path.join(dir, DSH_VSCODE_BRIDGE_TOKEN_FILENAME)
    const endpointFile = path.join(dir, DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME)

    const dispose = publishBridgeEndpoint({
      tokenFile,
      port: 14567,
      loopbackBaseUrl: 'http://127.0.0.1:14567',
      dshVersion: '0.3.0-rc.4',
    })

    const parsed = JSON.parse(await readFile(endpointFile, 'utf8')) as IBridgeEndpointRecord
    expect(parsed.baseUrl).toBe('http://127.0.0.1:14567')
    expect(parsed.port).toBe(14567)
    expect(parsed.pid).toBe(process.pid)

    dispose()
    expect(existsSync(endpointFile)).toBe(false)
  })
})
