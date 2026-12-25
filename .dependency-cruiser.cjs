module.exports = {
  forbidden: [
    {
      name: 'phicoding-no-circular',
      severity: 'error',
      comment: 'META_REF_ACYCLIC_01 / META_SURFACE_05: Dependency graph must stay acyclic.',
      from: { pathNot: '/tests/' },
      to: { circular: true },
    },
    {
      name: 'phicoding-interfaces-pure',
      severity: 'error',
      comment: 'META_SURFACE_01: interfaces/ may only reference interfaces/ or models/ or external/protocol types.',
      from: { path: '/interfaces/' },
      to: {
        path: '^packages/',
        pathNot: '(/interfaces/|/models/|packages/vscode-dsh-protocol/src/)',
      },
    },
    {
      name: 'phicoding-models-pure',
      severity: 'error',
      comment: 'META_SURFACE_04: models/ may only reference models/ or vscode-dsh-protocol models/interfaces.',
      from: { path: '/models/' },
      to: {
        path: '^packages/',
        pathNot: '(/models/|packages/vscode-dsh-protocol/src/(models|interfaces)/)',
      },
    },
    {
      name: 'phicoding-no-module-to-composition-root',
      severity: 'error',
      comment: 'META_SURFACE_05: Modules may never import their composition root or extension entrypoint.',
      from: {
        path: '^packages/[^/]+/src/[^/]+/',
        pathNot: '(/tests/|^packages/[^/]+/src/client/(index|extension)\\.ts$)',
      },
      to: {
        path: '^packages/[^/]+/src/(client/)?(composition|extension|index)\\.ts$',
      },
    },
    {
      name: 'phicoding-vscode-no-bridge-runtime-import',
      severity: 'error',
      comment: 'vscode-dsh-inside and dsh-vscode-bridge share only vscode-dsh-protocol.',
      from: { path: '^packages/vscode-dsh-inside/src/' },
      to: { path: '^packages/dsh-vscode-bridge/' },
    },
    {
      name: 'phicoding-bridge-no-vscode-import',
      severity: 'error',
      comment: 'dsh-vscode-bridge may never depend on vscode-dsh-inside.',
      from: { path: '^packages/dsh-vscode-bridge/src/' },
      to: { path: '^packages/vscode-dsh-inside/' },
    },
    {
      name: 'phicoding-no-turn-changes-to-vscode',
      severity: 'error',
      comment: 'dsh-turn-changes is an IDE-independent DSH engine plugin.',
      from: { path: '^packages/dsh-turn-changes/src/' },
      to: { path: '^packages/(vscode-dsh-inside|dsh-vscode-bridge)/' },
    },
    {
      name: 'phicoding-vscode-no-turn-changes-runtime-import',
      severity: 'error',
      comment: 'vscode-dsh-inside talks to dsh-turn-changes only via vscode-dsh-protocol routes and events.',
      from: { path: '^packages/vscode-dsh-inside/src/' },
      to: { path: '^packages/dsh-turn-changes/' },
    },
    {
      name: 'phicoding-transport-no-sibling-impl',
      severity: 'error',
      comment: 'META_SURFACE_05: transport may not import concrete implementations from context or diff.',
      from: { path: '^packages/vscode-dsh-inside/src/transport/' },
      to: { path: '^packages/vscode-dsh-inside/src/(context|diff)/(?!interfaces/|models/)' },
    },
    {
      name: 'phicoding-context-no-sibling-impl',
      severity: 'error',
      comment: 'META_SURFACE_05: context may not import concrete implementations from transport or diff.',
      from: { path: '^packages/vscode-dsh-inside/src/context/' },
      to: { path: '^packages/vscode-dsh-inside/src/(transport|diff)/(?!interfaces/|models/)' },
    },
    {
      name: 'phicoding-diff-no-sibling-impl',
      severity: 'error',
      comment: 'META_SURFACE_05: diff may not import concrete implementations from transport or context.',
      from: { path: '^packages/vscode-dsh-inside/src/diff/' },
      to: { path: '^packages/vscode-dsh-inside/src/(transport|context)/(?!interfaces/|models/)' },
    },
    {
      name: 'phicoding-views-depend-on-interfaces-or-models',
      severity: 'error',
      comment: 'views/ reads interfaces/ and models/, never concrete implementations from sibling modules.',
      from: { path: '^packages/vscode-dsh-inside/src/views/' },
      to: {
        path: '^packages/vscode-dsh-inside/src/(transport|context|diff)/(?!interfaces/|models/)',
      },
    },
    {
      name: 'phicoding-protocol-is-bottom',
      severity: 'error',
      comment: 'vscode-dsh-protocol is the bottom layer and may not import sibling packages.',
      from: { path: '^packages/vscode-dsh-protocol/src/' },
      to: {
        path: '^packages/(?!vscode-dsh-protocol/)',
      },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(^|/)node_modules(/|$)|(^|/)dist(/|$)|(^|/)lib(/|$)|/tests/' },
    tsPreCompilationDeps: false,
    tsConfig: { fileName: 'tsconfig.base.json' },
    enhancedResolveOptions: {
      extensions: ['.ts', '.tsx', '.js', '.mjs', '.json'],
    },
  },
}
