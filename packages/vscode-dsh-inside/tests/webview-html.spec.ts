import { describe, expect, it } from 'vitest'
import {
  buildConnectedWebviewHtml,
  buildDisconnectedWebviewHtml,
  buildStatusWebviewHtml,
} from '../src/views/sidebar/webview-html.js'

describe('Sidebar Webview HTML and CSP (A7)', () => {
  it('keeps strict nonce/origin script-src with unsafe-eval only for DSH Cordis expressions and wires transport globals', () => {
    const html = buildConnectedWebviewHtml({
      cspSource: 'vscode-webview://test',
      nonce: 'abc123',
      boot: {
        protocolVersion: 1,
        dshVersion: '0.3.0-rc.4',
        boot: { rev: 'r1', entries: [], batches: [] },
      },
      rewrittenAssetUrls: [
        { tag: 'style', uri: 'vscode-webview://test/app.css' },
        { tag: 'script', uri: 'vscode-webview://test/index.js' },
      ],
      workspaceRoot: 'd:/work/demo-app',
      lastSessionId: 'sess-last-42',
    })

    expect(html).toContain("script-src 'nonce-abc123' 'unsafe-eval' vscode-webview://test")
    expect(html).toContain("frame-src 'self' about: data: blob: vscode-webview://test")
    expect(html).not.toMatch(/script-src[^;]*'unsafe-inline'/)
    expect(html).toContain('globalThis.__DSH_TRANSPORT__')
    expect(html).toContain('globalThis.__DSH_VSCODE_BRIDGE__')
    expect(html).toContain('workspaceRoot: "d:/work/demo-app"')
    expect(html).toContain('lastSessionId: "sess-last-42"')
    expect(html).toContain('loadBundle: bridgeLoadBundle')
    expect(html).toContain('installPluginAssetHooks')
    expect(html).toContain('bridgeResolveBundleUri')
    expect(html).toContain('ownsHost: true')
  })

  it('escapes HTML brackets inside disconnected error text', () => {
    const html = buildDisconnectedWebviewHtml({
      cspSource: 'vscode-webview://test',
      nonce: 'xyz',
      baseUrl: 'http://127.0.0.1:3080',
      reason: '<script>alert(1)</script>',
    })

    expect(html).not.toContain('<script>alert(1)</script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })

  it('renders one-click install button when DSH is missing and spinner when connecting', () => {
    const missingHtml = buildStatusWebviewHtml({
      cspSource: 'vscode-webview://test',
      nonce: 'n1',
      mode: 'missing-dsh',
      title: '未安装 DeepSeek Harness',
      detail: '点击下方按钮安装',
      showInstall: true,
      showRetry: true,
    })
    expect(missingHtml).toContain('一键安装 DSH')
    expect(missingHtml).toContain('shell.installDsh')
    expect(missingHtml).not.toContain('拖拽文件、目录或依赖到这里')

    const connectingHtml = buildStatusWebviewHtml({
      cspSource: 'vscode-webview://test',
      nonce: 'n2',
      mode: 'connecting',
      title: '正在连接 DSH Agent',
      detail: '正在检测本机 DSH...',
    })
    expect(connectingHtml).toContain('class="spinner"')
    expect(connectingHtml).toContain('<progress')
    expect(connectingHtml).toContain('HARNESS')
    expect(connectingHtml).toContain('prefers-reduced-motion')
    expect(connectingHtml).toContain('<svg class="whale"')
  })
})
