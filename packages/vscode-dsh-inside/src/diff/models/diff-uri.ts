export type ParsedDiffUri = {
  readonly side: 'before' | 'after'
  readonly path: string
  readonly sessionId?: string
  readonly turn?: number
}
