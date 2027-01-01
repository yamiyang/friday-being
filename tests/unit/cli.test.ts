import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { openBeing } from '../../packages/being/src/index.js'
import { personalBodies } from '../../packages/being/src/personal.js'
import { test, expect, vi, afterEach, onTestFinished } from 'vitest'
import { mkdtempSync, rmSync, mkdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PassThrough, Readable, Writable } from 'node:stream'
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
function session(keychain?: (service: string, account: string) => string, clock = () => 42) {
  const home = mkdtempSync(join(tmpdir(), 'being-cli-'))
  homes.push(home)
  let id = 0
  const transport = vi.fn<typeof fetch>(async () => reply('ready'))
  function profile(value: string) {
    const dir = join(home, '.friday')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), value)
  }
  async function run(
    args: string[],
    vars: Record<string, string | undefined> = env,
    input = '',
    runtime?: () => Promise<ReturnType<typeof runtimeClient>>,
  ) {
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
      cwd: home,
      input: Readable.from([input]),
      output: stdout,
      now: clock,
      uuid: () => 'event-' + ++id,
      transport,
      keychain,
      runtime,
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

test('starting chat shows where to type and exiting immediately costs no model calls', async () => {
  const { run, transport } = session()
  const { code, output } = await run([], env, '/exit\n')
  expect(code).toBe(0)
  expect(transport).not.toHaveBeenCalled()
  expect(output).toMatch(/Type a message and press Enter · \/exit to quit\nYou > $/)
})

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
  expect(JSON.parse((await run(['status'], {})).output).interactive).toBeNull()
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
  expect(JSON.parse((await run(['fund', '100'], {})).output).interactive).toBeNull()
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
test('after an interrupted turn the CLI can spend the remaining allowance without retrying', async () => {
  const { run, transport } = session()
  transport
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
  const first = await run(['run', 'hello'])
  expect(first.code).toBe(1)
  expect(first.output).toContain('http_503')
  expect(transport).toHaveBeenCalledTimes(3)
  const status = JSON.parse((await run(['status'], {})).output)
  expect(status.interactive).toBeNull()
  expect(status.pending).toBeNull()
  expect(status.held).toEqual([
    { event: 'event-2', activity: 'interactive', reserved: Number.MAX_SAFE_INTEGER },
  ])
  expect((await run(['run', 'new message'])).output).toContain('ready')
  expect(transport).toHaveBeenCalledTimes(4)
  expect(String(transport.mock.calls[3]![1]!.body)).not.toContain('hello')
  const settled = await run(['reconcile', 'event-2', '10'], {})
  expect(settled.code).toBe(0)
  expect(JSON.parse(settled.output)).toMatchObject({ interactive: null, held: [] })
})
test('chat stays open after a gateway failure and shows the available balance', async () => {
  const { run, transport } = session()
  transport
    .mockRejectedValueOnce(new Error('unreachable'))
    .mockRejectedValueOnce(new Error('unreachable'))
    .mockRejectedValueOnce(new Error('unreachable'))
  const result = await run([], env, 'first\nsecond\n/exit\n')
  expect(result.output).toContain('unlimited')
  expect(result.output).toContain('transport_error')
  expect(result.output).toContain('ready')
  expect(result.code).toBe(0)
  expect(transport).toHaveBeenCalledTimes(4)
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
  const { run, transport, home } = session()
  const dir = join(home, '.friday', 'being')
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, 'memory.sqlite'))
  openBeing(db, {
    scope: { tenant: 'local', owner: 'self', id: 'Friday' },
    identity: { name: 'Friday', gender: '', persona: '' },
    allowance: { interactive: 1843208 },
    maxOutput: 2048,
    now: () => 42,
  })
  db.close()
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
  expect((await run(['chat'], env, 'hello\n')).code).toBe(0)
  transport.mockImplementation(async () =>
    Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'yes' } }] }),
  )
  for (let i = 0; i < 900; i++) expect((await run(['run', 'question'])).code).toBe(0)
  const result = await run(['chat'], env, 'question\n')
  expect(result.output).toContain('fund')
  expect(result.code).toBe(1)
  expect(transport).toHaveBeenCalledTimes(902)
  // Opens the database 900 times, which a busy machine cannot do in five seconds.
}, 60000)
test('a blank settlement cannot release a pending reservation', async () => {
  const { run, transport } = session()
  transport
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(new Response('', { status: 503 }))
  await run(['run', 'hello'])
  const { held } = JSON.parse((await run(['status'], {})).output)
  const pending = held[0].event
  expect((await run(['reconcile', pending, ''], {})).code).toBe(2)
  expect(JSON.parse((await run(['status'], {})).output).held).toEqual(held)
})

