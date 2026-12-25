import type { HostToWebviewMessage } from '@vscode-dsh-inside/protocol'
import { ComposerChipSink } from './composer/chip-injector.js'
import { VscodeThemeSink } from './layout/vscode-theme-sink.js'
import type { VscodeBridgeWindowHandle } from './models/shell-messages.js'

type SlotsLike = {
  inject(slotName: string, factory: () => () => void): () => void
  register(spec: Record<string, unknown>, component: unknown): () => void
}

type WorkspaceItemLike = {
  readonly workspaceId?: string
  readonly path?: string
  readonly sessionIds?: readonly string[]
}

type SessionRowLike = {
  readonly sessionId?: string
  readonly cwd?: string
  readonly updatedAt?: number | string
  readonly blank?: boolean
  readonly origin?: string
  readonly retainedBy?: { readonly mainView?: number }
}

type WorkspacesLike = {
  readonly list?: {
    getSnapshot(): { readonly phase?: string; readonly items?: readonly WorkspaceItemLike[] }
    subscribe(listener: () => void): () => void
  }
  create?(request: { readonly path: string }): Promise<unknown>
}

type SessionsLike = {
  readonly list?: {
    getSnapshot(): { readonly phase?: string; readonly byId?: Readonly<Record<string, SessionRowLike>> }
    subscribe(listener: () => void): () => void
  }
}

type UiWorkspaceLike = {
  openSession?(sessionId: string): void
  startSession?(workspaceId: string, options?: { readonly clearPreviousDraft?: boolean }): void
}

type WorkspaceCreateResultLike = {
  readonly workspaceId?: string
}

type ShellClientDeps = {
  readonly slots?: SlotsLike
  readonly workspaces?: WorkspacesLike
  readonly sessions?: SessionsLike
  readonly uiWorkspace?: UiWorkspaceLike
  readonly getService?: (name: string) => unknown
}

type GlobalWithBridge = {
  __DSH_VSCODE_BRIDGE__?: VscodeBridgeWindowHandle
  __DSH_TURN_CHANGES_UI__?: {
    refresh?(): Promise<unknown>
    setDiffOpener?(value: { openDiff(req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }): void }): void
  }
  __DSH_TURN_CHANGES_OPENER__?: {
    openDiff(req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }): void
  }
  __DSH_TURN_CHANGES_WORKSPACE_ROOT__?: string
  __DSH_CODEREF_OPENERS__?: {
    openFile(filePath: string, line?: number, endLine?: number): void
    openTerminal(command: string): void
    resolveSymbols?(queries: readonly string[], cwd: string): Promise<readonly { name: string; file: string; line: number; endLine?: number; kind?: string }[]>
  }
}

function getGlobal(): GlobalWithBridge {
  return globalThis as GlobalWithBridge
}

function HiddenWorkspacePicker(): null {
  return null
}

