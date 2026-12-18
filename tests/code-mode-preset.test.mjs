import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { registerCodeMode } from '../src/code-mode-preset.js'

const windows = { platform: 'win32', arch: 'x64' }
const version = '0.3.0-rc.2'
const profile = { installAnchor: 'host/package.json', startedBundles: ['dsh-codex-subscription'] }

test('Code Mode leaves unsupported hosts and the standalone bundle alone', () => {
  for (const [system, host, current] of [
    [{ platform: 'linux', arch: 'x64' }, version, profile],
    [{ platform: 'win32', arch: 'arm64' }, version, profile],
    [windows, '0.3.0-rc.1', profile],
    [windows, version, undefined],
    [windows, version, { ...profile, startedBundles: ['@local/dsh-codex-mode'] }],
  ]) registerCodeMode({ get: () => current, inject: () => assert.fail('unexpected preset injection') }, host, system)
})

test('the subscription owns the preset registration and releases it on unload', async () => {
  const ctx = new Context()
  const definitions = new Map()
  ctx.provide('profileContext', profile)
  ctx.provide('agentPresets', {
    definitions,
    async register(preset) {
      assert.ok(!definitions.has(preset.id))
      definitions.set(preset.id, preset)
      return () => { definitions.delete(preset.id) }
    },
  })
  try {
    registerCodeMode(ctx, version, windows)
    await new Promise(resolve => setImmediate(resolve))
    const preset = definitions.get('codex-mode')
    assert.equal(preset.name, 'Codex Code Mode')
    assert.equal(preset.plugins.at(-1).name, 'dsh-codex-subscription/code-mode')
    assert.equal(preset.plugins.find(p => p.id === 'compaction').isolate.compaction, true)
  } finally {
    await ctx.fiber.dispose()
  }
  assert.equal(definitions.size, 0)
})

const desktop = process.platform === 'win32' && process.arch === 'x64' && process.env.DSH_INSTALL_DIR && process.env.DSH_NODE_EXECUTABLE
for (const [script, description] of [
  ['code-mode-integration.mjs', 'the built preset runs through the installed DSH desktop tool pipeline'],
  ['code-mode-profile.mjs', 'the subscription alone provides Code Mode in a fresh DSH profile'],
]) test(description, { skip: !desktop }, () => {
  const file = fileURLToPath(new URL(script, import.meta.url))
  const result = spawnSync(process.env.DSH_NODE_EXECUTABLE, [file], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 110000, encoding: 'utf8',
  })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  assert.match(result.stdout, /PASS Electron/)
})
