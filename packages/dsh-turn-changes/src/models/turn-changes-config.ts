export const IGNORED_SNAPSHOT_DIRS = [
  '.git',
  '.vs',
  'node_modules',
  'dist',
  'lib',
  'Binaries',
  'Intermediate',
  'Saved',
  'DerivedDataCache',
  '__pycache__',
  '.venv',
  '.next',
  '.nuxt',
  '.turbo',
  '.dsh-runtime',
  '.cache',
  '.scratch',
  'turn-changes',
  '.generations',
  'desktop-workbenches',
  'session_projcache',
] as const

export const IGNORED_BINARY_EXTENSIONS = new Set<string>([
  '.uasset', '.umap', '.upk', '.ubulk', '.uexp', '.pak', '.utoc', '.ucas', '.ushaderbytecode',
  '.exe', '.dll', '.so', '.dylib', '.lib', '.a', '.o', '.obj', '.pdb', '.ilk', '.exp', '.pch', '.ipch', '.sdf', '.opensdf', '.suo', '.ncb', '.db', '.sqlite', '.sqlite3', '.wal', '.shm',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tga', '.dds', '.exr', '.hdr', '.psd', '.ico', '.tif', '.tiff', '.avif',
  '.wav', '.mp3', '.ogg', '.flac', '.aac', '.m4a', '.wma',
  '.mp4', '.mov', '.avi', '.mkv', '.webm', '.wmv',
  '.zip', '.7z', '.rar', '.tar', '.gz', '.bz2', '.xz', '.zst', '.tgz', '.vsix',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.ttf', '.otf', '.woff', '.woff2', '.eot',
  '.fbx', '.glb', '.gltf', '.blend', '.max', '.ma', '.mb', '.stl', '.dae',
  '.pyc', '.pyo', '.class', '.jar', '.wasm', '.nupkg', '.snupkg', '.bin', '.dat', '.cache',
])

export const BINARY_SNIFF_BYTES = 8192

export const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024

export const MAX_TURN_CHANGES_BODY_BYTES = 256 * 1024

export const INDEX_SCHEMA_VERSION = 1 as const

export const MAX_PROMPT_PREVIEW_CHARS = 2000

export type TurnChangesConfig = {
  readonly blobDir?: string
  readonly indexDir?: string
}
