import type { ChangeEntryRecord } from './changes.js'
import type { PromptChipData, SerializedPromptChip } from './chips.js'

export type VscodeThemeMode = 'dark' | 'light'

export type SidebarTabTarget = {
  readonly action: 'resource' | 'tab' | 'content'
  readonly sessionId?: string
  readonly address?: string
  readonly kind?: string
  readonly params?: unknown
  readonly content?: unknown
  readonly title?: string
}

export type WebviewToHostMessage =
  | {
      readonly type: 'dsh.fetch'
      readonly requestId: string
      readonly url: string
      readonly method: string
      readonly headers: readonly (readonly [string, string])[]
      readonly bodyBase64?: string
    }
  | {
      readonly type: 'dsh.fetch.abort'
      readonly requestId: string
    }
  | {
      readonly type: 'dsh.stream.open'
      readonly streamId: string
      readonly endpoint: string
      readonly payload: unknown
    }
  | {
      readonly type: 'dsh.stream.cancel'
      readonly streamId: string
    }
  | {
      readonly type: 'dsh.bundle.load'
      readonly requestId: string
      readonly url: string
    }
  | {
      readonly type: 'shell.ready'
    }
  | {
      readonly type: 'shell.reconnect'
    }
  | {
      readonly type: 'shell.openExternal'
      readonly url: string
    }
  | {
      readonly type: 'shell.openFile'
      readonly path: string
      readonly line?: number
      readonly endLine?: number
    }
  | {
      readonly type: 'shell.openTerminal'
      readonly command: string
    }
  | {
      readonly type: 'coderef.resolveSymbols'
      readonly requestId: string
      readonly queries: readonly string[]
      readonly cwd: string
    }
  | {
      readonly type: 'shell.dropItems'
      readonly uriList: readonly string[]
      readonly rawText?: string
    }
  | {
      readonly type: 'shell.openFullWeb'
    }
  | {
      readonly type: 'shell.installDsh'
    }
  | {
      readonly type: 'shell.openDiff'
      readonly path: string
      readonly sessionId?: string
      readonly turn?: number
    }
  | {
      readonly type: 'shell.openSidebarTab'
      readonly target: SidebarTabTarget
    }
  | {
      readonly type: 'shell.workspaceReady'
      readonly workspaceRoot: string
    }
  | {
      readonly type: 'shell.activeSession'
      readonly sessionId: string
      readonly workspaceRoot?: string
    }
  | {
      readonly type: 'shell.acceptChange'
      readonly path: string
    }
  | {
      readonly type: 'shell.rejectChange'
      readonly path: string
    }
  | {
      readonly type: 'shell.acceptAllChanges'
    }
  | {
      readonly type: 'shell.rejectAllChanges'
    }

export type HostToWebviewMessage =
  | {
      readonly type: 'dsh.fetch.response'
      readonly requestId: string
      readonly ok: true
      readonly status: number
      readonly headers: readonly (readonly [string, string])[]
      readonly bodyBase64: string
    }
  | {
      readonly type: 'dsh.fetch.response'
      readonly requestId: string
      readonly ok: false
      readonly message: string
    }
  | {
      readonly type: 'dsh.stream.item'
      readonly streamId: string
      readonly item: unknown
    }
  | {
      readonly type: 'dsh.stream.end'
      readonly streamId: string
    }
  | {
      readonly type: 'dsh.stream.error'
      readonly streamId: string
      readonly message: string
    }
  | {
      readonly type: 'dsh.bundle.loaded'
      readonly requestId: string
      readonly ok: true
      readonly scriptUri: string
    }
  | {
      readonly type: 'dsh.bundle.loaded'
      readonly requestId: string
      readonly ok: false
      readonly message: string
    }
  | {
      readonly type: 'shell.insertChips'
      readonly chips: readonly SerializedPromptChip[]
      readonly rawChips: readonly PromptChipData[]
    }
  | {
      readonly type: 'shell.theme'
      readonly mode: VscodeThemeMode
    }
  | {
      readonly type: 'shell.changes'
      readonly entries: readonly ChangeEntryRecord[]
    }
  | {
      readonly type: 'shell.bundleRebuilt'
      readonly id: string
      readonly rev: string
    }
  | {
      readonly type: 'shell.status'
      readonly connected: boolean
      readonly message?: string
    }
  | {
      readonly type: 'shell.openTabTarget'
      readonly target: SidebarTabTarget
    }
  | {
      readonly type: 'coderef.symbolsResult'
      readonly requestId: string
      readonly hits: readonly {
        readonly name: string
        readonly file: string
        readonly line: number
        readonly endLine?: number
        readonly kind?: string
      }[]
    }
