export type PromptChipKind =
  | 'file'
  | 'directory'
  | 'session'
  | 'selection'
  | 'dependency'
  | 'diagnostic'

export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint'

export type PromptChipData =
  | {
      readonly kind: 'file'
      readonly path: string
      readonly label?: string
    }
  | {
      readonly kind: 'directory'
      readonly path: string
      readonly label?: string
    }
  | {
      readonly kind: 'session'
      readonly sessionId: string
      readonly label: string
    }
  | {
      readonly kind: 'selection'
      readonly path: string
      readonly startLine: number
      readonly endLine: number
      readonly text: string
      readonly language?: string
    }
  | {
      readonly kind: 'dependency'
      readonly ecosystem: string
      readonly name: string
      readonly version: string
      readonly manifestPath: string
      readonly section: string
    }
  | {
      readonly kind: 'diagnostic'
      readonly path: string
      readonly line: number
      readonly severity: DiagnosticSeverity
      readonly message: string
      readonly code?: string
    }

export type SerializedPromptChip = {
  readonly kind: PromptChipKind
  readonly label: string
  readonly inlineToken?: string
  readonly contextBlock?: string
  readonly chip: PromptChipData
}
