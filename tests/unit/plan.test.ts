import { request as httpRequest } from 'node:http'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, statSync, symlinkSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { expect, test, vi } from 'vitest'
import type { ChatInput } from '@kinyo/harness'
import type { PlanProvider } from '../../packages/being/src/client.js'
import { planAccounts, openLocalPlans, openLibrary } from '../../packages/being/src/client.js'

function fetchCallback(url: string, method = 'GET') {
  return new Promise<number>((resolve, reject) => {
    httpRequest(url, { method }, (result) => {
      result.resume()
      resolve(result.statusCode!)
    })
      .once('error', reject)
      .end()
  })
}

test('a registered provider plugin owns its authorization, models and model provider', async () => {
  const db = new DatabaseSync(':memory:')
  let redirect = ''
  const fake: PlanProvider = {
    id: 'fake',
    label: 'Fake',
    title: 'Fake 订阅',
    description: 'A synthetic account provider.',
    origin: 'https://auth.example.test',
    limits: { day: 2, turn: 1 },
    begin(input) {
      redirect = input.redirect
      const state = 'state-' + (input.existing ? 'again' : 'first')
      return {
        url: 'https://auth.example.test/authorize?state=' + state,
        state,
        async exchange(query) {
          if (query.get('code') !== 'ok') throw Error('DENIED')
          return {
            credential: { token: 'fake-access', expires: 1_000_000 },
            subject: 'fake-subject',
            label: 'fake@example.test',
          }
        },
      }
    },
    expires: (credential) => (credential as { expires: number }).expires,
    token: (credential) => (credential as { token: string }).token,
    refresh: async () => ({ token: 'renewed', expires: 1_000_000 }),
    models: async (token) => ['fake-model', token],
    provider: ({ model, accessToken }) => ({
      async *generate(_input, { signal }) {
        yield {
          type: 'completed',
          reply: { kind: 'text', text: model + ':' + (await accessToken(signal)) },
          usage: 1,
        }
      },
    }),
  }
  const plans = planAccounts(db, () => 1000, [fake])
  expect(plans.providers()).toEqual([
    {
      id: 'fake',
      label: 'Fake',
      title: 'Fake 订阅',
      description: 'A synthetic account provider.',
      origin: 'https://auth.example.test',
    },
  ])
  expect(() => plans.select('Alice', 'missing', 'account', 'model')).toThrow('PLAN_PROVIDER_REQUIRED')
  await expect(plans.signIn('missing')).rejects.toThrow('PLAN_PROVIDER_REQUIRED')
  await expect(plans.models('missing', 'account')).rejects.toThrow('PLAN_PROVIDER_REQUIRED')
  const login = await plans.signIn('fake')
  expect(login.url).toBe('https://auth.example.test/authorize?state=state-first')
  expect(await fetchCallback(redirect + '?state=state-first&code=ok')).toBe(200)
  const account = (await login.completed)!
  expect(plans.list()).toEqual([{ provider: 'fake', id: account, label: 'fake@example.test' }])
  expect(await plans.models('fake', account)).toEqual(['fake-model', 'fake-access'])
  plans.select('Alice', 'fake', account, 'fake-model')
  expect(plans.selected('Alice')).toEqual({ provider: 'fake', account, model: 'fake-model' })
  const results = []
  for await (const event of plans
    .provider('Alice')!
    .generate({ purpose: undefined } as ChatInput, { signal: new AbortController().signal }))
    results.push(event)
  expect(results).toMatchObject([
    { type: 'completed', reply: { text: 'fake-model:fake-access' } },
  ])
  expect(plans.provider('nobody')).toBeUndefined()
  plans.disconnect('fake', account)
  expect(plans.list()).toEqual([])
  db.close()
})

