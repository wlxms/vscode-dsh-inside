import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

export interface IBridgeStreamMux {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void
  dispose(): void
}
