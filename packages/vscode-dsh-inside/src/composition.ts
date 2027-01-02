import { readFile } from 'node:fs/promises'
import path from 'node:path'
import * as vscode from 'vscode'
import {
  DSH_VSCODE_DIFF_SCHEME,
  type ChangeEntryRecord,
  type DiagnosticSeverity,
  type IDependencyItem,
  type PromptChipData,
} from '@vscode-dsh-inside/protocol'
import { DependencyChipCodec } from './context/chip-codecs/dependency-chip-codec.js'
import { DiagnosticChipCodec } from './context/chip-codecs/diagnostic-chip-codec.js'
import { DirectoryChipCodec } from './context/chip-codecs/directory-chip-codec.js'
import { FileChipCodec } from './context/chip-codecs/file-chip-codec.js'
import { SelectionChipCodec } from './context/chip-codecs/selection-chip-codec.js'
import { SessionChipCodec } from './context/chip-codecs/session-chip-codec.js'
import { CargoTomlReader } from './context/dependency-readers/cargo-toml-reader.js'
import { GoModReader } from './context/dependency-readers/go-mod-reader.js'
import { PackageJsonReader } from './context/dependency-readers/package-json-reader.js'
import { PyprojectReader } from './context/dependency-readers/pyproject-reader.js'
import { ContextRegistry } from './context/factories/context-registry.js'
import { BridgeTurnChangesClient } from './diff/clients/bridge-turn-changes-client.js'
import { buildTurnDiffUriPath, parseTurnDiffUri } from './diff/uri/diff-uri-codec.js'
import { StorageBundleStore } from './transport/bundle-stores/storage-bundle-store.js'
import { WsHttpCarrier } from './transport/carriers/ws-http-carrier.js'
import type { ExplicitBridgeSettings } from './transport/models/transport-config.js'
import { LoopbackHostProbe } from './transport/probes/loopback-host-probe.js'
import { LocalDshResolver } from './transport/resolvers/local-dsh-resolver.js'
import { ReviewStatusController } from './views/review-bar/review-status-controller.js'
import { SidebarProvider } from './views/sidebar/sidebar-provider.js'
import { TabPanelManager } from './views/tabs/tab-panel-manager.js'

const LAST_SESSION_STATE_KEY = 'dshVscodeInside.lastSessionId'

const SEVERITY_MAP = new Map<vscode.DiagnosticSeverity, DiagnosticSeverity>([
  [vscode.DiagnosticSeverity.Error, 'error'],
  [vscode.DiagnosticSeverity.Warning, 'warning'],
  [vscode.DiagnosticSeverity.Information, 'info'],
  [vscode.DiagnosticSeverity.Hint, 'hint'],
])

function readBridgeSettings(): ExplicitBridgeSettings {
  const cfg = vscode.workspace.getConfiguration('dshVscodeInside')
  const inspected = cfg.inspect<string>('baseUrl')
  const explicitBase = inspected?.workspaceFolderValue ?? inspected?.workspaceValue ?? inspected?.globalValue ?? ''
  return {
    baseUrl: explicitBase.trim(),
    token: cfg.get<string>('bridgeToken', '').trim(),
    tokenFile: cfg.get<string>('bridgeTokenFile', '').trim(),
    startCommand: cfg.get<string>('startCommand', '').trim(),
  }
}

function workspaceRoot(): string | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
}

async function confirmRevert(label: string): Promise<boolean> {
  const choice = await vscode.window.showWarningMessage(
    `确定撤销 ${label} 的更改并恢复到修改前吗？`,
    { modal: true },
    '确认撤销',
  )
  return choice === '确认撤销'
}

function inActiveWorkspace(entry: ChangeEntryRecord): boolean {
  const root = workspaceRoot()
  if (!root) return true
  const rootKey = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const absKey = entry.absolutePath.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return absKey === rootKey || absKey.startsWith(`${rootKey}/`)
}

function relativeOf(fsPath: string): string {
  const root = workspaceRoot()
  if (!root) return fsPath.replace(/\\/g, '/')
  return path.relative(root, fsPath).replace(/\\/g, '/')
}