const pin = {
  baseURL: env.FRIDAY_BASE_URL,
  apiKeyEnv: 'FRIDAY_API_KEY',
  service: 'test-service',
  account: 'user',
}
const localProfile = JSON.stringify({
  provider: {
    type: 'openai-compatible',
    model: 'chat',
    baseURL: pin.baseURL,
    apiKeyEnv: pin.apiKeyEnv,
  },
})
function pinKey(home: string, values: object) {
  const root = join(home, '.friday', 'being')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'keychain.json'), JSON.stringify(values), { mode: 0o600 })
}
test('a direct launch with no shell functions can resolve a matching macOS Keychain reference', async () => {
  const keychain = vi.fn(() => 'mock-keychain-value')
  const { run, home, profile, transport } = session(keychain)
  profile(localProfile)
  pinKey(home, pin)
  const result = await run(['run', 'hi'], {})
  expect(result.code).toBe(0)
  expect(keychain).toHaveBeenCalledWith(pin.service, pin.account)
  expect(result.output).not.toContain('mock-keychain-value')
  expect(transport.mock.calls[0]![1]?.headers).toMatchObject({
    Authorization: 'Bearer mock-keychain-value',
  })
  expect((await run(['run', 'hi'])).code).toBe(0)
  expect(transport.mock.calls[1]![1]?.headers).toMatchObject({
    Authorization: 'Bearer fixture-only',
  })
  expect((await run(['status'], {})).code).toBe(0)
  expect(keychain).toHaveBeenCalledOnce()
})
test('a pin cannot supply credentials for a changed destination, malformed selector or environment-only setup', async () => {
  const keychain = vi.fn(() => 'wrong')
  const { run, profile, home, transport } = session(keychain)
  pinKey(home, pin)
  expect(
    (await run(['run', 'hello'], { FRIDAY_MODEL: 'custom', FRIDAY_BASE_URL: pin.baseURL })).code,
  ).toBe(2)
  profile(localProfile)
  for (const changed of [
    { baseURL: 'https://other.invalid/v1' },
    { apiKeyEnv: 'OTHER' },
    { service: '' },
    { account: 123 },
  ]) {
    pinKey(home, { ...pin, ...changed })
    expect((await run(['run', 'hi'], {})).code).toBe(2)
  }
  expect(keychain).not.toHaveBeenCalled()
  expect(transport).not.toHaveBeenCalled()
})
test('a locked Keychain fails locally without displaying lookup details', async () => {
  const { home, profile, run, transport } = session(() => {
    throw Error('secret-output')
  })
  profile(localProfile)
  pinKey(home, pin)
  const result = await run(['chat'], {})
  expect(result.code).toBe(2)
  expect(result.output).toContain('Keychain')
  expect(result.output).not.toContain('secret-output')
  expect(transport).not.toHaveBeenCalled()
})

test('an unconfigured host and a host without a Keychain adapter both keep the explicit key requirement', async () => {
  const lookup = vi.fn(() => 'not-used')
  for (const adapter of [lookup, undefined]) {
    const { profile, run, home } = session(adapter)
    profile(localProfile)
    if (!adapter) pinKey(home, pin)
    const result = await run(['chat'], {})
    expect(result.code).toBe(2)
    expect(result.output).toContain('FRIDAY_API_KEY')
  }
  expect(lookup).not.toHaveBeenCalled()
})

test('only the owner can park a stopped legacy turn by its exact event without model traffic', async () => {
  const { run, transport, home } = session()
  const initial = JSON.parse((await run(['status'], {})).output)
  expect(initial).toMatchObject({ interactive: null, maintenance: 0, pending: null })
  const db = new DatabaseSync(join(home, '.friday', 'being', 'memory.sqlite'))
  const person = openBeing(db, {
    scope: { tenant: 'local', owner: 'self', id: 'Friday' },
    now: () => 1,
    maxOutput: 2048,
  })
  await person.send(
    { event: 'old', session: 's', user: 'hello', audience: 'owner' },
    {
      async *generate() {
        yield { type: 'error', code: 'timeout', retryable: false }
      },
    },
  )
  db.close()
  const blocked = await run(['run', 'hello'])
  expect(blocked.code).toBe(1)
  expect(blocked.output).toContain('friday-being hold old')
  expect((await run(['hold', 'wrong'], {})).code).toBe(2)
  const held = await run(['hold', 'old'], {})
  expect(held.code).toBe(0)
  expect(JSON.parse(held.output)).toMatchObject({
    interactive: null,
    pending: null,
    held: [{ event: 'old', reserved: Number.MAX_SAFE_INTEGER }],
  })
  expect(transport).not.toHaveBeenCalled()
  expect((await run(['run', 'next'])).output).toContain('ready')
})

