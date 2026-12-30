import { test, expect, vi, afterEach } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable, Writable } from 'node:stream'
import { main } from '../../packages/being/src/cli.js'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})
const env = {
  FRIDAY_API_KEY: 'fixture-only',
  FRIDAY_MODEL: 'chat',
  FRIDAY_BASE_URL: 'https://gateway.invalid/v1',
}
function session() {
  const home = mkdtempSync(join(tmpdir(), 'being-cli-'))
  homes.push(home)
  let id = 0
  const transport = vi.fn<typeof fetch>(async () => reply('ready'))
  function profile(value: string) {
    const dir = join(home, '.friday')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), value)
  }
  async function run(args: string[], vars: Record<string, string | undefined> = env, input = '') {
    let output = ''
    const stdout = new Writable({
      write(data, _, done) {
        output += data
        done()
      },
    })
    const code = await main(args, {
      home,
      env: vars,
      input: Readable.from([input]),
      output: stdout,
      now: () => 42,
      uuid: () => 'event-' + ++id,
      transport,
    })
    return { output, code }
  }
  return { home, profile, run, transport }
}
function reply(content: string) {
  return Response.json({
    choices: [{ finish_reason: 'stop', message: { content } }],
    usage: { prompt_tokens: 55, completion_tokens: 7 },
  })
}

test('chat uses the existing Friday profile, keeps the conversation and exits without extra model calls', async () => {
  const { run, profile, transport, home } = session()
  profile(
    JSON.stringify({
      provider: {
        type: 'openai-compatible',
        model: 'configured',
        baseURL: 'https://custom.invalid/v1',
        stream: false,
        apiKeyEnv: 'MY_KEY',
        tokenParameter: 'max_tokens',
      },
      hands: { type: 'mock' },
    }),
  )
  const result = await run([], { MY_KEY: 'fixture-only' }, '\nhello\nagain\n/exit\nignored\n')
  expect(result.output).toContain('ready')
  expect(result.code).toBe(0)
  expect(transport).toHaveBeenCalledTimes(2)
  const [endpoint, options] = transport.mock.calls[1]!
  expect(endpoint).toBe('https://custom.invalid/v1/chat/completions')
  expect(JSON.parse(String(options!.body))).toMatchObject({
    model: 'configured',
    max_tokens: 2048,
    stream: false,
  })
  expect(JSON.parse(String(options!.body)).messages.at(-3).content).toBe('ready')
  expect(statSync(join(home, '.friday', 'being', 'memory.sqlite')).mode & 0o777).toBe(0o600)
  expect((await run(['status'], {})).output).toContain('65522')
})
test('model-requested memory survives another invocation and is private to one named individual', async () => {
  const { run, transport } = session()
  transport.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [
              {
                id: 'a',
                type: 'function',
                function: {
                  name: 'memory_remember',
                  arguments: JSON.stringify({ label: 'color', detail: 'green' }),
                },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 30, completion_tokens: 12 },
    }),
  )
  expect((await run(['run', 'remember green'])).output).toContain('ready')
  expect(transport).toHaveBeenCalledTimes(2)
  expect((await run(['memory'], {})).output).toContain('color')
  expect((await run(['memory'], { FRIDAY_BEING_NAME: 'Bob' })).output).not.toContain('color')
  expect((await run(['run', 'color?'])).code).toBe(0)
  const body = String(transport.mock.calls[2]![1]?.body)
  expect(body).toContain('color')
  expect(body).not.toContain('green')
  expect((await run(['fund', '100'], {})).output).toContain('65610')
})
test('without a valid profile the command fails before opening a connection and never prints secrets', async () => {
  const { run, profile, transport } = session()
  for (const vars of [
    {},
    { FRIDAY_MODEL: 'm', FRIDAY_BASE_URL: 'https://example.invalid' },
    { ...env, FRIDAY_MODEL: 'your-model-id' },
  ]) {
    const result = await run(['run', 'hello'], vars)
    expect(result.code).toBe(2)
    expect(result.output).not.toContain('fixture-only')
  }
  profile('malformed')
  expect((await run(['chat'])).code).toBe(2)
  profile('{"provider":{"type":"unsupported"}}')
  expect((await run(['chat'])).code).toBe(2)
  expect(transport).not.toHaveBeenCalled()
})
test('a failed request is never retried across restarts, and the owner can reconcile before the next dispatch', async () => {
  const { run, transport } = session()
  transport.mockResolvedValueOnce(new Response('', { status: 401 }))
  const first = await run(['run', 'hello'])
  expect(first.code).toBe(1)
  expect(first.output).toContain('http_401')
  expect(first.output).toContain('reconcile')
  expect((await run(['run', 'again'])).output).toContain('reconcile')
  expect(transport).toHaveBeenCalledOnce()
  const pending = JSON.parse((await run(['status'], {})).output).pending
  expect((await run(['reconcile', pending, '0'], {})).code).toBe(0)
  expect((await run(['run', 'again'])).output).toContain('ready')
})
test('owner controls work offline and invalid commands are rejected', async () => {
  const { run, transport } = session()
  expect((await run(['--help'], {})).output).toContain('chat')
  for (const args of [
    ['unknown'],
    ['fund', '-1'],
    ['run'],
    ['reconcile', 'missing', '0'],
    ['run', 'a', 'b'],
  ])
    expect((await run(args)).code).toBe(2)
  expect(transport).not.toHaveBeenCalled()
})

test('low funds halt chat before the request and invalid tool arguments never become memories', async () => {
  const { run, transport } = session()
  transport.mockResolvedValueOnce(
    Response.json({
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            tool_calls: [
              {
                id: 'bad',
                type: 'function',
                function: { name: 'memory_remember', arguments: '{}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 7, completion_tokens: 1 },
    }),
  )
  expect((await run(['chat'], env, 'hello\n')).code).toBe(1)
  transport.mockImplementation(async () =>
    Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'yes' } }] }),
  )
  for (let i = 0; i < 29; i++) expect((await run(['run', 'question'])).code).toBe(0)
  const result = await run(['chat'], env, 'question\n')
  expect(result.output).toContain('fund')
  expect(result.code).toBe(1)
  expect(transport).toHaveBeenCalledTimes(30)
})
test('a blank settlement cannot release a pending reservation', async () => {
  const { run, transport } = session()
  transport.mockResolvedValueOnce(new Response('', { status: 503 }))
  await run(['run', 'hello'])
  const { pending } = JSON.parse((await run(['status'], {})).output)
  expect((await run(['reconcile', pending, ''], {})).code).toBe(2)
  expect(JSON.parse((await run(['status'], {})).output).pending).toBe(pending)
})
