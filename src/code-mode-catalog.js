// Keep common Codex signatures stable. Other tools are discovered from the actual
// step, including skill tools that only become available later in a session.
function ts(node, depth = 0) {
  if (!node || depth > 7) return 'unknown'
  if (node.enum) return node.enum.map(x => JSON.stringify(x)).join(' | ')
  if ('const' in node) return JSON.stringify(node.const)
  if (node.oneOf || node.anyOf) return (node.oneOf ?? node.anyOf).map(x => ts(x, depth + 1)).join(' | ')
  if (node.type === 'object') {
    return '{ ' + Object.entries(node.properties ?? {}).map(([key, value]) =>
      `${JSON.stringify(key)}${node.required?.includes(key) ? '' : '?'}: ${ts(value, depth + 1)}`).join('; ') + ' }'
  }
  if (node.type === 'array') return `Array<${ts(node.items, depth + 1)}>`
  return node.type === 'integer' ? 'number' : node.type ?? 'unknown'
}

export function buildCatalog(definitions) {
  const tools = new Map()
  const add = (target, name, args, result, description, kind = 1) => {
    const signature = `declare const tools: { ${name}(${args}): Promise<${result}>; };`
    tools.set(name, { target, spec: { name, toolName: { name }, description, signature, kind } })
  }
  for (const tool of definitions) {
    const key = tool.name
    switch (key) {
      case 'pwsh': {
        const result = '{ wall_time_seconds: number; exit_code?: number; job_id?: string; original_token_count?: number; output: string }'
        const common = 'workdir?: string; max_output_tokens?: number; sandbox_permissions?: "use_default" | "workspace-write" | "danger-full-access"; justification?: string'
        const help = 'Run PowerShell in the session workspace. Verify paths before deleting or moving. Use job_output for a returned job_id. Permission changes require approval; do not work around denials.'
        add(key, 'shell_command', `args: { command: string; timeout_ms?: number; ${common} }`, result, help)
        add(key, 'exec_command', `args: { cmd: string; yield_time_ms?: number; ${common} }`, result, help + ' Noninteractive, no PTY.')
        break
      }
      case 'apply_patch':
        add(key, key, 'input: string', '{}', 'Edit files with a raw *** Begin Patch / *** End Patch string. Use *** Add File:, *** Update File: (with @@ hunks), *** Delete File:, or *** Move to:. Use workspace-relative paths. Read existing files with tools.read before editing.', 2)
        break
      case 'read_image':
        add(key, 'view_image', 'args: { path: string; detail?: "original" }', '{ image_url: string; detail: "high" | "original" }', 'View a local image. Use image(await tools.view_image({path})).')
        break
      case 'todo_write':
        add(key, 'update_plan', 'args: { explanation?: string; plan: { step: string; status: "pending" | "in_progress" | "completed" }[] }', '{}', 'Update the whole task plan. Keep at most one step in progress.')
        break
      case 'exec': case 'wait': case 'run_code': break
      default: {
        const name = key.replace(/[^a-zA-Z0-9_$]/g, '_')
        if (!tools.has(name)) add(key, name, 'args: ' + ts(tool.parameters), ts(tool.output?.schema), tool.description)
      }
    }
  }
  return tools
}

// Match Codex's approximate four UTF-8 bytes/token and head/tail boundaries.
function shellOutput(text, limit) {
  const bytes = Buffer.byteLength(text)
  const original_token_count = Math.ceil(bytes / 4)
  if (limit == null || original_token_count <= limit) return { original_token_count, output: text }
  const data = Buffer.from(text)
  let left = limit * 2, right = bytes - left
  while ((data[left] & 0xc0) === 0x80) left--
  while ((data[right] & 0xc0) === 0x80) right++
  const lines = text.split('\n').length - Number(text.endsWith('\n'))
  const marker = `…${original_token_count - limit} tokens truncated…`
  const header = `Warning: truncated output (original token count: ${original_token_count})\nTotal output lines: ${lines}\n\n`
  return { original_token_count, output: header + data.toString('utf8', 0, left) + marker + data.toString('utf8', right) }
}

export async function dispatch(tools, functions, attachments, name, input, signal) {
  const target = tools.get(name)?.target
  if (!target || !Object.hasOwn(functions, target)) throw Error(`Tool unavailable: ${name}`)
  const call = functions[target]
  if (target === 'pwsh') {
    const { cmd, command, workdir, timeout_ms, yield_time_ms, max_output_tokens, sandbox_permissions, justification } = input
    if (input.tty || input.login || (input.shell && !/^(pwsh|powershell)(\.exe)?$/i.test(input.shell)) || input.environment_id || input.additional_permissions) throw Error('Only noninteractive PowerShell without profiles in the current workspace is available')
    const script = command ?? cmd
    if (typeof script !== 'string') throw Error('Expected a PowerShell command')
    if (max_output_tokens != null && (!Number.isSafeInteger(max_output_tokens) || max_output_tokens < 0)) throw Error('max_output_tokens must be a non-negative integer')
    const args = { command: script, description: input.description || script.trim().split(/\r?\n/)[0].slice(0, 90) }
    if (workdir != null) args.workdir = workdir
    args.timeoutMs = Math.min(30000, Math.max(10000, timeout_ms ?? yield_time_ms ?? 10000))
    if (sandbox_permissions && sandbox_permissions !== 'use_default') {
      if (!['workspace-write', 'danger-full-access'].includes(sandbox_permissions)) throw Error('Specify a supported permission level with justification')
      Object.assign(args, { sandbox_permissions, justification: justification ?? '' })
    }
    const start = performance.now()
    const raw = await call(args)
    const value = raw.value ?? raw
    const result = { wall_time_seconds: Math.round((performance.now() - start) * 1e6) / 1e9 }
    if (value.exitCode != null) result.exit_code = value.exitCode
    if (value.jobId) result.job_id = value.jobId
    if (value.kind === 'promoted') return { ...result, ...shellOutput(value.output, max_output_tokens) }
    if (value.kind === 'foreground' && !value.sandbox?.denied && !value.sandbox?.runnerFailed && !value.timedOut && !value.aborted && !value.stopped && !value.signal && !value.stdout.truncated && !value.stderr.truncated) {
      const text = [value.stdout.text, value.stderr.text].filter(Boolean).join('\n')
      return { ...result, ...shellOutput(text, max_output_tokens) }
    }
    // Preserve DSH denial, interruption and spill notices. The original byte count is unknown.
    return { ...result, output: raw.text ?? JSON.stringify(value) }
  }
  if (target === 'apply_patch') {
    await call({ input })
    return {}
  }
  if (target === 'todo_write') {
    await call({ todos: input.plan.map(({ step, status }) => ({ content: step, status })) })
    return {}
  }
  if (target === 'read_image') {
    const image = await call({ file_path: input.path })
    const { data, ref } = await attachments.readImage(image.attachment, signal)
    return { image_url: `data:${ref.mediaType};base64,${Buffer.from(data).toString('base64')}`, detail: input.detail === 'original' && !ref.originalDimensions ? 'original' : 'high' }
  }
  const response = await call(input)
  return response?.constructor?.name === 'PtcInspectableValue' || (response && Object.hasOwn(response, 'value') && typeof response.text === 'string' && Object.getPrototypeOf(response) !== Object.prototype)
    ? response.value : response
}
