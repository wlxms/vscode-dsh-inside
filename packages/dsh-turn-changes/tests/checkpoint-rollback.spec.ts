import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DSH_TURN_CHANGES_ROUTES } from '@vscode-dsh-inside/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { DiskContentBlobStore } from '../src/blob-stores/disk-blob-store.js'
import { CheckpointExecutor } from '../src/checkpoints/checkpoint-executor.js'
import { CheckpointPlanner } from '../src/checkpoints/checkpoint-planner.js'
import { composeTurnChanges } from '../src/composition.js'
import { DiskIndexStore } from '../src/index-stores/disk-index-store.js'
import { TurnChangeLedger } from '../src/ledgers/turn-change-ledger.js'
import { FsWorkspaceSnapshotter } from '../src/snapshotters/fs-workspace-snapshotter.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

async function makeFixture(): Promise<{
  readonly root: string
  readonly blobDir: string
  readonly indexDir: string
  readonly snapshotter: FsWorkspaceSnapshotter
  readonly blobStore: DiskContentBlobStore
  readonly indexStore: DiskIndexStore
  readonly ledger: TurnChangeLedger
  readonly planner: CheckpointPlanner
  readonly executor: CheckpointExecutor
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-tc-cp-ws-'))
  const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-tc-cp-blobs-'))
  const indexDir = await mkdtemp(path.join(tmpdir(), 'dsh-tc-cp-idx-'))
  tempDirs.push(root, blobDir, indexDir)

  const snapshotter = new FsWorkspaceSnapshotter()
  const blobStore = new DiskContentBlobStore(blobDir)
  const indexStore = new DiskIndexStore(indexDir)
  const ledger = new TurnChangeLedger(snapshotter, blobStore, indexStore)
  const planner = new CheckpointPlanner(ledger, blobStore)
  const executor = new CheckpointExecutor(ledger, planner, blobStore, snapshotter)
  return { root, blobDir, indexDir, snapshotter, blobStore, indexStore, ledger, planner, executor }
}

