import assert from 'node:assert/strict'
import test from 'node:test'
import { zstdDecompressSync } from 'node:zlib'
import { PiAiAdapter } from '@deepseek-ai/dsh-llm-pi-ai'
import { pressureLimit, summaryRange } from '../src/code-mode-compaction.js'
import { createCompactionBridge } from '../src/subscription-compaction.js'
import { openaiCodexProvider, openaiCodexSubscriptionProvider } from '../src/pi-ai-runtime.js'
import { parseOfficialModelCatalog } from '../src/model-catalog.js'

test('Code Mode follows raw Codex window, model cap, effective window and local reservation', () => {
  assert.equal(pressureLimit(258400), 244800)
  assert.equal(pressureLimit(828400), 784800)
  assert.equal(pressureLimit(258400, {}, 64000), 194400)
  assert.equal(pressureLimit(217600, { effectiveContextWindowPercent: 80 }), 217600)
  const [info] = parseOfficialModelCatalog({ models: [{ slug: 'gpt-6.3-astra', visibility: 'list', auto_compact_token_limit: 140000 }] })
  assert.equal(pressureLimit(258400, info), 140000)
})

test('summary never consumes the system head or separates a tool call and its result', () => {
  const session = { eventAt: i => ({ type: ['system/message','user/message','assistant/message','assistant/message','tool/message'][i] }) }
  const nodes = [1, 680, 200, 100, 180].map((tokens, seq) => ({ seq, tokens }))
  assert.deepEqual(summaryRange(session, nodes, 1000, (_, seq) => seq !== 4), [1,2])
  assert.equal(summaryRange(session, nodes, 1000, () => false), undefined)
})

const provider = 'openai-codex', model = 'gpt-6.3-astra'
const user = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const system = { role: 'system', content: [{ type: 'text', text: 'developer prompt' }] }
const route = { provider, model }
const options = { ...route, sessionId: 'live' }
const item = { type: 'compaction', encrypted_content: 'opaque' }
const message = { type: 'message', id: 'msg', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }
const apiKey = 'e30.' + Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } })).toString('base64url') + '.fake'
function fixture(t) {
  const state = { history: [system, user('original request'), { ...user('reminder'), source: { kind: 'time-context' } }],
    account: 'test', enabled: true, outputs: [item], status: 'completed', now: Date.now() }
  const session = { id: 'live', deriveMessages: () => state.history, toolHistory: () => undefined, requestHeader: () => ({}) }
  const bridge = createCompactionBridge({ enabled: () => state.enabled, accountScope: async () => state.account,
    codeModeSession: id => id === session.id ? session : undefined, now: () => state.now })
  const wires = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const bytes = new Headers(init.headers).get('content-encoding') === 'zstd' ? zstdDecompressSync(init.body) : init.body
    const wire = JSON.parse(Buffer.from(bytes).toString())
    wires.push(wire)
    const trigger = wire.input.at(-1)?.type === 'compaction_trigger'
    const output = trigger ? state.outputs : [message]
    const frames = [
      { type: 'response.created', response: { id: 'resp' } },
      ...output.flatMap((value, output_index) => [
        { type: 'response.output_item.added', output_index, item: { ...value, content: [] } },
        ...(!trigger ? [{ type: 'response.output_text.delta', output_index, content_index: 0, delta: 'ok' }] : []),
        { type: 'response.output_item.done', output_index, item: value },
      ]),
      { type: 'response.completed', response: { id: 'resp', status: trigger ? state.status : 'completed', output, usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 } } },
    ]
    const response = new Response(frames.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
    return bridge.networkOptions({}).transformResponse?.(response, new URL('https://chatgpt.com/backend-api/codex/responses')) ?? response
  })
  const base = openaiCodexProvider().getModels()[0]
  const piProvider = openaiCodexSubscriptionProvider({ compaction: bridge, catalog: {
    metadata: () => ({ useResponsesLite: true }), getModels: () => [{ ...base, id: model }],
  } })
  const profiles = new Map([[provider, { provider, piProvider, configuredMaxTokens: new Map(), modelErrors: new Map(), transport: 'sse', streamIdleTimeoutMs: 3000 }]])
  const llm = bridge.wrapAdapter(new PiAiAdapter({ profiles: () => profiles, resolveApiKey: async () => apiKey }))
  const compact = (incoming = 0, signal) => bridge.compactRemote({ route, llm, session, incoming, signal, limit: 20000, measurement: { nodes: [], totalTokens: 20000, surfaceTokens: 19500 },
    meter: { estimateMessage: () => 100 } })
  const run = async (extra = {}) => {
    const events = await Array.fromAsync(llm.stream({ ...options, messages: state.history, ...extra }))
    const finish = events.at(-1)
    assert.equal(finish.reason.kind, 'stop', JSON.stringify(finish.reason))
    return { role: 'assistant', source: { kind: 'model', ...route, replayState: JSON.parse(JSON.stringify(finish.replayState)) },
      content: events.filter(e => e.type === 'block-end').map(e => e.block) }
  }
  return { state, wires, compact, run }
}

