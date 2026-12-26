import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import type { BridgeChangeSignal, ChangeEntryRecord } from '@vscode-dsh-inside/protocol'
import { composeDshVscodeBridge } from './composition.js'
import type { IDshHostFacade } from './interfaces/dsh-host-facade.js'
import type { BridgeConfig } from './models/bridge-config.js'

export const name = 'dsh-vscode-bridge'

export const inject = ['webServer', 'clientModules', 'connection', 'typertGateway']

const MIME_BY_EXT = new Map<string, string>([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.json', 'application/json'],
  ['.webmanifest', 'application/manifest+json'],
  ['.png', 'image/png'],
  ['.woff2', 'font/woff2'],
])

type MinimalCordisContext = {
  readonly webServer: {
    readonly port: number
    register(route: {
      kind: 'exact' | 'prefix'
      path: string
      auth?: 'anonymous' | 'required' | 'deny'
      handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
    }): () => void
    match?(pathname: string): {
      readonly kind: 'exact' | 'prefix'
      readonly path: string
      readonly auth?: 'anonymous' | 'required' | 'deny'
      readonly handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
    } | undefined
    registerUpgrade(route: {
      path: string
      auth?: 'anonymous' | 'required' | 'deny'
      handler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void
    }): () => void
    renderIndex?(html: string, peer: unknown): string
  }
  readonly clientModules: {
    graph(): unknown
    fetchBundle(request: Request): Promise<Response> | Response
    onRebuilt(listener: (id: string, rev: string) => void): () => void
  }
  readonly connection: {
    readonly browserPeer?: unknown
    createSharedFetchHandler(prefix: string): {
      fetch(request: Request, peer?: unknown): Promise<Response> | Response
    }
  }
  readonly typertGateway: {
    readonly wireStream: {
      open(
        endpoint: string,
        payload: unknown,
        uplink: AsyncIterable<unknown>,
        peer: unknown,
        signal: AbortSignal,
      ): Promise<AsyncIterable<unknown>> | AsyncIterable<unknown>
    }
  }
  on?(eventName: string, listener: (...args: unknown[]) => void): () => void
  effect(factory: () => () => void, label?: string): void
}

function createEmptyUplink(): AsyncIterable<never> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<never> {
      return {
        next: () => Promise.resolve({ done: true as const, value: undefined as never }),
      }
    },
  }
}

function defaultTokenFile(): string {
  const dshHome = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(dshHome, 'dsh-vscode-bridge.token')
}

function resolveDefaultFrontendDistDir(): string | undefined {
  const anchors = [process.argv[1], import.meta.url].filter((item): item is string => typeof item === 'string' && item.length > 0)
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor)
      const pkgPath = req.resolve('@deepseek-ai/dsh-web-frontend/package.json')
      const candidate = path.join(path.dirname(pkgPath), 'dist')
      if (existsSync(path.join(candidate, 'index.html'))) return candidate
    } catch {
      continue
    }
  }
  return undefined
}

function createFacadeFromContext(ctx: MinimalCordisContext, config: BridgeConfig): IDshHostFacade {
  const apiHandler = ctx.connection.createSharedFetchHandler('/api')
  const channelHandlers = new Map<string, { fetch(request: Request, peer?: unknown): Promise<Response> | Response }>()
  const peer = ctx.connection.browserPeer
  const distDir = config.frontendDistDir ?? resolveDefaultFrontendDistDir()

  return {
    dshVersion: config.dshVersion ?? '0.3.0-rc.4',
    port: ctx.webServer.port,
    registerRoute: route => ctx.webServer.register({ ...route, auth: 'anonymous' }),
    registerUpgrade: route => ctx.webServer.registerUpgrade({ ...route, auth: 'anonymous' }),
    getBootGraph: () => ctx.clientModules.graph(),
    fetchBundle: request => ctx.clientModules.fetchBundle(request),
    dispatchApi: request => apiHandler.fetch(request, peer),
    dispatchChannel(channel, request) {
      let handler = channelHandlers.get(channel)
      if (!handler) {
        handler = ctx.connection.createSharedFetchHandler(channel)
        channelHandlers.set(channel, handler)
      }
      return handler.fetch(request, peer)
    },
    async dispatchWebRoute(channel, req, res, rewrittenUrl) {
      const normalizedChannel = channel.replace(/\/+$/, '')
      const pathname = new URL(rewrittenUrl, 'http://127.0.0.1').pathname
      const route = ctx.webServer.match?.(pathname)
      if (!route) return false
      const routePath = route.path.replace(/\/+$/, '')
      const isPluginPrefix = normalizedChannel.startsWith('/plugins/')
        && route.kind === 'prefix'
        && routePath.startsWith('/plugins/')
        && routePath !== '/plugins'
        && normalizedChannel.startsWith(`${routePath}/`)
      if (routePath !== normalizedChannel && !isPluginPrefix) return false

      const prevUrl = req.url
      req.url = rewrittenUrl
      try {
        await route.handler(req, res, peer)
      } finally {
        req.url = prevUrl
      }
      return true
    },
    openStream: (endpoint, payload, signal) => ctx.typertGateway.wireStream.open(endpoint, payload, createEmptyUplink(), peer, signal),
    onBundleRebuilt: listener => ctx.clientModules.onRebuilt(listener),
    onChangeSignal(listener: (signal: BridgeChangeSignal) => void): () => void {
      if (!ctx.on) return () => {}
      const offFs = ctx.on('fs/observed', (rawPath: unknown) => {
        if (typeof rawPath !== 'string') return
        listener({ kind: 'file-changed', path: rawPath, action: 'modified', sourceTool: 'fs' })
      })
      const offTurnChanges = ctx.on('turn-changes/updated', (rawSnap: unknown) => {
        const snap = rawSnap as { readonly entries?: readonly ChangeEntryRecord[] } | undefined
        const entries = Array.isArray(snap?.entries) ? snap.entries : []
        const pendingCount = entries.filter(item => item.resolution === 'pending').length
        listener({ kind: 'turn-changes-updated', pendingCount, entries })
      })
      return () => {
        offTurnChanges()
        offFs()
      }
    },
    async readFrontendIndex(): Promise<string | undefined> {
      if (!distDir) return undefined
      const indexFile = path.join(distDir, 'index.html')
      if (!existsSync(indexFile)) return undefined
      const rawHtml = readFileSync(indexFile, 'utf8')
      if (ctx.webServer.renderIndex && peer !== undefined) {
        return ctx.webServer.renderIndex(rawHtml, peer)
      }
      return rawHtml
    },
    async readFrontendAsset(pathname: string) {
      if (!distDir) return undefined
      const resolvedRoot = path.resolve(distDir)
      const cleanPath = pathname.replace(/^\.\//, '/').replace(/^\/+/, '')
      const resolvedTarget = path.resolve(path.join(resolvedRoot, cleanPath))
      if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) return undefined
      if (!existsSync(resolvedTarget)) return undefined
      const ext = path.extname(resolvedTarget).toLowerCase()
      return {
        contentType: MIME_BY_EXT.get(ext) ?? 'application/octet-stream',
        body: new Uint8Array(readFileSync(resolvedTarget)),
      }
    },
  }
}

export function apply(ctx: MinimalCordisContext, config: BridgeConfig = {}): void {
  const facade = createFacadeFromContext(ctx, config)
  ctx.effect(() => {
    const composed = composeDshVscodeBridge(facade, {
      ...config,
      tokenFile: config.tokenFile ?? defaultTokenFile(),
    })
    return () => composed.dispose()
  }, 'dsh-vscode-bridge')
}

export { composeDshVscodeBridge } from './composition.js'
