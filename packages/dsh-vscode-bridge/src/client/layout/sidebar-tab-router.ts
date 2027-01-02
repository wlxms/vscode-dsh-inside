import type { SidebarTabTarget } from '@vscode-dsh-inside/protocol'

export type SidebarRightLike = {
  readonly mounted?: {
    getSnapshot(): string | undefined
    subscribe(listener: () => void): () => void
  }
  openResource?(address: string, options?: { readonly params?: unknown; readonly [key: string]: unknown }): void
  openResourceIn?(sessionId: string, address: string, options?: { readonly params?: unknown; readonly [key: string]: unknown }): void
  openTab?(kind: string, options?: { readonly params?: unknown; readonly [key: string]: unknown }): void
  openTabIn?(sessionId: string, kind: string, options?: { readonly params?: unknown; readonly [key: string]: unknown }): void
  openTabFromTarget?(kind: string, target: { readonly sessionId?: string; readonly [key: string]: unknown }): void
  openContent?(kind: string, content: unknown, options?: { readonly [key: string]: unknown }): void
  toggleExpanded?(): void
  enterFullscreen?(): void
}

export type InterceptedSidebarHandle = {
  openLocally(target: SidebarTabTarget): void
  dispose(): void
}

function readMountedSessionId(sidebarRight: SidebarRightLike): string | undefined {
  try {
    return sidebarRight.mounted?.getSnapshot()
  } catch {
    return undefined
  }
}

function buildResourceTarget(
  address: string,
  sessionId: string | undefined,
  options?: { readonly params?: unknown },
): SidebarTabTarget {
  return {
    action: 'resource',
    address,
    ...(sessionId ? { sessionId } : {}),
    ...(options?.params !== undefined ? { params: options.params } : {}),
  }
}

function buildTabTarget(
  kind: string,
  sessionId: string | undefined,
  options?: { readonly params?: unknown },
): SidebarTabTarget {
  return {
    action: 'tab',
    kind,
    ...(sessionId ? { sessionId } : {}),
    ...(options?.params !== undefined ? { params: options.params } : {}),
  }
}

function buildContentTarget(
  kind: string,
  content: unknown,
  sessionId: string | undefined,
): SidebarTabTarget {
  return {
    action: 'content',
    kind,
    content,
    ...(sessionId ? { sessionId } : {}),
  }
}

