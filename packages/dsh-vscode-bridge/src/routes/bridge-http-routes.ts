import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  DSH_VSCODE_BRIDGE_PROTOCOL_VERSION,
  DSH_VSCODE_BRIDGE_ROUTES,
  type IBridgeBootPayload,
  type IBridgeHealthPayload,
} from '@vscode-dsh-inside/protocol'
import type { IBridgeAuth } from '../interfaces/bridge-auth.js'
import type { IDshHostFacade } from '../interfaces/dsh-host-facade.js'
import { BRIDGE_CAPABILITIES, BRIDGE_NAME } from '../models/bridge-config.js'

const MAX_API_BODY_BYTES = 64 * 1024 * 1024

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bytes.byteLength),
    'cache-control': 'no-store',
  })
  res.end(bytes)
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > MAX_API_BODY_BYTES) {
      throw new Error('bridge request body exceeds limit')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function buildOutgoingHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v !== 'string') continue
    if (k === 'host' || k === 'origin' || k === 'sec-fetch-site' || k === 'content-length' || k === 'accept-encoding') continue
    headers.set(k, v)
  }
  headers.set('accept-encoding', 'identity')
  return headers
}

async function writeFetchResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {}
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase()
    if (lower === 'transfer-encoding' || lower === 'content-encoding' || lower === 'content-length') return
    headers[key] = value
  })
  const body = Buffer.from(await response.arrayBuffer())
  headers['content-length'] = String(body.byteLength)
  res.writeHead(response.status, headers)
  res.end(body)
}

