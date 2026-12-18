import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { connect } from 'node:http2'
import { Duplex } from 'node:stream'
import { fileURLToPath } from 'node:url'
import protobuf from 'protobufjs'

const assets = new URL('../native/code-mode/', import.meta.url)
const binary = fileURLToPath(new URL('codex-code-mode-host.exe', assets))
const digest = '99dda69333934211bbe36af14bd281dfd9627f82926bb383dd48d40758217cfa'
const api = protobuf.loadSync(fileURLToPath(new URL('upstream/codex.code_mode.v1.proto', assets)))
  .lookupService('codex.code_mode.v1.CodeModeHost')

// gRPC over a private stdio pair. No listening socket or credential exchange.
class Transport {
  static async open() {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(binary)) hash.update(chunk)
    if (hash.digest('hex') !== digest) throw Error('Code Mode host SHA-256 mismatch')
    return new Transport()
  }
  constructor() {
    const child = this.child = spawn(binary, ['--listen', 'grpc+stdio://'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: fileURLToPath(assets),
      env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
    })
    this.exited = new Promise(resolve => child.once('close', resolve))
    const io = Duplex.from({ readable: child.stdout, writable: child.stdin })
    this.h2 = connect('http://localhost', { createConnection: () => io })
    for (const stream of [child, io, this.h2]) stream.on('error', err => this.close(err))
    child.once('exit', code => this.close(Error(`Code Mode host exited (${code})`)))
  }

  close(error = Error('Code Mode session closed')) {
    if (!this.error) {
      this.error = error
      this.h2.destroy()
      if (this.child.exitCode === null) this.child.kill()
    }
    return this.exited
  }

  async rpc(name, data, receive, ready) {
    if (this.error) throw this.error
    const method = api.methods[name].resolve()
    const body = method.resolvedRequestType.encode(data).finish()
    const prefix = Buffer.alloc(5)
    prefix.writeUInt32BE(body.length, 1)
    const stream = this.h2.request({ ':method': 'POST', ':path': `/${api.fullName.slice(1)}/${name}`,
      'content-type': 'application/grpc', te: 'trailers' })
    let status, message, last
    function headers(h) {
      if (h['grpc-status'] !== undefined) {
        status = Number(h['grpc-status'])
        message = h['grpc-message']
      } else ready?.()
    }
    stream.on('response', headers).on('trailers', headers)
    stream.end(Buffer.concat([prefix, body]))
    let frame, used = 0
    const header = Buffer.alloc(5)
    for await (const chunk of stream) {
      for (let offset = 0; offset < chunk.length;) {
        const target = frame ?? header
        const copied = chunk.copy(target, used, offset)
        offset += copied
        used += copied
        if (used !== target.length) continue
        used = 0
        if (!frame) {
          const size = header.readUInt32BE(1)
          if (header[0] !== 0 || size > 128 * 1024 * 1024) throw Error('Invalid Code Mode frame')
          frame = Buffer.allocUnsafe(size)
          if (size) continue
        }
        last = method.resolvedResponseType.decode(frame)
        frame = undefined
        receive?.(last)
      }
    }
    if (status !== 0 || frame || used) throw this.error ?? Object.assign(Error(`${name}: ${message ?? 'incomplete response'}`), { status })
    return last
  }
}

export function parseExec(code) {
  const [line] = code.split('\n', 1)
  const match = /^\s*\/\/ @exec:(.*)$/.exec(line.replace(/\r$/, ''))
  const source = match ? code.slice(line.length + 1) : code
  if (!source.trim()) throw Error('exec requires JavaScript source')
  const args = match ? JSON.parse(match[1]) : {}
  if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).some(k => !['yield_time_ms', 'max_output_tokens'].includes(k))) throw Error('Invalid @exec pragma')
  return { source, yieldTimeMs: limit(args.yield_time_ms, 60000), maxOutputTokens: limit(args.max_output_tokens, 100000) }
}

function limit(value = 10000, cap) {
  if (!Number.isSafeInteger(value) || value < 0) throw Error('Expected a non-negative integer')
  return Math.min(value, cap)
}

