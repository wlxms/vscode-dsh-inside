import { readFileSync } from 'node:fs'
import path from 'node:path'
import { Script } from 'node:vm'
import { describe, expect, it } from 'vitest'

describe('dsh-vscode-bridge client bundle (merged shell + openers)', () => {
  it('registers via window.__ModuleLoader__.load, hides workspace picker, and wires diff + coderef openers', async () => {
    const bundlePath = path.resolve(process.cwd(), 'packages/dsh-vscode-bridge/dist/client.js')
    const source = readFileSync(bundlePath, 'utf8')
    const registered: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }[] = []
    const openedDiffs: { path: string; sessionId?: string; turn?: number }[] = []
    const openedFiles: { path: string; line?: number; endLine?: number }[] = []
    const openedTerminals: string[] = []
    const injectedSlots: string[] = []
    const registeredComponents: { spec: Record<string, unknown>; component: () => unknown }[] = []
    const createdWorkspaces: string[] = []
    const startedSessions: string[] = []
    let registeredOpener: { openDiff(req: { path: string; sessionId?: string; turn?: number }): void } | undefined

    const contextWindow = {
      __ModuleLoader__: {
        load(entry: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
          registered.push(entry)
        },
      },
    }

    const injectedStyles: { id: string; textContent: string; remove: () => void }[] = []
    const fakeDocument = {
      documentElement: { dataset: {} as Record<string, string> },
      head: { appendChild: (el: { id: string; textContent: string; remove: () => void }) => { injectedStyles.push(el) } },
      getElementById: (id: string) => injectedStyles.find(el => el.id === id) ?? null,
      createElement: () => ({ id: '', textContent: '', remove: () => undefined }),
    }
    const fakeGlobal: Record<string, unknown> = {
      __DSH_VSCODE_BRIDGE__: {
        workspaceRoot: 'd:/demo/project',
        post: () => undefined,
        onMessage: () => () => undefined,
        openFile: (filePath: string, line?: number, endLine?: number) => {
          openedFiles.push({ path: filePath, line, endLine })
        },
        openTerminal: (command: string) => {
          openedTerminals.push(command)
        },
        resolveSymbols: async (queries: readonly string[]) => queries.map(q => ({ name: q, file: 'd:/demo/project/src/sym.ts', line: 7, kind: 'class' })),
        openDiff: (p: string, sessionId?: string, turn?: number) => { openedDiffs.push({ path: p, sessionId, turn }) },
        acceptChange: () => undefined,
        rejectChange: () => undefined,
        acceptAllChanges: () => undefined,
        rejectAllChanges: () => undefined,
        openFullWeb: () => undefined,
      },
    }

    const script = new Script(source)
    script.runInNewContext({ window: contextWindow, document: fakeDocument, globalThis: fakeGlobal })

    expect(registered).toHaveLength(1)
    expect(registered[0]?.id).toBe('@vscode-dsh-inside/dsh-vscode-bridge')
    const exportsObj = registered[0]!.factory(() => {
      throw new Error('unexpected external require')
    })
    expect(exportsObj.name).toBe('dsh-vscode-bridge-client')
    expect(typeof exportsObj.apply).toBe('function')

    let cleanup: (() => void) | undefined
    const apply = exportsObj.apply as (ctx: unknown) => void
    apply({
      slots: {
        inject(slotName: string, factory: () => () => void) {
          injectedSlots.push(slotName)
          return factory()
        },
        register(spec: Record<string, unknown>, component: () => unknown) {
          registeredComponents.push({ spec, component })
          return () => undefined
        },
      },
      workspaces: {
        async create(req: { readonly path: string }) {
          createdWorkspaces.push(req.path)
          return { workspaceId: 'ws-demo-1', path: req.path }
        },
      },
      sessions: {},
      uiWorkspace: {
        startSession(workspaceId: string) {
          startedSessions.push(workspaceId)
        },
      },
      get(serviceName: string) {
        if (serviceName !== 'turnChangesUi') return undefined
        return {
          setDiffOpener(opener: { openDiff(req: { path: string; sessionId?: string; turn?: number }): void }) {
            registeredOpener = opener
          },
        }
      },
      effect(factory: () => () => void) {
        cleanup = factory()
      },
    })

    expect(injectedSlots).toEqual(['conversation.hero.workspace'])
    expect(registeredComponents[0]?.spec.priority).toBe(-100)
    expect(registeredComponents[0]?.component()).toBeNull()
    expect(createdWorkspaces).toEqual(['d:/demo/project'])
    await new Promise(resolve => setImmediate(resolve))
    expect(startedSessions).toEqual(['ws-demo-1'])

    const compactStyle = injectedStyles.find(el => el.id === 'dsh-client-ui-vscode-shell-styles')
    expect(compactStyle?.textContent).not.toMatch(/\[data-slot="sidebar\.workspaces"\],/)
    expect(compactStyle?.textContent).toContain('.dshRestartNotice')
    expect(compactStyle?.textContent).toContain('padding: 0 !important;')
    expect(compactStyle?.textContent).toContain('aria-label="添加工作区"')
    expect(compactStyle?.textContent).toContain('[data-slot="conversation.hero.workspace"]')
    expect(compactStyle?.textContent).toContain('[data-rightbar-col]')
    expect(compactStyle?.textContent).toContain('grid-column: 2 / -1 !important;')

    const filterStyle = injectedStyles.find(el => el.id === 'dsh-client-ui-vscode-shell-workspace-filter')
    expect(filterStyle?.textContent).toContain('[data-row-key="workspace:ws-demo-1"]')
    expect(fakeDocument.documentElement.dataset.dshVscodeWorkspaceId).toBe('ws-demo-1')

    registeredOpener?.openDiff({ path: 'src/a.ts', sessionId: 's1', turn: 2 })
    expect(openedDiffs).toEqual([{ path: 'src/a.ts', sessionId: 's1', turn: 2 }])

    const coderefOpeners = fakeGlobal.__DSH_CODEREF_OPENERS__ as {
      openFile(filePath: string, line?: number, endLine?: number): void
      openTerminal(command: string): void
      resolveSymbols?(queries: readonly string[], cwd: string): Promise<readonly { name: string; file: string; line: number; kind?: string }[]>
    }
    coderefOpeners.openFile('src/greet.ts', 12, 18)
    coderefOpeners.openTerminal('pnpm test')
    expect(openedFiles).toEqual([{ path: 'src/greet.ts', line: 12, endLine: 18 }])
    expect(openedTerminals).toEqual(['pnpm test'])
    const resolvedSyms = await coderefOpeners.resolveSymbols?.(['MyWidget'], 'd:/demo/project')
    expect(resolvedSyms).toEqual([{ name: 'MyWidget', file: 'd:/demo/project/src/sym.ts', line: 7, kind: 'class' }])

    expect(fakeGlobal.__DSH_TURN_CHANGES_WORKSPACE_ROOT__).toBe('d:/demo/project')
    cleanup?.()
    expect(fakeGlobal.__DSH_CODEREF_OPENERS__).toBeUndefined()
    expect(fakeGlobal.__DSH_TURN_CHANGES_OPENER__).toBeUndefined()
    expect(fakeGlobal.__DSH_TURN_CHANGES_WORKSPACE_ROOT__).toBeUndefined()
  })

  it('restores lastSessionId when valid, falls back to latest non-blank session, and persists active switches', async () => {
    const bundlePath = path.resolve(process.cwd(), 'packages/dsh-vscode-bridge/dist/client.js')
    const source = readFileSync(bundlePath, 'utf8')

    async function runCase(opts: {
      readonly lastSessionId?: string
      readonly byId: Record<string, Record<string, unknown>>
      readonly sessionIds?: readonly string[]
    }) {
      const registered: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }[] = []
      const posted: unknown[] = []
      const opened: string[] = []
      const started: string[] = []
      const wsListeners = new Set<() => void>()
      const sessListeners = new Set<() => void>()
      let currentById = opts.byId

      const fakeDocument = {
        documentElement: { dataset: {} as Record<string, string> },
        head: { appendChild: () => undefined },
        getElementById: () => null,
        createElement: () => ({ id: '', textContent: '', remove: () => undefined }),
      }
      const fakeGlobal: Record<string, unknown> = {
        __DSH_VSCODE_BRIDGE__: {
          workspaceRoot: 'd:/demo/project',
          lastSessionId: opts.lastSessionId,
          post: (msg: unknown) => { posted.push(msg) },
          onMessage: () => () => undefined,
          openFile: () => undefined,
          openDiff: () => undefined,
          acceptChange: () => undefined,
          rejectChange: () => undefined,
          acceptAllChanges: () => undefined,
          rejectAllChanges: () => undefined,
          openFullWeb: () => undefined,
        },
      }
      const script = new Script(source)
      script.runInNewContext({
        window: { __ModuleLoader__: { load: (e: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) => registered.push(e) } },
        document: fakeDocument,
        globalThis: fakeGlobal,
        setTimeout,
        clearTimeout,
      })
      const exportsObj = registered[0]!.factory(() => { throw new Error('unexpected') })
      let cleanup: (() => void) | undefined
      ;(exportsObj.apply as (ctx: unknown) => void)({
        slots: { inject: (_s: string, f: () => () => void) => f(), register: () => () => undefined },
        workspaces: {
          list: {
            getSnapshot: () => ({
              phase: 'ready',
              items: [{ workspaceId: 'ws-1', path: 'd:\\demo\\project\\', sessionIds: opts.sessionIds ?? [] }],
            }),
            subscribe: (fn: () => void) => { wsListeners.add(fn); return () => wsListeners.delete(fn) },
          },
          create: async () => ({ workspaceId: 'ws-1' }),
        },
        sessions: {
          list: {
            getSnapshot: () => ({ phase: 'ready', byId: currentById }),
            subscribe: (fn: () => void) => { sessListeners.add(fn); return () => sessListeners.delete(fn) },
          },
        },
        uiWorkspace: {
          openSession: (id: string) => { opened.push(id) },
          startSession: (wsId: string) => { started.push(wsId) },
        },
        effect: (fn: () => () => void) => { cleanup = fn() },
      })
      await new Promise(resolve => setTimeout(resolve, 320))
      return {
        posted,
        opened,
        started,
        emitSessions(nextById: Record<string, Record<string, unknown>>) {
          currentById = nextById
          for (const fn of sessListeners) fn()
        },
        cleanup: () => cleanup?.(),
      }
    }

    const restored = await runCase({
      lastSessionId: 's-saved',
      sessionIds: ['s-saved', 's-newer'],
      byId: {
        's-saved': { sessionId: 's-saved', cwd: 'd:/demo/project', updatedAt: 100, blank: false, retainedBy: { mainView: 0 } },
        's-newer': { sessionId: 's-newer', cwd: 'd:/demo/project', updatedAt: 200, blank: false, retainedBy: { mainView: 0 } },
      },
    })
    expect(restored.opened).toEqual(['s-saved'])
    expect(restored.started).toEqual([])
    restored.emitSessions({
      's-saved': { sessionId: 's-saved', cwd: 'd:/demo/project', updatedAt: 100, blank: false, retainedBy: { mainView: 0 } },
      's-blank': { sessionId: 's-blank', cwd: 'd:/demo/project', updatedAt: 300, blank: true, retainedBy: { mainView: 1 } },
    })
    expect(restored.posted.filter(m => (m as { type?: string }).type === 'shell.activeSession')).toEqual([])
    restored.emitSessions({
      's-saved': { sessionId: 's-saved', cwd: 'd:/demo/project', updatedAt: 100, blank: false, retainedBy: { mainView: 0 } },
      's-newer': { sessionId: 's-newer', cwd: 'd:/demo/project', updatedAt: 250, blank: false, retainedBy: { mainView: 1 } },
    })
    expect(restored.posted).toContainEqual({ type: 'shell.activeSession', sessionId: 's-newer', workspaceRoot: 'd:/demo/project' })
    restored.cleanup()

    const fallback = await runCase({
      lastSessionId: 's-deleted',
      sessionIds: ['s-old', 's-latest', 's-empty'],
      byId: {
        's-old': { sessionId: 's-old', cwd: 'd:/demo/project', updatedAt: 100, blank: false },
        's-latest': { sessionId: 's-latest', cwd: 'd:/demo/project', updatedAt: 300, blank: false },
        's-sub': { sessionId: 's-sub', cwd: 'd:/demo/project', updatedAt: 999, blank: false, origin: 'subagent' },
        's-other': { sessionId: 's-other', cwd: 'd:/other/repo', updatedAt: 999, blank: false },
        's-empty': { sessionId: 's-empty', cwd: 'd:/demo/project', updatedAt: 800, blank: true },
      },
    })
    expect(fallback.opened).toEqual(['s-latest'])
    expect(fallback.started).toEqual([])
    fallback.cleanup()

    const fresh = await runCase({
      byId: {
        's-other': { sessionId: 's-other', cwd: 'd:/other/repo', updatedAt: 999, blank: false },
        's-empty': { sessionId: 's-empty', cwd: 'd:/demo/project', updatedAt: 800, blank: true },
      },
    })
    expect(fresh.opened).toEqual([])
    expect(fresh.started).toEqual(['ws-1'])
    fresh.cleanup()
  })
})
