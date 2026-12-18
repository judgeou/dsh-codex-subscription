import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export const name = 'codex-mode-compaction'
export const inject = ['profileContext', 'codexCompactionPolicy', 'tokenMeter', 'llm']

// ModelInfo::auto_compact_token_limit uses the raw window. DSH already sees
// the effective window, including custom/extended mode and the safety margin.
export function pressureLimit(effective, metadata, reserve = 0) {
  const percent = metadata?.effectiveContextWindowPercent ?? 95
  const raw = Math.ceil(effective * 100 / percent)
  return Math.min(Math.floor(raw * 9 / 10), metadata?.autoCompactTokenLimit ?? Infinity, effective - reserve)
}

// Keep a recent verbatim suffix, extending it to the latest user request when
// affordable. Never split a tool batch or include the leading system node.
export function summaryRange(session, nodes, limit, balanced) {
  if (nodes.length < 2) return
  const first = session.eventAt(nodes[0].seq).type === 'system/message' ? 1 : 0
  let keep = nodes.length, tokens = 0, includedUser = false
  for (let i = nodes.length - 1; i > first; i--) {
    tokens += nodes[i].tokens
    if (tokens > limit / 3 && keep < nodes.length) break
    const isUser = session.eventAt(nodes[i].seq).data?.source?.kind === 'user'
    if (tokens <= limit * 0.16 || keep === nodes.length || isUser) keep = i
    includedUser ||= isUser
    if (includedUser && tokens >= limit * 0.16) break
  }
  while (keep > first && keep < nodes.length && !balanced(session, nodes[keep].seq)) keep--
  return keep > first && keep < nodes.length ? [nodes[first].seq, nodes[keep - 1].seq] : undefined
}

export async function apply(ctx) {
  const host = createRequire(ctx.profileContext.installAnchor)
  const load = pkg => import(pathToFileURL(host.resolve('@deepseek-ai/dsh-' + pkg)).href)
  const { BasicCompactionEngine } = await load('compaction-basic')
  const { toolPairingBalancedBefore } = await load('compaction')
  const policy = ctx.codexCompactionPolicy
  const pending = new WeakMap()
  // The host measures committed history. Claimed input has not landed yet and
  // must influence admission without becoming part of the prefix we replace.
  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    pending.set(agent, messages)
    try { return await next() } finally { pending.delete(agent) }
  })
  class CodeModeCompaction extends BasicCompactionEngine {
    async compactIfNeeded(agent, trigger, signal) {
      const { session } = agent
      const header = session.requestHeader()
      const route = header?.config
      if (trigger !== 'pressure' || route?.provider !== 'openai-codex' || !route.model) {
        return super.compactIfNeeded(agent, trigger, signal)
      }
      const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
      const window = info.context?.contextWindow
      if (!window) return super.compactIfNeeded(agent, trigger, signal)
      const limit = pressureLimit(window, policy.metadata(route.model), route.maxTokens ?? info.defaultMaxTokens)
      const meter = ctx.tokenMeter
      const measurement = meter.measure(session, header)
      const incoming = (pending.get(agent) ?? []).reduce((sum, m) => sum + meter.estimateMessage(m), 0)
      if (limit <= 0 || !measurement.nodes.length || measurement.totalTokens + incoming < limit) return null
      signal?.throwIfAborted()
      try {
        if (await policy.compactRemote({ session, route, signal, limit, incoming, measurement, meter, llm: ctx.llm })) return null
      } catch {
        signal?.throwIfAborted()
        ctx.logger.warn('Codex remote compaction unavailable, using a DSH summary')
      }
      // One attempt per step. Repeating a summary cannot reduce pending input.
      const range = summaryRange(session, measurement.nodes, limit, toolPairingBalancedBefore)
      if (!range) return null
      return this.compactRegion(...range, agent, signal)
    }
  }
  await ctx.plugin(CodeModeCompaction, {}).await()
}
