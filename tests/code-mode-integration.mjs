// Exercise the installed Cordis and DSH pipeline without a provider, model call or user session.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import * as codexMode from 'dsh-codex-subscription/code-mode'
const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json')
const load = name => import(pathToFileURL(createRequire(anchor).resolve('@deepseek-ai/' + name)).href)
const { Context } = await load('cordis')
const { default: Tools, defineTool } = await load('dsh-tools')
const { ToolStep } = await load('dsh-tools/pipeline')
const { SystemPrompt, renderContextSnapshot, renderPrompt } = await load('dsh-system-prompt')
const { createScope, scopeTarget } = await load('dsh-scope')
const ctx = new Context()
ctx.provide('profileContext')
ctx.set('profileContext', { installAnchor: anchor })
const temp = await mkdtemp(join(await realpath(tmpdir()), 'codex-dsh-'))
process.env.DSH_HOME = join(temp, 'home')
process.env.AGENTS_HOME = join(temp, 'agents-home')
for (const name of ['sessionProjections','agents','workingDirectory','sandboxPolicy','attachments']) ctx.provide(name)
ctx.set('sessionProjections', { register: async () => ({}) })
ctx.set('agents', {turnBoundaryOf:()=>({openTurnStartSeq:0,lastStepBoundary:{kind:'start',seq:1}})})
ctx.set('workingDirectory', {ensure: async agent => agent.session.cwd ?? temp, host: () => undefined})
ctx.set('sandboxPolicy', {resolve: () => ({mode:'workspace-write',workspaceRoot:temp})})
ctx.set('attachments', {})
const events = []
const agent = { ctx, session: {id: 'codex-mode-test', header: {}, firstLiveSeq: 0, append: (...args) => events.push(args)} }
try {
  await ctx.plugin(SystemPrompt,{}).await()
  for (const name of ['harness:source','app:web-surface','working-directory:current','sandbox','approval','delegation']) {
    ctx.systemPrompt.context({name, order: 1, text: name, required: name === 'working-directory:current'})
  }
  await ctx.plugin(Tools).await()
  await ctx.plugin(await load('dsh-tool-registry-native')).await()
  await ctx.plugin((await load('dsh-fs-local')).LocalFileSystem,{cwd:temp}).await()
  const fsTools = await load('dsh-tool-fs')
  fsTools.apply(ctx,fsTools.Config({}))
  ctx.provide('shellEnv')
  ctx.set('shellEnv',{collect:()=>({})})
  for (const name of ['dsh-subprocess-local','dsh-pwsh-local','dsh-tool-pwsh']) {
    const mod = await load(name)
    await ctx.plugin(mod.default ?? mod,{}).await()
  }
  const preset = createScope(ctx, agent)
  agent.ctx = preset.ctx
  await preset.ctx.plugin(codexMode).await()
  const context = {scope: agent}
  const scoped = ctx.systemPrompt.refreshContext(await ctx.systemPrompt.assemble(context), context)
  assert.doesNotMatch(renderContextSnapshot(scoped), /harness:source|app:web-surface/)
  for (const fact of ['working-directory:current','sandbox','approval','delegation']) assert.ok(renderContextSnapshot(scoped).includes(fact))
  assert.match(renderContextSnapshot(await ctx.systemPrompt.assemble()), /harness:source/)
  assert.equal(ctx.tools.getAll({}).some(t=>t.name==='exec'), false)
  async function instructions(cwd, scope = agent) {
    const a = {ctx:preset.ctx, session:{cwd,surface:{nodes:[]}}, inbox:{nextStep:[]}}
    const messages = [{source:{kind:'user'},content:[{type:'text',text:'question'}]}]
    const entry = await ctx.waterfall(scopeTarget(a,scope),'agent/pre-step',
      {agent:a,messages,turn:1,step:1,signal:AbortSignal.timeout(3000)},async()=>({kind:'enter',messages}))
    return entry.messages.flatMap(m=>m.content.map(x=>x.text)).join('\n')
  }
  await mkdir(join(temp,'.git'))
  await mkdir(join(temp,'child'))
  await writeFile(join(temp,'CLAUDE.md'),'fallback-base')
  await writeFile(join(temp,'CLAUDE.local.md'),'fallback-local')
  assert.match(await instructions(temp),/fallback-base[\s\S]*fallback-local/)
  await writeFile(join(temp,'AGENTS.md'),'preferred-base')
  await writeFile(join(temp,'AGENTS.local.md'),'preferred-local')
  await writeFile(join(temp,'child','CLAUDE.md'),'child-only')
  const nested = await instructions(join(temp,'child'))
  assert.match(nested,/preferred-base[\s\S]*preferred-local[\s\S]*child-only/)
  assert.doesNotMatch(nested,/fallback-/)
  assert.equal(await instructions(temp,{}),'question')
  console.log('PASS scoped runtime context, native instruction precedence and nested fallback')
  ctx.tools.register(defineTool({name:'echo', description:'echo', parameters:{s:{type:'string',required:true}},
    output:{schema:{type:'string'},render:(_,text)=>[{type:'text',text}]}, execute:async args=>args.s}))
  ctx.tools.guard(exec => exec.name === 'echo' && exec.arguments.s === 'deny' ? 'rejected by guard' : undefined)
  assert.deepEqual(ctx.tools.getAll(agent).map(x=>x.name), ['exec','wait'])
  async function call(name, args) {
    const toolStep = ToolStep.capture(ctx.tools, agent)
    const prompt = renderPrompt(await ctx.systemPrompt.assemble({scope:agent,toolStep}))
    assert.match(prompt, /^You are Codex/)
    assert.match(prompt,/echo/)
    const batch = await ctx.tools.execute({agent,toolStep,signal:AbortSignal.timeout(90000),calls:[{type:'tool-call',id:crypto.randomUUID(),name,arguments:JSON.stringify(args)}]})
    const result = batch.results[0].result
    if (result.isError) throw Error(result.error.message)
    return result.content.map(item=>item.text).join('')
  }
  const result = await call('exec',{code:`text(await tools.echo({s:'yes'}));store('n',12);yield_control();text('after')`})
  assert.match(result,/yes/)
  assert.match(await call('wait',{cell_id:result.match(/cell ID (\S+)/)[1]}), /after/)
  assert.match(await call('exec',{code:`text(load('n'))`}), /12/)
  ctx.emit('session/event', agent.session, { type: 'sandbox/mode', data: { mode: 'read-only' } })
  assert.match(await call('exec', { code: "text(typeof load('n'))" }), /undefined/)
  assert.match(await call('exec',{code:`text(await tools.echo({s:'deny'}))`}), /rejected by guard/)
  assert.match(await call('exec',{code:`text(await tools.read({file_path:'CLAUDE.md'}))`}), /fallback-base/)
  const patch = '*** Begin Patch\n*** Add File: example.txt\n+实际文件测试\n*** End Patch\n'
  const written = await call('exec', {code:`text(await tools.apply_patch(${JSON.stringify(patch)}));text(await tools.read({file_path:'example.txt'}))`})
  assert.match(written,/实际文件测试/)
  const output = await call('exec',{code:`text(await tools.shell_command({command:'(Get-Location).Path; Get-Content -LiteralPath example.txt'}))`})
  assert.match(output,/实际文件测试/)
  assert.match(output,/"exit_code":0/)
  assert.match(output,/"original_token_count":\d+/)
  assert.ok(output.includes(temp.split('\\').at(-1)))
  console.log(output)
  assert.ok(events.some(([name])=>name==='tool/ptc-dispatch'))
  console.log('PASS Electron',process.versions.electron,'DSH ToolStep, exec/wait, store, policy guard, dispatch log')
} finally {
  await ctx.fiber.dispose()
  assert.equal(await realpath(temp),temp)
  assert.ok(temp.startsWith(join(await realpath(tmpdir()),'codex-dsh-')))
  await rm(temp,{recursive:true})
}
