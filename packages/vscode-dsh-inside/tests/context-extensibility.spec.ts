import { describe, expect, it } from 'vitest'
import type { IDependencyItem } from '@vscode-dsh-inside/protocol'
import { DependencyChipCodec } from '../src/context/chip-codecs/dependency-chip-codec.js'
import { FileChipCodec } from '../src/context/chip-codecs/file-chip-codec.js'
import { ContextRegistry } from '../src/context/factories/context-registry.js'
import type { IDependencyReader } from '../src/context/interfaces/dependency-reader.js'

class CsprojReader implements IDependencyReader {
  readonly ecosystem = 'dotnet'
  readonly manifestNames = ['sample.csproj']

  parse(manifestPath: string, content: string): readonly IDependencyItem[] {
    const out: IDependencyItem[] = []
    for (const match of content.matchAll(/Include="([^"]+)"\s+Version="([^"]+)"/g)) {
      if (!match[1] || !match[2]) continue
      out.push({
        ecosystem: this.ecosystem,
        name: match[1],
        version: match[2],
        manifestPath,
        section: 'PackageReference',
      })
    }
    return out
  }
}

describe('ContextRegistry single-seam extensibility (A4)', () => {
  it('accepts one new IDependencyReader via registerReader without touching existing readers or codecs', () => {
    const registry = new ContextRegistry()
    registry.registerCodec(new FileChipCodec())
    registry.registerCodec(new DependencyChipCodec())
    registry.registerReader(new CsprojReader())

    const parsed = registry.parseManifest(
      'app/sample.csproj',
      '<PackageReference Include="Newtonsoft.Json" Version="13.0.3" />',
    )
    expect(parsed).toEqual([
      {
        ecosystem: 'dotnet',
        name: 'Newtonsoft.Json',
        version: '13.0.3',
        manifestPath: 'app/sample.csproj',
        section: 'PackageReference',
      },
    ])

    const prompt = registry.composePrompt('upgrade json', [
      { kind: 'file', path: 'app/Program.cs' },
      { kind: 'dependency', ...parsed[0]! },
    ])
    expect(prompt).toContain('@app/Program.cs upgrade json')
    expect(prompt).toContain('ecosystem="dotnet" name="Newtonsoft.Json" version="13.0.3"')
  })
})
