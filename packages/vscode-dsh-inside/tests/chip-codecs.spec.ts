import { describe, expect, it } from 'vitest'
import { DependencyChipCodec } from '../src/context/chip-codecs/dependency-chip-codec.js'
import { DiagnosticChipCodec } from '../src/context/chip-codecs/diagnostic-chip-codec.js'
import { DirectoryChipCodec } from '../src/context/chip-codecs/directory-chip-codec.js'
import { FileChipCodec } from '../src/context/chip-codecs/file-chip-codec.js'
import { SelectionChipCodec } from '../src/context/chip-codecs/selection-chip-codec.js'
import { SessionChipCodec } from '../src/context/chip-codecs/session-chip-codec.js'
import { ContextRegistry } from '../src/context/factories/context-registry.js'

function createRegistry(): ContextRegistry {
  const registry = new ContextRegistry()
  registry.registerCodec(new FileChipCodec())
  registry.registerCodec(new DirectoryChipCodec())
  registry.registerCodec(new SessionChipCodec())
  registry.registerCodec(new SelectionChipCodec())
  registry.registerCodec(new DependencyChipCodec())
  registry.registerCodec(new DiagnosticChipCodec())
  return registry
}

describe('DSH canonical chip serialization (A8)', () => {
  it('formats plain and spaced file paths cleanly', () => {
    const registry = createRegistry()
    expect(registry.serializeChip({ kind: 'file', path: 'src\\app.ts' }).inlineToken).toBe('@src/app.ts')
    expect(registry.serializeChip({ kind: 'file', path: 'src/my file.ts' }).inlineToken).toBe('@"src/my file.ts"')
  })

  it('formats directories with trailing slash and quotes spaces', () => {
    const registry = createRegistry()
    expect(registry.serializeChip({ kind: 'directory', path: 'src/utils' }).inlineToken).toBe('@src/utils/')
    expect(registry.serializeChip({ kind: 'directory', path: 'src/my dir/' }).inlineToken).toBe('@"src/my dir/"')
  })

  it('formats canonical session mentions with safe labels and encoded ids', () => {
    const registry = createRegistry()
    const chip = registry.serializeChip({
      kind: 'session',
      sessionId: 'sess/123 abc',
      label: 'Fix [Bug] Title',
    })
    expect(chip.inlineToken).toBe('@[Fix Bug Title](dsh-session:sess%2F123%20abc)')
  })

  it('composes selection, dependency, and diagnostic context blocks alongside inline tokens', () => {
    const registry = createRegistry()
    const prompt = registry.composePrompt('Check these', [
      { kind: 'file', path: 'src/main.ts' },
      { kind: 'selection', path: 'src/main.ts', startLine: 10, endLine: 12, text: 'return 1', language: 'ts' },
      { kind: 'dependency', ecosystem: 'npm', name: 'zod', version: '^3.24.0', manifestPath: 'package.json', section: 'dependencies' },
      { kind: 'diagnostic', path: 'src/main.ts', line: 10, severity: 'error', message: 'Type mismatch', code: 'TS2322' },
    ])
    expect(prompt).toContain('@src/main.ts Check these')
    expect(prompt).toContain('<vscode-selection path="src/main.ts" lines="10-12">')
    expect(prompt).toContain('<vscode-dependency ecosystem="npm" name="zod" version="^3.24.0" section="dependencies" manifest="package.json" />')
    expect(prompt).toContain('<vscode-diagnostic severity="error" path="src/main.ts" line="10" code="TS2322">Type mismatch</vscode-diagnostic>')
  })
})