export function registerBridgeHttpRoutes(params: {
  readonly host: IDshHostFacade
  readonly auth: IBridgeAuth
  readonly proxyAllowPrefixes: readonly string[]
  readonly rpcAllowChannels?: readonly string[]
  readonly loopbackBaseUrl: string
}): () => void {
  const { host, auth, proxyAllowPrefixes, rpcAllowChannels = [], loopbackBaseUrl } = params
  const guard = (req: IncomingMessage, res: ServerResponse): boolean => {
    const decision = auth.authorizeHttp(req)
    if (decision.allowed) return true
    sendJson(res, decision.status, { error: decision.reason })
    return false
  }

  const disposers = [
    host.registerRoute({
      kind: 'exact',
      path: DSH_VSCODE_BRIDGE_ROUTES.health,
      handler(req, res) {
        if (!guard(req, res)) return
        const payload: IBridgeHealthPayload = {
          ok: true,
          protocolVersion: DSH_VSCODE_BRIDGE_PROTOCOL_VERSION,
          dshVersion: host.dshVersion,
          bridgeName: BRIDGE_NAME,
          capabilities: BRIDGE_CAPABILITIES,
        }
        sendJson(res, 200, payload)
      },
    }),
    host.registerRoute({
      kind: 'exact',
      path: DSH_VSCODE_BRIDGE_ROUTES.boot,
      async handler(req, res) {
        if (!guard(req, res)) return
        const indexHtml = await host.readFrontendIndex()
        const payload: IBridgeBootPayload = {
          protocolVersion: DSH_VSCODE_BRIDGE_PROTOCOL_VERSION,
          dshVersion: host.dshVersion,
          boot: host.getBootGraph(),
          recovery: host.recovery,
          indexHtml,
        }
        sendJson(res, 200, payload)
      },
    }),
    host.registerRoute({
      kind: 'exact',
      path: DSH_VSCODE_BRIDGE_ROUTES.bundle,
      async handler(req, res) {
        if (!guard(req, res)) return
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        const rawInput = reqUrl.searchParams.get('url') ?? (
          reqUrl.searchParams.get('path') ? `/plugins/${reqUrl.searchParams.get('path')}` : undefined
        )
        const normalized = rawInput
          ? `/${rawInput.replace(/^\.\//, '').replace(/^\/+/, '')}`
          : undefined
        if (!normalized || !normalized.startsWith('/plugins/')) {
          sendJson(res, 400, { error: 'expected plugins/ bundle url' })
          return
        }
        const request = new Request(`http://127.0.0.1${normalized}`, { method: 'GET' })
        const bundleResponse = await host.fetchBundle(request)

        if (bundleResponse.status === 404 && host.dispatchWebRoute) {
          const pathname = new URL(normalized, 'http://127.0.0.1').pathname
          const handled = await host.dispatchWebRoute(pathname, req, res, normalized)
          if (handled) return
        }

        await writeFetchResponse(res, bundleResponse)
      },
    }),
    host.registerRoute({
      kind: 'prefix',
      path: DSH_VSCODE_BRIDGE_ROUTES.api,
      async handler(req, res) {
        if (!guard(req, res)) return
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        const apiSuffix = reqUrl.pathname.slice(DSH_VSCODE_BRIDGE_ROUTES.api.length)
        const targetUrl = `http://127.0.0.1/api${apiSuffix}${reqUrl.search}`
        const method = req.method ?? 'GET'
        const body = method === 'GET' || method === 'HEAD' ? undefined : await readBodyBuffer(req)
        const outgoing = new Request(targetUrl, {
          method,
          headers: buildOutgoingHeaders(req),
          ...(body ? { body: new Uint8Array(body) } : {}),
        })
        await writeFetchResponse(res, await host.dispatchApi(outgoing))
      },
    }),
    host.registerRoute({
      kind: 'prefix',
      path: DSH_VSCODE_BRIDGE_ROUTES.proxy,
      async handler(req, res) {
        if (!guard(req, res)) return

        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
        const suffix = reqUrl.pathname.slice(DSH_VSCODE_BRIDGE_ROUTES.proxy.length) || '/'
        const isStaticAsset = proxyAllowPrefixes.some(prefix => suffix.startsWith(prefix))
        const rpcChannel = isStaticAsset
          ? undefined
          : rpcAllowChannels.find(channel => suffix === channel || suffix.startsWith(`${channel}/`))

        if (rpcChannel && host.dispatchWebRoute) {
          const handled = await host.dispatchWebRoute(rpcChannel, req, res, `${suffix}${reqUrl.search}`)
          if (handled) return
        }

        if (rpcChannel && host.dispatchChannel) {
          const method = req.method ?? 'GET'
          const body = method === 'GET' || method === 'HEAD' ? undefined : await readBodyBuffer(req)
          const outgoing = new Request(`http://127.0.0.1${suffix}${reqUrl.search}`, {
            method,
            headers: buildOutgoingHeaders(req),
            ...(body ? { body: new Uint8Array(body) } : {}),
          })
          await writeFetchResponse(res, await host.dispatchChannel(rpcChannel, outgoing))
          return
        }

        if (!isStaticAsset) {
          sendJson(res, 403, { error: `proxy path not in allowlist: ${suffix}` })
          return
        }

        const asset = await host.readFrontendAsset(suffix)
        if (asset) {
          res.writeHead(200, {
            'content-type': asset.contentType,
            'content-length': String(asset.body.byteLength),
          })
          res.end(asset.body)
          return
        }

        const matchedStaticPrefix = proxyAllowPrefixes.find(prefix => suffix.startsWith(prefix))
        if (matchedStaticPrefix && host.dispatchWebRoute) {
          const handled = await host.dispatchWebRoute(matchedStaticPrefix, req, res, `${suffix}${reqUrl.search}`)
          if (handled) return
        }

        const method = req.method ?? 'GET'
        const body = method === 'GET' || method === 'HEAD' ? undefined : await readBodyBuffer(req)
        const upstream = await fetch(`${loopbackBaseUrl.replace(/\/+$/, '')}${suffix}${reqUrl.search}`, {
          method,
          headers: buildOutgoingHeaders(req),
          ...(body ? { body: new Uint8Array(body) } : {}),
        })
        await writeFetchResponse(res, upstream)
      },
    }),
  ]

  return () => {
    for (const dispose of disposers) dispose()
  }
}
