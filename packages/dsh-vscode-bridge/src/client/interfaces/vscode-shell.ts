import type { ChangeEntryRecord, SerializedPromptChip, VscodeThemeMode } from '@vscode-dsh-inside/protocol'

export interface IThemeSink {
  applyTheme(mode: VscodeThemeMode): void
  installCompactStyles(): () => void
  applyWorkspaceFilter(workspaceId: string): () => void
}

export interface IChipSink {
  insert(chips: readonly SerializedPromptChip[]): void
  dispose(): void
}

export interface IReviewBarSink {
  update(entries: readonly ChangeEntryRecord[]): void
  dispose(): void
}
