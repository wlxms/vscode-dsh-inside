import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type {
  CheckpointActionRecord,
  CheckpointRollbackRequest,
  CheckpointRollbackResponse,
  CheckpointUndoRequest,
  CheckpointUndoResponse,
} from '@vscode-dsh-inside/protocol'
import type { IContentBlobStore } from '../interfaces/blob-store.js'
import type {
  ICheckpointExecutor,
  ICheckpointPlanner,
  ISessionContextRewinder,
} from '../interfaces/checkpoint.js'
import type { ITurnChangeLedger } from '../interfaces/turn-change-ledger.js'
import type { IWorkspaceSnapshotter } from '../interfaces/workspace-snapshotter.js'
import type { StoredRollbackFileRecord, StoredRollbackSnapshot } from '../models/index-schema.js'

function normalizeKey(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

function shouldExecuteAction(
  action: CheckpointActionRecord,
  overwriteConflicts: boolean,
  revertAccepted: boolean,
  skipConflictPaths: ReadonlySet<string>,
): boolean {
  if (action.action !== 'restore' && action.action !== 'delete') return false
  if (action.acceptedWillRevert && !revertAccepted) return false
  if (!action.conflictManualEdit) return true
  if (!overwriteConflicts) return false
  return !skipConflictPaths.has(normalizeKey(action.path))
}

export class CheckpointExecutor implements ICheckpointExecutor {
  constructor(
    private readonly ledger: ITurnChangeLedger,
    private readonly planner: ICheckpointPlanner,
    private readonly blobStore: IContentBlobStore,
    private readonly snapshotter: IWorkspaceSnapshotter,
    private readonly rewinder?: ISessionContextRewinder,
  ) {}

  rollbackToTurn(req: CheckpointRollbackRequest): Promise<CheckpointRollbackResponse> {
    return this.ledger.runExclusive(req.sessionId, async () => {
      const preview = await this.planner.plan(req.sessionId, req.targetTurn)
      if (req.keepFiles === true) {
        const rewindId = `rw-${randomUUID()}`
        const shouldRewind = req.rewindContext !== false
        const rewindResult = shouldRewind && preview.startSeq !== undefined && this.rewinder
          ? this.rewinder.rewind(req.sessionId, preview.startSeq, req.targetTurn, rewindId)
          : undefined
        return {
          ok: true,
          targetTurn: req.targetTurn,
          restoredCount: 0,
          deletedCount: 0,
          skippedCount: preview.actions.length,
          blockedReasons: [],
          promptPreview: preview.promptPreview,
          startSeq: preview.startSeq,
          ...(rewindResult ? { contextRewound: rewindResult.rewound, contextRewindNote: rewindResult.note } : {}),
          ...this.ledger.snapshot(),
        }
      }

      if (!preview.canExecute) {
        return {
          ok: false,
          targetTurn: req.targetTurn,
          restoredCount: 0,
          deletedCount: 0,
          skippedCount: 0,
          blockedReasons: preview.blockedReasons,
          promptPreview: preview.promptPreview,
          startSeq: preview.startSeq,
          ...this.ledger.snapshot(),
        }
      }

      const overwriteConflicts = req.overwriteConflicts ?? true
      const revertAccepted = req.revertAccepted ?? true
      const skipConflictPaths = new Set((req.skipConflictPaths ?? []).map(normalizeKey))
      const runnable: CheckpointActionRecord[] = []
      let skippedCount = 0

      for (const action of preview.actions) {
        if (shouldExecuteAction(action, overwriteConflicts, revertAccepted, skipConflictPaths)) {
          runnable.push(action)
          continue
        }
        skippedCount += 1
      }

      const resolvedTargets = new Map<string, Uint8Array>()
      for (const action of runnable) {
        if (action.action !== 'restore') continue
        const bytes = action.targetSha256 ? await this.blobStore.get(action.targetSha256) : undefined
        if (!bytes) {
          return {
            ok: false,
            targetTurn: req.targetTurn,
            restoredCount: 0,
            deletedCount: 0,
            skippedCount,
            blockedReasons: [`missing baseline blob for "${action.path}" (${action.targetSha256 ?? 'empty'})`],
            promptPreview: preview.promptPreview,
            startSeq: preview.startSeq,
            ...this.ledger.snapshot(),
          }
        }
        resolvedTargets.set(action.path, bytes)
      }

      const backupFiles = await this.backupCurrentFiles(runnable)
      let restoredCount = 0
      let deletedCount = 0

      for (const action of runnable) {
        if (action.action === 'delete') {
          await this.snapshotter.restoreFile({
            path: action.path,
            absolutePath: action.absolutePath,
            existed: false,
            sha256: '',
          })
          deletedCount += 1
          continue
        }

        const content = resolvedTargets.get(action.path)
        if (!content || !action.targetSha256) continue
        await this.snapshotter.restoreFile({
          path: action.path,
          absolutePath: action.absolutePath,
          existed: true,
          sha256: action.targetSha256,
          content,
        })
        restoredCount += 1
      }

      const rollbackId = `rb-${randomUUID()}`
      const shouldRewind = req.rewindContext !== false
      const rewindResult = shouldRewind && preview.startSeq !== undefined && this.rewinder
        ? this.rewinder.rewind(req.sessionId, preview.startSeq, req.targetTurn, rollbackId)
        : undefined
      const rollbackSnapshot: StoredRollbackSnapshot = {
        id: rollbackId,
        createdAt: Date.now(),
        targetTurn: req.targetTurn,
        affectedTurns: preview.affectedTurns,
        contextRewound: rewindResult?.rewound === true,
        files: backupFiles,
      }
      await this.ledger.applyRollbackState(req.sessionId, req.targetTurn, rollbackSnapshot)

      return {
        ok: true,
        rollbackId,
        targetTurn: req.targetTurn,
        restoredCount,
        deletedCount,
        skippedCount,
        blockedReasons: [],
        promptPreview: preview.promptPreview,
        startSeq: preview.startSeq,
        ...(rewindResult ? { contextRewound: rewindResult.rewound, contextRewindNote: rewindResult.note } : {}),
        ...this.ledger.snapshot(),
      }
    })
  }

  undoRollback(req: CheckpointUndoRequest): Promise<CheckpointUndoResponse> {
    return this.ledger.runExclusive(req.sessionId, async () => {
      const doc = this.ledger.exportSessionDocument(req.sessionId)
      const lastRollback = doc?.lastRollback
      if (!lastRollback || (req.rollbackId && lastRollback.id !== req.rollbackId)) {
        return {
          ok: false,
          restoredCount: 0,
          deletedCount: 0,
          reactivatedTurns: [],
          ...this.ledger.snapshot(),
        }
      }

      const contents = new Map<string, Uint8Array>()
      for (const file of lastRollback.files) {
        if (!file.existedBeforeRollback) continue
        const bytes = await this.blobStore.get(file.sha256BeforeRollback)
        if (!bytes) {
          return {
            ok: false,
            rollbackId: lastRollback.id,
            restoredCount: 0,
            deletedCount: 0,
            reactivatedTurns: [],
            ...this.ledger.snapshot(),
          }
        }
        contents.set(file.path, bytes)
      }

      let restoredCount = 0
      let deletedCount = 0
      for (const file of lastRollback.files) {
        if (!file.existedBeforeRollback) {
          await this.snapshotter.restoreFile({
            path: file.path,
            absolutePath: file.absolutePath,
            existed: false,
            sha256: '',
          })
          deletedCount += 1
          continue
        }

        const content = contents.get(file.path)
        if (!content) continue
        await this.snapshotter.restoreFile({
          path: file.path,
          absolutePath: file.absolutePath,
          existed: true,
          sha256: file.sha256BeforeRollback,
          content,
        })
        restoredCount += 1
      }

      const reactivatedTurns = await this.ledger.applyUndoRollbackState(req.sessionId, lastRollback.id)
      return {
        ok: true,
        rollbackId: lastRollback.id,
        restoredCount,
        deletedCount,
        reactivatedTurns,
        contextRestored: lastRollback.contextRewound !== true,
        ...this.ledger.snapshot(),
      }
    })
  }

  private async backupCurrentFiles(actions: readonly CheckpointActionRecord[]): Promise<readonly StoredRollbackFileRecord[]> {
    const records: StoredRollbackFileRecord[] = []

    for (const action of actions) {
      if (!existsSync(action.absolutePath)) {
        records.push({
          path: action.path,
          absolutePath: action.absolutePath,
          existedBeforeRollback: false,
          sha256BeforeRollback: '',
        })
        continue
      }

      const bytes = new Uint8Array(await readFile(action.absolutePath))
      const sha256 = await this.blobStore.put(bytes)
      records.push({
        path: action.path,
        absolutePath: action.absolutePath,
        existedBeforeRollback: true,
        sha256BeforeRollback: sha256,
      })
    }

    return records
  }
}
