import { composeVscodeShellClient } from './composition.js'

export const name = 'dsh-vscode-bridge-client'

export const inject = ['slots', 'workspaces', 'sessions', 'uiWorkspace']

type MinimalClientContext = {
  readonly slots: {
    inject(slotName: string, factory: () => () => void): () => void
    register(spec: Record<string, unknown>, component: unknown): () => void
  }
  readonly workspaces: {
    readonly list?: {
      getSnapshot(): {
        readonly phase?: string
        readonly items?: readonly {
          readonly workspaceId?: string
          readonly path?: string
          readonly sessionIds?: readonly string[]
        }[]
      }
      subscribe(listener: () => void): () => void
    }
    create?(request: { readonly path: string }): Promise<unknown>
  }
  readonly sessions: {
    readonly list?: {
      getSnapshot(): {
        readonly phase?: string
        readonly byId?: Readonly<Record<string, {
          readonly sessionId?: string
          readonly cwd?: string
          readonly updatedAt?: number | string
          readonly blank?: boolean
          readonly origin?: string
          readonly retainedBy?: { readonly mainView?: number }
        }>>
      }
      subscribe(listener: () => void): () => void
    }
  }
  readonly uiWorkspace: {
    openSession?(sessionId: string): void
    startSession?(workspaceId: string, options?: { readonly clearPreviousDraft?: boolean }): void
  }
  get?(serviceName: string): unknown
  effect(factory: () => () => void, label?: string): void
}

export function apply(ctx: MinimalClientContext): void {
  ctx.effect(() => composeVscodeShellClient({
    slots: ctx.slots,
    workspaces: ctx.workspaces,
    sessions: ctx.sessions,
    uiWorkspace: ctx.uiWorkspace,
    getService: ctx.get ? name => ctx.get?.(name) : undefined,
  }), 'dsh-vscode-bridge-client')
}
