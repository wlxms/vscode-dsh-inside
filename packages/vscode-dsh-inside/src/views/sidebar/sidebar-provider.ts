import { statSync } from 'node:fs'
import path from 'node:path'
import * as vscode from 'vscode'
import type {
  HostToWebviewMessage,
  PromptChipData,
  SidebarTabTarget,
  WebviewToHostMessage,
} from '@vscode-dsh-inside/protocol'
import type { IContextRegistry } from '../../context/interfaces/context-registry.js'
import type { ITurnChangesClient } from '../../diff/interfaces/turn-changes-client.js'
import type { IBundleStore } from '../../transport/interfaces/bundle-store.js'
import type { IDshHostResolver } from '../../transport/interfaces/host-resolver.js'
import type { ITransportCarrier } from '../../transport/interfaces/transport-carrier.js'
import type { ISidebarPresenter } from '../interfaces/sidebar-presenter.js'
import {
  canonicalDirUri,
  createNonce,
  mountDshFrontendHtml,
  openFileInEditor,
  WebviewTransportBridge,
} from '../webview/webview-session.js'
import { buildStatusWebviewHtml } from './webview-html.js'

function relativeWorkspacePath(filePath: string): string {
  const normalizedTarget = path.resolve(filePath)
  const folders = vscode.workspace.workspaceFolders ?? []
  for (const folder of folders) {
    const rel = path.relative(folder.uri.fsPath, normalizedTarget)
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/')
    }
  }
  const first = folders[0]
  if (!first) return normalizedTarget.replace(/\\/g, '/')
  const rel = path.relative(first.uri.fsPath, normalizedTarget)
  if (!rel) return '.'
  if (rel.startsWith('..') || path.isAbsolute(rel)) return normalizedTarget.replace(/\\/g, '/')
  return rel.replace(/\\/g, '/')
}

export class SidebarProvider implements vscode.WebviewViewProvider, ISidebarPresenter {
  private view: vscode.WebviewView | undefined
  private terminal: vscode.Terminal | undefined
  private readonly transport: WebviewTransportBridge
  private readonly disposables: vscode.Disposable[] = []

