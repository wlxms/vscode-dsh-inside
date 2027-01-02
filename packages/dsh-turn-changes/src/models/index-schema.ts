import type {
  ChangeAction,
  ChangeEntryRecord,
  TurnChangeEntryRecord,
  TurnHistoryStatus,
} from '@vscode-dsh-inside/protocol'

export type StoredFileRefRecord = {
  readonly path: string
  readonly absolutePath: string
  readonly sha256: string
}

export type StoredBaselineRecord = {
  readonly path: string
  readonly absolutePath: string
  readonly existed: boolean
  readonly sha256: string
}

export type StoredSemanticRecord = {
  readonly path: string
  readonly action: ChangeAction
  readonly sourceTool?: string
  readonly diff?: string
}

export type StoredTurnStateRecord = {
  readonly id: string
  readonly sessionId: string
  readonly turn: number
  readonly rootDir: string
  readonly status: TurnHistoryStatus
  readonly startedAt: number
  readonly endedAt?: number
  readonly startSeq?: number
  readonly endSeq?: number
  readonly promptPreview?: string
  readonly beforeCaptured: boolean
  readonly touchedOnly: boolean
  readonly beforeMap: readonly StoredFileRefRecord[]
  readonly missingBeforeKeys: readonly string[]
  readonly afterMap: readonly StoredFileRefRecord[]
  readonly semanticByPath: readonly StoredSemanticRecord[]
  readonly changes: readonly TurnChangeEntryRecord[]
}

export type StoredRollbackFileRecord = {
  readonly path: string
  readonly absolutePath: string
  readonly existedBeforeRollback: boolean
  readonly sha256BeforeRollback: string
}

export type StoredRollbackSnapshot = {
  readonly id: string
  readonly createdAt: number
  readonly targetTurn: number
  readonly affectedTurns?: readonly number[]
  readonly contextRewound?: boolean
  readonly files: readonly StoredRollbackFileRecord[]
}

export type SessionIndexDocumentV1 = {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly rootDir: string
  readonly updatedAt: number
  readonly parentSessionId?: string
  readonly inheritedUpToTurn?: number
  readonly baselines: readonly StoredBaselineRecord[]
  readonly entries: readonly ChangeEntryRecord[]
  readonly turns: readonly StoredTurnStateRecord[]
  readonly lastRollback?: StoredRollbackSnapshot
}

export type TurnMetadataPatch = {
  readonly startSeq?: number
  readonly endSeq?: number
  readonly promptPreview?: string
}
