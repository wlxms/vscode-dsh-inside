import { existsSync } from 'node:fs'
import path from 'node:path'
import * as vscode from 'vscode'
import type { SidebarTabTarget, WebviewToHostMessage } from '@vscode-dsh-inside/protocol'
import type { IBundleStore } from '../../transport/interfaces/bundle-store.js'
import type { ITransportCarrier } from '../../transport/interfaces/transport-carrier.js'
import { buildStatusWebviewHtml } from '../sidebar/webview-html.js'
import {
  canonicalDirUri,
  createNonce,
  mountDshFrontendHtml,
  openFileInEditor,
  WebviewTransportBridge,
} from '../webview/webview-session.js'

const FILE_RESOURCE_PREFIX = 'dsh-resource://file/session/'
const TURN_DIFF_PREFIX = 'dsh-resource://turn-diff/session/'

type ParsedFileTarget = {
  readonly filePath: string
  readonly line?: number
  readonly endLine?: number
}

type ParsedTurnDiffTarget = {
  readonly sessionId: string
  readonly path: string
  readonly turn?: number
}

function parseLineNumber(params: unknown): { readonly line?: number; readonly endLine?: number } {
  if (!params || typeof params !== 'object') return {}
  const record = params as Record<string, unknown>
  const line = typeof record.line === 'number' && Number.isFinite(record.line) && record.line > 0
    ? Math.floor(record.line)
    : undefined
  const endLine = typeof record.endLine === 'number' && Number.isFinite(record.endLine) && record.endLine > 0
    ? Math.floor(record.endLine)
    : undefined
  return { line, endLine }
}

function parseFileResource(address: string, params: unknown, workspaceRoot?: string): ParsedFileTarget | undefined {
  if (!address.startsWith(FILE_RESOURCE_PREFIX)) return undefined
  const hashIdx = address.indexOf('#')
  const rawBody = (hashIdx >= 0 ? address.slice(0, hashIdx) : address).slice(FILE_RESOURCE_PREFIX.length)
  const hash = hashIdx >= 0 ? address.slice(hashIdx + 1) : ''
  const slashIdx = rawBody.indexOf('/')
  if (slashIdx <= 0) return undefined

  const encodedPath = rawBody.slice(slashIdx + 1)
  if (!encodedPath) return undefined

  let decodedPath: string
  try {
    decodedPath = encodedPath.split('/').map(seg => decodeURIComponent(seg)).join('/')
  } catch {
    return undefined
  }
  if (/^\/[A-Za-z]:\//.test(decodedPath)) {
    decodedPath = decodedPath.slice(1)
  }

  const candidate = path.isAbsolute(decodedPath) || !workspaceRoot
    ? decodedPath
    : path.join(workspaceRoot, decodedPath)
  if (!existsSync(candidate)) return undefined

  const hashMatch = /^L?(\d+)(?:-L?(\d+))?$/i.exec(hash)
  const fromParams = parseLineNumber(params)
  const line = fromParams.line ?? (hashMatch ? Number(hashMatch[1]) : undefined)
  const endLine = fromParams.endLine ?? (hashMatch?.[2] ? Number(hashMatch[2]) : undefined)
  return { filePath: candidate, line, endLine }
}

function parseTurnDiffResource(address: string): ParsedTurnDiffTarget | undefined {
  if (!address.startsWith(TURN_DIFF_PREFIX)) return undefined
  const rest = address.slice(TURN_DIFF_PREFIX.length)
  const firstSlash = rest.indexOf('/')
  if (firstSlash <= 0) return undefined
  const secondSlash = rest.indexOf('/', firstSlash + 1)
  if (secondSlash <= firstSlash + 1) return undefined

  const rawSid = rest.slice(0, firstSlash)
  const rawScope = rest.slice(firstSlash + 1, secondSlash)
  const rawPath = rest.slice(secondSlash + 1)
  if (!rawPath) return undefined

  try {
    const sessionId = decodeURIComponent(rawSid)
    const relPath = decodeURIComponent(rawPath)
    if (!sessionId || !relPath) return undefined
    if (rawScope === 'all') return { sessionId, path: relPath }
    if (/^[1-9]\d*$/.test(rawScope)) return { sessionId, turn: Number(rawScope), path: relPath }
    return undefined
  } catch {
    return undefined
  }
}

export function parseExternalBrowserUrl(target: SidebarTabTarget): string | undefined {
  if (target.action !== 'tab' || target.kind !== 'browser') return undefined
  if (!target.params || typeof target.params !== 'object') return undefined
  const raw = (target.params as Record<string, unknown>).url
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? trimmed : undefined
  } catch {
    return undefined
  }
}

export function deriveTabPanelKey(target: SidebarTabTarget): string {
  if (target.action === 'resource' && target.address) {
    return `res:${target.sessionId ?? ''}|${target.address}`
  }
  if (target.action === 'tab' && target.kind) {
    return `tab:${target.sessionId ?? ''}|${target.kind}`
  }
  const key = target.title || target.kind || target.address || 'item'
  return `content:${target.sessionId ?? ''}|${target.kind ?? ''}|${key}`
}

export function deriveTabPanelTitle(target: SidebarTabTarget): string {
  if (target.title && target.title.trim().length > 0) return target.title.trim()
  if (target.address?.startsWith('dsh-resource://changes-review/session/')) {
    const turn = target.address.split('/').at(-1)
    return turn ? `DSH Review (T${turn})` : 'DSH Review'
  }
  if (target.address?.startsWith('dsh-resource://plan')) return 'DSH Plan'
  if (target.address) {
    const tail = target.address.split('/').filter(Boolean).at(-1) ?? target.address
    try {
      return `DSH: ${decodeURIComponent(tail)}`
    } catch {
      return `DSH: ${tail}`
    }
  }
  if (target.kind) return `DSH: ${target.kind}`
  return 'DSH Tab'
}

