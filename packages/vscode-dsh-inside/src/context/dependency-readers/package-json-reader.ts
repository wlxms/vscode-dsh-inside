import type { IDependencyItem } from '@vscode-dsh-inside/protocol'
import type { IDependencyReader } from '../interfaces/dependency-reader.js'

const SECTIONS = [
  'dependencies',
  'devDependencies',
  'peerDependencies',
  'optionalDependencies',
] as const

export class PackageJsonReader implements IDependencyReader {
  readonly ecosystem = 'npm' as const
  readonly manifestNames = ['package.json'] as const

  parse(manifestPath: string, content: string): readonly IDependencyItem[] {
    let parsed: unknown
    try {
      parsed = JSON.parse(content)
    } catch {
      return []
    }

    if (typeof parsed !== 'object' || parsed === null) return []
    const record = parsed as Record<string, unknown>
    const items: IDependencyItem[] = []

    for (const section of SECTIONS) {
      const table = record[section]
      if (typeof table !== 'object' || table === null || Array.isArray(table)) continue
      for (const [name, version] of Object.entries(table as Record<string, unknown>)) {
        if (typeof version !== 'string') continue
        items.push({
          ecosystem: this.ecosystem,
          name,
          version,
          manifestPath,
          section,
        })
      }
    }

    return items
  }
}