function buildDiffUri(
  side: 'before' | 'after',
  relPath: string,
  sessionId?: string,
  turn?: number,
): vscode.Uri {
  const parts = buildTurnDiffUriPath(side, relPath, sessionId, turn)
  return vscode.Uri.from({
    scheme: DSH_VSCODE_DIFF_SCHEME,
    authority: parts.authority,
    path: parts.path,
  })
}

async function scanDependencies(contextRegistry: ContextRegistry): Promise<readonly IDependencyItem[]> {
  const root = workspaceRoot()
  if (!root) return []

  const manifests = contextRegistry.supportedManifestNames()
  const collected: IDependencyItem[] = []

  for (const name of manifests) {
    const uris = await vscode.workspace.findFiles(`**/${name}`, '**/{node_modules,.git,dist,lib,.dsh-runtime}/**', 20)
    for (const uri of uris) {
      const content = await readFile(uri.fsPath, 'utf8')
      const rel = path.relative(root, uri.fsPath).replace(/\\/g, '/')
      collected.push(...contextRegistry.parseManifest(rel, content))
    }
  }

  collected.sort((a, b) => a.name.localeCompare(b.name))
  return collected
}

async function runAction(action: () => Promise<void>): Promise<void> {
  try {
    await action()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    void vscode.window.showErrorMessage(`DSH Inside: ${message}`)
  }
}

