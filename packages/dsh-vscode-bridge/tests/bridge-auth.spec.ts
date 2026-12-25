import http from 'node:http'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { BridgeTokenAuth } from '../src/auth/bridge-token-auth.js'
import { DSH_VSCODE_BRIDGE_TOKEN_HEADER } from '@vscode-dsh-inside/protocol'

function fakeReq(headers: Record<string, string>, url = '/dsh-vscode-bridge/health'): IncomingMessage {
  return { headers, url } as unknown as IncomingMessage
}

describe('BridgeTokenAuth fences (A5)', () => {
  it('rejects missing or wrong bridge token with 401', () => {
    const auth = new BridgeTokenAuth('secret-token-123')
    const missing = auth.authorizeHttp(fakeReq({ host: '127.0.0.1:3080' }))
    expect(missing).toMatchObject({ allowed: false, status: 401 })

    const wrong = auth.authorizeHttp(fakeReq({
      host: '127.0.0.1:3080',
      [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'wrong-token',
    }))
    expect(wrong).toMatchObject({ allowed: false, status: 401 })
  })

  it('rejects non-loopback Host, cross-site marker, and mismatched Origin with 403', () => {
    const auth = new BridgeTokenAuth('secret-token-123')
    const remoteHost = auth.authorizeHttp(fakeReq({
      host: 'evil.example:3080',
      [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'secret-token-123',
    }))
    expect(remoteHost).toMatchObject({ allowed: false, status: 403 })

    const crossSite = auth.authorizeHttp(fakeReq({
      host: '127.0.0.1:3080',
      'sec-fetch-site': 'cross-site',
      [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'secret-token-123',
    }))
    expect(crossSite).toMatchObject({ allowed: false, status: 403 })

    const mismatchOrigin = auth.authorizeHttp(fakeReq({
      host: '127.0.0.1:3080',
      origin: 'http://other.local:9999',
      [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'secret-token-123',
    }))
    expect(mismatchOrigin).toMatchObject({ allowed: false, status: 403 })
  })

  it('accepts loopback HTTP with matching token and upgrade query token', () => {
    const auth = new BridgeTokenAuth('secret-token-123')
    expect(auth.authorizeHttp(fakeReq({
      host: '127.0.0.1:3080',
      [DSH_VSCODE_BRIDGE_TOKEN_HEADER]: 'secret-token-123',
    }))).toEqual({ allowed: true })

    expect(auth.authorizeUpgrade(fakeReq(
      { host: 'localhost:3080' },
      '/dsh-vscode-bridge/ws?token=secret-token-123',
    ))).toEqual({ allowed: true })

    expect(http.METHODS.includes('GET')).toBe(true)
  })
})