test('the personal host exposes only public account metadata and assigns an account to one Being', async () => {
  const db = new DatabaseSync(':memory:')
  const plans = planAccounts(db, Date.now)
  expect(plans.providers()).toEqual([
    {
      id: 'chatgpt',
      label: 'ChatGPT',
      title: 'ChatGPT 订阅',
      description: '可为该 Being 选择 ChatGPT 账号。订阅额度用于你主动发起的对话。',
      origin: 'https://auth.openai.com',
    },
  ])
  expect(plans.list()).toEqual([])
  expect(plans.selected('Alice')).toBeUndefined()
  expect(() => plans.select('Alice', 'chatgpt', 'other-id', 'test-model')).toThrow(
    'PLAN_ACCOUNT_REQUIRED',
  )
  expect(plans.selected('Bob')).toBeUndefined()
  db.close()
})

const ms = 120_000
const issuer = 'https://auth.openai.com'
const secret = 'fixture-access-token'
const scopes = 'openid chatgpt.tokens.use.direct'
const credential = {
  label: 'mock@example.test',
  subject: 'owner',
  client: 'issued',
  access: secret,
  refresh: 'fixture-refresh',
  expires: ms + 3600000,
  scope: scopes,
}
const input: ChatInput = {
  id: 'mock',
  user: 'hi',
  history: [],
  tools: [],
  definitions: [],
  prompt: '',
  maxOutput: 2048,
}
const signal = new AbortController().signal
async function collect<T>(iterator: AsyncIterable<T>) {
  const values: T[] = []
  for await (const item of iterator) values.push(item)
  return values
}
const response = (text = 'hello') =>
  new Response(
    'data: ' +
      JSON.stringify({
        type: 'response.completed',
        response: {
          usage: { input_tokens: 3, output_tokens: 2 },
          output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
        },
      }) +
      '\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )

function seed(
  db: DatabaseSync,
  id = 'account',
  value: Record<string, unknown> = credential,
  provider = 'chatgpt',
) {
  db.prepare(
    'INSERT INTO plan_accounts_v1(provider,id,subject,label,credential) VALUES(?,?,?,?,?)',
  ).run(provider, id, String(value.subject), String(value.label), JSON.stringify(value))
}

test('owner-selected calls count once against a durable account limit and background turns spend nothing', async () => {
  const db = new DatabaseSync(':memory:')
  let now = ms
  const http = vi.fn<typeof fetch>(async () => response())
  const plans = planAccounts(db, () => now, undefined, http)
  seed(db)
  plans.select('Alice', 'chatgpt', 'account', 'test-model')
  plans.select('Bob', 'chatgpt', 'account', 'alternate')
  plans.select('Bob', 'chatgpt', 'account', 'test-model-2')
  expect(plans.list()).toEqual([{ provider: 'chatgpt', id: 'account', label: credential.label }])
  expect(plans.selected('Bob')).toEqual({
    provider: 'chatgpt',
    account: 'account',
    model: 'test-model-2',
  })
  expect(plans.provider('other')).toBeUndefined()
  const turn = plans.provider('Alice')!
  expect(await collect(turn.generate({ ...input, purpose: 'compaction' }, { signal }))).toMatchObject([
    { code: 'plan_budget' },
  ])
  for (let i = 0; i < 6; i++)
    expect((await collect(turn.generate(input, { signal }))).at(-1)).toMatchObject({
      type: 'completed',
    })
  expect(await collect(turn.generate(input, { signal }))).toMatchObject([{ code: 'plan_budget' }])
  db.exec('UPDATE plan_usage_v1 SET used=60')
  expect(await collect(plans.provider('Bob')!.generate(input, { signal }))).toMatchObject([
    { code: 'plan_budget' },
  ])
  expect(http).toHaveBeenCalledTimes(6)
  now += 86400000
  // Setting the new day's credential avoids an unnecessary token refresh in this quota test.
  db.prepare('UPDATE plan_accounts_v1 SET credential=?').run(
    JSON.stringify({ ...credential, expires: now + 3600000 }),
  )
  expect((await collect(plans.provider('Bob')!.generate(input, { signal }))).at(-1)).toMatchObject({
    type: 'completed',
  })
  expect(http.mock.calls.at(-1)![1]?.headers).toMatchObject({ Authorization: 'Bearer ' + secret })
  plans.select('Bob', 'chatgpt', null, '')
  expect(plans.selected('Bob')).toBeUndefined()
  plans.disconnect('chatgpt', 'account')
  expect(plans.selected('Alice')).toBeUndefined()
  expect(plans.list()).toEqual([])
  plans.close()
  db.close()
})

test('model discovery uses the live token, renews it once and atomically replaces rotating credentials', async () => {
  const db = new DatabaseSync(':memory:')
  const http = vi.fn<typeof fetch>()
  const plans = planAccounts(db, () => ms, undefined, http)
  seed(db, 'active')
  http.mockResolvedValueOnce(Response.json({ data: [{ id: 'awake' }] }))
  expect(await plans.models('chatgpt', 'active')).toEqual(['awake'])
  seed(db, 'expired', { ...credential, expires: 0 })
  http
    .mockResolvedValueOnce(
      Response.json({ issuer, token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys' }),
    )
    .mockResolvedValueOnce(
      Response.json({
        access_token: 'renewed',
        refresh_token: 'replacement',
        expires_in: 3600,
        scope: scopes,
      }),
    )
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'awake' }] }))
  const renewed = plans.models('chatgpt', 'expired')
  await expect(plans.models('chatgpt', 'expired')).rejects.toThrow('PLAN_REFRESH_BUSY')
  expect(await renewed).toEqual(['awake'])
  expect(
    db.prepare("SELECT credential,lease FROM plan_accounts_v1 WHERE id='expired'").get(),
  ).toMatchObject({
    lease: 0,
    credential: expect.stringContaining('replacement'),
  })
  expect(http.mock.calls.at(-1)![1]?.headers).toMatchObject({ Authorization: 'Bearer renewed' })

  seed(db, 'removed', { ...credential, expires: 0 })
  http
    .mockResolvedValueOnce(
      Response.json({ issuer, token_endpoint: issuer + '/token', jwks_uri: issuer + '/keys' }),
    )
    .mockResolvedValueOnce(
      Response.json({ access_token: 'renewed', refresh_token: 'replacement', expires_in: 3600 }),
    )
  const removed = plans.models('chatgpt', 'removed')
  plans.disconnect('chatgpt', 'removed')
  await expect(removed).rejects.toThrow('PLAN_ACCOUNT_REQUIRED')
  db.close()
})

