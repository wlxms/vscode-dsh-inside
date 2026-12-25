import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'

const ROOT = process.cwd()
const PACKAGES_DIR = path.join(ROOT, 'packages')
const AUTHOR = 'vscode-dsh-inside'
const COMMENT_HEADER_RE = /^\[([a-zA-Z0-9_-]+)\s+(\d{4}-\d{2}-\d{2})(?:\s+([^\]]+))?\]\s+(.+)$/
const ALLOWED_COMMENT_KEYS = new Set(['waive', 'why'])
const ALLOWED_WHY = new Set(['data', 'serialization', 'plumbing'])

function collectTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'lib') continue
    if (entry.isDirectory()) {
      collectTsFiles(full, out)
      continue
    }
    if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full)
  }
  return out
}

function lineOf(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1
}

function checkTraceableComments(file, rel, sourceText, violations) {
  const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ES2022, true)
  const seen = new Set()

  function visitNode(node) {
    const ranges = [
      ...(ts.getLeadingCommentRanges(sourceText, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(sourceText, node.end) ?? []),
    ]
    for (const range of ranges) {
      const key = `${range.pos}:${range.end}`
      if (seen.has(key)) continue
      seen.add(key)
      const raw = sourceText.slice(range.pos, range.end).trim()
      const line = lineOf(sf, range.pos)
      if (!raw.startsWith('//')) {
        violations.push(`${rel}:${line} [PROFILE_STYLE_02] Block comment is disallowed; use traceable // [${AUTHOR} YYYY-MM-DD] reason`)
        continue
      }
      const body = raw.slice(2).trim()
      const match = COMMENT_HEADER_RE.exec(body)
      if (!match) {
        violations.push(`${rel}:${line} [PROFILE_STYLE_02] Untraceable comment: "${body.slice(0, 60)}"`)
        continue
      }
      if (match[1] !== AUTHOR) {
        violations.push(`${rel}:${line} [PROFILE_STYLE_02] Comment author "${match[1]}" must equal "${AUTHOR}"`)
      }
      const extras = match[3]
      if (!extras) continue
      const tokens = extras.trim().split(/\s+/)
      const keys = new Set()
      for (const token of tokens) {
        const eq = token.indexOf('=')
        if (eq <= 0) {
          violations.push(`${rel}:${line} [PROFILE_STYLE_02] Invalid comment header token "${token}"`)
          continue
        }
        const k = token.slice(0, eq)
        const v = token.slice(eq + 1)
        keys.add(k)
        if (!ALLOWED_COMMENT_KEYS.has(k)) {
          violations.push(`${rel}:${line} [PROFILE_STYLE_02] Unknown comment key "${k}"`)
        }
        if (k === 'why' && !ALLOWED_WHY.has(v)) {
          violations.push(`${rel}:${line} [PROFILE_STYLE_02] Invalid why value "${v}"`)
        }
      }
      if (keys.has('waive') && !keys.has('why')) {
        violations.push(`${rel}:${line} [PROFILE_STYLE_02] Comment with waive= must also specify why=`)
      }
    }
    ts.forEachChild(node, visitNode)
  }

  visitNode(sf)
}

function checkBlankLineGrouping(sf, rel, sourceText, violations) {
  function checkBlock(node, label) {
    const startLine = lineOf(sf, node.getStart(sf))
    const endLine = lineOf(sf, node.getEnd())
    if (endLine - startLine + 1 <= 20) return
    const lines = sourceText.split(/\r?\n/).slice(startLine, endLine - 1)
    const hasBlank = lines.some(line => line.trim() === '')
    if (!hasBlank) {
      violations.push(`${rel}:${startLine} [PROFILE_STYLE_03] ${label} spans ${endLine - startLine + 1} lines without a blank-line group separator`)
    }
  }

  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.body) checkBlock(node.body, `function ${node.name?.text ?? '<anon>'}`)
    if (ts.isMethodDeclaration(node) && node.body) checkBlock(node.body, `method ${node.name.getText(sf)}`)
    if (ts.isArrowFunction(node) && ts.isBlock(node.body)) checkBlock(node.body, 'arrow function')
    if (ts.isClassDeclaration(node)) checkBlock(node, `class ${node.name?.text ?? '<anon>'}`)
    ts.forEachChild(node, visit)
  }

  visit(sf)
}

function checkInterfacesDir(sf, rel, violations) {
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!stmt.importClause?.isTypeOnly) {
        violations.push(`${rel}:${lineOf(sf, stmt.pos)} [META_SURFACE_01] interfaces/ must use import type only`)
      }
      continue
    }
    if (ts.isInterfaceDeclaration(stmt)) continue
    if (ts.isEmptyStatement(stmt)) continue
    violations.push(`${rel}:${lineOf(sf, stmt.pos)} [META_DIR_CLASS_02] interfaces/ may only contain interface declarations`)
  }
}

function checkModelsDir(sf, rel, violations) {
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt)) {
      if (!stmt.importClause?.isTypeOnly) {
        violations.push(`${rel}:${lineOf(sf, stmt.pos)} [META_SURFACE_04] models/ must use import type only`)
      }
      continue
    }
    if (ts.isInterfaceDeclaration(stmt)) continue
    if (ts.isTypeAliasDeclaration(stmt)) continue
    if (ts.isVariableStatement(stmt)) {
      const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
      if (!isConst) {
        violations.push(`${rel}:${lineOf(sf, stmt.pos)} [META_DIR_CLASS_04] models/ allows only const data constants`)
      }
      for (const decl of stmt.declarationList.declarations) {
        if (decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) {
          violations.push(`${rel}:${lineOf(sf, decl.pos)} [META_DIR_CLASS_04] models/ may not contain functions`)
        }
      }
      continue
    }
    if (ts.isEmptyStatement(stmt)) continue
    violations.push(`${rel}:${lineOf(sf, stmt.pos)} [META_DIR_CLASS_04] models/ may only contain pure types, interfaces, and const data`)
  }
}

function main() {
  const files = collectTsFiles(PACKAGES_DIR)
  const violations = []
  let checkedCount = 0

  for (const file of files) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/')
    if (rel.includes('/tests/')) continue
    checkedCount += 1
    const sourceText = fs.readFileSync(file, 'utf8')
    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    const sf = ts.createSourceFile(file, sourceText, ts.ScriptTarget.ES2022, true, kind)

    checkTraceableComments(file, rel, sourceText, violations)
    checkBlankLineGrouping(sf, rel, sourceText, violations)
    if (rel.includes('/interfaces/')) checkInterfacesDir(sf, rel, violations)
    if (rel.includes('/models/')) checkModelsDir(sf, rel, violations)
  }

  if (checkedCount === 0) {
    console.error('PHICODING_TS=FAILED no source files found')
    process.exit(2)
  }

  if (violations.length > 0) {
    for (const v of violations) console.error(`RED ${v}`)
    console.error(`PHICODING_TS=FAILED files=${checkedCount} violations=${violations.length}`)
    process.exit(1)
  }

  console.log(`PHICODING_TS=OK files=${checkedCount} violations=0`)
}

main()
