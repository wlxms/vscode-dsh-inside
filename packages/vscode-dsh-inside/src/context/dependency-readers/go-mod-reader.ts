import type { IDependencyItem } from '@vscode-dsh-inside/protocol'
import type { IDependencyReader } from '../interfaces/dependency-reader.js'

const REQUIRE_LINE_RE = /^([^\s]+)\s+([^\s]+)(?:\s+\/\/.*)?$/

export class GoModReader implements IDependencyReader {
  readonly ecosystem = 'go' as const
  readonly manifestNames = ['go.mod'] as const

  parse(manifestPath: string, content: string): readonly IDependencyItem[] {
    const items: IDependencyItem[] = []
    let inRequireBlock = false

    for (const rawLine of content.split(/\r?\n/)) {
      const trimmed = rawLine.trim()
      if (trimmed.length === 0 || trimmed.startsWith('//')) continue

      if (trimmed === 'require (') {
        inRequireBlock = true
        continue
      }

      if (inRequireBlock && trimmed === ')') {
        inRequireBlock = false
        continue
      }

      const section = trimmed.includes('// indirect') ? 'require (indirect)' : 'require'
      if (inRequireBlock) {
        const match = REQUIRE_LINE_RE.exec(trimmed)
        if (!match?.[1] || !match[2]) continue
        items.push({
          ecosystem: this.ecosystem,
          name: match[1],
          version: match[2],
          manifestPath,
          section,
        })
        continue
      }

      if (!trimmed.startsWith('require ')) continue
      const rest = trimmed.slice('require '.length).trim()
      const match = REQUIRE_LINE_RE.exec(rest)
      if (!match?.[1] || !match[2]) continue
      items.push({
        ecosystem: this.ecosystem,
        name: match[1],
        version: match[2],
        manifestPath,
        section,
      })
    }

    return items
  }
}
