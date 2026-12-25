export interface IBundleStore {
  resolveBundlePath(bundleUrl: string): Promise<string>
  resolveAssetPath(assetUrl: string): Promise<string>
  invalidate(bundleId: string): void
  clear(): Promise<void>
}
