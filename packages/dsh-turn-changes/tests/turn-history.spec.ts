import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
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

async function countFilesRecursive(dir: string): Promise<number> {
  if (!existsSync(dir)) return 0
  let count = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      count += await countFilesRecursive(full)
      continue
    }
    count += 1
  }
  return count
}

describe('Git-free per-turn change history and nested repo safety (A10)', () => {
  it('tracks multi-turn diffs, deduplicates unchanged blobs, and rolls back turns independently without git', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-turns-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-turn-blobs-'))
    tempDirs.push(root, blobDir)

    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    const fileC = path.join(root, 'unchanged.ts')
    await writeFile(fileA, 'v0', 'utf8')
    await writeFile(fileC, 'same-forever', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('s1', 1, root, await snapshotter.snapshot(root))
    ledger.recordSignal({ kind: 'file-changed', sessionId: 's1', turn: 1, path: 'a.ts', action: 'modified', sourceTool: 'edit' }, root)
    await writeFile(fileA, 'v1', 'utf8')
    await writeFile(fileB, 'created-in-turn-1', 'utf8')
    await ledger.finalizeTurn('s1', 1, root, await snapshotter.snapshot(root))

    await ledger.captureTurnStart('s1', 2, root, await snapshotter.snapshot(root))
    await writeFile(fileA, 'v2', 'utf8')
    await rm(fileB)
    await ledger.finalizeTurn('s1', 2, root, await snapshotter.snapshot(root))

    const turns = ledger.turns()
    expect(turns).toHaveLength(2)
    expect(turns.find(t => t.turn === 1)?.changes.map(c => `${c.path}:${c.action}:${c.origin}`)).toEqual([
      'a.ts:modified:merged',
      'b.ts:created:workspace-baseline',
    ])
    expect(turns.find(t => t.turn === 2)?.changes.map(c => `${c.path}:${c.action}:${c.origin}`)).toEqual([
      'a.ts:modified:workspace-baseline',
      'b.ts:deleted:workspace-baseline',
    ])

    expect(await countFilesRecursive(blobDir)).toBe(5)

    const turn2Diff = await ledger.diffFor({ sessionId: 's1', turn: 2, path: 'a.ts' })
    expect(turn2Diff.before).toBe('v1')
    expect(turn2Diff.after).toBe('v2')

    expect(await ledger.revertTurn('s1', 2)).toBe(2)
    expect(await readFile(fileA, 'utf8')).toBe('v1')
    expect(await readFile(fileB, 'utf8')).toBe('created-in-turn-1')

    expect(await ledger.revertTurn('s1', 1)).toBe(2)
    expect(await readFile(fileA, 'utf8')).toBe('v0')
    expect(existsSync(fileB)).toBe(false)
  })

  it('works cleanly inside a git subdirectory and with nested git repos/submodules without touching .git metadata', async () => {
    const parentRepo = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-git-sub-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-git-blobs-'))
    tempDirs.push(parentRepo, blobDir)

    await mkdir(path.join(parentRepo, '.git'), { recursive: true })
    await writeFile(path.join(parentRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

    const workspaceSub = path.join(parentRepo, 'packages', 'sub-app')
    const nestedRepo = path.join(workspaceSub, 'vendor', 'nested')
    const submoduleDir = path.join(workspaceSub, 'vendor', 'submod')
    await mkdir(path.join(nestedRepo, '.git'), { recursive: true })
    await mkdir(submoduleDir, { recursive: true })
    await writeFile(path.join(nestedRepo, '.git', 'HEAD'), 'ref: refs/heads/nested\n', 'utf8')
    await writeFile(path.join(submoduleDir, '.git'), 'gitdir: ../../../.git/modules/submod\n', 'utf8')

    const nestedFile = path.join(nestedRepo, 'lib.ts')
    const submodFile = path.join(submoduleDir, 'mod.ts')
    await writeFile(nestedFile, 'nested-v0', 'utf8')
    await writeFile(submodFile, 'submod-v0', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('sub-sess', 1, workspaceSub, await snapshotter.snapshot(workspaceSub))
    await writeFile(nestedFile, 'nested-v1', 'utf8')
    await writeFile(submodFile, 'submod-v1', 'utf8')
    await writeFile(path.join(nestedRepo, '.git', 'HEAD'), 'ref: refs/heads/changed-git-meta\n', 'utf8')
    await ledger.finalizeTurn('sub-sess', 1, workspaceSub, await snapshotter.snapshot(workspaceSub))

    const changedPaths = ledger.turns()[0]?.changes.map(c => c.path)
    expect(changedPaths).toEqual(['vendor/nested/lib.ts', 'vendor/submod/mod.ts'])

    await ledger.revertTurn('sub-sess', 1)
    expect(await readFile(nestedFile, 'utf8')).toBe('nested-v0')
    expect(await readFile(submodFile, 'utf8')).toBe('submod-v0')
    expect(await readFile(path.join(nestedRepo, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/changed-git-meta\n')
    expect(await readFile(path.join(parentRepo, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n')
  })
})
