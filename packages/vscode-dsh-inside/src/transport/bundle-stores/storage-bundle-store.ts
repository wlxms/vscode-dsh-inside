import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { IBundleStore } from '../interfaces/bundle-store.js'
import type { ITransportCarrier } from '../interfaces/transport-carrier.js'

function extractRevision(rawUrl: string): string {
  const parsed = new URL(rawUrl, 'http://127.0.0.1')
  return parsed.searchParams.get('rev') ?? 'unversioned'
}

function extensionForPath(rawUrl: string): string {
  const parsed = new URL(rawUrl, 'http://127.0.0.1')
  if (parsed.pathname.endsWith('.map')) return '.js.map'
  if (parsed.pathname.endsWith('.css')) return '.css'
  if (parsed.pathname.endsWith('.svg')) return '.svg'
  if (parsed.pathname.endsWith('.json')) return '.json'
  if (parsed.pathname.endsWith('.woff2')) return '.woff2'
  if (parsed.pathname.endsWith('.woff')) return '.woff'
  if (parsed.pathname.endsWith('.png')) return '.png'
  return '.js'
}

function cacheFilenameFor(rawUrl: string): string {
  const digest = createHash('sha256').update(rawUrl).digest('hex').slice(0, 24)
  const rev = extractRevision(rawUrl).replace(/[^a-zA-Z0-9._-]/g, '_')
  return `${rev}-${digest}${extensionForPath(rawUrl)}`
}

export class StorageBundleStore implements IBundleStore {
  private readonly fileByUrl = new Map<string, string>()

  constructor(
    private readonly cacheDir: string,
    private readonly carrier: ITransportCarrier,
  ) {}

  async resolveBundlePath(bundleUrl: string): Promise<string> {
    const existing = this.fileByUrl.get(bundleUrl)
    if (existing && existsSync(existing)) return existing

    const filePath = path.join(this.cacheDir, cacheFilenameFor(bundleUrl))
    if (existsSync(filePath)) {
      this.fileByUrl.set(bundleUrl, filePath)
      return filePath
    }

    const response = await this.carrier.fetchBundle(bundleUrl)
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`bundle-store: failed to fetch "${bundleUrl}" (HTTP ${response.status})`)
    }

    await mkdir(this.cacheDir, { recursive: true })
    await writeFile(filePath, response.body)
    this.fileByUrl.set(bundleUrl, filePath)
    return filePath
  }

  async resolveAssetPath(assetUrl: string): Promise<string> {
    const existing = this.fileByUrl.get(assetUrl)
    if (existing && existsSync(existing)) return existing

    const filePath = path.join(this.cacheDir, 'assets', cacheFilenameFor(assetUrl))
    if (existsSync(filePath)) {
      this.fileByUrl.set(assetUrl, filePath)
      return filePath
    }

    const response = await this.carrier.sendRequest({
      url: assetUrl,
      method: 'GET',
      headers: [],
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`bundle-store: failed to fetch asset "${assetUrl}" (HTTP ${response.status})`)
    }

    await mkdir(path.dirname(filePath), { recursive: true })
    await writeFile(filePath, response.body)
    this.fileByUrl.set(assetUrl, filePath)
    return filePath
  }

  invalidate(bundleId: string): void {
    for (const [key] of this.fileByUrl.entries()) {
      if (!key.includes(bundleId)) continue
      this.fileByUrl.delete(key)
    }
  }

  async clear(): Promise<void> {
    this.fileByUrl.clear()
    if (!existsSync(this.cacheDir)) return
    const items = await readdir(this.cacheDir)
    for (const item of items) {
      await rm(path.join(this.cacheDir, item), { recursive: true, force: true })
    }
  }
}
