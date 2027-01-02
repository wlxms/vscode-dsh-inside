import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import type { ChangeAction, ITurnBaselineFile } from '@vscode-dsh-inside/protocol'
import { composeTurnChanges } from './composition.js'
import type { TurnChangesConfig } from './models/turn-changes-config.js'
import { MAX_PROMPT_PREVIEW_CHARS, MAX_SNAPSHOT_FILE_BYTES } from './models/turn-changes-config.js'

export const name = 'dsh-turn-changes'

export const inject = ['webServer']

type MinimalSessionLike = {
  readonly id?: string
  readonly header?: {
    readonly cwd?: string
    readonly origin?: string
    readonly parentSession?: string
    readonly delegationDepth?: number
  }
  readonly surface?: {
    readonly nodes?: readonly number[]
  }
  eventAt?(seq: number): MinimalSessionEventLike | undefined
  append?(
    type: string,
    data: unknown,
    opts?: {
      readonly surfaceOp?: { readonly op: 'replace'; readonly startSeq: number; readonly endSeq: number }
      readonly sourceEventSeqs?: readonly number[]
    },
  ): unknown
}

type MinimalSessionEventLike = {
  readonly type?: string
  readonly seq?: number
  readonly data?: {
    readonly turn?: number
    readonly reason?: string
    readonly path?: string
    readonly content?: readonly { readonly type?: string; readonly text?: string }[]
  }
}

type MinimalToolExecLike = {
  readonly name?: string
  readonly host?: unknown
  readonly agent?: {
    readonly session?: MinimalSessionLike
  }
}

type MinimalFsLike = {
  processPath?(target: unknown): string
}

type MinimalCordisContext = {
  readonly webServer: {
    register(route: {
      kind: 'exact' | 'prefix'
      path: string
      auth?: 'anonymous' | 'required' | 'deny'
      handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
    }): () => void
  }
  get?(serviceName: string): unknown
  on?(eventName: string, listener: (...args: unknown[]) => unknown, options?: { readonly prepend?: boolean }): () => void
  emit?(eventName: string, ...args: unknown[]): void
  reflect?: {
    provide(key: string, value: unknown): void
  }
  effect(factory: () => () => void, label?: string): void
}

function eligibleCwd(session: MinimalSessionLike | undefined): string | undefined {
  const header = session?.header
  if (!header?.cwd) return undefined
  if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) return undefined
  return header.cwd
}

function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  try {
    if (existsSync(resolved)) return realpathSync.native(resolved)
    const parent = path.dirname(resolved)
    if (parent !== resolved && existsSync(parent)) {
      return path.join(realpathSync.native(parent), path.basename(resolved))
    }
  } catch {
    return resolved
  }
  return resolved
}

function resolveRelativeTarget(rootDir: string, absolutePath: string): string | undefined {
  const resolvedRoot = canonicalizePath(rootDir)
  const resolvedTarget = canonicalizePath(absolutePath)
  const rel = path.relative(resolvedRoot, resolvedTarget)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined
  return rel.replace(/\\/g, '/')
}

async function readBaselineFile(rootDir: string, relPath: string): Promise<ITurnBaselineFile | undefined> {
  const absolutePath = path.join(rootDir, relPath)
  if (!existsSync(absolutePath)) {
    return { path: relPath, absolutePath, existed: false, sha256: '' }
  }
  const info = await stat(absolutePath)
  if (!info.isFile() || info.size > MAX_SNAPSHOT_FILE_BYTES) return undefined
  const content = new Uint8Array(await readFile(absolutePath))
  const sha256 = createHash('sha256').update(content).digest('hex')
  return { path: relPath, absolutePath, existed: true, sha256, content }
}

function extractPromptPreview(event: MinimalSessionEventLike): string | undefined {
  const parts = event.data?.content
  if (!Array.isArray(parts)) return undefined
  const text = parts
    .filter(item => item && item.type === 'text' && typeof item.text === 'string')
    .map(item => item.text ?? '')
    .join('\n')
    .trim()
  if (text.length === 0) return undefined
  return text.length > MAX_PROMPT_PREVIEW_CHARS ? text.slice(0, MAX_PROMPT_PREVIEW_CHARS) : text
}

