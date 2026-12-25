import type { PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipCodec } from '../interfaces/chip-codec.js'
import { formatSessionMention } from './mention-format.js'

export class SessionChipCodec implements IChipCodec {
  readonly kind = 'session' as const

  serialize(chip: PromptChipData): SerializedPromptChip {
    if (chip.kind !== 'session') {
      throw new Error(`SessionChipCodec received mismatched kind "${chip.kind}"`)
    }
    const token = formatSessionMention(chip.sessionId, chip.label)
    return {
      kind: 'session',
      label: chip.label,
      inlineToken: token,
      chip,
    }
  }

  formatPromptFragment(chip: PromptChipData): string {
    return this.serialize(chip).inlineToken ?? ''
  }
}
