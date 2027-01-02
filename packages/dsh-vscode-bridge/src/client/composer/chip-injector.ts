import type { SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipSink } from '../interfaces/vscode-shell.js'
import { CHIP_TRAY_ELEMENT_ID } from '../models/shell-messages.js'

function findComposerElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    '[data-composer-input][contenteditable="true"], [data-composer-card] [contenteditable="true"], [contenteditable="true"], textarea',
  )
}

function moveCaretToEnd(element: HTMLElement): void {
  const selection = window.getSelection?.()
  if (!selection) return
  if (selection.rangeCount > 0 && element.contains(selection.anchorNode)) return
  const range = document.createRange()
  range.selectNodeContents(element)
  range.collapse(false)
  selection.removeAllRanges()
  selection.addRange(range)
}

function needsLeadingSpace(beforeText: string): boolean {
  if (beforeText.length === 0) return false
  return !/\s$/.test(beforeText)
}

function tryPasteIntoEditable(element: HTMLElement, payload: string): boolean {
  if (typeof DataTransfer === 'undefined' || typeof ClipboardEvent === 'undefined') return false
  try {
    const dt = new DataTransfer()
    dt.setData('text/plain', payload)
    const pasteEvent = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    })
    element.dispatchEvent(pasteEvent)
    return pasteEvent.defaultPrevented
  } catch {
    return false
  }
}

export function tryInsertIntoComposer(text: string): boolean {
  const active = findComposerElement()
  if (!active) return false
  if (active instanceof HTMLTextAreaElement) {
    const start = active.selectionStart ?? active.value.length
    const end = active.selectionEnd ?? active.value.length
    const prefix = needsLeadingSpace(active.value.slice(0, start)) ? ' ' : ''
    const next = `${active.value.slice(0, start)}${prefix}${text} ${active.value.slice(end)}`
    active.value = next
    active.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }

  active.focus({ preventScroll: true })
  moveCaretToEnd(active)
  const beforeText = active.textContent ?? ''
  const selection = window.getSelection?.()
  const caretText = selection && selection.rangeCount > 0 && active.contains(selection.anchorNode)
    ? (selection.anchorNode?.textContent ?? '').slice(0, selection.anchorOffset)
    : beforeText
  const payload = `${needsLeadingSpace(caretText) ? ' ' : ''}${text} `

  const execOk = typeof document.execCommand === 'function' && document.execCommand('insertText', false, payload)
  if (execOk) return true
  return tryPasteIntoEditable(active, payload)
}

export class ComposerChipSink implements IChipSink {
  private readonly structuredChips: SerializedPromptChip[] = []
  private tray: HTMLDivElement | undefined

  insert(chips: readonly SerializedPromptChip[]): void {
    for (const chip of chips) {
      if (chip.inlineToken && tryInsertIntoComposer(chip.inlineToken)) {
        if (!chip.contextBlock) continue
      }
      this.structuredChips.push(chip)
    }
    this.renderTray()
  }

  dispose(): void {
    this.structuredChips.length = 0
    this.tray?.remove()
    this.tray = undefined
  }

  private renderTray(): void {
    if (this.structuredChips.length === 0) {
      this.tray?.remove()
      this.tray = undefined
      return
    }

    if (!this.tray) {
      const el = document.createElement('div')
      el.id = CHIP_TRAY_ELEMENT_ID
      document.body.appendChild(el)
      this.tray = el
    }

    this.tray.innerHTML = ''
    this.structuredChips.forEach((chip, index) => {
      const pill = document.createElement('span')
      pill.className = 'dsh-vscode-chip'
      const text = document.createElement('span')
      text.textContent = chip.label
      pill.appendChild(text)

      const removeBtn = document.createElement('button')
      removeBtn.type = 'button'
      removeBtn.textContent = '×'
      removeBtn.title = 'Remove chip'
      removeBtn.addEventListener('click', () => {
        this.structuredChips.splice(index, 1)
        this.renderTray()
      })
      pill.appendChild(removeBtn)
      this.tray?.appendChild(pill)
    })
  }
}
