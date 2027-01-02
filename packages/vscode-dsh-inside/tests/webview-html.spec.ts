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
      tabTarget: { action: 'resource', sessionId: 'sess-last-42', address: 'dsh-resource://plan/session/sess-last-42/p1' },
    })

    expect(html).toContain("script-src 'nonce-abc123' 'unsafe-eval' vscode-webview://test")
    expect(html).toContain("frame-src 'self' about: data: blob: vscode-webview://test")
    expect(html).not.toMatch(/script-src[^;]*'unsafe-inline'/)
    expect(html).toContain('globalThis.__DSH_TRANSPORT__')
    expect(html).toContain('globalThis.__DSH_VSCODE_BRIDGE__')
    expect(html).toContain('workspaceRoot: "d:/work/demo-app"')
    expect(html).toContain('lastSessionId: "sess-last-42"')
    expect(html).toContain('openSidebarTab(target)')
    expect(html).toContain('dsh-resource://plan/session/sess-last-42/p1')
    expect(html).toContain('loadBundle: bridgeLoadBundle')
    expect(html).toContain('installPluginAssetHooks')
    expect(html).toContain('bridgeResolveBundleUri')
    expect(html).toContain('ownsHost: true')
    expect(html).toContain("addEventListener('dragenter'")
    expect(html).toContain("addEventListener('dragover'")
    expect(html).toContain("addEventListener('drop'")
    expect(html).toContain('dsh-vscode-drop-overlay')
    expect(html).toContain('application/x-lexical-drag')
    expect(html).toContain('ResourceURLs')
    expect(html).toContain('id="dsh-vscode-webview-reset"')
    expect(html).toContain('padding:0!important')
  })

  it('extracts VS Code URI lists, ResourceURLs, and ignores internal or plain Files drops in the shim', () => {
    const html = buildConnectedWebviewHtml({
      cspSource: 'vscode-webview://test',
      nonce: 'abc123',
      boot: {
        protocolVersion: 1,
        dshVersion: '0.3.0-rc.4',
        boot: { rev: 'r1', entries: [], batches: [] },
      },
      rewrittenAssetUrls: [],
    })
    const scriptMatch = /<script nonce="abc123">([\s\S]*?)<\/script>/.exec(html)
    expect(scriptMatch?.[1]).toBeTruthy()
    const posted: unknown[] = []
    const listeners = new Map<string, Array<{ fn: (ev: Record<string, unknown>) => void; capture: boolean }>>()
    const docListeners = new Map<string, Array<{ fn: (ev: Record<string, unknown>) => void; capture: boolean }>>()
    const mkEl = (): Record<string, unknown> => ({
      style: { cssText: '', display: '' },
      textContent: '',
      isConnected: true,
      setAttribute() {},
      appendChild() {},
      getAttribute() { return '' },
      closest() { return null },
    })
    const body = mkEl()
    const doc = {
      body,
      addEventListener(type: string, fn: (ev: Record<string, unknown>) => void, capture = false) {
        const list = docListeners.get(type) ?? []
        list.push({ fn, capture })
        docListeners.set(type, list)
      },
      createElement() { return mkEl() },
    }
    const win: Record<string, unknown> = {
      innerWidth: 400,
      innerHeight: 800,
      fetch() { return Promise.resolve(new Response()) },
      addEventListener(type: string, fn: (ev: Record<string, unknown>) => void, capture = false) {
        const list = listeners.get(type) ?? []
        list.push({ fn, capture })
        listeners.set(type, list)
      },
    }
    const runner = new Function(
      'acquireVsCodeApi',
      'window',
      'document',
      'globalThis',
      'console',
      'Request',
      'Response',
      'Headers',
      'URL',
      'DOMException',
      'btoa',
      'atob',
      scriptMatch![1],
    )
    const g: Record<string, unknown> = {}
    runner(
      () => ({ postMessage: (m: unknown) => posted.push(m) }),
      win,
      doc,
      g,
      { error() {} },
      Request,
      Response,
      Headers,
      URL,
      DOMException,
      btoa,
      atob,
    )
    const dropEntry = listeners.get('drop')?.[0]
    expect(dropEntry?.capture).toBe(true)

    const fireDrop = (map: Record<string, string>, types: string[]) => {
      let prevented = false
      let stopped = false
      dropEntry!.fn({
        dataTransfer: {
          types,
          getData: (k: string) => map[k] ?? '',
        },
        preventDefault: () => { prevented = true },
        stopPropagation: () => { stopped = true },
      })
      return { prevented, stopped }
    }

    // 1. VS Code Explorer uri-list drop
    const r1 = fireDrop({ 'application/vnd.code.uri-list': 'file:///D:/repo/a.ts\r\n# comment\r\nfile:///D:/repo/b.ts' }, ['application/vnd.code.uri-list'])
    expect(r1).toEqual({ prevented: true, stopped: true })
    expect(posted.at(-1)).toEqual({ type: 'shell.dropItems', uriList: ['file:///D:/repo/a.ts', 'file:///D:/repo/b.ts'], rawText: undefined })

    // 2. ResourceURLs JSON array fallback
    const r2 = fireDrop({ ResourceURLs: JSON.stringify(['file:///D:/repo/c.ts']) }, ['resourceurls'])
    expect(r2).toEqual({ prevented: true, stopped: true })
    expect(posted.at(-1)).toEqual({ type: 'shell.dropItems', uriList: ['file:///D:/repo/c.ts'], rawText: undefined })

    // 3. Internal Lexical drag must NOT be intercepted
    const beforeLen = posted.length
    const r3 = fireDrop({ 'application/x-lexical-drag': '{}', 'text/plain': 'D:/repo/x.ts' }, ['application/x-lexical-drag', 'text/plain'])
    expect(r3).toEqual({ prevented: false, stopped: false })
    expect(posted.length).toBe(beforeLen)

    // 4. Plain OS Files drag without URI list must pass through to DSH attachment handler
    const r4 = fireDrop({}, ['Files'])
    expect(r4).toEqual({ prevented: false, stopped: false })
    expect(posted.length).toBe(beforeLen)

    // 5. Plain Windows path in text/plain fallback
    const r5 = fireDrop({ 'text/plain': 'D:\\repo\\plain.ts' }, ['text/plain'])
    expect(r5).toEqual({ prevented: true, stopped: true })
    expect(posted.at(-1)).toEqual({ type: 'shell.dropItems', uriList: [], rawText: 'D:\\repo\\plain.ts' })

    // 6. External http(s) link click stops propagation so DSH React does not also open internal browser tab
    const clickEntry = docListeners.get('click')?.[0]
    expect(clickEntry?.capture).toBe(true)
    let linkPrevented = false
    let linkStopped = false
    let linkStoppedImmediate = false
    clickEntry!.fn({
      target: {
        closest: (sel: string) => (sel === 'a[href]' ? { getAttribute: () => 'https://lbjqnd425q.feishu.cn/wiki/FH123' } : null),
      },
      preventDefault: () => { linkPrevented = true },
      stopPropagation: () => { linkStopped = true },
      stopImmediatePropagation: () => { linkStoppedImmediate = true },
    })
    expect({ linkPrevented, linkStopped, linkStoppedImmediate }).toEqual({
      linkPrevented: true,
      linkStopped: true,
      linkStoppedImmediate: true,
    })
    expect(posted.at(-1)).toEqual({ type: 'shell.openExternal', url: 'https://lbjqnd425q.feishu.cn/wiki/FH123' })

    // 7. window.open for http(s) routes to shell.openExternal
    const openFn = win.open as (url: string) => unknown
    expect(openFn('https://example.com/docs')).toBeNull()
    expect(posted.at(-1)).toEqual({ type: 'shell.openExternal', url: 'https://example.com/docs' })
  })

  it('stamps CSP nonce strictly on sandbox="allow-scripts" dsh-genui:visual srcdoc scripts without touching JS strings or allow-same-origin iframes', () => {
    const html = buildConnectedWebviewHtml({
      cspSource: 'vscode-webview://test',
      nonce: 'n999',
      boot: {
        protocolVersion: 1,
        dshVersion: '0.3.0-rc.4',
        boot: { rev: 'r1', entries: [], batches: [] },
      },
      rewrittenAssetUrls: [],
    })
    const scriptMatch = /<script nonce="n999">([\s\S]*?)<\/script>/.exec(html)
    expect(scriptMatch?.[1]).toBeTruthy()
    const captured = new Map<string, string>()
    class FakeElement {
      tagName = 'DIV'
      getAttribute(_name: string): string | null { return null }
      setAttribute(name: string, value: string): void { captured.set(name, value) }
    }
    class FakeIFrame extends FakeElement {
      override tagName = 'IFRAME'
      sandbox = ''
      override getAttribute(name: string): string | null {
        return name.toLowerCase() === 'sandbox' ? this.sandbox : null
      }
    }
    const runner = new Function(
      'acquireVsCodeApi', 'window', 'document', 'globalThis', 'console',
      'Request', 'Response', 'Headers', 'URL', 'DOMException', 'btoa', 'atob',
      'Element', 'HTMLIFrameElement',
      scriptMatch![1],
    )
    runner(
      () => ({ postMessage() {} }),
      { addEventListener() {}, fetch: () => Promise.resolve(new Response()) },
      { body: {}, addEventListener() {}, createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }) },
      {},
      { error() {} },
      Request, Response, Headers, URL, DOMException, btoa, atob,
      FakeElement, FakeIFrame,
    )
    const enc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    const dec = (s: string) => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&')
    const inner = `<!doctype html><html><head><script>const b='dsh-genui:visual';const s='<script>';</script><script id="dsh-genui-skin-sync">1</script></head><body><script>2</script></body></html>`
    const outer = `<!doctype html><html><head></head><body><iframe sandbox="allow-scripts" srcdoc="${enc(inner)}"></iframe><script>const k='dsh-genui:visual';</script></body></html>`

    const safeFrame = new FakeIFrame()
    safeFrame.sandbox = 'allow-scripts'
    safeFrame.setAttribute('srcdoc', outer)
    const stampedOuter = captured.get('srcdoc') ?? ''
    expect(stampedOuter).toContain('<script nonce="n999">const k=\'dsh-genui:visual\';</script>')
    const innerMatch = /srcdoc="([^"]*)"/.exec(stampedOuter)
    expect(innerMatch?.[1]).toBeTruthy()
    const stampedInner = dec(innerMatch![1])
    expect(stampedInner).toContain('<script nonce="n999">const b=\'dsh-genui:visual\';const s=\'<script>\';</script>')
    expect(stampedInner).toContain('<script nonce="n999" id="dsh-genui-skin-sync">1</script>')
    expect(stampedInner).toContain('<script nonce="n999">2</script>')

    const unsafeFrame = new FakeIFrame()
    unsafeFrame.sandbox = 'allow-scripts allow-same-origin'
    unsafeFrame.setAttribute('srcdoc', outer)
    expect(captured.get('srcdoc')).toBe(outer)

    const unsandboxedFrame = new FakeIFrame()
    unsandboxedFrame.sandbox = ''
    unsandboxedFrame.setAttribute('srcdoc', outer)
    expect(captured.get('srcdoc')).toBe(outer)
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