test('one loopback login verifies identity, persists only a confirmed grant and can reauthorize it', async () => {
  const db = new DatabaseSync(':memory:')
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const http = vi.fn<typeof fetch>()
  const plans = planAccounts(db, () => ms, undefined, http)
  const first = await plans.signIn('chatgpt')
  await expect(plans.signIn('chatgpt')).rejects.toThrow('PLAN_LOGIN_PENDING')
  const url = new URL(first.url)
  const redirect = url.searchParams.get('redirect_uri')!
  expect(await fetchCallback(redirect, 'POST')).toBe(404)
  expect(await fetchCallback(redirect + '?state=invalid')).toBe(400)
  const fixture = (nonce: string, subject: string, wait?: () => Promise<void>) => {
    const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url')
    const head = encode({ alg: 'RS256', kid: 'mock' })
    const payload = encode({ nonce, sub: subject, aud: 'issued', iss: issuer, exp: 900 })
    const signature = sign(
      'RSA-SHA256',
      Buffer.from(head + '.' + payload),
      keys.privateKey,
    ).toString('base64url')
    http
      .mockImplementationOnce(async () => {
        await wait?.()
        return Response.json({
          issuer,
          token_endpoint: issuer + '/token',
          jwks_uri: issuer + '/keys',
        })
      })
      .mockResolvedValueOnce(
        Response.json({
          access_token: secret,
          refresh_token: 'rotate',
          expires_in: 3600,
          scope: scopes,
          id_token: [head, payload, signature].join('.'),
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'mock' }] }),
      )
  }
  const redirectTo = (url: URL) =>
    url.searchParams.get('redirect_uri')! +
    '?' +
    new URLSearchParams({
      state: url.searchParams.get('state')!,
      code: 'mock',
      client_id: 'issued',
    })
  fixture(url.searchParams.get('nonce')!, 'person-a')
  expect(await fetchCallback(redirectTo(url))).toBe(200)
  const id = (await first.completed)!
  const next = await plans.signIn('chatgpt', id)
  const nextUrl = new URL(next.url)
  expect(nextUrl.searchParams.get('ext_agent_host_id')).toBe(
    url.searchParams.get('ext_agent_host_id'),
  )
  expect(nextUrl.searchParams.get('client_id')).toBe('issued')
  fixture(nextUrl.searchParams.get('nonce')!, 'different-person')
  expect(await fetchCallback(redirectTo(nextUrl))).toBe(400)
  expect(await next.completed).toBeNull()
  expect(plans.list()).toEqual([{ provider: 'chatgpt', id, label: 'person-a' }])
  const abandoned = await plans.signIn('chatgpt')
  const abandonedUrl = new URL(abandoned.url)
  let resume!: () => void
  let entered!: () => void
  const waiting = new Promise<void>((resolve) => {
    entered = resolve
  })
  fixture(abandonedUrl.searchParams.get('nonce')!, 'person-b', () => {
    entered()
    return new Promise<void>((resolve) => {
      resume = resolve
    })
  })
  const late = fetchCallback(redirectTo(abandonedUrl))
  await waiting
  plans.close()
  expect(await abandoned.completed).toBeNull()
  resume()
  expect(await late).toBe(400)
  expect(plans.list()).toEqual([{ provider: 'chatgpt', id, label: 'person-a' }])
  const cancelled = await plans.signIn('chatgpt')
  plans.close()
  expect(await cancelled.completed).toBeNull()
  db.close()
})

