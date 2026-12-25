import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME,
  DSH_VSCODE_BRIDGE_PROTOCOL_VERSION,
  type IBridgeEndpointRecord,
} from '@vscode-dsh-inside/protocol'

export function publishBridgeEndpoint(params: {
  readonly tokenFile?: string
  readonly port: number
  readonly loopbackBaseUrl: string
  readonly dshVersion: string
}): () => void {
  if (!params.tokenFile || params.port <= 0) return () => {}

  const endpointPath = path.join(path.dirname(params.tokenFile), DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME)
  const record: IBridgeEndpointRecord = {
    protocolVersion: DSH_VSCODE_BRIDGE_PROTOCOL_VERSION,
    baseUrl: params.loopbackBaseUrl,
    port: params.port,
    pid: process.pid,
    dshVersion: params.dshVersion,
    tokenFile: params.tokenFile,
    updatedAt: Date.now(),
  }

  try {
    mkdirSync(path.dirname(endpointPath), { recursive: true })
    writeFileSync(endpointPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  } catch {
    return () => {}
  }

  return () => {
    try {
      if (!existsSync(endpointPath)) return
      const current = JSON.parse(readFileSync(endpointPath, 'utf8')) as Partial<IBridgeEndpointRecord>
      if (current.pid !== process.pid) return
      rmSync(endpointPath, { force: true })
    } catch {
      return
    }
  }
}
