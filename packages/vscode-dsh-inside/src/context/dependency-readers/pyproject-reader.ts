import type { IDependencyItem } from '@vscode-dsh-inside/protocol'
import type { IDependencyReader } from '../interfaces/dependency-reader.js'

const REQ_RE = /^([A-Za-z0-9][A-Za-z0-9._-]*(?:\[[^\]]+\])?)\s*(.*)$/

function splitRequirement(spec: string): { name: string; version: string } | undefined {
  const cleaned = spec.split(';')[0]?.trim() ?? ''
  if (cleaned.length === 0) return undefined
  const match = REQ_RE.exec(cleaned)
  if (!match?.[1]) return undefined
  const version = (match[2] ?? '').trim() || '*'
  return { name: match[1], version }
}

export class PyprojectReader implements IDependencyReader {
  readonly ecosystem = 'python' as const
  readonly manifestNames = ['pyproject.toml'] as const

  parse(manifestPath: string, content: string): readonly IDependencyItem[] {
    const items: IDependencyItem[] = []
    let inDependenciesArray = false
    let section = 'dependencies'

    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim()
      if (line.length === 0) continue

      if (line.startsWith('[') && line.endsWith(']')) {
        inDependenciesArray = false
        section = line.slice(1, -1).trim()
        continue
      }

      if (section === 'project' && /^dependencies\s*=\s*\[/.test(line)) {
        inDependenciesArray = true
      }

      if (inDependenciesArray) {
        for (const quoted of line.matchAll(/"([^"]+)"|'([^']+)'/g)) {
          const spec = quoted[1] ?? quoted[2] ?? ''
          const parsed = splitRequirement(spec)
          if (!parsed) continue
          items.push({
            ecosystem: this.ecosystem,
            name: parsed.name,
            version: parsed.version,
            manifestPath,
            section: 'project.dependencies',
          })
        }
        if (line.includes(']')) inDependenciesArray = false
        continue
      }

      if (section !== 'tool.poetry.dependencies') continue
      const eq = line.indexOf('=')
      if (eq <= 0) continue
      const name = line.slice(0, eq).trim()
      if (name === 'python') continue
      const version = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
      items.push({
        ecosystem: this.ecosystem,
        name,
        version,
        manifestPath,
        section,
      })
    }

    return items
  }
}
