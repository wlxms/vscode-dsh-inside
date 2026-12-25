import {
  DSH_VSCODE_BRIDGE_ROUTES,
  DSH_VSCODE_BRIDGE_TOKEN_HEADER,
  type BridgeChangeSignal,
  type BridgeClientFrame,
  type BridgeServerFrame,
  type IBridgeBootPayload,
  type IBridgeHealthPayload,
  type IBridgeHttpRequest,
  type IBridgeHttpResponse,
} from '@vscode-dsh-inside/protocol'
import type { ITransportCarrier } from '../interfaces/transport-carrier.js'
import type { BridgeConnectionConfig } from '../models/transport-config.js'

type StreamHandler = {
  readonly onItem: (item: unknown) => void
  readonly onEnd: () => void
  readonly onError: (message: string) => void
}

function toWebSocketUrl(baseUrl: string, token: string): string {
  const parsed = new URL(baseUrl)
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  parsed.pathname = DSH_VSCODE_BRIDGE_ROUTES.ws
  if (token.length > 0) parsed.searchParams.set('token', token)
  return parsed.toString()
}

function normalizeBridgePath(rawUrl: string): string {
  const normalized = rawUrl.startsWith('./') ? `/${rawUrl.slice(2)}` : rawUrl
  if (normalized.startsWith(DSH_VSCODE_BRIDGE_ROUTES.prefix)) return normalized
  if (normalized.startsWith('/api/') || normalized === '/api') {
    return `${DSH_VSCODE_BRIDGE_ROUTES.api}${normalized.slice('/api'.length)}`
  }
  if (normalized.startsWith('/plugins/')) {
    const query = normalized.slice('/plugins/'.length)
    return `${DSH_VSCODE_BRIDGE_ROUTES.bundle}?path=${encodeURIComponent(query)}`
  }
  if (normalized.startsWith('plugins/')) {
    const query = normalized.slice('plugins/'.length)
    return `${DSH_VSCODE_BRIDGE_ROUTES.bundle}?path=${encodeURIComponent(query)}`
  }
  const clean = normalized.startsWith('/') ? normalized : `/${normalized}`
  return `${DSH_VSCODE_BRIDGE_ROUTES.proxy}${clean}`
}

export class WsHttpCarrier implements ITransportCarrier {
  private socket: WebSocket | undefined
  private connected = false
  private disposed = false
  private streamSeq = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private readonly streamHandlers = new Map<string, StreamHandler>()
  private readonly pendingFrames: BridgeClientFrame[] = []
  private readonly changeListeners = new Set<(signal: BridgeChangeSignal) => void>()
  private readonly bundleListeners = new Set<(id: string, rev: string) => void>()
  private readonly stateListeners = new Set<(connected: boolean, message?: string) => void>()

  constructor(private readonly getConfig: () => BridgeConnectionConfig) {}

