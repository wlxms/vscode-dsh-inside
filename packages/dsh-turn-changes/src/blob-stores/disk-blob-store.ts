import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { IContentBlobStore } from '../interfaces/blob-store.js'

function hashPathFor(rootDir: string, hash: string): string {
  const safeHash = hash.replace(/[^a-f0-9]/gi, '')
  if (safeHash.length < 4) {
    throw new Error(`turn-changes-blob-store: invalid content hash "${hash}"`)
  }
  return path.join(rootDir, safeHash.slice(0, 2), safeHash)
}

export class DiskContentBlobStore implements IContentBlobStore {
  constructor(private readonly rootDir: string) {}

  async put(content: Uint8Array): Promise<string> {
    const hash = createHash('sha256').update(content).digest('hex')
    const target = hashPathFor(this.rootDir, hash)
    if (existsSync(target)) return hash

    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content)
    return hash
  }

  async get(hash: string): Promise<Uint8Array | undefined> {
    const target = hashPathFor(this.rootDir, hash)
    if (!existsSync(target)) return undefined
    return new Uint8Array(await readFile(target))
  }

  async has(hash: string): Promise<boolean> {
    return existsSync(hashPathFor(this.rootDir, hash))
  }
}
