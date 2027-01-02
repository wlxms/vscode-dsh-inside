import { existsSync } from 'node:fs'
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

describe('Antigravity/Copilot-style Accept/Reject review flow (A11)', () => {
  it('supports single Accept/Reject and keeps already-accepted files untouched during Reject All', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-review-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-review-blobs-'))
    tempDirs.push(root, blobDir)

    const acceptedFile = path.join(root, 'keep.ts')
    const rejectedFile = path.join(root, 'undo.ts')
    const deletedFile = path.join(root, 'restore.ts')
    const createdFile = path.join(root, 'remove.ts')
    await writeFile(acceptedFile, 'keep-v0', 'utf8')
    await writeFile(rejectedFile, 'undo-v0', 'utf8')
    await writeFile(deletedFile, 'restore-v0', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('r1', 1, root, await snapshotter.snapshot(root))
    await writeFile(acceptedFile, 'keep-v1', 'utf8')
    await writeFile(rejectedFile, 'undo-v1', 'utf8')
    await rm(deletedFile)
    await writeFile(createdFile, 'temp-new', 'utf8')
    await ledger.finalizeTurn('r1', 1, root, await snapshotter.snapshot(root))

    expect(ledger.accept('keep.ts')).toBe(true)
    expect(ledger.all().find(e => e.path === 'keep.ts')?.resolution).toBe('accepted')
    expect(ledger.turns()[0]?.changes.find(c => c.path === 'keep.ts')?.resolution).toBe('accepted')

    expect(await ledger.rejectAll()).toBe(3)
    expect(await readFile(acceptedFile, 'utf8')).toBe('keep-v1')
    expect(await readFile(rejectedFile, 'utf8')).toBe('undo-v0')
    expect(await readFile(deletedFile, 'utf8')).toBe('restore-v0')
    expect(existsSync(createdFile)).toBe(false)
  })

  it('supports symmetric acceptTurn, acceptFileInTurn, and acceptAll across multiple turns', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-review-turns-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-review-turn-blobs-'))
    tempDirs.push(root, blobDir)

    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    await writeFile(fileA, 'a0', 'utf8')
    await writeFile(fileB, 'b0', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('r2', 1, root, await snapshotter.snapshot(root))
    await writeFile(fileA, 'a1', 'utf8')
    await ledger.finalizeTurn('r2', 1, root, await snapshotter.snapshot(root))

    await ledger.captureTurnStart('r2', 2, root, await snapshotter.snapshot(root))
    await writeFile(fileB, 'b1', 'utf8')
    await ledger.finalizeTurn('r2', 2, root, await snapshotter.snapshot(root))

    expect(ledger.acceptFileInTurn('r2', 1, 'a.ts')).toBe(true)
    expect(ledger.all().find(e => e.path === 'a.ts')?.resolution).toBe('accepted')
    expect(ledger.acceptTurn('r2', 2)).toBe(1)
    expect(ledger.all().find(e => e.path === 'b.ts')?.resolution).toBe('accepted')
  })

  it('advances baseline on Accept so later turns show only incremental diffs and revert to the accepted version', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-inc-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-inc-blobs-'))
    tempDirs.push(root, blobDir)

    const fileA = path.join(root, 'a.ts')
    const fileNew = path.join(root, 'new.md')
    await writeFile(fileA, 'v0', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('inc', 1, root, await snapshotter.snapshot(root))
    await writeFile(fileA, 'v1', 'utf8')
    await writeFile(fileNew, 'm1\nm1b\n', 'utf8')
    await ledger.finalizeTurn('inc', 1, root, await snapshotter.snapshot(root))

    expect(ledger.all().find(e => e.path === 'new.md')?.added).toBe(2)
    expect(ledger.all().find(e => e.path === 'new.md')?.deleted).toBe(0)

    expect(ledger.accept('a.ts')).toBe(true)
    expect(ledger.accept('new.md')).toBe(true)

    await ledger.captureTurnStart('inc', 2, root, await snapshotter.snapshot(root))
    await writeFile(fileA, 'v2\nextra\n', 'utf8')
    await writeFile(fileNew, 'm1\nm1b\nm2\n', 'utf8')
    await ledger.finalizeTurn('inc', 2, root, await snapshotter.snapshot(root))

    expect(ledger.all().find(e => e.path === 'new.md')?.added).toBe(1)
    expect(ledger.all().find(e => e.path === 'new.md')?.deleted).toBe(0)
    expect(ledger.all().find(e => e.path === 'a.ts')?.added).toBe(2)
    expect(ledger.all().find(e => e.path === 'a.ts')?.deleted).toBe(1)

    const diffA = await ledger.diffFor({ path: 'a.ts', sessionId: 'inc' })
    expect(diffA.before).toBe('v1')
    expect(diffA.after).toBe('v2\nextra\n')

    const diffNew = await ledger.diffFor({ path: 'new.md', sessionId: 'inc' })
    expect(diffNew.before).toBe('m1\nm1b\n')
    expect(diffNew.after).toBe('m1\nm1b\nm2\n')

    expect(await ledger.reject('a.ts')).toBe(true)
    expect(await ledger.reject('new.md')).toBe(true)
    expect(await readFile(fileA, 'utf8')).toBe('v1')
    expect(existsSync(fileNew)).toBe(true)
    expect(await readFile(fileNew, 'utf8')).toBe('m1\nm1b\n')
  })

  it('isolates identical relative paths across different sessions/workspaces', async () => {
    const ws1 = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-ws1-'))
    const ws2 = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-ws2-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-iso-blobs-'))
    tempDirs.push(ws1, ws2, blobDir)

    await writeFile(path.join(ws1, 'README.md'), 'ws1-v0', 'utf8')
    await writeFile(path.join(ws2, 'README.md'), 'ws2-v0', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('s-ws1', 1, ws1, await snapshotter.snapshot(ws1))
    await writeFile(path.join(ws1, 'README.md'), 'ws1-v1', 'utf8')
    await ledger.finalizeTurn('s-ws1', 1, ws1, await snapshotter.snapshot(ws1))

    await ledger.captureTurnStart('s-ws2', 1, ws2, await snapshotter.snapshot(ws2))
    await writeFile(path.join(ws2, 'README.md'), 'ws2-v1', 'utf8')
    await ledger.finalizeTurn('s-ws2', 1, ws2, await snapshotter.snapshot(ws2))

    expect(ledger.all().filter(e => e.path === 'README.md')).toHaveLength(2)
    expect(ledger.accept('README.md', 's-missing')).toBe(false)
    expect(ledger.acceptAll('s-ws2')).toBe(1)
    expect(ledger.all().find(e => e.sessionId === 's-ws1')?.resolution).toBe('pending')
    expect(ledger.all().find(e => e.sessionId === 's-ws2')?.resolution).toBe('accepted')
    expect(await ledger.rejectAll('s-ws1')).toBe(1)
    expect(await readFile(path.join(ws1, 'README.md'), 'utf8')).toBe('ws1-v0')
    expect(await readFile(path.join(ws2, 'README.md'), 'utf8')).toBe('ws2-v1')
  })

  it('does not resurrect an accepted file when a later turn leaves it untouched after manual edit', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-untouched-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-untouched-blobs-'))
    tempDirs.push(root, blobDir)

    const fileA = path.join(root, 'note.txt')
    await writeFile(fileA, 'v0', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('s-man', 1, root, await snapshotter.snapshot(root))
    await writeFile(fileA, 'v1', 'utf8')
    await ledger.finalizeTurn('s-man', 1, root, await snapshotter.snapshot(root))

    expect(ledger.accept('note.txt', 's-man')).toBe(true)

    await writeFile(fileA, 'manual-edit', 'utf8')
    await ledger.captureTurnStart('s-man', 2, root, await snapshotter.snapshot(root))
    await ledger.finalizeTurn('s-man', 2, root, await snapshotter.snapshot(root))

    expect(ledger.all().find(e => e.path === 'note.txt')?.resolution).toBe('accepted')
    expect(ledger.turns().find(t => t.turn === 2)?.changes).toHaveLength(0)
  })

  it('never dumps existing repo files when turn/start baseline was missed, while still recording session-attributed edits', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-missed-start-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-missed-blobs-'))
    tempDirs.push(root, blobDir)

    const existing = path.join(root, 'existing.ts')
    const touched = path.join(root, 'session-edit.ts')
    await writeFile(existing, 'repo-content', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureFileBefore('s-miss', 1, root, {
      path: 'session-edit.ts',
      absolutePath: touched,
      existed: false,
      sha256: '',
    })
    ledger.recordSignal({
      kind: 'file-changed',
      sessionId: 's-miss',
      turn: 1,
      path: 'session-edit.ts',
      action: 'created',
      sourceTool: 'write',
    }, root)
    await writeFile(touched, 'line1\nline2\n', 'utf8')

    await ledger.finalizeTurn('s-miss', 1, root, await snapshotter.snapshot(root))

    expect(ledger.all().map(e => e.path)).toEqual(['session-edit.ts'])
    expect(ledger.all()[0]?.action).toBe('created')
    expect(ledger.all()[0]?.added).toBe(2)
    expect(ledger.turns()[0]?.changes.map(c => c.path)).toEqual(['session-edit.ts'])
  })

  it('ignores unrelated external repo changes when finalizing a touchedOnly file-tool turn', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-touched-only-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-touched-blobs-'))
    tempDirs.push(root, blobDir)

    const externalFile = path.join(root, 'unrelated.ts')
    const sessionFile = path.join(root, 'mine.ts')
    await writeFile(externalFile, 'ext-v0', 'utf8')
    await writeFile(sessionFile, 'mine-v0', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    await ledger.captureTurnStart('s-to', 1, root, await snapshotter.snapshot(root))
    ledger.recordSignal({
      kind: 'file-changed',
      sessionId: 's-to',
      turn: 1,
      path: 'mine.ts',
      action: 'modified',
      sourceTool: 'edit',
    }, root)
    await writeFile(externalFile, 'ext-v1', 'utf8')
    await writeFile(sessionFile, 'mine-v1', 'utf8')

    await ledger.finalizeTurn('s-to', 1, root, await snapshotter.snapshot(root), { touchedOnly: true })

    expect(ledger.all().map(e => e.path)).toEqual(['mine.ts'])
    expect(ledger.turns()[0]?.changes.map(c => c.path)).toEqual(['mine.ts'])
  })

  it('keeps deliverable signals separate from workspace change diffs', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-deliv-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-turn-changes-deliv-blobs-'))
    tempDirs.push(root, blobDir)

    const existingDoc = path.join(root, 'guide.md')
    await writeFile(existingDoc, 'doc', 'utf8')

    const snapshotter = new FsWorkspaceSnapshotter()
    const blobStore = new DiskContentBlobStore(blobDir)
    const ledger = new TurnChangeLedger(snapshotter, blobStore)

    ledger.recordSignal({
      kind: 'deliverable',
      sessionId: 's-deliv',
      turn: 1,
      paths: ['guide.md'],
    }, root)
    await ledger.finalizeTurn('s-deliv', 1, root, await snapshotter.snapshot(root), { touchedOnly: true })

    expect(ledger.all()).toEqual([])
    expect(ledger.turns()[0]?.changes).toEqual([])
  })
})
