import type { IDependencyItem } from '@vscode-dsh-inside/protocol'

export interface IDependencyReader {
  readonly ecosystem: string
  readonly manifestNames: readonly string[]
  parse(manifestPath: string, content: string): readonly IDependencyItem[]
}