test('an invalid completion count never reuses an earlier failure or clears another hold', async () => {
  const { run, transport } = session()
  transport.mockResolvedValueOnce(new Response('', { status: 401 })).mockResolvedValueOnce(
    Response.json({
      choices: [{ finish_reason: 'stop', message: { content: 'invalid' } }],
      usage: { prompt_tokens: 9, completion_tokens: 3000 },
    }),
  )
  const result = await run([], env, 'first\nsecond\n/exit\n')
  expect(result.output).toContain('http_401')
  expect(result.output).toContain('invalid_usage')
  const status = JSON.parse((await run(['status'], {})).output)
  expect(status.held).toHaveLength(2)
  expect(status.interactive).toBeNull()
  expect((await run(['reconcile', status.held[0].event, '0'], {})).code).toBe(0)
  expect(JSON.parse((await run(['status'], {})).output).held).toEqual([status.held[1]])
})
test('psyche and sleep are offline commands, with no model or credentials required', async () => {
  const { run, transport } = session()
  for (const command of ['psyche', 'sleep']) {
    const result = await run([command], {})
    expect(result.code).toBe(0)
    expect(JSON.parse(result.output)).toMatchObject({
      emotion: 'calm',
      strategy: 'direct',
      fatigue: 0,
    })
  }
  expect(transport).not.toHaveBeenCalled()
})
test('chat controls rate only the delivered turn, correct a rating and rest without extra paid calls', async () => {
  const { run, transport } = session()
  const result = await run(
    [],
    env,
    '/feedback bad\nhello\n/feedback bad\n/psyche\n/feedback good\n/feedback clear\n/sleep\n/exit\n',
  )
  expect(transport).toHaveBeenCalledOnce()
  expect(result.output).toContain('No delivered reply')
  expect(result.output).toContain('frustration')
  expect(result.output).toContain('satisfaction')
  const state = JSON.parse((await run(['psyche'], {})).output)
  expect(state.preferences.direct).toBe(0)
  expect(state.fatigue).toBe(0)
  expect(JSON.parse((await run(['status'], {})).output).interactive).toBeNull()
})
test('ratings stick to the host domain and an interrupted turn clears the previous target', async () => {
  const { run, transport } = session()
  transport
    .mockResolvedValueOnce(reply('ready'))
    .mockRejectedValueOnce(new Error('gone'))
    .mockRejectedValueOnce(new Error('gone'))
    .mockRejectedValueOnce(new Error('gone'))
  const scoped = { ...env, FRIDAY_BEING_DOMAIN: 'design' }
  const result = await run(
    [],
    scoped,
    'hello\n/feedback good\nagain\n/feedback bad\n/feedback invalid\n/exit\n',
  )
  expect(result.output).toContain('No delivered reply')
  expect(result.output).toContain('/feedback good|bad|clear')
  expect(transport).toHaveBeenCalledTimes(4)
  expect(JSON.parse((await run(['psyche'], scoped)).output).preferences.direct).toBe(0.4)
  expect(JSON.parse((await run(['psyche'], {})).output).preferences.direct).toBe(0)
})

test('the CLI independently evaluates a correction with the saved provider and no tool catalog', async () => {
  const { profile, transport, run } = session()
  profile(localProfile)
  transport.mockImplementation(async (_, opts) => {
    const body = JSON.parse(String(opts!.body))
    return body.messages[0].content.includes('Friday Critic')
      ? reply(
          JSON.stringify({
            progress: -1,
            social: -0.6,
            knowledge: 0.8,
            surprise: 0.5,
            confidence: 0.9,
            attribution: 'strategy',
          }),
        )
      : reply('answer')
  })
  const result = await run([], env, 'derive it\n这个不对，请再检查一下\n/exit\n')
  expect(result.code).toBe(0)
  expect(transport).toHaveBeenCalledTimes(3)
  const [endpoint, opts] = transport.mock.calls.find(([, o]) =>
    String(o!.body).includes('Friday Critic'),
  )!
  expect(endpoint).toBe(env.FRIDAY_BASE_URL + '/chat/completions')
  expect(opts!.headers).toMatchObject({ Authorization: 'Bearer fixture-only' })
  const body = JSON.parse(String(opts!.body))
  expect(body.messages).toHaveLength(2)
  expect(body.model).toBe('chat')
  expect(body.max_completion_tokens).toBe(256)
  expect(body.tools).toBeUndefined()
  expect(result.output).not.toContain('attribution')
  const state = JSON.parse((await run(['psyche'], {})).output)
  expect(state.preferences.direct).toBeCloseTo(-0.18)
  const status = JSON.parse((await run(['status'], {})).output)
  expect(status.interactive).toBeNull()
  expect(status.critic).toMatchObject({ dailyTokens: 8192, spent: 62, attempts: 1, accepted: 1 })
})

