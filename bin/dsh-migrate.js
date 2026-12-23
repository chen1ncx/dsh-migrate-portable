#!/usr/bin/env node
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { pipeline } from 'node:stream/promises'

const MAGIC = Buffer.from('DSHMIG01')
const HEADER_SIZE = 36
const DEFAULT_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const MAX_META = 128 * 1024
const usage = `Usage:
  dsh-migrate export --out FILE --workspace DIR [--home DIR] [--include PATH ...] [--go-url URL] [--passphrase-file FILE]
  dsh-migrate inspect --in FILE [--passphrase-file FILE]
  dsh-migrate restore --in FILE --confirm-replace [--passphrase-file FILE] [--map OLD=NEW ...]

Run restore only with DSH stopped. Set DSH_MIGRATE_PASSPHRASE or use a mode-0600 passphrase file.
The archive contains credentials: share the passphrase over a separate channel.`

function fail(message) { throw new Error(message) }
function argsOf(argv) {
  const [command, ...rest] = argv
  const opts = { include: [], map: [] }
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i]
    if (key === '--confirm-replace') { opts.confirm = true; continue }
    if (key === '--include' || key === '--map') {
      if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) fail(`Missing value for ${key}`)
      opts[key.slice(2)].push(rest[++i]); continue
    }
    if (!['--out', '--in', '--workspace', '--home', '--passphrase-file', '--go-url'].includes(key)) fail(`Unknown option: ${key}`)
    if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) fail(`Missing value for ${key}`)
    opts[key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = rest[++i]
  }
  return { command, opts }
}
async function passphrase(opts) {
  if (opts.passphraseFile) {
    const stat = await fsp.stat(opts.passphraseFile)
    if (process.platform !== 'win32' && (stat.mode & 0o077)) fail('Passphrase file must be owner-only (chmod 600)')
    return (await fsp.readFile(opts.passphraseFile, 'utf8')).replace(/\r?\n$/, '')
  }
  const value = process.env.DSH_MIGRATE_PASSPHRASE
  if (!value) fail('Set DSH_MIGRATE_PASSPHRASE or --passphrase-file')
  return value
}
function keyFor(secret, salt) { return new Promise((resolve, reject) => crypto.scrypt(secret, salt, 32, { N: 1 << 17, maxmem: 256 << 20 }, (e, key) => e ? reject(e) : resolve(key))) }
async function writeChunk(handle, chunk) {
  let position = 0
  while (position < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, position, chunk.length - position)
    if (!bytesWritten) fail('Could not write archive payload')
    position += bytesWritten
  }
}
async function record(handle, meta, filename) {
  const header = Buffer.from(JSON.stringify(meta) + '\n')
  if (header.length > MAX_META) fail('Metadata too large')
  await writeChunk(handle, header)
  if (filename) {
    const input = await fsp.open(filename, 'r')
    try {
      const buf = Buffer.alloc(1024 * 1024)
      let remaining = meta.size
      while (remaining) {
        const { bytesRead } = await input.read(buf, 0, Math.min(buf.length, remaining))
        if (!bytesRead) fail(`Source file changed during export: ${filename}`)
        await writeChunk(handle, buf.subarray(0, bytesRead))
        remaining -= bytesRead
      }
      if ((await input.stat()).size !== meta.size) fail(`Source file changed during export: ${filename}`)
    } finally { await input.close() }
  }
}
async function walk(handle, root, home, relative = '') {
  const actual = path.join(root, relative)
  const entries = await fsp.readdir(actual, { withFileTypes: true })
  for (const entry of entries) {
    if (relative === '' && entry.name === 'node_modules') continue
    const rel = path.posix.join(relative.split(path.sep).join('/'), entry.name)
    if ((rel === 'profiles' || rel.startsWith('profiles/')) && rel.split('/').includes('node_modules')) continue
    if (root === home && ['cache', 'logs'].includes(rel)) continue
    const source = path.join(root, rel)
    const stat = await fsp.lstat(source)
    if (stat.isDirectory()) {
      await record(handle, { kind: 'dir', rel, mode: stat.mode & 0o777 })
      await walk(handle, root, home, rel)
    } else if (stat.isFile()) {
      await record(handle, { kind: 'file', rel, size: stat.size, mode: stat.mode & 0o777 }, source)
    } else if (stat.isSymbolicLink()) {
      const target = await fsp.readlink(source)
      // Links may be machine-specific; preserve only links that stay within the selected root.
      const linkDest = path.resolve(path.dirname(source), target)
      if (path.isAbsolute(target) || (linkDest !== root && !linkDest.startsWith(root + path.sep))) continue
      await record(handle, { kind: 'link', rel, target })
    }
  }
}
async function profileLinks(home) {
  const result = []
  const profiles = path.join(home, 'profiles')
  for (const entry of await fsp.readdir(profiles, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue
    const manifest = path.join(profiles, entry.name, 'package.json')
    let data
    try { data = JSON.parse(await fsp.readFile(manifest, 'utf8')) } catch { continue }
    for (const value of Object.values(data.dependencies || {})) {
      if (typeof value === 'string' && value.startsWith('link:')) result.push(path.resolve(path.dirname(manifest), value.slice(5)))
    }
  }
  return result
}
function concrete(p) { if (!p) fail('Missing required path'); return path.resolve(p) }
async function exportArchive(opts) {
  const home = concrete(opts.home || DEFAULT_HOME)
  const workspace = concrete(opts.workspace)
  const output = concrete(opts.out)
  const candidates = [...new Set([home, workspace, ...await profileLinks(home), ...opts.include.map(concrete)])]
  const roots = candidates.filter(root => !candidates.some(other => other !== root && root.startsWith(other + path.sep)))
  for (const root of roots) if (!(await fsp.stat(root)).isDirectory()) fail(`Not a directory: ${root}`)
  if (roots.some(root => output === root || output.startsWith(root + path.sep))) fail('Output must be outside exported directories')
  if (await fsp.stat(output).then(() => true, () => false)) fail('Output already exists')
  const secret = await passphrase(opts)
  const goUrl = opts.goUrl || process.env.DSH_WEB_URL || null
  if (goUrl) {
    const parsed = new URL(goUrl)
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) fail('DSH Go URL must be an HTTP(S) URL without token, credentials, query, or fragment')
  }
  let outputCreated = false
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-migrate-'))
  await fsp.chmod(temp, 0o700)
  const payload = path.join(temp, 'payload')
  try {
    const handle = await fsp.open(payload, 'wx', 0o600)
    try {
      await record(handle, { kind: 'manifest', version: 1, roots, dshGo: {
        remoteHost: 'Configure DSH Go again with the destination DSH URL and a fresh authentication flow.',
        sourceUrl: goUrl,
        note: 'Source URL is informational, not a portable credential. Never reuse a launch token.'
      } })
      for (let i = 0; i < roots.length; i++) {
        await record(handle, { kind: 'root', index: i })
        await walk(handle, roots[i], home)
      }
    } finally { await handle.close() }
    const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', await keyFor(secret, salt), iv)
    const header = Buffer.concat([MAGIC, salt, iv])
    const out = await fsp.open(output, 'wx', 0o600)
    outputCreated = true
    try {
      await out.write(header)
      const stream = fs.createWriteStream(output, { fd: out.fd, autoClose: false, start: HEADER_SIZE })
      await pipeline(fs.createReadStream(payload), cipher, stream)
      await out.write(cipher.getAuthTag(), 0, 16, (await out.stat()).size)
    } finally { await out.close() }
    console.log(`Encrypted archive: ${output}\nRoots: ${roots.length}\nStop DSH before restoring on the other machine.`)
  } catch (error) {
    if (outputCreated) await fsp.rm(output, { force: true }).catch(() => {})
    throw error
  } finally { await fsp.rm(temp, { recursive: true, force: true }) }
}
async function decrypt(input, opts, temp) {
  const handle = await fsp.open(input, 'r')
  let stat, header, tag
  try {
    stat = await handle.stat()
    if (stat.size < HEADER_SIZE + 16) fail('Archive too short')
    header = Buffer.alloc(HEADER_SIZE); tag = Buffer.alloc(16)
    await handle.read(header, 0, HEADER_SIZE, 0)
    await handle.read(tag, 0, 16, stat.size - 16)
  } finally { await handle.close() }
  if (!header.subarray(0, 8).equals(MAGIC)) fail('Unsupported archive format')
  const key = await keyFor(await passphrase(opts), header.subarray(8, 24))
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.subarray(24, 36))
  decipher.setAuthTag(tag)
  const payload = path.join(temp, 'payload')
  await pipeline(fs.createReadStream(input, { start: HEADER_SIZE, end: stat.size - 17 }), decipher, fs.createWriteStream(payload, { flags: 'wx', mode: 0o600 }))
  return payload
}
async function line(handle, position) {
  let result = Buffer.alloc(0)
  const buf = Buffer.alloc(4096)
  while (result.length < MAX_META) {
    const { bytesRead } = await handle.read(buf, 0, buf.length, position + result.length)
    if (!bytesRead) return null
    const end = buf.subarray(0, bytesRead).indexOf(10)
    result = Buffer.concat([result, buf.subarray(0, end < 0 ? bytesRead : end + 1)])
    if (end >= 0) return { value: JSON.parse(result.toString()), next: position + result.length }
  }
  fail('Invalid metadata length')
}
function inside(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\\') || rel.includes('\0') || path.posix.isAbsolute(rel) || rel.split('/').some(x => x === '.' || x === '..' || !x)) fail(`Unsafe archive path: ${rel}`)
  const target = path.resolve(root, rel)
  if (!target.startsWith(root + path.sep)) fail('Archive path escaped root')
  return target
}
async function parseArchive(payload, onEntry) {
  const handle = await fsp.open(payload, 'r')
  try {
    const length = (await handle.stat()).size
    let offset = 0, manifest, current = -1
    while (offset < length) {
      const entry = await line(handle, offset)
      if (!entry) fail('Truncated archive')
      const m = entry.value
      offset = entry.next
      if (!manifest) {
        if (m.kind !== 'manifest' || m.version !== 1 || !Array.isArray(m.roots) || !m.roots.every(r => typeof r === 'string' && path.isAbsolute(r))) fail('Invalid manifest')
        manifest = m
      } else if (m.kind === 'root') {
        if (m.index !== current + 1 || m.index >= manifest.roots.length) fail('Invalid root order')
        current = m.index
      } else {
        if (current < 0 || !['file', 'dir', 'link'].includes(m.kind)) fail('Invalid entry')
        if (m.kind === 'file' && (!Number.isSafeInteger(m.size) || m.size < 0 || offset + m.size > length)) fail('Invalid file size')
        await onEntry(manifest, current, m, handle, offset)
        if (m.kind === 'file') offset += m.size
      }
    }
    if (!manifest || current !== manifest.roots.length - 1) fail('Incomplete archive')
    return manifest
  } finally { await handle.close() }
}
function mapped(root, mappings) {
  for (const [old, dest] of mappings) if (root === old || root.startsWith(old + path.sep)) return dest + root.slice(old.length)
  return root
}
async function copyPart(input, offset, length, dest) {
  const output = await fsp.open(dest, 'wx', 0o600)
  try {
    const buf = Buffer.alloc(1024 * 1024)
    let position = offset, remaining = length
    while (remaining) {
      const { bytesRead } = await input.read(buf, 0, Math.min(remaining, buf.length), position)
      if (!bytesRead) fail('Truncated file')
      await writeChunk(output, buf.subarray(0, bytesRead))
      position += bytesRead; remaining -= bytesRead
    }
  } finally { await output.close() }
}
async function importArchive(opts, restore) {
  const input = concrete(opts.in)
  const mappings = opts.map.map(x => {
    const eq = x.indexOf('=')
    if (eq < 1 || eq === x.length - 1) fail('Mapping must be OLD=NEW')
    return [concrete(x.slice(0, eq)), concrete(x.slice(eq + 1))]
  }).sort((a, b) => b[0].length - a[0].length)
  if (restore && !opts.confirm) fail('Restore requires --confirm-replace and a stopped DSH process')
  const temp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-migrate-'))
  await fsp.chmod(temp, 0o700)
  try {
    const payload = await decrypt(input, opts, temp)
    const stages = []
    const seen = new Map()
    const manifest = await parseArchive(payload, async (info, index, m, handle, offset) => {
      const root = path.join(temp, `root-${index}`)
      if (!stages[index]) { stages[index] = root; if (restore) await fsp.mkdir(root, { mode: 0o700 }) }
      const target = inside(root, m.rel)
      const entries = seen.get(index) || new Map()
      if (entries.has(m.rel)) fail('Duplicate archive path')
      const parts = m.rel.split('/')
      for (let n = 1; n < parts.length; n++) {
        const parent = parts.slice(0, n).join('/')
        if (entries.has(parent) && entries.get(parent) !== 'dir') fail('Non-directory archive parent')
      }
      entries.set(m.rel, m.kind)
      seen.set(index, entries)
      if (!Number.isInteger(m.mode ?? 0) || (m.mode ?? 0) < 0 || (m.mode ?? 0) > 0o777) fail('Invalid mode')
      if (m.kind === 'link' && (typeof m.target !== 'string' || path.isAbsolute(m.target) || !path.resolve(path.dirname(target), m.target).startsWith(root + path.sep))) fail('Unsafe symlink')
      if (!restore) return
      if (m.kind === 'dir') await fsp.mkdir(target, { recursive: true, mode: 0o700 })
      if (m.kind === 'file') {
        await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        await copyPart(handle, offset, m.size, target)
        await fsp.chmod(target, m.mode & 0o700)
      }
      if (m.kind === 'link') {
        await fsp.mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        await fsp.symlink(m.target, target)
      }
    })
    if (restore) for (let i = 0; i < manifest.roots.length; i++) {
      if (!stages[i]) {
        stages[i] = path.join(temp, `root-${i}`)
        await fsp.mkdir(stages[i], { mode: 0o700 })
      }
    }
    console.log('Archive verified (AES-256-GCM). Roots:')
    manifest.roots.forEach((root, index) => console.log(`  ${root} -> ${mapped(root, mappings)}`))
    console.log(`DSH Go source URL (reference only): ${manifest.dshGo?.sourceUrl || '(not provided)'}`)
    console.log('DSH Go: use the destination DSH address and a fresh authentication flow.')
    if (!restore) return
    const destinations = manifest.roots.map(root => mapped(root, mappings))
    if (destinations.some((x, i) => destinations.some((y, j) => i !== j && (x === y || x.startsWith(y + path.sep) || y.startsWith(x + path.sep))))) fail('Overlapping restore roots')
    for (const dest of destinations) {
      if (dest === path.parse(dest).root || dest === os.homedir()) fail(`Refusing dangerous destination: ${dest}`)
      await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 })
    }
    for (let i = 0; i < destinations.length; i++) {
      if (!manifest.roots[i].endsWith(`${path.sep}.dsh`)) continue
      const profiles = path.join(stages[i], 'profiles')
      for (const profile of await fsp.readdir(profiles, { withFileTypes: true }).catch(() => [])) {
        if (!profile.isDirectory()) continue
        const file = path.join(profiles, profile.name, 'package.json')
        let pkg
        try { pkg = JSON.parse(await fsp.readFile(file, 'utf8')) } catch { continue }
        let changed = false
        for (const [key, value] of Object.entries(pkg.dependencies || {})) {
          if (typeof value !== 'string' || !value.startsWith('link:')) continue
          const previous = value.slice(5)
          const next = mapped(previous, mappings)
          if (previous !== next) { pkg.dependencies[key] = `link:${next}`; changed = true }
        }
        if (changed) await fsp.writeFile(file, JSON.stringify(pkg, null, 2) + '\n', { mode: 0o600 })
      }
    }
    const prepared = []
    try {
      for (let i = 0; i < destinations.length; i++) {
        const adjacent = `${destinations[i]}.dsh-migrate-staging-${crypto.randomUUID()}`
        await fsp.cp(stages[i], adjacent, { recursive: true, dereference: false, force: false, errorOnExist: true })
        prepared.push(adjacent)
      }
      for (let i = 0; i < destinations.length; i++) {
        const dest = destinations[i]
        const backup = `${dest}.before-dsh-migrate-${Date.now()}-${i}`
        if (fs.existsSync(dest)) await fsp.rename(dest, backup)
        await fsp.rename(prepared[i], dest)
        console.log(`Restored: ${dest}`)
      }
    } catch (error) {
      console.error('Restore interrupted; prior destinations were retained as .before-dsh-migrate-* backups. Check them before retrying.')
      throw error
    } finally {
      for (const adjacent of prepared) await fsp.rm(adjacent, { recursive: true, force: true })
    }
    console.log('Done. Review profile link: paths and install dependencies with DSH plugin manager before starting DSH.')
  } finally { await fsp.rm(temp, { recursive: true, force: true }) }
}
const { command, opts } = argsOf(process.argv.slice(2))
try {
  if (command === 'export') await exportArchive(opts)
  else if (command === 'inspect' || command === 'restore') await importArchive(opts, command === 'restore')
  else console.log(usage)
} catch (error) { console.error(`dsh-migrate: ${error.message}`); process.exitCode = 1 }
