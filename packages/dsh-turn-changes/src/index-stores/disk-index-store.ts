import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ITurnIndexStore } from '../interfaces/index-store.js'
import type { SessionIndexDocumentV1 } from '../models/index-schema.js'
import { INDEX_SCHEMA_VERSION } from '../models/turn-changes-config.js'

function fileNameForSession(sessionId: string): string {
  const hash = createHash('sha256').update(sessionId).digest('hex')
  return `${hash}.json`
}

function isValidDocument(value: unknown): value is SessionIndexDocumentV1 {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (record.schemaVersion !== INDEX_SCHEMA_VERSION) return false
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) return false
  if (!Array.isArray(record.baselines) || !Array.isArray(record.entries) || !Array.isArray(record.turns)) return false
  return true
}

export class DiskIndexStore implements ITurnIndexStore {
  private writeSeq = 0

  constructor(
    private readonly rootDir: string,
    private readonly onWarning?: (message: string) => void,
  ) {}

  async loadAll(): Promise<readonly SessionIndexDocumentV1[]> {
    if (!existsSync(this.rootDir)) return []
    const entries = await readdir(this.rootDir, { withFileTypes: true })
    const docs: SessionIndexDocumentV1[] = []

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const fullPath = path.join(this.rootDir, entry.name)
      const parsed = await this.readOneOrQuarantine(fullPath)
      if (parsed) docs.push(parsed)
    }

    return docs
  }

  async saveSession(doc: SessionIndexDocumentV1): Promise<void> {
    await mkdir(this.rootDir, { recursive: true })
    this.writeSeq += 1
    const target = path.join(this.rootDir, fileNameForSession(doc.sessionId))
    const tempPath = `${target}.tmp-${process.pid}-${this.writeSeq}`
    const payload = JSON.stringify(doc)

    try {
      await writeFile(tempPath, payload, 'utf8')
      await rename(tempPath, target)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    const target = path.join(this.rootDir, fileNameForSession(sessionId))
    await rm(target, { force: true })
  }

  private async readOneOrQuarantine(fullPath: string): Promise<SessionIndexDocumentV1 | undefined> {
    try {
      const raw = await readFile(fullPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (isValidDocument(parsed)) return parsed
      await this.quarantine(fullPath, 'invalid schema or unsupported version')
      return undefined
    } catch {
      await this.quarantine(fullPath, 'corrupt JSON')
      return undefined
    }
  }

  private async quarantine(fullPath: string, reason: string): Promise<void> {
    const quarantined = `${fullPath}.corrupt-${Date.now()}`
    await rename(fullPath, quarantined).catch(() => undefined)
    this.onWarning?.(`turn-changes-index-store: quarantined "${fullPath}" (${reason})`)
  }
}
