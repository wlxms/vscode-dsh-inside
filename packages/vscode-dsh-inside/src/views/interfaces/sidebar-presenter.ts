import type { PromptChipData } from '@vscode-dsh-inside/protocol'

export interface ISidebarPresenter {
  postChips(chips: readonly PromptChipData[]): void
  refreshConnection(): Promise<void>
  openFullWeb(): Promise<void>
  dispose(): void
}