describe('Cascading checkpoint rollback (A14)', () => {
  it('cascades 3 turns back to turn 2 (keeping turn 1), then to turn 1 (clean state), and supports undoRollback', async () => {
    const f = await makeFixture()
    const fileA = path.join(f.root, 'a.ts')
    const fileB = path.join(f.root, 'b.ts')
    const fileC = path.join(f.root, 'c.ts')
    await writeFile(fileA, 'a-v0\n', 'utf8')
    await writeFile(fileC, 'c-v0\n', 'utf8')

    f.ledger.recordTurnMetadata('s1', 1, f.root, { startSeq: 1, promptPreview: 'Turn 1 prompt' })
    await f.ledger.captureTurnStart('s1', 1, f.root, await f.snapshotter.snapshot(f.root))
    await writeFile(fileA, 'a-v1\n', 'utf8')
    await writeFile(fileB, 'b-v1\n', 'utf8')
    await f.ledger.finalizeTurn('s1', 1, f.root, await f.snapshotter.snapshot(f.root))

    f.ledger.recordTurnMetadata('s1', 2, f.root, { startSeq: 11, promptPreview: 'Turn 2 prompt' })
    await f.ledger.captureTurnStart('s1', 2, f.root, await f.snapshotter.snapshot(f.root))
    await writeFile(fileA, 'a-v2\n', 'utf8')
    await rm(fileC)
    await f.ledger.finalizeTurn('s1', 2, f.root, await f.snapshotter.snapshot(f.root))

    f.ledger.recordTurnMetadata('s1', 3, f.root, { startSeq: 21, promptPreview: 'Turn 3 prompt' })
    await f.ledger.captureTurnStart('s1', 3, f.root, await f.snapshotter.snapshot(f.root))
    await writeFile(fileB, 'b-v3\n', 'utf8')
    await f.ledger.finalizeTurn('s1', 3, f.root, await f.snapshotter.snapshot(f.root))

    const preview2 = await f.planner.plan('s1', 2)
    expect(preview2.canExecute).toBe(true)
    expect(preview2.affectedTurns).toEqual([2, 3])
    expect(preview2.promptPreview).toBe('Turn 2 prompt')
    expect(preview2.startSeq).toBe(11)

    const rb2 = await f.executor.rollbackToTurn({ sessionId: 's1', targetTurn: 2 })
    expect(rb2.ok).toBe(true)
    expect(rb2.restoredCount).toBe(3)
    expect(await readFile(fileA, 'utf8')).toBe('a-v1\n')
    expect(await readFile(fileB, 'utf8')).toBe('b-v1\n')
    expect(await readFile(fileC, 'utf8')).toBe('c-v0\n')
    expect(rb2.turns.filter(t => t.status === 'active').map(t => t.turn)).toEqual([1])
    expect(rb2.turns.filter(t => t.status === 'rolled-back').map(t => t.turn).sort()).toEqual([2, 3])
    expect(rb2.entries.map(e => e.path).sort()).toEqual(['a.ts', 'b.ts'])
    expect(rb2.rollbacks?.s1?.targetTurn).toBe(2)

    const undo2 = await f.executor.undoRollback({ sessionId: 's1', rollbackId: rb2.rollbackId })
    expect(undo2.ok).toBe(true)
    expect(undo2.reactivatedTurns).toEqual([2, 3])
    expect(await readFile(fileA, 'utf8')).toBe('a-v2\n')
    expect(await readFile(fileB, 'utf8')).toBe('b-v3\n')
    expect(existsSync(fileC)).toBe(false)
    expect(undo2.rollbacks?.s1).toBeUndefined()

    const rb1 = await f.executor.rollbackToTurn({ sessionId: 's1', targetTurn: 1 })
    expect(rb1.ok).toBe(true)
    expect(rb1.promptPreview).toBe('Turn 1 prompt')
    expect(await readFile(fileA, 'utf8')).toBe('a-v0\n')
    expect(existsSync(fileB)).toBe(false)
    expect(await readFile(fileC, 'utf8')).toBe('c-v0\n')
    expect(rb1.entries).toHaveLength(0)
  })

  it('flags accepted files (default revert) and manual-edit conflicts (default overwrite, skippable)', async () => {
    const f = await makeFixture()
    const acceptedFile = path.join(f.root, 'accepted.ts')
    const conflictFile = path.join(f.root, 'conflict.ts')
    await writeFile(conflictFile, 'orig\n', 'utf8')

    await f.ledger.captureTurnStart('s2', 1, f.root, await f.snapshotter.snapshot(f.root))
    await writeFile(acceptedFile, 'created-v1\n', 'utf8')
    await writeFile(conflictFile, 'ai-v1\n', 'utf8')
    await f.ledger.finalizeTurn('s2', 1, f.root, await f.snapshotter.snapshot(f.root))

    expect(f.ledger.accept('accepted.ts', 's2')).toBe(true)
    await writeFile(conflictFile, 'manual-edit\n', 'utf8')

    const preview = await f.planner.plan('s2', 1)
    expect(preview.canExecute).toBe(true)
    expect(preview.acceptedCount).toBe(1)
    expect(preview.conflictCount).toBe(1)

    const acceptedAct = preview.actions.find(a => a.path === 'accepted.ts')
    const conflictAct = preview.actions.find(a => a.path === 'conflict.ts')
    expect(acceptedAct?.action).toBe('delete')
    expect(acceptedAct?.acceptedWillRevert).toBe(true)
    expect(conflictAct?.conflictManualEdit).toBe(true)
    expect(conflictAct?.defaultOverwrite).toBe(true)

    const skipManual = await f.executor.rollbackToTurn({
      sessionId: 's2',
      targetTurn: 1,
      skipConflictPaths: ['conflict.ts'],
    })
    expect(skipManual.ok).toBe(true)
    expect(existsSync(acceptedFile)).toBe(false)
    expect(await readFile(conflictFile, 'utf8')).toBe('manual-edit\n')
    expect(skipManual.skippedCount).toBe(1)

    await f.executor.undoRollback({ sessionId: 's2' })
    expect(existsSync(acceptedFile)).toBe(true)

    const defaultOverwrite = await f.executor.rollbackToTurn({ sessionId: 's2', targetTurn: 1 })
    expect(defaultOverwrite.ok).toBe(true)
    expect(existsSync(acceptedFile)).toBe(false)
    expect(await readFile(conflictFile, 'utf8')).toBe('orig\n')
  })

  it('aborts with zero disk writes when a required baseline blob is missing or baseline is unrecoverable', async () => {
    const f = await makeFixture()
    const fileA = path.join(f.root, 'a.ts')
    const fileB = path.join(f.root, 'b.ts')
    await writeFile(fileA, 'a-v0\n', 'utf8')
    await writeFile(fileB, 'b-v0\n', 'utf8')

    await f.ledger.captureTurnStart('s3', 1, f.root, await f.snapshotter.snapshot(f.root))
    await writeFile(fileA, 'a-v1\n', 'utf8')
    await writeFile(fileB, 'b-v1\n', 'utf8')
    await f.ledger.finalizeTurn('s3', 1, f.root, await f.snapshotter.snapshot(f.root))

    const doc = f.ledger.exportSessionDocument('s3')
    const hashA = doc?.turns[0]?.beforeMap.find(item => item.path === 'a.ts')?.sha256 ?? ''
    await rm(path.join(f.blobDir, hashA.slice(0, 2), hashA))

    const preview = await f.planner.plan('s3', 1)
    expect(preview.canExecute).toBe(false)
    expect(preview.actions.find(a => a.path === 'a.ts')?.action).toBe('missing-blob')

    const result = await f.executor.rollbackToTurn({ sessionId: 's3', targetTurn: 1 })
    expect(result.ok).toBe(false)
    expect(await readFile(fileA, 'utf8')).toBe('a-v1\n')
    expect(await readFile(fileB, 'utf8')).toBe('b-v1\n')
  })

  it('works after ledger restart via DiskIndexStore and through loopback-guarded HTTP routes', async () => {
    const f = await makeFixture()
    const fileA = path.join(f.root, 'hello.txt')
    await writeFile(fileA, 'before\n', 'utf8')

    await f.ledger.captureTurnStart('s4', 1, f.root, await f.snapshotter.snapshot(f.root))
    await writeFile(fileA, 'after\n', 'utf8')
    await f.ledger.finalizeTurn('s4', 1, f.root, await f.snapshotter.snapshot(f.root))
    await f.ledger.flush()

    const handlers = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    const composed = composeTurnChanges({
      config: { blobDir: f.blobDir, indexDir: f.indexDir },
      registerRoute(route) {
        handlers.set(route.path, route.handler)
        return () => { handlers.delete(route.path) }
      },
    })
    await composed.hydrate()

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const handler = handlers.get(url.pathname)
      if (!handler) {
        res.writeHead(404).end()
        return
      }
      void handler(req, res)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()))
    const addr = server.address() as AddressInfo
    const base = `http://127.0.0.1:${addr.port}`

    try {
      const previewRes = await fetch(`${base}${DSH_TURN_CHANGES_ROUTES.checkpointPreview}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's4', targetTurn: 1 }),
      })
      expect(previewRes.status).toBe(200)
      const previewBody = (await previewRes.json()) as { canExecute: boolean }
      expect(previewBody.canExecute).toBe(true)

      const rbRes = await fetch(`${base}${DSH_TURN_CHANGES_ROUTES.rollbackToTurn}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's4', targetTurn: 1 }),
      })
      expect(rbRes.status).toBe(200)
      expect(await readFile(fileA, 'utf8')).toBe('before\n')

      const undoRes = await fetch(`${base}${DSH_TURN_CHANGES_ROUTES.undoRollback}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's4' }),
      })
      expect(undoRes.status).toBe(200)
      expect(await readFile(fileA, 'utf8')).toBe('after\n')
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()))
      composed.dispose()
    }
  })

  it('invokes session context rewinder on rollback and reports contextRestored=false on undoRollback (A15)', async () => {
    const f = await makeFixture()
    const fileA = path.join(f.root, 'ctx.ts')
    await writeFile(fileA, 'v0\n', 'utf8')

    const rewindCalls: { sessionId: string; startSeq: number; targetTurn: number; rollbackId: string }[] = []
    const executor = new CheckpointExecutor(f.ledger, f.planner, f.blobStore, f.snapshotter, {
      rewind(sessionId, startSeq, targetTurn, rollbackId) {
        rewindCalls.push({ sessionId, startSeq, targetTurn, rollbackId })
        return { rewound: true }
      },
    })

    f.ledger.recordTurnMetadata('s5', 1, f.root, { startSeq: 2, promptPreview: 'Start fresh' })
    await f.ledger.captureTurnStart('s5', 1, f.root, await f.snapshotter.snapshot(f.root))
    await writeFile(fileA, 'v1\n', 'utf8')
    await f.ledger.finalizeTurn('s5', 1, f.root, await f.snapshotter.snapshot(f.root))

    const rb = await executor.rollbackToTurn({ sessionId: 's5', targetTurn: 1 })
    expect(rb.ok).toBe(true)
    expect(rb.contextRewound).toBe(true)
    expect(rewindCalls).toEqual([
      { sessionId: 's5', startSeq: 2, targetTurn: 1, rollbackId: rb.rollbackId ?? '' },
    ])

    const undo = await executor.undoRollback({ sessionId: 's5', rollbackId: rb.rollbackId })
    expect(undo.ok).toBe(true)
    expect(undo.contextRestored).toBe(false)
    expect(await readFile(fileA, 'utf8')).toBe('v1\n')

    const keepRes = await executor.rollbackToTurn({ sessionId: 's5', targetTurn: 1, keepFiles: true })
    expect(keepRes.ok).toBe(true)
    expect(keepRes.restoredCount).toBe(0)
    expect(keepRes.deletedCount).toBe(0)
    expect(keepRes.contextRewound).toBe(true)
    expect(await readFile(fileA, 'utf8')).toBe('v1\n')
    expect(keepRes.entries.map(e => e.path)).toEqual(['ctx.ts'])
  })
})
