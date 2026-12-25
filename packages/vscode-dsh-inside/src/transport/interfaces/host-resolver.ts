import type {
  BridgeConnectionConfig,
  HostStatusListener,
  ResolvedDshState,
} from '../models/transport-config.js'

export interface IDshHostResolver {
  current(): BridgeConnectionConfig
  resolve(options?: {
    readonly allowLaunch?: boolean
    readonly onStatus?: HostStatusListener
  }): Promise<ResolvedDshState>
  installAndStart(onStatus?: HostStatusListener): Promise<ResolvedDshState>
  dispose(): void
}
