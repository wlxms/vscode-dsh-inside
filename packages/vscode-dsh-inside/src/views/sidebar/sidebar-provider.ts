import { randomBytes } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'
import * as vscode from 'vscode'
import type {
  HostToWebviewMessage,
  PromptChipData,
  WebviewToHostMessage,
} from '@vscode-dsh-inside/protocol'
import type { IContextRegistry } from '../../context/interfaces/context-registry.js'
import type { ITurnChangesClient } from '../../diff/interfaces/turn-changes-client.js'
import type { IBundleStore } from '../../transport/interfaces/bundle-store.js'
import type { IDshHostResolver } from '../../transport/interfaces/host-resolver.js'
import type { ITransportCarrier } from '../../transport/interfaces/transport-carrier.js'
import type { ISidebarPresenter } from '../interfaces/sidebar-presenter.js'
import { buildConnectedWebviewHtml, buildStatusWebviewHtml } from './webview-html.js'

function createNonce(): string {
  return randomBytes(16).toString('hex')
}

function canonicalFileUri(rawPath: string): vscode.Uri {
  try {
    mkdirSync(rawPath, { recursive: true })
  } catch {
    return vscode.Uri.file(rawPath)
  }
  try {
    return vscode.Uri.file(realpathSync.native(rawPath))
  } catch {
    return vscode.Uri.file(rawPath)
  }
}

function canonicalLocalFileUri(filePath: string): vscode.Uri {
  try {
    return vscode.Uri.file(realpathSync.native(filePath))
  } catch {
    return vscode.Uri.file(filePath)
  }
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function fromBase64(b64: string | undefined): Uint8Array | undefined {
  if (!b64 || b64.length === 0) return undefined
  return new Uint8Array(Buffer.from(b64, 'base64'))
}

function decodeHtmlAttr(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function parseFrontendAssets(indexHtml: string): readonly { readonly tag: 'script' | 'style' | 'bootstrap'; readonly url: string }[] {
  const results: { tag: 'script' | 'style' | 'bootstrap'; url: string }[] = []

  for (const match of indexHtml.matchAll(/<link[^>]+rel="stylesheet"[^>]+href="([^"]+)"/gi)) {
    if (match[1]) results.push({ tag: 'style', url: decodeHtmlAttr(match[1]) })
  }

  for (const match of indexHtml.matchAll(/<script\b([^>]*)><\/script>/gi)) {
    const attrs = match[1] ?? ''
    const srcMatch = /src="([^"]+)"/i.exec(attrs)
    if (!srcMatch?.[1]) continue
    const url = decodeHtmlAttr(srcMatch[1])
    const cleanUrl = url.replace(/^\.\//, '')
    if (cleanUrl.startsWith('/plugins/') || cleanUrl.startsWith('plugins/')) {
      results.push({ tag: 'bootstrap', url })
      continue
    }
    results.push({ tag: 'script', url })
  }

  return results
}

function parseInlineLoaderScripts(indexHtml: string): readonly string[] {
  const out: string[] = []
  for (const match of indexHtml.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = match[1]?.trim() ?? ''
    if (!body.includes('__ModuleLoader__')) continue
    out.push(body)
  }
  return out
}

function relativeWorkspacePath(filePath: string): string {
  const folder = vscode.workspace.workspaceFolders?.[0]
  if (!folder) return filePath.replace(/\\/g, '/')
  return path.relative(folder.uri.fsPath, filePath).replace(/\\/g, '/')
}

type SymbolHitPayload = {
  readonly name: string
  readonly file: string
  readonly line: number
  readonly endLine?: number
  readonly kind?: string
}

