import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FsWorkspaceSnapshotter } from '../src/snapshotters/fs-workspace-snapshotter.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('FsWorkspaceSnapshotter filtering (.gitignore + binary + UE dirs)', () => {
  it('respects root and nested .gitignore rules without shelling out to git', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-snap-filter-'))
    tempDirs.push(root)

    await writeFile(path.join(root, '.gitignore'), [
      '# root rules',
      '/generated/',
      '*.log',
      '!keep.log',
      'docs/**/*.tmp',
    ].join('\n'))
    await writeFile(path.join(root, 'keep.ts'), 'export const ok = true\n')
    await writeFile(path.join(root, 'debug.log'), 'drop me\n')
    await writeFile(path.join(root, 'keep.log'), 'keep me\n')

    await mkdir(path.join(root, 'generated'), { recursive: true })
    await writeFile(path.join(root, 'generated', 'out.ts'), 'drop dir\n')

    await mkdir(path.join(root, 'docs', 'sub'), { recursive: true })
    await writeFile(path.join(root, 'docs', 'sub', 'draft.tmp'), 'drop tmp\n')
    await writeFile(path.join(root, 'docs', 'sub', 'guide.md'), '# Guide\n')

    await mkdir(path.join(root, 'nested', '.git'), { recursive: true })
    await writeFile(path.join(root, 'nested', '.gitignore'), 'local-only.txt\n')
    await writeFile(path.join(root, 'nested', 'local-only.txt'), 'drop nested\n')
    await writeFile(path.join(root, 'nested', 'src.ts'), 'keep nested\n')
    await writeFile(path.join(root, 'local-only.txt'), 'keep outside nested scope\n')

    const snapshotter = new FsWorkspaceSnapshotter()
    const files = await snapshotter.snapshot(root)
    const rels = files.map(item => item.path).sort()

    expect(rels).toEqual([
      '.gitignore',
      'docs/sub/guide.md',
      'keep.log',
      'keep.ts',
      'local-only.txt',
      'nested/.gitignore',
      'nested/src.ts',
    ])
  })

  it('skips UE/build dirs, known binary extensions, and NUL-byte binaries while keeping text files (>8KB included)', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-snap-bin-'))
    tempDirs.push(root)

    await mkdir(path.join(root, 'Binaries'), { recursive: true })
    await mkdir(path.join(root, 'Intermediate'), { recursive: true })
    await mkdir(path.join(root, 'Saved'), { recursive: true })
    await mkdir(path.join(root, 'DerivedDataCache'), { recursive: true })
    await mkdir(path.join(root, '.vs'), { recursive: true })

    await writeFile(path.join(root, 'Binaries', 'game.txt'), 'ignored dir\n')
    await writeFile(path.join(root, 'Intermediate', 'temp.txt'), 'ignored dir\n')
    await writeFile(path.join(root, 'Saved', 'log.txt'), 'ignored dir\n')
    await writeFile(path.join(root, 'DerivedDataCache', 'x.txt'), 'ignored dir\n')
    await writeFile(path.join(root, '.vs', 'state.txt'), 'ignored dir\n')

    await writeFile(path.join(root, 'mesh.uasset'), 'fake uasset\n')
    await writeFile(path.join(root, 'tex.png'), 'fake png\n')
    await writeFile(path.join(root, 'mystery.custom'), Buffer.from([0x61, 0x62, 0x00, 0x63]))

    const bigText = 'export const line = 1;\n'.repeat(500)
    await writeFile(path.join(root, 'large.ts'), bigText)
    await writeFile(path.join(root, 'small.txt'), 'hello\n')

    const snapshotter = new FsWorkspaceSnapshotter()
    const files = await snapshotter.snapshot(root)
    const map = new Map(files.map(item => [item.path, item]))

    expect([...map.keys()].sort()).toEqual(['large.ts', 'small.txt'])
    expect(Buffer.from(map.get('large.ts')!.content!).toString('utf8')).toBe(bigText)
    expect(Buffer.from(map.get('small.txt')!.content!).toString('utf8')).toBe('hello\n')
  })
})
