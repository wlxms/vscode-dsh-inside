export type BridgeAuthDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly status: 401 | 403; readonly reason: string }

export type BridgeConfig = {
  readonly token?: string
  readonly tokenFile?: string
  readonly dshVersion?: string
  readonly proxyAllowPrefixes?: readonly string[]
  readonly rpcAllowChannels?: readonly string[]
  readonly frontendDistDir?: string
  readonly loopbackBaseUrl?: string
}

export const DEFAULT_RPC_ALLOW_CHANNELS = [
  '/dsh-ppt',
  '/kimi-ppt',
] as const

export const DEFAULT_PROXY_ALLOW_PREFIXES = [
  '/dsh-turn-changes/',
  '/coderef/',
  '/dsh-ppt/previews/',
  '/dsh-ide/',
  '/assets/',
  '/favicon.svg',
  '/manifest.webmanifest',
] as const

export const WS_MAX_FRAME_BYTES = 16 * 1024 * 1024

export const BRIDGE_NAME = 'dsh-vscode-bridge' as const

export const BRIDGE_CAPABILITIES = [
  'boot',
  'bundle',
  'api-rpc',
  'stream-mux',
  'bundle-rebuilt',
  'session-change',
  'proxy-allowlist',
] as const