  constructor(
    private readonly carrier: ITransportCarrier,
    private readonly bundleStore: IBundleStore,
    private readonly contextRegistry: IContextRegistry,
    private readonly changesClient: ITurnChangesClient,
    private readonly hostResolver: IDshHostResolver,
    private readonly getWorkspaceRoot: () => string | undefined,
    private readonly cacheRootUri: vscode.Uri,
    private readonly onOpenDiff: (req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }) => Promise<void>,
    private readonly getLastSessionId?: () => string | undefined,
    private readonly onActiveSession?: (sessionId: string) => void,
    private readonly onOpenSidebarTab?: (target: SidebarTabTarget) => Promise<void>,
  ) {
    this.transport = new WebviewTransportBridge(
      () => this.view?.webview,
      this.carrier,
      this.bundleStore,
      this.getWorkspaceRoot,
    )

    const offChanges = this.changesClient.watch((entries) => {
      this.postMessage({ type: 'shell.changes', entries })
    })
    const offRebuilt = this.carrier.onBundleRebuilt((id, rev) => {
      this.bundleStore.invalidate(id)
      this.postMessage({ type: 'shell.bundleRebuilt', id, rev })
    })
    const offState = this.carrier.onConnectionState((connected, message) => {
      this.postMessage({ type: 'shell.status', connected, message })
    })
    const themeSub = vscode.window.onDidChangeActiveColorTheme(() => {
      this.transport.pushTheme()
    })

    this.disposables.push(
      { dispose: offChanges },
      { dispose: offRebuilt },
      { dispose: offState },
      themeSub,
    )
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView
    const canonicalRoot = canonicalDirUri(this.cacheRootUri.fsPath)
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.cacheRootUri, canonicalRoot],
    }

    const msgSub = webviewView.webview.onDidReceiveMessage((raw: unknown) => {
      void this.handleMessage(raw as WebviewToHostMessage)
    })
    this.disposables.push(msgSub)

    void this.refreshConnection()
  }

  postChips(chips: readonly PromptChipData[]): void {
    if (chips.length === 0) return
    const serialized = chips.map(chip => this.contextRegistry.serializeChip(chip))
    this.postMessage({ type: 'shell.insertChips', chips: serialized, rawChips: chips })
  }

  async refreshConnection(): Promise<void> {
    const webview = this.view?.webview
    if (!webview) return

    webview.html = buildStatusWebviewHtml({
      cspSource: webview.cspSource,
      nonce: createNonce(),
      mode: 'connecting',
      title: '正在连接 DSH Agent',
      detail: '正在检测或后台启动本机 DeepSeek Harness...',
    })

    const resolved = await this.hostResolver.resolve({
      allowLaunch: true,
      onStatus: (message) => {
        this.postMessage({ type: 'shell.status', connected: false, message })
      },
    })

    if (resolved.status === 'missing-dsh') {
      webview.html = buildStatusWebviewHtml({
        cspSource: webview.cspSource,
        nonce: createNonce(),
        mode: 'missing-dsh',
        title: '未安装 DeepSeek Harness',
        detail: resolved.message,
        showInstall: true,
        showRetry: true,
      })
      return
    }

    if (resolved.status === 'error') {
      webview.html = buildStatusWebviewHtml({
        cspSource: webview.cspSource,
        nonce: createNonce(),
        mode: 'error',
        title: '未能连接 DSH',
        baseUrl: this.hostResolver.current().baseUrl,
        detail: resolved.message,
        showRetry: true,
        showOpenWeb: true,
      })
      return
    }

    await this.mountConnectedWebview(webview)
  }

  async installDsh(): Promise<void> {
    const webview = this.view?.webview
    if (!webview) return

    webview.html = buildStatusWebviewHtml({
      cspSource: webview.cspSource,
      nonce: createNonce(),
      mode: 'connecting',
      title: '正在安装 DeepSeek Harness',
      detail: '准备安装 @deepseek-ai/dsh@latest...',
    })

    const resolved = await this.hostResolver.installAndStart((message) => {
      this.postMessage({ type: 'shell.status', connected: false, message })
    })

    if (resolved.status === 'ready') {
      await this.mountConnectedWebview(webview)
      return
    }

    webview.html = buildStatusWebviewHtml({
      cspSource: webview.cspSource,
      nonce: createNonce(),
      mode: 'error',
      title: '安装 DSH 失败',
      detail: resolved.message,
      showInstall: true,
      showRetry: true,
    })
  }

  async openFullWeb(): Promise<void> {
    await vscode.env.openExternal(vscode.Uri.parse(this.hostResolver.current().baseUrl))
  }

  private async mountConnectedWebview(webview: vscode.Webview): Promise<void> {
    try {
      webview.html = await mountDshFrontendHtml({
        webview,
        carrier: this.carrier,
        bundleStore: this.bundleStore,
        workspaceRoot: this.getWorkspaceRoot(),
        lastSessionId: this.getLastSessionId?.(),
      })
      this.carrier.connect()
      this.transport.pushTheme()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)

      webview.html = buildStatusWebviewHtml({
        cspSource: webview.cspSource,
        nonce: createNonce(),
        mode: 'error',
        title: '未能加载 DSH 前端',
        baseUrl: this.hostResolver.current().baseUrl,
        detail: reason,
        showRetry: true,
        showOpenWeb: true,
      })
    }
  }

  dispose(): void {
    this.transport.dispose()
    for (const disposable of this.disposables) disposable.dispose()
    this.disposables.length = 0
  }

  private async handleMessage(msg: WebviewToHostMessage): Promise<void> {
    if (msg.type === 'shell.ready') {
      this.transport.pushTheme()
      this.postMessage({ type: 'shell.changes', entries: this.changesClient.entries() })
      void this.changesClient.refresh().catch(() => undefined)
      return
    }

    if (msg.type === 'shell.workspaceReady') return

    if (msg.type === 'shell.activeSession') {
      const sessionId = msg.sessionId.trim()
      if (sessionId.length > 0) this.onActiveSession?.(sessionId)
      return
    }

    if (msg.type === 'shell.reconnect') {
      await this.refreshConnection()
      return
    }

    if (msg.type === 'shell.installDsh') {
      await this.installDsh()
      return
    }

    if (msg.type === 'shell.openFullWeb') {
      await this.openFullWeb()
      return
    }

    if (msg.type === 'shell.openDiff') {
      await this.onOpenDiff({ path: msg.path, sessionId: msg.sessionId, turn: msg.turn })
      return
    }

    if (msg.type === 'shell.openSidebarTab') {
      await this.onOpenSidebarTab?.(msg.target)
      return
    }

    if (msg.type === 'shell.acceptChange') {
      await this.changesClient.accept(msg.path).catch(() => undefined)
      return
    }

    if (msg.type === 'shell.rejectChange') {
      await this.changesClient.reject(msg.path).catch(() => undefined)
      return
    }

    if (msg.type === 'shell.acceptAllChanges') {
      await this.changesClient.acceptAll().catch(() => undefined)
      return
    }

    if (msg.type === 'shell.rejectAllChanges') {
      await this.changesClient.rejectAll().catch(() => undefined)
      return
    }

    if (msg.type === 'shell.openExternal') {
      await vscode.env.openExternal(vscode.Uri.parse(msg.url))
      return
    }

    if (msg.type === 'shell.openFile') {
      await openFileInEditor(msg.path, this.getWorkspaceRoot(), msg.line, msg.endLine)
      return
    }

    if (msg.type === 'shell.openTerminal') {
      const active = this.terminal && this.terminal.exitStatus === undefined
        ? this.terminal
        : vscode.window.createTerminal({ name: 'DSH', cwd: this.getWorkspaceRoot() })
      this.terminal = active
      active.show(false)
      const cleaned = msg.command.replace(/\r/g, '').replace(/\n+$/g, '')
      if (cleaned.length > 0) active.sendText(cleaned, false)
      return
    }

    if (msg.type === 'shell.dropItems') {
      this.handleDrop(msg.uriList, msg.rawText)
      return
    }

    await this.transport.handleTransportMessage(msg)
  }

  private handleDrop(uriList: readonly string[], rawText?: string): void {
    const chips: PromptChipData[] = []
    const candidates: string[] = [...uriList]

    if (rawText && candidates.length === 0) {
      try {
        const parsed = JSON.parse(rawText) as PromptChipData
        if (parsed && typeof parsed.kind === 'string') {
          this.postChips([parsed])
          return
        }
      } catch {
        for (const line of rawText.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed.length > 0 && !trimmed.startsWith('#')) candidates.push(trimmed)
        }
      }
    }

    for (const rawEntry of candidates) {
      const fsPath = this.resolveDroppedFsPath(rawEntry)
      if (!fsPath) continue
      const rel = relativeWorkspacePath(fsPath)
      const isDir = (() => {
        try {
          return statSync(fsPath).isDirectory()
        } catch {
          return rawEntry.endsWith('/') || rawEntry.endsWith('\\')
        }
      })()
      chips.push(isDir ? { kind: 'directory', path: rel } : { kind: 'file', path: rel })
    }

    this.postChips(chips)
  }

  private resolveDroppedFsPath(rawEntry: string): string | undefined {
    if (/^[A-Za-z]:[\\/]/.test(rawEntry) || rawEntry.startsWith('/')) return rawEntry
    try {
      const uri = vscode.Uri.parse(rawEntry)
      if (uri.scheme !== 'file') return undefined
      return uri.fsPath
    } catch {
      return undefined
    }
  }

  private postMessage(message: HostToWebviewMessage): void {
    this.transport.post(message)
  }
}
