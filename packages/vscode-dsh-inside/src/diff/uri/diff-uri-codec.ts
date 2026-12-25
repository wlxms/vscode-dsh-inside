import type { ParsedDiffUri } from '../models/diff-uri.js'

export function buildTurnDiffUriPath(
  side: 'before' | 'after',
  relPath: string,
  sessionId?: string,
  turn?: number,
): { readonly authority: string; readonly path: string } {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  if (sessionId && turn !== undefined) {
    return {
      authority: 'turn',
      path: `/${encodeURIComponent(sessionId)}/${turn}/${side}/${encodeURI(normalized)}`,
    }
  }
  return {
    authority: 'latest',
    path: `/${side}/${encodeURI(normalized)}`,
  }
}

export function parseTurnDiffUri(authority: string, uriPath: string): ParsedDiffUri | undefined {
  const parts = uriPath.replace(/^\/+/, '').split('/')
  if (authority === 'turn' && parts.length >= 4) {
    const sessionId = decodeURIComponent(parts[0] ?? '')
    const turn = Number(parts[1])
    const side = parts[2]
    if (!Number.isInteger(turn) || (side !== 'before' && side !== 'after')) return undefined
    return { sessionId, turn, side, path: decodeURI(parts.slice(3).join('/')) }
  }

  if (authority === 'latest' && parts.length >= 2) {
    const side = parts[0]
    if (side !== 'before' && side !== 'after') return undefined
    return { side, path: decodeURI(parts.slice(1).join('/')) }
  }

  return undefined
}
