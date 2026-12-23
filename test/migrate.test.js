import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const cli = fileURLToPath(new URL('../bin/dsh-migrate.js', import.meta.url))
const run = (env, ...args) => spawnSync(process.execPath, [cli, ...args], {
  encoding: 'utf8', env: { ...process.env, DSH_MIGRATE_PASSPHRASE: 'test-only-random-passphrase', ...env }
})

test('encrypted export, inspect, restore and overwrite backup', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-migrate-test-'))
  try {
    const home = path.join(dir, 'source', '.dsh')
    const workspace = path.join(dir, 'source', 'my workspace')
    const extra = path.join(dir, 'source', 'plugin')
    const dest = path.join(dir, 'target')
    const archive = path.join(dir, 'data.mig')
    await fs.mkdir(path.join(home, 'profiles', 'web'), { recursive: true })
    await fs.mkdir(workspace, { recursive: true })
    await fs.mkdir(extra)
    await fs.writeFile(path.join(home, '.credentials.yaml'), 'secret-value\n', { mode: 0o600 })
    await fs.writeFile(path.join(home, 'profiles', 'web', 'package.json'), JSON.stringify({ dependencies: { plugin: `link:${extra}` } }))
    await fs.writeFile(path.join(extra, 'index.js'), 'export default 1\n')
    await fs.writeFile(path.join(workspace, 'bytes.bin'), Buffer.from([0, 255, 127]))
    const exported = run({}, 'export', '--home', home, '--workspace', workspace, '--out', archive)
    assert.equal(exported.status, 0, exported.stderr)
    assert.notEqual((await fs.readFile(archive)).includes(Buffer.from('secret-value')), true)
    assert.equal(run({ DSH_MIGRATE_PASSPHRASE: 'incorrect' }, 'inspect', '--in', archive).status, 1)
    const tampered = path.join(dir, 'tampered.mig')
    const bytes = await fs.readFile(archive)
    bytes[bytes.length - 17] ^= 1
    await fs.writeFile(tampered, bytes)
    assert.equal(run({}, 'inspect', '--in', tampered).status, 1)
    const inspected = run({}, 'inspect', '--in', archive, '--map', `${path.join(dir, 'source')}=${dest}`)
    assert.equal(inspected.status, 0, inspected.stderr)
    assert.match(inspected.stdout, /Archive verified/)
    assert.equal(run({}, 'restore', '--in', archive).status, 1)
    assert.equal(run({}, 'export', '--home', home, '--workspace', workspace,
      '--out', path.join(dir, 'bad.mig'), '--go-url', 'https://example.org/?token=secret').status, 1)
    const existing = path.join(dest, '.dsh')
    await fs.mkdir(existing, { recursive: true })
    await fs.writeFile(path.join(existing, 'old'), 'previous data')
    const restored = run({}, 'restore', '--in', archive, '--map', `${path.join(dir, 'source')}=${dest}`, '--confirm-replace')
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(await fs.readFile(path.join(existing, '.credentials.yaml'), 'utf8'), 'secret-value\n')
    assert.deepEqual(await fs.readFile(path.join(dest, 'my workspace', 'bytes.bin')), Buffer.from([0, 255, 127]))
    assert.equal(await fs.readFile(path.join(dest, 'plugin', 'index.js'), 'utf8'), 'export default 1\n')
    const profile = JSON.parse(await fs.readFile(path.join(existing, 'profiles', 'web', 'package.json'), 'utf8'))
    assert.equal(profile.dependencies.plugin, `link:${path.join(dest, 'plugin')}`)
    const backups = (await fs.readdir(dest)).filter(x => x.startsWith('.dsh.before-dsh-migrate-'))
    assert.equal(backups.length, 1)
    assert.equal(await fs.readFile(path.join(dest, backups[0], 'old'), 'utf8'), 'previous data')
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})

test('empty roots restore without entries', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-migrate-empty-'))
  try {
    const home = path.join(dir, 'source', '.dsh')
    const workspace = path.join(dir, 'source', 'workspace')
    const archive = path.join(dir, 'empty.mig')
    await fs.mkdir(home, { recursive: true })
    await fs.mkdir(workspace)
    assert.equal(run({}, 'export', '--home', home, '--workspace', workspace, '--out', archive).status, 0)
    assert.equal(run({}, 'restore', '--in', archive, '--confirm-replace',
      '--map', `${path.join(dir, 'source')}=${path.join(dir, 'target')}`).status, 0)
    assert.equal((await fs.stat(path.join(dir, 'target', '.dsh'))).isDirectory(), true)
  } finally { await fs.rm(dir, { recursive: true, force: true }) }
})
