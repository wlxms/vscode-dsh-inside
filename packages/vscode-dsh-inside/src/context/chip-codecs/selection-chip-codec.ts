import type { PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipCodec } from '../interfaces/chip-codec.js'
import { formatFileMention, normalizeMentionPath } from './mention-format.js'

function fileBase(rawPath: string): string {
  const normalized = normalizeMentionPath(rawPath)
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return normalized
  return normalized.slice(idx + 1)
}

export class SelectionChipCodec implements IChipCodec {
  readonly kind = 'selection' as const

  serialize(chip: PromptChipData): SerializedPromptChip {
    if (chip.kind !== 'selection') {
      throw new Error(`SelectionChipCodec received mismatched kind "${chip.kind}"`)
    }

    const normalized = normalizeMentionPath(chip.path)
    const rangeLabel = `${fileBase(normalized)}:${chip.startLine}-${chip.endLine}`
    const lang = chip.language ?? ''
    const contextBlock = [
      `<vscode-selection path="${normalized}" lines="${chip.startLine}-${chip.endLine}">`,
      `\`\`\`${lang}`,
      chip.text,
      '```',
      '</vscode-selection>',
    ].join('\n')

    return {
      kind: 'selection',
      label: rangeLabel,
      inlineToken: formatFileMention(normalized).token,
      contextBlock,
      chip,
    }
  }

  formatPromptFragment(chip: PromptChipData): string {
    const serialized = this.serialize(chip)
    return `${serialized.inlineToken ?? ''}\n${serialized.contextBlock ?? ''}`
  }
}
