import type * as vscode from 'vscode'
import { composeExtension } from './composition.js'

export function activate(context: vscode.ExtensionContext): void {
  composeExtension(context)
}

export function deactivate(): void {}
