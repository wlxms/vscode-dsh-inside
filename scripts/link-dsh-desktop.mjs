import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const DEFAULT_PROFILE_DIR = path.join(process.env.APPDATA ?? '', 'dsh-desktop', 'harness', 'profiles', 'desktop')

const PLUGIN_PACKAGES = [
  { name: '@vscode-dsh-inside/dsh-turn-changes', dir: 'dsh-turn-changes' },
  { name: '@vscode-dsh-inside/dsh-vscode-bridge', dir: 'dsh-vscode-bridge' },
]

const RETIRED_PACKAGES = [
  '@vscode-dsh-inside/dsh-client-ui-turn-changes',
  '@vscode-dsh-inside/dsh-client-ui-vscode-shell',
]

function parseProfileDir() {
  const args = process.argv.slice(2)
  const idx = args.indexOf('--profile-dir')
  if (idx >= 0 && args[idx + 1]) return path.resolve(args[idx + 1])
  return DEFAULT_PROFILE_DIR
}

function sameTarget(linkPath, expectedTarget) {
  try {
    return path.resolve(realpathSync.native(linkPath)).toLowerCase() === path.resolve(realpathSync.native(expectedTarget)).toLowerCase()
  } catch {
    return false
  }
}

function ensureJunction(linkPath, targetDir) {
  if (existsSync(linkPath)) {
    if (sameTarget(linkPath, targetDir)) {
      console.log(`LINK_OK=${linkPath} -> ${targetDir}`)
      return
    }
    const stat = lstatSync(linkPath)
    if (!stat.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite non-symlink directory: ${linkPath}`)
    }
    rmSync(linkPath, { recursive: true, force: true })
  }

  mkdirSync(path.dirname(linkPath), { recursive: true })
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  symlinkSync(targetDir, linkPath, linkType)
  console.log(`LINK_CREATED=${linkPath} -> ${targetDir}`)
}

function removeRetiredPackage(profileDir, packageName) {
  const linkPath = path.join(profileDir, 'node_modules', ...packageName.split('/'))
  let stat
  try {
    stat = lstatSync(linkPath)
  } catch {
    return
  }
  if (stat.isSymbolicLink()) {
    rmSync(linkPath, { recursive: true, force: true })
    console.log(`LINK_REMOVED=${linkPath}`)
  }
}

function timestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

function run() {
  const profileDir = parseProfileDir()
  const pkgPath = path.join(profileDir, 'package.json')
  if (!existsSync(pkgPath)) {
    throw new Error(`DSH profile package.json not found: ${pkgPath}`)
  }

  const nmScopeDir = path.join(profileDir, 'node_modules', '@vscode-dsh-inside')
  mkdirSync(nmScopeDir, { recursive: true })

  for (const plugin of PLUGIN_PACKAGES) {
    const sourceDir = path.join(ROOT, 'packages', plugin.dir)
    if (!existsSync(path.join(sourceDir, 'package.json'))) {
      throw new Error(`Missing plugin package.json: ${sourceDir}`)
    }
    const linkPath = path.join(profileDir, 'node_modules', ...plugin.name.split('/'))
    ensureJunction(linkPath, sourceDir)
  }

  for (const retired of RETIRED_PACKAGES) {
    removeRetiredPackage(profileDir, retired)
  }

  const rawText = readFileSync(pkgPath, 'utf8')
  const pkg = JSON.parse(rawText)
  const dependencies = { ...(pkg.dependencies ?? {}) }
  const dshObj = { ...(pkg.dsh ?? {}) }
  const profileObj = { ...(dshObj.profile ?? {}) }
  let bundles = [...(profileObj.bundles ?? [])]
  let changed = false

  for (const retired of RETIRED_PACKAGES) {
    if (retired in dependencies) {
      delete dependencies[retired]
      changed = true
    }
    if (bundles.includes(retired)) {
      bundles = bundles.filter(entry => entry !== retired)
      changed = true
    }
  }

  for (const plugin of PLUGIN_PACKAGES) {
    const sourceDir = path.join(ROOT, 'packages', plugin.dir).replace(/\\/g, '/')
    const linkSpec = `link:${sourceDir}`
    if (dependencies[plugin.name] !== linkSpec) {
      dependencies[plugin.name] = linkSpec
      changed = true
    }
    if (!bundles.includes(plugin.name)) {
      bundles.push(plugin.name)
      changed = true
    }
  }

  if (!changed) {
    console.log(`PROFILE_ALREADY_UP_TO_DATE=${pkgPath}`)
    return
  }

  const backupPath = `${pkgPath}.bak-vscode-dsh-inside-${timestampSlug()}`
  copyFileSync(pkgPath, backupPath)
  console.log(`BACKUP_WRITTEN=${backupPath}`)

  const nextPkg = {
    ...pkg,
    dependencies,
    dsh: {
      ...dshObj,
      profile: {
        ...profileObj,
        bundles,
      },
    },
  }
  writeFileSync(pkgPath, `${JSON.stringify(nextPkg, null, 2)}\n`, 'utf8')
  console.log(`PROFILE_UPDATED=${pkgPath}`)
}

run()
