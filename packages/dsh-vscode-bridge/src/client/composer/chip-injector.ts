import type { SerializedPromptChip } from '@vscode-dsh-inside/protocol'
import type { IChipSink } from '../interfaces/vscode-shell.js'
import { CHIP_TRAY_ELEMENT_ID } from '../models/shell-messages.js'

function tryInsertIntoComposer(text: string): boolean {
  const active = document.querySelector('[contenteditable="true"], textarea')
  if (!active) return false
  if (active instanceof HTMLTextAreaElement) {
    const start = active.selectionStart ?? active.value.length
    const end = active.selectionEnd ?? active.value.length
    const prefix = start > 0 && !active.value[start - 1]?.match(/\s/) ? ' ' : ''
    const next = `${active.value.slice(0, start)}${prefix}${text} ${active.value.slice(end)}`
    active.value = next
    active.dispatchEvent(new Event('input', { bubbles: true }))
    return true
  }

  if (active instanceof HTMLElement) {
    active.focus()
    const inserted = document.execCommand('insertText', false, `${text} `)
    return inserted
  }

  return false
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
