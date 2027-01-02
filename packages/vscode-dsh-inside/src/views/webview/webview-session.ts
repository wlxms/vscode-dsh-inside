import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import * as vscode from 'vscode'
import type { HostToWebviewMessage, SidebarTabTarget, WebviewToHostMessage } from '@vscode-dsh-inside/protocol'
import type { IBundleStore } from '../../transport/interfaces/bundle-store.js'
import type { ITransportCarrier } from '../../transport/interfaces/transport-carrier.js'
import { buildConnectedWebviewHtml } from '../sidebar/webview-html.js'

export type SymbolHitPayload = {
  readonly name: string
  readonly file: string
  readonly line: number
  readonly endLine?: number
  readonly kind?: string
}

type CachedSymbolEntry = {
  readonly at: number
  readonly hits: readonly SymbolHitPayload[]
}

const SYMBOL_CACHE_TTL_MS = 15_000
const workspaceSymbolCache = new Map<string, CachedSymbolEntry>()

export function canonicalFileUri(targetPath: string): vscode.Uri {
  try {
    if (existsSync(targetPath)) {
      return vscode.Uri.file(realpathSync.native(targetPath))
    }
  } catch {
    return vscode.Uri.file(targetPath)
  }
  return vscode.Uri.file(targetPath)
}

export function canonicalDirUri(rawPath: string): vscode.Uri {
  try {
    mkdirSync(rawPath, { recursive: true })
  } catch {
    return vscode.Uri.file(rawPath)
  }
  return canonicalFileUri(rawPath)
}

export function createNonce(): string {
  return randomBytes(16).toString('hex')
}

