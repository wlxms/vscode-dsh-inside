import type { PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipCodec } from '../interfaces/chip-codec.js'
import { formatDirectoryMention, normalizeMentionPath } from './mention-format.js'

function dirLabel(rawPath: string): string {
  const normalized = normalizeMentionPath(rawPath).replace(/\/+$/, '')
  const idx = normalized.lastIndexOf('/')
  const name = idx < 0 ? normalized : normalized.slice(idx + 1)
  return `${name || '.'}/`
}

export class DirectoryChipCodec implements IChipCodec {
  readonly kind = 'directory' as const

  serialize(chip: PromptChipData): SerializedPromptChip {
    if (chip.kind !== 'directory') {
      throw new Error(`DirectoryChipCodec received mismatched kind "${chip.kind}"`)
    }
    const mention = formatDirectoryMention(chip.path)
    return {
      kind: 'directory',
      label: chip.label ?? dirLabel(chip.path),
      inlineToken: mention.token,
      chip,
    }
  }

  formatPromptFragment(chip: PromptChipData): string {
    return this.serialize(chip).inlineToken ?? ''
  }
}
