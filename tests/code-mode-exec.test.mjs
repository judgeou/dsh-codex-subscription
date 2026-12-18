import assert from 'node:assert/strict'
import test from 'node:test'
import { zstdDecompressSync } from 'node:zlib'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { withCodeModeExec } from '../src/code-mode-exec.js'
import { runtimeVersions } from '../src/pi-ai-compat.js'
import { openaiCodexProvider, openaiCodexSubscriptionProvider } from '../src/pi-ai-runtime.js'

const exec = { name: 'exec', description: 'Run JavaScript', parameters: {
  type: 'object', properties: { code: { type: 'string' } }, required: ['code'], additionalProperties: false,
} }
const wait = { name: 'wait', description: 'Wait for a cell', parameters: { type: 'object', properties: {} } }
const astra = { id: 'gpt-6.3-astra', compat: { supportsOpenAIGrammarTools: true } }
const preset = id => id === 'code-session' ? 'codex-mode' : 'ptc'

test('only compatible Code Mode declarations change, including later additions, without mutating history', () => {
  const context = { tools: [exec, wait], messages: [
    { role: 'user', content: 'codex-mode', toolsAdded: [exec] },
    { role: 'system', toolsRemoved: [{ name: 'exec' }] },
    { role: 'system', toolsAdded: [exec] },
  ] }
  const adapt = (input = context, model = astra, version = '1.9.0', session = 'code-session') =>
    withCodeModeExec(input, model, version, session, preset)
  const result = adapt()
  assert.equal(result.tools[0].constrainedSampling.type, 'grammar')
  assert.deepEqual(result.messages[2].toolsAdded[0], result.tools[0])
  assert.equal(result.tools[0].parameters, exec.parameters)
  assert.equal(result.tools[1], wait)
  assert.equal(result.messages[0], context.messages[0])
  assert.equal(result.messages[1], context.messages[1])
  assert.equal(exec.constrainedSampling, undefined)
  assert.equal(adapt(context, astra, '1.9.0', 'other'), context)
  assert.equal(adapt(context, astra, '0.85.1'), context)
  assert.equal(adapt(context, { ...astra, id: 'other' }), context)
  assert.equal(adapt(context, { ...astra, compat: { supportsOpenAIGrammarTools: false } }), context)
  for (const message of [
    { role: 'system', toolsAdded: [{ ...exec, parameters: wait.parameters }] },
    { role: 'system', toolsAdded: [{ ...exec, constrainedSampling: { type: 'json_schema' } }] },
    ...[{}, { code: 'partial', extra: 'lost' }].map(args => ({ role: 'assistant', content: [{ type: 'toolCall', name: 'exec', arguments: args }] })),
  ]) {
    const legacy = { tools: [exec], messages: [message] }
    assert.equal(adapt(legacy), legacy)
  }
})

const code = String.raw`// @exec: {"yield_time_ms":10000}
const path = "C:\\中文\\test"
text([path, /[\s\S]+/, '"quoted"'])`
const apiKey = 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } })).toString('base64url') + '.fake'
const item = { type: 'custom_tool_call', id: 'ctc_test', call_id: 'call_test', name: 'exec', input: '' }
const completed = { type: 'response.completed', response: { id: 'resp_test', status: 'completed', usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } } }
const frames = [
  { type: 'response.output_item.added', output_index: 0, item },
  ...[code.slice(0, 9), code.slice(9, 50), code.slice(50)].map(delta => ({ type: 'response.custom_tool_call_input.delta', output_index: 0, delta })),
  { type: 'response.custom_tool_call_input.done', output_index: 0, input: code },
  { type: 'response.output_item.done', output_index: 0, item: { ...item, input: code, status: 'completed' } },
  completed,
]
const sse = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
const base = openaiCodexProvider().getModels().find(model => model.id !== 'gpt-5.3-codex-spark')
const model = { ...base, id: astra.id }
const modern = Number(/^1\.(\d+)\./u.exec(runtimeVersions().piAi)?.[1]) >= 9
const wireTools = body => body.tools ?? body.input.find(entry => entry.type === 'additional_tools')?.tools

test('DSH adapter streams raw exec into code and replays the call and result together', { skip: !modern }, async t => {
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const raw = new Headers(init.headers).get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body) : init.body
    requests.push(JSON.parse(Buffer.from(raw).toString()))
    return sse(requests.length === 1 ? frames : [completed])
  })
  const piProvider = openaiCodexSubscriptionProvider({ resolveAgentPreset: preset, catalog: { getModels: () => [model] } })
  const provider = 'openai-codex'
  const profiles = new Map([[provider, { provider, piProvider, transport: 'sse', configuredMaxTokens: new Map(), modelErrors: new Map(), streamIdleTimeoutMs: 3000 }]])
  const adapter = new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => apiKey })
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }]
  const run = () => Array.fromAsync(adapter.stream({ provider, model: model.id, sessionId: 'code-session', tools: [exec, wait], messages }))
  const events = await run()
  const finish = events.at(-1)
  assert.equal(finish.reason.kind, 'tool-calls', JSON.stringify(finish))
  const tools = wireTools(requests[0])
  assert.deepEqual(tools.map(tool => [tool.name, tool.type]), [['exec', 'custom'], ['wait', 'function']])
  assert.equal(tools[0].format.syntax, 'lark')
  assert.match(tools[0].format.definition, /PRAGMA_LINE: .*@exec:/u)
  const block = events.find(event => event.type === 'block-end').block
  const streamed = events.filter(event => event.type === 'tool-call-delta').map(event => event.argumentsDelta).join('')
  assert.deepEqual(JSON.parse(streamed), { code })
  assert.deepEqual(JSON.parse(block.arguments), { code })
  messages.push({ role: 'assistant', content: [block], source: { kind: 'model', provider, model: model.id, replayState: finish.replayState } },
    { role: 'tool', toolCallId: block.id, content: [{ type: 'text', text: 'result' }] })
  await run()
  const call = requests[1].input.find(entry => entry.type === 'custom_tool_call')
  const output = requests[1].input.find(entry => entry.type === 'custom_tool_call_output')
  assert.equal(call.input, code)
  assert.equal(call.call_id, item.call_id)
  assert.equal(output.call_id, call.call_id)
  assert.equal(output.output, 'result')
})

test('an interrupted custom call never finishes; review and auxiliary requests retain functions', { skip: !modern }, async t => {
  const provider = openaiCodexSubscriptionProvider({ resolveAgentPreset: preset })
  t.mock.method(globalThis, 'fetch', async () => sse([...frames.slice(0, 2), { type: 'error', message: 'interrupted' }]))
  for (const [systemPrompt, purpose, expected] of [
    ['fixture', undefined, 'custom'], ['fixture', 'compaction', 'function'],
    ['REVIEW_POLICY\nYou are the final authorization reviewer', undefined, 'function'],
  ]) {
    let toolType
    const messages = [{ role: 'system', content: systemPrompt, toolsAdded: [exec], timestamp: 0 }]
    const events = await Array.fromAsync(provider.stream(model, { messages }, {
      apiKey, purpose, sessionId: 'code-session', transport: 'sse', onPayload(payload) { toolType = wireTools(payload)[0].type },
    }))
    assert.equal(toolType, expected)
    assert.equal(events.at(-1).type, 'error')
    assert.ok(!events.some(event => event.type === 'toolcall_end'))
  }
})
