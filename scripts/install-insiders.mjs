import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { watch } from 'node:fs'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateRawSync } from 'node:zlib'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const EXT_DIR = path.join(ROOT, 'packages', 'vscode-dsh-inside')
const OUT_DIR = path.join(EXT_DIR, 'dist')

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i += 1) {
  let c = i
  for (let bit = 0; bit < 8; bit += 1) {
    c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  }
  CRC_TABLE[i] = c >>> 0
}

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function xmlEscape(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildZip(entries) {
  const localParts = []
  const centralParts = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name.replace(/\\/g, '/'), 'utf8')
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8')
    const compBuf = deflateRawSync(rawBuf)
    const sum = crc32(rawBuf)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(sum, 14)
    local.writeUInt32LE(compBuf.length, 18)
    local.writeUInt32LE(rawBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    localParts.push(local, nameBuf, compBuf)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(8, 10)
    central.writeUInt32LE(sum, 16)
    central.writeUInt32LE(compBuf.length, 20)
    central.writeUInt32LE(rawBuf.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.length + nameBuf.length + compBuf.length
  }

  const centralSize = centralParts.reduce((total, part) => total + part.length, 0)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralSize, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, ...centralParts, eocd])
}

function collectMediaEntries(mediaDir, prefix) {
  const entries = []
  for (const item of readdirSync(mediaDir, { withFileTypes: true })) {
    const full = path.join(mediaDir, item.name)
    const rel = `${prefix}/${item.name}`
    if (item.isDirectory()) {
      entries.push(...collectMediaEntries(full, rel))
      continue
    }
    entries.push({ name: rel, data: readFileSync(full) })
  }
  return entries
}

function buildContentTypesXml() {
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".cjs" ContentType="application/javascript" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".map" ContentType="application/json" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
`
}

function buildManifestXml(pkg) {
  const id = xmlEscape(pkg.name)
  const publisher = xmlEscape(pkg.publisher)
  const version = xmlEscape(pkg.version)
  const displayName = xmlEscape(pkg.displayName ?? pkg.name)
  const description = xmlEscape(pkg.description ?? '')
  const engine = xmlEscape(pkg.engines?.vscode ?? '^1.96.0')

  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${id}" Version="${version}" Publisher="${publisher}" />
    <DisplayName>${displayName}</DisplayName>
    <Description xml:space="preserve">${description}</Description>
    <Categories>Other</Categories>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${engine}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
  </Assets>
</PackageManifest>
`
}

function runStep(cmd, args, label) {
  const isWinCmd = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)
  const result = isWinCmd
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', cmd, ...args], { cwd: ROOT, stdio: 'inherit' })
    : spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' })

  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${label} failed with exit code ${result.status}`)
  }
}

function packageAndInstall(skipBuild) {
  if (!skipBuild) {
    const pnpmBin = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
    runStep(pnpmBin, ['run', 'build'], 'pnpm run build')
  }

  const pkg = JSON.parse(readFileSync(path.join(EXT_DIR, 'package.json'), 'utf8'))
  const runtimePkg = { ...pkg }
  delete runtimePkg.dependencies
  delete runtimePkg.devDependencies
  delete runtimePkg.scripts

  const entries = [
    { name: '[Content_Types].xml', data: buildContentTypesXml() },
    { name: 'extension.vsixmanifest', data: buildManifestXml(pkg) },
    { name: 'extension/package.json', data: JSON.stringify(runtimePkg, null, 2) },
    { name: 'extension/README.md', data: readFileSync(path.join(ROOT, 'README.md')) },
    { name: 'extension/dist/extension.cjs', data: readFileSync(path.join(OUT_DIR, 'extension.cjs')) },
    { name: 'extension/dist/extension.cjs.map', data: readFileSync(path.join(OUT_DIR, 'extension.cjs.map')) },
    ...collectMediaEntries(path.join(EXT_DIR, 'media'), 'extension/media'),
  ]

  mkdirSync(OUT_DIR, { recursive: true })
  const vsixPath = path.join(OUT_DIR, `${pkg.name}-${pkg.version}.vsix`)
  const zipBytes = buildZip(entries)
  writeFileSync(vsixPath, zipBytes)
  console.log(`VSIX_PACKAGED=${vsixPath} bytes=${zipBytes.byteLength}`)

  const codeBin = process.platform === 'win32' ? 'code-insiders.cmd' : 'code-insiders'
  runStep(codeBin, ['--install-extension', vsixPath, '--force'], 'code-insiders --install-extension')
  console.log(`INSIDERS_INSTALLED=${pkg.publisher}.${pkg.name}@${pkg.version}`)
}

function shouldIgnore(filename) {
  const normalized = String(filename ?? '').replace(/\\/g, '/')
  return /(^|\/)(dist|lib|node_modules|\.dsh-runtime|\.cache)(\/|$)|\.vsix$|\.tsbuildinfo$/i.test(normalized)
}

function startWatch() {
  let timer
  let running = false
  let pending = false

  const trigger = () => {
    if (running) {
      pending = true
      return
    }
    running = true
    try {
      packageAndInstall(false)
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
    } finally {
      running = false
      if (pending) {
        pending = false
        timer = setTimeout(trigger, 400)
      }
    }
  }

  console.log('WATCHING_PACKAGES_FOR_INSIDERS_REINSTALL=true')
  watch(path.join(ROOT, 'packages'), { recursive: true }, (_event, filename) => {
    if (!filename || shouldIgnore(filename)) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(trigger, 800)
  })
}

const args = new Set(process.argv.slice(2))
packageAndInstall(args.has('--skip-build'))
if (args.has('--watch')) startWatch()
