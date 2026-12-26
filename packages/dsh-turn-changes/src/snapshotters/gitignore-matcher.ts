import { readFile } from 'node:fs/promises'
import path from 'node:path'

type CompiledRule = {
  readonly regex: RegExp
  readonly negated: boolean
  readonly dirOnly: boolean
  readonly anchored: boolean
}

export type GitignoreScope = {
  readonly baseDir: string
  readonly rules: readonly CompiledRule[]
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
}

function compileGlob(pattern: string): RegExp {
  let expr = '^'
  let index = 0

  while (index < pattern.length) {
    const ch = pattern[index] ?? ''

    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          expr += '(?:.*/)?'
          index += 3
          continue
        }
        expr += '.*'
        index += 2
        continue
      }
      expr += '[^/]*'
      index += 1
      continue
    }

    if (ch === '?') {
      expr += '[^/]'
      index += 1
      continue
    }

    if (ch === '[') {
      const close = pattern.indexOf(']', index + 1)
      if (close > index + 1) {
        const rawClass = pattern.slice(index + 1, close).replace(/^!/, '^')
        expr += `[${rawClass}]`
        index = close + 1
        continue
      }
    }

    expr += escapeRegexChar(ch)
    index += 1
  }

  return new RegExp(`${expr}$`)
}

function parseLine(rawLine: string): CompiledRule | undefined {
  let line = rawLine.replace(/\r$/, '')
  if (line.trim().length === 0) return undefined
  if (line.startsWith('#')) return undefined

  line = line.replace(/(?<!\\) +$/, '')
  if (line.length === 0) return undefined

  let negated = false
  if (line.startsWith('!')) {
    negated = true
    line = line.slice(1)
  }

  if (line.startsWith('\\#') || line.startsWith('\\!')) {
    line = line.slice(1)
  }

  let dirOnly = false
  if (line.endsWith('/')) {
    dirOnly = true
    line = line.replace(/\/+$/, '')
  }
  if (line.length === 0) return undefined

  const anchored = line.startsWith('/') || line.includes('/')
  const normalized = line.replace(/^\/+/, '').replace(/\/+/g, '/')
  return {
    regex: compileGlob(normalized),
    negated,
    dirOnly,
    anchored,
  }
}

export function parseGitignore(content: string, baseDir: string): GitignoreScope {
  const rules: CompiledRule[] = []
  for (const rawLine of content.split('\n')) {
    const parsed = parseLine(rawLine)
    if (parsed) rules.push(parsed)
  }
  return { baseDir, rules }
}

export async function loadGitignoreScope(dir: string): Promise<GitignoreScope | undefined> {
  const gitignorePath = path.join(dir, '.gitignore')
  try {
    const content = await readFile(gitignorePath, 'utf8')
    const scope = parseGitignore(content, dir)
    return scope.rules.length > 0 ? scope : undefined
  } catch {
    return undefined
  }
}

function matchesRule(rule: CompiledRule, relPosix: string, basename: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false
  if (rule.anchored) return rule.regex.test(relPosix)
  return rule.regex.test(basename)
}

export function isIgnoredByScopes(
  scopes: readonly GitignoreScope[],
  absolutePath: string,
  isDir: boolean,
): boolean {
  let ignored = false

  for (const scope of scopes) {
    const rel = path.relative(scope.baseDir, absolutePath).replace(/\\/g, '/')
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const basename = path.posix.basename(rel)

    for (const rule of scope.rules) {
      if (!matchesRule(rule, rel, basename, isDir)) continue
      ignored = !rule.negated
    }
  }

  return ignored
}
