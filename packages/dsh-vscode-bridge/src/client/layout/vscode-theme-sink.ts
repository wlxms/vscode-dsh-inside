import type { VscodeThemeMode } from '@vscode-dsh-inside/protocol'
import type { IThemeSink } from '../interfaces/vscode-shell.js'
import {
  CHIP_TRAY_ELEMENT_ID,
  COMPACT_SHELL_STYLE_ID,
  TAB_MODE_STYLE_ID,
  WORKSPACE_FILTER_STYLE_ID,
} from '../models/shell-messages.js'

const COMPACT_CSS = `
html[data-dsh-vscode-shell="active"] {
  --dsh-bg: var(--vscode-sideBar-background, #1e1e1e);
  --dsh-surface: var(--vscode-editor-background, #1e1e1e);
  --dsh-fg: var(--vscode-foreground, #cccccc);
  --dsh-border: var(--vscode-panel-border, #333333);
  --dsh-composer-side-clearance: 6px !important;
  --dsh-chat-aside-gutter: 0px !important;
  --dsh-composer-dock-inset: 0px !important;
}
html[data-dsh-vscode-shell="active"] body {
  margin: 0 !important;
  padding: 0 !important;
  background: var(--vscode-sideBar-background, var(--dsh-bg));
  color: var(--vscode-foreground, var(--dsh-fg));
}
html[data-dsh-vscode-shell="active"] .dshRestartNotice,
html[data-dsh-vscode-shell="active"] [data-testid="workspace-picker"],
html[data-dsh-vscode-shell="active"] [data-slot="conversation.hero.workspace"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="添加工作区"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="Add workspace"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="ワークスペースを追加"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="Agregar espacio de trabajo"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="Ajouter un espace de travail"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="Arbeitsbereich hinzufügen"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="Добавить рабочую область"],
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] button[aria-label="Adicionar espaço de trabalho"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="选择工作区"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="Choose workspace"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="ワークスペースを選択"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="Elige espacio de trabajo"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="Choisir un espace de travail"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="Wählen Sie einen Arbeitsbereich"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="Выберите рабочее пространство"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"][aria-label="Escolha o espaço de trabalho"],
html[data-dsh-vscode-shell="active"] button[aria-haspopup="menu"]:has([class*="_workspaceLabel"]) {
  display: none !important;
}
html[data-dsh-vscode-shell="active"] button {
  max-width: none;
}
html[data-dsh-vscode-shell="active"]:not([data-dsh-vscode-tab-mode="active"]) [data-rightbar-col],
html[data-dsh-vscode-shell="active"]:not([data-dsh-vscode-tab-mode="active"]) [data-sidebar-right-panel] {
  display: none !important;
}
html[data-dsh-vscode-shell="active"]:not([data-dsh-vscode-tab-mode="active"]) [class*="centerCol"] {
  grid-column: 2 / -1 !important;
}
html[data-dsh-vscode-shell="active"] [role="main"] {
  padding-inline: 2px;
}
html[data-dsh-vscode-shell="active"] [data-slot="conversation.composer"] [class*="footer"],
html[data-dsh-vscode-shell="active"] [data-slot="conversation.input.activity"] {
  flex-wrap: wrap;
  overflow: hidden;
}
#${CHIP_TRAY_ELEMENT_ID} {
  position: fixed;
  left: 10px;
  right: 10px;
  bottom: 92px;
  z-index: 9999;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  pointer-events: auto;
}
#${CHIP_TRAY_ELEMENT_ID} .dsh-vscode-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--vscode-badge-background, #2d3748);
  color: var(--vscode-badge-foreground, #e2e8f0);
  border: 1px solid var(--vscode-panel-border, transparent);
}
#${CHIP_TRAY_ELEMENT_ID} .dsh-vscode-chip button {
  all: unset;
  cursor: pointer;
  opacity: 0.75;
}
`

const TAB_MODE_CSS = `
html[data-dsh-vscode-tab-mode="active"] [class*="sidebarCol"],
html[data-dsh-vscode-tab-mode="active"] [class*="centerCol"],
html[data-dsh-vscode-tab-mode="active"] [class*="handle"],
html[data-dsh-vscode-tab-mode="active"] [class*="leadingSeat"] {
  display: none !important;
}
html[data-dsh-vscode-tab-mode="active"] [data-rightbar-col],
html[data-dsh-vscode-tab-mode="active"] [data-rightbar-col] > *,
html[data-dsh-vscode-tab-mode="active"] [data-sidebar-right-open] {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  max-width: none !important;
  --dsh-sidebar-right-panel-width: 100vw !important;
  pointer-events: auto !important;
}
html[data-dsh-vscode-tab-mode="active"] [data-sidebar-right-open] [data-dockkit-host="dock"] {
  position: fixed !important;
  inset: 0 !important;
  width: 100vw !important;
  height: 100vh !important;
  transform: none !important;
  visibility: visible !important;
}
`

export class VscodeThemeSink implements IThemeSink {
  applyTheme(mode: VscodeThemeMode): void {
    document.documentElement.dataset.theme = mode
    document.documentElement.dataset.dshVscodeShell = 'active'
  }

  installCompactStyles(): () => void {
    const existing = document.getElementById(COMPACT_SHELL_STYLE_ID)
    if (existing) return () => {}

    const style = document.createElement('style')
    style.id = COMPACT_SHELL_STYLE_ID
    style.textContent = COMPACT_CSS
    document.head.appendChild(style)
    document.documentElement.dataset.dshVscodeShell = 'active'

    return () => {
      style.remove()
      delete document.documentElement.dataset.dshVscodeShell
    }
  }

  applyWorkspaceFilter(workspaceId: string): () => void {
    const escaped = workspaceId.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    const css = `
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] [class*="_groupSection"]:not(:has([data-row-key="workspace:${escaped}"])),
html[data-dsh-vscode-shell="active"] [data-slot="sidebar.workspaces"] [class*="_groupSection"]:has([data-row-key="workspace:${escaped}"]) [class*="_groupSection"]:not(:has([data-row-key="workspace:${escaped}"])) {
  display: none !important;
}
`
    const existing = document.getElementById(WORKSPACE_FILTER_STYLE_ID)
    const style = existing ?? document.createElement('style')
    style.id = WORKSPACE_FILTER_STYLE_ID
    style.textContent = css
    if (!existing) document.head.appendChild(style)
    document.documentElement.dataset.dshVscodeWorkspaceId = workspaceId

    return () => {
      style.remove()
      delete document.documentElement.dataset.dshVscodeWorkspaceId
    }
  }

  installTabModeStyles(): () => void {
    const existing = document.getElementById(TAB_MODE_STYLE_ID)
    if (existing) {
      document.documentElement.dataset.dshVscodeTabMode = 'active'
      return () => {}
    }

    const style = document.createElement('style')
    style.id = TAB_MODE_STYLE_ID
    style.textContent = TAB_MODE_CSS
    document.head.appendChild(style)
    document.documentElement.dataset.dshVscodeTabMode = 'active'

    return () => {
      style.remove()
      delete document.documentElement.dataset.dshVscodeTabMode
    }
  }
}
