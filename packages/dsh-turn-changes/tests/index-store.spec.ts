import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DiskContentBlobStore } from '../src/blob-stores/disk-blob-store.js'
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

describe('DiskIndexStore persistence and hydration (A13)', () => {
  it('persists per-session index atomically and restores diff/revert capability in a new ledger instance', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-tc-idx-ws-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-tc-idx-blobs-'))
    const indexDir = await mkdtemp(path.join(tmpdir(), 'dsh-tc-idx-store-'))
    tempDirs.push(root, blobDir, indexDir)

    const fileA = path.join(root, 'a.ts')
    const fileNew = path.join(root, 'new.md')
    await writeFile(fileA, 'v0\n', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const indexStore = new DiskIndexStore(indexDir)
    const ledger1 = new TurnChangeLedger(snapshotter, blobStore, indexStore)

    ledger1.recordTurnMetadata('sess-persist', 1, root, { startSeq: 10, promptPreview: 'Update a.ts and create new.md' })
    await ledger1.captureTurnStart('sess-persist', 1, root, await snapshotter.snapshot(root))
    await writeFile(fileA, 'v1\nv1b\n', 'utf8')
    await writeFile(fileNew, 'hello\nworld\n', 'utf8')
    await ledger1.finalizeTurn('sess-persist', 1, root, await snapshotter.snapshot(root))
    ledger1.recordTurnMetadata('sess-persist', 1, root, { endSeq: 22 })
    await ledger1.flush()

    const storedFiles = await readdir(indexDir)
    expect(storedFiles.filter(name => name.endsWith('.json'))).toHaveLength(1)
    expect(storedFiles.filter(name => name.includes('.tmp-'))).toHaveLength(0)

    const ledger2 = new TurnChangeLedger(snapshotter, blobStore, new DiskIndexStore(indexDir))
    expect(await ledger2.hydrate()).toBe(1)

    const hydratedTurn = ledger2.turns()[0]
    expect(hydratedTurn?.startSeq).toBe(10)
    expect(hydratedTurn?.endSeq).toBe(22)
    expect(hydratedTurn?.promptPreview).toBe('Update a.ts and create new.md')
    expect(hydratedTurn?.status).toBe('active')
    expect(hydratedTurn?.changes.find(c => c.path === 'new.md')?.added).toBe(2)

    const diffA = await ledger2.diffFor({ path: 'a.ts', sessionId: 'sess-persist', turn: 1 })
    expect(diffA.before).toBe('v0\n')
    expect(diffA.after).toBe('v1\nv1b\n')

    expect(await ledger2.reject('a.ts', 'sess-persist')).toBe(true)
    expect(await ledger2.reject('new.md', 'sess-persist')).toBe(true)
    expect(await readFile(fileA, 'utf8')).toBe('v0\n')
    expect(existsSync(fileNew)).toBe(false)
  })

  it('quarantines corrupt JSON and wrong schemaVersion files without blocking healthy sessions', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-tc-idx-q-ws-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-tc-idx-q-blobs-'))
    const indexDir = await mkdtemp(path.join(tmpdir(), 'dsh-tc-idx-q-store-'))
    tempDirs.push(root, blobDir, indexDir)

    const warnings: string[] = []
    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const indexStore = new DiskIndexStore(indexDir, msg => warnings.push(msg))
    const ledger1 = new TurnChangeLedger(snapshotter, blobStore, indexStore)

    await writeFile(path.join(root, 'ok.ts'), 'ok-v0', 'utf8')
    await ledger1.captureTurnStart('sess-ok', 1, root, await snapshotter.snapshot(root))
    await writeFile(path.join(root, 'ok.ts'), 'ok-v1', 'utf8')
    await ledger1.finalizeTurn('sess-ok', 1, root, await snapshotter.snapshot(root))
    await ledger1.flush()

    await writeFile(path.join(indexDir, 'broken.json'), '{not-json', 'utf8')
    await writeFile(path.join(indexDir, 'future.json'), JSON.stringify({ schemaVersion: 99, sessionId: 'x' }), 'utf8')

    const ledger2 = new TurnChangeLedger(snapshotter, blobStore, new DiskIndexStore(indexDir, msg => warnings.push(msg)))
    expect(await ledger2.hydrate()).toBe(1)
    expect(ledger2.all().map(e => e.path)).toEqual(['ok.ts'])
    expect(warnings).toHaveLength(2)

    const remaining = await readdir(indexDir)
    expect(remaining.filter(name => name.includes('.corrupt-'))).toHaveLength(2)
  })
})