export function composeExtension(context: vscode.ExtensionContext): void {
  const contextRegistry = new ContextRegistry()
  contextRegistry.registerCodec(new FileChipCodec())
  contextRegistry.registerCodec(new DirectoryChipCodec())
  contextRegistry.registerCodec(new SessionChipCodec())
  contextRegistry.registerCodec(new SelectionChipCodec())
  contextRegistry.registerCodec(new DependencyChipCodec())
  contextRegistry.registerCodec(new DiagnosticChipCodec())

  contextRegistry.registerReader(new PackageJsonReader())
  contextRegistry.registerReader(new CargoTomlReader())
  contextRegistry.registerReader(new PyprojectReader())
  contextRegistry.registerReader(new GoModReader())

  const probe = new LoopbackHostProbe()
  const hostResolver = new LocalDshResolver({
    probe,
    getSettings: readBridgeSettings,
    managedRuntimeDir: path.join(context.globalStorageUri.fsPath, 'dsh-runtime'),
    pluginRoots: [path.resolve(context.extensionPath, '..')],
  })
  const carrier = new WsHttpCarrier(() => hostResolver.current())
  const cacheDir = path.join(context.globalStorageUri.fsPath, 'bundle-cache')
  const bundleStore = new StorageBundleStore(cacheDir, carrier)
  const changesClient = new BridgeTurnChangesClient(carrier)

  const offState = carrier.onConnectionState((connected) => {
    if (!connected) return
    void changesClient.refresh().catch(() => undefined)
  })

  const openChangeDiff = async (req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }): Promise<void> => {
    if (req.sessionId && req.turn !== undefined) {
      const left = buildDiffUri('before', req.path, req.sessionId, req.turn)
      const right = buildDiffUri('after', req.path, req.sessionId, req.turn)
      await vscode.commands.executeCommand('vscode.diff', left, right, `DSH Turn ${req.turn}: ${req.path}`)
      return
    }
    const entry = changesClient.entryFor(req.path)
    const root = workspaceRoot()
    const absolutePath = entry?.absolutePath ?? (root ? path.join(root, req.path) : req.path)
    await vscode.commands.executeCommand('vscode.diff', buildDiffUri('before', req.path), vscode.Uri.file(absolutePath), `DSH Diff: ${req.path}`)
  }

  const tabPanels = new TabPanelManager(
    carrier,
    bundleStore,
    workspaceRoot,
    context.globalStorageUri,
    openChangeDiff,
  )

  const sidebar = new SidebarProvider(
    carrier,
    bundleStore,
    contextRegistry,
    changesClient,
    hostResolver,
    workspaceRoot,
    context.globalStorageUri,
    openChangeDiff,
    () => context.workspaceState.get<string>(LAST_SESSION_STATE_KEY),
    (sessionId) => {
      void context.workspaceState.update(LAST_SESSION_STATE_KEY, sessionId)
    },
    (target) => tabPanels.open(target),
  )
  const reviewStatus = new ReviewStatusController(
    changesClient,
    workspaceRoot,
    (authority, uriPath) => parseTurnDiffUri(authority, uriPath)?.path,
  )

  const diffContentProvider: vscode.TextDocumentContentProvider = {
    async provideTextDocumentContent(uri) {
      const parsed = parseTurnDiffUri(uri.authority, uri.path)
      if (!parsed) return ''
      const diff = await changesClient.diff({
        path: parsed.path,
        sessionId: parsed.sessionId,
        turn: parsed.turn,
      })
      return parsed.side === 'before' ? diff.before : diff.after
    },
  }

  context.subscriptions.push(
    { dispose: offState },
    hostResolver,
    carrier,
    changesClient,
    tabPanels,
    sidebar,
    reviewStatus,
    vscode.window.registerWebviewViewProvider('dshVscodeInside.sidebar', sidebar, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.workspace.registerTextDocumentContentProvider(DSH_VSCODE_DIFF_SCHEME, diffContentProvider),
    vscode.commands.registerCommand('dshVscodeInside.reconnect', async () => {
      await sidebar.refreshConnection()
    }),
    vscode.commands.registerCommand('dshVscodeInside.openFullWeb', async () => {
      await sidebar.openFullWeb()
    }),
    vscode.commands.registerCommand('dshVscodeInside.sendSelection', () => {
      const editor = vscode.window.activeTextEditor
      if (!editor || editor.selection.isEmpty) return
      const chip: PromptChipData = {
        kind: 'selection',
        path: relativeOf(editor.document.uri.fsPath),
        startLine: editor.selection.start.line + 1,
        endLine: editor.selection.end.line + 1,
        text: editor.document.getText(editor.selection),
        language: editor.document.languageId,
      }
      sidebar.postChips([chip])
    }),
    vscode.commands.registerCommand('dshVscodeInside.sendFile', (uri?: vscode.Uri) => {
      const target = uri ?? vscode.window.activeTextEditor?.document.uri
      if (!target) return
      sidebar.postChips([{ kind: 'file', path: relativeOf(target.fsPath) }])
    }),
    vscode.commands.registerCommand('dshVscodeInside.sendDependency', (node?: { readonly item?: IDependencyItem }) => {
      const item = node?.item
      if (!item) return
      sidebar.postChips([{
        kind: 'dependency',
        ecosystem: item.ecosystem,
        name: item.name,
        version: item.version,
        manifestPath: item.manifestPath,
        section: item.section,
      }])
    }),
    vscode.commands.registerCommand('dshVscodeInside.addDependency', async () => {
      const items = await scanDependencies(contextRegistry)
      if (items.length === 0) {
        vscode.window.showInformationMessage('No supported dependency manifests found in workspace.')
        return
      }

      const picked = await vscode.window.showQuickPick(
        items.map(item => ({
          label: `$(package) ${item.name}`,
          description: `${item.version} · ${item.ecosystem}`,
          detail: `${item.manifestPath} [${item.section}]`,
          item,
        })),
        { placeHolder: 'Select a dependency to attach as a DSH prompt chip' },
      )
      if (!picked) return

      sidebar.postChips([{
        kind: 'dependency',
        ecosystem: picked.item.ecosystem,
        name: picked.item.name,
        version: picked.item.version,
        manifestPath: picked.item.manifestPath,
        section: picked.item.section,
      }])
    }),
    vscode.commands.registerCommand('dshVscodeInside.sendDiagnostics', () => {
      const editor = vscode.window.activeTextEditor
      if (!editor) return
      const diags = vscode.languages.getDiagnostics(editor.document.uri)
      const chips: PromptChipData[] = diags.map(diag => ({
        kind: 'diagnostic',
        path: relativeOf(editor.document.uri.fsPath),
        line: diag.range.start.line + 1,
        severity: SEVERITY_MAP.get(diag.severity) ?? 'info',
        message: diag.message,
        code: typeof diag.code === 'object' ? String(diag.code.value) : (diag.code ? String(diag.code) : undefined),
      }))
      sidebar.postChips(chips)
    }),
    vscode.commands.registerCommand('dshVscodeInside.openDiff', async (entry?: ChangeEntryRecord | { readonly path: string; readonly sessionId?: string; readonly turn?: number }) => {
      if (!entry) return
      await openChangeDiff({ path: entry.path, sessionId: entry.sessionId, turn: entry.turn })
    }),
    vscode.commands.registerCommand('dshVscodeInside.acceptChange', async (target?: string | { readonly path?: string }) => {
      const relPath = typeof target === 'string' ? target : target?.path
      if (!relPath) return
      await runAction(() => changesClient.accept(relPath))
    }),
    vscode.commands.registerCommand('dshVscodeInside.revertChange', async (target?: string | { readonly path?: string }) => {
      const relPath = typeof target === 'string' ? target : target?.path
      if (!relPath) return
      if (!(await confirmRevert(`"${relPath}"`))) return
      await runAction(() => changesClient.reject(relPath))
    }),
    vscode.commands.registerCommand('dshVscodeInside.acceptAllChanges', async () => {
      const pending = changesClient.entries().filter(entry => entry.resolution === 'pending' && inActiveWorkspace(entry))
      for (const entry of pending) {
        await runAction(() => changesClient.accept(entry.path))
      }
    }),
    vscode.commands.registerCommand('dshVscodeInside.rejectAllChanges', async () => {
      const pending = changesClient.entries().filter(entry => entry.resolution === 'pending' && inActiveWorkspace(entry))
      if (pending.length === 0) return
      if (!(await confirmRevert(`全部 ${pending.length} 个未确认文件`))) return
      for (const entry of pending) {
        await runAction(() => changesClient.reject(entry.path))
      }
    }),
    vscode.commands.registerCommand('dshVscodeInside.acceptActiveFile', async () => {
      const target = reviewStatus.activePendingPath()
      if (!target) return
      await runAction(() => changesClient.accept(target))
    }),
    vscode.commands.registerCommand('dshVscodeInside.rejectActiveFile', async () => {
      const target = reviewStatus.activePendingPath()
      if (!target) return
      if (!(await confirmRevert(`"${target}"`))) return
      await runAction(() => changesClient.reject(target))
    }),
    vscode.commands.registerCommand('dshVscodeInside.reviewChangesQuickPick', async () => {
      const pending = changesClient.entries().filter(entry => entry.resolution === 'pending' && inActiveWorkspace(entry))
      if (pending.length === 0) {
        vscode.window.showInformationMessage('No pending DSH file changes.')
        return
      }

      const items: (vscode.QuickPickItem & { readonly action: string; readonly entry?: ChangeEntryRecord })[] = [
        { label: '$(check-all) Accept All Pending Changes', description: `${pending.length} file(s)`, action: 'accept-all' },
        { label: '$(discard) Reject All Pending Changes', description: `${pending.length} file(s)`, action: 'reject-all' },
        ...pending.map(entry => ({
          label: `$(diff) ${entry.path}`,
          description: `${entry.action} · ${entry.origin}`,
          action: 'open',
          entry,
        })),
      ]
      const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Review DSH file changes' })
      if (!picked) return
      if (picked.action === 'accept-all') {
        for (const entry of pending) await runAction(() => changesClient.accept(entry.path))
        return
      }
      if (picked.action === 'reject-all') {
        if (!(await confirmRevert(`全部 ${pending.length} 个未确认文件`))) return
        for (const entry of pending) await runAction(() => changesClient.reject(entry.path))
        return
      }
      if (picked.entry) {
        await openChangeDiff({ path: picked.entry.path, sessionId: picked.entry.sessionId, turn: picked.entry.turn })
      }
    }),
    vscode.commands.registerCommand('dshVscodeInside.startDsh', async () => {
      const resolved = await hostResolver.resolve({ allowLaunch: true })
      if (resolved.status === 'ready') {
        await sidebar.refreshConnection()
        return
      }
      if (resolved.status === 'missing-dsh') {
        const picked = await vscode.window.showInformationMessage(resolved.message, '一键安装 DSH')
        if (picked === '一键安装 DSH') await sidebar.installDsh()
        return
      }
      vscode.window.showWarningMessage(resolved.message)
    }),
  )
}