test('a plan-only Being never spends the subscription on the background Critic', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-plan-'))
  const file = join(home, '.friday', 'being', 'plans.sqlite')
  try {
    const direct = openLocalPlans(home, () => ms)
    const db = new DatabaseSync(file)
    seed(db, 'account', { ...credential, expires: Date.now() + 3600000 })
    db.close()
    direct.select('Alice', 'chatgpt', 'account', 'fixture')
    const library = openLibrary(home, {}, home, undefined, undefined, null)
    expect(library.describe('Alice')).toEqual({ model: 'fixture', ready: true, channels: false })
    expect(library.describe('Bob')).toEqual({ model: null, ready: false, channels: false })
    const http = vi.fn<typeof fetch>(async () => response('x'.repeat(90)))
    const alice = library.open(
      { name: 'Alice', gender: '', persona: '' },
      undefined,
      undefined,
      http,
    )
    expect(await alice.send('my-chat', 'y'.repeat(90), () => {}, signal)).toMatchObject({
      type: 'done',
    })
    await alice.drain()
    expect(http).toHaveBeenCalledTimes(1)
    library.close()
    direct.close()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('two hosts share the private store and a personal send can act without an API key', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-plan-'))
  const file = join(home, '.friday', 'being', 'plans.sqlite')
  try {
    const direct = openLocalPlans(home, () => ms)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const db = new DatabaseSync(file)
    seed(db, 'account', { ...credential, expires: Date.now() + 3600000 })
    db.close()
    direct.select('Alice', 'chatgpt', 'account', 'fixture')
    const library = openLibrary(home, {})
    const http = vi.fn<typeof fetch>(async () => response())
    const alice = library.open(
      { name: 'Alice', gender: '', persona: '' },
      undefined,
      undefined,
      http,
    )
    const bob = library.open({ name: 'Bob', gender: '', persona: '' }, undefined, undefined, http)
    expect(library.describe('Alice')).toEqual({ model: 'fixture', ready: true, channels: false })
    expect(library.describe('Bob')).toEqual({ model: null, ready: false, channels: false })
    expect(await alice.send('my-chat', 'Hi', () => {}, signal)).toMatchObject({
      type: 'done',
      output: 'hello',
    })
    await expect(bob.send('my-chat', 'Hi', () => {}, signal)).rejects.toThrow('MISSING_PROVIDER')
    await expect(alice.connect({} as never)).rejects.toThrow('MISSING_PROVIDER')
    expect(http).toHaveBeenCalledTimes(1)
    const budget = new DatabaseSync(file)
    budget.exec('UPDATE plan_usage_v1 SET used=60')
    budget.close()
    expect(await alice.send('my-chat', 'Over budget', () => {}, signal)).toMatchObject({
      type: 'error',
      code: 'PLAN_BUDGET',
    })
    expect(http).toHaveBeenCalledTimes(1)
    library.close()
    direct.close()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a host can register its own plan provider when opening the library', async () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-plan-'))
  try {
    const custom: PlanProvider = {
      id: 'custom',
      label: 'Custom',
      title: 'Custom 订阅',
      description: 'Custom plan.',
      origin: 'https://auth.example.test',
      limits: { day: 1, turn: 1 },
      begin: () => {
        throw Error('UNUSED')
      },
      expires: () => 0,
      token: () => 'custom-token',
      refresh: async () => ({ token: 'custom-token' }),
      models: async () => ['custom-model'],
      provider: ({ model, accessToken }) => ({
        async *generate(_input, { signal }) {
          yield {
            type: 'completed',
            reply: { kind: 'text', text: model + ':' + (await accessToken(signal)) },
            usage: 1,
          }
        },
      }),
    }
    const direct = openLocalPlans(home, () => ms, undefined, [custom])
    const db = new DatabaseSync(join(home, '.friday', 'being', 'plans.sqlite'))
    seed(
      db,
      'account',
      { subject: 'custom', label: 'Custom account', expires: ms + 3600000 },
      'custom',
    )
    db.close()
    direct.select('Alice', 'custom', 'account', 'custom-model')
    direct.close()
    const library = openLibrary(home, {}, undefined, undefined, [custom])
    const alice = library.open({ name: 'Alice', gender: '', persona: '' })
    expect(await alice.send('my-chat', 'Hi', () => {}, signal)).toMatchObject({
      type: 'done',
      output: 'custom-model:custom-token',
    })
    library.close()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('reject a redirected credential file', () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-plan-'))
  try {
    mkdirSync(join(home, '.friday', 'being'), { recursive: true })
    symlinkSync('/dev/null', join(home, '.friday', 'being', 'plans.sqlite'))
    expect(() => openLocalPlans(home, Date.now)).toThrow('INVALID_BEING_PATH')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the loopback login expires and a listener failure frees the pending slot', async () => {
  const db = new DatabaseSync(':memory:')
  const plans = planAccounts(db, () => ms, undefined, vi.fn())
  const { Server } = await import('node:http')
  const error = Error('listener error')
  const listen = vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (
    this: import('node:http').Server,
  ) {
    queueMicrotask(() => this.emit('error', error))
    return this
  })
  try {
    await expect(plans.signIn('chatgpt')).rejects.toBe(error)
  } finally {
    listen.mockRestore()
  }
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const expiring = await plans.signIn('chatgpt')
    await vi.advanceTimersByTimeAsync(120000)
    expect(await expiring.completed).toBeNull()
  } finally {
    vi.useRealTimers()
    plans.close()
    db.close()
  }
})

test('reject a credential directory redirected through a symbolic link', () => {
  const home = mkdtempSync(join(tmpdir(), 'friday-plan-'))
  try {
    mkdirSync(join(home, '.friday'))
    symlinkSync(home, join(home, '.friday', 'being'))
    expect(() => openLocalPlans(home, Date.now)).toThrow('INVALID_BEING_PATH')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
