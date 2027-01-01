import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { script, directory, read } from '../script.js'

const scope = { tenant: 'org', owner: 'owner', id: 'Ada' }
const view = { audience: 'owner', session: 'one' } as const
const turn = { ...view, event: 'one', user: 'private question' }
const failure = {
  async *generate() {
    yield { type: 'error' as const, code: 'timeout', retryable: false }
  },
}
function fixture() {
  const db = new DatabaseSync(':memory:')
  let time = 1000
  const options = { scope, now: () => time, allowance: { interactive: 10000 }, steps: 3 }
  const a = openBeing(db, options)
  return {
    db,
    options,
    a,
    advance: (ms: number) => {
      time += ms
    },
  }
}
test('an interrupted request changes evidence selection without a second inference or a grant', async () => {
  const { db, a } = fixture()
  for (const status of ['uncertain', 'claim'] as const)
    a.record({
      id: status,
      source: status,
      event: status,
      expected: 0,
      status,
      label: status,
      detail: 'private payload',
    })
  const m = script('recovered', 'team reply')
  expect(a.directory(view, '')[0]!.label).toBe('claim')
  expect(await a.send(turn, failure)).toEqual({ status: 'unsettled', event: 'one' })
  a.hold('one')
  await a.send({ ...turn, event: 'two' }, m.provider)
  const input = m.inputs[0]!
  expect(directory(input)[0]!.label).toBe('uncertain')
  expect(a.decision('two')!.strategy).toBe('verify')
  expect(input.system).not.toMatch(/frustration|verify|Psyche|strategy/i)
  expect(input.system).not.toContain('private payload')
  expect(input.definitions.map((t) => t.name)).toEqual([
    'memory.read',
    'introspect',
    'session.list',
    'session.read',
    'session.members',
  ])
  a.grantTeam(true)
  await a.send({ ...turn, event: 'three', audience: 'team' }, m.provider)
  expect(m.inputs[1]!.system).not.toContain('Psyche')
  expect(directory(m.inputs[1]!)).toEqual([])
  m.verify()
  db.close()
})
test('a bounded response decays faster than mood, recovery is relief and an outage never teaches quality', async () => {
  const { db, a, advance, options } = fixture()
  expect(a.psyche()).toMatchObject({
    emotion: 'calm',
    mood: 0,
    fatigue: 0,
    pressure: 0,
    strategy: 'direct',
  })
  await a.send(turn, failure)
  a.reconcile('one', 3)
  const bad = a.psyche()
  expect(bad.emotion).toBe('frustration')
  expect(bad.valence).toBeLessThan(bad.mood)
  expect(bad.mood).toBeLessThan(0)
  expect(bad.preferences.direct).toBe(0)
  expect(a.psyche('general', { affect: false }).strategy).toBe('direct')
  const other = openBeing(db, { ...options, scope: { ...scope, owner: 'other' } })
  expect(other.psyche().emotion).toBe('calm')
  const m = script('yes')
  await a.send({ ...turn, event: 'next' }, m.provider)
  expect(a.psyche().emotion).toBe('relief')
  expect(a.psyche().fatigue).toBeGreaterThan(bad.fatigue)
  const restarted = openBeing(db, options)
  expect(restarted.psyche()).toEqual(a.psyche())
  advance(60 * 60 * 1000)
  expect(a.psyche().emotion).toBe('calm')
  expect(Math.abs(a.psyche().valence)).toBeLessThan(Math.abs(a.psyche().mood))
  expect(a.psyche().fatigue).toBeLessThan(bad.fatigue)
  m.verify()
  db.close()
})
test('a private plan precedes inference and only trusted, revisioned feedback changes learned choices', async () => {
  const { db, a, options } = fixture()
  const m = script((input) => {
    expect(a.decision('one')).toMatchObject({
      strategy: 'direct',
      expected: 0,
      version: 3,
      reasoningEffort: 'medium',
    })
    expect(a.decision('one')!.alternatives).toHaveLength(3)
    expect(input.system).not.toContain('Psyche')
    expect(input.system).not.toContain('secret-domain')
    return { kind: 'text', text: 'I deserve a reward' }
  }, 'second')
  const t = { ...turn, domain: 'secret-domain' }
  await a.send(t, m.provider)
  const before = a.psyche(t.domain)
  expect(before.preferences.direct).toBe(0)
  expect(a.feedback('one', 0, 'bad', 0.5)).toBe(1)
  expect(a.psyche(t.domain).preferences.direct).toBe(-0.2)
  expect(a.psyche(t.domain).strategy).toBe('verify')
  expect(a.psyche(t.domain, { learning: false }).strategy).toBe('direct')
  expect(a.psyche('new domain').preferences.direct).toBe(0)
  expect(a.feedback('one', 0, 'bad', 0.5)).toBe(1)
  expect(() => a.feedback('one', 0, 'good')).toThrow('STALE_REVISION')
  expect(a.feedback('one', 1, 'good')).toBe(2)
  expect(a.psyche(t.domain).preferences.direct).toBe(0.4)
  await a.send({ ...t, event: 'two' }, m.provider)
  expect(a.decision('two')!.expected).toBe(0.4)
  a.feedback('two', 0, 'good')
  expect(a.psyche(t.domain).preferences.direct).toBeCloseTo(0.64)
  a.feedback('one', 2, 'clear')
  expect(openBeing(db, options).psyche(t.domain).preferences.direct).toBe(0.4)
  expect(a.feedback('two', 1, 'clear')).toBe(2)
  expect(a.psyche(t.domain).preferences.direct).toBe(0)
  expect(a.decision('missing')).toBeUndefined()
  expect(() => a.feedback('missing', 0, 'bad')).toThrow('NO_DELIVERY')
  expect(() => a.feedback('two', 2, 'forged' as never)).toThrow('INVALID_FEEDBACK')
  for (const n of [NaN, 0, -1, 2])
    expect(() => a.feedback('two', 2, 'bad', n)).toThrow('INVALID_FEEDBACK')
  expect(() => a.feedback('two', -1, 'bad')).toThrow('INVALID_FEEDBACK')
  m.verify()
  db.close()
})
test('sleep generalizes only independent feedback across domains and corrections retract the tendency', async () => {
  const { a, db } = fixture()
  const m = script('1', '2', '3')
  for (const event of ['A', 'B', 'C']) {
    await a.send({ ...turn, domain: event, event }, m.provider)
    a.feedback(event, 0, 'good')
  }
  const awake = a.psyche()
  expect(awake.tendencies.direct).toBe(0)
  const budget = a.balance()
  a.sleep()
  const rested = a.psyche()
  expect(rested.tendencies.direct).toBeGreaterThan(0)
  expect(rested.fatigue).toBeLessThan(awake.fatigue)
  a.sleep()
  expect(a.psyche()).toEqual(rested)
  a.feedback('A', 1, 'bad')
  expect(a.psyche().tendencies.direct).toBe(0)
  a.sleep()
  expect(a.psyche().tendencies.direct).toBe(0)
  expect(a.balance()).toEqual(budget)
  m.verify()
  db.close()
})
test('scarcity without funds never triggers a model, and funding changes pressure without faking success', async () => {
  const { db, options } = fixture()
  const a = openBeing(db, {
    ...options,
    scope: { ...scope, id: 'new' },
    allowance: { interactive: 0 },
  })
  const idle = script()
  expect(await a.send(turn, idle.provider)).toMatchObject({ status: 'deferred' })
  expect(a.psyche().pressure).toBe(1)
  expect(a.decision(turn.event)).toBeUndefined()
  a.fund(4096)
  expect(a.psyche()).toMatchObject({ pressure: 0, emotion: 'calm', mood: 0 })
  idle.verify()
  db.close()
})
test('looking up evidence tracks information independently of reward and never stores text', async () => {
  const { db, a } = fixture()
  a.record({
    id: 'k',
    source: 's',
    expected: 0,
    event: 'note',
    detail: 'private payload',
    label: 'hint',
    status: 'claim',
  })
  const m = script(read, 'answer')
  await a.send(turn, m.provider)
  expect(a.psyche().signals).toMatchObject({ information: 1, progress: 1, social: 0 })
  expect(a.psyche().signals.cost).toBeCloseTo(8 / 192)
  expect(a.psyche().preferences.direct).toBe(0)
  expect(JSON.stringify(a.decision('one'))).not.toContain(turn.user)
  expect(JSON.stringify(a.psyche())).not.toContain('private payload')
  m.verify()
  db.close()
})
test('a team failure cannot change personal affect and the model cannot rate itself', async () => {
  const { db, a } = fixture()
  a.grantTeam(true)
  await a.send({ ...turn, audience: 'team' }, failure)
  a.hold(turn.event)
  expect(a.psyche().emotion).toBe('calm')
  expect(a.decision('one')).toBeUndefined()
  expect(() => a.feedback('one', 0, 'good')).toThrow('NO_DELIVERY')
  db.close()
})
test('exploration breaks ties in favor of claims without hiding a stronger match or promoting evidence', async () => {
  const { db, a } = fixture()
  for (const status of ['claim', 'uncertain'] as const)
    a.record({
      id: status,
      source: status,
      event: status,
      expected: 0,
      status,
      label: status,
      detail: 'detail',
    })
  const m = script(read, 'first', read, 'second', read, 'third', read, 'fourth')
  for (const event of ['1', '2', '3', '4']) {
    a.record({
      id: event,
      event,
      source: event,
      expected: 0,
      label: 'fact-' + event,
      detail: 'detail',
      status: 'uncertain',
    })
    await a.send({ ...turn, event }, m.provider)
  }
  expect(a.decision('4')!.strategy).toBe('explore')
  expect(directory(m.inputs[6]!)[0]).toMatchObject({ label: 'claim', status: 'claim' })
  expect(a.directory(view, 'uncertain', 'explore')[0]!.status).toBe('uncertain')
  m.verify()
  db.close()
})
test('service reliability adjusts automatically without blaming a strategy and forgets temporary outages', async () => {
  const { db, a, advance } = fixture()
  const baseline = a.psyche().reliability
  await a.send(turn, failure)
  expect(a.psyche().reliability).toBeLessThan(baseline)
  expect(a.psyche().signals.cost).toBeNull()
  expect(a.psyche().signals.surprise).toBeGreaterThan(0)
  expect(a.psyche().preferences.direct).toBe(0)
  a.reconcile('one', 5)
  expect(a.psyche().signals.cost).toBeCloseTo(5 / 192)
  advance(24 * 60 * 60 * 1000)
  expect(a.psyche().reliability).toBeCloseTo(baseline)
  const m = script('new day')
  await a.send({ ...turn, event: 'fresh' }, m.provider)
  expect(a.psyche().emotion).toBe('satisfaction')
  m.verify()
  db.close()
})

