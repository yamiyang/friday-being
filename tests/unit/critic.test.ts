import { DatabaseSync } from 'node:sqlite'
import { test, expect, vi } from 'vitest'
import type { ModelProvider, ModelEvent } from '@kinyo/harness'
import { openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const scope = { tenant: 't', owner: 'o', id: 'a' }
const turn = { event: 'one', session: 's', user: 'why?', audience: 'owner' } as const
const follow = { ...turn, event: 'two', user: 'That is wrong, please check it again.' }
const score = {
  progress: -1,
  social: -0.6,
  knowledge: 0.5,
  surprise: 0.7,
  confidence: 0.9,
  attribution: 'strategy',
}
const verdict = JSON.stringify(score)
function setup(provider?: ModelProvider, dailyTokens = 8192, timeoutMs = 5000) {
  const db = new DatabaseSync(':memory:')
  let time = 1000
  const options = {
    scope,
    now: () => time,
    allowance: { interactive: 10000, maintenance: 300 },
    steps: 3,
    critic: { provider, dailyTokens, timeoutMs },
  }
  const a = openBeing(db, options)
  const advance = () => {
    time += 86400000
  }
  const pair = async () => {
    const m = script('answer', 'correction')
    await a.send(turn, m.provider)
    await a.send(follow, m.provider)
    m.verify()
  }
  return { a, db, options, pair, advance }
}
function blocking() {
  let release!: () => void
  const wait = new Promise<void>((r) => {
    release = r
  })
  const m = script(async () => {
    await wait
    return { kind: 'text', text: verdict }
  })
  return { m, release }
}
test('actor delivers while evaluation waits, private evidence is bounded, no tools or recursive calls', async () => {
  const { m, release } = blocking()
  const { a, pair, db, options } = setup(m.provider)
  a.record({
    id: 'n',
    source: 's',
    event: 'e',
    status: 'claim',
    expected: 0,
    label: 'private label',
    detail: 'private detail',
  })
  await pair()
  expect(m.inputs).toHaveLength(1)
  const input = m.inputs[0]!
  expect(input).toMatchObject({ definitions: [], history: [], tools: [], maxOutput: 256 })
  expect(input.system).toContain('Friday Critic')
  expect(input.system).not.toContain('Psyche')
  expect(JSON.parse(input.user)).toEqual({
    request: 'why?',
    answer: 'answer',
    reaction: follow.user,
    strategy: 'direct',
  })
  expect(JSON.stringify(input)).not.toContain('private label')
  expect(a.psyche().preferences.direct).toBe(0)
  expect(a.criticStatus().spent).toBeGreaterThan(256)
  const next = script('another')
  await a.send({ ...follow, event: 'three' }, next.provider)
  next.verify()
  release()
  await a.drain()
  m.verify()
  expect(a.psyche().preferences.direct).toBeCloseTo(-0.18)
  expect(a.balance()).toEqual({ interactive: 9988, maintenance: 300, pending: null })
  const b = openBeing(db, options)
  expect(b.criticStatus()).toMatchObject({ attempts: 1, accepted: 1 })
  expect(b.psyche()).toEqual(a.psyche())
  expect(JSON.stringify(db.prepare('SELECT * FROM critic_v1').all())).not.toContain('why?')
  expect(
    openBeing(db, { ...options, scope: { ...scope, owner: 'different' } }).criticStatus().spent,
  ).toBe(0)
  expect(b.psyche().drives.curiosity).toBeGreaterThan(0)
  b.feedback('one', 0, 'good')
  expect(b.psyche().drives.curiosity).toBe(0)
  expect(b.psyche().preferences.direct).toBe(0.4)
  b.feedback('one', 1, 'clear')
  expect(b.psyche().preferences.direct).toBe(0)
  db.close()
})
test('human correction or a changed memory view wins even if a critic finishes late', async () => {
  for (const change of ['feedback', 'memory', 'grant']) {
    const { m, release } = blocking()
    const { a, pair, db } = setup(m.provider)
    await pair()
    if (change === 'feedback') a.feedback('one', 0, 'good')
    if (change === 'grant') a.grantTeam(true)
    if (change === 'memory')
      a.record({
        id: 'n',
        source: 's',
        event: 'e',
        status: 'claim',
        expected: 0,
        label: 'private',
        detail: 'old',
      })
    release()
    await a.drain()
    m.verify()
    expect(a.psyche().preferences.direct).toBe(change === 'feedback' ? 0.4 : 0)
    expect(a.criticStatus()).toMatchObject({ attempts: 1, accepted: 0 })
    db.close()
  }
})
test('no call when disabled, short on budget, manually evaluated, across sessions or different domains', async () => {
  for (const reason of ['disabled', 'low', 'rated', 'session', 'domain', 'smalltalk', 'team']) {
    const idle = script()
    const { a, db } = setup(idle.provider, reason === 'disabled' ? 0 : reason === 'low' ? 40 : 8192)
    const m = script('one', 'two')
    await a.send(turn, m.provider)
    if (reason === 'rated') a.feedback('one', 0, 'clear')
    if (reason === 'team') a.grantTeam(true)
    await a.send(
      {
        ...follow,
        session: reason === 'session' ? 'new' : 's',
        domain: reason === 'domain' ? 'other' : 'general',
        audience: reason === 'team' ? 'team' : 'owner',
        user: reason === 'smalltalk' ? 'hi' : follow.user,
      },
      m.provider,
    )
    await a.drain()
    m.verify()
    idle.verify()
    expect(a.criticStatus().spent).toBe(0)
    db.close()
  }
})
test('a provider failure charges the full reserve, restart cannot reset it, UTC rollover admits new evaluations', async () => {
  const error: ModelProvider = {
    async *generate() {
      yield { type: 'error', code: 'timeout', retryable: true }
    },
  }
  const { a, db, options, pair, advance } = setup(error, 1600)
  await pair()
  await a.drain()
  const spent = a.criticStatus().spent
  expect(spent).toBeGreaterThan(800)
  expect(spent).toBeLessThanOrEqual(1600)
  const b = openBeing(db, options)
  const m = script('1', '2', '3')
  await b.send({ ...turn, event: '3' }, m.provider)
  await b.send({ ...follow, event: '4' }, m.provider)
  await b.drain()
  expect(b.criticStatus().attempts).toBe(1)
  advance()
  expect(b.criticStatus().spent).toBe(0)
  await b.send({ ...follow, event: '5' }, m.provider)
  await b.drain()
  expect(b.criticStatus().attempts).toBe(1)
  expect(b.psyche().preferences.direct).toBe(0)
  m.verify()
  db.close()
})
test('invalid, low-confidence and external assessments never change the strategy', async () => {
  for (const text of [
    'not JSON',
    'null',
    JSON.stringify({ ...score, progress: 2 }),
    JSON.stringify({ ...score, confidence: 0.3 }),
    JSON.stringify({ ...score, attribution: 'external' }),
    JSON.stringify({ ...score, grant: 'shell' }),
    JSON.stringify({ ...score, attribution: 'unclear' }),
    JSON.stringify({ ...score, knowledge: -1 }),
    JSON.stringify({ ...score, social: '1' }),
  ]) {
    const critic = script(text)
    const { a, pair, db } = setup(critic.provider)
    await pair()
    await a.drain()
    critic.verify()
    expect(a.criticStatus()).toMatchObject({ accepted: 0, attempts: 1 })
    expect(a.psyche().preferences.direct).toBe(0)
    db.close()
  }
})
test('untrusted providers cannot execute tools or spend twice, and timeout bounds shutdown', async () => {
  const bad: ModelEvent[] = [
    {
      type: 'completed',
      reply: { kind: 'tool', action: { name: 'memory.remember', args: {} } },
      usage: 2,
    },
    { type: 'completed', reply: { kind: 'text', text: verdict }, usage: 400 },
    { type: 'tool.delta', fragment: '{}' },
  ]
  for (const event of bad) {
    const { a, pair, db } = setup({
      async *generate() {
        yield event
      },
    })
    await pair()
    await a.drain()
    expect(a.criticStatus().accepted).toBe(0)
    expect(a.directory(turn, '')).toEqual([])
    db.close()
  }
  vi.useFakeTimers()
  try {
    const { m, release } = blocking()
    const { a, pair, db } = setup(m.provider, 8192, 20)
    await pair()
    await vi.advanceTimersByTimeAsync(21)
    await a.drain()
    expect(a.criticStatus().accepted).toBe(0)
    release()
    await vi.advanceTimersByTimeAsync(1)
    m.verify()
    expect(a.psyche().preferences.direct).toBe(0)
    db.close()
  } finally {
    vi.useRealTimers()
  }
})

test('an opted-in SDK host can reuse its actor provider, with a separate bounded request and one receipt per target', async () => {
  const { db, options } = setup()
  const a = openBeing(db, { ...options, critic: {} })
  const m = script('y'.repeat(900), verdict, 'thanks')
  await a.send({ ...turn, user: 'x'.repeat(1200) }, m.provider)
  await a.drain()
  expect(m.inputs).toHaveLength(2)
  expect(m.inputs[1]!.user.length).toBeLessThan(1200)
  expect(m.inputs[1]!.user).not.toContain('x'.repeat(385))
  expect(m.inputs[1]!.user).not.toContain('y'.repeat(641))
  expect(a.criticStatus()).toMatchObject({ accepted: 1, attempts: 1, dailyTokens: 8192 })
  expect(a.psyche().signals.social).toBeCloseTo(-0.27)
  expect(a.psyche().signals.surprise).toBeCloseTo(0.315)
  expect(a.psyche().drives.curiosity).toBeGreaterThan(0)
  await a.send(follow, m.provider)
  await a.drain()
  m.verify()
  db.close()
})
test('the hard count cap survives many low-cost responses and a fresh process handle', async () => {
  let calls = 0
  const { a, db, options } = setup({
    async *generate() {
      calls++
      yield { type: 'usage', input: 20, output: 5 }
      yield { type: 'completed', reply: { kind: 'text', text: verdict }, usage: 5 }
    },
  })
  const actor = script(...Array<string>(12).fill('response'.repeat(15)))
  for (let i = 0; i < 12; i++) {
    const person = i < 6 ? a : openBeing(db, options)
    await person.send({ ...turn, event: String(i), user: 'x'.repeat(100) }, actor.provider)
    await person.drain()
  }
  actor.verify()
  expect(calls).toBe(8)
  expect(a.criticStatus()).toMatchObject({ spent: 200, attempts: 8 })
  db.close()
})
test('admission storage faults cannot swallow a completed answer or start unaccounted work', async () => {
  const idle = script()
  const { a, db } = setup(idle.provider)
  db.exec("CREATE TRIGGER deny BEFORE INSERT ON critic_v1 BEGIN SELECT RAISE(ABORT,'busy'); END")
  const actor = script('answer', 'correction')
  await a.send(turn, actor.provider)
  expect(await a.send(follow, actor.provider)).toMatchObject({
    status: 'completed',
    output: 'correction',
  })
  await a.drain()
  actor.verify()
  idle.verify()
  expect(a.balance().pending).toBeNull()
  db.close()
})
test('reject malformed limits before spending anything', () => {
  const db = new DatabaseSync(':memory:')
  for (const critic of [
    { dailyTokens: -1 },
    { timeoutMs: 0 },
    { timeoutMs: 60001 },
    { timeoutMs: NaN },
  ]) {
    expect(() => openBeing(db, { scope, now: () => 0, critic })).toThrow('INVALID_CRITIC_LIMIT')
  }
  db.close()
})
test('known usage is counted even if the content is malformed, with no retry or preference', async () => {
  const { a, pair, db } = setup({
    async *generate() {
      yield { type: 'usage', input: 21, output: 4 }
      yield { type: 'completed', reply: { kind: 'text', text: 'broken' }, usage: 4 }
    },
  })
  await pair()
  await a.drain()
  expect(a.criticStatus()).toMatchObject({ attempts: 1, spent: 25, accepted: 0 })
  db.close()
})

test('a thrown provider never retries or publishes raw diagnostics, and a later eligible job can run', async () => {
  let attempts = 0
  const { db, a, pair } = setup({
    async *generate() {
      if (++attempts === 1) throw Error('private connection details')
      yield { type: 'completed', reply: { kind: 'text', text: verdict }, usage: 10 }
    },
  })
  await pair()
  await a.drain()
  expect(a.criticStatus().attempts).toBe(1)
  expect(a.criticStatus().spent).toBeGreaterThan(256)
  expect(JSON.stringify(a.criticStatus())).not.toContain('private connection details')
  const actor = script('acknowledged')
  await a.send({ ...follow, event: 'new' }, actor.provider)
  await a.drain()
  expect(a.criticStatus()).toMatchObject({ accepted: 1, attempts: 2 })
  actor.verify()
  db.close()
})

test('a complaint after an interruption must not be assigned to the earlier successful reply', async () => {
  const critic = script()
  const { a, db } = setup(critic.provider)
  const actor = script('work', 'retry')
  await a.send(turn, actor.provider)
  await a.send(
    { ...turn, event: 'lost' },
    {
      async *generate() {
        yield { type: 'error', code: 'timeout', retryable: false }
      },
    },
  )
  a.hold('lost')
  await a.send(follow, actor.provider)
  await a.drain()
  expect(a.criticStatus().attempts).toBe(0)
  actor.verify()
  critic.verify()
  db.close()
})

test('an accepted autonomous review changes effort on the wire without applying it to the critic', async () => {
  const critic = script(JSON.stringify({ ...score, progress: 1, social: 1, confidence: 1 }))
  const { a, db } = setup(critic.provider)
  const actor = script('a'.repeat(80), 'next')
  await a.send({ ...turn, user: 'u'.repeat(80) }, actor.provider)
  await a.drain()
  expect(a.psyche()).toMatchObject({ emotion: 'excitement', reasoningEffort: 'low' })
  await a.send({ ...turn, user: 'hello', event: 'next' }, actor.provider)
  expect(actor.inputs.map((i) => i.reasoningEffort)).toEqual(['medium', 'low'])
  expect(critic.inputs[0]).not.toHaveProperty('reasoningEffort')
  expect(actor.inputs[0]!.maxOutput).toBe(actor.inputs[1]!.maxOutput)
  actor.verify()
  critic.verify()
  db.close()
})