async function resolveWorkspaceSymbols(queries: readonly string[]): Promise<readonly SymbolHitPayload[]> {
  const unique = [...new Set(queries.filter(q => typeof q === 'string' && q.trim().length >= 2))].slice(0, 24)
  if (unique.length === 0) return []

  const hits: SymbolHitPayload[] = []
  const seen = new Set<string>()
  const deadline = Date.now() + 200

  for (const query of unique) {
    if (Date.now() > deadline) break
    const parts = query.split('.')
    const searchTerm = parts[parts.length - 1]!

    let symbols: readonly vscode.SymbolInformation[] = []
    try {
      const result = await Promise.race([
        vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', searchTerm),
        new Promise<readonly vscode.SymbolInformation[]>(resolve => setTimeout(() => resolve([]), 120)),
      ])
      symbols = Array.isArray(result) ? result : []
    } catch {
      symbols = []
    }

    for (const sym of symbols) {
      if (sym.location.uri.scheme !== 'file') continue
      const qualified = sym.containerName ? `${sym.containerName}.${sym.name}` : sym.name
      const exactMatch = sym.name === query || qualified === query
      if (!exactMatch) continue

      const file = sym.location.uri.fsPath
      const line = sym.location.range.start.line + 1
      const endLine = sym.location.range.end.line + 1
      const key = `${query}|${file.toLowerCase()}:${line}`
      if (seen.has(key)) continue
      seen.add(key)

      const kindLabel = typeof vscode.SymbolKind[sym.kind] === 'string'
        ? vscode.SymbolKind[sym.kind].toLowerCase()
        : 'symbol'
      hits.push({
        name: query,
        file,
        line,
        ...(endLine > line ? { endLine } : {}),
        kind: kindLabel,
      })
    }
  }

  return hits
}

