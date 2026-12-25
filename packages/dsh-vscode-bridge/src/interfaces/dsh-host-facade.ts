import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { BridgeChangeSignal } from '@vscode-dsh-inside/protocol'

export interface IDshRouteHandle {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

export interface IDshUpgradeHandle {
  readonly path: string
  readonly handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
}

export interface IDshHostFacade {
  readonly dshVersion: string
  readonly port: number
  readonly recovery?: unknown
  registerRoute(route: IDshRouteHandle): () => void
  registerUpgrade(route: IDshUpgradeHandle): () => void
  getBootGraph(): unknown
  fetchBundle(request: Request): Promise<Response> | Response
  dispatchApi(request: Request): Promise<Response> | Response
  dispatchChannel?(channel: string, request: Request): Promise<Response> | Response
  dispatchWebRoute?(channel: string, req: IncomingMessage, res: ServerResponse, rewrittenUrl: string): Promise<boolean> | boolean
  openStream(endpoint: string, payload: unknown, signal: AbortSignal): Promise<AsyncIterable<unknown>> | AsyncIterable<unknown>
  onBundleRebuilt(listener: (id: string, rev: string) => void): () => void
  onChangeSignal(listener: (signal: BridgeChangeSignal) => void): () => void
  readFrontendIndex(): Promise<string | undefined>
  readFrontendAsset(pathname: string): Promise<{ readonly contentType: string; readonly body: Uint8Array } | undefined>
}
