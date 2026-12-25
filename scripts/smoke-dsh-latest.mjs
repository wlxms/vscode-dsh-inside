import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DSH_BIN = path.join(ROOT, '.dsh-runtime', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const TURN_CHANGES_ENTRY = path.join(ROOT, 'packages', 'dsh-turn-changes', 'lib', 'index.js')
const BRIDGE_ENTRY = path.join(ROOT, 'packages', 'dsh-vscode-bridge', 'lib', 'index.js')
const DELIVERY_TREE_ENTRY = 'D:/dsh-mydsh/dsh-coderef/dsh-delivery-tree/lib/index.js'
const CODEREF_ENTRY = path.join(process.env.APPDATA ?? '', 'dsh-desktop/harness/plugin-sources/dsh-coding-suite/plugins/dsh-coderef/lib/index.js')
const TOKEN_HEADER = 'x-dsh-vscode-bridge-token'

const tempHome = mkdtempSync(path.join(tmpdir(), 'dsh-vscode-smoke-'))
const tokenFile = path.join(tempHome, 'dsh-vscode-bridge.token')
const patchFile = path.join(tempHome, 'vscode-bridge.patch.yml')
const bridgeToken = 'smoke-test-token-0123456789abcdef'

const patchContent = [
  '- insert:',
  '    - id: dsh-turn-changes',
  `      name: ${JSON.stringify(pathToFileURL(TURN_CHANGES_ENTRY).href)}`,
  '    - id: dsh-vscode-bridge',
  `      name: ${JSON.stringify(pathToFileURL(BRIDGE_ENTRY).href)}`,
  '      config:',
  `        token: ${JSON.stringify(bridgeToken)}`,
  `        tokenFile: ${JSON.stringify(tokenFile)}`,
  "        dshVersion: '0.3.0-rc.4'",
  '    - id: dsh-delivery-tree',
  `      name: ${JSON.stringify(pathToFileURL(DELIVERY_TREE_ENTRY).href)}`,
  '    - id: coderef',
  `      name: ${JSON.stringify(pathToFileURL(CODEREF_ENTRY).href)}`,
].join('\n')

writeFileSync(patchFile, patchContent, 'utf8')

async function waitForUrl(child) {
  return new Promise((resolve, reject) => {
    let logs = ''
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for DSH 0.3.0-rc.4 web server.\nLogs:\n${logs}`))
    }, 60000)

    const onChunk = (chunk) => {
      const text = chunk.toString('utf8')
      logs += text
      const match = /http:\/\/127\.0\.0\.1:(\d+)/.exec(logs)
      if (!match) return
      clearTimeout(timer)
      resolve(`http://127.0.0.1:${match[1]}`)
    }

    child.stdout.on('data', onChunk)
    child.stderr.on('data', onChunk)
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`DSH exited early with code ${code}.\nLogs:\n${logs}`))
    })
  })
}