export class SidebarProvider implements vscode.WebviewViewProvider, ISidebarPresenter {
  private view: vscode.WebviewView | undefined
  private terminal: vscode.Terminal | undefined
  private readonly streamDisposers = new Map<string, () => void>()
  private readonly fetchAborts = new Map<string, AbortController>()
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
  ) {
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
      this.pushTheme()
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
    const canonicalRoot = canonicalFileUri(this.cacheRootUri.fsPath)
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

    const loadingNonce = createNonce()
    webview.html = buildStatusWebviewHtml({
      cspSource: webview.cspSource,
      nonce: loadingNonce,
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
    const nonce = createNonce()
    try {
      const boot = await this.carrier.fetchBoot()
      const assets = boot.indexHtml ? parseFrontendAssets(boot.indexHtml) : []
      const inlineHeadScripts = boot.indexHtml ? parseInlineLoaderScripts(boot.indexHtml) : []
      const rewritten: { tag: 'script' | 'style' | 'bootstrap'; uri: string }[] = []

      for (const asset of assets) {
        const localPath = asset.tag === 'bootstrap'
          ? await this.bundleStore.resolveBundlePath(asset.url)
          : await this.bundleStore.resolveAssetPath(asset.url)
        rewritten.push({
          tag: asset.tag,
          uri: webview.asWebviewUri(canonicalLocalFileUri(localPath)).toString(),
        })
      }

      webview.html = buildConnectedWebviewHtml({
        cspSource: webview.cspSource,
        nonce,
        boot,
        rewrittenAssetUrls: rewritten,
        inlineHeadScripts,
        workspaceRoot: this.getWorkspaceRoot(),
        lastSessionId: this.getLastSessionId?.(),
      })
      this.carrier.connect()
      this.pushTheme()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      webview.html = buildStatusWebviewHtml({
        cspSource: webview.cspSource,
        nonce,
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
    for (const disposeStream of this.streamDisposers.values()) disposeStream()
    this.streamDisposers.clear()
    for (const abort of this.fetchAborts.values()) abort.abort()
    this.fetchAborts.clear()
    for (const disposable of this.disposables) disposable.dispose()
    this.disposables.length = 0
  }

  private async handleMessage(msg: WebviewToHostMessage): Promise<void> {
    if (msg.type === 'shell.ready') {
      this.pushTheme()
      this.postMessage({ type: 'shell.changes', entries: this.changesClient.entries() })
      void this.changesClient.refresh().catch(() => undefined)
      return
    }

    if (msg.type === 'shell.workspaceReady') {
      return
    }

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
      const wsRoot = this.getWorkspaceRoot()
      const resolvedPath = wsRoot && !path.isAbsolute(msg.path)
        ? path.join(wsRoot, msg.path)
        : msg.path
      const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolvedPath))
      const editor = await vscode.window.showTextDocument(doc)
      if (msg.line && msg.line > 0) {
        const startLine = msg.line - 1
        const endLine = msg.endLine && msg.endLine > msg.line ? msg.endLine - 1 : startLine
        const start = new vscode.Position(startLine, 0)
        const end = new vscode.Position(endLine, endLine > startLine ? doc.lineAt(Math.min(endLine, doc.lineCount - 1)).text.length : 0)
        editor.selection = new vscode.Selection(start, end)
        editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter)
      }
      return
    }

    if (msg.type === 'shell.openTerminal') {
      const active = this.terminal && this.terminal.exitStatus === undefined
        ? this.terminal
        : vscode.window.createTerminal({ name: 'DSH', cwd: this.getWorkspaceRoot() })
      this.terminal = active
      active.show(false)
      const cleaned = msg.command.replace(/\r/g, '').replace(/\n+$/g, '')
      if (cleaned.length > 0) {
        active.sendText(cleaned, false)
      }
      return
    }

    if (msg.type === 'coderef.resolveSymbols') {
      const hits = await resolveWorkspaceSymbols(msg.queries)
      this.postMessage({ type: 'coderef.symbolsResult', requestId: msg.requestId, hits })
      return
    }

    if (msg.type === 'shell.dropItems') {
      this.handleDrop(msg.uriList, msg.rawText)
      return
    }

    if (msg.type === 'dsh.fetch.abort') {
      this.fetchAborts.get(msg.requestId)?.abort()
      this.fetchAborts.delete(msg.requestId)
      return
    }

    if (msg.type === 'dsh.fetch') {
      await this.handleFetch(msg)
      return
    }

    if (msg.type === 'dsh.bundle.load') {
      await this.handleBundleLoad(msg.requestId, msg.url)
      return
    }

    if (msg.type === 'dsh.stream.open') {
      const disposeStream = this.carrier.openStream(msg.endpoint, msg.payload, {
        onItem: (item) => { this.postMessage({ type: 'dsh.stream.item', streamId: msg.streamId, item }) },
        onEnd: () => {
          this.streamDisposers.delete(msg.streamId)
          this.postMessage({ type: 'dsh.stream.end', streamId: msg.streamId })
        },
        onError: (message) => {
          this.streamDisposers.delete(msg.streamId)
          this.postMessage({ type: 'dsh.stream.error', streamId: msg.streamId, message })
        },
      })
      this.streamDisposers.set(msg.streamId, disposeStream)
      return
    }

    if (msg.type === 'dsh.stream.cancel') {
      this.streamDisposers.get(msg.streamId)?.()
      this.streamDisposers.delete(msg.streamId)
    }
  }

  private async handleFetch(msg: Extract<WebviewToHostMessage, { type: 'dsh.fetch' }>): Promise<void> {
    const controller = new AbortController()
    this.fetchAborts.set(msg.requestId, controller)

    try {
      const response = await this.carrier.sendRequest({
        url: msg.url,
        method: msg.method,
        headers: msg.headers,
        body: fromBase64(msg.bodyBase64),
      }, controller.signal)
      this.postMessage({
        type: 'dsh.fetch.response',
        requestId: msg.requestId,
        ok: true,
        status: response.status,
        headers: response.headers,
        bodyBase64: toBase64(response.body),
      })
    } catch (error) {
      this.postMessage({
        type: 'dsh.fetch.response',
        requestId: msg.requestId,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      this.fetchAborts.delete(msg.requestId)
    }
  }

  private async handleBundleLoad(requestId: string, bundleUrl: string): Promise<void> {
    const webview = this.view?.webview
    if (!webview) return
    try {
      const filePath = await this.bundleStore.resolveBundlePath(bundleUrl)
      const scriptUri = webview.asWebviewUri(canonicalLocalFileUri(filePath)).toString()
      this.postMessage({ type: 'dsh.bundle.loaded', requestId, ok: true, scriptUri })
    } catch (error) {
      this.postMessage({
        type: 'dsh.bundle.loaded',
        requestId,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private handleDrop(uriList: readonly string[], rawText?: string): void {
    const chips: PromptChipData[] = []

    if (rawText && uriList.length === 0) {
      try {
        const parsed = JSON.parse(rawText) as PromptChipData
        if (parsed && typeof parsed.kind === 'string') {
          this.postChips([parsed])
          return
        }
      } catch {
        return
      }
    }

    for (const rawUri of uriList) {
      const uri = vscode.Uri.parse(rawUri)
      const rel = relativeWorkspacePath(uri.fsPath)
      const isDir = (() => {
        try {
          return statSync(uri.fsPath).isDirectory()
        } catch {
          return rawUri.endsWith('/')
        }
      })()
      chips.push(isDir ? { kind: 'directory', path: rel } : { kind: 'file', path: rel })
    }

    this.postChips(chips)
  }

  private pushTheme(): void {
    const kind = vscode.window.activeColorTheme.kind
    const isLight = kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight
    this.postMessage({ type: 'shell.theme', mode: isLight ? 'light' : 'dark' })
  }

  private postMessage(message: HostToWebviewMessage): void {
    void this.view?.webview.postMessage(message)
  }
}
