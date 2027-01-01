import { DatabaseSync } from 'node:sqlite'
import { test, expect } from 'vitest'
import { openBeing } from '../../packages/being/src/index.js'
import { script } from '../script.js'

const scope = { tenant: 'org', owner: 'me', id: 'Friday' }
const turn = { event: 'one', session: 'chat', user: 'How are you?', audience: 'owner' } as const
const look = () => ({ kind: 'tool', action: { name: 'introspect', args: {} } }) as const
function fixture() {
  const db = new DatabaseSync(':memory:')
  let now = 100
  const options = {
    scope,
    now: () => now,
    allowance: { interactive: 10000, maintenance: 500 },
    steps: 3,
  }
  const a = openBeing(db, options)
  return {
    db,
    a,
    options,
    advance: () => {
      now += 86400000
    },
  }
}
const hidden =
  /Psyche|pleasure|valence|strategy|signals|fatigue|reward|pressure|lastTurn|adaptation|project rules|frustration|satisfaction|emotion/i

test('the actor gets the same system and catalog across feelings, with no hidden state in data', async () => {
  const { db, a } = fixture()
  const m = script('hello', 'again')
  await a.send(turn, m.provider)
  a.feedback('one', 0, 'bad')
  expect(a.psyche().emotion).toBe('frustration')
  await a.send({ ...turn, event: 'next', session: 'fresh' }, m.provider)
  m.verify()
  const [first, next] = m.inputs
  expect(first!.system).toEqual(next!.system)
  expect(first!.definitions).toEqual(next!.definitions)
  expect(first!.system).toContain('Friday')
  for (const input of m.inputs) {
    expect(JSON.stringify(input)).not.toMatch(hidden)
    expect(input.history).toEqual([])
    expect(input.definitions.find((t) => t.name === 'introspect')).toMatchObject({
      fields: [],
      write: false,
      approval: false,
      description: expect.stringMatching(/feel/i),
    })
  }
  db.close()
})

test('introspection returns only a qualitative impression on demand and costs just the acting calls', async () => {
  const { db, a } = fixture()
  const m = script(look, 'steady', look, 'fine', 'ordinary')
  expect(await a.send(turn, m.provider)).toMatchObject({ status: 'completed', usage: 8 })
  expect(a.balance().interactive).toBe(9992)
  expect(a.psyche().signals.information).toBe(0)
  expect(a.profile().revision).toBe(0)
  await a.send({ ...turn, event: 'two' }, m.provider)
  await a.send({ ...turn, event: 'three' }, m.provider)
  m.verify()
  expect(m.inputs[1]!.history[0]!.result).toBe('Calm and steady.')
  expect(m.inputs[3]!.history[0]!.result).toBe('Content.')
  for (const input of m.inputs) expect(input.system).toEqual(m.inputs[0]!.system)
  expect(JSON.stringify(m.inputs[4])).not.toContain('Well rested')
  expect(a.life().contacts).toBe(3)
  db.close()
})

test('an impression is fixed for the turn, isolated by individual and cannot name a cause', async () => {
  const { db, a, advance, options } = fixture()
  const b = openBeing(db, { ...options, scope: { ...scope, id: 'Other' } })
  const m = script(
    'ok',
    look,
    () => {
      advance()
      return look()
    },
    'answer',
    look,
    'answer',
  )
  await a.send(turn, m.provider)
  a.feedback('one', 0, 'bad')
  await a.send({ ...turn, event: 'next' }, m.provider)
  await b.send(turn, m.provider)
  m.verify()
  expect(m.inputs[3]!.history.map((h) => h.result)).toEqual(['Uneasy.', 'Uneasy.'])
  expect(m.inputs[5]!.history[0]!.result).toBe('Calm and steady.')
  db.close()
})

test('a forged team or maintenance call and extra arguments cannot read a private impression', async () => {
  const { db, a } = fixture()
  a.grantTeam(true)
  const invalid = () => ({
    kind: 'tool' as const,
    action: { name: 'introspect', args: { id: 'other' } },
  })
  const m = script(
    look,
    invalid,
    'team answer',
    look,
    invalid,
    'maintenance answer',
    look,
    invalid,
    'answer',
  )
  expect(await a.send({ ...turn, audience: 'team' }, m.provider)).toMatchObject({
    status: 'completed',
    output: 'team answer',
  })
  expect(await a.maintain('maintenance', m.provider)).toMatchObject({
    status: 'completed',
    output: 'maintenance answer',
  })
  expect(await a.send({ ...turn, event: 'extra' }, m.provider)).toMatchObject({
    status: 'completed',
    output: 'answer',
  })
  expect(JSON.parse(m.inputs[2]!.history[1]!.result).error.code).toBe('UNKNOWN_TOOL')
  expect(JSON.parse(m.inputs[5]!.history[1]!.result).error.code).toBe('UNKNOWN_TOOL')
  expect(JSON.parse(m.inputs[8]!.history[1]!.result).error.code).toBe('INVALID_ARGUMENTS')
  m.verify()
  for (const input of m.inputs.slice(0, 2)) {
    expect(input.tools).toEqual(['memory.read'])
    expect(input.definitions.map((t) => t.name)).not.toContain('introspect')
    expect(JSON.stringify(input.history)).not.toContain('Calm')
  }
  db.close()
})

test('a changed grant during introspection prevents a second dispatch', async () => {
  const { db, a } = fixture()
  const m = script(() => {
    a.grantTeam(true)
    return look()
  })
  expect(await a.send(turn, m.provider)).toEqual({ status: 'invalidated', usage: 4 })
  m.verify()
  db.close()
})

test('fatigue cannot affect even the introspection result', async () => {
  const { db, a } = fixture()
  const m = script(...Array<string>(7).fill('ok'), look, 'ok', look, 'ok')
  for (let i = 0; i < 7; i++) await a.send({ ...turn, event: String(i) }, m.provider)
  await a.send(turn, m.provider)
  a.sleep()
  await a.send({ ...turn, event: 'woken' }, m.provider)
  m.verify()
  expect(m.inputs[8]!.history[0]!.result).toBe('Content.')
  expect(m.inputs[10]!.history[0]!.result).toBe('Content.')
  db.close()
})

test('relief after an interrupted exchange is available only as a felt impression', async () => {
  const { a, db } = fixture()
  await a.send(turn, {
    async *generate() {
      yield { type: 'error', code: 'timeout', retryable: false }
    },
  })
  a.hold(turn.event)
  const m = script('back', look, 'fine')
  await a.send({ ...turn, event: 'return' }, m.provider)
  await a.send({ ...turn, event: 'ask' }, m.provider)
  m.verify()
  expect(m.inputs[2]!.history[0]!.result).toBe('Relieved.')
  expect(m.inputs[2]!.system).not.toMatch(/relief|timeout|interrupted|Relieved/i)
  db.close()
})
