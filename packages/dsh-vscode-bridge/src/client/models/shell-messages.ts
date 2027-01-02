import type { HostToWebviewMessage, SidebarTabTarget } from '@vscode-dsh-inside/protocol'

export type CoderefSymbolHit = {
  readonly name: string
  readonly file: string
  readonly line: number
  readonly endLine?: number
  readonly kind?: string
}

export type VscodeBridgeWindowHandle = {
  readonly workspaceRoot?: string
  readonly lastSessionId?: string
  readonly tabTarget?: SidebarTabTarget
  post(msg: unknown): void
  onMessage(listener: (msg: HostToWebviewMessage) => void): () => void
  openFile(filePath: string, line?: number, endLine?: number): void
  openTerminal?(command: string): void
  resolveSymbols?(queries: readonly string[], cwd: string): Promise<readonly CoderefSymbolHit[]>
  openDiff(filePath: string, sessionId?: string, turn?: number): void
  openSidebarTab?(target: SidebarTabTarget): void
  acceptChange(filePath: string): void
  rejectChange(filePath: string): void
  acceptAllChanges(): void
  rejectAllChanges(): void
  openFullWeb(): void
}

export const COMPACT_SHELL_STYLE_ID = 'dsh-client-ui-vscode-shell-styles' as const
export const WORKSPACE_FILTER_STYLE_ID = 'dsh-client-ui-vscode-shell-workspace-filter' as const
export const TAB_MODE_STYLE_ID = 'dsh-client-ui-vscode-tab-mode-styles' as const
export const CHIP_TRAY_ELEMENT_ID = 'dsh-client-ui-vscode-shell-chips' as const
