export type BridgeConnectionConfig = {
  readonly baseUrl: string
  readonly token: string
}

export type CachedBundleRecord = {
  readonly cacheKey: string
  readonly filePath: string
  readonly rev: string
}

export type ResolvedDshState =
  | {
      readonly status: 'ready'
      readonly config: BridgeConnectionConfig
      readonly source: 'configured' | 'discovered' | 'launched'
      readonly dshVersion: string
    }
  | {
      readonly status: 'missing-dsh'
      readonly message: string
    }
  | {
      readonly status: 'error'
      readonly message: string
    }

export type ExplicitBridgeSettings = {
  readonly baseUrl: string
  readonly token: string
  readonly tokenFile: string
  readonly startCommand: string
}

export type HostStatusListener = (message: string) => void
