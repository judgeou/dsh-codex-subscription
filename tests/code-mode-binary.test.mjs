import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { zstdCompressSync } from 'node:zlib'
import { codeModeCache } from '../src/code-mode-binary.js'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const executable = Buffer.from('inert test fixture')
const archive = zstdCompressSync(executable)
const pin = { version: '1.0.0', executable: digest(executable), archive: digest(archive) }

async function temp(t) {
  const root = await mkdtemp(join(tmpdir(), 'code-mode-cache-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('Code Mode downloads on demand, coalesces callers, verifies each launch and isolates upgrades', async t => {
  const root = await temp(t)
  const urls = []
  const download = async url => { urls.push(url); return new Response(archive) }
  const cache = codeModeCache(root, pin, download)
  assert.deepEqual(urls, [])
  assert.deepEqual(await Promise.all([cache.ensure(), cache.ensure()]), [cache.binary, cache.binary])
  assert.deepEqual(await readFile(cache.binary), executable)
  assert.equal(await codeModeCache(root, pin, download).ensure(), cache.binary)
  assert.deepEqual(urls, ['https://github.com/openai/codex/releases/download/rust-v1.0.0/codex-code-mode-host-x86_64-pc-windows-msvc.exe.zst'])
  await writeFile(cache.binary, 'corrupt')
  assert.deepEqual(await readFile(await cache.ensure()), executable)
  assert.equal(urls.length, 2)
  const next = codeModeCache(root, { ...pin, version: '2.0.0' }, download)
  assert.notEqual(await next.ensure(), cache.binary)
  assert.ok(urls[2].includes('/rust-v2.0.0/'))
  assert.equal(await cache.ensure(), cache.binary)
  assert.equal(urls.length, 3)
})

test('Code Mode never publishes a failed or unverified download and can retry', async t => {
  const root = await temp(t)
  const responses = [new Response(null, { status: 503 }), new Response('invalid'), new Response(archive)]
  const cache = codeModeCache(root, pin, async () => responses.shift())
  await assert.rejects(cache.ensure(), /HTTP 503/)
  await assert.rejects(cache.ensure(), /archive SHA-256 mismatch/)
  const wrong = codeModeCache(root, { ...pin, executable: 'wrong' }, async () => new Response(archive))
  await assert.rejects(wrong.ensure(), /host SHA-256 mismatch/)
  assert.deepEqual(await readdir(dirname(cache.binary)), [])
  assert.equal(await cache.ensure(), cache.binary)
})