test('a separate critic model uses the original endpoint and can be turned off without changing the actor', async () => {
  for (const cap of ['0', '8192']) {
    const { run, profile, transport } = session()
    profile(
      JSON.stringify({
        provider: {
          type: 'openai-compatible',
          model: 'actor',
          apiKeyEnv: 'KEY',
          baseURL: env.FRIDAY_BASE_URL,
          tokenParameter: 'max_tokens',
        },
      }),
    )
    const result = await run(
      [],
      { KEY: 'synthetic', FRIDAY_BEING_CRITIC_TOKENS: cap, FRIDAY_BEING_CRITIC_MODEL: 'judge' },
      'question\nthanks, that works\n/exit\n',
    )
    expect(result.code).toBe(0)
    const requests = transport.mock.calls.map(([, o]) => JSON.parse(String(o!.body)))
    expect(requests.map((r) => r.model)).toEqual(
      cap === '0' ? ['actor', 'actor'] : ['actor', 'actor', 'judge'],
    )
    if (cap !== '0') expect(requests.at(-1).max_tokens).toBe(256)
  }
})
test('invalid critic configuration never triggers a model', async () => {
  const { transport, run } = session()
  expect(
    (await run([], { ...env, FRIDAY_BEING_CRITIC_TOKENS: 'oops' }, 'hello\n')).output,
  ).toContain('FRIDAY_BEING_CRITIC_TOKENS')
  expect(transport).not.toHaveBeenCalled()
})

test('critic counters can be read within chat and offline with no model calls', async () => {
  const { run, transport } = session()
  const result = await run([], env, '/critic\n/exit\n')
  expect(result.output).toContain('0/8 reviews')
  expect(transport).not.toHaveBeenCalled()
  const offline = await run(['critic'], {})
  expect(offline.code).toBe(0)
  expect(JSON.parse(offline.output)).toMatchObject({
    attempts: 0,
    accepted: 0,
    remaining: 8192,
    spent: 0,
    limit: 8,
  })
  expect(transport).not.toHaveBeenCalled()
})

test('life inspection, timezone, one-shot ticks and the foreground loop work without credentials', async () => {
  const { run, transport } = session()
  const local = { FRIDAY_BEING_TIMEZONE: 'Asia/Shanghai' }
  const initial = await run(['life'], local)
  expect(initial.code).toBe(0)
  expect(JSON.parse(initial.output)).toMatchObject({
    phase: 'dormant',
    timeZone: 'Asia/Shanghai',
    localHour: 8,
  })
  expect(await run(['tick'], local)).toEqual(initial)
  expect((await run(['life'], { FRIDAY_BEING_TIMEZONE: 'Not/AZone' })).output).toContain(
    'FRIDAY_BEING_TIMEZONE',
  )
  expect((await run([], env, '/life\n/exit\n')).output).toContain('dormant')
  vi.useFakeTimers()
  try {
    const live = run(['start'], local)
    await vi.advanceTimersByTimeAsync(61000)
    const stop = await run(['stop'], local)
    expect(stop.code).toBe(0)
    await vi.advanceTimersByTimeAsync(60000)
    expect((await live).output).toContain('Lifecycle')
  } finally {
    vi.useRealTimers()
  }
  expect(transport).not.toHaveBeenCalled()
})

test('the local runner reports an opted-in notice once and stops from the same individual', async () => {
  const hour = 3600000
  let clock = Date.UTC(2026, 0, 1, 12)
  const { run, transport } = session(undefined, () => clock)
  const local = { FRIDAY_BEING_TIMEZONE: 'UTC', FRIDAY_BEING_CHECKINS: '1' }
  for (let i = 0; i < 6; i++) {
    clock += 24 * hour
    expect((await run(['run', 'hi'], { ...local, ...env })).code).toBe(0)
  }
  for (let i = 0; i < 69; i++) {
    expect(JSON.parse((await run(['tick'], local)).output).notice).toBeUndefined()
    clock += hour
  }
  vi.useFakeTimers()
  try {
    const live = run(['start'], local)
    await vi.advanceTimersByTimeAsync(61000)
    await run(['stop'], local)
    await vi.advanceTimersByTimeAsync(60000)
    const result = await live
    expect(result.output.match(/Checking in/g)).toHaveLength(1)
  } finally {
    vi.useRealTimers()
  }
  expect(transport).toHaveBeenCalledTimes(6)
})

