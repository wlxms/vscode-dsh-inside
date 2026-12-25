import type { PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'

export interface IChipCodec {
  readonly kind: PromptChipData['kind']
  serialize(chip: PromptChipData): SerializedPromptChip
  formatPromptFragment(chip: PromptChipData): string
}
