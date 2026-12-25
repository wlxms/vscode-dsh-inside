import type { MentionFormatResult } from '../models/mention.js'

export function normalizeMentionPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '')
}

export function formatFileMention(rawPath: string): MentionFormatResult {
  const normalized = normalizeMentionPath(rawPath)
  const needsQuotes = /[\s"()[\]]/.test(normalized)
  if (needsQuotes) {
    const escaped = normalized.replace(/"/g, '\\"')
    return { token: `@"${escaped}"`, quoted: true }
  }
  return { token: `@${normalized}`, quoted: false }
}

export function formatDirectoryMention(rawPath: string): MentionFormatResult {
  const normalized = normalizeMentionPath(rawPath).replace(/\/+$/, '')
  const withSlash = normalized.length === 0 ? './' : `${normalized}/`
  return formatFileMention(withSlash)
}

export function formatSessionMention(sessionId: string, label: string): string {
  const safeLabel = label.replace(/[[\]]/g, '').trim() || sessionId
  const encodedId = encodeURIComponent(sessionId)
  return `@[${safeLabel}](dsh-session:${encodedId})`
}
