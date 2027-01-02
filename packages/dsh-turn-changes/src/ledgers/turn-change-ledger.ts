import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BridgeChangeSignal,
  ChangeAction,
  ChangeEntryRecord,
  ChangeOrigin,
  ChangeResolution,
  ITurnBaselineFile,
  TurnChangeEntryRecord,
  TurnChangesDiffResponse,
  TurnChangesListResponse,
  TurnHistorySnapshot,
  TurnHistoryStatus,
  TurnRollbackSummaryRecord,
} from '@vscode-dsh-inside/protocol'
import { countLineDiff } from '../diff/line-diff-counter.js'
import type { IContentBlobStore } from '../interfaces/blob-store.js'
import type { ITurnIndexStore } from '../interfaces/index-store.js'
import type { ITurnChangeLedger } from '../interfaces/turn-change-ledger.js'
import type { IWorkspaceSnapshotter } from '../interfaces/workspace-snapshotter.js'
import type {
  SessionIndexDocumentV1,
  StoredRollbackSnapshot,
  TurnMetadataPatch,
} from '../models/index-schema.js'
import { INDEX_SCHEMA_VERSION } from '../models/turn-changes-config.js'

type StoredFileRef = {
  readonly path: string
  readonly absolutePath: string
  readonly sha256: string
}

type MutableTurnState = {
  readonly id: string
  readonly sessionId: string
  readonly turn: number
  readonly rootDir: string
  status: TurnHistoryStatus
  readonly startedAt: number
  endedAt?: number
  startSeq?: number
  endSeq?: number
  promptPreview?: string
  beforeCaptured: boolean
  touchedOnly: boolean
  readonly beforeMap: Map<string, StoredFileRef>
  readonly missingBeforeKeys: Set<string>
  readonly afterMap: Map<string, StoredFileRef>
  readonly semanticByPath: Map<string, {
    readonly action: ChangeAction
    readonly sourceTool?: string
    readonly diff?: string
  }>
  readonly changes: Map<string, TurnChangeEntryRecord>
}