test('one fresh outage can break a string of smooth deliveries while the slower mood is still positive', async () => {
  const { db, a } = fixture()
  const m = script(...Array<string>(20).fill('ok'))
  for (let i = 0; i < 20; i++) await a.send({ ...turn, event: String(i) }, m.provider)
  expect(a.psyche().emotion).toBe('satisfaction')
  await a.send(turn, failure)
  expect(a.psyche().mood).toBeGreaterThan(0)
  expect(a.psyche().emotion).toBe('frustration')
  expect(a.psyche().strategy).toBe('verify')
  expect(() => a.feedback('one', 0, 'bad')).toThrow('NO_DELIVERY')
  m.verify()
  db.close()
})
test('an interrupted request can recover without inventing a completed action or exposing private IDs', async () => {
  const { a, db } = fixture()
  await a.send({ ...turn, event: 'owner-secret-event', domain: 'owner-secret-domain' }, failure)
  a.hold('owner-secret-event')
  const m = script('fine')
  await a.send({ ...turn, event: 'again', domain: 'owner-secret-domain' }, m.provider)
  const system = m.inputs[0]!.system
  expect(system).not.toMatch(/lastTurn|interrupted/)
  expect(system).not.toContain('owner-secret-event')
  expect(system).not.toContain('owner-secret-domain')
  expect(a.psyche().lastTurn).toBe('delivered')
  m.verify()
  db.close()
})
test('feedback replay is idempotent even after a correction and cannot reopen a rested turn', async () => {
  const { a, db } = fixture()
  const m = script('fine')
  await a.send(turn, m.provider)
  a.feedback('one', 0, 'good')
  a.feedback('one', 1, 'bad')
  a.sleep()
  const settled = a.psyche()
  expect(() => a.feedback('one', 3, 'good')).toThrow('STALE_REVISION')
  expect(a.feedback('one', 0, 'good')).toBe(1)
  expect(a.psyche()).toEqual(settled)
  expect(() => a.feedback('one', 0, 'good', 0.4)).toThrow('STALE_REVISION')
  m.verify()
  db.close()
})
test('the decision and settlement commit with their ledger transitions', async () => {
  const { db, a } = fixture()
  db.exec(
    "CREATE TRIGGER reject_plan BEFORE INSERT ON psyche_v1 BEGIN SELECT RAISE(ABORT,'plan failed'); END",
  )
  const idle = script()
  await expect(a.send(turn, idle.provider)).rejects.toThrow('plan failed')
  idle.verify()
  expect(a.balance()).toMatchObject({ pending: null, interactive: 10000 })
  db.exec(
    "DROP TRIGGER reject_plan; CREATE TRIGGER reject_result BEFORE UPDATE ON psyche_v1 BEGIN SELECT RAISE(ABORT,'receipt failed'); END",
  )
  const m = script('fine')
  await expect(a.send(turn, m.provider)).rejects.toThrow('receipt failed')
  expect(a.balance()).toMatchObject({ pending: 'one', interactive: 9808 })
  expect(a.psyche().emotion).toBe('calm')
  m.verify()
  db.close()
})

