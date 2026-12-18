import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CodeMode, parseExec } from '../src/code-mode-host.js'
import { buildCatalog, dispatch } from '../src/code-mode-catalog.js'

const hostTest = process.platform === 'win32' && process.arch === 'x64' ? test : test.skip

function session(t, handlers = {}) {
  const host = new CodeMode()
  t.after(() => host.close())
  const catalog = buildCatalog(Object.keys(handlers).map(name => ({ name, parameters: {}, description: name })))
  const call = (name, input) => dispatch(catalog, handlers, null, name, input)
  return async args => (await host.observe(typeof args === 'string' ? { code: args } : args,
    [...catalog.values()].map(entry => entry.spec), call, AbortSignal.timeout(90000))).map(item => item.text?.text)
}

test('pragma rejects invalid code and options', () => {
  for (const code of ['', '// @exec: {}', '// @exec: {"extra":3}\ntext(1)', '// @exec: {"yield_time_ms":-1}\ntext(1)']) assert.throws(() => parseExec(code))
})

hostTest('fresh V8 cells, structured tool discovery, scoped store and settlement helpers', async t => {
  const run = session(t, { echo: x => x })
  const result = await run(`globalThis.test=1;store('x',42);text(ALL_TOOLS[0].signature); text(await tools.echo({value:1}));
    await stream_settled(new Map([['ok',Promise.resolve(1)],['no',Promise.reject(2)]]),text)`)
  assert.match(result[1], /echo/)
  assert.deepEqual(result.slice(2).map(JSON.parse), [{value:1},{index:'ok',status:'fulfilled',value:1},{index:'no',status:'rejected',reason:2}])
  assert.equal((await run(`text([typeof process,typeof require,typeof fetch,typeof console,typeof test,load('x')])`))[1], '["undefined","undefined","undefined","undefined","undefined",42]')
  assert.equal((await session(t)(`text(typeof load('x'))`))[1], 'undefined')
})

hostTest('yield, delta-only wait, callbacks and no replay', async t => {
  const calls = []
  const run = session(t, { apply_patch: x => calls.push(x.input) })
  const result = await run(`text('one');yield_control();await new Promise(r=>setTimeout(r,15));text(await tools.apply_patch('test'));text('two')`)
  const cell_id = result[0].match(/cell ID (\S+)/)[1]
  assert.deepEqual(result.slice(1), ['one'])
  assert.deepEqual((await run({cell_id})).slice(1), ['{}','two'])
  await assert.rejects(run({cell_id}), /Unknown/)
  assert.deepEqual(calls, ['test'])
})

hostTest('timed yield, terminate, exception recovery and notification', async t => {
  const run = session(t)
  const result = await run('// @exec: {"yield_time_ms":5}\nawait new Promise(r=>setTimeout(r,30000))')
  const cell_id = result[0].match(/cell ID (\S+)/)[1]
  assert.match((await run({cell_id,terminate:true}))[0], /terminated/i)
  const failure = (await run('throw Error("expected")')).join('')
  assert.match(failure, /^Script failed\nWall time \d+\.\d seconds\nOutput:\nScript error:\nError: expected/)
  assert.equal(failure.match(/Error: expected/g).length, 1)
  assert.match((await run(`notify('progress');text('done')`)).join(''), /progress/)
})

hostTest('PowerShell, plan and refusal translation', async t => {
  const run = session(t, { pwsh: ({command}) => ({kind:'foreground',exitCode:0,stdout:{text:command},stderr:{text:''}}),
    todo_write: ({todos}) => { if(todos[0].content !== 'example') throw Error('invalid todos') },
    apply_patch: () => { throw Error('permission denied') } })
  const result = await run(`text((await tools.shell_command({command:'pwd'})).output);text((await tools.exec_command({cmd:'pwd'})).exit_code);
    text(await tools.update_plan({plan:[{step:'example',status:'pending'}]}));try { await tools.apply_patch('p') } catch(e){text(String(e))}`)
  assert.deepEqual(result.slice(1,4), ['pwd','0','{}'])
  assert.match(result[4], /permission denied/)
})

test('shell result counts UTF-8 bytes and truncates safely without losing job or policy details', async () => {
  const catalog = buildCatalog([{name:'pwsh'}])
  let calls = 0
  const invoke = (value, limit) => dispatch(catalog, {pwsh: () => { calls++; return value }}, null,
    'shell_command', {command:'example',max_output_tokens:limit})
  const fg = {kind:'foreground',exitCode:2,stdout:{text:'甲乙\n😀末'},stderr:{text:''}}
  const result = await invoke(fg, 2)
  assert.equal(result.original_token_count, 4)
  assert.equal(result.exit_code, 2)
  assert.equal(result.output, 'Warning: truncated output (original token count: 4)\nTotal output lines: 2\n\n甲…2 tokens truncated…末')
  assert.equal((await invoke(fg)).output, fg.stdout.text)
  assert.equal((await invoke(fg, 0)).output.endsWith('…4 tokens truncated…'), true)
  const pending = await invoke({kind:'promoted',jobId:'j1',output:'partial'})
  assert.equal(pending.job_id,'j1')
  assert.equal(pending.output,'partial')
  assert.equal((await invoke({value:{...fg,sandbox:{denied:true}},text:'sandbox denied'},0)).output,'sandbox denied')
  await assert.rejects(invoke(fg,-1),/max_output_tokens/)
  assert.equal(calls,5)
})