test('remote V2 trigger, continuation, persisted replay, second window and account isolation', async t => {
  const { compact, run, state, wires } = fixture(t)
  assert.ok(await compact())
  assert.equal(wires[0].input.at(-1).type, 'compaction_trigger')
  assert.equal(wires[0].context_management, undefined)
  assert.equal(wires[0].parallel_tool_calls, false)
  state.history.push(user('pending'))
  const reply = await run()
  const body = wires.at(-1).input
  assert.equal(body[0].role, 'developer')
  assert.equal(body.findIndex(x => x.type === 'compaction'), body.length - 2)
  assert.match(JSON.stringify(body), /original request/)
  assert.doesNotMatch(JSON.stringify(body), /reminder/)
  assert.match(JSON.stringify(body.at(-1)), /pending/)
  state.history.push(reply, user('later'))
  assert.ok(await compact())
  assert.equal(wires.length, 2, 'DSH still holds full history, the live window remains small')
  await run()
  assert.equal(wires.at(-1).input.filter(x => x.type === 'compaction').length, 1)
  assert.match(JSON.stringify(wires.at(-1).input), /later/)
  await run({ purpose: 'compaction' })
  assert.doesNotMatch(JSON.stringify(wires.at(-1)), /opaque|compaction_trigger|context_management/)
  assert.ok(await compact(20000))
  assert.equal(wires.at(-1).input.at(-1).type, 'compaction_trigger')
  assert.equal(wires.at(-1).input.filter(x => x.type === 'compaction').length, 1)
  state.account = 'other'
  await run()
  assert.doesNotMatch(JSON.stringify(wires.at(-1)), /opaque/)
  assert.match(JSON.stringify(wires.at(-1)), /reminder/)
})

test('damaged, expired, disabled or edited remote state always restores the full input', async t => {
  const { compact, run, state, wires } = fixture(t)
  await compact()
  const reply = await run()
  state.history.push(reply)
  for (const change of [
    () => { state.enabled = false },
    () => { state.enabled = true; state.now += 8 * 86400000 },
    () => { state.now -= 8 * 86400000; state.history[1] = user('edited') },
    () => { state.history[1] = user('original request'); reply.source.replayState.response.codexCodeModeV2.item.encrypted_content = 'corrupt' },
  ]) {
    change()
    await run()
    assert.doesNotMatch(JSON.stringify(wires.at(-1)), /opaque|corrupt/)
    assert.match(JSON.stringify(wires.at(-1)), /reminder/)
  }
})

test('ambiguous, incomplete and missing remote checkpoints request local fallback', async t => {
  const { compact, state } = fixture(t)
  state.outputs = [item, item]
  assert.equal(await compact(), false)
  state.outputs = [item]
  state.status = 'incomplete'
  assert.equal(await compact(), false)
  state.outputs = []
  state.status = 'completed'
  assert.equal(await compact(), false)
})

test('cancellation prevents the trigger and a disabled switch leaves history alone', async t => {
  const { compact, run, state, wires } = fixture(t)
  await assert.rejects(compact(0, AbortSignal.abort()), { name: 'AbortError' })
  state.enabled = false
  assert.equal(await compact(), false)
  assert.equal(wires.length, 0)
  await run()
  assert.match(JSON.stringify(wires[0]), /reminder/)
  assert.equal(wires[0].context_management, undefined)
})

test('remote reset restores current runtime and skill snapshots plus project instruction updates', async t => {
  const { compact, run, state, wires } = fixture(t)
  const reminder = (kind, text, baseline) => ({ ...user(text), source: { kind, baseline } })
  state.history.push(
    reminder('runtime-context', 'old workspace'), reminder('skill-catalog', 'old catalog'),
    reminder('agent-instructions', 'old rules', true), reminder('agent-instructions', 'current rules', true),
    reminder('agent-instructions', 'nested update'), reminder('skill-catalog', 'new catalog'),
    reminder('runtime-context', 'active workspace'),
  )
  assert.ok(await compact())
  await run()
  const wire = JSON.stringify(wires.at(-1))
  assert.match(wire, /current rules.*nested update.*new catalog.*active workspace.*opaque/)
  assert.doesNotMatch(wire, /old workspace|old catalog|old rules/)
})
