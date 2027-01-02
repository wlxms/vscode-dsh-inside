import type { SidebarTabTarget } from '@vscode-dsh-inside/protocol'
import { describe, expect, it } from 'vitest'
import { installSidebarRightInterceptor, type SidebarRightLike } from '../src/client/layout/sidebar-tab-router.js'

function createFakeSidebarRight() {
  const origCalls: string[] = []
  const mountedValue = { current: 'sess-1' as string | undefined }
  const sr: SidebarRightLike = {
    mounted: {
      getSnapshot: () => mountedValue.current,
      subscribe: () => () => undefined,
    },
    openResource(address, options) {
      origCalls.push(`resource:${address}:${JSON.stringify(options?.params ?? null)}`)
    },
    openResourceIn(sessionId, address, options) {
      origCalls.push(`resourceIn:${sessionId}:${address}:${JSON.stringify(options?.params ?? null)}`)
    },
    openTab(kind, options) {
      origCalls.push(`tab:${kind}:${JSON.stringify(options?.params ?? null)}`)
    },
    openTabIn(sessionId, kind, options) {
      origCalls.push(`tabIn:${sessionId}:${kind}:${JSON.stringify(options?.params ?? null)}`)
    },
    openTabFromTarget(kind, target) {
      origCalls.push(`tabFromTarget:${target.sessionId ?? ''}:${kind}`)
    },
    openContent(kind) {
      origCalls.push(`content:${kind}`)
    },
    toggleExpanded() {
      origCalls.push('toggleExpanded')
    },
    enterFullscreen() {
      origCalls.push('fullscreen')
    },
  }
  return { sr, origCalls }
}

describe('sidebarRight VS Code tab interceptor', () => {
  it('forwards every open call out in sidebar mode and restores originals on dispose', () => {
    const { sr, origCalls } = createFakeSidebarRight()
    const forwarded: SidebarTabTarget[] = []
    const handle = installSidebarRightInterceptor(sr, target => forwarded.push(target), { isTabMode: false })

    sr.openResource?.('dsh-resource://plan/session/sess-1/p1', { params: { step: 2 } })
    sr.openResourceIn?.('sess-2', 'dsh-resource://changes-review/session/sess-2/9/2', { params: { index: 1 } })
    sr.openTab?.('terminal')
    sr.openTabIn?.('sess-3', 'browser', { params: { url: 'https://example.com' } })
    sr.openTabFromTarget?.('plan', { sessionId: 'sess-4' })
    sr.openContent?.('custom-preview', { id: 1 })
    sr.toggleExpanded?.()

    expect(origCalls).toEqual([])
    expect(forwarded).toEqual([
      { action: 'resource', address: 'dsh-resource://plan/session/sess-1/p1', sessionId: 'sess-1', params: { step: 2 } },
      { action: 'resource', address: 'dsh-resource://changes-review/session/sess-2/9/2', sessionId: 'sess-2', params: { index: 1 } },
      { action: 'tab', kind: 'terminal', sessionId: 'sess-1' },
      { action: 'tab', kind: 'browser', sessionId: 'sess-3', params: { url: 'https://example.com' } },
      { action: 'tab', kind: 'plan', sessionId: 'sess-4' },
      { action: 'content', kind: 'custom-preview', content: { id: 1 }, sessionId: 'sess-1' },
      { action: 'tab', kind: 'guide', sessionId: 'sess-1' },
    ])

    handle.dispose()
    sr.openTab?.('guide')
    expect(origCalls).toEqual(['tab:guide:null'])
  })

  it('opens target locally in tab mode while still forwarding plain files and terminals out', () => {
    const { sr, origCalls } = createFakeSidebarRight()
    const forwarded: SidebarTabTarget[] = []
    const handle = installSidebarRightInterceptor(sr, target => forwarded.push(target), { isTabMode: true })

    handle.openLocally({
      action: 'resource',
      sessionId: 'sess-1',
      address: 'dsh-resource://changes-review/session/sess-1/9/2',
      params: { index: 0 },
    })
    handle.openLocally({
      action: 'tab',
      sessionId: 'sess-1',
      kind: 'guide',
    })
    expect(origCalls).toEqual([
      'resourceIn:sess-1:dsh-resource://changes-review/session/sess-1/9/2:{"index":0}',
      'fullscreen',
      'tabIn:sess-1:guide:null',
      'fullscreen',
    ])

    sr.openResource?.('dsh-resource://file/session/sess-1/src/a.ts')
    sr.openTab?.('terminal')
    sr.openResource?.('dsh-resource://plan/session/sess-1/p2')

    expect(forwarded).toEqual([
      { action: 'resource', address: 'dsh-resource://file/session/sess-1/src/a.ts', sessionId: 'sess-1' },
      { action: 'tab', kind: 'terminal', sessionId: 'sess-1' },
    ])
    expect(origCalls).toContain('resource:dsh-resource://plan/session/sess-1/p2:null')
    handle.dispose()
  })

  it('intercepts capture-phase clicks on [data-sidebar-right-expand] in sidebar mode', () => {
    const { sr } = createFakeSidebarRight()
    const forwarded: SidebarTabTarget[] = []
    const listeners = new Map<string, (ev: Event) => void>()
    const origDocument = (globalThis as { document?: unknown }).document
    ;(globalThis as { document?: unknown }).document = {
      addEventListener(type: string, fn: (ev: Event) => void) {
        listeners.set(type, fn)
      },
      removeEventListener(type: string) {
        listeners.delete(type)
      },
    }

    try {
      const handle = installSidebarRightInterceptor(sr, target => forwarded.push(target), { isTabMode: false })
      let prevented = false
      let stopped = false
      let stoppedImmediate = false
      listeners.get('click')?.({
        target: {
          closest: (sel: string) => (sel === '[data-sidebar-right-expand]' ? {} : null),
        },
        preventDefault: () => { prevented = true },
        stopPropagation: () => { stopped = true },
        stopImmediatePropagation: () => { stoppedImmediate = true },
      } as unknown as Event)

      expect({ prevented, stopped, stoppedImmediate }).toEqual({ prevented: true, stopped: true, stoppedImmediate: true })
      expect(forwarded).toEqual([{ action: 'tab', kind: 'guide', sessionId: 'sess-1' }])
      handle.dispose()
      expect(listeners.has('click')).toBe(false)
    } finally {
      if (origDocument === undefined) delete (globalThis as { document?: unknown }).document
      if (origDocument !== undefined) (globalThis as { document?: unknown }).document = origDocument
    }
  })
})