function writeFileCall(path: string) {
  return Response.json({
    choices: [
      {
        finish_reason: 'tool_calls',
        message: {
          tool_calls: [
            {
              id: 'write',
              type: 'function',
              function: { name: 'fs_write', arguments: JSON.stringify({ path, content: 'test' }) },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 8, completion_tokens: 4 },
  })
}
test('the CLI shares its current directory for ordinary writes, alongside memory and introspection', async () => {
  const { transport, home, run } = session()
  transport.mockResolvedValueOnce(writeFileCall('hello.txt'))
  const result = await run([], env, 'write\n/exit\n')
  expect(result.code).toBe(0)
  expect(result.output).toContain('LocalBody (shared')
  const request = JSON.parse(String(transport.mock.calls[0]![1]!.body))
  expect(request.tools.map((t: any) => t.function.name)).toEqual(
    expect.arrayContaining([
      'fs_read',
      'fs_write',
      'sandbox_exec',
      'memory_remember',
      'introspect',
    ]),
  )
  expect(readFileSync(join(home, 'hello.txt'), 'utf8')).toBe('test')
})
test('bodyless and terminal opt-outs preserve native tools and prevent filesystem access', async () => {
  const { run, transport } = session()
  expect((await run(['run', '--no-body', 'hi'])).code).toBe(0)
  expect((await run(['run', 'hi'], { ...env, FRIDAY_LOCAL_EXEC: '0' })).code).toBe(0)
  const tools = transport.mock.calls.map(([, i]) =>
    JSON.parse(String(i!.body)).tools.map((t: any) => t.function.name),
  )
  expect(tools[0]).not.toContain('fs_read')
  expect(tools[0]).toContain('memory_read')
  expect(tools[1]).toContain('fs_read')
  expect(tools[1]).not.toContain('sandbox_exec')
})
test('sensitive writes are denied without a TTY unless explicitly trusted for this invocation', async () => {
  const { run, transport, home } = session()
  transport.mockResolvedValueOnce(writeFileCall('package.json'))
  expect((await run(['run', 'save'])).code).toBe(1)
  expect(() => statSync(join(home, 'package.json'))).toThrow()
  transport.mockResolvedValueOnce(writeFileCall('package.json'))
  expect((await run(['run', '--trust', 'save'])).code).toBe(0)
  expect(readFileSync(join(home, 'package.json'), 'utf8')).toBe('test')
})
test.each(['yes', 'no', 'EOF'])('interactive shared review: %s', async (answer) => {
  const { home, transport } = session()
  transport.mockResolvedValueOnce(writeFileCall('package.json'))
  const input = new PassThrough()
  let output = ''
  const stdout = new Writable({
    write(data, _, done) {
      output += data
      if (String(data).includes('[y/N]'))
        setImmediate(() => (answer === 'EOF' ? input.end() : input.write(answer + '\n')))
      done()
    },
  })
  const code = await main(['run', 'save'], {
    home,
    cwd: home,
    interactive: true,
    env,
    input,
    output: stdout,
    now: () => 42,
    uuid: () => 'task',
    transport,
  })
  expect(output).toMatch(/Approve.*fs.write.*package.json/)
  expect(code).toBe(answer === 'yes' ? 0 : 1)
  if (answer === 'yes') expect(readFileSync(join(home, 'package.json'), 'utf8')).toBe('test')
  else expect(() => statSync(join(home, 'package.json'))).toThrow()
})
test.each(['chat', 'run'])('an unanswered review ends %s at the time limit', async (command) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => void vi.useRealTimers())
  const { home, transport } = session()
  transport.mockResolvedValueOnce(writeFileCall('package.json'))
  const input = new PassThrough()
  let output = ''
  const stdout = new Writable({
    write(data, _, done) {
      output += data
      if (String(data).includes('[y/N]'))
        setImmediate(() => void vi.advanceTimersByTimeAsync(999 * 60000))
      if (String(data).includes('Time limit')) setImmediate(() => input.write('/exit\n'))
      done()
    },
  })
  if (command === 'chat') setImmediate(() => input.write('save\n'))
  const code = await main(command === 'chat' ? ['chat'] : ['run', 'save'], {
    home,
    cwd: home,
    interactive: true,
    env,
    input,
    output: stdout,
    now: () => 42,
    uuid: () => 'task',
    transport,
  })
  // The chat stays open and takes the next line, which is /exit.
  expect(code).toBe(command === 'chat' ? 0 : 1)
  expect(output).toContain('Time limit reached. This turn stopped before finishing.')
  expect(transport).toHaveBeenCalledOnce()
  expect(() => statSync(join(home, 'package.json'))).toThrow()
})
test('body flags are limited to chat and run and cannot contradict each other', async () => {
  const { run, transport } = session()
  expect((await run(['--no-body'], env, '/exit\n')).output).toContain('No Body')
  expect((await run(['chat', '--trust'], env, '/exit\n')).output).toContain('FULL TRUST')
  for (const args of [
    ['run', '--trust', '--no-body'],
    ['--trust', '--no-body'],
    ['tick', '--trust'],
  ])
    expect((await run(args)).code).toBe(2)
  expect(transport).not.toHaveBeenCalled()
})
test('rejecting a sensitive change keeps chat open and renders control characters visibly', async () => {
  const { home, transport } = session()
  transport.mockResolvedValueOnce(writeFileCall('scripts/unsafe\u202e.txt'))
  const input = new PassThrough()
  let output = ''
  let prompts = 0
  const stdout = new Writable({
    write(data, _, done) {
      output += data
      if (String(data).includes('You >'))
        setImmediate(() => input.write(++prompts === 1 ? 'save\n' : '/exit\n'))
      if (String(data).includes('[y/N]')) setImmediate(() => input.write('no\n'))
      done()
    },
  })
  const code = await main(['chat'], {
    home,
    cwd: home,
    interactive: true,
    env,
    input,
    output: stdout,
    now: () => 42,
    uuid: () => 'task',
    transport,
  })
  expect(output).toContain('unsafe\\u202e.txt')
  expect(output).toContain('Action denied')
  expect(code).toBe(0)
  expect(prompts).toBe(2)
  expect(transport).toHaveBeenCalledOnce()
})
test('host bodyless setting applies to personal CLI sessions too', async () => {
  const { run } = session()
  expect((await run([], { ...env, FRIDAY_BEING_BODY: 'none' }, '/exit\n')).output).toContain(
    'No Body',
  )
})

test('changing the authorized view during inference stops delivery without retrying', async () => {
  const { run, transport, home } = session()
  transport.mockImplementationOnce(async () => {
    const db = new DatabaseSync(join(home, '.friday', 'being', 'memory.sqlite'))
    const person = openBeing(db, {
      scope: { tenant: 'local', owner: 'self', id: 'Friday' },
      now: () => 42,
      maxOutput: 2048,
    })
    person.grantTeam(true)
    db.close()
    return reply('stale')
  })
  const result = await run(['run', 'question'])
  expect(result.output).toContain('Request stopped (invalidated)')
  expect(result.output).not.toContain('stale')
  expect(result.code).toBe(1)
  expect(transport).toHaveBeenCalledOnce()
})

test('run defaults to unlimited steps and completes past three hundred tool calls', async () => {
  const { run, transport } = session()
  const summary = (init?: RequestInit) => String(init!.body).includes('Write a handover note')
  let calls = 0
  transport.mockImplementation(async (_, init) => {
    if (summary(init))
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: 'note' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      })
    calls++
    return Response.json({
      choices: [
        calls <= 305
          ? {
              finish_reason: 'tool_calls',
              message: {
                tool_calls: [
                  {
                    id: 'c',
                    type: 'function',
                    function: {
                      name: 'memory_read',
                      arguments: JSON.stringify({ ref: 'memory:directory' }),
                    },
                  },
                ],
              },
            }
          : { finish_reason: 'stop', message: { content: 'done' } },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    })
  })
  const result = await run(['run', 'loop'])
  expect(result.code).toBe(0)
  expect(result.output).toContain('done')
  expect(calls).toBe(306)
}, 30000)

function lend(home: string, value: object | string) {
  const dir = join(home, '.friday', 'local-body')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, createHash('sha256').update('"Friday"').digest('hex') + '.json'),
    typeof value === 'string' ? value : JSON.stringify({ version: 1, being: 'Friday', ...value }),
    { mode: 0o600 },
  )
}
test('a saved full trust mode runs sensitive writes without a terminal', async () => {
  const { home, run, transport } = session()
  lend(home, { relationship: 'private' })
  transport.mockResolvedValueOnce(writeFileCall('package.json'))
  expect((await run(['run', 'save'])).code).toBe(0)
  expect(readFileSync(join(home, 'package.json'), 'utf8')).toBe('test')
  expect((await run([], env, '/exit\n')).output).toContain('LocalBody (private')
  const other = { ...env, FRIDAY_BEING_NAME: 'River' }
  expect((await run([], other, '/exit\n')).output).toContain('LocalBody (shared')
})
test('a lease reviews ordinary writes and shows when it ends', async () => {
  const { home, run, transport } = session()
  lend(home, { relationship: 'borrowed', expiresAt: 5000 })
  transport.mockResolvedValueOnce(writeFileCall('hello.txt'))
  expect((await run(['run', 'save'])).code).toBe(1)
  expect(() => statSync(join(home, 'hello.txt'))).toThrow()
  expect((await run([], env, '/exit\n')).output).toContain(
    'LocalBody (borrowed · current directory · until 1970-01-01T00:00:05.000Z)',
  )
})
test('an ended lease chats without a Body and an unreadable mode stops', async () => {
  const { home, run, transport } = session()
  lend(home, { relationship: 'borrowed', expiresAt: 42 })
  const ended = await run([], env, 'hi\n/exit\n')
  expect(ended.code).toBe(0)
  expect(ended.output).toContain('lease has ended')
  const { tools } = JSON.parse(String(transport.mock.calls[0]![1]!.body))
  expect(tools.map((t: any) => t.function.name)).not.toContain('fs_read')
  lend(home, '{')
  const broken = await run(['run', 'hi'])
  expect(broken).toMatchObject({ code: 2, output: expect.stringContaining('friday body mode') })
  expect((await run(['run', '--no-body', 'hi'])).code).toBe(0)
})
test('the terminal names every lent Body and warns when nothing is lent', async () => {
  const { home, run } = session()
  const vars = { ...env, FRIDAY_BODY_URL: 'https://body.example' }
  const { transfer } = personalBodies(home, vars, home, () => 0)
  transfer('Friday', 'borrowed', 1, 'remote')
  const both = (await run([], vars, '/exit\n')).output
  expect(both).toContain('LocalBody (shared')
  expect(both).toContain('Body remote (borrowed · remote · until 1970-01-01T01:00:00.000Z)')
  transfer('Friday', 'none')
  transfer('Friday', 'none', undefined, 'remote')
  expect((await run([], vars, '/exit\n')).output).toContain('No Body · nothing is lent')
  const closed = { ...vars, FRIDAY_BEING_BODY: 'none' }
  expect((await run([], closed, '/exit\n')).output).toMatch(/^No Body$/m)
})

