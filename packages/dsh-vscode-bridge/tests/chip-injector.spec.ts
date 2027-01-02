import { describe, expect, it, vi } from 'vitest'
import { ComposerChipSink, tryInsertIntoComposer } from '../src/client/composer/chip-injector.js'

describe('ComposerChipSink & tryInsertIntoComposer', () => {
  it('prefers [data-composer-input][contenteditable="true"], places caret inside it, and falls back to paste event when execCommand returns false', () => {
    const dispatched: Array<{ type: string; defaultPrevented: boolean }> = []
    let focused = false
    let rangeSet = false

    const otherEditable = {
      textContent: 'bubble',
      focus: vi.fn(),
      contains: () => false,
    }
    const composer = {
      textContent: 'hello',
      focus: vi.fn(() => { focused = true }),
      contains: (node: unknown) => node === composer,
      dispatchEvent: vi.fn((ev: Event) => {
        if (ev.type === 'paste') ev.preventDefault()
        dispatched.push({ type: ev.type, defaultPrevented: ev.defaultPrevented })
        return !ev.defaultPrevented
      }),
    }

    const fakeRange = {
      selectNodeContents: vi.fn(),
      collapse: vi.fn(),
    }
    const fakeSelection = {
      rangeCount: 0,
      anchorNode: null as unknown,
      anchorOffset: 0,
      removeAllRanges: vi.fn(),
      addRange: vi.fn(() => {
        rangeSet = true
        fakeSelection.rangeCount = 1
        fakeSelection.anchorNode = composer
        fakeSelection.anchorOffset = 5
      }),
    }

    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    const prevDt = globalThis.DataTransfer
    const prevClip = globalThis.ClipboardEvent
    const prevHtmlTa = globalThis.HTMLTextAreaElement

    class FakeDataTransfer {
      data = new Map<string, string>()
      setData(k: string, v: string) { this.data.set(k, v) }
      getData(k: string) { return this.data.get(k) ?? '' }
    }
    class FakeClipboardEvent {
      type: string
      defaultPrevented = false
      clipboardData: FakeDataTransfer
      constructor(type: string, init: { clipboardData: FakeDataTransfer }) {
        this.type = type
        this.clipboardData = init.clipboardData
      }
      preventDefault() { this.defaultPrevented = true }
    }
    class FakeTextArea {}

    vi.stubGlobal('HTMLTextAreaElement', FakeTextArea)
    vi.stubGlobal('DataTransfer', FakeDataTransfer)
    vi.stubGlobal('ClipboardEvent', FakeClipboardEvent)
    vi.stubGlobal('window', { getSelection: () => fakeSelection })
    vi.stubGlobal('document', {
      querySelector: (selector: string) => (selector.includes('data-composer-input') ? composer : otherEditable),
      createRange: () => fakeRange,
      execCommand: vi.fn(() => false),
    })

    try {
      expect(tryInsertIntoComposer('@src/a.ts')).toBe(true)
      expect(focused).toBe(true)
      expect(rangeSet).toBe(true)
      expect(fakeRange.selectNodeContents).toHaveBeenCalledWith(composer)
      expect(dispatched).toEqual([{ type: 'paste', defaultPrevented: true }])
    } finally {
      vi.stubGlobal('document', prevDoc)
      vi.stubGlobal('window', prevWin)
      vi.stubGlobal('DataTransfer', prevDt)
      vi.stubGlobal('ClipboardEvent', prevClip)
      vi.stubGlobal('HTMLTextAreaElement', prevHtmlTa)
    }
  })

  it('keeps chips in fallback tray when no composer element exists', () => {
    const prevDoc = globalThis.document
    const children: Array<Record<string, unknown>> = []
    const mkEl = (tag: string): Record<string, unknown> => ({
      tag,
      id: '',
      className: '',
      innerHTML: '',
      textContent: '',
      title: '',
      type: '',
      children: [] as Array<Record<string, unknown>>,
      appendChild(child: Record<string, unknown>) {
        (this.children as Array<Record<string, unknown>>).push(child)
        return child
      },
      addEventListener() {},
      remove() {},
    })
    vi.stubGlobal('document', {
      querySelector: () => null,
      createElement: (tag: string) => mkEl(tag),
      body: {
        appendChild: (el: Record<string, unknown>) => { children.push(el); return el },
      },
    })
    try {
      const sink = new ComposerChipSink()
      sink.insert([{ kind: 'file', label: 'a.ts', inlineToken: '@a.ts', chip: { kind: 'file', path: 'a.ts' } }])
      expect(children.length).toBe(1)
      expect((children[0].children as Array<Record<string, unknown>>).length).toBe(1)
      sink.dispose()
    } finally {
      vi.stubGlobal('document', prevDoc)
    }
  })
})
