import type { ITurnBaselineFile } from '@vscode-dsh-inside/protocol'

export interface IWorkspaceSnapshotter {
  snapshot(rootDir: string): Promise<readonly ITurnBaselineFile[]>
  restoreFile(file: ITurnBaselineFile): Promise<void>
}
