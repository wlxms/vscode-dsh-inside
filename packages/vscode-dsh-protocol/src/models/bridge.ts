import type { ChangeEntryRecord } from './changes.js'

export const DSH_VSCODE_BRIDGE_PROTOCOL_VERSION = 1 as const

export const DSH_VSCODE_BRIDGE_TOKEN_HEADER = 'x-dsh-vscode-bridge-token' as const

export const DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME = 'dsh-vscode-bridge.endpoint.json' as const

export const DSH_VSCODE_BRIDGE_TOKEN_FILENAME = 'dsh-vscode-bridge.token' as const

export type IBridgeEndpointRecord = {
  readonly protocolVersion: number
  readonly baseUrl: string
  readonly port: number
  readonly pid: number
  readonly dshVersion: string
  readonly tokenFile?: string
  readonly updatedAt: number
}

export const DSH_VSCODE_BRIDGE_ROUTES = {
  prefix: '/dsh-vscode-bridge',
  health: '/dsh-vscode-bridge/health',
  boot: '/dsh-vscode-bridge/boot',
  bundle: '/dsh-vscode-bridge/bundle',
  api: '/dsh-vscode-bridge/api',
  proxy: '/dsh-vscode-bridge/proxy',
  ws: '/dsh-vscode-bridge/ws',
  remoteStream: '/.dsh/remote-stream',
} as const

export const DSH_VSCODE_DIFF_SCHEME = 'dsh-vscode-diff' as const

export type BridgeClientFrame =
  | {
      readonly type: 'stream.open'
      readonly streamId: string
      readonly endpoint: string
      readonly payload: unknown
    }
  | {
      readonly type: 'stream.cancel'
      readonly streamId: string
    }
  | {
      readonly type: 'subscribe.changes'
    }
  | {
      readonly type: 'ping'
    }

export type BridgeServerFrame =
  | {
      readonly type: 'ready'
      readonly protocolVersion: number
      readonly dshVersion: string
      readonly capabilities: readonly string[]
    }
  | {
      readonly type: 'stream.item'
      readonly streamId: string
      readonly item: unknown
    }
  | {
      readonly type: 'stream.end'
      readonly streamId: string
    }
  | {
      readonly type: 'stream.error'
      readonly streamId: string
      readonly message: string
      readonly code?: string
    }
  | {
      readonly type: 'bundle.rebuilt'
      readonly id: string
      readonly rev: string
    }
  | {
      readonly type: 'session.change'
      readonly event: BridgeChangeSignal
    }
  | {
      readonly type: 'pong'
    }
  | {
      readonly type: 'error'
      readonly message: string
    }

export type BridgeChangeSignal =
  | {
      readonly kind: 'turn-start'
      readonly sessionId: string
      readonly turn: number
      readonly cwd?: string
    }
  | {
      readonly kind: 'turn-end'
      readonly sessionId: string
      readonly turn: number
      readonly reason?: string
    }
  | {
      readonly kind: 'file-changed'
      readonly sessionId?: string
      readonly turn?: number
      readonly path: string
      readonly action: 'created' | 'modified' | 'deleted'
      readonly diff?: string
      readonly sourceTool?: string
    }
  | {
      readonly kind: 'deliverable'
      readonly sessionId: string
      readonly turn: number
      readonly paths: readonly string[]
    }
  | {
      readonly kind: 'turn-changes-updated'
      readonly pendingCount: number
      readonly entries: readonly ChangeEntryRecord[]
    }
