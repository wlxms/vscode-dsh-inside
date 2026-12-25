import type {
  ChangeEntryRecord,
  TurnChangesDiffResponse,
  TurnChangesListResponse,
} from '@vscode-dsh-inside/protocol'

export interface ITurnChangesClient {
  entries(): readonly ChangeEntryRecord[]
  entryFor(path: string): ChangeEntryRecord | undefined
  watch(listener: (entries: readonly ChangeEntryRecord[]) => void): () => void
  refresh(): Promise<TurnChangesListResponse>
  diff(req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }): Promise<TurnChangesDiffResponse>
  accept(path: string): Promise<void>
  reject(path: string): Promise<void>
  acceptAll(): Promise<void>
  rejectAll(): Promise<void>
  dispose(): void
}