function decodeHtmlAttr(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

export function parseFrontendAssets(indexHtml: string): readonly { readonly tag: 'script' | 'style' | 'bootstrap'; readonly url: string }[] {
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

export function parseInlineLoaderScripts(indexHtml: string): readonly string[] {
  const out: string[] = []
  for (const match of indexHtml.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    const body = match[1]?.trim() ?? ''
    if (!body.includes('__ModuleLoader__')) continue
    out.push(body)
  }
  return out
}

export async function mountDshFrontendHtml(params: {
  readonly webview: vscode.Webview
  readonly carrier: ITransportCarrier
  readonly bundleStore: IBundleStore
  readonly workspaceRoot?: string
  readonly lastSessionId?: string
  readonly tabTarget?: SidebarTabTarget
}): Promise<string> {
  const nonce = createNonce()
  const boot = await params.carrier.fetchBoot()
  const assets = boot.indexHtml ? parseFrontendAssets(boot.indexHtml) : []
  const inlineHeadScripts = boot.indexHtml ? parseInlineLoaderScripts(boot.indexHtml) : []
  const rewritten: { tag: 'script' | 'style' | 'bootstrap'; uri: string }[] = []

  for (const asset of assets) {
    const localPath = asset.tag === 'bootstrap'
      ? await params.bundleStore.resolveBundlePath(asset.url)
      : await params.bundleStore.resolveAssetPath(asset.url)
    rewritten.push({
      tag: asset.tag,
      uri: params.webview.asWebviewUri(canonicalFileUri(localPath)).toString(),
    })
  }

  return buildConnectedWebviewHtml({
    cspSource: params.webview.cspSource,
    nonce,
    boot,
    rewrittenAssetUrls: rewritten,
    inlineHeadScripts,
    workspaceRoot: params.workspaceRoot,
    lastSessionId: params.lastSessionId,
    tabTarget: params.tabTarget,
  })
}

function toBase64(bytes: Uint8Array | undefined): string {
  if (!bytes || bytes.byteLength === 0) return ''
  return Buffer.from(bytes).toString('base64')
}

function fromBase64(encoded: string | undefined): Uint8Array | undefined {
  if (!encoded) return undefined
  return new Uint8Array(Buffer.from(encoded, 'base64'))
}

function normalizePathPrefix(raw: string): string {
  return path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function splitQualifiedSymbol(query: string): { readonly leaf: string; readonly qualifier: string } {
  const cleaned = query.trim().replace(/\(\)$/, '')
  const sepIdx = Math.max(cleaned.lastIndexOf('::'), cleaned.lastIndexOf('.'))
  if (sepIdx < 0) return { leaf: cleaned, qualifier: '' }
  const sepLen = cleaned.startsWith('::', sepIdx) ? 2 : 1
  return {
    qualifier: cleaned.slice(0, sepIdx),
    leaf: cleaned.slice(sepIdx + sepLen),
  }
}

function matchesQualifiedSymbol(sym: vscode.SymbolInformation, query: string, qualifier: string, leaf: string): boolean {
  const cleanedQuery = query.trim().replace(/\(\)$/, '')
  const dotQualified = sym.containerName ? `${sym.containerName}.${sym.name}` : sym.name
  const cppQualified = sym.containerName ? `${sym.containerName}::${sym.name}` : sym.name
  if (sym.name === cleanedQuery || dotQualified === cleanedQuery || cppQualified === cleanedQuery) return true
  if (qualifier.length === 0) return false
  const normQual = qualifier.replace(/::/g, '.')
  const normContainer = (sym.containerName || '').replace(/::/g, '.')
  return sym.name === leaf && (normContainer === normQual || normContainer.endsWith(`.${normQual}`))
}

function collectMatchingDocumentSymbols(
  nodes: readonly vscode.DocumentSymbol[],
  file: string,
  container: string,
  query: string,
  qualifier: string,
  leaf: string,
  seen: Set<string>,
  out: SymbolHitPayload[],
): void {
  for (const node of nodes) {
    const dotQualified = container ? `${container}.${node.name}` : node.name
    const cppQualified = container ? `${container}::${node.name}` : node.name
    const normQual = qualifier.replace(/::/g, '.')
    const normContainer = container.replace(/::/g, '.')
    const exact = node.name === query || dotQualified === query || cppQualified === query
    const qualMatch = qualifier.length > 0 && node.name === leaf && (normContainer === normQual || normContainer.endsWith(`.${normQual}`))
    if (exact || qualMatch) {
      const line = node.selectionRange.start.line + 1
      const endLine = node.range.end.line + 1
      const key = `${query}|${file.toLowerCase()}:${line}`
      if (!seen.has(key)) {
        seen.add(key)
        const kindLabel = typeof vscode.SymbolKind[node.kind] === 'string'
          ? vscode.SymbolKind[node.kind].toLowerCase()
          : 'symbol'
        out.push({
          name: query,
          file,
          line,
          ...(endLine > line ? { endLine } : {}),
          kind: kindLabel,
        })
      }
    }

    if (Array.isArray(node.children) && node.children.length > 0) {
      collectMatchingDocumentSymbols(node.children, file, dotQualified, query, qualifier, leaf, seen, out)
    }
  }
}

async function resolveFromOpenEditors(
  query: string,
  qualifier: string,
  leaf: string,
  seen: Set<string>,
  out: SymbolHitPayload[],
): Promise<void> {
  for (const editor of vscode.window.visibleTextEditors.slice(0, 6)) {
    const doc = editor.document
    if (doc.uri.scheme !== 'file') continue
    try {
      const result = await Promise.race([
        vscode.commands.executeCommand<vscode.DocumentSymbol[]>('vscode.executeDocumentSymbolProvider', doc.uri),
        new Promise<readonly vscode.DocumentSymbol[]>(resolve => setTimeout(() => resolve([]), 150)),
      ])
      if (!Array.isArray(result)) continue
      collectMatchingDocumentSymbols(result, doc.uri.fsPath, '', query, qualifier, leaf, seen, out)
    } catch {
      // Ignore individual document symbol provider failures.
    }
  }
}

export async function resolveWorkspaceSymbols(queries: readonly string[], cwd?: string): Promise<readonly SymbolHitPayload[]> {
  const unique = [...new Set(queries.filter(q => typeof q === 'string' && q.trim().length >= 2))].slice(0, 24)
  if (unique.length === 0) return []

  const cwdPrefix = cwd ? normalizePathPrefix(cwd) : ''
  const hits: SymbolHitPayload[] = []
  const seen = new Set<string>()
  const deadline = Date.now() + 1200

  for (const query of unique) {
    const cacheKey = `${cwdPrefix}\u0000${query}`
    const cached = workspaceSymbolCache.get(cacheKey)
    if (cached && Date.now() - cached.at < SYMBOL_CACHE_TTL_MS) {
      for (const hit of cached.hits) {
        const key = `${query}|${hit.file.toLowerCase()}:${hit.line}`
        if (seen.has(key)) continue
        seen.add(key)
        hits.push(hit)
      }
      continue
    }

    if (Date.now() > deadline) break
    const { qualifier, leaf } = splitQualifiedSymbol(query)
    if (leaf.length < 2) continue

    const queryHits: SymbolHitPayload[] = []
    let symbols: readonly vscode.SymbolInformation[] = []
    try {
      const result = await Promise.race([
        vscode.commands.executeCommand<vscode.SymbolInformation[]>('vscode.executeWorkspaceSymbolProvider', leaf),
        new Promise<readonly vscode.SymbolInformation[]>(resolve => setTimeout(() => resolve([]), 400)),
      ])
      symbols = Array.isArray(result) ? result : []
    } catch {
      symbols = []
    }

    for (const sym of symbols) {
      if (sym.location.uri.scheme !== 'file') continue
      if (!matchesQualifiedSymbol(sym, query, qualifier, leaf)) continue

      const file = sym.location.uri.fsPath
      const line = sym.location.range.start.line + 1
      const endLine = sym.location.range.end.line + 1
      const key = `${query}|${file.toLowerCase()}:${line}`
      if (seen.has(key)) continue
      seen.add(key)

      const kindLabel = typeof vscode.SymbolKind[sym.kind] === 'string'
        ? vscode.SymbolKind[sym.kind].toLowerCase()
        : 'symbol'
      queryHits.push({
        name: query,
        file,
        line,
        ...(endLine > line ? { endLine } : {}),
        kind: kindLabel,
      })
    }

    if (queryHits.length === 0 && Date.now() <= deadline) {
      await resolveFromOpenEditors(query, qualifier, leaf, seen, queryHits)
    }

    if (cwdPrefix) {
      queryHits.sort((a, b) => {
        const aLocal = normalizePathPrefix(a.file).startsWith(cwdPrefix) ? 0 : 1
        const bLocal = normalizePathPrefix(b.file).startsWith(cwdPrefix) ? 0 : 1
        return aLocal - bLocal
      })
    }

    if (workspaceSymbolCache.size >= 300) {
      const oldest = workspaceSymbolCache.keys().next()
      if (!oldest.done) workspaceSymbolCache.delete(oldest.value)
    }
    workspaceSymbolCache.set(cacheKey, { at: Date.now(), hits: queryHits })
    hits.push(...queryHits)
  }

  return hits
}

export async function openFileInEditor(
  rawPath: string,
  workspaceRoot: string | undefined,
  line?: number,
  endLine?: number,
): Promise<void> {
  const resolvedPath = workspaceRoot && !path.isAbsolute(rawPath)
    ? path.join(workspaceRoot, rawPath)
    : rawPath
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(resolvedPath))
  const editor = await vscode.window.showTextDocument(doc)
  if (!line || line <= 0) return

  const startLine = line - 1
  const targetEndLine = endLine && endLine > line ? endLine - 1 : startLine
  const start = new vscode.Position(startLine, 0)
  const end = new vscode.Position(
    targetEndLine,
    targetEndLine > startLine ? doc.lineAt(Math.min(targetEndLine, doc.lineCount - 1)).text.length : 0,
  )
  editor.selection = new vscode.Selection(start, end)
  editor.revealRange(new vscode.Range(start, end), vscode.TextEditorRevealType.InCenter)
}

export function themeModeOfCurrentVscode(): 'light' | 'dark' {
  const kind = vscode.window.activeColorTheme.kind
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight
    ? 'light'
    : 'dark'
}

export class WebviewTransportBridge implements vscode.Disposable {
  private readonly streamDisposers = new Map<string, () => void>()
  private readonly fetchAborts = new Map<string, AbortController>()

  constructor(
    private readonly getWebview: () => vscode.Webview | undefined,
    private readonly carrier: ITransportCarrier,
    private readonly bundleStore: IBundleStore,
    private readonly getWorkspaceRoot: () => string | undefined,
  ) {}

  post(message: HostToWebviewMessage): void {
    void this.getWebview()?.postMessage(message)
  }

  pushTheme(): void {
    this.post({ type: 'shell.theme', mode: themeModeOfCurrentVscode() })
  }

  async handleTransportMessage(msg: WebviewToHostMessage): Promise<boolean> {
    if (msg.type === 'coderef.resolveSymbols') {
      const hits = await resolveWorkspaceSymbols(msg.queries, msg.cwd ?? this.getWorkspaceRoot())
      this.post({ type: 'coderef.symbolsResult', requestId: msg.requestId, hits })
      return true
    }

    if (msg.type === 'dsh.fetch.abort') {
      this.fetchAborts.get(msg.requestId)?.abort()
      this.fetchAborts.delete(msg.requestId)
      return true
    }

    if (msg.type === 'dsh.fetch') {
      await this.handleFetch(msg)
      return true
    }

    if (msg.type === 'dsh.bundle.load') {
      await this.handleBundleLoad(msg.requestId, msg.url)
      return true
    }

    if (msg.type === 'dsh.stream.open') {
      const disposeStream = this.carrier.openStream(msg.endpoint, msg.payload, {
        onItem: (item) => { this.post({ type: 'dsh.stream.item', streamId: msg.streamId, item }) },
        onEnd: () => {
          this.streamDisposers.delete(msg.streamId)
          this.post({ type: 'dsh.stream.end', streamId: msg.streamId })
        },
        onError: (message) => {
          this.streamDisposers.delete(msg.streamId)
          this.post({ type: 'dsh.stream.error', streamId: msg.streamId, message })
        },
      })
      this.streamDisposers.set(msg.streamId, disposeStream)
      return true
    }

    if (msg.type === 'dsh.stream.cancel') {
      this.streamDisposers.get(msg.streamId)?.()
      this.streamDisposers.delete(msg.streamId)
      return true
    }

    return false
  }

  dispose(): void {
    for (const disposeStream of this.streamDisposers.values()) disposeStream()
    this.streamDisposers.clear()
    for (const abort of this.fetchAborts.values()) abort.abort()
    this.fetchAborts.clear()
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
      this.post({
        type: 'dsh.fetch.response',
        requestId: msg.requestId,
        ok: true,
        status: response.status,
        headers: response.headers,
        bodyBase64: toBase64(response.body),
      })
    } catch (error) {
      this.post({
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
    const webview = this.getWebview()
    if (!webview) return
    try {
      const filePath = await this.bundleStore.resolveBundlePath(bundleUrl)
      const scriptUri = webview.asWebviewUri(canonicalFileUri(filePath)).toString()
      this.post({ type: 'dsh.bundle.loaded', requestId, ok: true, scriptUri })
    } catch (error) {
      this.post({
        type: 'dsh.bundle.loaded',
        requestId,
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