  async health(): Promise<IBridgeHealthPayload> {
    const response = await this.rawFetch(DSH_VSCODE_BRIDGE_ROUTES.health, 'GET', [])
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`bridge health check failed: HTTP ${response.status}`)
    }
    return JSON.parse(Buffer.from(response.body).toString('utf8')) as IBridgeHealthPayload
  }

  async fetchBoot(): Promise<IBridgeBootPayload> {
    const response = await this.rawFetch(DSH_VSCODE_BRIDGE_ROUTES.boot, 'GET', [])
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`bridge boot fetch failed: HTTP ${response.status}`)
    }
    return JSON.parse(Buffer.from(response.body).toString('utf8')) as IBridgeBootPayload
  }

  async fetchBundle(bundleUrl: string): Promise<IBridgeHttpResponse> {
    const encoded = encodeURIComponent(bundleUrl)
    return this.rawFetch(`${DSH_VSCODE_BRIDGE_ROUTES.bundle}?url=${encoded}`, 'GET', [])
  }

  async sendRequest(request: IBridgeHttpRequest, signal?: AbortSignal): Promise<IBridgeHttpResponse> {
    return this.rawFetch(normalizeBridgePath(request.url), request.method, request.headers, request.body, signal)
  }

  openStream(endpoint: string, payload: unknown, handlers: StreamHandler): () => void {
    this.streamSeq += 1
    const streamId = `s-${this.streamSeq}`
    this.streamHandlers.set(streamId, handlers)
    this.sendFrame({ type: 'stream.open', streamId, endpoint, payload })
    this.connect()

    return () => {
      if (!this.streamHandlers.delete(streamId)) return
      this.sendFrame({ type: 'stream.cancel', streamId })
    }
  }

  onChangeSignal(listener: (signal: BridgeChangeSignal) => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  onBundleRebuilt(listener: (id: string, rev: string) => void): () => void {
    this.bundleListeners.add(listener)
    return () => { this.bundleListeners.delete(listener) }
  }

  onConnectionState(listener: (connected: boolean, message?: string) => void): () => void {
    this.stateListeners.add(listener)
    listener(this.connected)
    return () => { this.stateListeners.delete(listener) }
  }

  connect(): void {
    if (this.disposed) return
    if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return
    }

    const config = this.getConfig()
    const ws = new WebSocket(toWebSocketUrl(config.baseUrl, config.token))
    this.socket = ws

    ws.addEventListener('open', () => {
      if (this.socket !== ws) return
      this.setConnected(true)
      this.sendFrame({ type: 'subscribe.changes' })
      this.flushPending()
    })

    ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string') return
      this.handleServerMessage(event.data)
    })

    ws.addEventListener('close', () => {
      if (this.socket !== ws) return
      this.socket = undefined
      this.setConnected(false, 'Disconnected from dsh-vscode-bridge')
      this.failActiveStreams('Bridge WebSocket closed')
      this.scheduleReconnect()
    })

    ws.addEventListener('error', () => {
      if (this.socket !== ws) return
      this.setConnected(false, 'Bridge WebSocket error')
    })
  }

  dispose(): void {
    this.disposed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.failActiveStreams('Bridge carrier disposed')
    this.socket?.close()
    this.socket = undefined
    this.pendingFrames.length = 0
  }

  private async rawFetch(
    pathnameWithQuery: string,
    method: string,
    headers: readonly (readonly [string, string])[],
    body?: Uint8Array,
    signal?: AbortSignal,
  ): Promise<IBridgeHttpResponse> {
    const config = this.getConfig()
    const cleanBase = config.baseUrl.replace(/\/+$/, '')
    const outgoing = new Headers()
    for (const [k, v] of headers) {
      if (k.toLowerCase() === 'accept-encoding') continue
      outgoing.set(k, v)
    }
    outgoing.set('accept-encoding', 'identity')
    if (config.token.length > 0) outgoing.set(DSH_VSCODE_BRIDGE_TOKEN_HEADER, config.token)

    const init: RequestInit = { method, headers: outgoing, signal }
    if (body && method !== 'GET' && method !== 'HEAD') {
      init.body = Buffer.from(body)
    }

    const res = await fetch(`${cleanBase}${pathnameWithQuery}`, init)
    const responseBody = new Uint8Array(await res.arrayBuffer())
    const responseHeaders: [string, string][] = []
    res.headers.forEach((value, key) => {
      const lower = key.toLowerCase()
      if (lower === 'content-encoding' || lower === 'transfer-encoding' || lower === 'content-length') return
      responseHeaders.push([key, value])
    })
    responseHeaders.push(['content-length', String(responseBody.byteLength)])
    return {
      status: res.status,
      headers: responseHeaders,
      body: responseBody,
    }
  }

  private sendFrame(frame: BridgeClientFrame): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(frame))
      return
    }
    this.pendingFrames.push(frame)
  }

  private flushPending(): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return
    while (this.pendingFrames.length > 0) {
      const next = this.pendingFrames.shift()
      if (!next) continue
      this.socket.send(JSON.stringify(next))
    }
  }

  private handleServerMessage(raw: string): void {
    let frame: BridgeServerFrame
    try {
      frame = JSON.parse(raw) as BridgeServerFrame
    } catch {
      return
    }

    if (frame.type === 'stream.item') {
      this.streamHandlers.get(frame.streamId)?.onItem(frame.item)
      return
    }

    if (frame.type === 'stream.end') {
      const handler = this.streamHandlers.get(frame.streamId)
      this.streamHandlers.delete(frame.streamId)
      handler?.onEnd()
      return
    }

    if (frame.type === 'stream.error') {
      const handler = this.streamHandlers.get(frame.streamId)
      this.streamHandlers.delete(frame.streamId)
      handler?.onError(frame.message)
      return
    }

    if (frame.type === 'session.change') {
      for (const listener of [...this.changeListeners]) listener(frame.event)
      return
    }

    if (frame.type === 'bundle.rebuilt') {
      for (const listener of [...this.bundleListeners]) listener(frame.id, frame.rev)
    }
  }

  private failActiveStreams(message: string): void {
    const handlers = [...this.streamHandlers.values()]
    this.streamHandlers.clear()
    for (const handler of handlers) handler.onError(message)
  }

  private setConnected(connected: boolean, message?: string): void {
    this.connected = connected
    for (const listener of [...this.stateListeners]) listener(connected, message)
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer) return
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.connect()
    }, 2000)
  }
}
