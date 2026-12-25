import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME,
  DSH_VSCODE_BRIDGE_TOKEN_FILENAME,
  type IBridgeEndpointRecord,
} from '@vscode-dsh-inside/protocol'
import type { IHostProbe } from '../interfaces/host-probe.js'
import type { IDshHostResolver } from '../interfaces/host-resolver.js'
import type {
  BridgeConnectionConfig,
  ExplicitBridgeSettings,
  HostStatusListener,
  ResolvedDshState,
} from '../models/transport-config.js'

const PLUGIN_MANIFESTS = [
  { id: 'dsh-turn-changes', dir: 'dsh-turn-changes', entry: 'lib/index.js' },
  { id: 'dsh-vscode-bridge', dir: 'dsh-vscode-bridge', entry: 'lib/index.js' },
] as const

type ResolverDeps = {
  readonly probe: IHostProbe
  readonly getSettings: () => ExplicitBridgeSettings
  readonly managedRuntimeDir: string
  readonly candidateHomes?: readonly string[]
  readonly desktopExeCandidates?: readonly string[]
  readonly pluginRoots?: readonly string[]
  readonly spawnHeadless?: (command: string, args: readonly string[], env: NodeJS.ProcessEnv) => void
}

function resolveBundledDesktopDsh(desktopExe: string): { readonly exe: string; readonly binPath: string } | undefined {
  const resourcesDir = process.platform === 'darwin'
    ? path.join(path.dirname(desktopExe), '..', 'Resources')
    : path.join(path.dirname(desktopExe), 'resources')
  const asarPath = path.join(resourcesDir, 'app.asar')
  if (!existsSync(asarPath)) return undefined
  return {
    exe: desktopExe,
    binPath: path.join(asarPath, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function uniqueStrings(items: readonly (string | undefined)[]): readonly string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    const trimmed = item?.trim()
    if (!trimmed) continue
    const key = process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
    if (seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function defaultCandidateHomes(): readonly string[] {
  const appData = process.env.APPDATA
  return uniqueStrings([
    process.env.DSH_HOME,
    appData ? path.join(appData, 'dsh-desktop', 'harness') : undefined,
    path.join(homedir(), '.dsh'),
  ])
}

function defaultDesktopExeCandidates(): readonly string[] {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    const programFiles = process.env.ProgramFiles
    return uniqueStrings([
      localAppData ? path.join(localAppData, 'Programs', 'DSH Desktop', 'DSH Desktop.exe') : undefined,
      programFiles ? path.join(programFiles, 'DSH Desktop', 'DSH Desktop.exe') : undefined,
    ])
  }
  if (process.platform === 'darwin') {
    return ['/Applications/DSH Desktop.app/Contents/MacOS/DSH Desktop']
  }
  return []
}

function readTrimmedFile(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined
    const text = readFileSync(filePath, 'utf8').trim()
    return text.length > 0 ? text : undefined
  } catch {
    return undefined
  }
}

function readEndpointRecord(dshHome: string): IBridgeEndpointRecord | undefined {
  const text = readTrimmedFile(path.join(dshHome, DSH_VSCODE_BRIDGE_ENDPOINT_FILENAME))
  if (!text) return undefined
  try {
    const parsed = JSON.parse(text) as Partial<IBridgeEndpointRecord>
    if (typeof parsed.baseUrl !== 'string' || typeof parsed.port !== 'number') return undefined
    return parsed as IBridgeEndpointRecord
  } catch {
    return undefined
  }
}

function readLockPids(dshHome: string): readonly number[] {
  const pids = new Set<number>()
  for (const profile of ['desktop', 'web']) {
    const raw = readTrimmedFile(path.join(dshHome, 'profiles', profile, '.desktop-profile-use.lock'))
    if (!raw) continue
    const pid = Number(raw)
    if (Number.isInteger(pid) && pid > 0) pids.add(pid)
  }
  return [...pids]
}

function queryListeningPorts(pid: number): Promise<readonly number[]> {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const cmd = `Get-NetTCPConnection -State Listen -OwningProcess ${pid} -ErrorAction SilentlyContinue | Where-Object { $_.LocalAddress -eq '127.0.0.1' -or $_.LocalAddress -eq '::1' } | Select-Object -ExpandProperty LocalPort`
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        windowsHide: true,
        timeout: 3500,
      }, (err, stdout) => {
        if (err) {
          resolve([])
          return
        }
        const ports = String(stdout).split(/\r?\n/).map(line => Number(line.trim())).filter(n => Number.isInteger(n) && n > 0)
        resolve([...new Set(ports)])
      })
      return
    }

    execFile('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', String(pid)], {
      timeout: 3500,
    }, (err, stdout) => {
      if (err) {
        resolve([])
        return
      }
      const ports: number[] = []
      for (const match of String(stdout).matchAll(/:(\d+)\s+\(LISTEN\)/g)) {
        const port = Number(match[1])
        if (Number.isInteger(port) && port > 0) ports.push(port)
      }
      resolve([...new Set(ports)])
    })
  })
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function killChildTree(child: ChildProcess | undefined): void {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    return
  }
  child.kill('SIGTERM')
}

