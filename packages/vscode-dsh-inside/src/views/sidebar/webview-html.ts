import type { IBridgeBootPayload, SidebarTabTarget } from '@vscode-dsh-inside/protocol'
import { DEP_DRAG_MIME, RESOURCE_URLS_MIME, URI_LIST_MIME, VSCODE_URI_LIST_MIME } from '../models/drag-mime.js'

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

export function buildBootstrapShimScript(
  workspaceRoot?: string,
  lastSessionId?: string,
  tabTarget?: SidebarTabTarget,
  cspNonce?: string,
): string {
  const workspaceRootLiteral = workspaceRoot ? escapeJsonForScript(workspaceRoot) : 'undefined'
  const lastSessionIdLiteral = lastSessionId ? escapeJsonForScript(lastSessionId) : 'undefined'
  const tabTargetLiteral = tabTarget ? escapeJsonForScript(tabTarget) : 'undefined'
  const cspNonceLiteral = cspNonce ? escapeJsonForScript(cspNonce) : '""'
  return `(function(){
  const bootErrors = [];
  globalThis.__DSH_VSCODE_ERRORS__ = bootErrors;
  const origError = console.error.bind(console);
  console.error = function(...args) {
    bootErrors.push(['console.error', ...args.map(a => a && a.stack ? a.stack : String(a))].join(' ').slice(0, 600));
    return origError(...args);
  };
  window.addEventListener('error', (ev) => {
    bootErrors.push(['error', ev.message, ev.filename, ev.lineno, ev.error && ev.error.stack].filter(Boolean).join(' ').slice(0, 600));
  }, true);
  window.addEventListener('unhandledrejection', (ev) => {
    const r = ev.reason;
    bootErrors.push(['rejection', r && r.stack ? r.stack : String(r)].join(' ').slice(0, 600));
  });
  const vscode = acquireVsCodeApi();
  let reqSeq = 0;
  let streamSeq = 0;
  const pendingFetch = new Map();
  const pendingBundle = new Map();
  const pendingSymbols = new Map();
  const activeStreams = new Map();
  const listeners = new Set();

  function encodeBytes(body) {
    if (!body) return Promise.resolve(undefined);
    return new Response(body).arrayBuffer().then((buf) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    });
  }

  function decodeBase64(b64) {
    if (!b64) return new Uint8Array(0);
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
    return out;
  }

  function bridgeFetch(input, init) {
    const req = new Request(input, init);
    const urlObj = new URL(req.url, 'http://dsh-vscode-bridge.local');
    const relUrl = urlObj.pathname + urlObj.search;
    reqSeq += 1;
    const requestId = 'f-' + reqSeq;
    const headers = Array.from(req.headers.entries());

    return encodeBytes(init && init.body ? init.body : undefined).then((bodyBase64) => new Promise((resolve, reject) => {
      pendingFetch.set(requestId, { resolve, reject });
      vscode.postMessage({
        type: 'dsh.fetch',
        requestId,
        url: relUrl,
        method: req.method,
        headers,
        bodyBase64,
      });
      if (init && init.signal) {
        init.signal.addEventListener('abort', () => {
          pendingFetch.delete(requestId);
          vscode.postMessage({ type: 'dsh.fetch.abort', requestId });
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      }
    }));
  }

  async function *bridgeOpenStream(endpoint, payload, signal) {
    streamSeq += 1;
    const streamId = 'st-' + streamSeq;
    const queue = [];
    let waiter = null;
    let closed = false;
    let failure = null;

    function wake() {
      if (!waiter) return;
      const fn = waiter;
      waiter = null;
      fn();
    }

    activeStreams.set(streamId, {
      onItem(item) { queue.push(item); wake(); },
      onEnd() { closed = true; wake(); },
      onError(msg) { failure = new Error(msg); closed = true; wake(); },
    });

    if (signal) {
      signal.addEventListener('abort', () => {
        activeStreams.delete(streamId);
        vscode.postMessage({ type: 'dsh.stream.cancel', streamId });
        closed = true;
        wake();
      }, { once: true });
    }

    vscode.postMessage({ type: 'dsh.stream.open', streamId, endpoint, payload });

    while (true) {
      if (queue.length > 0) {
        yield queue.shift();
        continue;
      }
      if (failure) throw failure;
      if (closed) break;
      await new Promise((r) => { waiter = r; });
    }
  }

  function bridgeResolveSymbols(queries, cwd) {
    if (!Array.isArray(queries) || queries.length === 0) return Promise.resolve([]);
    reqSeq += 1;
    const requestId = 's-' + reqSeq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingSymbols.delete(requestId);
        resolve([]);
      }, 1500);
      pendingSymbols.set(requestId, (hits) => {
        clearTimeout(timer);
        resolve(Array.isArray(hits) ? hits : []);
      });
      vscode.postMessage({ type: 'coderef.resolveSymbols', requestId, queries, cwd });
    });
  }

  function bridgeLoadBundle(url) {
    reqSeq += 1;
    const requestId = 'b-' + reqSeq;
    return new Promise((resolve, reject) => {
      pendingBundle.set(requestId, { resolve, reject, resolveOnly: false });
      vscode.postMessage({ type: 'dsh.bundle.load', requestId, url });
    });
  }

  function bridgeResolveBundleUri(url) {
    reqSeq += 1;
    const requestId = 'a-' + reqSeq;
    return new Promise((resolve, reject) => {
      pendingBundle.set(requestId, { resolve, reject, resolveOnly: true });
      vscode.postMessage({ type: 'dsh.bundle.load', requestId, url });
    });
  }

  const hookedDocs = new WeakSet();

  function isPluginScriptUrl(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return false;
    return raw.startsWith('/plugins/') || raw.startsWith('./plugins/') || raw.startsWith('plugins/');
  }

  function normalizePluginScriptUrl(raw) {
    if (raw.startsWith('./')) return '/' + raw.slice(2);
    return raw.startsWith('/') ? raw : '/' + raw;
  }

  function hookIframeDocument(frame) {
    try {
      const doc = frame && frame.contentDocument;
      const win = frame && frame.contentWindow;
      if (!doc || !win || hookedDocs.has(doc)) return;
      installPluginAssetHooks(win, doc);
    } catch {
      // Ignore cross-origin or sandboxed iframes without accessible contentDocument.
    }
  }

  const assetSourceCache = new Map();

  function loadAndExecInFrame(targetWin, scriptNode, scriptUri) {
    const ErrEvent = targetWin.Event || Event;
    let textPromise = assetSourceCache.get(scriptUri);
    if (!textPromise) {
      textPromise = nativeFetch(scriptUri).then((res) => {
        if (!res.ok) throw new Error('Asset fetch failed: HTTP ' + res.status);
        return res.text();
      });
      assetSourceCache.set(scriptUri, textPromise);
    }
    textPromise.then((sourceText) => {
      try {
        targetWin.eval(sourceText);
      } catch (err) {
        assetSourceCache.delete(scriptUri);
        console.error('Failed evaluating plugin asset in iframe:', err);
        scriptNode.dispatchEvent(new ErrEvent('error'));
        return;
      }
      scriptNode.dispatchEvent(new ErrEvent('load'));
    }, (err) => {
      assetSourceCache.delete(scriptUri);
      console.error('Failed fetching plugin asset for iframe:', err);
      scriptNode.dispatchEvent(new ErrEvent('error'));
    });
  }

  function installPluginAssetHooks(targetWin, targetDoc) {
    if (!targetWin || !targetDoc || hookedDocs.has(targetDoc)) return;
    hookedDocs.add(targetDoc);
    const proto = targetWin.Node && targetWin.Node.prototype;
    if (!proto) return;

    const wrapMethod = (methodName) => {
      const orig = proto[methodName];
      if (typeof orig !== 'function') return;
      proto[methodName] = function(...args) {
        const node = args[0];
        const tag = node && typeof node.tagName === 'string' ? node.tagName.toUpperCase() : '';
        if (tag === 'LINK' && typeof node.getAttribute === 'function') {
          const rel = String(node.getAttribute('rel') || '').toLowerCase();
          const href = node.getAttribute('href');
          if (rel === 'prefetch' && isPluginScriptUrl(href)) {
            return node;
          }
        }
        if (tag === 'SCRIPT' && typeof node.getAttribute === 'function') {
          const rawSrc = node.getAttribute('src');
          if (isPluginScriptUrl(rawSrc)) {
            const normalized = normalizePluginScriptUrl(rawSrc);
            bridgeResolveBundleUri(normalized).then((scriptUri) => {
              if (targetWin !== window) {
                loadAndExecInFrame(targetWin, node, scriptUri);
                return;
              }
              node.setAttribute('src', scriptUri);
              orig.apply(this, args);
            }, () => {
              const ErrEvent = targetWin.Event || Event;
              node.dispatchEvent(new ErrEvent('error'));
            });
            return node;
          }
        }
        const inserted = orig.apply(this, args);
        if (tag === 'IFRAME') {
          hookIframeDocument(node);
        }
        return inserted;
      };
    };

    wrapMethod('appendChild');
    wrapMethod('insertBefore');
  }

  installPluginAssetHooks(window, document);

  const nativeFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    const rawUrl = typeof input === 'string' ? input : (input instanceof URL ? input.toString() : input.url);
    if (rawUrl.startsWith('/api') || rawUrl.startsWith('/plugins/') || rawUrl.startsWith('/dsh-') || rawUrl.startsWith('/coderef/')) {
      return bridgeFetch(rawUrl, init);
    }
    return nativeFetch(input, init);
  };

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'dsh.fetch.response') {
      const pending = pendingFetch.get(msg.requestId);
      if (!pending) return;
      pendingFetch.delete(msg.requestId);
      if (!msg.ok) {
        pending.reject(new Error(msg.message));
        return;
      }
      pending.resolve(new Response(decodeBase64(msg.bodyBase64), { status: msg.status, headers: msg.headers }));
      return;
    }

    if (msg.type === 'dsh.bundle.loaded') {
      const pending = pendingBundle.get(msg.requestId);
      if (!pending) return;
      pendingBundle.delete(msg.requestId);
      if (!msg.ok) {
        pending.reject(new Error(msg.message));
        return;
      }
      if (pending.resolveOnly) {
        pending.resolve(msg.scriptUri);
        return;
      }
      const script = document.createElement('script');
      script.src = msg.scriptUri;
      script.async = false;
      script.onload = () => pending.resolve();
      script.onerror = () => pending.reject(new Error('Failed loading plugin bundle script'));
      document.head.appendChild(script);
      return;
    }

    if (msg.type === 'coderef.symbolsResult') {
      const resolver = pendingSymbols.get(msg.requestId);
      if (!resolver) return;
      pendingSymbols.delete(msg.requestId);
      resolver(msg.hits);
      return;
    }

    if (msg.type === 'dsh.stream.item') {
      activeStreams.get(msg.streamId)?.onItem(msg.item);
      return;
    }
    if (msg.type === 'dsh.stream.end') {
      const s = activeStreams.get(msg.streamId);
      activeStreams.delete(msg.streamId);
      s?.onEnd();
      return;
    }
    if (msg.type === 'dsh.stream.error') {
      const s = activeStreams.get(msg.streamId);
      activeStreams.delete(msg.streamId);
      s?.onError(msg.message);
      return;
    }

    for (const listener of listeners) listener(msg);
  });

  const INTERNAL_DRAG_MIMES = [
    'application/x-lexical-drag',
    'application/x-dsh-session',
    'application/x-dsh-session-panel-section',
    'application/x-dsh-model-order',
    'application/x-dsh-file',
  ];
  const ACCEPTED_DRAG_MIMES = [
    ${JSON.stringify(DEP_DRAG_MIME.toLowerCase())},
    ${JSON.stringify(VSCODE_URI_LIST_MIME.toLowerCase())},
    ${JSON.stringify(URI_LIST_MIME.toLowerCase())},
    ${JSON.stringify(RESOURCE_URLS_MIME.toLowerCase())},
  ];
  let dragDepth = 0;
  let dropOverlay = null;

  function ensureDropOverlay() {
    if (dropOverlay && dropOverlay.isConnected) return dropOverlay;
    if (!document.body) return null;
    const el = document.createElement('div');
    el.id = 'dsh-vscode-drop-overlay';
    el.setAttribute('aria-hidden', 'true');
    el.style.cssText = 'position:fixed;inset:6px;z-index:99999;display:none;align-items:center;justify-content:center;pointer-events:none;border:2px dashed var(--vscode-focusBorder,#3b82f6);border-radius:10px;background:rgba(59,130,246,0.10);color:var(--vscode-foreground,#fff);font-size:12px;font-weight:500;';
    const pill = document.createElement('span');
    pill.textContent = '松开以添加引用到 DSH';
    pill.style.cssText = 'padding:6px 12px;border-radius:999px;background:var(--vscode-editorWidget-background,rgba(24,24,27,0.92));border:1px solid var(--vscode-focusBorder,#3b82f6);';
    el.appendChild(pill);
    document.body.appendChild(el);
    dropOverlay = el;
    return el;
  }

  function setDropOverlayVisible(visible) {
    const el = ensureDropOverlay();
    if (el) el.style.display = visible ? 'flex' : 'none';
  }

  function hasType(dt, targetLower) {
    if (!dt || !dt.types) return false;
    for (let i = 0; i < dt.types.length; i += 1) {
      if (String(dt.types[i]).toLowerCase() === targetLower) return true;
    }
    return false;
  }

  function isHandledExternalDrag(dt) {
    if (!dt) return false;
    if (INTERNAL_DRAG_MIMES.some((mime) => hasType(dt, mime))) return false;
    return ACCEPTED_DRAG_MIMES.some((mime) => hasType(dt, mime));
  }

  function parseUriLines(raw) {
    return String(raw || '').split(/\\r?\\n/).map((line) => line.trim()).filter((line) => line.length > 0 && !line.startsWith('#'));
  }

  function extractDropUris(dt) {
    const fromVscode = dt.getData(${JSON.stringify(VSCODE_URI_LIST_MIME)});
    if (fromVscode) return parseUriLines(fromVscode);
    const fromStd = dt.getData(${JSON.stringify(URI_LIST_MIME)});
    if (fromStd) return parseUriLines(fromStd);
    const fromRes = dt.getData(${JSON.stringify(RESOURCE_URLS_MIME)}) || dt.getData(${JSON.stringify(RESOURCE_URLS_MIME.toLowerCase())});
    if (fromRes) {
      try {
        const parsed = JSON.parse(fromRes);
        if (Array.isArray(parsed)) return parsed.filter((item) => typeof item === 'string' && item.trim().length > 0);
      } catch {
        return parseUriLines(fromRes);
      }
    }
    return [];
  }

  window.addEventListener('dragenter', (event) => {
    if (!isHandledExternalDrag(event.dataTransfer)) return;
    event.preventDefault();
    dragDepth += 1;
    setDropOverlayVisible(true);
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }, true);

  window.addEventListener('dragover', (event) => {
    if (!isHandledExternalDrag(event.dataTransfer)) return;
    event.preventDefault();
    setDropOverlayVisible(true);
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  }, true);

  window.addEventListener('dragleave', (event) => {
    if (dragDepth <= 0) return;
    dragDepth -= 1;
    if (dragDepth === 0 || event.clientX <= 0 || event.clientY <= 0 || event.clientX >= window.innerWidth || event.clientY >= window.innerHeight) {
      dragDepth = 0;
      setDropOverlayVisible(false);
    }
  }, true);

  window.addEventListener('dragend', () => {
    dragDepth = 0;
    setDropOverlayVisible(false);
  }, true);

  window.addEventListener('drop', (event) => {
    dragDepth = 0;
    setDropOverlayVisible(false);
    const dt = event.dataTransfer;
    if (!dt) return;
    if (INTERNAL_DRAG_MIMES.some((mime) => hasType(dt, mime))) return;
    const depPayload = dt.getData(${JSON.stringify(DEP_DRAG_MIME)});
    if (depPayload) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: 'shell.dropItems', uriList: [], rawText: depPayload });
      return;
    }
    const uriList = extractDropUris(dt);
    const rawText = dt.getData('text/plain') || undefined;
    if (uriList.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      vscode.postMessage({ type: 'shell.dropItems', uriList, rawText });
      return;
    }
    if (rawText && !hasType(dt, 'files')) {
      const trimmed = rawText.trim();
      const looksLikePath = /^(?:file:\\/\\/|[A-Za-z]:[\\\\/]|\\/[^/])/.test(trimmed);
      if (looksLikePath) {
        event.preventDefault();
        event.stopPropagation();
        vscode.postMessage({ type: 'shell.dropItems', uriList: [], rawText: trimmed });
      }
    }
  }, true);

  document.addEventListener('click', (event) => {
    const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
    if (!anchor) return;
    const href = String(anchor.getAttribute('href') || '').trim();
    if (!/^https?:\\/\\//i.test(href)) return;
    event.preventDefault();
    if (event.stopPropagation) event.stopPropagation();
    if (event.stopImmediatePropagation) event.stopImmediatePropagation();
    vscode.postMessage({ type: 'shell.openExternal', url: href });
  }, true);

  const nativeWindowOpen = typeof window.open === 'function' ? window.open.bind(window) : undefined;
  window.open = function(url, target, features) {
    const raw = typeof url === 'string' ? url.trim() : (url instanceof URL ? url.toString() : '');
    if (/^https?:\\/\\//i.test(raw)) {
      vscode.postMessage({ type: 'shell.openExternal', url: raw });
      return null;
    }
    return nativeWindowOpen ? nativeWindowOpen(url, target, features) : null;
  };

  globalThis.__DSH_TRANSPORT__ = {
    ownsHost: true,
    fetch: bridgeFetch,
    openStream: bridgeOpenStream,
    loadBundle: bridgeLoadBundle,
  };

  globalThis.__DSH_VSCODE_BRIDGE__ = {
    workspaceRoot: ${workspaceRootLiteral},
    lastSessionId: ${lastSessionIdLiteral},
    tabTarget: ${tabTargetLiteral},
    post(msg) { vscode.postMessage(msg); },
    onMessage(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    openFile(filePath, line, endLine) { vscode.postMessage({ type: 'shell.openFile', path: filePath, line, endLine }); },
    openTerminal(command) { vscode.postMessage({ type: 'shell.openTerminal', command }); },
    resolveSymbols: bridgeResolveSymbols,
    openDiff(filePath, sessionId, turn) { vscode.postMessage({ type: 'shell.openDiff', path: filePath, sessionId, turn }); },
    openSidebarTab(target) { vscode.postMessage({ type: 'shell.openSidebarTab', target }); },
    acceptChange(filePath) { vscode.postMessage({ type: 'shell.acceptChange', path: filePath }); },
    rejectChange(filePath) { vscode.postMessage({ type: 'shell.rejectChange', path: filePath }); },
    acceptAllChanges() { vscode.postMessage({ type: 'shell.acceptAllChanges' }); },
    rejectAllChanges() { vscode.postMessage({ type: 'shell.rejectAllChanges' }); },
    openFullWeb() { vscode.postMessage({ type: 'shell.openFullWeb' }); },
  };

  const visualCspNonce = ${cspNonceLiteral};
  function decodeHtmlAttr(str) {
    return str.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
  }
  function encodeHtmlAttr(str) {
    return str.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  }
  function stampScriptNonce(html, nonce) {
    const out = [];
    let pos = 0;
    const re = /<script(?=[\\s>/])[^>]*>/gi;
    while (pos < html.length) {
      re.lastIndex = pos;
      const m = re.exec(html);
      if (!m) { out.push(html.slice(pos)); break; }
      const tagStart = m.index;
      const tag = m[0];
      const tagEnd = tagStart + tag.length;
      out.push(html.slice(pos, tagStart));
      const stamped = /\\bnonce\\s*=/i.test(tag) ? tag : ('<script nonce="' + nonce + '"' + tag.slice(7));
      out.push(stamped);
      if (tag.endsWith('/>')) { pos = tagEnd; continue; }
      const closeIdx = html.toLowerCase().indexOf('</script', tagEnd);
      if (closeIdx === -1) { out.push(html.slice(tagEnd)); break; }
      out.push(html.slice(tagEnd, closeIdx));
      pos = closeIdx;
    }
    return out.join('');
  }
  function stampVisualSrcdoc(frame, value) {
    if (!visualCspNonce || typeof value !== 'string' || value.length < 64) return value;
    if (!value.includes('dsh-genui:visual')) return value;
    const sandboxAttr = frame && frame.getAttribute ? String(frame.getAttribute('sandbox') || '').trim().toLowerCase() : '';
    if (sandboxAttr !== 'allow-scripts') return value;
    const innerMatch = /srcdoc="([^"]*)"/i.exec(value);
    if (!innerMatch) return stampScriptNonce(value, visualCspNonce);
    const placeholder = '__DSH_INNER_SRCDOC_PLACEHOLDER__';
    const outerMasked = value.slice(0, innerMatch.index) + placeholder + value.slice(innerMatch.index + innerMatch[0].length);
    const stampedOuter = stampScriptNonce(outerMasked, visualCspNonce);
    const stampedInner = stampScriptNonce(decodeHtmlAttr(innerMatch[1]), visualCspNonce);
    return stampedOuter.replace(placeholder, () => 'srcdoc="' + encodeHtmlAttr(stampedInner) + '"');
  }
  if (visualCspNonce && typeof Element !== 'undefined' && typeof HTMLIFrameElement !== 'undefined') {
    const origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function(name, value) {
      if (
        this.tagName === 'IFRAME'
        && typeof name === 'string'
        && name.toLowerCase() === 'srcdoc'
        && this instanceof HTMLIFrameElement
      ) {
        return origSetAttr.call(this, name, stampVisualSrcdoc(this, value));
      }
      return origSetAttr.call(this, name, value);
    };
    const srcdocDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'srcdoc');
    if (srcdocDesc && srcdocDesc.set) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'srcdoc', {
        configurable: true,
        enumerable: srcdocDesc.enumerable,
        get: srcdocDesc.get,
        set(value) {
          return srcdocDesc.set.call(this, stampVisualSrcdoc(this, value));
        },
      });
    }
  }

  vscode.postMessage({ type: 'shell.ready' });
})();`
}

