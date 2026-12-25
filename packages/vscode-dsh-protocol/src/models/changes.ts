export type ChangeOrigin = 'dsh-semantic' | 'workspace-baseline' | 'merged'

export type ChangeAction = 'created' | 'modified' | 'deleted'

export type ChangeResolution = 'pending' | 'accepted' | 'reverted'

export type ChangeEntryRecord = {
  readonly id: string
  readonly path: string
  readonly absolutePath: string
  readonly action: ChangeAction
  readonly origin: ChangeOrigin
  readonly resolution: ChangeResolution
  readonly sessionId?: string
  readonly turn?: number
  readonly sourceTool?: string
  readonly diff?: string
  readonly hasBaseline: boolean
  readonly added?: number
  readonly deleted?: number
  readonly binary?: boolean
  readonly updatedAt: number
}