export class CodeMode {
  cells = new Map()
  executions = new Map()
  constructor() {
    this.ready = Transport.open().then(transport => {
      this.transport = transport
      if (this.error) { transport.close(this.error); throw this.error }
      return this.subscribe()
    }).catch(error => { this.error = error; throw error })
    this.ready.catch(() => {})
  }
  subscribe() {
    const opened = Promise.withResolvers()
    const subscribed = Promise.withResolvers()
    const fail = error => {
      this.close(error)
      opened.reject(error)
      subscribed.reject(error)
    }
    const listen = (method, request, onEvent, ready) => {
      this.transport.rpc(method, request, onEvent, ready).then(() => fail(Error(`${method} closed`)), fail)
    }
    listen('OpenSession', { outputTruncation: 2, maxPendingDelegateCalls: 128,
      cellExecutionLimits: { maxHeapSizeBytes: 256 * 1024 * 1024, maxYieldTimeMs: 60000 } }, event => {
      if (event.opened) {
        this.sessionId = event.opened.sessionId
        opened.resolve()
        listen('SubscribeToToolCalls', { sessionId: this.sessionId }, call => {
          const cell = this.executions.get(call.executionId)
          if (!cell || cell.cancelled.delete(call.invocationId)) return
          if (cell.dispatch) cell.dispatch(call)
          else cell.queue.push(call)
        }, subscribed.resolve)
      }
      if (event.toolCallCancelled) {
        for (const cell of this.executions.values()) cell.cancelled.add(event.toolCallCancelled.invocationId)
      }
      if (event.notification) {
        const { executionId, notificationId, text } = event.notification
        const cell = this.executions.get(executionId)
        if (cell && cell.notes.length < 128) cell.notes.push(text.slice(0, 8192))
        this.rpc('AcknowledgeNotification', { notificationId }).catch(err => { if (err.status !== 5) fail(err) })
      }
    })
    return Promise.all([opened.promise, subscribed.promise])
  }
  close(error = Error('Code Mode session closed')) {
    this.error ??= error
    for (const cell of this.cells.values()) clearTimeout(cell.expiry)
    return this.transport?.close(error) ?? this.ready.catch(() => this.transport?.exited)
  }
  rpc(name, data, receive) { return this.transport.rpc(name, { sessionId: this.sessionId, ...data }, receive) }

  async delegate(call, invoke) {
    const { invocationId, toolName, inputJson } = call
    let result
    try {
      const value = await invoke(toolName.name, inputJson?.length ? JSON.parse(inputJson.toString()) : {})
      result = { succeeded: { outputJson: Buffer.from(JSON.stringify(value ?? null)) } }
    } catch (error) { result = { failed: { message: String(error.message ?? error) } } }
    try { await this.rpc('CompleteToolCall', { invocationId, ...result }) }
    catch (error) { if (error.status !== 5) this.close(error) }
  }

  // Never keep a DSH tool grant or a previous step's dispatch function after yield.
  // JavaScript continues. Further host calls queue until wait supplies live bindings.
  async observe(args, catalog, invoke, signal, callId = randomUUID()) {
    signal?.throwIfAborted()
    const started = performance.now()
    const cancel = () => this.close(signal.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(() => this.close(Error('Code Mode transport timed out')), 90000)
    timer.unref()
    try {
      await this.ready
      const fresh = typeof args.code === 'string'
      const request = fresh ? parseExec(args.code) : { cellId: args.cell_id, maxOutputTokens: limit(args.max_tokens, 100000), yieldTimeMs: limit(args.yield_time_ms, 60000) }
      if (fresh && this.cells.size >= 16) throw Error('Collect or terminate a running cell before starting another')
      const cell = fresh ? { id: randomUUID(), queue: [], cancelled: new Set(), notes: [] } : this.cells.get(args.cell_id)
      if (!cell) throw Error(`Unknown or completed cell ID ${args.cell_id}`)
      if (cell.dispatch) throw Error('Another wait is active for this cell')
      clearTimeout(cell.expiry)
      this.executions.set(cell.id, cell)
      const inflight = new Set()
      cell.dispatch = call => {
        if (args.terminate || cell.cancelled.delete(call.invocationId)) return
        const task = this.delegate(call, invoke).finally(() => inflight.delete(task))
        inflight.add(task)
      }
      let outcome
      try {
        for (const call of cell.queue.splice(0)) cell.dispatch(call)
        if (fresh) {
          const event = await this.rpc('Execute', { ...request, executionId: cell.id, toolCallId: callId, enabledTools: catalog })
          outcome = event.outcome
        } else {
          const result = await this.rpc(args.terminate ? 'Terminate' : 'Wait', { ...request, waitId: randomUUID() })
          outcome = result.liveCell ?? result.missingCell
        }
        if (!outcome) throw Error('No execution outcome')
      } finally {
        cell.dispatch = undefined
        if (outcome?.yielded) {
          this.cells.set(outcome.cellId, cell)
          // Bound abandoned cells, including CPU-bound code after yield_control().
          cell.expiry = setTimeout(() => {
            this.cells.delete(outcome.cellId)
            this.executions.delete(cell.id)
            this.rpc('Terminate', { cellId: outcome.cellId }).catch(err => this.close(err))
          }, 600000).unref()
        } else {
          this.cells.delete(args.cell_id)
          this.executions.delete(cell.id)
        }
        if (outcome?.yielded) {
          // The RPC has already returned. Waiting for user input is not a transport failure.
          clearTimeout(timer)
          await Promise.all(inflight)
        }
      }
      const status = outcome.yielded ? `Script running with cell ID ${outcome.cellId}` : outcome.terminated ? 'Script terminated' : outcome.completed?.errorText ? 'Script failed' : 'Script completed'
      const elapsed = ((performance.now() - started) / 1000).toFixed(1)
      // OUTPUT_TRUNCATION_SERVER includes the formatted error in contentItems.
      return [{ text: { text: `${status}\nWall time ${elapsed} seconds\nOutput:\n` } },
        ...cell.notes.splice(0).map(text => ({ text: { text } })), ...outcome.contentItems]
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
    }
  }
}
