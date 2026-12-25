export interface IBridgeHealthPayload {
  readonly ok: boolean
  readonly protocolVersion: number
  readonly dshVersion: string
  readonly bridgeName: string
  readonly capabilities: readonly string[]
}

export interface IBridgeBootPayload {
  readonly protocolVersion: number
  readonly dshVersion: string
  readonly boot: unknown
  readonly recovery?: unknown
  readonly frontendAssets?: readonly string[]
  readonly indexHtml?: string
}

export interface IBridgeHttpRequest {
  readonly url: string
  readonly method: string
  readonly headers: readonly (readonly [string, string])[]
  readonly body?: Uint8Array
}

export interface IBridgeHttpResponse {
  readonly status: number
  readonly headers: readonly (readonly [string, string])[]
  readonly body: Uint8Array
}
