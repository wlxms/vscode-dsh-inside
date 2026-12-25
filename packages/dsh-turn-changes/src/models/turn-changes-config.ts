export const IGNORED_SNAPSHOT_DIRS = [
  '.git',
  'node_modules',
  'dist',
  'lib',
  '.dsh-runtime',
  '.cache',
  '.scratch',
  'turn-changes',
  '.generations',
  'desktop-workbenches',
  'session_projcache',
] as const

export const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024

export const MAX_TURN_CHANGES_BODY_BYTES = 256 * 1024

export const INDEX_SCHEMA_VERSION = 1 as const

export const MAX_PROMPT_PREVIEW_CHARS = 2000

export type TurnChangesConfig = {
  readonly blobDir?: string
  readonly indexDir?: string
}
