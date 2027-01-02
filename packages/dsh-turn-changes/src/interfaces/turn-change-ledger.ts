import type {
  BridgeChangeSignal,
  ChangeEntryRecord,
  ITurnBaselineFile,
  TurnChangesDiffResponse,
  TurnChangesListResponse,
  TurnHistorySnapshot,
} from '@vscode-dsh-inside/protocol'
import type {
  SessionIndexDocumentV1,
  StoredRollbackSnapshot,
  TurnMetadataPatch,
} from '../models/index-schema.js'

export interface ITurnChangeLedger {
  all(): readonly ChangeEntryRecord[]
  turns(): readonly TurnHistorySnapshot[]
  snapshot(): TurnChangesListResponse
  watch(listener: (snapshot: TurnChangesListResponse) => void): () => void
  hydrate(): Promise<number>
  flush(): Promise<void>
  runExclusive<T>(sessionId: string, task: () => Promise<T>): Promise<T>
  exportSessionDocument(sessionId: string): SessionIndexDocumentV1 | undefined
  applyRollbackState(
    sessionId: string,
    targetTurn: number,
    rollbackSnapshot: StoredRollbackSnapshot,
  ): Promise<void>
  applyUndoRollbackState(sessionId: string, rollbackId?: string): Promise<readonly number[]>
  inheritFromParent(childSessionId: string, parentSessionId: string, upToTurn?: number): Promise<number>
  recordTurnMetadata(sessionId: string, turn: number, rootDir: string, meta: TurnMetadataPatch): void
  recordSignal(signal: BridgeChangeSignal, rootDir?: string): void
  captureTurnStart(sessionId: string, turn: number, rootDir: string, files: readonly ITurnBaselineFile[]): Promise<void>
  captureFileBefore(sessionId: string, turn: number, rootDir: string, file: ITurnBaselineFile): Promise<void>
  finalizeTurn(
    sessionId: string,
    turn: number,
    rootDir: string,
    currentFiles: readonly ITurnBaselineFile[],
    options?: { readonly touchedOnly?: boolean },
  ): Promise<void>
  diffFor(req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }): Promise<TurnChangesDiffResponse>
  accept(path: string, sessionId?: string): boolean
  reject(path: string, sessionId?: string): Promise<boolean>
  acceptTurn(sessionId: string, turn: number): number
  revertTurn(sessionId: string, turn: number): Promise<number>
  acceptFileInTurn(sessionId: string, turn: number, path: string): boolean
  revertFileInTurn(sessionId: string, turn: number, path: string): Promise<boolean>
  acceptAll(sessionId?: string): number
  rejectAll(sessionId?: string): Promise<number>
  clearResolved(): number
}
