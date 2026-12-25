import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DiskContentBlobStore } from '../src/blob-stores/disk-blob-store.js'
import { TurnChangeLedger } from '../src/ledgers/turn-change-ledger.js'
import { FsWorkspaceSnapshotter } from '../src/snapshotters/fs-workspace-snapshotter.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('TurnChangeLedger single truth and revert (A6)', () => {
  it('merges semantic and workspace-baseline changes, deduplicates identical updates, and reverts shell edits', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-ledger-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-blobs-'))
    tempDirs.push(root, blobDir)
    const fileA = path.join(root, 'a.txt')
    const fileB = path.join(root, 'shell-created.txt')
    await writeFile(fileA, 'original', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)
    const notifications: number[] = []
    const off = ledger.watch(snap => notifications.push(snap.entries.length))

    const baseline = await snapshotter.snapshot(root)
    await ledger.captureTurnStart('s1', 1, root, baseline)

    ledger.recordSignal({ kind: 'file-changed', sessionId: 's1', turn: 1, path: 'a.txt', action: 'modified', sourceTool: 'edit' }, root)
    const countAfterFirst = notifications.length
    ledger.recordSignal({ kind: 'file-changed', sessionId: 's1', turn: 1, path: 'a.txt', action: 'modified', sourceTool: 'edit' }, root)
    expect(notifications.length).toBe(countAfterFirst)

    await writeFile(fileA, 'modified-by-shell', 'utf8')
    await writeFile(fileB, 'created-by-shell', 'utf8')
    const after = await snapshotter.snapshot(root)
    await ledger.finalizeTurn('s1', 1, root, after)

    const all = ledger.all()
    expect(all.find(e => e.path === 'a.txt')?.origin).toBe('merged')
    expect(all.find(e => e.path === 'shell-created.txt')?.origin).toBe('workspace-baseline')
    expect(all.find(e => e.path === 'shell-created.txt')?.action).toBe('created')

    expect(await ledger.reject('a.txt')).toBe(true)
    expect(await readFile(fileA, 'utf8')).toBe('original')
    expect(await ledger.reject('shell-created.txt')).toBe(true)
    await expect(readFile(fileB, 'utf8')).rejects.toThrow()

    off()
  })
})
