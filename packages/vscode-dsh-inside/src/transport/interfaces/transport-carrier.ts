import type {
  BridgeChangeSignal,
  IBridgeBootPayload,
  IBridgeHealthPayload,
  IBridgeHttpRequest,
  IBridgeHttpResponse,
} from '@vscode-dsh-inside/protocol'

export interface ITransportCarrier {
  health(): Promise<IBridgeHealthPayload>
  fetchBoot(): Promise<IBridgeBootPayload>
  fetchBundle(bundleUrl: string): Promise<IBridgeHttpResponse>
  sendRequest(request: IBridgeHttpRequest, signal?: AbortSignal): Promise<IBridgeHttpResponse>
  openStream(
    endpoint: string,
    payload: unknown,
    handlers: {
      readonly onItem: (item: unknown) => void
      readonly onEnd: () => void
      readonly onError: (message: string) => void
    },
  ): () => void
  onChangeSignal(listener: (signal: BridgeChangeSignal) => void): () => void
  onBundleRebuilt(listener: (id: string, rev: string) => void): () => void
  onConnectionState(listener: (connected: boolean, message?: string) => void): () => void
  connect(): void
  dispose(): void
}