async function run() {
  const child = spawn(process.execPath, [DSH_BIN, '--profile', 'web', '--patch', patchFile, '--no-open', '--port', '0'], {
    cwd: ROOT,
    env: { ...process.env, DSH_HOME: tempHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  try {
    const baseUrl = await waitForUrl(child)
    console.log(`LIVE_DSH_URL=${baseUrl}`)

    const unauth = await fetch(`${baseUrl}/dsh-vscode-bridge/health`)
    if (unauth.status !== 401) throw new Error(`Expected 401 without token, got ${unauth.status}`)

    const headers = { [TOKEN_HEADER]: bridgeToken }
    const healthRes = await fetch(`${baseUrl}/dsh-vscode-bridge/health`, { headers })
    if (healthRes.status !== 200) throw new Error(`Expected 200 health, got ${healthRes.status}`)
    const health = await healthRes.json()
    console.log(`LIVE_HEALTH=${JSON.stringify(health)}`)

    const persistedToken = readFileSync(tokenFile, 'utf8').trim()
    if (persistedToken !== bridgeToken) throw new Error('Bridge token file mismatch')

    const bootRes = await fetch(`${baseUrl}/dsh-vscode-bridge/boot`, { headers })
    if (bootRes.status !== 200) throw new Error(`Expected 200 boot, got ${bootRes.status}`)
    const bootPayload = await bootRes.json()
    const entries = bootPayload.boot?.entries ?? []
    const hasBridge = entries.some(entry => entry.id === '@vscode-dsh-inside/dsh-vscode-bridge')
    const hasDeliveryTree = entries.some(entry => entry.id === 'dsh-delivery-tree')
    const hasCoderef = entries.some(entry => entry.id === 'dsh-coderef')
    console.log(`LIVE_BOOT_ENTRIES=${entries.length} HAS_BRIDGE=${hasBridge} HAS_DELIVERY_TREE=${hasDeliveryTree} HAS_CODEREF=${hasCoderef} HAS_INDEX_HTML=${Boolean(bootPayload.indexHtml)}`)
    if (!hasBridge) throw new Error('dsh-vscode-bridge client missing from live 0.3.0-rc.4 __DSH_BOOT__.entries')
    if (!hasDeliveryTree) throw new Error('dsh-delivery-tree missing from live 0.3.0-rc.4 __DSH_BOOT__.entries')
    if (!hasCoderef) throw new Error('dsh-coderef missing from live 0.3.0-rc.4 __DSH_BOOT__.entries')

    const coderefEntry = entries.find(entry => entry.id === 'dsh-coderef')
    const coderefBundleRes = await fetch(`${baseUrl}/dsh-vscode-bridge/bundle?url=${encodeURIComponent(coderefEntry.url)}`, { headers })
    if (coderefBundleRes.status !== 200) throw new Error(`Expected 200 coderef bundle, got ${coderefBundleRes.status}`)
    const coderefBundleText = await coderefBundleRes.text()
    if (!coderefBundleText.includes('__DSH_CODEREF_OPENERS__')) throw new Error('Served coderef bundle missing opener hooks')
    console.log(`LIVE_CODEREF_BUNDLE_BYTES=${coderefBundleText.length}`)

    const coderefHealthRes = await fetch(`${baseUrl}/dsh-vscode-bridge/proxy/coderef/health`, { headers })
    if (coderefHealthRes.status !== 200) throw new Error(`Expected 200 /coderef/health proxy, got ${coderefHealthRes.status}`)
    const coderefHealth = await coderefHealthRes.json()
    console.log(`LIVE_CODEREF_HEALTH=${JSON.stringify(coderefHealth)}`)
    if (!Array.isArray(coderefHealth.passes) || coderefHealth.passes.map(p => p.id).join(',') !== 'explicit-path,session-evidence') {
      throw new Error(`Unexpected coderef default passes: ${JSON.stringify(coderefHealth.passes)}`)
    }

    const bridgeEntry = entries.find(entry => entry.id === '@vscode-dsh-inside/dsh-vscode-bridge')
    const bridgeBundleRes = await fetch(`${baseUrl}/dsh-vscode-bridge/bundle?url=${encodeURIComponent(bridgeEntry.url)}`, { headers })
    if (bridgeBundleRes.status !== 200) throw new Error(`Expected 200 bridge client bundle, got ${bridgeBundleRes.status}`)
    const bridgeBundleText = await bridgeBundleRes.text()
    if (!bridgeBundleText.includes('__ModuleLoader__.load')) throw new Error('Served bridge client bundle missing __ModuleLoader__.load wrapper')
    console.log(`LIVE_BRIDGE_CLIENT_BUNDLE_BYTES=${bridgeBundleText.length}`)

    const dtEntry = entries.find(entry => entry.id === 'dsh-delivery-tree')
    const dtBundleRes = await fetch(`${baseUrl}/dsh-vscode-bridge/bundle?url=${encodeURIComponent(dtEntry.url)}`, { headers })
    if (dtBundleRes.status !== 200) throw new Error(`Expected 200 delivery-tree bundle, got ${dtBundleRes.status}`)
    const dtBundleText = await dtBundleRes.text()
    if (!dtBundleText.includes('createTurnChangesUiService')) throw new Error('Served delivery-tree bundle missing merged turnChangesUi service')
    console.log(`LIVE_DELIVERY_TREE_BUNDLE_BYTES=${dtBundleText.length}`)

    const tcListRes = await fetch(`${baseUrl}/dsh-vscode-bridge/proxy/dsh-turn-changes/list`, { headers })
    if (tcListRes.status !== 200) throw new Error(`Expected 200 turn-changes list proxy, got ${tcListRes.status}`)
    const tcListJson = await tcListRes.json()
    if (!Array.isArray(tcListJson.entries) || !Array.isArray(tcListJson.turns)) {
      throw new Error('Unexpected turn-changes list response payload')
    }
    console.log(`LIVE_TURN_CHANGES_LIST_OK entries=${tcListJson.entries.length} turns=${tcListJson.turns.length}`)

    const assetMatch = /href="\.\/(assets\/[^"]+\.css)"/.exec(bootPayload.indexHtml ?? '')
    if (!assetMatch?.[1]) throw new Error('Live indexHtml missing stylesheet asset')
    const assetRes = await fetch(`${baseUrl}/dsh-vscode-bridge/proxy/${assetMatch[1]}`, { headers })
    if (assetRes.status !== 200) throw new Error(`Expected 200 proxied CSS asset, got ${assetRes.status}`)
    console.log(`LIVE_ASSET_OK=${assetMatch[1]} status=${assetRes.status}`)

    const wsUrl = baseUrl.replace('http://', 'ws://') + `/dsh-vscode-bridge/ws?token=${encodeURIComponent(bridgeToken)}`
    const ws = new WebSocket(wsUrl)
    const wsReady = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS ready timeout')), 5000)
      ws.addEventListener('message', (event) => {
        const frame = JSON.parse(String(event.data))
        if (frame.type !== 'ready') return
        clearTimeout(timer)
        resolve(frame)
      })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('WS connection failed'))
      }, { once: true })
    })
    ws.close()
    console.log(`LIVE_WS_READY=${JSON.stringify(wsReady)}`)
    console.log('LIVE_SMOKE_DSH_0_3_0_RC_4=PASS')
  } finally {
    if (process.platform === 'win32' && child.pid) {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    }
    if (process.platform !== 'win32') {
      child.kill('SIGTERM')
    }
    await new Promise(resolve => setTimeout(resolve, 500))
    try {
      rmSync(tempHome, { recursive: true, force: true })
    } catch {
      console.log(`TEMP_CLEANUP_DEFERRED=${tempHome}`)
    }
  }
}

run().catch((error) => {
  console.error(error)
  try {
    rmSync(tempHome, { recursive: true, force: true })
  } catch {
    console.log(`TEMP_CLEANUP_DEFERRED=${tempHome}`)
  }
  process.exit(1)
})
