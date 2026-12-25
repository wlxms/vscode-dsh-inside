export type LineDiffCounts = {
  readonly added: number
  readonly deleted: number
  readonly binary: boolean
}

const BINARY_PROBE_BYTES = 8192
const MAX_LCS_CELLS = 250_000

function isBinaryBytes(bytes: Uint8Array | undefined): boolean {
  if (!bytes || bytes.byteLength === 0) return false
  const limit = Math.min(bytes.byteLength, BINARY_PROBE_BYTES)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

function splitNormalizedLines(text: string): readonly string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  return trimmed.split('\n')
}

function lcsLength(a: readonly string[], aStart: number, aLen: number, b: readonly string[], bStart: number, bLen: number): number {
  const prev = new Int32Array(bLen + 1)
  const curr = new Int32Array(bLen + 1)

  for (let i = 0; i < aLen; i += 1) {
    const lineA = a[aStart + i] ?? ''
    for (let j = 0; j < bLen; j += 1) {
      if (lineA === (b[bStart + j] ?? '')) {
        curr[j + 1] = (prev[j] ?? 0) + 1
        continue
      }
      const up = prev[j + 1] ?? 0
      const left = curr[j] ?? 0
      curr[j + 1] = up >= left ? up : left
    }
    prev.set(curr)
    curr.fill(0)
  }

  return prev[bLen] ?? 0
}

function multisetDiff(a: readonly string[], aStart: number, aLen: number, b: readonly string[], bStart: number, bLen: number): { readonly added: number; readonly deleted: number } {
  const freq = new Map<string, number>()
  for (let i = 0; i < aLen; i += 1) {
    const line = a[aStart + i] ?? ''
    freq.set(line, (freq.get(line) ?? 0) + 1)
  }

  let matched = 0
  for (let j = 0; j < bLen; j += 1) {
    const line = b[bStart + j] ?? ''
    const count = freq.get(line) ?? 0
    if (count > 0) {
      freq.set(line, count - 1)
      matched += 1
    }
  }

  return { added: bLen - matched, deleted: aLen - matched }
}

export function countLineDiff(beforeBytes: Uint8Array | undefined, afterBytes: Uint8Array | undefined): LineDiffCounts {
  if (isBinaryBytes(beforeBytes) || isBinaryBytes(afterBytes)) {
    return { added: 0, deleted: 0, binary: true }
  }

  const decoder = new TextDecoder('utf-8')
  const before = beforeBytes ? decoder.decode(beforeBytes) : ''
  const after = afterBytes ? decoder.decode(afterBytes) : ''
  if (before === after) return { added: 0, deleted: 0, binary: false }

  const a = splitNormalizedLines(before)
  const b = splitNormalizedLines(after)
  if (a.length === 0) return { added: b.length, deleted: 0, binary: false }
  if (b.length === 0) return { added: 0, deleted: a.length, binary: false }

  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start += 1
  }

  let aEnd = a.length
  let bEnd = b.length
  while (aEnd > start && bEnd > start && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd -= 1
    bEnd -= 1
  }

  const aLen = aEnd - start
  const bLen = bEnd - start
  if (aLen === 0 || bLen === 0) return { added: bLen, deleted: aLen, binary: false }

  if (aLen * bLen <= MAX_LCS_CELLS) {
    const common = lcsLength(a, start, aLen, b, start, bLen)
    return { added: bLen - common, deleted: aLen - common, binary: false }
  }

  const approx = multisetDiff(a, start, aLen, b, start, bLen)
  return { added: approx.added, deleted: approx.deleted, binary: false }
}