test('a temporary rate limit is handled inside the same CLI turn', async () => {
  const { run, transport } = session()
  transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
  expect((await run(['run', 'hello'])).output).toContain('ready')
  expect(transport.mock.calls[0]![1]!.body).toBe(transport.mock.calls[1]![1]!.body)
})

import { listenRuntime, runtimeClient } from '../../packages/being/src/client.js'
test('CLI and runtime clients observe one execution including explicit review and terminal inspection', async () => {
  const { home, run, transport } = session()
  const rt = await listenRuntime(home, {}, transport)
  const client = runtimeClient(home)
  const shared = () => Promise.resolve(client)
  try {
    const first = await run(['run', '--no-body', 'hello'], env, '', shared)
    expect(first.output).toContain('ready')
    expect(await client.call({ op: 'recent', name: 'Friday' })).toMatchObject([
      { state: 'done', id: 'event-2' },
    ])
    expect((await run(['turns'], {}, '', shared)).output).toContain('event-2')
    expect((await run(['inspect', 'event-1', 'event-2'], {}, '', shared)).output).toContain('ready')
    expect((await run(['cancel', 'event-1', 'event-2'], {}, '', shared)).output).toContain('false')
    expect((await run(['resolve', 'event-1', 'event-2', 'note'], {}, '', shared)).output).toContain(
      'false',
    )
    transport.mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              tool_calls: [
                {
                  type: 'function',
                  id: 'one',
                  function: { name: 'sandbox_exec', arguments: '{"command":"printf unsafe"}' },
                },
              ],
            },
          },
        ],
        usage: { completion_tokens: 1, prompt_tokens: 2 },
      }),
    )
    expect((await run(['run', 'command'], env, '', shared)).output).toMatch(/declined/)
  } finally {
    await rt.close()
  }
})

