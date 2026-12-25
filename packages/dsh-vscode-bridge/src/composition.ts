import { DSH_VSCODE_BRIDGE_ROUTES } from '@vscode-dsh-inside/protocol'
import { BridgeTokenAuth } from './auth/bridge-token-auth.js'
import { publishBridgeEndpoint } from './discovery/endpoint-descriptor.js'
import type { IDshHostFacade } from './interfaces/dsh-host-facade.js'
import {
  DEFAULT_PROXY_ALLOW_PREFIXES,
  DEFAULT_RPC_ALLOW_CHANNELS,
  type BridgeConfig,
} from './models/bridge-config.js'
import { registerBridgeHttpRoutes } from './routes/bridge-http-routes.js'
import { BridgeStreamMux } from './stream/bridge-stream-mux.js'

export function composeDshVscodeBridge(host: IDshHostFacade, config: BridgeConfig = {}): {
  readonly token: string
  readonly dispose: () => void
} {
  const loopbackBaseUrl = config.loopbackBaseUrl ?? `http://127.0.0.1:${host.port}`
  const auth = new BridgeTokenAuth(config.token, config.tokenFile)
  const mux = new BridgeStreamMux(host, auth)
  const disposeRoutes = registerBridgeHttpRoutes({
    host,
    auth,
    proxyAllowPrefixes: config.proxyAllowPrefixes ?? DEFAULT_PROXY_ALLOW_PREFIXES,
    rpcAllowChannels: config.rpcAllowChannels ?? DEFAULT_RPC_ALLOW_CHANNELS,
    loopbackBaseUrl,
  })
  const disposeUpgrade = host.registerUpgrade({
    path: DSH_VSCODE_BRIDGE_ROUTES.ws,
    handler: (req, socket, head) => { mux.handleUpgrade(req, socket, head) },
  })
  const disposeEndpoint = publishBridgeEndpoint({
    tokenFile: config.tokenFile,
    port: host.port,
    loopbackBaseUrl,
    dshVersion: host.dshVersion,
  })

  return {
    token: auth.token,
    dispose() {
      disposeEndpoint()
      disposeUpgrade()
      disposeRoutes()
      mux.dispose()
    },
  }
}
