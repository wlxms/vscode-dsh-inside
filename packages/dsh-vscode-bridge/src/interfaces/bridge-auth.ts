import type { IncomingMessage } from 'node:http'
import type { BridgeAuthDecision } from '../models/bridge-config.js'

export interface IBridgeAuth {
  readonly token: string
  authorizeHttp(req: IncomingMessage): BridgeAuthDecision
  authorizeUpgrade(req: IncomingMessage): BridgeAuthDecision
}
