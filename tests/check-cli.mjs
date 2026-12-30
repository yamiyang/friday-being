import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
const cwd = mkdtempSync(join(tmpdir(), 'being-install-'))
const env = {
  PATH: process.env.PATH,
  HOME: cwd,
  npm_config_cache: join(cwd, 'cache'),
  FRIDAY_API_KEY: 'synthetic',
}
const run = (cmd, args, input) =>
  execFileSync(cmd, args, { cwd, env, input, encoding: 'utf8', timeout: 20000 })
try {
  const archive = resolve(process.argv[2])
  const manifest = JSON.parse(run('tar', ['-xOf', archive, 'package/package.json']))
  assert.equal(manifest.name, 'friday-being')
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
  const cli = join(cwd, 'bin/friday-being')
  assert.match(run(cli, ['--help']), /chat/)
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
   assert.equal(body.max_completion_tokens,2048)
   const last=body.messages.at(-1)
   const save=last.content==='save'
   const text=last.role==='tool'?'stored':body.messages.some(m=>m.content?.includes('favorite-color'))?'found':'empty'
   const delta=save?{tool_calls:[{id:'c',index:0,type:'function',function:{name:'memory_remember',arguments:JSON.stringify({label:'favorite-color',detail:'green'})}}]}:{content:text}
   const data=JSON.stringify({choices:[{delta,finish_reason:save?'tool_calls':'stop'}],usage:{prompt_tokens:20,completion_tokens:7}})
   return new Response('data: '+data+'\\n\\ndata: [DONE]\\n\\n',{headers:{'content-type':'text/event-stream'}})
 }`,
  )
  env.NODE_OPTIONS = '--import=' + new URL('file://' + preload).href
  assert.match(run(cli, ['chat'], 'save\n/exit\n'), /stored/)
  assert.equal(run(cli, ['run', 'recall']).trim(), 'found')
  assert.equal(JSON.parse(run(cli, ['status'])).interactive, 65515)
  assert.match(run(cli, ['memory']), /favorite-color/)
  console.log('Offline CLI installation, SSE, tool approval, restart and budget checks passed.')
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
