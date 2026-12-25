import type { SessionIndexDocumentV1 } from '../models/index-schema.js'

export interface ITurnIndexStore {
  loadAll(): Promise<readonly SessionIndexDocumentV1[]>
  saveSession(doc: SessionIndexDocumentV1): Promise<void>
  deleteSession(sessionId: string): Promise<void>
}
