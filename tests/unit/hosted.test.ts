import { test, expect } from 'vitest'
import * as sdk from '../../packages/being/src/index.js'
import { script } from '../script.js'
const look = () => ({ kind: 'tool', action: { name: 'introspect', args: {} } }) as const
const identity = { name: 'Rae', gender: '', persona: 'Editor' }
function fixture() {
  let at = 100
  const rows: sdk.HostedObservation[] = []
  const host = {
    now: () => at,
    read: () => rows,
    append: (row: sdk.HostedObservation) => {
      rows.push(row)
    },
  }
  return {
    host,
    rows,
    advance: () => {
      at += 86400000
    },
  }
}

test('hosted conversations use the same private feeling tool, retain only numeric observations and restore independently of chat history', async () => {
  const { host, rows, advance } = fixture()
  const m = script(look, 'secret-answer', look, 'two', look, 'three')
  const options = {
    provider: m.provider,
    prompt: { identity, skills: [{ name: 'edit', instructions: 'check style' }] },
    previous: [{ user: 'old', assistant: 'answer' }],
  }
  const first = sdk.createBeingSession(options, host)
  await first.send('secret-message')
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ finished: 100, outcome: 'delivered', strategy: 'direct' })
  expect(JSON.stringify(rows)).not.toMatch(/secret|answer|style|Editor|Rae/)
  expect(m.inputs[0]!.previous).toEqual(options.previous)
  expect(m.inputs[0]!.system).toContain('Editor')
  expect(m.inputs[0]!.system).toContain('check style')
  expect(m.inputs[0]!.system).not.toMatch(/psyche|valence|emotion|pleasure/i)
  expect(m.inputs[1]!.history[0]!.result).toBe('Calm and steady. Well rested.')
  await sdk.createBeingSession(options, host).send('second')
  expect(m.inputs[3]!.history[0]!.result).toBe('Content. Well rested.')
  advance()
  await sdk.createBeingSession(options, host).send('third')
  expect(m.inputs[5]!.history[0]!.result).toBe('Calm and steady. Well rested.')
  m.verify()
})
test('a standalone session has its own state and a failed call affects later attention', async () => {
  const m = script(look, 'ok', look, 'next')
  const h = fixture()
  const failure = sdk.createBeingSession(
    {
      provider: {
        async *generate() {
          yield { type: 'error', code: 'timeout', retryable: false }
        },
      },
    },
    h.host,
  )
  expect((await failure.send('interruption')).status).toBe('failed')
  expect(h.rows[0]!.outcome).toBe('interrupted')
  await sdk.createBeingSession({ provider: m.provider }, h.host).send('now')
  expect(m.inputs[1]!.history[0]!.result).toBe('Uneasy. Well rested.')
  expect(h.rows[1]!.strategy).toBe('verify')
  await sdk.createBeingSession({ provider: m.provider }).send('other')
  expect(m.inputs[3]!.history[0]!.result).toBe('Calm and steady. Well rested.')
  m.verify()
})
test('hosted mode keeps body approval authority, the original result and a single observation per turn', async () => {
  const m = script(() => ({ kind: 'tool', action: { name: 'review', args: {} } }))
  const h = fixture()
  const session = sdk.createBeingSession(
    {
      provider: m.provider,
      grants: ['review'],
      toolProviders: [
        {
          name: 'example',
          version: '1',
          tools: [
            {
              name: 'review',
              fields: [],
              approval: true,
              write: true,
              execute() {
                throw Error('must not run')
              },
            },
          ],
        },
      ],
    },
    h.host,
  )
  const state = await session.send('test', async () => false)
  expect(m.inputs[0]!.tools).toEqual(['introspect', 'review'])
  expect(state.output).toBe('denied')
  expect(h.rows.map((r) => r.outcome)).toEqual(['stopped'])
  m.verify()
})

test('the hosted runtime changes actual recall without a prompt override and keeps matching facts under fatigue', async () => {
  const { host, rows } = fixture()
  const facts = Array.from({ length: 10 }, (_, i) => 'topic-' + i)
  const m = script(...Array<string>(8).fill('ok'))
  const opts = { provider: m.provider, prompt: { memory: 'manual' } }
  for (let i = 0; i < 8; i++)
    await sdk.createBeingSession(opts, host).send('topic-9', undefined, facts)
  m.verify()
  expect(m.inputs[0]!.context).toContain('topic-8')
  expect(m.inputs[7]!.context).not.toContain('topic-8')
  expect(m.inputs[7]!.context).toContain('topic-9')
  expect(m.inputs[7]!.system).toContain('manual')
  expect(rows).toHaveLength(8)
})

test('a hosted snapshot stays fixed while a concurrent send is rejected', async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const m = script(
    async () => {
      await gate
      return { kind: 'text', text: 'ok' }
    },
    look,
    'yes',
  )
  const session = sdk.createBeingSession({ provider: m.provider })
  const pending = session.send('one')
  await expect(session.send('two')).rejects.toThrow('BUSY')
  release()
  await pending
  await session.send('three')
  expect(m.inputs[2]!.history[0]!.result).toBe('Content. Well rested.')
  m.verify()
})
test('a long standalone session rotates its local observations without changing grants', async () => {
  const m = script(...Array<string>(129).fill('ok'))
  const session = sdk.createBeingSession({ provider: m.provider, contextProviders: [] })
  for (let i = 0; i < 129; i++) await session.send('?')
  m.verify()
  expect(m.inputs.at(-1)!.tools).toEqual(['introspect'])
})

test('a host extraction is a single bounded statement without actor capabilities, history or personality', async () => {
  const calls: Record<string, unknown>[] = []
  const settings = {
    baseURL: 'https://model.invalid/v1',
    apiKey: 'synthetic',
    model: 'local',
    timeoutMs: 5000,
    prior: 'secret',
    grants: ['introspect'],
    prompt: { identity },
    previous: [{ user: 'leak', assistant: 'secret' }],
    transport: async (_url: unknown, init?: RequestInit) => {
      calls.push(JSON.parse(String(init!.body)))
      return Response.json({ choices: [{ message: { content: '{}' }, finish_reason: 'stop' }] })
    },
  }
  const result = await sdk.extractMemory(settings, 'Extract a fact.', 'I like blue.')
  expect(result.output).toBe('{}')
  expect(calls).toHaveLength(1)
  expect(calls[0]).not.toHaveProperty('tools')
  expect(calls[0]).toMatchObject({
    max_completion_tokens: 256,
    messages: [
      { role: 'system', content: expect.stringContaining('Extract a fact.') },
      { role: 'user', content: 'I like blue.' },
    ],
  })
  expect(JSON.stringify(calls)).not.toMatch(/secret|Rae|Editor|introspect/)
})

test('owner inspection projects the same recent state, including completed rest and measured costs', () => {
  const { host, rows } = fixture()
  expect(sdk.inspectBeing(host)).toMatchObject({ emotion: 'calm', pleasure: 50, fatigue: 0 })
  rows.push({ finished: 100, outcome: 'delivered', strategy: 'direct', cost: 38, rested: true })
  expect(sdk.inspectBeing(host)).toMatchObject({
    emotion: 'satisfaction',
    fatigue: 0,
    signals: { cost: 38 },
  })
  expect(
    sdk.dreamLinks([
      { id: 'a', label: 'Tokyo night' },
      { id: 'b', label: 'Tokyo sunrise' },
      { id: 'c', label: 'Paris' },
    ]),
  ).toEqual([['a', 'b']])
})
