import {
  DSH_TURN_CHANGES_ROUTES,
  type ChangeEntryRecord,
  type TurnChangesDiffResponse,
  type TurnChangesListResponse,
} from '@vscode-dsh-inside/protocol'
import type { ITransportCarrier } from '../../transport/interfaces/transport-carrier.js'
import type { ITurnChangesClient } from '../interfaces/turn-changes-client.js'

function normalizeKey(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

function decodeJson<T>(body: Uint8Array): T {
  return JSON.parse(new TextDecoder('utf-8').decode(body)) as T
}

export class BridgeTurnChangesClient implements ITurnChangesClient {
  private cached: readonly ChangeEntryRecord[] = []
  private readonly listeners = new Set<(entries: readonly ChangeEntryRecord[]) => void>()
  private readonly offSignal: () => void

  constructor(private readonly carrier: ITransportCarrier) {
    this.offSignal = this.carrier.onChangeSignal((signal) => {
      if (signal.kind !== 'turn-changes-updated') return
      this.applyEntries(signal.entries)
    })
  }

  entries(): readonly ChangeEntryRecord[] {
    return this.cached
  }

  entryFor(rawPath: string): ChangeEntryRecord | undefined {
    const key = normalizeKey(rawPath)
    return this.cached.find(entry => normalizeKey(entry.path) === key)
  }

  watch(listener: (entries: readonly ChangeEntryRecord[]) => void): () => void {
    this.listeners.add(listener)
    listener(this.cached)
    return () => { this.listeners.delete(listener) }
  }

  async refresh(): Promise<TurnChangesListResponse> {
    const res = await this.carrier.sendRequest({
      url: DSH_TURN_CHANGES_ROUTES.list,
      method: 'GET',
      headers: [],
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`turn-changes list failed: HTTP ${res.status}`)
    }
    const snap = decodeJson<TurnChangesListResponse>(res.body)
    this.applyEntries(snap.entries)
    return snap
  }

  async diff(req: {
    readonly path: string
    readonly sessionId?: string
    readonly turn?: number
  }): Promise<TurnChangesDiffResponse> {
    const params = new URLSearchParams({ path: normalizeKey(req.path) })
    if (req.sessionId) params.set('sessionId', req.sessionId)
    if (req.turn !== undefined) params.set('turn', String(req.turn))
    const res = await this.carrier.sendRequest({
      url: `${DSH_TURN_CHANGES_ROUTES.diff}?${params.toString()}`,
      method: 'GET',
      headers: [],
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`turn-changes diff failed: HTTP ${res.status}`)
    }
    return decodeJson<TurnChangesDiffResponse>(res.body)
  }

  async accept(path: string): Promise<void> {
    await this.mutate(DSH_TURN_CHANGES_ROUTES.accept, { path })
  }

  async reject(path: string): Promise<void> {
    await this.mutate(DSH_TURN_CHANGES_ROUTES.reject, { path })
  }

  async acceptAll(): Promise<void> {
    await this.mutate(DSH_TURN_CHANGES_ROUTES.acceptAll, {})
  }

  async rejectAll(): Promise<void> {
    await this.mutate(DSH_TURN_CHANGES_ROUTES.rejectAll, {})
  }

  dispose(): void {
    this.offSignal()
    this.listeners.clear()
  }

  private async mutate(url: string, body: unknown): Promise<void> {
    const res = await this.carrier.sendRequest({
      url,
      method: 'POST',
      headers: [['content-type', 'application/json']],
      body: new TextEncoder().encode(JSON.stringify(body)),
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`turn-changes mutation failed: HTTP ${res.status}`)
    }
    const snap = decodeJson<TurnChangesListResponse>(res.body)
    this.applyEntries(snap.entries)
  }

  private applyEntries(next: readonly ChangeEntryRecord[]): void {
    this.cached = next
    for (const listener of [...this.listeners]) listener(this.cached)
  }
}
