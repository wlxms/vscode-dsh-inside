import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DSH_TURN_CHANGES_ROUTES, type TurnChangesDiffResponse, type TurnChangesListResponse } from '@vscode-dsh-inside/protocol'
import { composeTurnChanges } from '../src/composition.js'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()
    if (fn) await fn()
  }
})

function sendRaw(params: {
  readonly port: number
  readonly method: string
  readonly path: string
  readonly headers?: Record<string, string>
  readonly body?: string
}): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: params.port,
      method: params.method,
      path: params.path,
      headers: params.headers,
    }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    if (params.body) req.write(params.body)
    req.end()
  })
}

describe('dsh-turn-changes HTTP routes and loopback guard', () => {
  it('serves list/diff/accept/reject routes on loopback and rejects non-loopback or cross-site requests with 403', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'dsh-tc-routes-ws-'))
    const blobDir = await mkdtemp(path.join(tmpdir(), 'dsh-tc-routes-blobs-'))
    const fileA = path.join(root, 'a.ts')
    const fileB = path.join(root, 'b.ts')
    await writeFile(fileA, 'a-before', 'utf8')
    await writeFile(fileB, 'b-before', 'utf8')

    const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
    const composed = composeTurnChanges({
      config: { blobDir },
      registerRoute: (route) => {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    })

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const handler = routes.get(url.pathname)
      if (!handler) {
        res.writeHead(404)
        res.end('not found')
        return
      }
      void handler(req, res)
    })

    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    cleanups.push(async () => {
      composed.dispose()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await rm(root, { recursive: true, force: true })
      await rm(blobDir, { recursive: true, force: true })
    })

    await composed.ledger.captureTurnStart('s1', 1, root, await composed.snapshotter.snapshot(root))
    await writeFile(fileA, 'a-after', 'utf8')
    await writeFile(fileB, 'b-after', 'utf8')
    await composed.ledger.finalizeTurn('s1', 1, root, await composed.snapshotter.snapshot(root))

    const evilHost = await sendRaw({ port, method: 'GET', path: DSH_TURN_CHANGES_ROUTES.list, headers: { host: 'evil.example:3080' } })
    expect(evilHost.status).toBe(403)

    const crossSite = await sendRaw({
      port,
      method: 'GET',
      path: DSH_TURN_CHANGES_ROUTES.list,
      headers: { host: `127.0.0.1:${port}`, 'sec-fetch-site': 'cross-site' },
    })
    expect(crossSite.status).toBe(403)

    const listRes = await sendRaw({ port, method: 'GET', path: DSH_TURN_CHANGES_ROUTES.list, headers: { host: `127.0.0.1:${port}` } })
    expect(listRes.status).toBe(200)
    const listBody = JSON.parse(listRes.body) as TurnChangesListResponse
    expect(listBody.entries).toHaveLength(2)

    const diffRes = await sendRaw({
      port,
      method: 'GET',
      path: `${DSH_TURN_CHANGES_ROUTES.diff}?path=a.ts&sessionId=s1&turn=1`,
      headers: { host: `127.0.0.1:${port}` },
    })
    expect(diffRes.status).toBe(200)
    const diffBody = JSON.parse(diffRes.body) as TurnChangesDiffResponse
    expect(diffBody.before).toBe('a-before')
    expect(diffBody.after).toBe('a-after')

    const acceptRes = await sendRaw({
      port,
      method: 'POST',
      path: DSH_TURN_CHANGES_ROUTES.accept,
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'a.ts' }),
    })
    expect(acceptRes.status).toBe(200)

    const rejectAllRes = await sendRaw({
      port,
      method: 'POST',
      path: DSH_TURN_CHANGES_ROUTES.rejectAll,
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(rejectAllRes.status).toBe(200)
    expect(await readFile(fileA, 'utf8')).toBe('a-after')
    expect(await readFile(fileB, 'utf8')).toBe('b-before')
  })
})
