import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { IncomingMessage } from 'node:http'
import path from 'node:path'
import { DSH_VSCODE_BRIDGE_TOKEN_HEADER } from '@vscode-dsh-inside/protocol'
import type { IBridgeAuth } from '../interfaces/bridge-auth.js'
import type { BridgeAuthDecision } from '../models/bridge-config.js'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

function parseAuthority(rawHost: string): URL | undefined {
  try {
    return new URL(`http://${rawHost}`)
  } catch {
    return undefined
  }
}

function isLoopbackHost(rawHost: string | undefined): { ok: boolean; authority?: URL } {
  if (!rawHost) return { ok: false }
  const parsed = parseAuthority(rawHost)
  if (!parsed) return { ok: false }
  const hostname = parsed.hostname.toLowerCase()
  if (LOOPBACK_HOSTS.has(hostname)) return { ok: true, authority: parsed }
  return { ok: false }
}

function tokensEqual(expected: string, actual: string): boolean {
  const left = Buffer.from(expected, 'utf8')
  const right = Buffer.from(actual, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

function headerString(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()]
  if (typeof value === 'string') return value
  return undefined
}

export class BridgeTokenAuth implements IBridgeAuth {
  readonly token: string

  constructor(explicitToken?: string, tokenFile?: string) {
    const resolved = explicitToken?.trim() || process.env.DSH_VSCODE_BRIDGE_TOKEN?.trim() || randomBytes(32).toString('hex')
    this.token = resolved
    if (!tokenFile) return
    mkdirSync(path.dirname(tokenFile), { recursive: true })
    writeFileSync(tokenFile, `${resolved}\n`, { encoding: 'utf8', mode: 0o600 })
  }

  authorizeHttp(req: IncomingMessage): BridgeAuthDecision {
    const fence = this.checkHostAndOrigin(req)
    if (!fence.allowed) return fence
    const provided = headerString(req, DSH_VSCODE_BRIDGE_TOKEN_HEADER)
    if (!provided || !tokensEqual(this.token, provided)) {
      return { allowed: false, status: 401, reason: 'missing or invalid bridge token' }
    }
    return { allowed: true }
  }

  authorizeUpgrade(req: IncomingMessage): BridgeAuthDecision {
    const fence = this.checkHostAndOrigin(req)
    if (!fence.allowed) return fence
    const headerToken = headerString(req, DSH_VSCODE_BRIDGE_TOKEN_HEADER)
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const queryToken = parsedUrl.searchParams.get('token') ?? undefined
    const provided = headerToken ?? queryToken
    if (!provided || !tokensEqual(this.token, provided)) {
      return { allowed: false, status: 401, reason: 'missing or invalid bridge upgrade token' }
    }
    return { allowed: true }
  }

  private checkHostAndOrigin(req: IncomingMessage): BridgeAuthDecision {
    const hostCheck = isLoopbackHost(headerString(req, 'host'))
    if (!hostCheck.ok || !hostCheck.authority) {
      return { allowed: false, status: 403, reason: 'non-loopback Host rejected' }
    }

    if (headerString(req, 'sec-fetch-site') === 'cross-site') {
      return { allowed: false, status: 403, reason: 'cross-site request rejected' }
    }

    const origin = headerString(req, 'origin')
    if (!origin) return { allowed: true }
    const originUrl = parseAuthority(origin.replace(/^https?:\/\//i, ''))
    if (!originUrl || originUrl.host !== hostCheck.authority.host) {
      return { allowed: false, status: 403, reason: 'origin mismatch rejected' }
    }
    return { allowed: true }
  }
}
