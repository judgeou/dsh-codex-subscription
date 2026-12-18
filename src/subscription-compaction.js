/** Experimental SSE bridge; callers must explicitly opt in. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { compactionThreshold } from './context-budget.js'
import { createCodeModeCheckpoints } from './code-mode-checkpoints.js'
import { isDshAutoReview } from './pi-ai-runtime.js'
const clone = value => structuredClone(value)
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const key = 'codexCompactionV1'
const historyHash = messages => hash(messages.map(({ source, ...message }) => ({ ...message, source: source && { kind: source.kind, provider: source.provider, model: source.model } })))
const MAX_BYTES = 2 * 1024 * 1024
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export function createCompactionBridge({ enabled = () => false, threshold, accountScope, diagnostic = () => {}, now = Date.now, codeModeSession }) {
 const scope = new AsyncLocalStorage()
 const checkpoints = createCodeModeCheckpoints({ enabled, accountScope, codeModeSession, hash, historyHash, now, maxAge: MAX_AGE_MS, maxBytes: MAX_BYTES })
 const stats = { requests: 0, checkpointsReceived: 0, checkpointsSaved: 0, checkpointsReused: 0 }
 const wrapStream = (factory, options, modelInfo) => (async function* () {
  if (!enabled() || options.provider !== 'openai-codex') { yield* factory(options); return }
  const session = codeModeSession?.(options.sessionId)
  const trigger = checkpoints.current(session, options)
  if (session && !trigger && (options.purpose !== undefined || isDshAutoReview(options))) { yield* factory(options); return }
  const identity = await accountScope(options)
  if (!identity) throw new Error('Compaction requires a stable account identity')
  const state = { identity: hash([identity, options.model]), original: options.messages, blocks: [], suffix: undefined, completed: false,
   outputReserve: options.maxTokens ?? modelInfo?.defaultMaxTokens, session, trigger }
  if (trigger && trigger.identity !== state.identity) throw Error('Compaction account changed')
  let messages = options.messages
  if (session) messages = checkpoints.prepare(session, messages, state)
  else for (let i = messages.length - 1; i >= 0; i--) {
   const candidate = messages[i].source?.replayState?.response?.[key]
   if (!candidate) continue
   if (Number.isFinite(candidate.createdAt) && candidate.createdAt <= now() && now() - candidate.createdAt <= MAX_AGE_MS
    && candidate.scope === state.identity && candidate.prefix === historyHash(messages.slice(0, i)) && candidate.content === hash(messages[i].content)
    && Array.isArray(candidate.items) && candidate.items[0]?.type === 'compaction' && typeof candidate.items[0].encrypted_content === 'string') {
    const serialized = JSON.stringify(candidate.items)
    if (serialized.length <= MAX_BYTES && candidate.digest === createHash('sha256').update(serialized).digest('hex')) {
     state.suffix = JSON.parse(serialized)
     messages = [...messages.slice(0, i + 1).filter(m => m.role === 'system'), ...messages.slice(i + 1)]
    }
   }
   break
  }
  const iterator = scope.run(state, () => factory({ ...options, messages })[Symbol.asyncIterator]())
  try {
   while (true) {
    const result = await scope.run(state, () => iterator.next())
    if (result.done) break
    let event = result.value
    if (!session && event.type === 'block-end') state.blocks[event.index] = clone(event.block)
    if (trigger && event.type === 'finish' && state.completed && state.compactions === 1 && !options.signal?.aborted &&
        (event.reason?.kind === 'stop' || event.reason?.failure?.code === 'EMPTY_RESPONSE')) {
     // V2 returns an encrypted item without assistant text. Only this private
     // request can treat pi-ai's empty-response outcome as a clean completion.
     trigger.item = state.captured?.[0]
     event = { ...event, reason: { kind: 'stop' } }
    }
    if (event.type === 'finish') diagnostic({ completed: state.completed, captured: state.captured?.length ?? 0, replay: !!event.replayState })
    if (session && !trigger && state.saved && event.type === 'finish' && ['stop','tool-calls'].includes(event.reason?.kind) && !options.signal?.aborted && event.replayState) {
     const updated = checkpoints.save(session, event, state.saved)
     if (updated !== event) stats.checkpointsSaved++
     event = updated
    }
    if (!session && event.type === 'finish' && ['stop', 'tool-calls'].includes(event.reason?.kind) && !options.signal?.aborted && state.completed && state.captured?.length && event.replayState) {
     const items = state.captured
     const checkpoint = { createdAt: now(), scope: state.identity, prefix: historyHash(state.original), content: hash(state.blocks.filter(Boolean)), items, digest: hash(items) }
     event = { ...event, replayState: { ...event.replayState, response: { ...event.replayState.response, [key]: checkpoint } } }
     stats.checkpointsSaved = Math.min(Number.MAX_SAFE_INTEGER, stats.checkpointsSaved + 1)
    }
    yield event
   }
  } finally { await scope.run(state, () => iterator.return?.()) }
 })()
 return {
  compactRemote: checkpoints.compactRemote,
  isRemoteTrigger: () => !!scope.getStore()?.trigger,
  snapshot: () => ({ ...stats }),
  wrapAdapter(adapter) {
   return new Proxy(adapter, { get(target, property) {
    if (property === 'stream') return options => (async function* () {
     if (!enabled() || options.provider !== 'openai-codex') { yield* target.stream(options); return }
     // Freeze the same descriptor as the host, including a configured output reservation.
     const call = typeof target.prepareCall === 'function' ? await target.prepareCall(options.provider, options.model, options.signal)
      : { model: await target.resolveModel?.(options.provider, options.model), stream: o => target.stream(o) }
     yield* wrapStream(o => call.stream(o), options, call.model)
    })()
    if (property === 'prepareCall') return async (...args) => { const call = await target.prepareCall(...args); return { ...call, stream: options => wrapStream(o => call.stream(o), options, call.model) } }
    const value = Reflect.get(target, property, target)
    return typeof value === 'function' ? value.bind(target) : value
   } })
  },
  preparePayload(payload, contextWindow, maxTokens) {
   const state = scope.getStore()
   if (!state) return payload
   if (!state.counted) {
    state.counted = true
    stats.requests = Math.min(Number.MAX_SAFE_INTEGER, stats.requests + 1)
    if (state.suffix) stats.checkpointsReused = Math.min(Number.MAX_SAFE_INTEGER, stats.checkpointsReused + 1)
   }
   if (state.session) {
    const input = [...payload.input]
    if (state.suffix) {
     const next = input.findIndex(item => !['developer', 'system'].includes(item.role) && item.type !== 'additional_tools')
     input.splice(next < 0 ? input.length : next, 0, ...state.suffix)
    }
    if (state.trigger) input.push({ type: 'compaction_trigger' })
    return { ...payload, input }
   }
   const limit = compactionThreshold(contextWindow, maxTokens ?? state.outputReserve, threshold?.())
   return { ...payload, input: [...(state.suffix ?? []), ...payload.input], context_management: [{ type: 'compaction', compact_threshold: limit }] }
  },
  requestOptions(options) { return scope.getStore() ? { ...options, transport: 'sse' } : options },
  networkOptions(options) {
   const state = scope.getStore()
   if (!state) return options
   return { ...options, websocket: false, transformResponse: (response, target) => {
    if (target.hostname !== 'chatgpt.com' || target.pathname !== '/backend-api/codex/responses' || !response.ok || !response.body) return response
    state.completed = false; state.captured = undefined; state.compactions = 0
    let buffer = '', oversized = false
    const decoder = new TextDecoder()
    const observe = line => {
     if (!line.startsWith('data:')) return
     const data = line.slice(5).trim(); if (data === '[DONE]') return
     let event; try { event = JSON.parse(data) } catch { return }
     if (event.type === 'response.output_item.done') {
      if (event.item?.type === 'compaction') { state.captured = [clone(event.item)]; state.compactions++ }
      else if (state.captured) state.captured.push(clone(event.item))
      if (state.captured && JSON.stringify(state.captured).length > MAX_BYTES) { state.captured = undefined; oversized = true }
     }
     if (['response.completed', 'response.done'].includes(event.type) && event.response?.status === 'completed') {
      if (!state.completed && !oversized && state.captured?.length)
       stats.checkpointsReceived = Math.min(Number.MAX_SAFE_INTEGER, stats.checkpointsReceived + 1)
      state.completed = !oversized
     }
    }
    const stream = response.body.pipeThrough(new TransformStream({
     transform(bytes, controller) {
      controller.enqueue(bytes)
      if (oversized) return
      buffer += decoder.decode(bytes, { stream: true })
      let index; while ((index = buffer.indexOf('\n')) >= 0) { observe(buffer.slice(0, index).trimEnd()); buffer = buffer.slice(index + 1) }
      if (buffer.length > MAX_BYTES) { buffer = ''; oversized = true; state.captured = undefined }
     },
     flush() { buffer += decoder.decode(); if (!oversized && buffer) observe(buffer.trimEnd()) },
    }))
    return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers })
   } }
  },
 }
}
