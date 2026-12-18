import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { CodeMode } from './code-mode-host.js'
import { buildCatalog, dispatch } from './code-mode-catalog.js'

export const name = 'codex-mode'
export const inject = ['profileContext', 'tools', 'systemPrompt', 'workingDirectory', 'sandboxPolicy', 'attachments', 'fs', 'agents']

// Upstream GPT-6.3 Astra developer template. Replace only environment-specific
// references; leave project instructions, permissions and skill discovery live.
const template = readFileSync(new URL('../native/code-mode/upstream/astra.md', import.meta.url), 'utf8')
  .replace('an agent based on GPT-6', 'a coding agent')
  .replace(', but you will still see all prior user requests', '')
  .replace(/^For user-facing questions,.+$/m, 'For necessary clarification use tools.ask_user_question when available. Group related questions, prefer specific choices, and do not infer permission from a skipped answer.')
  .replace(/# Using skills[\s\S]*?# Plugins and Apps/, '# Using skills\n\nLoad applicable skills from the session catalog with tools.skill({name}) before following their instructions. Resolve relative resources from each skill’s directory.\n\n# Plugins and Apps')
  .replace(' Skills provided by plugins are prefixed with `plugin_name:` in the skills list.', '')

const description = `Run JavaScript code to orchestrate/compose tool calls. Each exec evaluates code as an async module in a fresh V8 isolate. No Node, console, filesystem or network access except via tools. Await all required work; unawaited promises are discarded.
Use text(value) for output (objects are JSON), image(item) for an image, content(blocks) for mixed content. exit() ends successfully. store(key,value) and load(key) share serializable values between cells in this session. setTimeout and clearTimeout are available. as_settled(iterableOrMap) and stream_settled(iterableOrMap,callback) give indexed settlements in completion order.
Call await tools.name(args) inside exec. Filter ALL_TOOLS by name or description for full signatures. Example: text((await tools.shell_command({command:"git status -sb"})).output).
Optional first line: // @exec: {"yield_time_ms":10000,"max_output_tokens":10000}. yield_control() yields accumulated output. Collect running cells with wait within 10 minutes. In-flight tool calls settle before yielding. New tool requests after yielding are dispatched at wait; notify(value) is delivered with the next observation.`

async function render(parts, attachments) {
  const blocks = parts.map((item, index) => {
    if (item.text) {
      const previous = parts[index-1]?.text?.text
      const separator = previous && !previous.endsWith('\n') ? '\n' : ''
      return { type: 'text', text: separator + item.text.text }
    }
    if (item.image) {
      const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([\s\S]+)$/.exec(item.image.imageUrl)
      if (match) return { type: 'image', mediaType: match[1], data: match[2] }
    }
    return { type: 'text', text: '[Unsupported media output]' }
  })
  return blocks.some(b => b.type === 'image') ? attachments.admitPromptContent(blocks) : blocks
}

// Only the instruction loader sees this read-only view. Keep the native loader
// responsible for project roots, nested updates, budgets and session history.
function instructionFiles(fs) {
  return {
    async resolve(path, options) {
      return { path, target: await fs.resolve(path, options) }
    },
    async stat({ path, target }, signal) {
      const info = await fs.stat(target, signal)
      if (info?.type !== 'file' || !/^CLAUDE(?:\.local)?\.md$/.test(basename(path))) return info
      for (const name of ['AGENTS.md', 'AGENTS.local.md']) {
        try {
          const sibling = await fs.resolve(join(dirname(path), name), { signal })
          if ((await fs.stat(sibling, signal))?.type === 'file') return undefined
        } catch (error) {
          if (error.code !== 'FS_NOT_FOUND') throw error
        }
      }
      return info
    },
    streamText: ({ target }, signal) => fs.streamText(target, signal),
  }
}

export async function apply(ctx) {
  // Use the running installation's exact tool pipeline, including guards,
  // approvals, cancellation, per-step restrictions and nested dispatch logs.
  const resolver = createRequire(ctx.profileContext.installAnchor)
  const load = pkg => import(pathToFileURL(resolver.resolve('@deepseek-ai/' + pkg)).href)
  const { defineTool } = await load('dsh-tools')
  const { PtcToolRegistry } = await load('dsh-tool-registry-ptc')
  const instructions = ctx.isolate('fs')
  instructions.provide('fs')
  instructions.set('fs', instructionFiles(ctx.fs))
  await instructions.plugin(await load('dsh-agent-instructions'), {
    maxBytes: 65536,
  }).await()
  // Shadow only the two optional harness-development facts in this preset.
  for (const name of ['harness:source', 'app:web-surface']) {
    ctx.systemPrompt.context({ name, order: 0, text: '', interpolate: false })
  }
  const active = new AsyncLocalStorage()
  const hosts = new Map()
  function release(agent) {
    const host = hosts.get(agent)
    hosts.delete(agent)
    return host?.close()
  }
  ctx.effect(() => () => Promise.all([...hosts.keys()].map(release)))
  ctx.on('session/event', (session, event) => {
    if (event.type === 'sandbox/mode' || event.type === 'workspace-root/change' || (event.type === 'turn/end' && event.data?.reason?.kind === 'aborted')) {
      for (const agent of hosts.keys()) if (agent.session === session) void release(agent)
    }
  }, { global: true })

  const runtime = {
    // PTC binding ABI only. The isolated upstream host evaluates JavaScript.
    language: 'typescript', isolation: 'process', retainsState: true, sandboxMode: 'read-only', release,
    resolve: request => ({ ...request, timeoutMs: 120000 }),
    async run({ stateOwner, bindings, signal }) {
      const { args, catalog, callId } = active.getStore()
      if (!stateOwner) throw Error('Code Mode requires an agent session')
      let host = hosts.get(stateOwner)
      if (host?.error) {
        const started = Boolean(host.transport)
        await release(stateOwner)
        if (started) throw Error('Code Mode was interrupted. Stored values and cells have reset. Check prior effects before retrying.')
        host = undefined
      }
      if (!host) {
        if (args.cell_id) throw Error('No active cell in this session')
        host = new CodeMode()
        hosts.set(stateOwner, host)
      }
      const invoke = (key, input) => dispatch(catalog, bindings[0].functions, ctx.attachments, key, input, signal)
      const parts = await host.observe(args, [...catalog.values()].map(t => t.spec), invoke, signal, callId)
      return { output: await render(parts, ctx.attachments) }
    },
  }
  const ptc = new PtcToolRegistry(ctx, { name: 'exec', runtime })
  const transport = ptc.get('exec')
  const definitions = new Map()
  function expose(name, description, parameters) {
    definitions.set(name, defineTool({
      name, description, parameters, output: { schema: { type: 'json' }, render: transport.output.render }, projectContent: transport.projectContent,
      execute(args, exec) {
        const catalog = buildCatalog(ptc.bindings(exec.agent, exec.toolStep))
        return active.run({ catalog, args, callId: exec.callId }, () => transport.execute({ code: args.code ?? 'wait', description: name }, exec))
      },
    }))
  }
  expose('exec', description, { code: { type: 'string', required: true, description: 'Raw JavaScript source with top-level await. No Markdown fences. Use text() to print.' } })
  expose('wait', 'Use only after exec returns Script running with cell ID. Returns new output since the previous observation. Repeat while running.', {
    cell_id: { type: 'string', required: true }, yield_time_ms: { type: 'integer', description: 'Default 10000 ms; maximum 60000.' },
    max_tokens: { type: 'integer', description: 'New output token budget. Default 10000.' }, terminate: { type: 'boolean', description: 'Stop the cell instead of waiting.' },
  })
  ctx.tools.setRoot({
    include: registry => ptc.include(registry), register: tool => ptc.register(tool),
    get: name => definitions.get(name), getAll: () => [...definitions.values()],
  })
  ctx.systemPrompt.section({
    name: 'codex-mode:instructions', order: 0, complete: true, interpolate: false,
    text({ toolStep, scope }) {
      const catalog = buildCatalog(ptc.bindings(scope, toolStep))
      const primary = ['shell_command', 'apply_patch', 'read', 'grep', 'glob', 'view_image', 'update_plan']
        .flatMap(name => catalog.has(name) ? [catalog.get(name).spec.signature] : [])
      return `${template.trim()}\n\n# Code Mode\n\nUse exec and wait. All other tools are nested inside exec. Only use available tools, obey current session permissions and approval rules, and use the actual session workspace. Read existing files with tools.read before patching. Check exit_code and collect any job_id via tools.job_output.\n${primary.join('\n')}\nDiscover additional tools through ALL_TOOLS: ${[...catalog.keys()].sort().join(', ')}.`
    },
  })
}
