import type { IBridgeHealthPayload } from '@vscode-dsh-inside/protocol'

export interface IHostProbe {
  probe(baseUrl: string, token: string): Promise<IBridgeHealthPayload | undefined>
}
