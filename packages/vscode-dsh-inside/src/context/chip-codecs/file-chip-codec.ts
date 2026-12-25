import type { PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipCodec } from '../interfaces/chip-codec.js'
import { formatFileMention, normalizeMentionPath } from './mention-format.js'

function fileBase(rawPath: string): string {
  const normalized = normalizeMentionPath(rawPath)
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return normalized
  return normalized.slice(idx + 1)
}

export class FileChipCodec implements IChipCodec {
  readonly kind = 'file' as const

  serialize(chip: PromptChipData): SerializedPromptChip {
    if (chip.kind !== 'file') {
      throw new Error(`FileChipCodec received mismatched kind "${chip.kind}"`)
    }
    const mention = formatFileMention(chip.path)
    return {
      kind: 'file',
      label: chip.label ?? fileBase(chip.path),
      inlineToken: mention.token,
      chip,
    }
  }

  formatPromptFragment(chip: PromptChipData): string {
    return this.serialize(chip).inlineToken ?? ''
  }
}
