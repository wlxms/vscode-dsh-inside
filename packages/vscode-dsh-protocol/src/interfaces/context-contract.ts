export interface IDependencyItem {
  readonly ecosystem: string
  readonly name: string
  readonly version: string
  readonly manifestPath: string
  readonly section: string
}

export interface ITurnBaselineFile {
  readonly path: string
  readonly absolutePath: string
  readonly existed: boolean
  readonly sha256: string
  readonly content?: Uint8Array
}
