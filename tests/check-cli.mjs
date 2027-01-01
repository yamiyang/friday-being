import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
const cwd = mkdtempSync(join(tmpdir(), 'being-install-'))
const cli = join(cwd, 'bin/friday-being')
const env = {
  PATH: process.env.PATH,
  HOME: cwd,
  npm_config_cache: join(cwd, 'cache'),
  FRIDAY_API_KEY: 'synthetic-key',
}
const run = (cmd, args, input) =>
  execFileSync(cmd, args, { cwd, env, input, encoding: 'utf8', timeout: 20000 })
try {
  const archive = resolve(process.argv[2])
  const manifest = JSON.parse(run('tar', ['-xOf', archive, 'package/package.json']))
  assert.equal(manifest.name, '@kinyo/being')
  run('npm', [
    'install',
    '--offline',
    '--global',
    '--prefix',
    cwd,
    '--no-audit',
    '--no-fund',
    '--ignore-scripts',
    archive,
  ])
  assert.match(run(cli, ['--help']), /chat/)
  // The terminal can be first to start a service shared with the installed desktop client.
  const plugin = join(cwd, 'lib/node_modules/@kinyo/chat/dist')
  mkdirSync(plugin, { recursive: true })
  writeFileSync(
    join(plugin, 'channel.mjs'),
    "export const createAdapter=()=>({relay:async()=> 'fixture',close:async()=>{}})",
  )
  const profile = join(cwd, '.friday')
  mkdirSync(profile, { recursive: true })
  writeFileSync(
    join(profile, 'config.json'),
    JSON.stringify({
      provider: {
        type: 'openai-compatible',
        baseURL: 'https://synthetic.invalid/v1',
        apiKeyEnv: 'FRIDAY_API_KEY',
        model: 'synthetic',
        stream: true,
      },
    }),
  )
  const preload = join(cwd, 'mock.mjs')
  writeFileSync(
    preload,
    `import assert from 'node:assert/strict'
 globalThis.fetch=async(url,options)=>{
   assert.equal(url,'https://synthetic.invalid/v1/chat/completions')
   const body=JSON.parse(options.body)
   assert.equal(body.stream,true)
   assert.equal(body.model,'synthetic')
   if(body.messages[0].content.includes('Friday Critic')){
     assert.equal(body.messages.length,2)
     assert.equal(body.tools,undefined)
     assert.equal(body.max_completion_tokens,256)
     const content=JSON.stringify({progress:1,social:1,knowledge:0.1,surprise:0,confidence:0.9,attribution:'strategy'})
     const data=JSON.stringify({choices:[{delta:{content},finish_reason:'stop'}],usage:{prompt_tokens:90,completion_tokens:42}})
     return new Response('data: '+data+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}})
   }
   assert.equal(body.max_completion_tokens,2048)
   assert.doesNotMatch(body.messages[0].content,/Psyche|pleasure|signals|strategy|emotion|Project rules/i)
   const look=body.tools.find(t=>t.function.name==='introspect')
   assert.deepEqual(look.function.parameters,{type:'object',properties:{},required:[],additionalProperties:false})
   const last=body.messages.at(-1)
   if(last.content==='interrupt') return new Response('', {status:503})
   let delta
   if (last.content === 'feeling') {
     delta = {tool_calls:[{id:'feel',index:0,type:'function',function:{name:'introspect',arguments:'{}'}}]}
   } else if (last.role === 'tool' && last.tool_call_id === 'feel') {
     assert.equal(last.content,'Calm and steady.')
     assert.deepEqual(body.messages.at(-2).tool_calls[0].function,{name:'introspect',arguments:'{}'})
     delta = {content:'steady'}
   } else if (last.content === 'save') {
     delta = {tool_calls:[{id:'c',index:0,type:'function',function:{name:'memory_remember',arguments:JSON.stringify({label:'favorite-color',detail:'green'})}}]}
   } else {
     delta = {content:last.role==='tool'?'stored':body.messages.some(m=>m.content?.includes('favorite-color'))?'found':'empty'}
   }
   const data=JSON.stringify({choices:[{delta,finish_reason:delta.tool_calls?'tool_calls':'stop'}],usage:{prompt_tokens:20,completion_tokens:7}})
   return new Response('data: '+data+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}})
 }`,
  )
  env.NODE_OPTIONS = '--import=' + new URL('file://' + preload).href
  // Merge both streams in the child to preserve the order seen in a terminal.
  const startup = run('/bin/sh', ['-c', 'exec "$1" 2>&1', 'chat', cli], '/exit\n')
  assert.match(startup, /Friday Being ·/)
  assert.doesNotMatch(
    startup.slice(startup.indexOf('Friday Being ·')),
    /ExperimentalWarning|trace-warnings/,
  )
  assert.ok(startup.endsWith('You > '))
  assert.equal(JSON.parse(run(cli, ['life'])).phase, 'dormant')
  // A chat commit can briefly hold the writer lock when a scheduled tick begins.
  const writer = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { DatabaseSync } from 'node:sqlite'
    const db = new DatabaseSync('.friday/being/memory.sqlite')
    db.exec('BEGIN IMMEDIATE')
    console.log('locked')
    setTimeout(() => { db.exec('COMMIT'); db.close() }, 500)
  `,
    ],
    { cwd, env, timeout: 5000 },
  )
  const done = once(writer, 'exit')
  assert.equal(String((await once(writer.stdout, 'data'))[0]).trim(), 'locked')
  try {
    assert.equal(JSON.parse(run(cli, ['tick'])).contacts, 0)
  } finally {
    assert.equal((await done)[0], 0)
  }
  assert.equal(JSON.parse(run(cli, ['psyche'])).lastTurn, 'none')
  assert.match(run(cli, ['chat'], 'save\n/exit\n'), /stored/)
  assert.equal(JSON.parse(run(cli, ['life'])).phase, 'awake')
  assert.equal(run(cli, ['run', 'recall']).trim(), 'found')
  assert.equal(JSON.parse(run(cli, ['turns'])).length, 2)
  const { runtimeClient } = await import(join(cwd, 'lib/node_modules/@kinyo/being/dist/client.js'))
  assert.equal(await runtimeClient(cwd).call({ op: 'relay', path: cwd }), 'fixture')
  assert.equal(JSON.parse(run(cli, ['status'])).interactive, null)
  assert.match(run(cli, ['memory']), /favorite-color/)
  const continued = run(cli, ['chat'], 'interrupt\nnext\n/exit\n')
  assert.match(continued, /PROVIDER_UNAVAILABLE[\s\S]*found/)
  const status = JSON.parse(run(cli, ['status']))
  assert.equal(status.pending, null)
  assert.equal(status.held.length, 1)
  assert.equal(status.interactive, null)
  const final = JSON.parse(run(cli, ['reconcile', status.held[0].event, '5']))
  assert.deepEqual(final.held, [])
  assert.equal(final.interactive, null)
  assert.equal(JSON.parse(run(cli, ['psyche'])).emotion, 'relief')
  const controlled = run(cli, ['chat'], 'message\n/feedback bad\n/psyche\n/sleep\n/exit\n')
  assert.match(controlled, /Psyche · frustration/)
  const rested = JSON.parse(run(cli, ['psyche']))
  assert.equal(rested.fatigue, 0)
  assert.equal(JSON.parse(run(cli, ['life'])).phase, 'sleeping')
  assert.equal(rested.preferences.direct, -0.4)
  assert.equal(JSON.parse(run(cli, ['status'])).interactive, null)
  assert.equal(JSON.parse(run(cli, ['critic'])).attempts, 0)
  run(cli, ['chat'], 'question\nthanks, that works\n/exit\n')
  const reviewed = JSON.parse(run(cli, ['critic']))
  assert.equal(reviewed.accepted, 1)
  assert.equal(reviewed.spent, 132)
  assert.equal(JSON.parse(run(cli, ['status'])).interactive, null)
  env.FRIDAY_BEING_NAME = 'Newcomer'
  assert.equal(run(cli, ['run', 'feeling']).trim(), 'steady')
  assert.equal(JSON.parse(run(cli, ['status'])).interactive, null)
  console.log(
    'Offline CLI installation, SSE, introspection, tool approval, restart, Critic and budget checks passed.',
  )
} finally {
  try {
    if (existsSync(join(cwd, '.friday/being/r.sock')))
      assert.match(run(cli, ['shutdown']), /Runtime stopped/)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
