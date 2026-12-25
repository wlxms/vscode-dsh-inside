import type { PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipCodec } from '../interfaces/chip-codec.js'
import { normalizeMentionPath } from './mention-format.js'

export class DependencyChipCodec implements IChipCodec {
  readonly kind = 'dependency' as const

  serialize(chip: PromptChipData): SerializedPromptChip {
    if (chip.kind !== 'dependency') {
      throw new Error(`DependencyChipCodec received mismatched kind "${chip.kind}"`)
    }

    const manifest = normalizeMentionPath(chip.manifestPath)
    const contextBlock = `<vscode-dependency ecosystem="${chip.ecosystem}" name="${chip.name}" version="${chip.version}" section="${chip.section}" manifest="${manifest}" />`

    return {
      kind: 'dependency',
      label: `${chip.name}@${chip.version}`,
      contextBlock,
      chip,
    }
  }

  formatPromptFragment(chip: PromptChipData): string {
    return this.serialize(chip).contextBlock ?? ''
  }
}
