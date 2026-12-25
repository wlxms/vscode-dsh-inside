import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME,
  DSH_VSCODE_BRIDGE_TOKEN_FILENAME,
  type IBridgeHealthPayload,
} from '@vscode-dsh-inside/protocol'
import { LocalDshResolver } from '../src/transport/resolvers/local-dsh-resolver.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await rm(dir, { recursive: true, force: true })
  }
})

describe('LocalDshResolver auto-discovery and missing-dsh detection', () => {
  it('discovers and reuses a running DSH instance from endpoint.json and token file without explicit settings', async () => {
    const home = await mkdtemp(path.join(tmpdir(), 'dsh-resolver-home-'))
    const runtimeDir = await mkdtemp(path.join(tmpdir(), 'dsh-resolver-rt-'))
    tempDirs.push(home, runtimeDir)

    await writeFile(path.join(home, DSH_VSCODE_BRIDGE_TOKEN_FILENAME), 'secret-tok\n', 'utf8')
    await writeFile(path.join(home, DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME), JSON.stringify({
      protocolVersion: 1,
      baseUrl: 'http://127.0.0.1:19876',
      port: 19876,
      pid: process.pid,
      dshVersion: '0.3.0-rc.4',
      updatedAt: Date.now(),
    }), 'utf8')

    const seen: string[] = []
    const resolver = new LocalDshResolver({
      probe: {
        async probe(baseUrl, token): Promise<IBridgeHealthPayload | undefined> {
          seen.push(`${baseUrl}|${token}`)
          if (baseUrl === 'http://127.0.0.1:19876' && token === 'secret-tok') {
            return { ok: true, protocolVersion: 1, dshVersion: '0.3.0-rc.4' }
          }
          return undefined
        },
      },
      getSettings: () => ({ baseUrl: '', token: '', tokenFile: '', startCommand: '' }),
      managedRuntimeDir: runtimeDir,
      candidateHomes: [home],
      desktopExeCandidates: [],
    })

    const resolved = await resolver.resolve({ allowLaunch: false })
    expect(resolved).toEqual({
      status: 'ready',
      source: 'discovered',
      dshVersion: '0.3.0-rc.4',
      config: { baseUrl: 'http://127.0.0.1:19876', token: 'secret-tok' },
    })
    expect(seen).toContain('http://127.0.0.1:19876|secret-tok')
    resolver.dispose()
  })

  it('returns missing-dsh when no running bridge and no local DSH installation exist', async () => {
    const emptyHome = await mkdtemp(path.join(tmpdir(), 'dsh-resolver-empty-'))
    const runtimeDir = await mkdtemp(path.join(tmpdir(), 'dsh-resolver-empty-rt-'))
    tempDirs.push(emptyHome, runtimeDir)

    const resolver = new LocalDshResolver({
      probe: { probe: async () => undefined },
      getSettings: () => ({ baseUrl: '', token: '', tokenFile: '', startCommand: '' }),
      managedRuntimeDir: runtimeDir,
      candidateHomes: [emptyHome],
      desktopExeCandidates: [path.join(emptyHome, 'nonexistent', 'DSH Desktop.exe')],
    })

    const resolved = await resolver.resolve({ allowLaunch: true })
    expect(resolved.status).toBe('missing-dsh')
    resolver.dispose()
  })

  it('launches bundled DSH Desktop CLI in headless web mode with ELECTRON_RUN_AS_NODE=1 instead of popping a GUI window', async () => {
    const { mkdirSync, writeFileSync } = await import('node:fs')
    const home = await mkdtemp(path.join(tmpdir(), 'dsh-resolver-launch-'))
    const runtimeDir = await mkdtemp(path.join(tmpdir(), 'dsh-resolver-launch-rt-'))
    const desktopDir = path.join(home, 'desktop-app')
    const fakeExe = path.join(desktopDir, 'DSH Desktop.exe')
    const fakeAsar = path.join(desktopDir, 'resources', 'app.asar')
    tempDirs.push(home, runtimeDir)
    mkdirSync(path.dirname(fakeAsar), { recursive: true })
    writeFileSync(fakeExe, '', 'utf8')
    writeFileSync(fakeAsar, '', 'utf8')

    let capturedCmd: string | undefined
    let capturedArgs: readonly string[] = []
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const statuses: string[] = []
    let readyAfterLaunch = false

    const resolver = new LocalDshResolver({
      probe: {
        async probe(baseUrl, token): Promise<IBridgeHealthPayload | undefined> {
          if (readyAfterLaunch && baseUrl === 'http://127.0.0.1:24680' && token === 'headless-tok') {
            return { ok: true, protocolVersion: 1, dshVersion: '0.3.0-rc.4' }
          }
          return undefined
        },
      },
      getSettings: () => ({ baseUrl: '', token: '', tokenFile: '', startCommand: '' }),
      managedRuntimeDir: runtimeDir,
      candidateHomes: [home],
      desktopExeCandidates: [fakeExe],
      spawnHeadless(command, args, env) {
        capturedCmd = command
        capturedArgs = args
        capturedEnv = env
        readyAfterLaunch = true
        const rtHome = path.join(runtimeDir, 'dsh-home')
        mkdirSync(rtHome, { recursive: true })
        writeFileSync(path.join(rtHome, DSH_VSCODE_BRIDGE_TOKEN_FILENAME), 'headless-tok\n', 'utf8')
        writeFileSync(path.join(rtHome, DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME), JSON.stringify({
          protocolVersion: 1,
          baseUrl: 'http://127.0.0.1:24680',
          port: 24680,
          pid: process.pid,
          dshVersion: '0.3.0-rc.4',
          updatedAt: Date.now(),
        }), 'utf8')
      },
    })

    const resolved = await resolver.resolve({ allowLaunch: true, onStatus: msg => statuses.push(msg) })
    expect(capturedCmd).toBe(fakeExe)
    expect(capturedArgs[0]).toContain(path.join('app.asar', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))
    expect(capturedArgs).toContain('--profile')
    expect(capturedArgs).toContain('web')
    expect(capturedArgs).toContain('--no-open')
    expect(capturedEnv?.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(resolved.status).toBe('ready')
    expect(statuses.some(s => s.includes('无窗口'))).toBe(true)
    resolver.dispose()
  })
})