function normalizeKey(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

function turnIdFor(sessionId: string, turn: number): string {
  return `${sessionId}#${turn}`
}

function mergeOrigin(prev: ChangeOrigin | undefined, next: ChangeOrigin): ChangeOrigin {
  if (!prev) return next
  if (prev === next) return prev
  return 'merged'
}

function entryKeyFor(sessionId: string | undefined, rawPath: string): string {
  const rel = normalizeKey(rawPath)
  return sessionId ? `${sessionId}\0${rel}` : rel
}

function decodeUtf8(bytes: Uint8Array | undefined): string {
  if (!bytes) return ''
  return new TextDecoder('utf-8').decode(bytes)
}

export class TurnChangeLedger implements ITurnChangeLedger {
  private readonly entries = new Map<string, ChangeEntryRecord>()
  private readonly baselines = new Map<string, ITurnBaselineFile>()
  private readonly turnStates = new Map<string, MutableTurnState>()
  private readonly lastRollbackBySession = new Map<string, StoredRollbackSnapshot>()
  private readonly parentBySession = new Map<string, { readonly parentSessionId: string; readonly inheritedUpToTurn?: number }>()
  private readonly persistQueueBySession = new Map<string, Promise<void>>()
  private readonly exclusiveQueueBySession = new Map<string, Promise<void>>()
  private readonly listeners = new Set<(snapshot: TurnChangesListResponse) => void>()

  constructor(
    private readonly snapshotter: IWorkspaceSnapshotter,
    private readonly blobStore: IContentBlobStore,
    private readonly indexStore?: ITurnIndexStore,
  ) {}

  all(): readonly ChangeEntryRecord[] {
    return [...this.entries.values()].sort((a, b) => a.path.localeCompare(b.path))
  }

  turns(): readonly TurnHistorySnapshot[] {
    return [...this.turnStates.values()]
      .sort((a, b) => b.startedAt - a.startedAt || b.turn - a.turn)
      .map(state => ({
        id: state.id,
        sessionId: state.sessionId,
        turn: state.turn,
        status: state.status,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        startSeq: state.startSeq,
        endSeq: state.endSeq,
        promptPreview: state.promptPreview,
        changes: [...state.changes.values()].sort((a, b) => a.path.localeCompare(b.path)),
      }))
  }

  snapshot(): TurnChangesListResponse {
    const rollbacks: Record<string, TurnRollbackSummaryRecord> = {}
    for (const [sessionId, record] of this.lastRollbackBySession.entries()) {
      rollbacks[sessionId] = {
        id: record.id,
        targetTurn: record.targetTurn,
        createdAt: record.createdAt,
        fileCount: record.files.length,
      }
    }
    return {
      entries: this.all(),
      turns: this.turns(),
      ...(Object.keys(rollbacks).length > 0 ? { rollbacks } : {}),
    }
  }

  watch(listener: (snapshot: TurnChangesListResponse) => void): () => void {
    this.listeners.add(listener)
    listener(this.snapshot())
    return () => { this.listeners.delete(listener) }
  }

  async hydrate(): Promise<number> {
    if (!this.indexStore) return 0
    const docs = await this.indexStore.loadAll()

    for (const doc of docs) {
      this.applyHydratedDocument(doc)
    }

    if (docs.length > 0) this.emit()
    return docs.length
  }

  async flush(): Promise<void> {
    const pending = [
      ...this.persistQueueBySession.values(),
      ...this.exclusiveQueueBySession.values(),
    ]
    await Promise.all(pending)
  }

  runExclusive<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.exclusiveQueueBySession.get(sessionId) ?? Promise.resolve()
    const run = prev.catch(() => undefined).then(task)
    const tail = run.then(() => undefined, () => undefined)
    this.exclusiveQueueBySession.set(sessionId, tail)
    return run
  }

  async applyRollbackState(
    sessionId: string,
    targetTurn: number,
    rollbackSnapshot: StoredRollbackSnapshot,
  ): Promise<void> {
    const affected = new Set(rollbackSnapshot.affectedTurns ?? [])

    for (const state of this.turnStates.values()) {
      if (state.sessionId !== sessionId) continue
      if (state.status !== 'active') continue
      if (affected.size > 0 ? affected.has(state.turn) : state.turn >= targetTurn) {
        state.status = 'rolled-back'
      }
    }

    this.lastRollbackBySession.set(sessionId, rollbackSnapshot)
    await this.rebuildSessionProjection(sessionId)
    await this.persistSessionNow(sessionId)
    this.emit()
  }

  async applyUndoRollbackState(sessionId: string, rollbackId?: string): Promise<readonly number[]> {
    const lastRollback = this.lastRollbackBySession.get(sessionId)
    if (!lastRollback) return []
    if (rollbackId && lastRollback.id !== rollbackId) return []

    const targetTurns = new Set(lastRollback.affectedTurns ?? [])
    const reactivated: number[] = []

    for (const state of this.turnStates.values()) {
      if (state.sessionId !== sessionId) continue
      if (state.status !== 'rolled-back') continue
      const match = targetTurns.size > 0
        ? targetTurns.has(state.turn)
        : state.turn >= lastRollback.targetTurn
      if (!match) continue
      state.status = 'active'
      reactivated.push(state.turn)
    }

    reactivated.sort((a, b) => a - b)
    this.lastRollbackBySession.delete(sessionId)
    await this.rebuildSessionProjection(sessionId)
    await this.persistSessionNow(sessionId)
    this.emit()
    return reactivated
  }

  async inheritFromParent(
    childSessionId: string,
    parentSessionId: string,
    upToTurn?: number,
  ): Promise<number> {
    if (!childSessionId || !parentSessionId || childSessionId === parentSessionId) return 0

    const maxTurn = upToTurn !== undefined && Number.isInteger(upToTurn) ? upToTurn : Number.POSITIVE_INFINITY
    const existingChildTurns = new Set<number>()
    for (const state of this.turnStates.values()) {
      if (state.sessionId === childSessionId) existingChildTurns.add(state.turn)
    }

    const collectedByTurn = new Map<number, MutableTurnState>()
    const visited = new Set<string>([childSessionId])
    let cursor: string | undefined = parentSessionId
    let cursorLimit = maxTurn

    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      for (const state of this.turnStates.values()) {
        if (state.sessionId !== cursor) continue
        if (state.status !== 'active') continue
        if (state.turn > cursorLimit) continue
        if (existingChildTurns.has(state.turn) || collectedByTurn.has(state.turn)) continue
        collectedByTurn.set(state.turn, state)
      }
      const parentMeta = this.parentBySession.get(cursor)
      if (!parentMeta) break
      cursor = parentMeta.parentSessionId
      if (parentMeta.inheritedUpToTurn !== undefined) {
        cursorLimit = Math.min(cursorLimit, parentMeta.inheritedUpToTurn)
      }
    }

    const copiedTurns = [...collectedByTurn.values()].sort((a, b) => a.turn - b.turn)
    for (const source of copiedTurns) {
      const cloned: MutableTurnState = {
        id: turnIdFor(childSessionId, source.turn),
        sessionId: childSessionId,
        turn: source.turn,
        rootDir: source.rootDir,
        status: source.status,
        startedAt: source.startedAt,
        endedAt: source.endedAt,
        startSeq: source.startSeq,
        endSeq: source.endSeq,
        promptPreview: source.promptPreview,
        beforeCaptured: source.beforeCaptured,
        touchedOnly: source.touchedOnly,
        beforeMap: new Map([...source.beforeMap.entries()].map(([k, v]) => [k, { ...v }])),
        missingBeforeKeys: new Set(source.missingBeforeKeys),
        afterMap: new Map([...source.afterMap.entries()].map(([k, v]) => [k, { ...v }])),
        semanticByPath: new Map([...source.semanticByPath.entries()].map(([k, v]) => [k, { ...v }])),
        changes: new Map([...source.changes.entries()].map(([k, v]) => [k, { ...v }])),
      }
      this.turnStates.set(cloned.id, cloned)
    }

    this.parentBySession.set(childSessionId, {
      parentSessionId,
      ...(Number.isFinite(maxTurn) ? { inheritedUpToTurn: maxTurn } : {}),
    })

    if (copiedTurns.length > 0) {
      await this.rebuildSessionProjection(childSessionId)
      await this.persistSessionNow(childSessionId)
      this.emit()
      return copiedTurns.length
    }

    await this.persistSessionNow(childSessionId)
    return 0
  }

  exportSessionDocument(sessionId: string): SessionIndexDocumentV1 | undefined {
    const sessionTurns = [...this.turnStates.values()]
      .filter(state => state.sessionId === sessionId)
      .sort((a, b) => a.turn - b.turn)
    const sessionEntries = [...this.entries.values()]
      .filter(entry => entry.sessionId === sessionId)
      .sort((a, b) => a.path.localeCompare(b.path))
    const sessionPrefix = `${sessionId}\0`
    const sessionBaselines = [...this.baselines.entries()]
      .filter(([key]) => key.startsWith(sessionPrefix))
      .map(([, base]) => ({
        path: base.path,
        absolutePath: base.absolutePath,
        existed: base.existed,
        sha256: base.sha256,
      }))
      .sort((a, b) => a.path.localeCompare(b.path))
    const lastRollback = this.lastRollbackBySession.get(sessionId)
    const parentMeta = this.parentBySession.get(sessionId)

    if (sessionTurns.length === 0 && sessionEntries.length === 0 && sessionBaselines.length === 0 && !lastRollback && !parentMeta) {
      return undefined
    }

    const rootDir = sessionTurns[0]?.rootDir ?? ''
    return {
      schemaVersion: INDEX_SCHEMA_VERSION,
      sessionId,
      rootDir,
      updatedAt: Date.now(),
      ...(parentMeta ? { parentSessionId: parentMeta.parentSessionId } : {}),
      ...(parentMeta?.inheritedUpToTurn !== undefined ? { inheritedUpToTurn: parentMeta.inheritedUpToTurn } : {}),
      baselines: sessionBaselines,
      entries: sessionEntries,
      turns: sessionTurns.map(state => ({
        id: state.id,
        sessionId: state.sessionId,
        turn: state.turn,
        rootDir: state.rootDir,
        status: state.status,
        startedAt: state.startedAt,
        endedAt: state.endedAt,
        startSeq: state.startSeq,
        endSeq: state.endSeq,
        promptPreview: state.promptPreview,
        beforeCaptured: state.beforeCaptured,
        touchedOnly: state.touchedOnly,
        beforeMap: [...state.beforeMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
        missingBeforeKeys: [...state.missingBeforeKeys.values()].sort(),
        afterMap: [...state.afterMap.values()].sort((a, b) => a.path.localeCompare(b.path)),
        semanticByPath: [...state.semanticByPath.entries()]
          .map(([relPath, meta]) => ({
            path: relPath,
            action: meta.action,
            sourceTool: meta.sourceTool,
            diff: meta.diff,
          }))
          .sort((a, b) => a.path.localeCompare(b.path)),
        changes: [...state.changes.values()].sort((a, b) => a.path.localeCompare(b.path)),
      })),
      ...(lastRollback ? { lastRollback } : {}),
    }
  }

  recordTurnMetadata(sessionId: string, turn: number, rootDir: string, meta: TurnMetadataPatch): void {
    const state = this.ensureTurn(sessionId, turn, rootDir)
    let changed = false

    if (meta.startSeq !== undefined && state.startSeq !== meta.startSeq) {
      state.startSeq = meta.startSeq
      changed = true
    }
    if (meta.endSeq !== undefined && state.endSeq !== meta.endSeq) {
      state.endSeq = meta.endSeq
      changed = true
    }
    if (meta.promptPreview !== undefined && meta.promptPreview.length > 0 && !state.promptPreview) {
      state.promptPreview = meta.promptPreview
      changed = true
    }

    if (changed) {
      this.schedulePersist(sessionId)
    }
  }

  recordSignal(signal: BridgeChangeSignal, rootDir = ''): void {
    if (signal.kind === 'file-changed') {
      const key = normalizeKey(signal.path)
      const absolutePath = rootDir && !path.isAbsolute(key) ? path.join(rootDir, key) : key
      this.upsertFlat({
        path: key,
        absolutePath,
        action: signal.action,
        origin: 'dsh-semantic',
        sessionId: signal.sessionId,
        turn: signal.turn,
        sourceTool: signal.sourceTool,
        diff: signal.diff,
      })
      if (signal.sessionId !== undefined && signal.turn !== undefined) {
        const state = this.ensureTurn(signal.sessionId, signal.turn, rootDir)
        state.semanticByPath.set(key, {
          action: signal.action,
          sourceTool: signal.sourceTool,
          diff: signal.diff,
        })
      }
      return
    }

    if (signal.kind !== 'deliverable') return
    return
  }

  async captureTurnStart(
    sessionId: string,
    turn: number,
    rootDir: string,
    files: readonly ITurnBaselineFile[],
  ): Promise<void> {
    const state = this.ensureTurn(sessionId, turn, rootDir)
    if (state.beforeCaptured) return

    for (const file of files) {
      const key = normalizeKey(file.path)
      const baseKey = entryKeyFor(sessionId, key)
      const sha256 = await this.storeBlob(file)
      state.beforeMap.set(key, { path: key, absolutePath: file.absolutePath, sha256 })
      if (!this.baselines.has(baseKey)) {
        this.baselines.set(baseKey, {
          path: key,
          absolutePath: file.absolutePath,
          existed: file.existed,
          sha256,
        })
      }
    }
    state.beforeCaptured = true
    await this.persistSessionNow(sessionId)
  }

  async captureFileBefore(
    sessionId: string,
    turn: number,
    rootDir: string,
    file: ITurnBaselineFile,
  ): Promise<void> {
    const state = this.ensureTurn(sessionId, turn, rootDir)
    const key = normalizeKey(file.path)
    if (state.beforeMap.has(key) || state.missingBeforeKeys.has(key)) return

    const baseKey = entryKeyFor(sessionId, key)
    if (!file.existed) {
      state.missingBeforeKeys.add(key)
      if (!this.baselines.has(baseKey)) {
        this.baselines.set(baseKey, {
          path: key,
          absolutePath: file.absolutePath,
          existed: false,
          sha256: '',
        })
      }
      await this.persistSessionNow(sessionId)
      return
    }

    const sha256 = await this.storeBlob(file)
    state.beforeMap.set(key, { path: key, absolutePath: file.absolutePath, sha256 })
    if (!this.baselines.has(baseKey)) {
      this.baselines.set(baseKey, {
        path: key,
        absolutePath: file.absolutePath,
        existed: true,
        sha256,
      })
    }
    await this.persistSessionNow(sessionId)
  }

  async finalizeTurn(
    sessionId: string,
    turn: number,
    rootDir: string,
    currentFiles: readonly ITurnBaselineFile[],
    options?: { readonly touchedOnly?: boolean },
  ): Promise<void> {
    const state = this.ensureTurn(sessionId, turn, rootDir)
    state.endedAt = Date.now()
    state.afterMap.clear()
    state.changes.clear()

    const restrictToSemantic = !state.beforeCaptured || options?.touchedOnly === true
    state.touchedOnly = options?.touchedOnly === true
    if (restrictToSemantic && state.semanticByPath.size === 0) {
      await this.persistSessionNow(sessionId)
      this.emit()
      return
    }

    for (const file of currentFiles) {
      const key = normalizeKey(file.path)
      if (restrictToSemantic && !state.semanticByPath.has(key)) continue
      const sha256 = await this.storeBlob(file)
      state.afterMap.set(key, { path: key, absolutePath: file.absolutePath, sha256 })
    }

    const touchedKeys = restrictToSemantic
      ? new Set<string>(state.semanticByPath.keys())
      : new Set<string>([
          ...state.beforeMap.keys(),
          ...state.afterMap.keys(),
          ...state.semanticByPath.keys(),
        ])

    for (const key of touchedKeys) {
      const before = state.beforeMap.get(key)
      const after = state.afterMap.get(key)
      const semantic = state.semanticByPath.get(key)
      const baseKey = entryKeyFor(sessionId, key)
      const knownMissingBefore = state.missingBeforeKeys.has(key)

      if (!before && !after) continue
      if (before && after && before.sha256 === after.sha256) continue
      if (!state.beforeCaptured && !before && !knownMissingBefore) continue

      const action: ChangeAction = !before ? 'created' : (!after ? 'deleted' : 'modified')
      const absolutePath = after?.absolutePath ?? before?.absolutePath ?? path.join(rootDir, key)
      const beforeBytes = before ? await this.blobStore.get(before.sha256) : undefined
      const afterBytes = after ? await this.blobStore.get(after.sha256) : undefined
      const turnDiff = countLineDiff(beforeBytes, afterBytes)
      state.changes.set(key, {
        path: key,
        absolutePath,
        action,
        origin: semantic ? 'merged' : 'workspace-baseline',
        resolution: 'pending',
        beforeHash: before?.sha256,
        afterHash: after?.sha256,
        added: turnDiff.added,
        deleted: turnDiff.deleted,
        binary: turnDiff.binary,
        sourceTool: semantic?.sourceTool,
        diff: semantic?.diff,
      })

      if (!this.baselines.has(baseKey)) {
        this.baselines.set(baseKey, before
          ? { path: key, absolutePath: before.absolutePath, existed: true, sha256: before.sha256 }
          : { path: key, absolutePath, existed: false, sha256: '' })
      }
      await this.syncFlatAgainstBaseline(sessionId, turn, key, after, afterBytes, semantic, absolutePath)
    }

    await this.persistSessionNow(sessionId)
    this.emit()
  }

  async diffFor(req: {
    readonly path: string
    readonly sessionId?: string
    readonly turn?: number
  }): Promise<TurnChangesDiffResponse> {
    const key = normalizeKey(req.path)

    if (req.sessionId !== undefined && req.turn !== undefined) {
      const state = this.turnStates.get(turnIdFor(req.sessionId, req.turn))
      if (state) {
        const beforeRef = state.beforeMap.get(key)
        const afterRef = state.afterMap.get(key)
        const before = beforeRef ? decodeUtf8(await this.blobStore.get(beforeRef.sha256)) : ''
        const after = afterRef ? decodeUtf8(await this.blobStore.get(afterRef.sha256)) : ''
        return { sessionId: req.sessionId, turn: req.turn, path: key, before, after }
      }
    }

    const flatKey = this.findFlatKey(key, req.sessionId)
    const entry = flatKey ? this.entries.get(flatKey) : undefined
    const baseKey = entry?.sessionId ? entryKeyFor(entry.sessionId, key) : (flatKey ?? key)
    const baseline = this.baselines.get(baseKey)
    const before = baseline && baseline.existed ? decodeUtf8(await this.blobStore.get(baseline.sha256)) : ''
    const after = entry && existsSync(entry.absolutePath)
      ? await readFile(entry.absolutePath, 'utf8')
      : ''
    return { path: key, sessionId: entry?.sessionId, before, after }
  }

  accept(rawPath: string, sessionId?: string): boolean {
    const key = normalizeKey(rawPath)
    const flatKey = this.findFlatKey(key, sessionId)
    if (!flatKey) return false
    const entry = this.entries.get(flatKey)
    if (!entry || entry.resolution !== 'pending') return false

    this.entries.set(flatKey, { ...entry, resolution: 'accepted', updatedAt: Date.now() })
    this.advanceBaselineForFlat(entry)
    this.markAllTurnsForPath(key, entry.sessionId, 'accepted')
    if (entry.sessionId) this.schedulePersist(entry.sessionId)
    this.emit()
    return true
  }

  async reject(rawPath: string, sessionId?: string): Promise<boolean> {
    const key = normalizeKey(rawPath)
    const flatKey = this.findFlatKey(key, sessionId)
    const entry = flatKey ? this.entries.get(flatKey) : undefined
    const resolvedSessionId = entry?.sessionId ?? sessionId
    const baseKey = resolvedSessionId ? entryKeyFor(resolvedSessionId, key) : (flatKey ?? key)
    const baseline = this.baselines.get(baseKey)
    if (!baseline) return false

    await this.restoreBaseline(baseline)
    if (flatKey && entry) {
      this.entries.set(flatKey, { ...entry, resolution: 'reverted', updatedAt: Date.now() })
    }
    this.markAllTurnsForPath(key, resolvedSessionId, 'reverted')
    if (resolvedSessionId) await this.persistSessionNow(resolvedSessionId)
    this.emit()
    return true
  }

  acceptTurn(sessionId: string, turn: number): number {
    const state = this.turnStates.get(turnIdFor(sessionId, turn))
    if (!state) return 0

    let count = 0
    for (const [key, change] of state.changes.entries()) {
      if (change.resolution !== 'pending') continue
      this.markTurnEntry(state, key, 'accepted')
      this.advanceBaselineFromTurn(state, key)
      count += 1
    }
    if (count > 0) {
      this.schedulePersist(sessionId)
      this.emit()
    }
    return count
  }

  async revertTurn(sessionId: string, turn: number): Promise<number> {
    const state = this.turnStates.get(turnIdFor(sessionId, turn))
    if (!state) return 0

    let count = 0
    for (const key of [...state.changes.keys()]) {
      if (await this.restoreTurnFile(state, key)) count += 1
    }
    if (count > 0) {
      await this.persistSessionNow(sessionId)
      this.emit()
    }
    return count
  }

  acceptFileInTurn(sessionId: string, turn: number, rawPath: string): boolean {
    const state = this.turnStates.get(turnIdFor(sessionId, turn))
    if (!state) return false
    const key = normalizeKey(rawPath)
    const change = state.changes.get(key)
    if (!change || change.resolution !== 'pending') return false
    this.markTurnEntry(state, key, 'accepted')
    this.advanceBaselineFromTurn(state, key)
    this.schedulePersist(sessionId)
    this.emit()
    return true
  }

  async revertFileInTurn(sessionId: string, turn: number, rawPath: string): Promise<boolean> {
    const state = this.turnStates.get(turnIdFor(sessionId, turn))
    if (!state) return false
    const ok = await this.restoreTurnFile(state, normalizeKey(rawPath))
    if (ok) {
      await this.persistSessionNow(sessionId)
      this.emit()
    }
    return ok
  }

  acceptAll(sessionId?: string): number {
    const now = Date.now()
    const touchedSessions = new Set<string>()
    let count = 0
    for (const [flatKey, entry] of this.entries.entries()) {
      if (entry.resolution !== 'pending') continue
      if (sessionId && entry.sessionId !== sessionId) continue
      this.entries.set(flatKey, { ...entry, resolution: 'accepted', updatedAt: now })
      this.advanceBaselineForFlat(entry)
      this.markAllTurnsForPath(entry.path, entry.sessionId, 'accepted')
      if (entry.sessionId) touchedSessions.add(entry.sessionId)
      count += 1
    }
    if (count > 0) {
      for (const sid of touchedSessions) this.schedulePersist(sid)
      this.emit()
    }
    return count
  }

  async rejectAll(sessionId?: string): Promise<number> {
    const pendingEntries = [...this.entries.entries()]
      .filter(([, entry]) => entry.resolution === 'pending' && (!sessionId || entry.sessionId === sessionId))

    const touchedSessions = new Set<string>()
    let count = 0
    for (const [flatKey, entry] of pendingEntries) {
      const baseKey = entry.sessionId ? entryKeyFor(entry.sessionId, entry.path) : flatKey
      const baseline = this.baselines.get(baseKey)
      if (!baseline) continue
      await this.restoreBaseline(baseline)
      this.entries.set(flatKey, { ...entry, resolution: 'reverted', updatedAt: Date.now() })
      this.markAllTurnsForPath(entry.path, entry.sessionId, 'reverted')
      if (entry.sessionId) touchedSessions.add(entry.sessionId)
      count += 1
    }
    if (count > 0) {
      for (const sid of touchedSessions) await this.persistSessionNow(sid)
      this.emit()
    }
    return count
  }

  clearResolved(): number {
    const touchedSessions = new Set<string>()
    let count = 0
    for (const [key, entry] of this.entries.entries()) {
      if (entry.resolution === 'pending') continue
      this.entries.delete(key)
      if (entry.sessionId) touchedSessions.add(entry.sessionId)
      count += 1
    }
    if (count > 0) {
      for (const sid of touchedSessions) this.schedulePersist(sid)
      this.emit()
    }
    return count
  }

  private findFlatKey(relKey: string, sessionId?: string): string | undefined {
    if (sessionId) {
      const exact = entryKeyFor(sessionId, relKey)
      return this.entries.has(exact) ? exact : undefined
    }
    let latestKey: string | undefined
    let latestAt = -1
    for (const [flatKey, entry] of this.entries.entries()) {
      if (normalizeKey(entry.path) !== relKey) continue
      if (entry.updatedAt >= latestAt) {
        latestAt = entry.updatedAt
        latestKey = flatKey
      }
    }
    return latestKey
  }

  private async syncFlatAgainstBaseline(
    sessionId: string,
    turn: number,
    key: string,
    after: StoredFileRef | undefined,
    afterBytes: Uint8Array | undefined,
    semantic: { readonly action: ChangeAction; readonly sourceTool?: string; readonly diff?: string } | undefined,
    fallbackAbsolutePath?: string,
  ): Promise<void> {
    const baseKey = entryKeyFor(sessionId, key)
    const baseline = this.baselines.get(baseKey)
    if (!baseline) return

    const matchesBaseline = (!baseline.existed && !after)
      || (baseline.existed && after !== undefined && baseline.sha256 === after.sha256)
    if (matchesBaseline) return

    const baselineBytes = baseline.existed ? await this.blobStore.get(baseline.sha256) : undefined
    const diffCounts = countLineDiff(baselineBytes, afterBytes)
    const action: ChangeAction = !baseline.existed ? 'created' : (!after ? 'deleted' : 'modified')
    const absolutePath = after?.absolutePath ?? fallbackAbsolutePath ?? baseline.absolutePath
    this.upsertFlat({
      path: key,
      absolutePath,
      action,
      origin: semantic ? 'merged' : 'workspace-baseline',
      sessionId,
      turn,
      sourceTool: semantic?.sourceTool,
      diff: semantic?.diff,
      added: diffCounts.added,
      deleted: diffCounts.deleted,
      binary: diffCounts.binary,
    })
  }

  private advanceBaselineForFlat(entry: ChangeEntryRecord): void {
    if (entry.sessionId !== undefined && entry.turn !== undefined) {
      const state = this.turnStates.get(turnIdFor(entry.sessionId, entry.turn))
      if (state) {
        this.advanceBaselineFromTurn(state, normalizeKey(entry.path))
        return
      }
    }
    const baseKey = entryKeyFor(entry.sessionId, entry.path)
    const latestTurn = [...this.turnStates.values()]
      .filter(state => !entry.sessionId || state.sessionId === entry.sessionId)
      .sort((a, b) => b.startedAt - a.startedAt || b.turn - a.turn)
      .find(state => state.changes.has(normalizeKey(entry.path)))
    if (latestTurn) {
      this.advanceBaselineFromTurn(latestTurn, normalizeKey(entry.path))
      return
    }
    this.baselines.delete(baseKey)
  }

  private advanceBaselineFromTurn(state: MutableTurnState, key: string): void {
    const baseKey = entryKeyFor(state.sessionId, key)
    const after = state.afterMap.get(key)
    const change = state.changes.get(key)
    if (after) {
      this.baselines.set(baseKey, {
        path: key,
        absolutePath: after.absolutePath,
        existed: true,
        sha256: after.sha256,
      })
      return
    }
    this.baselines.set(baseKey, {
      path: key,
      absolutePath: change?.absolutePath ?? path.join(state.rootDir, key),
      existed: false,
      sha256: '',
    })
  }

  private async restoreBaseline(baseline: ITurnBaselineFile): Promise<void> {
    if (!baseline.existed) {
      await this.snapshotter.restoreFile(baseline)
      return
    }
    const content = await this.blobStore.get(baseline.sha256)
    if (!content) return
    await this.snapshotter.restoreFile({ ...baseline, content })
  }

  private async restoreTurnFile(state: MutableTurnState, key: string): Promise<boolean> {
    const change = state.changes.get(key)
    if (!change) return false
    const before = state.beforeMap.get(key)

    if (!before) {
      await this.snapshotter.restoreFile({
        path: key,
        absolutePath: change.absolutePath,
        existed: false,
        sha256: '',
      })
      this.markTurnEntry(state, key, 'reverted')
      return true
    }

    const content = await this.blobStore.get(before.sha256)
    if (!content) return false
    await this.snapshotter.restoreFile({
      path: key,
      absolutePath: before.absolutePath,
      existed: true,
      sha256: before.sha256,
      content,
    })
    this.markTurnEntry(state, key, 'reverted')
    return true
  }

  private markTurnEntry(state: MutableTurnState, key: string, resolution: ChangeResolution): void {
    const prev = state.changes.get(key)
    if (!prev) return
    state.changes.set(key, { ...prev, resolution })
    const flatKey = entryKeyFor(state.sessionId, key)
    const flat = this.entries.get(flatKey)
    if (flat) {
      this.entries.set(flatKey, { ...flat, resolution, updatedAt: Date.now() })
    }
  }

  private markAllTurnsForPath(key: string, sessionId: string | undefined, resolution: ChangeResolution): void {
    for (const state of this.turnStates.values()) {
      if (sessionId && state.sessionId !== sessionId) continue
      const change = state.changes.get(key)
      if (!change || change.resolution !== 'pending') continue
      state.changes.set(key, { ...change, resolution })
    }
  }

  private async storeBlob(file: ITurnBaselineFile): Promise<string> {
    if (!file.content) return file.sha256
    return this.blobStore.put(file.content)
  }

  private ensureTurn(sessionId: string, turn: number, rootDir: string): MutableTurnState {
    const id = turnIdFor(sessionId, turn)
    const existing = this.turnStates.get(id)
    if (existing) return existing

    const created: MutableTurnState = {
      id,
      sessionId,
      turn,
      rootDir,
      status: 'active',
      startedAt: Date.now(),
      beforeCaptured: false,
      touchedOnly: false,
      beforeMap: new Map(),
      missingBeforeKeys: new Set(),
      afterMap: new Map(),
      semanticByPath: new Map(),
      changes: new Map(),
    }
    this.turnStates.set(id, created)
    return created
  }

  private applyHydratedDocument(doc: SessionIndexDocumentV1): void {
    const sid = doc.sessionId

    for (const base of doc.baselines) {
      const key = normalizeKey(base.path)
      this.baselines.set(entryKeyFor(sid, key), {
        path: key,
        absolutePath: base.absolutePath,
        existed: base.existed,
        sha256: base.sha256,
      })
    }

    for (const entry of doc.entries) {
      this.entries.set(entryKeyFor(sid, entry.path), entry)
    }

    for (const turnRec of doc.turns) {
      const state: MutableTurnState = {
        id: turnRec.id,
        sessionId: turnRec.sessionId,
        turn: turnRec.turn,
        rootDir: turnRec.rootDir,
        status: turnRec.status,
        startedAt: turnRec.startedAt,
        endedAt: turnRec.endedAt,
        startSeq: turnRec.startSeq,
        endSeq: turnRec.endSeq,
        promptPreview: turnRec.promptPreview,
        beforeCaptured: turnRec.beforeCaptured,
        touchedOnly: turnRec.touchedOnly,
        beforeMap: new Map(turnRec.beforeMap.map(item => [normalizeKey(item.path), item])),
        missingBeforeKeys: new Set(turnRec.missingBeforeKeys.map(normalizeKey)),
        afterMap: new Map(turnRec.afterMap.map(item => [normalizeKey(item.path), item])),
        semanticByPath: new Map(turnRec.semanticByPath.map(item => [
          normalizeKey(item.path),
          { action: item.action, sourceTool: item.sourceTool, diff: item.diff },
        ])),
        changes: new Map(turnRec.changes.map(item => [normalizeKey(item.path), item])),
      }
      this.turnStates.set(turnRec.id, state)
    }

    if (doc.parentSessionId) {
      this.parentBySession.set(sid, {
        parentSessionId: doc.parentSessionId,
        ...(doc.inheritedUpToTurn !== undefined ? { inheritedUpToTurn: doc.inheritedUpToTurn } : {}),
      })
    }

    if (doc.lastRollback) {
      this.lastRollbackBySession.set(sid, doc.lastRollback)
    }
  }

  private async rebuildSessionProjection(sessionId: string): Promise<void> {
    const prefix = `${sessionId}\0`

    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.sessionId === sessionId || key.startsWith(prefix)) {
        this.entries.delete(key)
      }
    }

    for (const key of [...this.baselines.keys()]) {
      if (key.startsWith(prefix)) {
        this.baselines.delete(key)
      }
    }

    const activeTurns = [...this.turnStates.values()]
      .filter(state => state.sessionId === sessionId && state.status === 'active')
      .sort((a, b) => a.turn - b.turn)

    const latestByPath = new Map<string, {
      readonly state: MutableTurnState
      readonly change: TurnChangeEntryRecord
      readonly afterRef?: StoredFileRef
    }>()

    for (const state of activeTurns) {
      for (const [relKey, change] of state.changes.entries()) {
        const baseKey = entryKeyFor(sessionId, relKey)
        if (!this.baselines.has(baseKey)) {
          const before = state.beforeMap.get(relKey)
          this.baselines.set(baseKey, before
            ? { path: relKey, absolutePath: before.absolutePath, existed: true, sha256: before.sha256 }
            : { path: relKey, absolutePath: change.absolutePath, existed: false, sha256: '' })
        }

        if (change.resolution === 'accepted') {
          this.advanceBaselineFromTurn(state, relKey)
        }
        latestByPath.set(relKey, { state, change, afterRef: state.afterMap.get(relKey) })
      }
    }

    for (const [relKey, item] of latestByPath.entries()) {
      const baseKey = entryKeyFor(sessionId, relKey)
      const baseline = this.baselines.get(baseKey)

      if (item.change.resolution !== 'pending') {
        this.entries.set(baseKey, {
          id: `${sessionId}:${relKey}`,
          path: relKey,
          absolutePath: item.change.absolutePath,
          action: item.change.action,
          origin: item.change.origin,
          resolution: item.change.resolution,
          sessionId,
          turn: item.state.turn,
          sourceTool: item.change.sourceTool,
          diff: item.change.diff,
          hasBaseline: baseline !== undefined,
          added: item.change.added,
          deleted: item.change.deleted,
          binary: item.change.binary,
          updatedAt: item.state.endedAt ?? item.state.startedAt,
        })
        continue
      }

      if (!baseline) continue
      const matchesBaseline = (!baseline.existed && !item.afterRef)
        || (baseline.existed && item.afterRef !== undefined && baseline.sha256 === item.afterRef.sha256)
      if (matchesBaseline) continue

      const beforeBytes = baseline.existed ? await this.blobStore.get(baseline.sha256) : undefined
      const afterBytes = item.afterRef ? await this.blobStore.get(item.afterRef.sha256) : undefined
      const diffCounts = countLineDiff(beforeBytes, afterBytes)
      const action: ChangeAction = !baseline.existed ? 'created' : (!item.afterRef ? 'deleted' : 'modified')

      this.entries.set(baseKey, {
        id: `${sessionId}:${relKey}`,
        path: relKey,
        absolutePath: item.afterRef?.absolutePath ?? item.change.absolutePath,
        action,
        origin: item.change.origin,
        resolution: 'pending',
        sessionId,
        turn: item.state.turn,
        sourceTool: item.change.sourceTool,
        diff: item.change.diff,
        hasBaseline: true,
        added: diffCounts.added,
        deleted: diffCounts.deleted,
        binary: diffCounts.binary,
        updatedAt: item.state.endedAt ?? item.state.startedAt,
      })
    }
  }

  private schedulePersist(sessionId: string): void {
    void this.persistSessionNow(sessionId).catch(() => undefined)
  }

  private persistSessionNow(sessionId: string): Promise<void> {
    if (!this.indexStore) return Promise.resolve()
    const prev = this.persistQueueBySession.get(sessionId) ?? Promise.resolve()
    const task = prev
      .catch(() => undefined)
      .then(async () => {
        const doc = this.exportSessionDocument(sessionId)
        if (!doc) {
          await this.indexStore?.deleteSession(sessionId)
          return
        }
        await this.indexStore?.saveSession(doc)
      })
    this.persistQueueBySession.set(sessionId, task)
    return task
  }

  private upsertFlat(input: {
    readonly path: string
    readonly absolutePath: string
    readonly action: ChangeAction
    readonly origin: ChangeOrigin
    readonly sessionId?: string
    readonly turn?: number
    readonly sourceTool?: string
    readonly diff?: string
    readonly added?: number
    readonly deleted?: number
    readonly binary?: boolean
  }): void {
    const key = normalizeKey(input.path)
    const flatKey = entryKeyFor(input.sessionId, key)
    const prev = this.entries.get(flatKey)
    const baseKey = entryKeyFor(input.sessionId, key)
    const next: ChangeEntryRecord = {
      id: input.sessionId ? `${input.sessionId}:${key}` : key,
      path: key,
      absolutePath: input.absolutePath,
      action: input.action,
      origin: mergeOrigin(prev?.origin, input.origin),
      resolution: 'pending',
      sessionId: input.sessionId ?? prev?.sessionId,
      turn: input.turn ?? prev?.turn,
      sourceTool: input.sourceTool ?? prev?.sourceTool,
      diff: input.diff ?? prev?.diff,
      hasBaseline: this.baselines.has(baseKey),
      added: input.added ?? prev?.added,
      deleted: input.deleted ?? prev?.deleted,
      binary: input.binary ?? prev?.binary,
      updatedAt: Date.now(),
    }

    if (
      prev
      && prev.action === next.action
      && prev.origin === next.origin
      && prev.resolution === next.resolution
      && prev.diff === next.diff
      && prev.sourceTool === next.sourceTool
      && prev.hasBaseline === next.hasBaseline
      && prev.added === next.added
      && prev.deleted === next.deleted
      && prev.binary === next.binary
    ) {
      return
    }

    this.entries.set(flatKey, next)
    this.emit()
  }

  private emit(): void {
    const snap = this.snapshot()
    for (const listener of [...this.listeners]) listener(snap)
  }
}
