import path from 'node:path'
import * as vscode from 'vscode'
import { DSH_VSCODE_DIFF_SCHEME, type ChangeEntryRecord } from '@vscode-dsh-inside/protocol'
import type { ITurnChangesClient } from '../../diff/interfaces/turn-changes-client.js'

export class ReviewStatusController implements vscode.Disposable {
  private readonly statusBarItem: vscode.StatusBarItem
  private readonly offWatch: () => void
  private readonly editorSub: vscode.Disposable

  constructor(
    private readonly changesClient: ITurnChangesClient,
    private readonly getWorkspaceRoot: () => string | undefined,
    private readonly resolveDiffPath: (authority: string, uriPath: string) => string | undefined,
  ) {
    this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50)
    this.statusBarItem.command = 'dshVscodeInside.reviewChangesQuickPick'

    this.offWatch = this.changesClient.watch((entries) => {
      this.sync(entries)
    })
    this.editorSub = vscode.window.onDidChangeActiveTextEditor(() => {
      this.syncActiveFileContext(vscode.window.activeTextEditor?.document.uri)
    })
  }

  activePendingPath(): string | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri
    if (!uri) return undefined
    const candidate = this.resolveRelativePath(uri)
    if (!candidate) return undefined
    const entry = this.changesClient.entryFor(candidate)
    if (!entry || entry.resolution !== 'pending') return undefined
    return entry.path
  }

  dispose(): void {
    this.offWatch()
    this.editorSub.dispose()
    this.statusBarItem.dispose()
  }

  private belongsToWorkspace(entry: ChangeEntryRecord): boolean {
    const root = this.getWorkspaceRoot()
    if (!root) return true
    const rootKey = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const absKey = entry.absolutePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    return absKey === rootKey || absKey.startsWith(`${rootKey}/`)
  }

  private sync(entries: readonly ChangeEntryRecord[]): void {
    const pending = entries.filter(item => item.resolution === 'pending' && this.belongsToWorkspace(item)).length
    void vscode.commands.executeCommand('setContext', 'dshVscodeInside.hasPendingChanges', pending > 0)

    if (pending === 0) {
      this.statusBarItem.hide()
    }
    if (pending > 0) {
      this.statusBarItem.text = `$(diff) DSH: ${pending} pending`
      this.statusBarItem.tooltip = 'Click to review DSH file changes (Accept / Reject)'
      this.statusBarItem.show()
    }

    this.syncActiveFileContext(vscode.window.activeTextEditor?.document.uri)
  }

  private syncActiveFileContext(uri: vscode.Uri | undefined): void {
    const activePath = uri ? this.resolveRelativePath(uri) : undefined
    const entry = activePath ? this.changesClient.entryFor(activePath) : undefined
    const isPending = Boolean(entry && entry.resolution === 'pending')
    void vscode.commands.executeCommand('setContext', 'dshVscodeInside.activeFilePending', isPending)
  }

  private resolveRelativePath(uri: vscode.Uri): string | undefined {
    if (uri.scheme === DSH_VSCODE_DIFF_SCHEME) {
      return this.resolveDiffPath(uri.authority, uri.path)
    }
    if (uri.scheme !== 'file') return undefined
    const root = this.getWorkspaceRoot()
    if (!root) return undefined
    return path.relative(root, uri.fsPath).replace(/\\/g, '/')
  }
}