function normalizeFsKey(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function parseUpdatedAtMs(value: number | string | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function sessionBelongsToWorkspace(
  sessionId: string,
  row: SessionRowLike,
  workspaceItem: WorkspaceItemLike | undefined,
  targetKey: string,
): boolean {
  if (row.origin === 'subagent') return false
  if (workspaceItem?.sessionIds?.includes(sessionId)) return true
  if (row.cwd && normalizeFsKey(row.cwd) === targetKey) return true
  return false
}

function chooseInitialSessionId(
  workspaceItem: WorkspaceItemLike | undefined,
  byId: Readonly<Record<string, SessionRowLike>>,
  targetKey: string,
  preferredSessionId?: string,
): string | undefined {
  const preferred = preferredSessionId?.trim()
  if (preferred) {
    const preferredRow = byId[preferred]
    if (preferredRow && sessionBelongsToWorkspace(preferred, preferredRow, workspaceItem, targetKey)) {
      return preferred
    }
  }

  let bestId: string | undefined
  let bestRank = -1
  for (const [id, row] of Object.entries(byId)) {
    if (row.blank === true) continue
    if (!sessionBelongsToWorkspace(id, row, workspaceItem, targetKey)) continue
    const rank = parseUpdatedAtMs(row.updatedAt)
    if (rank > bestRank || (rank === bestRank && bestId !== undefined && id < bestId)) {
      bestId = id
      bestRank = rank
    }
  }
  return bestId
}

function findActiveWorkspaceSessionId(
  workspaceItem: WorkspaceItemLike | undefined,
  byId: Readonly<Record<string, SessionRowLike>>,
  targetKey: string,
): string | undefined {
  for (const [id, row] of Object.entries(byId)) {
    if ((row.retainedBy?.mainView ?? 0) <= 0) continue
    if (row.blank === true) return undefined
    if (!sessionBelongsToWorkspace(id, row, workspaceItem, targetKey)) return undefined
    return row.sessionId ?? id
  }
  return undefined
}

function bindCurrentWorkspace(
  bridge: VscodeBridgeWindowHandle,
  workspaces?: WorkspacesLike,
  sessions?: SessionsLike,
  uiWorkspace?: UiWorkspaceLike,
  onWorkspaceResolved?: (workspaceId: string) => void,
): () => void {
  const root = bridge.workspaceRoot?.trim()
  if (!root || !workspaces?.create) return () => {}

  let disposed = false
  let started = false
  let restored = false
  let resolvedWorkspaceId: string | undefined
  let lastReportedSessionId: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const targetKey = normalizeFsKey(root)
  const findExistingWorkspaceItem = (): WorkspaceItemLike | undefined => {
    return workspaces.list?.getSnapshot().items?.find(item => item.path && normalizeFsKey(item.path) === targetKey)
  }

  const syncActiveSession = (): void => {
    if (disposed || !restored || !resolvedWorkspaceId) return
    const byId = sessions?.list?.getSnapshot().byId
    if (!byId) return

    const wsItem = workspaces.list?.getSnapshot().items?.find(item => item.workspaceId === resolvedWorkspaceId)
    const activeId = findActiveWorkspaceSessionId(wsItem, byId, targetKey)
    if (!activeId || activeId === lastReportedSessionId) return

    lastReportedSessionId = activeId
    bridge.post({ type: 'shell.activeSession', sessionId: activeId, workspaceRoot: root })
  }

  const runBind = async (): Promise<void> => {
    if (disposed || started) return
    started = true
    let workspaceItem = findExistingWorkspaceItem()
    let workspaceId = workspaceItem?.workspaceId

    if (!workspaceId) {
      const created = (await workspaces.create!({ path: root })) as WorkspaceCreateResultLike | undefined
      workspaceId = created?.workspaceId
      workspaceItem = findExistingWorkspaceItem()
    }
    if (disposed || !workspaceId) return

    resolvedWorkspaceId = workspaceId
    onWorkspaceResolved?.(workspaceId)

    const byId = sessions?.list?.getSnapshot().byId
    const restoreSessionId = uiWorkspace?.openSession && byId
      ? chooseInitialSessionId(workspaceItem, byId, targetKey, bridge.lastSessionId)
      : undefined

    if (restoreSessionId) {
      lastReportedSessionId = restoreSessionId
      uiWorkspace?.openSession?.(restoreSessionId)
    }
    if (!restoreSessionId) {
      uiWorkspace?.startSession?.(workspaceId, { clearPreviousDraft: false })
    }

    restored = true
    bridge.post({ type: 'shell.workspaceReady', workspaceRoot: root })
    syncActiveSession()
  }

  const wsList = workspaces.list
  const sessList = sessions?.list
  if (!wsList?.subscribe || !sessList?.subscribe) {
    void runBind().catch(() => undefined)
    return () => { disposed = true }
  }

  let fallbackTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleBind = (delayMs: number): void => {
    if (disposed || started || timer !== undefined) return
    timer = setTimeout(() => {
      timer = undefined
      void runBind().catch(() => undefined)
    }, delayMs)
  }

  const checkReady = (): void => {
    if (disposed) return
    if (started) {
      syncActiveSession()
      return
    }

    const earlyWorkspaceId = findExistingWorkspaceItem()?.workspaceId
    if (earlyWorkspaceId) onWorkspaceResolved?.(earlyWorkspaceId)

    const wsSnap = wsList.getSnapshot()
    const sessSnap = sessList.getSnapshot()
    if (wsSnap.phase !== 'ready' || sessSnap.phase !== 'ready') return

    const hasInitialWorkspace = (wsSnap.items?.length ?? 0) > 0
    if (hasInitialWorkspace) {
      if (fallbackTimer !== undefined) {
        clearTimeout(fallbackTimer)
        fallbackTimer = undefined
      }
      scheduleBind(250)
      return
    }

    if (fallbackTimer === undefined) {
      fallbackTimer = setTimeout(() => {
        fallbackTimer = undefined
        void runBind().catch(() => undefined)
      }, 1500)
    }
  }

  const offWs = wsList.subscribe(checkReady)
  const offSess = sessList.subscribe(checkReady)
  checkReady()

  return () => {
    disposed = true
    offWs()
    offSess()
    if (timer !== undefined) clearTimeout(timer)
    if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
  }
}

export function composeVscodeShellClient(deps: ShellClientDeps = {}): () => void {
  const g = getGlobal()
  const bridge = g.__DSH_VSCODE_BRIDGE__
  if (!bridge) return () => {}

  const themeSink = new VscodeThemeSink()
  const chipSink = new ComposerChipSink()
  const removeStyles = themeSink.installCompactStyles()

  const opener = {
    openDiff(req: { readonly path: string; readonly sessionId?: string; readonly turn?: number }): void {
      bridge.openDiff(req.path, req.sessionId, req.turn)
    },
  }
  const coderefOpeners: NonNullable<GlobalWithBridge['__DSH_CODEREF_OPENERS__']> = {
    openFile(filePath: string, line?: number, endLine?: number): void {
      bridge.openFile(filePath, line, endLine)
    },
    openTerminal(command: string): void {
      bridge.openTerminal?.(command)
    },
    ...(bridge.resolveSymbols
      ? {
          resolveSymbols(queries: readonly string[], cwd: string) {
            return bridge.resolveSymbols!(queries, cwd)
          },
        }
      : {}),
  }
  g.__DSH_TURN_CHANGES_OPENER__ = opener
  g.__DSH_CODEREF_OPENERS__ = coderefOpeners
  const prevWorkspaceRoot = g.__DSH_TURN_CHANGES_WORKSPACE_ROOT__
  if (bridge.workspaceRoot) g.__DSH_TURN_CHANGES_WORKSPACE_ROOT__ = bridge.workspaceRoot
  const turnChangesUi = (deps.getService?.('turnChangesUi') ?? g.__DSH_TURN_CHANGES_UI__) as { setDiffOpener?(value: typeof opener): void } | undefined
  turnChangesUi?.setDiffOpener?.(opener)

  const disposeWorkspaceOverride = deps.slots
    ? deps.slots.inject('conversation.hero.workspace', () => deps.slots!.register({
        name: 'conversation.hero.workspace',
        priority: -100,
      }, HiddenWorkspacePicker))
    : () => {}

  let removeWorkspaceFilter: (() => void) | undefined
  const disposeWorkspaceBind = bindCurrentWorkspace(
    bridge,
    deps.workspaces,
    deps.sessions,
    deps.uiWorkspace,
    (workspaceId) => {
      removeWorkspaceFilter = themeSink.applyWorkspaceFilter(workspaceId)
    },
  )

  const offMessage = bridge.onMessage((msg: HostToWebviewMessage) => {
    if (msg.type === 'shell.theme') {
      themeSink.applyTheme(msg.mode)
      return
    }
    if (msg.type === 'shell.insertChips') {
      chipSink.insert(msg.chips)
      return
    }
    if (msg.type === 'shell.changes') {
      const svc = (deps.getService?.('turnChangesUi') ?? g.__DSH_TURN_CHANGES_UI__) as { refresh?(): Promise<unknown> } | undefined
      void svc?.refresh?.().catch(() => undefined)
    }
  })

  return () => {
    offMessage()
    disposeWorkspaceBind()
    disposeWorkspaceOverride()
    removeWorkspaceFilter?.()
    chipSink.dispose()
    removeStyles()
    if (g.__DSH_TURN_CHANGES_OPENER__ === opener) delete g.__DSH_TURN_CHANGES_OPENER__
    if (g.__DSH_CODEREF_OPENERS__ === coderefOpeners) delete g.__DSH_CODEREF_OPENERS__
    if (bridge.workspaceRoot && g.__DSH_TURN_CHANGES_WORKSPACE_ROOT__ === bridge.workspaceRoot) {
      if (prevWorkspaceRoot !== undefined) g.__DSH_TURN_CHANGES_WORKSPACE_ROOT__ = prevWorkspaceRoot
      if (prevWorkspaceRoot === undefined) delete g.__DSH_TURN_CHANGES_WORKSPACE_ROOT__
    }
  }
}