function findGlobalDshBin(): string | undefined {
  const tool = process.platform === 'win32' ? 'where.exe' : 'which'
  const result = spawnSync(tool, ['dsh'], { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) return undefined
  const first = String(result.stdout ?? '').split(/\r?\n/).map(s => s.trim()).find(Boolean)
  return first || undefined
}

function resolveToken(settings: ExplicitBridgeSettings, candidateTokenFile?: string): string {
  if (settings.token.trim().length > 0) return settings.token.trim()
  const envToken = process.env.DSH_VSCODE_BRIDGE_TOKEN?.trim()
  if (envToken) return envToken
  if (settings.tokenFile.trim().length > 0) {
    const explicitFileToken = readTrimmedFile(settings.tokenFile.trim())
    if (explicitFileToken) return explicitFileToken
  }
  if (candidateTokenFile) return readTrimmedFile(candidateTokenFile) ?? ''
  return ''
}

export class LocalDshResolver implements IDshHostResolver {
  private activeConfig: BridgeConnectionConfig = { baseUrl: 'http://127.0.0.1:3080', token: '' }
  private managedChild: ChildProcess | undefined
  private installing = false

  constructor(private readonly deps: ResolverDeps) {}

  current(): BridgeConnectionConfig {
    return this.activeConfig
  }

  async resolve(options: {
    readonly allowLaunch?: boolean
    readonly onStatus?: HostStatusListener
  } = {}): Promise<ResolvedDshState> {
    const settings = this.deps.getSettings()
    const explicitBase = settings.baseUrl.trim()

    options.onStatus?.('正在连接本机 DSH...')
    if (explicitBase.length > 0) {
      const configured = await this.tryConfigured(settings, explicitBase)
      if (configured) return configured
    }

    const discovered = await this.discoverRunning(settings)
    if (discovered) return discovered

    if (options.allowLaunch === false) {
      return { status: 'error', message: '未找到正在运行的 dsh-vscode-bridge' }
    }

    return this.launchIfInstalled(settings, options.onStatus)
  }

  async installAndStart(onStatus?: HostStatusListener): Promise<ResolvedDshState> {
    if (this.installing) {
      return { status: 'error', message: 'DSH 正在安装中，请稍候。' }
    }
    this.installing = true

    try {
      mkdirSync(this.deps.managedRuntimeDir, { recursive: true })
      const pkgPath = path.join(this.deps.managedRuntimeDir, 'package.json')
      if (!existsSync(pkgPath)) {
        writeFileSync(pkgPath, JSON.stringify({
          name: 'dsh-vscode-managed-runtime',
          private: true,
          version: '0.1.0',
        }, null, 2))
      }

      onStatus?.('正在安装 DeepSeek Harness 运行时（@deepseek-ai/dsh@latest）...')
      const exitCode = await this.runNpmInstall(onStatus)
      if (exitCode !== 0) {
        return { status: 'error', message: `安装 @deepseek-ai/dsh 失败（exit ${exitCode}）` }
      }

      const binPath = this.managedDshBin()
      if (!binPath) {
        return { status: 'error', message: '安装已完成，但未找到 @deepseek-ai/dsh 可执行入口。' }
      }

      return await this.launchNodeCli(binPath, onStatus)
    } finally {
      this.installing = false
    }
  }

  dispose(): void {
    killChildTree(this.managedChild)
    this.managedChild = undefined
  }

  private candidateHomes(): readonly string[] {
    return this.deps.candidateHomes ?? defaultCandidateHomes()
  }

  private desktopExe(): string | undefined {
    const candidates = this.deps.desktopExeCandidates ?? defaultDesktopExeCandidates()
    return candidates.find(candidate => existsSync(candidate))
  }

  private managedDshBin(): string | undefined {
    const binPath = path.join(this.deps.managedRuntimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    return existsSync(binPath) ? binPath : undefined
  }

  private async tryConfigured(settings: ExplicitBridgeSettings, baseUrl: string): Promise<ResolvedDshState | undefined> {
    const token = resolveToken(settings)
    if (token.length > 0) {
      const health = await this.deps.probe.probe(baseUrl, token)
      if (health) return this.remember({ baseUrl, token }, 'configured', health.dshVersion)
    }

    for (const home of this.candidateHomes()) {
      const fallbackToken = readTrimmedFile(path.join(home, DSH_VSCODE_BRIDGE_TOKEN_FILENAME))
      if (!fallbackToken) continue
      const health = await this.deps.probe.probe(baseUrl, fallbackToken)
      if (health) return this.remember({ baseUrl, token: fallbackToken }, 'configured', health.dshVersion)
    }

    return undefined
  }

  private async discoverRunning(settings: ExplicitBridgeSettings): Promise<ResolvedDshState | undefined> {
    for (const home of this.candidateHomes()) {
      const tokenPath = path.join(home, DSH_VSCODE_BRIDGE_TOKEN_FILENAME)
      const endpoint = readEndpointRecord(home)
      const token = resolveToken(settings, endpoint?.tokenFile ?? tokenPath)

      if (endpoint && token.length > 0) {
        const health = await this.deps.probe.probe(endpoint.baseUrl, token)
        if (health) return this.remember({ baseUrl: endpoint.baseUrl, token }, 'discovered', health.dshVersion)
      }

      if (token.length === 0) continue
      const pids = readLockPids(home)
      for (const pid of pids) {
        const ports = await queryListeningPorts(pid)
        for (const port of ports) {
          const baseUrl = `http://127.0.0.1:${port}`
          const health = await this.deps.probe.probe(baseUrl, token)
          if (health) return this.remember({ baseUrl, token }, 'discovered', health.dshVersion)
        }
      }

      const defaultProbe = await this.deps.probe.probe('http://127.0.0.1:3080', token)
      if (defaultProbe) return this.remember({ baseUrl: 'http://127.0.0.1:3080', token }, 'discovered', defaultProbe.dshVersion)
    }

    return undefined
  }

  private async launchIfInstalled(settings: ExplicitBridgeSettings, onStatus?: HostStatusListener): Promise<ResolvedDshState> {
    const startCmd = settings.startCommand.trim()
    if (startCmd.length > 0) {
      onStatus?.('正在后台启动 DSH...')
      const child = spawn(startCmd, {
        shell: true,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      })
      child.unref()
      return this.pollUntilReady(settings, 30000)
    }

    const managedBin = this.managedDshBin()
    if (managedBin) {
      return this.launchNodeCli(managedBin, onStatus)
    }

    const globalBin = findGlobalDshBin()
    if (globalBin) {
      return this.launchGlobalCli(globalBin, onStatus)
    }

    const hasStartingProcess = this.candidateHomes().some(home => readLockPids(home).some(isPidAlive))
    if (hasStartingProcess) {
      onStatus?.('检测到 DSH 正在启动，正在等待就绪...')
      return this.pollUntilReady(settings, 35000)
    }

    const desktopExe = this.desktopExe()
    if (desktopExe) {
      const bundled = resolveBundledDesktopDsh(desktopExe)
      if (bundled) {
        return this.spawnCliAndWait(bundled.exe, [bundled.binPath], onStatus, true)
      }
    }

    return {
      status: 'missing-dsh',
      message: '未检测到本地 DeepSeek Harness，点击下方按钮可一键安装并启动。',
    }
  }

  private buildPatchFile(runtimeHome: string, token: string): string | undefined {
    const candidates = uniqueStrings([
      ...(this.deps.pluginRoots ?? []),
      ...this.candidateHomes().map(home => path.join(home, 'profiles', 'desktop', 'node_modules', '@vscode-dsh-inside')),
    ])

    const resolved: { id: string; entryUrl: string }[] = []
    for (const plugin of PLUGIN_MANIFESTS) {
      let foundEntry: string | undefined
      for (const root of candidates) {
        const direct = path.join(root, plugin.dir, plugin.entry)
        if (existsSync(direct)) {
          foundEntry = direct
          break
        }
      }
      if (!foundEntry) return undefined
      resolved.push({ id: plugin.id, entryUrl: pathToFileURL(foundEntry).href })
    }

    mkdirSync(runtimeHome, { recursive: true })
    const tokenFile = path.join(runtimeHome, DSH_VSCODE_BRIDGE_TOKEN_FILENAME)
    const patchPath = path.join(runtimeHome, 'vscode-dsh-inside.patch.yml')
    const lines = ['- insert:']

    for (const item of resolved) {
      lines.push(`    - id: ${item.id}`)
      lines.push(`      name: ${JSON.stringify(item.entryUrl)}`)
      if (item.id === 'dsh-vscode-bridge') {
        lines.push('      config:')
        lines.push(`        token: ${JSON.stringify(token)}`)
        lines.push(`        tokenFile: ${JSON.stringify(tokenFile)}`)
      }
    }

    writeFileSync(patchPath, `${lines.join('\n')}\n`, 'utf8')
    return patchPath
  }

  private async launchNodeCli(binPath: string, onStatus?: HostStatusListener): Promise<ResolvedDshState> {
    return this.spawnCliAndWait(process.execPath, [binPath], onStatus, true)
  }

  private async launchGlobalCli(globalBin: string, onStatus?: HostStatusListener): Promise<ResolvedDshState> {
    const cmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(globalBin) ? 'cmd.exe' : globalBin
    const prefixArgs = cmd === 'cmd.exe' ? ['/d', '/s', '/c', globalBin] : []
    return this.spawnCliAndWait(cmd, prefixArgs, onStatus, false)
  }

  private async spawnCliAndWait(
    command: string,
    prefixArgs: readonly string[],
    onStatus?: HostStatusListener,
    runAsNode = false,
  ): Promise<ResolvedDshState> {
    const runtimeHome = path.join(this.deps.managedRuntimeDir, 'dsh-home')
    const token = randomBytes(24).toString('hex')
    const patchFile = this.buildPatchFile(runtimeHome, token)
    const args = [...prefixArgs, '--profile', 'web']

    if (patchFile) args.push('--patch', patchFile)
    args.push('--no-open', '--port', '0')

    onStatus?.('未检测到运行中的 DSH，正在后台无窗口启动 DSH Web 服务...')
    killChildTree(this.managedChild)

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DSH_HOME: runtimeHome,
      ...(runAsNode ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    }

    if (this.deps.spawnHeadless) {
      this.deps.spawnHeadless(command, args, env)
      const tokenFile = path.join(runtimeHome, DSH_VSCODE_BRIDGE_TOKEN_FILENAME)
      const deadline = Date.now() + 15000
      while (Date.now() < deadline) {
        const endpoint = readEndpointRecord(runtimeHome)
        const resolvedToken = readTrimmedFile(tokenFile) ?? token
        if (endpoint) {
          const health = await this.deps.probe.probe(endpoint.baseUrl, resolvedToken)
          if (health) return this.remember({ baseUrl: endpoint.baseUrl, token: resolvedToken }, 'launched', health.dshVersion)
        }
        await sleep(200)
      }
      return { status: 'error', message: '后台启动无窗口 DSH 超时。' }
    }

    const child = spawn(command, args, {
      cwd: this.deps.managedRuntimeDir,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    this.managedChild = child

    const baseUrl = await new Promise<string | undefined>((resolve) => {
      let logs = ''
      const timer = setTimeout(() => resolve(undefined), 45000)

      const inspect = (chunk: Buffer): void => {
        logs += chunk.toString('utf8')
        const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(logs)
        if (!match) return
        clearTimeout(timer)
        resolve(`http://127.0.0.1:${match[1]}`)
      }

      child.stdout?.on('data', inspect)
      child.stderr?.on('data', inspect)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve(undefined)
      })
    })

    if (!baseUrl) {
      return { status: 'error', message: '后台启动 DSH 超时或提前退出。' }
    }

    const tokenFile = path.join(runtimeHome, DSH_VSCODE_BRIDGE_TOKEN_FILENAME)
    const resolvedToken = readTrimmedFile(tokenFile) ?? token
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const health = await this.deps.probe.probe(baseUrl, resolvedToken)
      if (health) return this.remember({ baseUrl, token: resolvedToken }, 'launched', health.dshVersion)
      await sleep(400)
    }

    return { status: 'error', message: `DSH 已启动（${baseUrl}），但 dsh-vscode-bridge 未就绪。` }
  }

  private async pollUntilReady(settings: ExplicitBridgeSettings, timeoutMs: number): Promise<ResolvedDshState> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = await this.discoverRunning(settings)
      if (found?.status === 'ready') return { ...found, source: 'launched' }
      await sleep(1000)
    }
    return { status: 'error', message: '已尝试后台拉起 DSH，但等待桥接就绪超时。' }
  }

  private runNpmInstall(onStatus?: HostStatusListener): Promise<number> {
    return new Promise((resolve) => {
      const cmd = process.platform === 'win32' ? 'cmd.exe' : 'npm'
      const args = process.platform === 'win32'
        ? ['/d', '/s', '/c', 'npm.cmd', 'install', '--no-audit', '--no-fund', '@deepseek-ai/dsh@latest']
        : ['install', '--no-audit', '--no-fund', '@deepseek-ai/dsh@latest']

      const child = spawn(cmd, args, {
        cwd: this.deps.managedRuntimeDir,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })

      const forward = (chunk: Buffer): void => {
        const line = chunk.toString('utf8').split(/\r?\n/).map(s => s.trim()).filter(Boolean).pop()
        if (line) onStatus?.(`正在安装 DSH：${line.slice(0, 80)}`)
      }

      child.stdout?.on('data', forward)
      child.stderr?.on('data', forward)
      child.once('error', () => resolve(1))
      child.once('close', code => resolve(code ?? 1))
    })
  }

  private remember(
    config: BridgeConnectionConfig,
    source: 'configured' | 'discovered' | 'launched',
    dshVersion: string,
  ): ResolvedDshState {
    this.activeConfig = config
    return { status: 'ready', config, source, dshVersion }
  }
}
