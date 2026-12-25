import type { IDependencyItem } from '@vscode-dsh-inside/protocol'
import type { IDependencyReader } from '../interfaces/dependency-reader.js'

const TRACKED_SECTIONS = new Set([
  'dependencies',
  'dev-dependencies',
  'build-dependencies',
  'workspace.dependencies',
])

const SECTION_RE = /^\s*\[([^\]]+)\]\s*$/
const ENTRY_RE = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+?)\s*$/
const INLINE_VERSION_RE = /version\s*=\s*"([^"]+)"/

function extractCargoVersion(rawValue: string): string {
  const trimmed = rawValue.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1)
  const inlineMatch = INLINE_VERSION_RE.exec(trimmed)
  if (inlineMatch?.[1]) return inlineMatch[1]
  return trimmed
}

export class CargoTomlReader implements IDependencyReader {
  readonly ecosystem = 'cargo' as const
  readonly manifestNames = ['Cargo.toml'] as const

  parse(manifestPath: string, content: string): readonly IDependencyItem[] {
    const items: IDependencyItem[] = []
    let activeSection = ''

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim()
      if (line.length === 0) continue

      const sectionMatch = SECTION_RE.exec(line)
      if (sectionMatch?.[1]) {
        activeSection = sectionMatch[1].trim()
        continue
      }

      if (!TRACKED_SECTIONS.has(activeSection)) continue
      const entryMatch = ENTRY_RE.exec(line)
      if (!entryMatch?.[1] || !entryMatch[2]) continue

      items.push({
        ecosystem: this.ecosystem,
        name: entryMatch[1],
        version: extractCargoVersion(entryMatch[2]),
        manifestPath,
        section: activeSection,
      })
    }

    return items
  }
}
