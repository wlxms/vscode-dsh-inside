import type { IncomingMessage, ServerResponse } from 'node:http'
import { DSH_TURN_CHANGES_ROUTES } from '@vscode-dsh-inside/protocol'
import type { ICheckpointExecutor, ICheckpointPlanner } from '../interfaces/checkpoint.js'
import type { ITurnChangeLedger } from '../interfaces/turn-change-ledger.js'
import { MAX_TURN_CHANGES_BODY_BYTES } from '../models/turn-changes-config.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

type RouteHandle = {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly auth?: 'anonymous' | 'required' | 'deny'
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store',
  })
  res.end(bytes)
}

function checkLoopbackTrust(req: IncomingMessage): boolean {
  const rawHost = req.headers.host
  if (typeof rawHost !== 'string') return false
  let hostUrl: URL
  try {
    hostUrl = new URL(`http://${rawHost}`)
  } catch {
    return false
  }
  if (!LOOPBACK_HOSTS.has(hostUrl.hostname.toLowerCase())) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (typeof origin !== 'string') return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > MAX_TURN_CHANGES_BODY_BYTES) throw new Error('request body too large')
    chunks.push(buf)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

export function registerTurnChangesRoutes(
  registerRoute: (route: RouteHandle) => () => void,
  ledger: ITurnChangeLedger,
  checkpoints?: {
    readonly planner: ICheckpointPlanner
    readonly executor: ICheckpointExecutor
  },
): () => void {
  const guard = (req: IncomingMessage, res: ServerResponse): boolean => {
    if (checkLoopbackTrust(req)) return true
    sendJson(res, 403, { error: 'turn-changes: non-loopback or cross-site request rejected' })
    return false
  }

  const disposers = [
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.list,
      auth: 'anonymous',
      handler(req, res) {
        if (!guard(req, res)) return
        sendJson(res, 200, ledger.snapshot())
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.diff,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const relPath = url.searchParams.get('path') ?? ''
        if (relPath.length === 0) {
          sendJson(res, 400, { error: 'missing path' })
          return
        }
        const sessionId = url.searchParams.get('sessionId') ?? undefined
        const rawTurn = url.searchParams.get('turn')
        const turn = rawTurn !== null ? Number(rawTurn) : undefined
        const payload = await ledger.diffFor({
          path: relPath,
          sessionId,
          turn: turn !== undefined && Number.isInteger(turn) ? turn : undefined,
        })
        sendJson(res, 200, payload)
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.accept,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (typeof body.path !== 'string') {
          sendJson(res, 400, { error: 'missing path' })
          return
        }
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
        sendJson(res, 200, { ok: ledger.accept(body.path, sessionId), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.reject,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (typeof body.path !== 'string') {
          sendJson(res, 400, { error: 'missing path' })
          return
        }
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
        sendJson(res, 200, { ok: await ledger.reject(body.path, sessionId), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.acceptAll,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
        sendJson(res, 200, { count: ledger.acceptAll(sessionId), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.rejectAll,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
        sendJson(res, 200, { count: await ledger.rejectAll(sessionId), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.acceptTurn,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (typeof body.sessionId !== 'string' || typeof body.turn !== 'number') {
          sendJson(res, 400, { error: 'expected sessionId and turn' })
          return
        }
        sendJson(res, 200, { count: ledger.acceptTurn(body.sessionId, body.turn), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.revertTurn,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (typeof body.sessionId !== 'string' || typeof body.turn !== 'number') {
          sendJson(res, 400, { error: 'expected sessionId and turn' })
          return
        }
        sendJson(res, 200, { count: await ledger.revertTurn(body.sessionId, body.turn), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.acceptTurnFile,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (typeof body.sessionId !== 'string' || typeof body.turn !== 'number' || typeof body.path !== 'string') {
          sendJson(res, 400, { error: 'expected sessionId, turn, and path' })
          return
        }
        sendJson(res, 200, { ok: ledger.acceptFileInTurn(body.sessionId, body.turn, body.path), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.revertTurnFile,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (typeof body.sessionId !== 'string' || typeof body.turn !== 'number' || typeof body.path !== 'string') {
          sendJson(res, 400, { error: 'expected sessionId, turn, and path' })
          return
        }
        sendJson(res, 200, { ok: await ledger.revertFileInTurn(body.sessionId, body.turn, body.path), ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.checkpointPreview,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        if (!checkpoints) {
          sendJson(res, 503, { error: 'checkpoints not configured' })
          return
        }
        const body = await readJsonBody(req)
        if (typeof body.sessionId !== 'string' || typeof body.targetTurn !== 'number' || !Number.isInteger(body.targetTurn)) {
          sendJson(res, 400, { error: 'expected sessionId and integer targetTurn' })
          return
        }
        sendJson(res, 200, await checkpoints.planner.plan(body.sessionId, body.targetTurn))
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.rollbackToTurn,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        if (!checkpoints) {
          sendJson(res, 503, { error: 'checkpoints not configured' })
          return
        }
        const body = await readJsonBody(req)
        if (typeof body.sessionId !== 'string' || typeof body.targetTurn !== 'number' || !Number.isInteger(body.targetTurn)) {
          sendJson(res, 400, { error: 'expected sessionId and integer targetTurn' })
          return
        }

        const skipConflictPaths = Array.isArray(body.skipConflictPaths)
          ? body.skipConflictPaths.filter((item): item is string => typeof item === 'string')
          : undefined
        const result = await checkpoints.executor.rollbackToTurn({
          sessionId: body.sessionId,
          targetTurn: body.targetTurn,
          overwriteConflicts: typeof body.overwriteConflicts === 'boolean' ? body.overwriteConflicts : undefined,
          skipConflictPaths,
          revertAccepted: typeof body.revertAccepted === 'boolean' ? body.revertAccepted : undefined,
          rewindContext: typeof body.rewindContext === 'boolean' ? body.rewindContext : undefined,
          keepFiles: typeof body.keepFiles === 'boolean' ? body.keepFiles : undefined,
        })
        sendJson(res, 200, result)
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.undoRollback,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        if (!checkpoints) {
          sendJson(res, 503, { error: 'checkpoints not configured' })
          return
        }
        const body = await readJsonBody(req)
        if (typeof body.sessionId !== 'string') {
          sendJson(res, 400, { error: 'expected sessionId' })
          return
        }
        const result = await checkpoints.executor.undoRollback({
          sessionId: body.sessionId,
          rollbackId: typeof body.rollbackId === 'string' ? body.rollbackId : undefined,
        })
        sendJson(res, 200, result)
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.inheritFork,
      auth: 'anonymous',
      async handler(req, res) {
        if (!guard(req, res)) return
        const body = await readJsonBody(req)
        if (typeof body.childSessionId !== 'string' || typeof body.parentSessionId !== 'string') {
          sendJson(res, 400, { error: 'expected childSessionId and parentSessionId' })
          return
        }
        const upToTurn = typeof body.upToTurn === 'number' && Number.isInteger(body.upToTurn)
          ? body.upToTurn
          : undefined
        const inheritedTurns = await ledger.inheritFromParent(body.childSessionId, body.parentSessionId, upToTurn)
        sendJson(res, 200, { ok: true, inheritedTurns, ...ledger.snapshot() })
      },
    }),
    registerRoute({
      kind: 'exact',
      path: DSH_TURN_CHANGES_ROUTES.clearResolved,
      auth: 'anonymous',
      handler(req, res) {
        if (!guard(req, res)) return
        sendJson(res, 200, { count: ledger.clearResolved(), ...ledger.snapshot() })
      },
    }),
  ]

  return () => {
    for (const dispose of disposers) dispose()
  }
}