export function buildConnectedWebviewHtml(params: {
  readonly cspSource: string
  readonly nonce: string
  readonly boot: IBridgeBootPayload
  readonly rewrittenAssetUrls: readonly { readonly tag: 'script' | 'style' | 'bootstrap'; readonly uri: string }[]
  readonly inlineHeadScripts?: readonly string[]
  readonly workspaceRoot?: string
  readonly lastSessionId?: string
  readonly tabTarget?: SidebarTabTarget
}): string {
  const csp = [
    `default-src 'none'`,
    `script-src 'nonce-${params.nonce}' 'unsafe-eval' ${params.cspSource}`,
    `style-src 'unsafe-inline' ${params.cspSource}`,
    `img-src ${params.cspSource} data: blob: https:`,
    `font-src ${params.cspSource} data:`,
    `connect-src ${params.cspSource} data: blob:`,
    `frame-src 'self' about: data: blob: ${params.cspSource}`,
    `worker-src blob: ${params.cspSource}`,
  ].join('; ')

  const styleLinks = params.rewrittenAssetUrls
    .filter(item => item.tag === 'style')
    .map(item => `<link rel="stylesheet" href="${item.uri}" />`)
    .join('\n')

  const bootstrapScripts = params.rewrittenAssetUrls
    .filter(item => item.tag === 'bootstrap')
    .map(item => `<script nonce="${params.nonce}" src="${item.uri}"></script>`)
    .join('\n')

  const scriptTags = params.rewrittenAssetUrls
    .filter(item => item.tag === 'script')
    .map(item => `<script type="module" nonce="${params.nonce}" src="${item.uri}"></script>`)
    .join('\n')

  const preservedInline = (params.inlineHeadScripts ?? [])
    .map(text => `<script nonce="${params.nonce}">${text}</script>`)
    .join('\n')

  const recoveryScript = params.boot.recovery === undefined
    ? ''
    : `globalThis.__DSH_CONNECTION_RECOVERY__ = ${escapeJsonForScript(params.boot.recovery)};`

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <title>DSH Inside</title>
  ${styleLinks}
  <style id="dsh-vscode-webview-reset">html,body,#root{margin:0!important;padding:0!important;height:100%!important;width:100%!important;box-sizing:border-box!important;}</style>
  <script nonce="${params.nonce}">${buildBootstrapShimScript(params.workspaceRoot, params.lastSessionId, params.tabTarget, params.nonce)}</script>
  ${preservedInline}
  ${bootstrapScripts}
  <script nonce="${params.nonce}">
    globalThis.__DSH_BOOT__ = ${escapeJsonForScript(params.boot.boot)};
    ${recoveryScript}
  </script>
</head>
<body>
  <div id="root"></div>
  ${scriptTags}
</body>
</html>`
}

const DEEPSEEK_WHALE_PATH = 'M48.8354 10.0479C48.3232 9.79199 48.1025 10.2798 47.8032 10.5278C47.7007 10.6079 47.6143 10.7119 47.5273 10.8076C46.7793 11.624 45.9048 12.1597 44.7622 12.0957C43.0923 12 41.666 12.5356 40.4058 13.8398C40.1377 12.2319 39.2476 11.272 37.8926 10.6558C37.1836 10.3359 36.4668 10.0156 35.9702 9.31982C35.6235 8.82373 35.5293 8.27197 35.356 7.72754C35.2456 7.3999 35.1353 7.06396 34.7651 7.00781C34.3633 6.94385 34.2056 7.2876 34.0479 7.57568C33.418 8.75195 33.1733 10.0479 33.1973 11.3599C33.2524 14.312 34.4736 16.6641 36.8999 18.3359C37.1758 18.5278 37.2466 18.7197 37.1597 19C36.9946 19.5757 36.7974 20.1357 36.624 20.7119C36.5137 21.0801 36.3486 21.1597 35.9624 21C34.6309 20.4321 33.481 19.5918 32.4644 18.5757C30.7393 16.8721 29.1792 14.9917 27.2334 13.52C26.7764 13.1758 26.3193 12.856 25.8467 12.5518C23.8618 10.584 26.1069 8.96777 26.627 8.77588C27.1704 8.57568 26.8159 7.8877 25.0591 7.896C23.3022 7.90381 21.6953 8.50391 19.647 9.30371C19.3477 9.42383 19.0322 9.51172 18.7095 9.58398C16.8501 9.22363 14.9199 9.14355 12.9033 9.37598C9.10596 9.80762 6.07275 11.6396 3.84326 14.7681C1.16455 18.5278 0.53418 22.7998 1.30664 27.2559C2.11768 31.9521 4.46582 35.8398 8.07373 38.8799C11.8159 42.0322 16.1255 43.5762 21.041 43.2803C24.0269 43.104 27.3516 42.6963 31.1016 39.4561C32.0469 39.936 33.0396 40.1279 34.686 40.272C35.9546 40.3921 37.1758 40.208 38.1211 40.0078C39.6021 39.688 39.4995 38.2881 38.9639 38.0322C34.623 35.9678 35.5762 36.8081 34.71 36.1279C36.9155 33.4639 40.2402 30.6958 41.54 21.728C41.6426 21.0161 41.5557 20.5679 41.54 19.9917C41.5322 19.6396 41.6108 19.5039 42.0049 19.4639C43.0923 19.3359 44.1479 19.0317 45.1167 18.4878C47.9292 16.9199 49.064 14.3438 49.3315 11.2559C49.3711 10.7837 49.3237 10.2959 48.8354 10.0479ZM24.3262 37.8398C20.1196 34.4639 18.0791 33.3521 17.2358 33.3999C16.4482 33.4482 16.5898 34.3682 16.7632 34.9678C16.9443 35.5601 17.1812 35.9683 17.5117 36.4878C17.7402 36.832 17.8979 37.3442 17.2832 37.728C15.9282 38.584 13.5728 37.4399 13.4624 37.3838C10.7207 35.7358 8.42822 33.5601 6.81348 30.584C5.25342 27.7197 4.34766 24.6479 4.19775 21.3677C4.1582 20.5757 4.38672 20.2959 5.15869 20.1519C6.17529 19.96 7.22314 19.9199 8.23926 20.0718C12.5327 20.7119 16.1885 22.6719 19.2529 25.7759C21.002 27.5439 22.3252 29.6558 23.6885 31.7202C25.1377 33.9121 26.6978 36 28.6831 37.7119C29.3843 38.312 29.9434 38.7681 30.479 39.104C28.8643 39.2881 26.1699 39.3281 24.3262 37.8398ZM26.3433 24.6001C26.3433 24.248 26.6191 23.9678 26.9658 23.9678C27.0444 23.9678 27.1152 23.9839 27.1782 24.0078C27.2651 24.04 27.3438 24.0879 27.4067 24.1602C27.5171 24.272 27.5801 24.4321 27.5801 24.6001C27.5801 24.9521 27.3042 25.2319 26.9575 25.2319C26.6108 25.2319 26.3433 24.9521 26.3433 24.6001ZM32.6064 27.8799C32.2046 28.0479 31.8027 28.1919 31.4165 28.208C30.8179 28.2397 30.1641 27.9922 29.8096 27.688C29.2583 27.2158 28.8643 26.9521 28.6987 26.1279C28.6279 25.7759 28.6675 25.2319 28.7305 24.9199C28.8721 24.248 28.7144 23.8159 28.2495 23.4238C27.8716 23.104 27.3911 23.0161 26.8633 23.0161C26.666 23.0161 26.4849 22.9277 26.3511 22.856C26.1304 22.7441 25.9492 22.4639 26.1226 22.1201C26.1777 22.0078 26.4458 21.7358 26.5088 21.688C27.2256 21.272 28.0527 21.4077 28.8169 21.7197C29.5259 22.0161 30.0615 22.5601 30.834 23.3281C31.6216 24.2559 31.7632 24.5117 32.2124 25.208C32.5669 25.752 32.8901 26.312 33.1104 26.9521C33.2446 27.3521 33.0713 27.6802 32.6064 27.8799Z'

export function buildStatusWebviewHtml(params: {
  readonly cspSource: string
  readonly nonce: string
  readonly mode: 'connecting' | 'missing-dsh' | 'error'
  readonly title: string
  readonly detail: string
  readonly baseUrl?: string
  readonly showInstall?: boolean
  readonly showRetry?: boolean
  readonly showOpenWeb?: boolean
}): string {
  const esc = (raw: string): string => raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  const stateIcon = params.mode === 'connecting'
    ? `<progress class="spinner" aria-label="${esc(params.title)}"></progress>`
    : `<span class="state-dot state-${params.mode}" aria-hidden="true"></span>`
  const baseLine = params.baseUrl ? `<div class="endpoint">${esc(params.baseUrl)}</div>` : ''
  const installBtn = params.showInstall ? '<button id="install-dsh" class="btn-primary">一键安装 DSH</button>' : ''
  const retryBtn = params.showRetry ? `<button id="reconnect" class="${params.showInstall ? 'btn-secondary' : 'btn-primary'}">重新连接</button>` : ''
  const openWebBtn = params.showOpenWeb ? '<button id="open-web" class="btn-secondary">打开完整 DSH Web</button>' : ''
  const actionsHtml = installBtn || retryBtn || openWebBtn ? `<div class="actions">${installBtn}${retryBtn}${openWebBtn}</div>` : ''

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${params.nonce}'" />
  <title>DeepSeek Harness</title>
  <style>
    @property --arc-start {
      syntax: "<angle>";
      inherits: false;
      initial-value: 0deg;
    }
    @property --arc-end {
      syntax: "<angle>";
      inherits: false;
      initial-value: 0deg;
    }
    @property --progress-dash-animation {
      syntax: "*";
      inherits: false;
      initial-value: , progress-dash 2.6s ease-in-out infinite;
    }
    :root {
      color-scheme: light dark;
      --ds-accent: #7aaaff;
      --ds-accent-cta: #4176e6;
      --ds-bg: var(--vscode-sideBar-background, #151517);
      --ds-fg: var(--vscode-foreground, #f4f5f8);
      --ds-muted: var(--vscode-descriptionForeground, #8b909a);
      --ds-line: var(--vscode-panel-border, rgba(255, 255, 255, 0.1));
      --ds-surface: color-mix(in srgb, var(--ds-fg) 4.5%, var(--ds-bg));
      --ds-glow: color-mix(in srgb, var(--ds-accent) 18%, transparent);
    }
    body.vscode-light, body.vscode-high-contrast-light {
      --ds-accent: #4176e6;
      --ds-accent-cta: #4176e6;
      --ds-bg: var(--vscode-sideBar-background, #ffffff);
      --ds-fg: var(--vscode-foreground, #0f1115);
      --ds-muted: var(--vscode-descriptionForeground, #61666b);
      --ds-line: var(--vscode-panel-border, rgba(0, 0, 0, 0.1));
      --ds-surface: color-mix(in srgb, var(--ds-fg) 3.5%, var(--ds-bg));
      --ds-glow: color-mix(in srgb, var(--ds-accent) 12%, transparent);
    }
    * { box-sizing: border-box; }
    body {
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif);
      color: var(--ds-fg);
      background:
        radial-gradient(240px 180px at 50% 42%, var(--ds-glow), transparent 72%),
        var(--ds-bg);
      padding: 20px;
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      -webkit-font-smoothing: antialiased;
    }
    .splash {
      width: 100%;
      max-width: 280px;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 14px;
    }
    .mark-wrap {
      position: relative;
      display: grid;
      place-items: center;
      width: 56px;
      height: 56px;
      border-radius: 16px;
      background: var(--ds-surface);
      border: 1px solid var(--ds-line);
      color: var(--ds-accent);
      box-shadow: 0 12px 32px color-mix(in srgb, var(--ds-accent) 10%, transparent);
    }
    .mark-wrap.mode-error {
      color: var(--vscode-errorForeground, #e56b6f);
      border-color: color-mix(in srgb, var(--vscode-errorForeground, #e56b6f) 32%, var(--ds-line));
      box-shadow: none;
    }
    .mark-wrap.mode-missing-dsh {
      color: var(--ds-accent);
    }
    .whale {
      width: 34px;
      height: 34px;
      display: block;
    }
    @media (prefers-reduced-motion: no-preference) {
      .mark-wrap.mode-connecting {
        animation: whale-float 3.2s ease-in-out infinite;
      }
    }
    @keyframes whale-float {
      0%, 100% { transform: translateY(0); }
      50% { transform: translateY(-3px); }
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      line-height: 1;
    }
    .wordmark {
      font-size: 16px;
      font-weight: 600;
      letter-spacing: -0.02em;
      color: var(--ds-fg);
    }
    .badge {
      font-size: 9.5px;
      font-weight: 600;
      letter-spacing: 0.08em;
      padding: 2px 6px;
      border-radius: 4px;
      border: 1px solid var(--ds-line);
      color: var(--ds-muted);
      background: var(--ds-surface);
    }
    .status-row {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      margin-top: 2px;
    }
    .title {
      font-size: 13px;
      font-weight: 500;
      color: var(--ds-fg);
    }
    .state-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex: none;
    }
    .state-error { background: var(--vscode-errorForeground, #e56b6f); }
    .state-missing-dsh { background: var(--ds-accent); }
    progress.spinner:indeterminate::-webkit-progress-bar { display: none; background: none; }
    progress.spinner:indeterminate::-webkit-progress-value { display: none; background: none; }
    progress.spinner:indeterminate::-moz-progress-bar { display: none; background: none; }
    progress.spinner:indeterminate {
      --_from: calc(90deg + var(--arc-start, 0deg));
      --_to: calc(90deg + var(--arc-end, 145deg));
      --size: 14px;
      --thickness: 2px;
      --spinner-color: var(--ds-accent);
      --track-color: color-mix(in srgb, var(--ds-fg) 14%, transparent);
      --_used-spinner-duration: 1.3s;
      width: var(--size);
      height: var(--size);
      border-radius: 50%;
      appearance: none;
      flex: none;
      background: conic-gradient(from var(--_from), var(--spinner-color) calc(var(--_to) - var(--_from)), transparent 0) var(--track-color);
      animation: progress-spin var(--_used-spinner-duration) linear infinite var(--progress-dash-animation, );
    }
    @supports (background-clip: border-area) {
      progress.spinner:indeterminate {
        background-clip: border-area;
        border: var(--thickness) solid transparent;
        background-origin: border-box;
      }
    }
    @supports not (background-clip: border-area) {
      progress.spinner:indeterminate {
        --clip-boundary: calc(100% - var(--thickness));
        mask-image: radial-gradient(farthest-side, transparent var(--clip-boundary), black var(--clip-boundary));
        border: 0;
      }
    }
    @media (forced-colors: active) {
      progress.spinner:indeterminate {
        forced-color-adjust: none;
        --spinner-color: CanvasText;
        --track-color: Canvas;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      progress.spinner:indeterminate {
        --_used-spinner-duration: 6s;
        --progress-dash-animation: ;
        --arc-end: 145deg;
      }
    }
    @keyframes progress-spin { to { rotate: 1turn; } }
    @keyframes progress-dash {
      from { --arc-start: 0deg; --arc-end: 12deg; }
      50% { --arc-start: 96deg; --arc-end: 332deg; }
      to { --arc-start: 360deg; --arc-end: 372deg; }
    }
    .endpoint {
      font-family: var(--vscode-editor-font-family, ui-monospace, SFMono-Regular, Consolas, monospace);
      font-size: 11px;
      color: var(--ds-muted);
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--ds-surface);
      border: 1px solid var(--ds-line);
      word-break: break-all;
    }
    .meta {
      color: var(--ds-muted);
      font-size: 12px;
      line-height: 1.55;
      max-width: 248px;
      word-break: break-word;
    }
    .actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
      justify-content: center;
      margin-top: 6px;
    }
    button {
      border-radius: 8px;
      padding: 6px 14px;
      min-height: 32px;
      cursor: pointer;
      font-size: 12px;
      font-weight: 500;
      border: 1px solid transparent;
      transition: opacity 120ms ease, background-color 120ms ease, border-color 120ms ease;
    }
    button:focus-visible {
      outline: 2px solid var(--ds-accent);
      outline-offset: 2px;
    }
    button:disabled {
      opacity: 0.55;
      cursor: default;
    }
    .btn-primary {
      background: var(--ds-accent-cta);
      color: #ffffff;
    }
    .btn-primary:hover:not(:disabled) {
      background: color-mix(in srgb, var(--ds-accent-cta) 88%, #ffffff);
    }
    .btn-secondary {
      background: var(--ds-surface);
      color: var(--ds-fg);
      border-color: var(--ds-line);
    }
    .btn-secondary:hover:not(:disabled) {
      background: color-mix(in srgb, var(--ds-fg) 8%, var(--ds-bg));
    }
  </style>
</head>
<body>
  <main class="splash">
    <div class="mark-wrap mode-${params.mode}" aria-hidden="true">
      <svg class="whale" viewBox="0 0 50 50" fill="none">
        <path d="${DEEPSEEK_WHALE_PATH}" fill="currentColor" />
      </svg>
    </div>
    <div class="brand" aria-label="DeepSeek Harness">
      <span class="wordmark">deepseek</span>
      <span class="badge">HARNESS</span>
    </div>
    <div class="status-row">
      ${stateIcon}
      <span class="title">${esc(params.title)}</span>
    </div>
    ${baseLine}
    <div class="meta" id="status-detail" aria-live="polite">${esc(params.detail)}</div>
    ${actionsHtml}
  </main>
  <script nonce="${params.nonce}">
    const vscode = acquireVsCodeApi();
    const detail = document.getElementById('status-detail');
    document.getElementById('install-dsh')?.addEventListener('click', () => {
      const btn = document.getElementById('install-dsh');
      if (btn) btn.setAttribute('disabled', 'true');
      vscode.postMessage({ type: 'shell.installDsh' });
    });
    document.getElementById('reconnect')?.addEventListener('click', () => vscode.postMessage({ type: 'shell.reconnect' }));
    document.getElementById('open-web')?.addEventListener('click', () => vscode.postMessage({ type: 'shell.openFullWeb' }));
    window.addEventListener('message', (event) => {
      const msg = event.data;
      if (!msg || msg.type !== 'shell.status' || !msg.message || !detail) return;
      detail.textContent = msg.message;
    });
  </script>
</body>
</html>`
}

export function buildDisconnectedWebviewHtml(params: {
  readonly cspSource: string
  readonly nonce: string
  readonly baseUrl: string
  readonly reason: string
}): string {
  return buildStatusWebviewHtml({
    cspSource: params.cspSource,
    nonce: params.nonce,
    mode: 'error',
    title: '未连接到 dsh-vscode-bridge',
    baseUrl: params.baseUrl,
    detail: params.reason,
    showRetry: true,
    showOpenWeb: true,
  })
}
