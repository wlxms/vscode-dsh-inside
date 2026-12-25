import type { IDependencyItem, PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'

export interface IContextRegistry {
  serializeChip(chip: PromptChipData): SerializedPromptChip
  composePrompt(text: string, chips: readonly PromptChipData[]): string
  findReader(manifestPath: string): string | undefined
  parseManifest(manifestPath: string, content: string): readonly IDependencyItem[]
  supportedManifestNames(): readonly string[]
}
