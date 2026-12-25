import { describe, expect, it } from 'vitest'
import { FileChipCodec } from '../src/context/chip-codecs/file-chip-codec.js'
import { PackageJsonReader } from '../src/context/dependency-readers/package-json-reader.js'
import { ContextRegistry } from '../src/context/factories/context-registry.js'

describe('ContextRegistry duplicate rejection (A3)', () => {
  it('throws on duplicate chip codec kind instead of silently overwriting', () => {
    const registry = new ContextRegistry()
    registry.registerCodec(new FileChipCodec())
    expect(() => registry.registerCodec(new FileChipCodec())).toThrow(/duplicate chip codec/i)
  })

  it('throws on duplicate dependency reader ecosystem or manifest binding', () => {
    const registry = new ContextRegistry()
    registry.registerReader(new PackageJsonReader())
    expect(() => registry.registerReader(new PackageJsonReader())).toThrow(/duplicate dependency reader/i)

    expect(() => registry.registerReader({
      ecosystem: 'custom-npm',
      manifestNames: ['package.json'],
      parse: () => [],
    })).toThrow(/duplicate manifest binding/i)
  })

  it('allows re-registration only after explicit disposal', () => {
    const registry = new ContextRegistry()
    const dispose = registry.registerCodec(new FileChipCodec())
    dispose()
    expect(() => registry.registerCodec(new FileChipCodec())).not.toThrow()
  })

  it('throws loudly for unregistered chip kinds', () => {
    const registry = new ContextRegistry()
    expect(() => registry.serializeChip({ kind: 'file', path: 'src/a.ts' })).toThrow(/no codec registered/i)
  })
})