test('rereading the same source cannot farm curiosity and forgetting withdraws the signal', async () => {
  const { db, a } = fixture()
  const m = script(read, 'first', read, 'again')
  a.record({
    id: 'a',
    event: 'a',
    source: 's',
    expected: 0,
    status: 'claim',
    detail: 'hidden',
    label: 'receipt',
  })
  await a.send(turn, m.provider)
  expect(a.psyche().signals.information).toBe(1)
  await a.send({ ...turn, event: 'next' }, m.provider)
  expect(a.psyche().signals.information).toBe(0)
  expect(a.psyche().drives.curiosity).toBe(0.25)
  a.forget('a', 1)
  expect(a.psyche().drives.curiosity).toBe(0)
  m.verify()
  db.close()
})
test('a personal decision can never acquire a reward from another tenant or during active sleep', async () => {
  const { a, options, db } = fixture()
  const foreign = openBeing(db, { ...options, scope: { ...scope, tenant: 'other' } })
  const m = script(() => {
    expect(() => a.sleep()).toThrow('RUN_ACTIVE')
    expect(() => a.feedback('one', 0, 'good')).toThrow('NO_DELIVERY')
    return { kind: 'text', text: 'ok' }
  })
  await a.send(turn, m.provider)
  expect(() => foreign.feedback('one', 0, 'good')).toThrow('NO_DELIVERY')
  expect(foreign.decision('one')).toBeUndefined()
  expect(foreign.psyche().lastTurn).toBe('none')
  m.verify()
  db.close()
})

