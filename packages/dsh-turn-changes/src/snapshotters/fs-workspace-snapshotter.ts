import { createHash } from 'node:crypto'
import { mkdir, open, readdir, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ITurnBaselineFile } from '@vscode-dsh-inside/protocol'
import type { IWorkspaceSnapshotter } from '../interfaces/workspace-snapshotter.js'
import {
  BINARY_SNIFF_BYTES,
  IGNORED_BINARY_EXTENSIONS,
  IGNORED_SNAPSHOT_DIRS,
  MAX_SNAPSHOT_FILE_BYTES,
} from '../models/turn-changes-config.js'
import {
  type GitignoreScope,
  isIgnoredByScopes,
  loadGitignoreScope,
} from './gitignore-matcher.js'

const IGNORED_SET = new Set<string>(IGNORED_SNAPSHOT_DIRS)

function sha256Of(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function toPosixRelative(rootDir: string, absolutePath: string): string {
  return path.relative(rootDir, absolutePath).replace(/\\/g, '/')
}

function isBinaryExtension(fileName: string): boolean {
  const ext = path.extname(fileName).toLowerCase()
  return ext.length > 0 && IGNORED_BINARY_EXTENSIONS.has(ext)
}

function containsNulByte(bytes: Uint8Array, length: number): boolean {
  for (let index = 0; index < length; index += 1) {
    if (bytes[index] === 0) return true
  }
  return false
}

async function readTextFileBytes(absolutePath: string, size: number): Promise<Uint8Array | undefined> {
  const handle = await open(absolutePath, 'r')
  try {
    const sampleSize = Math.min(size, BINARY_SNIFF_BYTES)
    const sample = Buffer.allocUnsafe(sampleSize)
    const { bytesRead } = await handle.read(sample, 0, sampleSize, 0)
    if (containsNulByte(sample, bytesRead)) return undefined

    if (size <= BINARY_SNIFF_BYTES) {
      return new Uint8Array(sample.buffer, sample.byteOffset, bytesRead)
    }

    const full = Buffer.allocUnsafe(size)
    sample.copy(full, 0, 0, bytesRead)
    let offset = bytesRead
    while (offset < size) {
      const next = await handle.read(full, offset, size - offset, offset)
      if (next.bytesRead === 0) break
      offset += next.bytesRead
    }
    return new Uint8Array(full.buffer, full.byteOffset, offset)
  } finally {
    await handle.close()
  }
}

export class FsWorkspaceSnapshotter implements IWorkspaceSnapshotter {
  async snapshot(rootDir: string): Promise<readonly ITurnBaselineFile[]> {
    const out: ITurnBaselineFile[] = []
    await this.walk(rootDir, rootDir, [], out)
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

  private async walk(
    rootDir: string,
    dir: string,
    parentScopes: readonly GitignoreScope[],
    out: ITurnBaselineFile[],
  ): Promise<void> {
    const localScope = await loadGitignoreScope(dir)
    const scopes = localScope ? [...parentScopes, localScope] : parentScopes
    const entries = await readdir(dir, { withFileTypes: true })

    for (const entry of entries) {
      if (IGNORED_SET.has(entry.name)) continue
      const absolutePath = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        if (isIgnoredByScopes(scopes, absolutePath, true)) continue
        await this.walk(rootDir, absolutePath, scopes, out)
        continue
      }

      if (!entry.isFile()) continue
      if (isBinaryExtension(entry.name)) continue
      if (isIgnoredByScopes(scopes, absolutePath, false)) continue

      const info = await stat(absolutePath)
      if (info.size > MAX_SNAPSHOT_FILE_BYTES) continue
      const content = await readTextFileBytes(absolutePath, info.size)
      if (!content) continue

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
