import { isAstraModel } from './settings-contract.js'

// Codex: codex-rs/core/src/tools/code_mode/execute_spec.rs. The grammar accepts
// raw source; pi-ai maps it back to DSH's existing { code: string } contract.
const grammar = String.raw`
start: pragma_source | plain_source
pragma_source: PRAGMA_LINE NEWLINE SOURCE
plain_source: SOURCE

PRAGMA_LINE: /[ \t]*\/\/ @exec:[^\r\n]*/
NEWLINE: /\r?\n/
SOURCE: /[\s\S]+/
`

function matchesExec(tool) {
  const schema = tool.parameters
  return tool.constrainedSampling === undefined && schema?.type === 'object' &&
    Array.isArray(schema.required) && schema.required.length === 1 && schema.required[0] === 'code' &&
    schema.properties?.code?.type === 'string' && Object.keys(schema.properties).length === 1
}

export function withCodeModeExec(context, model, piAi, sessionId, resolveAgentPreset) {
  const version = /^1\.(\d+)\.\d+$/u.exec(piAi)
  if (!version || Number(version[1]) < 9 || !isAstraModel(model.id) || model.compat?.supportsOpenAIGrammarTools !== true ||
    typeof sessionId !== 'string' || resolveAgentPreset?.(sessionId) !== 'codex-mode') return context

  // pi-ai keys replay by name across the entire transcript. Don't reinterpret
  // conflicting declarations or lose arguments from malformed legacy calls.
  const messages = context.messages ?? []
  const declarations = [context.tools]
  for (const message of messages) {
    if (message.role === 'system') declarations.push(message.toolsAdded)
    if (message.role === 'assistant' && Array.isArray(message.content) && message.content.some(block =>
      block.type === 'toolCall' && block.name === 'exec' &&
      (typeof block.arguments?.code !== 'string' || Object.keys(block.arguments).length !== 1))) return context
  }
  const replacements = new Map()
  for (const tools of declarations) {
    if (!tools?.some(tool => tool.name === 'exec')) continue
    if (tools.some(tool => tool.name === 'exec' && !matchesExec(tool))) return context
    replacements.set(tools, tools.map(tool => tool.name !== 'exec' ? tool : {
      ...tool, constrainedSampling: { type: 'grammar', variants: { openai_lark: grammar } },
    }))
  }
  if (!replacements.size) return context
  return {
    ...context,
    ...(replacements.has(context.tools) ? { tools: replacements.get(context.tools) } : {}),
    messages: messages.map(message => message.role === 'system' && replacements.has(message.toolsAdded)
      ? { ...message, toolsAdded: replacements.get(message.toolsAdded) } : message),
  }
}
