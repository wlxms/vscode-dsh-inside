import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ITurnBaselineFile } from '@vscode-dsh-inside/protocol'
import type { IWorkspaceSnapshotter } from '../interfaces/workspace-snapshotter.js'
import { IGNORED_SNAPSHOT_DIRS, MAX_SNAPSHOT_FILE_BYTES } from '../models/turn-changes-config.js'

const IGNORED_SET = new Set<string>(IGNORED_SNAPSHOT_DIRS)

function sha256Of(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function toPosixRelative(rootDir: string, absolutePath: string): string {
  return path.relative(rootDir, absolutePath).replace(/\\/g, '/')
}

export class FsWorkspaceSnapshotter implements IWorkspaceSnapshotter {
  async snapshot(rootDir: string): Promise<readonly ITurnBaselineFile[]> {
    const out: ITurnBaselineFile[] = []
    await this.walk(rootDir, rootDir, out)
    return out
  }

  async restoreFile(file: ITurnBaselineFile): Promise<void> {
    if (!file.existed) {
      await rm(file.absolutePath, { force: true })
      return
    }
    if (!file.content) {
      throw new Error(`turn-changes-snapshotter: missing baseline bytes for "${file.path}"`)
    }
    await mkdir(path.dirname(file.absolutePath), { recursive: true })
    await writeFile(file.absolutePath, file.content)
  }

  private async walk(rootDir: string, dir: string, out: ITurnBaselineFile[]): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true })

    for (const entry of entries) {
      if (IGNORED_SET.has(entry.name)) continue
      const absolutePath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        await this.walk(rootDir, absolutePath, out)
        continue
      }
      if (!entry.isFile()) continue

      const info = await stat(absolutePath)
      if (info.size > MAX_SNAPSHOT_FILE_BYTES) continue
      const content = new Uint8Array(await readFile(absolutePath))
      out.push({
        path: toPosixRelative(rootDir, absolutePath),
        absolutePath,
        existed: true,
        sha256: sha256Of(content),
        content,
      })
    }
  }
}