type ManagedPanel = {
  readonly panel: vscode.WebviewPanel
  readonly transport: WebviewTransportBridge
  readonly disposables: vscode.Disposable[]
  currentTarget: SidebarTabTarget
}

export class TabPanelManager implements vscode.Disposable {
  private readonly panels = new Map<string, ManagedPanel>()
  private readonly themeSub: vscode.Disposable

  constructor(
    private readonly carrier: ITransportCarrier,
    private readonly bundleStore: IBundleStore,
    private readonly getWorkspaceRoot: () => string | undefined,
    private readonly cacheRootUri: vscode.Uri,
    private readonly onOpenDiff: (req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }) => Promise<void>,
  ) {
    this.themeSub = vscode.window.onDidChangeActiveColorTheme(() => {
      for (const entry of this.panels.values()) entry.transport.pushTheme()
    })
  }

  async open(target: SidebarTabTarget): Promise<void> {
    const externalUrl = parseExternalBrowserUrl(target)
    if (externalUrl) {
      await vscode.env.openExternal(vscode.Uri.parse(externalUrl))
      return
    }

    if (target.action === 'resource' && target.address) {
      const fileTarget = parseFileResource(target.address, target.params, this.getWorkspaceRoot())
      if (fileTarget) {
        await openFileInEditor(fileTarget.filePath, this.getWorkspaceRoot(), fileTarget.line, fileTarget.endLine)
        return
      }

      const diffTarget = parseTurnDiffResource(target.address)
      if (diffTarget) {
        await this.onOpenDiff(diffTarget)
        return
      }
    }

    if (target.action === 'tab' && target.kind === 'terminal') {
      const term = vscode.window.createTerminal({ name: 'DSH', cwd: this.getWorkspaceRoot() })
      term.show(false)
      return
    }

    const key = deriveTabPanelKey(target)
    const existing = this.panels.get(key)
    if (existing) {
      existing.currentTarget = target
      existing.panel.title = deriveTabPanelTitle(target)
      existing.panel.reveal(vscode.ViewColumn.Active)
      existing.transport.post({ type: 'shell.openTabTarget', target })
      return
    }

    const canonicalRoot = canonicalDirUri(this.cacheRootUri.fsPath)
    const panel = vscode.window.createWebviewPanel(
      'dshVscodeInside.tab',
      deriveTabPanelTitle(target),
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this.cacheRootUri, canonicalRoot],
      },
    )

    const transport = new WebviewTransportBridge(
      () => panel.webview,
      this.carrier,
      this.bundleStore,
      this.getWorkspaceRoot,
    )

    const entry: ManagedPanel = { panel, transport, disposables: [], currentTarget: target }
    this.panels.set(key, entry)

    entry.disposables.push(
      panel.webview.onDidReceiveMessage((raw: unknown) => {
        void this.handlePanelMessage(entry, raw as WebviewToHostMessage)
      }),
      panel.onDidDispose(() => {
        this.panels.delete(key)
        entry.transport.dispose()
        for (const d of entry.disposables) d.dispose()
      }),
    )

    await this.mountPanel(entry)
  }

  dispose(): void {
    this.themeSub.dispose()
    for (const entry of [...this.panels.values()]) {
      entry.panel.dispose()
    }
    this.panels.clear()
  }

  private async mountPanel(entry: ManagedPanel): Promise<void> {
    const webview = entry.panel.webview
    webview.html = buildStatusWebviewHtml({
      cspSource: webview.cspSource,
      nonce: createNonce(),
      mode: 'connecting',
      title: '正在打开 DSH 页签',
      detail: entry.panel.title,
    })

    try {
      webview.html = await mountDshFrontendHtml({
        webview,
        carrier: this.carrier,
        bundleStore: this.bundleStore,
        workspaceRoot: this.getWorkspaceRoot(),
        tabTarget: entry.currentTarget,
      })
      this.carrier.connect()
      entry.transport.pushTheme()
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      webview.html = buildStatusWebviewHtml({
        cspSource: webview.cspSource,
        nonce: createNonce(),
        mode: 'error',
        title: '无法打开 DSH 页签',
        detail: reason,
      })
    }
  }

  private async handlePanelMessage(entry: ManagedPanel, msg: WebviewToHostMessage): Promise<void> {
    if (msg.type === 'shell.ready') {
      entry.transport.pushTheme()
      entry.transport.post({ type: 'shell.openTabTarget', target: entry.currentTarget })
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

    if (msg.type === 'shell.openDiff') {
      await this.onOpenDiff({ path: msg.path, sessionId: msg.sessionId, turn: msg.turn })
      return
    }

    if (msg.type === 'shell.openTerminal') {
      const term = vscode.window.createTerminal({ name: 'DSH', cwd: this.getWorkspaceRoot() })
      term.show(false)
      const cleaned = msg.command.replace(/\r/g, '').replace(/\n+$/g, '')
      if (cleaned.length > 0) term.sendText(cleaned, false)
      return
    }

    if (msg.type === 'shell.openSidebarTab') {
      await this.open(msg.target)
      return
    }

    await entry.transport.handleTransportMessage(msg)
  }
}