test('a disconnected approval channel stops that command but keeps the terminal open', async () => {
  const { home, run } = session()
  const rt = runtimeClient(home)
  const shared = () =>
    Promise.resolve({
      ...rt,
      call: async () => {
        throw Error('offline')
      },
      send: async (
        _input: unknown,
        emit: (event: import('../../packages/being/src/client.js').Event) => void,
        signal: AbortSignal,
      ) => {
        emit({ type: 'approval', name: 'sandbox.exec', args: { command: 'cmd' }, id: 'id' })
        await vi.waitFor(() => expect(signal.aborted).toBe(true))
        return { type: 'error' as const, code: 'STOP', text: 'Stopped' }
      },
    })
  const result = await run(['chat'], env, 'hello\n/exit\n', shared)
  expect(result).toMatchObject({ code: 0, output: expect.stringContaining('Stopped') })
})

test('a CLI workspace opt-out cannot be relaxed by a shared service', async () => {
  const { home, run, transport } = session()
  const service = await listenRuntime(home, {}, transport)
  try {
    const result = await run(
      ['run', 'hello'],
      { ...env, FRIDAY_BEING_BODY: 'none' },
      '',
      async () => runtimeClient(home),
    )
    expect(result.code).toBe(0)
    expect(String(transport.mock.calls[0]![1]!.body)).not.toContain('fs_write')
  } finally {
    await service.close()
  }
})

test('mailbox commands target a single name and never require a model', async () => {
  const { home, run, transport } = session()
  const server = await listenRuntime(home, {}, transport)
  try {
    for (const command of ['channels-status', 'unenroll', 'enroll']) {
      const result = await run([command], {}, '', async () => runtimeClient(home))
      if (command === 'enroll') expect(result.output).toContain('Bring')
      else
        expect(JSON.parse(result.output)).toMatchObject({
          connected: false,
          enrolled: false,
          locked: false,
        })
    }
    expect(transport).not.toHaveBeenCalled()
  } finally {
    await server.close()
  }
})

