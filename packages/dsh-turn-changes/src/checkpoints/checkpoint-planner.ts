import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  CheckpointActionKind,
  CheckpointActionRecord,
  CheckpointPreviewResponse,
} from '@vscode-dsh-inside/protocol'
import type { IContentBlobStore } from '../interfaces/blob-store.js'
import type { ICheckpointPlanner } from '../interfaces/checkpoint.js'
import type { ITurnChangeLedger } from '../interfaces/turn-change-ledger.js'
import type { StoredTurnStateRecord } from '../models/index-schema.js'

type MutablePathPlan = {
  readonly path: string
  absolutePath: string
  readonly firstTurn: number
  lastTurn: number
  readonly hasTarget: boolean
  readonly targetExisted: boolean
  readonly targetSha256?: string
  lastAfterExisted: boolean
  lastAfterSha256?: string
  anyAccepted: boolean
  unrecoverableReason?: string
}

type LiveFileState = {
  readonly existed: boolean
  readonly sha256: string
}

function normalizeKey(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

async function readLiveFileState(absolutePath: string): Promise<LiveFileState> {
  if (!existsSync(absolutePath)) {
    return { existed: false, sha256: '' }
  }
  const bytes = await readFile(absolutePath)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return { existed: true, sha256 }
}

function initPathPlan(turnRec: StoredTurnStateRecord, relPath: string): MutablePathPlan {
  const beforeRef = turnRec.beforeMap.find(item => normalizeKey(item.path) === relPath)
  const change = turnRec.changes.find(item => normalizeKey(item.path) === relPath)
  const afterRef = turnRec.afterMap.find(item => normalizeKey(item.path) === relPath)
  const missingBefore = turnRec.missingBeforeKeys.some(item => normalizeKey(item) === relPath)
  const absolutePath = change?.absolutePath
    ?? beforeRef?.absolutePath
    ?? afterRef?.absolutePath
    ?? path.join(turnRec.rootDir, relPath)

  if (beforeRef) {
    return {
      path: relPath,
      absolutePath,
      firstTurn: turnRec.turn,
      lastTurn: turnRec.turn,
      hasTarget: true,
      targetExisted: true,
      targetSha256: beforeRef.sha256,
      lastAfterExisted: afterRef !== undefined,
      lastAfterSha256: afterRef?.sha256,
      anyAccepted: change?.resolution === 'accepted',
    }
  }

  if (missingBefore || turnRec.beforeCaptured) {
    return {
      path: relPath,
      absolutePath,
      firstTurn: turnRec.turn,
      lastTurn: turnRec.turn,
      hasTarget: true,
      targetExisted: false,
      lastAfterExisted: afterRef !== undefined,
      lastAfterSha256: afterRef?.sha256,
      anyAccepted: change?.resolution === 'accepted',
    }
  }

  return {
    path: relPath,
    absolutePath,
    firstTurn: turnRec.turn,
    lastTurn: turnRec.turn,
    hasTarget: false,
    targetExisted: false,
    lastAfterExisted: afterRef !== undefined,
    lastAfterSha256: afterRef?.sha256,
    anyAccepted: change?.resolution === 'accepted',
    unrecoverableReason: `turn ${turnRec.turn} missed pre-turn baseline for "${relPath}"`,
  }
}

export class CheckpointPlanner implements ICheckpointPlanner {
  constructor(
    private readonly ledger: ITurnChangeLedger,
    private readonly blobStore: IContentBlobStore,
  ) {}

  async plan(sessionId: string, targetTurn: number): Promise<CheckpointPreviewResponse> {
    const doc = this.ledger.exportSessionDocument(sessionId)
    if (!doc) {
      return {
        sessionId,
        targetTurn,
        affectedTurns: [],
        actions: [],
        acceptedCount: 0,
        conflictCount: 0,
        blockedReasons: [],
        canExecute: true,
      }
    }

    const affected = doc.turns
      .filter(turnRec => turnRec.status === 'active' && turnRec.turn >= targetTurn)
      .sort((a, b) => a.turn - b.turn)

    if (affected.length === 0) {
      return {
        sessionId,
        targetTurn,
        affectedTurns: [],
        actions: [],
        acceptedCount: 0,
        conflictCount: 0,
        blockedReasons: [],
        canExecute: true,
      }
    }

    const pathPlans = this.collectMergedPathPlans(affected)
    const actions: CheckpointActionRecord[] = []
    const blockedReasons: string[] = []
    let acceptedCount = 0
    let conflictCount = 0

    for (const item of [...pathPlans.values()].sort((a, b) => a.path.localeCompare(b.path))) {
      const evaluated = await this.evaluateAction(item)
      actions.push(evaluated)

      if (evaluated.action === 'unrecoverable' || evaluated.action === 'missing-blob') {
        if (evaluated.reason) blockedReasons.push(evaluated.reason)
      }
      if (evaluated.acceptedWillRevert) acceptedCount += 1
      if (evaluated.conflictManualEdit) conflictCount += 1
    }

    const anchorTurn = affected.find(turnRec => turnRec.turn === targetTurn) ?? affected[0]
    return {
      sessionId,
      targetTurn,
      affectedTurns: affected.map(turnRec => turnRec.turn),
      actions,
      acceptedCount,
      conflictCount,
      blockedReasons,
      promptPreview: anchorTurn?.promptPreview,
      startSeq: anchorTurn?.startSeq,
      canExecute: blockedReasons.length === 0,
    }
  }

  private collectMergedPathPlans(affected: readonly StoredTurnStateRecord[]): Map<string, MutablePathPlan> {
    const merged = new Map<string, MutablePathPlan>()

    for (const turnRec of affected) {
      const keys = new Set<string>(turnRec.changes.map(item => normalizeKey(item.path)))

      for (const relPath of keys) {
        const existing = merged.get(relPath)
        const afterRef = turnRec.afterMap.find(item => normalizeKey(item.path) === relPath)
        const change = turnRec.changes.find(item => normalizeKey(item.path) === relPath)

        if (!existing) {
          merged.set(relPath, initPathPlan(turnRec, relPath))
          continue
        }

        existing.lastTurn = turnRec.turn
        existing.lastAfterExisted = afterRef !== undefined
        existing.lastAfterSha256 = afterRef?.sha256
        if (change?.absolutePath) existing.absolutePath = change.absolutePath
        if (change?.resolution === 'accepted') existing.anyAccepted = true
      }
    }

    return merged
  }

  private async evaluateAction(item: MutablePathPlan): Promise<CheckpointActionRecord> {
    if (!item.hasTarget) {
      return {
        path: item.path,
        absolutePath: item.absolutePath,
        action: 'unrecoverable',
        firstTurn: item.firstTurn,
        lastTurn: item.lastTurn,
        acceptedWillRevert: false,
        conflictManualEdit: false,
        defaultOverwrite: false,
        reason: item.unrecoverableReason ?? `unrecoverable baseline for "${item.path}"`,
      }
    }

    if (item.targetExisted && (!item.targetSha256 || !(await this.blobStore.has(item.targetSha256)))) {
      return {
        path: item.path,
        absolutePath: item.absolutePath,
        action: 'missing-blob',
        firstTurn: item.firstTurn,
        lastTurn: item.lastTurn,
        acceptedWillRevert: false,
        conflictManualEdit: false,
        defaultOverwrite: false,
        targetSha256: item.targetSha256,
        reason: `missing baseline blob for "${item.path}" (${item.targetSha256 ?? 'empty'})`,
      }
    }

    const live = await readLiveFileState(item.absolutePath)
    const liveMatchesTarget = item.targetExisted
      ? (live.existed && live.sha256 === item.targetSha256)
      : !live.existed

    if (liveMatchesTarget) {
      return {
        path: item.path,
        absolutePath: item.absolutePath,
        action: 'skip-unchanged',
        firstTurn: item.firstTurn,
        lastTurn: item.lastTurn,
        acceptedWillRevert: false,
        conflictManualEdit: false,
        defaultOverwrite: false,
        targetSha256: item.targetSha256,
        liveSha256: live.existed ? live.sha256 : undefined,
        lastAfterSha256: item.lastAfterSha256,
      }
    }

    const liveMatchesLastAfter = item.lastAfterExisted
      ? (live.existed && live.sha256 === item.lastAfterSha256)
      : !live.existed
    const conflictManualEdit = !liveMatchesLastAfter
    const action: CheckpointActionKind = item.targetExisted ? 'restore' : 'delete'

    return {
      path: item.path,
      absolutePath: item.absolutePath,
      action,
      firstTurn: item.firstTurn,
      lastTurn: item.lastTurn,
      acceptedWillRevert: item.anyAccepted,
      conflictManualEdit,
      defaultOverwrite: conflictManualEdit,
      targetSha256: item.targetSha256,
      liveSha256: live.existed ? live.sha256 : undefined,
      lastAfterSha256: item.lastAfterSha256,
      ...(conflictManualEdit ? { reason: `"${item.path}" was modified after turn ${item.lastTurn}` } : {}),
    }
  }
}
