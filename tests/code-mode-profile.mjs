// Run in a separate Electron process. The optional path points to an unpacked release.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const hostRequire = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const load = name => import(pathToFileURL(hostRequire.resolve('@deepseek-ai/' + name)).href)
const plugin = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../', import.meta.url))
const home = await mkdtemp(join(tmpdir(), 'code-mode-profile-'))
const profile = 'verify'
const dir = join(home, 'profiles', profile)
Object.assign(process.env, {
  DSH_HOME: home, DSH_PROFILE_DIR: dir, DSH_PROFILE: profile,
  AGENTS_HOME: join(home, 'agents'), DSH_TELEMETRY_DISABLED: '1',
})
delete process.env.DSH_SESSION_ID
delete process.env.DSH_WEB_URL

let host
try {
  const { initProfile, loadLayeredEnv } = await load('dsh-app-boot')
  const { runProfile } = await load('dsh/profile-boot')
  const { ToolStep } = await load('dsh-tools/pipeline')
  initProfile(dir, ['@deepseek-ai/dsh-base', 'dsh-codex-subscription'])
  // Enable the desktop preset registry without starting a web server.
  await writeFile(join(dir, 'cordis.patch.yml'), '- id: agent-preset-registry\n  disabled: false\n')
  await mkdir(join(dir, 'node_modules'))
  await symlink(plugin, join(dir, 'node_modules', 'dsh-codex-subscription'), 'junction')
  host = await runProfile({ profile, environment: loadLayeredEnv('dsh'), patchFiles: [], args: [] })
  const { ctx } = host
  const preset = (await ctx.agentPresets.list()).find(p => p.id === 'codex-mode')
  assert.ok(preset)
  assert.equal(preset.broken, undefined)
  const { agent } = await ctx.agents.create({
    sessionId: crypto.randomUUID(), agentOptions: { provider: 'openai-codex', model: 'gpt-6.3-astra' },
    meta: { cwd: home, agentPreset: preset.id },
    setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, preset.id) },
  })
  assert.equal(ctx.agentPresets.composedPreset(agent.ctx), preset.id)
  assert.deepEqual(ctx.tools.getAll(agent).map(tool => tool.name), ['exec', 'wait'])
  const code = 'text(ALL_TOOLS.map(t => t.name)); text(await tools.codex_subscription_preferences({ action: "read" }))'
  const batch = await ctx.tools.execute({
    agent, toolStep: ToolStep.capture(ctx.tools, agent), signal: AbortSignal.timeout(90000),
    calls: [{ type: 'tool-call', id: crypto.randomUUID(), name: 'exec', arguments: JSON.stringify({ code }) }],
  })
  const { result } = batch.results[0]
  assert.ok(!result.isError, result.error?.message)
  const output = result.content.map(part => part.text).join('')
  assert.match(output, /codex_subscription_preferences/)
  assert.match(output, /shell_command/)
  assert.match(output, /"outputVerbosity"/)
  assert.match(output, /"reasoningSummary"/)
  // Drive the installed Agent loop with synthetic completions. The third
  // request crosses pressure only when its as-yet uncommitted input counts.
  const requests = []
  const context = { contextWindow: 60000 }
  async function* stream(request) {
    requests.push(request)
    yield { type: 'block-end', index: 0, block: { type: 'text', text: request.purpose ? 'handoff' : 'OK' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  ctx.llm.resolveModelInfo = async () => ({ context })
  ctx.llm.prepareCall = async config => ({ config, context, stream })
  ctx.llm.stream = stream
  for (const size of [75000, 21000, 120000, 5]) {
    agent.followup({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'a'.repeat(size) }] })
    await agent.whenIdle()
  }
  assert.deepEqual(requests.map(r => r.purpose), [undefined, undefined, 'compaction', undefined, undefined])
  const users = r => r.messages.filter(m => m.source?.kind === 'user').map(m => m.content[0].text.length)
  assert.deepEqual(users(requests[2]), [75000])
  assert.deepEqual(users(requests[3]), [21000, 120000])
  assert.ok(requests[4].messages.some(m => m.source?.kind === 'compact-checkpoint'))
  console.log('PASS Electron preset registration and execution')
} finally {
  try { await host?.ctx.fiber.dispose() }
  finally { await rm(home, { recursive: true, force: true, maxRetries: 3 }) }
}
