import type { IChipCodec } from '../interfaces/chip-codec.js'
import type { IContextRegistry } from '../interfaces/context-registry.js'
import type { IDependencyReader } from '../interfaces/dependency-reader.js'
import type { IDependencyItem, PromptChipData, SerializedPromptChip } from '@vscode-dsh-inside/protocol'

function basenameOf(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  const idx = normalized.lastIndexOf('/')
  if (idx < 0) return normalized
  return normalized.slice(idx + 1)
}

export class ContextRegistry implements IContextRegistry {
  private readonly codecs = new Map<PromptChipData['kind'], IChipCodec>()
  private readonly readersByManifest = new Map<string, IDependencyReader>()
  private readonly readersByEcosystem = new Map<string, IDependencyReader>()

  registerCodec(codec: IChipCodec): () => void {
    if (this.codecs.has(codec.kind)) {
      throw new Error(`context-registry: duplicate chip codec for kind "${codec.kind}"`)
    }
    this.codecs.set(codec.kind, codec)
    return () => {
      if (this.codecs.get(codec.kind) === codec) this.codecs.delete(codec.kind)
    }
  }

  registerReader(reader: IDependencyReader): () => void {
    if (this.readersByEcosystem.has(reader.ecosystem)) {
      throw new Error(`context-registry: duplicate dependency reader "${reader.ecosystem}"`)
    }

    for (const manifestName of reader.manifestNames) {
      const key = manifestName.toLowerCase()
      if (this.readersByManifest.has(key)) {
        throw new Error(`context-registry: duplicate manifest binding "${manifestName}"`)
      }
    }

    this.readersByEcosystem.set(reader.ecosystem, reader)
    for (const manifestName of reader.manifestNames) {
      this.readersByManifest.set(manifestName.toLowerCase(), reader)
    }

    return () => {
      if (this.readersByEcosystem.get(reader.ecosystem) !== reader) return
      this.readersByEcosystem.delete(reader.ecosystem)
      for (const manifestName of reader.manifestNames) {
        this.readersByManifest.delete(manifestName.toLowerCase())
      }
    }
  }

  serializeChip(chip: PromptChipData): SerializedPromptChip {
    const codec = this.codecs.get(chip.kind)
    if (!codec) {
      throw new Error(`context-registry: no codec registered for chip kind "${chip.kind}"`)
    }
    return codec.serialize(chip)
  }

  composePrompt(text: string, chips: readonly PromptChipData[]): string {
    const inlineParts: string[] = []
    const contextBlocks: string[] = []

    for (const chip of chips) {
      const serialized = this.serializeChip(chip)
      if (serialized.inlineToken) inlineParts.push(serialized.inlineToken)
      if (serialized.contextBlock) contextBlocks.push(serialized.contextBlock)
    }

    const sections: string[] = []
    const trimmedText = text.trim()
    const head = [inlineParts.join(' '), trimmedText].filter(part => part.length > 0).join(' ')
    if (head.length > 0) sections.push(head)
    if (contextBlocks.length > 0) sections.push(contextBlocks.join('\n\n'))
    return sections.join('\n\n')
  }

  findReader(manifestPath: string): string | undefined {
    const reader = this.readersByManifest.get(basenameOf(manifestPath).toLowerCase())
    return reader?.ecosystem
  }

  parseManifest(manifestPath: string, content: string): readonly IDependencyItem[] {
    const reader = this.readersByManifest.get(basenameOf(manifestPath).toLowerCase())
    if (!reader) return []
    return reader.parse(manifestPath, content)
  }

  supportedManifestNames(): readonly string[] {
    const names = new Set<string>()
    for (const reader of this.readersByEcosystem.values()) {
      for (const name of reader.manifestNames) names.add(name)
    }
    return [...names]
  }
}
