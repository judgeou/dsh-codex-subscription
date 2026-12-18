import { compareVersions } from './dsh-compatibility.js'

function plugin(name, config, id = name) {
  return { id, name: '@deepseek-ai/dsh-' + name, ...(config && { config }) }
}

// DSH mounts these rows in a separate agent scope. The subscription provider
// stays global and the preset never replaces another session's tool registry.
function codeModePreset() {
  return {
    id: 'codex-mode', name: 'Codex Code Mode', order: 6,
    description: 'GPT · Codex JavaScript exec / wait · Windows x64',
    plugins: [
      plugin('time-context'),
      plugin('tool-pwsh'),
      plugin('tool-fs'),
      plugin('tool-fs-search', { sampleOverCapGlobResults: false }),
      plugin('tool-jobs'),
      plugin('tool-ask-user'),
      plugin('tool-todo', { allowParallelInProgress: false }),
      plugin('skill-filesystem'),
      plugin('tool-skill'),
      plugin('tool-web', { fetch: true, searchTimeoutMs: 60000 }),
      plugin('tool-present', undefined, 'present'),
      plugin('tool-document'),
      {
        id: 'compaction', name: 'cordis:group', group: true, isolate: { compaction: true },
        config: [
          { id: 'compaction-basic', name: 'dsh-codex-subscription/code-mode-compaction' },
          plugin('command-compact'),
        ],
      },
      {
        id: 'delegation', name: 'cordis:group', group: true,
        config: [
          plugin('tool-subagent-control', { interrupt: false }),
          plugin('tool-subagent', { provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true }),
        ],
      },
      { id: 'codex-mode', name: 'dsh-codex-subscription/code-mode' },
    ],
  }
}

export function registerCodeMode(ctx, version, { platform, arch } = process, policy) {
  if (platform !== 'win32' || arch !== 'x64') return
  if (!version || compareVersions(version, '0.3.0-rc.2') < 0) return
  const profile = ctx.get?.('profileContext')
  // A linked standalone bundle may activate later in the same loader pass.
  if (!profile?.installAnchor || profile.startedBundles?.includes('@local/dsh-codex-mode')) return
  if (policy) {
    ctx.provide('codexCompactionPolicy')
    ctx.set('codexCompactionPolicy', policy)
  }
  ctx.inject(['agentPresets'], async scope => {
    const preset = codeModePreset()
    if (scope.agentPresets.definitions?.has(preset.id)) return
    return scope.agentPresets.register(preset)
  })
}
