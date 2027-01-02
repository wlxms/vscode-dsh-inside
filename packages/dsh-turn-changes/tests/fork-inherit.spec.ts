import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DiskContentBlobStore } from '../src/blob-stores/disk-blob-store.js'
import { CheckpointExecutor } from '../src/checkpoints/checkpoint-executor.js'
import { CheckpointPlanner } from '../src/checkpoints/checkpoint-planner.js'
import { DiskIndexStore } from '../src/index-stores/disk-index-store.js'
import { TurnChangeLedger } from '../src/ledgers/turn-change-ledger.js'
import { FsWorkspaceSnapshotter } from '../src/snapshotters/fs-workspace-snapshotter.js'

const dirs: string[] = []
function makeTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
})

describe('cascading fork snapshot inheritance', () => {
  it('inherits parent turns across forks, persists lineage, and rolls back child Turn 1 cleanly', async () => {
    const repo = makeTemp('dsh-fork-repo-')
    const storeDir = makeTemp('dsh-fork-store-')
    const target = path.join(repo, 'app.ts')
    writeFileSync(target, 'v0\n', 'utf8')

    const blobs = new DiskContentBlobStore(path.join(storeDir, 'blobs'))
    const indexStore = new DiskIndexStore(path.join(storeDir, 'sessions'))
    const snapshotter = new FsWorkspaceSnapshotter()
    const ledger = new TurnChangeLedger(snapshotter, blobs, indexStore)

    await ledger.captureTurnStart('sess-a', 1, repo, await snapshotter.snapshot(repo))
    writeFileSync(target, 'v1\n', 'utf8')
    await ledger.finalizeTurn('sess-a', 1, repo, await snapshotter.snapshot(repo))

    await ledger.captureTurnStart('sess-a', 2, repo, await snapshotter.snapshot(repo))
    writeFileSync(target, 'v2-a\n', 'utf8')
    await ledger.finalizeTurn('sess-a', 2, repo, await snapshotter.snapshot(repo))

    const inheritedB = await ledger.inheritFromParent('sess-b', 'sess-a', 1)
    expect(inheritedB).toBe(1)

    await ledger.captureTurnStart('sess-b', 2, repo, await snapshotter.snapshot(repo))
    writeFileSync(target, 'v2-b\n', 'utf8')
    await ledger.finalizeTurn('sess-b', 2, repo, await snapshotter.snapshot(repo))

    const inheritedC = await ledger.inheritFromParent('sess-c', 'sess-b', 2)
    expect(inheritedC).toBe(2)

    const reloaded = new TurnChangeLedger(snapshotter, blobs, indexStore)
    await reloaded.hydrate()
    const docC = reloaded.exportSessionDocument('sess-c')
    expect(docC?.parentSessionId).toBe('sess-b')
    expect(docC?.inheritedUpToTurn).toBe(2)
    expect(docC?.turns.map(t => t.turn)).toEqual([1, 2])

    const planner = new CheckpointPlanner(reloaded, blobs)
    const preview = await planner.plan('sess-c', 1)
    expect(preview.canExecute).toBe(true)
    expect(preview.affectedTurns).toEqual([1, 2])
    expect(preview.actions).toHaveLength(1)
    expect(preview.actions[0]?.action).toBe('restore')

    const executor = new CheckpointExecutor(reloaded, planner, blobs, snapshotter)
    const rolled = await executor.rollbackToTurn({ sessionId: 'sess-c', targetTurn: 1, overwriteConflicts: true })
    expect(rolled.ok).toBe(true)
    expect(rolled.restoredCount).toBe(1)
    expect(readFileSync(target, 'utf8')).toBe('v0\n')

    const docA = reloaded.exportSessionDocument('sess-a')
    expect(docA?.turns.every(t => t.status === 'active')).toBe(true)
  })
})
