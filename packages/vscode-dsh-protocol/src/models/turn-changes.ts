import type { ChangeEntryRecord } from './changes.js'

export const DSH_TURN_CHANGES_ROUTES = {
  prefix: '/dsh-turn-changes',
  list: '/dsh-turn-changes/list',
  diff: '/dsh-turn-changes/diff',
  accept: '/dsh-turn-changes/accept',
  reject: '/dsh-turn-changes/reject',
  acceptAll: '/dsh-turn-changes/accept-all',
  rejectAll: '/dsh-turn-changes/reject-all',
  acceptTurn: '/dsh-turn-changes/accept-turn',
  revertTurn: '/dsh-turn-changes/revert-turn',
  acceptTurnFile: '/dsh-turn-changes/accept-turn-file',
  revertTurnFile: '/dsh-turn-changes/revert-turn-file',
  checkpointPreview: '/dsh-turn-changes/checkpoint-preview',
  rollbackToTurn: '/dsh-turn-changes/rollback-to-turn',
  undoRollback: '/dsh-turn-changes/undo-rollback',
  inheritFork: '/dsh-turn-changes/inherit-fork',
  clearResolved: '/dsh-turn-changes/clear-resolved',
} as const

export type TurnChangeEntryRecord = {
  readonly path: string
  readonly absolutePath: string
  readonly action: 'created' | 'modified' | 'deleted'
  readonly origin: 'dsh-semantic' | 'workspace-baseline' | 'merged'
  readonly resolution: 'pending' | 'accepted' | 'reverted'
  readonly beforeHash?: string
  readonly afterHash?: string
  readonly added?: number
  readonly deleted?: number
  readonly binary?: boolean
  readonly sourceTool?: string
  readonly diff?: string
}

export type TurnHistoryStatus = 'active' | 'rolled-back'

export type TurnHistorySnapshot = {
  readonly id: string
  readonly sessionId: string
  readonly turn: number
  readonly status?: TurnHistoryStatus
  readonly startedAt: number
  readonly endedAt?: number
  readonly startSeq?: number
  readonly endSeq?: number
  readonly promptPreview?: string
  readonly changes: readonly TurnChangeEntryRecord[]
}

export type TurnRollbackSummaryRecord = {
  readonly id: string
  readonly targetTurn: number
  readonly createdAt: number
  readonly fileCount: number
}

export type TurnChangesListResponse = {
  readonly entries: readonly ChangeEntryRecord[]
  readonly turns: readonly TurnHistorySnapshot[]
  readonly rollbacks?: Readonly<Record<string, TurnRollbackSummaryRecord>>
}

export type TurnChangesDiffResponse = {
  readonly sessionId?: string
  readonly turn?: number
  readonly path: string
  readonly before: string
  readonly after: string
}

export type CheckpointActionKind =
  | 'restore'
  | 'delete'
  | 'skip-unchanged'
  | 'unrecoverable'
  | 'missing-blob'

export type CheckpointActionRecord = {
  readonly path: string
  readonly absolutePath: string
  readonly action: CheckpointActionKind
  readonly firstTurn: number
  readonly lastTurn: number
  readonly acceptedWillRevert: boolean
  readonly conflictManualEdit: boolean
  readonly defaultOverwrite: boolean
  readonly targetSha256?: string
  readonly liveSha256?: string
  readonly lastAfterSha256?: string
  readonly reason?: string
}

export type CheckpointPreviewResponse = {
  readonly sessionId: string
  readonly targetTurn: number
  readonly affectedTurns: readonly number[]
  readonly actions: readonly CheckpointActionRecord[]
  readonly acceptedCount: number
  readonly conflictCount: number
  readonly blockedReasons: readonly string[]
  readonly promptPreview?: string
  readonly startSeq?: number
  readonly canExecute: boolean
}

export type CheckpointRollbackRequest = {
  readonly sessionId: string
  readonly targetTurn: number
  readonly overwriteConflicts?: boolean
  readonly skipConflictPaths?: readonly string[]
  readonly revertAccepted?: boolean
  readonly rewindContext?: boolean
  readonly keepFiles?: boolean
}

export type CheckpointRollbackResponse = {
  readonly ok: boolean
  readonly rollbackId?: string
  readonly targetTurn: number
  readonly restoredCount: number
  readonly deletedCount: number
  readonly skippedCount: number
  readonly blockedReasons: readonly string[]
  readonly promptPreview?: string
  readonly startSeq?: number
  readonly contextRewound?: boolean
  readonly contextRewindNote?: string
  readonly entries: readonly ChangeEntryRecord[]
  readonly turns: readonly TurnHistorySnapshot[]
  readonly rollbacks?: Readonly<Record<string, TurnRollbackSummaryRecord>>
}

export type CheckpointUndoRequest = {
  readonly sessionId: string
  readonly rollbackId?: string
}

export type CheckpointUndoResponse = {
  readonly ok: boolean
  readonly rollbackId?: string
  readonly restoredCount: number
  readonly deletedCount: number
  readonly reactivatedTurns: readonly number[]
  readonly contextRestored?: boolean
  readonly entries: readonly ChangeEntryRecord[]
  readonly turns: readonly TurnHistorySnapshot[]
  readonly rollbacks?: Readonly<Record<string, TurnRollbackSummaryRecord>>
}

export type InheritForkRequest = {
  readonly childSessionId: string
  readonly parentSessionId: string
  readonly upToTurn?: number
}

export type InheritForkResponse = {
  readonly ok: boolean
  readonly inheritedTurns: number
  readonly entries: readonly ChangeEntryRecord[]
  readonly turns: readonly TurnHistorySnapshot[]
  readonly rollbacks?: Readonly<Record<string, TurnRollbackSummaryRecord>>
}
