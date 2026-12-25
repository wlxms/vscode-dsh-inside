import { describe, expect, it } from 'vitest'
import { CargoTomlReader } from '../src/context/dependency-readers/cargo-toml-reader.js'
import { GoModReader } from '../src/context/dependency-readers/go-mod-reader.js'
import { PackageJsonReader } from '../src/context/dependency-readers/package-json-reader.js'
import { PyprojectReader } from '../src/context/dependency-readers/pyproject-reader.js'
import { ContextRegistry } from '../src/context/factories/context-registry.js'

function createRegistry(): ContextRegistry {
  const registry = new ContextRegistry()
  registry.registerReader(new PackageJsonReader())
  registry.registerReader(new CargoTomlReader())
  registry.registerReader(new PyprojectReader())
  registry.registerReader(new GoModReader())
  return registry
}

describe('Dependency readers', () => {
  it('parses package.json sections', () => {
    const registry = createRegistry()
    const items = registry.parseManifest('package.json', JSON.stringify({
      dependencies: { zod: '^3.24.0' },
      devDependencies: { vitest: '^3.2.0' },
    }))
    expect(items).toHaveLength(2)
    expect(items.map(item => `${item.name}@${item.version}`)).toEqual(['zod@^3.24.0', 'vitest@^3.2.0'])
  })

  it('parses Cargo.toml dependencies', () => {
    const registry = createRegistry()
    const items = registry.parseManifest('Cargo.toml', [
      '[dependencies]',
      'serde = "1.0"',
      'tokio = { version = "1.42", features = ["full"] }',
      '[dev-dependencies]',
      'insta = "1.40"',
    ].join('\n'))
    expect(items.map(item => `${item.ecosystem}:${item.name}@${item.version}`)).toEqual([
      'cargo:serde@1.0',
      'cargo:tokio@1.42',
      'cargo:insta@1.40',
    ])
  })

  it('parses pyproject.toml PEP 621 and Poetry dependencies', () => {
    const registry = createRegistry()
    const items = registry.parseManifest('pyproject.toml', [
      '[project]',
      'dependencies = [',
      '  "fastapi>=0.115",',
      '  "httpx[http2]>=0.27; python_version>=\'3.11\'"',
      ']',
      '[tool.poetry.dependencies]',
      'python = "^3.11"',
      'pydantic = "^2.9"',
    ].join('\n'))
    expect(items.map(item => `${item.name}:${item.version}`)).toEqual([
      'fastapi:>=0.115',
      'httpx[http2]:>=0.27',
      'pydantic:^2.9',
    ])
  })

  it('parses go.mod single and block require entries', () => {
    const registry = createRegistry()
    const items = registry.parseManifest('go.mod', [
      'require github.com/pkg/errors v0.9.1',
      'require (',
      '  golang.org/x/sync v0.8.0',
      '  github.com/davecgh/go-spew v1.1.1 // indirect',
      ')',
    ].join('\n'))
    expect(items.map(item => `${item.name}@${item.version}`)).toEqual([
      'github.com/pkg/errors@v0.9.1',
      'golang.org/x/sync@v0.8.0',
      'github.com/davecgh/go-spew@v1.1.1',
    ])
  })
})
