import {
  DSH_VSCODE_BRIDGE_ROUTES,
  DSH_VSCODE_BRIDGE_TOKEN_HEADER,
  type IBridgeHealthPayload,
} from '@vscode-dsh-inside/protocol'
import type { IHostProbe } from '../interfaces/host-probe.js'

export class LoopbackHostProbe implements IHostProbe {
  async probe(baseUrl: string, token: string): Promise<IBridgeHealthPayload | undefined> {
    const cleanBase = baseUrl.replace(/\/+$/, '')
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort() }, 2000)

    try {
      const headers: Record<string, string> = {}
      if (token.length > 0) headers[DSH_VSCODE_BRIDGE_TOKEN_HEADER] = token
      const res = await fetch(`${cleanBase}${DSH_VSCODE_BRIDGE_ROUTES.health}`, {
        method: 'GET',
        headers,
        signal: controller.signal,
      })
      if (!res.ok) return undefined
      const payload = (await res.json()) as Partial<IBridgeHealthPayload>
      if (payload.ok !== true || payload.bridgeName !== 'dsh-vscode-bridge') return undefined
      return payload as IBridgeHealthPayload
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }
}