test('the CLI uses the shared plan account without an API key and can reconfigure it', async () => {
  const f = session(undefined, Date.now)
  const status = await f.run(['plan', 'list'], {})
  expect(status).toEqual({ output: '[]\n', code: 0 })
  const path = join(f.home, '.friday', 'being', 'plans.sqlite')
  const db = new DatabaseSync(path)
  db.prepare(
    'INSERT INTO plan_accounts_v1(provider,id,subject,label,credential) VALUES(?,?,?,?,?)',
  ).run(
    'chatgpt',
    'fixture',
    'identity',
    'Mock',
    JSON.stringify({
      access: 'fixture-plan',
      refresh: 'fixture-refresh',
      expires: Date.now() + 3600000,
      client: 'issued',
      label: 'Mock',
      scope: 'chatgpt.tokens.use.direct',
      subject: 'identity',
    }),
  )
  db.close()
  f.transport.mockResolvedValueOnce(Response.json({ data: [{ id: 'chosen' }] }))
  expect((await f.run(['plan', 'models', 'chatgpt', 'fixture'], {})).output).toBe('["chosen"]\n')
  expect((await f.run(['plan', 'use', 'chatgpt', 'fixture', 'chosen'], {})).output).toContain(
    'selected for Friday',
  )
  f.transport.mockResolvedValueOnce(
    new Response(
      'data: ' +
        JSON.stringify({
          type: 'response.completed',
          response: {
            usage: { input_tokens: 1, output_tokens: 1 },
            output: [
              { type: 'message', content: [{ type: 'output_text', text: 'signed-in reply' }] },
            ],
          },
        }) +
        '\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    ),
  )
  expect(await f.run(['run', 'hi'], {})).toEqual({ code: 0, output: 'signed-in reply\n' })
  f.transport.mockResolvedValueOnce(new Response(null, { status: 429 }))
  expect((await f.run(['run', 'another'], {})).output).toContain('Request failed (plan)')
  expect((await f.run(['plan', 'clear'], {})).output).toContain('selection cleared')
  expect((await f.run(['plan', 'disconnect', 'chatgpt', 'fixture'], {})).output).toContain(
    'disconnected',
  )
  for (const arguments_ of [
    ['login'],
    ['login', 'chatgpt', 'acc', 'extra'],
    ['list', 'extra'],
    ['models'],
    ['models', 'chatgpt'],
    ['models', 'chatgpt', 'x', 'extra'],
    ['use'],
    ['use', 'chatgpt'],
    ['use', 'chatgpt', 'acc'],
    ['clear', 'extra'],
    ['disconnect'],
    ['disconnect', 'chatgpt'],
    ['disconnect', 'chatgpt', 'x', 'extra'],
    ['unknown'],
  ])
    expect((await f.run(['plan', ...arguments_], {})).code).toBe(2)
})

test('the CLI leaves interactive login to the official browser flow and reports its result', async () => {
  const { run } = session()
  const mock = await import('../../packages/being/src/plan.js')
  const real = mock.openLocalPlans
  const plans = vi.spyOn(mock, 'openLocalPlans').mockImplementation((...args) => ({
    ...real(...args),
    signIn: vi.fn().mockResolvedValueOnce({
      url: 'https://auth.openai.com/',
      completed: Promise.resolve('account'),
    }),
  }))
  try {
    const connected = await run(['plan', 'login', 'chatgpt'])
    expect(connected).toEqual({
      code: 0,
      output: expect.stringContaining('Connected account account'),
    })
    plans.mockImplementation((...args) => ({
      ...real(...args),
      signIn: async () => ({ url: 'https://auth.openai.com/', completed: Promise.resolve(null) }),
    }))
    expect(await run(['plan', 'login', 'chatgpt', 'account'])).toEqual({
      code: 2,
      output: expect.stringContaining('Unable to connect'),
    })
  } finally {
    plans.mockRestore()
  }
})

test('run --image attaches a PNG and rejects unreadable or unsupported files', async () => {
  const { home, run, transport } = session()
  const file = join(home, 'pic.png')
  writeFileSync(file, Buffer.from('hello'))
  const ok = await run(['run', '--image', file, 'look'])
  expect(ok.code).toBe(0)
  expect(JSON.parse(String(transport.mock.calls[0]![1]!.body)).messages.at(-1)).toEqual({
    role: 'user',
    content: [
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
    ],
  })
  const missingValue = await run(['run', '--image'])
  expect(missingValue.code).toBe(2)
  for (const args of [
    ['run', '--image', join(home, 'bad.gif'), 'look'],
    ['run', '--image', join(home, 'missing.png'), 'look'],
    ['run', '--image', file + '.empty.png', 'look'],
  ]) {
    if (args[2] === file + '.empty.png') writeFileSync(args[2], '')
    const bad = await run(args)
    expect(bad.code).toBe(2)
    expect(bad.output).toContain('Attach readable')
  }
  expect(transport).toHaveBeenCalledTimes(1)
})
test('run --image forwards attachments through the shared runtime', async () => {
  const { home, run, transport } = session()
  const file = join(home, 'pic.png')
  writeFileSync(file, Buffer.from('hello'))
  const rt = await listenRuntime(home, {}, transport)
  try {
    const result = await run(
      ['run', '--no-body', '--image', file, 'look'],
      env,
      '',
      async () => runtimeClient(home),
    )
    expect(result.code).toBe(0)
    expect(JSON.parse(String(transport.mock.calls[0]![1]!.body)).messages.at(-1)).toMatchObject({
      content: [
        { type: 'text', text: 'look' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
      ],
    })
  } finally {
    await rt.close()
  }
})
