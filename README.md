# vscode-dsh-inside

Use the live **DeepSeek Harness (0.3.x)** Web Client runtime inside the VSCode **secondarySidebar** (`DSH Agent`, Antigravity layout) with full plugin custom rendering, DSH-side git-free per-turn change tracking/review dock, native `vscode.diff` Accept/Reject toolbar, hidden built-in workspace picker, coderef file/terminal jumps, and drag-and-drop prompt chips.

## Design Philosophy (`phicoding`)

- **最小完备，信息单向**：`vscode-dsh-protocol` ← DSH plugins (`dsh-turn-changes`, `dsh-vscode-bridge`) & VSCode modules (`transport`, `context`, `diff`, `views`) ← `composition.ts`.
- **Plugin-specialized naming**: `dsh-turn-changes`, `dsh-vscode-bridge`, `vscode-dsh-protocol`, `vscode-dsh-inside`, `/dsh-turn-changes/*`, `/dsh-vscode-bridge/*`, `dsh-vscode-diff://`, `dshVscodeInside.*`.
- **Decoupled DSH change engine**: `dsh-turn-changes` owns SHA-256 content-addressed snapshots under `$DSH_HOME/turn-changes/blobs`, persistent per-session index, cascading rollback, and loopback-guarded HTTP routes `/dsh-turn-changes/*` without depending on `dsh-vscode-bridge`.
- **Unified rendering layer (`dsh-delivery-tree`)**: External symlinked DSH Client plugin provides the delivery tree, session review tree, Copilot-style bubble-edit rollback panel, and built-in `turnChangesUi` service whose default diff opener opens DSH right-sidebar diff (`dsh-resource://changes-review/session/...`).
- **Merged VSCode bridge (`dsh-vscode-bridge`)**: Host (`.`) serves `/dsh-vscode-bridge/*` and `/dsh-vscode-bridge/ws`; Client (`./client`) adapts VSCode theme, hides built-in workspace pickers, binds `workspaceRoot`, injects chips, overrides `turnChangesUi` diff opening with `vscode.diff`, and injects `coderef` openers for VS Code file/line jumps and integrated terminal prefill.
- **Git-free per-turn change history**: SHA-256 snapshots never invoke `git` or touch `.git` directories/pointer files — safe in non-git folders, git subdirectories, nested repos, submodules, and worktrees.
- **Real DSH runtime hosting**: injects official `globalThis.__DSH_TRANSPORT__` (`fetch`, `openStream`, `loadBundle`, `ownsHost: true`) with CSP-safe `asWebviewUri` bundle caching (`'unsafe-eval'` strictly for `dsh-web-frontend@0.3.0-rc.4` Cordis expression evaluation).

## Packages

| Package | Role |
| --- | --- |
| `packages/vscode-dsh-protocol` | Zero-dependency shared contracts, routes, chip & change models |
| `packages/dsh-turn-changes` | Independent DSH Host plugin owning git-free per-turn snapshots, index, cascading rollback, and `/dsh-turn-changes/*` |
| `packages/dsh-vscode-bridge` | Merged DSH Host (`.`) + Client (`./client`) plugin serving `/dsh-vscode-bridge/*`, `/dsh-vscode-bridge/ws`, theme/workspace lock, chip injection, `vscode.diff` opener override, and `coderef` VS Code file/terminal openers |
| `packages/vscode-dsh-inside` | Thin VSCode shell (`secondarySidebar` full-height `DSH Agent`, `BridgeTurnChangesClient`, `dsh-vscode-diff://`, Status Bar QuickPick, `editor/title` Accept/Reject, `addDependency` QuickPick) |

## Verification

```sh
pnpm run check
```

Runs:
1. `check:arch` — `scripts/check-phicoding-ts.mjs` + `dependency-cruiser`
2. `check:lint` — `eslint` (enforces `no-else`, `no-switch`, `no-enum`, type-only imports)
3. `typecheck` — `tsc --noEmit` across all packages
4. `test` — `vitest run`
5. `build` — compiles protocol/bridge/shell and bundles the VSCode extension

## Mounting into DeepSeek Harness (0.3.x)

Use the generated [cordis.patch.yml](./cordis.patch.yml) overlay with your DSH `0.3.x` runtime:

```sh
dsh web --patch <path-to-vscode-dsh-inside>/cordis.patch.yml
```
