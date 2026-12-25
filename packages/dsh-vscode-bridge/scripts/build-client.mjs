import { build } from 'esbuild'

const PLUGIN_ID = '@vscode-dsh-inside/dsh-vscode-bridge'

await build({
  entryPoints: ['src/client/index.ts'],
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  outfile: 'dist/client.js',
  sourcemap: true,
  banner: {
    js: `window.__ModuleLoader__.load({id:${JSON.stringify(PLUGIN_ID)},factory:require=>{var module={exports:{}};var exports=module.exports;Object.defineProperty(exports,Symbol.toStringTag,{value:"Module"});`,
  },
  footer: {
    js: 'return module.exports}});',
  },
})
