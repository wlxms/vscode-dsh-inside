import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  DSH_VSCODE_BRIDGE_PROTOCOL_VERSION,
  type BridgeClientFrame,
  type BridgeServerFrame,
} from '@vscode-dsh-inside/protocol'
import type { IBridgeAuth } from '../interfaces/bridge-auth.js'
import type { IBridgeStreamMux } from '../interfaces/bridge-stream-mux.js'
import type { IDshHostFacade } from '../interfaces/dsh-host-facade.js'
import { BRIDGE_CAPABILITIES } from '../models/bridge-config.js'
import {
  WsFrameDecoder,
  computeWebSocketAccept,
  encodeCloseFrame,
  encodePongFrame,
  encodeTextFrame,
} from './ws-frame-codec.js'

type ActiveClient = {
  readonly socket: Duplex
  readonly streams: Map<string, AbortController>
  subscribedChanges: boolean
}

function writeHttpRejection(socket: Duplex, status: number, reason: string): void {
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

export class BridgeStreamMux implements IBridgeStreamMux {
  private readonly clients = new Set<ActiveClient>()
  private readonly disposers: (() => void)[] = []

  constructor(
    private readonly host: IDshHostFacade,
    private readonly auth: IBridgeAuth,
  ) {
    this.disposers.push(
      this.host.onBundleRebuilt((id, rev) => {
        this.broadcast({ type: 'bundle.rebuilt', id, rev }, false)
      }),
      this.host.onChangeSignal((event) => {
        this.broadcast({ type: 'session.change', event }, true)
      }),
    )
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const decision = this.auth.authorizeUpgrade(req)
    if (!decision.allowed) {
      writeHttpRejection(socket, decision.status, decision.reason)
      return
    }

    const rawKey = req.headers['sec-websocket-key']
    if (typeof rawKey !== 'string' || rawKey.length === 0) {
      writeHttpRejection(socket, 400, 'missing Sec-WebSocket-Key')
      return
    }

    const accept = computeWebSocketAccept(rawKey)
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'))

    const client: ActiveClient = {
      socket,
      streams: new Map(),
      subscribedChanges: false,
    }
    this.clients.add(client)

    this.send(client, {
      type: 'ready',
      protocolVersion: DSH_VSCODE_BRIDGE_PROTOCOL_VERSION,
      dshVersion: this.host.dshVersion,
      capabilities: BRIDGE_CAPABILITIES,
    })

    const decoder = new WsFrameDecoder()
    let fragments: Buffer[] = []
    const onData = (chunk: Buffer): void => {
      try {
        for (const frame of decoder.push(chunk)) {
          if (frame.opcode === 0x8) {
            socket.write(encodeCloseFrame(1000))
            socket.end()
            return
          }

          if (frame.opcode === 0x9) {
            socket.write(encodePongFrame(frame.payload))
            continue
          }

          if (frame.opcode === 0xA) continue
          if (frame.opcode === 0x1 || frame.opcode === 0x0) {
            fragments.push(frame.payload)
            if (!frame.fin) continue
            const raw = Buffer.concat(fragments).toString('utf8')
            fragments = []
            this.handleClientMessage(client, raw)
          }
        }
      } catch (error) {
        this.send(client, {
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        })
        socket.destroy()
      }
    }

    const cleanup = (): void => {
      this.clients.delete(client)
      for (const abort of client.streams.values()) abort.abort()
      client.streams.clear()
    }

    socket.on('data', onData)
    socket.once('close', cleanup)
    socket.once('error', cleanup)
    if (head.byteLength > 0) onData(head)
  }

  dispose(): void {
    for (const dispose of this.disposers) dispose()
    this.disposers.length = 0
    for (const client of [...this.clients]) {
      for (const abort of client.streams.values()) abort.abort()
      client.streams.clear()
      client.socket.destroy()
    }
    this.clients.clear()
  }

  private handleClientMessage(client: ActiveClient, raw: string): void {
    let frame: BridgeClientFrame
    try {
      frame = JSON.parse(raw) as BridgeClientFrame
    } catch {
      this.send(client, { type: 'error', message: 'invalid JSON frame' })
      return
    }

    if (frame.type === 'ping') {
      this.send(client, { type: 'pong' })
      return
    }

    if (frame.type === 'subscribe.changes') {
      client.subscribedChanges = true
      return
    }

    if (frame.type === 'stream.cancel') {
      const abort = client.streams.get(frame.streamId)
      if (!abort) return
      client.streams.delete(frame.streamId)
      abort.abort()
      return
    }

    if (frame.type === 'stream.open') {
      void this.pumpStream(client, frame.streamId, frame.endpoint, frame.payload)
    }
  }

  private async pumpStream(
    client: ActiveClient,
    streamId: string,
    endpoint: string,
    payload: unknown,
  ): Promise<void> {
    if (client.streams.has(streamId)) {
      this.send(client, { type: 'stream.error', streamId, message: `duplicate stream id "${streamId}"` })
      return
    }

    const controller = new AbortController()
    client.streams.set(streamId, controller)
    try {
      const iterable = await this.host.openStream(endpoint, payload, controller.signal)
      for await (const item of iterable) {
        if (controller.signal.aborted) break
        this.send(client, { type: 'stream.item', streamId, item })
      }
      if (!controller.signal.aborted) {
        this.send(client, { type: 'stream.end', streamId })
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        this.send(client, {
          type: 'stream.error',
          streamId,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      client.streams.delete(streamId)
    }
  }

  private broadcast(frame: BridgeServerFrame, changesOnly: boolean): void {
    for (const client of this.clients) {
      if (changesOnly && !client.subscribedChanges) continue
      this.send(client, frame)
    }
  }

  private send(client: ActiveClient, frame: BridgeServerFrame): void {
    if (client.socket.destroyed) return
    client.socket.write(encodeTextFrame(JSON.stringify(frame)))
  }
}