export function installSidebarRightInterceptor(
  sidebarRight: SidebarRightLike,
  onOpenExternalTab: (target: SidebarTabTarget) => void,
  options: { readonly isTabMode: boolean },
): InterceptedSidebarHandle {
  const origOpenResource = sidebarRight.openResource?.bind(sidebarRight)
  const origOpenResourceIn = sidebarRight.openResourceIn?.bind(sidebarRight)
  const origOpenTab = sidebarRight.openTab?.bind(sidebarRight)
  const origOpenTabIn = sidebarRight.openTabIn?.bind(sidebarRight)
  const origOpenTabFromTarget = sidebarRight.openTabFromTarget?.bind(sidebarRight)
  const origOpenContent = sidebarRight.openContent?.bind(sidebarRight)
  const origToggleExpanded = sidebarRight.toggleExpanded?.bind(sidebarRight)
  let bypass = false

  const shouldForward = (target: SidebarTabTarget): boolean => {
    if (bypass) return false
    if (!options.isTabMode) return true
    if (target.action === 'resource' && target.address?.startsWith('dsh-resource://file/')) return true
    if (target.action === 'tab' && target.kind === 'terminal') return true
    return false
  }

  if (origOpenResource) {
    sidebarRight.openResource = (address, opts) => {
      const target = buildResourceTarget(address, readMountedSessionId(sidebarRight), opts)
      if (shouldForward(target)) {
        onOpenExternalTab(target)
        return
      }
      origOpenResource(address, opts)
    }
  }

  if (origOpenResourceIn) {
    sidebarRight.openResourceIn = (sessionId, address, opts) => {
      const target = buildResourceTarget(address, sessionId, opts)
      if (shouldForward(target)) {
        onOpenExternalTab(target)
        return
      }
      origOpenResourceIn(sessionId, address, opts)
    }
  }

  if (origOpenTab) {
    sidebarRight.openTab = (kind, opts) => {
      const target = buildTabTarget(kind, readMountedSessionId(sidebarRight), opts)
      if (shouldForward(target)) {
        onOpenExternalTab(target)
        return
      }
      origOpenTab(kind, opts)
    }
  }

  if (origOpenTabIn) {
    sidebarRight.openTabIn = (sessionId, kind, opts) => {
      const target = buildTabTarget(kind, sessionId, opts)
      if (shouldForward(target)) {
        onOpenExternalTab(target)
        return
      }
      origOpenTabIn(sessionId, kind, opts)
    }
  }

  if (origOpenTabFromTarget) {
    sidebarRight.openTabFromTarget = (kind, rawTarget) => {
      const target = buildTabTarget(kind, rawTarget?.sessionId ?? readMountedSessionId(sidebarRight))
      if (shouldForward(target)) {
        onOpenExternalTab(target)
        return
      }
      origOpenTabFromTarget(kind, rawTarget)
    }
  }

  if (origOpenContent) {
    sidebarRight.openContent = (kind, content, opts) => {
      const target = buildContentTarget(kind, content, readMountedSessionId(sidebarRight))
      if (shouldForward(target)) {
        onOpenExternalTab(target)
        return
      }
      origOpenContent(kind, content, opts)
    }
  }

  if (origToggleExpanded && !options.isTabMode) {
    sidebarRight.toggleExpanded = () => {
      if (bypass) {
        origToggleExpanded()
        return
      }
      onOpenExternalTab(buildTabTarget('guide', readMountedSessionId(sidebarRight)))
    }
  }

  let removeExpandClick: (() => void) | undefined
  if (!options.isTabMode && typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    const onExpandClick = (event: Event): void => {
      const target = event.target as { closest?: (selector: string) => unknown } | null
      if (!target || typeof target.closest !== 'function') return
      if (!target.closest('[data-sidebar-right-expand]')) return
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation?.()
      onOpenExternalTab(buildTabTarget('guide', readMountedSessionId(sidebarRight)))
    }
    document.addEventListener('click', onExpandClick, true)
    removeExpandClick = () => {
      document.removeEventListener('click', onExpandClick, true)
    }
  }

  return {
    openLocally(target) {
      bypass = true
      try {
        if (target.action === 'resource' && target.address) {
          const opts = target.params !== undefined ? { params: target.params } : undefined
          if (target.sessionId && origOpenResourceIn) {
            origOpenResourceIn(target.sessionId, target.address, opts)
            sidebarRight.enterFullscreen?.()
            return
          }
          origOpenResource?.(target.address, opts)
          sidebarRight.enterFullscreen?.()
          return
        }

        if (target.action === 'tab' && target.kind) {
          const opts = target.params !== undefined ? { params: target.params } : undefined
          if (target.sessionId && origOpenTabIn) {
            origOpenTabIn(target.sessionId, target.kind, opts)
            sidebarRight.enterFullscreen?.()
            return
          }
          origOpenTab?.(target.kind, opts)
          sidebarRight.enterFullscreen?.()
          return
        }

        if (target.action === 'content' && target.kind) {
          origOpenContent?.(target.kind, target.content)
          sidebarRight.enterFullscreen?.()
        }
      } finally {
        bypass = false
      }
    },
    dispose() {
      removeExpandClick?.()
      if (origOpenResource) sidebarRight.openResource = origOpenResource
      if (origOpenResourceIn) sidebarRight.openResourceIn = origOpenResourceIn
      if (origOpenTab) sidebarRight.openTab = origOpenTab
      if (origOpenTabIn) sidebarRight.openTabIn = origOpenTabIn
      if (origOpenTabFromTarget) sidebarRight.openTabFromTarget = origOpenTabFromTarget
      if (origOpenContent) sidebarRight.openContent = origOpenContent
      if (origToggleExpanded) sidebarRight.toggleExpanded = origToggleExpanded
    },
  }
}