export function apply(ctx: MinimalCordisContext, config: TurnChangesConfig = {}): void {
  let queue: Promise<void> = Promise.resolve()
  const enqueue = (task: () => Promise<void>): void => {
    queue = queue.then(task).catch(() => undefined)
  }

  ctx.effect(() => {
    const liveSessions = new Map<string, MinimalSessionLike>()
    const resolveSession = (sessionId: string): MinimalSessionLike | undefined => {
      const cached = liveSessions.get(sessionId)
      if (cached) return cached
      const svc = ctx.get?.('sessions') as { get?(id: string): MinimalSessionLike | undefined } | undefined
      return typeof svc?.get === 'function' ? svc.get(sessionId) : undefined
    }

    const rewinder = {
      rewind(sessionId: string, startSeq: number, targetTurn: number, rollbackId: string) {
        const session = resolveSession(sessionId)
        const rawNodes = session?.surface?.nodes
        if (!session || !Array.isArray(rawNodes) || typeof session.append !== 'function') {
          return { rewound: false, note: 'live session handle unavailable for surface rewind' }
        }

        const nodes = [...rawNodes]
        let startIdx = nodes.findIndex(seq => seq >= startSeq)
        if (startIdx === -1) {
          return { rewound: false, note: 'no surface messages found at or after target turn' }
        }
        const firstNodeSeq = nodes[0]
        const firstEvent = typeof firstNodeSeq === 'number' ? session.eventAt?.(firstNodeSeq) : undefined
        if (startIdx === 0 && firstEvent?.type === 'system/message') {
          startIdx = 1
        }
        if (startIdx >= nodes.length) {
          return { rewound: false, note: 'target turn has no removable surface messages' }
        }

        const shadowed = nodes.slice(startIdx)
        const firstSeq = shadowed[0]
        const lastSeq = shadowed[shadowed.length - 1]
        if (firstSeq === undefined || lastSeq === undefined) {
          return { rewound: false, note: 'empty surface slice' }
        }

        try {
          session.append(
            'developer/message',
            {
              turn: Math.max(1, targetTurn),
              step: 1,
              message: {
                id: `rewind-${rollbackId}`,
                role: 'developer',
                source: { kind: 'turn-changes-rewind', targetTurn, rollbackId },
                content: [],
              },
            },
            {
              surfaceOp: { op: 'replace', startSeq: firstSeq, endSeq: lastSeq },
              sourceEventSeqs: shadowed,
            },
          )
          return { rewound: true }
        } catch (error) {
          return {
            rewound: false,
            note: error instanceof Error ? error.message : String(error),
          }
        }
      },
    }

    const composed = composeTurnChanges({
      config,
      registerRoute: route => ctx.webServer.register(route),
      onUpdated: (snapshot) => {
        ctx.emit?.('turn-changes/updated', snapshot)
      },
      rewinder,
    })
    ctx.reflect?.provide('turnChanges', composed.ledger)
    enqueue(() => composed.hydrate().then(() => undefined))

    const activeTurnBySession = new Map<string, number>()
    const touchedPathsByTurn = new Map<string, Set<string>>()
    const autoInheritedSessions = new Set<string>()
    const execMeta = new WeakMap<object, { readonly sessionId: string; readonly turn: number; readonly cwd: string }>()

    const recordIntent = async (target: unknown, actor: unknown, action: ChangeAction, sourceTool: string): Promise<void> => {
      if (!actor || typeof actor !== 'object') return
      const meta = execMeta.get(actor)
      if (!meta) return

      const fsSvc = ctx.get?.('fs') as MinimalFsLike | undefined
      let rawPath: string | undefined
      if (typeof fsSvc?.processPath === 'function') {
        try {
          rawPath = fsSvc.processPath(target)
        } catch {
          rawPath = typeof target === 'string' ? target : undefined
        }
      }
      if (!rawPath && typeof target === 'string') {
        rawPath = target
      }
      if (!rawPath) return
      const relPath = resolveRelativeTarget(meta.cwd, rawPath)
      if (!relPath) return

      const turnKey = `${meta.sessionId}#${meta.turn}`
      let touched = touchedPathsByTurn.get(turnKey)
      if (!touched) {
        touched = new Set<string>()
        touchedPathsByTurn.set(turnKey, touched)
      }
      touched.add(relPath)

      const baseline = await readBaselineFile(meta.cwd, relPath)
      if (baseline) {
        await composed.ledger.captureFileBefore(meta.sessionId, meta.turn, meta.cwd, baseline)
      }
      composed.ledger.recordSignal({
        kind: 'file-changed',
        sessionId: meta.sessionId,
        turn: meta.turn,
        path: relPath,
        action,
        sourceTool,
      }, meta.cwd)
    }

    const offPreExec = ctx.on?.('tools/pre-execute', async (rawExec: unknown, rawNext: unknown) => {
      const exec = rawExec as MinimalToolExecLike | undefined
      const session = exec?.agent?.session
      const sessionId = session?.id
      const cwd = exec?.host === undefined ? eligibleCwd(session) : undefined
      const turn = sessionId ? activeTurnBySession.get(sessionId) : undefined

      if (exec && sessionId && cwd && typeof turn === 'number') {
        execMeta.set(exec, { sessionId, turn, cwd })
      }
      return typeof rawNext === 'function' ? (rawNext as () => unknown)() : undefined
    })

    const offWriteIntent = ctx.on?.('fs/write-intent', async (target: unknown, actor: unknown, rawNext: unknown) => {
      await recordIntent(target, actor, 'modified', 'write')
      return typeof rawNext === 'function' ? (rawNext as () => unknown)() : undefined
    }, { prepend: true })

    const offEditIntent = ctx.on?.('fs/edit-intent', async (target: unknown, actor: unknown, rawNext: unknown) => {
      await recordIntent(target, actor, 'modified', 'edit')
      return typeof rawNext === 'function' ? (rawNext as () => unknown)() : undefined
    }, { prepend: true })

    const offDeleteIntent = ctx.on?.('fs/delete-intent', async (target: unknown, actor: unknown, rawNext: unknown) => {
      await recordIntent(target, actor, 'deleted', 'delete')
      return typeof rawNext === 'function' ? (rawNext as () => unknown)() : undefined
    }, { prepend: true })

    const offSessionEvent = ctx.on?.('session/event', (rawSession: unknown, rawEvent: unknown) => {
      const session = rawSession as MinimalSessionLike
      const event = rawEvent as MinimalSessionEventLike
      const cwd = eligibleCwd(session)
      const sessionId = session?.id
      if (sessionId && cwd) liveSessions.set(sessionId, session)
      if (!cwd || !sessionId) return

      const turn = typeof event?.data?.turn === 'number'
        ? event.data.turn
        : activeTurnBySession.get(sessionId)
      if (typeof turn !== 'number') return

      if (event.type === 'turn/start') {
        activeTurnBySession.set(sessionId, turn)
        const parentSessionId = session.header?.parentSession
        if (parentSessionId && parentSessionId !== sessionId && !autoInheritedSessions.has(sessionId)) {
          autoInheritedSessions.add(sessionId)
          enqueue(async () => {
            await composed.ledger.inheritFromParent(sessionId, parentSessionId, Math.max(0, turn - 1))
          })
        }
        if (typeof event.seq === 'number') {
          composed.ledger.recordTurnMetadata(sessionId, turn, cwd, { startSeq: event.seq })
        }
        return
      }

      if (event.type === 'user/message') {
        const promptPreview = extractPromptPreview(event)
        if (promptPreview) {
          composed.ledger.recordTurnMetadata(sessionId, turn, cwd, { promptPreview })
        }
        return
      }

      if (event.type === 'turn/end') {
        const turnKey = `${sessionId}#${turn}`
        const touched = touchedPathsByTurn.get(turnKey)
        touchedPathsByTurn.delete(turnKey)
        activeTurnBySession.delete(sessionId)
        if (typeof event.seq === 'number') {
          composed.ledger.recordTurnMetadata(sessionId, turn, cwd, { endSeq: event.seq })
        }
        enqueue(async () => {
          const files: ITurnBaselineFile[] = []
          if (touched) {
            for (const relPath of touched) {
              const current = await readBaselineFile(cwd, relPath)
              if (current && current.existed) files.push(current)
            }
          }
          await composed.ledger.finalizeTurn(sessionId, turn, cwd, files, { touchedOnly: true })
        })
      }
    })

    return () => {
      offDeleteIntent?.()
      offEditIntent?.()
      offWriteIntent?.()
      offPreExec?.()
      offSessionEvent?.()
      liveSessions.clear()
      void composed.flush()
      composed.dispose()
    }
  }, 'dsh-turn-changes')
}

export { composeTurnChanges } from './composition.js'
export type { ITurnChangeLedger } from './interfaces/turn-change-ledger.js'