test('the same positive valence can feel calm or excited and controls real reasoning effort', async () => {
  const { a, db, advance } = fixture()
  const m = script('one', 'two', 'three', 'four')
  expect(a.psyche().affect).toMatchObject({ valence: 0, arousal: 0, control: 0.5 })
  await a.send(turn, m.provider)
  const ordinary = a.psyche()
  expect(ordinary.emotion).toBe('satisfaction')
  a.feedback('one', 0, 'good')
  const excited = a.psyche()
  expect(excited.emotion).toBe('excitement')
  expect(excited.affect.arousal).toBeGreaterThan(ordinary.affect.arousal)
  expect(excited.affect.control).toBeGreaterThan(ordinary.affect.control)
  await a.send({ ...turn, event: 'positive' }, m.provider)
  a.feedback('one', 1, 'bad')
  await a.send({ ...turn, event: 'negative' }, m.provider)
  advance(86400000)
  await a.send({ ...turn, event: 'later', domain: 'new' }, m.provider)
  expect(m.inputs.map((i) => i.reasoningEffort)).toEqual(['medium', 'low', 'high', 'medium'])
  expect(new Set(m.inputs.map((i) => i.system)).size).toBe(1)
  expect(a.decision('positive')).toMatchObject({
    version: 3,
    reasoningEffort: 'low',
    affect: excited.affect,
  })
  expect(a.psyche().affect.arousal).toBeLessThan(excited.affect.arousal)
  m.verify()
  db.close()
})

test('equal pleasure can express different emotions depending on activation and control', async () => {
  const { impression } = await import('../../packages/being/src/psyche.js')
  const positive = { valence: 0.6, arousal: 0.8, control: 0.8, disappointment: 0, relief: 0 }
  expect(impression(positive)).toBe('excitement')
  expect(impression({ ...positive, arousal: 0.2 })).toBe('satisfaction')
  expect(impression({ ...positive, control: 0.2 })).toBe('satisfaction')
  expect(impression({ ...positive, relief: 0.8 })).toBe('relief')
})
