import type { PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipCodec } from '../interfaces/chip-codec.js'
import { normalizeMentionPath } from './mention-format.js'

function fileBase(rawPath: string): string {
  const normalized = normalizeMentionPath(rawPath)
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return normalized
  return normalized.slice(idx + 1)
}

export class DiagnosticChipCodec implements IChipCodec {
  readonly kind = 'diagnostic' as const

  serialize(chip: PromptChipData): SerializedPromptChip {
    if (chip.kind !== 'diagnostic') {
      throw new Error(`DiagnosticChipCodec received mismatched kind "${chip.kind}"`)
    }

    const normalized = normalizeMentionPath(chip.path)
    const codeAttr = chip.code ? ` code="${chip.code}"` : ''
    const contextBlock = `<vscode-diagnostic severity="${chip.severity}" path="${normalized}" line="${chip.line}"${codeAttr}>${chip.message}</vscode-diagnostic>`

    return {
      kind: 'diagnostic',
      label: `${chip.severity} ${fileBase(normalized)}:${chip.line}`,
      contextBlock,
      chip,
    }
  }

  formatPromptFragment(chip: PromptChipData): string {
    return this.serialize(chip).contextBlock ?? ''
  }
}
