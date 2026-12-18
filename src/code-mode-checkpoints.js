import { AsyncLocalStorage } from 'node:async_hooks'

const key = 'codexCodeModeV2'

// DSH only refreshes runtime facts when they change. A remote checkpoint
// doesn't replace its local history, so carry current snapshots forward.
const retainedKinds = new Set(['user', 'runtime-context', 'skill-catalog', 'agent-instructions'])
function retainedMessages(messages, limit, meter) {
  const indices = []
  let budget = Math.min(64000, Math.floor(limit / 3))
  const snapshots = new Set()
  const candidates = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, source } = messages[i]
    if (role !== 'user' || !retainedKinds.has(source?.kind) || snapshots.has(source.kind)) continue
    if (source.kind === 'user') candidates.push(i)
    else {
      if (source.kind !== 'agent-instructions' || source.baseline) snapshots.add(source.kind)
      indices.push(i)
    }
  }
  // Preserve the instruction baseline and subsequent changes together.
  for (const i of indices) budget -= meter.estimateMessage(messages[i])
  if (budget < 0) return
  for (const i of candidates) {
    const text = messages[i].content.filter(b => b.type === 'text')
    if (!text.length) continue
    budget -= meter.estimateMessage({ role: 'user', content: text })
    if (budget < 0) break
    indices.push(i)
  }
  return indices.sort((a, b) => a - b)
}

export function createCodeModeCheckpoints({ enabled, accountScope, codeModeSession, hash, historyHash, now, maxAge, maxBytes }) {
  const trigger = new AsyncLocalStorage()
  const pending = new WeakMap()

  function checkpoint(session, messages, identity) {
    const candidate = pending.get(session) ?? messages.findLast(m => m.role === 'assistant' && m.source?.replayState?.response?.[key])?.source.replayState.response[key]
    if (!candidate) return
    const { digest, ...data } = candidate
    const { count, createdAt, retained, item } = data
    if (data.scope !== identity || !Number.isFinite(createdAt) || createdAt > now() || now() - createdAt > maxAge ||
        !Number.isSafeInteger(count) || count <= 0 || count > messages.length ||
        !Array.isArray(retained) || retained.some((i, j) => !Number.isSafeInteger(i) || i < 0 || i >= count ||
          (j > 0 && retained[j-1] >= i) || !retainedKinds.has(messages[i].source?.kind) || messages[i].role !== 'user') ||
        item?.type !== 'compaction' || typeof item.encrypted_content !== 'string' || !item.encrypted_content ||
        Buffer.byteLength(JSON.stringify(data)) > maxBytes || digest !== hash(data) ||
        data.prefix !== historyHash(messages.slice(0, count))) {
      pending.delete(session)
      return
    }
    return candidate
  }

  function prepare(session, messages, state) {
    const saved = checkpoint(session, messages, state.identity)
    if (!saved) return messages
    state.saved = saved
    state.suffix = [
      ...saved.retained.map(i => ({ role: 'user', content: messages[i].content.filter(b => b.type === 'text')
        .map(b => ({ type: 'input_text', text: b.text })) })),
      saved.item,
    ]
    const declarations = messages.slice(0, saved.count).filter(m => m.role === 'system' || m.role === 'developer')
    return [...declarations, ...messages.slice(saved.count)]
  }

  async function compactRemote({ session, route, signal, limit, incoming, measurement, meter, llm }) {
    if (!enabled() || codeModeSession?.(session.id) !== session) return false
    signal?.throwIfAborted()
    const messages = session.deriveMessages()
    const account = await accountScope({ sessionId: session.id, signal })
    signal?.throwIfAborted()
    if (!account) return false
    const identity = hash([account, route.model])
    const previous = checkpoint(session, messages, identity)
    if (previous) {
      // DSH still has the complete local surface. Only price the live window.
      const tail = messages.slice(previous.count)
      const live = [...messages.slice(0, previous.count).filter(m => m.role === 'system' || m.role === 'developer'),
        ...previous.retained.map(i => ({ role: 'user', content: messages[i].content.filter(b => b.type === 'text') })), ...tail]
      const overhead = Math.max(0, measurement.totalTokens - measurement.surfaceTokens)
      const estimate = live.reduce((total, m) => total + meter.estimateMessage(m), overhead)
      // The provider's last usage includes the encrypted checkpoint. DSH's
      // full-surface estimate can mask it once earlier windows get large.
      let sampled = 0
      for (let i = measurement.nodes.length - 1; i >= 0; i--) {
        const node = measurement.nodes[i]
        const event = session.eventAt(node.seq)
        if (event.type === 'assistant/message') {
          const usage = event.data.usage
          if (usage) sampled += usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
          break
        }
        sampled += node.tokens
      }
      if (!tail.some(m => m.role === 'assistant') || Math.max(estimate, sampled) + incoming < limit) return true
    }
    const retained = retainedMessages(messages, limit, meter)
    if (!retained) return false
    const request = { session, identity, model: route.model }
    await trigger.run(request, async () => {
      const stream = llm.stream({
        provider: route.provider, model: route.model, sessionId: session.id, purpose: 'compaction',
        messages, tools: session.requestHeader()?.tools, toolHistory: session.toolHistory(), signal,
      })
      for await (const chunk of stream) {
        if (chunk.type === 'finish' && chunk.reason?.kind !== 'stop') request.failed = true
      }
    })
    signal?.throwIfAborted()
    const item = request.item
    if (!enabled() || request.failed || !item || !item.encrypted_content || typeof item.encrypted_content !== 'string') return false
    const data = { scope: identity, createdAt: now(), count: messages.length, prefix: historyHash(messages), retained, item }
    if (Buffer.byteLength(JSON.stringify(data)) > maxBytes) return false
    // The next successful response persists this on DSH's native replay state.
    pending.set(session, { ...data, digest: hash(data) })
    return true
  }

  return {
    compactRemote, prepare,
    current(session, options) {
      const request = trigger.getStore()
      if (request && request.session === session && request.model === options.model && options.purpose === 'compaction') return request
    },
    save(session, event, saved) {
      if (pending.get(session) !== saved) return event
      pending.delete(session)
      return { ...event, replayState: { ...event.replayState, response: { ...event.replayState.response, [key]: saved } } }
    },
  }
}
