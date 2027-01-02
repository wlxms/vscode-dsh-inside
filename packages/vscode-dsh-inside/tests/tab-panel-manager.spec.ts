import { describe, expect, it, vi } from 'vitest'

const { openExternal } = vi.hoisted(() => ({ openExternal: vi.fn(async () => true) }))

vi.mock('vscode', () => ({
  ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
  ViewColumn: { Active: -1 },
  Uri: {
    file: (p: string) => ({ fsPath: p }),
    parse: (raw: string) => ({ raw }),
  },
  env: { openExternal },
  window: {
    activeColorTheme: { kind: 2 },
    onDidChangeActiveColorTheme: () => ({ dispose: () => undefined }),
  },
}))

import { deriveTabPanelKey, deriveTabPanelTitle, parseExternalBrowserUrl, TabPanelManager } from '../src/views/tabs/tab-panel-manager.js'

describe('TabPanelManager key and title derivation', () => {
  it('derives stable dedupe keys and friendly titles for DSH sidebar targets', () => {
    const review = {
      action: 'resource' as const,
      sessionId: 's1',
      address: 'dsh-resource://changes-review/session/s1/12/3',
    }
    expect(deriveTabPanelKey(review)).toBe('res:s1|dsh-resource://changes-review/session/s1/12/3')
    expect(deriveTabPanelTitle(review)).toBe('DSH Review (T3)')

    const plan = {
      action: 'resource' as const,
      sessionId: 's1',
      address: 'dsh-resource://plan/session/s1/abc',
    }
    expect(deriveTabPanelTitle(plan)).toBe('DSH Plan')

    const custom = {
      action: 'tab' as const,
      sessionId: 's1',
      kind: 'browser',
    }
    expect(deriveTabPanelKey(custom)).toBe('tab:s1|browser')
    expect(deriveTabPanelTitle(custom)).toBe('DSH: browser')

    const named = {
      action: 'content' as const,
      sessionId: 's1',
      kind: 'subagent',
      title: 'Worker #1',
    }
    expect(deriveTabPanelTitle(named)).toBe('Worker #1')
  })

  it('opens external http(s) browser tabs via vscode.env.openExternal instead of blank iframe panel', async () => {
    openExternal.mockClear()
    const target = {
      action: 'tab' as const,
      sessionId: 's1',
      kind: 'browser',
      params: { url: 'https://lbjqnd425q.feishu.cn/wiki/FH123' },
    }
    expect(parseExternalBrowserUrl(target)).toBe('https://lbjqnd425q.feishu.cn/wiki/FH123')
    expect(parseExternalBrowserUrl({ ...target, params: { url: 'javascript:alert(1)' } })).toBeUndefined()
    expect(parseExternalBrowserUrl({ action: 'tab', kind: 'browser' })).toBeUndefined()

    const manager = new TabPanelManager(
      {} as never,
      {} as never,
      () => undefined,
      { fsPath: 'd:/cache' } as never,
      async () => undefined,
    )
    await manager.open(target)
    expect(openExternal).toHaveBeenCalledWith({ raw: 'https://lbjqnd425q.feishu.cn/wiki/FH123' })
    manager.dispose()
  })
})
